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
from speakers import Cast, Voices
from speech import Stream, clean

PORT = 47811
NAMES = dict(ar="Arabic", zh="Chinese", nl="Dutch", en="English", fr="French", de="German", el="Greek", he="Hebrew",
             hi="Hindi", id="Indonesian", it="Italian", ja="Japanese", ko="Korean", fa="Persian", pl="Polish",
             pt="Portuguese", ru="Russian", es="Spanish", sv="Swedish", tl="Tagalog", th="Thai", tr="Turkish",
             uk="Ukrainian", ur="Urdu", vi="Vietnamese")


class Helper:
    def __init__(self, engine):
        self.engine = engine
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
                result = await loop.run_in_executor(self.worker, self.caption, s, began)
                if result is None:
                    continue
                busy = True
                if s.language == version[0]:
                    cue, prior = result
                    if cue["final"]:
                        s.finish(cue["start"], cue["end"])
                        s.prior = prior
                        s.rough_end = 0
                    cue["ms"] = round((time.monotonic() - began) * 1000)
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
        waiting, s.waiting = s.waiting, None
        if waiting and waiting[0] == s.cursor:
            job, heard = waiting[1:]
        else:
            job, heard = s.next_job(now), None
        if job is None:
            return None
        a, b, final, audio = job
        if self.voices and final and not heard and a < s.t + 1.5:
            # The viewer is waiting: show the words now, and work out who said them next.
            heard = self.hear(s, audio, a, b)
            s.waiting = s.cursor, job, heard
            return self.cue(s, a, b, False, None, heard), None

        who = None
        if self.voices:
            s.cast = s.cast or Cast(self.voices)
            who, turn = s.cast.first_speaker(audio.samples(a, b), audio.talking(a, b), may_add=final)
            if turn:
                b = float(a + max(turn - 0.05, 0.3))  # the next speaker gets a line of their own
                heard = self.hear(s, audio, a, b, 0)
        heard = heard or self.hear(s, audio, a, b)
        prior = {k: (s.prior.get(k, 0) + v) * 0.6 for k, v in heard[4].items()}
        return self.cue(s, a, b, final, who, heard), prior

    def hear(self, s, audio, a, b, after=0.1):
        samples = audio.samples(a - 0.1, b + after)
        peak = float(abs(samples).max()) or 1
        return self.engine.run(samples * min(20, 0.7 / peak), s.language, s.prior)

    @staticmethod
    def cue(s, a, b, final, who, heard):
        text, lang, confidence, no_speech, _ = heard
        return {"type": "cue", "id": round(a * 100), "start": round(a, 2), "end": round(b, 2), "final": final,
                "text": clean(text, confidence, no_speech, b - a),
                "speaker": None if who is None else f"{id(s)}:{who}",
                "names": {f"{id(s)}:{i}": name for i, name in s.cast.names().items()} if s.cast else {},
                "info": f"{NAMES.get(lang, lang.upper())} → English" if lang != "en" else "English"}


def only_extension(connection, request):
    if not request.headers.get("Origin", "").startswith("moz-extension://"):
        return connection.respond(403, "Only the Firefox extension may connect.\n")


async def main(engine):
    helper = Helper(engine)
    async with websockets.serve(helper.serve_one, "127.0.0.1", PORT, process_request=only_extension,
                                max_size=None, compression=None):
        await helper.work()


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--model", default="auto", help="auto, " + ", ".join(MODELS) + ", or a Hugging Face MLX Whisper repo")
    try:
        asyncio.run(main(Engine(p.parse_args().model)))
    except KeyboardInterrupt:
        pass
    except OSError as e:
        raise SystemExit(f"Couldn't start: {e}\nIs the helper already running in another window?")
