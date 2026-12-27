"""Tells voices apart and describes them: Man, Woman, Child, or Man 1 and Man 2.

The label describes how a voice sounds. It says nothing certain about the person, and nobody
is identified: voices are only compared with others in the same video, then forgotten.
"""
from pathlib import Path

import numpy as np

RATE = 16000
MODELS = Path(__file__).with_name("models")
CHANGE = 0.42     # the voice just before and just after a moment are less alike than this: maybe a new speaker
TWINS = 0.68      # two people this alike were one person all along
ENOUGH = 1.2      # seconds of speech needed before someone counts as new
KINDS = ("Man", "Woman", "Child")


def alike_enough(seconds):
    """How alike two voices must be to count as one person. Longer samples match more closely."""
    return float(np.interp(seconds, (0.7, 1.5, 3.0), (0.34, 0.44, 0.56)))


class Voices:
    """The two small models, shared by every video."""

    def __init__(self):
        import sherpa_onnx as so
        self.who = so.SpeakerEmbeddingExtractor(so.SpeakerEmbeddingExtractorConfig(
            model=str(MODELS / "voice-id.onnx"), num_threads=2))
        self.what = so.AudioTagging(so.AudioTaggingConfig(
            model=so.AudioTaggingModelConfig(ced=str(MODELS / "voice-kind.onnx"), num_threads=1),
            labels=str(MODELS / "voice-kind.csv"), top_k=527))

    def fingerprint(self, x):
        s = self.who.create_stream()
        s.accept_waveform(RATE, x)
        s.input_finished()
        e = np.array(self.who.compute(s), np.float32)
        return e / (np.linalg.norm(e) or 1)

    def kind(self, x):
        """How much the voice sounds like a man, a woman and a child."""
        s = self.what.create_stream()
        s.accept_waveform(RATE, x * (0.5 / (float(abs(x).max()) or 1)))
        found = {e.name.split(" ")[0]: e.prob for e in self.what.compute(s) if " speech, " in e.name}
        return np.array([found.get(k, 0) for k in ("Male", "Female", "Child")])


class Person:
    def __init__(self):
        self.sum, self.seconds, self.kinds = 0, 0.0, np.zeros(3)
        self.label = "Speaker"

    @property
    def print(self):
        return self.sum / np.linalg.norm(self.sum)

    def learn(self, fingerprint, seconds):
        self.sum = self.sum + fingerprint * seconds
        self.seconds += seconds

    @property
    def kind(self):
        total = self.kinds.sum()
        if total <= 0:
            return "Speaker"
        man, woman, child = self.kinds / total
        # High adult voices can sound childlike, so "Child" needs strong evidence.
        if child > 0.7:
            return "Child"
        woman += child
        # Men score almost nothing as a woman, while deeper female voices score as both.
        # Once chosen, a label needs clear evidence to change, so it doesn't flicker.
        if not (self.label == "Man" and woman < 0.5 or self.label == "Woman" and man < 0.75):
            self.label = "Man" if man > 0.65 else "Woman" if woman > 0.42 else "Speaker"
        return self.label


class Cast:
    """Everyone heard in one video so far."""

    def __init__(self, voices):
        self.voices, self.people, self.merged = voices, [], {}

    def match(self, fingerprint):
        """(index, likeness) of the closest known person."""
        scores = [-1 if i in self.merged else float(p.print @ fingerprint) for i, p in enumerate(self.people)]
        return (int(np.argmax(scores)), max(scores)) if scores else (None, -1)

    def first_speaker(self, x, talking, may_add=True):
        """Who starts speaking in `x`, and the second at which someone else takes over (or None).

        `talking` is a list of (start, end) seconds with speech, split at every short pause.
        """
        speech = np.concatenate([x[int(a * RATE):int(b * RATE)] for a, b in talking] or [x[:0]])
        length = len(speech) / RATE
        if length < 0.5:
            return None, None
        seen = {}

        def voice(a, b):
            a, b = round(max(0, a), 3), round(min(length, b), 3)
            if (a, b) not in seen:
                seen[a, b] = self.voices.fingerprint(speech[int(a * RATE):int(b * RATE)])
            return seen[a, b]

        def change_at(t):
            return float(voice(t - 1.5, t) @ voice(t, t + 1.5))

        turn = None
        # Rough captions are redone in a moment, so they skip the search and stay fast.
        steps = np.arange(0.75, length - 0.7, 0.5) if may_add else []
        scores = [change_at(t) for t in steps]
        for i, t in enumerate(steps):
            near = scores[max(0, i - 1):i + 2]
            if scores[i] > CHANGE or scores[i] > min(near):
                continue
            t = min((x for x in np.arange(t - 0.375, t + 0.4, 0.125) if 0.6 <= x <= length - 0.6), key=change_at, default=t)
            snapped = self.snap(speech, talking, t)
            t = snapped if 0.5 <= snapped <= length - 0.5 else t
            left, right = voice(max(0, t - 4), t), voice(t, t + 2.5)
            shortest = min(t, length - t, 2.5)
            if float(left @ right) < alike_enough(shortest):
                me, my_score = self.match(left)
                them, their_score = self.match(right)
                if me is None or me != them or min(my_score, their_score) < alike_enough(shortest) + 0.05:
                    turn = t
                    break

        seconds = turn or length
        f = voice(0, seconds)
        who, score = self.match(f)
        if score < alike_enough(seconds):
            if may_add and seconds >= ENOUGH:
                self.people.append(Person())
                who = len(self.people) - 1
            elif score < alike_enough(seconds) - 0.1:
                who = None
        if may_add and who is not None:
            p = self.people[who]
            if seconds >= 0.8:
                p.learn(f, seconds)
            if p.kinds.sum() < 8:
                kinds = self.voices.kind(speech[:int(seconds * RATE)])
                if kinds.sum() > 0.01:
                    p.kinds += kinds / kinds.sum() * min(seconds, 3)
            self.merge(who)
            who = self.merged.get(who, who)
        return who, None if turn is None else self.clock(talking, turn)

    @staticmethod
    def clock(talking, t):
        """Speech-only time back to time in the clip."""
        for a, b in talking:
            if t <= b - a - 1e-6:
                return a + t
            t -= b - a
        return talking[-1][1]

    @staticmethod
    def snap(speech, talking, t):
        """Moves a change of voice to the nearest pause, or else the quietest moment nearby."""
        pauses = np.cumsum([b - a for a, b in talking])[:-1]
        if len(pauses) and abs(pauses - t).min() <= 0.4:
            return float(pauses[abs(pauses - t).argmin()])
        first = int(max(0.3, t - 0.3) * RATE)
        near = speech[first:int((t + 0.3) * RATE)]
        n = RATE // 50
        if len(near) < 3 * n:
            return t
        loudness = np.convolve(np.add.reduceat(near ** 2, np.arange(0, len(near) - n, n)), np.ones(3), "same")
        return (first + (int(loudness[1:-1].argmin()) + 1.5) * n) / RATE

    def merge(self, who):
        """Someone split in two by a noisy start is put back together."""
        for i, p in enumerate(self.people):
            if i != who and i not in self.merged and float(p.print @ self.people[who].print) > TWINS:
                keep, drop = sorted((i, who))
                self.people[keep].sum = self.people[keep].sum + self.people[drop].sum
                self.people[keep].seconds += self.people[drop].seconds
                self.people[keep].kinds += self.people[drop].kinds
                self.merged = {k: keep if v == drop else v for k, v in self.merged.items()} | {drop: keep}
                return

    def names(self):
        """A label for each person. Numbers appear only once two voices share a description."""
        active = [i for i in range(len(self.people)) if i not in self.merged]
        out = {}
        for i in active:
            kind = self.people[i].kind
            alike = [j for j in active if self.people[j].kind == kind]
            out[i] = kind if len(alike) == 1 else f"{kind} {alike.index(i) + 1}"
        return out | {i: out[keep] for i, keep in self.merged.items()}
