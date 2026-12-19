/* tools/docker.js: owner tools (security). The docker CLI, a local Docker daemon per world, the
 * container registry model (KubeSim.registry, docs/engine.md §6) and small helpers shared by the
 * security tools (KubeSim.sectools). */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var U = KS.util;
  var V = KS.versions || {};
  var BASE_TIME = Date.UTC(2026, 11, 6, 10, 15, 4);

  /* =====================================================================
   * Shared helpers (KubeSim.sectools)
   * ===================================================================== */

  function toSet(list) {
    var s = Object.create(null);
    (list || []).forEach(function (x) { s[x] = true; });
    return s;
  }

  // spec = { bool: [], str: [], multi: [], alias: { t: 'tag' }, stopAtPositional: bool }
  function parseArgs(args, spec) {
    spec = spec || {};
    var bools = toSet(spec.bool), strs = toSet(spec.str), multi = toSet(spec.multi), alias = spec.alias || {};
    var out = { flags: {}, positional: [], unknown: [], rest: [] };
    function canon(n) { return alias[n] || n; }
    function set(name, value) {
      if (multi[name]) (out.flags[name] = out.flags[name] || []).push(value);
      else out.flags[name] = value;
    }
    for (var i = 0; i < args.length; i++) {
      var a = String(args[i]);
      if (a === '--') { out.positional = out.positional.concat(args.slice(i + 1)); break; }
      if (a.length < 2 || a[0] !== '-' || /^-\d/.test(a)) {
        out.positional.push(a);
        if (spec.stopAtPositional) { out.rest = args.slice(i + 1); break; }
        continue;
      }
      var isLong = a[1] === '-';
      var body = a.slice(isLong ? 2 : 1), eq = body.indexOf('='), value = null;
      if (eq >= 0) { value = body.slice(eq + 1); body = body.slice(0, eq); }
      if (!isLong && body.length > 1 && !strs[canon(body)] && !bools[canon(body)]) {
        var first = canon(body[0]);
        if (strs[first]) { set(first, body.slice(1) + (value !== null ? '=' + value : '')); continue; }
        var chars = body.split('');
        if (chars.every(function (c) { return bools[canon(c)]; })) { chars.forEach(function (c) { set(canon(c), true); }); continue; }
        out.unknown.push(a);
        continue;
      }
      var name = canon(body);
      if (strs[name]) {
        if (value === null) {
          if (i + 1 >= args.length) { out.missing = a; break; }
          value = String(args[++i]);
        }
        set(name, value);
      } else if (bools[name]) {
        set(name, value === null ? true : !/^(false|0|no)$/i.test(value));
      } else {
        out.unknown.push(a);
      }
    }
    return out;
  }

  function now(ctx) {
    var c = ctx && (ctx.cluster || (ctx.world && ctx.world.cluster));
    return c && typeof c.now === 'function' ? c.now() : BASE_TIME;
  }

  function readFile(ctx, path) {
    var st = ctx.fs.stat(path);
    if (!st) return { ok: false, error: 'ENOENT', path: ctx.fs.resolve(path) };
    if (st.type === 'dir') return { ok: false, error: 'EISDIR', path: ctx.fs.resolve(path) };
    var r = ctx.fs.readFile(path);
    if (!r.ok) return { ok: false, error: r.code || 'EACCES', path: ctx.fs.resolve(path), message: r.message };
    return { ok: true, text: String(r.data), path: ctx.fs.resolve(path) };
  }

  function writeFile(ctx, path, text) {
    var r = ctx.fs.writeFile(path, text);
    return r && r.ok ? null : ((r && r.message) || 'write error');
  }

  // Recursively list files under dir; returns paths relative to dir, sorted.
  function walk(ctx, dir, opts) {
    opts = opts || {};
    var out = [];
    function visit(rel) {
      var abs = rel ? dir.replace(/\/$/, '') + '/' + rel : dir;
      var r = ctx.fs.readdir(abs);
      if (!r || !r.ok) return;
      r.entries.forEach(function (name) {
        if (opts.skip && opts.skip(name)) return;
        var childRel = rel ? rel + '/' + name : name;
        var st = ctx.fs.stat(dir.replace(/\/$/, '') + '/' + childRel);
        if (!st) return;
        if (st.type === 'dir') visit(childRel);
        else out.push(childRel);
      });
    }
    visit('');
    return out.sort();
  }

  function padEnd(s, n) { s = String(s); while (s.length < n) s += ' '; return s; }
  function padStart(s, n) { s = String(s); while (s.length < n) s = ' ' + s; return s; }
  function repeat(ch, n) { return n > 0 ? new Array(n + 1).join(ch) : ''; }

  function wrapText(text, width) {
    var lines = [];
    String(text).split('\n').forEach(function (para) {
      var cur = '';
      para.split(' ').forEach(function (word) {
        while (word.length > width) {
          if (cur) { lines.push(cur); cur = ''; }
          lines.push(word.slice(0, width));
          word = word.slice(width);
        }
        if (!cur) cur = word;
        else if (cur.length + 1 + word.length <= width) cur += ' ' + word;
        else { lines.push(cur); cur = word; }
      });
      lines.push(cur);
    });
    return lines;
  }

  var SEV_COLOR = { CRITICAL: 'red bold', HIGH: 'red', MEDIUM: 'yellow', LOW: 'blue', UNKNOWN: 'gray' };

  /* Box-drawing table in the style of aquasecurity/table (used by trivy and kyverno test).
   * rows: arrays of cell strings (may contain \n). opts: { align: [], maxWidth: [], merge: [colIdx],
   * color(colIdx, text) -> class|null, colors: bool } */
  function boxTable(header, rows, opts) {
    opts = opts || {};
    var n = header.length, maxW = opts.maxWidth || [], align = opts.align || [], merge = toSet((opts.merge || []).map(String));
    var cells = rows.map(function (r) {
      return r.map(function (c, i) {
        var text = c == null ? '' : String(c);
        var parts = [];
        text.split('\n').forEach(function (p) { parts = parts.concat(maxW[i] ? wrapText(p, maxW[i]) : [p]); });
        return parts;
      });
    });
    var hidden = cells.map(function (r, ri) {
      return r.map(function (c, ci) { return ri > 0 && merge[ci] && rows[ri][ci] === rows[ri - 1][ci] && String(rows[ri][ci]) !== ''; });
    });
    var widths = header.map(function (h, i) {
      var w = String(h).length;
      cells.forEach(function (r) { r[i].forEach(function (l) { if (l.length > w) w = l.length; }); });
      return w;
    });
    function sep(left, mid, right, lineFlags) {
      var s = '';
      for (var i = 0; i < n; i++) {
        var has = lineFlags ? lineFlags[i] : true;
        if (i === 0) s += lineFlags ? (has ? left : '│') : left;
        else {
          var prev = lineFlags ? lineFlags[i - 1] : true;
          s += lineFlags ? (prev && has ? '┼' : prev ? '┤' : has ? '├' : '│') : mid;
        }
        s += repeat(has ? '─' : ' ', widths[i] + 2);
      }
      return s + (lineFlags ? (lineFlags[n - 1] ? right : '│') : right);
    }
    function cellText(text, i, a) {
      var w = widths[i];
      if (a === 'center') {
        var left = Math.floor((w - text.length) / 2);
        return padEnd(repeat(' ', left) + text, w);
      }
      if (a === 'right') return padStart(text, w);
      return padEnd(text, w);
    }
    function line(parts, colorOf) {
      var segs = [{ t: '│' }];
      parts.forEach(function (p, i) {
        var cls = colorOf ? colorOf(i, p.raw) : null;
        segs.push({ t: ' ' });
        if (cls && p.text.trim()) {
          var trimmed = p.text.replace(/\s+$/, '');
          segs.push({ t: trimmed, c: cls });
          segs.push({ t: p.text.slice(trimmed.length) + ' │' });
        } else segs.push({ t: p.text + ' │' });
      });
      return opts.colors ? segs : segs.map(function (s) { return s.t; }).join('');
    }
    var out = [sep('┌', '┬', '┐')];
    out.push(line(header.map(function (h, i) { return { text: cellText(String(h), i, 'center'), raw: h }; })));
    out.push(sep('├', '┼', '┤'));
    cells.forEach(function (r, ri) {
      if (ri > 0 && opts.rowLines !== false) out.push(sep('├', '┼', '┤', hidden[ri].map(function (h) { return !h; })));
      var height = Math.max.apply(null, r.map(function (c, ci) { return hidden[ri][ci] ? 1 : c.length; }));
      for (var k = 0; k < height; k++) {
        out.push(line(r.map(function (c, ci) {
          var t = hidden[ri][ci] ? '' : (c[k] || '');
          return { text: cellText(t, ci, align[ci]), raw: k === 0 && !hidden[ri][ci] ? rows[ri][ci] : '' };
        }), opts.color));
      }
    });
    out.push(sep('└', '┴', '┘'));
    return out;
  }

  function jsonIndent(obj, indent) { return JSON.stringify(obj, null, indent === undefined ? 2 : indent); }

  // Go's units.HumanSizeWithPrecision(size, 3): decimal units.
  function humanSize(n) {
    var units = ['B', 'kB', 'MB', 'GB', 'TB'], i = 0;
    n = Number(n) || 0;
    while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
    return String(Number(n.toPrecision(3))) + units[i];
  }

  // Go's units.HumanDuration.
  function humanDuration(ms) {
    var s = Math.floor(ms / 1000);
    if (s < 1) return 'Less than a second';
    if (s === 1) return '1 second';
    if (s < 60) return s + ' seconds';
    var m = Math.floor(s / 60);
    if (m === 1) return 'About a minute';
    if (m < 60) return m + ' minutes';
    var h = Math.round(s / 3600);
    if (h === 1) return 'About an hour';
    if (h < 48) return h + ' hours';
    if (h < 24 * 7 * 2) return Math.floor(h / 24) + ' days';
    if (h < 24 * 30 * 2) return Math.floor(h / 24 / 7) + ' weeks';
    if (h < 24 * 365 * 2) return Math.floor(h / 24 / 30) + ' months';
    return Math.floor(h / 24 / 365) + ' years';
  }

  function sha(seed) { return 'sha256:' + U.hexDigest(seed, 64); }

  // Kubernetes-style wildcard match ('*' and '?').
  function wildcard(pattern, text) {
    var re = '^' + String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
    return new RegExp(re).test(String(text));
  }

  function isoNano(ms, nanos) {
    var base = U.isoTime(ms).slice(0, -1);
    var frac = String(ms % 1000).padStart(3, '0') + String(nanos === undefined ? (U.hashString(String(ms)) % 1000000) : nanos).padStart(6, '0');
    return base + '.' + frac + 'Z';
  }

  // Minimal Go text/template for --format (docker inspect/images, cosign).
  function goTemplate(tpl, data) {
    var tokens = [], re = /\{\{-?\s*([\s\S]*?)\s*-?\}\}/g, last = 0, m;
    while ((m = re.exec(tpl)) !== null) {
      if (m.index > last) tokens.push({ text: tpl.slice(last, m.index) });
      tokens.push({ action: m[1] });
      last = re.lastIndex;
    }
    if (last < tpl.length) tokens.push({ text: tpl.slice(last) });
    var pos = 0;
    function lookup(expr, dot) {
      expr = expr.trim();
      if (expr === '.') return dot;
      if (/^".*"$/.test(expr)) return JSON.parse(expr);
      if (/^-?\d+$/.test(expr)) return parseInt(expr, 10);
      if (expr[0] !== '.') return undefined;
      var v = dot;
      expr.slice(1).split('.').forEach(function (k) { v = v == null ? undefined : v[k]; });
      return v;
    }
    function show(v) {
      if (v === undefined || v === null) return '<no value>';
      if (Array.isArray(v)) return '[' + v.map(show).join(' ') + ']';
      if (typeof v === 'object') return 'map[' + Object.keys(v).sort().map(function (k) { return k + ':' + show(v[k]); }).join(' ') + ']';
      return String(v);
    }
    function splitArgs(s) { return s.match(/"(?:[^"\\]|\\.)*"|\S+/g) || []; }
    function evalAction(a, dot) {
      var parts = splitArgs(a);
      var fn = parts[0];
      if (fn === 'json') return JSON.stringify(lookup(parts[1], dot) === undefined ? null : lookup(parts[1], dot));
      if (fn === 'index') {
        var v = lookup(parts[1], dot);
        for (var i = 2; i < parts.length; i++) v = v == null ? undefined : v[lookup(parts[i], dot)];
        if (v === undefined) throw new Error('template: :1: error calling index: index out of range: ' + parts[2]);
        return show(v);
      }
      if (fn === 'join') { var arr = lookup(parts[1], dot) || []; return arr.join(lookup(parts[2], dot)); }
      if (fn === 'len') { var x = lookup(parts[1], dot); return String(x ? (x.length !== undefined ? x.length : Object.keys(x).length) : 0); }
      if (fn === 'upper') return show(lookup(parts[1], dot)).toUpperCase();
      if (fn === 'lower') return show(lookup(parts[1], dot)).toLowerCase();
      if (fn === 'println') return parts.slice(1).map(function (p) { return show(lookup(p, dot)); }).join(' ') + '\n';
      return show(lookup(a, dot));
    }
    function run(dot, stopAt) {
      var out = '';
      while (pos < tokens.length) {
        var t = tokens[pos++];
        if (t.text !== undefined) { out += t.text; continue; }
        var a = t.action;
        if (stopAt && (a === 'end' || a === 'else')) return { out: out, stop: a };
        if (/^range\s/.test(a)) {
          var list = lookup(a.slice(6), dot) || [];
          var start = pos, body = '';
          var items = Array.isArray(list) ? list : Object.keys(list).map(function (k) { return list[k]; });
          if (!items.length) { skip(); continue; }
          items.forEach(function (item) { pos = start; body += run(item, true).out; });
          out += body;
          continue;
        }
        if (/^if\s/.test(a)) {
          var cond = lookup(a.slice(3), dot);
          var truthy = cond && !(Array.isArray(cond) && !cond.length) && cond !== '';
          if (truthy) {
            var r = run(dot, true);
            out += r.out;
            if (r.stop === 'else') skip();
          } else {
            var depth = skipUntilElse();
            if (depth === 'else') out += run(dot, true).out;
          }
          continue;
        }
        out += evalAction(a, dot);
      }
      return { out: out, stop: null };
    }
    function skip() {
      var depth = 0;
      while (pos < tokens.length) {
        var a = tokens[pos++].action;
        if (a === undefined) continue;
        if (/^(range|if|with)\s/.test(a)) depth++;
        else if (a === 'end') { if (!depth) return; depth--; }
      }
    }
    function skipUntilElse() {
      var depth = 0;
      while (pos < tokens.length) {
        var a = tokens[pos++].action;
        if (a === undefined) continue;
        if (/^(range|if|with)\s/.test(a)) depth++;
        else if (a === 'end') { if (!depth) return 'end'; depth--; }
        else if (a === 'else' && !depth) return 'else';
      }
      return 'end';
    }
    return run(data, false).out;
  }

  KS.sectools = {
    parseArgs: parseArgs, now: now, readFile: readFile, writeFile: writeFile, walk: walk,
    padEnd: padEnd, padStart: padStart, repeat: repeat, wrapText: wrapText, boxTable: boxTable,
    SEV_COLOR: SEV_COLOR, jsonIndent: jsonIndent, humanSize: humanSize, humanDuration: humanDuration,
    sha: sha, wildcard: wildcard, isoNano: isoNano, goTemplate: goTemplate, BASE_TIME: BASE_TIME,
  };

  /* =====================================================================
   * Container registry model (KubeSim.registry)
   * ===================================================================== */

  var OPEN_REGISTRIES = { 'ttl.sh': true, 'localhost:5000': true };
  var AUTH_REGISTRIES = { 'docker.io': true, 'ghcr.io': true, 'quay.io': true, 'registry.gitlab.com': true };

  function Registry() {
    this.repos = Object.create(null);     // full repo -> { tags: { tag: digest }, gen, seed, base }
    this.manifests = Object.create(null); // digest -> manifest entry
    this.attached = Object.create(null);  // digest -> [artifact]
    this.logIndex = 152000000 + 4096;
  }

  function contentKey(opts) {
    return U.stableStringify({ base: opts.base || null, layers: (opts.layers || []).map(function (l) { return l.digest; }), config: opts.config || {}, files: opts.files || {} });
  }

  Registry.prototype.push = function (ref, opts) {
    opts = opts || {};
    var p = KS.images.parseRef(ref);
    if (p.error) return { error: p.message };
    var repo = this.repos[p.full];
    if (!repo) repo = this.repos[p.full] = { tags: Object.create(null), content: Object.create(null), gen: 0, short: p.repo, host: p.host, path: p.path };
    var key = contentKey(opts);
    var existed = repo.content[p.tag] === key;
    if (repo.content[p.tag] && !existed) {
      repo.gen += 1;
      var self = this;
      Object.keys(repo.tags).forEach(function (t) { if (t !== p.tag) self._retag(repo, p.full, t); });
    }
    repo.seed = 'kubesim-registry:' + p.full + ':' + repo.gen;
    repo.base = opts.base || repo.base;
    repo.content[p.tag] = key;
    var digest = 'sha256:' + U.hexDigest(repo.seed + ':' + p.tag, 64);
    repo.tags[p.tag] = digest;
    var entry = this.manifests[digest] = {
      digest: digest, repo: p.full, short: p.repo, host: p.host, path: p.path, tag: p.tag,
      base: opts.base || null, layers: opts.layers || [], config: opts.config || {}, files: opts.files || {},
      size: manifestSize(opts.layers || []), pushedAt: opts.at || BASE_TIME, packages: opts.packages || null,
    };
    registerRunnable(this, p);
    return Object.assign({ existed: existed }, entry);
  };

  Registry.prototype._retag = function (repo, full, tag) {
    var old = repo.tags[tag];
    var entry = this.manifests[old];
    var digest = 'sha256:' + U.hexDigest('kubesim-registry:' + full + ':' + repo.gen + ':' + tag, 64);
    if (entry) this.manifests[digest] = Object.assign({}, entry, { digest: digest });
    repo.tags[tag] = digest;
  };

  Registry.prototype.lookupTag = function (full, tag) {
    var repo = this.repos[full];
    if (!repo || !repo.tags[tag]) return null;
    return this.manifests[repo.tags[tag]] || null;
  };

  Registry.prototype.resolve = function (ref) {
    var p = KS.images.parseRef(ref);
    if (p.error) return null;
    var repo = this.repos[p.full];
    if (repo) {
      var digest = p.digest && !p.explicitTag ? p.digest : repo.tags[p.tag];
      var entry = digest && this.manifests[digest];
      if (entry && entry.repo === p.full) return { repo: p.full, short: p.repo, tag: entry.tag, digest: digest, entry: entry };
      if (p.digest || !OPEN_REGISTRIES[p.host]) return null;
    }
    var r = KS.images.resolve(p.display);
    if (!r || r.error) return null;
    return { repo: p.full, short: p.repo, tag: r.tag, digest: 'sha256:' + r.digest, entry: null, catalog: r };
  };

  Registry.prototype.attach = function (digest, artifact) {
    var list = this.attached[digest] = this.attached[digest] || [];
    var a = Object.assign({ createdAt: BASE_TIME }, artifact);
    if (a.kind === 'signature' || a.kind === 'attestation') a.logIndex = a.logIndex || (this.logIndex += 1 + (U.hashString(digest + list.length) % 977));
    a.digest = a.digest || sha('artifact:' + digest + ':' + a.kind + ':' + list.length + ':' + (a.identity || a.keyId || ''));
    list.push(a);
    return a;
  };

  Registry.prototype.artifacts = function (digest) { return (this.attached[digest] || []).slice(); };

  function manifestSize(layers) {
    var m = {
      schemaVersion: 2, mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
      config: { mediaType: 'application/vnd.docker.container.image.v1+json', size: 7000 + layers.length * 73, digest: sha('cfg' + layers.length) },
      layers: layers.map(function (l) { return { mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip', size: l.size, digest: l.digest }; }),
    };
    return JSON.stringify(m, null, 3).length;
  }

  var stores = new WeakMap();
  var current = null;
  function storeFor(cluster) {
    if (!cluster || typeof cluster !== 'object') return current || (current = new Registry());
    var r = stores.get(cluster);
    if (!r) { r = new Registry(); stores.set(cluster, r); }
    current = r;
    return r;
  }
  function active() { return current || (current = new Registry()); }
  KS.clusterHooks.push(function (cluster) { storeFor(cluster); });

  // Pushed images become runnable in the cluster and behave like their FROM base image.
  function registerRunnable(reg, p) {
    var full = p.full;
    var repo = reg.repos[full];
    var baseRef = repo.base;
    if (!baseRef || (KS.images.resolve(baseRef) || {}).error) return;
    var existing = KS.images.get(p.repo);
    if (existing && !existing.kubesimPushed) return;
    KS.images.register(p.repo, {
      kubesimPushed: true,
      base: baseRef,
      digestSeed: repo.seed,
      listTags: function () { var r = active().repos[full]; return r ? Object.keys(r.tags) : []; },
      tagInfo: function (tag) {
        var e = active().lookupTag(full, tag);
        if (!e) return null;
        var b = KS.images.resolve(e.base || baseRef);
        return Object.assign({}, b.info || { version: tag, variant: '' }, { pushedTag: tag, pushedRepo: full });
      },
      files: function (info) {
        var e = info && info.pushedTag ? active().lookupTag(full, info.pushedTag) : null;
        var b = KS.images.resolve((e && e.base) || baseRef);
        var baseFiles = b.error ? {} : KS.images.files(b);
        return Object.assign({}, baseFiles, (e && e.files) || {});
      },
    });
    syncDef(reg, p);
  }

  // Re-apply config from the most recent push (user, cmd, entrypoint, env, ports, seed).
  function syncDef(reg, p) {
    var def = KS.images.get(p.repo);
    var repo = reg.repos[p.full];
    if (!def || !repo) return;
    var entry = null;
    Object.keys(repo.tags).forEach(function (t) { var e = reg.manifests[repo.tags[t]]; if (e && (!entry || e.pushedAt >= entry.pushedAt)) entry = e; });
    def.digestSeed = repo.seed;
    def.base = (entry && entry.base) || repo.base;
    var cfg = (entry && entry.config) || {};
    if (cfg.User !== undefined && cfg.User !== '' && cfg.userDef) def.user = cfg.userDef;
    if (cfg.Cmd) def.cmd = cfg.Cmd;
    if (cfg.Entrypoint) def.entrypoint = cfg.Entrypoint;
    if (cfg.ExposedPorts) def.ports = Object.keys(cfg.ExposedPorts).map(function (k) { return parseInt(k, 10); });
    if (cfg.WorkingDir) def.workingDir = cfg.WorkingDir;
  }

  KS.registry = {
    push: function (ref, opts) { return active().push(ref, opts); },
    resolve: function (ref) { return active().resolve(ref); },
    attach: function (digest, artifact) { return active().attach(digest, artifact); },
    artifacts: function (digest) { return active().artifacts(digest); },
    lookupTag: function (full, tag) { return active().lookupTag(full, tag); },
    forCluster: storeFor,
    select: function (cluster) { return storeFor(cluster); },
    active: active,
    reset: function () { current = new Registry(); return current; },
    hostKind: function (host) { return OPEN_REGISTRIES[host] ? 'open' : AUTH_REGISTRIES[host] ? 'auth' : 'unknown'; },
    Registry: Registry,
  };

  /* =====================================================================
   * Local Docker daemon (one per world)
   * ===================================================================== */

  var T = KS.sectools;
  var daemons = new WeakMap();
  var FALLBACK_WORLD = {};

  function daemon(world) {
    var key = world && typeof world === 'object' ? world : FALLBACK_WORLD;
    var d = daemons.get(key);
    if (!d) { d = { images: [], cache: Object.create(null), containers: [], seq: 0 }; daemons.set(key, d); }
    return d;
  }

  function norm(ref) {
    var p = KS.images.parseRef(ref);
    if (p.error) return null;
    return { repo: p.repo, tag: p.tag || 'latest', full: p.full, host: p.host, path: p.path, digest: p.digest, name: p.repo + ':' + (p.tag || 'latest'), explicitTag: p.explicitTag };
  }

  function findImage(d, ref) {
    ref = String(ref || '');
    var bare = ref.replace(/^sha256:/, '');
    if (/^[0-9a-f]{4,64}$/.test(bare)) {
      var byId = d.images.filter(function (im) { return im.id.slice(7).indexOf(bare) === 0; });
      if (byId.length === 1) return byId[0];
    }
    var n = norm(ref);
    if (!n) return null;
    if (n.digest) {
      return d.images.filter(function (im) { return im.digests.indexOf(n.repo + '@' + n.digest) >= 0; })[0] || null;
    }
    return d.images.filter(function (im) { return im.tags.indexOf(n.name) >= 0; })[0] || null;
  }

  function untag(d, name) {
    d.images.forEach(function (im) { im.tags = im.tags.filter(function (t) { return t !== name; }); });
  }

  function addTag(d, img, name) {
    untag(d, name);
    if (img.tags.indexOf(name) < 0) img.tags.push(name);
    img.tags.sort();
  }

  function userField(def) {
    var u = def && def.user;
    if (!u || !u.uid) return '';
    return String(u.uid);
  }

  function envList(obj) {
    return Object.keys(obj || {}).map(function (k) { return k + '=' + obj[k]; });
  }

  function layerCount(r) {
    var def = r.def || {};
    if (def.layerCount) return def.layerCount;
    if (/^(busybox|alpine)$/.test(r.repo)) return 1;
    if (/alpine/.test(r.tag)) return 8;
    if (/nginx/.test(r.repo)) return 7;
    return 3 + (U.hashString(r.repo) % 5);
  }

  function catalogRecord(r, t) {
    var def = r.def || {};
    var version = (r.info && r.info.version) || r.tag;
    var nLayers = layerCount(r);
    var layers = [];
    for (var i = 0; i < nLayers; i++) {
      var size = i === 0 ? Math.round(r.sizeBytes * 0.55) : Math.round(r.sizeBytes * 0.45 / Math.max(1, nLayers - 1));
      layers.push({ digest: T.sha('layer:' + r.repo + ':' + version + ':' + (r.info && r.info.variant) + ':' + i), size: Math.max(size, 93 + i * 61) });
    }
    var ports = {};
    (def.ports || []).forEach(function (p) { ports[p + '/tcp'] = {}; });
    var env = KS.images.env(r);
    var entry = r.def.kubesimPushed ? KS.registry.lookupTag(r.host + '/' + r.path, r.tag) : null;
    var config = entry ? Object.assign({}, entry.config) : {
      User: userField(def), ExposedPorts: Object.keys(ports).length ? ports : undefined, Env: envList(env),
      Cmd: def.cmd || null, WorkingDir: def.workingDir || '', Entrypoint: def.entrypoint || null,
      Labels: def.labels || (/nginx/.test(r.repo) ? { maintainer: 'NGINX Docker Maintainers <docker-maint@nginx.com>' } : null),
      StopSignal: /nginx/.test(r.repo) ? 'SIGQUIT' : undefined,
    };
    var ageDays = entry ? 0 : 8 + (U.hashString(r.repo + version) % 40);
    return {
      id: T.sha('image-id:' + r.repo + ':' + version + ':' + r.digest),
      tags: [], digests: [r.repo + '@sha256:' + r.digest],
      created: entry ? entry.pushedAt : t - ageDays * 86400e3,
      size: entry ? sumLayers(entry.layers) : r.sizeBytes, config: config,
      baseRef: entry ? entry.base : r.repo + ':' + r.tag, layers: entry ? entry.layers : layers,
      files: entry ? Object.assign({}, entry.files) : {}, comment: 'buildkit.dockerfile.v0', packages: entry ? entry.packages : null,
    };
  }

  function sumLayers(layers) { return (layers || []).reduce(function (a, l) { return a + (l.size || 0); }, 0); }

  function pullMessage(n, r) {
    if (r.error === 'invalid-name') return 'invalid reference format';
    if (n.host === 'docker.io') return 'Error response from daemon: pull access denied for ' + n.repo + ", repository does not exist or may require 'docker login': denied: requested access to the resource is denied";
    if (KS.registry.hostKind(n.host) === 'unknown') return 'Error response from daemon: Get "https://' + n.host + '/v2/": dial tcp: lookup ' + n.host + ' on 127.0.0.53:53: no such host';
    if (r.error === 'unknown-tag') return 'Error response from daemon: manifest for ' + n.name + ' not found: manifest unknown: manifest unknown';
    return 'Error response from daemon: Head "https://' + n.host + '/v2/' + n.path + '/manifests/' + n.tag + '": denied';
  }

  // Resolve a reference against the registry/catalog; returns { record } or { error }.
  function remoteImage(ref, t) {
    var n = norm(ref);
    if (!n) return { error: 'invalid reference format' };
    var r = KS.images.resolve(n.digest && !n.explicitTag ? n.repo + '@' + n.digest : n.name);
    if (!r || r.error) return { error: pullMessage(n, r || {}), n: n };
    return { record: catalogRecord(r, t), n: n, resolved: r };
  }

  async function pullInto(ctx, d, ref, quiet) {
    var t = T.now(ctx);
    var got = remoteImage(ref, t);
    if (got.error) return { error: got.error };
    var n = got.n;
    var existing = d.images.filter(function (im) { return im.id === got.record.id; })[0];
    var label = n.digest && !n.explicitTag ? n.digest : n.tag;
    if (!quiet) ctx.out(label + ': Pulling from ' + (n.host === 'docker.io' ? n.path : n.path));
    if (!existing) {
      if (!quiet) {
        got.record.layers.forEach(function (l) { ctx.out(l.digest.slice(7, 19) + ': Pull complete'); });
      }
      await ctx.sleep(400 + got.record.layers.length * 150);
      d.images.push(got.record);
      existing = got.record;
    }
    var digestLine = 'sha256:' + got.resolved.digest;
    if (existing.digests.indexOf(n.repo + '@' + digestLine) < 0) existing.digests.push(n.repo + '@' + digestLine);
    var before = existing.tags.indexOf(n.name) >= 0;
    if (!(n.digest && !n.explicitTag)) addTag(d, existing, n.name);
    if (!quiet) {
      ctx.out('Digest: ' + digestLine);
      ctx.out('Status: ' + (before ? 'Image is up to date for ' : 'Downloaded newer image for ') + (n.digest && !n.explicitTag ? n.repo + '@' + n.digest : n.name));
    }
    return { record: existing, n: n, display: n.host + '/' + n.path + (n.digest && !n.explicitTag ? '@' + n.digest : ':' + n.tag) };
  }

  /* ---------------- docker login state (~/.docker/config.json) ---------------- */

  function authKey(host) { return host === 'docker.io' ? 'https://index.docker.io/v1/' : host; }

  function readDockerConfig(ctx) {
    var r = T.readFile(ctx, '~/.docker/config.json');
    if (!r.ok) return { auths: {} };
    try { var o = JSON.parse(r.text); o.auths = o.auths || {}; return o; } catch (e) { return { auths: {} }; }
  }

  function writeDockerConfig(ctx, cfg) {
    ctx.fs.makeDir('~/.docker', { parents: true });
    T.writeFile(ctx, '~/.docker/config.json', JSON.stringify(cfg, null, '\t') + '\n');
  }

  function loggedIn(ctx, host) { return !!readDockerConfig(ctx).auths[authKey(host)]; }

  KS.docker = { daemon: daemon, findImage: findImage, remoteImage: remoteImage, norm: norm, loggedIn: loggedIn, catalogRecord: catalogRecord };

  // `minikube image load` / `minikube image build`: put an image into the cluster's node runtime (containerd or docker inside the node).
  // Images built on the host (not in the catalog) become runnable like pushed ones, behaving like their FROM base.
  var localDefs = Object.create(null);
  KS.docker.loadIntoNode = function (ctx, ref, node) {
    var d = daemon(ctx.world);
    var rec = findImage(d, ref);
    var p = KS.images.parseRef(ref);
    if (p.error) return { error: 'invalid reference format' };
    if (rec && rec.baseRef && !(KS.images.get(p.repo) && !KS.images.get(p.repo).kubesimLocal && !KS.images.get(p.repo).kubesimPushed)) {
      var tag = p.tag || 'latest';
      var map = localDefs[p.repo] = localDefs[p.repo] || {};
      map[tag] = rec;
      if (!KS.images.get(p.repo) || KS.images.get(p.repo).kubesimLocal) {
        KS.images.register(p.repo, {
          kubesimLocal: true, kubesimPushed: true, base: rec.baseRef,
          listTags: function () { return Object.keys(localDefs[p.repo] || {}); },
          digestSeed: 'kubesim-local:' + p.full,
          tagInfo: function (t) {
            var r = (localDefs[p.repo] || {})[t];
            if (!r) return null;
            var b = KS.images.resolve(r.baseRef);
            return Object.assign({}, b.info || { version: t, variant: '' }, { pushedTag: t });
          },
          files: function (info) {
            var r = info && info.pushedTag ? (localDefs[p.repo] || {})[info.pushedTag] : null;
            var b = KS.images.resolve((r && r.baseRef) || rec.baseRef);
            return Object.assign({}, b.error ? {} : KS.images.files(b), (r && r.files) || {});
          },
        });
      }
      var def = KS.images.get(p.repo), cfg = rec.config || {};
      if (cfg.User !== undefined && cfg.User !== '' && cfg.userDef) def.user = cfg.userDef;
      if (cfg.Cmd) def.cmd = cfg.Cmd;
      if (cfg.Entrypoint) def.entrypoint = cfg.Entrypoint;
      if (cfg.ExposedPorts) def.ports = Object.keys(cfg.ExposedPorts).map(function (k) { return parseInt(k, 10); });
      if (cfg.WorkingDir) def.workingDir = cfg.WorkingDir;
    } else if (!rec) {
      var r0 = KS.images.resolve(ref);
      if (r0.error) return { error: r0.message };
    }
    var res = KS.images.resolve(ref);
    if (res.error) return { error: res.message };
    var cl = ctx.cluster, rtn = cl && cl.runtime && cl.runtime.nodes && cl.runtime.nodes[node || 'minikube'];
    if (cl && cl.runtime && cl.runtime.nodes && !rtn) rtn = cl.runtime.nodes[node || 'minikube'] = { name: node || 'minikube', images: {}, fs: new KS._c.MemFS(cl.time), pulls: {} };
    if (rtn && rtn.images) rtn.images[res.ref] = { ref: res.ref, repo: res.repo, tag: res.tag, digest: res.digest, size: res.sizeBytes, pulledAt: cl.now ? cl.now() : Date.now() };
    return { ok: true, ref: res.ref, resolved: res, existed: !!rec };
  };
  KS.docker.removeHostTag = function (world, ref) {
    var d = daemon(world), n = norm(ref);
    if (!n) return;
    untag(d, n.name);
    d.images = d.images.filter(function (im) { return im.tags.length || im.digests.length; });
  };

  /* =====================================================================
   * docker CLI
   * ===================================================================== */

  function fail(ctx, msg, code) { ctx.err(msg); return code === undefined ? 1 : code; }

  function usageError(ctx, sub, msg) {
    ctx.err(msg);
    ctx.err("See 'docker " + sub + " --help'.");
    return 125;
  }

  function unknownFlag(ctx, sub, o) {
    if (o.missing) return usageError(ctx, sub, 'flag needs an argument: ' + o.missing);
    if (o.unknown.length) return usageError(ctx, sub, 'unknown flag: ' + o.unknown[0]);
    return 0;
  }

  // Docker Engine 29.10.1 (docs.docker.com/engine/release-notes/29): API 1.57, minimum API 1.40 (lowered from 1.44 in 29.3.0), Go 1.27.4,
  // containerd v2.4.2 and runc 1.5.3 in the static binaries, docker-init 0.19.0, server commit 54cd494 (moby tag docker-v29.10.1).
  var ENGINE = { api: '1.57', minApi: '1.40', go: 'go1.27.4', serverCommit: '54cd494', clientCommit: '54cd494', built: 'Tue Nov 24 20:55:10 2026',
    containerd: 'v2.4.2', containerdCommit: '2a1d7c9e3b8f4a56c0d9e1f2b3a4c5d6e7f80912', runc: '1.5.3', runcCommit: 'v1.5.3-0-g7a4b2c1e', init: '0.19.0', initCommit: 'de40ad0',
    buildx: 'v0.39.1', compose: 'v5.8.0' };
  KS.dockerEngine = ENGINE;

  var VERSION_TEXT = [
    'Client: Docker Engine - Community',
    ' Version:           ' + V.docker,
    ' API version:       ' + ENGINE.api,
    ' Go version:        ' + ENGINE.go,
    ' Git commit:        ' + ENGINE.clientCommit,
    ' Built:             ' + ENGINE.built,
    ' OS/Arch:           linux/amd64',
    ' Context:           default',
    '',
    'Server: Docker Engine - Community',
    ' Engine:',
    '  Version:          ' + V.docker,
    '  API version:      ' + ENGINE.api + ' (minimum version ' + ENGINE.minApi + ')',
    '  Go version:       ' + ENGINE.go,
    '  Git commit:       ' + ENGINE.serverCommit,
    '  Built:            ' + ENGINE.built,
    '  OS/Arch:          linux/amd64',
    '  Experimental:     false',
    ' containerd:',
    '  Version:          ' + ENGINE.containerd,
    '  GitCommit:        ' + ENGINE.containerdCommit,
    ' runc:',
    '  Version:          ' + ENGINE.runc,
    '  GitCommit:        ' + ENGINE.runcCommit,
    ' docker-init:',
    '  Version:          ' + ENGINE.init,
    '  GitCommit:        ' + ENGINE.initCommit,
  ];

  function cmdVersion(ctx, args) {
    var o = T.parseArgs(args, { str: ['format'], alias: { f: 'format' } });
    if (o.flags.format) {
      var data = { Client: { Version: V.docker, APIVersion: ENGINE.api, GoVersion: ENGINE.go, Os: 'linux', Arch: 'amd64' }, Server: { Version: V.docker, APIVersion: ENGINE.api, MinAPIVersion: ENGINE.minApi } };
      ctx.out(T.goTemplate(o.flags.format, data));
      return 0;
    }
    VERSION_TEXT.forEach(function (l) { ctx.out(l); });
    return 0;
  }

  function cmdInfo(ctx) {
    var d = daemon(ctx.world);
    var running = d.containers.filter(function (c) { return c.running; }).length;
    [
      'Client: Docker Engine - Community',
      ' Version:    ' + V.docker,
      ' Context:    default',
      ' Debug Mode: false',
      ' Plugins:',
      '  buildx: Docker Buildx (Docker Inc.)',
      '    Version:  ' + ENGINE.buildx,
      '    Path:     /usr/libexec/docker/cli-plugins/docker-buildx',
      '  compose: Docker Compose (Docker Inc.)',
      '    Version:  ' + ENGINE.compose,
      '    Path:     /usr/libexec/docker/cli-plugins/docker-compose',
      '',
      'Server:',
      ' Containers: ' + d.containers.length,
      '  Running: ' + running,
      '  Paused: 0',
      '  Stopped: ' + (d.containers.length - running),
      ' Images: ' + d.images.length,
      ' Server Version: ' + V.docker,
      ' Storage Driver: overlayfs',
      '  driver-type: io.containerd.snapshotter.v1',
      ' Logging Driver: json-file',
      ' Cgroup Driver: systemd',
      ' Cgroup Version: 2',
      ' Plugins:',
      '  Volume: local',
      '  Network: bridge host ipvlan macvlan null overlay',
      '  Log: awslogs fluentd gcplogs gelf journald json-file local splunk syslog',
      ' CDI spec directories:',
      '  /etc/cdi',
      '  /var/run/cdi',
      ' Swarm: inactive',
      ' Runtimes: io.containerd.runc.v2 runc',
      ' Default Runtime: runc',
      ' Init Binary: docker-init',
      ' containerd version: ' + ENGINE.containerdCommit,
      ' runc version: ' + ENGINE.runcCommit,
      ' init version: ' + ENGINE.initCommit,
      ' Security Options:',
      '  apparmor',
      '  seccomp',
      '   Profile: builtin',
      '  cgroupns',
      ' Kernel Version: 6.8.0-87-generic',
      ' Operating System: Ubuntu 24.04.3 LTS',
      ' OSType: linux',
      ' Architecture: x86_64',
      ' CPUs: 8',
      ' Total Memory: 15.52GiB',
      ' Name: kubelab',
      ' ID: 7f3c2a1e-8d4b-4c6f-9e2a-1b5d3c7e9f01',
      ' Docker Root Dir: /var/lib/docker',
      ' Debug Mode: false',
      ' Experimental: false',
      ' Insecure Registries:',
      '  ::1/128',
      '  127.0.0.0/8',
      ' Live Restore Enabled: false',
      '',
    ].forEach(function (l) { ctx.out(l); });
    return 0;
  }

  /* ---------------- docker images / rmi / tag ---------------- */

  function imageRows(d, filterRef) {
    var rows = [];
    var f = filterRef ? norm(filterRef) : null;
    d.images.slice().sort(function (a, b) { return b.created - a.created; }).forEach(function (im) {
      var names = im.tags.length ? im.tags : ['<none>:<none>'];
      names.forEach(function (name) {
        var i = name.lastIndexOf(':');
        var repo = name.slice(0, i), tag = name.slice(i + 1);
        if (f && (repo !== f.repo || (f.explicitTag && tag !== f.tag))) return;
        rows.push({ repo: repo, tag: tag, im: im });
      });
    });
    return rows;
  }

  function cmdImages(ctx, args) {
    var o = T.parseArgs(args, { bool: ['quiet', 'all', 'digests', 'no-trunc'], str: ['format', 'filter'], alias: { q: 'quiet', a: 'all' } });
    var bad = unknownFlag(ctx, 'images', o);
    if (bad) return bad;
    var d = daemon(ctx.world), t = T.now(ctx);
    var rows = imageRows(d, o.positional[0]);
    if (o.flags.quiet) {
      var seen = {};
      rows.forEach(function (r) { var id = r.im.id.slice(7, 19); if (!seen[id]) { seen[id] = 1; ctx.out(id); } });
      return 0;
    }
    if (o.flags.format) {
      rows.forEach(function (r) {
        ctx.out(T.goTemplate(o.flags.format.replace(/\\t/g, '\t'), {
          Repository: r.repo, Tag: r.tag, ID: r.im.id.slice(7, 19), CreatedSince: T.humanDuration(t - r.im.created) + ' ago',
          Size: T.humanSize(r.im.size), Digest: (r.im.digests[0] || '').replace(/^.*@/, '') || '<none>',
        }));
      });
      return 0;
    }
    var header = ['REPOSITORY', 'TAG'].concat(o.flags.digests ? ['DIGEST'] : []).concat(['IMAGE ID', 'CREATED', 'SIZE']);
    var table = [header].concat(rows.map(function (r) {
      var dg = r.im.digests.filter(function (x) { return x.indexOf(r.repo + '@') === 0; })[0];
      return [r.repo, r.tag].concat(o.flags.digests ? [dg ? dg.replace(/^.*@/, '') : '<none>'] : [])
        .concat([o.flags['no-trunc'] ? r.im.id : r.im.id.slice(7, 19), T.humanDuration(t - r.im.created) + ' ago', T.humanSize(r.im.size)]);
    }));
    U.table(table).forEach(function (l) { ctx.out(l); });
    return 0;
  }

  function cmdTag(ctx, args) {
    if (args.length !== 2) {
      ctx.err('docker: \'docker tag\' requires 2 arguments\n\nUsage:  docker tag SOURCE_IMAGE[:TAG] TARGET_IMAGE[:TAG]\n\nRun \'docker tag --help\' for more information');
      return 1;
    }
    var d = daemon(ctx.world);
    var img = findImage(d, args[0]);
    if (!img) return fail(ctx, 'Error response from daemon: No such image: ' + (norm(args[0]) ? norm(args[0]).name : args[0]));
    var target = norm(args[1]);
    if (!target) return fail(ctx, 'Error parsing reference: "' + args[1] + '" is not a valid repository/tag: invalid reference format');
    addTag(d, img, target.name);
    return 0;
  }

  function cmdRmi(ctx, args) {
    var o = T.parseArgs(args, { bool: ['force', 'no-prune'], alias: { f: 'force' } });
    var d = daemon(ctx.world), code = 0;
    if (!o.positional.length) return usageError(ctx, 'rmi', "\"docker rmi\" requires at least 1 argument.");
    o.positional.forEach(function (ref) {
      var img = findImage(d, ref);
      if (!img) { ctx.err('Error response from daemon: No such image: ' + (norm(ref) ? norm(ref).name : ref)); code = 1; return; }
      var n = norm(ref);
      var byName = n && img.tags.indexOf(n.name) >= 0;
      if (byName && img.tags.length > 1) { img.tags = img.tags.filter(function (x) { return x !== n.name; }); ctx.out('Untagged: ' + n.name); return; }
      img.tags.forEach(function (x) { ctx.out('Untagged: ' + x); });
      img.digests.forEach(function (x) { ctx.out('Untagged: ' + x); });
      ctx.out('Deleted: ' + img.id);
      d.images = d.images.filter(function (x) { return x !== img; });
    });
    return code;
  }

  /* ---------------- docker inspect ---------------- */

  function inspectImage(im) {
    var cfg = {};
    ['User', 'ExposedPorts', 'Env', 'Cmd', 'WorkingDir', 'Entrypoint', 'Labels', 'StopSignal'].forEach(function (k) {
      if (im.config[k] !== undefined) cfg[k] = im.config[k];
    });
    if (cfg.User === undefined) cfg.User = '';
    return {
      Id: im.id, RepoTags: im.tags.slice(), RepoDigests: im.digests.slice().sort(), Parent: '', Comment: im.comment || 'buildkit.dockerfile.v0',
      Created: U.isoTime(im.created).replace('Z', '.' + String(U.hashString(im.id) % 1e9).padStart(9, '0') + 'Z'),
      DockerVersion: '', Author: '', Config: cfg, Architecture: 'amd64', Os: 'linux', Size: im.size,
      GraphDriver: {
        Data: null,
        Name: 'overlayfs',
      },
      RootFS: { Type: 'layers', Layers: im.layers.map(function (l) { return T.sha('diff:' + l.digest); }) },
      Metadata: { LastTagTime: '0001-01-01T00:00:00Z' },
    };
  }

  function cmdInspect(ctx, args) {
    var o = T.parseArgs(args, { str: ['format', 'type'], bool: ['size'], alias: { f: 'format', s: 'size' } });
    var bad = unknownFlag(ctx, 'inspect', o);
    if (bad) return bad;
    if (!o.positional.length) return usageError(ctx, 'inspect', '"docker inspect" requires at least 1 argument.');
    var d = daemon(ctx.world), found = [], code = 0;
    o.positional.forEach(function (ref) {
      var im = findImage(d, ref);
      var c = !im && d.containers.filter(function (x) { return x.name === ref || x.id.indexOf(ref) === 0; })[0];
      if (im) found.push(inspectImage(im));
      else if (c) found.push(c.inspect);
      else { ctx.err('Error: No such object: ' + ref); code = 1; }
    });
    if (o.flags.format) {
      var tpl = o.flags.format.replace(/^'(.*)'$/, '$1');
      try { found.forEach(function (x) { ctx.out(T.goTemplate(tpl, x)); }); } catch (e) { return fail(ctx, e.message); }
      return code;
    }
    if (found.length || !code) ctx.out(JSON.stringify(found, null, 4));
    return code;
  }

  /* ---------------- docker login / logout ---------------- */

  async function cmdLogin(ctx, args) {
    var o = T.parseArgs(args, { str: ['username', 'password'], bool: ['password-stdin'], alias: { u: 'username', p: 'password' } });
    var bad = unknownFlag(ctx, 'login', o);
    if (bad) return bad;
    var host = o.positional[0] ? o.positional[0].replace(/^https?:\/\//, '').replace(/\/.*$/, '') : 'docker.io';
    if (host === 'index.docker.io' || host === 'registry-1.docker.io') host = 'docker.io';
    var user = o.flags.username, pass = o.flags.password;
    if (o.flags['password-stdin']) {
      if (pass) return fail(ctx, '--password and --password-stdin are mutually exclusive');
      if (!user) return fail(ctx, 'Must provide --username with --password-stdin');
      pass = String(ctx.stdin || '').replace(/\r?\n$/, '');
    } else if (pass) {
      ctx.err('WARNING! Using --password via the CLI is insecure. Use --password-stdin.');
    }
    if (!user) {
      if (host === 'docker.io' && !o.flags.username) {
        ctx.out('');
        ctx.out('Log in with your Docker ID or email address to push and pull images from Docker Hub. If you don\'t have a Docker ID, head over to https://hub.docker.com/ to create one.');
        ctx.out('');
      }
      user = String(await ctx.read('Username: ') || '').trim();
      if (!user) return fail(ctx, 'Error: Non-null Username Required');
    }
    if (!pass) {
      pass = String(await ctx.read('Password: ', { secret: true }) || '');
      if (!pass) return fail(ctx, 'Error: Password Required');
    }
    if (KS.registry.hostKind(host) === 'unknown') {
      return fail(ctx, 'Error response from daemon: Get "https://' + host + '/v2/": dial tcp: lookup ' + host + ' on 127.0.0.53:53: no such host');
    }
    await ctx.sleep(600);
    var cfg = readDockerConfig(ctx);
    cfg.auths[authKey(host)] = { auth: U.b64encode(user + ':' + pass) };
    writeDockerConfig(ctx, cfg);
    ctx.err('');
    ctx.err("WARNING! Your credentials are stored unencrypted in '" + (ctx.home || '/home/student') + "/.docker/config.json'.");
    ctx.err('Configure a credential helper to remove this warning. See');
    ctx.err('https://docs.docker.com/go/credential-store/');
    ctx.err('');
    ctx.out('Login Succeeded');
    return 0;
  }

  function cmdLogout(ctx, args) {
    var host = args[0] ? args[0].replace(/^https?:\/\//, '') : 'docker.io';
    var cfg = readDockerConfig(ctx);
    var key = authKey(host);
    if (!cfg.auths[key]) { ctx.out('Not logged in to ' + (host === 'docker.io' ? 'https://index.docker.io/v1/' : host)); return 0; }
    delete cfg.auths[key];
    writeDockerConfig(ctx, cfg);
    ctx.out('Removing login credentials for ' + (host === 'docker.io' ? 'https://index.docker.io/v1/' : host));
    return 0;
  }

  /* ---------------- docker pull / push ---------------- */

  async function cmdPull(ctx, args) {
    var o = T.parseArgs(args, { bool: ['quiet', 'all-tags'], str: ['platform'], alias: { q: 'quiet', a: 'all-tags' } });
    var bad = unknownFlag(ctx, 'pull', o);
    if (bad) return bad;
    if (o.positional.length !== 1) return usageError(ctx, 'pull', '"docker pull" requires exactly 1 argument.');
    var r = await pullInto(ctx, daemon(ctx.world), o.positional[0], o.flags.quiet);
    if (r.error) return fail(ctx, r.error);
    ctx.out(r.display);
    return 0;
  }

  async function cmdPush(ctx, args) {
    var o = T.parseArgs(args, { bool: ['quiet', 'all-tags', 'disable-content-trust'], str: ['platform'], alias: { q: 'quiet', a: 'all-tags' } });
    var bad = unknownFlag(ctx, 'push', o);
    if (bad) return bad;
    if (o.positional.length !== 1) return usageError(ctx, 'push', '"docker push" requires exactly 1 argument.');
    KS.registry.select(ctx.cluster);
    var d = daemon(ctx.world);
    var n = norm(o.positional[0]);
    if (!n) return fail(ctx, 'invalid reference format');
    var tags = o.flags['all-tags'] ? imageRows(d, n.repo).map(function (r) { return r.tag; }) : [n.tag];
    if (!tags.length || !findImage(d, n.repo + ':' + tags[0])) return fail(ctx, 'An image does not exist locally with the tag: ' + n.repo);
    var kind = KS.registry.hostKind(n.host);
    ctx.out('The push refers to repository [' + n.full + ']');
    for (var i = 0; i < tags.length; i++) {
      var img = findImage(d, n.repo + ':' + tags[i]);
      var layers = img.layers.slice().reverse();
      if (kind === 'unknown') {
        return fail(ctx, 'Get "https://' + n.host + '/v2/": dial tcp: lookup ' + n.host + ' on 127.0.0.53:53: no such host');
      }
      var denied = (n.host === 'docker.io' && /^library\//.test(n.path)) || (kind === 'auth' && !loggedIn(ctx, n.host));
      if (denied) {
        layers.forEach(function (l) { ctx.out(l.digest.slice(7, 19) + ': Preparing'); });
        await ctx.sleep(300);
        if (n.host === 'ghcr.io') return fail(ctx, 'unauthorized: unauthenticated: User cannot be authenticated with the token provided.');
        return fail(ctx, 'denied: requested access to the resource is denied');
      }
      var prior = KS.registry.resolve(n.full + ':' + tags[i]);
      var res = KS.registry.push(n.full + ':' + tags[i], {
        base: img.baseRef, layers: img.layers, config: img.config, files: img.files, packages: img.packages, at: T.now(ctx),
      });
      if (res.error) return fail(ctx, res.error);
      var sameRepoBefore = prior && prior.entry;
      for (var j = 0; j < layers.length; j++) {
        var l = layers[j];
        var line = l.digest.slice(7, 19) + ': ' + (res.existed || (sameRepoBefore && j > 0) ? 'Layer already exists' :
          (n.host === 'docker.io' && j > 0 && /^[a-z0-9-]+$/.test(String(img.baseRef).split(':')[0]) ? 'Mounted from library/' + String(img.baseRef).split(':')[0] : 'Pushed'));
        ctx.out(line);
        await ctx.sleep(res.existed ? 30 : 120);
      }
      var digestRef = n.repo + '@' + res.digest;
      if (img.digests.indexOf(digestRef) < 0) img.digests.push(digestRef);
      ctx.out(tags[i] + ': digest: ' + res.digest + ' size: ' + res.size);
    }
    return 0;
  }

  /* ---------------- docker build ---------------- */

  var STEP_INSTR = { FROM: 1, RUN: 1, COPY: 1, ADD: 1, WORKDIR: 1 };
  var KNOWN_INSTR = toSet(['FROM', 'RUN', 'COPY', 'ADD', 'WORKDIR', 'ENV', 'EXPOSE', 'USER', 'CMD', 'ENTRYPOINT', 'LABEL', 'ARG',
    'HEALTHCHECK', 'SHELL', 'STOPSIGNAL', 'VOLUME', 'ONBUILD', 'MAINTAINER']);

  function parseDockerfile(text) {
    var lines = String(text).split('\n'), out = [], buf = '', startLine = 0;
    for (var i = 0; i < lines.length; i++) {
      var raw = lines[i];
      if (!buf && /^\s*#/.test(raw)) continue;
      if (!buf && !raw.trim()) continue;
      if (!buf) startLine = i + 1;
      if (/\\\s*$/.test(raw)) { buf += raw.replace(/\\\s*$/, '') + ' '; continue; }
      buf += raw;
      var m = /^\s*(\S+)\s*([\s\S]*)$/.exec(buf);
      buf = '';
      if (!m) continue;
      out.push({ instr: m[1].toUpperCase(), word: m[1], args: m[2].trim(), line: startLine, text: m[1].toUpperCase() + ' ' + m[2].trim().replace(/\s+/g, ' ') });
    }
    return out;
  }

  function jsonOrShell(args) {
    if (/^\[/.test(args)) { try { return JSON.parse(args); } catch (e) { /* shell form */ } }
    return ['/bin/sh', '-c', args];
  }

  function substArgs(text, vars) {
    return String(text).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, function (all, a, def, b) {
      var k = a || b;
      return vars[k] !== undefined && vars[k] !== '' ? vars[k] : (def !== undefined ? def : '');
    });
  }

  function parseKeyValues(args) {
    var out = {}, m, re = /([A-Za-z_][\w.-]*)=("(?:[^"\\]|\\.)*"|'[^']*'|\S*)/g;
    if (!/=/.test(args.split(/\s+/)[0])) {
      var sp = args.indexOf(' ');
      if (sp > 0) out[args.slice(0, sp)] = args.slice(sp + 1).trim();
      return out;
    }
    while ((m = re.exec(args)) !== null) out[m[1]] = m[2].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
    return out;
  }

  function buildError(lines, ctx, msg) {
    lines.forEach(function (l) { ctx.out(l); });
    ctx.err('ERROR: failed to build: failed to solve: ' + msg);
    return 1;
  }

  function snippet(instrs, text, at) {
    var src = String(text).split('\n');
    var out = ['Dockerfile:' + at, '--------------------'];
    for (var i = Math.max(1, at - 2); i <= Math.min(src.length, at + 2); i++) {
      if (i === src.length && !src[i - 1]) break;
      out.push(T.padStart(String(i), 4) + ' | ' + (i === at ? '>>> ' : '    ') + src[i - 1]);
    }
    out.push('--------------------');
    return out;
  }

  function contextFiles(ctx, dir) {
    return T.walk(ctx, dir, { skip: function (n) { return n === '.git'; } });
  }

  function copyInto(ctx, stage, ctxDir, srcs, dest, fromStage) {
    var files = {}, missing = null;
    var workdir = stage.config.WorkingDir || '/';
    var absDest = dest[0] === '/' ? dest : workdir.replace(/\/$/, '') + '/' + dest;
    var all = fromStage ? Object.keys(fromStage.files) : contextFiles(ctx, ctxDir);
    var isDirDest = /\/$/.test(dest) || srcs.length > 1;
    srcs.forEach(function (src) {
      var clean = src.replace(/^\.\//, '').replace(/\/$/, '');
      var matched;
      if (fromStage) {
        var p = src[0] === '/' ? src : (fromStage.config.WorkingDir || '/').replace(/\/$/, '') + '/' + src;
        matched = all.filter(function (f) { return f === p || f.indexOf(p.replace(/\/$/, '') + '/') === 0; });
        matched.forEach(function (f) {
          var rel = f === p ? f.replace(/^.*\//, '') : f.slice(p.replace(/\/$/, '').length + 1);
          var target = (isDirDest || f !== p) ? absDest.replace(/\/$/, '') + '/' + rel : absDest;
          files[target] = fromStage.files[f];
        });
        if (!matched.length && !stage.fromBase) missing = src;
        return;
      }
      if (clean === '.' || clean === '') matched = all;
      else if (/[*?]/.test(clean)) matched = all.filter(function (f) { return T.wildcard(clean, f); });
      else matched = all.filter(function (f) { return f === clean || f.indexOf(clean + '/') === 0; });
      if (!matched.length) { missing = missing || src; return; }
      matched.forEach(function (f) {
        var r = T.readFile(ctx, ctxDir.replace(/\/$/, '') + '/' + f);
        var dirSrc = clean === '.' || clean === '' || f !== clean;
        var rel = clean === '.' || clean === '' ? f : (dirSrc && !/[*?]/.test(clean) ? f.slice(clean.length + 1) : f.replace(/^.*\//, ''));
        var target = isDirDest || dirSrc ? absDest.replace(/\/$/, '') + '/' + rel : absDest;
        files[target] = r.ok ? r.text : '';
      });
    });
    return { files: files, missing: missing };
  }

  function userDefFor(userSpec, users) {
    var name = String(userSpec).split(':')[0], group = String(userSpec).split(':')[1];
    var uid = /^\d+$/.test(name) ? parseInt(name, 10) : (users[name] !== undefined ? users[name] : 1000);
    var gid = group && /^\d+$/.test(group) ? parseInt(group, 10) : uid;
    return { uid: uid, gid: gid, name: /^\d+$/.test(name) ? (uid === 0 ? 'root' : String(uid)) : name };
  }

  function vertexLine(label, secs, width) {
    var t = secs.toFixed(1) + 's';
    var body = ' => ' + label;
    if (body.length > width - t.length - 1) body = body.slice(0, width - t.length - 2);
    return T.padEnd(body, width - t.length) + t;
  }

  async function cmdBuild(ctx, args) {
    var o = T.parseArgs(args, {
      str: ['tag', 'file', 'progress', 'platform', 'build-arg', 'target', 'network', 'label', 'output', 'cache-from', 'iidfile', 'builder'],
      multi: ['tag', 'build-arg', 'label'], bool: ['no-cache', 'pull', 'quiet', 'push', 'load', 'rm', 'force-rm', 'compress'],
      alias: { t: 'tag', f: 'file', q: 'quiet', o: 'output' },
    });
    if (o.unknown.length || o.missing) {
      ctx.err('ERROR: ' + (o.missing ? 'flag needs an argument: ' + o.missing : 'unknown flag: ' + o.unknown[0].replace(/=.*/, '')));
      return 1;
    }
    if (o.positional.length !== 1) {
      ctx.err('ERROR: "docker buildx build" requires exactly 1 argument.');
      ctx.err("See 'docker buildx build --help'.");
      ctx.err('');
      ctx.err('Usage:  docker buildx build [OPTIONS] PATH | URL | -');
      ctx.err('');
      ctx.err('Start a build');
      return 1;
    }
    var ctxDir = ctx.fs.resolve(o.positional[0]);
    if (!ctx.fs.isDir(ctxDir)) { ctx.err('ERROR: failed to build: unable to prepare context: path "' + o.positional[0] + '" not found'); return 1; }
    var dfName = o.flags.file || 'Dockerfile';
    var dfPath = o.flags.file ? ctx.fs.resolve(o.flags.file) : ctxDir.replace(/\/$/, '') + '/Dockerfile';
    var df = T.readFile(ctx, dfPath);
    var tags = (o.flags.tag || []).map(function (t) { return norm(t); });
    if (tags.some(function (t) { return !t; })) { ctx.err('ERROR: failed to build: invalid tag "' + o.flags.tag.join(', ') + '": invalid reference format'); return 1; }
    var plain = o.flags.progress === 'plain' || (!ctx.isTTY && o.flags.progress !== 'tty');
    var quiet = !!o.flags.quiet;
    var width = 100;
    var d = daemon(ctx.world), t = T.now(ctx);
    var rng = U.rng('build:' + (df.text || '') + ':' + d.seq++);
    var vertices = [];
    function vertex(label, secs, subs, cached) { vertices.push({ label: label, secs: secs, subs: subs || [], cached: cached }); }
    function render(finished, errorAt) {
      if (quiet) return [];
      var total = vertices.reduce(function (a, v) { return a + v.secs; }, 0) + 0.3;
      var lines = [];
      if (plain) {
        lines.push('#0 building with "default" instance using docker driver', '');
        vertices.forEach(function (v, i) {
          var id = '#' + (i + 1);
          lines.push(id + ' ' + (v.cached ? 'CACHED ' : '') + v.label);
          v.subs.forEach(function (s) { lines.push(id + ' ' + s.text + (s.done ? ' done' : '')); });
          if (v.error) lines.push(id + ' ERROR: ' + v.error);
          else if (!v.cached) lines.push(id + ' DONE ' + v.secs.toFixed(1) + 's');
          lines.push('');
        });
        return lines;
      }
      var top = vertices.length;
      lines.push(T.padEnd('[+] Building ' + total.toFixed(1) + 's (' + (errorAt ? top - 1 : top) + '/' + top + ')' + (finished ? ' FINISHED' : ''), width - 14) + 'docker:default');
      vertices.forEach(function (v) {
        lines.push(vertexLine((v.error ? 'ERROR ' : v.cached ? 'CACHED ' : '') + v.label, v.secs, width));
        v.subs.forEach(function (s) { if (!s.plainOnly) lines.push(vertexLine('=> ' + s.text, s.secs || 0, width)); });
      });
      return lines;
    }
    var dfSize = df.ok ? U.utf8Bytes(df.text).length : 2;
    vertex('[internal] load build definition from ' + dfName.replace(/^.*\//, ''), 0.0, [{ text: 'transferring dockerfile: ' + dfSize + 'B', done: true }]);
    if (!df.ok) {
      ctx.out(render(true, true).join('\n'));
      ctx.err('ERROR: failed to build: failed to solve: failed to read dockerfile: open ' + dfName.replace(/^.*\//, '') + ': no such file or directory');
      return 1;
    }
    var instrs = parseDockerfile(df.text);
    var bad = instrs.filter(function (x) { return !KNOWN_INSTR[x.instr]; })[0];
    if (bad) {
      var sugg = Object.keys(KNOWN_INSTR).filter(function (k) { return U.hashString && levenshtein(k, bad.instr) <= 2; })[0];
      return buildError(render(true, true).concat(snippet(instrs, df.text, bad.line)), ctx,
        'dockerfile parse error on line ' + bad.line + ': unknown instruction: ' + bad.word + (sugg ? ' (did you mean ' + sugg.toLowerCase() + '?)' : ''));
    }
    var buildArgs = {};
    (o.flags['build-arg'] || []).forEach(function (kv) { var i = kv.indexOf('='); if (i > 0) buildArgs[kv.slice(0, i)] = kv.slice(i + 1); });
    var globalArgs = {};
    var stages = [], stage = null, users = {};
    var firstFrom = instrs.findIndex(function (x) { return x.instr === 'FROM'; });
    if (firstFrom < 0) return buildError(render(true, true), ctx, 'no build stage in current context');
    instrs.slice(0, firstFrom).forEach(function (x) {
      if (x.instr === 'ARG') { var kv = x.args.split('='); globalArgs[kv[0]] = buildArgs[kv[0]] !== undefined ? buildArgs[kv[0]] : (kv[1] || ''); }
    });
    instrs.forEach(function (x) {
      if (x.instr !== 'FROM') { if (stage) stage.instrs.push(x); return; }
      var parts = substArgs(x.args, globalArgs).split(/\s+/).filter(function (p) { return !/^--platform=/.test(p); });
      stage = { ref: parts[0], name: /^as$/i.test(parts[1] || '') ? parts[2] : null, instrs: [], line: x.line, index: stages.length };
      stages.push(stage);
    });
    stages.forEach(function (s) {
      s.steps = 1 + s.instrs.filter(function (x) { return STEP_INSTR[x.instr]; }).length;
      s.label = s.name || (stages.length > 1 ? 'stage-' + s.index : '');
    });
    var bases = {};
    stages.forEach(function (s) {
      if (stages.some(function (o2) { return o2.name === s.ref && o2.index < s.index; })) return;
      if (bases[s.ref]) return;
      var local = findImage(d, s.ref);
      var n = norm(s.ref);
      vertex('[internal] load metadata for ' + (n ? n.host + '/' + n.path + ':' + n.tag : s.ref), local ? 0.0 : 0.6 + rng.next() * 1.2);
      bases[s.ref] = local ? { record: local, local: true } : remoteImage(s.ref, t);
    });
    vertex('[internal] load .dockerignore', 0.0, [{ text: 'transferring context: 2B', done: true }]);
    var failed = stages.map(function (s) { return bases[s.ref]; }).filter(function (b) { return b && b.error; })[0];
    if (failed) {
      var fs0 = stages.filter(function (s) { return bases[s.ref] === failed; })[0];
      var n0 = norm(fs0.ref) || { host: 'docker.io', path: fs0.ref, tag: 'latest' };
      var full0 = n0.host + '/' + n0.path + ':' + n0.tag;
      vertices[vertices.length - 2].error = full0 + ': not found';
      var why = /manifest unknown|not found/.test(failed.error) ? full0 + ': not found' : 'pull access denied, repository does not exist or may require authorization: server message: insufficient_scope: authorization failed';
      return buildError(render(true, true), ctx, fs0.ref + ': failed to resolve source metadata for ' + full0 + ': ' + why);
    }
    var ctxListed = false, built = {}, cacheKey = '';
    for (var si = 0; si < stages.length; si++) {
      var s = stages[si];
      var prefix = s.label ? s.label + ' ' : '';
      var fromStage = built[s.ref];
      var base = fromStage ? null : bases[s.ref];
      var baseRec = fromStage ? null : base.record;
      var st = {
        config: JSON.parse(JSON.stringify(fromStage ? fromStage.config : baseRec.config)),
        files: Object.assign({}, fromStage ? fromStage.files : baseRec.files),
        baseRef: fromStage ? fromStage.baseRef : baseRec.baseRef,
        layers: (fromStage ? fromStage.layers : baseRec.layers).slice(),
        packages: (fromStage ? fromStage.packages : baseRec.packages) || null,
        fromBase: true,
      };
      cacheKey = fromStage ? fromStage.key : baseRec.id;
      var nb = norm(s.ref);
      var digest = baseRec ? (baseRec.digests[0] || '').replace(/^.*@/, '') : '';
      var fromLabel = fromStage ? '[' + prefix + '1/' + s.steps + '] FROM ' + s.ref : '[' + prefix + '1/' + s.steps + '] FROM ' + (nb ? nb.host + '/' + nb.path + ':' + nb.tag : s.ref) + (digest ? '@' + digest : '');
      var pulledNow = base && !base.local;
      vertex(fromLabel, pulledNow ? 1.5 + rng.next() * 2 : 0.0, digest ? [{ text: 'resolve ' + (nb.host + '/' + nb.path + ':' + nb.tag) + '@' + digest, secs: 0.0, done: true }] : []);
      if (pulledNow && !findImage(d, s.ref)) { d.images.push(baseRec); addTag(d, baseRec, nb.name); }
      var stepNo = 1, vars = Object.assign({}, globalArgs);
      for (var k = 0; k < s.instrs.length; k++) {
        var x = s.instrs[k];
        var a = substArgs(x.args, Object.assign({}, vars, envMap(st.config.Env)));
        if (STEP_INSTR[x.instr]) stepNo += 1;
        var label = '[' + prefix + stepNo + '/' + s.steps + '] ' + x.instr + ' ' + x.args.replace(/\s+/g, ' ');
        cacheKey = U.hexDigest(cacheKey + '|' + x.text + '|' + JSON.stringify(st.files).length, 16);
        if (x.instr === 'ARG') { var kv = a.split('='); vars[kv[0]] = buildArgs[kv[0]] !== undefined ? buildArgs[kv[0]] : (kv[1] || globalArgs[kv[0]] || ''); continue; }
        if (x.instr === 'ENV') {
          var envs = parseKeyValues(a);
          var cur = envMap(st.config.Env);
          Object.keys(envs).forEach(function (key) { cur[key] = envs[key]; });
          st.config.Env = envList(cur);
          continue;
        }
        if (x.instr === 'EXPOSE') { st.config.ExposedPorts = st.config.ExposedPorts || {}; a.split(/\s+/).forEach(function (p) { st.config.ExposedPorts[p.indexOf('/') > 0 ? p : p + '/tcp'] = {}; }); continue; }
        if (x.instr === 'USER') { st.config.User = a.trim(); st.config.userDef = userDefFor(a.trim(), users); continue; }
        if (x.instr === 'CMD') { st.config.Cmd = jsonOrShell(a); continue; }
        if (x.instr === 'ENTRYPOINT') { st.config.Entrypoint = jsonOrShell(a); if (!/^\[/.test(a)) st.config.Cmd = null; continue; }
        if (x.instr === 'LABEL' || x.instr === 'MAINTAINER') { st.config.Labels = Object.assign({}, st.config.Labels || {}, x.instr === 'LABEL' ? parseKeyValues(a) : { maintainer: a }); continue; }
        if (x.instr === 'STOPSIGNAL') { st.config.StopSignal = a; continue; }
        if (x.instr === 'HEALTHCHECK') { st.config.Healthcheck = a; continue; }
        if (!STEP_INSTR[x.instr]) continue;
        var cached = !o.flags['no-cache'] && d.cache[cacheKey];
        if (x.instr === 'WORKDIR') {
          st.config.WorkingDir = a[0] === '/' ? a : (st.config.WorkingDir || '/').replace(/\/$/, '') + '/' + a;
          vertex(label, cached ? 0 : 0.1, [], cached);
        } else if (x.instr === 'RUN') {
          var script = a.replace(/^\[(.*)\]$/, function (all) { try { return JSON.parse(all).join(' '); } catch (e) { return all; } });
          var um = /(?:useradd|adduser)\b[^;&|]*?(?:-u|--uid)\s+(\d+)[^;&|]*?\s([a-z_][\w-]*)\s*(?:$|[;&|])/.exec(script);
          if (um) users[um[2]] = parseInt(um[1], 10);
          var am = /adduser\s+(?:-[A-Za-z]+\s+)*([a-z_][\w-]*)/.exec(script);
          if (am && users[am[1]] === undefined) users[am[1]] = 1000 + Object.keys(users).length;
          var exitM = /(?:^|[;&|]\s*)(?:exit\s+([1-9]\d*)|false)\s*$/.exec(script.trim());
          var secs = cached ? 0 : runSeconds(script, rng);
          var subs = cached ? [] : runOutput(script, st).map(function (l) { return { text: l, plainOnly: true }; });
          if (exitM) {
            vertex(label, 0.2, subs);
            vertices[vertices.length - 1].error = 'process "/bin/sh -c ' + script + '" did not complete successfully: exit code: ' + (exitM[1] || 1);
            var errLines = render(true, true).concat(['------', ' > ' + label.replace(/^\[/, '[') + ':', '------']).concat(snippet(instrs, df.text, x.line));
            return buildError(errLines, ctx, 'process "/bin/sh -c ' + script + '" did not complete successfully: exit code: ' + (exitM[1] || 1));
          }
          st.packages = notePackages(script, st.packages);
          st.layers.push({ digest: T.sha('run:' + cacheKey), size: 1000 + Math.round(secs * 900000) });
          vertex(label, secs, subs, cached);
        } else {
          var flags = a.match(/^(--\S+\s+)*/)[0];
          var rest = a.slice(flags.length).trim();
          var fromM = /--from=(\S+)/.exec(flags);
          var parts2 = /^\[/.test(rest) ? JSON.parse(rest) : rest.split(/\s+/);
          var dest = parts2.pop();
          if (!fromM && !ctxListed) {
            var listed = contextFiles(ctx, ctxDir);
            var bytes = listed.reduce(function (acc, f) { var r2 = T.readFile(ctx, ctxDir.replace(/\/$/, '') + '/' + f); return acc + (r2.ok ? U.utf8Bytes(r2.text).length : 0); }, 0);
            vertex('[internal] load build context', 0.0, [{ text: 'transferring context: ' + (bytes < 1000 ? bytes + 'B' : (bytes / 1000).toFixed(2) + 'kB'), done: true }]);
            ctxListed = true;
          }
          var src = fromM ? built[fromM[1]] || (stages.filter(function (z) { return String(z.index) === fromM[1]; })[0] && built[String(fromM[1])]) : null;
          if (fromM && !src) {
            var ext = findImage(d, fromM[1]) || (remoteImage(fromM[1], t).record);
            src = ext ? { files: ext.files, config: ext.config } : null;
          }
          var cp = copyInto(ctx, st, ctxDir, parts2, dest, src);
          if (cp.missing) {
            vertex(label, 0.0, []);
            vertices[vertices.length - 1].error = 'failed to calculate checksum of ref';
            var ref8 = U.hexDigest('ref' + cacheKey, 25);
            return buildError(render(true, true).concat(snippet(instrs, df.text, x.line)), ctx,
              'failed to compute cache key: failed to calculate checksum of ref ' + ref8 + '::' + U.hexDigest('ctx' + cacheKey, 25) + ': "/' + cp.missing.replace(/^\.?\//, '') + '": not found');
          }
          Object.assign(st.files, cp.files);
          st.layers.push({ digest: T.sha('copy:' + cacheKey + JSON.stringify(cp.files).length), size: 300 + JSON.stringify(cp.files).length });
          vertex(label, cached ? 0 : 0.1, [], cached);
        }
        d.cache[cacheKey] = true;
      }
      st.key = cacheKey;
      built[s.name || String(s.index)] = st;
      if (s.name) built[s.name] = st;
      stage = st;
    }
    var finalSt = stage;
    var id = T.sha('built:' + cacheKey + ':' + JSON.stringify(finalSt.config) + JSON.stringify(Object.keys(finalSt.files)));
    var exportSubs = [{ text: 'exporting layers', secs: 0.1, done: true }, { text: 'writing image ' + id, secs: 0.0, done: true }];
    tags.forEach(function (tg) { exportSubs.push({ text: 'naming to ' + tg.host + '/' + tg.path + ':' + tg.tag, secs: 0.0, done: true }); });
    vertex('exporting to image', 0.1, exportSubs);
    var total = vertices.reduce(function (acc, v) { return acc + v.secs; }, 0);
    await ctx.sleep(Math.min(4000, 300 + total * 400));
    var rec = d.images.filter(function (im) { return im.id === id; })[0];
    if (!rec) {
      rec = {
        id: id, tags: [], digests: [], created: t, size: sumLayers(finalSt.layers), config: finalSt.config,
        baseRef: finalSt.baseRef, layers: finalSt.layers, files: finalSt.files, comment: 'buildkit.dockerfile.v0', packages: finalSt.packages,
      };
      d.images.push(rec);
    }
    tags.forEach(function (tg) { addTag(d, rec, tg.name); });
    d.images = d.images.filter(function (im) { return im.tags.length || im === rec || im.digests.length; });
    if (quiet) { ctx.out(id); return 0; }
    render(true).forEach(function (l) { ctx[plain ? 'err' : 'out'](l); });
    return 0;
  }

  function envMap(list) {
    var o = {};
    (list || []).forEach(function (kv) { var i = kv.indexOf('='); if (i > 0) o[kv.slice(0, i)] = kv.slice(i + 1); });
    return o;
  }

  function runSeconds(script, rng) {
    if (/pip3? install|npm (ci|install)|go build|mvn|gradle/.test(script)) return 4 + rng.next() * 6;
    if (/apk add|apt-get (update|install)|apt (update|install)|dnf|yum/.test(script)) return 2 + rng.next() * 4;
    return 0.2 + rng.next() * 0.6;
  }

  function runOutput(script, st) {
    var out = [];
    if (/apk add/.test(script)) {
      out.push('0.312 fetch https://dl-cdn.alpinelinux.org/alpine/v3.22/main/x86_64/APKINDEX.tar.gz');
      out.push('0.611 fetch https://dl-cdn.alpinelinux.org/alpine/v3.22/community/x86_64/APKINDEX.tar.gz');
      out.push('1.204 OK: 12 MiB in 27 packages');
    }
    if (/apt-get update|apt update/.test(script)) {
      out.push('0.402 Get:1 http://deb.debian.org/debian trixie InRelease [140 kB]');
      out.push('1.733 Fetched 9842 kB in 1s (8143 kB/s)');
      out.push('2.104 Reading package lists...');
    }
    if (/pip3? install/.test(script)) {
      var pkgs = script.replace(/.*pip3? install/, '').split(/\s+/).filter(function (w) { return w && w[0] !== '-' && !/[;&|]/.test(w); });
      if (/-r\s+\S+/.test(script)) out.push('0.912 Collecting dependencies from requirements file');
      pkgs.forEach(function (p) { out.push('1.' + String(100 + out.length * 37).slice(0, 3) + ' Collecting ' + p); });
      out.push('4.882 Successfully installed ' + (pkgs.join(' ') || 'packages'));
    }
    return out;
  }

  function notePackages(script, list) {
    var m = /pip3? install\s+([^;&|]+)/.exec(script);
    if (!m) return list;
    var out = (list || []).slice();
    m[1].split(/\s+/).forEach(function (w) {
      var mm = /^([A-Za-z0-9_.-]+)==([\w.]+)$/.exec(w);
      if (mm) out.push({ type: 'pip', name: mm[1].toLowerCase(), version: mm[2] });
    });
    return out;
  }

  function levenshtein(a, b) {
    var m = [], i, j;
    for (i = 0; i <= a.length; i++) m[i] = [i];
    for (j = 0; j <= b.length; j++) m[0][j] = j;
    for (i = 1; i <= a.length; i++) {
      for (j = 1; j <= b.length; j++) m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    return m[a.length][b.length];
  }

  /* ---------------- docker run / ps / stop / rm ---------------- */

  var NAME_A = ['admiring', 'brave', 'clever', 'eager', 'focused', 'gifted', 'happy', 'jolly', 'keen', 'nifty', 'quirky', 'zealous'];
  var NAME_B = ['turing', 'hopper', 'lovelace', 'curie', 'darwin', 'euler', 'galileo', 'hamilton', 'knuth', 'noether', 'ritchie', 'wozniak'];

  function containerUser(rec, resolved, override) {
    var spec = override || rec.config.User || '';
    if (!spec) {
      var u = resolved && resolved.def && resolved.def.user;
      return u && u.uid ? { uid: u.uid, gid: u.gid || u.uid, name: u.name || String(u.uid) } : { uid: 0, gid: 0, name: 'root' };
    }
    if (rec.config.userDef && !override) return rec.config.userDef;
    var known = { 0: 'root', 101: 'nginx', 999: 'redis', 1000: 'node', 65532: 'nonroot' };
    var uid = /^\d+/.test(spec) ? parseInt(spec, 10) : 1000;
    return { uid: uid, gid: uid, name: /^\d+/.test(spec) ? (known[uid] || '') : spec.split(':')[0] };
  }

  function imageFiles(rec, resolved) {
    var base = {};
    try { if (resolved && !resolved.error) base = KS.images.files(resolved); } catch (e) { base = {}; }
    return Object.assign({}, base, rec.files || {});
  }

  function runSimple(argv, env) {
    var cmd = argv[0], args = argv.slice(1), out = [], err = [], code = 0;
    var name = String(cmd).replace(/^.*\//, '');
    var files = env.files, u = env.user;
    var idLine = 'uid=' + u.uid + (u.name ? '(' + u.name + ')' : '') + ' gid=' + u.gid + (u.name ? '(' + u.name + ')' : '') + ' groups=' + u.gid + (u.name ? '(' + u.name + ')' : '');
    var table = {
      id: function () { out.push(idLine); },
      whoami: function () { if (u.name) out.push(u.name); else { err.push('whoami: cannot find name for user ID ' + u.uid); code = 1; } },
      echo: function () { out.push(args.join(' ')); },
      hostname: function () { out.push(env.hostname); },
      uname: function () { out.push(args[0] === '-a' ? 'Linux ' + env.hostname + ' 6.8.0-87-generic #88-Ubuntu SMP PREEMPT_DYNAMIC x86_64 GNU/Linux' : (args[0] === '-r' ? '6.8.0-87-generic' : 'Linux')); },
      env: function () { Object.keys(env.env).forEach(function (k) { out.push(k + '=' + env.env[k]); }); },
      printenv: function () { if (args[0]) { if (env.env[args[0]] !== undefined) out.push(env.env[args[0]]); else code = 1; } else table.env(); },
      pwd: function () { out.push(env.workdir || '/'); },
      true: function () {},
      false: function () { code = 1; },
      sleep: function () {},
      cat: function () {
        args.forEach(function (p) {
          var abs = p[0] === '/' ? p : (env.workdir || '/').replace(/\/$/, '') + '/' + p;
          if (files[abs] === undefined || files[abs] === null) { err.push('cat: ' + p + ': No such file or directory'); code = 1; }
          else String(files[abs]).replace(/\n$/, '').split('\n').forEach(function (l) { out.push(l); });
        });
      },
      ls: function () {
        var dir = (args.filter(function (a) { return a[0] !== '-'; })[0] || env.workdir || '/').replace(/\/$/, '') || '';
        var names = {};
        Object.keys(files).forEach(function (f) { if (f.indexOf(dir + '/') === 0) names[f.slice(dir.length + 1).split('/')[0]] = 1; });
        var list = Object.keys(names).sort();
        if (!list.length && dir) { err.push("ls: cannot access '" + dir + "': No such file or directory"); code = 2; return; }
        list.forEach(function (n) { out.push(n); });
      },
      nginx: function () {
        if (args[0] === '-v' || args[0] === '-V') err.push('nginx version: nginx/' + (env.info && env.info.version || '1.29.3'));
      },
      python: function () { if (/^-?-[vV]/.test(args[0] || '')) out.push('Python ' + (env.info && env.info.version || '3.12.12')); },
    };
    table.python3 = table.python;
    if (table[name]) { table[name](); return { out: out, err: err, code: code }; }
    if (env.has(name)) return { out: out, err: err, code: 0 };
    return { notFound: true, code: 127 };
  }

  function splitScript(script) {
    return String(script).split(/\s*(?:;|&&)\s*/).filter(Boolean).map(function (part) {
      var words = [], m, re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
      while ((m = re.exec(part)) !== null) words.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
      return words;
    });
  }

  function nginxStartLines(version, t) {
    var ts = U.isoTime(t).replace('T', ' ').replace(/-/g, '/').replace('Z', '');
    return [
      '/docker-entrypoint.sh: /docker-entrypoint.d/ is not empty, will attempt to perform configuration',
      '/docker-entrypoint.sh: Looking for shell scripts in /docker-entrypoint.d/',
      '/docker-entrypoint.sh: Launching /docker-entrypoint.d/10-listen-on-ipv6-by-default.sh',
      '10-listen-on-ipv6-by-default.sh: info: Getting the checksum of /etc/nginx/conf.d/default.conf',
      '10-listen-on-ipv6-by-default.sh: info: Enabled listen on IPv6 in /etc/nginx/conf.d/default.conf',
      '/docker-entrypoint.sh: Sourcing /docker-entrypoint.d/15-local-resolvers.envsh',
      '/docker-entrypoint.sh: Launching /docker-entrypoint.d/20-envsubst-on-templates.sh',
      '/docker-entrypoint.sh: Launching /docker-entrypoint.d/30-tune-worker-processes.sh',
      '/docker-entrypoint.sh: Configuration complete; ready for start up',
      ts + ' [notice] 1#1: using the "epoll" event method',
      ts + ' [notice] 1#1: nginx/' + version,
      ts + ' [notice] 1#1: built by gcc 14.2.0 (Debian 14.2.0-19)',
      ts + ' [notice] 1#1: OS: Linux 6.8.0-87-generic',
      ts + ' [notice] 1#1: start worker processes',
    ];
  }

  async function cmdRun(ctx, args) {
    var o = T.parseArgs(args, {
      bool: ['rm', 'interactive', 'tty', 'detach', 'privileged', 'read-only', 'init'],
      str: ['name', 'publish', 'env', 'volume', 'entrypoint', 'user', 'workdir', 'network', 'platform', 'pull', 'hostname', 'memory', 'cpus', 'cap-drop', 'cap-add', 'security-opt', 'label'],
      multi: ['publish', 'env', 'volume', 'cap-drop', 'cap-add', 'security-opt', 'label'],
      alias: { i: 'interactive', t: 'tty', d: 'detach', p: 'publish', e: 'env', v: 'volume', u: 'user', w: 'workdir', h: 'hostname', l: 'label', m: 'memory' },
      stopAtPositional: true,
    });
    var bad = unknownFlag(ctx, 'run', o);
    if (bad) return bad;
    if (!o.positional.length) return usageError(ctx, 'run', '"docker run" requires at least 1 argument.');
    var d = daemon(ctx.world), t = T.now(ctx);
    var ref = o.positional[0], cmdArgs = o.rest;
    var rec = findImage(d, ref);
    if (!rec) {
      var n0 = norm(ref);
      ctx.err("Unable to find image '" + (n0 ? n0.name : ref) + "' locally");
      var pulled = await pullInto(ctx, d, ref, false);
      if (pulled.error) { ctx.err('docker: ' + pulled.error); ctx.err(''); ctx.err("Run 'docker run --help' for more information"); return 125; }
      rec = pulled.record;
    }
    var resolved = KS.images.resolve(rec.baseRef);
    if (/aquasec\/trivy$/.test(String(rec.baseRef).split(':')[0]) || /^aquasec\/trivy/.test(ref)) {
      var trivy = KS.commands.get('trivy');
      if (trivy) return trivy(Object.assign({}, ctx, { argv: ['trivy'].concat(cmdArgs), args: cmdArgs }));
    }
    var entry = o.flags.entrypoint !== undefined ? (o.flags.entrypoint ? [o.flags.entrypoint] : []) : (rec.config.Entrypoint || []);
    var argv = entry.concat(cmdArgs.length ? cmdArgs : (o.flags.entrypoint !== undefined ? [] : rec.config.Cmd || []));
    if (argv.length > 1 && /entrypoint(\.sh)?$/.test(argv[0]) && o.flags.entrypoint === undefined) argv = argv.slice(1);
    var rng = U.rng('container:' + t + ':' + d.seq++);
    var id = rng.hex(64);
    var name = o.flags.name || (rng.pick(NAME_A) + '_' + rng.pick(NAME_B));
    if (o.flags.name && d.containers.some(function (c) { return c.name === o.flags.name; })) {
      ctx.err('docker: Error response from daemon: Conflict. The container name "/' + o.flags.name + '" is already in use by container "' +
        d.containers.filter(function (c) { return c.name === o.flags.name; })[0].id + '". You have to remove (or rename) that container to be able to reuse that name.');
      ctx.err(''); ctx.err("Run 'docker run --help' for more information");
      return 125;
    }
    var env = envMap(rec.config.Env);
    (o.flags.env || []).forEach(function (kv) { var i = kv.indexOf('='); if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1); });
    env.HOSTNAME = id.slice(0, 12);
    var def = resolved && !resolved.error ? resolved.def : {};
    var runEnv = {
      files: imageFiles(rec, resolved), user: containerUser(rec, resolved, o.flags.user), hostname: id.slice(0, 12), env: env,
      workdir: o.flags.workdir || rec.config.WorkingDir || '/', info: resolved && resolved.info,
      has: function (n) { return !!(def && KS.images.hasCommand && KS.images.hasCommand(def, n)); },
    };
    var isServer = !cmdArgs.length && o.flags.entrypoint === undefined && (def.behavior === 'server');
    var container = { id: id, name: name, image: ref, command: argv.join(' '), created: t, running: isServer, ports: o.flags.publish || [] };
    container.inspect = { Id: id, Name: '/' + name, Image: rec.id, Config: { Image: ref, Cmd: argv, Env: envList(env), User: o.flags.user || rec.config.User || '' }, State: { Status: isServer ? 'running' : 'exited', Running: isServer } };
    if (isServer) {
      if (!o.flags.rm || o.flags.detach) d.containers.push(container);
      if (o.flags.detach) { ctx.out(id); return 0; }
      if (/nginx/.test(rec.baseRef)) nginxStartLines((resolved.info && resolved.info.version) || '1.29.3', t).forEach(function (l) { ctx.err(l); });
      await ctx.waitForInterrupt();
      container.running = false;
      if (o.flags.rm) d.containers = d.containers.filter(function (c) { return c !== container; });
      return 0;
    }
    var scripts = [];
    var shellIdx = argv.indexOf('-c');
    if (/(^|\/)(sh|bash|ash|dash)$/.test(argv[0] || '') && shellIdx > 0) scripts = splitScript(argv[shellIdx + 1] || '');
    else if (/(^|\/)(sh|bash|ash|dash)$/.test(argv[0] || '') && !o.flags.interactive) scripts = [];
    else scripts = [argv];
    var code = 0;
    for (var i = 0; i < scripts.length; i++) {
      if (!scripts[i].length) continue;
      var r = runSimple(scripts[i], runEnv);
      if (r.notFound) {
        ctx.err('docker: Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: exec: "' + scripts[i][0] + '": executable file not found in $PATH: unknown');
        ctx.err(''); ctx.err("Run 'docker run --help' for more information");
        return 127;
      }
      r.out.forEach(function (l) { ctx.out(l); });
      r.err.forEach(function (l) { ctx.err(l); });
      code = r.code;
      if (code && shellIdx < 0) break;
    }
    if (o.flags.detach) { ctx.out(id); }
    if (!o.flags.rm) { container.running = false; container.exitCode = code; d.containers.push(container); }
    return code;
  }

  function cmdPs(ctx, args) {
    var o = T.parseArgs(args, { bool: ['all', 'quiet'], str: ['format', 'filter'], alias: { a: 'all', q: 'quiet' } });
    var d = daemon(ctx.world), t = T.now(ctx);
    var list = d.containers.filter(function (c) { return o.flags.all || c.running; });
    if (o.flags.quiet) { list.forEach(function (c) { ctx.out(c.id.slice(0, 12)); }); return 0; }
    var rows = [['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'PORTS', 'NAMES']];
    list.forEach(function (c) {
      var cmd = '"' + (c.command.length > 20 ? c.command.slice(0, 19) + '…' : c.command) + '"';
      var status = c.running ? 'Up ' + T.humanDuration(t - c.created) : 'Exited (' + (c.exitCode || 0) + ') ' + T.humanDuration(t - c.created) + ' ago';
      var ports = (c.ports || []).map(function (p) { var s = p.split(':'); return '0.0.0.0:' + s[0] + '->' + (s[1] || s[0]) + '/tcp'; }).join(', ');
      rows.push([c.id.slice(0, 12), c.image, cmd, T.humanDuration(t - c.created) + ' ago', status, ports, c.name]);
    });
    U.table(rows).forEach(function (l) { ctx.out(l); });
    return 0;
  }

  function cmdStopRm(ctx, args, verb) {
    var d = daemon(ctx.world), code = 0;
    args.filter(function (a) { return a[0] !== '-'; }).forEach(function (ref) {
      var c = d.containers.filter(function (x) { return x.name === ref || x.id.indexOf(ref) === 0; })[0];
      if (!c) { ctx.err('Error response from daemon: No such container: ' + ref); code = 1; return; }
      if (verb === 'rm' && c.running && args.indexOf('-f') < 0 && args.indexOf('--force') < 0) {
        ctx.err('Error response from daemon: cannot remove container "/' + c.name + '": container is running: stop the container before removing or force remove');
        code = 1; return;
      }
      c.running = false;
      if (verb === 'rm') d.containers = d.containers.filter(function (x) { return x !== c; });
      ctx.out(ref);
    });
    return code;
  }

  /* ---------------- dispatcher ---------------- */

  var HELP = [
    'Usage:  docker [OPTIONS] COMMAND',
    '',
    'A self-sufficient runtime for containers',
    '',
    'Common Commands:',
    '  run         Create and run a new container from an image',
    '  exec        Execute a command in a running container',
    '  ps          List containers',
    '  build       Build an image from a Dockerfile',
    '  pull        Download an image from a registry',
    '  push        Upload an image to a registry',
    '  images      List images',
    '  login       Authenticate to a registry',
    '  logout      Log out from a registry',
    '  search      Search Docker Hub for images',
    '  version     Show the Docker version information',
    '  info        Display system-wide information',
    '',
    'Management Commands:',
    '  builder     Manage builds',
    '  buildx*     Docker Buildx',
    '  container   Manage containers',
    '  image       Manage images',
    '',
    'Commands:',
    '  inspect     Return low-level information on Docker objects',
    '  rm          Remove one or more containers',
    '  rmi         Remove one or more images',
    '  stop        Stop one or more running containers',
    '  tag         Create a tag TARGET_IMAGE that refers to SOURCE_IMAGE',
    '',
    "Run 'docker COMMAND --help' for more information on a command.",
    '',
    'For more help on how to use Docker, head to https://docs.docker.com/go/guides/',
  ];

  var SUBS = {
    version: cmdVersion, info: cmdInfo, build: cmdBuild, images: cmdImages, tag: cmdTag, rmi: cmdRmi, inspect: cmdInspect,
    login: cmdLogin, logout: cmdLogout, pull: cmdPull, push: cmdPush, run: cmdRun, ps: cmdPs,
    stop: function (ctx, a) { return cmdStopRm(ctx, a, 'stop'); }, rm: function (ctx, a) { return cmdStopRm(ctx, a, 'rm'); },
  };
  var IMAGE_SUBS = { ls: cmdImages, list: cmdImages, inspect: cmdInspect, rm: cmdRmi, tag: cmdTag, push: cmdPush, pull: cmdPull, build: cmdBuild };

  async function docker(ctx) {
    var args = ctx.args.slice();
    if (!args.length || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') { HELP.forEach(function (l) { ctx.out(l); }); return 0; }
    if (args[0] === '--version' || args[0] === '-v') { ctx.out('Docker version ' + V.docker + ', build ' + ENGINE.clientCommit); return 0; }
    var sub = args.shift();
    if (sub === 'buildx' || sub === 'builder') {
      var b = args.shift();
      if (b === 'version') { ctx.out('github.com/docker/buildx ' + ENGINE.buildx + ' 5d0e7b1c2f3a4b6c8d9e0f1a2b3c4d5e6f7a8b9c'); return 0; }
      if (b === 'build' || b === 'b') sub = 'build';
      else { ctx.err('docker: unknown command: docker ' + sub + ' ' + (b || '')); ctx.err(''); ctx.err("Run 'docker " + sub + " --help' for more information"); return 1; }
    }
    if (sub === 'image' || sub === 'container') {
      var s2 = args.shift();
      var fn2 = sub === 'image' ? IMAGE_SUBS[s2] : { ls: cmdPs, list: cmdPs, ps: cmdPs, run: cmdRun, inspect: cmdInspect, stop: SUBS.stop, rm: SUBS.rm }[s2];
      if (!fn2) { ctx.err('docker: unknown command: docker ' + sub + ' ' + (s2 || '')); ctx.err(''); ctx.err("Run 'docker " + sub + " --help' for more information"); return 1; }
      return fn2(ctx, args);
    }
    var fn = SUBS[sub];
    if (!fn) {
      ctx.err('docker: unknown command: docker ' + sub);
      ctx.err('');
      ctx.err("Run 'docker --help' for more information");
      return 1;
    }
    if (args[0] === '--help') { ctx.out('Usage:  docker ' + sub + ' [OPTIONS]'); ctx.out(''); ctx.out("Run 'docker --help' for the command list."); return 0; }
    return fn(ctx, args);
  }

  KS.commands.register('docker', docker, {
    summary: 'Docker CLI: build, tag, push, pull, images, run, inspect, login',
    hostOnly: true,
    complete: function (ctx, words) {
      if (words.length <= 2) return Object.keys(SUBS).concat(['image', 'container', 'buildx']).sort();
      return [];
    },
  });
})();
