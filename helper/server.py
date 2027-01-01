"""Caption helper: receives a video's audio from the Firefox extension, returns English captions.

Only this Mac can connect, and only a Firefox extension is accepted. No audio leaves the Mac.
"""
import argparse
import asyncio
import json
import struct
import time
from concurrent.futures import ThreadPoolExecutor

import websockets

from engine import MODELS, Engine
from japanese import LONGEST, unfinished
from speakers import Cast, Voices
from speech import Stream, clean

PORT = 47811
NAMES = dict(ar="Arabic", zh="Chinese", nl="Dutch", en="English", fr="French", de="German", el="Greek", he="Hebrew",
             hi="Hindi", id="Indonesian", it="Italian", ja="Japanese", ko="Korean", fa="Persian", pl="Polish",
             pt="Portuguese", ru="Russian", es="Spanish", sv="Swedish", tl="Tagalog", th="Thai", tr="Turkish",
             uk="Ukrainian", ur="Urdu", vi="Vietnamese")


class Helper:
    def __init__(self, engine, log=False):
        self.engine, self.log = engine, log
        self.worker = ThreadPoolExecutor(1)  # speech model and voice detection share one thread
        self.voices = None
        self.streams = {}
        self.message = "Starting..."
        self.ready = False
        self.wake = asyncio.Event()

    def report(self, text):
        print(text, flush=True)
        self.message = text

    @staticmethod
    def load_voices():
        try:
            return Voices()
        except Exception as e:  # captions matter more than names
            print(f"Speaker names are off: {e}", flush=True)
            return None

    async def serve_one(self, ws):
        stream = self.streams[ws] = Stream()
        shown = None
        try:
            while True:
                status = "" if self.ready else self.message
                if status != shown:
                    shown = status
                    await ws.send(json.dumps({"type": "status", "text": status, "info": f"English captions · {self.engine.name}" if self.ready else ""}))
                try:
                    m = await asyncio.wait_for(ws.recv(), 1)
                except asyncio.TimeoutError:
                    continue
                if isinstance(m, bytes):
                    stream.add(struct.unpack("<d", m[:8])[0], m[8:], time.monotonic())
                else:
                    m = json.loads(m)
                    if m["type"] == "tick":
                        stream.tick(m["t"], m.get("duration") or 0)
                    elif m["type"] == "lang":
                        stream.set_language(m["lang"])
                    elif m["type"] == "about":
                        stream.talk.title = str(m["title"])[:150]
                self.wake.set()
        except websockets.ConnectionClosed:
            pass
        finally:
            self.streams.pop(ws, None)

    async def work(self):
        loop = asyncio.get_running_loop()
        self.engine.report = self.report
        try:
            await loop.run_in_executor(self.worker, self.engine.load)
            self.voices = await loop.run_in_executor(self.worker, self.load_voices)
        except Exception as e:
            self.report(f"The speech model couldn't start: {e}")
            raise
        self.ready = True
        print(f"Ready ({self.engine.name} model). Leave this window open while you watch.", flush=True)
        while True:
            self.wake.clear()
            busy = False
            # Whoever is closest to running out of captions goes first.
            for ws, s in sorted(self.streams.items(), key=lambda x: (x[1].cursor or 0) - (x[1].t or 0)):
                version = (s.language, id(s))
                began = time.monotonic()
                try:
                    result = await loop.run_in_executor(self.worker, self.caption, s, began)
                except Exception as e:  # one bad line must not end the captions
                    print(f"Skipped a line: {type(e).__name__}: {e}", flush=True)
                    s.talk.held = s.waiting = None
                    result = [], (s.cursor, s.cursor + 2), s.prior
                if result is None:
                    continue
                busy = True
                if s.language == version[0]:
                    cues, done, prior = result
                    if done:
                        s.finish(*done)
                        s.prior = prior
                        s.rough_end = 0
                    for cue in cues:
                        try:
                            await ws.send(json.dumps(cue))
                        except websockets.ConnectionClosed:
                            pass
                break
            if not busy:
                try:
                    await asyncio.wait_for(self.wake.wait(), 0.5)
                except asyncio.TimeoutError:
                    pass

    def caption(self, s, now):
        """The next step for one video: (captions to send, stretch now dealt with, language guess), or None."""
        due = self.due(s)
        if due:
            return [due], None, None
        waiting, s.waiting = s.waiting, None
        if waiting and waiting[0] == s.cursor:
            job, heard = waiting[1:]
        else:
            job, heard = s.next_job(now), None
        if job is None:
            return None
        a, b, final, audio = job
        if self.voices and final and not heard and a < s.t + 1.5 and not s.talk.held:
            # The viewer is waiting: show the words now, and work out who said them next.
            heard = self.hear(s, audio, a, b)
            s.waiting = s.cursor, job, heard
            return [self.cue(s, a, b, False, None, heard)], None, None

        who = None
        if self.voices:
            s.cast = s.cast or Cast(self.voices)
            who, turn = s.cast.first_speaker(audio.samples(a, b), audio.talking(a, b), may_add=final)
            if turn:
                b = float(a + max(turn - 0.05, 0.3))  # the next speaker gets a line of their own
                heard = self.hear(s, audio, a, b, 0)
        heard = heard or self.hear(s, audio, a, b)
        prior = {k: (s.prior.get(k, 0) + v) * 0.6 for k, v in heard[4].items()}
        if final and self.two_step(heard):
            return self.sentence(s, a, b, who, heard), (a, b), prior
        cues = self.flush(s) if final else []
        return cues + [self.cue(s, a, b, final, who, heard)], (a, b) if final else None, prior

    # ---- Japanese: put whole sentences together before translating them ----
    def two_step(self, heard):
        return heard[1] == "ja" and getattr(self.engine, "translate", None)

    def sentence(self, s, a, b, who, heard):
        """Adds what was just heard to the sentence in progress; returns captions that are complete."""
        text = clean(heard[0], heard[2], heard[3], b - a)
        piece = {"start": a, "end": b, "who": who, "source": text}
        if not text or (text in s.talk.title and heard[3] > 0.3):  # nothing said, or Whisper repeating its hint
            return []
        cues = []
        if s.talk.continues(piece):
            s.talk.join(piece)
        else:
            cues = self.flush(s)
            s.talk.held = {**piece, "shown": False}
        held = s.talk.held
        if not unfinished(held["source"]) or held["end"] - held["start"] > LONGEST - 1.5:
            cues += self.flush(s)
        return cues

    def due(self, s):
        """The viewer has reached a sentence whose ending isn't in yet: show what there is."""
        held = s.talk.held
        if not held or s.t is None:
            return None
        if s.t > held["end"] + 1:  # nothing followed
            return self.flush(s)[0]
        if held["start"] < s.t + 1 and not held["shown"]:
            held["shown"] = True
            return self.japanese_cue(s, held, False)
        return None

    def flush(self, s):
        held, s.talk.held = s.talk.held, None
        return [self.japanese_cue(s, held, True)] if held else []

    def japanese_cue(self, s, piece, final):
        return self.cue(s, piece["start"], piece["end"], final, piece["who"], (piece["source"], "ja", 0, 0, {}))

    def hear(self, s, audio, a, b, after=0.1):
        samples = audio.samples(a - 0.1, b + after)
        peak = float(abs(samples).max()) or 1
        hint = s.talk.hint(self.engine.translate.names.read()) if getattr(self.engine, "translate", None) else ""
        return self.engine.run(samples * min(20, 0.7 / peak), s.language, s.prior, hint)

    def cue(self, s, a, b, final, who, heard):
        source, lang, confidence, no_speech, _ = heard
        text = clean(source, confidence, no_speech, b - a)
        if text and self.two_step(heard):
            began = time.monotonic()
            text = s.talk.translate(self.engine.translate, text, a)
            if self.log:
                print(f"{a:7.1f}s {'     ' if final else 'rough'} {source}\n{'':15}{text}   ({time.monotonic() - began:.2f} s to translate)", flush=True)
            text = clean(text, 0, 0, b - a)
            if final:
                s.talk.remember({"start": a, "end": b, "who": who, "source": source}, text)
        return {"type": "cue", "id": round(a * 100), "start": round(a, 2), "end": round(b, 2), "final": final,
                "text": text,
                "speaker": None if who is None else f"{id(s)}:{who}",
                "names": {f"{id(s)}:{i}": name for i, name in s.cast.names().items()} if s.cast else {},
                "info": f"{NAMES.get(lang, lang.upper())} → English" if lang != "en" else "English"}


def only_extension(connection, request):
    if not request.headers.get("Origin", "").startswith("moz-extension://"):
        return connection.respond(403, "Only the Firefox extension may connect.\n")


async def main(engine, log=False):
    helper = Helper(engine, log)
    async with websockets.serve(helper.serve_one, "127.0.0.1", PORT, process_request=only_extension,
                                max_size=None, compression=None):
        await helper.work()


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--model", default="auto", help="auto, " + ", ".join(MODELS) + ", or a Hugging Face MLX Whisper repo")
    p.add_argument("--japanese", default="off", choices=["2b", "0.8b", "off"],
                   help="two-step Japanese translator: off (default, Whisper alone), 2b, or 0.8b (faster)")
    p.add_argument("--log", action="store_true", help="print the Japanese that was heard above each translation")
    args = p.parse_args()
    try:
        asyncio.run(main(Engine(args.model, japanese=None if args.japanese == "off" else args.japanese), args.log))
    except KeyboardInterrupt:
        pass
    except OSError as e:
        raise SystemExit(f"Couldn't start: {e}\nIs the helper already running in another window?")
