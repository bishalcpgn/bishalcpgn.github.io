/*
 * Static build step for the course pages.  tools/blog.py runs it on every site build
 * (when Node is installed; CI always has it), or run it directly from the course folder:
 *
 *   node dev/build-static.mjs
 *
 * GitHub Pages serves the site as plain files, so anything a crawler must see has to be
 * in the HTML already.  This script reads assets/js/course.js (the single source of truth)
 * and writes, into every page, between HTML comment markers so it is re-runnable:
 *
 *   <!-- seo:start --> … <!-- seo:end -->        canonical, Open Graph, Twitter, JSON-LD
 *   <!-- chrome:start --> … <!-- chrome:end -->  header, sidebar and footer, fully linked
 *
 * It also writes assets/search-index.json.  site.js detects the pre-rendered chrome and
 * hydrates it (listeners, active state, progress) instead of building its own.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://bishalchapagain123.com.np/learn/kubernetes';

/* ---------------------------------------------------------------- course manifest */

const COURSE = (() => {
  const src = readFileSync(join(ROOT, 'assets/js/course.js'), 'utf8');
  const sandbox = {};
  new Function('globalThis', src).call(sandbox, sandbox);
  if (!sandbox.COURSE) throw new Error('course.js did not define COURSE');
  return sandbox.COURSE;
})();

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const write = (rel, text) => writeFileSync(join(ROOT, rel), text);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/* Depth-aware relative prefix: lessons/04-pods.html -> "../" */
const prefixFor = (rel) => '../'.repeat(rel.split('/').length - 1);

/* ---------------------------------------------------------------- icons (mirror site.js) */

const ICONS = {
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
};
const icon = (name, cls) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" class="icon${cls ? ' ' + cls : ''}">${ICONS[name]}</svg>`;

/* ---------------------------------------------------------------- chrome markup */

function header(p) {
  return COURSE.headerHtml((path) => p + path);
}

/* Section headings of the page being built: each <section> whose first child is an <h2>,
   targeted by the section's id (lessons) or else the heading's id (reference pages). */
function headings(html) {
  const out = [];
  for (const m of html.matchAll(/<section([^>]*)>\s*<h2([^>]*)>([\s\S]*?)<\/h2>/g)) {
    const id = (m[1].match(/\sid="([^"]+)"/) || m[2].match(/\sid="([^"]+)"/) || [])[1];
    if (id) out.push({ id, text: m[3].replace(/<[^>]+>/g, '').trim() });
  }
  return out;
}

const tocItems = (html) =>
  headings(html).map((h) => `<li><a href="#${h.id}" data-toc-for="${h.id}">${h.text}</a></li>`);

/* The in-sidebar table of contents, nested under the current page's entry. */
function tocFor(html) {
  const out = tocItems(html);
  return out.length ? `<ol class="side-toc" aria-label="On this page">${out.join('')}</ol>` : '';
}

/* The same headings again, as the right-hand rail shown above 1280px. */
function pageToc(html) {
  const items = tocItems(html);
  if (!items.length) return '';
  return `<aside class="page-toc" aria-label="On this page">` +
    `<p class="page-toc-title">On this page</p><ol>${items.join('')}</ol></aside>`;
}

function sidebar(p, currentId, kind, pageHtml, refId) {
  const firstRef = COURSE.reference[0];
  let out = `<nav class="sidebar" id="course-nav" aria-label="Course">` +
    `<div class="sidebar-top"><span class="sidebar-top-title">Course menu</span>` +
    `<button type="button" class="icon-btn sidebar-close" aria-label="Close course menu">${icon('close')}</button></div>` +
    `<div class="sidebar-scroll">` +
    `<ul class="sidebar-main-links">` +
    `<li><a href="${p}index.html">${esc(COURSE.brand)}</a></li>` +
    `<li><a href="${p}${firstRef.file}">Reference</a></li></ul>` +
    `<div class="sidebar-progress"></div>`;

  for (const track of COURSE.tracks) {
    const id = 'side-track-' + track.id;
    out += `<div class="side-track"><p class="side-track-title" id="${id}">${esc(track.title)}</p>` +
      `<ol class="side-lessons" aria-labelledby="${id}">`;
    for (const lesson of COURSE.lessons.filter((l) => l.track === track.id)) {
      const cur = lesson.id === currentId;
      out += `<li><a class="side-lesson${cur ? ' is-current' : ''}" href="${p}${lesson.file}"` +
        ` data-lesson-link="${lesson.id}"${cur ? ' aria-current="page"' : ''}>` +
        `<span class="side-num">${lesson.n}</span>` +
        `<span class="side-title">${esc(lesson.title)}</span>` +
        `<span class="side-state"></span></a>${cur ? tocFor(pageHtml) : ''}</li>`;
    }
    out += `</ol></div>`;
  }

  /* Reference: section 6, after the five lesson tracks, in the same list style (6.1, 6.2, …). */
  const refTrack = COURSE.referenceTrack;
  const section = COURSE.tracks.length + 1;
  const refLabel = 'side-track-' + refTrack.id;
  out += `<div class="side-track"><p class="side-track-title" id="${refLabel}">${esc(refTrack.title)}</p>` +
    `<ol class="side-lessons" aria-labelledby="${refLabel}">`;
  COURSE.reference.forEach((ref, i) => {
    const cur = kind === 'reference' && ref.id === refId;
    out += `<li><a class="side-lesson${cur ? ' is-current' : ''}" href="${p}${ref.file}"` +
      ` data-ref-link="${ref.id}"${cur ? ' aria-current="page"' : ''}>` +
      `<span class="side-num">${section}.${i + 1}</span>` +
      `<span class="side-title">${esc(ref.title)}</span>` +
      `<span class="side-state"></span></a>${cur ? tocFor(pageHtml) : ''}</li>`;
  });
  out += `</ol></div></div></nav>`;
  return out;
}

function footer() {
  return COURSE.footerHtml();
}

/* ---------------------------------------------------------------- SEO head block */

function seoBlock({ rel, title, description, kind, lesson }) {
  const canonical = `${SITE}/${rel === 'index.html' ? '' : rel}`;
  const ogImage = `${SITE}/assets/img/og-default.png`;
  let ld;

  if (kind === 'lesson' && lesson) {
    ld = {
      '@context': 'https://schema.org', '@type': 'LearningResource',
      name: lesson.title, description, url: canonical,
      educationalLevel: lesson.level, timeRequired: `PT${lesson.minutes}M`,
      learningResourceType: 'Interactive lesson with hands-on lab',
      teaches: lesson.summary, inLanguage: 'en',
      isPartOf: { '@type': 'Course', name: COURSE.brand, url: `${SITE}/`,
        provider: { '@type': 'Person', '@id': `${COURSE.site}/#person`, name: COURSE.owner, url: `${COURSE.site}/` } },
      author: { '@type': 'Person', '@id': `${COURSE.site}/#person`, name: COURSE.owner, url: `${COURSE.site}/` },
    };
  } else if (rel === 'index.html') {
    ld = {
      '@context': 'https://schema.org', '@type': 'Course',
      name: COURSE.brand, description, url: `${SITE}/`, inLanguage: 'en',
      provider: { '@type': 'Person', '@id': `${COURSE.site}/#person`, name: COURSE.owner, url: `${COURSE.site}/` },
      hasPart: COURSE.lessons.map((l) => ({ '@type': 'LearningResource', name: l.title, url: `${SITE}/${l.file}` })),
      hasCourseInstance: {
        '@type': 'CourseInstance', courseMode: 'online',
        courseWorkload: `PT${COURSE.lessons.reduce((n, l) => n + l.minutes, 0)}M`,
      },
      numberOfCredits: COURSE.lessons.length,
    };
  } else {
    ld = { '@context': 'https://schema.org', '@type': 'WebPage',
      name: title, description, url: canonical, inLanguage: 'en',
      isPartOf: { '@type': 'WebSite', name: COURSE.brand, url: `${SITE}/` } };
  }

  const crumbs = kind === 'lesson' && lesson
    ? { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Lessons', item: `${SITE}/` },
        { '@type': 'ListItem', position: 2, name: (COURSE.tracks.find((t) => t.id === lesson.track) || {}).title, item: `${SITE}/#track-${lesson.track}` },
        { '@type': 'ListItem', position: 3, name: lesson.title, item: canonical },
      ] }
    : kind === 'reference'
      ? { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Lessons', item: `${SITE}/` },
          { '@type': 'ListItem', position: 2, name: COURSE.referenceTrack.title, item: `${SITE}/#track-${COURSE.referenceTrack.id}` },
          { '@type': 'ListItem', position: 3, name: title.split(' · ')[0], item: canonical },
        ] }
      : null;

  return [
    '<!-- seo:start -->',
    `<link rel="canonical" href="${canonical}">`,
    `<meta property="og:type" content="${kind === 'lesson' ? 'article' : 'website'}">`,
    `<meta property="og:site_name" content="${esc(COURSE.brand)}">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(description)}">`,
    `<meta property="og:url" content="${canonical}">`,
    `<meta property="og:image" content="${ogImage}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${esc(title)}">`,
    `<meta name="twitter:description" content="${esc(description)}">`,
    `<meta name="twitter:image" content="${ogImage}">`,
    `<meta name="robots" content="index,follow,max-image-preview:large">`,
    `<meta name="author" content="${esc(COURSE.owner)}">`,
    `<script type="application/ld+json">${JSON.stringify(ld)}</script>`,
    crumbs ? `<script type="application/ld+json">${JSON.stringify(crumbs)}</script>` : null,
    '<!-- seo:end -->',
  ].filter(Boolean).join('\n  ');
}

/* ---------------------------------------------------------------- page rewriting */

function splice(html, startMark, endMark, payload, fallbackInsert) {
  const a = html.indexOf(startMark);
  if (a >= 0) {
    const b = html.indexOf(endMark, a);
    return html.slice(0, a) + payload + html.slice(b + endMark.length);
  }
  return fallbackInsert(html, payload);
}

function applySeo(html, meta) {
  const payload = seoBlock(meta);
  html = html.replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(meta.description)}">`);
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${esc(meta.title)}</title>`);
  return splice(html, '<!-- seo:start -->', '<!-- seo:end -->', payload,
    (h, p) => h.replace(/\n?<\/head>/, `\n  ${p}\n</head>`));
}

function applyChrome(html, { rel, kind, lessonId, refId }) {
  const p = prefixFor(rel);
  /* Lessons and reference pages share one layout: sidebar, content, "On this page" rail. */
  const withLayout = kind === 'lesson' || kind === 'reference';
  const head = header(p);
  const side = sidebar(p, lessonId, kind, html, refId);
  const foot = footer();
  const skip = '<a class="skip-link" href="#main">Skip to content</a>';

  /* Strip any chrome a previous run wrote, so the build is idempotent. */
  html = html.replace(/<!-- chrome:start -->[\s\S]*?<!-- chrome:end -->\n?/g, '');
  html = html.replace(/<!-- chrome:foot:start -->[\s\S]*?<!-- chrome:foot:end -->\n?/g, '');
  html = html.replace(/<aside class="page-toc"[\s\S]*?<\/aside>\n?/g, '');
  html = html.replace(/<div class="page-layout">\s*/g, '').replace(/\s*<\/div>(\s*<!-- \/page-layout -->)/g, '$1');
  html = html.replace(/\s*<!-- \/page-layout -->/g, '');

  const top = `<!-- chrome:start -->\n${skip}\n${head}\n${withLayout ? '<div class="page-layout">\n' + side : side}\n<!-- chrome:end -->`;
  html = html.replace(/(<body[^>]*>)/, `$1\n${top}`);

  if (withLayout) {
    const rail = pageToc(html);
    html = html.replace(/<\/main>/, `</main>\n${rail}\n</div><!-- /page-layout -->`);
    /* Normalise the class list so repeated builds do not stack duplicates. */
    html = html.replace(/<body([^>]*)>/, (tag, attrs) => {
      const m = attrs.match(/\sclass="([^"]*)"/);
      const names = new Set((m ? m[1] : '').split(/\s+/).filter(Boolean));
      names.add('has-sidebar');
      const rest = attrs.replace(/\sclass="[^"]*"/, '');
      return `<body${rest} class="${[...names].join(' ')}">`;
    });
  }
  /* Some pages (index.html) ship a hand-written footer; never add a second one. */
  if (/<footer[^>]*class="[^"]*site-footer/.test(html)) return html;
  return html.replace(/<\/body>/, `<!-- chrome:foot:start -->\n${foot}\n<!-- chrome:foot:end -->\n</body>`);
}

/* ---------------------------------------------------------------- page list */

const pages = [];
pages.push({ rel: 'index.html', kind: 'home', title: `${COURSE.brand} — ${COURSE.tagline}`,
  description: COURSE.description });

for (const lesson of COURSE.lessons) {
  pages.push({ rel: lesson.file, kind: 'lesson', lessonId: lesson.id, lesson,
    title: `${lesson.title} · ${COURSE.brand}`, description: lesson.summary });
}
for (const ref of COURSE.reference) {
  pages.push({ rel: ref.file, kind: 'reference', refId: ref.id,
    title: `${ref.title} · ${COURSE.brand}`, description: ref.summary });
}

let changed = 0;
for (const page of pages) {
  if (!existsSync(join(ROOT, page.rel))) { console.log(`skip (missing) ${page.rel}`); continue; }
  const before = read(page.rel);
  let html = applySeo(before, page);
  html = applyChrome(html, page);
  if (html !== before) { write(page.rel, html); changed++; }
}

/* ---------------------------------------------------------------- search index */

/* Static JSON, built from the pages themselves.  Loaded on the first keypress in the
   palette, so it costs nothing on a normal page view. */
function textOf(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;|&#\d+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const index = [];

for (const lesson of COURSE.lessons) {
  if (!existsSync(join(ROOT, lesson.file))) continue;
  const html = read(lesson.file);
  const track = COURSE.tracks.find((t) => t.id === lesson.track);
  index.push({ t: lesson.title, u: lesson.file, k: `Lesson ${lesson.n}`,
    s: lesson.summary, g: track ? track.title : '' });
  for (const m of html.matchAll(/<section id="([^"]+)"[^>]*>\s*<h2[^>]*>([\s\S]*?)<\/h2>([\s\S]{0,400})/g)) {
    index.push({ t: textOf(m[2]), u: `${lesson.file}#${m[1]}`, k: lesson.title,
      s: textOf(m[3]).slice(0, 160), g: track ? track.title : '' });
  }
}

for (const ref of COURSE.reference) {
  if (!existsSync(join(ROOT, ref.file))) continue;
  index.push({ t: ref.title, u: ref.file, k: 'Reference', s: ref.summary, g: 'Reference' });
}

const indexJson = JSON.stringify(index);
// Written only when it changes, so a watching preview server does not rebuild in a loop.
if (!existsSync(join(ROOT, 'assets/search-index.json')) || read('assets/search-index.json') !== indexJson) {
  write('assets/search-index.json', indexJson);
}

/* sitemap.xml and robots.txt belong to the main site: tools/learn.py lists every course page there. */

console.log(`${changed} page(s) rewritten · search-index.json (${index.length} entries)`);
