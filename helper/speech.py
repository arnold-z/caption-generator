"""Finds speech in a video's soundtrack and decides which stretch to caption next."""
import re
import zlib
from pathlib import Path

import numpy as np
import onnxruntime

from japanese import Conversation

RATE = 16000
STEP = 512                 # samples per speech decision
SEC = RATE / STEP          # decisions per second
LOOKAHEAD = 60             # caption at most this far ahead of the viewer
BEHIND = 6                 # further behind than this: skip forward to the viewer
STALLED = 1.5              # seconds without new audio before what we have counts as complete


class VoiceDetector:
    """Silero VAD, one instance's state per stretch of audio."""
    session = None

    def __init__(self):
        if VoiceDetector.session is None:
            o = onnxruntime.SessionOptions()
            o.inter_op_num_threads = o.intra_op_num_threads = 1
            VoiceDetector.session = onnxruntime.InferenceSession(
                str(Path(__file__).with_name("silero_vad.onnx")), o, providers=["CPUExecutionProvider"])
        self.state = np.zeros((2, 1, 128), np.float32)
        self.tail = np.zeros(64, np.float32)

    def __call__(self, chunk):
        x = np.concatenate([self.tail, chunk])[None]
        out, self.state = self.session.run(None, {"input": x, "state": self.state, "sr": np.array(RATE, np.int64)})
        self.tail = chunk[-64:]
        return float(out[0, 0])


class Stretch:
    """Unbroken audio from `start` (seconds into the video)."""

    def __init__(self, start, pcm):
        self.start, self.pcm = start, bytearray(pcm)
        self.detector, self.voice = VoiceDetector(), []

    @property
    def end(self):
        return self.start + len(self.pcm) / 2 / RATE

    def samples(self, a, b):
        i, j = (max(0, int((x - self.start) * RATE)) * 2 for x in (a, b))
        return np.frombuffer(bytes(self.pcm[i:j]), "<i2").astype(np.float32) / 32768

    def listen(self, until):
        want = min(int((until - self.start) * SEC), len(self.pcm) // 2 // STEP)
        n = len(self.voice)
        if want > n:
            x = np.frombuffer(bytes(self.pcm[n * STEP * 2:want * STEP * 2]), "<i2").astype(np.float32) / 32768
            for i in range(want - n):
                self.voice.append(self.detector(x[i * STEP:(i + 1) * STEP]))

    def talking(self, a, b):
        """(start, end) of every phrase between a and b, in seconds after a."""
        i0, i1 = (max(0, int((x - self.start) * SEC)) for x in (a, b))
        out, begun, quiet = [], None, 0
        for i, p in enumerate(self.voice[i0:i1] + [0.0] * 5):
            if p > 0.5:
                begun, quiet = i if begun is None else begun, 0
            elif begun is not None:
                quiet += 1
                if quiet == 5:
                    out.append((begun / SEC, (i - 4) / SEC))
                    begun = None
        return out


class Stream:
    """One video being watched."""

    def __init__(self):
        self.stretches, self.done = [], []
        self.t = None
        self.duration = 0
        self.cursor = None
        self.grew = self.now = 0.0
        self.rough_end = 0.0
        self.language = None      # set when the viewer chose one
        self.prior = {}
        self.waiting = None       # words already shown whose speaker isn't known yet
        self.talk = Conversation()
        self.cast = None          # who has spoken so far

    # ---- input ----
    def add(self, start, pcm, now):
        self.grew = now
        end = start + len(pcm) / 2 / RATE
        for s in self.stretches:
            if s.start - 0.05 <= start <= s.end + 0.4:
                if end > s.end:
                    gap = int((start - s.end) * RATE)
                    if gap > 0:
                        s.pcm += bytes(gap * 2)
                    s.pcm += pcm[max(0, -gap) * 2:]
                return
        self.stretches.append(Stretch(start, pcm))
        self.stretches.sort(key=lambda s: s.start)
        while len(self.stretches) > 1 and sum(len(s.pcm) for s in self.stretches) > 400e6:
            self.stretches.remove(max(self.stretches, key=lambda s: abs(s.start - (self.t or 0))))

    def tick(self, t, duration):
        jumped = self.t is None or not -0.5 < t - self.t < 3
        self.t, self.duration = t, duration
        if jumped:
            self.cursor = t - 1.5
            self.rough_end = 0
            self.drop_sentence()
        elif t - self.cursor > BEHIND:
            self.cursor = t - 0.5
        self.skip_done()

    def set_language(self, code):
        new = None if code == "auto" else code
        if new != self.language:
            self.language, self.prior, self.done = new, {}, []
            if self.t is not None:
                self.cursor = self.t - 1.5
                self.waiting = None
                self.talk.reset()

    def drop_sentence(self):
        """After a jump, a sentence still being put together is forgotten, and heard again if needed."""
        held = self.talk.reset()
        if held:
            a, b = held["start"], held["end"]
            self.done = [p for x, y in self.done for p in ((x, min(y, a)), (max(x, b), y)) if p[1] - p[0] > 0.01]

    # ---- choosing work ----
    def finish(self, a, b):
        self.done.append((a, b))
        self.done.sort()
        merged = [self.done[0]]
        for x, y in self.done[1:]:
            if x <= merged[-1][1] + 0.05:
                merged[-1] = (merged[-1][0], max(y, merged[-1][1]))
            else:
                merged.append((x, y))
        self.done = merged
        self.skip_done()

    def skip_done(self):
        for a, b in self.done:
            if a - 0.05 <= self.cursor < b:
                self.cursor = b

    def next_job(self, now):
        """(start, end, final, audio) of the next part to caption, or None."""
        if self.t is None:
            return None
        for _ in range(200):  # each round either returns or moves the cursor forward
            c = self.cursor
            if c > self.t + LOOKAHEAD:
                return None
            s = next((s for s in self.stretches if s.end > c + 0.1), None)
            if s is None:
                return None
            if s.start > c:
                if s.start > self.t + LOOKAHEAD:
                    return None
                # Audio for the gap may still arrive; only skip it once the viewer nears the far side.
                if s.start > c + 2 and s.start > self.t + 5:
                    return None
                c = self.cursor = s.start
            limit = min(s.end, c + 30)
            s.listen(limit)
            base = int((c - s.start) * SEC)
            v = np.array(s.voice[base:int((limit - s.start) * SEC)])
            if len(v) < 4:
                return None
            complete = now - self.grew > STALLED or (self.duration and s.end >= self.duration - 0.6)
            whole = limit < s.end or complete

            loud = np.convolve(v > 0.5, np.ones(4), "valid") >= 4
            if not loud.any():
                keep = 0 if whole else 8
                if len(v) > keep:
                    self.finish(c, c + (len(v) - keep) / SEC + (0.12 if complete and limit == s.end else 0))
                    continue
                return None
            first = int(loud.argmax())
            begin = max(0, first - 7)
            a = c + begin / SEC
            if begin:  # step over the silence, or the cursor would stay stuck in front of it
                self.finish(c, a)
                if begin > 30:
                    continue

            urgent = a < self.t + 1.5
            low, high = (1.2, 5.0) if urgent else (2.0, 9.0)
            cut = self.find_cut(v[first:], low, high, urgent)
            if cut is None:
                if len(v) - first >= high * SEC:
                    lo = first + int(high * 0.6 * SEC)
                    cut = lo - first + int(v[lo:first + int(high * SEC)].argmin())
                elif whole:
                    cut = len(v) - first
            if cut is not None:
                b = c + (first + cut) / SEC
                return a, b, True, s
            # The rest of the sentence hasn't been downloaded. Offer a rough version now.
            if urgent and s.end - a >= 1.0 and s.end - self.rough_end >= 0.8:
                self.rough_end = s.end
                return a, s.end, False, s
            return None
        return None

    @staticmethod
    def find_cut(v, low, high, urgent):
        """Index of a pause to end on. `v` starts at the first spoken sound."""
        quiet, longest, best = 0, 0, None
        for i, p in enumerate(v[:int((high + 0.6) * SEC)]):
            quiet = quiet + 1 if p < 0.35 else 0
            at = i - quiet + 1
            if not quiet or at > high * SEC:
                continue
            middle = at + min(quiet // 3, 5)
            if quiet >= 0.6 * SEC and at >= 0.8 * SEC:
                return middle               # a clear end of sentence
            if at >= low * SEC:
                if urgent and quiet >= 9:
                    return middle           # any breath will do when the viewer is waiting
                if quiet >= 4 and quiet >= longest:
                    longest, best = quiet, middle
        return best if len(v) >= high * SEC else None


BOILERPLATE = re.compile(r"(amara\.org|subtitles? by|subtitled by|transcri(bed|ption) by|translated by)", re.I)
SIGNOFF = re.compile(r"^(thanks?( you)?( (so|very) much)?( for (watching|viewing).*)?|please subscribe.*|(最後まで)?ご(視聴|清聴)(いただき)?(まして)?(、)?(本当に)?ありがとうございま(した|す)|チャンネル登録.*|bye\.?|\W*)[.!。！]*$", re.I)


def clean(text, confidence, no_speech, seconds):
    """Drops what Whisper is known to invent over music and noise."""
    text = re.sub(r"\s+", " ", text).strip()
    if not text or BOILERPLATE.search(text):
        return ""
    if no_speech > 0.6 and confidence < -1 or confidence < -1.6:
        return ""
    if SIGNOFF.match(text) and (no_speech > 0.3 or seconds > 4):
        return ""
    if len(text) > 40 and len(text.encode()) / len(zlib.compress(text.encode())) > 2.4:
        m = re.match(r"(.{3,80}?)(?:[\s,.!?]*\1){2,}", text)
        return m.group(1).strip() if m else ""
    return text
