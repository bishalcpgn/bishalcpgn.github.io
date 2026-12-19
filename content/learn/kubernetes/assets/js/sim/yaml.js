/* yaml.js: YAML parser and kubectl-style emitter (owner: cluster). See docs/engine.md §2.
 * Behaviour follows go-yaml v2 / sigs.k8s.io/yaml as used by kubectl: YAML 1.1 scalars, documents
 * parsed separately (line numbers are relative to each document, like kubectl's YAML splitter),
 * and the same error texts for the mistakes learners make most. */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};

  /* ---------- errors ---------- */

  function yamlError(line, reason) {
    var msg = line > 0 ? 'yaml: line ' + line + ': ' + reason : 'yaml: ' + reason;
    var e = new Error(msg);
    e.name = 'YAMLError';
    e.line = line;
    e.reason = reason;
    return e;
  }

  // go-yaml reports scanner errors with 1-based lines but parser errors with the 0-based line.
  function scannerError(line, reason) { return yamlError(line, reason); }
  function parserError(line, reason) { return yamlError(line - 1, reason); }

  /* ---------- scalar resolution (YAML 1.1, go-yaml v2) ---------- */

  var BOOLS = {
    y: true, Y: true, yes: true, Yes: true, YES: true, on: true, On: true, ON: true, true: true, True: true, TRUE: true,
    n: false, N: false, no: false, No: false, NO: false, off: false, Off: false, OFF: false, false: false, False: false, FALSE: false,
  };
  var NULLS = { '': 1, '~': 1, 'null': 1, 'Null': 1, 'NULL': 1 };
  var FLOAT_RE = /^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/;
  var TIMESTAMP_RE = /^\d{4}-\d{1,2}-\d{1,2}(?:(?:[Tt]\d{1,2}:\d{1,2}:\d{1,2}(?:\.\d+)?(?:Z|[-+]\d{2}:\d{2}))|(?: \d{1,2}:\d{1,2}:\d{1,2}(?:\.\d+)?))?$/;
  var BASE60_RE = /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$/;

  function parseIntBase0(s) {
    var sign = 1;
    var t = s;
    if (t[0] === '+' || t[0] === '-') { if (t[0] === '-') sign = -1; t = t.slice(1); }
    if (/^0[xX][0-9a-fA-F]+$/.test(t)) return sign * parseInt(t.slice(2), 16);
    if (/^0[oO][0-7]+$/.test(t)) return sign * parseInt(t.slice(2), 8);
    if (/^0[bB][01]+$/.test(t)) return sign * parseInt(t.slice(2), 2);
    if (/^0[0-7]+$/.test(t)) return sign * parseInt(t, 8);
    if (/^(0|[1-9][0-9]*)$/.test(t)) return sign * parseInt(t, 10);
    return null;
  }

  function resolveKind(s) {
    if (NULLS[s]) return 'null';
    if (Object.prototype.hasOwnProperty.call(BOOLS, s)) return 'bool';
    if (s === '<<') return 'merge';
    if (/^[-+]?\.(inf|Inf|INF)$/.test(s) || /^\.(nan|NaN|NAN)$/.test(s)) return 'float';
    var c = s[0];
    if (c === '.' ) return FLOAT_RE.test(s) ? 'float' : 'str';
    if (!/[-+0-9]/.test(c)) return 'str';
    if (TIMESTAMP_RE.test(s)) return 'timestamp';
    var plain = s.replace(/_/g, '');
    if (parseIntBase0(plain) !== null) return 'int';
    if (FLOAT_RE.test(plain)) return 'float';
    return 'str';
  }

  function resolvePlain(s) {
    switch (resolveKind(s)) {
      case 'null': return null;
      case 'bool': return BOOLS[s];
      case 'int': return parseIntBase0(s.replace(/_/g, ''));
      case 'float':
        if (/inf$/i.test(s)) return s[0] === '-' ? -Infinity : Infinity;
        if (/nan$/i.test(s)) return NaN;
        return parseFloat(s.replace(/_/g, ''));
      case 'timestamp': return normalizeTimestamp(s);
      default: return s;
    }
  }

  function normalizeTimestamp(s) {
    var m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
    if (m) return m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]) + 'T00:00:00Z';
    return s;
  }
  function pad2(x) { return x.length < 2 ? '0' + x : x; }

  function applyTag(tag, value, raw, quoted) {
    if (!tag) return value;
    switch (tag) {
      case '!!str': case 'tag:yaml.org,2002:str': return raw === null || raw === undefined ? '' : String(raw);
      case '!!int': return parseIntBase0(String(raw).replace(/_/g, ''));
      case '!!float': return parseFloat(String(raw));
      case '!!bool': return BOOLS[String(raw)] !== undefined ? BOOLS[String(raw)] : value;
      case '!!null': return null;
      default: return quoted ? value : value;
    }
  }

  function keyString(v) {
    if (v === null) return 'null';
    if (typeof v === 'boolean' || typeof v === 'number') return String(v);
    if (typeof v === 'string') return v;
    return JSON.stringify(v);
  }

  /* ---------- line helpers ---------- */

  function indentOf(s) {
    var i = 0;
    while (i < s.length && s[i] === ' ') i++;
    return i;
  }

  function isBlank(s) { return /^[ \t]*$/.test(s); }

  function isBlankOrComment(s) {
    var i = 0;
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    return i >= s.length || s[i] === '#';
  }

  function isSeqLine(s, ind) {
    return s[ind] === '-' && (ind + 1 >= s.length || s[ind + 1] === ' ' || s[ind + 1] === '\t');
  }

  function spaces(n) { return n > 0 ? new Array(n + 1).join(' ') : ''; }

  /* ---------- document parser ---------- */

  function DocParser(lines, eofLine) {
    this.lines = lines;          // [{ n, s }]
    this.end = lines.length;
    this.eofLine = eofLine;      // 1-based line of the end-of-document mark
    this.i = 0;
    this.anchors = {};
    this.dups = [];
  }

  DocParser.prototype.peekSig = function () {
    var j = this.i;
    while (j < this.end && isBlankOrComment(this.lines[j].s)) j++;
    return j < this.end ? j : -1;
  };

  DocParser.prototype.checkTabs = function (j) {
    var line = this.lines[j];
    if (line.virtual) return;
    var m = /^([ \t]*)/.exec(line.s);
    if (m[1].indexOf('\t') >= 0) throw scannerError(line.n, 'found character that cannot start any token');
  };

  DocParser.prototype.parse = function () {
    var j = this.peekSig();
    if (j < 0) return undefined;
    this.checkTabs(j);
    this.i = j;
    var ind = indentOf(this.lines[j].s);
    var value = this.parseBlockNode(j, ind, -1);
    var k = this.peekSig();
    if (k >= 0) {
      this.checkTabs(k);
      var kind = indentOf(this.lines[k].s);
      if (kind < ind) throw parserError(this.lines[k].n, 'did not find expected <document start>');
      throw parserError(this.lines[k].n, 'did not find expected <document start>');
    }
    return value;
  };

  DocParser.prototype.parseBlockNode = function (li, ind, parentIndent) {
    var s = this.lines[li].s;
    this.checkTabs(li);
    if (isSeqLine(s, ind)) return this.parseBlockSeq(li, ind, false);
    if (scanKey(s, ind, this.lines[li].n)) return this.parseBlockMap(li, ind);
    return this.parseInlineValue(li, ind, parentIndent, 'node');
  };

  DocParser.prototype.parseBlockMap = function (li, ind) {
    var obj = {};
    var seen = {};
    this.i = li;
    for (;;) {
      var line = this.lines[this.i];
      var s = line.s;
      var key = scanKey(s, ind, line.n);
      if (!key) {
        if (isSeqLine(s, ind)) throw parserError(line.n, 'did not find expected key');
        throw scannerError(this.nextTokenLineAfterScalar(this.i, ind), "could not find expected ':'");
      }
      var name = key.quoted ? key.key : keyString(resolvePlain(key.key));
      var value = this.parseMapValue(this.i, key.valueStart, ind);
      if (name === '<<' && !key.quoted) {
        mergeInto(obj, value);
      } else {
        if (seen[name]) this.dups.push({ line: line.n, key: name });
        seen[name] = true;
        obj[name] = value;
      }
      var n = this.peekSig();
      if (n < 0) break;
      this.checkTabs(n);
      var nind = indentOf(this.lines[n].s);
      if (nind < ind) break;
      if (nind > ind) throw parserError(this.lines[n].n, 'did not find expected key');
      if (isSeqLine(this.lines[n].s, ind)) throw parserError(this.lines[n].n, 'did not find expected key');
      this.i = n;
    }
    return obj;
  };

  DocParser.prototype.nextTokenLineAfterScalar = function (li, ind) {
    var j = li + 1;
    while (j < this.end) {
      var s = this.lines[j].s;
      if (isBlankOrComment(s) || indentOf(s) > ind) { j++; continue; }
      break;
    }
    return j < this.end ? this.lines[j].n : this.eofLine;
  };

  DocParser.prototype.parseMapValue = function (li, col, mapIndent) {
    var s = this.lines[li].s;
    var c = col;
    while (c < s.length && (s[c] === ' ' || s[c] === '\t')) c++;
    if (c >= s.length || s[c] === '#') {
      this.i = li + 1;
      var j = this.peekSig();
      if (j < 0) return null;
      this.checkTabs(j);
      var jind = indentOf(this.lines[j].s);
      if (jind > mapIndent) { this.i = j; return this.parseBlockNode(j, jind, mapIndent); }
      if (jind === mapIndent && isSeqLine(this.lines[j].s, mapIndent)) { this.i = j; return this.parseBlockSeq(j, mapIndent, true); }
      return null;
    }
    return this.parseInlineValue(li, c, mapIndent, 'value');
  };

  DocParser.prototype.parseBlockSeq = function (li, ind, indentless) {
    var arr = [];
    this.i = li;
    for (;;) {
      var line = this.lines[this.i];
      var s = line.s;
      var c = ind + 1;
      while (c < s.length && s[c] === ' ') c++;
      var item;
      if (c >= s.length || s[c] === '#') {
        this.i += 1;
        var j = this.peekSig();
        if (j >= 0 && indentOf(this.lines[j].s) > ind) {
          this.checkTabs(j);
          this.i = j;
          item = this.parseBlockNode(j, indentOf(this.lines[j].s), ind);
        } else {
          item = null;
        }
      } else {
        if (s[c] === '\t') throw scannerError(line.n, 'found character that cannot start any token');
        this.lines[this.i] = { n: line.n, s: spaces(c) + s.slice(c), virtual: true };
        item = this.parseBlockNode(this.i, c, ind);
      }
      arr.push(item);
      var n = this.peekSig();
      if (n < 0) break;
      this.checkTabs(n);
      var nind = indentOf(this.lines[n].s);
      if (nind < ind) break;
      if (nind === ind && isSeqLine(this.lines[n].s, ind)) { this.i = n; continue; }
      if (indentless) break;
      throw parserError(this.lines[n].n, "did not find expected '-' indicator");
    }
    return arr;
  };

  // Parses a node that starts at (li, col) on the current line: scalars, quoted, flow, block scalars, aliases.
  DocParser.prototype.parseInlineValue = function (li, col, parentIndent, context) {
    var s = this.lines[li].s;
    var n = this.lines[li].n;
    var props = { anchor: null, tag: null };
    col = this.parseProperties(s, col, props, n);
    if (col >= s.length || s[col] === '#') {
      this.i = li + 1;
      var j = this.peekSig();
      var v = null;
      if (j >= 0 && indentOf(this.lines[j].s) > parentIndent) {
        this.i = j;
        v = this.parseBlockNode(j, indentOf(this.lines[j].s), parentIndent);
      }
      return this.finish(props, v, v, false);
    }
    var ch = s[col];
    var next = s[col + 1];
    if (ch === '*') {
      var m = /^\*([^\s,\[\]{}]+)/.exec(s.slice(col));
      var name = m ? m[1] : '';
      if (!Object.prototype.hasOwnProperty.call(this.anchors, name)) throw yamlError(0, "unknown anchor '" + name + "' referenced");
      this.expectLineEnd(li, col + 1 + name.length, context);
      this.i = li + 1;
      return clone(this.anchors[name]);
    }
    if (ch === '|' || ch === '>') return this.finish(props, this.parseBlockScalar(li, col, parentIndent), null, true);
    if (ch === '"' || ch === "'") {
      var q = this.parseQuoted(li, col);
      this.expectLineEnd(q.li, q.col, context);
      this.i = q.li + 1;
      return this.finish(props, q.value, q.value, true);
    }
    if (ch === '[' || ch === '{') {
      var f = new FlowParser(this, li, col);
      var fv = f.parseNode();
      this.expectLineEnd(f.li, f.col, context);
      this.i = f.li + 1;
      return this.finish(props, fv, fv, true);
    }
    if (ch === '-' && (next === undefined || next === ' ' || next === '\t')) {
      throw scannerError(n, 'block sequence entries are not allowed in this context');
    }
    if ((ch === '?' || ch === ':') && (next === undefined || next === ' ' || next === '\t')) {
      throw scannerError(n, ch === '?' ? 'mapping keys are not allowed in this context' : 'mapping values are not allowed in this context');
    }
    if (ch === '@' || ch === '`' || ch === '%') throw scannerError(n, 'found character that cannot start any token');
    var raw = this.parsePlain(li, col, parentIndent);
    return this.finish(props, resolvePlain(raw), raw, false);
  };

  DocParser.prototype.finish = function (props, value, raw, quoted) {
    var v = props.tag ? applyTag(props.tag, value, raw, quoted) : value;
    if (props.anchor) this.anchors[props.anchor] = v;
    return v;
  };

  DocParser.prototype.parseProperties = function (s, col, props, n) {
    for (;;) {
      if (s[col] === '&') {
        var m = /^&([^\s,\[\]{}]+)/.exec(s.slice(col));
        if (!m) throw scannerError(n, 'did not find expected alphabetic or numeric character');
        props.anchor = m[1];
        col += m[0].length;
      } else if (s[col] === '!') {
        var t = /^!\S*/.exec(s.slice(col));
        props.tag = t[0];
        col += t[0].length;
      } else {
        return col;
      }
      while (col < s.length && (s[col] === ' ' || s[col] === '\t')) col++;
    }
  };

  DocParser.prototype.expectLineEnd = function (li, col, context) {
    var s = this.lines[li].s;
    var c = col;
    while (c < s.length && (s[c] === ' ' || s[c] === '\t')) c++;
    if (c >= s.length || s[c] === '#') return;
    if (s[c] === ':' && (c + 1 >= s.length || s[c + 1] === ' ' || s[c + 1] === '\t')) {
      throw scannerError(this.lines[li].n, 'mapping values are not allowed in this context');
    }
    throw parserError(this.lines[li].n, context === 'value' || context === 'node' ? 'did not find expected key' : 'did not find expected <document start>');
  };

  function scanPlainLine(s, col, n) {
    var out = '';
    for (var j = col; j < s.length; j++) {
      var c = s[j];
      if (c === ':' && (j + 1 >= s.length || s[j + 1] === ' ' || s[j + 1] === '\t')) {
        throw scannerError(n, 'mapping values are not allowed in this context');
      }
      if (c === '#' && j > col && (s[j - 1] === ' ' || s[j - 1] === '\t')) return { text: out.replace(/[ \t]+$/, ''), comment: true };
      out += c;
    }
    return { text: out.replace(/[ \t]+$/, ''), comment: false };
  }

  DocParser.prototype.parsePlain = function (li, col, parentIndent) {
    var first = scanPlainLine(this.lines[li].s, col, this.lines[li].n);
    var result = first.text;
    this.i = li + 1;
    if (first.comment) return result;
    var breaks = 0;
    var j = this.i;
    while (j < this.end) {
      var s = this.lines[j].s;
      if (isBlank(s)) { breaks++; j++; continue; }
      var ind = indentOf(s);
      if (ind <= parentIndent) break;
      if (s[ind] === '#') break;
      if (s[ind] === '\t') throw scannerError(this.lines[j].n, 'found a tab character that violates indentation');
      if (/^(---|\.\.\.)(\s|$)/.test(s)) break;
      var seg = scanPlainLine(s, ind, this.lines[j].n);
      result += breaks ? new Array(breaks + 1).join('\n') : ' ';
      result += seg.text;
      breaks = 0;
      j++;
      this.i = j;
      if (seg.comment) break;
    }
    return result;
  };

  var ESCAPES = { '0': '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: ' ', P: ' ' };

  DocParser.prototype.parseQuoted = function (li, col) {
    var q = this.lines[li].s[col];
    var j = col + 1;
    var out = '';
    for (;;) {
      var s = this.lines[li].s;
      var escapedBreak = false;
      while (j < s.length) {
        var c = s[j];
        if (q === "'") {
          if (c === "'") {
            if (s[j + 1] === "'") { out += "'"; j += 2; continue; }
            return { value: out, li: li, col: j + 1 };
          }
          out += c; j++; continue;
        }
        if (c === '"') return { value: out, li: li, col: j + 1 };
        if (c === '\\') {
          if (j + 1 >= s.length) { escapedBreak = true; j++; break; }
          var e = s[j + 1];
          if (e === 'x' || e === 'u' || e === 'U') {
            var len = e === 'x' ? 2 : e === 'u' ? 4 : 8;
            var hex = s.substr(j + 2, len);
            if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) throw scannerError(this.lines[li].n, 'did not find expected hexdecimal number');
            out += String.fromCodePoint(parseInt(hex, 16));
            j += 2 + len;
            continue;
          }
          if (ESCAPES[e] === undefined) throw scannerError(this.lines[li].n, 'found unknown escape character');
          out += ESCAPES[e];
          j += 2;
          continue;
        }
        out += c; j++;
      }
      li++;
      if (!escapedBreak) out = out.replace(/[ \t]+$/, '');
      var breaks = 0;
      while (li < this.end && isBlank(this.lines[li].s)) { breaks++; li++; }
      if (li >= this.end) throw scannerError(this.eofLine, 'found unexpected end of stream');
      if (/^(---|\.\.\.)(\s|$)/.test(this.lines[li].s)) throw scannerError(this.lines[li].n, 'found unexpected document indicator');
      if (escapedBreak) out += breaks ? new Array(breaks + 1).join('\n') : '';
      else out += breaks ? new Array(breaks + 1).join('\n') : ' ';
      j = 0;
      var ns = this.lines[li].s;
      while (j < ns.length && (ns[j] === ' ' || ns[j] === '\t')) j++;
    }
  };

  DocParser.prototype.parseBlockScalar = function (li, col, parentIndent) {
    var s = this.lines[li].s;
    var n = this.lines[li].n;
    var literal = s[col] === '|';
    var chomp = 'clip';
    var explicit = 0;
    var j = col + 1;
    while (j < s.length && /[-+0-9]/.test(s[j])) {
      if (s[j] === '-') chomp = 'strip';
      else if (s[j] === '+') chomp = 'keep';
      else if (s[j] === '0') throw scannerError(n, 'found an indentation indicator equal to 0');
      else explicit = parseInt(s[j], 10);
      j++;
    }
    while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++;
    if (j < s.length && s[j] !== '#') throw scannerError(n, 'did not find expected comment or line break');
    var base = parentIndent < 0 ? 0 : parentIndent;
    var indent;
    var k = li + 1;
    if (explicit) {
      indent = (parentIndent < 0 ? 0 : parentIndent) + explicit;
    } else {
      var t = k;
      while (t < this.end && isBlank(this.lines[t].s) && !/^(---|\.\.\.)(\s|$)/.test(this.lines[t].s)) t++;
      indent = t < this.end ? indentOf(this.lines[t].s) : 0;
      if (indent < base + 1) indent = base + 1;
      if (parentIndent < 0 && indent < 1) indent = 1;
    }
    var out = [];
    while (k < this.end) {
      var line = this.lines[k].s;
      if (/^(---|\.\.\.)(\s|$)/.test(line)) break;
      if (isBlank(line)) {
        out.push(line.length > indent ? line.slice(indent) : '');
        k++;
        continue;
      }
      if (indentOf(line) < indent) break;
      out.push(line.slice(indent));
      k++;
    }
    this.i = k;
    var trailing = 0;
    while (out.length && /^[ \t]*$/.test(out[out.length - 1]) && out[out.length - 1].length === 0) { out.pop(); trailing++; }
    while (out.length && out[out.length - 1] === '') { out.pop(); trailing++; }
    if (!out.length) return chomp === 'keep' ? new Array(trailing + 1).join('\n') : '';
    var body = literal ? out.join('\n') : foldLines(out);
    if (chomp === 'strip') return body;
    if (chomp === 'clip') return body + '\n';
    return body + '\n' + new Array(trailing + 1).join('\n');
  };

  function foldLines(lines) {
    var result = '';
    var empty = 0;
    var started = false;
    var moreIndented = false;
    lines.forEach(function (l) {
      if (l === '') { empty++; return; }
      var isMore = l[0] === ' ' || l[0] === '\t';
      if (!started) result += new Array(empty + 1).join('\n');
      else if (isMore || moreIndented) result += new Array(empty + 2).join('\n');
      else if (empty === 0) result += ' ';
      else result += new Array(empty + 1).join('\n');
      result += l;
      started = true;
      moreIndented = isMore;
      empty = 0;
    });
    return result;
  }

  function scanKey(s, ind, n) {
    var c = s[ind];
    if (c === undefined) return null;
    if (c === '"' || c === "'") {
      var j = ind + 1;
      var out = '';
      while (j < s.length) {
        if (c === "'" && s[j] === "'" && s[j + 1] === "'") { out += "'"; j += 2; continue; }
        if (c === '"' && s[j] === '\\') {
          var e = s[j + 1];
          if (e === 'x' || e === 'u' || e === 'U') {
            var len = e === 'x' ? 2 : e === 'u' ? 4 : 8;
            out += String.fromCodePoint(parseInt(s.substr(j + 2, len), 16) || 0);
            j += 2 + len;
            continue;
          }
          out += ESCAPES[e] !== undefined ? ESCAPES[e] : e;
          j += 2;
          continue;
        }
        if (s[j] === c) break;
        out += s[j];
        j++;
      }
      if (j >= s.length) return null;
      var k = j + 1;
      while (k < s.length && s[k] === ' ') k++;
      if (s[k] === ':' && (k + 1 >= s.length || s[k + 1] === ' ' || s[k + 1] === '\t')) return { key: out, quoted: true, valueStart: k + 1 };
      return null;
    }
    if ('[]{}#&*!|>%@`,'.indexOf(c) >= 0) {
      if (c === '&' || c === '!') return null;
      return null;
    }
    if ((c === '-' || c === '?' || c === ':') && (s[ind + 1] === undefined || s[ind + 1] === ' ' || s[ind + 1] === '\t')) return null;
    for (var i = ind; i < s.length; i++) {
      var ch = s[i];
      if (ch === '#' && i > ind && (s[i - 1] === ' ' || s[i - 1] === '\t')) return null;
      if (ch === ':' && (i + 1 >= s.length || s[i + 1] === ' ' || s[i + 1] === '\t')) {
        return { key: s.slice(ind, i).replace(/[ \t]+$/, ''), quoted: false, valueStart: i + 1 };
      }
    }
    return null;
  }

  function mergeInto(obj, value) {
    var sources = Array.isArray(value) ? value : [value];
    sources.forEach(function (src) {
      if (!src || typeof src !== 'object' || Array.isArray(src)) throw yamlError(0, 'map merge requires map or sequence of maps as the value');
      Object.keys(src).forEach(function (k) {
        if (!Object.prototype.hasOwnProperty.call(obj, k)) obj[k] = clone(src[k]);
      });
    });
  }

  function clone(v) {
    if (v === null || typeof v !== 'object') return v;
    return JSON.parse(JSON.stringify(v));
  }

  /* ---------- flow collections ---------- */

  function FlowParser(doc, li, col) {
    this.doc = doc;
    this.li = li;
    this.col = col;
  }

  FlowParser.prototype.line = function () { return this.doc.lines[this.li]; };

  FlowParser.prototype.skip = function () {
    for (;;) {
      var line = this.doc.lines[this.li];
      if (!line) return false;
      var s = line.s;
      while (this.col < s.length && (s[this.col] === ' ' || s[this.col] === '\t')) this.col++;
      if (this.col < s.length && s[this.col] === '#' && (this.col === 0 || /[ \t]/.test(s[this.col - 1]))) this.col = s.length;
      if (this.col < s.length) return true;
      if (this.li + 1 >= this.doc.end) return false;
      this.li++;
      this.col = 0;
    }
  };

  FlowParser.prototype.peek = function () {
    if (!this.skip()) return null;
    return this.line().s[this.col];
  };

  FlowParser.prototype.eofError = function (closing) {
    return parserError(this.doc.eofLine, "did not find expected ',' or '" + closing + "'");
  };

  FlowParser.prototype.parseNode = function () {
    var c = this.peek();
    if (c === null) throw scannerError(this.doc.eofLine, 'found unexpected end of stream');
    var props = { anchor: null, tag: null };
    if (c === '&' || c === '!') {
      this.col = this.doc.parseProperties(this.line().s, this.col, props, this.line().n);
      c = this.peek();
    }
    var v;
    if (c === '[') v = this.parseSeq();
    else if (c === '{') v = this.parseMap();
    else if (c === '"' || c === "'") {
      var q = this.doc.parseQuoted(this.li, this.col);
      this.li = q.li;
      this.col = q.col;
      v = q.value;
      return this.doc.finish(props, v, v, true);
    } else if (c === '*') {
      var m = /^\*([^\s,\[\]{}]+)/.exec(this.line().s.slice(this.col));
      var name = m ? m[1] : '';
      this.col += 1 + name.length;
      if (!Object.prototype.hasOwnProperty.call(this.doc.anchors, name)) throw yamlError(0, "unknown anchor '" + name + "' referenced");
      return clone(this.doc.anchors[name]);
    } else {
      var raw = this.parsePlain();
      return this.doc.finish(props, resolvePlain(raw), raw, false);
    }
    return this.doc.finish(props, v, v, true);
  };

  FlowParser.prototype.parsePlain = function () {
    var out = '';
    for (;;) {
      var s = this.line().s;
      while (this.col < s.length) {
        var c = s[this.col];
        if (c === ',' || c === ']' || c === '}' || c === '[' || c === '{') return out.replace(/[ \t]+$/, '');
        if (c === ':' && (this.col + 1 >= s.length || /[ \t,\[\]{}]/.test(s[this.col + 1]))) return out.replace(/[ \t]+$/, '');
        if (c === '#' && this.col > 0 && /[ \t]/.test(s[this.col - 1])) { this.col = s.length; break; }
        out += c;
        this.col++;
      }
      if (this.li + 1 >= this.doc.end) return out.replace(/[ \t]+$/, '');
      var nextLine = this.doc.lines[this.li + 1].s;
      var t = nextLine.replace(/^[ \t]+/, '');
      if (!t || /^[,\]}#]/.test(t)) return out.replace(/[ \t]+$/, '');
      this.li++;
      this.col = nextLine.length - t.length;
      out = out.replace(/[ \t]+$/, '') + ' ';
    }
  };

  FlowParser.prototype.parseSeq = function () {
    this.col++;
    var arr = [];
    for (;;) {
      var c = this.peek();
      if (c === null) throw this.eofError(']');
      if (c === ']') { this.col++; return arr; }
      var item = this.parseNode();
      var d = this.peek();
      if (d === ':') {
        this.col++;
        var obj = {};
        obj[keyString(item)] = this.peekValueAfterColon(']');
        item = obj;
        d = this.peek();
      }
      arr.push(item);
      if (d === ',') { this.col++; continue; }
      if (d === ']') { this.col++; return arr; }
      if (d === null) throw this.eofError(']');
      throw parserError(this.line().n, "did not find expected ',' or ']'");
    }
  };

  FlowParser.prototype.peekValueAfterColon = function (closing) {
    var c = this.peek();
    if (c === ',' || c === closing) return null;
    return this.parseNode();
  };

  FlowParser.prototype.parseMap = function () {
    this.col++;
    var obj = {};
    for (;;) {
      var c = this.peek();
      if (c === null) throw this.eofError('}');
      if (c === '}') { this.col++; return obj; }
      var quoted = c === '"' || c === "'";
      var key = this.parseNode();
      var name = quoted ? String(key) : keyString(key);
      var d = this.peek();
      var value = null;
      if (d === ':') {
        this.col++;
        value = this.peekValueAfterColon('}');
        d = this.peek();
      }
      obj[name] = value;
      if (d === ',') { this.col++; continue; }
      if (d === '}') { this.col++; return obj; }
      if (d === null) throw this.eofError('}');
      throw parserError(this.line().n, "did not find expected ',' or '}'");
    }
  };

  /* ---------- stream ---------- */

  function splitDocuments(text) {
    var raw = text.split('\n');
    var docs = [];
    var cur = [];
    var lineNo = 0;
    var ended = false;
    for (var i = 0; i < raw.length; i++) {
      var s = raw[i].replace(/\r$/, '');
      if (/^---/.test(s) && (s.length === 3 || /^---[ \t]/.test(s))) {
        var rest = s.slice(3).trim();
        if (rest && rest[0] !== '#') throw invalidSeparator(rest);
        docs.push({ lines: cur, trailingNewline: true });
        cur = [];
        lineNo = 0;
        ended = false;
        continue;
      }
      if (ended) continue;
      if (/^\.\.\.(\s|$)/.test(s)) { ended = true; continue; }
      lineNo++;
      cur.push({ n: lineNo, s: s });
    }
    var endsWithNewline = /\n$/.test(text);
    if (endsWithNewline && cur.length && cur[cur.length - 1].s === '' ) cur.pop();
    docs.push({ lines: cur, trailingNewline: endsWithNewline });
    return docs;
  }

  function invalidSeparator(rest) {
    var e = new Error('invalid Yaml document separator: ' + rest);
    e.name = 'YAMLError';
    e.line = 0;
    e.reason = e.message;
    return e;
  }

  function parse(text, opts) {
    opts = opts || {};
    text = String(text === null || text === undefined ? '' : text);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    var trimmed = text.trim();
    if (trimmed[0] === '{' || trimmed[0] === '[') {
      try {
        var j = JSON.parse(trimmed);
        return j === null ? [] : [j];
      } catch (e) { /* fall through to the YAML flow parser */ }
    }
    var docs = splitDocuments(text);
    var out = [];
    docs.forEach(function (d, idx) {
      var eof = d.lines.length + (d.trailingNewline ? 1 : 0);
      var p = new DocParser(d.lines.slice(), Math.max(eof, 1));
      var v;
      try {
        v = p.parse();
      } catch (e) {
        if (e && e.name === 'YAMLError') e.docIndex = idx;
        throw e;
      }
      if (p.dups.length && !opts.allowDuplicates) {
        var err = new Error('yaml: unmarshal errors:\n' + p.dups.map(function (dp) {
          return '  line ' + dp.line + ': key "' + dp.key + '" already set in map';
        }).join('\n'));
        err.name = 'YAMLError';
        err.line = p.dups[0].line;
        err.reason = 'key "' + p.dups[0].key + '" already set in map';
        err.docIndex = idx;
        throw err;
      }
      if (v !== undefined && v !== null) out.push(v);
    });
    return out;
  }

  /* ---------- emitter (go-yaml v2 style, as printed by kubectl -o yaml) ---------- */

  var BEST_WIDTH = 80;

  function isLetter(ch) {
    if (/[A-Za-z]/.test(ch)) return true;
    if (ch.charCodeAt(0) < 128) return false;
    try { return /\p{L}/u.test(ch); } catch (e) { return false; }
  }
  function isDigit(ch) { return ch >= '0' && ch <= '9'; }

  // go-yaml keyList.Less: natural order, non-letters before letters.
  function keyCompare(a, b) {
    var ar = Array.from(a), br = Array.from(b);
    for (var i = 0; i < ar.length && i < br.length; i++) {
      if (ar[i] === br[i]) continue;
      var al = isLetter(ar[i]), bl = isLetter(br[i]);
      if (al && bl) return ar[i] < br[i] ? -1 : 1;
      if (al || bl) return bl ? -1 : 1;
      var an = 0, bn = 0, ai, bi;
      if (ar[i] === '0' || br[i] === '0') {
        for (var j = i - 1; j >= 0 && isDigit(ar[j]); j--) {
          if (ar[j] !== '0') { an = 1; bn = 1; break; }
        }
      }
      for (ai = i; ai < ar.length && isDigit(ar[ai]); ai++) an = an * 10 + (ar[ai].charCodeAt(0) - 48);
      for (bi = i; bi < br.length && isDigit(br[bi]); bi++) bn = bn * 10 + (br[bi].charCodeAt(0) - 48);
      if (an !== bn) return an < bn ? -1 : 1;
      if (ai !== bi) return ai < bi ? -1 : 1;
      return ar[i] < br[i] ? -1 : 1;
    }
    return ar.length - br.length;
  }

  function isBreakCh(c) { return c === '\n' || c === '\r' || c === '\x85' || c === ' ' || c === ' '; }
  function isBlankZ(c) { return c === undefined || c === ' ' || c === '\t' || isBreakCh(c) || c === '\0'; }

  function isPrintable(cp) {
    return cp === 0x0a || (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xd7ff) ||
      (cp >= 0xe000 && cp <= 0xfffd && cp !== 0xfeff);
  }

  function analyze(s) {
    var flowInd = false, blockInd = false, leadingSpace = false, leadingBreak = false, trailingSpace = false,
      trailingBreak = false, breakSpace = false, spaceBreak = false, special = false, lineBreaks = false;
    var prevSpace = false, prevBreak = false, precededByWS = true;
    var chars = Array.from(s);
    if (chars.length >= 3 && ((chars[0] === '-' && chars[1] === '-' && chars[2] === '-') || (chars[0] === '.' && chars[1] === '.' && chars[2] === '.'))) {
      flowInd = true; blockInd = true;
    }
    for (var i = 0; i < chars.length; i++) {
      var c = chars[i];
      var followedByWS = isBlankZ(chars[i + 1]);
      if (i === 0) {
        if ('#,[]{}&*!|>\'"%@`'.indexOf(c) >= 0) { flowInd = true; blockInd = true; }
        else if (c === '?' || c === ':') { flowInd = true; if (followedByWS) blockInd = true; }
        else if (c === '-' && followedByWS) { flowInd = true; blockInd = true; }
      } else {
        if (',?[]{}'.indexOf(c) >= 0) flowInd = true;
        else if (c === ':') { flowInd = true; if (followedByWS) blockInd = true; }
        else if (c === '#' && precededByWS) { flowInd = true; blockInd = true; }
      }
      var cp = c.codePointAt(0);
      if (!isPrintable(cp) || cp === 0xfeff) special = true;
      if (isBreakCh(c)) lineBreaks = true;
      if (c === ' ') {
        if (i === 0) leadingSpace = true;
        if (i === chars.length - 1) trailingSpace = true;
        if (prevBreak) breakSpace = true;
        prevSpace = true; prevBreak = false;
      } else if (isBreakCh(c)) {
        if (i === 0) leadingBreak = true;
        if (i === chars.length - 1) trailingBreak = true;
        if (prevSpace) spaceBreak = true;
        prevBreak = true; prevSpace = false;
      } else {
        prevSpace = false; prevBreak = false;
      }
      precededByWS = isBlankZ(c);
    }
    var plain = true, single = true, block = true;
    if (leadingSpace || leadingBreak || trailingSpace || trailingBreak) plain = false;
    if (trailingSpace) block = false;
    if (breakSpace) { plain = false; single = false; }
    if (spaceBreak || special) { plain = false; single = false; block = false; }
    if (lineBreaks) plain = false;
    if (blockInd) plain = false;
    return { plain: plain, single: single, block: block };
  }

  function styleFor(s, isKey) {
    if (s.indexOf('\n') >= 0) {
      return !isKey && analyze(s).block ? 'literal' : 'double';
    }
    var kind = resolveKind(s);
    if (kind !== 'str' || BASE60_RE.test(s)) return 'double';
    var a = analyze(s);
    if (a.plain) return 'plain';
    if (a.single) return 'single';
    return 'double';
  }

  function writeWrapped(s, column, indent, allowBreaks, mode) {
    var out = '';
    var col = column;
    var spacesRun = false;
    var chars = Array.from(s);
    for (var i = 0; i < chars.length; i++) {
      var c = chars[i];
      if (c === ' ') {
        var canBreak;
        if (mode === 'plain') canBreak = allowBreaks && !spacesRun && col > BEST_WIDTH && chars[i + 1] !== ' ';
        else if (mode === 'single') canBreak = allowBreaks && !spacesRun && col > BEST_WIDTH && i > 0 && i < chars.length - 1 && chars[i + 1] !== ' ';
        else canBreak = allowBreaks && !spacesRun && col > BEST_WIDTH && i !== 0 && i !== chars.length - 1;
        if (canBreak) {
          out += '\n' + spaces(indent);
          col = indent;
          if (mode === 'double' && chars[i + 1] === ' ') { out += '\\'; col++; }
        } else {
          out += ' ';
          col++;
        }
        spacesRun = true;
        continue;
      }
      var piece;
      if (mode === 'single') piece = c === "'" ? "''" : c;
      else if (mode === 'double') piece = escapeDouble(c);
      else piece = c;
      out += piece;
      col += piece.length;
      spacesRun = false;
    }
    return out;
  }

  var DOUBLE_ESC = { '\0': '\\0', '\x07': '\\a', '\b': '\\b', '\t': '\\t', '\n': '\\n', '\v': '\\v', '\f': '\\f', '\r': '\\r', '\x1b': '\\e', '"': '\\"', '\\': '\\\\', '\x85': '\\N', ' ': '\\L', ' ': '\\P' };

  function escapeDouble(c) {
    if (DOUBLE_ESC[c] !== undefined) return DOUBLE_ESC[c];
    var cp = c.codePointAt(0);
    if (isPrintable(cp) && cp !== 0xfeff) return c;
    var hex = cp.toString(16).toUpperCase();
    if (cp <= 0xff) return '\\x' + ('00' + hex).slice(-2);
    if (cp <= 0xffff) return '\\u' + ('0000' + hex).slice(-4);
    return '\\U' + ('00000000' + hex).slice(-8);
  }

  // Returns { first, rest } where first follows "key: " or "- " on the same line.
  function scalarText(v, column, indent, isKey) {
    if (v === null || v === undefined) return { first: 'null', rest: [] };
    if (typeof v === 'boolean') return { first: v ? 'true' : 'false', rest: [] };
    if (typeof v === 'number') {
      if (v !== v) return { first: '.nan', rest: [] };
      if (v === Infinity) return { first: '.inf', rest: [] };
      if (v === -Infinity) return { first: '-.inf', rest: [] };
      return { first: String(v), rest: [] };
    }
    if (Array.isArray(v)) return { first: '[]', rest: [] };
    if (typeof v === 'object') return { first: '{}', rest: [] };
    var s = String(v);
    var style = styleFor(s, isKey);
    if (style === 'literal') return literalText(s, indent);
    var text;
    if (style === 'plain') text = writeWrapped(s, column, indent, !isKey, 'plain');
    else if (style === 'single') text = "'" + writeWrapped(s, column + 1, indent, !isKey, 'single') + "'";
    else text = '"' + writeWrapped(s, column + 1, indent, !isKey, 'double') + '"';
    var parts = text.split('\n');
    return { first: parts[0], rest: parts.slice(1) };
  }

  function literalText(s, indent) {
    var header = '|';
    if (s[0] === ' ' || isBreakCh(s[0])) header += '2';
    var last = s[s.length - 1];
    if (!isBreakCh(last)) header += '-';
    else if (s.length === 1 || isBreakCh(s[s.length - 2])) header += '+';
    var body = isBreakCh(last) ? s.slice(0, -1) : s;
    var rest = body.split('\n').map(function (l) { return l === '' ? '' : spaces(indent) + l; });
    return { first: header, rest: rest };
  }

  function isEmptyCollection(v) {
    return (Array.isArray(v) && v.length === 0) || (v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).filter(function (k) { return v[k] !== undefined; }).length === 0);
  }

  function isScalar(v) { return v === null || typeof v !== 'object'; }

  function Emitter(opts) {
    this.sortKeys = !opts || opts.sortKeys !== false;
    this.lines = [];
  }

  Emitter.prototype.keys = function (obj) {
    var ks = Object.keys(obj).filter(function (k) { return obj[k] !== undefined && typeof obj[k] !== 'function'; });
    return this.sortKeys ? ks.sort(keyCompare) : ks;
  };

  Emitter.prototype.block = function (v, indent) {
    var self = this;
    if (Array.isArray(v)) v.forEach(function (item) { self.seqItem(item, indent); });
    else this.keys(v).forEach(function (k) { self.mapEntry(k, v[k], indent); });
  };

  Emitter.prototype.mapEntry = function (key, v, indent) {
    var k = scalarText(key, indent, indent + 2, true).first;
    var prefix = spaces(indent) + k + ':';
    if (isScalar(v) || isEmptyCollection(v)) {
      var sc = scalarText(v, prefix.length + 1, indent + 2, false);
      this.lines.push(prefix + ' ' + sc.first);
      for (var i = 0; i < sc.rest.length; i++) this.lines.push(sc.rest[i]);
      return;
    }
    this.lines.push(prefix);
    this.block(v, Array.isArray(v) ? indent : indent + 2);
  };

  Emitter.prototype.seqItem = function (v, indent) {
    var prefix = spaces(indent) + '-';
    if (isScalar(v) || isEmptyCollection(v)) {
      var sc = scalarText(v, indent + 2, indent + 2, false);
      this.lines.push(prefix + ' ' + sc.first);
      for (var i = 0; i < sc.rest.length; i++) this.lines.push(sc.rest[i]);
      return;
    }
    var start = this.lines.length;
    this.block(v, indent + 2);
    this.lines[start] = prefix + ' ' + this.lines[start].slice(indent + 2);
  };

  function stringify(value, opts) {
    var e = new Emitter(opts);
    if (isScalar(value) || isEmptyCollection(value)) {
      var sc = scalarText(value, 0, 2, false);
      return [sc.first].concat(sc.rest).join('\n') + '\n';
    }
    e.block(value, 0);
    return e.lines.join('\n') + '\n';
  }

  KS.yaml = {
    parse: parse,
    stringify: stringify,
    resolveScalar: resolvePlain,
    keyCompare: keyCompare,
  };
})();
