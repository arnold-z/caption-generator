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


class Engine:
    """Every method must be called from the same thread: MLX ties its GPU stream to it."""

    def __init__(self, choice="auto", report=print):
        self.choice, self.report, self.name = choice, report, None

    def load(self):
        name = pick_model() if self.choice == "auto" else self.choice
        while True:
            self.report(f"Loading the {name} speech model (the first time, this is a large download)...")
            seconds = self._load(name)
            print(f"{name}: hears 15 s of audio in {seconds:.2f} s", flush=True)
            smaller = ORDER.index(name) + 1 if name in ORDER else len(ORDER)
            if self.choice != "auto" or seconds < TOO_SLOW or smaller >= len(ORDER):
                break
            name = ORDER[smaller]
        self.name = name

    def _load(self, name):
        import mlx.core as mx
        from mlx_whisper import audio, decoding, load_models

        self.mx, self.audio, self.decoding = mx, audio, decoding
        self.model = None
        self.dtype = mx.float16
        self.model = load_models.load_model(MODELS.get(name, name), self.dtype)
        self.positions = self.model.encoder._positional_embedding
        self.run(np.zeros(RATE * 14, np.float32), "en")  # warm-up
        start = time.perf_counter()
        mx.eval(self._listen(np.random.default_rng(0).normal(0, 0.05, RATE * 14).astype(np.float32)))
        return time.perf_counter() - start

    def _listen(self, samples):
        # Whisper normally pads everything to 30 s. Giving it a shorter window makes
        # each caption two to three times faster with nearly the same result.
        frames = next(n for n in (512, 768, 1500) if n * 320 >= min(len(samples), 1500 * 320))
        self.model.dims.n_audio_ctx = frames
        self.model.encoder._positional_embedding = self.positions[:frames]
        padded = self.audio.pad_or_trim(self.mx.array(samples), frames * 320)
        mel = self.audio.log_mel_spectrogram(padded, n_mels=self.model.dims.n_mels)
        return self.model.encoder(mel[None].astype(self.dtype))

    def run(self, samples, language=None, prior=None):
        """Returns (English text, language, confidence, no-speech chance, language chances)."""
        heard = self._listen(samples)
        chances = {}
        if not language:
            _, found = self.decoding.detect_language(self.model, heard)
            chances = found[0]
            blend = {k: v + (prior or {}).get(k, 0) for k, v in chances.items()}
            language = max(blend, key=blend.get)
        options = self.decoding.DecodingOptions(
            task="transcribe" if language == "en" else "translate",
            language=language,
            without_timestamps=True,
            fp16=self.dtype == self.mx.float16,
            sample_len=min(200, 20 + int(len(samples) / RATE * 12)),  # stops runaway repetition
        )
        r = self.decoding.decode(self.model, heard, options)
        r = r[0] if isinstance(r, list) else r
        return r.text.strip(), language, r.avg_logprob, r.no_speech_prob, chances
