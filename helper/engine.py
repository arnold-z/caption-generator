"""Speech to English text with Whisper on the Mac's GPU (MLX)."""
import subprocess
import time

import numpy as np

RATE = 16000
MODELS = {  # best first
    "large": "mlx-community/whisper-large-v3-mlx",
    "medium": "mlx-community/whisper-medium-mlx",
    "small": "mlx-community/whisper-small-mlx",
    "base": "mlx-community/whisper-base-mlx",
}
SCRIBE = "mlx-community/whisper-large-v3-turbo"  # writes speech down best for its speed, but can't translate
ORDER = list(MODELS)
TOO_SLOW = 0.7  # seconds to listen to a 15 s stretch before a smaller model is chosen


def pick_model():
    """A starting point from the chip and memory; the speed check has the last word."""
    def sysctl(key):
        return subprocess.run(["sysctl", "-n", key], capture_output=True, text=True).stdout.strip()
    try:
        chip, gb = sysctl("machdep.cpu.brand_string"), int(sysctl("hw.memsize")) / 2**30
    except (OSError, ValueError):
        return "small"
    if gb < 12:
        return "small"
    if gb >= 24 and any(x in chip for x in ("Pro", "Max", "Ultra")):
        return "large"
    return "medium"


class Whisper:
    """One loaded Whisper model."""

    def __init__(self, name):
        import mlx.core as mx
        from mlx_whisper import audio, decoding, load_models

        self.mx, self.audio, self.decoding = mx, audio, decoding
        self.dtype = mx.float16
        self.model = load_models.load_model(MODELS.get(name, name), self.dtype)
        self.positions = self.model.encoder._positional_embedding
        self.write(self.listen(np.zeros(RATE * 14, np.float32)), "en", "transcribe", 14)  # warm-up
        start = time.perf_counter()
        mx.eval(self.listen(np.random.default_rng(0).normal(0, 0.05, RATE * 14).astype(np.float32)))
        self.seconds = time.perf_counter() - start

    def listen(self, samples):
        # Whisper normally pads everything to 30 s. Giving it a shorter window makes
        # each caption two to three times faster with nearly the same result.
        frames = next(n for n in (512, 768, 1500) if n * 320 >= min(len(samples), 1500 * 320))
        self.model.dims.n_audio_ctx = frames
        self.model.encoder._positional_embedding = self.positions[:frames]
        padded = self.audio.pad_or_trim(self.mx.array(samples), frames * 320)
        mel = self.audio.log_mel_spectrogram(padded, n_mels=self.model.dims.n_mels)
        return self.model.encoder(mel[None].astype(self.dtype))

    def languages(self, heard):
        return self.decoding.detect_language(self.model, heard)[1][0]

    def write(self, heard, language, task, seconds, hint=""):
        """Returns (text, confidence, no-speech chance)."""
        r = self.decoding.decode(self.model, heard, self.decoding.DecodingOptions(
            task=task, language=language, prompt=hint or None,
            without_timestamps=True, fp16=self.dtype == self.mx.float16,
            sample_len=min(200, 20 + int(seconds * 12)),  # stops runaway repetition
        ))
        r = r[0] if isinstance(r, list) else r
        return r.text.strip(), r.avg_logprob, r.no_speech_prob


class Engine:
    """Every method must be called from the same thread: MLX ties its GPU stream to it."""

    def __init__(self, choice="auto", report=print, japanese="2b"):
        self.choice, self.report, self.name = choice, report, None
        self.japanese = japanese        # which Japanese translator, or None for Whisper alone
        self.scribe = self.translate = self.direct = None

    def load(self):
        if self.japanese:
            try:
                self.report("Loading the Japanese models (the first time, about 4 GB to download)...")
                from japanese import Translator
                self.scribe = Whisper(SCRIBE)
                self.translate = Translator(self.japanese)
                print(f"Whisper Turbo: hears 15 s of audio in {self.scribe.seconds:.2f} s", flush=True)
                self.name = "Turbo + PLaMo for Japanese"
                return  # the model for other languages loads when one is heard
            except Exception as e:
                self.scribe = self.translate = None
                print(f"Two-step Japanese is off, using Whisper alone: {e}", flush=True)
        self.load_direct()

    def load_direct(self):
        name = pick_model() if self.choice == "auto" else self.choice
        while True:
            self.report(f"Loading the {name} speech model (the first time, this is a large download)...")
            self.direct = None
            self.direct = Whisper(name)
            print(f"{name}: hears 15 s of audio in {self.direct.seconds:.2f} s", flush=True)
            smaller = ORDER.index(name) + 1 if name in ORDER else len(ORDER)
            if self.choice != "auto" or self.direct.seconds < TOO_SLOW or smaller >= len(ORDER):
                break
            name = ORDER[smaller]
        self.name = self.name or name

    def run(self, samples, language=None, prior=None, hint=""):
        """Returns (text, language, confidence, no-speech chance, language chances).

        The text is English, except that Japanese stays Japanese when there is a translator for it.
        """
        seconds = len(samples) / RATE
        model = self.scribe or self.direct
        heard = model.listen(samples)
        chances = {}
        if not language:
            chances = model.languages(heard)
            blend = {k: v + (prior or {}).get(k, 0) for k, v in chances.items()}
            language = max(blend, key=blend.get)
        if self.scribe and language not in ("ja", "en"):
            if not self.direct:
                self.load_direct()
            model, heard = self.direct, self.direct.listen(samples)
        write_down = language == "en" or language == "ja" and self.translate
        text, confidence, no_speech = model.write(heard, language, "transcribe" if write_down else "translate",
                                                  seconds, hint if language == "ja" and self.translate else "")
        return text, language, confidence, no_speech, chances
