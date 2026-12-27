// The floating caption box. It lives in the browser's top layer so it also shows
// above fullscreen video. Text is only ever inserted as text, never as HTML.
"use strict";
const CaptionBox = (() => {
  const LANGS = { auto: "Auto-detect", ar: "Arabic", zh: "Chinese", nl: "Dutch", en: "English", fr: "French", de: "German", el: "Greek", he: "Hebrew", hi: "Hindi", id: "Indonesian", it: "Italian", ja: "Japanese", ko: "Korean", fa: "Persian", pl: "Polish", pt: "Portuguese", ru: "Russian", es: "Spanish", sv: "Swedish", tl: "Tagalog", th: "Thai", tr: "Turkish", uk: "Ukrainian", ur: "Urdu", vi: "Vietnamese" };
  const COLORS = ["#7cc4ff", "#ffb27c", "#8fe3a0", "#f7a1d0", "#ffe07c", "#c3b1ff"];
  let host, els, saved = {};
  const colors = new Map(); // voice -> colour

  // Styles are set property by property, which no site's security policy blocks.
  const el = (tag, style, props = {}) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(style)) n.style.setProperty(k, v);
    return Object.assign(n, props);
  };
  const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";

  function build(lang) {
    host = document.createElement("live-captions-box");
    const imp = { all: "initial", position: "fixed", display: "block", margin: "0", border: "0", padding: "0", background: "transparent", overflow: "visible", inset: "auto", width: "auto", height: "auto", "z-index": "2147483647" };
    for (const [k, v] of Object.entries(imp)) host.style.setProperty(k, v, "important");
    host.popover = "manual";
    const root = host.attachShadow({ mode: "closed" });

    const box = el("div", { display: "flex", "flex-direction": "column", width: "440px", height: "200px", "min-width": "260px", "min-height": "96px", "max-width": "96vw", "max-height": "90vh", resize: "both", overflow: "hidden", "box-sizing": "border-box", background: "rgba(15,17,21,.92)", color: "#fff", "border-radius": "12px", border: "1px solid rgba(255,255,255,.18)", "box-shadow": "0 8px 30px rgba(0,0,0,.45)", "font-family": FONT });
    const bar = el("div", { display: "flex", "align-items": "center", gap: "6px", padding: "6px 6px 6px 12px", cursor: "grab", "user-select": "none", "touch-action": "none", "font-size": "12px", color: "#b6bcc8", flex: "none" });
    const info = el("span", { flex: "1", overflow: "hidden", "white-space": "nowrap", "text-overflow": "ellipsis" }, { textContent: "Captions" });
    const btn = (text, title, fn) => {
      const b = el("button", { font: "600 13px " + FONT, color: "#e5e8ee", background: "rgba(255,255,255,.1)", border: "0", "border-radius": "6px", width: "28px", height: "24px", cursor: "pointer", padding: "0" }, { textContent: text, title });
      b.setAttribute("aria-label", title);
      b.addEventListener("click", fn);
      return b;
    };
    const select = el("select", { font: "12px " + FONT, color: "#e5e8ee", background: "#2a2e37", border: "0", "border-radius": "6px", height: "24px", "max-width": "110px" }, { title: "Language being spoken" });
    select.setAttribute("aria-label", "Language being spoken");
    for (const [v, t] of Object.entries(LANGS)) select.append(el("option", {}, { value: v, textContent: t }));
    select.value = lang || "auto";
    select.addEventListener("change", () => send({ k: "lang", lang: select.value }));

    const text = el("div", { flex: "1", overflow: "auto", padding: "0 14px 12px", "line-height": "1.4", "overscroll-behavior": "contain", "scrollbar-width": "thin", "scrollbar-color": "#555 transparent" });
    text.setAttribute("aria-live", "off");
    const status = el("div", { padding: "0 14px 10px", "font-size": "14px", "line-height": "1.4", color: "#ffd479", flex: "none", display: "none" });
    bar.append(info, select, btn("A−", "Smaller text", () => size(-2)), btn("A+", "Larger text", () => size(2)), btn("✕", "Turn captions off", () => send({ k: "off" })));
    box.append(bar, text, status);
    root.append(box);
    els = { box, bar, info, text, status, select, lines: new Map() };

    // Keep the site's own keyboard and click shortcuts from firing inside the box.
    for (const type of ["click", "dblclick", "mousedown", "pointerdown", "keydown", "keyup", "wheel"]) host.addEventListener(type, (e) => e.stopPropagation());
    let drag = null;
    bar.addEventListener("pointerdown", (e) => {
      if (e.target !== bar && e.target !== info) return;
      const r = box.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      bar.setPointerCapture(e.pointerId);
    });
    bar.addEventListener("pointermove", (e) => { if (drag) place(e.clientX - drag.dx, e.clientY - drag.dy); });
    bar.addEventListener("pointerup", () => { if (drag) { drag = null; save(); } });
    new ResizeObserver(() => { if (host.isConnected && box.offsetWidth) save(); }).observe(box);
    addEventListener("resize", () => { if (host.isConnected) place(saved.x, saved.y); });
    document.addEventListener("fullscreenchange", raise);
  }

  let saveTimer;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!host.isConnected) return;
      saved.w = els.box.offsetWidth; saved.h = els.box.offsetHeight;
      browser.storage.local.set({ box: saved });
    }, 400);
  }
  function place(x, y) {
    const w = els.box.offsetWidth || 440, h = els.box.offsetHeight || 200;
    x = Math.max(0, Math.min(x ?? innerWidth - w - 24, innerWidth - w));
    y = Math.max(0, Math.min(y ?? innerHeight - h - 24, innerHeight - h));
    saved.x = x; saved.y = y;
    host.style.setProperty("left", x + "px", "important");
    host.style.setProperty("top", y + "px", "important");
  }
  function size(d) {
    saved.font = Math.max(12, Math.min(44, (saved.font || 18) + d));
    els.text.style.fontSize = saved.font + "px";
    els.text.scrollTop = els.text.scrollHeight;
    save();
  }
  // Re-entering the top layer puts the box above whatever just went fullscreen.
  // Firefox ignores clicks outside the fullscreen element, so the box moves inside it.
  // A bare <video> or <iframe> can't hold it: there the box still shows, without clicks.
  function raise() {
    if (!host || !wanted) return;
    const full = document.fullscreenElement;
    const home = full && !/^(video|iframe|canvas|img)$/i.test(full.localName) ? full : document.documentElement;
    if (host.parentNode !== home) home.append(host);
    try { if (host.matches(":popover-open")) host.hidePopover(); host.showPopover(); } catch { /* still visible as a fixed box */ }
    place(saved.x, saved.y);
  }
  let send = () => {}, wanted = false;

  async function toggle(on, lang, post) {
    wanted = on;
    if (!on) { host?.remove(); return; }
    if (!host) {
      send = post;
      build(lang);
      saved = (await browser.storage.local.get("box")).box || {};
      if (saved.w) { els.box.style.width = saved.w + "px"; els.box.style.height = saved.h + "px"; }
      els.text.style.fontSize = (saved.font || 18) + "px";
    }
    if (wanted && !host.isConnected) {
      if (!document.documentElement) await new Promise((r) => document.addEventListener("DOMContentLoaded", r, { once: true }));
      raise();
    }
  }

  function show({ status, info, lines }) {
    if (!els || !wanted) return;
    if (!host.isConnected) raise(); // the site rebuilt its page
    els.status.textContent = status || "";
    els.status.style.display = status ? "block" : "none";
    els.info.textContent = info || "Captions";
    const pinned = els.text.scrollHeight - els.text.scrollTop - els.text.clientHeight < 40;
    const seen = new Set();
    let prev = null;
    for (const l of lines) {
      seen.add(l.id);
      let n = els.lines.get(l.id);
      if (!n) { n = el("div", { margin: "0 0 6px" }); els.lines.set(l.id, n); }
      const label = l.who ? l.who + ": " : "";
      if (n.textContent !== label + l.text) {
        if (l.who && !colors.has(l.voice)) colors.set(l.voice, COLORS[colors.size % COLORS.length]);
        n.replaceChildren(...(label ? [el("strong", { color: colors.get(l.voice) }, { textContent: label })] : []), l.text);
      }
      n.style.opacity = l === lines[lines.length - 1] ? "1" : "0.6";
      n.style.fontStyle = l.rough ? "italic" : "normal";
      const want = prev ? prev.nextSibling : els.text.firstChild;
      if (want !== n) els.text.insertBefore(n, want);
      prev = n;
    }
    for (const [id, n] of els.lines) if (!seen.has(id)) { n.remove(); els.lines.delete(id); }
    if (pinned) els.text.scrollTop = els.text.scrollHeight;
  }
  return { toggle, show };
})();
