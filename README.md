# bishalchapagain123.com.np

Personal site, blog and free courses of Bishal Chapagain: plain HTML, CSS and JavaScript, Markdown posts and
one Python build, deployed to GitHub Pages by GitHub Actions.

- **Blog**: `content/blog/<slug>/index.md` → `/blog/<slug>/`
- **Learn**: `content/learn/<slug>/` → `/learn/<slug>/` (first course: Kubernetes Labs)
- **Home page and assets**: `site/`
- **Build**: `tools/blog.py`

## Quick start

Needs Python 3.11+ and Node.js 18+.

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r tools/requirements.txt
python3 tools/blog.py serve        # preview at http://127.0.0.1:8000, rebuilds on save
```

| Command | Use |
|---|---|
| `python3 tools/blog.py new "Title" --slug short-slug` | Start a post (as a draft) |
| `python3 tools/blog.py check` | Run all checks |
| `python3 tools/blog.py build` | Production build into `_site/` |

Push to `main` to deploy. The workflow tests the courses, builds the site and publishes it.

## Documentation

- [Site guide](docs/guide.md): setup, writing posts, courses, publishing, the first-deploy checklist and troubleshooting
- [Writing lessons and labs](content/learn/kubernetes/docs/authoring.md)
- [Simulator internals](content/learn/kubernetes/docs/engine.md)
