/* kubectl.js (owner: kubectl). Core of the simulated kubectl (version from KS.versions): cobra/pflag-style parsing, the
 * command registry, kubeconfig handling, API error formatting and helpers shared with kubectl-get.js,
 * kubectl-write.js and kubectl-misc.js. Contract: docs/engine.md §4. */
(function () {
  'use strict';

  const KS = globalThis.KubeSim = globalThis.KubeSim || {};
  const K = KS.kubectl = KS.kubectl || {};

  K.versions = () => KS.versions;

  /* ------------------------------------------------------------------ text */

  function padEnd(s, n) { s = String(s); return s.length >= n ? s : s + ' '.repeat(n - s.length); }

  function expandTabs(line, stop = 8) {
    line = String(line);
    if (line.indexOf('\t') < 0) return line;
    let out = '';
    for (const ch of line) out += ch === '\t' ? ' '.repeat(stop - (out.length % stop)) : ch;
    return out;
  }

  // Go text/tabwriter semantics: a column block is a run of consecutive lines that have a
  // tab-terminated cell in that column; the text after the last tab is never padded.
  function tabwrite(lines, opts = {}) {
    const minwidth = opts.minwidth || 0;
    const padding = opts.padding == null ? 2 : opts.padding;
    const rows = lines.map((l) => String(l).split('\t'));
    const cells = rows.map(() => []);
    (function format(from, to, col) {
      let i = from;
      while (i < to) {
        if (rows[i].length - 1 <= col) { i += 1; continue; }
        let end = i, width = minwidth;
        for (; end < to && rows[end].length - 1 > col; end += 1) width = Math.max(width, rows[end][col].length + padding);
        for (let j = i; j < end; j += 1) cells[j][col] = padEnd(rows[j][col], width);
        format(i, end, col + 1);
        i = end;
      }
    })(0, rows.length, 0);
    return rows.map((r, i) => cells[i].join('') + r[r.length - 1]);
  }

  // kubectl get tables: tabwriter(minwidth 6, padding 3), last column unpadded.
  function table(rows, opts = {}) {
    return tabwrite(rows.map((r) => r.join('\t')), { minwidth: opts.minwidth == null ? 6 : opts.minwidth, padding: opts.padding == null ? 3 : opts.padding });
  }

  function textLines(text) {
    if (text == null) return [];
    text = String(text);
    if (text.endsWith('\n')) text = text.slice(0, -1);
    return text.split('\n');
  }

  function wrapWords(text, width) {
    const out = [];
    String(text).split('\n').forEach((para) => {
      let line = '';
      para.split(/ +/).forEach((w) => {
        if (line && (line + ' ' + w).length > width) { out.push(line); line = w; } else line = line ? line + ' ' + w : w;
      });
      out.push(line);
    });
    return out;
  }

  /* ------------------------------------------------------------------ time */

  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p2 = (n) => String(n).padStart(2, '0');

  function toMs(ts) {
    if (ts == null || ts === '') return null;
    if (typeof ts === 'number') return ts;
    const ms = Date.parse(ts);
    return isNaN(ms) ? null : ms;
  }
  function rfc1123z(ts) {
    const ms = toMs(ts);
    if (ms == null) return '<unknown>';
    const d = new Date(ms);
    return `${DAYS[d.getUTCDay()]}, ${p2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ` +
      `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} +0000`;
  }
  function rfc3339(ms) { return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'); }
  function goTime(ts) { // metav1.Time String(): "2026-11-22 10:00:00 +0000 UTC"
    const ms = toMs(ts);
    if (ms == null) return '0001-01-01 00:00:00 +0000 UTC';
    return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' +0000 UTC');
  }

  // k8s.io/apimachinery/pkg/util/duration.HumanDuration
  function humanDuration(ms) {
    const sec = Math.floor(ms / 1000);
    if (sec < -1) return '<invalid>';
    if (sec < 0) return '0s';
    if (sec < 120) return sec + 's';
    const min = Math.floor(sec / 60);
    if (min < 10) return sec % 60 === 0 ? `${min}m` : `${min}m${sec % 60}s`;
    if (min < 180) return min + 'm';
    const h = Math.floor(min / 60);
    if (h < 8) return min % 60 === 0 ? `${h}h` : `${h}h${min % 60}m`;
    if (h < 48) return h + 'h';
    if (h < 192) return h % 24 === 0 ? `${Math.floor(h / 24)}d` : `${Math.floor(h / 24)}d${h % 24}h`;
    if (h < 24 * 365 * 2) return Math.floor(h / 24) + 'd';
    const y = Math.floor(h / 24 / 365), d = Math.floor(h / 24) % 365;
    if (h < 24 * 365 * 8) return d === 0 ? `${y}y` : `${y}y${d}d`;
    return y + 'y';
  }
  function duration(ms) {
    if (ms > -2000 && ms < 0) ms = 0;
    return KS.util && typeof KS.util.age === 'function' ? KS.util.age(ms) : humanDuration(ms);
  }
  function age(cluster, ts) {
    const ms = toMs(ts);
    if (ms == null) return '<unknown>';
    return duration(now(cluster) - ms);
  }
  function now(cluster) { return cluster && typeof cluster.now === 'function' ? cluster.now() : 0; }

  // Go time.ParseDuration subset -> ms (null if invalid)
  function parseGoDuration(s) {
    s = String(s).trim();
    if (s === '0') return 0;
    const re = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;
    const unit = { ns: 1e-6, us: 1e-3, 'µs': 1e-3, ms: 1, s: 1000, m: 60000, h: 3600000 };
    let total = 0, used = 0, m;
    const neg = s.startsWith('-');
    const body = neg ? s.slice(1) : s;
    while ((m = re.exec(body))) { total += parseFloat(m[1]) * unit[m[2]]; used += m[0].length; }
    if (!body || used !== body.length) return null;
    return neg ? -total : total;
  }

  /* --------------------------------------------------------- data helpers */

  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  function sortKeys(v) {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v && typeof v === 'object') {
      const o = {};
      Object.keys(v).sort().forEach((k) => { if (v[k] !== undefined) o[k] = sortKeys(v[k]); });
      return o;
    }
    return v;
  }
  // encoding/json MarshalIndent: sorted map keys, HTML-escaped <, >, &
  function toJSON(v, indent = 4) {
    return JSON.stringify(sortKeys(v), null, indent).replace(/[<>&\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  }
  function toYAML(v) {
    const text = KS.yaml.stringify(sortKeys(v));
    return text.endsWith('\n') ? text : text + '\n';
  }
  // sigs.k8s.io/yaml/kyaml Encoder.FromObject (non-compact): header, flow style, always-quoted values
  function toKYAML(v) {
    const sp = (n) => '  '.repeat(n);
    const ambiguous = (s) => {
      const l = s.toLowerCase();
      if (['null', '~', ''].includes(l) && s.length <= 5) return true;
      if (['1', 't', 'T', 'TRUE', 'true', 'True', '0', 'f', 'F', 'FALSE', 'false', 'False'].includes(s)) return true;
      if (s.length <= 5 && ['true', 'y', 'yes', 'on', 'false', 'n', 'no', 'off'].includes(l)) return true;
      const u = s.replace(/_/g, '');
      if (/^[+-]?(0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|\d+)$/.test(u)) return true;
      if (/^[+-]?((\d+\.?\d*|\.\d+)([eE][+-]?\d+)?|inf|infinity|nan)$/i.test(u)) return true;
      if (/^[+-]?[1-9][0-9_]*(:[0-5]?[0-9])+(\.[0-9_]*)?$/.test(s)) return true;
      if (s.length <= 5 && ['.inf', '-.inf', '+.inf', '.nan'].includes(l)) return true;
      return /^\d{4}-\d{1,2}-\d{1,2}([Tt ]\d{1,2}:\d{1,2}:\d{1,2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/.test(s);
    };
    const needsQuotes = (s) => {
      if (s === '' || ambiguous(s)) return true;
      const cs = Array.from(s);
      return cs.some((c, i) => !(/[\p{L}\p{N}_]/u.test(c) || (i > 0 && i < cs.length - 1 && '-./'.includes(c))));
    };
    const hex = (n, w) => n.toString(16).padStart(w, '0');
    const quote = (val, indent, lazy) => {
      const multi = val.includes('\n');
      if (!multi && lazy && !needsQuotes(val)) return val;
      let b = '"' + (multi && !lazy ? '\\\n' : '');
      const compact = lazy; // keys render in compact mode
      for (const r of val) {
        const cp = r.codePointAt(0);
        if (b.endsWith('\n')) b += sp(indent) + (/\s/.test(r) && r !== '\n' ? '\\' : ' ');
        if (r === '\n') { b += compact ? '\\n' : '\\n\\\n'; continue; }
        if (r === '\t') { b += compact ? '\\t' : '\t'; continue; }
        if (r === '"' || r === '\\') { b += '\\' + r; continue; }
        if (/[\p{L}\p{M}\p{N}\p{P}\p{S}]/u.test(r) || r === ' ') { b += r; continue; }
        const esc = { 7: '\\a', 8: '\\b', 12: '\\f', 13: '\\r', 11: '\\v', 0: '\\0', 27: '\\e', 0x85: '\\N', 0xa0: '\\_', 0x2028: '\\L', 0x2029: '\\P' }[cp];
        if (esc) b += esc;
        else if (cp < 32 || cp === 0x7f) b += '\\x' + hex(cp, 2);
        else if (cp < 0x10000) b += '\\u' + hex(cp, 4);
        else b += '\\U' + hex(cp, 8);
      }
      if (multi && !lazy) { if (!b.endsWith('\n')) b += '\\\n'; b += sp(indent); }
      return b + '"';
    };
    const render = (n, indent) => {
      if (n === null || n === undefined) return 'null';
      if (Array.isArray(n)) {
        if (!n.length) return '[]';
        if (n.every((c) => c !== null && typeof c === 'object')) return '[' + n.map((c) => render(c, indent)).join(', ') + ']';
        return '[\n' + sp(indent) + n.map((c) => sp(1) + render(c, indent + 1) + ',\n' + sp(indent)).join('') + ']';
      }
      if (typeof n === 'object') {
        const keys = Object.keys(n).filter((k) => n[k] !== undefined);
        if (!keys.length) return '{}';
        return '{\n' + keys.map((k) => sp(indent + 1) + quote(k, indent + 1, true) + ': ' + render(n[k], indent + 1) + ',\n').join('') + sp(indent) + '}';
      }
      if (typeof n === 'string') return quote(n, indent + 1, false);
      return String(n);
    };
    return '---\n' + render(sortKeys(v), 0) + '\n';
  }
  K.toKYAML = toKYAML;
  function deepEqual(a, b) { return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b)); }
  function get(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  }
  function b64encode(s) { return KS.util.b64encode(s); }
  function b64decode(s) { return KS.util.b64decode(s); }
  function formatLabels(map) {
    const keys = Object.keys(map || {}).sort();
    return keys.length ? keys.map((k) => `${k}=${map[k]}`).join(',') : '<none>';
  }
  // metav1.LabelSelectorAsSelector(...).String()
  function selectorString(sel) {
    if (!sel) return '<none>';
    const reqs = [];
    Object.keys(sel.matchLabels || {}).forEach((k) => reqs.push({ key: k, s: `${k}=${sel.matchLabels[k]}` }));
    (sel.matchExpressions || []).forEach((e) => {
      const vals = (e.values || []).slice().sort().join(',');
      const s = { In: `${e.key} in (${vals})`, NotIn: `${e.key} notin (${vals})`, Exists: e.key, DoesNotExist: '!' + e.key }[e.operator] || e.key;
      reqs.push({ key: e.key, s });
    });
    if (!reqs.length) return '';
    return reqs.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((r) => r.s).join(',');
  }
  function goList(arr) { return '[' + (arr || []).join(' ') + ']'; }

  /* ---------------------------------------------------------------- errors */

  function KError(text, code = 1) { this.kubectl = true; this.text = text; this.code = code; }
  const fail = (msg, code = 1) => new KError('error: ' + msg, code);
  const raw = (text, code = 1) => new KError(text, code);
  K.KError = KError;
  K.fail = fail;
  K.raw = raw;
  K.usageError = (k, msg) => new KError(`error: ${msg}\nSee '${k.node.path} -h' for help and examples`);

  function splitCauses(rest) {
    if (!(rest.startsWith('[') && rest.endsWith(']'))) return [rest];
    return rest.slice(1, -1).split(/, (?=[a-zA-Z][\w.[\]-]*: )/);
  }
  function formatInvalid(st) {
    const d = st.details;
    if (d && (d.kind || d.name) && d.causes && d.causes.length) {
      const causes = d.causes.map((c) => (c.field ? c.field + ': ' : '') + c.message);
      return `The ${d.kind} "${d.name}" is invalid: ` + (causes.length === 1 ? causes[0] : '\n* ' + causes.join('\n* '));
    }
    const m = /^([A-Za-z]\w*)(?:\.[\w.-]+)? "([^"]*)" is invalid: ([\s\S]*)$/.exec(st.message || '');
    if (!m) return 'The request is invalid: ' + (st.message || '');
    const causes = splitCauses(m[3]);
    return `The ${m[1]} "${m[2]}" is invalid: ` + (causes.length === 1 ? causes[0] : '\n* ' + causes.join('\n* '));
  }
  // source = { verb: 'creating', file: 'web.yaml' } adds kubectl's AddSourceToErr prefix
  function formatApiError(status, source) {
    const st = status || {};
    if (st.reason === 'Invalid') return formatInvalid(st);
    let msg = st.message || '';
    if (source && source.file) msg = `error when ${source.verb} "${source.file}": ${msg}`;
    return 'Error from server' + (st.reason && st.reason !== 'Unknown' ? ` (${st.reason})` : '') + ': ' + msg;
  }
  K.formatApiError = formatApiError;
  K.apiError = (status, source) => new KError(formatApiError(status, source));

  /* ----------------------------------------------------------------- flags */

  const F = (name, type, def, desc, extra) => Object.assign({ name, type, def, desc }, extra || {});
  const BOOLS = { '1': true, t: true, T: true, TRUE: true, true: true, True: true, '0': false, f: false, F: false, FALSE: false, false: false, False: false };

  const GLOBAL_FLAGS = [
    F('as', 'string', '', 'Username to impersonate for the operation. User could be a regular user or a service account in a namespace.'),
    F('as-group', 'strings', [], 'Group to impersonate for the operation, this flag can be repeated to specify multiple groups.'),
    F('as-uid', 'string', '', 'UID to impersonate for the operation.'),
    F('cache-dir', 'string', '/home/student/.kube/cache', 'Default cache directory'),
    F('certificate-authority', 'string', '', 'Path to a cert file for the certificate authority'),
    F('client-certificate', 'string', '', 'Path to a client certificate file for TLS'),
    F('client-key', 'string', '', 'Path to a client key file for TLS'),
    F('cluster', 'string', '', 'The name of the kubeconfig cluster to use'),
    F('context', 'string', '', 'The name of the kubeconfig context to use'),
    F('disable-compression', 'bool', false, 'If true, opt-out of response compression for all requests to the server'),
    F('insecure-skip-tls-verify', 'bool', false, "If true, the server's certificate will not be checked for validity. This will make your HTTPS connections insecure"),
    F('kubeconfig', 'string', '', 'Path to the kubeconfig file to use for CLI requests.'),
    F('kuberc', 'string', '', 'Path to the kuberc file to use for preferences. This can be disabled by exporting KUBECTL_KUBERC=false feature gate or turning off the feature KUBERC=off.'),
    F('log-flush-frequency', 'string', '5s', 'Maximum number of seconds between log flushes'),
    F('match-server-version', 'bool', false, 'Require server version to match client version'),
    F('namespace', 'string', '', 'If present, the namespace scope for this CLI request', { short: 'n' }),
    F('password', 'string', '', 'Password for basic authentication to the API server'),
    F('profile', 'string', 'none', 'Name of profile to capture. One of (none|cpu|heap|goroutine|threadcreate|block|mutex|trace)'),
    F('profile-output', 'string', 'profile.pprof', 'Name of the file to write the profile to'),
    F('request-timeout', 'string', '0', "The length of time to wait before giving up on a single server request. Non-zero values should contain a corresponding time unit (e.g. 1s, 2m, 3h). A value of zero means don't timeout requests."),
    F('server', 'string', '', 'The address and port of the Kubernetes API server', { short: 's' }),
    F('tls-server-name', 'string', '', 'Server name to use for server certificate validation. If it is not provided, the hostname used to contact the server is used'),
    F('token', 'string', '', 'Bearer token for authentication to the API server'),
    F('user', 'string', '', 'The name of the kubeconfig user to use'),
    F('username', 'string', '', 'Username for basic authentication to the API server'),
    F('v', 'int', 0, 'number for the log level verbosity', { short: 'v' }),
    F('vmodule', 'string', '', 'comma-separated list of pattern=N settings for file-filtered logging (only works for the default text log format)'),
    F('warnings-as-errors', 'bool', false, 'Treat warnings received from the server as errors and exit with a non-zero exit code'),
  ];
  const HELP_FLAG = F('help', 'bool', false, 'help', { short: 'h', hidden: true });

  // Reusable flag sets
  const FL = {
    output: (formats) => [
      F('output', 'string', '', `Output format. One of: (${formats || 'json, yaml, kyaml, name, go-template, go-template-file, template, templatefile, jsonpath, jsonpath-as-json, jsonpath-file'}).`, { short: 'o' }),
      F('template', 'string', '', 'Template string or path to template file to use when -o=go-template, -o=go-template-file. The template format is golang templates [http://golang.org/pkg/text/template/#pkg-overview].'),
      F('allow-missing-template-keys', 'bool', true, 'If true, ignore any errors in templates when a field or map key is missing in the template. Only applies to golang and jsonpath output formats.'),
      F('show-managed-fields', 'bool', false, 'If true, keep the managedFields when printing objects in JSON or YAML format.'),
    ],
    dryRun: F('dry-run', 'string', 'none', 'Must be "none", "server", or "client". If client strategy, only print the object that would be sent, without sending it. If server strategy, submit server-side request without persisting the resource.', { noOpt: 'unchanged' }),
    filename: (what) => [
      F('filename', 'slice', [], `Filename, directory, or URL to files ${what}`, { short: 'f' }),
      F('recursive', 'bool', false, 'Process the directory used in -f, --filename recursively. Useful when you want to manage related manifests organized within the same directory.', { short: 'R' }),
      F('kustomize', 'string', '', 'Process the kustomization directory. This flag can\'t be used together with -f or -R.', { short: 'k' }),
    ],
    selector: F('selector', 'string', '', "Selector (label query) to filter on, supports '=', '==', '!=', 'in', 'notin'.(e.g. -l key1=value1,key2=value2,key3 in (value3)). Matching objects must satisfy all of the specified label constraints.", { short: 'l' }),
    fieldSelector: F('field-selector', 'string', '', "Selector (field query) to filter on, supports '=', '==', and '!='.(e.g. --field-selector key1=value1,key2=value2). The server only supports a limited number of field queries per type."),
    allNamespaces: F('all-namespaces', 'bool', false, 'If present, list the requested object(s) across all namespaces. Namespace in current context is ignored even if specified with --namespace.', { short: 'A' }),
    fieldManager: (name) => F('field-manager', 'string', name, 'Name of the manager used to track field ownership.'),
    validate: F('validate', 'string', 'strict', "Must be one of: strict (or true), warn, ignore (or false). \"true\" or \"strict\" will use a schema to validate the input and fail the request if invalid. It will perform server side validation if ServerSideFieldValidation is enabled on the api-server, but will fall back to less reliable client-side validation if not. \"warn\" will warn about unknown or duplicate fields without blocking the request if server-side field validation is enabled on the API server, and behave as \"ignore\" otherwise. \"false\" or \"ignore\" will not perform any schema validation, silently dropping any unknown or duplicate fields.", { noOpt: 'strict' }),
    saveConfig: F('save-config', 'bool', false, 'If true, the configuration of current object will be saved in its annotation. Otherwise, the annotation will be unchanged. This flag is useful when you want to perform kubectl apply on this object in the future.'),
    record: F('record', 'bool', false, 'Record current kubectl command in the resource annotation. If set to false, do not record the command. If set to true, record the command. If not set, default to updating the existing annotation value only if one already exists.', { deprecated: '--record will be removed in the future' }),
    all: (what) => F('all', 'bool', false, what || 'Select all resources, in the namespace of the specified resource types'),
    container: (what) => F('container', 'string', '', what, { short: 'c' }),
    timeout: (def, what) => F('timeout', 'duration', def, what),
  };
  K.F = F;
  K.FL = FL;
  K.GLOBAL_FLAGS = GLOBAL_FLAGS;

  function flagDisplay(def) { return def.short && def.short !== def.name ? `-${def.short}, --${def.name}` : `--${def.name}`; }

  function setFlag(state, def, value) {
    const fail = (why) => { throw new KError(`error: invalid argument "${value}" for "${flagDisplay(def)}" flag: ${why}`, 'flag'); };
    switch (def.type) {
      case 'bool':
        if (!(value in BOOLS)) fail(`strconv.ParseBool: parsing "${value}": invalid syntax`);
        state.flags[def.name] = BOOLS[value];
        break;
      case 'int': {
        if (!/^[-+]?\d+$/.test(value)) fail(`strconv.ParseInt: parsing "${value}": invalid syntax`);
        state.flags[def.name] = parseInt(value, 10);
        break;
      }
      case 'duration':
        if (parseGoDuration(value) == null) fail(`time: invalid duration "${value}"`);
        state.flags[def.name] = value;
        break;
      case 'strings':
        if (!state.set[def.name]) state.flags[def.name] = [];
        state.flags[def.name].push(value);
        break;
      case 'slice':
        if (!state.set[def.name]) state.flags[def.name] = [];
        if (value !== '') state.flags[def.name].push(...value.split(','));
        break;
      default:
        state.flags[def.name] = value;
    }
    state.set[def.name] = true;
  }

  function flagIndex(defs) {
    const byName = {}, byShort = {};
    defs.forEach((d) => { byName[d.name] = d; if (d.short) byShort[d.short] = d; });
    return { byName, byShort };
  }
  const takesValue = (d) => d && d.type !== 'bool' && d.noOpt === undefined;

  // pflag: flags anywhere, --a=b, --a b, -abc bool groups, -ovalue, -o=value, "--" terminator.
  function parseFlags(tokens, defs) {
    const idx = flagIndex(defs);
    const state = { flags: {}, set: {}, args: [], dash: null };
    defs.forEach((d) => { state.flags[d.name] = Array.isArray(d.def) ? d.def.slice() : d.def; });
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (t === '--') { state.dash = tokens.slice(i + 1); break; }
      if (t.startsWith('--') && t.length > 2) {
        const body = t.slice(2), eq = body.indexOf('=');
        const name = eq >= 0 ? body.slice(0, eq) : body;
        const def = idx.byName[name];
        if (!def) throw new KError(`error: unknown flag: --${name}`, 'flag');
        let value;
        if (eq >= 0) value = body.slice(eq + 1);
        else if (def.type === 'bool') value = 'true';
        else if (def.noOpt !== undefined) value = def.noOpt;
        else if (i + 1 < tokens.length) value = tokens[(i += 1)];
        else throw new KError(`error: flag needs an argument: --${name}`, 'flag');
        setFlag(state, def, value);
        continue;
      }
      if (t.startsWith('-') && t.length > 1) {
        const sh = t.slice(1);
        for (let j = 0; j < sh.length; j += 1) {
          const c = sh[j], def = idx.byShort[c];
          if (!def) throw new KError(`error: unknown shorthand flag: '${c}' in -${sh}`, 'flag');
          if (sh[j + 1] === '=') { setFlag(state, def, sh.slice(j + 2)); break; }
          if (def.type === 'bool') { setFlag(state, def, 'true'); continue; }
          if (def.noOpt !== undefined) { setFlag(state, def, def.noOpt); continue; }
          if (j + 1 < sh.length) { setFlag(state, def, sh.slice(j + 1)); break; }
          if (i + 1 < tokens.length) { setFlag(state, def, tokens[(i += 1)]); break; }
          throw new KError(`error: flag needs an argument: '${c}' in -${sh}`, 'flag');
        }
        continue;
      }
      state.args.push(t);
    }
    return state;
  }
  K.parseFlags = parseFlags;

  /* -------------------------------------------------------- command tree */

  const tree = { name: 'kubectl', path: 'kubectl', subs: {}, flags: [], parent: null };
  K.tree = tree;

  K.define = function define(path, spec) {
    let node = tree;
    path.split(' ').forEach((part) => {
      if (!node.subs[part]) node.subs[part] = { name: part, path: node.path + ' ' + part, subs: {}, flags: [], parent: node };
      node = node.subs[part];
    });
    Object.assign(node, spec);
    node.flags = (spec.flags || []).filter(Boolean).flat();
    return node;
  };

  function childOf(node, word) {
    if (node.subs[word]) return node.subs[word];
    return Object.values(node.subs).find((s) => (s.aliases || []).includes(word)) || null;
  }
  function allFlags(node) {
    const local = node.flags || [];
    const seen = new Set(local.map((f) => f.name));
    return local.concat(GLOBAL_FLAGS.filter((f) => !seen.has(f.name)), seen.has('help') ? [] : [HELP_FLAG]);
  }

  // cobra stripFlags + argsMinusFirstX
  function words(tokens, node) {
    const idx = flagIndex(allFlags(node));
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const s = tokens[i];
      if (s === '--') break;
      if (s.startsWith('--') && !s.includes('=')) { if (!idx.byName[s.slice(2)] || takesValue(idx.byName[s.slice(2)])) i += 1; continue; }
      if (s.startsWith('-') && s.length === 2 && !s.includes('=')) { if (!idx.byShort[s[1]] || takesValue(idx.byShort[s[1]])) i += 1; continue; }
      if (s !== '' && !s.startsWith('-')) out.push({ word: s, pos: i });
    }
    return out;
  }
  function findCommand(tokens) {
    let node = tree, rest = tokens.slice();
    for (;;) {
      const ws = words(rest, node);
      if (!ws.length) break;
      const child = childOf(node, ws[0].word);
      if (!child) break;
      rest.splice(ws[0].pos, 1);
      node = child;
    }
    return { node, rest };
  }
  K.findCommand = findCommand;

  function levenshtein(a, b) {
    a = a.toLowerCase(); b = b.toLowerCase();
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j += 1) d[0][j] = j;
    for (let i = 1; i <= a.length; i += 1) {
      for (let j = 1; j <= b.length; j += 1) {
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
    }
    return d[a.length][b.length];
  }
  function suggestionsFor(typed, names) {
    return names.filter((n) => levenshtein(typed, n) <= 2 || n.toLowerCase().startsWith(typed.toLowerCase()));
  }
  K.levenshtein = levenshtein;

  /* ------------------------------------------------------------ kubeconfig */

  const named = (list, name) => (list || []).find((e) => e && e.name === name) || null;
  K.named = named;

  function emptyKubeconfig() {
    return { apiVersion: 'v1', clusters: null, contexts: null, 'current-context': '', kind: 'Config', preferences: {}, users: null };
  }
  K.emptyKubeconfig = emptyKubeconfig;

  function readFile(k, path) {
    const fs = k.fs;
    if (!fs) return null;
    const p = k.resolvePath(path);
    try {
      const st = typeof fs.stat === 'function' ? fs.stat(p) : null;
      if (st === null || st === undefined || st === false || typeof st === 'string') return null;
      if (st.type === 'dir' || st.isDirectory === true || st.dir === true) return null;
      const v = fs.read(p);
      return typeof v === 'string' ? v : (v && typeof v.content === 'string' ? v.content : null);
    } catch (e) { return null; }
  }

  function jwtClaims(token) {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    try {
      let s = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      while (s.length % 4) s += '=';
      return JSON.parse(b64decode(s));
    } catch (e) { return null; }
  }

  const ADMIN = { name: 'minikube-user', groups: ['system:masters', 'system:authenticated'] };
  K.ADMIN_USER = ADMIN;

  function impersonate(cluster, name, groups) {
    const m = /^system:serviceaccount:([^:]+):([^:]+)$/.exec(name);
    let user;
    if (m && cluster && typeof cluster.serviceAccountUser === 'function') user = clone(cluster.serviceAccountUser(m[1], m[2]));
    else if (m) user = { name, groups: ['system:serviceaccounts', 'system:serviceaccounts:' + m[1], 'system:authenticated'] };
    else user = { name, groups: [] };
    delete user.uid;
    delete user.extra;
    user.groups = (user.groups || []).slice();
    (groups || []).forEach((g) => { if (!user.groups.includes(g)) user.groups.push(g); });
    if (!user.groups.includes('system:authenticated')) user.groups.push('system:authenticated');
    return user;
  }
  K.impersonate = impersonate;

  /* ------------------------------------------------------------ invocation */

  let pidCounter = 0;

  class Invocation {
    constructor(ctx) {
      this.ctx = ctx;
      this.world = ctx.world || {};
      this.flags = {};
      this.set = {};
      this.args = [];
      this.dash = null;
      this.node = tree;
      this.pid = 40000 + ((pidCounter += 7) % 20000);
    }
    get fs() { return this.ctx.fs || this.world.fs; }
    get isTTY() { return this.ctx.isTTY !== false; }
    get interrupted() { return !!this.ctx.interrupted; }
    get rawCluster() { return this.ctx.cluster || this.world.cluster; }
    get cluster() { this.ensureReachable(); return this.rawCluster; }
    now() { return now(this.rawCluster); }
    age(ts) { return age(this.rawCluster, ts); }

    out(line) { this.ctx.out(line); }
    err(line) { this.ctx.err(line); }
    print(text) { textLines(text).forEach((l) => this.ctx.out(l)); }
    printErr(text) { textLines(text).forEach((l) => this.ctx.err(l)); }
    warn(msg) { this.ctx.err([{ t: 'Warning:', c: 'yellow bold' }, { t: ' ' + msg }]); }
    klog(level, where, msg, ms) {
      const d = new Date(ms == null ? this.now() : ms);
      const us = String((d.getUTCMilliseconds() * 1000 + (this.pid % 997))).padStart(6, '0');
      return `${level}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}.${us} ${String(this.pid).padStart(7)} ${where}] ${msg}`;
    }
    sleep(ms) { return typeof this.ctx.sleep === 'function' ? this.ctx.sleep(ms) : Promise.resolve(true); }
    waitForInterrupt() { return typeof this.ctx.waitForInterrupt === 'function' ? this.ctx.waitForInterrupt() : Promise.resolve(); }

    // Poll cond() every stepMs until truthy, timeout (simulated ms) or Ctrl+C. Returns the value,
    // null on timeout, or 'interrupted'.
    async waitFor(cond, { timeoutMs = 0, stepMs = 200, capMs = 10 * 60e3 } = {}) {
      const start = this.now();
      const limit = timeoutMs > 0 ? timeoutMs : capMs;
      for (;;) {
        const r = cond();
        if (r) return r;
        if (this.now() - start >= limit) return null;
        const ok = await this.sleep(stepMs);
        if (ok === false || this.interrupted) return 'interrupted';
      }
    }

    resolvePath(p) {
      p = String(p);
      if (p.startsWith('~')) p = '/home/student' + p.slice(1);
      if (!p.startsWith('/')) p = (this.ctx.cwd || '/home/student').replace(/\/$/, '') + '/' + p;
      const parts = [];
      p.split('/').forEach((seg) => { if (!seg || seg === '.') return; if (seg === '..') parts.pop(); else parts.push(seg); });
      return '/' + parts.join('/');
    }
    readFile(path) { return readFile(this, path); }

    /* kubeconfig */
    kubeconfig() {
      const path = this.flags.kubeconfig || (this.ctx.env && this.ctx.env.KUBECONFIG) || '';
      if (path && this.resolvePath(path) !== '/home/student/.kube/config') {
        const text = this.readFile(path.split(':')[0]);
        if (text == null) throw new KError(`error: stat ${path}: no such file or directory`);
        try { return KS.yaml.parse(text)[0] || emptyKubeconfig(); } catch (e) { throw new KError(`error: error loading config file "${path}": ${e.message}`); }
      }
      if (!this.world.kubeconfig) this.world.kubeconfig = emptyKubeconfig();
      return this.world.kubeconfig;
    }
    contextInfo() {
      if (this._ctxInfo) return this._ctxInfo;
      const kc = this.kubeconfig();
      const name = this.flags.context || kc['current-context'] || '';
      const entry = named(kc.contexts, name);
      if (name && !entry) throw new KError(`Error in configuration: context was not found for specified context: ${name}`);
      const context = (entry && entry.context) || {};
      const str = (v) => (typeof v === 'string' ? v : '');
      const clusterName = str(this.flags.cluster) || context.cluster || '';
      const userName = str(this.flags.user) || context.user || '';
      const cl = named(kc.clusters, clusterName);
      if (clusterName && !cl && entry) throw new KError(`Error in configuration: \n* cluster has no server defined`);
      this._ctxInfo = {
        name, context, clusterName, userName,
        cluster: (cl && cl.cluster) || null,
        user: (named(kc.users, userName) || {}).user || null,
        namespace: context.namespace || '',
      };
      return this._ctxInfo;
    }
    serverURL() {
      if (this.flags.server) return this.flags.server;
      let info;
      try { info = this.contextInfo(); } catch (e) { return 'http://localhost:8080'; }
      return (info.cluster && info.cluster.server) || 'http://localhost:8080';
    }
    get namespace() {
      if (this.flags.namespace) return this.flags.namespace;
      try { return this.contextInfo().namespace || 'default'; } catch (e) { return 'default'; }
    }
    get nsExplicit() { return !!this.set.namespace; }

    ensureReachable() {
      if (this.reachable) return;
      const info = this.contextInfo();
      const url = this.serverURL();
      const c = this.rawCluster;
      const hostPort = url.replace(/^\w+:\/\//, '').replace(/\/.*$/, '');
      const target = c && c.server ? c.server.replace(/^\w+:\/\//, '').replace(/\/.*$/, '') : '';
      const usable = c && c.started && c.kinds && typeof c.get === 'function' && typeof c.kinds.all === 'function' && c.kinds.all().length > 0;
      if (!usable || hostPort !== target || !info.cluster) throw this.connectionRefused(url, hostPort);
      this.reachable = true;
    }
    connectionRefused(url, hostPort) {
      if (this.quietConnection) return new KError(`The connection to the server ${hostPort} was refused - did you specify the right host or port?`);
      const dial = hostPort.startsWith('localhost') ? '[::1]' + hostPort.slice('localhost'.length) : hostPort;
      const base = url.replace(/\/$/, '');
      const line = this.klog('E', 'memcache.go:265', `"Unhandled Error" err="couldn't get current server API group list: Get \\"${base}/api?timeout=32s\\": dial tcp ${dial}: connect: connection refused" logger="UnhandledError"`);
      const lines = [];
      for (let i = 0; i < 5; i += 1) lines.push(i === 0 ? line : line.replace(/(\.\d{6})/, (m) => '.' + String((parseInt(m.slice(1), 10) + i * 2117) % 1e6).padStart(6, '0')));
      return new KError(lines.concat([`The connection to the server ${hostPort} was refused - did you specify the right host or port?`]).join('\n'));
    }

    /* identity */
    get user() {
      if (this._user === undefined) this._user = this.computeUser();
      return this._user;
    }
    computeUser() {
      const groups = this.flags['as-group'] || [];
      if (this.flags.as) return impersonate(this.rawCluster, this.flags.as, groups);
      if (groups.length) throw new KError('error: requesting uid, groups or user-extra for  without impersonating a user');
      if (this.flags.token) return this.tokenUser(this.flags.token) || null;
      const info = this.contextInfo();
      const u = info.user || {};
      if (u.token) return this.tokenUser(u.token) || { name: '', groups: ['system:unauthenticated'] };
      if (u.username) return { name: u.username, groups: ['system:authenticated'] };
      const cert = String(u['client-certificate'] || '');
      if (!info.userName || info.userName === 'minikube' || cert.includes('.minikube') || u['client-certificate-data']) return null;
      return { name: info.userName, groups: ['system:authenticated'] };
    }
    tokenUser(token) {
      const claims = jwtClaims(token);
      if (!claims || !claims.sub) return null;
      return impersonate(this.rawCluster, claims.sub, []);
    }
    get userInfo() { return this.user || ADMIN; }
    opts(extra) {
      return Object.assign({}, extra || {}, { user: this.user || ADMIN });
    }

    /* API helpers */
    api(res, source) {
      if (!res) throw new KError('error: the server returned an empty response');
      (res.warnings || []).forEach((w) => this.warn(w));
      if (res.ok === false) throw K.apiError(res.status, source);
      return res;
    }
    kind(name) {
      const def = K.resolveKind(this.cluster, name);
      if (!def) throw new KError(`error: the server doesn't have a resource type "${name}"`);
      return def;
    }
    nsFor(def) { return def && def.namespaced === false ? '' : this.namespace; }
    getObj(def, name, ns) {
      const res = this.api(this.cluster.get(def.kind, def.namespaced === false ? null : (ns == null ? this.namespace : ns), name, this.opts()));
      return res.object;
    }
    list(def, opts = {}) {
      const ns = def.namespaced === false || opts.allNamespaces ? null : (opts.namespace == null ? this.namespace : opts.namespace);
      const res = this.api(this.cluster.list(def.kind, this.opts({ namespace: ns, labelSelector: opts.labelSelector || undefined, fieldSelector: opts.fieldSelector || undefined })));
      return sortItems(res.items || []);
    }
    dryRun() {
      const v = this.flags['dry-run'];
      if (v === 'unchanged') { this.err(this.klog('W', 'helpers.go:701', '--dry-run is deprecated and can be replaced with --dry-run=client.')); return 'client'; }
      if (v === 'client' || v === 'server') return v;
      if (v == null || v === '' || v === 'none') return null;
      throw new KError(`error: Invalid dry-run value (${v}). Must be "none", "server", or "client".`);
    }
  }
  K.Invocation = Invocation;

  function sortItems(items) {
    return items.slice().sort((a, b) => {
      const an = (a.metadata && a.metadata.namespace) || '', bn = (b.metadata && b.metadata.namespace) || '';
      if (an !== bn) return an < bn ? -1 : 1;
      const x = (a.metadata && a.metadata.name) || '', y = (b.metadata && b.metadata.name) || '';
      return x < y ? -1 : x > y ? 1 : 0;
    });
  }

  /* -------------------------------------------------------------- resources */

  K.resolveKind = function resolveKind(cluster, name) {
    if (!cluster || !cluster.kinds || !name) return null;
    const tryResolve = (n) => { try { return cluster.kinds.resolve(n) || null; } catch (e) { return null; } };
    let def = tryResolve(name) || tryResolve(String(name).toLowerCase());
    if (!def) {
      const parts = String(name).toLowerCase().split('.');
      if (parts.length >= 3 && /^v\d+((alpha|beta)\d+)?$/.test(parts[1])) def = tryResolve(parts[0] + '.' + parts.slice(2).join('.'));
    }
    return def;
  };
  K.kindPrefix = (def) => def.kind.toLowerCase() + (def.group ? '.' + def.group : '');
  K.resourceRef = (def) => def.plural + (def.group ? '.' + def.group : '');
  K.ref = (def, name) => K.kindPrefix(def) + '/' + name;
  K.defFor = (cluster, obj) => {
    if (!obj || !obj.kind || !cluster || !cluster.kinds) return null;
    const all = cluster.kinds.all();
    const [group, version] = String(obj.apiVersion || '').includes('/') ? obj.apiVersion.split('/') : ['', obj.apiVersion];
    return all.find((d) => d.kind === obj.kind && (d.group || '') === group && (!version || d.version === version)) || null;
  };

  const ALL_ORDER = ['Pod', 'ReplicationController', 'Service', 'DaemonSet', 'Deployment', 'ReplicaSet', 'StatefulSet', 'HorizontalPodAutoscaler', 'CronJob', 'Job'];
  K.categoryAll = function categoryAll(cluster) {
    const all = cluster.kinds.all();
    const builtin = ALL_ORDER.map((k) => all.find((d) => d.kind === k && ['', 'apps', 'autoscaling', 'batch'].includes(d.group || ''))).filter(Boolean);
    const crds = all.filter((d) => (d.categories || []).includes('all') && !ALL_ORDER.includes(d.kind)).sort((a, b) => (a.plural < b.plural ? -1 : 1));
    return builtin.concat(crds);
  };

  // "pods", "pod/web", "deploy,svc web", "pods web api" -> [{ def, names }]
  K.parseTargets = function parseTargets(k, args) {
    if (!args.length) return [];
    if (args.some((a) => a.includes('/'))) {
      if (!args.every((a) => a.includes('/'))) {
        throw new KError("error: there is no need to specify a resource type as a separate argument when passing arguments in resource/name form (e.g. 'kubectl get resource/<resource_name>' instead of 'kubectl get resource resource/<resource_name>'");
      }
      const out = [];
      args.forEach((a) => {
        const i = a.indexOf('/');
        const type = a.slice(0, i), name = a.slice(i + 1);
        if (!type || !name || name.includes('/')) throw new KError('error: arguments in resource/name form must have a single resource and name');
        const def = k.kind(type);
        const last = out[out.length - 1];
        if (last && last.def === def) last.names.push(name); else out.push({ def, names: [name] });
      });
      return out;
    }
    const defs = [];
    args[0].split(',').filter(Boolean).forEach((t) => {
      if (t === 'all') K.categoryAll(k.cluster).forEach((d) => defs.push(d));
      else defs.push(k.kind(t));
    });
    const unique = defs.filter((d, i) => defs.indexOf(d) === i);
    return unique.map((def) => ({ def, names: args.slice(1) }));
  };

  /* ------------------------------------------------------------- manifests */

  function listDir(k, dir) {
    const fs = k.fs;
    let entries;
    try { entries = fs.list(dir); } catch (e) { return []; }
    if (!Array.isArray(entries)) return [];
    return entries.map((e) => (typeof e === 'string' ? e : e && e.name)).filter(Boolean).sort();
  }
  function isDir(k, p) {
    try {
      const st = k.fs.stat(p);
      return !!st && typeof st === 'object' && (st.type === 'dir' || st.type === 'directory' || st.isDirectory === true || st.dir === true);
    } catch (e) { return false; }
  }
  function exists(k, p) {
    try { const st = k.fs.stat(p); return !!st && typeof st === 'object'; } catch (e) { return false; }
  }

  function collectSources(k, name, recursive, out) {
    if (name === '-') { out.push({ source: 'STDIN', text: k.ctx.stdin == null ? '' : String(k.ctx.stdin) }); return; }
    if (/^https?:\/\//.test(name)) {
      const text = KS.remote && KS.remote.fetch(name);
      if (text == null) throw new KError(`error: unable to read URL "${name}", server reported 404 Not Found, status code=404`);
      out.push({ source: name, text: String(text) });
      return;
    }
    const p = k.resolvePath(name);
    if (!k.fs || !exists(k, p)) throw new KError(`error: the path "${name}" does not exist`);
    if (isDir(k, p)) {
      listDir(k, p).forEach((entry) => {
        const child = p + '/' + entry;
        const display = name.replace(/\/$/, '') + '/' + entry;
        if (isDir(k, child)) { if (recursive) collectSources(k, display, recursive, out); return; }
        if (/\.(ya?ml|json)$/.test(entry)) out.push({ source: display, text: k.readFile(child) || '' });
      });
      return;
    }
    out.push({ source: name, text: k.readFile(p) || '' });
  }

  function parseDocs(text, source) {
    let docs;
    if (/^\s*[{[]/.test(text)) {
      try { docs = [JSON.parse(text)]; } catch (e) { docs = null; }
    }
    if (!docs) {
      try { docs = KS.yaml.parse(text); } catch (e) {
        const msg = String(e && e.message || e);
        const yamlMsg = /^yaml:/.test(msg) ? msg : `yaml: line ${e && e.line || 1}: ${msg}`;
        throw new KError(`error: error parsing ${source}: error converting YAML to JSON: ${yamlMsg}`);
      }
    }
    const objs = [];
    (docs || []).forEach((d) => {
      if (d == null || (typeof d === 'object' && !Array.isArray(d) && !Object.keys(d).length)) return;
      if (typeof d !== 'object' || Array.isArray(d)) throw new KError(`error: error parsing ${source}: error converting YAML to JSON: yaml: cannot unmarshal into object`);
      if (d.kind === 'List' && Array.isArray(d.items)) d.items.forEach((it) => objs.push(it));
      else objs.push(d);
    });
    return objs;
  }
  K.parseDocs = parseDocs;

  // -> [{ obj, source }] ; validates kind/apiVersion presence
  K.readManifests = function readManifests(k, filenames, recursive) {
    const sources = [];
    filenames.forEach((f) => collectSources(k, f, recursive, sources));
    const out = [];
    sources.forEach(({ source, text }) => {
      parseDocs(text, source).forEach((obj) => {
        const missing = [];
        if (!obj.apiVersion) missing.push('apiVersion not set');
        if (!obj.kind) missing.push('kind not set');
        if (missing.length) {
          throw new KError(`error: error validating "${source}": error validating data: [${missing.join(', ')}]; if you choose to ignore these errors, turn validation off with --validate=false`);
        }
        out.push({ obj, source });
      });
    });
    return out;
  };

  // REST mapping for a manifest object (throws kubectl's "resource mapping not found")
  K.mapObject = function mapObject(k, obj, source) {
    const cluster = k.cluster;
    let def = K.defFor(cluster, obj);
    if (!def && obj.kind === 'HorizontalPodAutoscaler' && obj.apiVersion === 'autoscaling/v1') def = K.resolveKind(cluster, 'horizontalpodautoscalers.autoscaling');
    if (!def) {
      const name = (obj.metadata && obj.metadata.name) || '';
      const ns = (obj.metadata && obj.metadata.namespace) || '';
      throw new KError(`error: resource mapping not found for name: "${name}" namespace: "${ns}" from "${source}": no matches for kind "${obj.kind}" in version "${obj.apiVersion}"\nensure CRDs are installed first`);
    }
    return def;
  };

  // Fill/verify namespace the way kubectl's resource builder does.
  K.placeObject = function placeObject(k, def, obj) {
    obj.metadata = obj.metadata || {};
    if (def.namespaced === false) { delete obj.metadata.namespace; return obj; }
    const own = obj.metadata.namespace;
    if (own && k.nsExplicit && own !== k.namespace) {
      throw new KError(`error: the namespace from the provided object "${own}" does not match the namespace "${k.namespace}". You must pass '--namespace=${own}' to perform this operation.`);
    }
    if (!own) obj.metadata.namespace = k.namespace;
    return obj;
  };

  K.suffix = (dry) => (dry === 'client' ? ' (dry run)' : dry === 'server' ? ' (server dry run)' : '');

  // Prints "<kind.group>/<name> <verb>" or the object when -o is set.
  K.report = function report(k, def, obj, verb, dry) {
    if (k.flags.output) return K.printObjects(k, [obj], { def, single: true });
    k.out(`${K.ref(def, obj.metadata.name)} ${verb}${K.suffix(dry)}`);
    return 0;
  };

  /* ----------------------------------------------------------------- help */

  const ROOT_GROUPS = [
    ['Basic Commands (Beginner)', ['create', 'expose', 'run', 'set']],
    ['Basic Commands (Intermediate)', ['explain', 'get', 'edit', 'delete']],
    ['Deploy Commands', ['rollout', 'scale', 'autoscale']],
    ['Cluster Management Commands', ['certificate', 'cluster-info', 'top', 'cordon', 'uncordon', 'drain', 'taint']],
    ['Troubleshooting and Debugging Commands', ['describe', 'logs', 'attach', 'exec', 'port-forward', 'proxy', 'cp', 'auth', 'debug', 'events']],
    ['Advanced Commands', ['diff', 'apply', 'patch', 'replace', 'wait', 'kustomize']],
    ['Settings Commands', ['label', 'annotate', 'completion']],
    ['Other Commands', ['api-resources', 'api-versions', 'config', 'plugin', 'version']],
  ];

  function rootHelp() {
    const lines = ['kubectl controls the Kubernetes cluster manager.', '', ' Find more information at: https://kubernetes.io/docs/reference/kubectl/', ''];
    ROOT_GROUPS.forEach(([title, names]) => {
      lines.push(title + ':');
      names.forEach((n) => lines.push('  ' + padEnd(n, 15) + ' ' + ((tree.subs[n] && tree.subs[n].short) || '')));
      lines.push('');
    });
    lines.push('Usage:', '  kubectl [flags] [options]', '',
      'Use "kubectl <command> --help" for more information about a given command.',
      'Use "kubectl options" for a list of global command-line options (applies to all commands).');
    return lines;
  }

  function flagDefault(d) {
    if (d.type === 'bool') return String(!!d.def);
    if (d.type === 'int') return String(d.def || 0);
    if (d.type === 'duration') return String(d.def || '0s');
    if (d.type === 'strings' || d.type === 'slice') return '[' + (d.def || []).join(',') + ']';
    return `'${d.def == null ? '' : d.def}'`;
  }
  function flagUsages(defs) {
    const lines = [];
    defs.filter((d) => !d.hidden && !d.deprecated).sort((a, b) => (a.name < b.name ? -1 : 1)).forEach((d) => {
      lines.push(`    ${d.short ? '-' + d.short + ', ' : ''}--${d.name}=${flagDefault(d)}:`);
      wrapWords(d.desc || '', 112).forEach((l) => lines.push('        ' + l));
      lines.push('');
    });
    return lines;
  }
  K.optionsHelp = () => ['The following options can be passed to any command:', ''].concat(flagUsages(GLOBAL_FLAGS));

  function commandHelp(node) {
    if (node === tree) return rootHelp();
    const lines = [];
    textLines(node.long || (node.short ? node.short + '.' : '')).forEach((l) => lines.push(l));
    lines.push('');
    if (node.aliases && node.aliases.length) lines.push('Aliases:', '  ' + [node.name].concat(node.aliases).join(', '), '');
    if (node.example) { lines.push('Examples:'); textLines(node.example).forEach((l) => lines.push(l)); lines.push(''); }
    const subs = Object.values(node.subs).filter((s) => !s.hidden);
    if (subs.length) {
      lines.push('Available Commands:');
      const width = Math.max(...subs.map((s) => s.name.length));
      subs.sort((a, b) => (a.name < b.name ? -1 : 1)).forEach((s) => lines.push('  ' + padEnd(s.name, Math.max(width, 11)) + '   ' + (s.short || '')));
      lines.push('');
    }
    const local = (node.flags || []).filter((d) => !d.hidden);
    if (local.length) { lines.push('Options:'); flagUsages(local).forEach((l) => lines.push(l)); }
    lines.push('Usage:', '  ' + (node.use ? node.parent.path + ' ' + node.use : node.path + (subs.length ? ' [command]' : ' [options]')), '');
    if (subs.length) lines.push(`Use "${node.path} <command> --help" for more information about a given command.`);
    lines.push('Use "kubectl options" for a list of global command-line options (applies to all commands).');
    return lines;
  }
  K.help = commandHelp;

  /* ------------------------------------------------------------------ main */

  async function main(ctx) {
    const argv = ctx.argv ? ctx.argv.slice(1) : (ctx.args || []).slice();
    const k = new Invocation(ctx);
    try {
      const { node, rest } = findCommand(argv);
      k.node = node;
      const state = (() => {
        try { return parseFlags(rest, allFlags(node)); } catch (e) {
          if (e && e.code === 'flag') throw new KError(`${e.text}\nSee '${node.path} --help' for usage.`);
          throw e;
        }
      })();
      k.flags = state.flags; k.set = state.set; k.args = state.args; k.dash = state.dash;
      allFlags(node).forEach((d) => { if (d.deprecated && state.set[d.name]) k.err(`Flag --${d.name} has been deprecated, ${d.deprecated}`); });
      if (state.flags.help) { commandHelp(node).forEach((l) => k.out(l)); return 0; }
      if (node === tree) {
        if (!k.args.length) { rootHelp().forEach((l) => k.out(l)); return 0; }
        const typed = k.args[0];
        const names = Object.keys(tree.subs).filter((n) => !tree.subs[n].hidden).concat(['help']).sort();
        const sugg = suggestionsFor(typed, names);
        let msg = `error: unknown command "${typed}" for "kubectl"`;
        if (sugg.length) msg += '\n\nDid you mean this?\n' + sugg.map((s) => expandTabs('\t' + s)).join('\n');
        throw new KError(msg);
      }
      if (typeof node.run !== 'function') {
        if (k.args.length) throw new KError(`error: unknown command "${k.args.join(' ')}"\nSee '${node.path} -h' for help and examples`);
        commandHelp(node).forEach((l) => k.out(l));
        return 1;
      }
      const code = await node.run(k);
      return typeof code === 'number' ? code : 0;
    } catch (e) {
      if (e && e.kubectl) {
        if (e.text) k.printErr(e.text);
        return typeof e.code === 'number' ? e.code : 1;
      }
      k.err('error: ' + ((e && e.message) || String(e)));
      if (globalThis.KUBESIM_DEBUG && e && e.stack) k.err(e.stack);
      return 1;
    }
  }
  K.main = main;

  /* ----------------------------------------------------- internal runner */

  function pushText(arr, x) {
    if (x == null) { arr.push(''); return; }
    if (Array.isArray(x)) { arr.push(x.map((s) => (typeof s === 'string' ? s : (s && s.t) || '')).join('')); return; }
    if (typeof x === 'object') { arr.push(String(x.t || '')); return; }
    String(x).split('\n').forEach((l) => arr.push(l));
  }

  // KubeSim.kubectl.run(world, ['get', 'pods'], { stdin, ctx }) -> Promise<{ code, out, err, stdout, stderr }>
  K.run = async function run(world, args, opts = {}) {
    const outLines = [], errLines = [];
    const parent = opts.ctx || null;
    const realtime = !!(world && (world.realtime || (world.options && world.options.realtime)));
    const sleep = parent && parent.sleep ? (ms) => parent.sleep(ms)
      : (ms) => {
        if (!realtime && world && typeof world.tick === 'function') { world.tick(ms); return Promise.resolve(true); }
        if (!realtime && world && world.cluster) { world.cluster.tick(ms); return Promise.resolve(true); }
        return new Promise((resolve) => setTimeout(() => resolve(true), ms));
      };
    const ctx = {
      argv: ['kubectl'].concat(args || []),
      args: (args || []).slice(),
      stdin: opts.stdin == null ? null : String(opts.stdin),
      out: (x) => pushText(outLines, x),
      err: (x) => pushText(errLines, x),
      world, cluster: world && world.cluster, fs: (parent && parent.fs) || (world && world.fs),
      env: opts.env || (parent && parent.env) || {}, cwd: opts.cwd || (parent && parent.cwd) || '/home/student',
      session: parent ? parent.session : null,
      isTTY: false,
      sleep,
      waitForInterrupt: () => (parent && parent.waitForInterrupt ? parent.waitForInterrupt() : Promise.resolve()),
      get interrupted() { return !!(parent && parent.interrupted); },
      edit: () => Promise.resolve(null),
      read: () => Promise.resolve(''),
      live: () => ({ update() {}, done() {} }),
      run: parent && parent.run ? parent.run : () => Promise.resolve({ code: 127, stdout: '' }),
      source: { kind: 'host' },
    };
    const code = await main(ctx);
    return { code, out: outLines.join('\n'), err: errLines.join('\n'), stdout: outLines.join('\n'), stderr: errLines.join('\n') };
  };

  /* ------------------------------------------------------------ completion */

  const OUTPUT_COMPLETIONS = ['json', 'yaml', 'wide', 'name', 'jsonpath=', 'custom-columns=', 'go-template=', 'jsonpath-as-json=', 'custom-columns-file=', 'go-template-file=', 'jsonpath-file='];
  const POD_ARG_CMDS = ['logs', 'exec', 'attach', 'port-forward', 'cp', 'debug'];
  const TYPE_ARG_CMDS = ['get', 'describe', 'delete', 'edit', 'label', 'annotate', 'patch', 'explain', 'scale', 'expose', 'wait', 'autoscale', 'top', 'set', 'rollout'];

  function typeNames(cluster) {
    if (!cluster || !cluster.kinds) return [];
    const out = new Set();
    cluster.kinds.all().forEach((d) => { out.add(d.plural); if (d.singular) out.add(d.singular); (d.shortNames || []).forEach((s) => out.add(s)); });
    out.add('all');
    return Array.from(out).sort();
  }
  function objectNames(world, typeName, ns) {
    const cluster = world && world.cluster;
    if (!cluster || !cluster.started) return [];
    const def = K.resolveKind(cluster, typeName);
    if (!def) return [];
    try { return cluster.all(def.kind, def.namespaced === false ? null : ns).map((o) => o.metadata.name).sort(); } catch (e) { return []; }
  }

  K.complete = function complete(ctx, wordsIn) {
    const world = (ctx && ctx.world) || {};
    const ws = (wordsIn || []).slice();
    const partial = ws.length ? ws[ws.length - 1] : '';
    const before = ws.slice(1, -1);
    const filter = (list) => Array.from(new Set(list)).filter((c) => c.startsWith(partial));
    const prev = before[before.length - 1];
    const kc = world.kubeconfig || emptyKubeconfig();
    let ns = (named(kc.contexts, kc['current-context']) || { context: {} }).context.namespace || 'default';
    before.forEach((w, i) => { if ((w === '-n' || w === '--namespace') && before[i + 1]) ns = before[i + 1]; else if (w.startsWith('--namespace=')) ns = w.slice(12); });
    const nsList = () => objectNames(world, 'namespaces', null);

    if (['-f', '--filename', '-k', '--kustomize', '--from-file', '--from-env-file', '--cert', '--key', '--patch-file', '--kubeconfig'].includes(prev)) return [];
    if (prev === '-n' || prev === '--namespace') return filter(nsList());
    if (partial.startsWith('--namespace=')) return nsList().map((n) => '--namespace=' + n).filter((c) => c.startsWith(partial));
    if (prev === '-o' || prev === '--output') return filter(OUTPUT_COMPLETIONS);
    if (partial.startsWith('-o') && partial.length > 2 && !partial.startsWith('--')) return OUTPUT_COMPLETIONS.map((o) => '-o' + o).filter((c) => c.startsWith(partial));
    if (prev === '--context' || prev === '--cluster' || prev === '--user') {
      const list = prev === '--context' ? kc.contexts : prev === '--cluster' ? kc.clusters : kc.users;
      return filter((list || []).map((e) => e.name));
    }

    const { node } = findCommand(before);
    const positional = before.slice(node.path.split(' ').length - 1).filter((w, i, arr) => !w.startsWith('-') && !(i > 0 && /^-(n|o|l|c|f)$/.test(arr[i - 1])));
    if (partial.startsWith('-')) return filter(allFlags(node).filter((d) => !d.hidden).map((d) => '--' + d.name).concat(allFlags(node).filter((d) => d.short && !d.hidden).map((d) => '-' + d.short)));
    const subs = Object.values(node.subs).filter((s) => !s.hidden).map((s) => s.name);
    if (subs.length && !positional.length) return filter(subs);

    const cmd = node.path.split(' ')[1] || '';
    if (node.path === 'kubectl config use-context' || node.path === 'kubectl config delete-context' || node.path === 'kubectl config rename-context' || node.path === 'kubectl config set-context') return filter((kc.contexts || []).map((c) => c.name));
    if (POD_ARG_CMDS.includes(cmd)) {
      if (positional.length) return [];
      if (partial.includes('/')) return filter(objectNames(world, partial.split('/')[0], ns).map((n) => partial.split('/')[0] + '/' + n));
      return filter(objectNames(world, 'pods', ns));
    }
    if (['cordon', 'uncordon', 'drain', 'taint'].includes(cmd)) {
      if (cmd === 'taint' && !positional.length) return filter(['nodes', 'node']);
      return filter(objectNames(world, 'nodes', null));
    }
    if (node.path === 'kubectl top pod') return filter(objectNames(world, 'pods', ns));
    if (node.path === 'kubectl top node') return filter(objectNames(world, 'nodes', null));
    if (node.path.startsWith('kubectl rollout ') || node.path.startsWith('kubectl set ')) {
      if (!positional.length) {
        if (partial.includes('/')) return filter(objectNames(world, partial.split('/')[0], ns).map((n) => partial.split('/')[0] + '/' + n));
        return filter(node.path.startsWith('kubectl set ') ? ['deployment', 'daemonset', 'statefulset', 'pod', 'deployment/', 'daemonset/', 'statefulset/', 'pod/'] : ['deployment', 'daemonset', 'statefulset', 'deployment/', 'daemonset/', 'statefulset/']);
      }
      return filter(objectNames(world, positional[0], ns));
    }
    if (['apply', 'diff', 'replace', 'create', 'kustomize'].includes(cmd)) return [];
    if (TYPE_ARG_CMDS.includes(cmd)) {
      if (cmd === 'explain') return filter(typeNames(world.cluster));
      if (partial.includes('/')) {
        const type = partial.split('/')[0];
        return filter(objectNames(world, type, ns).map((n) => type + '/' + n));
      }
      if (!positional.length) return filter(typeNames(world.cluster));
      if (positional[0].includes('/')) return [];
      return filter(objectNames(world, positional[0].split(',')[0], ns));
    }
    return [];
  };

  /* -------------------------------------------------------------- exports */

  Object.assign(K, {
    padEnd, expandTabs, tabwrite, table, textLines, wrapWords,
    toMs, rfc1123z, rfc3339, goTime, humanDuration, duration, age, now, parseGoDuration,
    clone, sortKeys, toJSON, toYAML, deepEqual, get, b64encode, b64decode, formatLabels, selectorString, goList,
    jwtClaims, sortItems, readFile, isDir, exists, listDir,
  });

  // applyText is defined in kubectl-write.js; printObjects in kubectl-get.js.
  KS.commands.register('kubectl', main, {
    summary: 'Kubernetes command-line tool',
    complete: (ctx, ws) => K.complete(ctx, ws),
  });
})();
