#!/usr/bin/env node
/*
 * Node port of dev/gjs/run.js, so the simulator's tests and lab autotests run anywhere Node 18+
 * runs (CI included), not only where gjs is installed. Same modes, same output. From the repo root:
 *
 *   node dev/run.cjs tests [filter]          run dev/tests/*.test.js (optionally only files containing filter)
 *   node dev/run.cjs labs [filter...]        autotest every lab in assets/labs/ by running each task's solution
 *   node dev/run.cjs sh 'cmd' '+5s' 'cmd'    run commands in a fresh world; "+5s" advances simulated time
 *
 * Engine files are loaded with indirect eval into the global scope, exactly as the browser and gjs do.
 */
'use strict';
const fs = require('fs');
const path = require('path');

process.chdir(path.join(__dirname, '..'));
const RED = '\x1b[31m', GREEN = '\x1b[32m', DIM = '\x1b[2m', RESET = '\x1b[0m';
const print = (s) => console.log(s);
const printerr = (s) => console.error(s);
const readText = (p) => fs.readFileSync(p, 'utf8');
const listDir = (p) => (fs.existsSync(p) ? fs.readdirSync(p).sort() : []);

/* ---- loading ---- */
function load(p) {
  try {
    (0, eval)(readText(p) + '\n//# sourceURL=' + p);
    return true;
  } catch (e) {
    printerr(`${RED}load error in ${p}:${RESET} ${(e && e.stack) || e}`);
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

/* shell.test.js was written for gjs and reads fixtures with imports.gi.GLib; give it the same call. */
if (typeof globalThis.imports === 'undefined') {
  globalThis.imports = { gi: { GLib: { file_get_contents: (p) => [true, new Uint8Array(fs.readFileSync(p))] } } };
}

async function runTests(filter) {
  const files = listDir('dev/tests').filter((f) => f.endsWith('.test.js') && (!filter || f.includes(filter)));
  let loadFailures = 0;
  for (const f of files) { currentFile = f; if (!load('dev/tests/' + f)) loadFailures += 1; }
  let pass = 0, fail = loadFailures;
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
    printerr('KubeSim.autotest is not implemented (assets/js/sim/lab-runtime.js).');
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
    printerr('usage: node dev/run.cjs tests [filter] | labs [filter...] | sh <cmd|+5s>...');
    return 2;
  }
  if (!loadEngine()) printerr(`${RED}warning:${RESET} some engine files failed to load (see above)`);
  if (mode === 'tests') return runTests(rest[0]);
  if (mode === 'labs') return runLabs(rest);
  return runSh(rest);
}

main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { printerr((e && e.stack) || e); process.exit(1); });
