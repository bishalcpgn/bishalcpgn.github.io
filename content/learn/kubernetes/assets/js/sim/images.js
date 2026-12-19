/* images.js: image catalog and container programs (owner: cluster). See docs/engine.md §3.5.
 *
 * KubeSim.images.register(repo, def), resolve(ref), parseRef(ref), get(repo), list()
 * KubeSim.images.createProgram(resolved, argv, rt): what a container does, driven by the kubelet.
 * KubeSim.images.shell: the small POSIX-sh interpreter used for pod commands (sh -c "...").
 */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var U = KS.util;

  /* =====================================================================
   * Registry and references
   * ===================================================================== */

  var catalog = Object.create(null);
  var aliasMap = Object.create(null);

  function register(repo, def) {
    def = def || {};
    def.repo = repo;
    catalog[repo] = def;
    (def.aliases || []).forEach(function (a) { aliasMap[a] = repo; });
    return def;
  }

  var KNOWN_REGISTRIES = {
    'docker.io': 1, 'registry.k8s.io': 1, 'gcr.io': 1, 'ghcr.io': 1, 'quay.io': 1, 'mcr.microsoft.com': 1,
    'public.ecr.aws': 1, 'us-docker.pkg.dev': 1, 'registry.gitlab.com': 1, 'localhost:5000': 1, 'ttl.sh': 1,
    'k8s.gcr.io': 1, 'docker.elastic.co': 1, 'cr.l5d.io': 1, 'oci.external-secrets.io': 1,
  };

  // Docker reference parsing and normalisation. "nginx" -> docker.io/library/nginx:latest, short "nginx".
  function parseRef(ref) {
    var raw = String(ref || '').trim();
    if (!raw) return { error: 'invalid', message: 'invalid reference format' };
    var digest = null;
    var at = raw.indexOf('@');
    var rest = raw;
    if (at >= 0) { digest = raw.slice(at + 1); rest = raw.slice(0, at); }
    var tag = null;
    var lastSlash = rest.lastIndexOf('/');
    var colon = rest.lastIndexOf(':');
    if (colon > lastSlash) { tag = rest.slice(colon + 1); rest = rest.slice(0, colon); }
    var parts = rest.split('/');
    var host = 'docker.io';
    if (parts.length > 1 && (/[.:]/.test(parts[0]) || parts[0] === 'localhost')) host = parts.shift();
    if (host === 'index.docker.io') host = 'docker.io';
    var path = parts.join('/');
    if (host === 'docker.io' && parts.length === 1) path = 'library/' + path;
    var full = host + '/' + path;
    if (/[A-Z]/.test(path)) {
      return { error: 'invalid-name', message: 'invalid reference format: repository name (' + path + ') must be lowercase' };
    }
    if (!/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/.test(path) ||
        (tag !== null && !/^[\w][\w.-]{0,127}$/.test(tag)) || (digest !== null && !/^sha256:[a-f0-9]{64}$/.test(digest))) {
      return { error: 'invalid-name', message: 'invalid reference format' };
    }
    var short = host === 'docker.io' ? path.replace(/^library\//, '') : full;
    return {
      host: host, path: path, full: full, repo: short, tag: tag || (digest ? null : 'latest'), digest: digest,
      display: short + (tag ? ':' + tag : (digest ? '' : ':latest')) + (digest ? '@' + digest : ''),
      explicitTag: tag !== null,
    };
  }

  function lookup(repo, host, path) {
    if (catalog[repo]) return catalog[repo];
    if (aliasMap[repo]) return catalog[aliasMap[repo]];
    var full = host + '/' + path;
    if (catalog[full]) return catalog[full];
    if (aliasMap[full]) return catalog[aliasMap[full]];
    return null;
  }

  function tagInfo(def, tag) {
    if (!def) return null;
    if (def.extraTags && def.extraTags[tag] !== undefined) {
      var v = def.extraTags[tag];
      var base = typeof def.tagInfo === 'function' && v !== tag ? def.tagInfo(v) : null;
      return base || { version: v, variant: /alpine/.test(tag) ? 'alpine' : (def.variant || '') };
    }
    if (typeof def.tagInfo === 'function') return def.tagInfo(tag);
    if (def.tags && def.tags.indexOf(tag) >= 0) return { version: def.version || tag, variant: def.variant || '' };
    return null;
  }

  function baseOf(def) {
    if (!def || !def.base) return def;
    var b = resolve(def.base);
    if (b.error) return def;
    var merged = Object.assign({}, b.def, def);
    merged.base = null;
    merged.baseRef = b;
    return merged;
  }

  // imageID is containerd's form: the fully qualified repo digest, e.g. docker.io/library/nginx@sha256:..., no docker-pullable:// prefix.
  function resolve(ref) {
    var p = parseRef(ref);
    if (p.error) return { error: 'invalid-name', message: p.message };
    var def = lookup(p.repo, p.host, p.path);
    if (!def) {
      if (!KNOWN_REGISTRIES[p.host]) {
        return { error: 'not-found', message: 'Error response from daemon: Get "https://' + p.host + '/v2/": dial tcp: lookup ' + p.host + ' on 192.168.49.1:53: no such host' };
      }
      if (p.host === 'docker.io') {
        return { error: 'not-found', message: 'Error response from daemon: pull access denied for ' + p.repo + ", repository does not exist or may require 'docker login': denied: requested access to the resource is denied" };
      }
      return { error: 'not-found', message: 'Error response from daemon: Head "https://' + p.host + '/v2/' + p.path + '/manifests/' + (p.tag || 'latest') + '": denied' };
    }
    var tag = p.tag;
    var info;
    if (p.digest) {
      // Pull by digest (repo@sha256:... or repo:tag@sha256:...): the digest decides, as in a real registry.
      var want = p.digest.slice(7);
      var cands = (def.tags || []).concat(Object.keys(def.extraTags || {}), typeof def.listTags === 'function' ? def.listTags() : []);
      if (p.explicitTag && cands.indexOf(tag) >= 0 && digestFor(def, tag) === want) { /* tag and digest agree */ }
      else {
        var found = cands.filter(function (t) { return digestFor(def, t) === want; })[0];
        if (!found) return { error: 'unknown-tag', message: 'Error response from daemon: manifest for ' + p.repo + '@' + p.digest + ' not found: manifest unknown: manifest unknown' };
        tag = found;
      }
    }
    info = tagInfo(def, tag);
    if (!info) {
      return { error: 'unknown-tag', message: 'Error response from daemon: manifest for ' + p.repo + ':' + tag + ' not found: manifest unknown: manifest unknown' };
    }
    var full = alpineVariant(baseOf(def), info);
    var digest = digestFor(def, tag);
    return {
      repo: p.repo, tag: tag, ref: p.repo + ':' + tag + (p.digest ? '@' + p.digest : ''), display: p.display,
      host: p.host, path: p.path, def: full, info: info, digest: digest,
      imageID: p.full + '@sha256:' + digest,
      sizeBytes: typeof full.sizeBytes === 'function' ? full.sizeBytes(info, tag) : (full.sizeBytes || 50e6),
    };
  }

  // nginx:1.27-alpine, redis:7-alpine, ...: same programs, but busybox tools, ash and no bash.
  function alpineVariant(def, info) {
    if (!info || info.variant !== 'alpine' || def.shellFlavor === 'ash' || !def.tools) return def;
    var own = def.tools.filter(function (t) { return DEBIAN_TOOLS.indexOf(t) < 0 && t !== 'apt' && t !== 'apt-get' && t !== 'dpkg'; });
    return Object.assign({}, def, { tools: BUSYBOX_TOOLS.concat(['apk']).concat(own), shells: ['sh', 'ash'], shellFlavor: 'ash' });
  }

  // Tags that name the same build (stable == 1.30 == 1.30.8) share one digest, as on a registry.
  function digestFor(def, tag) {
    var info = tagInfo(def, tag);
    var key = !def.kubesimPushed && info && info.version && info.version !== tag ? info.version + (info.variant ? '-' + info.variant : '') : tag;
    return U.hexDigest((def.digestSeed || def.repo) + ':' + key, 64);
  }

  /* =====================================================================
   * Shell interpreter for container commands
   * ===================================================================== */

  var RESERVED = { 'if': 1, then: 1, elif: 1, 'else': 1, fi: 1, 'while': 1, until: 1, 'do': 1, done: 1, 'for': 1, 'in': 1, '{': 1, '}': 1, '!': 1, 'case': 1, esac: 1 };

  function lex(text) {
    var toks = [];
    var i = 0;
    var n = text.length;
    function pushOp(v) { toks.push({ t: 'op', v: v }); }
    while (i < n) {
      var c = text[i];
      if (c === ' ' || c === '\t') { i++; continue; }
      if (c === '\\' && text[i + 1] === '\n') { i += 2; continue; }
      if (c === '\n') { toks.push({ t: 'nl' }); i++; continue; }
      if (c === '#') { while (i < n && text[i] !== '\n') i++; continue; }
      var two = text.substr(i, 2);
      var four = text.substr(i, 4);
      if (four === '2>&1') { pushOp('2>&1'); i += 4; continue; }
      if (two === '&&' || two === '||' || two === ';;' || two === '>>' || two === '&>' || two === '2>') { pushOp(two); i += 2; continue; }
      if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '>' || c === '<') { pushOp(c); i++; continue; }
      var parts = [];
      var buf = '';
      var flush = function (q) { if (buf) { parts.push({ s: buf, q: q || 'n' }); buf = ''; } };
      while (i < n) {
        c = text[i];
        if (c === ' ' || c === '\t' || c === '\n' || c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '<' || c === '>') break;
        if (c === '\\') {
          if (text[i + 1] === '\n') { i += 2; continue; }
          flush();
          parts.push({ s: text[i + 1] || '', q: 's' });
          i += 2;
          continue;
        }
        if (c === "'") {
          flush();
          var j = text.indexOf("'", i + 1);
          if (j < 0) throw new Error("Syntax error: Unterminated quoted string");
          parts.push({ s: text.slice(i + 1, j), q: 's' });
          i = j + 1;
          continue;
        }
        if (c === '"') {
          flush();
          i++;
          var dq = '';
          while (i < n && text[i] !== '"') {
            if (text[i] === '\\' && /[$`"\\\n]/.test(text[i + 1])) { if (text[i + 1] !== '\n') dq += '\\' + text[i + 1]; i += 2; continue; }
            if (text[i] === '$' && text[i + 1] === '(') {
              var e = matchParen(text, i + 1);
              dq += text.slice(i, e + 1);
              i = e + 1;
              continue;
            }
            dq += text[i];
            i++;
          }
          if (i >= n) throw new Error('Syntax error: Unterminated quoted string');
          parts.push({ s: dq, q: 'd' });
          i++;
          continue;
        }
        if (c === '$' && text[i + 1] === '(') {
          var end = matchParen(text, i + 1);
          buf += text.slice(i, end + 1);
          i = end + 1;
          continue;
        }
        if (c === '$' && text[i + 1] === '{') {
          var close = text.indexOf('}', i);
          buf += text.slice(i, close + 1);
          i = close + 1;
          continue;
        }
        if (c === '`') {
          var bt = text.indexOf('`', i + 1);
          buf += '$(' + text.slice(i + 1, bt) + ')';
          i = bt + 1;
          continue;
        }
        buf += c;
        i++;
      }
      flush();
      toks.push({ t: 'word', parts: parts });
    }
    return toks;
  }

  function matchParen(text, i) {
    var depth = 0;
    for (; i < text.length; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') { depth--; if (depth === 0) return i; }
      else if (text[i] === "'") { var j = text.indexOf("'", i + 1); if (j > 0) i = j; }
    }
    throw new Error('Syntax error: end of file unexpected (expecting ")")');
  }

  function wordText(w) { return w.parts.map(function (p) { return p.s; }).join(''); }
  function isPlainWord(tok, v) { return tok && tok.t === 'word' && tok.parts.length === 1 && tok.parts[0].q === 'n' && tok.parts[0].s === v; }

  function Parser(toks) { this.toks = toks; this.i = 0; }
  Parser.prototype.peek = function () { return this.toks[this.i]; };
  Parser.prototype.next = function () { return this.toks[this.i++]; };
  Parser.prototype.skipNl = function () { while (this.peek() && (this.peek().t === 'nl' || (this.peek().t === 'op' && this.peek().v === ';'))) this.i++; };
  Parser.prototype.atEnd = function (terms) {
    var t = this.peek();
    if (!t) return true;
    if (t.t === 'op' && t.v === ')' && terms.indexOf(')') >= 0) return true;
    for (var k = 0; k < terms.length; k++) if (isPlainWord(t, terms[k])) return true;
    return false;
  };
  Parser.prototype.list = function (terms) {
    var items = [];
    this.skipNl();
    while (!this.atEnd(terms)) {
      var node = this.andOr();
      var bg = false;
      var t = this.peek();
      if (t && t.t === 'op' && t.v === '&') { bg = true; this.i++; }
      items.push({ node: node, bg: bg });
      this.skipNl();
    }
    return { t: 'list', items: items };
  };
  Parser.prototype.expectWord = function (v) {
    var t = this.next();
    if (!isPlainWord(t, v)) throw new Error('Syntax error: "' + (t ? (t.t === 'word' ? wordText(t) : t.v || 'newline') : 'end of file') + '" unexpected (expecting "' + v + '")');
  };
  Parser.prototype.andOr = function () {
    var first = this.pipeline();
    var rest = [];
    for (;;) {
      var t = this.peek();
      if (t && t.t === 'op' && (t.v === '&&' || t.v === '||')) {
        this.i++;
        this.skipNlOnly();
        rest.push({ op: t.v, node: this.pipeline() });
      } else break;
    }
    return rest.length ? { t: 'andor', first: first, rest: rest } : first;
  };
  Parser.prototype.skipNlOnly = function () { while (this.peek() && this.peek().t === 'nl') this.i++; };
  Parser.prototype.pipeline = function () {
    var neg = false;
    if (isPlainWord(this.peek(), '!')) { neg = true; this.i++; }
    var cmds = [this.command()];
    while (this.peek() && this.peek().t === 'op' && this.peek().v === '|') {
      this.i++;
      this.skipNlOnly();
      cmds.push(this.command());
    }
    return cmds.length === 1 && !neg ? cmds[0] : { t: 'pipe', cmds: cmds, neg: neg };
  };
  Parser.prototype.command = function () {
    var t = this.peek();
    if (!t) throw new Error('Syntax error: end of file unexpected');
    if (isPlainWord(t, 'while') || isPlainWord(t, 'until')) {
      this.i++;
      var cond = this.list(['do']);
      this.expectWord('do');
      var body = this.list(['done']);
      this.expectWord('done');
      return this.redirects({ t: wordText(t), cond: cond, body: body });
    }
    if (isPlainWord(t, 'for')) {
      this.i++;
      var name = wordText(this.next());
      var items = null;
      this.skipNlOnly();
      if (isPlainWord(this.peek(), 'in')) {
        this.i++;
        items = [];
        while (this.peek() && this.peek().t === 'word') items.push(this.next());
      }
      this.skipNl();
      this.expectWord('do');
      var fbody = this.list(['done']);
      this.expectWord('done');
      return { t: 'for', name: name, items: items, body: fbody };
    }
    if (isPlainWord(t, 'if')) {
      this.i++;
      var branches = [];
      var c1 = this.list(['then']);
      this.expectWord('then');
      branches.push({ cond: c1, body: this.list(['elif', 'else', 'fi']) });
      var elseBody = null;
      for (;;) {
        var k = this.next();
        if (isPlainWord(k, 'fi')) break;
        if (isPlainWord(k, 'elif')) {
          var c2 = this.list(['then']);
          this.expectWord('then');
          branches.push({ cond: c2, body: this.list(['elif', 'else', 'fi']) });
          continue;
        }
        if (isPlainWord(k, 'else')) { elseBody = this.list(['fi']); continue; }
        throw new Error('Syntax error: end of file unexpected (expecting "fi")');
      }
      return { t: 'if', branches: branches, elseBody: elseBody };
    }
    if (isPlainWord(t, '{')) {
      this.i++;
      var g = this.list(['}']);
      this.expectWord('}');
      return { t: 'group', body: g };
    }
    if (t.t === 'op' && t.v === '(') {
      this.i++;
      var sub = this.list([')']);
      if (!(this.peek() && this.peek().t === 'op' && this.peek().v === ')')) throw new Error('Syntax error: end of file unexpected (expecting ")")');
      this.i++;
      return { t: 'group', body: sub, subshell: true };
    }
    return this.simple();
  };
  Parser.prototype.redirects = function (node) {
    node.redirs = node.redirs || [];
    while (this.peek() && this.peek().t === 'op' && /^(>|>>|<|2>|&>|2>&1)$/.test(this.peek().v)) {
      var op = this.next().v;
      if (op === '2>&1') { node.redirs.push({ op: op }); continue; }
      var target = this.next();
      if (!target || target.t !== 'word') throw new Error('Syntax error: newline unexpected');
      node.redirs.push({ op: op, target: target });
    }
    return node;
  };
  Parser.prototype.simple = function () {
    var node = { t: 'simple', assigns: [], words: [], redirs: [] };
    for (;;) {
      var t = this.peek();
      if (!t) break;
      if (t.t === 'word') {
        var text = wordText(t);
        if (!node.words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text) && t.parts[0].q === 'n') {
          var eq = text.indexOf('=');
          var valueParts = t.parts.slice();
          valueParts[0] = { s: t.parts[0].s.slice(eq + 1), q: 'n' };
          node.assigns.push({ name: text.slice(0, eq), word: { t: 'word', parts: valueParts } });
        } else {
          if (!node.words.length && RESERVED[text] && t.parts[0].q === 'n' && /^(then|do|done|fi|elif|else|esac|\})$/.test(text)) break;
          node.words.push(t);
        }
        this.i++;
        continue;
      }
      if (t.t === 'op' && /^(>|>>|<|2>|&>|2>&1)$/.test(t.v)) { this.redirects(node); continue; }
      break;
    }
    if (!node.words.length && !node.assigns.length && !node.redirs.length) {
      var bad = this.peek();
      throw new Error('Syntax error: "' + (bad.t === 'op' ? bad.v : 'newline') + '" unexpected');
    }
    return node;
  };

  function parseScript(text) {
    var p = new Parser(lex(text));
    var list = p.list([]);
    if (p.i < p.toks.length) {
      var t = p.peek();
      throw new Error('Syntax error: "' + (t.t === 'op' ? t.v : wordText(t)) + '" unexpected');
    }
    return list;
  }

  function ExitSignal(code) { this.code = code; }
  function BreakSignal(n, cont) { this.n = n; this.cont = cont; }

  // Interp: one per container process. Generators yield { sleep: ms } | { cost: ms } | { forever: true }.
  function Interp(rt, opts) {
    this.rt = rt;
    this.vars = Object.assign({}, rt.env || {});
    this.status = 0;
    this.flavor = opts.flavor || 'ash';
    this.shellName = opts.shellName || 'sh';
    this.args = opts.args || [];
    this.cwd = rt.workingDir || '/';
    this.lineNo = 1;
    this.memoryBytes = 0;
    this.busy = 0;
    this.servers = [];
  }

  Interp.prototype.clock = function () { return this.rt.clock(); };

  Interp.prototype.notFound = function (name) {
    if (this.flavor === 'bash') return this.shellName + ': line 1: ' + name + ': command not found';
    if (this.flavor === 'dash') return this.shellName + ': 1: ' + name + ': not found';
    return this.shellName + ': ' + name + ': not found';
  };

  Interp.prototype.expandVar = function (name, mod, arg) {
    var v;
    if (name === '?') v = String(this.status);
    else if (name === '$') v = '1';
    else if (name === '#') v = String(this.args.length);
    else if (name === '@' || name === '*') v = this.args.join(' ');
    else if (name === '0') v = this.shellName;
    else if (/^\d+$/.test(name)) v = this.args[parseInt(name, 10) - 1];
    else if (name === 'RANDOM') v = String(Math.floor(this.rt.random() * 32768));
    else if (name === 'HOSTNAME' && this.vars.HOSTNAME === undefined) v = this.rt.hostname;
    else v = this.vars[name];
    if (mod === ':-' && (v === undefined || v === '')) return this.expandString(arg);
    if (mod === '-' && v === undefined) return this.expandString(arg);
    if (mod === ':=' && (v === undefined || v === '')) { this.vars[name] = this.expandString(arg); return this.vars[name]; }
    if (mod === ':+') return v ? this.expandString(arg) : '';
    if (mod === '#len') return String((v || '').length);
    return v === undefined ? '' : String(v);
  };

  Interp.prototype.expandString = function (s) {
    var self = this;
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var c = s[i];
      if (c === '\\' && i + 1 < s.length && /[$`"\\]/.test(s[i + 1])) { out += s[i + 1]; i++; continue; }
      if (c !== '$') { out += c; continue; }
      var nx = s[i + 1];
      if (nx === '(' && s[i + 2] === '(') {
        var endA = s.indexOf('))', i);
        out += String(self.arith(s.slice(i + 3, endA)));
        i = endA + 1;
        continue;
      }
      if (nx === '(') {
        var end = matchParen(s, i + 1);
        out += self.substitute(s.slice(i + 2, end));
        i = end;
        continue;
      }
      if (nx === '{') {
        var close = s.indexOf('}', i);
        var inner = s.slice(i + 2, close);
        var m = /^(#?)([A-Za-z_][A-Za-z0-9_]*|\d+|[?$#@*])(?:(:-|:=|:\+|-)(.*))?$/.exec(inner);
        if (m) out += m[1] ? self.expandVar(m[2], '#len') : self.expandVar(m[2], m[3], m[4] || '');
        i = close;
        continue;
      }
      var vm = /^([A-Za-z_][A-Za-z0-9_]*|\d|[?$#@*])/.exec(s.slice(i + 1));
      if (vm) { out += self.expandVar(vm[1]); i += vm[1].length; continue; }
      out += '$';
    }
    return out;
  };

  Interp.prototype.arith = function (expr) {
    var self = this;
    var e = expr.replace(/\$?([A-Za-z_][A-Za-z0-9_]*)/g, function (_, name) { return String(parseInt(self.vars[name], 10) || 0); });
    if (!/^[\d\s+\-*/%()<>=!&|]*$/.test(e)) return 0;
    try { return Math.trunc(Function('"use strict"; return (' + e.replace(/\//g, '/') + ');')()) | 0; } catch (err) { return 0; }
  };

  Interp.prototype.substitute = function (script) {
    var sub = new Interp(this.rt, { flavor: this.flavor, shellName: this.shellName, args: this.args });
    sub.vars = this.vars;
    sub.cwd = this.cwd;
    var out = '';
    sub.write = function (text) { out += text; };
    try {
      var gen = sub.execList(parseScript(script));
      var guard = 0;
      while (!gen.next().done && guard++ < 1000) { /* run to completion, ignoring sleeps */ }
    } catch (e) {
      if (!(e instanceof ExitSignal)) this.rt.log(this.shellName + ': ' + e.message, 'stderr');
    }
    this.status = sub.status;
    return out.replace(/\n+$/, '');
  };

  Interp.prototype.expandWord = function (w) {
    var self = this;
    var fields = [''];
    var hadUnquotedExpansion = false;
    var globbable = false;
    w.parts.forEach(function (p) {
      if (p.q === 's') { fields[fields.length - 1] += p.s; return; }
      var text = self.expandString(p.s);
      if (p.q === 'n' && /\$/.test(p.s)) {
        hadUnquotedExpansion = true;
        var pieces = text.split(/[ \t\n]+/);
        fields[fields.length - 1] += pieces[0];
        for (var k = 1; k < pieces.length; k++) fields.push(pieces[k]);
      } else {
        if (p.q === 'n' && /[*?]/.test(p.s)) globbable = true;
        fields[fields.length - 1] += text;
      }
    });
    if (hadUnquotedExpansion) fields = fields.filter(function (f) { return f !== ''; });
    if (globbable && fields.length === 1) {
      var g = this.glob(fields[0]);
      if (g.length) return g;
    }
    return fields;
  };

  Interp.prototype.glob = function (pattern) {
    var slash = pattern.lastIndexOf('/');
    var dir = slash >= 0 ? pattern.slice(0, slash) || '/' : this.cwd;
    var base = slash >= 0 ? pattern.slice(slash + 1) : pattern;
    if (/[*?]/.test(dir)) return [];
    var names = this.rt.fs.list(this.abs(dir));
    if (!names) return [];
    var re = new RegExp('^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
    return names.filter(function (nm) { return nm[0] !== '.' && re.test(nm); }).sort().map(function (nm) {
      return slash >= 0 ? (dir === '/' ? '/' : dir + '/') + nm : nm;
    });
  };

  Interp.prototype.abs = function (p) {
    if (!p) return this.cwd;
    if (p[0] !== '/') p = (this.cwd === '/' ? '' : this.cwd) + '/' + p;
    var out = [];
    p.split('/').forEach(function (seg) {
      if (!seg || seg === '.') return;
      if (seg === '..') out.pop(); else out.push(seg);
    });
    return '/' + out.join('/');
  };

  Interp.prototype.write = function (text) { this.rt.stdout(text); };
  Interp.prototype.writeErr = function (text) { this.rt.stderr(text); };

  Interp.prototype.run = function* (list) {
    try {
      yield* this.execList(list);
    } catch (e) {
      if (e instanceof ExitSignal) { this.status = e.code; return; }
      if (e instanceof BreakSignal) return;
      throw e;
    }
  };

  Interp.prototype.execList = function* (list) {
    for (var i = 0; i < list.items.length; i++) {
      var item = list.items[i];
      if (item.bg) { this.background(item.node); this.status = 0; continue; }
      yield* this.exec(item.node);
    }
  };

  Interp.prototype.background = function (node) {
    if (node.t === 'simple') {
      var argv = [];
      var self = this;
      node.words.forEach(function (w) { argv = argv.concat(self.expandWord(w)); });
      var server = this.rt.serverFor(argv);
      if (server) { this.servers.push(server); return; }
    }
    this.rt.spawn(node, this);
  };

  Interp.prototype.exec = function* (node) {
    switch (node.t) {
      case 'list': yield* this.execList(node); return;
      case 'simple': yield* this.simple(node); return;
      case 'andor':
        yield* this.exec(node.first);
        for (var i = 0; i < node.rest.length; i++) {
          var r = node.rest[i];
          if ((r.op === '&&' && this.status === 0) || (r.op === '||' && this.status !== 0)) yield* this.exec(r.node);
        }
        return;
      case 'pipe': yield* this.pipe(node); return;
      case 'group': yield* this.withRedirs(node, function* () { yield* this.execList(node.body); }); return;
      case 'while':
      case 'until':
        yield* this.withRedirs(node, function* () {
          for (var guard = 0; ; guard++) {
            yield* this.execList(node.cond);
            var ok = this.status === 0;
            if (node.t === 'until' ? ok : !ok) break;
            try {
              yield* this.execList(node.body);
            } catch (e) {
              if (!(e instanceof BreakSignal)) throw e;
              if (e.n > 1) { e.n--; throw e; }
              if (!e.cont) break;
            }
            yield { cost: 0.05 };
          }
          this.status = 0;
        });
        return;
      case 'for':
        var self = this;
        var values = [];
        if (node.items) node.items.forEach(function (w) { values = values.concat(self.expandWord(w)); });
        else values = this.args.slice();
        for (var k = 0; k < values.length; k++) {
          this.vars[node.name] = values[k];
          try {
            yield* this.execList(node.body);
          } catch (e2) {
            if (!(e2 instanceof BreakSignal)) throw e2;
            if (e2.n > 1) { e2.n--; throw e2; }
            if (!e2.cont) break;
          }
          yield { cost: 0.05 };
        }
        return;
      case 'if':
        for (var b = 0; b < node.branches.length; b++) {
          yield* this.execList(node.branches[b].cond);
          if (this.status === 0) { yield* this.execList(node.branches[b].body); return; }
        }
        if (node.elseBody) yield* this.execList(node.elseBody);
        else this.status = 0;
        return;
      default:
        return;
    }
  };

  Interp.prototype.pipe = function* (node) {
    var input = null;
    var origWrite = this.write;
    for (var i = 0; i < node.cmds.length; i++) {
      var last = i === node.cmds.length - 1;
      var buf = '';
      var self = this;
      if (!last) this.write = function (t) { buf += t; };
      else this.write = origWrite;
      this.stdin = input;
      try {
        yield* this.exec(node.cmds[i]);
      } finally {
        this.write = origWrite;
      }
      input = buf;
      this.stdin = null;
    }
    if (node.neg) this.status = this.status === 0 ? 1 : 0;
  };

  Interp.prototype.withRedirs = function* (node, body) {
    var redirs = node.redirs || [];
    if (!redirs.length) { yield* body.call(this); return; }
    var saved = { write: this.write, writeErr: this.writeErr, stdin: this.stdin };
    var self = this;
    var files = [];
    for (var i = 0; i < redirs.length; i++) {
      var r = redirs[i];
      if (r.op === '2>&1') { this.writeErr = function (t) { self.write(t); }; continue; }
      var target = this.expandWord(r.target)[0] || '';
      if (r.op === '<') {
        var content = target === '/dev/null' ? '' : this.rt.fs.read(this.abs(target));
        if (content === null) { this.writeErr(this.shellName + ': can\'t open ' + target + ': no such file\n'); this.status = 1; return; }
        this.stdin = content;
        continue;
      }
      var sink = this.fileSink(target, r.op === '>>');
      if (typeof sink === 'string') {
        this.writeErr(this.shellName + ': can\'t create ' + target + ': ' + sink + '\n');
        this.status = 1;
        this.write = saved.write; this.writeErr = saved.writeErr; this.stdin = saved.stdin;
        return;
      }
      files.push(sink);
      if (r.op === '2>') this.writeErr = sink.write;
      else if (r.op === '&>') { this.write = sink.write; this.writeErr = sink.write; }
      else this.write = sink.write;
    }
    try {
      yield* body.call(this);
    } finally {
      this.write = saved.write; this.writeErr = saved.writeErr; this.stdin = saved.stdin;
    }
  };

  Interp.prototype.fileSink = function (target, append) {
    if (target === '/dev/null') return { write: function () {} };
    if (target === '/dev/stdout' || target === '/proc/1/fd/1') return { write: this.write.bind(this) };
    if (target === '/dev/stderr' || target === '/proc/1/fd/2') return { write: this.writeErr.bind(this) };
    var fs = this.rt.fs;
    var path = this.abs(target);
    var err = fs.write(path, '', { append: append });
    if (err) return err;
    return { write: function (t) { fs.write(path, t, { append: true }); } };
  };

  Interp.prototype.simple = function* (node) {
    var self = this;
    var argv = [];
    node.words.forEach(function (w) { argv = argv.concat(self.expandWord(w)); });
    if (!argv.length) {
      node.assigns.forEach(function (a) { self.vars[a.name] = self.expandWord(a.word).join(' '); });
      this.status = 0;
      return;
    }
    var envOverride = {};
    node.assigns.forEach(function (a) { envOverride[a.name] = self.expandWord(a.word).join(' '); });
    yield* this.withRedirs(node, function* () {
      var saved = {};
      Object.keys(envOverride).forEach(function (k) { saved[k] = self.vars[k]; self.vars[k] = envOverride[k]; });
      try {
        yield* self.command(argv);
      } finally {
        Object.keys(saved).forEach(function (k) { if (saved[k] === undefined) delete self.vars[k]; else self.vars[k] = saved[k]; });
      }
    });
  };

  Interp.prototype.command = function* (argv) {
    var name = argv[0];
    var base = name.replace(/^.*\//, '');
    if (SHELL_BUILTINS[base] && (base === name || /^\/(usr\/)?s?bin\//.test(name))) {
      yield* SHELL_BUILTINS[base].call(this, argv.slice(1));
      return;
    }
    if (!this.rt.has(base)) {
      if (name.indexOf('/') >= 0 && this.rt.fs.stat(this.abs(name))) {
        var script = this.rt.fs.read(this.abs(name));
        if (script !== null && /^#!.*\b(sh|bash|ash)\b/.test(script)) {
          var sub = parseScript(script.replace(/^#!.*\n/, ''));
          var savedArgs = this.args;
          this.args = argv.slice(1);
          try { yield* this.execList(sub); } catch (e) { if (!(e instanceof ExitSignal)) throw e; this.status = e.code; }
          this.args = savedArgs;
          return;
        }
      }
      this.writeErr(this.notFound(name) + '\n');
      this.status = 127;
      return;
    }
    var server = this.rt.serverFor(argv);
    if (server) {
      this.servers.push(server);
      yield { forever: true };
      return;
    }
    var bin = this.rt.bin(base);
    if (bin) {
      var res = bin.call(this, argv.slice(1), this);
      if (res && typeof res.next === 'function') res = yield* res;
      this.status = res && typeof res.code === 'number' ? res.code : 0;
      return;
    }
    var fn = COMMANDS[base];
    if (fn) {
      yield* fn.call(this, argv.slice(1));
      return;
    }
    this.status = 0;
  };

  /* ---- shell built-ins and common commands ---- */

  function* none() { /* no-op generator */ }

  var SHELL_BUILTINS = {
    echo: function* (args) {
      var newline = true;
      var interpret = this.flavor !== 'bash';
      while (args.length && /^-[neE]+$/.test(args[0])) {
        if (args[0].indexOf('n') >= 0) newline = false;
        if (args[0].indexOf('e') >= 0) interpret = true;
        if (args[0].indexOf('E') >= 0) interpret = false;
        args = args.slice(1);
      }
      var text = args.join(' ');
      if (interpret) text = text.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\c[\s\S]*$/, function () { newline = false; return ''; });
      this.write(text + (newline ? '\n' : ''));
      this.status = 0;
      yield* none();
    },
    printf: function* (args) {
      var fmt = args[0] || '';
      var vals = args.slice(1);
      var out = '';
      var idx = 0;
      do {
        out += fmt.replace(/%([-0-9.]*)([sdif%])|\\n|\\t/g, function (m, w, conv) {
          if (m === '\\n') return '\n';
          if (m === '\\t') return '\t';
          if (conv === '%') return '%';
          var v = vals[idx++];
          if (conv === 'd' || conv === 'i') return String(parseInt(v, 10) || 0);
          if (conv === 'f') return (parseFloat(v) || 0).toFixed(w && w.indexOf('.') >= 0 ? parseInt(w.split('.')[1], 10) : 6);
          return v === undefined ? '' : v;
        });
      } while (idx < vals.length && /%[-0-9.]*[sdif]/.test(fmt));
      this.write(out);
      this.status = 0;
      yield* none();
    },
    ':': function* () { this.status = 0; yield* none(); },
    'true': function* () { this.status = 0; yield* none(); },
    'false': function* () { this.status = 1; yield* none(); },
    exit: function* (args) { yield* none(); throw new ExitSignal(args.length ? (parseInt(args[0], 10) & 255) : this.status); },
    'break': function* (args) { yield* none(); throw new BreakSignal(parseInt(args[0], 10) || 1, false); },
    'continue': function* (args) { yield* none(); throw new BreakSignal(parseInt(args[0], 10) || 1, true); },
    cd: function* (args) {
      var p = this.abs(args[0] || this.vars.HOME || '/');
      var st = this.rt.fs.stat(p);
      if (!st || st.type !== 'dir') { this.writeErr(this.shellName + ': cd: can\'t cd to ' + (args[0] || '') + ': No such file or directory\n'); this.status = 2; return; }
      this.cwd = p;
      this.status = 0;
      yield* none();
    },
    pwd: function* () { this.write(this.cwd + '\n'); this.status = 0; yield* none(); },
    'export': function* (args) {
      var self = this;
      args.forEach(function (a) { var eq = a.indexOf('='); if (eq > 0) self.vars[a.slice(0, eq)] = a.slice(eq + 1); });
      this.status = 0;
      yield* none();
    },
    unset: function* (args) { var self = this; args.forEach(function (a) { delete self.vars[a]; }); this.status = 0; yield* none(); },
    set: function* () { this.status = 0; yield* none(); },
    trap: function* (args) { if (args.length > 1) this.rt.trap(args[0], args.slice(1)); this.status = 0; yield* none(); },
    wait: function* () { this.status = 0; yield* none(); },
    read: function* (args) {
      var input = this.stdin || '';
      if (!input) { this.status = 1; return; }
      var nl = input.indexOf('\n');
      var line = nl >= 0 ? input.slice(0, nl) : input;
      this.stdin = nl >= 0 ? input.slice(nl + 1) : '';
      var names = args.filter(function (a) { return a[0] !== '-'; });
      var parts = line.split(/\s+/);
      var self = this;
      names.forEach(function (n, i) { self.vars[n] = i === names.length - 1 ? parts.slice(i).join(' ') : (parts[i] || ''); });
      this.status = 0;
      yield* none();
    },
    test: function* (args) { this.status = evalTest(this, args) ? 0 : 1; yield* none(); },
    '[': function* (args) {
      if (args[args.length - 1] !== ']') { this.writeErr(this.shellName + ": missing ]\n"); this.status = 2; return; }
      this.status = evalTest(this, args.slice(0, -1)) ? 0 : 1;
      yield* none();
    },
    exec: function* (args) {
      if (!args.length) { this.status = 0; return; }
      yield* this.command(args);
      throw new ExitSignal(this.status);
    },
    eval: function* (args) { yield* this.execList(parseScript(args.join(' '))); },
    sleep: function* (args) {
      var total = 0;
      for (var i = 0; i < args.length; i++) {
        if (args[i] === 'infinity' || args[i] === 'inf') { yield { forever: true }; return; }
        var m = /^(\d*\.?\d+)([smhd]?)$/.exec(args[i]);
        if (!m) { this.writeErr('sleep: invalid number \'' + args[i] + '\'\n'); this.status = 1; return; }
        total += parseFloat(m[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]]) * 1000;
      }
      if (!args.length) { this.writeErr('sleep: missing operand\n'); this.status = 1; return; }
      if (total > 0) yield { sleep: total };
      this.status = 0;
    },
    kill: function* () { this.status = 0; yield* none(); },
    command: function* (args) { yield* this.command(args.filter(function (a) { return a !== '-v'; })); },
    type: function* (args) { this.write(args[0] + ' is /usr/bin/' + args[0] + '\n'); this.status = 0; yield* none(); },
  };

  function evalTest(interp, a) {
    if (!a.length) return false;
    if (a[0] === '!') return !evalTest(interp, a.slice(1));
    var andIdx = a.indexOf('-a');
    if (andIdx > 0) return evalTest(interp, a.slice(0, andIdx)) && evalTest(interp, a.slice(andIdx + 1));
    var orIdx = a.indexOf('-o');
    if (orIdx > 0) return evalTest(interp, a.slice(0, orIdx)) || evalTest(interp, a.slice(orIdx + 1));
    if (a.length === 1) return a[0] !== '';
    if (a.length === 2) {
      var st = interp.rt.fs.stat(interp.abs(a[1]));
      switch (a[0]) {
        case '-z': return a[1] === '';
        case '-n': return a[1] !== '';
        case '-e': return !!st;
        case '-f': return !!st && st.type === 'file';
        case '-d': return !!st && st.type === 'dir';
        case '-s': return !!st && st.size > 0;
        case '-r': case '-w': case '-x': return !!st;
        default: return false;
      }
    }
    var x = a[0], op = a[1], y = a[2];
    switch (op) {
      case '=': case '==': return x === y;
      case '!=': return x !== y;
      case '-eq': return parseInt(x, 10) === parseInt(y, 10);
      case '-ne': return parseInt(x, 10) !== parseInt(y, 10);
      case '-lt': return parseInt(x, 10) < parseInt(y, 10);
      case '-le': return parseInt(x, 10) <= parseInt(y, 10);
      case '-gt': return parseInt(x, 10) > parseInt(y, 10);
      case '-ge': return parseInt(x, 10) >= parseInt(y, 10);
      default: return false;
    }
  }

  var WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function p2(n) { return n < 10 ? '0' + n : String(n); }

  function formatDate(ms, fmt) {
    var d = new Date(ms);
    if (!fmt) {
      return WEEKDAYS[d.getUTCDay()] + ' ' + MONTHS[d.getUTCMonth()] + ' ' + (d.getUTCDate() < 10 ? ' ' : '') + d.getUTCDate() + ' ' +
        p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds()) + ' UTC ' + d.getUTCFullYear();
    }
    return fmt.replace(/%([a-zA-Z%])/g, function (m, c) {
      switch (c) {
        case 'Y': return String(d.getUTCFullYear());
        case 'm': return p2(d.getUTCMonth() + 1);
        case 'd': return p2(d.getUTCDate());
        case 'H': return p2(d.getUTCHours());
        case 'M': return p2(d.getUTCMinutes());
        case 'S': return p2(d.getUTCSeconds());
        case 'T': return p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds());
        case 'F': return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate());
        case 's': return String(Math.floor(ms / 1000));
        case 'N': return String(ms % 1000 * 1000000).padStart(9, '0');
        case 'a': return WEEKDAYS[d.getUTCDay()];
        case 'b': return MONTHS[d.getUTCMonth()];
        case 'Z': return 'UTC';
        case 'z': return '+0000';
        case '%': return '%';
        default: return m;
      }
    });
  }

  function textLines(t) { return t === '' ? [] : t.replace(/\n$/, '').split('\n'); }

  var COMMANDS = {
    date: function* (args) {
      var fmt = args.filter(function (a) { return a[0] === '+'; })[0];
      var ms = this.clock();
      if (args.indexOf('-u') >= 0 || true) this.write(formatDate(ms, fmt ? fmt.slice(1) : null) + '\n');
      this.status = 0;
      yield* none();
    },
    hostname: function* () { this.write(this.rt.hostname + '\n'); this.status = 0; yield* none(); },
    whoami: function* () { this.write(this.rt.user.name + '\n'); this.status = 0; yield* none(); },
    id: function* () {
      var u = this.rt.user;
      this.write('uid=' + u.uid + '(' + u.name + ') gid=' + u.gid + '(' + (u.group || u.name) + ')' + (u.uid === 0 ? ' groups=0(root),1(bin),2(daemon),3(sys),4(adm),6(disk),10(wheel),11(floppy),20(dialout),26(tape),27(video)' : ' groups=' + u.gid + '(' + (u.group || u.name) + ')') + '\n');
      this.status = 0;
      yield* none();
    },
    env: function* (args) {
      if (args.length) { yield* this.command(args); return; }
      var v = this.vars;
      var self = this;
      Object.keys(v).forEach(function (k) { self.write(k + '=' + v[k] + '\n'); });
      this.status = 0;
    },
    printenv: function* (args) {
      if (args.length) {
        var v = this.vars[args[0]];
        if (v === undefined) { this.status = 1; return; }
        this.write(v + '\n');
      } else {
        var self = this;
        Object.keys(this.vars).forEach(function (k) { self.write(k + '=' + self.vars[k] + '\n'); });
      }
      this.status = 0;
      yield* none();
    },
    cat: function* (args) {
      var files = args.filter(function (a) { return a[0] !== '-' || a === '-'; });
      if (!files.length) { if (this.stdin) this.write(this.stdin); this.status = 0; return; }
      this.status = 0;
      for (var i = 0; i < files.length; i++) {
        if (files[i] === '-') { this.write(this.stdin || ''); continue; }
        if (files[i] === '/dev/zero' || files[i] === '/dev/urandom') { yield* this.grow(); return; }
        var st = this.rt.fs.stat(this.abs(files[i]));
        if (st && st.type === 'dir') { this.writeErr('cat: read error: Is a directory\n'); this.status = 1; continue; }
        var c = this.rt.fs.read(this.abs(files[i]));
        if (c === null) {
          this.writeErr(this.flavor === 'ash' ? "cat: can't open '" + files[i] + "': No such file or directory\n" : 'cat: ' + files[i] + ': No such file or directory\n');
          this.status = 1;
          continue;
        }
        this.write(c);
      }
      yield* none();
    },
    touch: function* (args) {
      this.status = 0;
      for (var i = 0; i < args.length; i++) {
        if (args[i][0] === '-') continue;
        var p = this.abs(args[i]);
        if (this.rt.fs.stat(p)) { this.rt.fs.touch && this.rt.fs.touch(p); continue; }
        var err = this.rt.fs.write(p, '');
        if (err) { this.writeErr("touch: " + (this.flavor === 'ash' ? args[i] + ': ' : "cannot touch '" + args[i] + "': ") + err + '\n'); this.status = 1; }
      }
      yield* none();
    },
    rm: function* (args) {
      var recursive = args.some(function (a) { return /^-[a-zA-Z]*[rR]/.test(a); });
      var force = args.some(function (a) { return /^-[a-zA-Z]*f/.test(a); });
      this.status = 0;
      var paths = args.filter(function (a) { return a[0] !== '-'; });
      for (var i = 0; i < paths.length; i++) {
        var err = this.rt.fs.remove(this.abs(paths[i]), { recursive: recursive });
        if (err && !(force && /No such file/.test(err))) { this.writeErr("rm: can't remove '" + paths[i] + "': " + err + '\n'); this.status = 1; }
      }
      yield* none();
    },
    mkdir: function* (args) {
      var parents = args.some(function (a) { return /^-[a-zA-Z]*p/.test(a); });
      this.status = 0;
      var paths = args.filter(function (a) { return a[0] !== '-'; });
      for (var i = 0; i < paths.length; i++) {
        var err = this.rt.fs.mkdir(this.abs(paths[i]), { parents: parents });
        if (err) { this.writeErr("mkdir: can't create directory '" + paths[i] + "': " + err + '\n'); this.status = 1; }
      }
      yield* none();
    },
    cp: function* (args) {
      var paths = args.filter(function (a) { return a[0] !== '-'; });
      var src = this.rt.fs.read(this.abs(paths[0]));
      if (src === null) { this.writeErr("cp: can't stat '" + paths[0] + "': No such file or directory\n"); this.status = 1; return; }
      var dest = this.abs(paths[1]);
      var st = this.rt.fs.stat(dest);
      if (st && st.type === 'dir') dest = dest + '/' + paths[0].replace(/^.*\//, '');
      var err = this.rt.fs.write(dest, src);
      if (err) { this.writeErr("cp: can't create '" + paths[1] + "': " + err + '\n'); this.status = 1; return; }
      this.status = 0;
      yield* none();
    },
    ls: function* (args) {
      var paths = args.filter(function (a) { return a[0] !== '-'; });
      var all = args.some(function (a) { return /^-[a-zA-Z]*a/.test(a); });
      if (!paths.length) paths = ['.'];
      this.status = 0;
      for (var i = 0; i < paths.length; i++) {
        var p = this.abs(paths[i]);
        var st = this.rt.fs.stat(p);
        if (!st) { this.writeErr("ls: " + paths[i] + ": No such file or directory\n"); this.status = 1; continue; }
        if (st.type !== 'dir') { this.write(paths[i] + '\n'); continue; }
        var names = this.rt.fs.list(p) || [];
        var self = this;
        names.filter(function (n) { return all || n[0] !== '.'; }).forEach(function (n) { self.write(n + '\n'); });
      }
      yield* none();
    },
    wc: function* (args) {
      var text = this.stdin || '';
      var files = args.filter(function (a) { return a[0] !== '-'; });
      if (files.length) text = this.rt.fs.read(this.abs(files[0])) || '';
      var lines = (text.match(/\n/g) || []).length;
      if (args.indexOf('-l') >= 0) this.write(lines + (files.length ? ' ' + files[0] : '') + '\n');
      else if (args.indexOf('-c') >= 0) this.write(text.length + '\n');
      else this.write('    ' + lines + '     ' + text.split(/\s+/).filter(Boolean).length + '    ' + text.length + '\n');
      this.status = 0;
      yield* none();
    },
    head: function* (args) { yield* headTail.call(this, args, true); },
    tail: function* (args) {
      if (args.indexOf('-f') >= 0 || args.indexOf('-F') >= 0) {
        var target = args.filter(function (a) { return a[0] !== '-'; })[0];
        if (target === '/dev/null' || !target) { yield { forever: true }; return; }
        yield* headTail.call(this, args.filter(function (a) { return a !== '-f' && a !== '-F'; }), false);
        yield { forever: true };
        return;
      }
      if (args.indexOf('/dev/zero') >= 0) { yield* this.grow(); return; }
      yield* headTail.call(this, args, false);
    },
    grep: function* (args) {
      var flags = args.filter(function (a) { return /^-/.test(a); }).join('');
      var rest = args.filter(function (a) { return !/^-/.test(a); });
      var re;
      try { re = new RegExp(rest[0] || '', /i/.test(flags) ? 'i' : ''); } catch (e) { re = /$^/; }
      var text = rest[1] ? this.rt.fs.read(this.abs(rest[1])) || '' : this.stdin || '';
      var lines = textLines(text).filter(function (l) { return /v/.test(flags) ? !re.test(l) : re.test(l); });
      if (/c/.test(flags)) this.write(lines.length + '\n');
      else if (!/q/.test(flags)) this.write(lines.map(function (l) { return l + '\n'; }).join(''));
      this.status = lines.length ? 0 : 1;
      yield* none();
    },
    tee: function* (args) {
      var append = args.indexOf('-a') >= 0;
      var input = this.stdin || '';
      var self = this;
      args.filter(function (a) { return a[0] !== '-'; }).forEach(function (f) { self.rt.fs.write(self.abs(f), input, { append: append }); });
      this.write(input);
      this.status = 0;
      yield* none();
    },
    seq: function* (args) {
      var nums = args.map(Number);
      var first = nums.length > 1 ? nums[0] : 1, step = nums.length > 2 ? nums[1] : 1, last = nums[nums.length - 1];
      var out = '';
      for (var i = first; step > 0 ? i <= last : i >= last; i += step) out += i + '\n';
      this.write(out);
      this.status = 0;
      yield* none();
    },
    expr: function* (args) {
      var a = parseInt(args[0], 10), b = parseInt(args[2], 10);
      var r = { '+': a + b, '-': a - b, '*': a * b, '/': Math.trunc(a / b), '%': a % b }[args[1]];
      this.write((r === undefined ? args.join(' ') : r) + '\n');
      this.status = r === 0 ? 1 : 0;
      yield* none();
    },
    uname: function* (args) {
      this.write(args.indexOf('-a') >= 0 ? 'Linux ' + this.rt.hostname + ' 6.10.14-linuxkit #1 SMP PREEMPT_DYNAMIC Thu Oct 24 19:28:55 UTC 2024 x86_64 Linux\n' : (args.indexOf('-r') >= 0 ? '6.10.14-linuxkit\n' : 'Linux\n'));
      this.status = 0;
      yield* none();
    },
    yes: function* (args) {
      var word = (args[0] || 'y') + '\n';
      for (;;) { this.write(word); this.busy++; yield { cost: 1 }; }
    },
    md5sum: function* (args) {
      var text = args[0] ? this.rt.fs.read(this.abs(args[0])) || '' : this.stdin || '';
      this.write(U.hexDigest('md5:' + text, 32) + '  ' + (args[0] || '-') + '\n');
      this.status = 0;
      yield* none();
    },
    base64: function* (args) {
      var input = this.stdin || '';
      this.write(args.indexOf('-d') >= 0 ? U.b64decode(input) : U.b64encode(input) + '\n');
      this.status = 0;
      yield* none();
    },
    dd: function* (args) {
      var opts = {};
      args.forEach(function (a) { var eq = a.indexOf('='); if (eq > 0) opts[a.slice(0, eq)] = a.slice(eq + 1); });
      var bs = U.parseQuantity((opts.bs || '512').replace(/([kKmMgG])$/, function (m) { return m.toUpperCase() === 'K' ? 'Ki' : m.toUpperCase() + 'i'; })) || 512;
      var count = parseInt(opts.count || '1', 10);
      var bytes = bs * count;
      if (opts.if === '/dev/zero' && (!opts.of || /^\/dev\/(null|shm)/.test(opts.of) || opts.of === undefined)) {
        this.memoryBytes += bs;
        this.rt.memory(this.memoryBytes);
      }
      this.writeErr(count + '+0 records in\n' + count + '+0 records out\n' + bytes + ' bytes (' + (bytes / 1048576).toFixed(1) + 'MB) copied, 0.1 seconds, ' + Math.round(bytes / 104857.6) / 10 + 'MB/s\n');
      if (opts.of && !/^\/dev\//.test(opts.of)) this.rt.fs.write(this.abs(opts.of), '\0'.repeat(Math.min(bytes, 64)));
      this.status = 0;
      yield { cost: 100 };
    },
    stress: function* (args) {
      var vm = 0, cpu = 0, bytes = 256 * 1048576;
      for (var i = 0; i < args.length; i++) {
        if (args[i] === '--vm' || args[i] === '-m') vm = parseInt(args[++i], 10) || 1;
        else if (args[i] === '--cpu' || args[i] === '-c') cpu = parseInt(args[++i], 10) || 1;
        else if (args[i] === '--vm-bytes') bytes = U.parseQuantity(String(args[++i]).replace(/([KMG])$/i, function (m) { return m.toUpperCase() + 'i'; }).replace(/^(\d+)$/, '$1')) || bytes;
      }
      this.write('stress: info: [1] dispatching hogs: ' + cpu + ' cpu, 0 io, ' + vm + ' vm, 0 hdd\n');
      if (vm) { this.memoryBytes += vm * bytes; this.rt.memory(this.memoryBytes); }
      if (cpu) this.rt.cpuDemand(cpu * 1000);
      yield { forever: true };
    },
    wget: function* (args) { yield* httpClient.call(this, 'wget', args); },
    curl: function* (args) { yield* httpClient.call(this, 'curl', args); },
    nslookup: function* (args) {
      var name = args.filter(function (a) { return a[0] !== '-'; })[0];
      var r = this.rt.network ? this.rt.network.resolve(name, this.rt.source) : { ok: false };
      this.write('Server:\t\t10.96.0.10\nAddress:\t10.96.0.10:53\n\n');
      if (r.ok) {
        this.write('Name:\t' + (r.fqdn || name) + '\nAddress: ' + r.ip + '\n\n');
        this.status = 0;
      } else {
        this.write("** server can't find " + name + ': NXDOMAIN\n\n');
        this.status = 1;
      }
      yield { cost: 2 };
    },
    nc: function* (args) {
      var pos = args.filter(function (a) { return a[0] !== '-'; });
      var r = this.rt.network ? this.rt.network.connect({ source: this.rt.source, host: pos[0], port: parseInt(pos[1], 10), timeoutMs: 2000 }) : { ok: false, error: 'refused' };
      if (args.some(function (a) { return /v/.test(a) && a[0] === '-'; })) {
        this.writeErr(r.ok ? pos[0] + ' (' + r.ip + ':' + pos[1] + ') open\n' : 'nc: ' + pos[0] + ' (' + (r.ip || pos[0]) + ':' + pos[1] + '): ' + (r.error === 'timeout' ? 'Operation timed out' : 'Connection refused') + '\n');
      }
      this.status = r.ok ? 0 : 1;
      yield { cost: r.ms || 1 };
    },
    ping: function* (args) {
      var host = args.filter(function (a) { return a[0] !== '-' && !/^\d+$/.test(a); })[0];
      var r = this.rt.network ? this.rt.network.resolve(host, this.rt.source) : { ok: false };
      if (!r.ok) { this.writeErr('ping: bad address \'' + host + '\'\n'); this.status = 1; return; }
      this.write('PING ' + host + ' (' + r.ip + '): 56 data bytes\n');
      var countIdx = args.indexOf('-c');
      var count = countIdx >= 0 ? parseInt(args[countIdx + 1], 10) : 4;
      for (var i = 0; i < count; i++) {
        this.write('64 bytes from ' + r.ip + ': seq=' + i + ' ttl=64 time=0.0' + (60 + i) + ' ms\n');
        yield { sleep: 1000 };
      }
      this.write('\n--- ' + host + ' ping statistics ---\n' + count + ' packets transmitted, ' + count + ' packets received, 0% packet loss\nround-trip min/avg/max = 0.060/0.062/0.064 ms\n');
      this.status = 0;
    },
  };

  function* headTail(args, head) {
    var n = 10;
    var files = [];
    for (var i = 0; i < args.length; i++) {
      if (args[i] === '-n') n = parseInt(args[++i], 10);
      else if (/^-\d+$/.test(args[i])) n = parseInt(args[i].slice(1), 10);
      else if (/^-c$/.test(args[i])) { i++; }
      else if (args[i][0] !== '-') files.push(args[i]);
    }
    var text = files.length ? this.rt.fs.read(this.abs(files[0])) : this.stdin || '';
    if (text === null) { this.writeErr((head ? 'head' : 'tail') + ": can't open '" + files[0] + "': No such file or directory\n"); this.status = 1; return; }
    var lines = textLines(text);
    var sel = head ? lines.slice(0, n) : lines.slice(Math.max(0, lines.length - n));
    this.write(sel.map(function (l) { return l + '\n'; }).join(''));
    this.status = 0;
    yield* none();
  }

  Interp.prototype.grow = function* () {
    for (;;) {
      this.memoryBytes += 64 * 1048576;
      this.rt.memory(this.memoryBytes);
      yield { sleep: 250 };
    }
  };

  function parseUrl(u) {
    var m = /^(?:(https?):\/\/)?([^/:?#]+)(?::(\d+))?([^#]*)?/.exec(u || '');
    if (!m) return null;
    return { scheme: m[1] || 'http', host: m[2], port: m[3] ? parseInt(m[3], 10) : (m[1] === 'https' ? 443 : 80), path: m[4] || '/' };
  }

  function* httpClient(tool, args) {
    var url = null, out = null, quiet = false, fail = false, head = false, method = 'GET', timeout = tool === 'curl' ? 0 : 900000;
    var silent = false, writeOut = null, data = null, headers = {}, spider = false, include = false;
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '-q' || a === '--quiet') quiet = true;
      else if (a === '-s' || a === '--silent' || a === '-sS' || a === '-fsS' || a === '-sf' || a === '-fs' || a === '-sSL' || a === '-fsSL' || a === '-sL') {
        silent = true; if (/f/.test(a)) fail = true;
      }
      else if (a === '-f' || a === '--fail') fail = true;
      else if (a === '-O' && tool === 'wget') out = args[++i];
      else if (/^-O-?$/.test(a) || a === '-qO-' || a === '-qO' || a === '-O-') { if (a === '-qO-' || a === '-O-') { quiet = quiet || a === '-qO-'; out = '-'; } else out = args[++i]; if (a === '-qO') quiet = true; }
      else if (a === '-o' || a === '--output') out = args[++i];
      else if (a === '-I' || a === '--head') head = true;
      else if (a === '-i' || a === '--include') include = true;
      else if (a === '--spider') spider = true;
      else if (a === '-X' || a === '--request') method = args[++i];
      else if (a === '-H' || a === '--header') { var h = args[++i] || ''; var c = h.indexOf(':'); if (c > 0) headers[h.slice(0, c).trim()] = h.slice(c + 1).trim(); }
      else if (a === '-d' || a === '--data') { data = args[++i]; method = method === 'GET' ? 'POST' : method; }
      else if (a === '-w' || a === '--write-out') writeOut = args[++i];
      else if (a === '-m' || a === '--max-time' || a === '-T' || a === '--connect-timeout') timeout = parseFloat(args[++i]) * 1000;
      else if (/^--timeout=/.test(a)) timeout = parseFloat(a.split('=')[1]) * 1000;
      else if (/^-/.test(a)) { /* ignore other flags */ }
      else url = a;
    }
    if (!url) {
      this.writeErr(tool === 'curl' ? "curl: try 'curl --help' or 'curl --manual' for more information\n" : 'BusyBox v1.37.0 (2024-09-26 21:31:42 UTC) multi-call binary.\n\nUsage: wget [-cqS] [--spider] [-O FILE] [-o LOGFILE] [--header STR]\n\t[--post-data STR | --post-file FILE] [-Y on/off]\n\t[-P DIR] [-U AGENT] [-T SEC] URL...\n');
      this.status = tool === 'curl' ? 2 : 1;
      return;
    }
    var u = parseUrl(url);
    var net = this.rt.network;
    var res = net ? net.http({ source: this.rt.source, method: head ? 'HEAD' : method, url: url, headers: Object.assign({ 'User-Agent': tool === 'curl' ? 'curl/' + ((this.rt.imageInfo && /^\d/.test(this.rt.imageInfo.version || '') && this.rt.imageInfo.version) || '8.23.0') : 'Wget' }, headers), body: data, timeoutMs: timeout || 10000 })
      : { ok: false, error: 'resolve', ms: 1 };
    yield { cost: Math.max(1, res.ms || 1) };
    if (!res.ok) {
      this.status = curlErrorCode(res.error);
      if (tool === 'curl') {
        if (!silent || args.some(function (x) { return /S/.test(x) && x[0] === '-' && x[1] !== '-'; })) this.writeErr(curlMessage(res, u) + '\n');
      } else {
        this.status = 1;
        this.writeErr(wgetMessage(res, u) + '\n');
      }
      return;
    }
    if (fail && res.status >= 400) {
      this.status = tool === 'curl' ? 22 : 8;
      if (tool === 'curl' && (!silent || args.some(function (x) { return /^-[a-zA-Z]*S/.test(x); }))) this.writeErr('curl: (22) The requested URL returned error: ' + res.status + '\n');
      return;
    }
    if (tool === 'wget' && res.status >= 400) {
      this.writeErr((quiet ? '' : 'Connecting to ' + u.host + (u.port !== 80 ? ':' + u.port : '') + ' (' + res.ip + ':' + u.port + ')\n') + 'wget: server returned error: HTTP/1.1 ' + res.status + ' ' + (res.statusText || statusText(res.status)) + '\n');
      this.status = 1;
      return;
    }
    var body = res.body || '';
    if (head || include) {
      var hdr = 'HTTP/1.1 ' + res.status + ' ' + (res.statusText || statusText(res.status)) + '\r\n' + Object.keys(res.headers || {}).map(function (k) { return k + ': ' + res.headers[k] + '\r\n'; }).join('') + '\r\n';
      body = head ? hdr : hdr + body;
    }
    if (spider) { this.status = 0; return; }
    if (tool === 'wget' && out === null) {
      var fname = (u.path.replace(/[?#].*$/, '').replace(/^.*\//, '')) || 'index.html';
      var err = this.rt.fs.write(this.abs(fname), body);
      if (!quiet) this.writeErr('Connecting to ' + u.host + (u.port !== 80 ? ':' + u.port : '') + ' (' + res.ip + ':' + u.port + ")\nsaving to '" + fname + "'\n" + fname + '           100% |********************************| ' + body.length + '  0:00:00 ETA\n\'' + fname + "' saved\n");
      this.status = err ? 1 : 0;
      return;
    }
    if (out && out !== '-') {
      this.rt.fs.write(this.abs(out), body);
    } else {
      if (tool === 'wget' && !quiet) this.writeErr('Connecting to ' + u.host + ' (' + res.ip + ':' + u.port + ')\nwriting to stdout\n');
      this.write(body);
    }
    if (writeOut) this.write(writeOut.replace(/%\{http_code\}/g, String(res.status)).replace(/%\{time_total\}/g, ((res.ms || 1) / 1000).toFixed(6)).replace(/\\n/g, '\n'));
    this.status = 0;
  }

  function statusText(code) {
    return { 200: 'OK', 201: 'Created', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Not Allowed', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout' }[code] || '';
  }

  function curlErrorCode(err) { return { resolve: 6, refused: 7, timeout: 28, reset: 52 }[err] || 7; }

  function curlMessage(res, u) {
    if (res.error === 'resolve') return 'curl: (6) Could not resolve host: ' + u.host;
    if (res.error === 'timeout') return 'curl: (28) Connection timed out after ' + (res.ms || 10000) + ' milliseconds';
    if (res.error === 'reset') return 'curl: (52) Empty reply from server';
    return 'curl: (7) Failed to connect to ' + u.host + ' port ' + u.port + ' after ' + (res.ms || 0) + " ms: Couldn't connect to server";
  }

  function wgetMessage(res, u) {
    if (res.error === 'resolve') return "wget: bad address '" + u.host + (u.port !== 80 ? ':' + u.port : '') + "'";
    if (res.error === 'timeout') return 'wget: download timed out';
    if (res.error === 'reset') return 'wget: error getting response: Connection reset by peer';
    return 'Connecting to ' + u.host + (u.port !== 80 ? ':' + u.port : '') + ' (' + (res.ip || u.host) + ':' + u.port + ")\nwget: can't connect to remote host (" + (res.ip || u.host) + '): Connection refused';
  }

  /* =====================================================================
   * Programs
   * ===================================================================== */

  // A Program is what one container instance runs. The kubelet calls start(rt) once and tick(rt) every
  // step; rt.exit(code) ends it. Servers expose ports() and http(req, rt).
  function makeServer(spec) {
    return {
      kind: 'server',
      spec: spec,
      startedAt: 0,
      start: function (rt) {
        this.startedAt = rt.now();
        var lines = typeof spec.startLogs === 'function' ? spec.startLogs(rt) : (spec.startLogs || []);
        if (lines && lines.error) {
          (lines.lines || []).forEach(function (l) { rt.log(l, 'stderr'); });
          var code = lines.code === undefined ? 1 : lines.code;
          this.failAt = rt.now() + (lines.afterMs || 50);
          this.failCode = code;
          return;
        }
        lines.forEach(function (l) { rt.log(l, 'stdout'); });
        if (spec.onStart) spec.onStart(rt, this);
      },
      tick: function (rt) {
        if (this.failAt && rt.now() >= this.failAt) { rt.exit(this.failCode); return; }
        if (spec.onTick) spec.onTick(rt, this);
      },
      listening: function (port, rt) {
        if (this.failAt) return false;
        if (rt && (spec.readyAfterMs || 0) > 100 && rt.now() - this.startedAt < spec.readyAfterMs) return false;
        var ports = typeof spec.ports === 'function' ? spec.ports(rt) : spec.ports;
        return (ports || []).indexOf(port) >= 0;
      },
      ports: function (rt) { return typeof spec.ports === 'function' ? spec.ports(rt) : (spec.ports || []); },
      http: function (req, rt) {
        if (!spec.http) return { reset: true };
        var res = spec.http(req, rt, this);
        if (res && spec.accessLog && !res.reset) {
          var line = spec.accessLog(req, res, rt);
          if (line) rt.log(line, spec.accessLogStream || 'stdout');
        }
        if (res && spec.cpuPerRequestMs) rt.cpu(spec.cpuPerRequestMs);
        return res;
      },
      tls: spec.tls,
      acceptsHttp: spec.acceptsHttp,
      stopMs: spec.stopMs === undefined ? 300 : spec.stopMs,
      stopCode: spec.stopCode || 0,
      onStop: spec.onStop,
      processes: function (rt) { return typeof spec.processes === 'function' ? spec.processes(rt) : (spec.processes || [{ pid: 1, user: rt.user.name, command: rt.argv.join(' ') }]); },
      memoryBytes: (spec.memoryMi || 5) * 1048576,
      cpuMilli: spec.cpuMilli || 0,
    };
  }

  function exitProgram(code, lines, afterMs) {
    return {
      kind: 'exit',
      start: function (rt) {
        (lines || []).forEach(function (l) { rt.log(typeof l === 'string' ? l : l.text, (l && l.stream) || 'stdout'); });
        this.at = rt.now() + (afterMs || 30);
      },
      tick: function (rt) { if (rt.now() >= this.at) rt.exit(code); },
      listening: function () { return false; },
      ports: function () { return []; },
      stopMs: 0,
      processes: function () { return []; },
      memoryBytes: 512 * 1024,
      cpuMilli: 0,
    };
  }

  function errorProgram(reason, message, exitCode) {
    return { kind: 'error', reason: reason, message: message, exitCode: exitCode === undefined ? 127 : exitCode };
  }

  // Runs a shell script (or a single command) under the interpreter.
  function scriptProgram(script, opts, rt0) {
    var ast;
    try {
      ast = parseScript(script);
    } catch (e) {
      var shellName = opts.shellName || 'sh';
      return exitProgram(2, [{ text: shellName + ': ' + (opts.flavor === 'bash' ? 'line 1: ' : '') + e.message.replace(/^Syntax error: /, opts.flavor === 'bash' ? 'syntax error: ' : 'syntax error: '), stream: 'stderr' }]);
    }
    var prog = {
      kind: 'script',
      opts: opts,
      start: function (rt) {
        var self = this;
        this.clockMs = rt.now();
        this.interp = new Interp(this.rtWrap(rt), opts);
        this.gen = this.interp.run(ast);
        this.forever = false;
        this.done = false;
        this.trapped = false;
        this.lastNow = rt.now();
        this.busyMilli = 0;
        void self;
      },
      rtWrap: function (rt) {
        var self = this;
        var w = Object.create(rt);
        w.clock = function () { return self.clockMs; };
        w.stdout = function (t) { rt.write(t, 'stdout', self.clockMs); };
        w.stderr = function (t) { rt.write(t, 'stderr', self.clockMs); };
        w.serverFor = function (argv) {
          var server = rt.serverFor(argv);
          if (server) { self.server = server; server.start(rt); }
          return server;
        };
        w.spawn = function () { /* background non-server jobs are ignored */ };
        w.trap = function (sig) { if (/TERM|INT|15/.test(sig)) self.trapped = true; };
        w.memory = function (bytes) { self.extraMemory = bytes; };
        w.cpuDemand = function (milli) { self.cpuDemandMilli = milli; };
        w.random = function () { return rt.random(); };
        return w;
      },
      tick: function (rt) {
        if (this.done) return;
        var now = rt.now();
        if (this.server) this.server.tick(rt);
        if (this.forever) return;
        if (this.clockMs < now - 2000) this.clockMs = now - 2000;
        var steps = 0;
        var busySteps = 0;
        while (this.clockMs <= now && steps < 400) {
          steps++;
          var r;
          try {
            r = this.gen.next();
          } catch (e) {
            rt.write((opts.shellName || 'sh') + ': ' + (e && e.message ? e.message : String(e)) + '\n', 'stderr', this.clockMs);
            this.done = true;
            rt.exit(2);
            return;
          }
          if (r.done) {
            this.done = true;
            rt.exit(this.interp.status);
            return;
          }
          var y = r.value || {};
          if (y.forever) { this.forever = true; return; }
          if (y.sleep !== undefined) this.clockMs += y.sleep;
          else if (y.cost !== undefined) { this.clockMs += y.cost; if (y.cost < 1) busySteps++; }
        }
        this.busyMilli = steps >= 400 && busySteps > 300 ? 1000 : 0;
        if (this.clockMs < now) this.clockMs = now;
      },
      listening: function (port, rt) { return !!(this.server && this.server.listening(port, rt)); },
      ports: function (rt) { return this.server ? this.server.ports(rt) : []; },
      http: function (req, rt) { return this.server ? this.server.http(req, rt) : { reset: true }; },
      get stopMs() { return this.server ? this.server.stopMs : (this.trapped ? 200 : 5000); },
      get stopCode() { return this.server ? this.server.stopCode : (this.trapped ? 0 : 137); },
      processes: function (rt) {
        var procs = [{ pid: 1, user: rt.user.name, command: rt.argv.join(' ') }];
        if (this.server) procs = procs.concat(this.server.processes(rt).map(function (p) { return Object.assign({}, p, { pid: p.pid + 6 }); }));
        return procs;
      },
      get memoryBytes() { return (this.server ? this.server.memoryBytes : 600 * 1024) + (this.extraMemory || 0); },
      get cpuMilli() { return (this.server ? this.server.cpuMilli : 0) + (this.busyMilli || 0) + (this.cpuDemandMilli || 0); },
    };
    void rt0;
    return prog;
  }

  var SHELLS = { sh: 1, bash: 1, ash: 1, zsh: 1, dash: 1 };

  // Effective argv for a container: command overrides ENTRYPOINT, args overrides CMD.
  function effectiveArgv(def, container) {
    var entry = container.command && container.command.length ? container.command : (def.entrypoint || []);
    var cmd = container.args && container.args.length ? container.args : (container.command && container.command.length ? [] : (def.cmd || []));
    return entry.concat(cmd).map(String);
  }

  function createProgram(resolved, argv, rt) {
    var def = resolved.def;
    if (!argv.length) return errorProgram('ContainerCannotRun', 'Error response from daemon: No command specified', 127);
    if (def.program) {
      var p = def.program(argv, rt, resolved);
      if (p) return p;
    }
    var exe = argv[0];
    var base = exe.replace(/^.*\//, '');
    if (SHELLS[base]) {
      if (!def.shells || def.shells.indexOf(base) < 0) return notFound(exe);
      var flavor = base === 'bash' ? 'bash' : (def.shellFlavor || 'ash');
      var shellName = exe;
      var ci = argv.indexOf('-c');
      if (ci > 0) {
        return scriptProgram(argv[ci + 1] || '', { flavor: flavor, shellName: argv[ci + 2] || shellName, args: argv.slice(ci + 3) }, rt);
      }
      var scriptFile = argv.slice(1).filter(function (a) { return a[0] !== '-'; })[0];
      if (scriptFile) {
        var text = rt.fs.read(scriptFile[0] === '/' ? scriptFile : (rt.workingDir || '/') + '/' + scriptFile);
        if (text === null) return exitProgram(base === 'bash' ? 127 : 2, [{ text: base + ': ' + (base === 'bash' ? scriptFile + ': No such file or directory' : "can't open '" + scriptFile + "': No such file or directory"), stream: 'stderr' }]);
        return scriptProgram(text.replace(/^#!.*\n/, ''), { flavor: flavor, shellName: base, args: argv.slice(2) }, rt);
      }
      return exitProgram(0, []);
    }
    var server = serverFor(def, argv, rt);
    if (server) return server;
    if (!hasCommand(def, base) && !(exe.indexOf('/') >= 0 && rt.fs && rt.fs.stat(exe))) return notFound(exe);
    var script = argv.map(shellQuote).join(' ');
    return scriptProgram(script, { flavor: def.shellFlavor || 'ash', shellName: 'sh' }, rt);
  }

  function notFound(exe) {
    return errorProgram('ContainerCannotRun',
      'failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: exec: "' +
      exe + '": executable file not found in $PATH: unknown', 127);
  }

  function shellQuote(a) {
    if (/^[A-Za-z0-9_\-./=:,@%+]+$/.test(a)) return a;
    return "'" + a.replace(/'/g, "'\\''") + "'";
  }

  function serverFor(def, argv, rt) {
    if (!def.servers) return null;
    var base = argv[0].replace(/^.*\//, '');
    var fn = def.servers[base];
    if (!fn) return null;
    var spec = fn(argv.slice(1), rt);
    if (!spec) return null;
    if (spec.kind) return spec;
    return makeServer(spec);
  }

  function hasCommand(def, name) {
    if (SHELL_BUILTINS[name] && def.shells && def.shells.length) return true;
    if (def.tools && def.tools.indexOf(name) >= 0) return true;
    if (def.bins && def.bins[name]) return true;
    if (def.servers && def.servers[name]) return true;
    return name === 'sleep' && !!(def.tools && def.tools.length);
  }

  /* =====================================================================
   * Helpers shared by image definitions
   * ===================================================================== */

  function logTime(ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + '/' + p2(d.getUTCMonth() + 1) + '/' + p2(d.getUTCDate()) + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds());
  }

  function clfTime(ms) {
    var d = new Date(ms);
    return p2(d.getUTCDate()) + '/' + MONTHS[d.getUTCMonth()] + '/' + d.getUTCFullYear() + ':' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds()) + ' +0000';
  }

  function httpDate(ms) {
    var d = new Date(ms);
    return WEEKDAYS[d.getUTCDay()] + ', ' + p2(d.getUTCDate()) + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear() + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds()) + ' GMT';
  }

  function ua(req) { return (req.headers && (req.headers['User-Agent'] || req.headers['user-agent'])) || '-'; }

  function byteLen(s) { return U.utf8Bytes(s || '').length; }

  var BUSYBOX_TOOLS = ('ls cat echo env id whoami hostname ps touch rm mkdir rmdir df du mount umount wget nc nslookup ping ping6 sleep date top vi head tail ' +
    'grep egrep sed awk wc cp mv chmod chown ln free uname ip ifconfig netstat route telnet traceroute printf seq sort uniq cut tr tee xargs find ' +
    'kill killall pwd true false test expr base64 md5sum sha256sum tar gzip gunzip less more which dd yes stat readlink basename dirname nproc ' +
    'uptime arp hexdump od timeout watch nohup su mktemp sync dmesg pidof printenv clear').split(' ');
  var DEBIAN_TOOLS = ('ls cat echo env id whoami hostname touch rm mkdir rmdir df du mount umount sleep date head tail grep egrep sed awk wc cp mv ' +
    'chmod chown ln uname printf seq sort uniq cut tr tee xargs find kill pwd true false test expr base64 md5sum sha256sum tar gzip gunzip ' +
    'which dd yes stat readlink basename dirname nproc timeout nohup su mktemp sync printenv clear apt apt-get dpkg').split(' ');

  /* ---- standard base files (/etc/passwd, /etc/group, /etc/shadow, /etc/os-release) ---- */

  var BASE_USERS = {
    alpine: [['root', 0, 0, 'root', '/root', '/bin/sh'], ['bin', 1, 1, 'bin', '/bin', '/sbin/nologin'], ['daemon', 2, 2, 'daemon', '/sbin', '/sbin/nologin'],
      ['lp', 4, 7, 'lp', '/var/spool/lpd', '/sbin/nologin'], ['sync', 5, 0, 'sync', '/sbin', '/bin/sync'], ['shutdown', 6, 0, 'shutdown', '/sbin', '/sbin/shutdown'],
      ['halt', 7, 0, 'halt', '/sbin', '/sbin/halt'], ['mail', 8, 12, 'mail', '/var/mail', '/sbin/nologin'], ['news', 9, 13, 'news', '/usr/lib/news', '/sbin/nologin'],
      ['uucp', 10, 14, 'uucp', '/var/spool/uucppublic', '/sbin/nologin'], ['cron', 16, 16, 'cron', '/var/spool/cron', '/sbin/nologin'], ['ftp', 21, 21, '', '/var/lib/ftp', '/sbin/nologin'],
      ['sshd', 22, 22, 'sshd', '/dev/null', '/sbin/nologin'], ['games', 35, 35, 'games', '/usr/games', '/sbin/nologin'], ['ntp', 123, 123, 'NTP', '/var/empty', '/sbin/nologin'],
      ['guest', 405, 100, 'guest', '/dev/null', '/sbin/nologin'], ['nobody', 65534, 65534, 'nobody', '/', '/sbin/nologin']],
    debian: [['root', 0, 0, 'root', '/root', '/bin/bash'], ['daemon', 1, 1, 'daemon', '/usr/sbin', '/usr/sbin/nologin'], ['bin', 2, 2, 'bin', '/bin', '/usr/sbin/nologin'],
      ['sys', 3, 3, 'sys', '/dev', '/usr/sbin/nologin'], ['sync', 4, 65534, 'sync', '/bin', '/bin/sync'], ['games', 5, 60, 'games', '/usr/games', '/usr/sbin/nologin'],
      ['man', 6, 12, 'man', '/var/cache/man', '/usr/sbin/nologin'], ['lp', 7, 7, 'lp', '/var/spool/lpd', '/usr/sbin/nologin'], ['mail', 8, 8, 'mail', '/var/mail', '/usr/sbin/nologin'],
      ['news', 9, 9, 'news', '/var/spool/news', '/usr/sbin/nologin'], ['uucp', 10, 10, 'uucp', '/var/spool/uucp', '/usr/sbin/nologin'], ['proxy', 13, 13, 'proxy', '/bin', '/usr/sbin/nologin'],
      ['www-data', 33, 33, 'www-data', '/var/www', '/usr/sbin/nologin'], ['backup', 34, 34, 'backup', '/var/backups', '/usr/sbin/nologin'], ['list', 38, 38, 'Mailing List Manager', '/var/list', '/usr/sbin/nologin'],
      ['irc', 39, 39, 'ircd', '/run/ircd', '/usr/sbin/nologin'], ['_apt', 42, 65534, '', '/nonexistent', '/usr/sbin/nologin'], ['nobody', 65534, 65534, 'nobody', '/nonexistent', '/usr/sbin/nologin']],
    busybox: [['root', 0, 0, 'root', '/root', '/bin/sh'], ['daemon', 1, 1, 'daemon', '/usr/sbin', '/bin/false'], ['bin', 2, 2, 'bin', '/bin', '/bin/false'], ['sys', 3, 3, 'sys', '/dev', '/bin/false'],
      ['sync', 4, 100, 'sync', '/bin', '/bin/sync'], ['mail', 8, 8, 'mail', '/var/spool/mail', '/bin/false'], ['www-data', 33, 33, 'www-data', '/var/www', '/bin/false'],
      ['operator', 37, 37, 'Operator', '/var', '/bin/false'], ['nobody', 65534, 65534, 'nobody', '/home', '/bin/false']],
    oracle: [['root', 0, 0, 'root', '/root', '/bin/bash'], ['bin', 1, 1, 'bin', '/bin', '/sbin/nologin'], ['daemon', 2, 2, 'daemon', '/sbin', '/sbin/nologin'], ['nobody', 65534, 65534, 'Kernel Overflow User', '/', '/sbin/nologin']],
  };
  BASE_USERS.ubuntu = BASE_USERS.debian.concat([['ubuntu', 1000, 1000, 'Ubuntu', '/home/ubuntu', '/bin/bash']]);
  var BASE_GROUPS = {
    alpine: 'root:x:0:root\nbin:x:1:root,bin,daemon\ndaemon:x:2:root,bin,daemon\nsys:x:3:root,bin\nadm:x:4:root,daemon\ntty:x:5:\ndisk:x:6:root\nlp:x:7:lp\nkmem:x:9:\nwheel:x:10:root\nfloppy:x:11:root\nmail:x:12:mail\nnews:x:13:news\nuucp:x:14:uucp\ncron:x:16:cron\naudio:x:18:\ncdrom:x:19:\ndialout:x:20:root\nftp:x:21:\nsshd:x:22:\ninput:x:23:\ntape:x:26:root\nvideo:x:27:root\nnetdev:x:28:\nkvm:x:34:kvm\ngames:x:35:\nshadow:x:42:\nwww-data:x:82:\nusers:x:100:games\nntp:x:123:\nabuild:x:300:\nutmp:x:406:\nping:x:999:\nnogroup:x:65533:\nnobody:x:65534:\n',
    debian: 'root:x:0:\ndaemon:x:1:\nbin:x:2:\nsys:x:3:\nadm:x:4:\ntty:x:5:\ndisk:x:6:\nlp:x:7:\nmail:x:8:\nnews:x:9:\nuucp:x:10:\nman:x:12:\nproxy:x:13:\nkmem:x:15:\ndialout:x:20:\nfax:x:21:\nvoice:x:22:\ncdrom:x:24:\nfloppy:x:25:\ntape:x:26:\nsudo:x:27:\naudio:x:29:\ndip:x:30:\nwww-data:x:33:\nbackup:x:34:\noperator:x:37:\nlist:x:38:\nirc:x:39:\nsrc:x:40:\nshadow:x:42:\nutmp:x:43:\nvideo:x:44:\nsasl:x:45:\nplugdev:x:46:\nstaff:x:50:\ngames:x:60:\nusers:x:100:\nnogroup:x:65534:\n',
    busybox: 'root:x:0:\ndaemon:x:1:\nbin:x:2:\nsys:x:3:\nadm:x:4:\ntty:x:5:\ndisk:x:6:\nlp:x:7:\nmail:x:8:\nkmem:x:9:\nwheel:x:10:root\ncdrom:x:11:\ndialout:x:18:\nfloppy:x:19:\nvideo:x:28:\naudio:x:29:\ntape:x:32:\nwww-data:x:33:\noperator:x:37:\nutmp:x:43:\nplugdev:x:46:\nstaff:x:50:\nlock:x:54:\nnetdev:x:82:\nusers:x:100:\nnogroup:x:65534:\n',
    oracle: 'root:x:0:\nbin:x:1:\ndaemon:x:2:\nnobody:x:65534:\n',
  };
  BASE_GROUPS.ubuntu = BASE_GROUPS.debian + 'ubuntu:x:1000:\n';
  var SERVICE_USERS = {
    nginx: { alpine: ['nginx', 101, 101, 'nginx', '/var/cache/nginx', '/sbin/nologin'], debian: ['nginx', 101, 101, 'nginx user', '/nonexistent', '/bin/false'] },
    redis: { alpine: ['redis', 999, 1000, '', '/home/redis', '/sbin/nologin'], debian: ['redis', 999, 999, '', '/home/redis', '/usr/sbin/nologin'] },
    postgres: { alpine: ['postgres', 70, 70, 'PostgreSQL user', '/var/lib/postgresql', '/bin/sh'], debian: ['postgres', 999, 999, '', '/var/lib/postgresql', '/bin/bash'] },
    mysql: { oracle: ['mysql', 999, 999, '', '/var/lib/mysql', '/bin/bash'] },
    httpd: { alpine: ['www-data', 82, 82, 'Linux User,,,', '/home/www-data', '/sbin/nologin'] },
  };

  function imageFamily(resolved) {
    var def = resolved.def;
    if (/(^|\/)busybox$/.test(resolved.repo)) return 'busybox';
    if (!def.shells || !def.shells.length) return 'scratch';
    if (/mysql/.test(resolved.repo)) return 'oracle';
    if (/ubuntu/.test(resolved.repo)) return 'ubuntu';
    if ((resolved.info && resolved.info.variant === 'alpine') || def.shellFlavor === 'ash') return 'alpine';
    return 'debian';
  }

  function passwdLine(u) { return u[0] + ':x:' + u[1] + ':' + u[2] + ':' + u[3] + ':' + u[4] + ':' + u[5]; }

  function baseFiles(resolved) {
    var fam = imageFamily(resolved);
    var def = resolved.def;
    if (fam === 'scratch') {
      return { '/etc/passwd': 'root:x:0:0:root:/root:/sbin/nologin\nnobody:x:65534:65534:nobody:/nonexistent:/sbin/nologin\nnonroot:x:65532:65532:nonroot:/home/nonroot:/sbin/nologin\n', '/etc/group': 'root:x:0:\nnobody:x:65534:\nnonroot:x:65532:\n' };
    }
    var users = BASE_USERS[fam].slice();
    var svcKey = Object.keys(SERVICE_USERS).filter(function (k) { return resolved.repo.indexOf(k) >= 0; })[0];
    var svc = svcKey && (SERVICE_USERS[svcKey][fam] || SERVICE_USERS[svcKey].debian);
    if (svc && !users.some(function (u) { return u[0] === svc[0]; })) users.push(svc);
    var imgUser = def.user;
    if (imgUser && imgUser.uid !== 0 && !users.some(function (u) { return u[1] === imgUser.uid; })) {
      users.push([imgUser.name, imgUser.uid, imgUser.gid || imgUser.uid, '', '/home/' + imgUser.name, fam === 'alpine' || fam === 'busybox' ? '/bin/sh' : '/bin/bash']);
    }
    var days = fam === 'alpine' ? '' : '20300';
    var shadow = users.map(function (u) {
      if (fam === 'alpine') return u[0] + ':' + (u[0] === 'root' ? '*' : '!') + '::0:::::';
      if (fam === 'busybox') return u[0] + ':' + (u[0] === 'root' ? '' : '*') + ':10933:0:99999:7:::';
      return u[0] + ':' + (u[0] === 'root' ? '*' : '*') + ':' + days + ':0:99999:7:::';
    }).join('\n') + '\n';
    var groups = BASE_GROUPS[fam];
    if (svc && groups.indexOf('\n' + svc[0] + ':') < 0) groups += svc[0] + ':x:' + svc[2] + ':' + (fam === 'alpine' ? svc[0] : '') + '\n';
    if (imgUser && imgUser.uid !== 0 && groups.indexOf(':' + (imgUser.gid || imgUser.uid) + ':') < 0) groups += (imgUser.group || imgUser.name) + ':x:' + (imgUser.gid || imgUser.uid) + ':\n';
    var files = { '/etc/passwd': users.map(passwdLine).join('\n') + '\n', '/etc/group': groups, '/etc/shadow': shadow };
    if (fam === 'alpine') {
      var av = (resolved.info && resolved.info.os && resolved.info.os.family === 'alpine' && resolved.info.os.version) || ALPINE_DEFAULT;
      files['/etc/os-release'] = 'NAME="Alpine Linux"\nID=alpine\nVERSION_ID=' + av + '\nPRETTY_NAME="Alpine Linux v' + av.split('.').slice(0, 2).join('.') + '"\nHOME_URL="https://alpinelinux.org/"\nBUG_REPORT_URL="https://gitlab.alpinelinux.org/alpine/aports/-/issues"\n';
      files['/etc/alpine-release'] = av + '\n';
      files['/etc/shells'] = '# valid login shells\n/bin/sh\n/bin/ash\n';
    } else if (fam === 'debian') {
      var dos = (resolved.info && resolved.info.os && resolved.info.os.family === 'debian' && resolved.info.os) || { codename: 'trixie', version: '13', full: '13.8' };
      files['/etc/os-release'] = 'PRETTY_NAME="Debian GNU/Linux ' + dos.version + ' (' + dos.codename + ')"\nNAME="Debian GNU/Linux"\nVERSION_ID="' + dos.version + '"\nVERSION="' + dos.version + ' (' + dos.codename + ')"\nVERSION_CODENAME=' + dos.codename + '\n' + (dos.version === '13' ? 'DEBIAN_VERSION_FULL=' + dos.full + '\n' : '') + 'ID=debian\nHOME_URL="https://www.debian.org/"\nSUPPORT_URL="https://www.debian.org/support"\nBUG_REPORT_URL="https://bugs.debian.org/"\n';
      files['/etc/debian_version'] = dos.full + '\n';
      files['/etc/shells'] = '# /etc/shells: valid login shells\n/bin/sh\n/usr/bin/sh\n/bin/bash\n/usr/bin/bash\n/bin/dash\n/usr/bin/dash\n';
    } else if (fam === 'ubuntu') {
      files['/etc/shells'] = '# /etc/shells: valid login shells\n/bin/sh\n/usr/bin/sh\n/bin/bash\n/usr/bin/bash\n/bin/dash\n/usr/bin/dash\n';
    } else if (fam === 'oracle') {
      files['/etc/os-release'] = 'NAME="Oracle Linux Server"\nVERSION="9.6"\nID="ol"\nVERSION_ID="9.6"\nPRETTY_NAME="Oracle Linux Server 9.6"\n';
    }
    return files;
  }

  function fsDirs(paths) { var o = {}; paths.forEach(function (p) { o[p] = null; }); return o; }

  /* =====================================================================
   * Core images (docs/authoring.md §6)
   * ===================================================================== */

  var NGINX_VERSIONS = { '1.16': '1.16.1', '1.17': '1.17.10', '1.18': '1.18.0', '1.19': '1.19.10', '1.20': '1.20.2', '1.21': '1.21.6', '1.22': '1.22.1', '1.23': '1.23.4', '1.24': '1.24.0', '1.25': '1.25.5', '1.26': '1.26.3', '1.27': '1.27.5', '1.28': '1.28.0', '1.29': '1.29.8', '1.30': '1.30.8', '1.31': '1.31.10' };
  var NGINX_PATCHES = { '1.16': [0, 1], '1.17': [10], '1.18': [0], '1.19': [10], '1.20': [2], '1.21': [6], '1.22': [1], '1.23': [4], '1.24': [0], '1.25': [0, 1, 2, 3, 4, 5], '1.26': [0, 1, 2, 3], '1.27': [0, 1, 2, 3, 4, 5], '1.28': [0], '1.29': [0, 1, 2, 3, 4, 5, 6, 7, 8], '1.30': [0, 1, 2, 3, 4, 5, 6, 7, 8], '1.31': [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] };
  var NJS = { '1.16.0': '0.3.1', '1.16': '0.3.5', '1.17': '0.3.9', '1.18': '0.4.4', '1.19': '0.5.3', '1.20': '0.7.0', '1.21': '0.7.3', '1.22': '0.7.9', '1.23': '0.7.11', '1.24': '0.7.12', '1.25': '0.8.4', '1.26': '0.8.9', '1.27': '0.8.10', '1.28': '0.8.10', '1.29': '0.9.4', '1.30': '1.0.2', '1.31': '1.0.2' };

  // Base OS of the official image for an nginx version (nginx/docker-nginx Dockerfiles: 1.30 and 1.31 are
  // debian:trixie-slim / alpine:3.24; 1.29 was rebuilt on trixie and Alpine 3.23). Older branches keep the base
  // they were last built on, so old tags show end-of-life distributions, as they do on Docker Hub:
  // up to 1.21 Debian 11 (bullseye), 1.22-1.28 Debian 12 (bookworm); Alpine 3.20 up to 1.25, 3.21 for 1.26-1.27,
  // 3.22 for 1.28. Keep this in step with the Trivy profiles in tools/trivy.js (profileFor).
  function nginxOs(version, variant) {
    var minor = parseInt(version.split('.')[1], 10);
    if (variant === 'alpine') return { family: 'alpine', version: minor >= 30 ? '3.24.4' : minor === 29 ? '3.23.8' : minor === 28 ? '3.22.2' : minor >= 26 ? '3.21.3' : '3.20.8' };
    if (minor >= 29) return { family: 'debian', codename: 'trixie', version: '13', full: '13.8' };
    if (minor <= 21) return { family: 'debian', codename: 'bullseye', version: '11', full: '11.3' };
    return { family: 'debian', codename: 'bookworm', version: '12', full: '12.12' };
  }
  function nginxToolchain(info) {
    var os = info.os || {};
    if (os.family === 'alpine') {
      if (os.version >= '3.23') return { gcc: '15.2.0 (Alpine 15.2.0) ', ssl: 'OpenSSL 3.5.5 27 Jan 2026' };
      if (os.version >= '3.21') return { gcc: '14.2.0 (Alpine 14.2.0) ', ssl: 'OpenSSL 3.5.4 30 Sep 2025' };
      return { gcc: '13.2.1 20240309 (Alpine 13.2.1_git20240309) ', ssl: 'OpenSSL 3.3.2 3 Sep 2024' };
    }
    if (os.codename === 'trixie') return { gcc: '14.2.0 (Debian 14.2.0-19) ', ssl: 'OpenSSL 3.5.5 27 Jan 2026' };
    if (os.codename === 'bullseye') return { gcc: '10.2.1 20210110 (Debian 10.2.1-6) ', ssl: 'OpenSSL 1.1.1n  15 Mar 2022' };
    return { gcc: '12.2.0 (Debian 12.2.0-14+deb12u1) ', ssl: 'OpenSSL 3.0.15 3 Sep 2024' };
  }

  function nginxTagInfo(tag, unprivileged) {
    var variant = 'debian';
    var t = tag;
    var m = /^(.*?)-(alpine|alpine-slim|perl|bookworm|trixie|alpine-perl)$/.exec(t);
    if (m) { t = m[1]; variant = /alpine/.test(m[2]) ? 'alpine' : 'debian'; }
    if (t === 'alpine') { t = 'latest'; variant = 'alpine'; }
    var named = { latest: '1.31', mainline: '1.31', stable: '1.30' };
    if (named[t]) t = named[t];
    if (NGINX_VERSIONS[t]) return { version: NGINX_VERSIONS[t], variant: variant, os: nginxOs(NGINX_VERSIONS[t], variant) };
    var pm = /^(\d+\.\d+)\.(\d+)$/.exec(t);
    if (pm && NGINX_PATCHES[pm[1]] && NGINX_PATCHES[pm[1]].indexOf(parseInt(pm[2], 10)) >= 0) return { version: t, variant: variant, os: nginxOs(t, variant) };
    if (unprivileged && t === 'unprivileged') return null;
    return null;
  }

  var NGINX_INDEX = '<!DOCTYPE html>\n<html>\n<head>\n<title>Welcome to nginx!</title>\n<style>\nhtml { color-scheme: light dark; }\nbody { width: 35em; margin: 0 auto;\nfont-family: Tahoma, Verdana, Arial, sans-serif; }\n</style>\n</head>\n<body>\n<h1>Welcome to nginx!</h1>\n<p>If you see this page, the nginx web server is successfully installed and\nworking. Further configuration is required.</p>\n\n<p>For online documentation and support please refer to\n<a href="http://nginx.org/">nginx.org</a>.<br/>\nCommercial support is available at\n<a href="http://nginx.com/">nginx.com</a>.</p>\n\n<p><em>Thank you for using nginx.</em></p>\n</body>\n</html>\n';
  var NGINX_50X = '<!DOCTYPE html>\n<html>\n<head>\n<title>Error</title>\n<style>\nhtml { color-scheme: light dark; }\nbody { width: 35em; margin: 0 auto;\nfont-family: Tahoma, Verdana, Arial, sans-serif; }\n</style>\n</head>\n<body>\n<h1>An error occurred.</h1>\n<p>Sorry, the page you are looking for is currently unavailable.<br/>\nPlease try again later.</p>\n<p>If you are the system administrator of this resource then you should check\nthe error log for details.</p>\n<p><em>Faithfully yours, nginx.</em></p>\n</body>\n</html>\n';

  function nginxDefaultConf(port) {
    return 'server {\n    listen       ' + port + ';\n    listen  [::]:' + port + ';\n    server_name  localhost;\n\n    #access_log  /var/log/nginx/host.access.log  main;\n\n    location / {\n        root   /usr/share/nginx/html;\n        index  index.html index.htm;\n    }\n\n    #error_page  404              /404.html;\n\n    # redirect server error pages to the static page /50x.html\n    #\n    error_page   500 502 503 504  /50x.html;\n    location = /50x.html {\n        root   /usr/share/nginx/html;\n    }\n}\n';
  }

  var NGINX_CONF = 'user  nginx;\nworker_processes  auto;\n\nerror_log  /var/log/nginx/error.log notice;\npid        /run/nginx.pid;\n\n\nevents {\n    worker_connections  1024;\n}\n\n\nhttp {\n    include       /etc/nginx/mime.types;\n    default_type  application/octet-stream;\n\n    log_format  main  \'$remote_addr - $remote_user [$time_local] "$request" \'\n                      \'$status $body_bytes_sent "$http_referer" \'\n                      \'"$http_user_agent" "$http_x_forwarded_for"\';\n\n    access_log  /var/log/nginx/access.log  main;\n\n    sendfile        on;\n    #tcp_nopush     on;\n\n    keepalive_timeout  65;\n\n    #gzip  on;\n\n    include /etc/nginx/conf.d/*.conf;\n}\n';

  function errorPage(code, version) {
    var title = code + ' ' + statusText(code);
    return '<html>\r\n<head><title>' + title + '</title></head>\r\n<body>\r\n<center><h1>' + title + '</h1></center>\r\n<hr><center>nginx/' + version + '</center>\r\n</body>\r\n</html>\r\n';
  }

  // Minimal nginx config reader: listen ports, root, and location blocks with return / proxy_pass.
  function readNginxConfig(rt, defaultPort) {
    var dir = '/etc/nginx/conf.d';
    var names = rt.fs.list(dir) || [];
    var servers = [];
    names.filter(function (n) { return /\.conf$/.test(n); }).sort().forEach(function (n) {
      var text = rt.fs.read(dir + '/' + n) || '';
      var re = /server\s*\{/g;
      var m;
      while ((m = re.exec(text)) !== null) {
        var body = blockBody(text, m.index + m[0].length - 1);
        servers.push(parseServerBlock(body));
      }
    });
    if (!servers.length) servers.push({ listen: [defaultPort], root: '/usr/share/nginx/html', locations: [] });
    return servers;
  }

  function blockBody(text, open) {
    var depth = 0;
    for (var i = open; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') { depth--; if (depth === 0) return text.slice(open + 1, i); }
    }
    return text.slice(open + 1);
  }

  function parseServerBlock(body) {
    var s = { listen: [], root: '/usr/share/nginx/html', index: ['index.html', 'index.htm'], locations: [] };
    var stripped = body.replace(/#.*$/gm, '');
    var locRe = /location\s+(=\s*|~\*?\s*|\^~\s*)?([^\s{]+)\s*\{/g;
    var m;
    var outside = stripped;
    while ((m = locRe.exec(stripped)) !== null) {
      var lb = blockBody(stripped, m.index + m[0].length - 1);
      var loc = { exact: /=/.test(m[1] || ''), path: m[2] };
      var ret = /return\s+(\d{3})(?:\s+(?:"([^"]*)"|'([^']*)'|([^;]+)))?\s*;/.exec(lb);
      if (ret) loc.ret = { code: parseInt(ret[1], 10), text: ret[2] !== undefined ? ret[2] : ret[3] !== undefined ? ret[3] : (ret[4] || '').trim() };
      var pp = /proxy_pass\s+([^;\s]+)\s*;/.exec(lb);
      if (pp) loc.proxy = pp[1];
      var root = /\broot\s+([^;\s]+)\s*;/.exec(lb);
      if (root) loc.root = root[1];
      var alias = /\balias\s+([^;\s]+)\s*;/.exec(lb);
      if (alias) loc.alias = alias[1];
      var ct = /default_type\s+([^;\s]+)\s*;/.exec(lb);
      if (ct) loc.type = ct[1];
      s.locations.push(loc);
      outside = outside.replace(m[0] + lb + '}', '');
    }
    var lre = /listen\s+(?:\[::\]:)?(?:[\d.]+:)?(\d+)/g;
    while ((m = lre.exec(outside)) !== null) { var port = parseInt(m[1], 10); if (s.listen.indexOf(port) < 0) s.listen.push(port); }
    var r = /\broot\s+([^;\s]+)\s*;/.exec(outside);
    if (r) s.root = r[1];
    if (!s.listen.length) s.listen.push(80);
    s.locations.sort(function (a, b) { return (b.exact ? 1000 : 0) + b.path.length - ((a.exact ? 1000 : 0) + a.path.length); });
    return s;
  }

  var MIME = { html: 'text/html', htm: 'text/html', css: 'text/css', js: 'application/javascript', json: 'application/json', txt: 'text/plain', png: 'image/png', svg: 'image/svg+xml', ico: 'image/x-icon' };

  function serveStatic(rt, root, path, index, version, extra) {
    var clean = decodeURIComponent(path.replace(/[?#].*$/, ''));
    var full = (root.replace(/\/$/, '') + clean).replace(/\/+/g, '/');
    var st = rt.fs.stat(full);
    if (st && st.type === 'dir') {
      if (!/\/$/.test(clean)) return { status: 301, headers: { Location: 'http://' + (extra.host || 'localhost') + clean + '/', 'Content-Type': 'text/html' }, body: errorPage(301, version) };
      for (var i = 0; i < index.length; i++) {
        var f = full.replace(/\/$/, '') + '/' + index[i];
        var c = rt.fs.read(f);
        if (c !== null) return okFile(f, c, rt);
      }
      return { status: 403, headers: { 'Content-Type': 'text/html' }, body: errorPage(403, version) };
    }
    var content = rt.fs.read(full);
    if (content === null) return { status: 404, headers: { 'Content-Type': 'text/html' }, body: errorPage(404, version) };
    return okFile(full, content, rt);
  }

  function okFile(path, content, rt) {
    var ext = (/\.([a-z0-9]+)$/i.exec(path) || [])[1];
    var st = rt.fs.stat(path) || {};
    return {
      status: 200,
      headers: {
        'Content-Type': MIME[(ext || '').toLowerCase()] || 'application/octet-stream',
        'Last-Modified': httpDate(st.mtime || rt.now()),
        ETag: '"' + U.hexDigest(path + (st.mtime || 0), 8) + '-' + byteLen(content).toString(16) + '"',
        'Accept-Ranges': 'bytes',
      },
      body: content,
    };
  }

  function nginxServer(rt, info, opts) {
    var version = info.version;
    var unpriv = !!opts.unprivileged;
    var defaultPort = unpriv ? 8080 : 80;
    var nonRootStock = !unpriv && rt.user.uid !== 0;
    var cacheDir = unpriv ? '/tmp' : '/var/cache/nginx';
    var startLogs = function (rt2) {
      var t = logTime(rt2.now());
      var lines = [
        '/docker-entrypoint.sh: /docker-entrypoint.d/ is not empty, will attempt to perform configuration',
        '/docker-entrypoint.sh: Looking for shell scripts in /docker-entrypoint.d/',
        '/docker-entrypoint.sh: Launching /docker-entrypoint.d/10-listen-on-ipv6-by-default.sh',
      ];
      var canWrite = rt2.fs.writable('/etc/nginx/conf.d/default.conf');
      var customConf = (rt2.fs.read('/etc/nginx/conf.d/default.conf') || '') !== nginxDefaultConf(defaultPort);
      if (!canWrite) lines.push('10-listen-on-ipv6-by-default.sh: info: can not modify /etc/nginx/conf.d/default.conf (read-only file system?)');
      else if (customConf) lines.push('10-listen-on-ipv6-by-default.sh: info: /etc/nginx/conf.d/default.conf differs from the packaged version');
      else {
        lines.push('10-listen-on-ipv6-by-default.sh: info: Getting the checksum of /etc/nginx/conf.d/default.conf');
        lines.push('10-listen-on-ipv6-by-default.sh: info: Enabled listen on IPv6 in /etc/nginx/conf.d/default.conf');
      }
      lines.push('/docker-entrypoint.sh: Sourcing /docker-entrypoint.d/15-local-resolvers.envsh');
      lines.push('/docker-entrypoint.sh: Launching /docker-entrypoint.d/20-envsubst-on-templates.sh');
      lines.push('/docker-entrypoint.sh: Launching /docker-entrypoint.d/30-tune-worker-processes.sh');
      lines.push('/docker-entrypoint.sh: Configuration complete; ready for start up');
      if (nonRootStock) {
        lines.push(t + ' [warn] 1#1: the "user" directive makes sense only if the master process runs with super-user privileges, ignored in /etc/nginx/nginx.conf:2');
        lines.push('nginx: [warn] the "user" directive makes sense only if the master process runs with super-user privileges, ignored in /etc/nginx/nginx.conf:2');
      }
      var cacheErr = rt2.fs.mkdir(cacheDir + '/client_temp', { parents: true });
      if (cacheErr && !/File exists/.test(cacheErr)) {
        var errno = /Read-only/.test(cacheErr) ? '30: Read-only file system' : '13: Permission denied';
        lines.push(t + ' [emerg] 1#1: mkdir() "' + cacheDir + '/client_temp" failed (' + errno + ')');
        lines.push('nginx: [emerg] mkdir() "' + cacheDir + '/client_temp" failed (' + errno + ')');
        return { error: true, lines: lines, code: 1 };
      }
      var pidPath = unpriv ? '/tmp/nginx.pid' : '/run/nginx.pid';
      var pidErr = rt2.fs.write(pidPath, '1\n');
      if (pidErr) {
        var e2 = /Read-only/.test(pidErr) ? '30: Read-only file system' : '13: Permission denied';
        lines.push(t + ' [emerg] 1#1: open() "' + pidPath + '" failed (' + e2 + ')');
        lines.push('nginx: [emerg] open() "' + pidPath + '" failed (' + e2 + ')');
        return { error: true, lines: lines, code: 1 };
      }
      var servers = readNginxConfig(rt2, defaultPort);
      var ports = [];
      servers.forEach(function (s) { s.listen.forEach(function (p) { if (ports.indexOf(p) < 0) ports.push(p); }); });
      if (rt2.user.uid !== 0 && ports.some(function (p) { return p < 1024; }) && !rt2.capNetBind) {
        lines.push(t + ' [emerg] 1#1: bind() to 0.0.0.0:' + ports[0] + ' failed (13: Permission denied)');
        lines.push('nginx: [emerg] bind() to 0.0.0.0:' + ports[0] + ' failed (13: Permission denied)');
        return { error: true, lines: lines, code: 1 };
      }
      lines.push(t + ' [notice] 1#1: using the "epoll" event method');
      lines.push(t + ' [notice] 1#1: nginx/' + version);
      lines.push(t + ' [notice] 1#1: built by gcc ' + nginxToolchain(info).gcc);
      lines.push(t + ' [notice] 1#1: OS: Linux 6.10.14-linuxkit');
      lines.push(t + ' [notice] 1#1: getrlimit(RLIMIT_NOFILE): 1048576:1048576');
      lines.push(t + ' [notice] 1#1: start worker processes');
      for (var w = 0; w < 4; w++) lines.push(t + ' [notice] 1#1: start worker process ' + (29 + w));
      return lines;
    };
    return {
      startLogs: startLogs,
      ports: function (rt2) {
        var ports = [];
        readNginxConfig(rt2, defaultPort).forEach(function (s) { s.listen.forEach(function (p) { if (ports.indexOf(p) < 0) ports.push(p); }); });
        return ports;
      },
      readyAfterMs: 40,
      memoryMi: info.variant === 'alpine' ? 3 : 5,
      cpuMilli: 0,
      cpuPerRequestMs: 0.3,
      http: function (req, rt2) {
        var servers = readNginxConfig(rt2, defaultPort);
        var server = servers.filter(function (s) { return s.listen.indexOf(req.port) >= 0; })[0] || servers[0];
        var path = req.path || '/';
        var res;
        var loc = server.locations.filter(function (l) { return l.exact ? path.replace(/[?#].*$/, '') === l.path : path.indexOf(l.path) === 0; })[0];
        if (loc && loc.ret) {
          var isRedirect = loc.ret.code >= 300 && loc.ret.code < 400;
          res = isRedirect ? { status: loc.ret.code, headers: { Location: loc.ret.text, 'Content-Type': 'text/html' }, body: errorPage(loc.ret.code, version) }
            : { status: loc.ret.code, headers: { 'Content-Type': loc.type || 'application/octet-stream' }, body: loc.ret.text };
        } else if (loc && loc.proxy) {
          var target = loc.proxy.replace(/\/$/, '') + (loc.proxy.match(/^https?:\/\/[^/]+\/./) ? path.slice(loc.path.length) : path);
          var up = rt2.network ? rt2.network.http({ source: rt2.source, method: req.method, url: target, headers: req.headers, body: req.body, timeoutMs: 60000 }) : null;
          if (!up || !up.ok) {
            rt2.log(logTime(rt2.now()) + ' [error] 29#29: *1 connect() failed (111: Connection refused) while connecting to upstream, client: ' + req.clientIP + ', server: localhost, request: "' + req.method + ' ' + path + ' HTTP/1.1", upstream: "' + loc.proxy + path + '", host: "' + (req.host || 'localhost') + '"', 'stderr');
            res = { status: 502, headers: { 'Content-Type': 'text/html' }, body: errorPage(502, version) };
          } else {
            res = { status: up.status, headers: Object.assign({}, up.headers), body: up.body };
          }
        } else if (req.method !== 'GET' && req.method !== 'HEAD') {
          res = { status: 405, headers: { 'Content-Type': 'text/html' }, body: errorPage(405, version) };
        } else {
          var root = (loc && loc.root) || server.root;
          if (loc && loc.alias) res = serveStatic(rt2, loc.alias, '/' + path.slice(loc.path.length), server.index, version, req);
          else res = serveStatic(rt2, root, path, server.index, version, req);
          if (res.status >= 500 && rt2.fs.read('/usr/share/nginx/html/50x.html')) res.body = rt2.fs.read('/usr/share/nginx/html/50x.html');
        }
        res.headers = Object.assign({ Server: 'nginx/' + version, Date: httpDate(rt2.now()) }, res.headers);
        if (res.status === 404 && !res.headers['Content-Type']) res.headers['Content-Type'] = 'text/html';
        return res;
      },
      accessLog: function (req, res, rt2) {
        return req.clientIP + ' - - [' + clfTime(rt2.now()) + '] "' + req.method + ' ' + (req.path || '/') + ' HTTP/1.1" ' + res.status + ' ' +
          (req.method === 'HEAD' ? 0 : byteLen(res.body)) + ' "' + ((req.headers && req.headers.Referer) || '-') + '" "' + ua(req) + '" "' + ((req.headers && req.headers['X-Forwarded-For']) || '-') + '"';
      },
      stopMs: 200,
      stopCode: 0,
      processes: function (rt2) {
        var user = unpriv || nonRootStock ? rt2.user.name : 'nginx';
        var procs = [{ pid: 1, user: rt2.user.name, command: 'nginx: master process nginx -g daemon off;' }];
        for (var i = 0; i < 4; i++) procs.push({ pid: 29 + i, user: user, command: 'nginx: worker process' });
        return procs;
      },
    };
  }

  function nginxBins(unprivileged) {
    return {
      nginx: function (args) {
        var info = this.rt.imageInfo || { version: NGINX_VERSIONS['1.30'], variant: 'debian', os: nginxOs(NGINX_VERSIONS['1.30'], 'debian') };
        if (args[0] === '-v') { this.writeErr('nginx version: nginx/' + info.version + '\n'); return { code: 0 }; }
        if (args[0] === '-V') { var tc = nginxToolchain(info); this.writeErr('nginx version: nginx/' + info.version + '\nbuilt by gcc ' + tc.gcc + '\nbuilt with ' + tc.ssl + '\nTLS SNI support enabled\n'); return { code: 0 }; }
        if (args[0] === '-t' || args[0] === '-T') {
          this.writeErr('nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\nnginx: configuration file /etc/nginx/nginx.conf test is successful\n');
          return { code: 0 };
        }
        if (args[0] === '-s') { this.writeErr(logTime(this.clock()) + ' [notice] ' + (40 + (this.rt.random() * 20 | 0)) + '#' + (40 + (this.rt.random() * 20 | 0)) + ': signal process started\n'); return { code: 0 }; }
        return { code: 0 };
      },
    };
  }

  function nginxFiles(port) {
    var f = {
      '/usr/share/nginx/html/index.html': NGINX_INDEX,
      '/usr/share/nginx/html/50x.html': NGINX_50X,
      '/etc/nginx/nginx.conf': NGINX_CONF,
      '/etc/nginx/conf.d/default.conf': nginxDefaultConf(port),
      '/etc/nginx/mime.types': 'types {\n    text/html                                        html htm shtml;\n    text/css                                         css;\n    application/javascript                           js;\n    application/json                                 json;\n}\n',
      '/docker-entrypoint.sh': '#!/bin/sh\n# vim:sw=4:ts=4:et\n\nset -e\n',
    };
    Object.assign(f, fsDirs(['/var/cache/nginx', '/var/log/nginx', '/docker-entrypoint.d', '/etc/nginx/templates']));
    return f;
  }

  function nginxEnv(info) {
    var njs = NJS[info.version] || NJS[info.version.split('.').slice(0, 2).join('.')] || '0.8.10';
    var rel = info.variant === 'alpine' ? '1' : '1~' + ((info.os && info.os.codename) || 'bookworm');
    var env = { NGINX_VERSION: info.version, NJS_VERSION: njs, NJS_RELEASE: rel, PKG_RELEASE: rel };
    if (info.variant !== 'alpine') env.DYNPKG_RELEASE = rel;
    return env;
  }

  register('nginx', {
    aliases: ['docker.io/library/nginx', 'library/nginx', 'docker.io/nginx', 'mirror.gcr.io/library/nginx'],
    tagInfo: function (tag) { return nginxTagInfo(tag, false); },
    tags: ['1.16.0', '1.16', '1.17', '1.18', '1.19', '1.20', '1.21', '1.22', '1.23', '1.24', '1.25', '1.26', '1.27', '1.28', '1.29', '1.30', '1.31', '1.29.8', '1.30.8', '1.31.10', 'latest', 'alpine', 'stable-alpine', 'mainline-alpine', '1.27-alpine', '1.29-alpine', '1.30-alpine', '1.31-alpine', '1.29.8-alpine', '1.30.8-alpine', '1.31.10-alpine', 'stable', 'mainline'],
    sizeBytes: function (info) { return info.variant === 'alpine' ? 52530000 + U.hashString(info.version) % 900000 : 192000000 + U.hashString(info.version) % 9000000; },
    user: { uid: 0, gid: 0, name: 'root' },
    shells: function () { return ['sh', 'bash']; },
    shellFlavor: 'dash',
    tools: DEBIAN_TOOLS.concat(['curl', 'nginx', 'envsubst']),
    entrypoint: ['/docker-entrypoint.sh'],
    cmd: ['nginx', '-g', 'daemon off;'],
    ports: [80],
    behavior: 'server',
    memoryMi: 5,
    files: function () { return nginxFiles(80); },
    env: nginxEnv,
    bins: nginxBins(false),
    servers: {
      nginx: function (args, rt) { return /daemon off/.test(args.join(' ')) || args.length === 0 ? nginxServer(rt, rt.imageInfo, {}) : null; },
      'docker-entrypoint.sh': function (args, rt) {
        if (args[0] === 'nginx' || args[0] === 'nginx-debug') return nginxServer(rt, rt.imageInfo, {});
        return null;
      },
    },
    program: function (argv, rt) {
      if (argv[0] === '/docker-entrypoint.sh' && argv.length > 1 && argv[1] !== 'nginx' && argv[1] !== 'nginx-debug') {
        return createProgram({ def: Object.assign({}, catalog.nginx, { program: null }) }, argv.slice(1), rt);
      }
      return null;
    },
  });

  // nginx/nginx-unprivileged replaces the archived nginxinc/nginx-unprivileged (still pullable under the old name).
  register('nginx/nginx-unprivileged', {
    aliases: ['docker.io/nginx/nginx-unprivileged', 'nginxinc/nginx-unprivileged', 'docker.io/nginxinc/nginx-unprivileged'],
    tagInfo: function (tag) { return nginxTagInfo(tag, true); },
    tags: ['1.27', '1.27-alpine', 'latest', 'alpine', '1.29', '1.29-alpine', '1.30', '1.30-alpine', '1.31', '1.31-alpine', '1.30.8', '1.30.8-alpine', '1.31.10', '1.31.10-alpine', 'stable', 'stable-alpine', 'mainline', 'mainline-alpine'],
    sizeBytes: function (info) { return info.variant === 'alpine' ? 52610000 : 192100000; },
    user: { uid: 101, gid: 101, name: 'nginx' },
    shellFlavor: 'dash',
    tools: DEBIAN_TOOLS.concat(['curl', 'nginx', 'envsubst']),
    entrypoint: ['/docker-entrypoint.sh'],
    cmd: ['nginx', '-g', 'daemon off;'],
    ports: [8080],
    behavior: 'server',
    memoryMi: 5,
    files: function () {
      var f = nginxFiles(8080);
      f['/etc/nginx/nginx.conf'] = NGINX_CONF.replace('user  nginx;\n', '').replace('/run/nginx.pid', '/tmp/nginx.pid');
      return f;
    },
    writable: ['/tmp', '/etc/nginx/conf.d', '/usr/share/nginx/html', '/var/cache/nginx'],
    env: nginxEnv,
    bins: nginxBins(true),
    servers: {
      nginx: function (args, rt) { return nginxServer(rt, rt.imageInfo, { unprivileged: true }); },
      'docker-entrypoint.sh': function (args, rt) { return args[0] === 'nginx' ? nginxServer(rt, rt.imageInfo, { unprivileged: true }) : null; },
    },
  });

  function simpleTags(list, versions) {
    return function (tag) {
      if (list.indexOf(tag) < 0) return null;
      return { version: (versions && versions[tag]) || tag, variant: /alpine/.test(tag) ? 'alpine' : '' };
    };
  }

  register('busybox', {
    aliases: ['docker.io/library/busybox', 'library/busybox', 'registry.k8s.io/busybox', 'gcr.io/google-containers/busybox', 'k8s.gcr.io/busybox'],
    tags: ['1.36', '1.36.1', '1.37', '1.37.0', '1.38', '1.38.0', 'latest', 'stable', 'musl', 'glibc', 'uclibc', '1.28', '1.35'],
    tagInfo: simpleTags(['1.36', '1.36.1', '1.37', '1.37.0', '1.38', '1.38.0', 'latest', 'stable', 'musl', 'glibc', 'uclibc', '1.28', '1.35'], { '1.36': '1.36.1', latest: '1.38.0', '1.38': '1.38.0', stable: '1.37.0', '1.37': '1.37.0', musl: '1.37.0', glibc: '1.37.0', uclibc: '1.37.0', '1.28': '1.28.4', '1.35': '1.35.0' }),
    sizeBytes: 4270000,
    user: { uid: 0, gid: 0, name: 'root' },
    shells: ['sh', 'ash'],
    shellFlavor: 'ash',
    tools: BUSYBOX_TOOLS,
    cmd: ['sh'],
    behavior: 'exit',
    memoryMi: 1,
  });

  // 3.20 and 3.21 are EOL upstream but stay pullable; 3.25 is the newest release, 3.24 the one the nginx images use.
  var ALPINE_VERSIONS = { '3.20': '3.20.10', '3.21': '3.21.10', '3.22': '3.22.8', '3.23': '3.23.8', '3.24': '3.24.4', '3.25': '3.25.0', latest: '3.25.0', '3': '3.25.0', edge: '3.26.0_alpha20261201' };
  var ALPINE_DEFAULT = '3.24.4';
  register('alpine', {
    aliases: ['docker.io/library/alpine', 'library/alpine'],
    tags: Object.keys(ALPINE_VERSIONS).concat(['3.20.8', '3.21.5', '3.22.2', '3.22.1', '3.21.4', '3.20.7', '3.24.4', '3.25.0']),
    tagInfo: function (tag) {
      if (ALPINE_VERSIONS[tag]) return { version: ALPINE_VERSIONS[tag], variant: 'alpine', os: { family: 'alpine', version: ALPINE_VERSIONS[tag] } };
      if (/^3\.(2[0-5])\.\d+$/.test(tag)) return { version: tag, variant: 'alpine', os: { family: 'alpine', version: tag } };
      return null;
    },
    sizeBytes: 8310000,
    user: { uid: 0, gid: 0, name: 'root' },
    shells: ['sh', 'ash'],
    shellFlavor: 'ash',
    tools: BUSYBOX_TOOLS.concat(['apk']),
    cmd: ['/bin/sh'],
    behavior: 'exit',
    memoryMi: 1,
    files: function (info) {
      var v = (info && info.version && /^\d/.test(info.version) ? info.version : ALPINE_DEFAULT).replace(/_.*/, '');
      return { '/etc/alpine-release': v + '\n', '/etc/os-release': 'NAME="Alpine Linux"\nID=alpine\nVERSION_ID=' + v + '\nPRETTY_NAME="Alpine Linux v' + v.split('.').slice(0, 2).join('.') + '"\nHOME_URL="https://alpinelinux.org/"\nBUG_REPORT_URL="https://gitlab.alpinelinux.org/alpine/aports/-/issues"\n' };
    },
  });

  register('ubuntu', {
    aliases: ['docker.io/library/ubuntu', 'library/ubuntu'],
    tags: ['22.04', '24.04', 'latest', 'jammy', 'noble', '25.04', 'rolling'],
    tagInfo: simpleTags(['22.04', '24.04', 'latest', 'jammy', 'noble', '25.04', 'rolling'], { latest: '24.04', noble: '24.04', jammy: '22.04', rolling: '25.04' }),
    sizeBytes: function (info) { return info.version === '22.04' ? 77860000 : 78120000; },
    user: { uid: 0, gid: 0, name: 'root' },
    shells: ['sh', 'bash', 'dash'],
    shellFlavor: 'dash',
    tools: DEBIAN_TOOLS.filter(function (t) { return t !== 'which'; }).concat(['which']),
    cmd: ['/bin/bash'],
    behavior: 'exit',
    memoryMi: 1,
    files: function (info) { return { '/etc/os-release': 'PRETTY_NAME="Ubuntu ' + info.version + (info.version === '24.04' ? '.3 LTS' : '.5 LTS') + '"\nNAME="Ubuntu"\nVERSION_ID="' + info.version + '"\nID=ubuntu\n' }; },
  });

  register('curlimages/curl', {
    aliases: ['docker.io/curlimages/curl', 'quay.io/curl/curl'],
    tags: ['8.23.0', '8.17.0', 'latest', '8.16.0', '8.15.0'],
    tagInfo: simpleTags(['8.23.0', '8.17.0', 'latest', '8.16.0', '8.15.0'], { latest: '8.23.0' }),
    sizeBytes: 23900000,
    user: { uid: 100, gid: 101, name: 'curl_user', group: 'curl_group' },
    shells: ['sh', 'ash'],
    shellFlavor: 'ash',
    tools: BUSYBOX_TOOLS.concat(['curl', 'jq']),
    entrypoint: ['/entrypoint.sh'],
    cmd: ['curl'],
    behavior: 'exit',
    memoryMi: 2,
    workingDir: '/home/curl_user',
    program: function (argv, rt) {
      if (argv[0] !== '/entrypoint.sh') return null;
      var rest = argv.slice(1);
      if (!rest.length || rest[0][0] === '-' || !hasCommand(catalog['curlimages/curl'], rest[0])) rest = ['curl'].concat(rest);
      return createProgram({ def: Object.assign({}, catalog['curlimages/curl'], { program: null }) }, rest, rt);
    },
  });

  register('nicolaka/netshoot', {
    aliases: ['docker.io/nicolaka/netshoot'],
    tags: ['latest', 'v0.14', 'v0.13'],
    tagInfo: simpleTags(['latest', 'v0.14', 'v0.13'], { latest: 'v0.14' }),
    sizeBytes: 438700000,
    user: { uid: 0, gid: 0, name: 'root' },
    shells: ['sh', 'ash', 'bash', 'zsh'],
    shellFlavor: 'ash',
    tools: BUSYBOX_TOOLS.concat(['curl', 'dig', 'host', 'drill', 'jq', 'tcpdump', 'iperf', 'iperf3', 'nmap', 'ss', 'ipcalc', 'iftop', 'mtr', 'socat', 'tshark', 'httpie', 'http', 'grpcurl', 'fping', 'strace', 'ethtool', 'conntrack', 'iptables', 'vim', 'kubectl']),
    cmd: ['zsh'],
    behavior: 'exit',
    memoryMi: 3,
  });

  /* ---- redis ---- */

  var REDIS_VERSIONS = { '7': '7.4.12', '7.4': '7.4.12', '7.4.12': '7.4.12', '7.4.6': '7.4.6', '7-alpine': '7.4.12', '7.4-alpine': '7.4.12', latest: '8.12.1', alpine: '8.12.1', '8': '8.12.1', '8-alpine': '8.12.1', '8.12': '8.12.1', '8.12.1': '8.12.1', '8.2': '8.2.2', '8.2.2': '8.2.2', '6': '6.2.24', '6.2': '6.2.24', '7.2': '7.2.17' };

  function redisTime(ms) {
    var d = new Date(ms);
    return p2(d.getUTCDate()) + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear() + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds()) + '.' + String(ms % 1000).padStart(3, '0');
  }

  function redisStore(rt) {
    var path = '/data/dump.rdb';
    return {
      load: function () { try { return JSON.parse(rt.fs.read(path) || '{}'); } catch (e) { return {}; } },
      save: function (data) { rt.fs.write(path, JSON.stringify(data)); },
    };
  }

  function redisServer(args, rt) {
    var port = 6379;
    var i = args.indexOf('--port');
    if (i >= 0) port = parseInt(args[i + 1], 10);
    var version = rt.imageInfo.version;
    var pass = null;
    var ri = args.indexOf('--requirepass');
    if (ri >= 0) pass = args[ri + 1];
    rt.runtimeState.redisPass = pass;
    return {
      startLogs: function (rt2) {
        var c = '1:C ' + redisTime(rt2.now());
        var m = '1:M ' + redisTime(rt2.now() + 1);
        var lines = [
          c + ' # WARNING Memory overcommit must be enabled! Without it, a background save or replication may fail under low memory condition. Being disabled, it can also cause failures without low memory condition, see https://github.com/jemalloc/jemalloc/issues/1328. To fix this issue add \'vm.overcommit_memory = 1\' to /etc/sysctl.conf and then reboot or run the command \'sysctl vm.overcommit_memory=1\' for this to take effect.',
          c + ' * oO0OoO0OoO0Oo Redis is starting oO0OoO0OoO0Oo',
          c + ' * Redis version=' + version + ', bits=64, commit=00000000, modified=0, pid=1, just started',
          args.length ? c + ' * Configuration loaded' : c + ' # Warning: no config file specified, using the default config. In order to specify a config file use redis-server /path/to/redis.conf',
          m + ' * monotonic clock: POSIX clock_gettime',
          m + ' * Running mode=standalone, port=' + port + '.',
          m + ' * Server initialized',
        ];
        var data = rt2.fs.read('/data/dump.rdb');
        if (data) {
          var keys = Object.keys(JSON.parse(data || '{}')).length;
          lines.push(m + ' * Loading RDB produced by version ' + version);
          lines.push(m + ' * RDB age 12 seconds');
          lines.push(m + ' * RDB memory usage when created 0.95 Mb');
          lines.push(m + ' * Done loading RDB, keys loaded: ' + keys + ', keys expired: 0.');
          lines.push(m + ' * DB loaded from disk: 0.000 seconds');
        }
        lines.push(m + ' * Ready to accept connections tcp');
        return lines;
      },
      ports: [port],
      readyAfterMs: 20,
      memoryMi: 4,
      cpuMilli: 2,
      http: function (req, rt2) {
        rt2.log('1:M ' + redisTime(rt2.now()) + ' # Possible SECURITY ATTACK detected. It looks like somebody is sending POST or Host: commands to Redis. This is likely due to an attacker attempting to use Cross Protocol Scripting to compromise your Redis instance. Connection from ' + req.clientIP + ':' + (40000 + (rt2.random() * 20000 | 0)) + ' aborted.', 'stdout');
        return { reset: true };
      },
      stopMs: 150,
      onStop: function (rt2) {
        var t = '1:signal-handler (' + Math.floor(rt2.now() / 1000) + ') Received SIGTERM scheduling shutdown...';
        rt2.log(t, 'stdout');
        rt2.log('1:M ' + redisTime(rt2.now()) + ' * User requested shutdown...', 'stdout');
        rt2.log('1:M ' + redisTime(rt2.now()) + ' * Saving the final RDB snapshot before exiting.', 'stdout');
        rt2.log('1:M ' + redisTime(rt2.now()) + ' * DB saved on disk', 'stdout');
        rt2.log('1:M ' + redisTime(rt2.now()) + ' # Redis is now ready to exit, bye bye...', 'stdout');
      },
      processes: function () { return [{ pid: 1, user: 'redis', command: 'redis-server *:' + port }]; },
    };
  }

  function redisCli(args) {
    var rt = this.rt;
    var store = redisStore(rt);
    var i = 0;
    var host = 'localhost';
    while (i < args.length && /^-/.test(args[i])) {
      if (args[i] === '-h') host = args[++i];
      else if (args[i] === '-p' || args[i] === '-a' || args[i] === '-n') i++;
      i++;
    }
    var cmd = args.slice(i);
    if (host !== 'localhost' && host !== '127.0.0.1' && rt.network) {
      var c = rt.network.connect({ source: rt.source, host: host, port: 6379, timeoutMs: 2000 });
      if (!c.ok) { this.write('Could not connect to Redis at ' + host + ':6379: ' + (c.error === 'resolve' ? 'Name does not resolve' : 'Connection refused') + '\n'); return { code: 1 }; }
      var remote = rt.network.redis ? rt.network.redis(rt.source, host, cmd) : null;
      if (remote) { this.write(remote + '\n'); return { code: 0 }; }
    }
    if (!cmd.length) return { code: 0 };
    var data = store.load();
    var op = cmd[0].toUpperCase();
    var out;
    switch (op) {
      case 'PING': out = 'PONG'; break;
      case 'SET': data[cmd[1]] = cmd[2]; store.save(data); out = 'OK'; break;
      case 'GET': out = data[cmd[1]] === undefined ? '(nil)' : '"' + data[cmd[1]] + '"'; if (out !== '(nil)') out = data[cmd[1]]; break;
      case 'DEL': var n = 0; cmd.slice(1).forEach(function (k) { if (data[k] !== undefined) { delete data[k]; n++; } }); store.save(data); out = '(integer) ' + n; break;
      case 'INCR': data[cmd[1]] = String((parseInt(data[cmd[1]], 10) || 0) + 1); store.save(data); out = '(integer) ' + data[cmd[1]]; break;
      case 'KEYS': var keys = Object.keys(data); out = keys.length ? keys.map(function (k, idx) { return (idx + 1) + ') "' + k + '"'; }).join('\n') : '(empty array)'; break;
      case 'DBSIZE': out = '(integer) ' + Object.keys(data).length; break;
      case 'EXISTS': out = '(integer) ' + (data[cmd[1]] !== undefined ? 1 : 0); break;
      case 'SAVE': store.save(data); out = 'OK'; break;
      case 'INFO': out = '# Server\nredis_version:' + (rt.imageInfo ? rt.imageInfo.version : '7.4.12') + '\nredis_mode:standalone\nos:Linux 6.10.14-linuxkit x86_64\ntcp_port:6379'; break;
      case 'FLUSHALL': store.save({}); out = 'OK'; break;
      default: out = "(error) ERR unknown command '" + cmd[0] + "', with args beginning with: " + cmd.slice(1).map(function (a) { return "'" + a + "' "; }).join('');
    }
    this.write(out + '\n');
    return { code: 0 };
  }

  register('redis', {
    aliases: ['docker.io/library/redis', 'library/redis'],
    tags: Object.keys(REDIS_VERSIONS),
    tagInfo: function (tag) { return REDIS_VERSIONS[tag] ? { version: REDIS_VERSIONS[tag], variant: /alpine/.test(tag) ? 'alpine' : 'debian' } : null; },
    sizeBytes: function (info) { return info.variant === 'alpine' ? 41300000 : 117200000; },
    user: { uid: 0, gid: 0, name: 'root' },
    shellFlavor: 'dash',
    tools: DEBIAN_TOOLS.concat(['redis-cli', 'redis-server', 'redis-benchmark', 'gosu']),
    entrypoint: ['docker-entrypoint.sh'],
    cmd: ['redis-server'],
    ports: [6379],
    behavior: 'server',
    workingDir: '/data',
    memoryMi: 4,
    files: fsDirs(['/data']),
    env: function (info) { return { REDIS_VERSION: info.version, REDIS_DOWNLOAD_URL: 'http://download.redis.io/releases/redis-' + info.version + '.tar.gz', GOSU_VERSION: '1.17' }; },
    bins: { 'redis-cli': redisCli },
    servers: {
      'redis-server': redisServer,
      'docker-entrypoint.sh': function (args, rt) { return args[0] === 'redis-server' ? redisServer(args.slice(1), rt) : (args.length ? null : redisServer([], rt)); },
    },
  });

  /* ---- postgres ---- */

  var PG_VERSIONS = { '16': '16.16', '17': '17.12', '16-alpine': '16.16', '17-alpine': '17.12', '16.10': '16.10', '17.6': '17.6', '16.16': '16.16', '17.12': '17.12', latest: '19.0', '19': '19.0', '18': '18.7', '18-alpine': '18.7', '19-alpine': '19.0', alpine: '19.0', '15': '15.20', '15-alpine': '15.20' };

  function pgTime(ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()) + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds()) + '.' + String(ms % 1000).padStart(3, '0') + ' UTC';
  }

  function postgresServer(args, rt) {
    var info = rt.imageInfo;
    var env = rt.env;
    var major = info.version.split('.')[0];
    var pgdata = env.PGDATA || (major === '18' ? '/var/lib/postgresql/18/docker' : '/var/lib/postgresql/data');
    var build = info.variant === 'alpine' ? 'on x86_64-pc-linux-musl, compiled by gcc (Alpine 14.2.0) 14.2.0, 64-bit' : 'on x86_64-pc-linux-gnu, compiled by gcc (Debian 12.2.0-14+deb12u1) 12.2.0, 64-bit';
    var full = 'PostgreSQL ' + info.version + (info.variant === 'alpine' ? ' ' : ' (Debian ' + info.version + '-1.pgdg120+1) ') + build;
    return {
      startLogs: function (rt2) {
        var initialized = rt2.fs.read(pgdata + '/PG_VERSION') !== null;
        if (!initialized && !env.POSTGRES_PASSWORD && env.POSTGRES_HOST_AUTH_METHOD !== 'trust') {
          return { error: true, code: 1, afterMs: 60, lines: [
            'Error: Database is uninitialized and superuser password is not specified.',
            '       You must specify POSTGRES_PASSWORD to a non-empty value for the',
            '       superuser. For example, "-e POSTGRES_PASSWORD=password" on "docker run".',
            '',
            '       You may also use "POSTGRES_HOST_AUTH_METHOD=trust" to allow all',
            '       connections without a password. This is *not* recommended.',
            '',
            '       See PostgreSQL documentation about "trust":',
            '       https://www.postgresql.org/docs/current/auth-trust.html',
          ] };
        }
        var t0 = rt2.now();
        var lines = [];
        if (initialized) {
          lines.push('');
          lines.push('PostgreSQL Database directory appears to contain a database; Skipping initialization');
          lines.push('');
        } else {
          var mkErr = rt2.fs.mkdir(pgdata, { parents: true });
          if (mkErr && !/File exists/.test(mkErr)) {
            return { error: true, code: 1, lines: ['mkdir: cannot create directory \'' + pgdata + '\': ' + mkErr] };
          }
          rt2.fs.write(pgdata + '/PG_VERSION', major + '\n');
          rt2.fs.write(pgdata + '/postgresql.conf', "listen_addresses = '*'\n");
          rt2.fs.mkdir(pgdata + '/base', { parents: true });
          lines = lines.concat([
            'The files belonging to this database system will be owned by user "postgres".',
            'This user must also own the server process.',
            '',
            'The database cluster will be initialized with locale "en_US.utf8".',
            'The default database encoding has accordingly been set to "UTF8".',
            'The default text search configuration will be set to "english".',
            '',
            'Data page checksums are disabled.',
            '',
            'fixing permissions on existing directory ' + pgdata + ' ... ok',
            'creating subdirectories ... ok',
            'selecting dynamic shared memory implementation ... posix',
            'selecting default "max_connections" ... 100',
            'selecting default "shared_buffers" ... 128MB',
            'selecting default time zone ... Etc/UTC',
            'creating configuration files ... ok',
            'running bootstrap script ... ok',
            'performing post-bootstrap initialization ... ok',
            'syncing data to disk ... ok',
            '',
            '',
            'Success. You can now start the database server using:',
            '',
            '    pg_ctl -D ' + pgdata + ' -l logfile start',
            '',
            'initdb: warning: enabling "trust" authentication for local connections',
            'initdb: hint: You can change this by editing pg_hba.conf or using the option -A, or --auth-local and --auth-host, the next time you run initdb.',
            'waiting for server to start....' + pgTime(t0 + 400) + ' [48] LOG:  starting ' + full,
            pgTime(t0 + 402) + ' [48] LOG:  listening on Unix socket "/var/run/postgresql/.s.PGSQL.5432"',
            pgTime(t0 + 410) + ' [51] LOG:  database system was shut down at ' + pgTime(t0 + 300).replace(/\.\d+ UTC$/, ' UTC'),
            pgTime(t0 + 415) + ' [48] LOG:  database system is ready to accept connections',
            ' done',
            'server started',
            env.POSTGRES_DB ? 'CREATE DATABASE' : '',
            '',
            '/usr/local/bin/docker-entrypoint.sh: ignoring /docker-entrypoint-initdb.d/*',
            '',
            'waiting for server to shut down...' + pgTime(t0 + 520) + ' [48] LOG:  received fast shutdown request',
            pgTime(t0 + 521) + ' [48] LOG:  aborting any active transactions',
            pgTime(t0 + 523) + ' [48] LOG:  background worker "logical replication launcher" (PID 54) exited with exit code 1',
            pgTime(t0 + 524) + ' [49] LOG:  shutting down',
            pgTime(t0 + 530) + ' [49] LOG:  checkpoint starting: shutdown immediate',
            pgTime(t0 + 590) + ' [49] LOG:  checkpoint complete: wrote 925 buffers (5.6%); 0 WAL file(s) added, 0 removed, 0 recycled; write=0.020 s, sync=0.030 s, total=0.060 s; sync files=301, longest=0.002 s, average=0.001 s; distance=4256 kB, estimate=4256 kB; lsn=0/1912D28, redo lsn=0/1912D28',
            pgTime(t0 + 600) + ' [48] LOG:  database system is shut down',
            ' done',
            'server stopped',
            '',
            'PostgreSQL init process complete; ready for start up.',
            '',
          ]).filter(function (l, idx, arr) { return !(l === '' && arr[idx - 1] === 'server started' && false); });
        }
        var t1 = t0 + (initialized ? 30 : 700);
        lines = lines.concat([
          pgTime(t1) + ' [1] LOG:  starting ' + full,
          pgTime(t1 + 1) + ' [1] LOG:  listening on IPv4 address "0.0.0.0", port 5432',
          pgTime(t1 + 1) + ' [1] LOG:  listening on IPv6 address "::", port 5432',
          pgTime(t1 + 3) + ' [1] LOG:  listening on Unix socket "/var/run/postgresql/.s.PGSQL.5432"',
          pgTime(t1 + 9) + ' [' + (initialized ? 27 : 64) + '] LOG:  database system was shut down at ' + pgTime(t1 - 100).replace(/\.\d+ UTC$/, ' UTC'),
          pgTime(t1 + 14) + ' [1] LOG:  database system is ready to accept connections',
        ]);
        return lines;
      },
      ports: [5432],
      readyAfterMs: 1200,
      memoryMi: 24,
      cpuMilli: 3,
      http: function () { return { reset: true }; },
      stopMs: 600,
      onStop: function (rt2) {
        rt2.log(pgTime(rt2.now()) + ' [1] LOG:  received fast shutdown request', 'stdout');
        rt2.log(pgTime(rt2.now() + 2) + ' [1] LOG:  aborting any active transactions', 'stdout');
        rt2.log(pgTime(rt2.now() + 40) + ' [1] LOG:  database system is shut down', 'stdout');
      },
      processes: function () {
        return [
          { pid: 1, user: 'postgres', command: 'postgres' },
          { pid: 27, user: 'postgres', command: 'postgres: checkpointer ' },
          { pid: 28, user: 'postgres', command: 'postgres: background writer ' },
          { pid: 30, user: 'postgres', command: 'postgres: walwriter ' },
          { pid: 31, user: 'postgres', command: 'postgres: autovacuum launcher ' },
          { pid: 32, user: 'postgres', command: 'postgres: logical replication launcher ' },
        ];
      },
    };
  }

  register('postgres', {
    aliases: ['docker.io/library/postgres', 'library/postgres'],
    tags: Object.keys(PG_VERSIONS),
    tagInfo: function (tag) { return PG_VERSIONS[tag] ? { version: PG_VERSIONS[tag], variant: /alpine/.test(tag) ? 'alpine' : 'debian' } : null; },
    sizeBytes: function (info) { return info.variant === 'alpine' ? 275600000 : 438300000; },
    user: { uid: 0, gid: 0, name: 'root' },
    shellFlavor: 'dash',
    tools: DEBIAN_TOOLS.concat(['psql', 'pg_isready', 'postgres', 'pg_dump', 'createdb', 'gosu', 'initdb']),
    entrypoint: ['docker-entrypoint.sh'],
    cmd: ['postgres'],
    ports: [5432],
    behavior: 'server',
    memoryMi: 24,
    env: function (info) { return { PG_MAJOR: info.version.split('.')[0], PG_VERSION: info.version + (info.variant === 'alpine' ? '' : '-1.pgdg120+1'), PGDATA: info.version.split('.')[0] === '18' ? '/var/lib/postgresql/18/docker' : '/var/lib/postgresql/data', LANG: 'en_US.utf8', GOSU_VERSION: '1.17' }; },
    files: fsDirs(['/var/lib/postgresql', '/var/run/postgresql', '/docker-entrypoint-initdb.d']),
    bins: {
      pg_isready: function (args) {
        var listening = this.rt.listening(5432);
        this.write('/var/run/postgresql:5432 - ' + (listening ? 'accepting connections' : 'no response') + '\n');
        return { code: listening ? 0 : 2 };
      },
      psql: function (args) {
        var c = args.indexOf('-c');
        if (args.indexOf('--version') >= 0 || args.indexOf('-V') >= 0) { this.write('psql (PostgreSQL) ' + this.rt.imageInfo.version + (this.rt.imageInfo.variant === 'alpine' ? '' : ' (Debian ' + this.rt.imageInfo.version + '-1.pgdg120+1)') + '\n'); return { code: 0 }; }
        if (!this.rt.listening(5432)) { this.writeErr('psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: No such file or directory\n\tIs the server running locally and accepting connections on that socket?\n'); return { code: 2 }; }
        if (c >= 0) {
          var sql = args[c + 1] || '';
          if (/^\s*select\s+version\(\)/i.test(sql)) this.write('                                                       version\n---------------------------------------------------------------------------------------------------------------------\n PostgreSQL ' + this.rt.imageInfo.version + ' on x86_64-pc-linux-gnu, compiled by gcc (Debian 12.2.0-14+deb12u1) 12.2.0, 64-bit\n(1 row)\n\n');
          else if (/^\s*select\s+1/i.test(sql)) this.write(' ?column? \n----------\n        1\n(1 row)\n\n');
          else this.write(sql.trim().split(/\s+/)[0].toUpperCase() + '\n');
        }
        return { code: 0 };
      },
      postgres: function (args) { if (args[0] === '--version' || args[0] === '-V') { this.write('postgres (PostgreSQL) ' + this.rt.imageInfo.version + '\n'); } return { code: 0 }; },
    },
    servers: {
      postgres: postgresServer,
      'docker-entrypoint.sh': function (args, rt) { return args[0] === 'postgres' ? postgresServer(args.slice(1), rt) : null; },
    },
  });

  /* ---- mysql ---- */

  function mysqlServer(args, rt) {
    var env = rt.env;
    var ver = rt.imageInfo.version;
    function ts(ms) { return U.isoTime(ms).replace('T', ' ').replace('Z', '+00:00'); }
    function nts(ms) { return U.isoTime(ms).replace('Z', '.' + String(ms % 1000).padStart(3, '0') + '000Z'); }
    return {
      startLogs: function (rt2) {
        var t = rt2.now();
        var head = [
          ts(t) + ' [Note] [Entrypoint]: Entrypoint script for MySQL Server ' + ver + '-1.el9 started.',
          ts(t) + " [Note] [Entrypoint]: Switching to dedicated user 'mysql'",
          ts(t) + ' [Note] [Entrypoint]: Entrypoint script for MySQL Server ' + ver + '-1.el9 started.',
        ];
        var initialized = rt2.fs.stat('/var/lib/mysql/mysql') !== null;
        if (!initialized && !env.MYSQL_ROOT_PASSWORD && !env.MYSQL_ALLOW_EMPTY_PASSWORD && !env.MYSQL_RANDOM_ROOT_PASSWORD) {
          return { error: true, code: 1, afterMs: 200, lines: head.concat([
            ts(t) + ' [ERROR] [Entrypoint]: Database is uninitialized and password option is not specified',
            '    You need to specify one of the following as an environment variable:',
            '    - MYSQL_ROOT_PASSWORD',
            '    - MYSQL_ALLOW_EMPTY_PASSWORD',
            '    - MYSQL_RANDOM_ROOT_PASSWORD',
          ]) };
        }
        rt2.fs.mkdir('/var/lib/mysql/mysql', { parents: true });
        var lines = head;
        if (!initialized) {
          lines = lines.concat([
            ts(t) + ' [Note] [Entrypoint]: Initializing database files',
            nts(t + 10) + ' 0 [System] [MY-015017] [Server] MySQL Server Initialization - start.',
            nts(t + 3000) + ' 0 [System] [MY-015018] [Server] MySQL Server Initialization - end.',
            ts(t + 3000) + ' [Note] [Entrypoint]: Database files initialized',
            ts(t + 3500) + ' [Note] [Entrypoint]: MySQL init process done. Ready for start up.',
            '',
          ]);
        }
        return lines.concat([
          nts(t + 3600) + ' 0 [System] [MY-015015] [Server] MySQL Server - start.',
          nts(t + 3700) + ' 0 [System] [MY-010116] [Server] /usr/sbin/mysqld (mysqld ' + ver + ') starting as process 1',
          nts(t + 4500) + ' 0 [System] [MY-010931] [Server] /usr/sbin/mysqld: ready for connections. Version: \'' + ver + "'  socket: '/var/run/mysqld/mysqld.sock'  port: 3306  MySQL Community Server - GPL.",
        ]);
      },
      ports: [3306, 33060],
      readyAfterMs: 4500,
      memoryMi: 380,
      cpuMilli: 6,
      http: function () { return { reset: true }; },
      stopMs: 800,
      processes: function () { return [{ pid: 1, user: 'mysql', command: 'mysqld' }]; },
    };
  }

  register('mysql', {
    aliases: ['docker.io/library/mysql', 'library/mysql'],
    tags: ['8.4', '8.4.7', 'lts', '8', '9', 'latest', '8.0'],
    tagInfo: simpleTags(['8.4', '8.4.7', 'lts', '8', '9', 'latest', '8.0'], { '8.4': '8.4.7', lts: '8.4.7', '8': '8.4.7', '9': '9.5.0', latest: '9.5.0', '8.0': '8.0.44' }),
    sizeBytes: 797600000,
    user: { uid: 0, gid: 0, name: 'root' },
    shells: ['sh', 'bash'],
    shellFlavor: 'bash',
    tools: DEBIAN_TOOLS.filter(function (t) { return !/^(apt|apt-get|dpkg)$/.test(t); }).concat(['mysql', 'mysqladmin', 'mysqld', 'microdnf', 'gosu']),
    entrypoint: ['docker-entrypoint.sh'],
    cmd: ['mysqld'],
    ports: [3306, 33060],
    behavior: 'server',
    memoryMi: 380,
    env: function (info) { return { MYSQL_MAJOR: info.version.split('.').slice(0, 2).join('.'), MYSQL_VERSION: info.version + '-1.el9', MYSQL_SHELL_VERSION: info.version + '-1.el9', GOSU_VERSION: '1.17' }; },
    files: fsDirs(['/var/lib/mysql', '/var/run/mysqld']),
    bins: {
      mysqladmin: function (args) {
        if (args.indexOf('ping') >= 0) {
          if (this.rt.listening(3306)) { this.write('mysqld is alive\n'); return { code: 0 }; }
          this.writeErr("mysqladmin: connect to server at 'localhost' failed\nerror: 'Can't connect to local MySQL server through socket '/var/run/mysqld/mysqld.sock' (2)'\n");
          return { code: 1 };
        }
        return { code: 0 };
      },
    },
    servers: {
      mysqld: mysqlServer,
      'docker-entrypoint.sh': function (args, rt) { return args[0] === 'mysqld' ? mysqlServer(args.slice(1), rt) : null; },
    },
  });

  /* ---- httpd ---- */

  function apacheTime(ms) {
    var d = new Date(ms);
    return WEEKDAYS[d.getUTCDay()] + ' ' + MONTHS[d.getUTCMonth()] + ' ' + p2(d.getUTCDate()) + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds()) + '.' + String(ms % 1000).padStart(3, '0') + '123 ' + d.getUTCFullYear();
  }

  function httpdServer(args, rt) {
    var ver = rt.imageInfo.version;
    return {
      startLogs: function (rt2) {
        var w = "AH00558: httpd: Could not reliably determine the server's fully qualified domain name, using " + rt2.podIP + ". Set the 'ServerName' directive globally to suppress this message";
        return [w, w,
          '[' + apacheTime(rt2.now()) + '] [mpm_event:notice] [pid 1:tid 1] AH00489: Apache/' + ver + ' (Unix) configured -- resuming normal operations',
          '[' + apacheTime(rt2.now()) + "] [core:notice] [pid 1:tid 1] AH00094: Command line: 'httpd -D FOREGROUND'"];
      },
      ports: [80],
      readyAfterMs: 60,
      memoryMi: 8,
      cpuMilli: 1,
      cpuPerRequestMs: 0.5,
      http: function (req, rt2) {
        var res = serveStatic(rt2, '/usr/local/apache2/htdocs', req.path || '/', ['index.html'], ver, req);
        if (res.status === 404) res.body = '<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN">\n<html><head>\n<title>404 Not Found</title>\n</head><body>\n<h1>Not Found</h1>\n<p>The requested URL was not found on this server.</p>\n</body></html>\n';
        res.headers = Object.assign({ Date: httpDate(rt2.now()), Server: 'Apache/' + ver + ' (Unix)' }, res.headers);
        return res;
      },
      accessLog: function (req, res, rt2) { return req.clientIP + ' - - [' + clfTime(rt2.now()) + '] "' + req.method + ' ' + (req.path || '/') + ' HTTP/1.1" ' + res.status + ' ' + byteLen(res.body); },
      stopMs: 200,
      processes: function () { return [{ pid: 1, user: 'root', command: 'httpd -DFOREGROUND' }, { pid: 8, user: 'www-data', command: 'httpd -DFOREGROUND' }, { pid: 9, user: 'www-data', command: 'httpd -DFOREGROUND' }]; },
    };
  }

  register('httpd', {
    aliases: ['docker.io/library/httpd', 'library/httpd'],
    tags: ['2.4', '2.4.71', '2.4.65', 'latest', '2.4-alpine', 'alpine', '2'],
    tagInfo: function (tag) { return ['2.4', '2.4.71', '2.4.65', 'latest', '2.4-alpine', 'alpine', '2'].indexOf(tag) >= 0 ? { version: tag === '2.4.65' ? '2.4.65' : '2.4.71', variant: /alpine/.test(tag) ? 'alpine' : 'debian' } : null; },
    sizeBytes: 148200000,
    user: { uid: 0, gid: 0, name: 'root' },
    shellFlavor: 'dash',
    tools: DEBIAN_TOOLS.concat(['httpd', 'apachectl']),
    cmd: ['httpd-foreground'],
    workingDir: '/usr/local/apache2',
    ports: [80],
    behavior: 'server',
    memoryMi: 8,
    env: { HTTPD_PREFIX: '/usr/local/apache2', HTTPD_VERSION: '2.4.71', HTTPD_SHA256: 'f1a2...', HTTPD_PATCHES: '' },
    files: { '/usr/local/apache2/htdocs/index.html': '<html><body><h1>It works!</h1></body></html>\n', '/usr/local/apache2/conf/httpd.conf': 'ServerRoot "/usr/local/apache2"\nListen 80\n' },
    servers: { 'httpd-foreground': httpdServer, httpd: httpdServer },
  });

  /* ---- hashicorp/http-echo ---- */

  function parseFlags(args) {
    var flags = {};
    for (var i = 0; i < args.length; i++) {
      var m = /^--?([\w-]+)(?:=(.*))?$/.exec(args[i]);
      if (!m) continue;
      if (m[2] !== undefined) flags[m[1]] = m[2];
      else if (i + 1 < args.length && !/^-/.test(args[i + 1])) flags[m[1]] = args[++i];
      else flags[m[1]] = 'true';
    }
    return flags;
  }

  function httpEcho(args, rt) {
    var f = parseFlags(args);
    var text = f.text !== undefined ? f.text : rt.env.ECHO_TEXT;
    if (text === undefined || text === '') {
      return { startLogs: function () { return { error: true, code: 127, lines: ['Missing -text option!'] }; }, ports: [] };
    }
    var listen = f.listen || ':5678';
    var port = parseInt(listen.replace(/^.*:/, ''), 10) || 5678;
    var status = parseInt(f['status-code'], 10) || 200;
    return {
      startLogs: function (rt2) { return [logTime(rt2.now()) + ' [INFO] server is listening on ' + listen]; },
      ports: [port],
      readyAfterMs: 10,
      memoryMi: 3,
      cpuMilli: 0,
      cpuPerRequestMs: 0.1,
      http: function (req) {
        if (req.path === '/health') return { status: 200, headers: { 'Content-Type': 'application/json' }, body: '{"status":"ok"}\n' };
        return { status: status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-App-Name': 'http-echo', 'X-App-Version': '1.0.0' }, body: text + '\n' };
      },
      accessLog: function (req, res, rt2) {
        return logTime(rt2.now()) + ' ' + (req.host || rt2.hostname) + ':' + port + ' ' + req.clientIP + ':' + (40000 + (rt2.random() * 20000 | 0)) + ' "' + req.method + ' ' + (req.path || '/') + ' HTTP/1.1" ' + res.status + ' ' + byteLen(res.body) + ' "' + ua(req) + '" ' + (20 + (rt2.random() * 40 | 0)) + '.' + (rt2.random() * 900 | 0) + 'µs';
      },
      stopMs: 50,
      processes: function () { return [{ pid: 1, user: 'root', command: '/http-echo ' + args.join(' ') }]; },
    };
  }

  register('hashicorp/http-echo', {
    aliases: ['docker.io/hashicorp/http-echo'],
    tags: ['1.0', '1.0.0', 'latest', '0.2.3'],
    tagInfo: simpleTags(['1.0', '1.0.0', 'latest', '0.2.3'], { '1.0': '1.0.0', latest: '1.0.0' }),
    sizeBytes: 6780000,
    user: { uid: 0, gid: 0, name: 'root' },
    shells: [],
    tools: [],
    entrypoint: ['/http-echo'],
    cmd: [],
    ports: [5678],
    behavior: 'server',
    memoryMi: 3,
    servers: { 'http-echo': httpEcho },
  });

  /* ---- registry.k8s.io/hpa-example (php-apache) ---- */

  function phpApache(args, rt) {
    return {
      startLogs: function (rt2) {
        var w = "AH00558: apache2: Could not reliably determine the server's fully qualified domain name, using " + rt2.podIP + ". Set the 'ServerName' directive globally to suppress this message";
        return [w, w,
          '[' + apacheTime(rt2.now()).replace(/\.\d+ /, ' ') + '] [mpm_prefork:notice] [pid 1] AH00163: Apache/2.4.10 (Debian) PHP/5.6.14 configured -- resuming normal operations',
          '[' + apacheTime(rt2.now()).replace(/\.\d+ /, ' ') + "] [core:notice] [pid 1] AH00094: Command line: 'apache2 -D FOREGROUND'"];
      },
      ports: [80],
      readyAfterMs: 300,
      memoryMi: 9,
      cpuMilli: 1,
      cpuPerRequestMs: 30,
      http: function (req, rt2) {
        return { status: 200, headers: { Date: httpDate(rt2.now()), Server: 'Apache/2.4.10 (Debian)', 'X-Powered-By': 'PHP/5.6.14', 'Content-Type': 'text/html' }, body: 'OK!', ms: 30 };
      },
      accessLog: function (req, res, rt2) { return req.clientIP + ' - - [' + clfTime(rt2.now()) + '] "' + req.method + ' ' + (req.path || '/') + ' HTTP/1.1" 200 210 "-" "' + ua(req) + '"'; },
      stopMs: 300,
      processes: function () { return [{ pid: 1, user: 'root', command: 'apache2 -DFOREGROUND' }, { pid: 15, user: 'www-data', command: 'apache2 -DFOREGROUND' }]; },
    };
  }

  register('registry.k8s.io/hpa-example', {
    aliases: ['k8s.gcr.io/hpa-example', 'gcr.io/google_containers/hpa-example'],
    tags: ['latest'],
    sizeBytes: 481200000,
    user: { uid: 0, gid: 0, name: 'root' },
    shellFlavor: 'dash',
    tools: DEBIAN_TOOLS.concat(['apache2', 'php', 'curl']),
    entrypoint: [],
    cmd: ['apache2-foreground'],
    ports: [80],
    behavior: 'server',
    memoryMi: 9,
    files: { '/var/www/html/index.php': '<?php\n  $x = 0.0001;\n  for ($i = 0; $i <= 1000000; $i++) {\n    $x += sqrt($x);\n  }\n  echo "OK!";\n?>\n' },
    servers: { 'apache2-foreground': phpApache, apache2: phpApache },
  });

  /* ---- hello-app ---- */

  function helloApp(args, rt) {
    var port = parseInt(rt.env.PORT, 10) || 8080;
    var version = rt.imageInfo.version;
    return {
      startLogs: function (rt2) { return [logTime(rt2.now()) + ' Server listening on port ' + port]; },
      ports: [port],
      readyAfterMs: 20,
      memoryMi: 2,
      cpuMilli: 0,
      cpuPerRequestMs: 0.1,
      http: function (req, rt2) {
        rt2.log(logTime(rt2.now()) + ' Serving request: ' + (req.path || '/'), 'stdout');
        return { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Hello, world!\nVersion: ' + version + '\nHostname: ' + rt2.hostname + '\n' };
      },
      stopMs: 50,
      processes: function () { return [{ pid: 1, user: 'root', command: './hello-app' }]; },
    };
  }

  register('gcr.io/google-samples/hello-app', {
    aliases: ['us-docker.pkg.dev/google-samples/containers/gke/hello-app'],
    tags: ['1.0', '2.0'],
    tagInfo: simpleTags(['1.0', '2.0'], { '1.0': '1.0.0', '2.0': '2.0.0' }),
    sizeBytes: 10240000,
    user: { uid: 0, gid: 0, name: 'root' },
    shells: ['sh'],
    shellFlavor: 'ash',
    tools: BUSYBOX_TOOLS,
    cmd: ['./hello-app'],
    workingDir: '/',
    ports: [8080],
    behavior: 'server',
    memoryMi: 2,
    servers: { 'hello-app': helloApp },
  });

  /* ---- podinfo ---- */

  function podinfo(args, rt) {
    var f = parseFlags(args);
    var port = parseInt(f.port || rt.env.PODINFO_PORT, 10) || 9898;
    var metricsPort = parseInt(f['port-metrics'], 10) || 9797;
    var version = rt.imageInfo.version;
    var revision = U.hexDigest('podinfo' + version, 40);
    var st = rt.runtimeState;
    st.ready = st.ready === undefined ? true : st.ready;
    st.healthy = st.healthy === undefined ? true : st.healthy;
    var counters = st.counters = st.counters || {};
    function json(obj) { return JSON.stringify(obj, null, 2); }
    function jlog(rt2, msg, extra) {
      return JSON.stringify(Object.assign({ level: 'info', ts: U.isoTimeNano(rt2.now()).replace(/(\.\d{3})\d+Z$/, '$1Z'), caller: 'podinfo/main.go:153', msg: msg }, extra || {}));
    }
    return {
      startLogs: function (rt2) {
        return [
          jlog(rt2, 'Starting podinfo', { version: version, revision: revision, port: String(port) }),
          JSON.stringify({ level: 'info', ts: U.isoTimeNano(rt2.now() + 2).replace(/(\.\d{3})\d+Z$/, '$1Z'), caller: 'http/server.go:236', msg: 'Starting HTTP Server.', addr: ':' + port }),
        ];
      },
      ports: [port, metricsPort, 9999],
      readyAfterMs: 60,
      memoryMi: 12,
      cpuMilli: 1,
      cpuPerRequestMs: 0.4,
      http: function (req, rt2) {
        var path = (req.path || '/').replace(/[?#].*$/, '');
        var key = path + ' ' + req.method;
        counters[key] = (counters[key] || 0) + 1;
        var JSONH = { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' };
        if (path === '/healthz' || path === '/livez') return st.healthy ? { status: 200, headers: JSONH, body: json({ status: 'OK' }) + '\n' } : { status: 503, headers: JSONH, body: '' };
        if (path === '/readyz') return st.ready ? { status: 200, headers: JSONH, body: json({ status: 'OK' }) + '\n' } : { status: 503, headers: JSONH, body: '' };
        if (path === '/readyz/disable' && req.method === 'POST') { st.ready = false; return { status: 202, headers: {}, body: '' }; }
        if (path === '/readyz/enable' && req.method === 'POST') { st.ready = true; return { status: 202, headers: {}, body: '' }; }
        if (path === '/healthz/disable' || path === '/panic') { st.healthy = false; if (path === '/panic') { rt2.log(jlog(rt2, 'Panic command received'), 'stderr'); rt2.exit(255); } return { status: 202, headers: {}, body: '' }; }
        if (path === '/version') return { status: 200, headers: JSONH, body: json({ commit: revision, version: version }) + '\n' };
        if (path === '/env') return { status: 200, headers: JSONH, body: json(Object.keys(rt2.env).map(function (k) { return k + '=' + rt2.env[k]; })) + '\n' };
        if (path === '/headers') return { status: 200, headers: JSONH, body: json(req.headers || {}) + '\n' };
        var sm = /^\/status\/(\d{3})$/.exec(path);
        if (sm) return { status: parseInt(sm[1], 10), headers: JSONH, body: json({ status: parseInt(sm[1], 10) }) + '\n' };
        var dm = /^\/delay\/(\d+)$/.exec(path);
        if (dm) return { status: 200, headers: JSONH, body: json({ delay: parseInt(dm[1], 10) }) + '\n', ms: parseInt(dm[1], 10) * 1000 };
        if (path === '/metrics') {
          var lines = ['# HELP http_requests_total The total number of HTTP requests.', '# TYPE http_requests_total counter'];
          Object.keys(counters).sort().forEach(function (k) {
            var parts = k.split(' ');
            lines.push('http_requests_total{method="' + parts[1] + '",path="' + (parts[0].replace(/^\//, '') || 'root') + '",status="200"} ' + counters[k]);
          });
          lines.push('# HELP process_cpu_seconds_total Total user and system CPU time spent in seconds.', '# TYPE process_cpu_seconds_total counter', 'process_cpu_seconds_total 0.42');
          return { status: 200, headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }, body: lines.join('\n') + '\n' };
        }
        if (path === '/' || path === '/api/info') {
          var browser = /Mozilla/.test(ua(req));
          var info = {
            hostname: rt2.hostname, version: version, revision: revision, color: rt2.env.PODINFO_UI_COLOR || '#34577c',
            logo: 'https://raw.githubusercontent.com/stefanprodan/podinfo/gh-pages/cuddle_clap.gif',
            message: rt2.env.PODINFO_UI_MESSAGE || f['ui-message'] || 'greetings from podinfo v' + version,
            goos: 'linux', goarch: 'amd64', runtime: KS.versions.go, num_goroutine: '8', num_cpu: '4',
          };
          if (browser) return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: '<!DOCTYPE html>\n<html>\n<head><title>podinfo</title></head>\n<body><h1>' + info.message + '</h1><p>' + info.hostname + '</p></body>\n</html>\n' };
          return { status: 200, headers: JSONH, body: json(info) + '\n' };
        }
        return { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: '404 page not found\n' };
      },
      stopMs: 100,
      onStop: function (rt2) { rt2.log(JSON.stringify({ level: 'info', ts: U.isoTimeNano(rt2.now()).replace(/(\.\d{3})\d+Z$/, '$1Z'), caller: 'http/server.go:278', msg: 'Shutting down HTTP/HTTPS server', timeout: '5s' }), 'stdout'); },
      processes: function () { return [{ pid: 1, user: 'app', command: './podinfo --port=' + port + ' --port-metrics=' + metricsPort + ' --grpc-port=9999 --grpc-service-name=podinfo --level=info --random-delay=false --random-error=false' }]; },
    };
  }

  register('ghcr.io/stefanprodan/podinfo', {
    aliases: ['stefanprodan/podinfo', 'docker.io/stefanprodan/podinfo'],
    tags: ['6.15.0', '6.9.2', '6.9.1', '6.9.0', '6.8.0', '6.7.1', 'latest'],
    tagInfo: simpleTags(['6.15.0', '6.9.2', '6.9.1', '6.9.0', '6.8.0', '6.7.1', 'latest'], { latest: '6.15.0' }),
    sizeBytes: 26300000,
    user: { uid: 100, gid: 101, name: 'app' },
    shells: ['sh'],
    shellFlavor: 'ash',
    tools: BUSYBOX_TOOLS.concat(['curl', 'podcli']),
    cmd: ['./podinfo'],
    workingDir: '/home/app',
    ports: [9898],
    behavior: 'server',
    memoryMi: 12,
    servers: { podinfo: podinfo },
  });

  /* ---- python ---- */

  function pythonServer(args, rt) {
    var mi = args.indexOf('-m');
    if (mi < 0 || args[mi + 1] !== 'http.server') return null;
    var port = parseInt(args[mi + 2], 10) || 8000;
    var dirIdx = args.indexOf('--directory');
    var dir = dirIdx >= 0 ? args[dirIdx + 1] : (rt.workingDir || '/');
    return {
      startLogs: function () { return ['Serving HTTP on 0.0.0.0 port ' + port + ' (http://0.0.0.0:' + port + '/) ...']; },
      ports: [port],
      readyAfterMs: 150,
      memoryMi: 11,
      cpuMilli: 0,
      cpuPerRequestMs: 1,
      http: function (req, rt2) {
        var p = decodeURIComponent((req.path || '/').replace(/[?#].*$/, ''));
        var full = (dir.replace(/\/$/, '') + p).replace(/\/+/g, '/') || '/';
        var stt = rt2.fs.stat(full);
        if (stt && stt.type === 'dir') {
          var idx = rt2.fs.read(full.replace(/\/$/, '') + '/index.html');
          if (idx !== null) return { status: 200, headers: { 'Content-type': 'text/html', Server: 'SimpleHTTP/0.6 Python/' + rt2.imageInfo.version }, body: idx };
          var names = (rt2.fs.list(full) || []).sort();
          var body = '<!DOCTYPE HTML>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Directory listing for ' + p + '</title>\n</head>\n<body>\n<h1>Directory listing for ' + p + '</h1>\n<hr>\n<ul>\n' +
            names.map(function (n) { var s2 = rt2.fs.stat(full.replace(/\/$/, '') + '/' + n); var d = s2 && s2.type === 'dir' ? '/' : ''; return '<li><a href="' + n + d + '">' + n + d + '</a></li>\n'; }).join('') + '</ul>\n<hr>\n</body>\n</html>\n';
          return { status: 200, headers: { 'Content-type': 'text/html; charset=utf-8', Server: 'SimpleHTTP/0.6 Python/' + rt2.imageInfo.version }, body: body };
        }
        var c = rt2.fs.read(full);
        if (c === null) return { status: 404, headers: { 'Content-Type': 'text/html;charset=utf-8' }, body: '<!DOCTYPE HTML>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <title>Error response</title>\n    </head>\n    <body>\n        <h1>Error response</h1>\n        <p>Error code: 404</p>\n        <p>Message: File not found.</p>\n    </body>\n</html>\n' };
        return { status: 200, headers: { 'Content-type': 'text/plain', Server: 'SimpleHTTP/0.6 Python/' + rt2.imageInfo.version }, body: c };
      },
      accessLog: function (req, res, rt2) {
        var d = new Date(rt2.now());
        return req.clientIP + ' - - [' + p2(d.getUTCDate()) + '/' + MONTHS[d.getUTCMonth()] + '/' + d.getUTCFullYear() + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds()) + '] "' + req.method + ' ' + (req.path || '/') + ' HTTP/1.1" ' + res.status + ' -';
      },
      accessLogStream: 'stderr',
      stopMs: 50,
      processes: function () { return [{ pid: 1, user: 'root', command: 'python ' + args.join(' ') }]; },
    };
  }

  function pythonRun(args, rt) {
    if (args.indexOf('--version') >= 0 || args.indexOf('-V') >= 0) return exitProgram(0, ['Python ' + rt.imageInfo.version]);
    var ci = args.indexOf('-c');
    if (ci >= 0) {
      var code = args[ci + 1] || '';
      var out = [];
      var sleepMs = 0;
      var re = /print\(\s*(?:f?["']([^"']*)["']|(\d+(?:\.\d+)?))\s*\)/g;
      var m;
      while ((m = re.exec(code)) !== null) out.push(m[1] !== undefined ? m[1] : m[2]);
      var sl = /time\.sleep\(\s*(\d+(?:\.\d+)?)\s*\)/.exec(code);
      if (sl) sleepMs = parseFloat(sl[1]) * 1000;
      if (/while\s+True/.test(code)) return { kind: 'script-like', __forever: true, prog: makeServer({ startLogs: out, ports: [], memoryMi: 9 }) }.prog;
      var bytearr = /bytearray\(\s*(\d+)\s*\*\s*1024\s*\*\s*1024\s*\)/.exec(code) || /' *\* *\(?(\d+) *\* *1024 *\* *1024/.exec(code);
      if (bytearr) {
        var mb = parseInt(bytearr[1], 10);
        var prog = makeServer({ startLogs: out, ports: [], memoryMi: 9 + mb });
        return prog;
      }
      return exitProgram(0, out, sleepMs || 40);
    }
    var script = args.filter(function (a) { return a[0] !== '-'; })[0];
    if (script) {
      var path = script[0] === '/' ? script : (rt.workingDir || '/') + '/' + script;
      if (rt.fs.read(path) === null) return exitProgram(2, [{ text: "python3: can't open file '" + path + "': [Errno 2] No such file or directory", stream: 'stderr' }]);
      return makeServer({ startLogs: [], ports: [], memoryMi: 14 });
    }
    return exitProgram(0, []);
  }

  register('python', {
    aliases: ['docker.io/library/python', 'library/python'],
    tags: ['3.12-slim', '3.13-slim', '3.12', '3.13', 'latest', 'slim', '3.12-alpine', '3.13-alpine', '3.14-slim', '3.14', '3.15', '3.15-slim'],
    tagInfo: function (tag) {
      var v = { '3.12': '3.12.12', '3.13': '3.13.18', '3.14': '3.14.10', '3.15': '3.15.2', latest: '3.15.2', slim: '3.15.2' };
      var m = /^(3\.1[2345]|latest|slim)(?:-(slim|alpine))?$/.exec(tag);
      if (!m || !v[m[1]]) return null;
      return { version: v[m[1]], variant: m[2] || (m[1] === 'slim' ? 'slim' : 'debian') };
    },
    sizeBytes: function (info) { return info.variant === 'slim' ? 124700000 : info.variant === 'alpine' ? 49900000 : 1019000000; },
    user: { uid: 0, gid: 0, name: 'root' },
    shellFlavor: 'dash',
    tools: DEBIAN_TOOLS.concat(['python', 'python3', 'pip', 'pip3']),
    cmd: ['python3'],
    behavior: 'exit',
    memoryMi: 9,
    env: function (info) { return { PYTHON_VERSION: info.version, LANG: 'C.UTF-8', GPG_KEY: '7169605F62C751356D054A26A821E680E5FA6305', PYTHON_SHA256: U.hexDigest('py' + info.version, 64) }; },
    program: function (argv, rt) {
      var base = argv[0].replace(/^.*\//, '');
      if (!/^python3?(\.\d+)?$/.test(base)) return null;
      return pythonServer(argv.slice(1), rt) ? makeServer(pythonServer(argv.slice(1), rt)) : pythonRun(argv.slice(1), rt);
    },
  });

  /* ---- perl (the classic pi Job) ---- */

  function piDigits(n) {
    var guard = 10n;
    var unity = 10n ** (BigInt(n) + guard);
    function arctanInv(x) {
      var X = BigInt(x);
      var x2 = X * X;
      var term = unity / X;
      var sum = term;
      var k = 1n;
      var sign = -1n;
      while (term !== 0n) {
        term = term / x2;
        sum += sign * (term / (2n * k + 1n));
        sign = -sign;
        k++;
      }
      return sum;
    }
    var pi = 4n * (4n * arctanInv(5) - arctanInv(239));
    var s = (pi / 10n ** guard).toString();
    return s[0] + '.' + s.slice(1, n);
  }

  register('perl', {
    aliases: ['docker.io/library/perl', 'library/perl'],
    tags: ['5.40', '5.40-slim', '5.42', '5.42-slim', 'latest', 'slim', '5.34.0'],
    tagInfo: simpleTags(['5.40', '5.40-slim', '5.42', '5.42-slim', 'latest', 'slim', '5.34.0'], { '5.40': '5.40.3', '5.40-slim': '5.40.3', '5.42': '5.42.0', '5.42-slim': '5.42.0', latest: '5.42.0', slim: '5.42.0' }),
    sizeBytes: function (info, tag) { return /slim/.test(tag) ? 98700000 : 890500000; },
    user: { uid: 0, gid: 0, name: 'root' },
    shellFlavor: 'dash',
    tools: DEBIAN_TOOLS.concat(['perl', 'cpanm']),
    cmd: ['perl5.40.3', '-de0'],
    behavior: 'exit',
    memoryMi: 6,
    program: function (argv) {
      if (!/^perl/.test(argv[0].replace(/^.*\//, ''))) return null;
      var text = argv.slice(1).join(' ');
      var m = /bpi\((\d+)\)/.exec(text);
      if (m) {
        var digits = Math.min(parseInt(m[1], 10), 20000);
        var ms = 2500 + digits * 3;
        return exitProgram(0, [piDigits(digits)], ms);
      }
      var p = /print\s+["']([^"']*)["']/.exec(text);
      return exitProgram(0, p ? [p[1].replace(/\\n$/, '')] : [], 100);
    },
  });

  /* ---- stress images from the Kubernetes docs ---- */

  register('polinux/stress', {
    aliases: ['docker.io/polinux/stress'],
    tags: ['latest', '1.0.4'],
    sizeBytes: 9740000,
    user: { uid: 0, gid: 0, name: 'root' },
    shells: ['sh'],
    shellFlavor: 'ash',
    tools: BUSYBOX_TOOLS.concat(['stress']),
    cmd: ['stress', '--help'],
    behavior: 'exit',
    memoryMi: 1,
  });

  register('vish/stress', {
    aliases: ['docker.io/vish/stress'],
    tags: ['latest'],
    sizeBytes: 2860000,
    user: { uid: 0, gid: 0, name: 'root' },
    shells: [],
    tools: [],
    entrypoint: ['/stress', '-logtostderr'],
    behavior: 'server',
    memoryMi: 1,
    program: function (argv) {
      var f = parseFlags(argv.slice(1));
      var cpus = parseFloat(f.cpus) || 0;
      var mem = f['mem-total'] ? U.parseQuantity(f['mem-total']) : 0;
      var prog = makeServer({ startLogs: function (rt) { return ['I' + formatDate(rt.now(), '%m%d %T') + '.000000       1 main.go:26] Allocating "' + (f['mem-total'] || '0') + '" memory, in "' + (f['mem-alloc-size'] || '4Ki') + '" chunks, with a ' + (f['mem-alloc-sleep'] || '1ms') + ' sleep between allocations', 'I' + formatDate(rt.now(), '%m%d %T') + '.000000       1 main.go:39] Spawning a thread to consume CPU']; }, ports: [], memoryMi: 1 + mem / 1048576 });
      prog.cpuMilli = cpus * 1000;
      return prog;
    },
  });

  /* ---- agnhost (Kubernetes e2e test image used by the docs) ---- */

  function agnhost(argv, rt) {
    var sub = argv[1] || '';
    var f = parseFlags(argv.slice(2));
    if (sub === 'liveness') {
      return makeServer({
        startLogs: [],
        ports: [8080],
        memoryMi: 4,
        http: function (req, rt2, prog) {
          var secs = (rt2.now() - prog.startedAt) / 1000;
          if (req.path === '/healthz' || req.path === '/started') {
            if (secs > 10) return { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'error: ' + secs.toFixed(6) };
            return { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'ok' };
          }
          return { status: 307, headers: { Location: 'http://kubernetes.io/' }, body: '' };
        },
      });
    }
    if (sub === 'netexec') {
      var port = parseInt(f['http-port'], 10) || 8080;
      return makeServer({
        startLogs: function (rt2) { return ['I' + formatDate(rt2.now(), '%m%d %T') + '.000000       1 log.go:245] Started HTTP server on port ' + port, 'I' + formatDate(rt2.now(), '%m%d %T') + '.000000       1 log.go:245] Started UDP server on port  ' + (f['udp-port'] || 8081)]; },
        ports: [port],
        memoryMi: 6,
        http: function (req, rt2) {
          var path = (req.path || '/').replace(/\?.*$/, '');
          var q = /[?&]msg=([^&]*)/.exec(req.path || '');
          if (path === '/hostname') return { status: 200, headers: {}, body: rt2.hostname };
          if (path === '/clientip') return { status: 200, headers: {}, body: req.clientIP + ':' + (40000 + (rt2.random() * 20000 | 0)) };
          if (path === '/echo') return { status: 200, headers: {}, body: q ? decodeURIComponent(q[1]) : '' };
          if (path === '/healthz') return { status: 200, headers: {}, body: '' };
          return { status: 200, headers: {}, body: 'NOW: ' + U.isoTime(rt2.now()) };
        },
      });
    }
    if (sub === 'serve-hostname') {
      return makeServer({ startLogs: [], ports: [9376], memoryMi: 3, http: function (req, rt2) { return { status: 200, headers: {}, body: rt2.hostname }; } });
    }
    if (sub === 'pause' || sub === '') return makeServer({ startLogs: sub === 'pause' ? ['Paused'] : [], ports: [], memoryMi: 1 });
    return null;
  }

  register('registry.k8s.io/e2e-test-images/agnhost', {
    aliases: ['k8s.gcr.io/e2e-test-images/agnhost'],
    tags: ['2.39', '2.40', '2.43', '2.47', '2.52', '2.53', '2.55'],
    sizeBytes: 51200000,
    user: { uid: 0, gid: 0, name: 'root' },
    shells: ['sh'],
    shellFlavor: 'ash',
    tools: BUSYBOX_TOOLS.concat(['curl', 'agnhost']),
    entrypoint: ['/agnhost'],
    cmd: [],
    behavior: 'server',
    memoryMi: 4,
    program: function (argv, rt) { return /agnhost$/.test(argv[0]) ? agnhost(argv, rt) : null; },
  });

  register('fluent/fluent-bit', {
    aliases: ['docker.io/fluent/fluent-bit', 'cr.fluentbit.io/fluent/fluent-bit'],
    tags: ['3.1', '3.1-alpine', '3.2', '4.0', '4.1', '5.1', '5.1.5', 'latest', '3.1.10'],
    tagInfo: simpleTags(['3.1', '3.1-alpine', '3.2', '4.0', '4.1', '5.1', '5.1.5', 'latest', '3.1.10'], { '3.1': '3.1.10', '3.1-alpine': '3.1.10', '3.2': '3.2.10', '4.0': '4.0.13', '4.1': '4.1.1', '5.1': '5.1.5', latest: '5.1.5' }),
    sizeBytes: 98300000,
    user: { uid: 0, gid: 0, name: 'root' },
    shells: [],
    tools: [],
    entrypoint: ['/fluent-bit/bin/fluent-bit'],
    cmd: ['-c', '/fluent-bit/etc/fluent-bit.conf'],
    behavior: 'server',
    memoryMi: 9,
    program: function (argv, rt) {
      if (!/fluent-bit$/.test(argv[0])) return null;
      var v = rt.imageInfo.version;
      return makeServer({
        startLogs: function (rt2) {
          var t = '[' + formatDate(rt2.now(), '%Y/%m/%d %T') + '] ';
          return ['Fluent Bit v' + v, '* Copyright (C) 2015-2024 The Fluent Bit Authors', '* Fluent Bit is a CNCF sub-project under the umbrella of Fluentd', '* https://fluentbit.io', '',
            '______ _                  _    ______ _ _           _____  __  ', '', t + '[ info] [fluent bit] version=' + v + ', commit=, pid=1', t + '[ info] [storage] ver=1.5.2, type=memory, sync=normal, checksum=off, max_chunks_up=128',
            t + '[ info] [simd    ] disabled', t + '[ info] [cmetrics] version=0.9.1', t + '[ info] [input:cpu:cpu.0] initializing', t + '[ info] [output:stdout:stdout.0] worker #0 started', t + '[ info] [sp] stream processor started'];
        },
        ports: [2020],
        memoryMi: 9,
        cpuMilli: 2,
        http: function () { return { status: 200, headers: { 'Content-Type': 'application/json' }, body: '{"fluent-bit":{"version":"' + v + '","edition":"Community","flags":["FLB_HAVE_IN_STORAGE_BACKLOG"]}}' }; },
      });
    },
  });

  // Bitnami moved its versioned tags to bitnamilegacy; the old tags stay pullable here.
  register('bitnami/kubectl', {
    aliases: ['docker.io/bitnami/kubectl', 'docker.io/bitnamilegacy/kubectl', 'bitnamilegacy/kubectl'],
    tags: ['latest', '1.37', '1.37.3', '1.36', '1.36.1', '1.35', '1.34'],
    tagInfo: simpleTags(['latest', '1.37', '1.37.3', '1.36', '1.36.1', '1.35', '1.34'], { latest: '1.37.3', '1.37': '1.37.3', '1.36': '1.36.1', '1.35': '1.35.4', '1.34': '1.34.6' }),
    sizeBytes: 87200000,
    user: { uid: 1001, gid: 0, name: '1001', group: 'root' },
    shells: ['sh', 'bash'],
    shellFlavor: 'bash',
    tools: DEBIAN_TOOLS.concat(['kubectl']),
    entrypoint: ['kubectl'],
    cmd: ['--help'],
    behavior: 'exit',
    memoryMi: 20,
  });

  // registry.k8s.io/kubectl: the official kubectl image. The entrypoint is kubectl and there is no shell, so `sh -c` fails as in the real image.
  (function () {
    var tags = ['v1.37.3', 'v1.37.2', 'v1.37.1', 'v1.37.0', 'v1.36.7', 'v1.35.11'];
    register('registry.k8s.io/kubectl', {
      aliases: ['k8s.gcr.io/kubectl'],
      tags: tags,
      tagInfo: simpleTags(tags, null),
      sizeBytes: 47600000,
      user: { uid: 0, gid: 0, name: 'root' },
      shells: [],
      tools: ['kubectl'],
      entrypoint: ['kubectl'],
      cmd: [],
      behavior: 'exit',
      memoryMi: 20,
    });
  })();

  /* ---- system images ---- */

  function systemServer(name, ports, memoryMi, cpuMilli, logs) {
    return function () {
      return makeServer({
        startLogs: logs || [],
        ports: ports,
        readyAfterMs: 50,
        memoryMi: memoryMi,
        cpuMilli: cpuMilli,
        http: function (req) {
          if (/healthz|livez|readyz|health|ready/.test(req.path || '')) return { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'ok' };
          if (/metrics/.test(req.path || '')) return { status: 200, headers: { 'Content-Type': 'text/plain; version=0.0.4' }, body: '# HELP up\nup 1\n' };
          return { status: 404, headers: {}, body: '404 page not found\n' };
        },
        processes: [{ pid: 1, user: 'root', command: name }],
      });
    };
  }

  function sysImage(repo, tag, size, name, ports, mem, cpu, logs, extra) {
    var def = Object.assign({
      tags: [tag], sizeBytes: size, user: { uid: 0, gid: 0, name: 'root' }, shells: [], tools: [], entrypoint: [name], behavior: 'server', memoryMi: mem,
      program: function (argv, rt) { return systemServer(argv.join(' '), ports, mem, cpu, typeof logs === 'function' ? logs(rt) : logs)(); },
    }, extra || {});
    register(repo, def);
  }

  var V = KS.versions;
  sysImage('registry.k8s.io/kube-apiserver', V.kubernetes, 89400000, 'kube-apiserver', [8443], 245, 38);
  sysImage('registry.k8s.io/kube-controller-manager', V.kubernetes, 82500000, 'kube-controller-manager', [10257], 48, 14);
  sysImage('registry.k8s.io/kube-scheduler', V.kubernetes, 63100000, 'kube-scheduler', [10259], 21, 3);
  sysImage('registry.k8s.io/kube-proxy', V.kubernetes, 92300000, 'kube-proxy', [10249, 10256], 16, 1);
  sysImage('registry.k8s.io/etcd', V.etcd, 195900000, 'etcd', [2379, 2381], 38, 19);
  sysImage('registry.k8s.io/coredns/coredns', V.coredns, 75500000, 'coredns', [53, 8080, 8181, 9153], 14, 3, function () {
    return ['maxprocs: Leaving GOMAXPROCS=4: CPU quota undefined', '.:53',
      '[INFO] plugin/reload: Running configuration SHA512 = 591cf328cccc12bc490481273e738df59329c62c0b729d94e8b61db9961c2fa5f046dd37f1cf888b953814040d180f52594972691cd6ff41be96639138a43908',
      'CoreDNS-' + V.coredns.replace(/^v/, ''), 'linux/amd64, go1.26.5, 1d4d7a3'];
  });
  sysImage('registry.k8s.io/pause', V.pause, 736000, '/pause', [], 0.2, 0, [], { aliases: ['k8s.gcr.io/pause'], tags: [V.pause, '3.10.1', '3.10', '3.9', 'latest'] });
  sysImage('gcr.io/k8s-minikube/storage-provisioner', 'v5', 31470000, '/storage-provisioner', [], 9, 1);
  sysImage('registry.k8s.io/metrics-server/metrics-server', V.metricsServer, 72300000, '/metrics-server', [10250, 4443], 18, 3, function () {
    return ['I' + '1122 10:00:00.000000       1 serving.go:380] Generated self-signed cert (/tmp/apiserver.crt, /tmp/apiserver.key)',
      'I1122 10:00:00.500000       1 handler.go:288] Adding GroupVersion metrics.k8s.io v1beta1 to ResourceManager',
      'I1122 10:00:01.000000       1 secure_serving.go:213] Serving securely on [::]:4443'];
  }, { tags: [V.metricsServer, 'v0.8.0', 'v0.7.2'] });
  // minikube v1.39 default CNI for containerd on the docker driver (pkg/minikube/bootstrapper/images: kindnetd:v20260820-69b56db7).
  sysImage('docker.io/kindest/kindnetd', 'v20260820-69b56db7', 44500000, '/bin/kindnetd', [], 12, 3, function () {
    return ['I1122 10:00:00.000000       1 main.go:109] connected to apiserver: https://10.96.0.1:443', 'I1122 10:00:00.100000       1 main.go:139] hostIP = 192.168.49.2', 'podIP = 192.168.49.2', 'I1122 10:00:00.300000       1 main.go:148] setting mtu 1500 for CNI', 'I1122 10:00:00.500000       1 main.go:178] kindnetd IP family: "ipv4"', 'I1122 10:00:00.600000       1 main.go:182] noMask IPv4 subnets: [10.244.0.0/16]'];
  }, { aliases: ['kindest/kindnetd'] });
  // Calico (minikube start --cni=calico): the readiness/liveness probes exec calico-node and check-status.
  function calicoLog(rt, pid, lines) {
    var t = rt && rt.now ? rt.now() : 0;
    return lines.map(function (l, i) { return new Date(t + i * 7).toISOString().replace('T', ' ').slice(0, 23) + ' [INFO][' + pid + '] ' + l; });
  }
  var calicoOk = function () { return { code: 0 }; };
  sysImage('calico/node', V.calico, 404200000, 'start_runit', [9099], 112, 26, function (rt) {
    var node = (rt && rt.pod && rt.pod.spec.nodeName) || 'minikube', ip = (rt && rt.podIP) || '192.168.49.2';
    return calicoLog(rt, 9, ['startup/startup.go 431: Early log level set to info', 'startup/utils.go 126: Using NODENAME environment for node name ' + node,
      'startup/utils.go 138: Determined node name: ' + node, 'startup/startup.go 95: Starting node ' + node + ' with version ' + V.calico,
      'startup/startup.go 449: Checking datastore connection', 'startup/startup.go 473: Datastore connection verified', 'startup/startup.go 105: Datastore is ready',
      'startup/autodetection_methods.go 103: Using autodetected IPv4 address on interface eth0: ' + ip + '/24',
      'startup/startup.go 722: No AS number configured on node resource, using global value', 'startup/startup.go 222: Using node name: ' + node])
      .concat(['Calico node started successfully', 'bird: Started']);
  }, { aliases: ['docker.io/calico/node'], bins: { 'calico-node': calicoOk } });
  sysImage('calico/kube-controllers', V.calico, 79600000, '/usr/bin/kube-controllers', [9094], 17, 2, function (rt) {
    return calicoLog(rt, 1, ['main.go 107: Loaded configuration from environment', 'main.go 131: Ensuring Calico datastore is initialized',
      'main.go 157: Calico datastore is initialized', 'main.go 194: Getting initial config snapshot from datastore', 'main.go 197: Got initial config snapshot',
      'main.go 220: Starting Prometheus metrics server on port 9094', 'controller.go 189: Starting Node controller', 'controller.go 199: Node controller is now running']);
  }, { aliases: ['docker.io/calico/kube-controllers'], user: { uid: 999, gid: 0, name: '999' }, bins: { 'check-status': calicoOk } });
  sysImage('calico/cni', V.calico, 211300000, '/opt/cni/bin/install', [], 4, 1, [], { aliases: ['docker.io/calico/cni'] });

  /* =====================================================================
   * Public API
   * ===================================================================== */

  KS.images = {
    register: register,
    resolve: resolve,
    parseRef: parseRef,
    get: function (repo) { return catalog[repo] || (aliasMap[repo] ? catalog[aliasMap[repo]] : undefined); },
    list: function () { return Object.keys(catalog).sort(); },
    // addTags('nginx', ['1.27.6']) or addTags('nginx', { '1.27.6': '1.27' }) (value = version or an existing tag)
    addTags: function (repo, tags, version) {
      var def = catalog[repo] || (aliasMap[repo] ? catalog[aliasMap[repo]] : null);
      if (!def) return false;
      var map = {};
      if (typeof tags === 'string') map[tags] = version || tags;
      else if (Array.isArray(tags)) tags.forEach(function (t) { map[t] = version || t; });
      else Object.keys(tags || {}).forEach(function (t) { map[t] = tags[t]; });
      def.extraTags = Object.assign({}, def.extraTags || {}, map);
      def.tags = (def.tags || []).slice();
      Object.keys(map).forEach(function (t) { if (def.tags.indexOf(t) < 0) def.tags.push(t); });
      return true;
    },
    effectiveArgv: effectiveArgv,
    createProgram: createProgram,
    makeServer: makeServer,
    exitProgram: exitProgram,
    baseFiles: baseFiles,
    family: imageFamily,
    hasCommand: hasCommand,
    files: function (resolved) {
      var def = resolved.def;
      return typeof def.files === 'function' ? def.files(resolved.info) : (def.files || {});
    },
    env: function (resolved) {
      var def = resolved.def;
      var env = typeof def.env === 'function' ? def.env(resolved.info) : (def.env || {});
      return Object.assign({ PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' }, env);
    },
    shells: function (resolved) {
      var def = resolved.def;
      var s = typeof def.shells === 'function' ? def.shells() : def.shells;
      if (s) return s;
      if (def.shellFlavor === 'dash') return ['sh', 'bash', 'dash'];
      if (def.shellFlavor === 'ash') return ['sh', 'ash'];
      if (def.shellFlavor === 'bash') return ['sh', 'bash'];
      return [];
    },
    shell: { parse: parseScript, Interp: Interp, formatDate: formatDate },
    util: { logTime: logTime, clfTime: clfTime, httpDate: httpDate, statusText: statusText, piDigits: piDigits },
  };

  // Normalise `shells` so createProgram can test membership without calling functions.
  Object.keys(catalog).forEach(function (repo) {
    var def = catalog[repo];
    if (typeof def.shells === 'function') def.shells = def.shells();
    if (!def.shells) def.shells = KS.images.shells({ def: def });
  });
  var origRegister = register;
  KS.images.register = function (repo, def) {
    var d = origRegister(repo, def);
    if (typeof d.shells === 'function') d.shells = d.shells();
    if (!d.shells && !d.base) d.shells = KS.images.shells({ def: d });
    if (!d.tags && !d.tagInfo && !d.base) d.tags = ['latest'];
    return d;
  };
})();
