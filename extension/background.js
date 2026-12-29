// Turns downloaded audio into plain sound samples, passes them to the helper on this
// Mac and relays captions back to the tab.
"use strict";
const HELPER = "ws://127.0.0.1:47811";
const OFFLINE = "The caption helper isn't running. Open start.command in the firefox-caption-generator folder.";
const tabs = new Map(); // tabId -> { on, frames: Map(frameId -> {port, score}), owner, session }
const decoder = new OfflineAudioContext(1, 1, 16000); // decoding here also resamples to 16 kHz
let lang = "auto";
browser.storage.local.get("lang").then((s) => { lang = s.lang || "auto"; });

const tab = (id) => tabs.get(id) || (tabs.set(id, { on: false, frames: new Map(), owner: null, session: null }), tabs.get(id));

function sendState(t) {
  for (const [id, f] of t.frames) f.port.postMessage({ k: "state", on: t.on, owner: id === t.owner, lang });
}

browser.browserAction.onClicked.addListener((info) => {
  const t = tab(info.id);
  t.on = !t.on;
  if (!t.on) closeSession(t);
  badge(info.id, t.on);
  sendState(t);
});
browser.commands.onCommand.addListener(async (name) => {
  if (name !== "minimize") return;
  const [active] = await browser.tabs.query({ active: true, currentWindow: true });
  const t = active && tabs.get(active.id);
  if (t?.on) t.frames.get(0)?.port.postMessage({ k: "minimize" });
});
function badge(id, on) {
  browser.browserAction.setBadgeBackgroundColor({ color: "#16a34a", tabId: id }).catch(() => {});
  browser.browserAction.setBadgeText({ text: on ? "ON" : "", tabId: id }).catch(() => {});
}
browser.tabs.onRemoved.addListener((id) => { const t = tabs.get(id); if (t) closeSession(t); tabs.delete(id); });
browser.tabs.onUpdated.addListener((id, change) => { if (change.status && tabs.get(id)?.on) badge(id, true); });

browser.runtime.onConnect.addListener((port) => {
  const id = port.sender.tab?.id, frame = port.sender.frameId;
  if (id === undefined) return;
  const t = tab(id);
  t.frames.set(frame, { port, score: 0 });
  if (t.owner === null || frame === 0) t.owner = frame;
  port.postMessage({ k: "state", on: t.on, owner: frame === t.owner, lang });
  port.onDisconnect.addListener(() => {
    if (t.frames.get(frame)?.port !== port) return;
    t.frames.delete(frame);
    if (t.session?.port === port) closeSession(t);
    if (t.owner === frame) { t.owner = t.frames.has(0) ? 0 : null; sendState(t); }
  });
  port.onMessage.addListener((m) => onFrame(id, t, frame, port, m));
});

function onFrame(id, t, frame, port, m) {
  if (m.k === "off") { t.on = false; closeSession(t); badge(id, false); sendState(t); return; }
  if (m.k === "lang") {
    lang = m.lang; browser.storage.local.set({ lang });
    t.session?.send({ type: "lang", lang });
    return;
  }
  if (!t.on) return;
  if (m.k === "score") {
    t.frames.get(frame).score = m.score;
    const best = Math.max(...[...t.frames.values()].map((f) => f.score));
    if (frame !== t.owner && m.score > 0 && m.score === best && !(t.frames.get(t.owner)?.score > 0)) {
      t.owner = frame; closeSession(t); sendState(t);
    }
    return;
  }
  if (frame !== t.owner) return;
  if (m.k === "show") { t.frames.get(0)?.port.postMessage(m); return; }
  if (m.k === "open") { closeSession(t); t.session = new Session(port, m); return; }
  if (t.session?.key !== m.key) return;
  if (m.k === "audio") t.session.decode(m.bytes, m.start);
  else if (m.k === "tick") t.session.tick(m);
}

function closeSession(t) { t.session?.close(); t.session = null; }

class Session {
  constructor(port, { key, direct }) {
    this.tab = port.sender.tab.id;
    this.port = port; this.key = key; this.direct = direct;
    this.queue = Promise.resolve();
    this.connect();
  }
  toFrame(m) { try { this.port.postMessage({ key: this.key, ...m }); } catch { /* frame gone */ } }
  status(text, info) { this.toFrame({ k: "status", text, info }); }
  send(m) { if (this.ws?.readyState === 1) this.ws.send(m instanceof ArrayBuffer ? m : JSON.stringify(m)); }

  connect() {
    if (this.closed) return;
    const ws = this.ws = new WebSocket(HELPER);
    ws.onopen = () => {
      this.send({ type: "lang", lang });
      if (this.last) this.send(this.last);
      this.title = null; this.titleAt = 0; // a new connection needs it again
      this.toFrame({ k: "resend" });
      if (this.direct) this.loadDirect();
    };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === "cue") { this.problem = ""; this.toFrame({ k: "cue", cue: m }); this.status("", m.info); }
      else if (m.type === "status" && !this.problem) this.status(m.text, m.info);
    };
    ws.onclose = () => {
      if (this.closed) return;
      this.status(OFFLINE);
      setTimeout(() => this.connect(), 1500);
    };
  }

  // Videos that are one plain file: fetch the file and read its whole soundtrack.
  async loadDirect() {
    try {
      this.pcm = this.pcm || (async () => {
        const r = await fetch(this.direct, { credentials: "include" });
        if (!r.ok) throw new Error("HTTP " + r.status);
        if (+r.headers.get("content-length") > 400e6) throw new Error("file too large");
        return this.toPcm(await r.arrayBuffer());
      })();
      const pcm = await this.pcm;
      for (let i = 0; i < pcm.length; i += 160000) this.sendPcm(pcm.subarray(i, i + 160000), i / 16000);
    } catch (e) {
      console.warn("Live captions: could not read", this.direct, e);
      this.pcm = null;
      this.problem = "No readable audio in this video.";
      this.status(this.problem);
    }
  }

  async toPcm(bytes) {
    const a = await decoder.decodeAudioData(bytes);
    const n = a.numberOfChannels, out = new Int16Array(a.length);
    const ch = Array.from({ length: n }, (_, i) => a.getChannelData(i));
    for (let i = 0; i < out.length; i++) {
      let v = 0;
      for (const c of ch) v += c[i];
      out[i] = Math.max(-1, Math.min(1, v / n)) * 32767;
    }
    return out;
  }
  sendPcm(pcm, start) {
    const msg = new ArrayBuffer(8 + pcm.length * 2);
    new DataView(msg).setFloat64(0, start, true);
    new Int16Array(msg, 8).set(pcm);
    this.send(msg);
  }
  decode(bytes, start) {
    this.queue = this.queue.then(async () => {
      if (this.closed) return;
      try { this.sendPcm(await this.toPcm(bytes), start); } catch (e) { console.warn("Live captions: undecodable audio at", start, e); }
    });
  }
  tick({ t, paused, duration }) {
    this.last = { type: "tick", t, paused, duration };
    this.send(this.last);
    this.sendTitle();
  }
  // The title tells the translator what the video is about, and often holds the names.
  async sendTitle() {
    if (this.ws?.readyState !== 1 || Date.now() < (this.titleAt || 0)) return;
    this.titleAt = Date.now() + 2000;
    const { title = "" } = await browser.tabs.get(this.tab).catch(() => ({}));
    const topic = title.replace(/^\(\d+\+?\)\s*/, "").replace(/\s*[-–—|/•]\s*(YouTube|X|Twitter|Instagram|TikTok)$/i, "").trim();
    if (topic !== this.title) { this.title = topic; this.send({ type: "about", title: topic }); }
  }
  close() { this.closed = true; this.ws?.close(); }
}
