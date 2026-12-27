// One per frame. Collects downloaded audio, finds the video being watched, sends
// upcoming audio to the background page and decides which captions are due.
"use strict";
(() => {
  const AHEAD = 75;                 // seconds of upcoming audio to send
  const KEEP_BYTES = 80e6;          // downloaded (compressed) audio kept per video
  const sources = new Map();        // MediaSource id -> { frags, bytes }
  const urls = new Map();           // blob: URL -> MediaSource id
  const buffers = new Map();        // SourceBuffer id -> Demuxer

  const source = (id) => sources.get(id) || (sources.set(id, { frags: [], bytes: 0 }), sources.get(id));

  document.addEventListener("live-captions-port", (e) => {
    if (!e.ports || !e.ports[0]) return;
    e.ports[0].onmessage = ({ data: m }) => {
      if (m.k === "url") { urls.set(m.url, m.ms); return; }
      if (m.k === "buffer") {
        const src = source(m.ms);
        if (sources.size > 12) sources.delete(sources.keys().next().value);
        buffers.set(m.id, new Demuxer((f) => {
          // The same stretch at another quality adds nothing.
          if (src.frags.some((x) => Math.abs(x.start - f.start) < 0.01 && x.data.length >= f.data.length * 0.5)) return;
          src.frags.push(f); src.bytes += f.data.length;
          while (src.bytes > KEEP_BYTES) src.bytes -= src.frags.shift().data.length;
        }));
        return;
      }
      const d = buffers.get(m.id);
      if (!d) return;
      if (m.k === "abort") d.reset();
      else if (m.k === "data") try {
        // Firefox keeps page objects walled off; cloneInto copies the bytes to our side.
        d.push(new Uint8Array(cloneInto(m.data, globalThis)), m.off);
      } catch (err) { console.warn("Live captions:", err); d.reset(); }
    };
  }, { once: true });

  let port, on = false, owner = false, timer = 0;
  let video = null, session = null, sent = "";

  const post = (m) => { try { port.postMessage(m); } catch { /* extension reloaded */ } };

  function connect() {
    port = browser.runtime.connect({ name: "frame" });
    port.onMessage.addListener((m) => {
      if (m.k === "state") {
        on = m.on; owner = m.owner;
        if (!owner) session = null;
        if (window === top) CaptionBox.toggle(on, m.lang, post);
        clearInterval(timer);
        if (on) { timer = setInterval(tick, 200); tick(); } else { session = null; video = null; sent = ""; }
      } else if (m.k === "show" && window === top) CaptionBox.show(m);
      else if (m.k === "minimize") CaptionBox.flip();
      else if (session && m.key === session.key) {
        if (m.k === "cue") { Object.assign(session.names, m.cue.names); addCue(m.cue); }
        else if (m.k === "status") { session.status = m.text; session.info = m.info || session.info; }
        else if (m.k === "resend") { session.sentFrags = new WeakSet(); session.cues = session.cues.filter((c) => c.final); }
      }
    });
  }

  function addCue(cue) {
    // A corrected line replaces every rough line it overlaps.
    session.cues = session.cues.filter((c) => c.id !== cue.id && (c.final || c.end <= cue.start || c.start >= cue.end));
    if (cue.text) session.cues.push(cue);
    session.cues.sort((a, b) => a.start - b.start);
  }

  function visibleArea(v) {
    const r = v.getBoundingClientRect();
    return Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
  }

  function pickVideo() {
    let best = null, score = 0;
    for (const v of document.querySelectorAll("video, audio")) {
      if (v.paused || v.ended || v.readyState < 2) continue;
      const s = (visibleArea(v) + 1) * (v.muted ? 0.5 : 1) * (v === video ? 1.2 : 1);
      if (s > score) { score = s; best = v; }
    }
    if (best) video = best;
    else if (video && !video.isConnected) video = null;
    return score;
  }

  function openSession(src) {
    session = { key: Math.random().toString(36).slice(2), src, cues: [], names: {}, sentFrags: new WeakSet(), status: "", info: "" };
    const direct = /^(https?|data):/.test(src);
    session.ms = direct ? 0 : urls.get(src);
    if (video.mediaKeys) session.problem = "This video is copy-protected, so its audio can't be read.";
    else if (!src) session.problem = "This kind of live video isn't supported yet.";
    else if (!direct && !session.ms) session.problem = "Reload this page once so captions can start.";
    else post({ k: "open", key: session.key, direct: direct ? src : null, duration: video.duration });
  }

  function sendAudio(t) {
    const src = sources.get(session.ms);
    if (!src) return;
    const due = src.frags.filter((f) => !session.sentFrags.has(f) && f.start > t - 12 && f.start < t + AHEAD).sort((a, b) => a.start - b.start);
    // Tiny neighbouring pieces are decoded together: fewer seams, less work.
    let group = [];
    const flush = () => {
      if (group.length) post({ k: "audio", key: session.key, start: group[0].start, bytes: join([group[0].init, ...group.map((f) => f.data)]).buffer });
      group = [];
    };
    for (const f of due) {
      const last = group[group.length - 1];
      if (last && (last.init !== f.init || f.start - last.start > 11 || f.start - group[0].start > 10)) flush();
      group.push(f); session.sentFrags.add(f);
    }
    flush();
  }

  function tick() {
    const score = pickVideo();
    post({ k: "score", score });
    if (!owner) return;
    if (!video) return render({ status: "Play a video to see captions.", lines: [] });
    const src = video.currentSrc || video.src;
    if (!session || session.src !== src || session.el !== video) { openSession(src); session.el = video; }
    const t = video.currentTime;
    if (!session.problem) {
      if (session.ms) sendAudio(t);
      post({ k: "tick", key: session.key, t, paused: video.paused, duration: Number.isFinite(video.duration) ? video.duration : 0 });
    }
    render({
      status: session.problem || session.status,
      info: session.info,
      // Names are looked up each time: "Man" becomes "Man 1" when a second man speaks.
      lines: session.cues.filter((c) => c.start <= t + 0.2).slice(-60).map((c) => ({ id: c.id, text: c.text, voice: c.speaker, who: session.names[c.speaker] || "", rough: !c.final })),
    });
  }

  function render(view) {
    const s = JSON.stringify(view);
    if (s !== sent) { sent = s; post({ k: "show", ...view }); }
  }

  connect();
  // Coming back with the Back button revives the old page without its connection.
  addEventListener("pageshow", (e) => { if (e.persisted) { session = null; sent = ""; connect(); } });
})();
