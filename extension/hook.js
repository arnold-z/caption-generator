// Runs inside the page itself, before the page's own scripts.
// Players on YouTube, X, Instagram etc. download audio ahead of time and hand it
// to the browser through SourceBuffer.appendBuffer(). We copy that data as it goes
// past. The player, its sound and its volume are never touched.
(() => {
  if (!window.MediaSource || !window.SourceBuffer) return;
  const channel = new MessageChannel();
  const port = channel.port1;
  document.dispatchEvent(new MessageEvent("live-captions-port", { ports: [channel.port2] }));

  const sources = new WeakMap(); // MediaSource -> id
  const buffers = new WeakMap(); // SourceBuffer -> id, only for those carrying audio
  let next = 1;
  const sourceId = (ms) => sources.get(ms) || (sources.set(ms, next++), sources.get(ms));
  const hasAudio = (mime) => /^audio\//i.test(mime) || /mp4a|opus|vorbis|ac-3|ec-3|flac/i.test(mime);
  const quietly = (fn) => { try { fn(); } catch { /* never break the page */ } };

  const createObjectURL = URL.createObjectURL;
  URL.createObjectURL = function (obj) {
    const url = createObjectURL.apply(this, arguments);
    quietly(() => { if (obj instanceof MediaSource) port.postMessage({ k: "url", url, ms: sourceId(obj) }); });
    return url;
  };

  const { addSourceBuffer } = MediaSource.prototype;
  MediaSource.prototype.addSourceBuffer = function (mime) {
    const sb = addSourceBuffer.apply(this, arguments);
    quietly(() => {
      if (!hasAudio(mime)) return;
      const id = next++;
      buffers.set(sb, id);
      port.postMessage({ k: "buffer", id, ms: sourceId(this), mime: String(mime) });
    });
    return sb;
  };

  const { appendBuffer, abort, changeType } = SourceBuffer.prototype;
  SourceBuffer.prototype.appendBuffer = function (data) {
    const id = buffers.get(this);
    let copy, off;
    if (id) quietly(() => {
      off = this.timestampOffset;
      copy = ArrayBuffer.isView(data)
        ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
        : data.slice(0);
    });
    const result = appendBuffer.apply(this, arguments);
    if (copy) quietly(() => port.postMessage({ k: "data", id, off, data: copy }, [copy]));
    return result;
  };
  SourceBuffer.prototype.abort = function () {
    quietly(() => { const id = buffers.get(this); if (id) port.postMessage({ k: "abort", id }); });
    return abort.apply(this, arguments);
  };
  if (changeType) SourceBuffer.prototype.changeType = function () {
    quietly(() => { const id = buffers.get(this); if (id) port.postMessage({ k: "abort", id }); });
    return changeType.apply(this, arguments);
  };
})();
