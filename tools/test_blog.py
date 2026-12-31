"""Tests for the site build. They build a small made-up blog in a temporary folder, never the real one.

    python3 -m unittest discover tools
"""
import html
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image

import blog
import learn


def write_post(folder: Path, title: str, date: str, body: str = "Some text.", **meta) -> None:
    lines = [f"title: {title}", f"description: About {title}", f"date: {date}", "tags: [Testing]"]
    lines += [f"{key}: {value}" for key, value in meta.items()]
    folder.mkdir(parents=True)
    (folder / "index.md").write_text("---\n" + "\n".join(lines) + f"\n---\n\n{body}\n", encoding="utf-8")


class BuildTest(unittest.TestCase):
    def setUp(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.posts, self.out = tmp / "blog", tmp / "_site"
        for name, folder in {"POSTS_DIR": self.posts, "LEARN_DIR": tmp / "learn", "OUT": self.out}.items():
            self.enterContext(mock.patch.object(blog, name, folder))
        write_post(self.posts / "old-post", "Old post", "2026-01-01")
        write_post(self.posts / "part-one", "Part one", "2026-02-01", series="Demo", part=1)
        write_post(self.posts / "part-two", "Part two", "2026-02-01", series="Demo", part=2)
        write_post(self.posts / "new-post", "New post", "2026-03-01")
        write_post(self.posts / "secret-plan", "Secret plan", "2026-04-01", draft="true")

    def files_with(self, text: str) -> list[str]:
        """Built pages, feeds and lists that contain the text."""
        return sorted(str(f.relative_to(self.out)) for f in self.out.rglob("*")
                      if f.suffix in {".html", ".xml", ".txt", ".json"} and text in f.read_text(encoding="utf-8"))

    def test_a_draft_is_nowhere_on_the_site(self):
        self.assertEqual(blog.build(drafts=False, quiet=True), 0)
        self.assertFalse((self.out / "blog/secret-plan").exists())
        self.assertEqual(self.files_with("secret-plan"), [])
        self.assertEqual(self.files_with("Secret plan"), [])

    def test_the_preview_shows_drafts(self):
        self.assertEqual(blog.build(drafts=True, quiet=True), 0)
        self.assertTrue((self.out / "blog/secret-plan/index.html").is_file())

    def test_a_published_post_is_in_every_list(self):
        blog.build(drafts=False, quiet=True)
        for name in ("blog/new-post/index.html", "blog/index.html", "blog/feed.xml", "sitemap.xml", "llms.txt"):
            self.assertIn("/blog/new-post/", (self.out / name).read_text(encoding="utf-8"), name)

    def test_newest_post_first_and_the_latest_part_on_top(self):
        blog.build(drafts=False, quiet=True)
        for name in ("blog/index.html", "blog/feed.xml"):
            page = (self.out / name).read_text(encoding="utf-8")
            order = list(dict.fromkeys(re.findall(r"/blog/(new-post|old-post|part-one|part-two)/", page)))
            self.assertEqual(order, ["new-post", "part-two", "part-one", "old-post"], name)

    def test_only_drawings_on_white_turn_dark(self):
        folder = self.posts / "with-pictures"
        write_post(folder, "With pictures", "2026-05-01", "![A](paper.png)\n\n![B](photo.png)", dark_figures="true")
        for name, colour in {"paper.png": "white", "photo.png": "beige"}.items():
            Image.new("RGB", (40, 30), colour).save(folder / name)
        self.assertEqual(blog.build(drafts=False, quiet=True), 0)
        page = (self.out / "blog/with-pictures/index.html").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r'<img class="drawing" src="([^"]+)"', page), ["paper.webp"])

    def test_a_mistake_in_a_post_stops_the_build_and_keeps_the_last_site(self):
        self.assertEqual(blog.build(drafts=False, quiet=True), 0)
        mistakes = {
            "no title": {"title": '""', "date": "2026-05-01"},
            "wrong date": {"title": "Wrong date", "date": "May 2026"},
            "same title": {"title": "New post", "date": "2026-05-01"},
            "missing picture": {"title": "Missing picture", "date": "2026-05-01", "body": "![A plan](plan.png)"},
            "series without a part": {"title": "No part", "date": "2026-05-01", "series": "Demo"},
        }
        for name, values in mistakes.items():
            with self.subTest(name):
                folder = self.posts / "with-a-mistake"
                write_post(folder, **values)
                self.assertEqual(blog.build(drafts=False, quiet=True), 1)
                self.assertTrue((self.out / "blog/new-post/index.html").is_file())
                (folder / "index.md").unlink()
                folder.rmdir()


class CourseTest(unittest.TestCase):
    def check(self, body: str, description: str = "A course") -> list[str]:
        course = Path(self.enterContext(tempfile.TemporaryDirectory())) / "demo"
        course.mkdir()
        (course / "course.yml").write_text("order: 1\n", encoding="utf-8")
        (course / "index.html").write_text(
            f'<meta property="og:site_name" content="Demo"><meta name="description" content="{description}">'
            f'<link rel="canonical" href="https://example.com/learn/demo/">{body}', encoding="utf-8")
        demo = learn.load_courses(course.parent)[0]
        learn.check_course(demo, "https://example.com")
        return [message for level, message in demo.issues if level == "error"]

    def test_a_good_page_has_no_errors(self):
        self.assertEqual(self.check('<a href="index.html">Home</a>'), [])

    def test_a_broken_link_is_an_error(self):
        self.assertEqual(self.check('<a href="lessons/99-gone.html">Next</a>'), ["index.html: broken link lessons/99-gone.html"])

    def test_a_missing_description_is_an_error(self):
        self.assertEqual(self.check("", description=""), ["index.html: no meta description"])


class TerminalTest(unittest.TestCase):
    """The ```terminal blocks of a post."""

    def boxes(self, session: str) -> list[tuple[str, str]]:
        """(command or output, its text without the prompt), in the order on the page."""
        page = re.sub(r'<span class="terminal__(?:prompt|label)".*?</span>', "", blog.terminal(session))
        return [(kind, html.unescape(re.sub(r"<[^>]+>", "", code)).strip("\n"))
                for kind, code in re.findall(r'<div class="terminal__(cmd|out)[^"]*">(.*?)</div>', page, re.S)]

    def test_commands_and_output_keep_their_text(self):
        self.assertEqual(self.boxes("$ docker build \\\n>   -t notes:v1 .\nDone\n$ echo '<b>' && ls\n<b>"), [
            ("cmd", "docker build \\\n  -t notes:v1 ."), ("out", "Done"), ("cmd", "echo '<b>' && ls"), ("out", "<b>")])

    def test_an_empty_line_starts_a_new_command_box(self):
        self.assertEqual(self.boxes("$ one\n\n$ two"), [("cmd", "one"), ("cmd", "two")])

    def test_the_important_line_is_marked_without_its_sign(self):
        self.assertIn('<mark class="terminal__key">668MB</mark>', blog.terminal("$ docker images\nSIZE\n! 668MB"))

    def test_a_command_without_output_says_so(self):
        self.assertIn("No output", blog.terminal("$ true\n$"))
        self.assertNotIn("No output", blog.terminal("$ ls\na.txt"))


if __name__ == "__main__":
    unittest.main()
