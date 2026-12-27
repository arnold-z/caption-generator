// Splits the byte stream a player feeds the browser into small pieces that can each
// be decoded alone, and works out where in the video each piece belongs.
// Handles fragmented MP4 (AAC) and WebM (Opus). Input may be cut at any byte.
"use strict";

const join = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

class Demuxer {
  constructor(onFragment) { this.emit = onFragment; this.init = null; this.reset(); }

  // Bytes left over from an unfinished piece are dropped; the header is kept.
  reset() { this.buf = new Uint8Array(0); this.moof = null; this.cluster = null; this.blocks = []; this.skip = 0; }

  push(bytes, offset) {
    this.offset = offset || 0;
    if (this.skip) {
      const n = Math.min(this.skip, bytes.length);
      this.skip -= n; bytes = bytes.subarray(n);
    }
    this.buf = this.buf.length ? join([this.buf, bytes]) : bytes;
    if (!this.kind) {
      if (this.buf.length < 8) return;
      const b = this.buf;
      this.kind = b[0] === 0x1a && b[1] === 0x45 || b[0] === 0x1f && b[1] === 0x43 ? "webm" : "mp4";
    }
    this.kind === "webm" ? this.webm() : this.mp4();
  }

  // ---------- MP4 ----------
  mp4() {
    let p = 0;
    const b = this.buf, dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    while (p + 8 <= b.length) {
      let size = dv.getUint32(p);
      const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
      if (size === 1) { if (p + 16 > b.length) break; size = Number(dv.getBigUint64(p + 8)); }
      if (size < 8) { this.reset(); return; }
      const wanted = type === "ftyp" || type === "moov" || type === "moof" || type === "mdat";
      if (p + size > b.length) {
        if (!wanted) { this.skip = p + size - b.length; p = b.length; }
        break;
      }
      const box = b.slice(p, p + size);
      if (type === "ftyp") this.ftyp = box;
      else if (type === "moov") {
        this.track = Demuxer.audioTrack(box);
        this.init = join(this.ftyp ? [this.ftyp, box] : [box]);
      } else if (type === "moof") this.moof = box;
      else if (type === "mdat" && this.moof && this.init && this.track) {
        const start = Demuxer.fragmentStart(this.moof, this.track);
        if (start !== null) this.emit({ init: this.init, start: start + this.offset, data: join([this.moof, box]) });
        this.moof = null;
      }
      p += size;
    }
    this.buf = b.slice(p);
  }

  static *boxes(b, from, to) {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    while (from + 8 <= to) {
      let size = dv.getUint32(from), head = 8;
      if (size === 1) { size = Number(dv.getBigUint64(from + 8)); head = 16; }
      if (size < head) return;
      yield { type: String.fromCharCode(...b.subarray(from + 4, from + 8)), a: from + head, z: Math.min(from + size, to), dv };
      from += size;
    }
  }

  static audioTrack(moov) {
    for (const trak of Demuxer.boxes(moov, 8, moov.length)) {
      if (trak.type !== "trak") continue;
      let id = 0, scale = 0, audio = false;
      for (const x of Demuxer.boxes(moov, trak.a, trak.z)) {
        if (x.type === "tkhd") id = x.dv.getUint32(x.a + (moov[x.a] === 1 ? 20 : 12));
        if (x.type === "mdia") for (const y of Demuxer.boxes(moov, x.a, x.z)) {
          if (y.type === "mdhd") scale = y.dv.getUint32(y.a + (moov[y.a] === 1 ? 20 : 12));
          if (y.type === "hdlr") audio = String.fromCharCode(...moov.subarray(y.a + 8, y.a + 12)) === "soun";
        }
      }
      if (audio && scale) return { id, scale };
    }
    return null;
  }

  static fragmentStart(moof, track) {
    for (const traf of Demuxer.boxes(moof, 8, moof.length)) {
      if (traf.type !== "traf") continue;
      let id = 0, time = 0;
      for (const x of Demuxer.boxes(moof, traf.a, traf.z)) {
        if (x.type === "tfhd") id = x.dv.getUint32(x.a + 4);
        if (x.type === "tfdt") time = moof[x.a] === 1 ? Number(x.dv.getBigUint64(x.a + 4)) : x.dv.getUint32(x.a + 4);
      }
      if (id === track.id) return time / track.scale;
    }
    return null;
  }

  // ---------- WebM ----------
  static vint(b, p, keepMarker) {
    if (p >= b.length || !b[p]) return null;
    const len = Math.clz32(b[p]) - 23;
    if (p + len > b.length) return null;
    let v = keepMarker ? b[p] : b[p] & (0xff >> len), ones = v === (0xff >> len);
    for (let i = 1; i < len; i++) { v = v * 256 + b[p + i]; ones = ones && b[p + i] === 0xff; }
    return { v, len, unknown: !keepMarker && ones };
  }
  static uint(b) { let v = 0; for (const x of b) v = v * 256 + x; return v; }

  webm() {
    const b = this.buf;
    let p = 0;
    while (p < b.length) {
      const id = Demuxer.vint(b, p, true);
      const size = id && Demuxer.vint(b, p + id.len, false);
      if (!size) { if (!b[p]) p = b.length; break; } // incomplete header, or junk
      const head = id.len + size.len;
      if (id.v === 0x18538067) { p += head; continue; }                           // Segment: step inside
      if (id.v === 0x1f43b675) { this.flushBlocks(); this.cluster = null; p += head; continue; } // Cluster: step inside
      const wanted = [0x1a45dfa3, 0x1549a966, 0x1654ae6b, 0xe7, 0xa3, 0xa0].includes(id.v);
      if (p + head + size.v > b.length) {
        if (!wanted) { this.skip = p + head + size.v - b.length; p = b.length; }
        break;
      }
      const el = b.slice(p, p + head + size.v), body = el.subarray(head);
      if (id.v === 0x1a45dfa3) { this.ebml = el; this.info = null; }
      else if (id.v === 0x1549a966) {
        this.info = el; this.scale = 1e6;
        for (let q = 0; q < body.length;) {
          const i = Demuxer.vint(body, q, true), s = i && Demuxer.vint(body, q + i.len, false);
          if (!s) break;
          q += i.len + s.len;
          if (i.v === 0x2ad7b1) this.scale = Demuxer.uint(body.subarray(q, q + s.v));
          q += s.v;
        }
      } else if (id.v === 0x1654ae6b && this.ebml) {
        const segment = Uint8Array.of(0x18, 0x53, 0x80, 0x67, 0x01, 255, 255, 255, 255, 255, 255, 255);
        this.init = join([this.ebml, segment, ...(this.info ? [this.info] : []), el]);
      } else if (id.v === 0xe7) this.cluster = { time: Demuxer.uint(body), el };
      else if ((id.v === 0xa3 || id.v === 0xa0) && this.cluster) {
        let block = body;
        if (id.v === 0xa0) { // BlockGroup: the Block is its first child
          const i = Demuxer.vint(body, 0, true), s = i && Demuxer.vint(body, i.len, false);
          block = s && i.v === 0xa1 ? body.subarray(i.len + s.len) : null;
        }
        if (block) {
          const n = Demuxer.vint(block, 0, false).len;
          const rel = (block[n] << 24 >> 16) | block[n + 1];
          this.blocks.push({ rel, el });
        }
      }
      p += head + size.v;
    }
    this.buf = b.slice(p);
    this.flushBlocks();
  }

  flushBlocks() {
    if (!this.blocks.length) return;
    if (this.init && this.cluster) {
      const cluster = Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0x01, 255, 255, 255, 255, 255, 255, 255);
      this.emit({
        init: this.init,
        start: (this.cluster.time + this.blocks[0].rel) * (this.scale || 1e6) / 1e9 + this.offset,
        data: join([cluster, this.cluster.el, ...this.blocks.map((x) => x.el)]),
      });
    }
    this.blocks = [];
  }
}
