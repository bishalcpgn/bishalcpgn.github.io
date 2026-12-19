/* tools/helm.js: owner tools (platform). The helm v4 CLI, a Go text/template engine with the Sprig/Helm
 * functions charts use, values handling (--set, -f), releases stored as Secrets, and `helm create` charts.
 * Charts come from KubeSim.charts (docs/engine.md §6), from local directories, from packaged archives and OCI refs.
 */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var P = KS.platform;
  var U = function () { return KS.util; };
  var HELM = KS.versions.helm;
  var GO = KS.versions.go;
  var K8S = KS.versions.kubernetes;
  var HELM_COMMIT = '8650e1dad9e6ae38b41f60b712af9218a0d8cc11';
  var HOME = '/home/student';
  var REPO_FILE = HOME + '/.config/helm/repositories.yaml';
  var ARCHIVE_MAGIC = 'H4sIAAAAAAAA/';

  /* =====================================================================
   * Go text/template
   * ===================================================================== */

  function TplError(message) { this.message = message; this.tplError = true; }

  function isMap(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date); }
  function truth(v) {
    if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
    if (Array.isArray(v)) return v.length > 0;
    if (isMap(v)) return Object.keys(v).length > 0;
    return true;
  }
  function goFloat(n) {
    if (!isFinite(n)) return isNaN(n) ? 'NaN' : n > 0 ? '+Inf' : '-Inf';
    if (n === 0) return '0';
    var e = n.toExponential();
    var m = /^(-?[\d.]+)e([+-]\d+)$/.exec(e);
    var exp = parseInt(m[2], 10);
    if (exp < -4 || exp >= 21) {
      var mant = m[1];
      return mant + 'e' + (exp < 0 ? '-' : '+') + (Math.abs(exp) < 10 ? '0' : '') + Math.abs(exp);
    }
    return String(n);
  }
  function printValue(v) {
    if (v === null || v === undefined) return '<no value>';
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return goFloat(v);
    if (typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) return '[' + v.map(printInner).join(' ') + ']';
    if (isMap(v)) return 'map[' + Object.keys(v).sort().map(function (k) { return k + ':' + printInner(v[k]); }).join(' ') + ']';
    if (typeof v === 'function') return '<function>';
    return String(v);
  }
  function printInner(v) { return v === null || v === undefined ? '<nil>' : printValue(v); }
  function typeName(v) {
    if (v === null || v === undefined) return '<nil>';
    if (typeof v === 'string') return 'string';
    if (typeof v === 'number') return Number.isInteger(v) ? 'int64' : 'float64';
    if (typeof v === 'boolean') return 'bool';
    if (Array.isArray(v)) return '[]interface {}';
    if (isMap(v)) return 'map[string]interface {}';
    return 'interface {}';
  }
  function kindName(v) {
    if (v === null || v === undefined) return 'invalid';
    if (typeof v === 'string') return 'string';
    if (typeof v === 'number') return Number.isInteger(v) ? 'int64' : 'float64';
    if (typeof v === 'boolean') return 'bool';
    if (Array.isArray(v)) return 'slice';
    if (isMap(v)) return 'map';
    return 'ptr';
  }

  /* ---------- lexer ---------- */

  function lineAt(src, pos) { var n = 1; for (var i = 0; i < pos && i < src.length; i++) if (src.charCodeAt(i) === 10) n++; return n; }
  function colAt(src, pos) { var nl = src.lastIndexOf('\n', pos - 1); return pos - nl - 1; }

  function scanActions(src, name) {
    var items = [], i = 0;
    while (i < src.length) {
      var open = src.indexOf('{{', i);
      if (open < 0) { items.push({ t: 'text', v: src.slice(i), pos: i }); break; }
      if (open > i) items.push({ t: 'text', v: src.slice(i, open), pos: i });
      var j = open + 2;
      var trimL = false;
      if (src[j] === '-' && /[\s]/.test(src[j + 1] || '')) { trimL = true; j += 1; }
      var body = j, comment = /^\s*\/\*/.test(src.slice(j, j + 40));
      var close = -1;
      if (comment) {
        var ce = src.indexOf('*/', j);
        if (ce < 0) throw new TplError('template: ' + name + ':' + lineAt(src, open) + ': unclosed comment');
        close = src.indexOf('}}', ce);
      } else {
        var q = null;
        for (var k = j; k < src.length; k++) {
          var ch = src[k];
          if (q) {
            if (ch === '\\' && q === '"') { k++; continue; }
            if (ch === q) q = null;
            continue;
          }
          if (ch === '"' || ch === '`' || ch === "'") { q = ch; continue; }
          if (ch === '}' && src[k + 1] === '}') { close = k; break; }
        }
      }
      if (close < 0) throw new TplError('template: ' + name + ':' + lineAt(src, open) + ': unclosed action');
      var end = close, trimR = false;
      if (src[close - 1] === '-' && /\s/.test(src[close - 2] || '')) { trimR = true; end = close - 1; }
      items.push({ t: comment ? 'comment' : 'action', v: src.slice(body, end), pos: open, inner: body, trimL: trimL, trimR: trimR });
      i = close + 2;
    }
    for (var n = 0; n < items.length; n++) {
      var it = items[n];
      if (it.t === 'text') continue;
      if (it.trimL && n > 0 && items[n - 1].t === 'text') items[n - 1].v = items[n - 1].v.replace(/[ \t\r\n]+$/, '');
      if (it.trimR && n + 1 < items.length && items[n + 1].t === 'text') items[n + 1].v = items[n + 1].v.replace(/^[ \t\r\n]+/, '');
    }
    return items;
  }

  function lexAction(text, base, ctx) {
    var toks = [], i = 0;
    function err(m) { throw new TplError('template: ' + ctx.name + ':' + lineAt(ctx.src, base) + ': ' + m); }
    while (i < text.length) {
      var c = text[i];
      var pos = base + i;
      if (/\s/.test(c)) { i++; continue; }
      if (c === '(') { toks.push({ t: '(', pos: pos }); i++; continue; }
      if (c === ')') {
        toks.push({ t: ')', pos: pos }); i++;
        var fm = /^(\.[A-Za-z_][A-Za-z0-9_]*)+/.exec(text.slice(i));
        if (fm) { toks.push({ t: 'chain', v: fm[0].slice(1).split('.'), pos: base + i }); i += fm[0].length; }
        continue;
      }
      if (c === '|') { toks.push({ t: '|', pos: pos }); i++; continue; }
      if (c === ',') { toks.push({ t: ',', pos: pos }); i++; continue; }
      if (c === ':' && text[i + 1] === '=') { toks.push({ t: ':=', pos: pos }); i += 2; continue; }
      if (c === '=' && text[i + 1] !== '=') { toks.push({ t: '=', pos: pos }); i++; continue; }
      if (c === '"') {
        var j = i + 1, s = '';
        while (j < text.length && text[j] !== '"') {
          if (text[j] === '\\') {
            var e = text[j + 1];
            s += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r' : e === '\\' ? '\\' : e === '"' ? '"' : e;
            j += 2;
          } else s += text[j++];
        }
        if (j >= text.length) err('unterminated quoted string');
        toks.push({ t: 'lit', v: s, pos: pos, src: text.slice(i, j + 1) });
        i = j + 1;
        continue;
      }
      if (c === '`') {
        var k = text.indexOf('`', i + 1);
        if (k < 0) err('unterminated raw quoted string');
        toks.push({ t: 'lit', v: text.slice(i + 1, k), pos: pos, src: text.slice(i, k + 1) });
        i = k + 1;
        continue;
      }
      if (c === "'") {
        var m0 = /^'(\\.|[^'])'/.exec(text.slice(i));
        if (!m0) err('unterminated character constant');
        toks.push({ t: 'lit', v: m0[1].charCodeAt(m0[1].length - 1), pos: pos, src: m0[0] });
        i += m0[0].length;
        continue;
      }
      var num = /^[-+]?(0x[0-9a-fA-F]+|\d+(\.\d+)?([eE][-+]?\d+)?)/.exec(text.slice(i));
      if (num && (c !== '-' && c !== '+' || /\d/.test(text[i + 1]))) {
        toks.push({ t: 'lit', v: Number(num[0]), pos: pos, src: num[0] });
        i += num[0].length;
        continue;
      }
      if (c === '$') {
        var vm = /^\$[A-Za-z0-9_]*/.exec(text.slice(i));
        var tail = /^(\.[A-Za-z_][A-Za-z0-9_]*)*/.exec(text.slice(i + vm[0].length));
        toks.push({ t: 'var', v: vm[0], chain: tail[0] ? tail[0].slice(1).split('.') : [], pos: pos, src: vm[0] + tail[0] });
        i += vm[0].length + tail[0].length;
        continue;
      }
      if (c === '.') {
        var fm2 = /^(\.[A-Za-z_][A-Za-z0-9_]*)+/.exec(text.slice(i));
        if (fm2) { toks.push({ t: 'field', v: fm2[0].slice(1).split('.'), pos: pos, src: fm2[0] }); i += fm2[0].length; continue; }
        toks.push({ t: 'dot', pos: pos, src: '.' });
        i++;
        continue;
      }
      var id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
      if (id) {
        var w = id[0];
        if (w === 'true' || w === 'false') toks.push({ t: 'lit', v: w === 'true', pos: pos, src: w });
        else if (w === 'nil') toks.push({ t: 'nil', pos: pos, src: w });
        else toks.push({ t: 'ident', v: w, pos: pos, src: w });
        i += w.length;
        continue;
      }
      err('unexpected "' + c + '" in operand');
    }
    return toks;
  }

  /* ---------- parser ---------- */

  var KEYWORDS = { 'if': 1, 'else': 1, end: 1, range: 1, 'with': 1, define: 1, template: 1, block: 1, 'break': 1, 'continue': 1 };

  function parseTemplate(src, name, set) {
    var ctx = { src: src, name: name, set: set };
    var items = scanActions(src, name);
    var pos = 0;
    function err(at, m) { throw new TplError('template: ' + name + ':' + lineAt(src, at) + ': ' + m); }
    function parseList(stopWords) {
      var nodes = [];
      while (pos < items.length) {
        var it = items[pos];
        if (it.t === 'text') { if (it.v) nodes.push({ type: 'text', v: it.v }); pos++; continue; }
        if (it.t === 'comment') { pos++; continue; }
        var toks = lexAction(it.v, it.inner, ctx);
        if (!toks.length) err(it.pos, 'missing value for command');
        var kw = toks[0].t === 'ident' && KEYWORDS[toks[0].v] ? toks[0].v : null;
        if (kw && stopWords && stopWords.indexOf(kw) >= 0) return { nodes: nodes, stop: kw, toks: toks, item: it };
        pos++;
        if (kw === 'end' || kw === 'else') err(it.pos, 'unexpected {{' + kw + '}}');
        if (kw === 'if' || kw === 'with' || kw === 'range') { nodes.push(parseControl(kw, toks.slice(1), it)); continue; }
        if (kw === 'define' || kw === 'block') {
          var nm = toks[1];
          if (!nm || nm.t !== 'lit' || typeof nm.v !== 'string') err(it.pos, 'missing name for ' + kw);
          var body = parseList(['end']);
          if (!body.stop) err(it.pos, 'unexpected EOF');
          pos++;
          set[nm.v] = { nodes: body.nodes, name: name, src: src };
          if (kw === 'block') nodes.push({ type: 'template', name: nm.v, pipe: toks.length > 2 ? parsePipe(toks.slice(2), it) : null, at: it.pos });
          continue;
        }
        if (kw === 'template') {
          var tn = toks[1];
          if (!tn || tn.t !== 'lit') err(it.pos, 'missing name for template');
          nodes.push({ type: 'template', name: tn.v, pipe: toks.length > 2 ? parsePipe(toks.slice(2), it) : null, at: it.pos });
          continue;
        }
        if (kw === 'break' || kw === 'continue') { nodes.push({ type: kw }); continue; }
        nodes.push({ type: 'action', pipe: parsePipe(toks, it), at: it.pos });
      }
      return { nodes: nodes, stop: null };
    }
    function parseControl(kw, toks, it) {
      var node = { type: kw, pipe: parsePipe(toks, it), list: null, elseList: null, at: it.pos };
      var body = parseList(['end', 'else']);
      if (!body.stop) err(it.pos, 'unexpected EOF');
      node.list = body.nodes;
      if (body.stop === 'end') { pos++; return node; }
      pos++;
      var rest = body.toks.slice(1);
      if (rest.length && rest[0].t === 'ident' && (rest[0].v === 'if' || rest[0].v === 'with')) {
        node.elseList = [parseControl(rest[0].v, rest.slice(1), body.item)];
        return node;
      }
      var eb = parseList(['end']);
      if (!eb.stop) err(it.pos, 'unexpected EOF');
      pos++;
      node.elseList = eb.nodes;
      return node;
    }
    function parsePipe(toks, it) {
      var i = 0;
      var pipe = { decl: [], assign: false, cmds: [], src: it.v.trim(), at: it.inner };
      var save = i;
      var decl = [];
      while (toks[i] && toks[i].t === 'var' && !toks[i].chain.length) {
        decl.push(toks[i].v);
        if (toks[i + 1] && toks[i + 1].t === ',') { i += 2; continue; }
        if (toks[i + 1] && (toks[i + 1].t === ':=' || toks[i + 1].t === '=')) { pipe.assign = toks[i + 1].t === '='; i += 2; pipe.decl = decl; break; }
        decl = null;
        break;
      }
      if (!pipe.decl.length) i = save;
      function parseOperand() {
        var t = toks[i];
        if (!t) err(it.pos, 'missing value for command');
        var node;
        if (t.t === '(') {
          i++;
          var inner = [];
          var depth = 1;
          var start = i;
          while (i < toks.length) {
            if (toks[i].t === '(') depth++;
            if (toks[i].t === ')') { depth--; if (depth === 0) break; }
            i++;
          }
          if (i >= toks.length) err(it.pos, 'unclosed left paren');
          inner = toks.slice(start, i);
          i++;
          node = { type: 'pipe', pipe: parsePipe(inner, it), src: '(' + inner.map(function (x) { return x.src || x.t; }).join(' ') + ')' };
          if (toks[i] && toks[i].t === 'chain') { node = { type: 'chain', base: node, chain: toks[i].v, src: node.src + '.' + toks[i].v.join('.') }; i++; }
          return node;
        }
        i++;
        if (t.t === 'field') return { type: 'field', chain: t.v, src: t.src, pos: t.pos };
        if (t.t === 'var') return { type: 'var', name: t.v, chain: t.chain, src: t.src, pos: t.pos };
        if (t.t === 'dot') return { type: 'dot', src: '.', pos: t.pos };
        if (t.t === 'lit') return { type: 'lit', v: t.v, src: t.src, pos: t.pos };
        if (t.t === 'nil') return { type: 'nil', src: 'nil', pos: t.pos };
        if (t.t === 'ident') {
          if (KEYWORDS[t.v]) err(t.pos, 'unexpected <' + t.v + '> in command');
          return { type: 'ident', name: t.v, src: t.v, pos: t.pos };
        }
        err(t.pos, 'unexpected "' + (t.src || t.t) + '" in operand');
      }
      while (i < toks.length) {
        var cmd = { args: [], pos: toks[i].pos };
        while (i < toks.length && toks[i].t !== '|') {
          if (toks[i].t === ')' ) err(it.pos, 'unexpected right paren');
          cmd.args.push(parseOperand());
        }
        if (!cmd.args.length) err(it.pos, 'missing value for command');
        cmd.src = cmd.args.map(function (a) { return a.src; }).join(' ');
        pipe.cmds.push(cmd);
        if (toks[i] && toks[i].t === '|') { i++; if (i >= toks.length) err(it.pos, 'missing value for command'); }
      }
      if (!pipe.cmds.length && !pipe.decl.length) err(it.pos, 'missing value for command');
      pipe.cmds.forEach(function (c) {
        c.args.forEach(function (a) {
          if (a.type === 'ident' && !set.__funcs[a.name]) err(a.pos, 'function "' + a.name + '" not defined');
        });
      });
      return pipe;
    }
    var root = parseList(null);
    return root.nodes;
  }

  /* ---------- executor ---------- */

  function BreakSignal(kind) { this.kind = kind; }

  function Exec(set, name, src) { this.set = set; this.name = name; this.src = src; this.depth = 0; }
  Exec.prototype.fail = function (node, msg) {
    var at = node && node.pos !== undefined ? node.pos : 0;
    var label = node && node.src ? node.src : '';
    throw new TplError('template: ' + this.name + ':' + lineAt(this.src, at) + ':' + colAt(this.src, at) + ': executing "' + this.name + '" at <' + label + '>: ' + msg);
  };
  Exec.prototype.run = function (nodes, dot, vars, out) {
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      switch (n.type) {
        case 'text': out.push(n.v); break;
        case 'action': {
          var v = this.pipe(n.pipe, dot, vars);
          if (!n.pipe.decl.length) out.push(printValue(v));
          break;
        }
        case 'if': {
          var mark = vars.length;
          var c = this.pipe(n.pipe, dot, vars);
          if (truth(c)) this.run(n.list, dot, vars, out);
          else if (n.elseList) this.run(n.elseList, dot, vars, out);
          vars.length = mark;
          break;
        }
        case 'with': {
          var mark2 = vars.length;
          var w = this.pipe(n.pipe, dot, vars);
          if (truth(w)) this.run(n.list, w, vars, out);
          else if (n.elseList) this.run(n.elseList, dot, vars, out);
          vars.length = mark2;
          break;
        }
        case 'range': this.range(n, dot, vars, out); break;
        case 'template': {
          var t = this.set[n.name];
          if (!t) this.fail({ pos: n.at, src: 'template "' + n.name + '"' }, 'template "' + n.name + '" not defined');
          var data = n.pipe ? this.pipe(n.pipe, dot, vars) : null;
          out.push(this.callNamed(n.name, data));
          break;
        }
        case 'break': throw new BreakSignal('break');
        case 'continue': throw new BreakSignal('continue');
      }
    }
  };
  Exec.prototype.range = function (n, dot, vars, out) {
    var mark = vars.length;
    var p = n.pipe;
    var coll = this.pipe({ decl: [], cmds: p.cmds, src: p.src, at: p.at }, dot, vars);
    var entries = [];
    if (Array.isArray(coll)) entries = coll.map(function (v, i) { return [i, v]; });
    else if (isMap(coll)) entries = Object.keys(coll).sort().map(function (k) { return [k, coll[k]]; });
    else if (typeof coll === 'number' && Number.isInteger(coll)) for (var k = 0; k < coll; k++) entries.push([k, k]);
    else if (coll !== null && coll !== undefined) this.fail(p.cmds[0], 'range can\'t iterate over ' + printValue(coll));
    if (!entries.length) { if (n.elseList) this.run(n.elseList, dot, vars, out); vars.length = mark; return; }
    for (var i = 0; i < entries.length; i++) {
      var inner = vars.length;
      if (p.decl.length === 1) vars.push({ name: p.decl[0], v: entries[i][1] });
      else if (p.decl.length === 2) { vars.push({ name: p.decl[0], v: entries[i][0] }); vars.push({ name: p.decl[1], v: entries[i][1] }); }
      try { this.run(n.list, entries[i][1], vars, out); }
      catch (e) { if (!(e instanceof BreakSignal)) throw e; if (e.kind === 'break') { vars.length = inner; break; } }
      vars.length = inner;
    }
    vars.length = mark;
  };
  Exec.prototype.callNamed = function (name, data) {
    var t = this.set[name];
    if (!t) throw new TplError('template: no template "' + name + '" associated with template "' + this.name + '"');
    if (this.depth > 300) throw new TplError('rendering template has a nested reference name: ' + name + ': unable to execute template');
    var sub = new Exec(this.set, t.name, t.src);
    sub.depth = this.depth + 1;
    sub.root = data;
    var out = [];
    sub.run(t.nodes, data, [{ name: '$', v: data }], out);
    return out.join('');
  };
  Exec.prototype.lookupVar = function (vars, name, node) {
    for (var i = vars.length - 1; i >= 0; i--) if (vars[i].name === name) return vars[i].v;
    this.fail(node, 'undefined variable "' + name + '"');
  };
  Exec.prototype.pipe = function (pipe, dot, vars) {
    var val;
    var piped = false;
    for (var i = 0; i < pipe.cmds.length; i++) {
      val = this.command(pipe.cmds[i], dot, vars, piped ? { v: val } : null);
      piped = true;
    }
    if (pipe.decl.length) {
      if (pipe.assign) {
        for (var k = vars.length - 1; k >= 0; k--) if (vars[k].name === pipe.decl[0]) { vars[k].v = val; return val; }
        this.fail({ pos: pipe.at, src: pipe.src }, 'undefined variable "' + pipe.decl[0] + '"');
      }
      vars.push({ name: pipe.decl[pipe.decl.length - 1], v: val });
    }
    return val;
  };
  Exec.prototype.command = function (cmd, dot, vars, final) {
    var first = cmd.args[0];
    var self = this;
    if (first.type === 'ident') {
      var fn = this.set.__funcs[first.name];
      if (first.name === 'and' || first.name === 'or') {
        var isAnd = first.name === 'and';
        var argNodes = cmd.args.slice(1);
        var last;
        for (var a = 0; a < argNodes.length; a++) {
          last = this.arg(argNodes[a], dot, vars);
          if (isAnd ? !truth(last) : truth(last)) return last;
        }
        if (final) { last = final.v; }
        return last;
      }
      var args = cmd.args.slice(1).map(function (a2) { return self.arg(a2, dot, vars); });
      if (final) args.push(final.v);
      try { return fn.apply({ exec: this, dot: dot }, args); }
      catch (e) {
        if (e instanceof TplError) {
          if (/^template: |^(rendering|parse error)|^YAML/.test(e.message) || e.raw) throw e;
          this.fail(first, 'error calling ' + first.name + ': ' + e.message);
        }
        if (e instanceof BreakSignal) throw e;
        this.fail(first, 'error calling ' + first.name + ': ' + (e && e.message || e));
      }
    }
    var v = this.arg(first, dot, vars, true);
    if (typeof v === 'function') {
      var margs = cmd.args.slice(1).map(function (a3) { return self.arg(a3, dot, vars); });
      if (final) margs.push(final.v);
      return v.apply(null, margs);
    }
    if (cmd.args.length > 1 || final) this.fail(first, "can't give argument to non-function " + first.src);
    return v;
  };
  Exec.prototype.arg = function (node, dot, vars, allowFn) {
    switch (node.type) {
      case 'lit': return node.v;
      case 'nil': return null;
      case 'dot': return dot;
      case 'field': return this.chain(node, dot, node.chain, allowFn);
      case 'var': return this.chain(node, this.lookupVar(vars, node.name, node), node.chain, allowFn);
      case 'pipe': return this.pipe(node.pipe, dot, vars);
      case 'chain': return this.chain(node, this.arg(node.base, dot, vars), node.chain, allowFn);
      case 'ident': {
        var fn = this.set.__funcs[node.name];
        return fn.apply({ exec: this, dot: dot }, []);
      }
    }
    return null;
  };
  Exec.prototype.chain = function (node, base, chain, allowFn) {
    var v = base;
    for (var i = 0; i < chain.length; i++) {
      var k = chain[i];
      if (v === null || v === undefined) this.fail(node, 'nil pointer evaluating interface {}.' + k);
      if (isMap(v)) {
        var next = Object.prototype.hasOwnProperty.call(v, k) ? v[k] : undefined;
        if (typeof next === 'function' && !(allowFn && i === chain.length - 1)) next = next.call(v);
        v = next;
        continue;
      }
      this.fail(node, "can't evaluate field " + k + ' in type ' + typeName(v));
    }
    return v;
  };

  /* ---------- functions ---------- */

  function toNum(v) {
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v === null || v === undefined || v === '') return 0;
    var n = Number(v);
    return isNaN(n) ? 0 : n;
  }
  function toInt(v) { var n = toNum(v); return n < 0 ? Math.ceil(n) : Math.floor(n); }
  function strval(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string') return v;
    if (Array.isArray(v) && v.every(function (x) { return typeof x === 'number' && x >= 0 && x < 256; }) && v.length) return v.map(function (x) { return String.fromCharCode(x); }).join('');
    return printValue(v);
  }
  function goQuote(s) {
    return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '\\r') + '"';
  }
  function eqv(a, b) {
    if (a === undefined) a = null;
    if (b === undefined) b = null;
    if (typeof a === 'number' && typeof b === 'number') return a === b;
    if ((typeof a === 'object' && a !== null) || (typeof b === 'object' && b !== null)) {
      if (a === null || b === null) return a === b;
      throw new TplError('incompatible types for comparison');
    }
    return a === b;
  }
  function cmp(a, b) {
    if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    throw new TplError('incompatible types for comparison');
  }
  function sortKeysDeep(v) {
    if (Array.isArray(v)) return v.map(sortKeysDeep);
    if (isMap(v)) { var o = {}; Object.keys(v).sort().forEach(function (k) { o[k] = sortKeysDeep(v[k]); }); return o; }
    return v;
  }
  function toYaml(v) {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'string') { var s = KS.yaml.stringify(v); return s.replace(/\n$/, ''); }
    if (typeof v !== 'object') return printValue(v);
    if (Array.isArray(v) && !v.length) return '[]';
    if (isMap(v) && !Object.keys(v).length) return '{}';
    return KS.yaml.stringify(sortKeysDeep(v)).replace(/\n$/, '');
  }
  function goJson(v, indent) { return JSON.stringify(sortKeysDeep(v === undefined ? null : v), null, indent); }

  function sprintf(fmt) {
    var args = Array.prototype.slice.call(arguments, 1), ai = 0;
    return String(fmt).replace(/%([-+# 0]*)(\d+)?(?:\.(\d+))?([a-zA-Z%])/g, function (m, flags, width, prec, verb) {
      if (verb === '%') return '%';
      if (ai >= args.length) return '%!' + verb + '(MISSING)';
      var a = args[ai++], s;
      switch (verb) {
        case 's': s = strval(a); if (prec !== undefined) s = s.slice(0, +prec); break;
        case 'v': s = printValue(a); break;
        case 'd': s = typeof a === 'number' ? String(Math.trunc(a)) : '%!d(' + typeName(a) + '=' + printValue(a) + ')'; break;
        case 'q': s = typeof a === 'string' ? goQuote(a) : printValue(a); break;
        case 't': s = String(!!a); break;
        case 'f': case 'F': s = toNum(a).toFixed(prec === undefined ? 6 : +prec); break;
        case 'e': s = toNum(a).toExponential(prec === undefined ? 6 : +prec).replace(/e([+-])(\d)$/, 'e$10$2'); break;
        case 'g': s = goFloat(toNum(a)); break;
        case 'x': s = typeof a === 'number' ? Math.trunc(a).toString(16) : Array.from(strval(a)).map(function (ch) { return ch.charCodeAt(0).toString(16); }).join(''); break;
        case 'X': s = (typeof a === 'number' ? Math.trunc(a).toString(16) : '').toUpperCase(); break;
        case 'o': s = Math.trunc(toNum(a)).toString(8); break;
        case 'c': s = String.fromCharCode(toNum(a)); break;
        case 'T': s = typeName(a); break;
        default: s = '%!' + verb + '(' + typeName(a) + '=' + printValue(a) + ')';
      }
      if (width) {
        var w = +width;
        if (flags.indexOf('-') >= 0) while (s.length < w) s += ' ';
        else { var padc = flags.indexOf('0') >= 0 && /[dfx]/.test(verb) ? '0' : ' '; while (s.length < w) s = padc + s; }
      }
      return s;
    }) + (ai < args.length ? '%!(EXTRA ' + args.slice(ai).map(function (x) { return typeName(x) + '=' + printValue(x); }).join(', ') + ')' : '');
  }

  function semverParse(v) {
    var m = /^v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v).trim());
    if (!m) return null;
    return { major: +m[1], minor: m[2] === undefined || /x|\*/.test(m[2]) ? null : +m[2], patch: m[3] === undefined || /x|\*/.test(m[3]) ? null : +m[3], pre: m[4] || '' };
  }
  function semverCmp(a, b) {
    var d = a.major - b.major || (a.minor || 0) - (b.minor || 0) || (a.patch || 0) - (b.patch || 0);
    if (d) return d;
    if (a.pre === b.pre) return 0;
    if (!a.pre) return 1;
    if (!b.pre) return -1;
    var pa = a.pre.split('.'), pb = b.pre.split('.');
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      if (pa[i] === undefined) return -1;
      if (pb[i] === undefined) return 1;
      var na = /^\d+$/.test(pa[i]), nb = /^\d+$/.test(pb[i]);
      if (na && nb && +pa[i] !== +pb[i]) return +pa[i] - +pb[i];
      if (na !== nb) return na ? -1 : 1;
      if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    }
    return 0;
  }
  function semverSatisfies(constraint, version) {
    var v = semverParse(version);
    if (!v) throw new TplError('Invalid Semantic Version');
    return String(constraint).split('||').some(function (alt) {
      return alt.trim().split(/[\s,]+/).filter(Boolean).every(function (c) { return checkOne(c, v); });
    });
  }
  function checkOne(c, v) {
    var m = /^(>=|<=|!=|=>|=<|>|<|=|~>|~|\^)?\s*(.+)$/.exec(c);
    var op = m[1] || '=', tv = semverParse(m[2]);
    if (!tv) throw new TplError('improper constraint: ' + c);
    var full = { major: tv.major, minor: tv.minor === null ? 0 : tv.minor, patch: tv.patch === null ? 0 : tv.patch, pre: tv.pre };
    var vv = v.pre && !tv.pre ? { major: v.major, minor: v.minor, patch: v.patch, pre: '' } : v;
    if (v.pre && !tv.pre && op !== '!=') return false;
    var r = semverCmp(vv, full);
    switch (op) {
      case '=': case '==':
        if (tv.minor === null) return v.major === tv.major;
        if (tv.patch === null) return v.major === tv.major && v.minor === tv.minor;
        return r === 0;
      case '!=': return r !== 0;
      case '>': return r > 0;
      case '<': return r < 0;
      case '>=': case '=>': return r >= 0;
      case '<=': case '=<': return tv.patch === null ? semverCmp(vv, { major: tv.major, minor: tv.minor === null ? Infinity : tv.minor, patch: Infinity, pre: '' }) <= 0 : r <= 0;
      case '~': case '~>': return r >= 0 && v.major === tv.major && (tv.minor === null || v.minor === tv.minor);
      case '^': return r >= 0 && v.major === tv.major && (tv.major !== 0 || v.minor === full.minor);
    }
    return false;
  }

  function goDate(layout, ms) {
    var d = new Date(ms);
    var p2 = function (n) { return n < 10 ? '0' + n : String(n); };
    return String(layout).replace(/2006|01|02|15|04|05|Jan|Mon|MST|Z07:00|-0700/g, function (t) {
      switch (t) {
        case '2006': return String(d.getUTCFullYear());
        case '01': return p2(d.getUTCMonth() + 1);
        case '02': return p2(d.getUTCDate());
        case '15': return p2(d.getUTCHours());
        case '04': return p2(d.getUTCMinutes());
        case '05': return p2(d.getUTCSeconds());
        case 'Jan': return P.MONTHS[d.getUTCMonth()];
        case 'Mon': return P.DAYS[d.getUTCDay()];
        case 'MST': return 'UTC';
        case 'Z07:00': return 'Z';
        case '-0700': return '+0000';
      }
      return t;
    });
  }

  function makeFuncs(env) {
    var counter = 0;
    var F = {
      and: function () {}, or: function () {},
      not: function (a) { return !truth(a); },
      eq: function (a) { for (var i = 1; i < arguments.length; i++) if (eqv(a, arguments[i])) return true; if (arguments.length < 2) throw new TplError('missing argument for comparison'); return false; },
      ne: function (a, b) { return !eqv(a, b); },
      lt: function (a, b) { return cmp(a, b) < 0; }, le: function (a, b) { return cmp(a, b) <= 0; },
      gt: function (a, b) { return cmp(a, b) > 0; }, ge: function (a, b) { return cmp(a, b) >= 0; },
      len: function (v) {
        if (v === null || v === undefined) throw new TplError('len of nil pointer');
        if (typeof v === 'string' || Array.isArray(v)) return v.length;
        if (isMap(v)) return Object.keys(v).length;
        throw new TplError('len of type ' + typeName(v));
      },
      index: function (coll) {
        var v = coll;
        for (var i = 1; i < arguments.length; i++) {
          var k = arguments[i];
          if (v === null || v === undefined) throw new TplError('index of untyped nil');
          if (Array.isArray(v)) { if (k < 0 || k >= v.length) throw new TplError('index out of range: ' + k); v = v[k]; }
          else if (isMap(v)) v = v[k] === undefined ? null : v[k];
          else throw new TplError("can't index item of type " + typeName(v));
        }
        return v;
      },
      slice: function (v, a, b) { return v.slice(a || 0, b === undefined ? undefined : b); },
      print: function () { var a = Array.prototype.slice.call(arguments); return a.map(function (x, i) { var s = strval(x); return i > 0 && typeof x !== 'string' && typeof a[i - 1] !== 'string' ? ' ' + s : s; }).join(''); },
      println: function () { return Array.prototype.slice.call(arguments).map(strval).join(' ') + '\n'; },
      printf: sprintf,
      html: function (s) { return strval(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&#34;').replace(/'/g, '&#39;'); },
      js: function (s) { return strval(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"'); },
      urlquery: function (s) { return encodeURIComponent(strval(s)); },
      /* sprig: strings */
      quote: function () { return Array.prototype.slice.call(arguments).filter(function (x) { return x !== null && x !== undefined; }).map(function (x) { return goQuote(strval(x)); }).join(' '); },
      squote: function () { return Array.prototype.slice.call(arguments).filter(function (x) { return x !== null && x !== undefined; }).map(function (x) { return "'" + strval(x) + "'"; }).join(' '); },
      upper: function (s) { return strval(s).toUpperCase(); }, lower: function (s) { return strval(s).toLowerCase(); },
      title: function (s) { return strval(s).replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); }); },
      untitle: function (s) { return strval(s).replace(/\b[A-Z]/g, function (c) { return c.toLowerCase(); }); },
      trim: function (s) { return strval(s).trim(); },
      trimAll: function (c, s) { var re = new RegExp('^[' + c.replace(/[\]\\^-]/g, '\\$&') + ']+|[' + c.replace(/[\]\\^-]/g, '\\$&') + ']+$', 'g'); return strval(s).replace(re, ''); },
      trimSuffix: function (x, s) { s = strval(s); return x && s.slice(-x.length) === x ? s.slice(0, -x.length) : s; },
      trimPrefix: function (x, s) { s = strval(s); return x && s.indexOf(x) === 0 ? s.slice(x.length) : s; },
      trunc: function (n, s) { s = strval(s); n = toInt(n); return n >= 0 ? s.slice(0, n) : s.slice(Math.max(0, s.length + n)); },
      abbrev: function (n, s) { s = strval(s); return s.length > n ? s.slice(0, n - 3) + '...' : s; },
      replace: function (o, n, s) { return strval(s).split(strval(o)).join(strval(n)); },
      contains: function (sub, s) { return strval(s).indexOf(strval(sub)) >= 0; },
      hasPrefix: function (p, s) { return strval(s).indexOf(strval(p)) === 0; },
      hasSuffix: function (x, s) { s = strval(s); x = strval(x); return s.length >= x.length && s.slice(s.length - x.length) === x; },
      nospace: function (s) { return strval(s).replace(/\s+/g, ''); },
      repeat: function (n, s) { return new Array(toInt(n) + 1).join(strval(s)); },
      substr: function (a, b, s) { s = strval(s); return b < 0 ? s.slice(a) : s.slice(a, b); },
      indent: function (n, s) { var pad = new Array(toInt(n) + 1).join(' '); return pad + strval(s).split('\n').join('\n' + pad); },
      nindent: function (n, s) { var pad = new Array(toInt(n) + 1).join(' '); return '\n' + pad + strval(s).split('\n').join('\n' + pad); },
      cat: function () { return Array.prototype.slice.call(arguments).filter(function (x) { return x !== null && x !== undefined; }).map(strval).join(' '); },
      join: function (sep, list) { return (Array.isArray(list) ? list : [list]).map(strval).join(strval(sep)); },
      split: function (sep, s) { var o = {}; strval(s).split(strval(sep)).forEach(function (p, i) { o['_' + i] = p; }); return o; },
      splitList: function (sep, s) { return strval(s).split(strval(sep)); },
      splitn: function (sep, n, s) { var parts = strval(s).split(sep), o = {}; if (parts.length > n) parts = parts.slice(0, n - 1).concat(parts.slice(n - 1).join(sep)); parts.forEach(function (p, i) { o['_' + i] = p; }); return o; },
      toString: strval,
      toStrings: function (l) { return (l || []).map(strval); },
      snakecase: function (s) { return strval(s).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase(); },
      kebabcase: function (s) { return strval(s).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase(); },
      camelcase: function (s) { return strval(s).split(/[_-]/).map(function (w) { return w.charAt(0).toUpperCase() + w.slice(1); }).join(''); },
      wrap: function (n, s) { return strval(s); },
      plural: function (one, many, n) { return toInt(n) === 1 ? one : many; },
      /* conversions and math */
      atoi: function (s) { return toInt(s); }, int: toInt, int64: toInt, float64: toNum, toDecimal: toNum,
      add: function () { return Array.prototype.reduce.call(arguments, function (a, b) { return a + toNum(b); }, 0); },
      add1: function (a) { return toNum(a) + 1; },
      sub: function (a, b) { return toNum(a) - toNum(b); },
      mul: function () { return Array.prototype.reduce.call(arguments, function (a, b) { return a * toNum(b); }, 1); },
      div: function (a, b) { if (!toNum(b)) throw new TplError('runtime error: integer divide by zero'); return Math.trunc(toNum(a) / toNum(b)); },
      mod: function (a, b) { return toNum(a) % toNum(b); },
      max: function () { return Math.max.apply(null, Array.prototype.map.call(arguments, toNum)); },
      min: function () { return Math.min.apply(null, Array.prototype.map.call(arguments, toNum)); },
      floor: function (a) { return Math.floor(toNum(a)); }, ceil: function (a) { return Math.ceil(toNum(a)); }, round: function (a, p) { var f = Math.pow(10, p || 0); return Math.round(toNum(a) * f) / f; },
      until: function (n) { var o = []; for (var i = 0; i < toInt(n); i++) o.push(i); return o; },
      untilStep: function (a, b, s) { var o = []; for (var i = a; s > 0 ? i < b : i > b; i += s) o.push(i); return o; },
      seq: function () { var a = Array.prototype.map.call(arguments, toInt); var s = a.length === 1 ? [1, 1, a[0]] : a.length === 2 ? [a[0], a[0] <= a[1] ? 1 : -1, a[1]] : a; var o = []; for (var i = s[0]; s[1] > 0 ? i <= s[2] : i >= s[2]; i += s[1]) o.push(i); return o.join(' '); },
      /* lists and dicts */
      list: function () { return Array.prototype.slice.call(arguments); },
      tuple: function () { return Array.prototype.slice.call(arguments); },
      first: function (l) { return l && l.length ? l[0] : null; },
      last: function (l) { return l && l.length ? l[l.length - 1] : null; },
      rest: function (l) { return (l || []).slice(1); },
      initial: function (l) { return (l || []).slice(0, -1); },
      append: function (l, v) { return (l || []).concat([v]); }, mustAppend: function (l, v) { return (l || []).concat([v]); },
      prepend: function (l, v) { return [v].concat(l || []); },
      concat: function () { return [].concat.apply([], Array.prototype.slice.call(arguments)); },
      reverse: function (l) { return (l || []).slice().reverse(); },
      uniq: function (l) { var o = []; (l || []).forEach(function (x) { if (!o.some(function (y) { return U().deepEqual(x, y); })) o.push(x); }); return o; },
      compact: function (l) { return (l || []).filter(truth); },
      without: function (l) { var rm = Array.prototype.slice.call(arguments, 1); return (l || []).filter(function (x) { return !rm.some(function (y) { return U().deepEqual(x, y); }); }); },
      has: function (needle, l) { return (l || []).some(function (x) { return U().deepEqual(x, needle); }); },
      sortAlpha: function (l) { return (l || []).map(strval).sort(); },
      dict: function () { var o = {}; for (var i = 0; i < arguments.length; i += 2) o[strval(arguments[i])] = arguments[i + 1] === undefined ? null : arguments[i + 1]; return o; },
      get: function (d, k) { return d && d[k] !== undefined ? d[k] : ''; },
      set: function (d, k, v) { d[k] = v; return d; },
      unset: function (d, k) { delete d[k]; return d; },
      hasKey: function (d, k) { return !!d && Object.prototype.hasOwnProperty.call(d, k); },
      keys: function () { var o = []; Array.prototype.forEach.call(arguments, function (d) { o = o.concat(Object.keys(d || {})); }); return o; },
      values: function (d) { return Object.keys(d || {}).map(function (k) { return d[k]; }); },
      pluck: function (k) { return Array.prototype.slice.call(arguments, 1).filter(function (d) { return d && d[k] !== undefined; }).map(function (d) { return d[k]; }); },
      pick: function (d) { var o = {}; Array.prototype.slice.call(arguments, 1).forEach(function (k) { if (d && k in d) o[k] = d[k]; }); return o; },
      omit: function (d) { var rm = Array.prototype.slice.call(arguments, 1), o = {}; Object.keys(d || {}).forEach(function (k) { if (rm.indexOf(k) < 0) o[k] = d[k]; }); return o; },
      merge: function (dst) { for (var i = 1; i < arguments.length; i++) mergeInto(dst, arguments[i], false); return dst; },
      mergeOverwrite: function (dst) { for (var i = 1; i < arguments.length; i++) mergeInto(dst, arguments[i], true); return dst; },
      mustMerge: function (dst) { for (var i = 1; i < arguments.length; i++) mergeInto(dst, arguments[i], false); return dst; },
      mustMergeOverwrite: function (dst) { for (var i = 1; i < arguments.length; i++) mergeInto(dst, arguments[i], true); return dst; },
      deepCopy: function (v) { return U().clone(v); }, mustDeepCopy: function (v) { return U().clone(v); },
      /* defaults and flow */
      'default': function (d, v) { return truth(v) ? v : d; },
      empty: function (v) { return !truth(v); },
      coalesce: function () { for (var i = 0; i < arguments.length; i++) if (truth(arguments[i])) return arguments[i]; return null; },
      ternary: function (a, b, c) { return truth(c) ? a : b; },
      required: function (msg, v) { if (v === null || v === undefined || v === '') { var e = new TplError(strval(msg)); throw e; } return v; },
      fail: function (msg) { throw new TplError(strval(msg)); },
      kindIs: function (k, v) { return kindName(v) === k; }, kindOf: kindName, typeOf: typeName, typeIs: function (t, v) { return typeName(v) === t; },
      deepEqual: function (a, b) { return U().deepEqual(a, b); },
      /* encoding */
      b64enc: function (s) { return U().b64encode(strval(s)); }, b64dec: function (s) { return U().b64decode(strval(s)); },
      sha256sum: function (s) { return P.digest('sha256:' + strval(s), 64); }, sha1sum: function (s) { return P.digest('sha1:' + strval(s), 40); },
      adler32sum: function (s) { return String(U().hashString(strval(s))); },
      toYaml: toYaml, mustToYaml: toYaml,
      fromYaml: function (s) { try { var d = KS.yaml.parse(strval(s)); return d[0] === undefined || d[0] === null ? {} : d[0]; } catch (e) { return { Error: 'error converting YAML to JSON: ' + (e.message || e) }; } },
      fromYamlArray: function (s) { try { return KS.yaml.parse(strval(s))[0] || []; } catch (e) { return [String(e.message || e)]; } },
      toJson: function (v) { return goJson(v); }, mustToJson: function (v) { return goJson(v); },
      toPrettyJson: function (v) { return goJson(v, 2); }, toRawJson: function (v) { return goJson(v); },
      fromJson: function (s) { try { return JSON.parse(strval(s)); } catch (e) { return {}; } },
      toToml: function (v) { return Object.keys(v || {}).map(function (k) { return k + ' = ' + JSON.stringify(v[k]); }).join('\n'); },
      /* randomness and time (deterministic) */
      randAlphaNum: function (n) { counter++; return randStr(env.seed + ':' + counter, toInt(n), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'); },
      randAlpha: function (n) { counter++; return randStr(env.seed + ':' + counter, toInt(n), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'); },
      randNumeric: function (n) { counter++; return randStr(env.seed + ':' + counter, toInt(n), '0123456789'); },
      randAscii: function (n) { counter++; return randStr(env.seed + ':' + counter, toInt(n), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&()*+,-./:;<=>?@[]^_{|}~'); },
      uuidv4: function () { counter++; return U().uid(U().rng(env.seed + ':uuid:' + counter)); },
      now: function () { return env.now(); },
      date: function (layout, t) { return goDate(layout, typeof t === 'number' ? t : env.now()); },
      dateInZone: function (layout, t) { return goDate(layout, typeof t === 'number' ? t : env.now()); },
      htmlDate: function (t) { return goDate('2006-01-02', typeof t === 'number' ? t : env.now()); },
      unixEpoch: function (t) { return String(Math.floor((typeof t === 'number' ? t : env.now()) / 1000)); },
      genCA: function () { return { Cert: '-----BEGIN CERTIFICATE-----\n' + U().b64encode(P.digest('ca' + env.seed, 96)) + '\n-----END CERTIFICATE-----\n', Key: '-----BEGIN RSA PRIVATE KEY-----\n' + U().b64encode(P.digest('cakey' + env.seed, 96)) + '\n-----END RSA PRIVATE KEY-----\n' }; },
      genSelfSignedCert: function () { return F.genCA(); }, genSignedCert: function () { return F.genCA(); },
      /* regex and semver */
      regexMatch: function (re, s) { return new RegExp(re).test(strval(s)); },
      mustRegexMatch: function (re, s) { return new RegExp(re).test(strval(s)); },
      regexFind: function (re, s) { var m = new RegExp(re).exec(strval(s)); return m ? m[0] : ''; },
      regexFindAll: function (re, s, n) { var m = strval(s).match(new RegExp(re, 'g')) || []; return n >= 0 ? m.slice(0, n) : m; },
      regexReplaceAll: function (re, s, r) { return strval(s).replace(new RegExp(re, 'g'), strval(r).replace(/\$\{?(\d+)\}?/g, '$$$1')); },
      regexReplaceAllLiteral: function (re, s, r) { return strval(s).replace(new RegExp(re, 'g'), function () { return strval(r); }); },
      regexSplit: function (re, s, n) { var p = strval(s).split(new RegExp(re)); return n >= 0 ? p.slice(0, n) : p; },
      semverCompare: function (c, v) { return semverSatisfies(c, v); },
      semver: function (v) { var p = semverParse(v); if (!p) throw new TplError('Invalid Semantic Version'); return { Major: p.major, Minor: p.minor || 0, Patch: p.patch || 0, Prerelease: p.pre, Original: v }; },
      /* Helm */
      include: function (name, data) { return this.exec.callNamed(strval(name), data); },
      tpl: function (text, data) {
        var t = parseTemplate(strval(text), env.tplName || 'gotpl', env.set);
        var ex = new Exec(env.set, env.tplName || 'gotpl', strval(text));
        var out = [];
        ex.run(t, data, [{ name: '$', v: data }], out);
        return out.join('').replace(/<no value>/g, '');
      },
      lookup: function (apiVersion, kind, ns, name) {
        if (!env.cluster || env.offline) return {};
        if (name) { var o = P.find(env.cluster, kind, ns || null, name); return o || {}; }
        return { apiVersion: apiVersion, kind: kind + 'List', items: P.all(env.cluster, kind, ns || null) };
      },
      env: function () { return ''; }, expandenv: function (s) { return strval(s); },
      getHostByName: function () { return '10.96.0.1'; },
    };
    return F;
  }
  function mergeInto(dst, src, overwrite) {
    Object.keys(src || {}).forEach(function (k) {
      if (isMap(dst[k]) && isMap(src[k])) mergeInto(dst[k], src[k], overwrite);
      else if (overwrite || dst[k] === undefined || dst[k] === null) dst[k] = U().clone(src[k]);
    });
    return dst;
  }
  function randStr(seed, n, alphabet) {
    var r = U().rng(seed), s = '';
    for (var i = 0; i < n; i++) s += alphabet[r.int(alphabet.length)];
    return s;
  }

  /* Render a set of templates. files: { 'templates/x.yaml': text }. Returns { out: { name: text }, notes } or throws TplError. */
  function renderTemplates(chartName, files, data, env) {
    var set = { __funcs: null };
    env.set = set;
    set.__funcs = makeFuncs(env);
    var parsed = {};
    Object.keys(files).sort().forEach(function (f) {
      if (!/^templates\//.test(f) && f !== '__tpl') return;
      var full = chartName + '/' + f;
      parsed[full] = { nodes: parseTemplate(files[f], full, set), src: files[f], file: f };
    });
    var out = {};
    Object.keys(parsed).sort().forEach(function (full) {
      var p = parsed[full];
      var base = p.file.split('/').pop();
      if (base[0] === '_' || /\.tpl$/.test(base)) return;
      var ex = new Exec(set, full, p.src);
      var d = Object.assign({}, data, { Template: { Name: full, BasePath: chartName + '/templates' } });
      ex.root = d;
      env.tplName = full;
      var buf = [];
      ex.run(p.nodes, d, [{ name: '$', v: d }], buf);
      out[full] = buf.join('').replace(/<no value>/g, '');
    });
    return out;
  }

  KS.gotemplate = {
    parse: function (src, name) { var set = { __funcs: makeFuncs({ seed: 'x', now: function () { return 0; } }) }; return parseTemplate(src, name || 'tpl', set); },
    render: function (src, data, opts) {
      opts = opts || {};
      var env = { seed: opts.seed || 'tpl', now: opts.now || function () { return 0; }, cluster: opts.cluster, offline: !opts.cluster };
      var files = Object.assign({}, opts.partials || {}, { 'templates/main.yaml': src });
      var r = renderTemplates(opts.chart || 'chart', files, data, env);
      return r[(opts.chart || 'chart') + '/templates/main.yaml'];
    },
    TplError: TplError, semverSatisfies: semverSatisfies, semverCmp: function (a, b) { return semverCmp(semverParse(a), semverParse(b)); }, goFloat: goFloat, sprintf: sprintf,
  };

  /* =====================================================================
   * Values: --set parsing (strvals) and coalescing
   * ===================================================================== */

  function typedVal(v, asString) {
    if (asString) return v;
    if (/^true$/i.test(v)) return true;
    if (/^false$/i.test(v)) return false;
    if (/^null$/i.test(v)) return null;
    if (v === '0') return 0;
    if (/^-?[1-9]\d*$/.test(v) && Math.abs(Number(v)) < 9.2e18) return Number(v);
    return v;
  }

  /* Parse one --set argument into `base`. mode: 'set' | 'string' | 'json' | 'literal' | 'file' (value already a file body). */
  function parseSet(text, base, mode) {
    var s = String(text), i = 0;
    if (mode === 'json') {
      var eq = s.indexOf('=');
      if (eq < 0) throw new Error('key "' + s + '" has no value');
      var jv;
      try { jv = JSON.parse(s.slice(eq + 1)); } catch (e) { throw new Error('failed parsing --set-json data ' + s + ': invalid character'); }
      setPath(base, splitKey(s.slice(0, eq)), jv);
      return base;
    }
    if (mode === 'literal' || mode === 'file') {
      var e2 = s.indexOf('=');
      if (e2 < 0) throw new Error('key "' + s + '" has no value');
      setPath(base, splitKey(s.slice(0, e2)), mode === 'file' ? s.slice(e2 + 1) : s.slice(e2 + 1));
      return base;
    }
    while (i < s.length) {
      var key = '';
      while (i < s.length && s[i] !== '=' && s[i] !== ',') { if (s[i] === '\\' && i + 1 < s.length) { key += s[i] + s[i + 1]; i += 2; continue; } key += s[i++]; }
      if (i >= s.length || s[i] === ',') {
        if (key) throw new Error('key "' + key.replace(/\\(.)/g, '$1') + '" has no value' + (s[i] === ',' ? ' (cannot end with ,)' : ''));
        i++;
        continue;
      }
      i++;
      var val;
      if (s[i] === '{' && mode !== 'string') {
        var list = [], cur = '';
        i++;
        while (i < s.length && s[i] !== '}') {
          if (s[i] === '\\' && i + 1 < s.length) { cur += s[i + 1]; i += 2; continue; }
          if (s[i] === ',') { list.push(typedVal(cur, mode === 'string')); cur = ''; i++; continue; }
          cur += s[i++];
        }
        if (cur !== '' || list.length) list.push(typedVal(cur, mode === 'string'));
        i++;
        val = list;
      } else {
        var raw = '';
        while (i < s.length && s[i] !== ',') { if (s[i] === '\\' && i + 1 < s.length) { raw += s[i + 1]; i += 2; continue; } raw += s[i++]; }
        val = typedVal(raw, mode === 'string');
      }
      setPath(base, splitKey(key), val);
      if (s[i] === ',') i++;
    }
    return base;
  }
  function splitKey(key) {
    var parts = [], cur = '';
    for (var i = 0; i < key.length; i++) {
      if (key[i] === '\\' && i + 1 < key.length) { cur += key[i + 1]; i++; continue; }
      if (key[i] === '.') { parts.push(cur); cur = ''; continue; }
      cur += key[i];
    }
    parts.push(cur);
    var out = [];
    parts.forEach(function (p) {
      var m = /^([^[]*)((?:\[\d+\])+)$/.exec(p);
      if (!m) { out.push(p); return; }
      if (m[1]) out.push(m[1]);
      m[2].replace(/\[(\d+)\]/g, function (x, n) { out.push(+n); return x; });
    });
    return out;
  }
  function setPath(base, path, val) {
    var o = base;
    for (var i = 0; i < path.length - 1; i++) {
      var k = path[i], nextIsIdx = typeof path[i + 1] === 'number';
      if (typeof k === 'number') {
        if (!Array.isArray(o)) throw new Error('unable to parse key: index ' + k + ' on non-list');
        while (o.length <= k) o.push(null);
        if (o[k] === null || typeof o[k] !== 'object') o[k] = nextIsIdx ? [] : {};
        o = o[k];
        continue;
      }
      if (o[k] === null || o[k] === undefined || typeof o[k] !== 'object' || Array.isArray(o[k]) !== nextIsIdx) o[k] = nextIsIdx ? [] : {};
      o = o[k];
    }
    var last = path[path.length - 1];
    if (typeof last === 'number') {
      if (!Array.isArray(o)) throw new Error('unable to parse key: index ' + last + ' on non-list');
      if (last > 65536) throw new Error('index of ' + last + ' is greater than maximum supported index 65536');
      while (o.length <= last) o.push(null);
    }
    o[last] = val;
  }

  /* Deep merge for -f files (later files win; maps merge, everything else replaces). */
  function mergeMaps(a, b) {
    var out = Object.assign({}, a);
    Object.keys(b || {}).forEach(function (k) {
      if (isMap(b[k]) && isMap(out[k])) out[k] = mergeMaps(out[k], b[k]);
      else out[k] = b[k];
    });
    return out;
  }
  /* chartutil.CoalesceValues: user values over chart defaults; null removes a default key. */
  function coalesce(defaults, user, warn, path) {
    var out = U().clone(defaults || {});
    Object.keys(user || {}).forEach(function (k) {
      var u = user[k], d = out[k], p = path ? path + '.' + k : k;
      if (u === null) { delete out[k]; return; }
      if (isMap(u) && isMap(d)) out[k] = coalesce(d, u, warn, p);
      else {
        if (isMap(d) && !isMap(u) && warn) warn('warning: cannot overwrite table with non table for ' + p + ' (' + printValue(d) + ')');
        out[k] = U().clone(u);
      }
    });
    return out;
  }

  /* =====================================================================
   * Repositories, charts, archives
   * ===================================================================== */

  function readRepos(fs) {
    var text = fs.read(REPO_FILE);
    if (!text) return [];
    try { var d = KS.yaml.parse(text)[0] || {}; return (d.repositories || []).map(function (r) { return { name: r.name, url: r.url }; }); } catch (e) { return []; }
  }
  function writeRepos(fs, repos) {
    fs.mkdir(HOME + '/.config/helm', { parents: true });
    var doc = { apiVersion: '', generated: '0001-01-01T00:00:00Z', repositories: repos.map(function (r) {
      return { caFile: '', certFile: '', insecure_skip_tls_verify: false, keyFile: '', name: r.name, pass_credentials_all: false, password: '', url: r.url, username: '' };
    }) };
    fs.write(REPO_FILE, KS.yaml.stringify(doc));
  }
  function normUrl(u) { return String(u || '').replace(/\/+$/, '').toLowerCase(); }
  function chartsAtUrl(url) {
    return KS.charts.list().map(function (k) { return { key: k, def: KS.charts.get(k) }; }).filter(function (c) { return normUrl(c.def.repoUrl) === normUrl(url); });
  }
  function knownRepoUrl(url) { return chartsAtUrl(url).length > 0; }

  function versionsOf(def) {
    var vs = (def.versions || [def.version || '0.1.0']).slice();
    return vs.sort(function (a, b) { return semverCmp(semverParse(b) || { major: 0 }, semverParse(a) || { major: 0 }); });
  }
  function appVersionOf(def, version) { return (def.appVersions && def.appVersions[version]) || def.appVersion || ''; }
  function pickVersion(def, constraint) {
    var vs = versionsOf(def);
    if (!constraint) return vs.filter(function (v) { return !/-/.test(v); })[0] || vs[0];
    if (vs.indexOf(constraint) >= 0) return constraint;
    try { return vs.filter(function (v) { return semverSatisfies(constraint, v); })[0] || null; } catch (e) { return null; }
  }

  function builtinChart(key, def, version) {
    var defaults = parseValuesText(def.values || '');
    return {
      kind: 'builtin', key: key, def: def, name: def.name, version: version, appVersion: appVersionOf(def, version),
      description: def.description || '', valuesText: def.values || '', defaults: defaults.value, defaultsError: defaults.error,
      metadata: chartMetadata(def, version),
    };
  }
  function chartMetadata(def, version) {
    var md = { apiVersion: 'v2', appVersion: appVersionOf(def, version), description: def.description || '', name: def.name, type: 'application', version: version };
    if (def.home) md.home = def.home;
    if (def.icon) md.icon = def.icon;
    if (def.keywords) md.keywords = def.keywords;
    if (def.kubeVersion) md.kubeVersion = def.kubeVersion;
    if (def.sources) md.sources = def.sources;
    if (def.maintainers) md.maintainers = def.maintainers;
    if (def.annotations) md.annotations = def.annotations;
    return md;
  }
  function parseValuesText(text) {
    if (!String(text).trim()) return { value: {} };
    try {
      var docs = KS.yaml.parse(String(text));
      var v = docs[0];
      return { value: isMap(v) ? v : {} };
    } catch (e) { return { value: {}, error: e }; }
  }

  /* Local chart directories (helm create) and packaged archives. */
  function readDir(fs, dir) {
    var files = {};
    (function walk(rel) {
      var names = fs.list(rel ? dir + '/' + rel : dir) || [];
      names.forEach(function (n) {
        var r = rel ? rel + '/' + n : n;
        var full = dir + '/' + r;
        if (fs.isDir(full)) walk(r);
        else { var t = fs.read(full); if (t !== null) files[r] = t; }
      });
    })('');
    return files;
  }
  function localChart(files, ref) {
    if (files['Chart.yaml'] === undefined) return { error: 'Chart.yaml file is missing' };
    var md;
    try { md = KS.yaml.parse(files['Chart.yaml'])[0] || {}; } catch (e) { return { error: 'cannot load Chart.yaml: error converting YAML to JSON: ' + e.message }; }
    if (!md.name) return { error: 'validation: chart.metadata.name is required' };
    if (!md.version) return { error: 'validation: chart.metadata.version is required' };
    var builtinKey = files['.kubesim-chart'] ? files['.kubesim-chart'].trim() : null;
    var vals = parseValuesText(files['values.yaml'] || '');
    var chart = {
      kind: builtinKey && KS.charts.get(builtinKey) ? 'builtin' : 'local', key: builtinKey, def: builtinKey ? KS.charts.get(builtinKey) : null,
      name: md.name, version: String(md.version), appVersion: md.appVersion === undefined ? '' : String(md.appVersion), description: md.description || '',
      valuesText: files['values.yaml'] || '', defaults: vals.value, defaultsError: vals.error, metadata: md, files: files, ref: ref,
    };
    return chart;
  }
  function packArchive(files) { return ARCHIVE_MAGIC + U().b64encode(JSON.stringify(files)); }
  function unpackArchive(text) {
    if (typeof text !== 'string' || text.indexOf(ARCHIVE_MAGIC) !== 0) return null;
    try { return JSON.parse(U().b64decode(text.slice(ARCHIVE_MAGIC.length))); } catch (e) { return null; }
  }
  function archiveFilesForBuiltin(key, def, version) {
    var files = { 'Chart.yaml': KS.yaml.stringify(chartMetadata(def, version)), 'values.yaml': def.values || '', '.kubesim-chart': key + '\n' };
    files['README.md'] = def.readme || ('# ' + def.name + '\n\n' + (def.description || '') + '\n');
    files['templates/NOTES.txt'] = '{{/* NOTES are generated by the chart */}}\n';
    files['.helmignore'] = '.git/\n';
    return files;
  }

  function ociMap() {
    var m = {};
    KS.charts.list().forEach(function (k) { var d = KS.charts.get(k); if (d.oci) m[d.oci.replace(/^oci:\/\//, '')] = k; });
    return m;
  }

  /* Resolve a chart reference. Returns { chart } or { error } (error without the "INSTALLATION FAILED" prefix). */
  function resolveChart(ctx, ref, version) {
    var fs = ctx.fs;
    if (/^oci:\/\//.test(ref)) {
      var path = ref.replace(/^oci:\/\//, '').replace(/:([^/:]+)$/, function (m, t) { version = version || t; return ''; });
      var pushed = (P.state(ctx.cluster).ociPushed || {})[path];
      if (pushed) {
        var pv = version || Object.keys(pushed).sort().pop();
        if (!pushed[pv]) return { error: 'failed to perform "FetchReference" on source: ' + path + ':' + pv + ': not found' };
        var lc = localChart(unpackArchive(pushed[pv]), ref);
        lc.oci = path;
        return lc.error ? { error: lc.error } : { chart: lc, pulled: path + ':' + pv };
      }
      var key = ociMap()[path];
      if (!key) return { error: 'failed to perform "FetchReference" on source: ' + path + ':' + (version || 'latest') + ': not found' };
      var def = KS.charts.get(key), v = pickVersion(def, version);
      if (!v) return { error: 'failed to perform "FetchReference" on source: ' + path + ':' + version + ': not found' };
      var c = builtinChart(key, def, v);
      c.oci = path;
      return { chart: c, pulled: path + ':' + v };
    }
    var abs = fs.resolve(ref);
    if (fs.isDir(abs)) {
      var files = readDir(fs, abs);
      var lch = localChart(files, ref);
      if (lch.error) return { error: lch.error === 'Chart.yaml file is missing' ? 'Chart.yaml file is missing' : lch.error };
      return { chart: lch };
    }
    if (fs.isFile(abs)) {
      var arch = unpackArchive(fs.read(abs));
      if (!arch) return { error: 'file \'' + abs + '\' does not appear to be a gzipped archive; got \'application/octet-stream\'' };
      var ach = localChart(arch, ref);
      return ach.error ? { error: ach.error } : { chart: ach };
    }
    if (/^\.{0,2}\//.test(ref) || ref.indexOf('/') < 0) {
      if (ref.indexOf('/') < 0) return { error: 'non-absolute URLs should be in form of repo_name/path_to_chart, got: ' + ref };
      return { error: 'path "' + ref + '" not found' };
    }
    var parts = ref.split('/');
    var repoName = parts[0], chartName = parts.slice(1).join('/');
    var repo = readRepos(fs).filter(function (r) { return r.name === repoName; })[0];
    if (!repo) return { error: 'repo ' + repoName + ' not found' };
    var hit = chartsAtUrl(repo.url).filter(function (c) { return c.def.name === chartName; })[0];
    if (!hit) return { error: 'chart "' + chartName + '" not found in ' + repoName + ' index. (try \'helm repo update\'): no chart name found' };
    var ver = pickVersion(hit.def, version);
    if (!ver) return { error: 'chart "' + chartName + '" matching ' + version + ' not found in ' + repoName + ' index. (try \'helm repo update\'): improper constraint: ' + version };
    return { chart: builtinChart(hit.key, hit.def, ver) };
  }

  /* =====================================================================
   * Rendering a chart into a release manifest
   * ===================================================================== */

  var KIND_FILE = {
    ServiceAccount: 'serviceaccount', ClusterRole: 'clusterrole', ClusterRoleBinding: 'clusterrolebinding', Role: 'role', RoleBinding: 'rolebinding',
    Deployment: 'deployment', StatefulSet: 'statefulset', DaemonSet: 'daemonset', Service: 'service', ConfigMap: 'configmap', Secret: 'secret',
    Ingress: 'ingress', IngressClass: 'ingressclass', HorizontalPodAutoscaler: 'hpa', PodDisruptionBudget: 'pdb', Job: 'job', CronJob: 'cronjob',
    CustomResourceDefinition: 'crd', NetworkPolicy: 'networkpolicy', PersistentVolumeClaim: 'pvc', Namespace: 'namespace',
  };
  function sourceFor(chart, obj) {
    if (chart.def && typeof chart.def.sourceFor === 'function') { var s = chart.def.sourceFor(obj); if (s) return chart.name + '/' + s; }
    var a = obj.metadata && obj.metadata.annotations;
    if (a && a['kubesim/source']) return chart.name + '/' + a['kubesim/source'];
    return chart.name + '/templates/' + (KIND_FILE[obj.kind] || obj.kind.toLowerCase()) + '.yaml';
  }
  function cleanObj(obj) {
    var o = JSON.parse(JSON.stringify(obj));
    if (o.metadata && o.metadata.annotations) {
      delete o.metadata.annotations['kubesim/source'];
      if (!Object.keys(o.metadata.annotations).length) delete o.metadata.annotations;
    }
    return o;
  }
  function hookEvents(obj) {
    var a = obj && obj.metadata && obj.metadata.annotations;
    if (!a || !a['helm.sh/hook']) return null;
    return String(a['helm.sh/hook']).split(',').map(function (s) { return s.trim(); });
  }

  function templateData(chart, values, release, cluster) {
    var md = chart.metadata || {};
    var chartObj = { Name: chart.name, Version: chart.version, AppVersion: chart.appVersion, Description: chart.description, ApiVersion: md.apiVersion || 'v2', Type: md.type || 'application', Home: md.home || '', Keywords: md.keywords || [], Annotations: md.annotations || {} };
    var apis = {};
    if (cluster && cluster.kinds) (cluster.kinds.all() || []).forEach(function (d) { apis[d.apiVersion] = 1; apis[d.apiVersion + '/' + d.kind] = 1; });
    var mv = /^v(\d+)\.(\d+)/.exec(K8S);
    return {
      Values: values,
      Release: { Name: release.name, Namespace: release.namespace, IsUpgrade: !!release.isUpgrade, IsInstall: !release.isUpgrade, Revision: release.revision, Service: 'Helm' },
      Chart: chartObj,
      Capabilities: {
        KubeVersion: { Version: K8S, Major: mv[1], Minor: mv[2], GitVersion: K8S },
        APIVersions: { Has: function (x) { return !!apis[x] || /^(v1|apps\/v1|batch\/v1|networking\.k8s\.io\/v1|rbac\.authorization\.k8s\.io\/v1|policy\/v1|autoscaling\/v2|storage\.k8s\.io\/v1)(\/.*)?$/.test(x); } },
        HelmVersion: { Version: HELM, GitCommit: HELM_COMMIT, GitTreeState: 'clean', GoVersion: GO },
      },
      Files: filesApi(chart.files || {}),
    };
  }
  function filesApi(files) {
    return {
      Get: function (n) { return files[n] === undefined ? '' : files[n]; },
      GetBytes: function (n) { return files[n] === undefined ? '' : files[n]; },
      Glob: function (pat) { var re = KS.shell && KS.shell.globRegex ? KS.shell.globRegex(pat) : new RegExp('^' + pat.replace(/\./g, '\\.').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$'); var o = {}; Object.keys(files).forEach(function (k) { if (re.test(k)) o[k] = files[k]; }); return filesApi(o); },
      Lines: function (n) { return String(files[n] || '').split('\n'); },
      AsConfig: function () { var o = {}; Object.keys(files).forEach(function (k) { o[k.split('/').pop()] = files[k]; }); return toYaml(o); },
      AsSecrets: function () { var o = {}; Object.keys(files).forEach(function (k) { o[k.split('/').pop()] = U().b64encode(files[k]); }); return toYaml(o); },
    };
  }

  /* Returns { docs: [{ source, text, obj, hook }], crds: [obj], notes } or { error }. */
  function renderChart(chart, values, release, cluster, opts) {
    opts = opts || {};
    try {
      if (chart.kind === 'builtin') {
        var def = chart.def;
        var rel = Object.assign({}, release, { chartVersion: chart.version, appVersion: chart.appVersion });
        var crds = opts.skipCrds || !def.crds ? [] : (def.crds(values, rel, cluster) || []);
        var objs = def.render(values, rel, cluster) || [];
        var docs = objs.map(function (o) {
          var c = cleanObj(o);
          return { source: sourceFor(chart, o), obj: c, text: KS.yaml.stringify(c).replace(/\n$/, ''), hook: hookEvents(c) };
        });
        return { docs: docs, crds: crds, notes: def.notes ? String(def.notes(values, rel) || '') : '' };
      }
      var files = chart.files;
      var tfiles = {};
      Object.keys(files).forEach(function (f) { if (/^templates\//.test(f)) tfiles[f] = files[f]; });
      var data = templateData(chart, values, release, cluster);
      var env = { seed: release.name + '/' + release.revision, now: function () { return cluster ? cluster.now() : 0; }, cluster: cluster, offline: !!opts.offline };
      var out = renderTemplates(chart.name, tfiles, data, env);
      var docsOut = [], notes = '';
      Object.keys(out).sort().forEach(function (full) {
        if (/\/NOTES\.txt$/.test(full)) { notes = out[full]; return; }
        String(out[full]).split(/^---[ \t]*$/m).forEach(function (part) {
          var text = part.replace(/^\s*\n/, '').replace(/\s+$/, '');
          if (!text || !text.replace(/^\s*#.*$/mg, '').trim()) return;
          var obj;
          try { obj = (KS.yaml.parse(text) || [])[0]; }
          catch (e) { throw new TplError('YAML parse error on ' + full + ': error converting YAML to JSON: ' + String(e.message || e).replace(/^yaml: /, 'yaml: ')); }
          if (!obj) return;
          if (!obj.kind || !obj.apiVersion) throw new TplError('YAML parse error on ' + full + ': error unmarshaling JSON: while decoding JSON: Object \'Kind\' is missing in \'' + text.split('\n')[0] + '\'');
          docsOut.push({ source: full, obj: obj, text: text, hook: hookEvents(obj) });
        });
      });
      var crdsOut = [];
      if (!opts.skipCrds) Object.keys(files).filter(function (f) { return /^crds\/.*\.ya?ml$/.test(f); }).sort().forEach(function (f) {
        (KS.yaml.parse(files[f]) || []).forEach(function (o) { if (o) crdsOut.push(o); });
      });
      return { docs: docsOut, crds: crdsOut, notes: notes };
    } catch (e) {
      if (e && e.tplError) return { error: e.message };
      return { error: String((e && e.message) || e) };
    }
  }

  function manifestText(docs) {
    return P.sortForInstall(docs.map(function (d) { return d; }).map(function (d) { d.kind = d.obj.kind; return d; }))
      .map(function (d) { return '---\n# Source: ' + d.source + '\n' + d.text; }).join('\n') + (docs.length ? '\n' : '');
  }
  function sortDocs(docs) {
    var rank = function (d) { var i = P.INSTALL_ORDER.indexOf(d.obj.kind); return i < 0 ? P.INSTALL_ORDER.length : i; };
    return docs.map(function (d, i) { return { d: d, i: i }; }).sort(function (a, b) { return rank(a.d) - rank(b.d) || a.i - b.i; }).map(function (x) { return x.d; });
  }
  function manifestFromDocs(docs) {
    return sortDocs(docs).map(function (d) { return '---\n# Source: ' + d.source + '\n' + d.text; }).join('\n') + (docs.length ? '\n' : '');
  }
  function docsFromManifest(text) {
    var out = [];
    String(text || '').split(/^---[ \t]*$/m).forEach(function (part) {
      var m = /^\s*# Source: (.*)$/m.exec(part);
      var body = part.replace(/^\s*# Source: .*\n/, '').replace(/^\s*\n/, '').replace(/\s+$/, '');
      if (!body.trim()) return;
      try { var o = KS.yaml.parse(body)[0]; if (o) out.push({ source: m ? m[1] : '', obj: o, text: body }); } catch (e) { /* skip unparsable */ }
    });
    return out;
  }

  /* =====================================================================
   * Release storage (Secrets sh.helm.release.v1.<name>.v<rev>)
   * ===================================================================== */

  var relCache = new WeakMap();
  function secretName(name, rev) { return 'sh.helm.release.v1.' + name + '.v' + rev; }
  function decodeRelease(sec) {
    var c = relCache.get(sec.data || sec);
    if (c) return c;
    try {
      var r = JSON.parse(U().b64decode(U().b64decode(sec.data.release)));
      relCache.set(sec.data || sec, r);
      return r;
    } catch (e) { return null; }
  }
  function releases(cluster, ns, name) {
    var sel = 'owner=helm' + (name ? ',name=' + name : '');
    return P.all(cluster, 'Secret', ns === undefined ? null : ns, sel)
      .filter(function (s) { return s.type === 'helm.sh/release.v1' && s.data && s.data.release; })
      .map(decodeRelease).filter(Boolean)
      .sort(function (a, b) { return a.version - b.version; });
  }
  function history(cluster, ns, name) { return releases(cluster, ns, name).filter(function (r) { return r.name === name && r.namespace === ns; }); }
  function current(cluster, ns, name) {
    var h = history(cluster, ns, name);
    var dep = h.filter(function (r) { return r.info.status === 'deployed'; });
    return dep.length ? dep[dep.length - 1] : h[h.length - 1] || null;
  }
  function storeRelease(cluster, rel) {
    var json = JSON.stringify(rel);
    var sec = {
      apiVersion: 'v1', kind: 'Secret', type: 'helm.sh/release.v1',
      metadata: { name: secretName(rel.name, rel.version), namespace: rel.namespace, labels: { modifiedAt: String(Math.floor(cluster.now() / 1000)), name: rel.name, owner: 'helm', status: rel.info.status, version: String(rel.version) } },
      data: { release: U().b64encode(U().b64encode(json)) },
    };
    var live = P.find(cluster, 'Secret', rel.namespace, sec.metadata.name);
    if (live) {
      var r = cluster.update(Object.assign({}, live, { metadata: Object.assign({}, live.metadata, { labels: sec.metadata.labels }), data: sec.data }));
      if (r && !r.ok) return r;
      return r;
    }
    return cluster.create(sec);
  }
  function setStatus(cluster, rel, status, description) {
    rel.info.status = status;
    if (description) rel.info.description = description;
    return storeRelease(cluster, rel);
  }

  /* =====================================================================
   * Applying releases to the cluster
   * ===================================================================== */

  function objKey(o) { return o.kind + '/' + (o.metadata.namespace || '') + '/' + o.metadata.name; }

  function withOwnership(obj, rel) {
    var o = U().clone(obj);
    o.metadata = o.metadata || {};
    o.metadata.labels = Object.assign({}, o.metadata.labels || {}, { 'app.kubernetes.io/managed-by': 'Helm' });
    o.metadata.annotations = Object.assign({}, o.metadata.annotations || {}, { 'meta.helm.sh/release-name': rel.name, 'meta.helm.sh/release-namespace': rel.namespace });
    return o;
  }
  function ownershipError(live, rel, kind) {
    var l = live.metadata.labels || {}, a = live.metadata.annotations || {};
    var errs = [];
    if (l['app.kubernetes.io/managed-by'] !== 'Helm') errs.push('label validation error: missing key "app.kubernetes.io/managed-by": must be set to "Helm"');
    if (a['meta.helm.sh/release-name'] !== rel.name) errs.push(a['meta.helm.sh/release-name'] ? 'annotation validation error: key "meta.helm.sh/release-name" must equal "' + rel.name + '": current value is "' + a['meta.helm.sh/release-name'] + '"' : 'annotation validation error: missing key "meta.helm.sh/release-name": must be set to "' + rel.name + '"');
    if (a['meta.helm.sh/release-namespace'] !== rel.namespace) errs.push(a['meta.helm.sh/release-namespace'] ? 'annotation validation error: key "meta.helm.sh/release-namespace" must equal "' + rel.namespace + '": current value is "' + a['meta.helm.sh/release-namespace'] + '"' : 'annotation validation error: missing key "meta.helm.sh/release-namespace": must be set to "' + rel.namespace + '"');
    if (!errs.length) return null;
    var nsPart = live.metadata.namespace ? ' in namespace "' + live.metadata.namespace + '"' : '';
    return kind + ' "' + live.metadata.name + '"' + nsPart + ' exists and cannot be imported into the current release: invalid ownership metadata; ' + errs.join('; ');
  }

  function placeNs(cluster, obj, ns) {
    var o = U().clone(obj);
    o.metadata = o.metadata || {};
    if (P.isNamespaced(cluster, o)) { if (!o.metadata.namespace) o.metadata.namespace = ns; }
    else delete o.metadata.namespace;
    return o;
  }

  function installCrds(cluster, crds) {
    var created = [];
    for (var i = 0; i < crds.length; i++) {
      var c = crds[i];
      if (!c || c.kind !== 'CustomResourceDefinition') continue;
      if (P.find(cluster, 'CustomResourceDefinition', null, c.metadata.name)) continue;
      var r = cluster.create(c);
      if (r && !r.ok) return { error: 'failed to install CRD ' + c.metadata.name + ': ' + r.status.message };
      created.push(c.metadata.name);
    }
    return { created: created };
  }

  /* Apply a release's manifest (and delete objects the previous release had but this one dropped). */
  function applyRelease(cluster, rel, prevRel, verb) {
    var docs = docsFromManifest(rel.manifest).map(function (d) { d.obj = placeNs(cluster, d.obj, rel.namespace); return d; });
    var prevDocs = prevRel ? docsFromManifest(prevRel.manifest).map(function (d) { d.obj = placeNs(cluster, d.obj, prevRel.namespace); return d; }) : [];
    var prevByKey = {};
    prevDocs.forEach(function (d) { prevByKey[objKey(d.obj)] = d.obj; });
    var sorted = sortDocs(docs);
    for (var i = 0; i < sorted.length; i++) {
      var o = sorted[i].obj;
      if (!P.kindDef(cluster, o)) {
        return { error: 'resource mapping not found for name: "' + o.metadata.name + '" namespace: "' + (P.isNamespaced(cluster, o) ? o.metadata.namespace || '' : '') + '" from "": no matches for kind "' + o.kind + '" in version "' + o.apiVersion + '"\nensure CRDs are installed first' };
      }
      var live = P.find(cluster, o.kind, P.isNamespaced(cluster, o) ? o.metadata.namespace : null, o.metadata.name);
      if (live && !prevByKey[objKey(o)]) {
        var oe = ownershipError(live, rel, o.kind);
        if (oe) return { error: (verb === 'install' ? 'Unable to continue with install: ' : 'Unable to continue with update: ') + oe };
      }
    }
    for (var j = 0; j < sorted.length; j++) {
      var obj = withOwnership(sorted[j].obj, rel);
      var prev = prevByKey[objKey(sorted[j].obj)];
      var r = P.upsert(cluster, obj, { prev: prev ? withOwnership(prev, rel) : null, namespace: rel.namespace });
      if (!r || !r.ok) {
        var msg = r && r.status ? r.status.message : 'unknown error';
        return { error: (r && r.action === 'created' || !P.find(cluster, obj.kind, obj.metadata.namespace || null, obj.metadata.name) ? 'failed to create resource: ' : 'cannot patch "' + obj.metadata.name + '" with kind ' + obj.kind + ': ') + msg };
      }
    }
    var newKeys = {};
    docs.forEach(function (d) { newKeys[objKey(d.obj)] = 1; });
    sortDocs(prevDocs).reverse().forEach(function (d) {
      if (newKeys[objKey(d.obj)]) return;
      if (keepPolicy(d.obj)) return;
      if (P.find(cluster, d.obj.kind, P.isNamespaced(cluster, d.obj) ? d.obj.metadata.namespace : null, d.obj.metadata.name)) P.remove(cluster, d.obj);
    });
    return { ok: true, objects: sorted.map(function (d) { return d.obj; }) };
  }
  function keepPolicy(o) { return o.metadata && o.metadata.annotations && o.metadata.annotations['helm.sh/resource-policy'] === 'keep'; }

  function notReady(cluster, objs) {
    for (var i = 0; i < objs.length; i++) {
      var o = objs[i];
      if (['Deployment', 'StatefulSet', 'DaemonSet', 'Pod', 'PersistentVolumeClaim', 'Service'].indexOf(o.kind) < 0) continue;
      var live = P.find(cluster, o.kind, o.metadata.namespace || null, o.metadata.name);
      if (!live) return { obj: o, message: 'not found' };
      var h = P.health(cluster, live);
      if (!h.ready) return { obj: o, message: h.message };
    }
    return null;
  }

  async function waitReady(ctx, objs, timeoutMs, minMs) {
    var start = ctx.cluster.now();
    while (true) {
      var nr = notReady(ctx.cluster, objs);
      var elapsed = ctx.cluster.now() - start;
      if (!nr && elapsed >= (minMs || 0)) return null;
      if (elapsed >= timeoutMs) return nr || { obj: objs[0], message: 'timed out' };
      var ok = await ctx.sleep(500);
      if (!ok) return { interrupted: true };
    }
  }

  /* =====================================================================
   * CLI
   * ===================================================================== */

  var GLOBAL = {
    bool: ['debug', 'help', 'burst-limit'],
    value: ['namespace', 'kube-context', 'kubeconfig', 'registry-config', 'repository-cache', 'repository-config', 'kube-apiserver', 'kube-as-user', 'kube-token', 'qps', 'color', 'colour', 'content-cache'],
    multi: ['kube-as-group'],
    short: { n: 'namespace', h: 'help' },
  };
  function spec(extra) {
    return {
      bool: GLOBAL.bool.concat(extra.bool || []), value: GLOBAL.value.concat(extra.value || []), multi: GLOBAL.multi.concat(extra.multi || []),
      short: Object.assign({}, GLOBAL.short, extra.short || {}), alias: extra.alias,
    };
  }
  var VALUES_FLAGS = { value: [], multi: ['set', 'set-string', 'set-json', 'set-file', 'set-literal', 'values'], short: { f: 'values' } };
  function merged(a, b) {
    return { bool: (a.bool || []).concat(b.bool || []), value: (a.value || []).concat(b.value || []), multi: (a.multi || []).concat(b.multi || []), short: Object.assign({}, a.short || {}, b.short || {}), alias: Object.assign({}, a.alias || {}, b.alias || {}) };
  }

  function fail(ctx, msg) { ctx.err('Error: ' + msg); return 1; }
  function usageFail(ctx, msg, cmd) { ctx.err('Error: ' + msg); return 1; }

  function nsOf(ctx, f) { return f.opts.namespace || P.namespace(ctx.world); }
  function clusterError(ctx) {
    var u = P.unreachable(ctx.world);
    return u ? 'Kubernetes cluster unreachable: ' + u : null;
  }

  /* Values from -f/--set flags (Helm's MergeValues order). Returns { values } or { error }. */
  function userValues(ctx, f) {
    var base = {};
    var files = f.opts.values || [];
    for (var i = 0; i < files.length; i++) {
      var fv = files[i];
      var text = fv === '-' ? ctx.stdin : ctx.fs.read(fv);
      if (text === null || text === undefined) {
        if (/^https?:\/\//.test(fv)) { text = KS.remote.fetch(fv); if (text === null) return { error: 'failed to fetch ' + fv + ' : 404 Not Found' }; }
        else return { error: 'open ' + fv + ': no such file or directory' };
      }
      var pv = parseValuesText(text);
      if (pv.error) return { error: 'failed to parse ' + fv + ': error converting YAML to JSON: ' + String(pv.error.message || pv.error).replace(/^yaml: /, 'yaml: ') };
      base = mergeMaps(base, pv.value);
    }
    var order = [['set-json', 'json'], ['set', 'set'], ['set-string', 'string'], ['set-file', 'file'], ['set-literal', 'literal']];
    for (var j = 0; j < order.length; j++) {
      var list = f.opts[order[j][0]] || [];
      for (var k = 0; k < list.length; k++) {
        try {
          var arg = list[k];
          if (order[j][1] === 'file') {
            var eq = arg.indexOf('=');
            var body = ctx.fs.read(arg.slice(eq + 1));
            if (body === null) return { error: 'failed parsing --set-file data: open ' + arg.slice(eq + 1) + ': no such file or directory' };
            arg = arg.slice(0, eq + 1) + body;
          }
          parseSet(arg, base, order[j][1]);
        } catch (e) { return { error: 'failed parsing --' + order[j][0] + ' data: ' + e.message }; }
      }
    }
    return { values: base };
  }

  function relNameError(name) {
    if (!name) return 'no name provided';
    if (name.length > 53 || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/.test(name)) {
      return 'release name "' + name + '": invalid release name, must match regex ^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$ and the length must not be longer than 53';
    }
    return null;
  }

  function statusLines(rel, opts) {
    opts = opts || {};
    var out = ['NAME: ' + rel.name];
    if (rel.info.last_deployed) out.push('LAST DEPLOYED: ' + P.ansic(rel.info.last_deployed));
    out.push('NAMESPACE: ' + rel.namespace, 'STATUS: ' + rel.info.status, 'REVISION: ' + rel.version);
    if (opts.showDesc) out.push('DESCRIPTION: ' + rel.info.description);
    var tests = (rel.hooks || []).filter(function (h) { return (h.events || []).indexOf('test') >= 0; });
    if (!tests.length) out.push('TEST SUITE: None');
    tests.forEach(function (h) {
      if (!h.last_run || !h.last_run.started_at) return;
      out.push('TEST SUITE:     ' + h.name, 'Last Started:   ' + P.ansic(h.last_run.started_at), 'Last Completed: ' + P.ansic(h.last_run.completed_at), 'Phase:          ' + h.last_run.phase);
    });
    if (opts.dryRun) {
      out.push('HOOKS:');
      (rel.hooks || []).forEach(function (h) { out.push('---', '# Source: ' + h.path, h.manifest); });
      out.push('MANIFEST:');
      out.push(String(rel.manifest || '').replace(/\n$/, ''));
      out.push('');
    }
    if (rel.info.notes && String(rel.info.notes).trim()) out.push('NOTES:', String(rel.info.notes).trim());
    return out;
  }

  function newRelease(name, ns, chart, config, values, rendered, rev, now) {
    var hooks = rendered.docs.filter(function (d) { return d.hook; }).map(function (d) {
      return { name: d.obj.metadata.name, kind: d.obj.kind, path: d.source, manifest: d.text, events: d.hook, last_run: {} };
    });
    var docs = rendered.docs.filter(function (d) { return !d.hook; });
    return {
      name: name, namespace: ns, version: rev,
      info: { first_deployed: now, last_deployed: now, deleted: '', description: '', status: 'pending-install', notes: rendered.notes || '' },
      chart: { metadata: chart.metadata, values: chart.defaults, key: chart.key || null, ref: chart.ref || null },
      config: config, manifest: manifestFromDocs(docs), hooks: hooks,
    };
  }

  /* ---------- install / upgrade ---------- */

  var INSTALL_FLAGS = merged(VALUES_FLAGS, {
    bool: ['create-namespace', 'wait', 'wait-for-jobs', 'atomic', 'rollback-on-failure', 'generate-name', 'skip-crds', 'devel', 'replace', 'disable-openapi-validation', 'render-subchart-notes', 'dependency-update', 'verify', 'insecure-skip-tls-verify', 'plain-http', 'take-ownership', 'skip-schema-validation', 'hide-notes', 'install', 'reuse-values', 'reset-values', 'reset-then-reuse-values', 'force', 'force-replace', 'force-conflicts', 'cleanup-on-fail', 'no-hooks', 'labels', 'server-side', 'enable-dns', 'hide-secret', 'skip-tests', 'include-crds', 'validate', 'is-upgrade'],
    value: ['version', 'timeout', 'description', 'name-template', 'repo', 'username', 'password', 'output', 'dry-run', 'post-renderer', 'history-max', 'ca-file', 'cert-file', 'key-file', 'keyring', 'kube-version', 'api-versions', 'show-only', 'output-dir', 'release-name'],
    multi: ['show-only'],
    short: { g: 'generate-name', o: 'output', s: 'show-only', i: 'install', a: 'api-versions' },
  });

  function parseInstallArgs(ctx, args) {
    var norm = [];
    for (var i = 0; i < args.length; i++) {
      if (args[i] === '--dry-run') { norm.push('--dry-run=client'); continue; }
      if (args[i] === '--wait' && args[i + 1] && /^(watcher|legacy|hookOnly)$/.test(args[i + 1])) { norm.push('--wait'); i++; continue; }
      if (/^--wait=(watcher|legacy|true)$/.test(args[i])) { norm.push('--wait'); continue; }
      norm.push(args[i]);
    }
    var f = P.parseFlags(norm, spec(INSTALL_FLAGS));
    return f;
  }

  async function cmdInstall(ctx, args, mode) {
    var f = parseInstallArgs(ctx, args);
    var label = mode === 'upgrade' ? 'UPGRADE FAILED' : 'INSTALLATION FAILED';
    if (f.error) return fail(ctx, f.error);
    var o = f.opts;
    var pos = f.pos.slice();
    var name, ref;
    if (o['generate-name']) { ref = pos[0]; name = null; }
    else { name = pos[0]; ref = pos[1]; }
    if (mode !== 'template' && (!ref || pos.length > (o['generate-name'] ? 1 : 2))) {
      if (mode === 'upgrade') return fail(ctx, '"helm upgrade" requires 2 arguments\n\nUsage:  helm upgrade [RELEASE] [CHART] [flags]');
      if (!pos.length) return fail(ctx, 'INSTALLATION FAILED: must either provide a name or specify --generate-name');
      return fail(ctx, '"helm install" requires at most 2 arguments\n\nUsage:  helm install [NAME] [CHART] [flags]');
    }
    if (mode === 'template' && !ref) { ref = name; name = o['release-name'] ? o['release-name'] : 'release-name'; if (!ref) return fail(ctx, '"helm template" requires at least 1 argument\n\nUsage:  helm template [NAME] [CHART] [flags]'); }
    var ns = nsOf(ctx, f);
    var dry = o['dry-run'] && o['dry-run'] !== 'none' ? o['dry-run'] : null;
    var offline = mode === 'template' || dry === 'client';
    if (!offline) { var ce = clusterError(ctx); if (ce) return fail(ctx, (mode === 'upgrade' ? 'UPGRADE FAILED: ' : 'INSTALLATION FAILED: ') + ce); }
    var rc = resolveChart(ctx, ref, o.version);
    if (rc.error) return fail(ctx, (mode === 'template' ? '' : label + ': ') + rc.error);
    if (rc.pulled) { ctx.err('Pulled: ' + rc.pulled); ctx.err('Digest: sha256:' + P.digest('oci:' + rc.pulled, 64)); }
    var chart = rc.chart;
    if (o['generate-name']) name = chart.name + '-' + Math.floor(ctx.cluster.now() / 1000);
    var ne = relNameError(name);
    if (ne) return fail(ctx, (mode === 'template' ? '' : label + ': ') + ne);
    if (chart.defaultsError) return fail(ctx, (mode === 'template' ? '' : label + ': ') + 'cannot load values.yaml: error converting YAML to JSON: ' + chart.defaultsError.message);
    var uv = userValues(ctx, f);
    if (uv.error) return fail(ctx, (mode === 'template' ? '' : label + ': ') + uv.error);
    var c = ctx.cluster;

    var prev = null, hist = [];
    if (mode === 'upgrade' && !offline) {
      hist = history(c, ns, name);
      prev = current(c, ns, name);
      var deployedish = hist.filter(function (r) { return r.info.status === 'deployed' || r.info.status === 'failed' || r.info.status === 'superseded'; });
      if (!hist.length || !deployedish.length || hist[hist.length - 1].info.status === 'uninstalled') {
        if (!o.install) return fail(ctx, 'UPGRADE FAILED: "' + name + '" has no deployed releases');
        ctx.out('Release "' + name + '" does not exist. Installing it now.');
        mode = 'install';
        label = 'INSTALLATION FAILED';
        prev = null;
      } else if (hist[hist.length - 1].info.status.indexOf('pending') === 0) {
        return fail(ctx, 'UPGRADE FAILED: another operation (install/upgrade/rollback) is in progress');
      }
    }
    if (mode === 'install' && !offline) {
      var existing = history(c, ns, name);
      var last = existing[existing.length - 1];
      if (last && last.info.status !== 'uninstalled' && !o.replace) return fail(ctx, 'INSTALLATION FAILED: cannot re-use a name that is still in use');
      if (!P.find(c, 'Namespace', null, ns)) {
        if (o['create-namespace']) {
          var cr = c.create({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: ns, labels: { name: ns } } });
          if (cr && !cr.ok) return fail(ctx, label + ': ' + cr.status.message);
        } else return fail(ctx, 'INSTALLATION FAILED: create: failed to create: namespaces "' + ns + '" not found');
      }
    }

    var config = uv.values;
    if (mode === 'upgrade' && prev) {
      if (o['reuse-values']) config = mergeMaps(prev.config || {}, config);
      else if (o['reset-then-reuse-values']) config = mergeMaps(prev.config || {}, config);
      else if (!o['reset-values'] && !Object.keys(config).length) config = prev.config || {};
    }
    var warns = [];
    var values = coalesce(chart.defaults, config, function (w) { warns.push(w); });
    warns.forEach(function (w) { ctx.err(w); });
    var rev = mode === 'upgrade' && hist.length ? hist[hist.length - 1].version + 1 : (mode === 'install' ? (history(c, ns, name).slice(-1)[0] || { version: 0 }).version + 1 : 1);
    if (offline) rev = mode === 'upgrade' && hist.length ? rev : 1;
    var release = { name: name, namespace: ns, revision: rev, isUpgrade: mode === 'upgrade' };
    var rendered = renderChart(chart, values, release, c, { skipCrds: o['skip-crds'], offline: offline });
    if (rendered.error) return fail(ctx, (mode === 'template' ? '' : label + ': ') + rendered.error);
    var now = c.now();
    var rel = newRelease(name, ns, chart, config, values, rendered, rev, now);
    if (prev) rel.info.first_deployed = prev.info.first_deployed;

    if (mode === 'template') return printTemplate(ctx, chart, rendered, f);
    if (dry) {
      rel.info.status = mode === 'upgrade' ? 'pending-upgrade' : 'pending-install';
      rel.info.description = 'Dry run complete';
      if (mode === 'upgrade') ctx.out('Release "' + name + '" has been upgraded. Happy Helming!');
      statusLines(rel, { dryRun: true }).forEach(function (l) { ctx.out(l); });
      return 0;
    }

    if (mode === 'install' && rendered.crds.length) {
      var ic = installCrds(c, rendered.crds);
      if (ic.error) return fail(ctx, label + ': ' + ic.error);
      if (ic.created.length) await ctx.sleep(300);
    }
    if (mode === 'upgrade') rel.info.status = 'pending-upgrade';
    var sr = storeRelease(c, rel);
    if (sr && !sr.ok) return fail(ctx, label + ': create: failed to create: ' + sr.status.message);
    await runHooks(ctx, rel, mode === 'upgrade' ? 'pre-upgrade' : 'pre-install');
    var ar = applyRelease(c, rel, prev, mode);
    if (ar.error) {
      rel.info.status = 'failed';
      rel.info.description = 'Release "' + name + '" failed: ' + ar.error;
      storeRelease(c, rel);
      if (o.atomic || o['rollback-on-failure']) await atomicUndo(ctx, rel, prev, mode);
      return fail(ctx, label + ': ' + ar.error);
    }
    if (o.wait || o.atomic || o['rollback-on-failure']) {
      var timeout = U().parseDuration(o.timeout || '5m0s');
      var wr = await waitReady(ctx, ar.objects, isNaN(timeout) ? 300000 : timeout, (chart.def && chart.def.waitMs) || 0);
      if (wr && !wr.interrupted) {
        var m = 'resource not ready, name: ' + wr.obj.metadata.name + ', kind: ' + wr.obj.kind + ', status: InProgress\ncontext deadline exceeded';
        rel.info.status = 'failed';
        rel.info.description = 'Release "' + name + '" failed: ' + m;
        storeRelease(c, rel);
        if (o.atomic || o['rollback-on-failure']) await atomicUndo(ctx, rel, prev, mode);
        return fail(ctx, label + ': ' + m);
      }
      if (wr && wr.interrupted) return 130;
    }
    await runHooks(ctx, rel, mode === 'upgrade' ? 'post-upgrade' : 'post-install');
    if (prev) hist.forEach(function (h) { if (h.info.status === 'deployed') setStatus(c, h, 'superseded'); });
    rel.info.status = 'deployed';
    rel.info.description = mode === 'upgrade' ? 'Upgrade complete' : 'Install complete';
    rel.info.last_deployed = c.now();
    storeRelease(c, rel);
    if (o['history-max'] !== '0') pruneHistory(c, ns, name, parseInt(o['history-max'] || '10', 10));
    if (o.output === 'json' || o.output === 'yaml') { printRelease(ctx, rel, o.output); return 0; }
    if (mode === 'upgrade') ctx.out('Release "' + name + '" has been upgraded. Happy Helming!');
    var lines = statusLines(rel);
    if (o['hide-notes']) lines = lines.slice(0, lines.indexOf('NOTES:') >= 0 ? lines.indexOf('NOTES:') : lines.length);
    lines.forEach(function (l) { ctx.out(l); });
    return 0;
  }

  function pruneHistory(c, ns, name, max) {
    if (!(max > 0)) return;
    var h = history(c, ns, name);
    var extra = h.length - max;
    for (var i = 0; i < extra; i++) if (h[i].info.status !== 'deployed') c.delete('Secret', ns, secretName(name, h[i].version), {});
  }

  async function atomicUndo(ctx, rel, prev, mode) {
    var c = ctx.cluster;
    if (mode === 'install' || !prev) {
      docsFromManifest(rel.manifest).reverse().forEach(function (d) { var o = placeNs(c, d.obj, rel.namespace); if (P.find(c, o.kind, o.metadata.namespace || null, o.metadata.name)) P.remove(c, o); });
      history(c, rel.namespace, rel.name).forEach(function (h) { c.delete('Secret', rel.namespace, secretName(h.name, h.version), {}); });
      return;
    }
    var rb = U().clone(prev);
    rb.version = rel.version + 1;
    rb.info = Object.assign({}, prev.info, { status: 'deployed', description: 'Rollback to ' + prev.version, last_deployed: c.now() });
    applyRelease(c, rb, rel, 'upgrade');
    setStatus(c, rel, 'superseded');
    storeRelease(c, rb);
  }

  async function runHooks(ctx, rel, event) {
    var c = ctx.cluster;
    var hooks = (rel.hooks || []).filter(function (h) { return (h.events || []).indexOf(event) >= 0; });
    for (var i = 0; i < hooks.length; i++) {
      var h = hooks[i];
      var obj = placeNs(c, KS.yaml.parse(h.manifest)[0], rel.namespace);
      var pol = (obj.metadata.annotations || {})['helm.sh/hook-delete-policy'] || 'before-hook-creation';
      if (/before-hook-creation/.test(pol) && P.find(c, obj.kind, obj.metadata.namespace || null, obj.metadata.name)) P.remove(c, obj);
      h.last_run = { started_at: c.now(), phase: 'Running' };
      var r = c.create(obj);
      if (r && !r.ok) { h.last_run.phase = 'Failed'; continue; }
      if (obj.kind === 'Job' || obj.kind === 'Pod') {
        var start = c.now();
        while (c.now() - start < 60000) {
          var live = P.find(c, obj.kind, obj.metadata.namespace, obj.metadata.name);
          var done = live && (obj.kind === 'Pod' ? /Succeeded|Failed/.test(live.status && live.status.phase) : P.health(c, live).status !== 'Progressing');
          if (done) break;
          if (!(await ctx.sleep(500))) break;
        }
      }
      h.last_run.completed_at = c.now();
      h.last_run.phase = 'Succeeded';
      if (/hook-succeeded/.test(pol)) P.remove(c, obj);
    }
  }

  function printTemplate(ctx, chart, rendered, f) {
    var docs = rendered.docs.slice();
    if (f.opts['skip-tests']) docs = docs.filter(function (d) { return !(d.hook && d.hook.indexOf('test') >= 0); });
    var show = f.opts['show-only'];
    if (show && show.length) {
      var picked = docs.filter(function (d) { return show.some(function (s) { return d.source === chart.name + '/' + s || d.source.slice(chart.name.length + 1) === s; }); });
      if (!picked.length) return fail(ctx, 'could not find template ' + show[0] + ' in chart');
      docs = picked;
    }
    var crdText = f.opts['include-crds'] ? rendered.crds.map(function (o) { return '---\n# Source: ' + chart.name + '/crds/' + o.metadata.name + '.yaml\n' + KS.yaml.stringify(o).replace(/\n$/, ''); }) : [];
    var hooks = docs.filter(function (d) { return d.hook; });
    var plain = docs.filter(function (d) { return !d.hook; });
    var text = crdText.concat(sortDocs(plain).map(function (d) { return '---\n# Source: ' + d.source + '\n' + d.text; }))
      .concat(hooks.map(function (d) { return '---\n# Source: ' + d.source + '\n' + d.text; })).join('\n');
    if (f.opts['output-dir']) {
      docs.forEach(function (d) {
        var p = f.opts['output-dir'] + '/' + d.source;
        ctx.fs.mkdir(p.replace(/\/[^/]+$/, ''), { parents: true });
        ctx.fs.write(p, '---\n# Source: ' + d.source + '\n' + d.text + '\n');
        ctx.out('wrote ' + p);
      });
      return 0;
    }
    if (text) ctx.out(text);
    return 0;
  }

  function printRelease(ctx, rel, fmt) {
    var o = { name: rel.name, info: { first_deployed: P.rfc3339(rel.info.first_deployed), last_deployed: P.rfc3339(rel.info.last_deployed), deleted: '', description: rel.info.description, status: rel.info.status, notes: rel.info.notes },
      config: rel.config, manifest: rel.manifest, version: rel.version, namespace: rel.namespace };
    ctx.out(fmt === 'json' ? JSON.stringify(o) : KS.yaml.stringify(o).replace(/\n$/, ''));
  }

  /* ---------- rollback / uninstall / test ---------- */

  async function cmdRollback(ctx, args) {
    var f = P.parseFlags(args, spec({ bool: ['wait', 'wait-for-jobs', 'force', 'no-hooks', 'recreate-pods', 'cleanup-on-fail', 'dry-run'], value: ['timeout', 'history-max'] }));
    if (f.error) return fail(ctx, f.error);
    var name = f.pos[0];
    if (!name) return fail(ctx, '"helm rollback" requires at least 1 argument\n\nUsage:  helm rollback <RELEASE> [REVISION] [flags]');
    var ce = clusterError(ctx);
    if (ce) return fail(ctx, ce);
    var c = ctx.cluster, ns = nsOf(ctx, f);
    var hist = history(c, ns, name);
    if (!hist.length) return fail(ctx, 'release: not found');
    var cur = hist[hist.length - 1];
    var toRev = f.pos[1] ? parseInt(f.pos[1], 10) : 0;
    var target = toRev ? hist.filter(function (r) { return r.version === toRev; })[0] : hist.filter(function (r) { return r.version < cur.version && /deployed|superseded/.test(r.info.status); }).slice(-1)[0];
    if (!target) return fail(ctx, toRev ? 'release has no ' + toRev + ' version' : 'release has no ' + (cur.version - 1) + ' version');
    var deployed = current(c, ns, name);
    var rel = U().clone(target);
    rel.version = cur.version + 1;
    rel.info = { first_deployed: cur.info.first_deployed, last_deployed: c.now(), deleted: '', description: 'Rollback to ' + target.version, status: 'pending-rollback', notes: target.info.notes };
    storeRelease(c, rel);
    var ar = applyRelease(c, rel, deployed, 'upgrade');
    if (ar.error) { setStatus(c, rel, 'failed', 'Rollback "' + name + '" failed: ' + ar.error); return fail(ctx, ar.error); }
    if (f.opts.wait) {
      var wr = await waitReady(ctx, ar.objects, U().parseDuration(f.opts.timeout || '5m0s') || 300000, 0);
      if (wr && wr.interrupted) return 130;
    }
    hist.forEach(function (h) { if (h.info.status === 'deployed') setStatus(c, h, 'superseded'); });
    rel.info.status = 'deployed';
    storeRelease(c, rel);
    ctx.out('Rollback was a success! Happy Helming!');
    return 0;
  }

  async function cmdUninstall(ctx, args) {
    var f = P.parseFlags(args, spec({ bool: ['keep-history', 'dry-run', 'no-hooks', 'wait', 'ignore-not-found'], value: ['timeout', 'cascade', 'description'] }));
    if (f.error) return fail(ctx, f.error);
    if (!f.pos.length) return fail(ctx, '"helm uninstall" requires at least 1 argument\n\nUsage:  helm uninstall RELEASE_NAME [...] [flags]');
    var ce = clusterError(ctx);
    if (ce) return fail(ctx, ce);
    var c = ctx.cluster, ns = nsOf(ctx, f);
    for (var i = 0; i < f.pos.length; i++) {
      var name = f.pos[i];
      var hist = history(c, ns, name);
      var cur = hist[hist.length - 1];
      if (!cur || cur.info.status === 'uninstalled') {
        if (f.opts['ignore-not-found']) continue;
        return fail(ctx, 'uninstall: Release not loaded: ' + name + ': release: not found');
      }
      if (f.opts['dry-run']) { ctx.out('release "' + name + '" uninstalled'); continue; }
      var kept = [];
      sortDocs(docsFromManifest(cur.manifest)).reverse().forEach(function (d) {
        var o = placeNs(c, d.obj, ns);
        if (keepPolicy(o)) { kept.push('[' + o.kind + '] ' + o.metadata.name); return; }
        if (P.find(c, o.kind, P.isNamespaced(c, o) ? o.metadata.namespace : null, o.metadata.name)) P.remove(c, o);
      });
      (cur.hooks || []).forEach(function (h) {
        var o = placeNs(c, KS.yaml.parse(h.manifest)[0], ns);
        if (P.find(c, o.kind, o.metadata.namespace || null, o.metadata.name)) P.remove(c, o);
      });
      if (f.opts['keep-history']) {
        cur.info.deleted = c.now();
        setStatus(c, cur, 'uninstalled', 'Uninstallation complete');
      } else hist.forEach(function (h) { c.delete('Secret', ns, secretName(name, h.version), {}); });
      if (kept.length) { ctx.out('These resources were kept due to the resource policy:'); kept.forEach(function (k) { ctx.out(k); }); ctx.out(''); }
      if (f.opts.wait) await ctx.sleep(2000);
      ctx.out('release "' + name + '" uninstalled');
    }
    return 0;
  }

  async function cmdTest(ctx, args) {
    var f = P.parseFlags(args, spec({ bool: ['logs', 'hide-notes'], value: ['timeout'], multi: ['filter'] }));
    if (f.error) return fail(ctx, f.error);
    var name = f.pos[0];
    if (!name) return fail(ctx, '"helm test" requires 1 argument\n\nUsage:  helm test [RELEASE] [flags]');
    var ce = clusterError(ctx);
    if (ce) return fail(ctx, ce);
    var c = ctx.cluster, ns = nsOf(ctx, f);
    var rel = current(c, ns, name);
    if (!rel) return fail(ctx, 'release: not found');
    var tests = (rel.hooks || []).filter(function (h) { return (h.events || []).indexOf('test') >= 0; });
    var failed = null;
    for (var i = 0; i < tests.length; i++) {
      var h = tests[i];
      var obj = placeNs(c, KS.yaml.parse(h.manifest)[0], ns);
      if (P.find(c, obj.kind, ns, obj.metadata.name)) { P.remove(c, obj); await ctx.sleep(1500); }
      h.last_run = { started_at: c.now(), phase: 'Running' };
      var r = c.create(obj);
      if (r && !r.ok) { h.last_run.phase = 'Failed'; failed = h; continue; }
      var start = c.now(), phase = 'Running';
      while (c.now() - start < 60000) {
        var live = P.find(c, 'Pod', ns, obj.metadata.name);
        phase = live && live.status && live.status.phase;
        if (phase === 'Succeeded' || phase === 'Failed') break;
        if (!(await ctx.sleep(500))) return 130;
      }
      h.last_run.completed_at = c.now();
      h.last_run.phase = phase === 'Succeeded' ? 'Succeeded' : 'Failed';
      if (h.last_run.phase !== 'Succeeded') failed = h;
    }
    storeRelease(c, rel);
    statusLines(rel).forEach(function (l) { if (!(f.opts['hide-notes'] && l === 'NOTES:')) ctx.out(l); });
    if (f.opts.logs) tests.forEach(function (h) {
      var lr = c.logs(ns, h.name, {});
      ctx.out('POD LOGS: ' + h.name);
      ((lr && lr.lines) || []).forEach(function (l) { ctx.out(typeof l === 'string' ? l : l.text); });
    });
    if (failed) return fail(ctx, 'pod ' + failed.name + ' failed');
    return 0;
  }

  /* ---------- list / status / history / get ---------- */

  function cmdList(ctx, args) {
    var f = P.parseFlags(args, spec({ bool: ['all-namespaces', 'all', 'deployed', 'failed', 'pending', 'superseded', 'uninstalled', 'uninstalling', 'short', 'no-headers', 'date', 'reverse', 'time-format'], value: ['output', 'filter', 'max', 'offset', 'selector', 'time-format'], short: { A: 'all-namespaces', a: 'all', q: 'short', o: 'output', m: 'max', d: 'date', r: 'reverse', l: 'selector' }, alias: { 'all-namespace': 'all-namespaces' } }));
    if (f.error) return fail(ctx, f.error);
    var ce = clusterError(ctx);
    if (ce) return fail(ctx, ce);
    var c = ctx.cluster, o = f.opts;
    var ns = o['all-namespaces'] ? null : nsOf(ctx, f);
    var byName = {};
    releases(c, ns === null ? null : ns).forEach(function (r) {
      var k = r.namespace + '/' + r.name;
      if (!byName[k] || byName[k].version < r.version) byName[k] = r;
    });
    var want = ['deployed', 'failed', 'pending', 'superseded', 'uninstalled', 'uninstalling'].filter(function (s) { return o[s]; });
    var rows = Object.keys(byName).map(function (k) { return byName[k]; }).filter(function (r) {
      var st = r.info.status;
      if (o.all) return true;
      if (want.length) return want.some(function (w) { return st.indexOf(w) === 0 || (w === 'pending' && /^pending/.test(st)); });
      return st === 'deployed' || st === 'failed';
    });
    if (o.filter) { var re = new RegExp(o.filter); rows = rows.filter(function (r) { return re.test(r.name); }); }
    rows.sort(function (a, b) { return o.date ? a.info.last_deployed - b.info.last_deployed : (a.name < b.name ? -1 : a.name > b.name ? 1 : 0); });
    if (o.reverse) rows.reverse();
    if (o.output === 'json' || o.output === 'yaml') {
      var arr = rows.map(function (r) { return { name: r.name, namespace: r.namespace, revision: String(r.version), updated: P.goTime(r.info.last_deployed, r.name), status: r.info.status, chart: r.chart.metadata.name + '-' + r.chart.metadata.version, app_version: r.chart.metadata.appVersion || '' }; });
      ctx.out(o.output === 'json' ? JSON.stringify(arr) : KS.yaml.stringify(arr).replace(/\n$/, ''));
      return 0;
    }
    if (o.short) { rows.forEach(function (r) { ctx.out(r.name); }); return 0; }
    var table = [['NAME', 'NAMESPACE', 'REVISION', 'UPDATED', 'STATUS', 'CHART', 'APP VERSION']];
    rows.forEach(function (r) { table.push([r.name, r.namespace, String(r.version), P.goTime(r.info.last_deployed, r.name), r.info.status, r.chart.metadata.name + '-' + r.chart.metadata.version, r.chart.metadata.appVersion || '']); });
    if (o['no-headers']) table.shift();
    P.uitable(table).forEach(function (l) { ctx.out(l); });
    return 0;
  }

  function findRelease(ctx, f, label) {
    var name = f.pos[0];
    if (!name) return { error: '"helm ' + label + '" requires 1 argument\n\nUsage:  helm ' + label + ' RELEASE_NAME [flags]' };
    var ce = clusterError(ctx);
    if (ce) return { error: ce };
    var ns = nsOf(ctx, f);
    var hist = history(ctx.cluster, ns, name);
    if (!hist.length) return { error: 'release: not found' };
    if (f.opts.revision) {
      var r = hist.filter(function (h) { return h.version === parseInt(f.opts.revision, 10); })[0];
      return r ? { rel: r, hist: hist } : { error: 'release: not found' };
    }
    return { rel: hist[hist.length - 1], hist: hist };
  }

  function cmdStatus(ctx, args) {
    var f = P.parseFlags(args, spec({ bool: ['show-desc', 'show-resources'], value: ['output', 'revision'], short: { o: 'output' } }));
    if (f.error) return fail(ctx, f.error);
    var r = findRelease(ctx, f, 'status');
    if (r.error) return fail(ctx, r.error);
    if (f.opts.output === 'json' || f.opts.output === 'yaml') { printRelease(ctx, r.rel, f.opts.output); return 0; }
    var lines = statusLines(r.rel, { showDesc: f.opts['show-desc'] });
    if (f.opts['show-resources']) {
      var idx = lines.indexOf('NOTES:');
      var res = ['RESOURCES:'];
      var byKind = {};
      docsFromManifest(r.rel.manifest).forEach(function (d) { var o = placeNs(ctx.cluster, d.obj, r.rel.namespace); (byKind[o.kind] = byKind[o.kind] || []).push(o); });
      Object.keys(byKind).sort().forEach(function (k) {
        var def = P.kindDef(ctx.cluster, byKind[k][0]);
        res.push('==> ' + (def ? def.apiVersion : byKind[k][0].apiVersion) + '/' + k);
        var tr = [['NAME', 'AGE']];
        byKind[k].forEach(function (o) { var live = P.find(ctx.cluster, o.kind, o.metadata.namespace || null, o.metadata.name); tr.push([o.metadata.name, live ? U().age(ctx.cluster.now() - U().parseTime(live.metadata.creationTimestamp)) : '<unknown>']); });
        U().table(tr).forEach(function (l) { res.push(l); });
        res.push('');
      });
      lines.splice(idx >= 0 ? idx : lines.length, 0, res.join('\n'));
    }
    lines.forEach(function (l) { ctx.out(l); });
    return 0;
  }

  function cmdHistory(ctx, args) {
    var f = P.parseFlags(args, spec({ value: ['output', 'max'], short: { o: 'output' } }));
    if (f.error) return fail(ctx, f.error);
    var r = findRelease(ctx, f, 'history');
    if (r.error) return fail(ctx, r.error);
    var hist = r.hist.slice(-(parseInt(f.opts.max || '256', 10)));
    if (f.opts.output === 'json' || f.opts.output === 'yaml') {
      var arr = hist.map(function (h) { return { revision: h.version, updated: P.rfc3339(h.info.last_deployed), status: h.info.status, chart: h.chart.metadata.name + '-' + h.chart.metadata.version, app_version: h.chart.metadata.appVersion || '', description: h.info.description }; });
      ctx.out(f.opts.output === 'json' ? JSON.stringify(arr) : KS.yaml.stringify(arr).replace(/\n$/, ''));
      return 0;
    }
    var rows = [['REVISION', 'UPDATED', 'STATUS', 'CHART', 'APP VERSION', 'DESCRIPTION']];
    hist.forEach(function (h) { rows.push([String(h.version), P.ansic(h.info.last_deployed), h.info.status, h.chart.metadata.name + '-' + h.chart.metadata.version, h.chart.metadata.appVersion || '', h.info.description]); });
    P.uitable(rows).forEach(function (l) { ctx.out(l); });
    return 0;
  }

  function cmdGet(ctx, args) {
    var what = args[0];
    var f = P.parseFlags(args.slice(1), spec({ bool: ['all'], value: ['output', 'revision', 'template'], short: { o: 'output', a: 'all' } }));
    if (f.error) return fail(ctx, f.error);
    if (['values', 'manifest', 'notes', 'all', 'hooks', 'metadata'].indexOf(what) < 0) {
      ctx.out('This command consists of multiple subcommands which can be used to\nget extended information about the release, including:\n\n- The values used to generate the release\n- The generated manifest file\n- The notes provided by the chart of the release\n- The hooks associated with the release\n- The metadata of the release\n\nUsage:\n  helm get [command]\n\nAvailable Commands:\n  all         download all information for a named release\n  hooks       download all hooks for a named release\n  manifest    download the manifest for a named release\n  metadata    This command fetches metadata for a given release\n  notes       download the notes for a named release\n  values      download the values file for a named release');
      return what ? 1 : 0;
    }
    var r = findRelease(ctx, f, 'get ' + what);
    if (r.error) return fail(ctx, r.error);
    var rel = r.rel;
    if (what === 'values') {
      var vals = f.opts.all ? coalesce(rel.chart.values || {}, rel.config || {}) : rel.config;
      if (f.opts.output === 'json') { ctx.out(goJson(vals || {})); return 0; }
      if (f.opts.output === 'yaml') { ctx.out(toYaml(vals || {})); return 0; }
      ctx.out(f.opts.all ? 'COMPUTED VALUES:' : 'USER-SUPPLIED VALUES:');
      ctx.out(vals && Object.keys(vals).length ? toYaml(vals) : 'null');
      return 0;
    }
    if (what === 'manifest') { ctx.out(String(rel.manifest).replace(/\n$/, '')); return 0; }
    if (what === 'notes') { if (rel.info.notes) { ctx.out('NOTES:'); ctx.out(String(rel.info.notes).replace(/\n$/, '')); } return 0; }
    if (what === 'hooks') { (rel.hooks || []).forEach(function (h) { ctx.out('---\n# Source: ' + h.path + '\n' + h.manifest); }); return 0; }
    if (what === 'metadata') {
      var md = rel.chart.metadata;
      var m = { name: rel.name, chart: md.name, version: md.version, appVersion: md.appVersion || '', namespace: rel.namespace, revision: rel.version, status: rel.info.status, deployedAt: P.rfc3339(rel.info.last_deployed) };
      if (f.opts.output === 'json') { ctx.out(JSON.stringify(m)); return 0; }
      if (f.opts.output === 'yaml') { ctx.out(KS.yaml.stringify(m).replace(/\n$/, '')); return 0; }
      ['NAME: ' + m.name, 'CHART: ' + m.chart, 'VERSION: ' + m.version, 'APP_VERSION: ' + m.appVersion, 'ANNOTATIONS: ', 'DEPENDENCIES: ', 'NAMESPACE: ' + m.namespace, 'REVISION: ' + m.revision, 'STATUS: ' + m.status, 'DEPLOYED_AT: ' + m.deployedAt].forEach(function (l) { ctx.out(l); });
      return 0;
    }
    var lines = statusLines(rel).filter(function (l) { return l.indexOf('NOTES:') !== 0; });
    var notesAt = statusLines(rel).indexOf('NOTES:');
    lines = statusLines(rel).slice(0, notesAt >= 0 ? notesAt : undefined);
    lines.forEach(function (l) { ctx.out(l); });
    ctx.out('USER-SUPPLIED VALUES:');
    ctx.out(rel.config && Object.keys(rel.config).length ? toYaml(rel.config) : 'null');
    ctx.out('');
    ctx.out('COMPUTED VALUES:');
    ctx.out(toYaml(coalesce(rel.chart.values || {}, rel.config || {})));
    ctx.out('');
    ctx.out('HOOKS:');
    (rel.hooks || []).forEach(function (h) { ctx.out('---\n# Source: ' + h.path + '\n' + h.manifest); });
    ctx.out('MANIFEST:');
    ctx.out(String(rel.manifest).replace(/\n$/, ''));
    if (rel.info.notes) { ctx.out(''); ctx.out('NOTES:'); ctx.out(String(rel.info.notes).trim()); }
    return 0;
  }

  /* ---------- repo / search / show / pull / push ---------- */

  async function cmdRepo(ctx, args) {
    var sub = args[0];
    var fs = ctx.fs;
    if (sub === 'add') {
      var f = P.parseFlags(args.slice(1), spec({ bool: ['force-update', 'insecure-skip-tls-verify', 'pass-credentials', 'password-stdin', 'allow-deprecated-repos', 'no-update'], value: ['username', 'password', 'ca-file', 'cert-file', 'key-file', 'timeout'] }));
      if (f.error) return fail(ctx, f.error);
      var name = f.pos[0], url = f.pos[1];
      if (!name || !url) return fail(ctx, '"helm repo add" requires 2 arguments\n\nUsage:  helm repo add [NAME] [URL] [flags]');
      if (/^oci:\/\//.test(url)) return fail(ctx, 'OCI Helm repository URL is not supported: ' + url + '; use "helm pull oci://..." or "helm install ... oci://..." instead');
      if (/\//.test(name)) return fail(ctx, 'repository name (' + name + ') contains \'/\', please specify a different name without \'/\'');
      var repos = readRepos(fs);
      var ex = repos.filter(function (r) { return r.name === name; })[0];
      if (ex && !f.opts['force-update']) {
        if (normUrl(ex.url) === normUrl(url)) { ctx.out('"' + name + '" already exists with the same configuration, skipping'); return 0; }
        return fail(ctx, 'repository name (' + name + ') already exists, please specify a different name');
      }
      await ctx.sleep(600);
      if (!knownRepoUrl(url)) return fail(ctx, 'looks like "' + url + '" is not a valid chart repository or cannot be reached: failed to fetch ' + url.replace(/\/+$/, '') + '/index.yaml : 404 Not Found');
      repos = repos.filter(function (r) { return r.name !== name; }).concat([{ name: name, url: url }]);
      writeRepos(fs, repos);
      fs.mkdir(HOME + '/.cache/helm/repository', { parents: true });
      fs.write(HOME + '/.cache/helm/repository/' + name + '-index.yaml', 'apiVersion: v1\nentries:\n' + chartsAtUrl(url).map(function (c) { return '  ' + c.def.name + ':\n' + versionsOf(c.def).map(function (v) { return '  - name: ' + c.def.name + '\n    version: ' + v + '\n    appVersion: ' + appVersionOf(c.def, v); }).join('\n'); }).join('\n') + '\ngenerated: "' + P.rfc3339(ctx.cluster.now()) + '"\n');
      fs.write(HOME + '/.cache/helm/repository/' + name + '-charts.txt', chartsAtUrl(url).map(function (c) { return c.def.name; }).join('\n') + '\n');
      ctx.out('"' + name + '" has been added to your repositories');
      return 0;
    }
    if (sub === 'update' || sub === 'up') {
      var f2 = P.parseFlags(args.slice(1), spec({ bool: ['fail-on-repo-update-fail'], value: ['timeout'] }));
      if (f2.error) return fail(ctx, f2.error);
      var rs = readRepos(fs);
      if (!rs.length) return fail(ctx, 'no repositories found. You must add one before updating');
      if (f2.pos.length) {
        var missing = f2.pos.filter(function (n) { return !rs.some(function (r) { return r.name === n; }); });
        if (missing.length) return fail(ctx, 'no repositories found matching \'' + missing.join(', ') + '\'.  Nothing will be updated');
        rs = rs.filter(function (r) { return f2.pos.indexOf(r.name) >= 0; });
      }
      ctx.out('Hang tight while we grab the latest from your chart repositories...');
      for (var i = 0; i < rs.length; i++) {
        await ctx.sleep(350);
        if (knownRepoUrl(rs[i].url)) ctx.out('...Successfully got an update from the "' + rs[i].name + '" chart repository');
        else ctx.out('...Unable to get an update from the "' + rs[i].name + '" chart repository (' + rs[i].url + '):\n\tfailed to fetch ' + rs[i].url + '/index.yaml : 404 Not Found');
      }
      ctx.out('Update Complete. ⎈Happy Helming!⎈');
      return 0;
    }
    if (sub === 'list' || sub === 'ls') {
      var f3 = P.parseFlags(args.slice(1), spec({ value: ['output'], short: { o: 'output' } }));
      var list = readRepos(fs);
      if (!list.length) return fail(ctx, 'no repositories to show');
      if (f3.opts.output === 'json') { ctx.out(JSON.stringify(list.map(function (r) { return { name: r.name, url: r.url }; }))); return 0; }
      if (f3.opts.output === 'yaml') { ctx.out(KS.yaml.stringify(list.map(function (r) { return { name: r.name, url: r.url }; })).replace(/\n$/, '')); return 0; }
      P.uitable([['NAME', 'URL']].concat(list.map(function (r) { return [r.name, r.url]; }))).forEach(function (l) { ctx.out(l); });
      return 0;
    }
    if (sub === 'remove' || sub === 'rm') {
      var names = args.slice(1);
      if (!names.length) return fail(ctx, 'need at least one argument, name of chart repository');
      var cur = readRepos(fs);
      for (var j = 0; j < names.length; j++) {
        if (!cur.some(function (r) { return r.name === names[j]; })) return fail(ctx, 'no repo named "' + names[j] + '" found');
        cur = cur.filter(function (r) { return r.name !== names[j]; });
        writeRepos(fs, cur);
        fs.remove(HOME + '/.cache/helm/repository/' + names[j] + '-index.yaml');
        ctx.out('"' + names[j] + '" has been removed from your repositories');
      }
      return 0;
    }
    if (sub === 'index') return 0;
    ctx.out('This command consists of multiple subcommands to interact with chart repositories.\n\nIt can be used to add, remove, list, and index chart repositories.\n\nUsage:\n  helm repo [command]\n\nAvailable Commands:\n  add         add a chart repository\n  index       generate an index file given a directory containing packaged charts\n  list        list chart repositories\n  remove      remove one or more chart repositories\n  update      update information of available charts locally from chart repositories');
    return sub ? 1 : 0;
  }

  function cmdSearch(ctx, args) {
    var where = args[0];
    var f = P.parseFlags(args.slice(1), spec({ bool: ['versions', 'devel', 'regexp', 'fail-on-no-result', 'list-repo-url'], value: ['version', 'output', 'max-col-width', 'endpoint'], short: { l: 'versions', r: 'regexp', o: 'output' } }));
    if (f.error) return fail(ctx, f.error);
    var term = (f.pos[0] || '').toLowerCase();
    var width = parseInt(f.opts['max-col-width'] || '50', 10);
    if (where === 'hub') {
      var rows = [['URL', 'CHART VERSION', 'APP VERSION', 'DESCRIPTION']];
      KS.charts.list().forEach(function (k) {
        var d = KS.charts.get(k), v = versionsOf(d)[0];
        if (term && (k + ' ' + (d.description || '')).toLowerCase().indexOf(term) < 0) return;
        rows.push(['https://artifacthub.io/packages/helm/' + (d.repo || k.split('/')[0]) + '/' + d.name, v, appVersionOf(d, v), d.description || '']);
      });
      if (rows.length === 1) { ctx.out('No results found'); return f.opts['fail-on-no-result'] ? 1 : 0; }
      P.uitable(rows, width).forEach(function (l) { ctx.out(l); });
      return 0;
    }
    if (where !== 'repo') {
      ctx.out('Search provides the ability to search for Helm charts in the various places\nthey can be stored including the Artifact Hub and repositories you have added.\nUse search subcommands to search different locations for charts.\n\nUsage:\n  helm search [command]\n\nAvailable Commands:\n  hub         search for charts in the Artifact Hub or your own hub instance\n  repo        search repositories for a keyword in charts');
      return where ? 1 : 0;
    }
    var repos = readRepos(ctx.fs);
    if (!repos.length) return fail(ctx, 'no repositories configured');
    var out = [['NAME', 'CHART VERSION', 'APP VERSION', 'DESCRIPTION']];
    repos.forEach(function (r) {
      chartsAtUrl(r.url).forEach(function (c) {
        var full = r.name + '/' + c.def.name;
        var hay = (full + ' ' + (c.def.description || '') + ' ' + (c.def.keywords || []).join(' ')).toLowerCase();
        if (term && (f.opts.regexp ? !new RegExp(term).test(hay) : hay.indexOf(term) < 0)) return;
        var vs = versionsOf(c.def);
        if (f.opts.version) { try { vs = vs.filter(function (v) { return semverSatisfies(f.opts.version, v); }); } catch (e) { vs = []; } }
        if (!f.opts.versions) vs = vs.slice(0, 1);
        vs.forEach(function (v) { out.push([full, v, appVersionOf(c.def, v), c.def.description || '']); });
      });
    });
    out = [out[0]].concat(out.slice(1).sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; }));
    if (out.length === 1) { ctx.out('No results found'); return f.opts['fail-on-no-result'] ? 1 : 0; }
    if (f.opts.output === 'json') { ctx.out(JSON.stringify(out.slice(1).map(function (r) { return { name: r[0], version: r[1], app_version: r[2], description: r[3] }; }))); return 0; }
    P.uitable(out, width).forEach(function (l) { ctx.out(l); });
    return 0;
  }

  function cmdShow(ctx, args) {
    var what = args[0];
    if (['values', 'chart', 'readme', 'all', 'crds'].indexOf(what) < 0) {
      ctx.out('This command consists of multiple subcommands to display information about a chart\n\nUsage:\n  helm show [command]\n\nAliases:\n  show, inspect\n\nAvailable Commands:\n  all         show all information of the chart\n  chart       show the chart\'s definition\n  crds        show the chart\'s CRDs\n  readme      show the chart\'s README\n  values      show the chart\'s values');
      return what ? 1 : 0;
    }
    var f = P.parseFlags(args.slice(1), spec({ bool: ['devel', 'verify', 'insecure-skip-tls-verify', 'plain-http'], value: ['version', 'repo', 'jsonpath', 'username', 'password'] }));
    if (f.error) return fail(ctx, f.error);
    if (!f.pos[0]) return fail(ctx, '"helm show ' + what + '" requires 1 argument\n\nUsage:  helm show ' + what + ' [CHART] [flags]');
    var rc = resolveChart(ctx, f.pos[0], f.opts.version);
    if (rc.error) return fail(ctx, rc.error);
    if (rc.pulled) { ctx.err('Pulled: ' + rc.pulled); ctx.err('Digest: sha256:' + P.digest('oci:' + rc.pulled, 64)); }
    var ch = rc.chart;
    var chartYaml = ch.files && ch.files['Chart.yaml'] && ch.kind === 'local' ? KS.yaml.stringify(sortKeysDeep(ch.metadata)).replace(/\n$/, '') : KS.yaml.stringify(sortKeysDeep(ch.metadata)).replace(/\n$/, '');
    var readme = ch.files && ch.files['README.md'] ? ch.files['README.md'] : (ch.def && ch.def.readme) || '';
    var crds = ch.kind === 'builtin' && ch.def.crds ? ch.def.crds(ch.defaults, { name: 'release-name', namespace: 'default' }, null) : [];
    if (what === 'values') {
      if (f.opts.jsonpath) { ctx.out(U().jsonPath(ch.defaults, f.opts.jsonpath)); return 0; }
      ctx.out(String(ch.valuesText).replace(/\n$/, ''));
      return 0;
    }
    if (what === 'chart') { ctx.out(chartYaml); return 0; }
    if (what === 'readme') { ctx.out(readme.replace(/\n$/, '')); return 0; }
    if (what === 'crds') { ctx.out(crds.map(function (o) { return '---\n' + KS.yaml.stringify(o).replace(/\n$/, ''); }).join('\n')); return 0; }
    ctx.out(chartYaml);
    ctx.out('---');
    ctx.out(String(ch.valuesText).replace(/\n$/, ''));
    ctx.out('');
    ctx.out('---');
    ctx.out(readme.replace(/\n$/, ''));
    return 0;
  }

  async function cmdPull(ctx, args) {
    var f = P.parseFlags(args, spec({ bool: ['untar', 'devel', 'verify', 'prov', 'insecure-skip-tls-verify', 'plain-http', 'pass-credentials'], value: ['version', 'destination', 'untardir', 'repo', 'username', 'password', 'ca-file', 'keyring'], short: { d: 'destination' } }));
    if (f.error) return fail(ctx, f.error);
    var ref = f.pos[0];
    if (!ref) return fail(ctx, '"helm pull" requires at least 1 argument\n\nUsage:  helm pull [chart URL | repo/chartname] [...] [flags]');
    if (!/^oci:\/\//.test(ref) && ref.indexOf('/') < 0) return fail(ctx, 'non-absolute URLs should be in form of repo_name/path_to_chart, got: ' + ref);
    var rc = resolveChart(ctx, ref, f.opts.version);
    if (rc.error) return fail(ctx, rc.error);
    await ctx.sleep(500);
    var ch = rc.chart;
    var files = ch.files ? ch.files : archiveFilesForBuiltin(ch.key, ch.def, ch.version);
    var dest = f.opts.destination || '.';
    if (f.opts.untar) {
      var dir = (f.opts.untardir ? f.opts.untardir + '/' : dest + '/') + ch.name;
      if (ctx.fs.exists(dir)) return fail(ctx, 'failed to untar: a file or directory with the name ' + dir.replace(/^\.\//, '') + ' already exists');
      Object.keys(files).forEach(function (p) { var full = dir + '/' + p; ctx.fs.mkdir(full.replace(/\/[^/]+$/, ''), { parents: true }); ctx.fs.write(full, files[p]); });
    } else {
      ctx.fs.write(dest + '/' + ch.name + '-' + ch.version + '.tgz', packArchive(files));
    }
    if (rc.pulled) { ctx.out('Pulled: ' + rc.pulled); ctx.out('Digest: sha256:' + P.digest('oci:' + rc.pulled, 64)); }
    return 0;
  }

  function cmdPush(ctx, args) {
    var f = P.parseFlags(args, spec({ bool: ['insecure-skip-tls-verify', 'plain-http'], value: ['ca-file', 'cert-file', 'key-file', 'username', 'password'] }));
    if (f.error) return fail(ctx, f.error);
    var file = f.pos[0], remote = f.pos[1];
    if (!file || !remote) return fail(ctx, '"helm push" requires 2 arguments\n\nUsage:  helm push [chart] [remote] [flags]');
    if (!/^oci:\/\//.test(remote)) return fail(ctx, 'scheme prefix missing from remote (e.g. "oci://")');
    var arch = unpackArchive(ctx.fs.read(file));
    if (!arch) return fail(ctx, ctx.fs.exists(file) ? 'file \'' + file + '\' does not appear to be a gzipped archive' : 'stat ' + file + ': no such file or directory');
    var ch = localChart(arch, file);
    if (ch.error) return fail(ctx, ch.error);
    var path = remote.replace(/^oci:\/\//, '').replace(/\/+$/, '') + '/' + ch.name;
    var st = P.state(ctx.cluster);
    st.ociPushed = st.ociPushed || {};
    st.ociPushed[path] = st.ociPushed[path] || {};
    st.ociPushed[path][ch.version] = ctx.fs.read(file);
    ctx.out('Pushed: ' + path + ':' + ch.version);
    ctx.out('Digest: sha256:' + P.digest('oci:' + path + ch.version, 64));
    return 0;
  }

  /* ---------- create / lint / package ---------- */

  function scaffold(name) {
    var N = name;
    var files = {};
    files['.helmignore'] = '# Patterns to ignore when building packages.\n# This supports shell glob matching, relative path matching, and\n# negation (prefixed with !). Only one pattern per line.\n.DS_Store\n# Common VCS dirs\n.git/\n.gitignore\n.bzr/\n.bzrignore\n.hg/\n.hgignore\n.svn/\n# Common backup files\n*.swp\n*.bak\n*.tmp\n*.orig\n*~\n# Various IDEs\n.project\n.idea/\n*.tmproj\n.vscode/\n';
    files['Chart.yaml'] = 'apiVersion: v2\nname: ' + N + '\ndescription: A Helm chart for Kubernetes\n\n# A chart can be either an \'application\' or a \'library\' chart.\n#\n# Application charts are a collection of templates that can be packaged into versioned archives\n# to be deployed.\n#\n# Library charts provide useful utilities or functions for the chart developer. They\'re included as\n# a dependency of application charts to inject those utilities and functions into the rendering\n# pipeline. Library charts do not define any templates and therefore cannot be deployed.\ntype: application\n\n# This is the chart version. This version number should be incremented each time you make changes\n# to the chart and its templates, including the app version.\n# Versions are expected to follow Semantic Versioning (https://semver.org/)\nversion: 0.1.0\n\n# This is the version number of the application being deployed. This version number should be\n# incremented each time you make changes to the application. Versions are not expected to\n# follow Semantic Versioning. They should reflect the version the application is using.\n# It is recommended to use it with quotes.\nappVersion: "1.16.0"\n';
    files['values.yaml'] = '# Default values for ' + N + '.\n# This is a YAML-formatted file.\n# Declare variables to be passed into your templates.\n\n# This will set the replicaset count more information can be found here: https://kubernetes.io/docs/concepts/workloads/controllers/replicaset/\nreplicaCount: 1\n\n# This sets the container image more information can be found here: https://kubernetes.io/docs/concepts/containers/images/\nimage:\n  repository: nginx\n  # This sets the pull policy for images.\n  pullPolicy: IfNotPresent\n  # Overrides the image tag whose default is the chart appVersion.\n  tag: ""\n\n# This is for the secrets for pulling an image from a private repository more information can be found here: https://kubernetes.io/docs/tasks/configure-pod-container/pull-image-private-registry/\nimagePullSecrets: []\n# This is to override the chart name.\nnameOverride: ""\nfullnameOverride: ""\n\n# This section builds out the service account more information can be found here: https://kubernetes.io/docs/concepts/security/service-accounts/\nserviceAccount:\n  # Specifies whether a service account should be created\n  create: true\n  # Automatically mount a ServiceAccount\'s API credentials?\n  automount: true\n  # Annotations to add to the service account\n  annotations: {}\n  # The name of the service account to use.\n  # If not set and create is true, a name is generated using the fullname template\n  name: ""\n\n# This is for setting Kubernetes Annotations to a Pod.\n# For more information checkout: https://kubernetes.io/docs/concepts/overview/working-with-objects/annotations/\npodAnnotations: {}\n# This is for setting Kubernetes Labels to a Pod.\n# For more information checkout: https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/\npodLabels: {}\n\npodSecurityContext: {}\n  # fsGroup: 2000\n\nsecurityContext: {}\n  # capabilities:\n  #   drop:\n  #   - ALL\n  # readOnlyRootFilesystem: true\n  # runAsNonRoot: true\n  # runAsUser: 1000\n\n# This is for setting up a service more information can be found here: https://kubernetes.io/docs/concepts/services-networking/service/\nservice:\n  # This sets the service type more information can be found here: https://kubernetes.io/docs/concepts/services-networking/service/#publishing-services-service-types\n  type: ClusterIP\n  # This sets the ports more information can be found here: https://kubernetes.io/docs/concepts/services-networking/service/#field-spec-ports\n  port: 80\n\n# This block is for setting up the ingress for more information can be found here: https://kubernetes.io/docs/concepts/services-networking/ingress/\ningress:\n  enabled: false\n  className: ""\n  annotations: {}\n    # kubernetes.io/ingress.class: nginx\n    # kubernetes.io/tls-acme: "true"\n  hosts:\n    - host: chart-example.local\n      paths:\n        - path: /\n          pathType: ImplementationSpecific\n  tls: []\n  #  - secretName: chart-example-tls\n  #    hosts:\n  #      - chart-example.local\n\n# -- Expose the service via gateway-api HTTPRoute\n# Requires Gateway API resources and suitable controller installed within the cluster\n# (see: https://gateway-api.sigs.k8s.io/guides/)\nhttpRoute:\n  # HTTPRoute enabled.\n  enabled: false\n  # HTTPRoute annotations.\n  annotations: {}\n  # Which Gateways this Route is attached to.\n  parentRefs:\n  - name: gateway\n    sectionName: http\n    # namespace: default\n  # Hostnames matching HTTP header.\n  hostnames:\n  - chart-example.local\n  # List of rules and filters applied.\n  rules:\n  - matches:\n    - path:\n        type: PathPrefix\n        value: /headers\n  #   filters:\n  #   - type: RequestHeaderModifier\n  #     requestHeaderModifier:\n  #       set:\n  #       - name: My-Overwrite-Header\n  #         value: this-is-the-only-value\n  #       remove:\n  #       - User-Agent\n  # - matches:\n  #   - path:\n  #       type: PathPrefix\n  #       value: /echo\n  #     headers:\n  #     - name: version\n  #       value: v2\n\nresources: {}\n  # We usually recommend not to specify default resources and to leave this as a conscious\n  # choice for the user. This also increases chances charts run on environments with little\n  # resources, such as Minikube. If you do want to specify resources, uncomment the following\n  # lines, adjust them as necessary, and remove the curly braces after \'resources:\'.\n  # limits:\n  #   cpu: 100m\n  #   memory: 128Mi\n  # requests:\n  #   cpu: 100m\n  #   memory: 128Mi\n\n# This is to setup the liveness and readiness probes more information can be found here: https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/\nlivenessProbe:\n  httpGet:\n    path: /\n    port: http\nreadinessProbe:\n  httpGet:\n    path: /\n    port: http\n\n# This section is for setting up autoscaling more information can be found here: https://kubernetes.io/docs/concepts/workloads/autoscaling/\nautoscaling:\n  enabled: false\n  minReplicas: 1\n  maxReplicas: 100\n  targetCPUUtilizationPercentage: 80\n  # targetMemoryUtilizationPercentage: 80\n\n# Additional volumes on the output Deployment definition.\nvolumes: []\n# - name: foo\n#   secret:\n#     secretName: mysecret\n#     optional: false\n\n# Additional volumeMounts on the output Deployment definition.\nvolumeMounts: []\n# - name: foo\n#   mountPath: "/etc/foo"\n#   readOnly: true\n\nnodeSelector: {}\n\ntolerations: []\n\naffinity: {}\n';
    files['templates/NOTES.txt'] = '1. Get the application URL by running these commands:\n{{- if .Values.httpRoute.enabled }}\n{{- if .Values.httpRoute.hostnames }}\n  export APP_HOSTNAME={{ .Values.httpRoute.hostnames | first }}\n{{- else }}\n  export APP_HOSTNAME=$(kubectl get --namespace {{(first .Values.httpRoute.parentRefs).namespace | default .Release.Namespace }} gateway/{{ (first .Values.httpRoute.parentRefs).name }} -o jsonpath="{.spec.listeners[0].hostname}")\n  {{- end }}\n{{- if and .Values.httpRoute.rules (first .Values.httpRoute.rules).matches (first (first .Values.httpRoute.rules).matches).path.value }}\n  echo "Visit http://$APP_HOSTNAME{{ (first (first .Values.httpRoute.rules).matches).path.value }} to use your application"\n\n  NOTE: Your HTTPRoute depends on the listener configuration of your gateway and your HTTPRoute rules.\n  The rules can be set for path, method, header and query parameters.\n  You can check the gateway configuration with \'kubectl get --namespace {{(first .Values.httpRoute.parentRefs).namespace | default .Release.Namespace }} gateway/{{ (first .Values.httpRoute.parentRefs).name }} -o yaml\'\n{{- end }}\n{{- else if .Values.ingress.enabled }}\n{{- range $host := .Values.ingress.hosts }}\n  {{- range .paths }}\n  http{{ if $.Values.ingress.tls }}s{{ end }}://{{ $host.host }}{{ .path }}\n  {{- end }}\n{{- end }}\n{{- else if contains "NodePort" .Values.service.type }}\n  export NODE_PORT=$(kubectl get --namespace {{ .Release.Namespace }} -o jsonpath="{.spec.ports[0].nodePort}" services {{ include "' + N + '.fullname" . }})\n  export NODE_IP=$(kubectl get nodes --namespace {{ .Release.Namespace }} -o jsonpath="{.items[0].status.addresses[0].address}")\n  echo http://$NODE_IP:$NODE_PORT\n{{- else if contains "LoadBalancer" .Values.service.type }}\n     NOTE: It may take a few minutes for the LoadBalancer IP to be available.\n           You can watch its status by running \'kubectl get --namespace {{ .Release.Namespace }} svc -w {{ include "' + N + '.fullname" . }}\'\n  export SERVICE_IP=$(kubectl get svc --namespace {{ .Release.Namespace }} {{ include "' + N + '.fullname" . }} --template "{{"{{ range (index .status.loadBalancer.ingress 0) }}{{.}}{{ end }}"}}")\n  echo http://$SERVICE_IP:{{ .Values.service.port }}\n{{- else if contains "ClusterIP" .Values.service.type }}\n  export POD_NAME=$(kubectl get pods --namespace {{ .Release.Namespace }} -l "app.kubernetes.io/name={{ include "' + N + '.name" . }},app.kubernetes.io/instance={{ .Release.Name }}" -o jsonpath="{.items[0].metadata.name}")\n  export CONTAINER_PORT=$(kubectl get pod --namespace {{ .Release.Namespace }} $POD_NAME -o jsonpath="{.spec.containers[0].ports[0].containerPort}")\n  echo "Visit http://127.0.0.1:8080 to use your application"\n  kubectl --namespace {{ .Release.Namespace }} port-forward $POD_NAME 8080:$CONTAINER_PORT\n{{- end }}\n';
    files['templates/_helpers.tpl'] = '{{/*\nExpand the name of the chart.\n*/}}\n{{- define "' + N + '.name" -}}\n{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}\n{{- end }}\n\n{{/*\nCreate a default fully qualified app name.\nWe truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).\nIf release name contains chart name it will be used as a full name.\n*/}}\n{{- define "' + N + '.fullname" -}}\n{{- if .Values.fullnameOverride }}\n{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}\n{{- else }}\n{{- $name := default .Chart.Name .Values.nameOverride }}\n{{- if contains $name .Release.Name }}\n{{- .Release.Name | trunc 63 | trimSuffix "-" }}\n{{- else }}\n{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}\n{{- end }}\n{{- end }}\n{{- end }}\n\n{{/*\nCreate chart name and version as used by the chart label.\n*/}}\n{{- define "' + N + '.chart" -}}\n{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}\n{{- end }}\n\n{{/*\nCommon labels\n*/}}\n{{- define "' + N + '.labels" -}}\nhelm.sh/chart: {{ include "' + N + '.chart" . }}\n{{ include "' + N + '.selectorLabels" . }}\n{{- if .Chart.AppVersion }}\napp.kubernetes.io/version: {{ .Chart.AppVersion | quote }}\n{{- end }}\napp.kubernetes.io/managed-by: {{ .Release.Service }}\n{{- end }}\n\n{{/*\nSelector labels\n*/}}\n{{- define "' + N + '.selectorLabels" -}}\napp.kubernetes.io/name: {{ include "' + N + '.name" . }}\napp.kubernetes.io/instance: {{ .Release.Name }}\n{{- end }}\n\n{{/*\nCreate the name of the service account to use\n*/}}\n{{- define "' + N + '.serviceAccountName" -}}\n{{- if .Values.serviceAccount.create }}\n{{- default (include "' + N + '.fullname" .) .Values.serviceAccount.name }}\n{{- else }}\n{{- default "default" .Values.serviceAccount.name }}\n{{- end }}\n{{- end }}\n';
    files['templates/deployment.yaml'] = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ include "' + N + '.fullname" . }}\n  labels:\n    {{- include "' + N + '.labels" . | nindent 4 }}\nspec:\n  {{- if not .Values.autoscaling.enabled }}\n  replicas: {{ .Values.replicaCount }}\n  {{- end }}\n  selector:\n    matchLabels:\n      {{- include "' + N + '.selectorLabels" . | nindent 6 }}\n  template:\n    metadata:\n      {{- with .Values.podAnnotations }}\n      annotations:\n        {{- toYaml . | nindent 8 }}\n      {{- end }}\n      labels:\n        {{- include "' + N + '.labels" . | nindent 8 }}\n        {{- with .Values.podLabels }}\n        {{- toYaml . | nindent 8 }}\n        {{- end }}\n    spec:\n      {{- with .Values.imagePullSecrets }}\n      imagePullSecrets:\n        {{- toYaml . | nindent 8 }}\n      {{- end }}\n      serviceAccountName: {{ include "' + N + '.serviceAccountName" . }}\n      {{- with .Values.podSecurityContext }}\n      securityContext:\n        {{- toYaml . | nindent 8 }}\n      {{- end }}\n      containers:\n        - name: {{ .Chart.Name }}\n          {{- with .Values.securityContext }}\n          securityContext:\n            {{- toYaml . | nindent 12 }}\n          {{- end }}\n          image: "{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}"\n          imagePullPolicy: {{ .Values.image.pullPolicy }}\n          ports:\n            - name: http\n              containerPort: {{ .Values.service.port }}\n              protocol: TCP\n          {{- with .Values.livenessProbe }}\n          livenessProbe:\n            {{- toYaml . | nindent 12 }}\n          {{- end }}\n          {{- with .Values.readinessProbe }}\n          readinessProbe:\n            {{- toYaml . | nindent 12 }}\n          {{- end }}\n          {{- with .Values.resources }}\n          resources:\n            {{- toYaml . | nindent 12 }}\n          {{- end }}\n          {{- with .Values.volumeMounts }}\n          volumeMounts:\n            {{- toYaml . | nindent 12 }}\n          {{- end }}\n      {{- with .Values.volumes }}\n      volumes:\n        {{- toYaml . | nindent 8 }}\n      {{- end }}\n      {{- with .Values.nodeSelector }}\n      nodeSelector:\n        {{- toYaml . | nindent 8 }}\n      {{- end }}\n      {{- with .Values.affinity }}\n      affinity:\n        {{- toYaml . | nindent 8 }}\n      {{- end }}\n      {{- with .Values.tolerations }}\n      tolerations:\n        {{- toYaml . | nindent 8 }}\n      {{- end }}\n';
    files['templates/hpa.yaml'] = '{{- if .Values.autoscaling.enabled }}\napiVersion: autoscaling/v2\nkind: HorizontalPodAutoscaler\nmetadata:\n  name: {{ include "' + N + '.fullname" . }}\n  labels:\n    {{- include "' + N + '.labels" . | nindent 4 }}\nspec:\n  scaleTargetRef:\n    apiVersion: apps/v1\n    kind: Deployment\n    name: {{ include "' + N + '.fullname" . }}\n  minReplicas: {{ .Values.autoscaling.minReplicas }}\n  maxReplicas: {{ .Values.autoscaling.maxReplicas }}\n  metrics:\n    {{- if .Values.autoscaling.targetCPUUtilizationPercentage }}\n    - type: Resource\n      resource:\n        name: cpu\n        target:\n          type: Utilization\n          averageUtilization: {{ .Values.autoscaling.targetCPUUtilizationPercentage }}\n    {{- end }}\n    {{- if .Values.autoscaling.targetMemoryUtilizationPercentage }}\n    - type: Resource\n      resource:\n        name: memory\n        target:\n          type: Utilization\n          averageUtilization: {{ .Values.autoscaling.targetMemoryUtilizationPercentage }}\n    {{- end }}\n{{- end }}\n';
    files['templates/httproute.yaml'] = '{{- if .Values.httpRoute.enabled -}}\n{{- $fullName := include "' + N + '.fullname" . -}}\n{{- $svcPort := .Values.service.port -}}\napiVersion: gateway.networking.k8s.io/v1\nkind: HTTPRoute\nmetadata:\n  name: {{ $fullName }}\n  labels:\n    {{- include "' + N + '.labels" . | nindent 4 }}\n  {{- with .Values.httpRoute.annotations }}\n  annotations:\n    {{- toYaml . | nindent 4 }}\n  {{- end }}\nspec:\n  parentRefs:\n    {{- with .Values.httpRoute.parentRefs }}\n    {{- toYaml . | nindent 4 }}\n    {{- end }}\n  {{- with .Values.httpRoute.hostnames }}\n  hostnames:\n    {{- toYaml . | nindent 4 }}\n  {{- end }}\n  rules:\n    {{- range .Values.httpRoute.rules }}\n    {{- with .matches }}\n    - matches:\n      {{- toYaml . | nindent 8 }}\n    {{- end }}\n    {{- with .filters }}\n      filters:\n      {{- toYaml . | nindent 8 }}\n    {{- end }}\n      backendRefs:\n        - name: {{ $fullName }}\n          port: {{ $svcPort }}\n          weight: 1\n    {{- end }}\n{{- end }}\n';
    files['templates/ingress.yaml'] = '{{- if .Values.ingress.enabled -}}\napiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata:\n  name: {{ include "' + N + '.fullname" . }}\n  labels:\n    {{- include "' + N + '.labels" . | nindent 4 }}\n  {{- with .Values.ingress.annotations }}\n  annotations:\n    {{- toYaml . | nindent 4 }}\n  {{- end }}\nspec:\n  {{- with .Values.ingress.className }}\n  ingressClassName: {{ . }}\n  {{- end }}\n  {{- if .Values.ingress.tls }}\n  tls:\n    {{- range .Values.ingress.tls }}\n    - hosts:\n        {{- range .hosts }}\n        - {{ . | quote }}\n        {{- end }}\n      secretName: {{ .secretName }}\n    {{- end }}\n  {{- end }}\n  rules:\n    {{- range .Values.ingress.hosts }}\n    - host: {{ .host | quote }}\n      http:\n        paths:\n          {{- range .paths }}\n          - path: {{ .path }}\n            {{- with .pathType }}\n            pathType: {{ . }}\n            {{- end }}\n            backend:\n              service:\n                name: {{ include "' + N + '.fullname" $ }}\n                port:\n                  number: {{ $.Values.service.port }}\n          {{- end }}\n    {{- end }}\n{{- end }}\n';
    files['templates/service.yaml'] = 'apiVersion: v1\nkind: Service\nmetadata:\n  name: {{ include "' + N + '.fullname" . }}\n  labels:\n    {{- include "' + N + '.labels" . | nindent 4 }}\nspec:\n  type: {{ .Values.service.type }}\n  ports:\n    - port: {{ .Values.service.port }}\n      targetPort: http\n      protocol: TCP\n      name: http\n  selector:\n    {{- include "' + N + '.selectorLabels" . | nindent 4 }}\n';
    files['templates/serviceaccount.yaml'] = '{{- if .Values.serviceAccount.create -}}\napiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: {{ include "' + N + '.serviceAccountName" . }}\n  labels:\n    {{- include "' + N + '.labels" . | nindent 4 }}\n  {{- with .Values.serviceAccount.annotations }}\n  annotations:\n    {{- toYaml . | nindent 4 }}\n  {{- end }}\nautomountServiceAccountToken: {{ .Values.serviceAccount.automount }}\n{{- end }}\n';
    files['templates/tests/test-connection.yaml'] = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: "{{ include "' + N + '.fullname" . }}-test-connection"\n  labels:\n    {{- include "' + N + '.labels" . | nindent 4 }}\n  annotations:\n    "helm.sh/hook": test\nspec:\n  containers:\n    - name: wget\n      image: busybox\n      command: [\'wget\']\n      args: [\'{{ include "' + N + '.fullname" . }}:{{ .Values.service.port }}\']\n  restartPolicy: Never\n';
    return files;
  }
  KS.helmScaffold = scaffold;

  function cmdCreate(ctx, args) {
    var f = P.parseFlags(args, spec({ value: ['starter'], short: { p: 'starter' } }));
    if (f.error) return fail(ctx, f.error);
    var path = f.pos[0];
    if (!path) return fail(ctx, '"helm create" requires 1 argument\n\nUsage:  helm create NAME [flags]');
    var name = path.replace(/\/+$/, '').split('/').pop();
    if (!/^[a-zA-Z0-9._-]+$/.test(name) || /^[._]/.test(name)) return fail(ctx, 'chart name must match the regular expression "^[a-zA-Z0-9._-]+$" and cannot start with a dot or underscore, got "' + name + '"');
    ctx.out('Creating ' + path);
    var files = scaffold(name);
    ctx.fs.mkdir(path + '/charts', { parents: true });
    Object.keys(files).forEach(function (p) {
      var full = path + '/' + p;
      if (ctx.fs.exists(full)) ctx.err('WARNING: File "' + full + '" already exists. Overwriting.');
      ctx.fs.mkdir(full.replace(/\/[^/]+$/, ''), { parents: true });
      ctx.fs.write(full, files[p]);
    });
    return 0;
  }

  function lintChart(ctx, path, f) {
    var msgs = [], failed = false;
    var abs = ctx.fs.resolve(path);
    var files = ctx.fs.isDir(abs) ? readDir(ctx.fs, abs) : unpackArchive(ctx.fs.read(abs));
    if (!files) return { msgs: ['[ERROR] Chart.yaml: file does not exist', '[ERROR] templates/: no template files found'], failed: true };
    if (files['Chart.yaml'] === undefined) return { msgs: ['[ERROR] Chart.yaml: file does not exist', '[ERROR] templates/: chart metadata is missing these dependencies: Chart.yaml file is missing'], failed: true };
    var md = null;
    try { md = KS.yaml.parse(files['Chart.yaml'])[0] || {}; } catch (e) { msgs.push('[ERROR] Chart.yaml: unable to parse YAML\n\terror converting YAML to JSON: ' + e.message); failed = true; }
    if (md) {
      if (!md.name) { msgs.push('[ERROR] Chart.yaml: name is required'); failed = true; }
      if (!md.version) { msgs.push('[ERROR] Chart.yaml: version is required'); failed = true; }
      else if (!semverParse(md.version)) { msgs.push('[ERROR] Chart.yaml: version \'' + md.version + '\' is not a valid SemVer'); failed = true; }
      if (!md.apiVersion) { msgs.push('[ERROR] Chart.yaml: apiVersion is required. The value must be either "v1" or "v2"'); failed = true; }
      if (md.name && path.replace(/\/+$/, '').split('/').pop() !== md.name && ctx.fs.isDir(abs)) msgs.push('[ERROR] Chart.yaml: directory name (' + path.replace(/\/+$/, '').split('/').pop() + ') and chart name (' + md.name + ') must match');
      if (!md.icon) msgs.push('[INFO] Chart.yaml: icon is recommended');
    }
    var vals = parseValuesText(files['values.yaml'] || '');
    if (vals.error) { msgs.push('[ERROR] values.yaml: unable to parse YAML: error converting YAML to JSON: ' + vals.error.message); failed = true; }
    if (md && md.name && md.version && !vals.error) {
      var ch = localChart(files, path);
      var uv = f ? userValues(ctx, f) : { values: {} };
      if (uv.error) { msgs.push('[ERROR] values: ' + uv.error); failed = true; }
      var values = coalesce(ch.defaults, uv.values || {});
      var r = renderChart(ch, values, { name: 'test-release', namespace: 'test-namespace', revision: 1, isUpgrade: false }, ctx.cluster, { offline: true });
      if (r.error) {
        var m = /^(?:template: )?(?:parse error at \()?([^:()]+\/templates\/[^:()]+)/.exec(r.error);
        msgs.push('[ERROR] templates/: ' + r.error.replace(/^YAML parse error on [^:]+: /, ''));
        if (m && /YAML parse error/.test(r.error)) msgs[msgs.length - 1] = '[ERROR] ' + m[1].replace(/^[^/]+\//, '') + ': unable to parse YAML: ' + r.error.replace(/^YAML parse error on [^:]+: /, '');
        failed = true;
      } else {
        r.docs.forEach(function (d) {
          if (d.obj.metadata && d.obj.metadata.name && /[A-Z_]/.test(d.obj.metadata.name)) { msgs.push('[ERROR] ' + d.source.replace(/^[^/]+\//, '') + ': object name does not conform to Kubernetes naming requirements: "' + d.obj.metadata.name + '": metadata.name: Invalid value: "' + d.obj.metadata.name + '": a lowercase RFC 1123 subdomain must consist of lower case alphanumeric characters, \'-\' or \'.\', and must start and end with an alphanumeric character'); failed = true; }
        });
      }
    }
    return { msgs: msgs, failed: failed };
  }

  function cmdLint(ctx, args) {
    var f = P.parseFlags(args, spec(merged(VALUES_FLAGS, { bool: ['strict', 'with-subcharts', 'quiet', 'skip-schema-validation'], value: ['kube-version'] })));
    if (f.error) return fail(ctx, f.error);
    var paths = f.pos.length ? f.pos : ['.'];
    var failedCount = 0;
    paths.forEach(function (p) {
      var r = lintChart(ctx, p, f);
      var isFail = r.failed || (f.opts.strict && r.msgs.some(function (m) { return /^\[WARNING\]/.test(m); }));
      if (isFail) failedCount++;
      if (f.opts.quiet && !isFail) return;
      ctx.out('==> Linting ' + p);
      r.msgs.forEach(function (m) { ctx.out(m); });
      ctx.out('');
    });
    var summary = paths.length + ' chart(s) linted, ' + failedCount + ' chart(s) failed';
    if (failedCount) { ctx.err('Error: ' + summary); return 1; }
    ctx.out(summary);
    return 0;
  }

  function cmdPackage(ctx, args) {
    var f = P.parseFlags(args, spec({ bool: ['dependency-update', 'sign'], value: ['version', 'app-version', 'destination', 'key', 'keyring', 'passphrase-file'], short: { d: 'destination', u: 'dependency-update' } }));
    if (f.error) return fail(ctx, f.error);
    if (!f.pos.length) return fail(ctx, 'need at least one argument, the path to the chart');
    for (var i = 0; i < f.pos.length; i++) {
      var p = f.pos[i], abs = ctx.fs.resolve(p);
      if (!ctx.fs.isDir(abs)) return fail(ctx, 'stat ' + p + ': no such file or directory');
      var files = readDir(ctx.fs, abs);
      var ch = localChart(files, p);
      if (ch.error) return fail(ctx, ch.error === 'Chart.yaml file is missing' ? 'Chart.yaml file is missing' : ch.error);
      var version = f.opts.version || ch.version;
      if (f.opts.version || f.opts['app-version']) {
        var md = Object.assign({}, ch.metadata, f.opts.version ? { version: f.opts.version } : {}, f.opts['app-version'] ? { appVersion: f.opts['app-version'] } : {});
        files['Chart.yaml'] = KS.yaml.stringify(md);
      }
      var ignore = String(files['.helmignore'] || '').split('\n').map(function (l) { return l.trim(); }).filter(function (l) { return l && l[0] !== '#'; });
      Object.keys(files).forEach(function (k) {
        if (ignore.some(function (g) { var base = k.split('/').pop(); return g.replace(/\/$/, '') === base || (KS.shell && KS.shell.globRegex(g).test(base)); })) delete files[k];
      });
      var dest = (f.opts.destination || '.') + '/' + ch.name + '-' + version + '.tgz';
      ctx.fs.write(dest, packArchive(files));
      ctx.out('Successfully packaged chart and saved it to: ' + ctx.fs.resolve(dest));
    }
    return 0;
  }

  /* ---------- version / env / misc ---------- */

  function cmdVersion(ctx, args) {
    var f = P.parseFlags(args, spec({ bool: ['short'], value: ['template'] }));
    if (f.error) return fail(ctx, f.error);
    if (f.opts.short) { ctx.out(HELM + '+g' + HELM_COMMIT.slice(0, 7)); return 0; }
    if (f.opts.template) { ctx.out(String(f.opts.template).replace(/\{\{\s*\.(\w+)\s*\}\}/g, function (m, k) { return { Version: HELM, GitCommit: HELM_COMMIT, GitTreeState: 'clean', GoVersion: GO, KubeClientVersion: 'v1.37' }[k] || ''; })); return 0; }
    ctx.out('version.BuildInfo{Version:"' + HELM + '", GitCommit:"' + HELM_COMMIT + '", GitTreeState:"clean", GoVersion:"' + GO + '", KubeClientVersion:"v1.37"}');
    return 0;
  }

  function cmdEnv(ctx) {
    var ns = P.namespace(ctx.world);
    var vars = [['HELM_BIN', 'helm'], ['HELM_BURST_LIMIT', '100'], ['HELM_CACHE_HOME', HOME + '/.cache/helm'], ['HELM_CONFIG_HOME', HOME + '/.config/helm'], ['HELM_DATA_HOME', HOME + '/.local/share/helm'],
      ['HELM_DEBUG', 'false'], ['HELM_KUBEAPISERVER', ''], ['HELM_KUBEASGROUPS', ''], ['HELM_KUBEASUSER', ''], ['HELM_KUBECAFILE', ''], ['HELM_KUBECONTEXT', ''], ['HELM_KUBEINSECURE_SKIP_TLS_VERIFY', 'false'],
      ['HELM_KUBETLS_SERVER_NAME', ''], ['HELM_KUBETOKEN', ''], ['HELM_MAX_HISTORY', '10'], ['HELM_NAMESPACE', ns], ['HELM_PLUGINS', HOME + '/.local/share/helm/plugins'], ['HELM_QPS', '0.00'],
      ['HELM_REGISTRY_CONFIG', HOME + '/.config/helm/registry/config.json'], ['HELM_REPOSITORY_CACHE', HOME + '/.cache/helm/repository'], ['HELM_REPOSITORY_CONFIG', HOME + '/.config/helm/repositories.yaml']];
    vars.forEach(function (v) { ctx.out(v[0] + '="' + v[1] + '"'); });
    return 0;
  }

  var HELP = [
    'The Kubernetes package manager', '',
    'Common actions for Helm:', '',
    '- helm search:    search for charts', '- helm pull:      download a chart to your local directory to view', '- helm install:   upload the chart to Kubernetes', '- helm list:      list releases of charts', '',
    'Usage:', '  helm [command]', '',
    'Available Commands:',
    '  completion  generate autocompletion scripts for the specified shell',
    '  create      create a new chart with the given name',
    '  dependency  manage a chart\'s dependencies',
    '  env         helm client environment information',
    '  get         download extended information of a named release',
    '  help        Help about any command',
    '  history     fetch release history',
    '  install     install a chart',
    '  lint        examine a chart for possible issues',
    '  list        list releases',
    '  package     package a chart directory into a chart archive',
    '  plugin      install, list, or uninstall Helm plugins',
    '  pull        download a chart from a repository and (optionally) unpack it in local directory',
    '  push        push a chart to remote',
    '  registry    login to or logout from a registry',
    '  repo        add, list, remove, update, and index chart repositories',
    '  rollback    roll back a release to a previous revision',
    '  search      search for a keyword in charts',
    '  show        show information of a chart',
    '  status      display the status of the named release',
    '  template    locally render templates',
    '  test        run tests for a release',
    '  uninstall   uninstall a release',
    '  upgrade     upgrade a release',
    '  version     print the helm version information', '',
    'Flags:',
    '      --debug                           enable verbose output',
    '  -h, --help                            help for helm',
    '      --kube-context string             name of the kubeconfig context to use',
    '      --kubeconfig string               path to the kubeconfig file',
    '  -n, --namespace string                namespace scope for this request', '',
    'Use "helm [command] --help" for more information about a command.',
  ];
  var SUB_HELP = {
    install: 'This command installs a chart archive.\n\nThe install argument must be a chart reference, a path to a packaged chart,\na path to an unpacked chart directory or a URL.\n\nTo override values in a chart, use either the \'--values\' flag and pass in a file\nor use the \'--set\' flag and pass configuration from the command line, to force\na string value use \'--set-string\'.\n\nUsage:\n  helm install [NAME] [CHART] [flags]\n\nFlags:\n      --create-namespace    create the release namespace if not present\n      --dry-run string      simulate an install. If --dry-run is set with no option being specified or as \'--dry-run=client\', it will not attempt cluster connections.\n  -g, --generate-name       generate the name (and omit the NAME parameter)\n      --set stringArray     set values on the command line (can specify multiple or separate values with commas: key1=val1,key2=val2)\n      --set-string stringArray   set STRING values on the command line\n      --timeout duration    time to wait for any individual Kubernetes operation (like Jobs for hooks) (default 5m0s)\n  -f, --values strings      specify values in a YAML file or a URL (can specify multiple)\n      --version string      specify a version constraint for the chart version to use\n      --wait WaitStrategy[=watcher]   if specified, wait until resources are ready (up to --timeout). Use \'--wait\' alone for \'watcher\' strategy.',
    upgrade: 'This command upgrades a release to a new version of a chart.\n\nUsage:\n  helm upgrade [RELEASE] [CHART] [flags]\n\nFlags:\n  -i, --install                 if a release by this name doesn\'t already exist, run an install\n      --reset-values            when upgrading, reset the values to the ones built into the chart\n      --reuse-values            when upgrading, reuse the last release\'s values and merge in any overrides from the command line via --set and -f.\n      --set stringArray         set values on the command line\n  -f, --values strings          specify values in a YAML file or a URL (can specify multiple)\n      --version string          specify a version constraint for the chart version to use\n      --wait WaitStrategy[=watcher]   if specified, wait until resources are ready (up to --timeout)',
  };

  var SUBS = {
    install: function (ctx, a) { return cmdInstall(ctx, a, 'install'); },
    upgrade: function (ctx, a) { return cmdInstall(ctx, a, 'upgrade'); },
    template: function (ctx, a) { return cmdInstall(ctx, a, 'template'); },
    rollback: cmdRollback, uninstall: cmdUninstall, delete: cmdUninstall, del: cmdUninstall, un: cmdUninstall,
    list: cmdList, ls: cmdList, status: cmdStatus, history: cmdHistory, hist: cmdHistory, get: cmdGet, test: cmdTest,
    repo: cmdRepo, search: cmdSearch, show: cmdShow, inspect: cmdShow, pull: cmdPull, fetch: cmdPull, push: cmdPush,
    create: cmdCreate, lint: cmdLint, package: cmdPackage, version: cmdVersion, env: cmdEnv,
    plugin: function (ctx, a) { if (a[0] === 'list' || a[0] === 'ls') { ctx.out('NAME\tVERSION\tTYPE\tAPIVERSION\tPROVENANCE\tSOURCE'); return 0; } return fail(ctx, 'plugin installation is disabled in this lab environment'); },
    registry: function (ctx, a) {
      if (a[0] === 'login') { if (!a[1]) return fail(ctx, '"helm registry login" requires 1 argument'); ctx.out('Login Succeeded'); return 0; }
      if (a[0] === 'logout') { ctx.out('Removing login credentials for ' + (a[1] || '')); return 0; }
      ctx.out('This command consists of multiple subcommands to interact with registries.\n\nUsage:\n  helm registry [command]\n\nAvailable Commands:\n  login       login to a registry\n  logout      logout from a registry');
      return a[0] ? 1 : 0;
    },
    dependency: function (ctx, a) {
      if (a[0] === 'list' || a[0] === 'ls') { ctx.out('WARNING: no dependencies at ' + (a[1] || '.') + '/charts'); return 0; }
      if (a[0] === 'update' || a[0] === 'up' || a[0] === 'build') { ctx.out('Saving 0 charts\nDeleting outdated charts'); return 0; }
      return fail(ctx, 'unknown command "' + (a[0] || '') + '" for "helm dependency"');
    },
    completion: function (ctx) { ctx.out('# bash completion V2 for helm                                -*- shell-script -*-'); return 0; },
    help: function (ctx, a) { if (a[0] && SUB_HELP[a[0]]) ctx.out(SUB_HELP[a[0]]); else HELP.forEach(function (l) { ctx.out(l); }); return 0; },
  };
  SUBS.dep = SUBS.dependency;

  async function helm(ctx) {
    var args = ctx.args.slice();
    var globalNs = null;
    var rest = [];
    for (var i = 0; i < args.length; i++) {
      if (rest.length === 0 && (args[i] === '-n' || args[i] === '--namespace') && args[i + 1]) { globalNs = args[i + 1]; i++; continue; }
      if (rest.length === 0 && /^--namespace=/.test(args[i])) { globalNs = args[i].slice(12); continue; }
      rest.push(args[i]);
    }
    var sub = rest.shift();
    if (globalNs) rest = rest.concat(['--namespace', globalNs]);
    if (!sub || sub === '-h' || sub === '--help') { HELP.forEach(function (l) { ctx.out(l); }); return 0; }
    if (sub === '--version') return cmdVersion(ctx, []);
    var fn = SUBS[sub];
    if (!fn) {
      var sug = P.suggest(sub, Object.keys(SUBS));
      ctx.err('Error: unknown command "' + sub + '" for "helm"');
      if (sug.length) { ctx.err(''); ctx.err('Did you mean this?'); sug.slice(0, 2).forEach(function (s) { ctx.err('\t' + s); }); ctx.err(''); }
      ctx.err('Run \'helm --help\' for usage.');
      return 1;
    }
    if (rest.indexOf('--help') >= 0 || (rest.indexOf('-h') >= 0 && sub !== 'search')) { ctx.out(SUB_HELP[sub] || ('Usage:\n  helm ' + sub + ' [flags]')); return 0; }
    try { return await fn(ctx, rest); }
    catch (e) { return fail(ctx, String((e && e.message) || e)); }
  }

  function complete(ctx, words) {
    if (words.length <= 2) return Object.keys(SUBS).filter(function (s) { return ['del', 'un', 'ls', 'hist', 'fetch', 'inspect', 'dep'].indexOf(s) < 0; });
    var sub = words[1];
    if (sub === 'repo' && words.length === 3) return ['add', 'list', 'remove', 'update'];
    if (sub === 'show' && words.length === 3) return ['all', 'chart', 'crds', 'readme', 'values'];
    if (sub === 'get' && words.length === 3) return ['all', 'hooks', 'manifest', 'metadata', 'notes', 'values'];
    if (/^(status|history|uninstall|rollback|get|test|upgrade)$/.test(sub) && ctx.cluster) {
      return releases(ctx.cluster, null).map(function (r) { return r.name; }).filter(function (v, i, a) { return a.indexOf(v) === i; });
    }
    if (/^(install|template|show|pull)$/.test(sub) && ctx.fs) {
      var out = [];
      readRepos(ctx.fs).forEach(function (r) { chartsAtUrl(r.url).forEach(function (c) { out.push(r.name + '/' + c.def.name); }); });
      return out;
    }
    return [];
  }

  KS.commands.register('helm', helm, { summary: 'The Kubernetes package manager', complete: complete, hostOnly: true });

  KS.helm = {
    parseSet: parseSet, coalesce: coalesce, mergeMaps: mergeMaps, resolveChart: resolveChart, renderChart: renderChart, localChart: localChart,
    releases: releases, history: history, current: current, scaffold: scaffold, packArchive: packArchive, unpackArchive: unpackArchive,
    templateData: templateData, renderTemplates: renderTemplates, docsFromManifest: docsFromManifest, readDir: readDir,
  };
})();
