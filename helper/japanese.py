"""Japanese in two steps: write down what was said, then translate it with its context.

Whisper can turn Japanese speech straight into English, but it hears one line at a time. Japanese
often leaves out who is meant, and many words sound the same, so it has to guess. Here each
finished sentence is translated along with the lines before it, the video's title and any names
listed in names.txt.
"""
import re
from pathlib import Path

TRANSLATORS = {
    "2b": "pfnet/plamo-3-translate-2b-MLX-4bit",
    "0.8b": "pfnet/plamo-3-translate-0.8b-MLX-4bit",
}
NAMES_FILE = Path(__file__).resolve().parent.parent / "names.txt"
REMEMBER = 5        # earlier lines the translator sees
RECENT = 45         # seconds after which an earlier line no longer counts
LONGEST = 14        # seconds of speech at most in one caption

# A line that stops on one of these is still going: a particle, a -te form, "but", "because"...
OPEN_END = re.compile(
    r"(て|で|が|を|に|は|も|と|の|へ|や|か[らっ]|けど|けれど|けれども|けども|ので|のに|たら|れば|なら|ながら|"
    r"たり|し|一方|ところ|って|とか|まで|より|という|ていう|っていう|な|く|えっと|えー|あの|その|まあ|なんか)[、,…]*$")
CLOSED_END = re.compile(r"([。？！?!]|です|ます|でした|ました|ません|ください|ですか|ますか|ですね|ますね|ですよ|ますよ|よね|かな|だよ|だね|だった)$")


def unfinished(text):
    text = text.strip()
    if text.endswith(("、", ",", "…")):
        return True
    return bool(text) and not CLOSED_END.search(text) and bool(OPEN_END.search(text))


def plain(text):
    """The translator's control marks must never come from a title or a name."""
    return re.sub(r"<\|.*?\|>", "", text).replace("<|", "").strip()


class Names:
    """names.txt: one "Japanese = English" per line. Edits apply right away."""

    def __init__(self, path=NAMES_FILE):
        self.path, self.stamp, self.pairs = path, None, []

    def read(self):
        try:
            stamp = self.path.stat().st_mtime
        except OSError:
            self.stamp, self.pairs = None, []
            return self.pairs
        if stamp != self.stamp:
            self.stamp, self.pairs = stamp, []
            for line in self.path.read_text("utf-8", "replace").splitlines():
                source, equals, target = line.partition("=")
                if equals and not line.lstrip().startswith("#") and plain(source) and plain(target):
                    self.pairs.append((plain(source), plain(target)))
        return self.pairs


class Translator:
    """PLaMo 3 Translate. Use it from the same thread that loaded it."""

    def __init__(self, size="2b", names=None):
        from mlx_lm import generate, load
        from mlx_lm.sample_utils import make_sampler

        # The model's own repository holds the code for its tokenizer.
        self.model, self.tokenizer = load(TRANSLATORS.get(size, size), trust_remote_code=True,
                                          tokenizer_config={"trust_remote_code": True})
        for mark in ("<|plamo:tag|>", "<|plamo:bos|>"):
            self.tokenizer.add_eos_token(mark)
        self.generate, self.greedy = generate, make_sampler(temp=0)
        self.names = names or Names()
        self("準備ができました。")  # warm-up

    @staticmethod
    def prompt(text, history=(), title="", names=()):
        """dataset, context, earlier lines, names, then the line to translate: the model's own order."""
        parts = ["<|plamo:tag|>dataset<|plamo:msg|>translation"]
        if title:
            parts.append(f"<|plamo:tag|>context<|plamo:msg|>{plain(title)}")
        for source, english in history:
            parts.append(f"<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>ja<|plamo:msg|>{plain(source)}"
                         f"<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>en<|plamo:msg|>{plain(english)}")
        used = [(s, e) for s, e in names if s in text]
        if used:
            parts.append("<|plamo:tag|>glossary" + "".join(f"<|plamo:index|>{s}<|plamo:item|>{e}" for s, e in used))
        parts.append(f"<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>ja<|plamo:msg|>{plain(text)}"
                     "<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>en<|plamo:msg|>")
        return "".join(parts)

    def __call__(self, text, history=(), title=""):
        out = self.generate(self.model, self.tokenizer, sampler=self.greedy, max_tokens=30 + 2 * len(text),
                            prompt=self.prompt(text, history, title, self.names.read()))
        return re.sub(r"\s+", " ", out.split("<|plamo:")[0]).strip()


class Conversation:
    """The Japanese heard in one video: the sentence being put together, and the lines before it."""

    def __init__(self):
        self.title, self.held, self.past = "", None, []
        self.done = {}      # recent translations, so a line shown early isn't translated twice

    def reset(self):
        """Lets go of the sentence being put together, and returns it."""
        held, self.held = self.held, None
        return held

    def earlier(self, start):
        lines = [p for p in self.past if p["end"] <= start + 0.1 and start - p["end"] < RECENT]
        return [(p["source"], p["english"]) for p in lines[-REMEMBER:]]

    def translate(self, translator, source, start):
        key = source, tuple(self.earlier(start)), self.title
        if key not in self.done:
            if len(self.done) > 20:
                self.done.clear()
            self.done[key] = translator(*key)
        return self.done[key]

    def remember(self, piece, english):
        self.past = [p for p in self.past if p["end"] <= piece["start"] or p["start"] >= piece["end"]]
        self.past.append({**piece, "english": english})
        self.past = sorted(self.past, key=lambda p: p["start"])[-200:]

    def hint(self, names):
        """Spellings for Whisper to expect: listed names, the title and the last line."""
        last = self.past[-1]["source"] if self.past else ""
        title = self.title[:80] if re.search(r"[ぁ-ヿ一-鿿]", self.title) else ""  # an English title could turn the output English
        return " ".join(x for x in ("、".join(s for s, _ in names)[-80:], title, last[-60:]) if x)

    def continues(self, piece):
        """Does this piece carry on the sentence being held?"""
        h = self.held
        return bool(h and unfinished(h["source"]) and piece["who"] in (h["who"], None)
                    and -0.2 < piece["start"] - h["end"] < 1.5 and piece["end"] - h["start"] <= LONGEST)

    def join(self, piece):
        if not re.search(r"[、。？！]$", self.held["source"]):
            self.held["source"] += "、"
        self.held["source"] += piece["source"]
        self.held["end"] = piece["end"]
        self.held["shown"] = False
