#!/usr/bin/env python3
"""Build the site: Markdown posts in content/blog/ + courses in content/learn/ + hand-written pages in site/ -> _site/.

    python3 tools/blog.py new "My post title"   start a post (as a draft)
    python3 tools/blog.py check                 SEO and content checks only
    python3 tools/blog.py serve                 build with drafts, preview at http://127.0.0.1:8000, rebuild on save
    python3 tools/blog.py build                 production build into _site/ (what GitHub Actions deploys)
    .venv/bin/python tools/blog.py audio        record Listen audio for new or changed paragraphs (Piper)

Each post is a folder:  content/blog/<slug>/index.md  plus its images (png, jpg, jpeg, gif, webp).
The folder name is the URL: /blog/<slug>/. See README.md for the front matter.

Each course is a folder:  content/learn/<slug>/  with a course.yml; it is served at /learn/<slug>/.
See tools/learn.py.

Requirements: pip install -r tools/requirements.txt
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import html
import http.server
import itertools
import json
import re
import shutil
import socketserver
import sys
import threading
import time
from dataclasses import dataclass, field
from email.utils import format_datetime
from pathlib import Path

import yaml
from markdown_it import MarkdownIt
from PIL import Image
from pygments import highlight
from pygments.formatters import HtmlFormatter
from pygments.lexers import get_lexer_by_name
from pygments.util import ClassNotFound

import audio
import learn

ROOT = Path(__file__).resolve().parent.parent
CONTENT = ROOT / "content"
POSTS_DIR = CONTENT / "blog"
LEARN_DIR = CONTENT / "learn"
SITE_SRC = ROOT / "site"
TEMPLATES = Path(__file__).resolve().parent / "templates"
OUT = ROOT / "_site"
CACHE = ROOT / ".cache" / "img"

IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
MAX_IMAGE_WIDTH = 1600
OG_WIDTH = 1200
WORDS_PER_MINUTE = 230

CSP_POST = ("default-src 'none'; script-src 'self' https://giscus.app; style-src 'self' https://giscus.app; "
            "frame-src https://giscus.app; img-src 'self' data:; font-src 'self'; media-src 'self'; "
            "connect-src 'self'; base-uri 'none'; "
            "form-action 'none'; upgrade-insecure-requests")
CSP_PAGE = ("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; "
            "base-uri 'none'; form-action 'none'; upgrade-insecure-requests")

MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September",
          "October", "November", "December"]


# ---------------------------------------------------------------- terminal output

COLOR = sys.stdout.isatty()


def paint(code: str, text: str) -> str:
    return f"\033[{code}m{text}\033[0m" if COLOR else text


# ---------------------------------------------------------------- model

@dataclass
class Post:
    slug: str
    folder: Path
    meta: dict
    body_md: str
    issues: list[tuple[str, str]] = field(default_factory=list)   # (level, message)
    html: str = ""
    images: dict[str, tuple[str, int, int]] = field(default_factory=dict)  # src -> (out name, w, h)
    words: int = 0

    @property
    def title(self) -> str:
        return str(self.meta.get("title", "")).strip()

    @property
    def description(self) -> str:
        return " ".join(str(self.meta.get("description", "")).split())

    @property
    def date(self) -> str:
        return str(self.meta.get("date", ""))

    @property
    def updated(self) -> str:
        return str(self.meta.get("updated") or self.date)

    @property
    def tags(self) -> list[str]:
        return [str(t) for t in (self.meta.get("tags") or [])]

    @property
    def keywords(self) -> list[str]:
        return [str(k) for k in (self.meta.get("keywords") or [])]

    @property
    def series(self) -> str:
        """The series this post belongs to, without the word "series" ("Container security")."""
        return str(self.meta.get("series") or "").strip()

    @property
    def series_label(self) -> str:
        """Shown above the title on the site: "Container security series · Part 1"."""
        return f"{self.series} series · Part {self.meta.get('part')}" if self.series else ""

    @property
    def share_title(self) -> str:
        """The title where there is no room for a label: browser tab, search results, shared links and RSS."""
        return f"{self.title} ({self.series}, part {self.meta.get('part')})" if self.series else self.title

    @property
    def draft(self) -> bool:
        return bool(self.meta.get("draft"))

    @property
    def minutes(self) -> int:
        return max(1, -(-self.words // WORDS_PER_MINUTE))

    @property
    def listen(self) -> bool:
        """Show the Listen button (on unless the front matter says listen: false)."""
        return self.meta.get("listen", True) is not False

    @property
    def path(self) -> str:
        return f"/blog/{self.slug}/"

    def warn(self, msg: str) -> None:
        self.issues.append(("warn", msg))

    def error(self, msg: str) -> None:
        self.issues.append(("error", msg))


def load_config() -> dict:
    return yaml.safe_load((CONTENT / "site.yml").read_text(encoding="utf-8"))


FRONT = re.compile(r"\A---\s*\n(.*?)\n---\s*\n", re.S)


def load_posts() -> list[Post]:
    posts = []
    for md in sorted(POSTS_DIR.glob("*/index.md")):
        text = md.read_text(encoding="utf-8")
        m = FRONT.match(text)
        meta = yaml.safe_load(m.group(1)) if m else {}
        body = text[m.end():] if m else text
        for key in ("date", "updated"):
            if isinstance(meta.get(key), (dt.date, dt.datetime)):
                meta[key] = meta[key].isoformat()[:10]
        post = Post(slug=md.parent.name, folder=md.parent, meta=meta or {}, body_md=body)
        if not m:
            post.error("no front matter: the file must start with a --- block (see README.md)")
        posts.append(post)
    # Newest first. Parts of a series that share a date stay in order, with the latest part on top.
    posts.sort(key=lambda p: (p.date, p.meta["part"] if isinstance(p.meta.get("part"), int) else 0), reverse=True)
    return posts


# ---------------------------------------------------------------- markdown

def slugify(text: str) -> str:
    text = re.sub(r"<[^>]+>", "", text).lower()
    text = re.sub(r"[^\w\s-]", "", text)
    return re.sub(r"[\s_-]+", "-", text).strip("-")


CODE_LABELS = {"dockerfile": "Dockerfile", "js": "JavaScript", "bash": "Bash", "text": ""}    # else Pygments' own name


def terminal(session: str) -> str:
    """```terminal  ->  a box with the commands on top and their real output underneath.

    "$ " starts a command, "> " continues it, and anything else is output. "! " marks the output line that matters.
    An empty line between two commands starts a new part, with its own copy button (site.js adds the buttons).
    A last line with only "$" says that the command prints nothing."""
    parts: list[tuple[str, list[str]]] = []         # ("cmd" or "out", lines), in the order they were typed
    typed = session.rstrip("\n").split("\n")
    for i, line in enumerate(typed):
        kind = "cmd" if re.match(r"[$>]( |$)", line) else "out"
        if not line and parts and parts[-1][0] == "cmd" and typed[i + 1:i + 2] and typed[i + 1].startswith("$ "):
            parts.append(("cmd", []))
            continue
        if not parts or parts[-1][0] != kind:
            parts.append((kind, []))
        parts[-1][1].append(line)
    silent = parts[-1][1][-1] == "$"
    if silent:
        parts[-1][1].pop()

    def command_line(line: str) -> str:
        text = html.escape(line[2:], quote=False)
        if line.startswith("$ #"):
            return f'<span class="terminal__note">{text}</span>'
        return f'<span class="terminal__prompt" aria-hidden="true">{"$" if line[0] == "$" else " "} </span>{text}'

    body, command = "", ""
    for kind, lines in parts:
        if kind == "cmd":
            command = next((line for line in lines if not line.startswith("$ #")), lines[0])[2:]
            code = "\n".join(map(command_line, lines))
            label = ""
        else:
            while len(lines) > 1 and not lines[-1].strip():     # the empty line before the next command
                lines.pop()
            code = ""
            for marked, group in itertools.groupby(lines, lambda text: text.startswith("! ")):
                text = "\n".join(html.escape(t[2:] if marked else t, quote=False) for t in group)
                code += f'<mark class="terminal__key">{text}</mark>' if marked else text + "\n"
            label = '<span class="terminal__label">Output</span>'
        name = html.escape(("Command: " if kind == "cmd" else "Output of ") + command, quote=True)
        # A long first line would run under the copy button, so it starts below it.
        wide = " terminal__cmd--long" if kind == "cmd" and len(lines[0]) > 71 else ""
        body += (f'<div class="terminal__{kind}{wide}">{label}'
                 f'<pre tabindex="0" role="group" aria-label="{name}"><code>{code}</code></pre></div>')
    if silent:
        body += '<div class="terminal__out"><span class="terminal__label">No output</span></div>'
    return f'<div class="terminal">{body}</div>\n'


def make_markdown(post: Post) -> MarkdownIt:
    md = MarkdownIt("commonmark", {"html": True}).enable(["table", "strikethrough"])
    seen_ids: dict[str, int] = {}

    def heading_open(self, tokens, idx, options, env):
        tok = tokens[idx]
        base = slugify(tokens[idx + 1].content) or "section"
        n = seen_ids.get(base, 0)
        seen_ids[base] = n + 1
        tok.attrSet("id", base if n == 0 else f"{base}-{n}")
        return self.renderToken(tokens, idx, options, env)

    def image(self, tokens, idx, options, env):
        tok = tokens[idx]
        src = tok.attrGet("src") or ""
        alt = html.escape(md.renderer.renderInlineAsText(tok.children or [], options, env), quote=True)
        title = tok.attrGet("title") or ""
        env["img_count"] = env.get("img_count", 0) + 1
        load = ' fetchpriority="high"' if env["img_count"] == 1 else ' loading="lazy"'
        size = drawing = ""
        if src in post.images:
            if post.meta.get("dark_figures") and on_white(post.folder / src):
                drawing = ' class="drawing"'                    # dark in dark mode, see main.css
            src_out, w, h = post.images[src]
            src, size = src_out, f' width="{w}" height="{h}"'
        cap = f' data-caption="{html.escape(title, quote=True)}"' if title else ""
        return f'<img{drawing} src="{html.escape(src, quote=True)}" alt="{alt}"{size}{load} decoding="async"{cap}>'

    def fence(self, tokens, idx, options, env):
        tok = tokens[idx]
        lang = (tok.info or "").split()[0] if tok.info else ""
        code = tok.content
        if lang == "terminal":
            return terminal(code)
        try:
            lexer = get_lexer_by_name(lang) if lang else None
        except ClassNotFound:
            lexer = None
            post.warn(f"code block language '{lang}' is unknown, so it is not highlighted")
        if lexer:
            body = highlight(code, lexer, HtmlFormatter(nowrap=True, classprefix="hl-"))
        else:
            body = html.escape(code)
        # The label is the file name when the post gives one (```js server.js), else the language.
        name = tok.info.strip()[len(lang):].strip() or CODE_LABELS.get(lang, lexer.name if lexer else lang)
        label = f' data-label="{html.escape(name)}"' if name else ""
        # A long first line would run under the label and the copy button, so it starts below them.
        low = " code-box--low" if len(code.split("\n", 1)[0]) > 64 else ""
        return f'<div class="code-box{low}"{label}><pre class="code"><code>{body}</code></pre></div>\n'

    md.add_render_rule("heading_open", heading_open)
    md.add_render_rule("image", image)
    md.add_render_rule("fence", fence)
    md.add_render_rule("code_block", fence)
    return md


FIGURE = re.compile(r'<p>(<img [^>]*?)(?: data-caption="([^"]*)")?>\s*</p>')


def figures(rendered: str) -> str:
    """A paragraph holding only an image becomes a <figure>; the image's "title" becomes the caption."""
    def fix(m: re.Match) -> str:
        cap = f"<figcaption>{m.group(2)}</figcaption>" if m.group(2) else ""
        return f"<figure>{m.group(1)}>{cap}</figure>"
    rendered = FIGURE.sub(fix, rendered)
    return re.sub(r' data-caption="[^"]*"', "", rendered)   # inline images keep no caption


COMMENT = re.compile(r"<!--.*?-->", re.S)


def referenced_images(body_md: str) -> list[str]:
    body_md = COMMENT.sub("", body_md)
    srcs = re.findall(r"!\[[^\]]*\]\(\s*<?([^)\s>]+)>?", body_md)
    srcs += re.findall(r'<img[^>]+src="([^"]+)"', body_md)
    return [s for s in dict.fromkeys(srcs) if not re.match(r"^(https?:)?//|^data:|^/", s)]


# ---------------------------------------------------------------- images

def cached_convert(src: Path, fmt: str, width: int) -> Path:
    digest = hashlib.sha1(src.read_bytes() + f"{fmt}{width}".encode()).hexdigest()[:16]
    target = CACHE / f"{digest}.{fmt}"
    if not target.exists():
        CACHE.mkdir(parents=True, exist_ok=True)
        with Image.open(src) as im:
            if im.width > width:
                im = im.resize((width, round(im.height * width / im.width)), Image.LANCZOS)
            if fmt == "webp":
                im.save(target, "WEBP", quality=82, method=6)
            else:
                rgba = im.convert("RGBA")
                flat = Image.new("RGB", rgba.size, "white")
                flat.paste(rgba, mask=rgba.split()[3])
                flat.save(target, "JPEG", quality=85, optimize=True, progressive=True)
    return target


def on_white(path: Path) -> bool:
    """A drawing on white: the picture is white in all four corners. A photo or an illustration with its own background
    would look wrong with its colours turned around."""
    with Image.open(path) as im:
        w, h = im.size
        rgb = im.convert("RGB")
        return all(min(rgb.getpixel((x, y))) > 245 for x in (3, w - 4) for y in (3, h - 4))


def prepare_images(post: Post, out_dir: Path | None) -> None:
    """Check every referenced image; when out_dir is given, write WebP copies (and og.jpg) there."""
    refs = referenced_images(post.body_md)
    cover = post.meta.get("cover")
    for src in refs + ([cover] if cover else []):
        path = (post.folder / src).resolve()
        if not path.is_file():
            post.error(f"image not found: {src}")
            continue
        if path.suffix.lower() not in IMAGE_EXT:
            post.error(f"not an image type the build knows: {src}")
            continue
        if src in post.images:
            continue
        with Image.open(path) as im:
            w, h = im.size
        if w > MAX_IMAGE_WIDTH:
            w, h = MAX_IMAGE_WIDTH, round(h * MAX_IMAGE_WIDTH / w)
        name = Path(src).with_suffix(".webp").as_posix()
        post.images[src] = (name, w, h)
        if out_dir:
            target = out_dir / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(cached_convert(path, "webp", MAX_IMAGE_WIDTH), target)
    used = {(post.folder / s).resolve() for s in refs + ([cover] if cover else [])}
    for f in post.folder.rglob("*"):
        if f.suffix.lower() in IMAGE_EXT and f.resolve() not in used:
            post.warn(f"unused image (not published): {f.relative_to(post.folder)}")
    og_src = cover or (refs[0] if refs else None)
    if out_dir and og_src and (post.folder / og_src).is_file():
        shutil.copyfile(cached_convert(post.folder / og_src, "jpg", OG_WIDTH), out_dir / "og.jpg")


# ---------------------------------------------------------------- checks

def check_post(post: Post, all_posts: list[Post]) -> None:
    m = post.meta
    if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", post.slug):
        post.error(f"folder name '{post.slug}' must be lowercase words joined by hyphens (it is the URL)")
    elif len(post.slug) > 60:
        post.warn(f"URL slug is long ({len(post.slug)} chars); 3–6 words reads better in search results")

    if not post.title:
        post.error("front matter: title is missing")
    elif len(post.title) > 65:
        post.warn(f"title is {len(post.title)} chars; Google shows about 60, so lead with the important words")
    if not post.description:
        post.error("front matter: description is missing (it is the snippet Google shows)")
    elif not 70 <= len(post.description) <= 160:
        post.warn(f"description is {len(post.description)} chars; aim for 120–160")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", post.date):
        post.error("front matter: date must look like 2027-01-31")
    elif post.date > dt.date.today().isoformat() and not post.draft:
        post.warn(f"date {post.date} is in the future")
    if m.get("updated") and str(m["updated"]) < post.date:
        post.error("front matter: updated is earlier than date")
    if not post.tags:
        post.warn("no tags: tags group posts into topics on the blog page")
    for t in post.tags:
        for other in all_posts:
            same = [o for o in other.tags if slugify(o) == slugify(t) and o != t]
            if same:
                post.warn(f"tag '{t}' is spelled '{same[0]}' in {other.slug}: use one spelling")
                break
    for key in m:
        if key not in {"title", "description", "date", "updated", "tags", "keywords", "cover", "medium", "draft", "listen",
                       "series", "part", "dark_figures"}:
            post.warn(f"front matter: unknown field '{key}' is ignored")

    part = m.get("part")
    if post.series and not (isinstance(part, int) and part > 0):
        post.error("front matter: a post in a series needs its number, such as 'part: 1'")
    elif part is not None and not post.series:
        post.error("front matter: 'part' needs 'series' as well")

    body = COMMENT.sub("", post.body_md)
    text = re.sub(r"```.*?```", " ", body, flags=re.S)
    post.words = len(re.findall(r"\w+", re.sub(r"!\[[^\]]*\]\([^)]*\)|<[^>]+>", " ", text)))
    if post.words < 300:
        post.warn(f"only {post.words} words; short posts rarely rank")

    headings = [(len(h), t.strip()) for h, t in re.findall(r"^(#{1,6})\s+(.+)$", text, re.M)]
    if any(level == 1 for level, _ in headings):
        post.warn("the body uses '# ': the title is already the page's only H1, start sections at '## '")
    last = 1
    for level, t in headings:
        if level > last + 1:
            post.warn(f"heading level skips from H{last} to H{level} at '{t}'")
        last = level

    alts = re.findall(r"!\[([^\]]*)\]\(\s*<?([^)\s>]+)", body)
    missing = [src for alt, src in alts if not alt.strip()]
    if missing:
        post.warn(f"{len(missing)} image(s) without alt text: {', '.join(missing)}")

    links = re.findall(r"\]\(\s*<?([^)\s>]+)", re.sub(r"!\[[^\]]*\]\([^)]*\)", "", body))
    if not any(l.startswith(("/blog/", "/learn/", "../", f"{CONFIG['url']}/")) for l in links):
        post.warn("no links to your other posts; one or two internal links help readers and search engines")

    kws = post.keywords
    if not kws:
        post.warn("no keywords: list the searches this post should rank for (first one = main keyword)")
    else:
        main = kws[0].lower()
        first_para = next((p for p in re.split(r"\n\s*\n", text) if p.strip() and not p.lstrip().startswith(("#", "!", "<", "```"))), "")
        places = {"title": post.title, "description": post.description, "first paragraph": first_para,
                  "a ## heading": " ".join(t for _, t in headings)}
        absent = [name for name, where in places.items() if main not in where.lower()]
        if absent:
            post.warn(f"main keyword '{kws[0]}' is not in: {', '.join(absent)}")

    for other in all_posts:
        if other is post:
            continue
        if post.title and other.title.lower() == post.title.lower():
            post.error(f"same title as {other.slug}")
        if post.series and (other.series, other.meta.get("part")) == (post.series, part):
            post.error(f"same series and part as {other.slug}")
        if post.description and other.description == post.description:
            post.error(f"same description as {other.slug}")


# ---------------------------------------------------------------- templates

def render(name: str, values: dict) -> str:
    return fill(include((TEMPLATES / name).read_text(encoding="utf-8")), values)


def include(text: str) -> str:
    for _ in range(3):
        text = re.sub(r"\{\{> (\w+)\}\}\n?", lambda m: (TEMPLATES / f"{m.group(1)}.html").read_text(encoding="utf-8"), text)
    return text


def fill(text: str, values: dict) -> str:
    """{{name}} placeholders. Site-wide values (author, year, profile links) are always available."""
    prof = CONFIG.get("profiles", {})
    base = {"author": esc(CONFIG["author"]), "year": dt.date.today().year,
            "linkedin": prof.get("linkedin", ""), "github": prof.get("github", "")}
    values = {**base, **values}
    return re.sub(r"\{\{(\w+)\}\}", lambda m: str(values.get(m.group(1), "")), text)


def fill_includes(path: Path, values: dict) -> None:
    """Put the shared header and footer into a hand-written page in site/ (index.html, 404.html)."""
    page = path.read_text(encoding="utf-8")
    for part in ("header", "footer"):
        partial = fill((TEMPLATES / f"_{part}.html").read_text(encoding="utf-8"), values).rstrip("\n")
        page, n = re.subn(rf"^ *<!-- include:{part}\b[^>]*-->", lambda m: partial, page, flags=re.M)
        if not n:
            raise SystemExit(f"{path.relative_to(OUT)}: <!-- include:{part} --> marker not found")
    path.write_text(page, encoding="utf-8")


def esc(text: str) -> str:
    return html.escape(str(text), quote=True)


def long_date(date: str) -> str:
    y, m, d = date.split("-")
    return f"{int(d)} {MONTHS[int(m) - 1]} {y}"


def short_date(date: str) -> str:
    y, m, _ = date.split("-")
    return f"{MONTHS[int(m) - 1][:3]} {y}"


def ld_json(data: dict) -> str:
    # "</" can't appear inside a <script>, so escape it.
    return '<script type="application/ld+json">' + json.dumps(data, ensure_ascii=False).replace("</", "<\\/") + "</script>"


def seo_block(kind: str, title: str, desc: str, url: str, image: str, w: int, h: int, alt: str, extra: list[str]) -> str:
    author = CONFIG["author"]
    lines = [
        f'<meta name="description" content="{esc(desc)}">',
        f'<meta name="author" content="{esc(author)}">',
        f'<meta property="og:type" content="{kind}">',
        f'<meta property="og:site_name" content="{esc(author)}">',
        '<meta property="og:locale" content="en_US">',
        f'<meta property="og:title" content="{esc(title)}">',
        f'<meta property="og:description" content="{esc(desc)}">',
        f'<meta property="og:url" content="{url}">',
        f'<meta property="og:image" content="{image}">',
        f'<meta property="og:image:width" content="{w}">',
        f'<meta property="og:image:height" content="{h}">',
        f'<meta property="og:image:alt" content="{esc(alt)}">',
        '<meta name="twitter:card" content="summary_large_image">',
        f'<meta name="twitter:title" content="{esc(title)}">',
        f'<meta name="twitter:description" content="{esc(desc)}">',
        f'<meta name="twitter:image" content="{image}">',
        *extra,
    ]
    return "\n".join(f"  {l}" for l in lines)


def breadcrumbs(*items: tuple[str, str]) -> dict:
    return {"@type": "BreadcrumbList", "itemListElement": [
        {"@type": "ListItem", "position": i, "name": n, "item": u} for i, (n, u) in enumerate(items, 1)]}


def tag_path(tag: str) -> str:
    """Each tag has a page listing its posts: /blog/tag/<slug>/."""
    return f"/blog/tag/{slugify(tag)}/"


def all_tags(posts: list[Post]) -> list[tuple[str, list[Post]]]:
    """Tags with their posts, most-used first. Tags are matched by slug, so "AWS security" and
    "aws Security" are one tag; the spelling of the newest post wins."""
    groups: dict[str, list] = {}
    for p in posts:
        for t in p.tags:
            groups.setdefault(slugify(t), [t, []])[1].append(p)
    return sorted(((name, ps) for name, ps in groups.values()), key=lambda g: (-len(g[1]), g[0].lower()))


def topic_nav(posts: list[Post], current: str | None) -> str:
    """The category filter above the post list. current is a tag slug, or None on /blog/.
    Each button is a link to the tag's page; on /blog/ assets/js/site.js filters the list in place instead."""
    tags = all_tags(posts)
    if not tags:
        return ""
    def link(href: str, slug: str, label: str, n: int, here: bool) -> str:
        cur = ' aria-current="page"' if here else ""
        return (f'<li><a class="topic" href="{href}" data-topic="{slug}"{cur}>{esc(label)} '
                f'<span class="topic__n">{n}</span></a></li>')
    items = [link("/blog/", "", "All", len(posts), current is None)]
    items += [link(tag_path(t), slugify(t), t, len(ps), slugify(t) == current) for t, ps in tags]
    status = (f'\n      <p class="topics__status" data-topics-status aria-live="polite">'
              f'{len(posts)} post{"s" if len(posts) != 1 else ""}</p>') if current is None else ""
    return ('    <nav class="topics" aria-labelledby="topics-label"' + (" data-topics" if current is None else "") + '>\n'
            '      <p class="topics__label" id="topics-label">Filter by category</p>\n      <ul role="list">\n        '
            + "\n        ".join(items) + "\n      </ul>" + status + "\n    </nav>")


def post_list_item(p: Post, heading: str, href: str) -> str:
    tags = "".join(f'<a class="tag" href="{tag_path(t)}">{esc(t)}</a>' for t in p.tags)
    slugs = " ".join(slugify(t) for t in p.tags)
    series = f'          <p class="series">{esc(p.series_label)}</p>\n' if p.series else ""
    return (f'      <li class="post" data-post data-tags="{slugs}">\n'
            f'        <p class="post__date mono"><time datetime="{p.date}">{short_date(p.date)}</time></p>\n'
            f'        <div>\n{series}'
            f'          <{heading} class="post__title"><a href="{href}" data-post-title>{esc(p.title)}</a></{heading}>\n'
            f'          <p class="post__excerpt">{esc(p.description)}</p>\n'
            f'          <p class="post__meta"><span>{p.minutes} min read</span>{tags}</p>\n'
            f'        </div>\n'
            f'      </li>')


def related(post: Post, posts: list[Post]) -> str:
    tags = set(post.tags)
    others = sorted((p for p in posts if p is not post), key=lambda p: (len(tags & set(p.tags)), p.date), reverse=True)
    picks = others[: CONFIG["blog"].get("related_posts", 2)]
    if not picks:
        return ""
    items = "\n".join(post_list_item(p, "h3", p.path) for p in picks)
    return ('      <aside class="related" aria-labelledby="related-h">\n'
            '        <h2 class="related__title" id="related-h">Keep reading</h2>\n'
            f'        <ol class="posts" role="list">\n{items}\n        </ol>\n'
            '      </aside>')


# ---------------------------------------------------------------- build

def build_post(post: Post, posts: list[Post]) -> None:
    site, author = CONFIG["url"], CONFIG["author"]
    out_dir = OUT / "blog" / post.slug
    out_dir.mkdir(parents=True, exist_ok=True)
    md = make_markdown(post)
    post.html = figures(md.render(post.body_md))
    url = f"{site}{post.path}"
    if (out_dir / "og.jpg").exists():
        with Image.open(out_dir / "og.jpg") as im:
            image, (w, h) = f"{url}og.jpg", im.size
        alt = f"Cover image for {post.title}"
    else:
        image, w, h, alt = f"{site}/og-image.png", 1200, 630, f"{author}, DevSecOps engineer"
    person = {"@type": "Person", "@id": f"{site}/#person", "name": author, "url": f"{site}/"}
    data = {"@context": "https://schema.org", "@graph": [
        {"@type": "BlogPosting", "@id": f"{url}#post", "headline": post.title, "description": post.description,
         "image": image, "datePublished": post.date, "dateModified": post.updated, "inLanguage": CONFIG["language"],
         "keywords": post.tags + [k for k in post.keywords if k not in post.tags],
         "wordCount": post.words, "timeRequired": f"PT{post.minutes}M",
         "author": person, "publisher": person, "mainEntityOfPage": url,
         "isPartOf": [{"@type": "Blog", "@id": f"{site}/blog/#blog"},
                      *([{"@type": "CreativeWorkSeries", "name": f"{post.series} series"}] if post.series else [])],
         **({"position": post.meta["part"]} if post.series else {}),
         **({"sameAs": post.meta["medium"]} if post.meta.get("medium") else {})},
        breadcrumbs(("Home", f"{site}/"), ("Blog", f"{site}/blog/"), (post.title, url)),
    ]}
    extra = [f'<meta property="article:published_time" content="{post.date}">',
             f'<meta property="article:modified_time" content="{post.updated}">',
             f'<meta property="article:author" content="{site}/">',
             *[f'<meta property="article:tag" content="{esc(t)}">' for t in post.tags]]
    if post.draft:
        extra.insert(0, '<meta name="robots" content="noindex">')
    extra.append(ld_json(data))
    medium = post.meta.get("medium")
    page = render("post.html", {
        "csp": CSP_POST, "title": esc(post.share_title), "url": url, "author": esc(author), "year": dt.date.today().year,
        "seo": seo_block("article", post.share_title, post.description, url, image, w, h, alt, extra),
        "nav_blog": ' aria-current="true"', "slug": post.slug,
        "draft_banner": '    <p class="draft-banner">Draft: only visible in local preview.</p>' if post.draft else "",
        "date": post.date, "date_long": long_date(post.date),
        "updated_html": (f'<span>Updated <time datetime="{post.updated}">{long_date(post.updated)}</time></span>'
                         if post.updated != post.date else ""),
        "minutes": post.minutes, "post_title": esc(post.title),
        "series_html": f'        <p class="series">{esc(post.series_label)}</p>' if post.series else "",
        "listen_head": learn.LISTEN_HEAD.rstrip() if post.listen else "",
        "listen": ("        " + learn.listen_bar(".prose-body")) if post.listen else "",
        "tags_html": "".join(f'<li><a class="tag" href="{tag_path(t)}">{esc(t)}</a></li>' for t in post.tags),
        "body": post.html.rstrip(), "related": related(post, posts),
        "medium_html": f'Also published on <a href="{esc(medium)}">Medium</a>.' if medium else "",
    })
    (out_dir / "index.html").write_text(page, encoding="utf-8")


def build_blog_index(posts: list[Post]) -> None:
    site, author, blog = CONFIG["url"], CONFIG["author"], CONFIG["blog"]
    url = f"{site}/blog/"
    data = {"@context": "https://schema.org", "@graph": [
        {"@type": "Blog", "@id": f"{url}#blog", "name": f"{author}'s blog", "description": blog["description"],
         "url": url, "inLanguage": CONFIG["language"], "author": {"@type": "Person", "@id": f"{site}/#person", "name": author},
         "blogPost": [{"@type": "BlogPosting", "@id": f"{site}{p.path}#post", "headline": p.title,
                       "url": f"{site}{p.path}", "datePublished": p.date} for p in posts]},
        breadcrumbs(("Home", f"{site}/"), ("Blog", url)),
    ]}
    page = render("blog.html", {
        "csp": CSP_PAGE, "title": f"Blog | {esc(author)}", "url": url, "author": esc(author), "year": dt.date.today().year,
        "seo": seo_block("website", f"Blog | {author}", blog["description"], url, f"{site}/og-image.png", 1200, 630,
                         f"{author}, DevSecOps engineer", [ld_json(data)]),
        "nav_blog": ' aria-current="page"', "heading": "Blog", "blog_intro": esc(blog["intro"]),
        "topics": topic_nav(posts, None),
        "posts": "\n".join(post_list_item(p, "h2", f"{p.slug}/") for p in posts),
    })
    (OUT / "blog" / "index.html").write_text(page, encoding="utf-8")


def build_tag_pages(posts: list[Post]) -> list[str]:
    """One page per tag at /blog/tag/<slug>/, listing its posts. Returns their paths for the sitemap."""
    site, author = CONFIG["url"], CONFIG["author"]
    paths = []
    for tag, tagged in all_tags(posts):
        path = tag_path(tag)
        url = f"{site}{path}"
        n = len(tagged)
        desc = f"{n} post{'s' if n != 1 else ''} by {author} on {tag}: " + "; ".join(p.title for p in tagged)
        desc = desc if len(desc) <= 160 else desc[:157].rsplit(" ", 1)[0] + "…"
        data = {"@context": "https://schema.org", "@graph": [
            {"@type": "CollectionPage", "@id": f"{url}#page", "name": f"{tag} | {author}", "url": url,
             "description": desc, "inLanguage": CONFIG["language"], "isPartOf": {"@type": "Blog", "@id": f"{site}/blog/#blog"},
             "mainEntity": {"@type": "ItemList", "itemListElement": [
                 {"@type": "ListItem", "position": i, "url": f"{site}{p.path}"} for i, p in enumerate(tagged, 1)]}},
            breadcrumbs(("Home", f"{site}/"), ("Blog", f"{site}/blog/"), (tag, url)),
        ]}
        page = render("blog.html", {
            "csp": CSP_PAGE, "title": f"{esc(tag)} | {esc(author)}", "url": url,
            "seo": seo_block("website", f"{tag} | {author}", desc, url, f"{site}/og-image.png", 1200, 630,
                             f"{author}, DevSecOps engineer", [ld_json(data)]),
            "nav_blog": ' aria-current="true"', "heading": esc(tag),
            "blog_intro": f"{n} post{'s' if n != 1 else ''} on {esc(tag)}.",
            "topics": topic_nav(posts, slugify(tag)),
            "posts": "\n".join(post_list_item(p, "h2", p.path) for p in tagged),
        })
        out = OUT / path.strip("/")
        out.mkdir(parents=True, exist_ok=True)
        (out / "index.html").write_text(page, encoding="utf-8")
        paths.append(path)
    return paths


def course_card(c: learn.Course, href: str) -> str:
    return (f'      <li class="card">\n'
            f'        <p class="card__eyebrow">{c.lesson_count()} lessons</p>\n'
            f'        <h2 class="card__title"><a href="{href}">{esc(c.title)}</a></h2>\n'
            f'        <p class="card__text">{esc(c.description)}</p>\n'
            f'        <p class="card__meta"><span>{esc(c.level)}</span><span>Hands-on labs</span><span>Free</span></p>\n'
            f'        <p class="card__cta" aria-hidden="true">Start the course →</p>\n'
            f'      </li>')


def build_learn_index(courses: list[learn.Course]) -> None:
    site, author, cfg = CONFIG["url"], CONFIG["author"], CONFIG["learn"]
    url = f"{site}/learn/"
    data = {"@context": "https://schema.org", "@graph": [
        {"@type": "CollectionPage", "@id": f"{url}#page", "name": f"Learn | {author}", "description": cfg["description"],
         "url": url, "inLanguage": CONFIG["language"], "author": {"@type": "Person", "@id": f"{site}/#person", "name": author},
         "mainEntity": {"@type": "ItemList", "itemListElement": [
             {"@type": "ListItem", "position": i, "url": f"{site}{c.path}", "name": c.title}
             for i, c in enumerate(courses, 1)]}},
        breadcrumbs(("Home", f"{site}/"), ("Learn", url)),
    ]}
    page = render("learn.html", {
        "csp": CSP_PAGE, "title": f"Learn | {esc(author)}", "url": url, "author": esc(author), "year": dt.date.today().year,
        "seo": seo_block("website", f"Learn | {author}", cfg["description"], url, f"{site}/og-image.png", 1200, 630,
                         f"{author}, DevSecOps engineer", [ld_json(data)]),
        "nav_learn": ' aria-current="page"', "learn_intro": esc(cfg["intro"]),
        "courses": "\n".join(course_card(c, f"{c.slug}/") for c in courses),
    })
    (OUT / "learn").mkdir(exist_ok=True)
    (OUT / "learn" / "index.html").write_text(page, encoding="utf-8")


def build_home() -> None:
    fill_includes(OUT / "index.html", {"nav_home": ' aria-current="page"'})
    fill_includes(OUT / "404.html", {})
    path = OUT / "index.html"
    page = path.read_text(encoding="utf-8")
    topics = json.dumps(CONFIG.get("topics", []), ensure_ascii=False)
    page = re.sub(r'"knowsAbout": \[[^\]]*\]', lambda m: f'"knowsAbout": {topics}', page)
    path.write_text(page, encoding="utf-8")


def build_feeds(posts: list[Post], courses: list[learn.Course], tag_paths: list[str]) -> None:
    site, author, blog = CONFIG["url"], CONFIG["author"], CONFIG["blog"]
    today = dt.date.today().isoformat()
    # sitemap
    urls = [(f"{site}/", posts[0].updated if posts else today), (f"{site}/blog/", posts[0].updated if posts else today)]
    urls += [(f"{site}{p.path}", p.updated) for p in posts]
    urls += [(f"{site}{path}", None) for path in tag_paths]
    # Course pages carry no lastmod: the build can't know when each page really changed.
    if courses:
        urls.append((f"{site}/learn/", None))
    urls += [(f"{site}{page}", None) for c in courses for page in c.pages()]
    sm = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    sm += [f"  <url>\n    <loc>{u}</loc>\n" + (f"    <lastmod>{d}</lastmod>\n" if d else "") + "  </url>" for u, d in urls]
    (OUT / "sitemap.xml").write_text("\n".join(sm + ["</urlset>", ""]), encoding="utf-8")

    # RSS
    def rfc822(date: str) -> str:
        return format_datetime(dt.datetime.fromisoformat(date).replace(tzinfo=dt.timezone.utc))
    items = []
    for p in posts:
        items.append(
            "    <item>\n"
            f"      <title>{esc(p.share_title)}</title>\n      <link>{site}{p.path}</link>\n"
            f'      <guid isPermaLink="true">{site}{p.path}</guid>\n      <pubDate>{rfc822(p.date)}</pubDate>\n'
            f"      <description>{esc(p.description)}</description>\n"
            + "".join(f"      <category>{esc(t)}</category>\n" for t in p.tags)
            + "    </item>")
    rss = ['<?xml version="1.0" encoding="UTF-8"?>',
           '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">', "  <channel>",
           f"    <title>{esc(author)}'s blog</title>", f"    <link>{site}/blog/</link>",
           f"    <description>{esc(blog['description'])}</description>", f"    <language>{CONFIG['language']}</language>",
           f'    <atom:link href="{site}/blog/feed.xml" rel="self" type="application/rss+xml"/>',
           *( [f"    <lastBuildDate>{rfc822(posts[0].updated)}</lastBuildDate>"] if posts else []),
           *items, "  </channel>", "</rss>", ""]
    (OUT / "blog" / "feed.xml").write_text("\n".join(rss), encoding="utf-8")

    # llms.txt
    prof = CONFIG.get("profiles", {})
    llms = [f"# {author}", "",
            f"> DevSecOps engineer. Writes about: {', '.join(CONFIG.get('topics', []))}.", "",
            "## Pages", "", f"- [Home]({site}/): work, skills, certifications and contact",
            f"- [Blog]({site}/blog/): {blog['description']}",
            *([f"- [Learn]({site}/learn/): {CONFIG['learn']['description']}"] if courses else []),
            "", "## Posts", "",
            *[f"- [{p.share_title}]({site}{p.path}): {p.description}" for p in posts],
            *(["", "## Courses", ""] if courses else []),
            *[f"- [{c.title}]({site}{c.path}): {c.description}" for c in courses],
            "", "## Elsewhere", "",
            *[f"- {k.capitalize()}: {v}" for k, v in prof.items()], ""]
    (OUT / "llms.txt").write_text("\n".join(llms), encoding="utf-8")


# ---------------------------------------------------------------- commands

def collect(drafts: bool) -> tuple[list[Post], list[Post]]:
    posts = load_posts()
    for p in posts:
        check_post(p, posts)
        prepare_images(p, None)
    published = [p for p in posts if drafts or not p.draft]
    return posts, published


NODE_WARNED = False


def collect_courses(quiet: bool = False) -> list[learn.Course]:
    """Regenerate each course's pages (needs Node), then check them."""
    global NODE_WARNED
    courses = learn.load_courses(LEARN_DIR)
    for c in courses:
        if not learn.generate(c, quiet) and not NODE_WARNED:
            NODE_WARNED = True
            print(paint("33", "note: Node is not installed, so course pages are used as committed "
                              "(CI regenerates them on deploy)"))
        learn.check_course(c, CONFIG["url"])
    return courses


def report_courses(courses: list[learn.Course]) -> int:
    errors = 0
    for c in courses:
        name = f"learn/{c.slug}"
        if not c.issues:
            print(f"{paint('32', 'ok  ')} {name}  ({len(c.pages())} pages)")
            continue
        n_err = sum(1 for lvl, _ in c.issues if lvl == "error")
        errors += n_err
        print(f"{paint('31', 'FAIL') if n_err else paint('33', 'warn')} {name}")
        for lvl, msg in dict.fromkeys(c.issues):
            print(f"       {paint('31', 'error') if lvl == 'error' else paint('33', 'warn ')}  {msg}")
    return errors


def report(posts: list[Post]) -> int:
    errors = 0
    for p in posts:
        state = paint("33", " [draft]") if p.draft else ""
        if not p.issues:
            print(f"{paint('32', 'ok  ')} {p.slug}{state}")
            continue
        n_err = sum(1 for lvl, _ in p.issues if lvl == "error")
        errors += n_err
        print(f"{paint('31', 'FAIL') if n_err else paint('33', 'warn')} {p.slug}{state}")
        for lvl, msg in dict.fromkeys(p.issues):
            print(f"       {paint('31', 'error') if lvl == 'error' else paint('33', 'warn ')}  {msg}")
    return errors


def cmd_check(_args) -> int:
    posts, _ = collect(drafts=True)
    errors = report(posts) + report_courses(collect_courses())
    print(paint("31", f"\n{errors} error(s)") if errors else paint("32", "\nno errors"))
    return 1 if errors else 0


def build(drafts: bool, quiet: bool = False) -> int:
    posts, published = collect(drafts)
    courses = collect_courses(quiet)
    errors = 0 if quiet else report(posts) + report_courses(courses)
    if quiet:
        errors = sum(1 for x in [*posts, *courses] for lvl, _ in x.issues if lvl == "error")
    if errors:
        print(paint("31", f"\n{errors} error(s): nothing built. Fix them and run again."))
        return 1
    if OUT.exists():
        shutil.rmtree(OUT)
    shutil.copytree(SITE_SRC, OUT)
    for p in published:
        p.images.clear()
        prepare_images(p, OUT / "blog" / p.slug)
        build_post(p, published)
    (OUT / "blog").mkdir(exist_ok=True)
    build_blog_index(published)
    tag_paths = build_tag_pages(published)
    build_home()
    for c in courses:
        learn.copy_course(c, OUT)
    if courses:
        build_learn_index(courses)
    redirects = sum(learn.write_redirects(c, OUT, CONFIG["url"]) for c in courses)
    redirect_errors = sum(1 for c in courses for lvl, _ in c.issues if lvl == "error")
    if redirect_errors:
        report_courses(courses)
        return 1
    build_feeds(published, courses, tag_paths)
    audio.install(OUT, quiet)
    if not quiet:
        print(paint("32", f"\nbuilt {len(published)} post(s), {len(courses)} course(s) and {redirects} redirect(s) "
                          f"into {OUT.relative_to(ROOT)}/"))
    return 0


def cmd_build(args) -> int:
    return build(drafts=args.drafts)


def cmd_audio(args) -> int:
    # Read pages from a private build, so a running `serve` (which rebuilds _site/ on every save) can't
    # pull the files away mid-run. `serve` and `build` pick the new audio up by themselves.
    # Drafts are recorded too, so the local preview plays the same voice readers will hear.
    global OUT
    site_out, OUT = OUT, ROOT / ".cache" / "audio-build"
    try:
        if build(drafts=True, quiet=True):
            return 1
        if args.status:
            return audio.status(OUT)
        code = audio.record(OUT, only=args.only, jobs=args.jobs)
        if code == 0:
            stale = audio.install(OUT, quiet=True)
            print(f"\naudio ready for {len(audio.listen_pages(OUT)) - len(stale)} of {len(audio.listen_pages(OUT))} "
                  "page(s). Commit content/audio/ with your changes.")
        return code
    finally:
        OUT = site_out


def snapshot() -> dict:
    files = {}
    for base in (CONTENT, SITE_SRC, TEMPLATES):
        for f in base.rglob("*"):
            if f.is_file() and not f.is_relative_to(audio.CLIPS):   # clips change all through a recording
                files[f] = f.stat().st_mtime
    return files


def cmd_serve(args) -> int:
    sys.stdout.reconfigure(line_buffering=True)   # show rebuild output straight away
    build(drafts=True)

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(OUT), **kw)

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def log_message(self, *_):
            pass

        def send_error(self, code, message=None, explain=None):
            if code == 404 and (OUT / "404.html").exists():
                body = (OUT / "404.html").read_bytes()
                self.send_response(404)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            super().send_error(code, message, explain)

    socketserver.TCPServer.allow_reuse_address = True
    server = socketserver.ThreadingTCPServer(("127.0.0.1", args.port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(paint("36", f"\npreview: http://127.0.0.1:{args.port}/   (drafts included; Ctrl+C to stop)"))
    last = snapshot()
    try:
        while True:
            time.sleep(1)
            now = snapshot()
            if now != last:
                last = now
                print(paint("36", f"\n[{time.strftime('%H:%M:%S')}] change detected, rebuilding"))
                try:
                    build(drafts=True)
                except Exception as exc:  # keep serving the last good build
                    print(paint("31", f"build failed: {exc}"))
    except KeyboardInterrupt:
        server.shutdown()
    return 0


NEW_POST = """---
title: {title}
description: One or two sentences, 120–160 characters, that make someone want to click. Google shows this.
date: {date}
# updated: {date}       # set when you revise the post
tags: [Security]
keywords: []            # searches this post should rank for; the first is the main one
# series: Container security   # only for a post in a series, with its number on the next line
# part: 2
# cover: cover.png      # social preview image; defaults to the first image in the post
# medium: https://medium.com/@bishal_cpgn/...   # add after importing to Medium
draft: true             # remove this line to publish
---

Open with the problem, and use your main keyword in this first paragraph.

## First section

<!-- Images: put the file next to this index.md, then:
![Describe what the image shows](diagram.png "Optional caption shown under it")
-->

Link to related posts like this: [What SLSA actually promises](/blog/what-slsa-actually-promises-and-what-it-doesnt/).

```bash
kubectl get pods -A
```
"""


def cmd_new(args) -> int:
    slug = args.slug or slugify(args.title)
    folder = POSTS_DIR / slug
    if folder.exists():
        print(paint("31", f"{folder.relative_to(ROOT)} already exists"))
        return 1
    folder.mkdir(parents=True)
    title = json.dumps(args.title, ensure_ascii=False)
    (folder / "index.md").write_text(NEW_POST.format(title=title, date=dt.date.today().isoformat()), encoding="utf-8")
    print(f"created {(folder / 'index.md').relative_to(ROOT)}  (draft). Next: python3 tools/blog.py serve")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("new", help="start a new post as a draft")
    p.add_argument("title")
    p.add_argument("--slug", help="URL slug (default: made from the title; keep it short)")
    p.set_defaults(func=cmd_new)
    sub.add_parser("check", help="run the SEO and content checks").set_defaults(func=cmd_check)
    p = sub.add_parser("build", help="build the site into _site/")
    p.add_argument("--drafts", action="store_true", help="include drafts")
    p.set_defaults(func=cmd_build)
    p = sub.add_parser("serve", help="build with drafts and preview locally, rebuilding on save")
    p.add_argument("--port", type=int, default=8000)
    p.set_defaults(func=cmd_serve)
    p = sub.add_parser("audio", help="record Listen audio with Piper (run with .venv/bin/python)")
    p.add_argument("--status", action="store_true", help="only list pages that need recording")
    p.add_argument("--only", metavar="TEXT", help="only pages whose path contains TEXT, e.g. 04-pods")
    p.add_argument("--jobs", type=int, help="parallel workers (default: about a third of your CPU cores, max 4)")
    p.set_defaults(func=cmd_audio)
    args = parser.parse_args()
    return args.func(args)


CONFIG = load_config()

if __name__ == "__main__":
    sys.exit(main())
