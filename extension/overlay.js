// The floating caption box. It lives in the browser's top layer so it also shows
// above fullscreen video. Text is only ever inserted as text, never as HTML.
"use strict";
const CaptionBox = (() => {
  const LANGS = { auto: "Auto-detect", ar: "Arabic", zh: "Chinese", nl: "Dutch", en: "English", fr: "French", de: "German", el: "Greek", he: "Hebrew", hi: "Hindi", id: "Indonesian", it: "Italian", ja: "Japanese", ko: "Korean", fa: "Persian", pl: "Polish", pt: "Portuguese", ru: "Russian", es: "Spanish", sv: "Swedish", tl: "Tagalog", th: "Thai", tr: "Turkish", uk: "Ukrainian", ur: "Urdu", vi: "Vietnamese" };
  const COLORS = ["#7cc4ff", "#ffb27c", "#8fe3a0", "#f7a1d0", "#ffe07c", "#c3b1ff"];
  const MIN_W = 290, MIN_H = 96;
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

    const box = el("div", { display: "flex", "flex-direction": "column", width: "440px", height: "200px", "min-width": MIN_W + "px", "min-height": MIN_H + "px", "max-width": "100vw", "max-height": "100vh", overflow: "hidden", "box-sizing": "border-box", background: "rgba(15,17,21,.92)", color: "#fff", "border-radius": "12px", border: "1px solid rgba(255,255,255,.18)", "box-shadow": "0 8px 30px rgba(0,0,0,.45)", "font-family": FONT });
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
    bar.append(info, select, btn("A−", "Smaller text", () => size(-2)), btn("A+", "Larger text", () => size(2)), btn("–", "Minimize to a small button (Alt+Shift+M)", () => minimize(true)), btn("✕", "Turn captions off", () => send({ k: "off" })));
    box.append(bar, text, status);
    const grips = ["n", "s", "e", "w", "ne", "nw", "se", "sw"].map((edge) => handle(edge, box, text));
    const logo = logoButton();
    root.append(box, ...grips, logo);
    els = { box, grips, logo, bar, info, text, status, select, lines: new Map() };

    // Keep the site's own keyboard and click shortcuts from firing inside the box.
    for (const type of ["click", "dblclick", "mousedown", "pointerdown", "keydown", "keyup", "wheel"]) host.addEventListener(type, (e) => e.stopPropagation());
    let drag = null;
    bar.addEventListener("pointerdown", (e) => {
      if (e.target !== bar && e.target !== info) return;
      const r = box.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      capture(bar, e);
    });
    bar.addEventListener("pointermove", (e) => { if (drag) place(e.clientX - drag.dx, e.clientY - drag.dy); });
    bar.addEventListener("pointerup", () => { if (drag) { drag = null; save(); } });
    addEventListener("resize", () => { if (host.isConnected) restorePlace(); });
    document.addEventListener("fullscreenchange", raise);
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "mousedown", "mouseup", "click", "dblclick"]) addEventListener(type, relay, true);
  }

  // Keeps a drag going when the pointer leaves the element.
  function capture(n, e) { try { n.setPointerCapture(e.pointerId); } catch { /* relay() follows it instead */ } }

  // What the box shrinks to: drag it anywhere, click it to get the captions back.
  function logoButton() {
    const logo = el("button", { display: "none", width: "44px", height: "44px", padding: "0", border: "1px solid rgba(255,255,255,.35)", "border-radius": "12px", background: "#2563eb", "box-shadow": "0 3px 12px rgba(0,0,0,.45)", cursor: "pointer", opacity: "0.85", "touch-action": "none", "line-height": "0" }, { title: "Show captions (drag to move)" });
    logo.setAttribute("aria-label", "Show captions");
    const NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg");
    for (const [k, v] of Object.entries({ viewBox: "6 14 36 24", width: 32, height: 22, fill: "#fff", "aria-hidden": "true" })) svg.setAttribute(k, v);
    svg.style.setProperty("pointer-events", "none");
    for (const [x, y, width] of [[10, 20, 16], [29, 20, 9], [10, 29, 9], [22, 29, 16]]) {
      const r = document.createElementNS(NS, "rect");
      for (const [k, v] of Object.entries({ x, y, width, height: 4, rx: 2 })) r.setAttribute(k, v);
      svg.append(r);
    }
    logo.append(svg);
    let from = null, moved = false;
    logo.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      const r = logo.getBoundingClientRect();
      from = { x: e.clientX, y: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top };
      moved = false;
      capture(logo, e);
    });
    logo.addEventListener("pointermove", (e) => {
      if (!from) return;
      moved = moved || Math.hypot(e.clientX - from.x, e.clientY - from.y) > 4; // a shaky click is still a click
      if (moved) place(e.clientX - from.dx, e.clientY - from.dy);
    });
    const end = () => { if (from && moved) save(); from = null; };
    logo.addEventListener("pointerup", end);
    logo.addEventListener("pointercancel", end);
    logo.addEventListener("click", () => { if (!moved) minimize(false); moved = false; });
    return logo;
  }

  function minimize(on) {
    if (on && saved.mx === undefined) { // the first time, shrink to the corner the button was in
      const r = els.box.getBoundingClientRect();
      saved.mx = r.right - 44; saved.my = r.top;
    }
    saved.min = on;
    showParts();
    restorePlace();
    if (!on) els.text.scrollTop = els.text.scrollHeight;
    save();
  }
  function showParts() {
    els.box.style.display = saved.min ? "none" : "flex";
    for (const g of els.grips) g.style.display = saved.min ? "none" : "block";
    els.logo.style.display = saved.min ? "block" : "none";
  }

  // When a site makes the bare <video> fullscreen, Firefox shows the box but sends its
  // clicks to the video. Catch those and pass them to the part under the pointer.
  // (With Firefox's own video controls on, even this sees nothing: Alt+Shift+M still works.)
  let held = null;
  function relay(e) {
    if (!host?.isConnected || !e.isTrusted || document.fullscreenElement?.localName !== "video") return;
    const over = (n) => { const r = n.getBoundingClientRect(); return r.width && e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom; };
    const buttons = [...els.bar.querySelectorAll("button")];
    const part = held || [els.logo, ...buttons, ...[...els.grips].reverse(), els.bar, els.box].find(over);
    if (!part) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    if (e.type === "click") { if (part === els.logo || buttons.includes(part)) part.click(); return; }
    if (!e.type.startsWith("pointer")) return;
    if (e.type === "pointerdown") held = part;
    part.dispatchEvent(new PointerEvent(e.type, { clientX: e.clientX, clientY: e.clientY, button: e.button, buttons: e.buttons, pointerId: e.pointerId }));
    // Let go only after the click that follows, so it reaches the same part.
    if (e.type === "pointerup" || e.type === "pointercancel") setTimeout(() => { held = null; }, 0);
  }

  // An invisible strip along one edge, or a square on one corner, that resizes the box like a window.
  function handle(edge, box, text) {
    const n = edge.includes("n"), s = edge.includes("s"), e = edge.includes("e"), w = edge.includes("w");
    const corner = edge.length === 2, near = corner ? "-6px" : "-5px", thick = corner ? "16px" : "9px";
    const grip = el("div", {
      position: "absolute", "touch-action": "none", cursor: edge + "-resize",
      top: s ? "auto" : n ? near : "10px", bottom: n ? "auto" : s ? near : "10px",
      left: e ? "auto" : w ? near : "10px", right: w ? "auto" : e ? near : "10px",
      ...(n || s ? { height: thick } : {}), ...(e || w ? { width: thick } : {}),
    });
    let from = null;
    grip.addEventListener("pointerdown", (ev) => {
      if (ev.button) return;
      const r = box.getBoundingClientRect();
      from = { x: ev.clientX, y: ev.clientY, l: r.left, t: r.top, r: r.right, b: r.bottom, pinned: text.scrollHeight - text.scrollTop - text.clientHeight < 40 };
      capture(grip, ev);
      ev.preventDefault();
    });
    grip.addEventListener("pointermove", (ev) => {
      if (!from) return;
      const dx = ev.clientX - from.x, dy = ev.clientY - from.y;
      // The opposite edge stays where it is; the dragged one stops at the window's edge.
      const l = w ? Math.max(0, Math.min(from.l + dx, from.r - MIN_W)) : from.l;
      const t = n ? Math.max(0, Math.min(from.t + dy, from.b - MIN_H)) : from.t;
      const r = e ? Math.min(innerWidth, Math.max(from.r + dx, from.l + MIN_W)) : from.r;
      const b = s ? Math.min(innerHeight, Math.max(from.b + dy, from.t + MIN_H)) : from.b;
      saved.w = r - l; saved.h = b - t;
      box.style.width = saved.w + "px"; box.style.height = saved.h + "px";
      place(l, t);
      if (from.pinned) text.scrollTop = text.scrollHeight;
    });
    const end = () => { if (from) { from = null; save(); } };
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
    return grip;
  }

  let saveTimer;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!host.isConnected) return;
      browser.storage.local.set({ box: saved });
    }, 400);
  }
  function place(x, y) {
    const shown = saved.min ? els.logo : els.box;
    const w = shown.offsetWidth || 440, h = shown.offsetHeight || 200;
    x = Math.max(0, Math.min(x ?? innerWidth - w - 24, innerWidth - w));
    y = Math.max(0, Math.min(y ?? innerHeight - h - 24, innerHeight - h));
    if (saved.min) { saved.mx = x; saved.my = y; } else { saved.x = x; saved.y = y; }
    host.style.setProperty("left", x + "px", "important");
    host.style.setProperty("top", y + "px", "important");
  }
  function restorePlace() { saved.min ? place(saved.mx, saved.my) : place(saved.x, saved.y); }
  function size(d) {
    saved.font = Math.max(12, Math.min(44, (saved.font || 18) + d));
    els.text.style.fontSize = saved.font + "px";
    els.text.scrollTop = els.text.scrollHeight;
    save();
  }
  // Re-entering the top layer puts the box above whatever just went fullscreen.
  // Firefox ignores clicks outside the fullscreen element, so the box moves inside it.
  // A bare <video> or <iframe> can't hold it: see relay().
  function raise() {
    if (!host || !wanted) return;
    const full = document.fullscreenElement;
    const home = full && !/^(video|iframe|canvas|img)$/i.test(full.localName) ? full : document.documentElement;
    if (host.parentNode !== home) home.append(host);
    try { if (host.matches(":popover-open")) host.hidePopover(); host.showPopover(); } catch { /* still visible as a fixed box */ }
    restorePlace();
  }
  let send = () => {}, wanted = false, ready = false;

  async function toggle(on, lang, post) {
    wanted = on;
    if (!on) {
      if (ready && saved.min) { saved.min = false; showParts(); browser.storage.local.set({ box: saved }); } // turning captions on again shows them
      host?.remove();
      return;
    }
    if (!host) {
      send = post;
      build(lang);
      saved = (await browser.storage.local.get("box")).box || {};
      if (saved.w) { els.box.style.width = saved.w + "px"; els.box.style.height = saved.h + "px"; }
      els.text.style.fontSize = (saved.font || 18) + "px";
      showParts();
      ready = true;
    }
    if (ready && wanted && !host.isConnected) {
      if (!document.documentElement) await new Promise((r) => document.addEventListener("DOMContentLoaded", r, { once: true }));
      raise();
    }
  }

  function show({ status, info, lines }) {
    if (!ready || !wanted) return; // until its saved place and size are known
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
  const flip = () => { if (ready && wanted) minimize(!saved.min); };
  return { toggle, show, flip };
})();
