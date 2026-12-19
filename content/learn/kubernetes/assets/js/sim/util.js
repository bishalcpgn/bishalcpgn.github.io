/* util.js: shared helpers (owner: cluster). See docs/engine.md §2. */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};

  /* Single source of truth for every tool/version the simulator prints.
     Verified against upstream release pages on 2026-12-07 (see docs/engine.md
     "Versions" and reference/whats-new.html for the learner-facing summary).
     Kubernetes v1.37.3 (kubeadm v1.37 images: etcd 3.7.0-0, CoreDNS v1.14.6,
     pause 3.10.2; Go go1.26.11). minikube v1.39.0 defaults to the containerd
     runtime (2.3.4) and Kubernetes v1.37. Traefik v3.8 requires Gateway API
     >= v1.7.0, so traefik/traefikChart/gatewayApi move together. Kyverno 1.20
     no longer enforces the legacy kyverno.io policy types. */
  KS.versions = {
    kubernetes: 'v1.37.3', kubectl: 'v1.37.3', kustomize: 'v5.8.1', minikube: 'v1.39.0',
    helm: 'v4.3.2', docker: '29.10.1', trivy: '0.76.1', cosign: 'v3.1.4', kyverno: 'v1.20.0',
    kyvernoChart: '3.10.0', argocd: 'v3.6.4', falco: '0.45.2', falcoChart: '9.2.2',
    falcoctl: '0.14.3', falcosidekick: '2.35.1', traefik: 'v3.8.0', traefikChart: '43.1.0',
    gatewayApi: 'v1.7.0', metricsServer: 'v0.9.0', metricsServerChart: '3.14.0',
    kubePrometheusStack: '94.5.0', prometheusOperator: 'v0.95.2',
    go: 'go1.26.11', etcd: '3.7.0-0', coredns: 'v1.14.6', pause: '3.10.2', calico: 'v3.33.1',
    containerd: '2.3.4', containerRuntime: 'containerd://2.3.4',
  };

  /* ---------- objects ---------- */

  function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  function clone(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) {
      var a = new Array(v.length);
      for (var i = 0; i < v.length; i++) a[i] = clone(v[i]);
      return a;
    }
    var o = {};
    for (var k in v) {
      if (Object.prototype.hasOwnProperty.call(v, k) && v[k] !== undefined && typeof v[k] !== 'function') o[k] = clone(v[k]);
    }
    return o;
  }

  // RFC 7386 JSON merge patch. Returns a new value; never mutates target.
  function merge(target, patch) {
    if (!isPlainObject(patch)) return clone(patch);
    var out = isPlainObject(target) ? clone(target) : {};
    Object.keys(patch).forEach(function (k) {
      if (patch[k] === null) delete out[k];
      else if (patch[k] !== undefined) out[k] = merge(out[k], patch[k]);
    });
    return out;
  }

  function deepEqual(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
      return a !== a && b !== b; // NaN
    }
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
      return true;
    }
    var ka = definedKeys(a), kb = definedKeys(b);
    if (ka.length !== kb.length) return false;
    for (var j = 0; j < ka.length; j++) {
      if (!Object.prototype.hasOwnProperty.call(b, ka[j]) || !deepEqual(a[ka[j]], b[ka[j]])) return false;
    }
    return true;
  }

  function definedKeys(o) {
    var out = [];
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined) out.push(k);
    return out;
  }

  // Dotted path get/set, e.g. getPath(obj, 'spec.template.metadata.labels').
  function getPath(obj, path) {
    var parts = Array.isArray(path) ? path : String(path).split('.');
    var cur = obj;
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined) return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }

  function setPath(obj, path, value) {
    var parts = Array.isArray(path) ? path : String(path).split('.');
    var cur = obj;
    for (var i = 0; i < parts.length - 1; i++) {
      if (!isPlainObject(cur[parts[i]])) cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
    return obj;
  }

  /* ---------- randomness and identifiers ---------- */

  function hashString(s) {
    var h = 0x811c9dc5;
    s = String(s);
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  // mulberry32: small, fast, deterministic.
  function rng(seed) {
    var state = (typeof seed === 'number' ? seed : hashString(seed === undefined ? 1 : seed)) >>> 0;
    if (!state) state = 0x9e3779b9;
    function next() {
      state = (state + 0x6D2B79F5) >>> 0;
      var t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    return {
      next: next,
      int: function (n) { return Math.floor(next() * n); },
      range: function (lo, hi) { return lo + Math.floor(next() * (hi - lo + 1)); },
      pick: function (arr) { return arr[Math.floor(next() * arr.length)]; },
      hex: function (n) {
        var s = '';
        for (var i = 0; i < n; i++) s += '0123456789abcdef'[Math.floor(next() * 16)];
        return s;
      },
      fork: function (label) { return rng((state ^ hashString(label)) >>> 0); },
    };
  }

  var ALPHANUMS = 'bcdfghjklmnpqrstvwxz2456789';

  function randomSuffix(r, n) {
    n = n || 5;
    var s = '';
    for (var i = 0; i < n; i++) s += ALPHANUMS[r.int(ALPHANUMS.length)];
    return s;
  }

  // k8s rand.SafeEncodeString(fmt.Sprint(fnv32a(template))): only digits 4-9 and b,c,d,f appear.
  function podTemplateHash(template, collisionCount) {
    var h = hashString(stableStringify(template) + (collisionCount ? '#' + collisionCount : ''));
    var dec = String(h);
    var out = '';
    for (var i = 0; i < dec.length; i++) out += ALPHANUMS[dec.charCodeAt(i) % ALPHANUMS.length];
    return out;
  }

  function stableStringify(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
    if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
    return '{' + Object.keys(v).filter(function (k) { return v[k] !== undefined; }).sort().map(function (k) {
      return JSON.stringify(k) + ':' + stableStringify(v[k]);
    }).join(',') + '}';
  }

  function uid(r) {
    var h = r.hex(32).split('');
    h[12] = '4';
    h[16] = '89ab'[r.int(4)];
    var s = h.join('');
    return s.slice(0, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16) + '-' + s.slice(16, 20) + '-' + s.slice(20);
  }

  // Deterministic pseudo digest (sha256-looking hex) from a seed string.
  function hexDigest(seed, len) {
    len = len || 64;
    var r = rng(hashString(String(seed)) ^ 0x5bd1e995);
    return r.hex(len);
  }

  /* ---------- base64 (UTF-8 safe, no atob/btoa) ---------- */

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function utf8Bytes(str) {
    var out = [];
    str = String(str);
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c >= 0xd800 && c < 0xdc00 && i + 1 < str.length) {
        var d = str.charCodeAt(i + 1);
        if (d >= 0xdc00 && d < 0xe000) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }

  function utf8Decode(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i];
      var cp;
      if (b < 0x80) cp = b;
      else if (b >= 0xc0 && b < 0xe0 && i + 1 < bytes.length) cp = ((b & 31) << 6) | (bytes[++i] & 63);
      else if (b >= 0xe0 && b < 0xf0 && i + 2 < bytes.length) { cp = ((b & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63); i += 2; }
      else if (b >= 0xf0 && i + 3 < bytes.length) { cp = ((b & 7) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63); i += 3; }
      else cp = 0xfffd;
      if (cp > 0xffff) { cp -= 0x10000; s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023)); }
      else s += String.fromCharCode(cp);
    }
    return s;
  }

  function b64encode(str) {
    var bytes = utf8Bytes(str);
    var out = '';
    for (var i = 0; i < bytes.length; i += 3) {
      var a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
      var n = (a << 16) | ((b || 0) << 8) | (c || 0);
      out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] +
        (b === undefined ? '=' : B64[(n >> 6) & 63]) + (c === undefined ? '=' : B64[n & 63]);
    }
    return out;
  }

  // Lenient: ignores whitespace and invalid characters (use b64validate first when it matters).
  function b64decode(str) {
    var clean = String(str).replace(/[^A-Za-z0-9+/]/g, '');
    var bytes = [];
    for (var i = 0; i < clean.length; i += 4) {
      var n0 = B64.indexOf(clean[i]), n1 = B64.indexOf(clean[i + 1]);
      var n2 = i + 2 < clean.length ? B64.indexOf(clean[i + 2]) : -1;
      var n3 = i + 3 < clean.length ? B64.indexOf(clean[i + 3]) : -1;
      if (n1 < 0) break;
      bytes.push(((n0 << 2) | (n1 >> 4)) & 255);
      if (n2 >= 0) bytes.push((((n1 & 15) << 4) | (n2 >> 2)) & 255);
      if (n3 >= 0) bytes.push((((n2 & 3) << 6) | n3) & 255);
    }
    return utf8Decode(bytes);
  }

  // Go base64.StdEncoding strictness: returns -1 if valid, else the byte offset of the problem.
  function b64validate(str) {
    str = String(str).replace(/[\r\n]/g, '');
    for (var i = 0; i < str.length; i++) {
      var ch = str[i];
      if (ch === '=') {
        var rest = str.slice(i);
        if (!/^={1,2}$/.test(rest) || (str.length % 4) !== 0) return i;
        if (rest.length === 2 && i % 4 !== 2) return i;
        if (rest.length === 1 && i % 4 !== 3) return i;
        return -1;
      }
      if (B64.indexOf(ch) < 0) return i;
    }
    if (str.length % 4 !== 0) return str.length - (str.length % 4) + (str.length % 4 === 1 ? 0 : 0);
    return -1;
  }

  /* ---------- quantities ---------- */

  var QUANTITY_RE = /^([+-]?[0-9.]+)([eEinumkKMGTP]*[-+]?[0-9]*)$/;
  var SUFFIX = {
    '': 1, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
    Ki: 1024, Mi: Math.pow(1024, 2), Gi: Math.pow(1024, 3), Ti: Math.pow(1024, 4), Pi: Math.pow(1024, 5), Ei: Math.pow(1024, 6),
  };

  function isQuantity(q) {
    if (typeof q === 'number') return isFinite(q);
    if (typeof q !== 'string') return false;
    var m = QUANTITY_RE.exec(q);
    if (!m || !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(m[1])) return false;
    return SUFFIX[m[2]] !== undefined || /^[eE][-+]?\d+$/.test(m[2]);
  }

  function parseQuantity(q) {
    if (typeof q === 'number') return q;
    if (q === null || q === undefined) return NaN;
    var s = String(q).trim();
    if (!isQuantity(s)) return NaN;
    var m = QUANTITY_RE.exec(s);
    var num = parseFloat(m[1]);
    if (SUFFIX[m[2]] !== undefined) return num * SUFFIX[m[2]];
    return num * Math.pow(10, parseInt(m[2].slice(1), 10));
  }

  function cpuMilli(q) {
    var v = parseQuantity(q);
    return isNaN(v) ? 0 : Math.round(v * 1000);
  }

  function formatCpu(milli) {
    milli = Math.round(milli);
    if (milli % 1000 === 0) return String(milli / 1000);
    return milli + 'm';
  }

  function formatMem(bytes) {
    bytes = Math.round(bytes);
    var units = [['Ei', 6], ['Pi', 5], ['Ti', 4], ['Gi', 3], ['Mi', 2], ['Ki', 1]];
    for (var i = 0; i < units.length; i++) {
      var d = Math.pow(1024, units[i][1]);
      if (bytes !== 0 && bytes % d === 0) return (bytes / d) + units[i][0];
    }
    return String(bytes);
  }

  // kubectl top style: whole mebibytes.
  function formatMemMi(bytes) {
    return Math.round(bytes / 1048576) + 'Mi';
  }

  // API server canonical form ("0.5" -> "500m", "1024Mi" -> "1Gi", "1.5Gi" -> "1536Mi").
  function canonicalQuantity(q) {
    if (typeof q === 'number') q = String(q);
    if (typeof q !== 'string' || !isQuantity(q)) return q;
    var m = QUANTITY_RE.exec(q);
    var suffix = m[2];
    var value = parseQuantity(q);
    if (value === 0) return '0';
    var binary = /i$/.test(suffix);
    if (binary) {
      var bin = [['Ei', 6], ['Pi', 5], ['Ti', 4], ['Gi', 3], ['Mi', 2], ['Ki', 1]];
      if (Number.isInteger(value)) {
        for (var i = 0; i < bin.length; i++) {
          var d = Math.pow(1024, bin[i][1]);
          if (value % d === 0) return (value / d) + bin[i][0];
        }
        return String(value);
      }
    }
    if (/^[eE]/.test(suffix)) {
      // decimalExponent keeps exponent form
      var exps = [[18, 'e18'], [15, 'e15'], [12, 'e12'], [9, 'e9'], [6, 'e6'], [3, 'e3']];
      for (var e = 0; e < exps.length; e++) {
        var p = Math.pow(10, exps[e][0]);
        if (Number.isInteger(value / p) && Math.abs(value) >= p) return (value / p) + 'e' + exps[e][0];
      }
    }
    var dec = [['E', 18], ['P', 15], ['T', 12], ['G', 9], ['M', 6], ['k', 3], ['', 0], ['m', -3], ['u', -6], ['n', -9]];
    for (var j = 0; j < dec.length; j++) {
      var scaled = value / Math.pow(10, dec[j][1]);
      var rounded = Math.round(scaled);
      if (rounded !== 0 && Math.abs(scaled - rounded) < 1e-9 * Math.max(1, Math.abs(scaled))) return rounded + dec[j][0];
    }
    return String(Math.ceil(value * 1e9)) + 'n';
  }

  /* ---------- label selectors ---------- */

  var SEL_TOKEN = /\s*(!=|==|=|!|\(|\)|,|[^\s!=(),]+)/g;

  function parseSelector(text) {
    var reqs = [];
    var error = null;
    try {
      reqs = parseSelectorReqs(String(text || '').trim());
    } catch (e) {
      error = e.message;
    }
    var fn = function (labels) {
      if (error) return false;
      labels = labels || {};
      for (var i = 0; i < reqs.length; i++) if (!matchRequirement(reqs[i], labels)) return false;
      return true;
    };
    fn.matches = fn;
    fn.requirements = reqs;
    fn.error = error;
    fn.empty = reqs.length === 0 && !error;
    return fn;
  }

  function parseSelectorReqs(text) {
    if (!text) return [];
    var tokens = [];
    var m;
    SEL_TOKEN.lastIndex = 0;
    while ((m = SEL_TOKEN.exec(text)) !== null) {
      if (m[1] === undefined || m[0] === '') break;
      tokens.push(m[1]);
    }
    var pos = 0;
    var reqs = [];
    function peek() { return tokens[pos]; }
    function next() { return tokens[pos++]; }
    while (pos < tokens.length) {
      var t = next();
      if (t === '!') {
        var key = next();
        if (!key || /^[,()!=]/.test(key)) throw new Error("unable to parse requirement: found '" + (key || '') + "', expected: identifier");
        reqs.push({ key: key, operator: 'DoesNotExist' });
      } else {
        if (/^[,()=!]/.test(t)) throw new Error("unable to parse requirement: found '" + t + "', expected: !, identifier, or 'end of string'");
        var op = peek();
        if (op === undefined || op === ',') {
          reqs.push({ key: t, operator: 'Exists' });
        } else if (op === '=' || op === '==' || op === '!=') {
          next();
          var val = peek();
          if (val === undefined || val === ',') val = '';
          else next();
          reqs.push({ key: t, operator: op === '!=' ? 'NotIn' : 'In', values: [val] });
        } else if (op === 'in' || op === 'notin') {
          next();
          if (next() !== '(') throw new Error("unable to parse requirement: found '" + (tokens[pos - 1] || '') + "', expected: '('");
          var values = [];
          while (pos < tokens.length && peek() !== ')') {
            var v = next();
            if (v !== ',') values.push(v);
          }
          if (next() !== ')') throw new Error("unable to parse requirement: found '', expected: ')'");
          reqs.push({ key: t, operator: op === 'in' ? 'In' : 'NotIn', values: values });
        } else if (/^[<>]/.test(op)) {
          throw new Error("unable to parse requirement: found '" + op + "', expected: in, notin, =, ==, !=, gt, lt");
        } else {
          throw new Error("unable to parse requirement: found '" + op + "', expected: in, notin, =, ==, !=, gt, lt");
        }
      }
      if (pos < tokens.length) {
        var sep = next();
        if (sep !== ',') throw new Error("found '" + sep + "', expected: ',' or 'end of string'");
      }
    }
    reqs.forEach(validateSelectorKey);
    return reqs;
  }

  function validateSelectorKey(req) {
    var parts = req.key.split('/');
    var name = parts[parts.length - 1];
    if (parts.length > 2 || !/^([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]$/.test(name) || name.length > 63) {
      throw new Error("unable to parse requirement: values[0][" + req.key + "]: Invalid value: \"" + req.key +
        "\": name part must consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character (e.g. 'MyName',  or 'my.name',  or '123-abc', regex used for validation is '([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]')");
    }
  }

  function matchRequirement(req, labels) {
    var has = Object.prototype.hasOwnProperty.call(labels, req.key);
    var val = has ? String(labels[req.key]) : undefined;
    switch (req.operator) {
      case 'In': return has && req.values.map(String).indexOf(val) >= 0;
      case 'NotIn': return !has || req.values.map(String).indexOf(val) < 0;
      case 'Exists': return has;
      case 'DoesNotExist': return !has;
      case 'Gt': return has && parseInt(val, 10) > parseInt(req.values[0], 10);
      case 'Lt': return has && parseInt(val, 10) < parseInt(req.values[0], 10);
      default: return false;
    }
  }

  function isLabelSelectorObject(sel) {
    if (!isPlainObject(sel)) return false;
    var keys = Object.keys(sel);
    return keys.length > 0 && keys.every(function (k) { return k === 'matchLabels' || k === 'matchExpressions'; });
  }

  // selectorObj: undefined/null (match all) | string | matcher fn | LabelSelector | plain map (Service selector)
  function matchLabels(selectorObj, labels) {
    labels = labels || {};
    if (selectorObj === null || selectorObj === undefined) return true;
    if (typeof selectorObj === 'function') return selectorObj(labels);
    if (typeof selectorObj === 'string') return parseSelector(selectorObj)(labels);
    if (isLabelSelectorObject(selectorObj)) {
      var ml = selectorObj.matchLabels || {};
      for (var k in ml) if (String(labels[k]) !== String(ml[k]) || !Object.prototype.hasOwnProperty.call(labels, k)) return false;
      var exprs = selectorObj.matchExpressions || [];
      for (var i = 0; i < exprs.length; i++) {
        if (!matchRequirement({ key: exprs[i].key, operator: exprs[i].operator, values: exprs[i].values || [] }, labels)) return false;
      }
      return true;
    }
    if (isPlainObject(selectorObj)) {
      for (var key in selectorObj) {
        if (!Object.prototype.hasOwnProperty.call(labels, key) || String(labels[key]) !== String(selectorObj[key])) return false;
      }
      return true;
    }
    return false;
  }

  function selectorString(sel) {
    if (!sel) return '';
    if (typeof sel === 'string') return sel;
    if (!isLabelSelectorObject(sel)) return labelString(sel);
    var parts = [];
    var ml = sel.matchLabels || {};
    Object.keys(ml).sort().forEach(function (k) { parts.push(k + '=' + ml[k]); });
    (sel.matchExpressions || []).forEach(function (e) {
      var vals = (e.values || []).slice().sort().join(',');
      if (e.operator === 'In') parts.push(e.key + ' in (' + vals + ')');
      else if (e.operator === 'NotIn') parts.push(e.key + ' notin (' + vals + ')');
      else if (e.operator === 'Exists') parts.push(e.key);
      else if (e.operator === 'DoesNotExist') parts.push('!' + e.key);
    });
    return parts.join(',');
  }

  function labelString(labels) {
    if (!labels) return '';
    return Object.keys(labels).sort().map(function (k) { return k + '=' + labels[k]; }).join(',');
  }

  /* ---------- time ---------- */

  // kubectl duration.HumanDuration
  function age(ms) {
    var seconds = Math.floor(ms / 1000);
    if (seconds < -1) return '<invalid>';
    if (seconds < 0) return '0s';
    if (seconds < 120) return seconds + 's';
    var minutes = Math.floor(seconds / 60);
    if (minutes < 10) {
      var s = seconds % 60;
      return s === 0 ? minutes + 'm' : minutes + 'm' + s + 's';
    }
    if (minutes < 180) return minutes + 'm';
    var hours = Math.floor(seconds / 3600);
    if (hours < 8) {
      var m = minutes % 60;
      return m === 0 ? hours + 'h' : hours + 'h' + m + 'm';
    }
    if (hours < 48) return hours + 'h';
    if (hours < 24 * 8) {
      var h = hours % 24;
      return h === 0 ? Math.floor(hours / 24) + 'd' : Math.floor(hours / 24) + 'd' + h + 'h';
    }
    if (hours < 24 * 365 * 2) return Math.floor(hours / 24) + 'd';
    if (hours < 24 * 365 * 8) {
      var dy = Math.floor(hours / 24) % 365;
      var y = Math.floor(hours / 24 / 365);
      return dy === 0 ? y + 'y' : y + 'y' + dy + 'd';
    }
    return Math.floor(hours / 24 / 365) + 'y';
  }

  function pad(n, w) { var s = String(n); while (s.length < (w || 2)) s = '0' + s; return s; }

  // RFC 3339, second precision, like metav1.Time.
  function isoTime(ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + 'T' +
      pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + 'Z';
  }

  function isoTimeNano(ms) {
    var d = new Date(ms);
    return isoTime(ms).slice(0, -1) + '.' + pad(d.getUTCMilliseconds(), 3) + '000000Z';
  }

  function parseTime(s) {
    if (s === null || s === undefined || s === '') return NaN;
    if (typeof s === 'number') return s;
    return Date.parse(s);
  }

  // Go-style durations: "1h30m", "5s", "250ms", "2m".
  function parseDuration(text) {
    if (typeof text === 'number') return text;
    var s = String(text || '').trim();
    if (/^\d+$/.test(s)) return parseInt(s, 10) * 1000;
    var re = /(\d+(?:\.\d+)?)(ms|h|m|s|us|µs|ns)/g;
    var total = 0, m, consumed = 0;
    while ((m = re.exec(s)) !== null) {
      var n = parseFloat(m[1]);
      var unit = { h: 3600e3, m: 60e3, s: 1e3, ms: 1, us: 1e-3, 'µs': 1e-3, ns: 1e-6 }[m[2]];
      total += n * unit;
      consumed += m[0].length;
    }
    return consumed === s.length && s.length ? total : NaN;
  }

  /* ---------- tables ---------- */

  // kubectl tabwriter: minwidth 6, padding 3, last column unpadded.
  function table(rows, opts) {
    opts = opts || {};
    var minWidth = opts.minWidth === undefined ? 6 : opts.minWidth;
    var padding = opts.padding === undefined ? 3 : opts.padding;
    var widths = [];
    rows.forEach(function (row) {
      for (var i = 0; i < row.length - 1; i++) {
        var w = textWidth(cellText(row[i])) + padding;
        widths[i] = Math.max(widths[i] || minWidth, w);
      }
    });
    return rows.map(function (row) {
      var line = '';
      for (var i = 0; i < row.length; i++) {
        var text = cellText(row[i]);
        if (i < row.length - 1) line += text + spaces(widths[i] - textWidth(text));
        else line += text;
      }
      return line.replace(/\s+$/, '');
    });
  }

  function cellText(c) {
    if (c === null || c === undefined) return '';
    if (Array.isArray(c)) return toText(c);
    if (typeof c === 'object' && c.t !== undefined) return String(c.t);
    return String(c);
  }

  function textWidth(s) {
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c >= 0xdc00 && c < 0xe000) continue;
      n += 1;
    }
    return n;
  }

  function spaces(n) { return n > 0 ? new Array(n + 1).join(' ') : ''; }

  /* ---------- jsonpath (kubectl subset) ---------- */

  function jsonPath(obj, template) {
    var nodes = parseTemplate(String(template));
    return renderNodes(nodes, obj, obj);
  }

  function parseTemplate(tpl) {
    var root = [];
    var stack = [{ nodes: root }];
    var i = 0;
    var text = '';
    function flushText() {
      if (text) stack[stack.length - 1].nodes.push({ type: 'text', text: text });
      text = '';
    }
    while (i < tpl.length) {
      var c = tpl[i];
      if (c === '{') {
        flushText();
        var end = findActionEnd(tpl, i + 1);
        if (end < 0) throw new Error('unclosed action');
        var action = tpl.slice(i + 1, end).trim();
        i = end + 1;
        if (/^range\s/.test(action)) {
          var node = { type: 'range', steps: parseExpr(action.slice(6).trim()), nodes: [] };
          stack[stack.length - 1].nodes.push(node);
          stack.push(node);
        } else if (action === 'end') {
          if (stack.length === 1) throw new Error('not in range, nothing to end');
          stack.pop();
        } else if (/^["']/.test(action)) {
          stack[stack.length - 1].nodes.push({ type: 'text', text: unquote(action) });
        } else if (action === '') {
          continue;
        } else {
          stack[stack.length - 1].nodes.push({ type: 'expr', steps: parseExpr(action) });
        }
      } else {
        text += c;
        i++;
      }
    }
    flushText();
    if (stack.length > 1) throw new Error('unclosed range');
    return root;
  }

  function findActionEnd(s, i) {
    var quote = null;
    var depth = 0;
    for (; i < s.length; i++) {
      var c = s[i];
      if (quote) {
        if (c === '\\') { i++; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === '[' || c === '(') depth++;
      else if (c === ']' || c === ')') depth--;
      else if (c === '}' && depth <= 0) return i;
    }
    return -1;
  }

  function unquote(s) {
    var q = s[0];
    var body = s.slice(1, s.lastIndexOf(q) > 0 ? s.lastIndexOf(q) : s.length);
    return body.replace(/\\(.)/g, function (_, ch) {
      return { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'" }[ch] !== undefined ? { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'" }[ch] : ch;
    });
  }

  var PATH_TERM = { '.': 1, ',': 1, '[': 1, ']': 1, '$': 1, '@': 1, '{': 1, '}': 1, ' ': 1, '\t': 1, '\n': 1, '\r': 1, '(': 1, ')': 1, '=': 1, '!': 1, '<': 1, '>': 1 };

  function parseExpr(s) {
    var steps = [];
    var i = 0;
    s = s.trim();
    if (s[0] === '$' || s[0] === '@') i = 1;
    while (i < s.length) {
      var c = s[i];
      if (c === '.') {
        if (s[i + 1] === '.') { steps.push({ t: 'rec' }); i += 2; } else i++;
        var name = '';
        while (i < s.length && !PATH_TERM[s[i]]) {
          if (s[i] === '\\' && i + 1 < s.length) { name += s[i + 1]; i += 2; } else { name += s[i]; i++; }
        }
        if (name === '*') steps.push({ t: 'wild' });
        else if (name) steps.push({ t: 'field', name: name });
      } else if (c === '[') {
        var end = matchBracket(s, i);
        if (end < 0) throw new Error('unterminated array');
        steps.push(parseSubscript(s.slice(i + 1, end).trim()));
        i = end + 1;
      } else if (c === ' ' || c === '\t') {
        i++;
      } else if (!PATH_TERM[c]) {
        var nm = '';
        while (i < s.length && !PATH_TERM[s[i]]) { nm += s[i]; i++; }
        if (/^-?\d+(\.\d+)?$/.test(nm)) steps.push({ t: 'const', value: Number(nm) });
        else if (nm === 'true' || nm === 'false') steps.push({ t: 'const', value: nm === 'true' });
        else steps.push({ t: 'field', name: nm });
      } else {
        throw new Error("unrecognized character in action: U+" + pad(c.charCodeAt(0).toString(16).toUpperCase(), 4) + " '" + c + "'");
      }
    }
    return steps;
  }

  function matchBracket(s, i) {
    var depth = 0, quote = null;
    for (; i < s.length; i++) {
      var c = s[i];
      if (quote) { if (c === '\\') { i++; continue; } if (c === quote) quote = null; continue; }
      if (c === '"' || c === "'") quote = c;
      else if (c === '[') depth++;
      else if (c === ']') { depth--; if (depth === 0) return i; }
    }
    return -1;
  }

  function parseSubscript(inner) {
    if (inner === '*') return { t: 'wild' };
    if (inner[0] === '?') {
      var body = inner.slice(1).trim();
      if (body[0] === '(' && body[body.length - 1] === ')') body = body.slice(1, -1);
      return { t: 'filter', cond: parseCondition(body.trim()) };
    }
    var parts = splitTop(inner, ',');
    if (parts.length > 1) return { t: 'union', items: parts.map(function (p) { return parseSubscript(p.trim()); }) };
    if (/^["']/.test(inner)) return { t: 'field', name: unquote(inner) };
    if (inner.indexOf(':') >= 0) {
      var sl = inner.split(':').map(function (x) { return x.trim() === '' ? null : parseInt(x, 10); });
      return { t: 'slice', start: sl[0], end: sl[1], step: sl.length > 2 ? sl[2] : null };
    }
    if (/^-?\d+$/.test(inner)) return { t: 'index', index: parseInt(inner, 10) };
    return { t: 'field', name: inner };
  }

  function splitTop(s, sep) {
    var out = [], cur = '', quote = null, depth = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s[i];
      if (quote) { cur += c; if (c === quote) quote = null; continue; }
      if (c === '"' || c === "'") { quote = c; cur += c; continue; }
      if (c === '(' || c === '[') depth++;
      if (c === ')' || c === ']') depth--;
      if (c === sep && depth === 0) { out.push(cur); cur = ''; continue; }
      cur += c;
    }
    out.push(cur);
    return out;
  }

  function parseCondition(body) {
    var m = /^(.*?)\s*(==|!=|<=|>=|<|>|=~)\s*(.*)$/.exec(body);
    if (!m) return { left: parseOperand(body), op: 'exists' };
    return { left: parseOperand(m[1].trim()), op: m[2], right: parseOperand(m[3].trim()) };
  }

  function parseOperand(s) {
    if (/^["']/.test(s)) return { value: unquote(s) };
    if (/^-?\d+(\.\d+)?$/.test(s)) return { value: Number(s) };
    if (s === 'true' || s === 'false') return { value: s === 'true' };
    if (s === 'nil' || s === 'null') return { value: null };
    return { steps: parseExpr(s) };
  }

  function evalSteps(steps, values, root) {
    var cur = values;
    steps.forEach(function (step) {
      var next = [];
      cur.forEach(function (v) { applyStep(step, v, next, root); });
      cur = next;
    });
    return cur;
  }

  function applyStep(step, v, out, root) {
    switch (step.t) {
      case 'field':
        if (isPlainObject(v) && Object.prototype.hasOwnProperty.call(v, step.name) && v[step.name] !== undefined) out.push(v[step.name]);
        break;
      case 'wild':
        if (Array.isArray(v)) v.forEach(function (x) { out.push(x); });
        else if (isPlainObject(v)) Object.keys(v).forEach(function (k) { out.push(v[k]); });
        break;
      case 'rec':
        collectRecursive(v, out);
        break;
      case 'index':
        if (Array.isArray(v)) {
          var idx = step.index < 0 ? v.length + step.index : step.index;
          if (idx >= 0 && idx < v.length) out.push(v[idx]);
        }
        break;
      case 'slice':
        if (Array.isArray(v)) {
          var len = v.length;
          var st = step.start === null ? 0 : (step.start < 0 ? Math.max(0, len + step.start) : Math.min(step.start, len));
          var en = step.end === null ? len : (step.end < 0 ? Math.max(0, len + step.end) : Math.min(step.end, len));
          var by = step.step || 1;
          for (var i = st; i < en; i += by) out.push(v[i]);
        }
        break;
      case 'union':
        step.items.forEach(function (it) { applyStep(it, v, out, root); });
        break;
      case 'filter':
        var list = Array.isArray(v) ? v : (isPlainObject(v) ? Object.keys(v).map(function (k) { return v[k]; }) : []);
        list.forEach(function (item) { if (testCondition(step.cond, item, root)) out.push(item); });
        break;
      case 'const':
        out.push(step.value);
        break;
      default:
        break;
    }
  }

  function collectRecursive(v, out) {
    out.push(v);
    if (Array.isArray(v)) v.forEach(function (x) { collectRecursive(x, out); });
    else if (isPlainObject(v)) Object.keys(v).forEach(function (k) { collectRecursive(v[k], out); });
  }

  function operandValues(op, item, root) {
    if (Object.prototype.hasOwnProperty.call(op, 'value')) return [op.value];
    return evalSteps(op.steps, [item], root);
  }

  function testCondition(cond, item, root) {
    var left = operandValues(cond.left, item, root);
    if (cond.op === 'exists') return left.length > 0 && left[0] !== null && left[0] !== false;
    var right = operandValues(cond.right, item, root);
    if (!left.length || !right.length) return cond.op === '!=' && left.length !== right.length;
    var a = left[0], b = right[0];
    switch (cond.op) {
      case '==': return String(a) === String(b) && (typeof a === typeof b || typeof a === 'string' || typeof b === 'string');
      case '!=': return String(a) !== String(b);
      case '<': return Number(a) < Number(b);
      case '>': return Number(a) > Number(b);
      case '<=': return Number(a) <= Number(b);
      case '>=': return Number(a) >= Number(b);
      case '=~': try { return new RegExp(String(b).replace(/^\/|\/$/g, '')).test(String(a)); } catch (e) { return false; }
      default: return false;
    }
  }

  function sortKeysDeep(v) {
    if (Array.isArray(v)) return v.map(sortKeysDeep);
    if (!isPlainObject(v)) return v;
    var o = {};
    Object.keys(v).sort().forEach(function (k) { if (v[k] !== undefined) o[k] = sortKeysDeep(v[k]); });
    return o;
  }

  function valueText(v) {
    if (v === null) return 'null';
    if (typeof v === 'object') return JSON.stringify(sortKeysDeep(v));
    return String(v);
  }

  function renderNodes(nodes, cur, root) {
    var out = '';
    nodes.forEach(function (node) {
      if (node.type === 'text') out += node.text;
      else if (node.type === 'expr') out += evalSteps(node.steps, [cur], root).map(valueText).join(' ');
      else if (node.type === 'range') {
        evalSteps(node.steps, [cur], root).forEach(function (item) {
          var items = node.steps.length && node.steps[node.steps.length - 1].t !== 'field' ? [item] : (Array.isArray(item) ? item : [item]);
          items.forEach(function (x) { out += renderNodes(node.nodes, x, root); });
        });
      }
    });
    return out;
  }

  /* ---------- output segments ---------- */

  function seg(t, c) { return c ? { t: String(t), c: c } : { t: String(t) }; }

  function toText(line) {
    if (line === null || line === undefined) return '';
    if (typeof line === 'string') return line;
    if (typeof line === 'number') return String(line);
    if (Array.isArray(line)) return line.map(toText).join('');
    if (typeof line === 'object' && line.t !== undefined) return String(line.t);
    return String(line);
  }

  KS.fmt = {
    seg: seg,
    red: function (t) { return seg(t, 'red'); },
    green: function (t) { return seg(t, 'green'); },
    yellow: function (t) { return seg(t, 'yellow'); },
    blue: function (t) { return seg(t, 'blue'); },
    magenta: function (t) { return seg(t, 'magenta'); },
    cyan: function (t) { return seg(t, 'cyan'); },
    white: function (t) { return seg(t, 'white'); },
    gray: function (t) { return seg(t, 'gray'); },
    bold: function (t) { return seg(t, 'bold'); },
    dim: function (t) { return seg(t, 'dim'); },
    toText: toText,
  };

  KS.util = {
    isPlainObject: isPlainObject,
    clone: clone,
    merge: merge,
    deepEqual: deepEqual,
    getPath: getPath,
    setPath: setPath,
    hashString: hashString,
    stableStringify: stableStringify,
    rng: rng,
    randomSuffix: randomSuffix,
    podTemplateHash: podTemplateHash,
    uid: uid,
    hexDigest: hexDigest,
    b64encode: b64encode,
    b64decode: b64decode,
    b64validate: b64validate,
    utf8Bytes: utf8Bytes,
    isQuantity: isQuantity,
    parseQuantity: parseQuantity,
    cpuMilli: cpuMilli,
    canonicalQuantity: canonicalQuantity,
    formatCpu: formatCpu,
    formatMem: formatMem,
    formatMemMi: formatMemMi,
    parseSelector: parseSelector,
    matchLabels: matchLabels,
    selectorString: selectorString,
    labelString: labelString,
    age: age,
    isoTime: isoTime,
    isoTimeNano: isoTimeNano,
    parseTime: parseTime,
    parseDuration: parseDuration,
    table: table,
    jsonPath: jsonPath,
    ALPHANUMS: ALPHANUMS,
  };
})();
