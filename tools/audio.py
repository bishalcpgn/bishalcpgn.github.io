"""Recorded audio for the "Listen" button: Piper voices, made on your own computer and committed to git.

    .venv/bin/python tools/blog.py audio          # build, then make audio for new or changed paragraphs
    .venv/bin/python tools/blog.py audio --status # only report which pages are missing audio

How it works
  * Every page with a Listen button (blog posts, course lessons and reference pages) is read from the built
    _site/ with the same rules as site/assets/js/listen.js: title, headings, paragraphs, list items, ...
    but no code, tables, labs or quizzes. Keep the two lists of rules (READ/SKIP) in step.
  * Each block of text becomes one small MP3 clip in content/audio/clips/. Its file name is a hash of the
    voice and the spoken text, so a typo fix only re-records that one paragraph.
  * content/audio/pages/<page>.json lists the page's blocks in order: [key, clip, seconds]. The key is a
    hash of the block's letters and digits, which listen.js computes too, to match clips to paragraphs.
  * The build copies content/audio/ to _site/audio/ and points a page's Listen button at its list. If any
    paragraph of a page has no clip (you edited it and haven't run `audio` yet), that page falls back to the
    browser's own voice and the build prints a warning.

Settings live under `listen:` in content/site.yml; pronunciation fixes in content/audio/pronounce.yml.
Piper and the MP3 encoder are only needed here, never in CI: see docs/guide.md, "Listen button".
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sys
import time
from html.parser import HTMLParser
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
AUDIO_SRC = ROOT / "content" / "audio"
CLIPS = AUDIO_SRC / "clips"
PAGES = AUDIO_SRC / "pages"
VOICES = ROOT / ".cache" / "piper"
URL_BASE = "/audio"

# ---------------------------------------------------------------- reading a page like listen.js does

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}
READ = {"h1", "h2", "h3", "h4", "p", "li", "dt", "dd", "figcaption", "blockquote", "summary"}
SKIP_TAGS = {"pre", "code", "table", "svg", "script", "style", "button", "nav", "form", "iframe"}
SKIP_CLASSES = {"listen", "lab-card", "quiz", "terminal", "crumbs", "tags", "copy-btn", "breadcrumb",
                "lesson-meta", "lesson-foot", "post-head__meta"}


class Node:
    __slots__ = ("tag", "attrs", "children", "parent")

    def __init__(self, tag: str, attrs: dict, parent: "Node | None"):
        self.tag, self.attrs, self.children, self.parent = tag, attrs, [], parent

    @property
    def classes(self) -> set[str]:
        return set((self.attrs.get("class") or "").split())


class Tree(HTMLParser):
    def __init__(self, text: str):
        super().__init__(convert_charrefs=True)
        self.root = Node("#root", {}, None)
        self.stack = [self.root]
        self.feed(text)
        self.close()

    def handle_starttag(self, tag, attrs):
        node = Node(tag, {k: (v if v is not None else "") for k, v in attrs}, self.stack[-1])
        self.stack[-1].children.append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.stack[-1].children.append(Node(tag, {k: v or "" for k, v in attrs}, self.stack[-1]))

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                return

    def handle_data(self, data):
        self.stack[-1].children.append(data)


def is_skip(n: Node, keep_code: bool = False) -> bool:
    if n.tag in SKIP_TAGS and not (keep_code and n.tag == "code"):
        return True
    if n.classes & SKIP_CLASSES:
        return True
    a = n.attrs
    if "hidden" in a or a.get("aria-hidden") == "true" or "data-listen-skip" in a:
        return True
    p = n.parent      # details:not([open]) > :not(summary)
    return bool(p and p.tag == "details" and "open" not in p.attrs and n.tag != "summary")


def walk(n: Node):
    for c in n.children:
        if isinstance(c, Node):
            yield c
            yield from walk(c)


def own_text(n: Node) -> str:
    out: list[str] = []

    def go(x: Node):
        for c in x.children:
            if isinstance(c, str):
                out.append(c)
            elif not (c.tag in READ or is_skip(c, keep_code=True)):
                go(c)
    go(n)
    return " ".join("".join(out).split())


def matches(n: Node, selector: str) -> bool:
    if selector.startswith("#"):
        return n.attrs.get("id") == selector[1:]
    if selector.startswith("."):
        return selector[1:] in n.classes
    return n.tag == selector


def in_skip(n: Node) -> bool:
    x: Node | None = n
    while x is not None and x.tag != "#root":
        if is_skip(x):
            return True
        x = x.parent
    return False


def blocks(page_html: str) -> list[str]:
    """The text blocks listen.js reads on this page, in order ([] if the page has no Listen button)."""
    tree = Tree(page_html)
    nodes = list(walk(tree.root))
    bar = next((n for n in nodes if "data-listen" in n.attrs and n.attrs["data-listen"] != "off"), None)
    if bar is None:
        return []
    root = next((n for n in nodes if matches(n, bar.attrs["data-listen"] or "main")), None)
    if root is None:
        return []
    inside = set(map(id, walk(root)))
    mains = [n for n in nodes if n.tag == "main"]
    h1 = next((n for m in mains[:1] for n in walk(m) if n.tag == "h1"), None) or \
        next((n for n in nodes if n.tag == "h1"), None)
    out = []
    if h1 is not None and id(h1) not in inside and id(h1) != id(root):
        out.append(own_text(h1))
    for n in walk(root):
        if n.tag in READ and not in_skip(n):
            out.append(own_text(n))
    return [t for t in out if t]


def key(text: str) -> str:
    """Hash of a block's letters and digits. listen.js computes exactly the same (FNV-1a, 32 bit)."""
    s = re.sub(r"[^a-z0-9]+", "", text.lower())
    h = 0x811C9DC5
    for ch in s:
        h ^= ord(ch)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return f"{h:08x}-{len(s)}"


# ---------------------------------------------------------------- settings

def settings() -> dict:
    cfg = yaml.safe_load((ROOT / "content" / "site.yml").read_text(encoding="utf-8")).get("listen") or {}
    return {"voice": cfg.get("voice", "en_US-ljspeech-high"), "bitrate": int(cfg.get("bitrate", 48)),
            "length_scale": float(cfg.get("length_scale", 1.0)),
            "sentence_silence": float(cfg.get("sentence_silence", 0.3))}


def pronunciations() -> list[tuple[re.Pattern, str]]:
    f = AUDIO_SRC / "pronounce.yml"
    data = yaml.safe_load(f.read_text(encoding="utf-8")) if f.exists() else {}
    fixes = []
    for k, v in (data or {}).items():
        k = str(k)
        pattern = k[3:] if k.startswith("re:") else rf"(?<![\w/-]){re.escape(k)}(?![\w-])"
        fixes.append((re.compile(pattern), str(v)))
    return fixes


def spoken(text: str, fixes: list[tuple[re.Pattern, str]]) -> str:
    for pattern, say in fixes:
        text = pattern.sub(say, text)
    return text


def clip_name(say: str, cfg: dict) -> str:
    sig = json.dumps([cfg["voice"], cfg["bitrate"], cfg["length_scale"], cfg["sentence_silence"], say])
    return hashlib.sha256(sig.encode()).hexdigest()[:16] + ".mp3"


# ---------------------------------------------------------------- pages

def page_id(f: Path, out: Path) -> str:
    rel = f.relative_to(out).as_posix()
    return rel[: -len("/index.html")] if rel.endswith("/index.html") else rel[: -len(".html")]


def listen_pages(out: Path) -> dict[str, Path]:
    pages = {}
    for f in sorted(out.rglob("*.html")):
        if f.is_relative_to(out / "audio"):
            continue
        text = f.read_text(encoding="utf-8", errors="replace")
        if "data-listen=" in text and 'data-listen="off"' not in text:
            pages[page_id(f, out)] = f
    return pages


def plan(out: Path) -> dict[str, list[tuple[str, str, str]]]:
    """page id -> [(key, clip name, spoken text)] for every page with a Listen button."""
    cfg, fixes = settings(), pronunciations()
    result = {}
    for pid, f in listen_pages(out).items():
        items = []
        for text in blocks(f.read_text(encoding="utf-8")):
            say = spoken(text, fixes)
            items.append((key(text), clip_name(say, cfg), say))
        result[pid] = items
    return result


def manifest_path(pid: str) -> Path:
    return PAGES / f"{pid}.json"


def page_ready(pid: str, items: list[tuple[str, str, str]]) -> bool:
    f = manifest_path(pid)
    if not f.exists():
        return False
    have = {b[0]: b[1] for b in json.loads(f.read_text(encoding="utf-8"))["blocks"]}
    return all(have.get(k) == clip and (CLIPS / clip).exists() for k, clip, _ in items)


# ---------------------------------------------------------------- build step (no Piper needed)

def install(out: Path, quiet: bool = False) -> list[str]:
    """Copy recorded audio into the built site and point each up-to-date page's Listen button at it.
    Returns the pages whose audio is missing or out of date (they keep the browser voice)."""
    pages = plan(out)
    stale = []
    used: set[str] = set()
    for pid, items in pages.items():
        if not items or not page_ready(pid, items):
            stale.append(pid)
            continue
        used.update(clip for _, clip, _ in items)
        dest = out / "audio" / "pages" / f"{pid}.json"
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(manifest_path(pid), dest)
        f = listen_pages_file(out, pid)
        text = f.read_text(encoding="utf-8")
        if "data-listen-audio=" in text:
            continue
        f.write_text(text.replace('data-listen="', f'data-listen-audio="{URL_BASE}/pages/{pid}.json" data-listen="', 1),
                     encoding="utf-8")
    if used:
        (out / "audio" / "clips").mkdir(parents=True, exist_ok=True)
        for clip in used:
            shutil.copy2(CLIPS / clip, out / "audio" / "clips" / clip)
    if stale and not quiet:
        print(f"\nlisten: {len(stale)} page(s) have no recorded audio yet and use the browser voice:")
        for pid in stale[:8]:
            print(f"       {pid}")
        if len(stale) > 8:
            print(f"       ... and {len(stale) - 8} more")
        print("       Record them with:  .venv/bin/python tools/blog.py audio")
    return stale


def listen_pages_file(out: Path, pid: str) -> Path:
    f = out / f"{pid}.html"
    return f if f.exists() else out / pid / "index.html"


# ---------------------------------------------------------------- recording (needs Piper)

_VOICE = None


def _init_worker(model: str, threads: int) -> None:
    global _VOICE
    os.environ["OMP_NUM_THREADS"] = str(threads)
    import warnings
    warnings.filterwarnings("ignore", category=DeprecationWarning)
    import onnxruntime
    from piper_tts import PiperVoice
    opts = onnxruntime.SessionOptions()
    opts.intra_op_num_threads = threads
    opts.inter_op_num_threads = 1
    voice = PiperVoice.load(model)
    voice.session = onnxruntime.InferenceSession(model, sess_options=opts, providers=["CPUExecutionProvider"])
    _VOICE = voice


def _record(job: tuple[str, str, dict]) -> tuple[str, float]:
    import lameenc
    from piper_tts import SynthesisConfig
    say, clip, cfg = job
    voice = _VOICE
    syn = SynthesisConfig(length_scale=cfg["length_scale"], sentence_silence=cfg["sentence_silence"])
    pcm = b"".join(c.audio_int16_bytes for c in voice.synthesize(say, syn_config=syn))
    rate = voice.config.sample_rate
    enc = lameenc.Encoder()
    enc.set_channels(1)
    enc.set_in_sample_rate(rate)
    enc.set_bit_rate(cfg["bitrate"])
    enc.set_quality(2)                      # 2 = high quality, slower encoding
    data = enc.encode(pcm) + enc.flush()
    tmp = CLIPS / (clip + ".part")
    tmp.write_bytes(data)
    tmp.replace(CLIPS / clip)
    return clip, round(len(pcm) / 2 / rate, 2)


def duration(clip: Path) -> float:
    """Length of one of our MP3 clips (constant bit rate), in seconds."""
    return round(clip.stat().st_size * 8 / (settings()["bitrate"] * 1000), 2)


def record(out: Path, only: str | None = None, jobs: int | None = None) -> int:
    try:
        import lameenc  # noqa: F401
        import piper_tts  # noqa: F401
    except ImportError:
        print("Piper isn't installed for this Python. Set it up once (see docs/guide.md, \"Listen button\"):\n"
              "  python3 -m venv .venv\n"
              "  .venv/bin/python -m pip install -r tools/requirements.txt -r tools/requirements-audio.txt\n"
              "then run:  .venv/bin/python tools/blog.py audio")
        return 1
    cfg = settings()
    model = VOICES / f"{cfg['voice']}.onnx"
    if not model.exists():
        print(f"downloading the {cfg['voice']} voice into {model.parent.relative_to(ROOT)}/ (once)")
        VOICES.mkdir(parents=True, exist_ok=True)
        import subprocess
        subprocess.run([sys.executable, "-m", "piper.download_voices", "--data-dir", str(VOICES), cfg["voice"]],
                       check=True)
    pages = plan(out)
    if only:
        pages = {p: v for p, v in pages.items() if only in p}
    CLIPS.mkdir(parents=True, exist_ok=True)
    todo: dict[str, str] = {}
    for items in pages.values():
        for _, clip, say in items:
            if not (CLIPS / clip).exists():
                todo[clip] = say
    words = sum(len(s.split()) for s in todo.values())
    if todo:
        cores = os.cpu_count() or 2
        jobs = jobs or max(1, min(4, cores // 3))
        threads = max(1, cores // jobs)
        print(f"recording {len(todo)} paragraph(s), about {words} words, with {cfg['voice']} "
              f"({jobs} worker(s) x {threads} thread(s)). Ctrl+C is safe: finished clips are kept.")
        from concurrent.futures import ProcessPoolExecutor, as_completed
        start, done, secs = time.time(), 0, 0.0
        with ProcessPoolExecutor(jobs, initializer=_init_worker, initargs=(str(model), threads)) as pool:
            futures = [pool.submit(_record, (say, clip, cfg)) for clip, say in todo.items()]
            for fut in as_completed(futures):
                _, d = fut.result()
                done += 1
                secs += d
                if done % 10 == 0 or done == len(todo):
                    spent = time.time() - start
                    left = spent / done * (len(todo) - done)
                    print(f"  {done}/{len(todo)} clips, {secs / 60:.1f} min of audio, "
                          f"{spent / 60:.1f} min spent, about {left / 60:.0f} min left", flush=True)
    # page lists
    for pid, items in pages.items():
        f = manifest_path(pid)
        f.parent.mkdir(parents=True, exist_ok=True)
        data = {"voice": cfg["voice"], "blocks": [[k, clip, duration(CLIPS / clip)] for k, clip, _ in items]}
        f.write_text(json.dumps(data, separators=(",", ":")) + "\n", encoding="utf-8")
    if not only:
        prune(set(pages))
    return 0


def prune(live_pages: set[str]) -> None:
    """Delete page lists of pages that no longer exist, and clips no page uses any more."""
    for f in PAGES.rglob("*.json"):
        pid = f.relative_to(PAGES).as_posix()[: -len(".json")]
        if pid not in live_pages:
            f.unlink()
    used = set()
    for f in PAGES.rglob("*.json"):
        used.update(b[1] for b in json.loads(f.read_text(encoding="utf-8"))["blocks"])
    removed = 0
    for clip in CLIPS.glob("*"):
        if clip.name not in used:
            clip.unlink()
            removed += 1
    for d in sorted(PAGES.rglob("*"), reverse=True):
        if d.is_dir() and not any(d.iterdir()):
            d.rmdir()
    if removed:
        print(f"removed {removed} clip(s) no page uses any more")


def status(out: Path) -> int:
    pages = plan(out)
    missing = {p: sum(1 for _, c, _ in v if not (CLIPS / c).exists()) for p, v in pages.items()}
    for pid, n in missing.items():
        print(f"{'ok  ' if n == 0 and page_ready(pid, pages[pid]) else 'todo'} {pid}"
              + (f"  ({n} of {len(pages[pid])} paragraphs to record)" if n else ""))
    total = sum(missing.values())
    print(f"\n{total} paragraph(s) to record" if total else "\nall pages have audio")
    return 0
