/* cel.js: a parser and evaluator for the subset of CEL (Common Expression Language) that Kyverno's
 * policies.kyverno.io/v1 types use (ValidatingPolicy, MutatingPolicy, ImageValidatingPolicy, ...).
 *
 *   KubeSim.cel.evaluate(source, bindings, { functions }) -> value   (throws KubeSim.cel.CelError)
 *   KubeSim.cel.compile(source) -> { ast, eval(bindings, opts) }      (parse results are cached)
 *   KubeSim.cel.check(source, names) -> null | CelError               (syntax + undeclared references)
 *   KubeSim.cel.toJS(value) -> plain JSON value (unwraps double/uint/optional wrappers)
 *   KubeSim.cel.LazyMap(get, keys)  a map whose entries are computed on first use (the `variables` binding)
 *
 * Values: null, bool, string, list (Array), map (plain object). CEL int is a JS integer number; a double
 * with an integer value is wrapped (Dbl) so that int/double stay distinct; uint is wrapped (UInt);
 * optionals are Opt. Errors use the wording of cel-go and the Kubernetes CEL environment where known;
 * the checker's static type names are approximated (lists print as list(dyn), maps as map(string, dyn)).
 */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};

  function CelError(message, pos) {
    this.message = message;
    this.pos = pos === undefined ? -1 : pos;
    this.name = 'CelError';
  }
  CelError.prototype = Object.create(Error.prototype);
  CelError.prototype.constructor = CelError;
  // The "ERROR: <input>:1:5: ..." block that the CEL compiler prints, with the source line and a caret.
  CelError.prototype.compileMessage = function (src) {
    var pos = this.pos < 0 ? 0 : this.pos, line = 1, col = 0, i;
    for (i = 0; i < pos && i < src.length; i++) { if (src[i] === '\n') { line++; col = 0; } else col++; }
    var text = src.split('\n')[line - 1] || '';
    return 'ERROR: <input>:' + line + ':' + (col + 1) + ': ' + this.message + '\n | ' + text + '\n | ' + new Array(col + 1).join('.') + '^';
  };
  function fail(msg, pos) { throw new CelError(msg, pos); }

  /* ---------------- value wrappers ---------------- */

  function Dbl(v) { this.v = v; }
  function UInt(v) { this.v = v; }
  function Opt(has, v) { this.has = has; this.v = v; }
  function Quantity(v, text) { this.v = v; this.text = text; }
  function Img(ref, parts) { this.ref = ref; this.parts = parts; }
  function TypeVal(name) { this.name = name; }
  function LazyMap(get, keys) { this.get = get; this.keys = keys || []; this.cache = Object.create(null); this.busy = Object.create(null); }
  LazyMap.prototype.lookup = function (name) {
    if (name in this.cache) return this.cache[name];
    if (this.keys.indexOf(name) < 0) fail('no such key: ' + name);
    if (this.busy[name]) fail('variable "' + name + '" refers to itself');
    this.busy[name] = true;
    try { this.cache[name] = this.get(name); } finally { this.busy[name] = false; }
    return this.cache[name];
  };

  var NONE = new Opt(false);
  function some(v) { return new Opt(true, v); }
  function dbl(n) { return Number.isInteger(n) ? new Dbl(n) : n; }
  function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }
  function isDouble(v) { return v instanceof Dbl || (typeof v === 'number' && !Number.isInteger(v)); }
  function isNum(v) { return typeof v === 'number' || v instanceof Dbl || v instanceof UInt; }
  function nv(v) { return typeof v === 'number' ? v : v.v; }
  function isList(v) { return Array.isArray(v); }
  function isMap(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Dbl) && !(v instanceof UInt) && !(v instanceof Opt) && !(v instanceof Quantity) && !(v instanceof Img) && !(v instanceof TypeVal); }

  function tname(v) {
    if (v === null || v === undefined) return 'null_type';
    if (typeof v === 'boolean') return 'bool';
    if (typeof v === 'string') return 'string';
    if (isInt(v)) return 'int';
    if (isDouble(v)) return 'double';
    if (v instanceof UInt) return 'uint';
    if (Array.isArray(v)) return 'list(dyn)';
    if (v instanceof Opt) return 'optional_type(dyn)';
    if (v instanceof Quantity) return 'kubernetes.Quantity';
    if (v instanceof Img) return 'kubernetes.NetworkImage';
    if (v instanceof TypeVal) return 'type';
    return 'map(string, dyn)';
  }
  // The name type() reports at run time.
  function rtype(v) { var n = tname(v); return /^list/.test(n) ? 'list' : /^map/.test(n) ? 'map' : /^optional/.test(n) ? 'optional_type' : n; }

  function toJS(v) {
    if (v instanceof Dbl || v instanceof UInt) return v.v;
    if (v instanceof Opt) return v.has ? toJS(v.v) : null;
    if (v instanceof Quantity) return v.text;
    if (v instanceof LazyMap) return null;
    if (Array.isArray(v)) return v.map(toJS);
    if (v && typeof v === 'object' && !(v instanceof Img) && !(v instanceof TypeVal)) {
      var o = {};
      Object.keys(v).forEach(function (k) { o[k] = toJS(v[k]); });
      return o;
    }
    return v;
  }

  /* ---------------- lexer ---------------- */

  var KEYWORDS = { 'true': 1, 'false': 1, 'null': 1, 'in': 1 };

  function lex(src) {
    var toks = [], i = 0, n = src.length;
    function isDigit(c) { return c >= '0' && c <= '9'; }
    function isIdStart(c) { return /[A-Za-z_]/.test(c); }
    function readString(start, quote, raw) {
      var triple = src.substr(i, 3) === quote + quote + quote, out = '';
      i += triple ? 3 : 1;
      for (;;) {
        if (i >= n) fail('Syntax error: token recognition error at: \'' + src.slice(start, Math.min(n, start + 8)) + '\'', start);
        var c = src[i];
        if (triple ? src.substr(i, 3) === quote + quote + quote : c === quote) { i += triple ? 3 : 1; break; }
        if (!triple && c === '\n') fail('Syntax error: token recognition error at: \'' + src.slice(start, i) + '\'', start);
        if (c === '\\' && !raw) {
          var e = src[i + 1];
          var simple = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '\\': '\\', '\'': '\'', '"': '"', '`': '`', '?': '?' };
          if (e in simple) { out += simple[e]; i += 2; continue; }
          if (e === 'x' || e === 'X') { out += String.fromCharCode(parseInt(src.substr(i + 2, 2), 16)); i += 4; continue; }
          if (e === 'u') { out += String.fromCharCode(parseInt(src.substr(i + 2, 4), 16)); i += 6; continue; }
          if (e === 'U') { out += String.fromCodePoint(parseInt(src.substr(i + 2, 8), 16)); i += 10; continue; }
          if (/[0-3]/.test(e)) { out += String.fromCharCode(parseInt(src.substr(i + 1, 3), 8)); i += 4; continue; }
          fail('Syntax error: token recognition error at: \'' + src.substr(i, 2) + '\'', i);
        }
        out += c; i++;
      }
      return out;
    }
    while (i < n) {
      var c = src[i], start = i;
      if (/\s/.test(c)) { i++; continue; }
      if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
      if ((c === 'r' || c === 'R') && (src[i + 1] === '"' || src[i + 1] === '\'')) { i++; toks.push({ k: 'str', v: readString(start, src[i], true), pos: start }); continue; }
      if (c === '"' || c === '\'') { toks.push({ k: 'str', v: readString(start, c, false), pos: start }); continue; }
      if (isDigit(c) || (c === '.' && isDigit(src[i + 1] || ''))) {
        var m = /^(0[xX][0-9a-fA-F]+|(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?)([uU]?)/.exec(src.slice(i));
        var text = m[1], isFloat = !/^0[xX]/.test(text) && /[.eE]/.test(text);
        i += m[0].length;
        if (isFloat) toks.push({ k: 'num', v: dbl(parseFloat(text)), pos: start });
        else if (m[2]) toks.push({ k: 'num', v: new UInt(Number(text)), pos: start });
        else toks.push({ k: 'num', v: Number(text), pos: start });
        continue;
      }
      if (isIdStart(c)) {
        var j = i + 1;
        while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
        var word = src.slice(i, j);
        i = j;
        toks.push(KEYWORDS[word] ? { k: 'kw', v: word, pos: start } : { k: 'id', v: word, pos: start });
        continue;
      }
      var three = src.substr(i, 3), two = src.substr(i, 2);
      if (two === '&&' || two === '||' || two === '==' || two === '!=' || two === '<=' || two === '>=') { toks.push({ k: 'op', v: two, pos: start }); i += 2; continue; }
      if (/[-+*\/%<>!?:.,()[\]{}]/.test(c)) { toks.push({ k: 'op', v: c, pos: start }); i++; continue; }
      void three;
      fail('Syntax error: token recognition error at: \'' + c + '\'', start);
    }
    toks.push({ k: 'eof', v: '<EOF>', pos: n });
    return toks;
  }

  /* ---------------- parser ---------------- */

  var MACROS = { all: 1, exists: 1, exists_one: 1, existsOne: 1, map: 1, filter: 1, optMap: 1, optFlatMap: 1 };
  var EXPECT_EXPR = '{\'[\', \'{\', \'(\', \'.\', \'-\', \'!\', \'true\', \'false\', \'null\', NUM_FLOAT, NUM_INT, NUM_UINT, STRING, BYTES, IDENTIFIER}';

  function parse(src) {
    var toks = lex(src), p = 0;
    function peek() { return toks[p]; }
    function isOp(v) { var t = toks[p]; return t.k === 'op' && t.v === v; }
    function bad(expecting) { var t = toks[p]; fail('Syntax error: mismatched input \'' + t.v + '\' expecting ' + expecting, t.pos); }
    function eat(v) { if (!isOp(v)) bad('\'' + v + '\''); return toks[p++]; }
    function ident() { var t = toks[p]; if (t.k !== 'id') bad('IDENTIFIER'); p++; return t; }

    function expr() {
      var c = orExpr();
      if (isOp('?')) {
        var q = toks[p++];
        var a = orExpr();
        eat(':');
        var b = expr();
        return { t: 'cond', c: c, a: a, b: b, pos: q.pos };
      }
      return c;
    }
    function orExpr() {
      var l = andExpr();
      while (isOp('||')) { var t = toks[p++]; l = { t: 'or', l: l, r: andExpr(), pos: t.pos }; }
      return l;
    }
    function andExpr() {
      var l = relation();
      while (isOp('&&')) { var t = toks[p++]; l = { t: 'and', l: l, r: relation(), pos: t.pos }; }
      return l;
    }
    function relation() {
      var l = addition();
      for (;;) {
        var t = peek();
        if ((t.k === 'op' && /^(==|!=|<|<=|>|>=)$/.test(t.v)) || (t.k === 'kw' && t.v === 'in')) {
          p++;
          l = { t: 'bin', op: t.v === 'in' ? '@in' : t.v, l: l, r: addition(), pos: t.pos };
        } else return l;
      }
    }
    function addition() {
      var l = multiplication();
      while (isOp('+') || isOp('-')) { var t = toks[p++]; l = { t: 'bin', op: t.v, l: l, r: multiplication(), pos: t.pos }; }
      return l;
    }
    function multiplication() {
      var l = unary();
      while (isOp('*') || isOp('/') || isOp('%')) { var t = toks[p++]; l = { t: 'bin', op: t.v, l: l, r: unary(), pos: t.pos }; }
      return l;
    }
    function unary() {
      if (isOp('!')) { var t = toks[p++]; return { t: 'un', op: '!', e: unary(), pos: t.pos }; }
      if (isOp('-')) {
        var m = toks[p++];
        var nt = peek();
        if (nt.k === 'num' && !(nt.v instanceof UInt) && nt.pos === m.pos + 1) { p++; return postfix({ t: 'lit', v: isInt(nt.v) ? -nt.v : (nt.v instanceof Dbl ? new Dbl(-nt.v.v) : -nt.v), pos: m.pos }); }
        return { t: 'un', op: '-', e: unary(), pos: m.pos };
      }
      return postfix(primary());
    }
    function isChain(n) { return n.t === 'id' || (n.t === 'sel' && !n.opt && isChain(n.obj)); }
    function chainName(n) { return n.t === 'id' ? n.name : chainName(n.obj) + '.' + n.name; }
    function postfix(e) {
      for (;;) {
        var t = peek();
        if (t.k === 'op' && t.v === '.') {
          p++;
          var opt = false;
          if (isOp('?')) { p++; opt = true; }
          var name = ident();
          if (isOp('(') && !opt) {
            p++;
            var args = callArgs();
            e = { t: 'call', fn: name.v, target: e, args: args, pos: name.pos };
          } else e = { t: 'sel', obj: e, name: name.v, opt: opt, pos: name.pos };
        } else if (t.k === 'op' && t.v === '[') {
          p++;
          var o2 = false;
          if (isOp('?')) { p++; o2 = true; }
          var idx = expr();
          eat(']');
          e = { t: 'idx', obj: e, idx: idx, opt: o2, pos: t.pos };
        } else if (t.k === 'op' && t.v === '{' && isChain(e)) {
          p++;
          e = { t: 'obj', type: chainName(e), fields: objFields(), pos: e.pos };
        } else return e;
      }
    }
    function callArgs() {
      var args = [];
      while (!isOp(')')) {
        args.push(expr());
        if (isOp(',')) p++; else break;
      }
      eat(')');
      return args;
    }
    function objFields() {
      var fields = [];
      while (!isOp('}')) {
        var opt = false;
        if (isOp('?')) { p++; opt = true; }
        var name = ident();
        eat(':');
        fields.push({ name: name.v, e: expr(), opt: opt, pos: name.pos });
        if (isOp(',')) p++; else break;
      }
      eat('}');
      return fields;
    }
    function primary() {
      var t = peek();
      if (t.k === 'num' || t.k === 'str') { p++; return { t: 'lit', v: t.v, pos: t.pos }; }
      if (t.k === 'kw') {
        if (t.v === 'true' || t.v === 'false') { p++; return { t: 'lit', v: t.v === 'true', pos: t.pos }; }
        if (t.v === 'null') { p++; return { t: 'lit', v: null, pos: t.pos }; }
        bad(EXPECT_EXPR);
      }
      if (t.k === 'id') {
        p++;
        if (isOp('(')) { p++; return { t: 'call', fn: t.v, target: null, args: callArgs(), pos: t.pos }; }
        return { t: 'id', name: t.v, pos: t.pos };
      }
      if (t.k === 'op') {
        if (t.v === '.') { p++; var nm = ident(); return { t: 'id', name: nm.v, pos: nm.pos }; }
        if (t.v === '(') { p++; var e = expr(); eat(')'); return e; }
        if (t.v === '[') {
          p++;
          var items = [];
          while (!isOp(']')) {
            var opt = false;
            if (isOp('?')) { p++; opt = true; }
            items.push({ e: expr(), opt: opt });
            if (isOp(',')) p++; else break;
          }
          eat(']');
          return { t: 'list', items: items, pos: t.pos };
        }
        if (t.v === '{') {
          p++;
          var entries = [];
          while (!isOp('}')) {
            var o = false;
            if (isOp('?')) { p++; o = true; }
            var k = expr();
            eat(':');
            entries.push({ k: k, v: expr(), opt: o });
            if (isOp(',')) p++; else break;
          }
          eat('}');
          return { t: 'map', entries: entries, pos: t.pos };
        }
      }
      bad(EXPECT_EXPR);
      return null;
    }

    var e = expr();
    if (peek().k !== 'eof') {
      var t = peek();
      fail('Syntax error: extraneous input \'' + t.v + '\' expecting <EOF>', t.pos);
    }
    return e;
  }

  /* ---------------- runtime helpers ---------------- */

  var INT_MAX = 9223372036854775807, INT_MIN = -9223372036854775808;
  function checkInt(n) { if (n > INT_MAX || n < INT_MIN) fail('return error for overflow'); return n; }

  function overload(fn, args) { fail('found no matching overload for \'' + fn + '\' applied to \'(' + args.map(tname).join(', ') + ')\''); }
  function memberOverload(fn, target, args) { fail('found no matching overload for \'' + fn + '\' applied to \'' + tname(target) + '.(' + args.map(tname).join(', ') + ')\''); }

  function celEquals(a, b) {
    if (a instanceof Opt && b instanceof Opt) return a.has === b.has && (!a.has || celEquals(a.v, b.v));
    if (isNum(a) && isNum(b)) return nv(a) === nv(b);
    if (a === null || b === null || a === undefined || b === undefined) return (a === null || a === undefined) && (b === null || b === undefined);
    if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every(function (x, i) { return celEquals(x, b[i]); });
    if (isMap(a)) {
      if (!isMap(b)) return false;
      var ka = Object.keys(a), kb = Object.keys(b);
      return ka.length === kb.length && ka.every(function (k) { return Object.prototype.hasOwnProperty.call(b, k) && celEquals(a[k], b[k]); });
    }
    if (a instanceof TypeVal) return b instanceof TypeVal && a.name === b.name;
    return a === b;
  }

  function compare(op, a, b) {
    var r;
    if (isNum(a) && isNum(b)) r = nv(a) < nv(b) ? -1 : nv(a) > nv(b) ? 1 : 0;
    else if (typeof a === 'string' && typeof b === 'string') r = a < b ? -1 : a > b ? 1 : 0;
    else if (typeof a === 'boolean' && typeof b === 'boolean') r = (a ? 1 : 0) - (b ? 1 : 0);
    else if (a instanceof Quantity && b instanceof Quantity) r = a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
    else overload('_' + op + '_', [a, b]);
    return op === '<' ? r < 0 : op === '<=' ? r <= 0 : op === '>' ? r > 0 : r >= 0;
  }

  function arith(op, a, b) {
    var fn = '_' + op + '_';
    if (op === '+') {
      if (typeof a === 'string' && typeof b === 'string') return a + b;
      if (Array.isArray(a) && Array.isArray(b)) return a.concat(b);
    }
    if (isInt(a) && isInt(b)) {
      if (op === '+') return checkInt(a + b);
      if (op === '-') return checkInt(a - b);
      if (op === '*') return checkInt(a * b);
      if (op === '/') { if (b === 0) fail('division by zero'); return Math.trunc(a / b); }
      if (op === '%') { if (b === 0) fail('modulus by zero'); return a % b; }
    }
    if (a instanceof UInt && b instanceof UInt) {
      var x = a.v, y = b.v, r;
      if (op === '+') r = x + y; else if (op === '-') { r = x - y; if (r < 0) fail('unsigned integer overflow'); }
      else if (op === '*') r = x * y;
      else if (op === '/') { if (y === 0) fail('division by zero'); r = Math.trunc(x / y); }
      else { if (y === 0) fail('modulus by zero'); r = x % y; }
      return new UInt(r);
    }
    if (isDouble(a) && isDouble(b) && op !== '%') {
      var p = nv(a), q = nv(b);
      return dbl(op === '+' ? p + q : op === '-' ? p - q : op === '*' ? p * q : p / q);
    }
    if (a instanceof Quantity && b instanceof Quantity && (op === '+' || op === '-')) return new Quantity(op === '+' ? a.v + b.v : a.v - b.v, String(op === '+' ? a.v + b.v : a.v - b.v));
    return overload(fn, [a, b]);
  }

  function cpLen(s) { return Array.from(s).length; }
  function cpSlice(s, a, b) { return Array.from(s).slice(a, b).join(''); }

  function toRegExp(re) {
    var flags = '';
    var m = /^\(\?([imsU]+)\)/.exec(re);
    if (m) { re = re.slice(m[0].length); flags = m[1].replace('U', ''); }
    try { return new RegExp(re, flags); } catch (e) { return fail('invalid regex: ' + re + ': ' + e.message); }
  }

  function parseQuantity(s) {
    var U = KS.util;
    if (U && U.parseQuantity && (!U.isQuantity || U.isQuantity(s))) { try { return new Quantity(U.parseQuantity(s), s); } catch (e) { /* fall through */ } }
    return fail('quantities must match the regular expression \'^([+-]?[0-9.]+)([eEinumkKMGTP]*[-+]?[0-9]*)$\'');
  }

  function parseImage(s) {
    var K = KS.images && KS.images.parseRef ? KS.images.parseRef(s) : null;
    if (!K || K.error) fail('failed to parse image reference: ' + s);
    return new Img(s, K);
  }

  function celString(v) {
    if (typeof v === 'string') return v;
    if (v instanceof Dbl) return String(v.v);
    if (v instanceof UInt) return String(v.v);
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (v instanceof Quantity) return v.text;
    return overload('string', [v]);
  }

  /* global functions and conversions */
  var GLOBAL = {
    size: function (a) {
      var v = a[0];
      if (typeof v === 'string') return cpLen(v);
      if (Array.isArray(v)) return v.length;
      if (v instanceof LazyMap) return v.keys.length;
      if (isMap(v)) return Object.keys(v).length;
      return overload('size', a);
    },
    int: function (a) {
      var v = a[0];
      if (isInt(v)) return v;
      if (v instanceof UInt) return checkInt(v.v);
      if (isDouble(v)) { var d = nv(v); if (!isFinite(d)) fail('integer overflow'); return checkInt(Math.trunc(d)); }
      if (typeof v === 'string') { if (!/^[-+]?\d+$/.test(v.trim()) || v !== v.trim()) fail('invalid syntax for int: "' + v + '"'); return checkInt(parseInt(v, 10)); }
      return overload('int', a);
    },
    uint: function (a) {
      var v = a[0];
      if (v instanceof UInt) return v;
      if (isNum(v)) { var n = Math.trunc(nv(v)); if (n < 0) fail('unsigned integer overflow'); return new UInt(n); }
      if (typeof v === 'string') { if (!/^\d+$/.test(v)) fail('invalid syntax for uint: "' + v + '"'); return new UInt(parseInt(v, 10)); }
      return overload('uint', a);
    },
    double: function (a) {
      var v = a[0];
      if (isNum(v)) return dbl(nv(v));
      if (typeof v === 'string') { var d = Number(v); if (v.trim() === '' || isNaN(d)) fail('invalid syntax for double: "' + v + '"'); return dbl(d); }
      return overload('double', a);
    },
    string: function (a) { return celString(a[0]); },
    bool: function (a) {
      var v = a[0];
      if (typeof v === 'boolean') return v;
      if (typeof v === 'string') {
        if (/^(true|t|1|TRUE|True|T)$/.test(v)) return true;
        if (/^(false|f|0|FALSE|False|F)$/.test(v)) return false;
        fail('invalid syntax for bool: "' + v + '"');
      }
      return overload('bool', a);
    },
    dyn: function (a) { return a[0]; },
    type: function (a) { return new TypeVal(rtype(a[0])); },
    matches: function (a) {
      if (typeof a[0] !== 'string' || typeof a[1] !== 'string') return overload('matches', a);
      return toRegExp(a[1]).test(a[0]);
    },
    quantity: function (a) { if (typeof a[0] !== 'string') return overload('quantity', a); return parseQuantity(a[0]); },
    isQuantity: function (a) { if (typeof a[0] !== 'string') return overload('isQuantity', a); try { parseQuantity(a[0]); return true; } catch (e) { return false; } },
    image: function (a) { if (typeof a[0] !== 'string') return overload('image', a); return parseImage(a[0]); },
    isImage: function (a) { if (typeof a[0] !== 'string') return overload('isImage', a); try { parseImage(a[0]); return true; } catch (e) { return false; } },
  };

  /* namespaced functions: optional.*, sets.*, math.*, jsonpatch.*, base64.* */
  var NAMESPACED = {
    'optional.of': function (a) { return some(a[0]); },
    'optional.none': function () { return NONE; },
    'optional.ofNonZeroValue': function (a) {
      var v = a[0];
      var zero = v === null || v === '' || v === 0 || v === false || (Array.isArray(v) && !v.length) || (isMap(v) && !Object.keys(v).length) || (v instanceof Dbl && v.v === 0);
      return zero ? NONE : some(v);
    },
    'sets.contains': function (a) { return a[1].every(function (x) { return a[0].some(function (y) { return celEquals(x, y); }); }); },
    'sets.intersects': function (a) { return a[0].some(function (x) { return a[1].some(function (y) { return celEquals(x, y); }); }); },
    'sets.equivalent': function (a) { return NAMESPACED['sets.contains'](a) && NAMESPACED['sets.contains']([a[1], a[0]]); },
    'math.greatest': function (a) { var l = a.length === 1 && Array.isArray(a[0]) ? a[0] : a; return l.reduce(function (m, x) { return nv(x) > nv(m) ? x : m; }); },
    'math.least': function (a) { var l = a.length === 1 && Array.isArray(a[0]) ? a[0] : a; return l.reduce(function (m, x) { return nv(x) < nv(m) ? x : m; }); },
    'math.round': function (a) { return dbl(Math.round(nv(a[0]))); },
    'jsonpatch.escapeKey': function (a) { if (typeof a[0] !== 'string') return overload('jsonpatch.escapeKey', a); return a[0].replace(/~/g, '~0').replace(/\//g, '~1'); },
    'base64.encode': function (a) { return typeof Buffer !== 'undefined' ? Buffer.from(a[0], 'utf8').toString('base64') : btoa(a[0]); },
    'base64.decode': function (a) { return typeof Buffer !== 'undefined' ? Buffer.from(a[0], 'base64').toString('utf8') : atob(a[0]); },
  };

  function strMethods() {
    var M = {};
    function str1(name, fn) { M[name] = function (t, a) { if (typeof t !== 'string' || a.length !== 1 || typeof a[0] !== 'string') memberOverload(name, t, a); return fn(t, a[0]); }; }
    str1('startsWith', function (t, x) { return t.indexOf(x) === 0; });
    str1('endsWith', function (t, x) { return t.length >= x.length && t.slice(t.length - x.length) === x; });
    str1('contains', function (t, x) { return t.indexOf(x) >= 0; });
    str1('matches', function (t, x) { return toRegExp(x).test(t); });
    M.lowerAscii = function (t, a) { if (typeof t !== 'string' || a.length) memberOverload('lowerAscii', t, a); return t.replace(/[A-Z]/g, function (c) { return c.toLowerCase(); }); };
    M.upperAscii = function (t, a) { if (typeof t !== 'string' || a.length) memberOverload('upperAscii', t, a); return t.replace(/[a-z]/g, function (c) { return c.toUpperCase(); }); };
    M.trim = function (t, a) { if (typeof t !== 'string' || a.length) memberOverload('trim', t, a); return t.trim(); };
    M.split = function (t, a) {
      if (typeof t !== 'string' || typeof a[0] !== 'string' || a.length > 2 || (a.length === 2 && !isInt(a[1]))) memberOverload('split', t, a);
      var lim = a.length === 2 ? a[1] : -1;
      if (lim === 0) return [];
      if (lim === 1) return [t];
      var parts = a[0] === '' ? Array.from(t) : t.split(a[0]);
      if (lim > 0 && parts.length > lim) parts = parts.slice(0, lim - 1).concat(parts.slice(lim - 1).join(a[0]));
      return parts;
    };
    M.replace = function (t, a) {
      if (typeof t !== 'string' || typeof a[0] !== 'string' || typeof a[1] !== 'string' || a.length > 3 || (a.length === 3 && !isInt(a[2]))) memberOverload('replace', t, a);
      var lim = a.length === 3 ? a[2] : -1;
      if (lim === 0) return t;
      if (lim < 0) return a[0] === '' ? t : t.split(a[0]).join(a[1]);
      var out = t, from = 0;
      for (var i = 0; i < lim; i++) {
        var at = out.indexOf(a[0], from);
        if (at < 0) break;
        out = out.slice(0, at) + a[1] + out.slice(at + a[0].length);
        from = at + a[1].length;
      }
      return out;
    };
    M.substring = function (t, a) {
      if (typeof t !== 'string' || a.length < 1 || a.length > 2 || !a.every(isInt)) memberOverload('substring', t, a);
      var n = cpLen(t), st = a[0], en = a.length === 2 ? a[1] : n;
      if (st < 0 || st > n) fail('index out of range: ' + st);
      if (en < st || en > n) fail('index out of range: ' + en);
      return cpSlice(t, st, en);
    };
    M.charAt = function (t, a) {
      if (typeof t !== 'string' || a.length !== 1 || !isInt(a[0])) memberOverload('charAt', t, a);
      var n = cpLen(t);
      if (a[0] < 0 || a[0] > n) fail('index out of range: ' + a[0]);
      return cpSlice(t, a[0], a[0] + 1);
    };
    M.indexOf = function (t, a) {
      if (typeof t === 'string') {
        if (typeof a[0] !== 'string' || a.length > 2) memberOverload('indexOf', t, a);
        var off = a.length === 2 ? a[1] : 0;
        var i = t.indexOf(a[0], off);
        return i < 0 ? -1 : cpLen(t.slice(0, i));
      }
      if (Array.isArray(t)) { for (var j = 0; j < t.length; j++) if (celEquals(t[j], a[0])) return j; return -1; }
      return memberOverload('indexOf', t, a);
    };
    M.lastIndexOf = function (t, a) {
      if (typeof t === 'string') {
        if (typeof a[0] !== 'string' || a.length > 2) memberOverload('lastIndexOf', t, a);
        var i = a.length === 2 ? t.lastIndexOf(a[0], a[1]) : t.lastIndexOf(a[0]);
        return i < 0 ? -1 : cpLen(t.slice(0, i));
      }
      if (Array.isArray(t)) { for (var j = t.length - 1; j >= 0; j--) if (celEquals(t[j], a[0])) return j; return -1; }
      return memberOverload('lastIndexOf', t, a);
    };
    M.join = function (t, a) {
      if (!Array.isArray(t) || a.length > 1 || (a.length === 1 && typeof a[0] !== 'string') || !t.every(function (x) { return typeof x === 'string'; })) memberOverload('join', t, a);
      return t.join(a.length ? a[0] : '');
    };
    M.size = function (t, a) { if (a.length) memberOverload('size', t, a); return GLOBAL.size([t]); };
    return M;
  }
  var STR = strMethods();

  var LIST = {
    first: function (t) { return t.length ? some(t[0]) : NONE; },
    last: function (t) { return t.length ? some(t[t.length - 1]) : NONE; },
    sum: function (t) { return t.length ? t.reduce(function (x, y) { return arith('+', x, y); }) : 0; },
    min: function (t) { return t.length ? t.reduce(function (m, x) { return compare('<', x, m) ? x : m; }) : fail('min called on empty list'); },
    max: function (t) { return t.length ? t.reduce(function (m, x) { return compare('>', x, m) ? x : m; }) : fail('max called on empty list'); },
    reverse: function (t) { return t.slice().reverse(); },
    sort: function (t) { return t.slice().sort(function (x, y) { return compare('<', x, y) ? -1 : compare('>', x, y) ? 1 : 0; }); },
    distinct: function (t) { var o = []; t.forEach(function (x) { if (!o.some(function (y) { return celEquals(x, y); })) o.push(x); }); return o; },
    flatten: function (t) { return t.reduce(function (o, x) { return o.concat(Array.isArray(x) ? x : [x]); }, []); },
    slice: function (t, a) { if (a.length !== 2 || !a.every(isInt)) memberOverload('slice', t, a); if (a[0] < 0 || a[1] > t.length || a[0] > a[1]) fail('cannot slice(' + a[0] + ', ' + a[1] + '), list is length ' + t.length); return t.slice(a[0], a[1]); },
    isSorted: function (t) { for (var i = 1; i < t.length; i++) if (compare('<', t[i], t[i - 1])) return false; return true; },
  };

  var IMGM = {
    registry: function (t) { return t.parts.host; },
    repository: function (t) { return t.parts.path; },
    identifier: function (t) { return t.parts.digest ? '@' + t.parts.digest : (t.parts.explicitTag ? ':' + t.parts.tag : ''); },
    tag: function (t) { return t.parts.explicitTag ? t.parts.tag : ''; },
    digest: function (t) { return t.parts.digest || ''; },
    containsDigest: function (t) { return !!t.parts.digest; },
  };
  var QM = {
    isGreaterThan: function (t, a) { return t.v > a[0].v; }, isLessThan: function (t, a) { return t.v < a[0].v; },
    compareTo: function (t, a) { return t.v < a[0].v ? -1 : t.v > a[0].v ? 1 : 0; },
    asApproximateFloat: function (t) { return dbl(t.v); }, asInteger: function (t) { return Math.trunc(t.v); }, isInteger: function (t) { return Number.isInteger(t.v); },
    sign: function (t) { return t.v < 0 ? -1 : t.v > 0 ? 1 : 0; },
  };

  /* ---------------- evaluator ---------------- */

  function selectField(obj, name, pos) {
    if (obj instanceof LazyMap) return obj.lookup(name);
    if (isMap(obj)) {
      if (Object.prototype.hasOwnProperty.call(obj, name) && obj[name] !== undefined) return obj[name];
      fail('no such key: ' + name, pos);
    }
    if (obj === null || obj === undefined) fail('no such key: ' + name, pos);
    return fail('type \'' + tname(obj) + '\' does not support field selection', pos);
  }

  function hasField(obj, name) {
    if (obj instanceof LazyMap) return obj.keys.indexOf(name) >= 0;
    if (isMap(obj)) return Object.prototype.hasOwnProperty.call(obj, name) && obj[name] !== undefined;
    if (obj === null || obj === undefined) return false;
    return fail('type \'' + tname(obj) + '\' does not support field selection');
  }

  function indexValue(obj, key, pos) {
    if (Array.isArray(obj)) {
      if (!isNum(key)) fail('unsupported index type \'' + tname(key) + '\' in list', pos);
      var i = nv(key);
      if (!Number.isInteger(i)) fail('unsupported index value in list', pos);
      if (i < 0 || i >= obj.length) fail('index out of bounds: ' + i, pos);
      return obj[i];
    }
    if (isMap(obj) || obj instanceof LazyMap) {
      if (typeof key !== 'string') {
        if (isMap(obj) && isNum(key) && Object.prototype.hasOwnProperty.call(obj, String(nv(key)))) return obj[String(nv(key))];
        fail('no such key: ' + celString(key), pos);
      }
      return selectField(obj, key, pos);
    }
    return overload('_[_]', [obj, key]);
  }

  function ev(n, sc, cx) {
    switch (n.t) {
      case 'lit': return n.v;
      case 'id':
        if (!(n.name in sc)) fail('no such attribute(s): ' + n.name, n.pos);
        return sc[n.name];
      case 'sel': {
        var o = ev(n.obj, sc, cx);
        if (n.opt || o instanceof Opt) {
          if (o instanceof Opt) { if (!o.has) return NONE; o = o.v; }
          if (o instanceof LazyMap) return o.keys.indexOf(n.name) >= 0 ? some(o.lookup(n.name)) : NONE;
          if (o === null || o === undefined) return NONE;
          if (!isMap(o)) fail('type \'' + tname(o) + '\' does not support field selection', n.pos);
          return hasField(o, n.name) ? some(o[n.name]) : NONE;
        }
        return selectField(o, n.name, n.pos);
      }
      case 'idx': {
        var ob = ev(n.obj, sc, cx), k = ev(n.idx, sc, cx);
        if (n.opt || ob instanceof Opt) {
          if (ob instanceof Opt) { if (!ob.has) return NONE; ob = ob.v; }
          if (ob === null || ob === undefined) return NONE;
          if (Array.isArray(ob)) { var ii = nv(k); return isInt(ii) && ii >= 0 && ii < ob.length ? some(ob[ii]) : NONE; }
          if (isMap(ob) || ob instanceof LazyMap) return typeof k === 'string' && hasField(ob, k) ? some(selectField(ob, k)) : NONE;
          return overload('_[?_]', [ob, k]);
        }
        return indexValue(ob, k, n.pos);
      }
      case 'un': {
        var v = ev(n.e, sc, cx);
        if (n.op === '!') { if (typeof v !== 'boolean') overload('!_', [v]); return !v; }
        if (isInt(v)) return checkInt(-v);
        if (isDouble(v)) return dbl(-nv(v));
        return overload('-_', [v]);
      }
      case 'bin': {
        var a = ev(n.l, sc, cx), b = ev(n.r, sc, cx);
        switch (n.op) {
          case '==': return celEquals(a, b);
          case '!=': return !celEquals(a, b);
          case '<': case '<=': case '>': case '>=': return compare(n.op, a, b);
          case '@in':
            if (Array.isArray(b)) return b.some(function (x) { return celEquals(a, x); });
            if (isMap(b) || b instanceof LazyMap) {
              if (typeof a !== 'string') { if (isNum(a) && isMap(b)) return Object.prototype.hasOwnProperty.call(b, String(nv(a))); return overload('@in', [a, b]); }
              return hasField(b, a);
            }
            return overload('@in', [a, b]);
          default: return arith(n.op, a, b);
        }
      }
      case 'and': case 'or': {
        var isAnd = n.t === 'and', le = null, re = null, lv, rv;
        try { lv = ev(n.l, sc, cx); } catch (e) { if (!(e instanceof CelError)) throw e; le = e; }
        if (!le) {
          if (typeof lv !== 'boolean') overload(isAnd ? '_&&_' : '_||_', [lv, true]);
          if (lv === !isAnd) return lv;
        }
        try { rv = ev(n.r, sc, cx); } catch (e2) { if (!(e2 instanceof CelError)) throw e2; re = e2; }
        if (!re) {
          if (typeof rv !== 'boolean') overload(isAnd ? '_&&_' : '_||_', [true, rv]);
          if (rv === !isAnd) return rv;
        }
        if (le) throw le;
        if (re) throw re;
        return isAnd ? true : false;
      }
      case 'cond': {
        var c = ev(n.c, sc, cx);
        if (typeof c !== 'boolean') overload('_?_:_', [c, 0, 0]);
        return c ? ev(n.a, sc, cx) : ev(n.b, sc, cx);
      }
      case 'list': {
        var out = [];
        n.items.forEach(function (it) {
          var x = ev(it.e, sc, cx);
          if (it.opt) { if (x instanceof Opt) { if (x.has) out.push(x.v); } else overload('optional.of', [x]); } else out.push(x);
        });
        return out;
      }
      case 'map': {
        var m = {};
        n.entries.forEach(function (en) {
          var key = ev(en.k, sc, cx), val = ev(en.v, sc, cx);
          if (!(typeof key === 'string' || isNum(key) || typeof key === 'boolean')) fail('unsupported key type: ' + tname(key));
          if (en.opt) { if (!(val instanceof Opt)) overload('optional.of', [val]); if (!val.has) return; val = val.v; }
          var ks = celString(typeof key === 'boolean' ? String(key) : key);
          if (Object.prototype.hasOwnProperty.call(m, ks)) fail('Failed with repeated key: ' + ks);
          m[ks] = val;
        });
        return m;
      }
      case 'obj': {
        var res = {};
        n.fields.forEach(function (f) {
          var val = ev(f.e, sc, cx);
          if (f.opt) { if (!(val instanceof Opt)) overload('optional.of', [val]); if (!val.has) return; val = val.v; }
          res[f.name] = val;
        });
        return res;
      }
      case 'call': return evalCall(n, sc, cx);
      default: return fail('unsupported expression');
    }
  }

  function qualified(n) {
    if (n.t === 'id') return n.name;
    if (n.t === 'sel' && !n.opt) { var q = qualified(n.obj); return q === null ? null : q + '.' + n.name; }
    return null;
  }
  function rootId(n) { return n.t === 'id' ? n.name : n.t === 'sel' ? rootId(n.obj) : null; }

  function iterate(t) {
    if (Array.isArray(t)) return t;
    if (isMap(t)) return Object.keys(t);
    if (t instanceof LazyMap) return t.keys.slice();
    return null;
  }

  function evalMacro(n, sc, cx) {
    var fn = n.fn, target = ev(n.target, sc, cx);
    if (fn === 'optMap' || fn === 'optFlatMap') {
      if (!(target instanceof Opt) || n.args.length !== 2 || n.args[0].t !== 'id') return memberOverload(fn, target, []);
      if (!target.has) return NONE;
      var s1 = Object.create(sc);
      s1[n.args[0].name] = target.v;
      var r1 = ev(n.args[1], s1, cx);
      return fn === 'optMap' ? some(r1) : r1;
    }
    var items = iterate(target);
    if (!items) return memberOverload(fn, target, []);
    var want = fn === 'map' ? [2, 3] : [2];
    if (want.indexOf(n.args.length) < 0 || n.args[0].t !== 'id') fail('found no matching overload for \'' + fn + '\' applied to \'' + tname(target) + '.(' + n.args.map(function () { return 'dyn'; }).join(', ') + ')\'', n.pos);
    var name = n.args[0].name, body = n.args[n.args.length - 1];
    var filt = fn === 'map' && n.args.length === 3 ? n.args[1] : null;
    function bind(x) { var s = Object.create(sc); s[name] = x; return s; }
    function test(expr, x) {
      var v = ev(expr, bind(x), cx);
      if (typeof v !== 'boolean') fail('expected bool result from macro predicate, got ' + tname(v));
      return v;
    }
    var i, firstErr = null, out;
    if (fn === 'all' || fn === 'exists') {
      var absorb = fn === 'exists';
      for (i = 0; i < items.length; i++) {
        try { if (test(body, items[i]) === absorb) return absorb; }
        catch (e) { if (!(e instanceof CelError)) throw e; if (!firstErr) firstErr = e; }
      }
      if (firstErr) throw firstErr;
      return !absorb;
    }
    if (fn === 'exists_one' || fn === 'existsOne') {
      var cnt = 0;
      for (i = 0; i < items.length; i++) if (test(body, items[i])) cnt++;
      return cnt === 1;
    }
    out = [];
    for (i = 0; i < items.length; i++) {
      if (filt && !test(filt, items[i])) continue;
      if (fn === 'filter') { if (test(body, items[i])) out.push(items[i]); } else out.push(ev(body, bind(items[i]), cx));
    }
    return out;
  }

  function evalCall(n, sc, cx) {
    var fn = n.fn, args, target;
    if (!n.target) {
      if (fn === 'has') {
        var a0 = n.args[0];
        if (n.args.length !== 1 || !a0 || a0.t !== 'sel') fail('invalid argument to has() macro', n.pos);
        return hasField(ev(a0.obj, sc, cx), a0.name);
      }
      args = n.args.map(function (a) { return ev(a, sc, cx); });
      if (cx.functions && cx.functions[fn]) return cx.functions[fn](args, undefined, fn);
      if (GLOBAL[fn]) return GLOBAL[fn](args);
      return fail('undeclared reference to \'' + fn + '\' (in container \'\')', n.pos);
    }
    var q = qualified(n.target), root = rootId(n.target);
    if (q && !(root in sc)) {
      var full = q + '.' + fn;
      if (cx.functions && cx.functions[full]) return cx.functions[full](n.args.map(function (a) { return ev(a, sc, cx); }), undefined, full);
      if (NAMESPACED[full]) return NAMESPACED[full](n.args.map(function (a) { return ev(a, sc, cx); }));
      return fail('undeclared reference to \'' + full + '\' (in container \'\')', n.pos);
    }
    if (MACROS[fn]) return evalMacro(n, sc, cx);
    target = ev(n.target, sc, cx);
    args = n.args.map(function (a) { return ev(a, sc, cx); });
    if (cx.methods && cx.methods[fn]) { var hit = cx.methods[fn](target, args); if (hit !== undefined) return hit; }
    if (target instanceof Opt) {
      if (fn === 'hasValue' && !args.length) return target.has;
      if (fn === 'value' && !args.length) { if (!target.has) fail('optional.none() dereference'); return target.v; }
      if (fn === 'orValue' && args.length === 1) return target.has ? target.v : args[0];
      if (fn === 'or' && args.length === 1 && args[0] instanceof Opt) return target.has ? target : args[0];
      return memberOverload(fn, target, args);
    }
    if (target instanceof Img && IMGM[fn] && !args.length) return IMGM[fn](target);
    if (target instanceof Quantity && QM[fn]) return QM[fn](target, args);
    if (typeof target === 'string' && STR[fn]) return STR[fn](target, args);
    if (Array.isArray(target)) {
      if (LIST[fn] && fn !== 'slice' && !args.length) return LIST[fn](target);
      if (fn === 'slice') return LIST.slice(target, args);
      if (STR[fn] && (fn === 'join' || fn === 'indexOf' || fn === 'lastIndexOf' || fn === 'size')) return STR[fn](target, args);
    }
    if ((isMap(target) || target instanceof LazyMap) && fn === 'size' && !args.length) return GLOBAL.size([target]);
    return memberOverload(fn, target, args);
  }

  var TYPE_NAMES = ['int', 'uint', 'double', 'string', 'bool', 'list', 'map', 'null_type', 'type', 'bytes'];
  function scopeFrom(bindings) {
    var sc = Object.create(null);
    TYPE_NAMES.forEach(function (k) { sc[k] = new TypeVal(k); });
    Object.keys(bindings || {}).forEach(function (k) { sc[k] = bindings[k]; });
    return sc;
  }

  var cache = Object.create(null);
  function compile(src) {
    var prog = cache[src];
    if (prog) return prog;
    var ast = parse(src);
    prog = { source: src, ast: ast, eval: function (bindings, opts) { return ev(ast, scopeFrom(bindings), opts || {}); } };
    cache[src] = prog;
    return prog;
  }

  function evaluate(src, bindings, opts) { return compile(src).eval(bindings, opts); }

  // Static check: syntax plus undeclared references. names: the identifiers (variables) that are in scope.
  function check(src, names, funcs) {
    var ast;
    try { ast = parse(src); } catch (e) { if (e instanceof CelError) return e; throw e; }
    var known = Object.create(null);
    TYPE_NAMES.forEach(function (k) { known[k] = true; });
    (names || []).forEach(function (k) { known[k] = true; });
    var err = null;
    function walk(n, scope) {
      if (err || !n) return;
      var sc, i;
      switch (n.t) {
        case 'id': if (!scope[n.name]) err = new CelError('undeclared reference to \'' + n.name + '\' (in container \'\')', n.pos); break;
        case 'sel': walk(n.obj, scope); break;
        case 'idx': walk(n.obj, scope); walk(n.idx, scope); break;
        case 'un': walk(n.e, scope); break;
        case 'bin': case 'and': case 'or': walk(n.l, scope); walk(n.r, scope); break;
        case 'cond': walk(n.c, scope); walk(n.a, scope); walk(n.b, scope); break;
        case 'list': n.items.forEach(function (it) { walk(it.e, scope); }); break;
        case 'map': n.entries.forEach(function (en) { walk(en.k, scope); walk(en.v, scope); }); break;
        case 'obj': n.fields.forEach(function (f) { walk(f.e, scope); }); break;
        case 'call':
          if (!n.target) {
            if (n.fn === 'has') { walk(n.args[0], scope); return; }
            if (!GLOBAL[n.fn] && !(funcs && funcs.indexOf(n.fn) >= 0)) { err = new CelError('undeclared reference to \'' + n.fn + '\' (in container \'\')', n.pos); return; }
            n.args.forEach(function (a) { walk(a, scope); });
            return;
          }
          var q = qualified(n.target), root = rootId(n.target);
          if (q && !scope[root]) {
            var full = q + '.' + n.fn;
            if (!NAMESPACED[full] && !(funcs && funcs.indexOf(full) >= 0)) err = new CelError('undeclared reference to \'' + q.split('.')[0] + '\' (in container \'\')', n.target.pos);
            else n.args.forEach(function (a) { walk(a, scope); });
            return;
          }
          walk(n.target, scope);
          if (MACROS[n.fn] && n.args.length && n.args[0].t === 'id') {
            sc = Object.create(scope);
            sc[n.args[0].name] = true;
            for (i = 1; i < n.args.length; i++) walk(n.args[i], sc);
          } else n.args.forEach(function (a) { walk(a, scope); });
          break;
        default: break;
      }
    }
    walk(ast, known);
    return err;
  }

  KS.cel = {
    CelError: CelError, parse: parse, compile: compile, evaluate: evaluate, check: check, toJS: toJS, LazyMap: LazyMap,
    equals: celEquals, typeName: rtype, Dbl: Dbl, UInt: UInt, Opt: Opt,
  };
})();
