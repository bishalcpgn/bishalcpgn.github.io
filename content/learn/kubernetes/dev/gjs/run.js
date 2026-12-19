/*
 * Headless runner for KubeSim, using gjs (no DOM). Run it from the kubernetes-v2 folder:
 *
 *   gjs dev/gjs/run.js tests [filter]          run dev/tests/*.test.js (optionally only names containing filter)
 *   gjs dev/gjs/run.js labs [filter...]        autotest labs in assets/labs/ by running each task's solution
 *   gjs dev/gjs/run.js sh 'cmd' '+5s' 'cmd'    run commands in a fresh world; "+5s" advances simulated time
 *
 * See docs/engine.md §8.
 */
const GLib = imports.gi.GLib;
const System = imports.system;

const decoder = new TextDecoder();
const RED = '\x1b[31m', GREEN = '\x1b[32m', DIM = '\x1b[2m', RESET = '\x1b[0m';

function readText(path) {
  const [ok, bytes] = GLib.file_get_contents(path);
  if (!ok) throw new Error('cannot read ' + path);
  return decoder.decode(bytes);
}
function exists(path) { return GLib.file_test(path, GLib.FileTest.EXISTS); }
function listDir(path) {
  if (!exists(path)) return [];
  const dir = GLib.Dir.open(path, 0);
  const names = [];
  let name;
  while ((name = dir.read_name()) !== null) names.push(name);
  dir.close();
  return names.sort();
}

/* ---- browser-ish globals gjs lacks ---- */
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
if (typeof globalThis.btoa !== 'function') {
  globalThis.btoa = (s) => {
    let out = '';
    for (let i = 0; i < s.length; i += 3) {
      const a = s.charCodeAt(i), b = s.charCodeAt(i + 1), c = s.charCodeAt(i + 2);
      const n = (a << 16) | ((b || 0) << 8) | (c || 0);
      out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (isNaN(b) ? '=' : B64[(n >> 6) & 63]) + (isNaN(c) ? '=' : B64[n & 63]);
    }
    return out;
  };
}
if (typeof globalThis.atob !== 'function') {
  globalThis.atob = (s) => {
    s = String(s).replace(/[^A-Za-z0-9+/]/g, '');
    let out = '';
    for (let i = 0; i < s.length; i += 4) {
      const n = (B64.indexOf(s[i]) << 18) | (B64.indexOf(s[i + 1]) << 12) | ((B64.indexOf(s[i + 2]) & 63) << 6) | (B64.indexOf(s[i + 3]) & 63);
      out += String.fromCharCode((n >> 16) & 255);
      if (s[i + 2] !== undefined && s[i + 2] !== '=') out += String.fromCharCode((n >> 8) & 255);
      if (s[i + 3] !== undefined && s[i + 3] !== '=') out += String.fromCharCode(n & 255);
    }
    return out;
  };
}
if (typeof globalThis.structuredClone !== 'function') globalThis.structuredClone = (v) => JSON.parse(JSON.stringify(v));
if (typeof globalThis.queueMicrotask !== 'function') globalThis.queueMicrotask = (fn) => Promise.resolve().then(fn);
if (typeof globalThis.performance === 'undefined') globalThis.performance = { now: () => GLib.get_monotonic_time() / 1000 };

/* ---- loading ---- */
function load(path) {
  try {
    (0, eval)(readText(path) + '\n//# sourceURL=' + path);
    return true;
  } catch (e) {
    printerr(`${RED}load error in ${path}:${RESET} ${(e && e.stack) || e}`);
    return false;
  }
}

function loadEngine() {
  let ok = load('assets/js/sim/load.js');
  for (const f of (globalThis.KUBESIM_FILES || []).filter((name) => !name.startsWith('ui/'))) {
    ok = load('assets/js/sim/' + f) && ok;
  }
  ok = load('assets/js/course.js') && ok;
  return ok;
}

/* ---- output helpers ---- */
function toText(line) {
  if (line == null) return '';
  if (typeof line === 'string') return line;
  if (Array.isArray(line)) return line.map((s) => (typeof s === 'string' ? s : (s && s.t) || '')).join('');
  return String(line.t || '');
}
function makeIO(sink) {
  return {
    write(line) { sink.push(toText(line)); },
    clear() { sink.push('[clear]'); },
    edit() { return Promise.resolve(null); },
    read() { return Promise.resolve(''); },
    live() { return { update(lines) { sink.push(...(lines || []).map(toText)); }, done() {} }; },
  };
}
const terminals = new WeakMap();
function terminalFor(world) {
  let term = terminals.get(world);
  if (!term) { term = world.openTerminal(); terminals.set(world, term); }
  return term;
}
async function sh(world, cmd) {
  const term = terminalFor(world);
  const lines = [];
  const code = await term.run(cmd, makeIO(lines));
  return { code, out: lines.join('\n') };
}
function advance(world, ms) {
  if (typeof world.tick === 'function') world.tick(ms);
  else world.cluster.tick(ms);
}
function parseDuration(text) {
  const m = /^\+(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(text);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return m[2] === 'ms' ? n : m[2] === 'm' ? n * 60000 : n * 1000;
}
const indent = (text) => String(text).split('\n').map((l) => '      ' + l).join('\n');

/* ---- tests ---- */
const tests = [];
let currentFile = '';
globalThis.test = (name, fn) => tests.push({ name, fn, file: currentFile });

function makeT() {
  const t = { failures: [] };
  t.ok = (cond, msg) => { if (!cond) t.failures.push('not ok: ' + (msg || '(no message)')); };
  t.equal = (a, b, msg) => {
    const A = JSON.stringify(a), E = JSON.stringify(b);
    if (A !== E) t.failures.push(`${msg || 'equal'}: expected ${E}, got ${A}`);
  };
  t.match = (text, re, msg) => {
    if (!re.test(String(text))) t.failures.push(`${msg || 'match'}: ${re} did not match:\n${indent(text)}`);
  };
  t.world = (opts = {}) => KubeSim.createWorld(Object.assign({ realtime: false }, opts));
  t.sh = (world, cmd) => sh(world, cmd);
  t.tick = (world, ms) => advance(world, ms);
  return t;
}

async function runTests(filter) {
  const files = listDir('dev/tests').filter((f) => f.endsWith('.test.js') && (!filter || f.includes(filter)));
  for (const f of files) { currentFile = f; load('dev/tests/' + f); }
  let pass = 0, fail = 0;
  for (const tc of tests) {
    const t = makeT();
    try { await tc.fn(t); } catch (e) { t.failures.push('threw: ' + ((e && e.stack) || e)); }
    if (t.failures.length) {
      fail += 1;
      print(`${RED}✗${RESET} ${tc.file} › ${tc.name}`);
      t.failures.forEach((f) => print('    ' + f));
    } else {
      pass += 1;
      print(`${GREEN}✓${RESET} ${DIM}${tc.file} ›${RESET} ${tc.name}`);
    }
  }
  print(`\n${pass} passed, ${fail} failed`);
  return fail ? 1 : 0;
}

/* ---- labs ---- */
async function runLabs(filters) {
  if (typeof KubeSim.autotest !== 'function') {
    printerr('KubeSim.autotest is not implemented yet (assets/js/sim/lab-runtime.js).');
    return 1;
  }
  const files = listDir('assets/labs').filter((f) => f.endsWith('.js') && (!filters.length || filters.some((x) => f.includes(x))));
  let failedLabs = 0;
  for (const f of files) {
    const before = new Set(Object.keys(KubeSim.labs));
    if (!load('assets/labs/' + f)) { failedLabs += 1; continue; }
    const ids = Object.keys(KubeSim.labs).filter((id) => !before.has(id));
    for (const id of ids) {
      const started = Date.now();
      let result;
      try { result = await KubeSim.autotest(KubeSim.labs[id]); } catch (e) { result = { ok: false, results: [], error: (e && e.stack) || String(e) }; }
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      print(`${result.ok ? GREEN + 'PASS' : RED + 'FAIL'}${RESET} ${f} (${id}) ${DIM}${secs}s${RESET}`);
      if (result.error) print(indent(result.error));
      for (const r of result.results || []) {
        print(`   ${r.ok ? GREEN + '✓' : RED + '✗'}${RESET} ${r.id}: ${r.title}`);
        if (!r.ok) {
          if (r.error) print(indent('error: ' + r.error));
          if (r.transcript) print(indent(String(r.transcript).split('\n').slice(-40).join('\n')));
        }
      }
      if (!result.ok) failedLabs += 1;
    }
  }
  print(`\n${files.length - failedLabs}/${files.length} lab files passed`);
  return failedLabs ? 1 : 0;
}

/* ---- sh ---- */
async function runSh(cmds) {
  const world = KubeSim.createWorld({ realtime: false });
  const term = terminalFor(world);
  for (const c of cmds) {
    const ms = parseDuration(c);
    if (ms !== null) { advance(world, ms); print(`${DIM}# +${ms} ms${RESET}`); continue; }
    print(toText(term.prompt()) + c);
    const r = await sh(world, c);
    if (r.out) print(r.out);
    if (r.code) print(`${DIM}# exit ${r.code}${RESET}`);
  }
  return 0;
}

/* ---- main ---- */
async function main(argv) {
  const [mode, ...rest] = argv;
  if (!['tests', 'labs', 'sh'].includes(mode)) {
    printerr('usage: gjs dev/gjs/run.js tests [filter] | labs [filter...] | sh <cmd|+5s>...');
    return 2;
  }
  if (!loadEngine()) printerr(`${RED}warning:${RESET} some engine files failed to load (see above)`);
  if (mode === 'tests') return runTests(rest[0]);
  if (mode === 'labs') return runLabs(rest);
  return runSh(rest);
}

const loop = new GLib.MainLoop(null, false);
let exitCode = 0;
GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
  main(ARGV).then((code) => { exitCode = code; }, (e) => { printerr((e && e.stack) || e); exitCode = 1; }).finally(() => loop.quit());
  return GLib.SOURCE_REMOVE;
});
loop.run();
System.exit(exitCode);
