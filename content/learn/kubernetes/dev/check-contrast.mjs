/*
 * WCAG AA contrast guard for the design tokens.  Run from the repo root:
 *
 *   node dev/check-contrast.mjs
 *
 * Parses assets/css/tokens.css, resolves the light and dark palettes, and asserts that
 * every foreground/background pair the UI actually renders reaches 4.5:1 (AA, body text).
 * Exits non-zero on failure so CI can gate a deploy.
 */
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../assets/css/tokens.css', import.meta.url), 'utf8');

/* Token values are declared per theme block; read the first block for light and the
 * [data-theme="dark"] block for dark.  The prefers-color-scheme copy is checked for drift. */
function block(start, end) {
  const a = css.indexOf(start);
  if (a < 0) throw new Error(`block not found: ${start}`);
  const b = end ? css.indexOf(end, a) : css.length;
  const map = {};
  for (const m of css.slice(a, b < 0 ? css.length : b).matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{3,8})\s*;/g)) {
    map[m[1]] = m[2];
  }
  return map;
}

const light = block(':root {', ':root[data-theme="dark"]');
const dark = block(':root[data-theme="dark"]', '@media (prefers-color-scheme: dark)');
const darkMedia = block('@media (prefers-color-scheme: dark)', null);

function luminance(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(fg, bg) {
  const a = luminance(fg), b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/* fg token, bg token, label.  Pairs mirror what the stylesheets actually compose. */
const PAIRS = [
  ['--text', '--bg', 'body text on page'],
  ['--text', '--surface', 'body text on card'],
  ['--text-muted', '--bg', 'muted text on page'],
  ['--text-muted', '--surface', 'muted text on card'],
  ['--text-subtle', '--bg', 'subtle text on page'],
  ['--text-subtle', '--surface', 'subtle text on card'],
  ['--link', '--bg', 'link on page'],
  ['--link', '--surface', 'link on card'],
  ['--accent-contrast', '--accent', 'primary button label'],
  ['--success', '--bg', 'success text'],
  ['--warn', '--bg', 'warning text'],
  ['--danger', '--bg', 'danger text'],
  ['--security', '--bg', 'security text'],
  ['--code-text', '--code-bg', 'code block text'],
];

const AA = 4.5;
let failures = 0;

for (const [themeName, theme] of [['light', light], ['dark', dark]]) {
  console.log(`\n${themeName}`);
  for (const [fgTok, bgTok, label] of PAIRS) {
    const fg = theme[fgTok], bg = theme[bgTok];
    if (!fg || !bg) { console.log(`  ?  ${label} — token missing (${fgTok} / ${bgTok})`); continue; }
    const r = ratio(fg, bg);
    const ok = r >= AA;
    if (!ok) failures++;
    console.log(`  ${ok ? 'ok ' : 'FAIL'} ${label.padEnd(26)} ${r.toFixed(2)}:1  ${fg} on ${bg}`);
  }
}

/* The dark palette is declared twice (attribute selector + media query).  They must agree. */
const drift = Object.keys(dark).filter((k) => darkMedia[k] && darkMedia[k] !== dark[k]);
if (drift.length) {
  failures += drift.length;
  console.log(`\nFAIL dark palette drift between [data-theme="dark"] and @media:`);
  for (const k of drift) console.log(`  ${k}: ${dark[k]} vs ${darkMedia[k]}`);
}

console.log(failures ? `\n${failures} contrast problem(s)` : '\nall pairs meet WCAG AA (4.5:1)');
process.exit(failures ? 1 : 0);
