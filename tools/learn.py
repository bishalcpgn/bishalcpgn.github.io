"""Courses for the Learn section: content/learn/<slug>/ -> _site/learn/<slug>/.

Used by tools/blog.py (check, build, serve); there is no separate command.

A course is a folder of static pages with a course.yml (level, order on /learn/, redirects
from old URLs). Its title and description are read from its built home page, so they are
written once, in the course's own manifest. Its own generator, dev/build-static.mjs, writes each page's SEO block,
header, sidebar and footer from assets/js/course.js. blog.py runs that generator when
Node is installed (CI always has it), so the pages can't go live with stale SEO.

What is never deployed: dev/ (simulator tests), docs/, README.md, LICENSE, course.yml and
the course's own 404.html (the site has one).
"""
from __future__ import annotations

import html
import re
import shutil
import subprocess
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path

import yaml

NOT_DEPLOYED = {"dev", "docs", "README.md", "LICENSE", "course.yml", "404.html"}
DESCRIPTION_RANGE = (120, 160)


@dataclass
class Course:
    slug: str
    src: Path
    meta: dict
    issues: list[tuple[str, str]] = field(default_factory=list)

    def _home_meta(self, pattern: str) -> str:
        home = self.src / "index.html"
        m = re.search(pattern, home.read_text(encoding="utf-8")) if home.is_file() else None
        return html.unescape(m.group(1)).strip() if m else ""

    @property
    def title(self) -> str:
        return self._home_meta(r'<meta property="og:site_name" content="([^"]*)"')

    @property
    def description(self) -> str:
        return self._home_meta(r'<meta name="description" content="([^"]*)"')

    @property
    def level(self) -> str:
        return str(self.meta.get("level", "")).strip()

    @property
    def path(self) -> str:
        return f"/learn/{self.slug}/"

    def pages(self) -> list[str]:
        """Site paths of every page to index: the course home, lessons and reference pages."""
        files = [self.src / "index.html", *sorted((self.src / "lessons").glob("*.html")),
                 *sorted((self.src / "reference").glob("*.html"))]
        return [self.path + ("" if f.name == "index.html" and f.parent == self.src else f.relative_to(self.src).as_posix())
                for f in files if f.is_file()]

    def lesson_count(self) -> int:
        return len(list((self.src / "lessons").glob("*.html")))

    def warn(self, msg: str) -> None:
        self.issues.append(("warn", msg))

    def error(self, msg: str) -> None:
        self.issues.append(("error", msg))


def load_courses(learn_dir: Path) -> list[Course]:
    courses = []
    if not learn_dir.is_dir():
        return courses
    for d in sorted(p for p in learn_dir.iterdir() if p.is_dir()):
        meta_file = d / "course.yml"
        if not meta_file.is_file():
            continue
        meta = yaml.safe_load(meta_file.read_text(encoding="utf-8")) or {}
        courses.append(Course(slug=d.name, src=d, meta=meta))
    return sorted(courses, key=lambda c: (c.meta.get("order", 99), c.slug))


def generate(course: Course, quiet: bool = False) -> bool:
    """Run the course's own page generator. Returns False when Node is not installed."""
    script = course.src / "dev" / "build-static.mjs"
    if not script.is_file():
        return True
    node = shutil.which("node")
    if not node:
        return False
    result = subprocess.run([node, str(script)], cwd=course.src, capture_output=True, text=True)
    if result.returncode != 0:
        course.error(f"dev/build-static.mjs failed:\n{result.stderr.strip()}")
    elif not quiet and "0 page(s) rewritten" not in result.stdout:
        print(f"     {course.slug}: {result.stdout.strip()}")
    return True


class _Links(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.links: list[str] = []
        self.ids: list[str] = []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if a.get("id"):
            self.ids.append(a["id"])
        for key in ("href", "src"):
            if a.get(key):
                self.links.append(a[key])


def check_course(course: Course, site_url: str) -> None:
    """Errors stop the build; warnings are printed."""
    if not (course.src / "index.html").is_file():
        course.error("no index.html")
    elif not course.title:
        course.error("index.html: no og:site_name (the course title)")
    lo, hi = DESCRIPTION_RANGE
    for old, new in (course.meta.get("redirects") or {}).items():
        if not str(old).startswith("/") or not str(new).startswith("/"):
            course.error(f"course.yml: redirect paths must start with /: {old} -> {new}")

    for page in course.pages():
        rel = page[len(course.path):] or "index.html"
        f = course.src / rel
        text = f.read_text(encoding="utf-8")
        canonical = re.search(r'<link rel="canonical" href="([^"]+)"', text)
        want = site_url + page
        if not canonical:
            course.error(f"{rel}: no canonical link")
        elif canonical.group(1) != want:
            course.error(f"{rel}: canonical is {canonical.group(1)}, expected {want} (run dev/build-static.mjs)")
        desc = re.search(r'<meta name="description" content="([^"]*)"', text)
        if not desc or not desc.group(1).strip():
            course.error(f"{rel}: no meta description")
        elif not lo <= len(html.unescape(desc.group(1))) <= hi + 5:
            course.warn(f"{rel}: description is {len(html.unescape(desc.group(1)))} characters (aim for {lo}-{hi})")

        parser = _Links()
        parser.feed(text)
        dupes = sorted({i for i in parser.ids if parser.ids.count(i) > 1})
        if dupes:
            course.error(f"{rel}: duplicate ids {', '.join(dupes)}")
        for link in parser.links:
            if re.match(r"^(?:[a-z]+:|//|#|data:)", link):
                continue
            target = link.split("#")[0].split("?")[0]
            if not target:
                continue
            if target.startswith("/"):
                continue  # site-absolute links are checked by the site build, not here
            resolved = (f.parent / target).resolve()
            if resolved.is_dir():
                resolved = resolved / "index.html"
            if not resolved.exists():
                course.error(f"{rel}: broken link {link}")


def copy_course(course: Course, out: Path) -> None:
    dest = out / "learn" / course.slug

    def ignore(folder: str, names: list[str]) -> set[str]:
        return NOT_DEPLOYED & set(names) if Path(folder) == course.src else set()

    shutil.copytree(course.src, dest, ignore=ignore)
    for page in [*sorted((dest / "lessons").glob("*.html")), *sorted((dest / "reference").glob("*.html"))]:
        page.write_text(add_listen(page.read_text(encoding="utf-8")), encoding="utf-8")


# ---------- "Listen" button (site/assets/js/listen.js) ----------
# Blog posts get it from tools/templates/post.html. Course lessons and reference pages get it here,
# when the course is copied into _site/, so a new lesson needs nothing extra. Leave a page out with
# data-listen="off" on its <main>, or a block with data-listen-skip.
LISTEN_HEAD = ('  <link rel="stylesheet" href="/assets/css/listen.css">\n'
               '  <script src="/assets/js/listen.js" defer></script>\n')


def listen_bar(selector: str) -> str:
    """The placeholder listen.js fills in: it stays hidden in browsers that can't speak."""
    return f'<div class="listen" data-listen="{html.escape(selector, quote=True)}" hidden></div>'


def add_listen(page: str, selector: str = "#main") -> str:
    """Add the Listen button under the page's first <h1>, and its script and styles to the <head>."""
    main = re.search(r"<main\b[^>]*>", page)
    if not main or "data-listen" in page or 'data-listen="off"' in main.group(0):
        return page
    h1 = re.compile(r"</h1>", re.I).search(page, main.end())
    if not h1 or "</head>" not in page:
        return page
    page = page[:h1.end()] + "\n" + listen_bar(selector) + page[h1.end():]
    return page.replace("</head>", LISTEN_HEAD + "</head>", 1)


REDIRECT_PAGE = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Moved: {title}</title>
  <link rel="canonical" href="{url}">
  <meta http-equiv="refresh" content="0; url={path}">
</head>
<body>
  <p>This page has moved to <a href="{path}">{url}</a>.</p>
</body>
</html>
"""


def write_redirects(course: Course, out: Path, site_url: str) -> int:
    """A page at each old path that sends visitors and search engines to the new one."""
    n = 0
    for old, new in (course.meta.get("redirects") or {}).items():
        target = out / str(old).lstrip("/")
        if str(old).endswith("/"):
            target = target / "index.html"
        if target.exists():
            course.error(f"redirect {old} would overwrite an existing page")
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(REDIRECT_PAGE.format(title=html.escape(course.title), url=html.escape(site_url + str(new)),
                                               path=html.escape(str(new))),
                          encoding="utf-8")
        n += 1
    return n
