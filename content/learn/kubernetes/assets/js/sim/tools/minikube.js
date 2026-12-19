/* tools/minikube.js: owner tools (platform). The minikube CLI, node shells (minikube ssh), minikube addons,
 * and KubeSim.platform: helpers shared by helm.js, gateway.js, observability.js and gitops.js.
 * See docs/engine.md §6.
 */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var V = KS.versions || {};
  var MINIKUBE = V.minikube;
  var K8S = V.kubernetes;
  var DOCKER = V.docker;
  var KICBASE = 'v0.0.51';   // pkg/drivers/kic/types.go at minikube v1.39.0
  var MINIKUBE_COMMIT = '7a9f6a841470a207de8cf4bafcccee0969d8ba10';   // commit of the v1.39.0 tag
  var KINDNETD = 'docker.io/kindest/kindnetd:v20260820-69b56db7';   // pkg/minikube/bootstrapper/images at v1.39.0
  var HOME = '/home/student';
  var NODE_IP_BASE = '192.168.49.';

  /* =====================================================================
   * KubeSim.platform: shared helpers for the platform tools
   * ===================================================================== */

  var P = KS.platform = KS.platform || {};
  var states = new WeakMap();
  var netOwners = new WeakMap();
  var hooked = new WeakMap();
  var hookFns = [];
  var lastCluster = null;

  function U() { return KS.util; }

  P.state = function (cluster) {
    var s = states.get(cluster);
    if (!s) { s = {}; states.set(cluster, s); }
    return s;
  };
  P.resetState = function (cluster, keep) {
    var old = states.get(cluster) || {};
    var s = {};
    (keep || []).forEach(function (k) { if (old[k] !== undefined) s[k] = old[k]; });
    states.set(cluster, s);
  };

  /* Cluster hooks that run once per cluster (and again after minikube delete if the cluster rebuilt its network). */
  P.onCluster = function (name, fn) {
    hookFns.push({ name: name, fn: fn });
    KS.clusterHooks.push(function (cluster) { runHook(cluster, name, fn); });
  };
  function runHook(cluster, name, fn) {
    var done = hooked.get(cluster);
    if (!done) { done = {}; hooked.set(cluster, done); }
    if (cluster.network) netOwners.set(cluster.network, cluster);
    lastCluster = cluster;
    var token = cluster.network || true;
    if (done[name] === token) return;
    done[name] = token;
    try { fn(cluster); } catch (e) { cluster.platformErrors = (cluster.platformErrors || []).concat([e]); }
  }
  P.rehook = function (cluster) {
    hookFns.forEach(function (h) { runHook(cluster, h.name, h.fn); });
    if (typeof P.ensureKinds === 'function') P.ensureKinds(cluster);
  };
  P.clusterOf = function (network) { return (network && netOwners.get(network)) || lastCluster; };
  P.clusterOfRt = function (rt) { return P.clusterOf(rt && rt.network); };
  P.onCluster('platform-core', function () {});

  /* ---------- objects ---------- */

  P.kindDef = function (cluster, obj) {
    if (!cluster || !cluster.kinds) return null;
    var kind = typeof obj === 'string' ? obj : obj.kind;
    var group = typeof obj === 'string' ? null : String(obj.apiVersion || '').indexOf('/') > 0 ? obj.apiVersion.split('/')[0] : '';
    var all = typeof cluster.kinds.all === 'function' ? cluster.kinds.all() : [];
    var hit = all.filter(function (d) { return d.kind === kind && (group === null || (d.group || '') === group); })[0];
    return hit || cluster.kinds.resolve(kind) || null;
  };
  P.isNamespaced = function (cluster, obj) {
    var d = P.kindDef(cluster, obj);
    return d ? d.namespaced !== false : true;
  };
  P.ref = function (cluster, obj) {
    var d = P.kindDef(cluster, obj);
    var g = d ? d.group : String(obj.apiVersion || '').split('/').slice(0, -1).join('/');
    return obj.kind.toLowerCase() + (g ? '.' + g : '') + '/' + obj.metadata.name;
  };
  P.find = function (cluster, kind, ns, name) {
    try { return cluster.find(kind, ns, name); } catch (e) { return null; }
  };
  P.all = function (cluster, kind, ns, sel) {
    try { return cluster.all(kind, ns === undefined ? null : ns, sel) || []; } catch (e) { return []; }
  };
  P.labelsMatch = function (selector, labels) {
    if (!selector) return true;
    if (typeof selector === 'string') return U().parseSelector(selector)(labels || {});
    return U().matchLabels(selector, labels || {});
  };

  /* JSON merge patch that turns `desired` into the live object and removes keys `prev` had but `desired` dropped. */
  function mergeDiff(prev, desired) {
    var patch = {};
    Object.keys(desired).forEach(function (k) {
      var d = desired[k], p = prev ? prev[k] : undefined;
      if (U().isPlainObject(d) && U().isPlainObject(p)) patch[k] = mergeDiff(p, d);
      else patch[k] = d;
    });
    if (prev) Object.keys(prev).forEach(function (k) { if (!(k in desired)) patch[k] = null; });
    return patch;
  }
  P.mergeDiff = mergeDiff;

  function isSubset(want, have) {
    if (want === null || want === undefined) return true;
    if (Array.isArray(want)) {
      if (!Array.isArray(have) || have.length !== want.length) return false;
      return want.every(function (w, i) { return isSubset(w, have[i]); });
    }
    if (typeof want === 'object') {
      if (!have || typeof have !== 'object') return false;
      return Object.keys(want).every(function (k) { return isSubset(want[k], have[k]); });
    }
    if (typeof want === 'number' || typeof have === 'number') return String(want) === String(have);
    return want === have;
  }
  P.isSubset = isSubset;

  /* Create or update one object. opts = { prev, user, dryRun, namespace }. Result like cluster API results. */
  P.upsert = function (cluster, obj, opts) {
    opts = opts || {};
    obj = U().clone(obj);
    obj.metadata = obj.metadata || {};
    var def = P.kindDef(cluster, obj);
    if (!def) {
      var gv = obj.apiVersion || 'v1';
      return { ok: false, mapping: true, status: { code: 404, reason: 'NotFound', message: 'no matches for kind "' + obj.kind + '" in version "' + gv + '"' } };
    }
    if (def.namespaced === false) delete obj.metadata.namespace;
    else if (!obj.metadata.namespace) obj.metadata.namespace = opts.namespace || 'default';
    var ns = def.namespaced === false ? null : obj.metadata.namespace;
    var live = P.find(cluster, obj.kind, ns, obj.metadata.name);
    var o = { user: opts.user, dryRun: opts.dryRun };
    if (!live) {
      var r = cluster.create(obj, o);
      if (r && r.ok) r.action = 'created';
      return r || { ok: false, status: { code: 500, reason: 'InternalError', message: 'create failed' } };
    }
    var patch = mergeDiff(opts.prev || null, stripServerFields(obj));
    if (isSubset(stripServerFields(obj), live) && !hasRemovals(patch)) return { ok: true, object: live, action: 'unchanged', warnings: [] };
    var res = cluster.patch(obj.kind, ns, obj.metadata.name, patch, 'merge', o);
    if (res && res.ok) res.action = 'configured';
    return res || { ok: false, status: { code: 500, reason: 'InternalError', message: 'patch failed' } };
  };
  function hasRemovals(patch) {
    return Object.keys(patch).some(function (k) {
      return patch[k] === null || (U().isPlainObject(patch[k]) && hasRemovals(patch[k]));
    });
  }
  function stripServerFields(obj) {
    var o = U().clone(obj);
    delete o.status;
    if (o.metadata) ['resourceVersion', 'uid', 'creationTimestamp', 'generation', 'managedFields'].forEach(function (k) { delete o.metadata[k]; });
    return o;
  }
  P.remove = function (cluster, obj, opts) {
    var def = P.kindDef(cluster, obj);
    var ns = def && def.namespaced === false ? null : (obj.metadata.namespace || 'default');
    return cluster.delete(obj.kind, ns, obj.metadata.name, opts || {});
  };

  /* Readiness (Helm --wait, kstatus-like) and Argo CD style health for a live object. */
  P.health = function (cluster, obj) {
    if (!obj) return { status: 'Missing', ready: false, message: '' };
    var s = obj.status || {}, spec = obj.spec || {}, meta = obj.metadata || {};
    var gen = meta.generation, obs = s.observedGeneration;
    var fresh = gen === undefined || obs === undefined || obs >= gen;
    switch (obj.kind) {
      case 'Deployment': {
        var want = spec.replicas === undefined ? 1 : spec.replicas;
        var prog = (s.conditions || []).filter(function (c) { return c.type === 'Progressing'; })[0];
        if (prog && prog.status === 'False' && prog.reason === 'ProgressDeadlineExceeded') return { status: 'Degraded', ready: false, message: 'Deployment "' + meta.name + '" exceeded its progress deadline' };
        if (spec.paused) return { status: 'Suspended', ready: false, message: 'Deployment is paused' };
        if (!fresh || (s.updatedReplicas || 0) < want) return { status: 'Progressing', ready: false, message: 'Waiting for rollout to finish: ' + (s.updatedReplicas || 0) + ' out of ' + want + ' new replicas have been updated...' };
        if ((s.replicas || 0) > (s.updatedReplicas || 0)) return { status: 'Progressing', ready: false, message: 'Waiting for rollout to finish: ' + ((s.replicas || 0) - (s.updatedReplicas || 0)) + ' old replicas are pending termination...' };
        if ((s.availableReplicas || 0) < want) return { status: 'Progressing', ready: false, message: 'Waiting for rollout to finish: ' + (s.availableReplicas || 0) + ' of ' + want + ' updated replicas are available...' };
        return { status: 'Healthy', ready: true, message: '' };
      }
      case 'StatefulSet': {
        var w = spec.replicas === undefined ? 1 : spec.replicas;
        if ((s.readyReplicas || 0) < w || !fresh) return { status: 'Progressing', ready: false, message: 'Waiting for ' + (w - (s.readyReplicas || 0)) + ' pods to be ready...' };
        return { status: 'Healthy', ready: true, message: 'partitioned roll out complete: ' + w + ' new pods have been updated...' };
      }
      case 'DaemonSet': {
        var d = s.desiredNumberScheduled || 0;
        if (!fresh || (s.numberReady || 0) < d || (s.updatedNumberScheduled === undefined ? d : s.updatedNumberScheduled) < d) {
          return { status: 'Progressing', ready: false, message: 'Waiting for daemon set "' + meta.name + '" rollout to finish: ' + (s.numberReady || 0) + ' of ' + d + ' updated pods are available...' };
        }
        return { status: 'Healthy', ready: true, message: '' };
      }
      case 'Pod': {
        if (s.phase === 'Succeeded') return { status: 'Healthy', ready: true, message: '' };
        if (s.phase === 'Failed') return { status: 'Degraded', ready: false, message: s.message || 'pod failed' };
        var bad = (s.containerStatuses || []).filter(function (c) {
          var r = c.state && c.state.waiting && c.state.waiting.reason;
          return r && /CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainerConfigError|InvalidImageName|CreateContainerError/.test(r);
        })[0];
        if (bad) return { status: 'Degraded', ready: false, message: bad.state.waiting.message || bad.state.waiting.reason };
        var rc = (s.conditions || []).filter(function (c) { return c.type === 'Ready'; })[0];
        if (rc && rc.status === 'True') return { status: 'Healthy', ready: true, message: '' };
        return { status: 'Progressing', ready: false, message: 'pod is not ready' };
      }
      case 'PersistentVolumeClaim':
        return s.phase === 'Bound' ? { status: 'Healthy', ready: true, message: '' } : { status: 'Progressing', ready: false, message: 'PVC is not Bound' };
      case 'Job': {
        var complete = (s.conditions || []).some(function (c) { return c.type === 'Complete' && c.status === 'True'; });
        var failed = (s.conditions || []).some(function (c) { return c.type === 'Failed' && c.status === 'True'; });
        if (failed) return { status: 'Degraded', ready: false, message: 'Job has reached the specified backoff limit' };
        return complete ? { status: 'Healthy', ready: true, message: '' } : { status: 'Progressing', ready: false, message: 'job is running' };
      }
      case 'Service':
        if (spec.type === 'LoadBalancer' && !((s.loadBalancer || {}).ingress || []).length) return { status: 'Progressing', ready: true, message: '' };
        return { status: 'Healthy', ready: true, message: '' };
      case 'Ingress':
        return ((s.loadBalancer || {}).ingress || []).length ? { status: 'Healthy', ready: true, message: '' } : { status: 'Progressing', ready: true, message: '' };
      case 'HorizontalPodAutoscaler':
        return { status: 'Healthy', ready: true, message: '' };
      default:
        return { status: 'Healthy', ready: true, message: '' };
    }
  };
  P.HEALTH_ORDER = ['Healthy', 'Suspended', 'Progressing', 'Missing', 'Degraded', 'Unknown'];
  P.worseHealth = function (a, b) { return P.HEALTH_ORDER.indexOf(b) > P.HEALTH_ORDER.indexOf(a) ? b : a; };

  P.podRunning = function (cluster, ns, labelSelector) {
    return P.all(cluster, 'Pod', ns, labelSelector).filter(function (p) {
      var rc = ((p.status || {}).conditions || []).filter(function (c) { return c.type === 'Ready'; })[0];
      return p.status && p.status.phase === 'Running' && rc && rc.status === 'True' && !p.metadata.deletionTimestamp;
    });
  };

  /* ---------- time formats ---------- */

  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  P.DAYS = DAYS; P.MONTHS = MONTHS;
  function p2(n) { return n < 10 ? '0' + n : String(n); }
  function hms(d) { return p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds()); }
  P.ansic = function (ms) {
    var d = new Date(ms), day = d.getUTCDate();
    return DAYS[d.getUTCDay()] + ' ' + MONTHS[d.getUTCMonth()] + ' ' + (day < 10 ? ' ' + day : day) + ' ' + hms(d) + ' ' + d.getUTCFullYear();
  };
  P.goTime = function (ms, nanoSeed) {
    var d = new Date(ms);
    var frac = String(d.getUTCMilliseconds() * 1e6 + (U().hashString(String(nanoSeed || ms)) % 1e6));
    while (frac.length < 9) frac = '0' + frac;
    return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()) + ' ' + hms(d) + '.' + frac + ' +0000 UTC';
  };
  P.goTimeSec = function (ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()) + ' ' + hms(d) + ' +0000 UTC';
  };
  P.rfc3339 = function (ms) { return U().isoTime(ms); };
  P.syslogTime = function (ms) { var d = new Date(ms); return MONTHS[d.getUTCMonth()] + ' ' + p2(d.getUTCDate()) + ' ' + hms(d); };
  P.klogTime = function (ms) {
    var d = new Date(ms), us = String(d.getUTCMilliseconds() * 1000 + (ms % 7) * 111);
    while (us.length < 6) us = '0' + us;
    return p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) + ' ' + hms(d) + '.' + us;
  };
  /* docker / crictl "units.HumanDuration" */
  P.humanDuration = function (ms) {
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
    return Math.floor(h / 24 / 7) + ' weeks';
  };

  /* ---------- tables ---------- */

  function dw(s) {
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.codePointAt(i);
      if (c > 0xffff) i++;
      n += (c === 0x2705 || c === 0x274c || c >= 0x1f300) ? 2 : 1;
    }
    return n;
  }
  function rep(ch, n) { return n > 0 ? new Array(n + 1).join(ch) : ''; }
  P.displayWidth = dw;
  P.pad = function (s, w) { s = String(s); return s + rep(' ', w - dw(s)); };
  /* helm (gosuri/uitable): cells padded to column width, separated by a tab. */
  P.uitable = function (rows, maxCol) {
    var widths = [];
    rows = rows.map(function (r) { return r.map(function (c) { c = c == null ? '' : String(c); return maxCol && c.length > maxCol ? c.slice(0, maxCol - 3) + '...' : c; }); });
    rows.forEach(function (r) { r.forEach(function (c, i) { widths[i] = Math.max(widths[i] || 0, dw(c)); }); });
    return rows.map(function (r) {
      return r.map(function (c, i) { return i === r.length - 1 ? c : P.pad(c, widths[i]); }).join('\t').replace(/\s+$/, '');
    });
  };
  /* Go text/tabwriter with minwidth 0 and the given padding (argocd uses 2). */
  P.tabwriter = function (rows, padding) {
    return KS.util.table(rows, { minWidth: 0, padding: padding === undefined ? 2 : padding });
  };
  /* minikube box tables (tablewriter v1): centered upper-case header. */
  P.box = function (rows) {
    var widths = [];
    rows.forEach(function (r) { r.forEach(function (c, i) { widths[i] = Math.max(widths[i] || 0, dw(String(c))); }); });
    function line(l, m, r) { return l + widths.map(function (w) { return rep('─', w + 2); }).join(m) + r; }
    function center(s, w) { var d = w - dw(s), left = Math.floor(d / 2); return rep(' ', left) + s + rep(' ', d - left); }
    var out = [line('┌', '┬', '┐')];
    out.push('│' + rows[0].map(function (c, i) { return ' ' + center(String(c), widths[i]) + ' '; }).join('│') + '│');
    out.push(line('├', '┼', '┤'));
    rows.slice(1).forEach(function (r) { out.push('│' + r.map(function (c, i) { return ' ' + P.pad(String(c), widths[i]) + ' '; }).join('│') + '│'); });
    out.push(line('└', '┴', '┘'));
    return out;
  };

  /* ---------- flags (cobra / pflag style) ---------- */

  /* spec = { bool: [...], value: [...], multi: [...], short: { n: 'namespace' }, stopAtPositional } */
  P.parseFlags = function (args, spec) {
    spec = spec || {};
    var bool = set(spec.bool), value = set(spec.value), multi = set(spec.multi), short = spec.short || {};
    var res = { pos: [], opts: {}, rest: null, error: null };
    function put(name, v) {
      if (multi[name]) (res.opts[name] = res.opts[name] || []).push(v);
      else res.opts[name] = v;
    }
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '--') { res.rest = args.slice(i + 1); break; }
      if (/^--[^-]/.test(a)) {
        var eq = a.indexOf('='), name = eq > 0 ? a.slice(2, eq) : a.slice(2);
        name = (spec.alias && spec.alias[name]) || name;
        if (bool[name]) { put(name, eq > 0 ? !/^(false|0)$/i.test(a.slice(eq + 1)) : true); continue; }
        if (value[name] || multi[name]) {
          if (eq > 0) { put(name, a.slice(eq + 1)); continue; }
          if (i + 1 >= args.length) { res.error = 'flag needs an argument: --' + name; return res; }
          put(name, args[++i]);
          continue;
        }
        res.error = 'unknown flag: --' + name;
        return res;
      }
      if (/^-[^-]/.test(a) && a !== '-') {
        var letters = a.slice(1);
        for (var j = 0; j < letters.length; j++) {
          var ch = letters[j], long = short[ch];
          if (!long) { res.error = "unknown shorthand flag: '" + ch + "' in " + a; return res; }
          if (bool[long]) { put(long, true); continue; }
          var restv = letters.slice(j + 1).replace(/^=/, '');
          if (restv) { put(long, restv); break; }
          if (i + 1 >= args.length) { res.error = "flag needs an argument: '" + ch + "' in " + a; return res; }
          put(long, args[++i]);
          break;
        }
        continue;
      }
      res.pos.push(a);
    }
    return res;
  };
  function set(list) { var o = {}; (list || []).forEach(function (k) { o[k] = true; }); return o; }

  P.levenshtein = function (a, b) {
    var m = [], i, j;
    for (i = 0; i <= a.length; i++) m[i] = [i];
    for (j = 0; j <= b.length; j++) m[0][j] = j;
    for (i = 1; i <= a.length; i++) {
      for (j = 1; j <= b.length; j++) {
        m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
    }
    return m[a.length][b.length];
  };
  P.suggest = function (word, options) {
    return options.filter(function (o) { return P.levenshtein(word, o) <= 2 || (word.length > 2 && o.indexOf(word) === 0); });
  };

  /* ---------- kubeconfig / reachability ---------- */

  P.kubeContext = function (world) {
    var kc = (world && world.kubeconfig) || {};
    var name = kc['current-context'];
    var ctx = (kc.contexts || []).filter(function (c) { return c.name === name; })[0];
    if (!ctx) return null;
    var cl = (kc.clusters || []).filter(function (c) { return c.name === (ctx.context || {}).cluster; })[0];
    return { name: name, namespace: (ctx.context || {}).namespace || 'default', server: cl && cl.cluster ? cl.cluster.server : null };
  };
  P.namespace = function (world) { var c = P.kubeContext(world); return c ? c.namespace : 'default'; };
  /* null when the API server is reachable, else the Go dial error text. */
  P.unreachable = function (world) {
    var c = P.kubeContext(world);
    if (!c || !c.server) return 'Get "http://localhost:8080/version": dial tcp 127.0.0.1:8080: connect: connection refused';
    var hostport = c.server.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (world.cluster && world.cluster.started !== false && hostport === String(world.cluster.server || '').replace(/^https?:\/\//, '')) return null;
    return 'Get "' + c.server + '/version": dial tcp ' + hostport + ': connect: connection refused';
  };

  /* ---------- HTTP helpers for image servers ---------- */

  P.parseUrl = function (path) {
    var q = {}, s = String(path || '/');
    var i = s.indexOf('?');
    var p = i >= 0 ? s.slice(0, i) : s;
    if (i >= 0) {
      s.slice(i + 1).split('&').forEach(function (kv) {
        if (!kv) return;
        var e = kv.indexOf('='), k = decodeURIComponent((e >= 0 ? kv.slice(0, e) : kv).replace(/\+/g, ' '));
        var v = e >= 0 ? decodeURIComponent(kv.slice(e + 1).replace(/\+/g, ' ')) : '';
        if (q[k] === undefined) q[k] = v; else q[k] = [].concat(q[k], v);
      });
    }
    return { path: p.replace(/#.*$/, '') || '/', query: q };
  };
  P.formBody = function (body) { return P.parseUrl('/?' + String(body || '')).query; };
  P.json = function (status, obj, indent, headers) {
    return { status: status, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: JSON.stringify(obj, null, indent || 0) + (indent ? '\n' : '') };
  };
  P.text = function (status, body, headers) {
    return { status: status, headers: Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, headers || {}), body: body };
  };
  P.header = function (req, name) {
    var h = (req && req.headers) || {}, lower = name.toLowerCase();
    for (var k in h) if (k.toLowerCase() === lower) return h[k];
    return undefined;
  };
  P.basicAuth = function (req) {
    var h = P.header(req, 'Authorization');
    var m = /^Basic\s+(\S+)/i.exec(h || '');
    if (!m) return null;
    var dec = U().b64decode(m[1]), i = dec.indexOf(':');
    return i < 0 ? null : { user: dec.slice(0, i), password: dec.slice(i + 1) };
  };

  /* Register an image whose container runs one of our servers. spec(argv, rt) -> makeServer spec | null */
  P.serverImage = function (repo, def, specFor) {
    var d = Object.assign({ user: { uid: 65532, gid: 65532, name: 'nonroot' }, shells: [], tools: [], behavior: 'server', memoryMi: 30 }, def);
    d.program = function (argv, rt) {
      var spec = specFor(argv, rt);
      if (!spec) return null;
      return KS.images.makeServer(Object.assign({ readyAfterMs: 50, memoryMi: d.memoryMi, processes: [{ pid: 1, user: d.user.name, command: argv.join(' ') }] }, spec));
    };
    return KS.images.register(repo, d);
  };
  P.addTags = function (repo, tags) {
    var def = KS.images && KS.images.get(repo);
    if (!def) return;
    if (def.tags) tags.forEach(function (t) { if (def.tags.indexOf(t) < 0) def.tags.push(t); });
    if (typeof def.tagInfo === 'function') {
      var orig = def.tagInfo;
      def.tagInfo = function (tag) { return orig(tag) || (tags.indexOf(tag) >= 0 ? { version: tag.replace(/^v/, ''), variant: '' } : null); };
    }
  };

  P.digest = function (seed, n) { return U().hexDigest(String(seed), n || 64); };
  P.yaml = function (obj) { return KS.yaml.stringify(obj); };
  P.labels = function (extra) { return Object.assign({}, extra || {}); };

  /* =====================================================================
   * minikube profile state
   * ===================================================================== */

  function nodeName(i) { return i === 0 ? 'minikube' : 'minikube-m' + p2(i + 1); }
  function nodeIP(i) { return NODE_IP_BASE + (i + 2); }

  function profileOf(ctx) {
    var st = P.state(ctx.cluster);
    if (!st.minikube) {
      var c = ctx.cluster, kc = ctx.world.kubeconfig || {};
      var hasCtx = (kc.contexts || []).some(function (x) { return x.name === 'minikube'; });
      var nodes = c.started !== false ? P.all(c, 'Node', null).length : 0;
      var opts = c.options || {};
      st.minikube = {
        status: c.started !== false ? 'Running' : (hasCtx ? 'Stopped' : 'none'),
        nodes: nodes || (typeof opts.nodes === 'number' ? opts.nodes : Array.isArray(opts.nodes) ? opts.nodes.length : 1),
        cpus: parseInt(opts.cpus, 10) || 4, memory: parseMemory(opts.memory || '3900Mi') || 3900, cni: opts.cni || (opts.runtime === 'docker' ? 'bridge' : 'kindnet'), runtime: opts.runtime || 'containerd', driver: 'docker', k8s: opts.kubernetesVersion || K8S,
        startedAt: c.now() - (opts.bootAgeMs === undefined ? 6 * 60e3 : opts.bootAgeMs),
        addons: {}, config: {}, everStarted: c.started !== false || hasCtx,
      };
    }
    return st.minikube;
  }

  var NOT_FOUND = ['🤷  Profile "minikube" not found. Run "minikube profile list" to view all profiles.', '👉  To start a cluster, run: "minikube start"'];
  var STOPPED_HOST = ['🤷  The control-plane node minikube host is not running: state=Stopped', '👉  To start a cluster, run: "minikube start"'];

  function requireRunning(ctx, prof) {
    if (prof.status === 'none') { ctx.out(NOT_FOUND.join('\n')); return 85; }
    if (prof.status !== 'Running') { ctx.out(STOPPED_HOST.join('\n')); return 83; }
    return 0;
  }

  function exitWith(ctx, code, reason, message, extra) {
    ctx.err('');
    ctx.err('❌  Exiting due to ' + reason + ': ' + message);
    (extra || []).forEach(function (l) { ctx.err(l); });
    ctx.err('');
    return code;
  }

  /* ---------- start ---------- */

  function parseMemory(v) {
    var s = String(v).trim().toLowerCase();
    if (s === 'max' || s === 'no-limit') return 15872;
    var m = /^(\d+(?:\.\d+)?)\s*(b|k|ki|kb|kib|m|mi|mb|mib|g|gi|gb|gib)?$/.exec(s);
    if (!m) return NaN;
    var n = parseFloat(m[1]), u = m[2] || 'mb';
    if (/^g/.test(u)) return Math.round(n * 1024);
    if (/^k/.test(u)) return Math.round(n / 1024);
    if (u === 'b') return Math.round(n / 1048576);
    return Math.round(n);
  }

  var DRIVER_ERRORS = {
    virtualbox: ['PROVIDER_VIRTUALBOX_NOT_FOUND', "The 'virtualbox' provider was not found: unable to find VBoxManage in $PATH", 'Install VirtualBox', 'https://minikube.sigs.k8s.io/docs/reference/drivers/virtualbox/'],
    kvm2: ['PROVIDER_KVM2_NOT_FOUND', "The 'kvm2' provider was not found: exec: \"virsh\": executable file not found in $PATH", 'Install libvirt', 'https://minikube.sigs.k8s.io/docs/reference/drivers/kvm2/'],
    podman: ['PROVIDER_PODMAN_NOT_FOUND', "The 'podman' provider was not found: exec: \"podman\": executable file not found in $PATH", 'Install Podman', 'https://minikube.sigs.k8s.io/docs/drivers/podman/'],
    qemu2: ['PROVIDER_QEMU2_NOT_FOUND', "The 'qemu2' provider was not found: exec: \"qemu-system-x86_64\": executable file not found in $PATH", 'Install qemu-system', 'https://minikube.sigs.k8s.io/docs/reference/drivers/qemu/'],
    hyperkit: ['DRV_UNSUPPORTED_OS', 'The driver \'hyperkit\' is not supported on linux/amd64', null, null],
    none: ['GUEST_MISSING_CONNTRACK', 'Sorry, Kubernetes ' + K8S + ' requires conntrack to be installed in root\'s path', null, null],
  };

  var START_FLAGS = {
    bool: ['force', 'wait-timeout', 'delete-on-failure', 'install-addons', 'dry-run', 'keep-context', 'embed-certs', 'interactive', 'help'],
    value: ['driver', 'vm-driver', 'cpus', 'memory', 'nodes', 'cni', 'network-plugin', 'kubernetes-version', 'disk-size', 'container-runtime',
      'profile', 'addons', 'wait', 'apiserver-ips', 'extra-config', 'ports', 'base-image', 'image-repository', 'feature-gates', 'listen-address', 'mount-string', 'insecure-registry', 'static-ip', 'subnet', 'network', 'output'],
    multi: [],
    short: { n: 'nodes', p: 'profile', h: 'help', o: 'output' },
  };

  function cniLabel(cni, nodes) {
    if (cni === 'calico') return 'Calico';
    if (cni === 'cilium') return 'Cilium';
    if (cni === 'flannel') return 'Flannel';
    if (cni === 'kindnet' || (nodes > 1 && cni === 'auto')) return 'CNI';
    if (cni === 'bridge') return 'bridge CNI';
    return 'CNI';
  }

  // "Preparing Kubernetes <v> on <runtime> <version> ..." (pkg/minikube/node/start.go; style.Containerd is 📦, style.Docker 🐳).
  function prepLine(version, runtime) {
    return runtime === 'docker' ? '🐳  Preparing Kubernetes ' + version + ' on Docker ' + DOCKER + ' ...' : '📦  Preparing Kubernetes ' + version + ' on containerd ' + V.containerd + ' ...';
  }

  async function step(ctx, line, ms) {
    ctx.out(line);
    if (ms) return ctx.sleep(ms);
    return true;
  }

  async function cmdStart(ctx, args) {
    var f = P.parseFlags(args, START_FLAGS);
    if (f.error) return cobraError(ctx, f.error, 'start');
    var o = f.opts;
    var prof = profileOf(ctx);
    var cfg = prof.config;
    var driver = String(o.driver || o['vm-driver'] || cfg.driver || 'docker');
    var cpus = o.cpus !== undefined ? (o.cpus === 'max' ? 8 : parseInt(o.cpus, 10)) : (cfg.cpus ? parseInt(cfg.cpus, 10) : null);
    var memory = o.memory !== undefined ? parseMemory(o.memory) : (cfg.memory ? parseMemory(cfg.memory) : null);
    var nodes = o.nodes !== undefined ? parseInt(o.nodes, 10) : null;
    var cni = o.cni || o['network-plugin'] || null;
    var version = String(o['kubernetes-version'] || cfg['kubernetes-version'] || 'stable');
    var explicitVersion = !(version === 'stable' || version === 'latest');
    if (version === 'stable' || version === 'latest') version = K8S;
    if (version[0] !== 'v') version = 'v' + version;
    var runtime = o['container-runtime'] !== undefined ? String(o['container-runtime']) : (cfg['container-runtime'] || prof.runtime || 'containerd');
    if (['docker', 'cri-o', 'containerd', 'crio'].indexOf(runtime) < 0) {
      return exitWith(ctx, 56, 'MK_USAGE', 'Invalid Container Runtime: ' + runtime + '. Valid runtimes are: [docker cri-o containerd]');
    }
    if (runtime === 'crio' || runtime === 'cri-o') return exitWith(ctx, 56, 'MK_USAGE', 'the cri-o runtime is not installed on this lab machine; use --container-runtime=containerd or --container-runtime=docker');
    if (o.profile && o.profile !== 'minikube') {
      return exitWith(ctx, 56, 'MK_USAGE', 'this lab machine only has room for one cluster; use the default profile "minikube"');
    }

    ctx.out('😄  minikube ' + MINIKUBE + ' on Ubuntu 24.04');
    if (DRIVER_ERRORS[driver]) {
      ctx.out('✨  Using the ' + driver + ' driver based on user configuration');
      var de = DRIVER_ERRORS[driver];
      ctx.err('');
      ctx.err('❌  Exiting due to ' + de[0] + ': ' + de[1]);
      if (de[2]) ctx.err('💡  Suggestion: ' + de[2]);
      if (de[3]) ctx.err('📘  Documentation: ' + de[3]);
      ctx.err('');
      return 52;
    }
    if (driver !== 'docker') return exitWith(ctx, 52, 'DRV_UNSUPPORTED_OS', "The driver '" + driver + "' is not supported on linux/amd64");
    var vm = /^v(\d+)\.(\d+)/.exec(version);
    if (!vm) return exitWith(ctx, 14, 'K8S_INVALID_VERSION', 'Invalid Kubernetes version: ' + version.slice(1));
    if (+vm[1] === 1 && +vm[2] < 20) return exitWith(ctx, 14, 'K8S_OLD_UNSUPPORTED', 'Kubernetes ' + version + ' is not supported by this release of minikube');

    if (prof.status !== 'none') {
      if (o['container-runtime'] !== undefined && runtime !== (prof.runtime || 'containerd')) {
        ctx.out('✨  Using the docker driver based on existing profile');
        return exitWith(ctx, 78, 'GUEST_PROVISION', 'Failed to start container runtime: cannot change the container runtime of an existing cluster from ' + (prof.runtime || 'containerd') + ' to ' + runtime, ['💡  Suggestion: Delete the existing cluster first: \'minikube delete\'']);
      }
      return restart(ctx, prof, { cpus: cpus, memory: memory, nodes: nodes, cni: cni, addons: o.addons });
    }

    cpus = cpus === null ? 2 : cpus;
    memory = memory === null ? 3900 : memory;
    nodes = nodes === null ? 1 : nodes;
    if (!(cpus >= 2)) return exitWith(ctx, 29, 'RSRC_INSUFFICIENT_CORES', 'Requested cpu count ' + cpus + ' is less than the minimum allowed of 2');
    if (!(memory >= 1800)) return exitWith(ctx, 23, 'RSRC_INSUFFICIENT_REQ_MEMORY', 'Requested memory allocation ' + memory + 'MiB is less than the usable minimum of 1800MB');
    if (memory > 15872) return exitWith(ctx, 26, 'RSRC_OVER_ALLOC_MEM', 'Requested memory allocation ' + memory + 'MB is more than your system limit 15872MB.', ['💡  Suggestion: Start minikube with less memory allocated: \'minikube start --memory=3900mb\'']);
    if (!(nodes >= 1)) return exitWith(ctx, 56, 'MK_USAGE', 'Invalid number of nodes: ' + o.nodes);
    var cniName = cni || ((nodes > 1 || runtime !== 'docker') ? 'kindnet' : 'bridge');
    if (cniName === 'auto') cniName = (nodes > 1 || runtime !== 'docker') ? 'kindnet' : 'bridge';
    if (['bridge', 'calico', 'cilium', 'flannel', 'kindnet', 'auto', 'false'].indexOf(cniName) < 0) {
      return exitWith(ctx, 56, 'MK_USAGE', 'Invalid CNI "' + cniName + '". Valid options: auto, bridge, calico, cilium, flannel, kindnet, or path to a CNI manifest');
    }
    var clusterCni = cniName === 'calico' || cniName === 'cilium' ? cniName : (cniName === 'kindnet' ? 'kindnet' : (cniName === 'false' ? 'none' : 'bridge'));

    ctx.out(o.driver || o['vm-driver'] ? '✨  Using the docker driver based on user configuration' : '✨  Automatically selected the docker driver. Other choices: none, ssh');
    // minikube v1.39.0's own newest supported version is v1.37.0 (pkg/minikube/constants); anything above it is looked up on GitHub (cmd/minikube/cmd/start.go).
    var newest = [1, 37, 0], vp = /^v(\d+)\.(\d+)\.(\d+)/.exec(version);
    if (vp && explicitVersion && (+vp[1] > newest[0] || (+vp[1] === newest[0] && (+vp[2] > newest[1] || (+vp[2] === newest[1] && +vp[3] > newest[2]))))) {
      ctx.out('❗  Specified Kubernetes version ' + version.slice(1) + ' is newer than the newest supported version: v1.37.0. Use `minikube config defaults kubernetes-version` for details.');
      ctx.out('❗  Specified Kubernetes version ' + version.slice(1) + ' not found in Kubernetes version list');
      ctx.out('🔎  Searching the internet for Kubernetes version...');
      ctx.out('✅  Kubernetes version ' + version.slice(1) + ' found in GitHub version list');
    }
    await step(ctx, '📌  Using Docker driver with root privileges', 200);
    await step(ctx, '👍  Starting "minikube" primary control-plane node in "minikube" cluster', 150);
    await step(ctx, '🚜  Pulling base image ' + KICBASE + ' ...', 700);
    var cached = ctx.fs.exists(HOME + '/.minikube/cache/preloaded-tarball');
    if (!cached) {
      await step(ctx, '💾  Downloading Kubernetes ' + version + ' preload ...', 300);
      await step(ctx, '    > preloaded-images-k8s-v18-v1...:  395.31 MiB / 395.31 MiB  100.00% 41.27 M', 600);
      await step(ctx, '    > gcr.io/k8s-minikube/kicbase...:  517.18 MiB / 517.18 MiB  100.00% 38.90 M', 500);
      ctx.fs.mkdir(HOME + '/.minikube/cache/preloaded-tarball', { parents: true });
    }
    await step(ctx, '🔥  Creating docker container (CPUs=' + cpus + ', Memory=' + memory + 'MB) ...', 1200);
    await step(ctx, prepLine(version, runtime), 400);
    await step(ctx, '    ▪ Generating certificates and keys ...', 400);
    await step(ctx, '    ▪ Booting up control plane ...', 900);
    await step(ctx, '    ▪ Configuring RBAC rules ...', 300);
    if (cniName !== 'false') await step(ctx, '🔗  Configuring ' + cniLabel(cniName, nodes) + ' (Container Networking Interface) ...', 400);

    var addons = String(o.addons || '').split(',').filter(Boolean);
    var opts = { nodes: nodes, cpus: cpus, memory: memory + 'Mi', cni: clusterCni, addons: [], bootAgeMs: 45000, started: true, kubernetesVersion: version, driver: 'docker', runtime: runtime };
    var c = ctx.cluster;
    if (typeof c.reset === 'function') c.reset(opts);
    if (typeof c.start === 'function') c.start(opts);
    P.rehook(c);
    Object.assign(prof, { status: 'Running', nodes: nodes, cpus: cpus, memory: memory, cni: cniName, runtime: runtime, k8s: version, startedAt: c.now() - 45000, addons: {}, everStarted: true });
    KS.session.setMinikubeContext(ctx.world, true);

    for (var n = 1; n < nodes; n++) {
      await step(ctx, '', 0);
      await step(ctx, '👍  Starting "' + nodeName(n) + '" worker node in "minikube" cluster', 150);
      await step(ctx, '🚜  Pulling base image ' + KICBASE + ' ...', 300);
      await step(ctx, '🔥  Creating docker container (CPUs=' + cpus + ', Memory=' + memory + 'MB) ...', 900);
      await step(ctx, '🌐  Found network options:', 0);
      await step(ctx, '    ▪ NO_PROXY=' + nodeIP(0), 100);
      await step(ctx, prepLine(version, runtime), 300);
      await step(ctx, '    ▪ env NO_PROXY=' + nodeIP(0), 300);
      await step(ctx, '🔎  Verifying Kubernetes components...', 500);
    }
    if (nodes === 1) await step(ctx, '🔎  Verifying Kubernetes components...', 400);
    await step(ctx, '    ▪ Using image gcr.io/k8s-minikube/storage-provisioner:v5', 800);
    var enabled = await enableAddons(ctx, addons, true);
    await step(ctx, '🌟  Enabled addons: ' + enabled.join(', '), 200);
    ctx.out('🏄  Done! kubectl is now configured to use "minikube" cluster and "default" namespace by default');
    return 0;
  }

  async function restart(ctx, prof, want) {
    var c = ctx.cluster;
    ctx.out('✨  Using the docker driver based on existing profile');
    if (want.memory !== null && want.memory !== prof.memory) ctx.out('❗  You cannot change the memory size for an existing minikube cluster. Please first delete the cluster.');
    if (want.cpus !== null && want.cpus !== prof.cpus) ctx.out('❗  You cannot change the CPUs for an existing minikube cluster. Please first delete the cluster.');
    if (want.nodes !== null && want.nodes !== prof.nodes) ctx.out("❗  You cannot change the number of nodes for an existing minikube cluster. Please use 'minikube node add' to add nodes to an existing cluster.");
    await step(ctx, '👍  Starting "minikube" primary control-plane node in "minikube" cluster', 150);
    await step(ctx, '🚜  Pulling base image ' + KICBASE + ' ...', 400);
    var wasRunning = prof.status === 'Running';
    if (wasRunning) await step(ctx, '🏃  Updating the running docker "minikube" container ...', 600);
    else await step(ctx, '🔄  Restarting existing docker container for "minikube" ...', 1200);
    await step(ctx, prepLine(prof.k8s, prof.runtime), 700);
    var applyCalico = false;
    if (want.cni && want.cni !== prof.cni && (want.cni === 'calico' || want.cni === 'cilium')) {
      await step(ctx, '🔗  Configuring ' + cniLabel(want.cni, prof.nodes) + ' (Container Networking Interface) ...', 500);
      prof.cni = want.cni;
      if (c.options) c.options.cni = want.cni;
      applyCalico = want.cni === 'calico';
    } else if (!wasRunning) {
      await step(ctx, '🔗  Configuring ' + cniLabel(prof.cni, prof.nodes) + ' (Container Networking Interface) ...', 300);
    }
    if (!wasRunning && typeof c.start === 'function') c.start();
    if (applyCalico && typeof c.enableAddon === 'function') c.enableAddon('calico');   // applies Calico's manifest
    P.rehook(c);
    prof.status = 'Running';
    KS.session.setMinikubeContext(ctx.world, true);
    for (var n = 1; n < prof.nodes; n++) {
      await step(ctx, '👍  Starting "' + nodeName(n) + '" worker node in "minikube" cluster', 150);
      await step(ctx, wasRunning ? '🏃  Updating the running docker "' + nodeName(n) + '" container ...' : '🔄  Restarting existing docker container for "' + nodeName(n) + '" ...', 600);
      await step(ctx, prepLine(prof.k8s, prof.runtime), 300);
    }
    await step(ctx, '🔎  Verifying Kubernetes components...', 500);
    await step(ctx, '    ▪ Using image gcr.io/k8s-minikube/storage-provisioner:v5', 600);
    var extra = String(want.addons || '').split(',').filter(Boolean);
    var enabled = await enableAddons(ctx, extra, true);
    await step(ctx, '🌟  Enabled addons: ' + enabled.join(', '), 200);
    ctx.out('🏄  Done! kubectl is now configured to use "minikube" cluster and "default" namespace by default');
    return 0;
  }

  /* Enable extra addons during start; returns the "Enabled addons" list in minikube's order. */
  async function enableAddons(ctx, names, quiet) {
    var c = ctx.cluster;
    for (var i = 0; i < names.length; i++) {
      var a = ADDONS[names[i]];
      if (!a) continue;
      if (!quiet) ctx.out('    ▪ Using image ' + (a.images || [])[0]);
      installAddon(c, names[i]);
    }
    var on = addonNames().filter(function (n) { return addonEnabled(c, n); });
    var first = on.filter(function (n) { return n === 'storage-provisioner'; });
    var last = on.filter(function (n) { return n === 'default-storageclass'; });
    var mid = on.filter(function (n) { return n !== 'storage-provisioner' && n !== 'default-storageclass'; });
    return first.concat(mid, last);
  }

  /* ---------- stop / delete / status ---------- */

  async function cmdStop(ctx, args) {
    var f = P.parseFlags(args, { bool: ['all', 'keep-context-active', 'cancel-scheduled'], value: ['profile', 'schedule', 'output'], short: { p: 'profile', o: 'output' } });
    if (f.error) return cobraError(ctx, f.error, 'stop');
    var prof = profileOf(ctx);
    if (prof.status === 'none') { ctx.out(NOT_FOUND.join('\n')); return 85; }
    var stopped = 0;
    for (var i = prof.nodes - 1; i >= 0; i--) {
      await step(ctx, '✋  Stopping node "' + nodeName(i) + '"  ...', 500);
      if (prof.status === 'Running') await step(ctx, '🛑  Powering off "' + nodeName(i) + '" via SSH ...', 900);
      stopped++;
    }
    var st = P.state(ctx.cluster);
    if (st.tunnelProc) st.tunnelProc.stop();
    if (prof.status === 'Running' && typeof ctx.cluster.stop === 'function') ctx.cluster.stop();
    prof.status = 'Stopped';
    ctx.out('🛑  ' + stopped + ' node' + (stopped === 1 ? '' : 's') + ' stopped.');
    return 0;
  }

  async function cmdDelete(ctx, args) {
    var f = P.parseFlags(args, { bool: ['all', 'purge'], value: ['profile', 'output'], short: { p: 'profile', o: 'output' } });
    if (f.error) return cobraError(ctx, f.error, 'delete');
    var prof = profileOf(ctx);
    var c = ctx.cluster;
    if (prof.status === 'none') {
      if (f.opts.all) ctx.out('🔥  Successfully deleted all profiles');
      else {
        ctx.out('🙄  "minikube" profile does not exist, trying anyways.');
        ctx.out('💀  Removed all traces of the "minikube" cluster.');
      }
    } else {
      await step(ctx, '🔥  Deleting "minikube" in docker ...', 600);
      for (var i = 0; i < prof.nodes; i++) await step(ctx, '🔥  Deleting container "' + nodeName(i) + '" ...', 500);
      for (var j = 0; j < prof.nodes; j++) await step(ctx, '🔥  Removing ' + HOME + '/.minikube/machines/' + nodeName(j) + ' ...', 200);
      var st = P.state(c);
      if (st.tunnelProc) st.tunnelProc.stop();
      if (typeof c.reset === 'function') c.reset({ started: false });
      P.resetState(c, ['minikube']);
      P.rehook(c);
      ctx.out('💀  Removed all traces of the "minikube" cluster.');
      if (f.opts.all) ctx.out('🔥  Successfully deleted all profiles');
    }
    if (f.opts.purge) {
      ctx.fs.remove(HOME + '/.minikube', { recursive: true });
      ctx.out('💀  Successfully purged minikube directory located at - [' + HOME + '/.minikube]');
    }
    Object.assign(prof, { status: 'none', addons: {} });
    KS.session.setMinikubeContext(ctx.world, false);
    return 0;
  }

  function kubeconfigState(ctx) {
    var kc = ctx.world.kubeconfig || {};
    var cl = (kc.clusters || []).filter(function (x) { return x.name === 'minikube'; })[0];
    if (!cl) return 'Misconfigured';
    return cl.cluster && cl.cluster.server === (ctx.cluster.server || 'https://192.168.49.2:8443') ? 'Configured' : 'Misconfigured';
  }

  function cmdStatus(ctx, args) {
    var f = P.parseFlags(args, { bool: [], value: ['output', 'format', 'profile', 'node', 'layout', 'watch'], short: { o: 'output', f: 'format', p: 'profile', n: 'node', w: 'watch' } });
    if (f.error) return cobraError(ctx, f.error, 'status');
    var prof = profileOf(ctx);
    if (prof.status === 'none') { ctx.out(NOT_FOUND.join('\n')); return 85; }
    var running = prof.status === 'Running';
    var kcs = running ? kubeconfigState(ctx) : 'Stopped';
    var rows = [];
    for (var i = 0; i < prof.nodes; i++) {
      if (f.opts.node && f.opts.node !== nodeName(i)) continue;
      var r = { Name: nodeName(i), Host: running ? 'Running' : 'Stopped', Kubelet: running ? 'Running' : 'Stopped' };
      if (i === 0) { r.APIServer = running ? 'Running' : 'Stopped'; r.Kubeconfig = kcs; }
      r.Worker = i > 0;
      rows.push(r);
    }
    if (f.opts.output === 'json') {
      var js = rows.map(function (r) {
        var o = { Name: r.Name, Host: r.Host, Kubelet: r.Kubelet, APIServer: r.APIServer || 'Irrelevant', Kubeconfig: r.Kubeconfig || 'Irrelevant', Worker: r.Worker };
        return o;
      });
      ctx.out(JSON.stringify(js.length === 1 ? js[0] : js));
    } else if (f.opts.format) {
      rows.forEach(function (r) { ctx.out(String(f.opts.format).replace(/\{\{\s*\.(\w+)\s*\}\}/g, function (m, k) { return r[k] === undefined ? '' : r[k]; }).replace(/\\n/g, '\n')); });
    } else {
      rows.forEach(function (r) {
        ctx.out(r.Name);
        ctx.out('type: ' + (r.Worker ? 'Worker' : 'Control Plane'));
        ctx.out('host: ' + r.Host);
        ctx.out('kubelet: ' + r.Kubelet);
        if (!r.Worker) { ctx.out('apiserver: ' + r.APIServer); ctx.out('kubeconfig: ' + r.Kubeconfig); }
        ctx.out('');
      });
      if (running && kcs === 'Misconfigured') ctx.out('\nWARNING: Your kubectl is pointing to stale minikube-vm.\nTo fix the kubectl context, run `minikube update-context`');
    }
    if (!running) return 7;
    return kcs === 'Misconfigured' ? 0 : 0;
  }

  function cmdUpdateContext(ctx) {
    var prof = profileOf(ctx);
    if (prof.status === 'none') { ctx.out(NOT_FOUND.join('\n')); return 85; }
    var kc = ctx.world.kubeconfig || {};
    var was = kubeconfigState(ctx);
    KS.session.setMinikubeContext(ctx.world, true);
    if (was === 'Configured') ctx.out('🎉  "minikube" context has been updated to point to 192.168.49.2:8443');
    else ctx.out('🎉  "minikube" context has been updated to point to 192.168.49.2:8443');
    ctx.out('💗  Current context is "' + (kc['current-context'] || 'minikube') + '"');
    return 0;
  }

  function cmdIP(ctx, args) {
    var f = P.parseFlags(args, { value: ['node', 'profile'], short: { n: 'node', p: 'profile' } });
    if (f.error) return cobraError(ctx, f.error, 'ip');
    var prof = profileOf(ctx);
    var rc = requireRunning(ctx, prof);
    if (rc) return rc;
    var want = f.opts.node || 'minikube';
    for (var i = 0; i < prof.nodes; i++) if (nodeName(i) === want || want === 'm' + p2(i + 1)) { ctx.out(nodeIP(i)); return 0; }
    return exitWith(ctx, 85, 'GUEST_NODE_RETRIEVE', 'retrieving node: Could not find node ' + want);
  }

  function cmdVersion(ctx, args) {
    var f = P.parseFlags(args, { bool: ['short', 'components'], value: ['output'], short: { o: 'output' } });
    if (f.error) return cobraError(ctx, f.error, 'version');
    var commit = MINIKUBE_COMMIT;
    if (f.opts.short) { ctx.out(MINIKUBE); return 0; }
    if (f.opts.output === 'json') { ctx.out(JSON.stringify({ commit: commit, minikubeVersion: MINIKUBE })); return 0; }
    if (f.opts.output === 'yaml') { ctx.out('commit: ' + commit + '\nminikubeVersion: ' + MINIKUBE); return 0; }
    ctx.out('minikube version: ' + MINIKUBE);
    ctx.out('commit: ' + commit);
    return 0;
  }

  function cmdProfile(ctx, args) {
    var sub = args[0];
    var prof = profileOf(ctx);
    if (sub === 'list' || sub === 'ls') {
      var f = P.parseFlags(args.slice(1), { bool: ['light'], value: ['output'], short: { o: 'output', l: 'light' } });
      if (prof.status === 'none') {
        if (f.opts.output === 'json') { ctx.out('{"invalid":[],"valid":[]}'); return 0; }
        ctx.out('');
        ctx.out('🤹  Exiting due to MK_USAGE_NO_PROFILE: No minikube profile was found.');
        ctx.out('💡  Suggestion: ');
        ctx.out('');
        ctx.out('    You can create one using \'minikube start\'.');
        ctx.out('    ');
        return 14;
      }
      var status = prof.status === 'Running' ? 'OK' : 'Stopped';
      var active = P.kubeContext(ctx.world);
      if (f.opts.output === 'json') {
        ctx.out(JSON.stringify({ invalid: [], valid: [{ Name: 'minikube', Status: status, Config: { Name: 'minikube', Driver: 'docker', CPUs: prof.cpus, Memory: prof.memory, KubernetesConfig: { KubernetesVersion: prof.k8s, ClusterName: 'minikube', ContainerRuntime: 'docker', NetworkPlugin: 'cni', CNI: prof.cni === 'bridge' ? '' : prof.cni }, Nodes: nodeEntries(prof) }, Active: true, ActiveKubeContext: !!(active && active.name === 'minikube') }] }));
        return 0;
      }
      P.box([['PROFILE', 'DRIVER', 'RUNTIME', 'IP', 'VERSION', 'STATUS', 'NODES', 'ACTIVE PROFILE', 'ACTIVE KUBECONTEXT'],
        ['minikube', 'docker', 'docker', nodeIP(0), prof.k8s, status, String(prof.nodes), '*', active && active.name === 'minikube' ? '*' : '']]).forEach(function (l) { ctx.out(l); });
      return 0;
    }
    if (!sub) { ctx.out('minikube'); return 0; }
    if (sub === 'minikube') { ctx.out('✅  minikube profile was successfully set to minikube'); return 0; }
    ctx.out('❗  if you want to create a profile you can by this command: minikube start -p ' + sub);
    return 0;
  }
  function nodeEntries(prof) {
    var out = [];
    for (var i = 0; i < prof.nodes; i++) out.push({ Name: i === 0 ? '' : 'm' + p2(i + 1), IP: nodeIP(i), Port: 8443, KubernetesVersion: prof.k8s, ContainerRuntime: 'docker', ControlPlane: i === 0, Worker: true });
    return out;
  }

  function cmdNode(ctx, args) {
    var prof = profileOf(ctx);
    if (args[0] === 'list') {
      if (prof.status === 'none') { ctx.out(NOT_FOUND.join('\n')); return 85; }
      for (var i = 0; i < prof.nodes; i++) ctx.out(nodeName(i) + '\t' + nodeIP(i));
      return 0;
    }
    if (args[0] === 'add' || args[0] === 'delete' || args[0] === 'start' || args[0] === 'stop') {
      return exitWith(ctx, 56, 'MK_USAGE', 'changing the nodes of a running cluster is not available here; run "minikube delete" and then "minikube start --nodes=N"');
    }
    ctx.out('Operations on nodes\n\nAvailable Commands:\n  add           Adds a node to the given cluster.\n  delete        Deletes a node from a cluster.\n  list          List nodes.\n  start         Starts a node.\n  stop          Stops a node in a cluster.\n\nUsage:\n  minikube node [flags] [options]');
    return args.length ? 1 : 0;
  }

  function cmdConfig(ctx, args) {
    var prof = profileOf(ctx), cfg = prof.config;
    var sub = args[0];
    if (sub === 'set' && args.length >= 3) {
      cfg[args[1]] = args[2];
      ctx.out('❗  These changes will take effect upon a minikube delete and then a minikube start');
      return 0;
    }
    if (sub === 'get' && args[1]) {
      if (cfg[args[1]] === undefined) { ctx.err('Error: specified key could not be found in config'); return 1; }
      ctx.out(String(cfg[args[1]]));
      return 0;
    }
    if (sub === 'unset' && args[1]) { delete cfg[args[1]]; return 0; }
    if (sub === 'view') { Object.keys(cfg).sort().forEach(function (k) { ctx.out('- ' + k + ': ' + cfg[k]); }); return 0; }
    ctx.out('config modifies minikube config files using subcommands like "minikube config set driver kvm2"\n\nAvailable Commands:\n  defaults      Lists all valid default values for PROPERTY_NAME\n  get           Gets the value of PROPERTY_NAME from the minikube config file\n  set           Sets an individual value in a minikube config file\n  unset         unsets an individual value in a minikube config file\n  view          Display values currently set in the minikube config file\n\nUsage:\n  minikube config SUBCOMMAND [flags] [options]');
    return sub ? 1 : 0;
  }

  /* ---------- service / tunnel / dashboard ---------- */

  function serviceRows(c, ns) {
    return P.all(c, 'Service', ns).map(function (s) {
      var ports = (s.spec.ports || []).filter(function (p) { return p.nodePort; });
      var target = ports.length ? ports.map(function (p) { return (p.name ? p.name + '/' : '') + p.port; }).join('\n') : 'No node port';
      var urls = ports.map(function (p) { return 'http://' + nodeIP(0) + ':' + p.nodePort; });
      return { ns: s.metadata.namespace, name: s.metadata.name, target: target, urls: urls, svc: s };
    });
  }

  async function cmdService(ctx, args) {
    var f = P.parseFlags(args, { bool: ['url', 'https', 'all'], value: ['namespace', 'format', 'interval', 'wait', 'profile', 'output'], short: { n: 'namespace', p: 'profile', o: 'output' } });
    if (f.error) return cobraError(ctx, f.error, 'service');
    var prof = profileOf(ctx);
    var rc = requireRunning(ctx, prof);
    if (rc) return rc;
    var c = ctx.cluster;
    if (f.pos[0] === 'list') {
      var rows = [['NAMESPACE', 'NAME', 'TARGET PORT', 'URL']];
      serviceRows(c, f.opts.namespace || null).forEach(function (r) { rows.push([r.ns, r.name, r.target, r.urls.join(' ')]); });
      P.box(rows).forEach(function (l) { ctx.out(l); });
      return 0;
    }
    var name = f.pos[0];
    if (!name) {
      ctx.err('❌  Exiting due to MK_USAGE: You must specify service name(s) or --all');
      return 64;
    }
    var ns = f.opts.namespace || 'default';
    var svc = P.find(c, 'Service', ns, name);
    if (!svc) {
      return exitWith(ctx, 115, 'SVC_NOT_FOUND', "Service '" + name + "' was not found in '" + ns + "' namespace.",
        ["You may select another namespace by using 'minikube service " + name + " -n <namespace>'. Or list out all the services using 'minikube service list'"]);
    }
    var scheme = f.opts.https ? 'https' : 'http';
    var ports = (svc.spec.ports || []).filter(function (p) { return p.nodePort; });
    if (!ports.length) {
      ctx.out('😿  service ' + ns + '/' + name + ' has no node port');
      ctx.out('❗  Services [' + ns + '/' + name + '] have type "' + (svc.spec.type || 'ClusterIP') + '" not meant to be exposed, however for local development minikube allows you to access this !');
      var pods = backingPod(c, svc);
      if (!pods) {
        return exitWith(ctx, 89, 'SVC_UNREACHABLE', 'service not available: no running pod for service ' + name + ' found');
      }
      var port = 30000 + (U().hashString(ns + '/' + name) % 20000) + 10000;
      var sp = (svc.spec.ports || [])[0] || { port: 80, targetPort: 80 };
      var target = typeof sp.targetPort === 'number' ? sp.targetPort : sp.port;
      var id = c.network && c.network.addPortForward ? c.network.addPortForward({ localPort: port, namespace: ns, target: pods.metadata.name, remotePort: target }) : null;
      if (!f.opts.url) {
        P.box([['NAMESPACE', 'NAME', 'TARGET PORT', 'URL'], [ns, name, String(sp.port), scheme + '://127.0.0.1:' + port]]).forEach(function (l) { ctx.out(l); });
        ctx.out('🎉  Opening service ' + ns + '/' + name + ' in default browser...');
      } else ctx.out(scheme + '://127.0.0.1:' + port);
      ctx.out('❗  Because you are using a Docker driver on linux, the terminal needs to be open to run it.');
      await ctx.waitForInterrupt();
      if (id !== null && c.network.removePortForward) c.network.removePortForward(id);
      ctx.out('✋  Stopping tunnel for service ' + name + '.');
      return 0;
    }
    var urls = ports.map(function (p) { return scheme + '://' + nodeIP(0) + ':' + p.nodePort; });
    if (f.opts.url) { urls.forEach(function (u) { ctx.out(u); }); return 0; }
    var rows2 = [['NAMESPACE', 'NAME', 'TARGET PORT', 'URL']];
    ports.forEach(function (p, i) { rows2.push([i ? '' : ns, i ? '' : name, (p.name ? p.name + '/' : '') + p.port, urls[i]]); });
    P.box(rows2).forEach(function (l) { ctx.out(l); });
    ctx.out('🎉  Opening service ' + ns + '/' + name + ' in default browser...');
    ctx.out('👉  http://' + nodeIP(0) + ':' + ports[0].nodePort);
    return 0;
  }

  function backingPod(c, svc) {
    var sel = svc.spec.selector;
    if (!sel) return null;
    return P.podRunning(c, svc.metadata.namespace, U().selectorString({ matchLabels: sel }))[0] || null;
  }

  function lbServices(c) {
    return P.all(c, 'Service', null).filter(function (s) { return s.spec && s.spec.type === 'LoadBalancer'; }).map(function (s) { return s.metadata.name; }).sort();
  }

  async function cmdTunnel(ctx, args) {
    var f = P.parseFlags(args, { bool: ['cleanup', 'bind-address'], value: ['profile', 'bind-address'], short: { c: 'cleanup', p: 'profile' } });
    if (f.error) return cobraError(ctx, f.error, 'tunnel');
    var prof = profileOf(ctx);
    var rc = requireRunning(ctx, prof);
    if (rc) return rc;
    var c = ctx.cluster;
    var st = P.state(c);
    if (st.tunnelProc) {
      ctx.err('');
      ctx.err('❌  Exiting due to TUNNEL_ALREADY_RUNNING: Another tunnel process is already running, terminate the existing instance to start a new one');
      ctx.err('');
      return 101;
    }
    var pid = 2000 + (U().hashString(String(c.now())) % 60000);
    var stopped = false;
    st.tunnelProc = { stop: function () { stopped = true; } };
    if (typeof c.setTunnel === 'function') c.setTunnel(true);
    var last = null;
    function status() {
      var svcs = lbServices(c);
      var key = svcs.join(',');
      if (key === last) return;
      last = key;
      ctx.out('Status:\t');
      ctx.out('\tmachine: minikube');
      ctx.out('\tpid: ' + pid);
      ctx.out('\troute: 10.96.0.0/12 -> ' + nodeIP(0));
      ctx.out('\tminikube: Running');
      ctx.out('\tservices: [' + svcs.join(', ') + ']');
      ctx.out('    errors: ');
      ctx.out('\t\tminikube: no errors');
      ctx.out('\t\trouter: no errors');
      ctx.out('\t\tloadbalancer emulator: no errors');
    }
    status();
    var off = typeof c.on === 'function' ? c.on('change', function () { if (!stopped) status(); }) : null;
    var waiter = ctx.waitForInterrupt();
    await Promise.race([waiter, new Promise(function (res) {
      (function poll() { if (stopped) res(); else ctx.sleep(1000).then(function (ok) { if (!ok || stopped) res(); else poll(); }); })();
    })]);
    if (typeof off === 'function') off();
    if (typeof c.setTunnel === 'function') c.setTunnel(false);
    st.tunnelProc = null;
    return 0;
  }

  async function cmdDashboard(ctx, args) {
    var f = P.parseFlags(args, { bool: ['url'], value: ['port', 'profile'], short: { p: 'profile' } });
    if (f.error) return cobraError(ctx, f.error, 'dashboard');
    var prof = profileOf(ctx);
    var rc = requireRunning(ctx, prof);
    if (rc) return rc;
    var c = ctx.cluster;
    if (!addonEnabled(c, 'dashboard')) {
      await step(ctx, '🔌  Enabling dashboard ...', 300);
      ADDONS.dashboard.images.forEach(function (i) { ctx.out('    ▪ Using image ' + i); });
      installAddon(c, 'dashboard');
      ctx.out('');
      ctx.out('💡  Some dashboard features require the metrics-server addon. To enable all features please run:');
      ctx.out('');
      ctx.out('\tminikube addons enable metrics-server');
      ctx.out('');
    }
    await step(ctx, '🤔  Verifying dashboard health ...', 1500);
    await step(ctx, '🚀  Launching proxy ...', 400);
    await step(ctx, '🤔  Verifying proxy health ...', 600);
    var port = parseInt(f.opts.port, 10) || 36000 + (U().hashString(String(c.now())) % 9000);
    var url = 'http://127.0.0.1:' + port + '/api/v1/namespaces/kubernetes-dashboard/services/http:kubernetes-dashboard:/proxy/';
    var pod = P.podRunning(c, 'kubernetes-dashboard', 'k8s-app=kubernetes-dashboard')[0];
    var id = pod && c.network && c.network.addPortForward ? c.network.addPortForward({ localPort: port, namespace: 'kubernetes-dashboard', target: pod.metadata.name, remotePort: 9090 }) : null;
    if (f.opts.url) ctx.out(url);
    else ctx.out('🎉  Opening ' + url + ' in your default browser...');
    await ctx.waitForInterrupt();
    if (id !== null && c.network.removePortForward) c.network.removePortForward(id);
    return 0;
  }

  /* ---------- logs ---------- */

  function cmdLogs(ctx, args) {
    var f = P.parseFlags(args, { bool: ['problems', 'follow', 'audit', 'last-start-only'], value: ['file', 'length', 'node', 'profile'], short: { n: 'length', f: 'follow', p: 'profile' } });
    if (f.error) return cobraError(ctx, f.error, 'logs');
    var prof = profileOf(ctx);
    if (prof.status === 'none') { ctx.out(NOT_FOUND.join('\n')); return 85; }
    var lines = f.opts.problems ? problemLines(ctx) : logLines(ctx, prof, f.opts.audit);
    if (f.opts.file) {
      var err = ctx.fs.write(f.opts.file, lines.join('\n') + '\n');
      if (err) { ctx.err('❌  Exiting due to MK_USAGE: ' + err); return 64; }
      return 0;
    }
    lines.forEach(function (l) { ctx.out(l); });
    return 0;
  }

  function problemLines(ctx) {
    var c = ctx.cluster;
    var bad = P.all(c, 'Pod', null).filter(function (p) { return P.health(c, p).status === 'Degraded'; });
    if (!bad.length) return [];
    var out = ['❗  Problems detected in kubelet:'];
    bad.slice(0, 5).forEach(function (p) {
      var h = P.health(c, p);
      out.push('    ' + P.syslogTime(c.now()) + ' minikube kubelet[1453]: E' + P.klogTime(c.now()) + '    1453 pod_workers.go:1301] "Error syncing pod, skipping" err="' + String(h.message).replace(/"/g, '\\"') + '" pod="' + p.metadata.namespace + '/' + p.metadata.name + '"');
    });
    return out;
  }

  function logLines(ctx, prof, auditOnly) {
    var c = ctx.cluster, t0 = prof.startedAt, now = c.now();
    var audit = (ctx.world.history || []).concat(ctx.world.commandLog || []).map(function (h) { return { input: h.input || h.text || '', at: h.at || now }; })
      .filter(function (h) { return /^minikube\b/.test(h.input.trim()); });
    var rows = [['COMMAND', 'ARGS', 'PROFILE', 'USER', 'VERSION', 'START TIME', 'END TIME']];
    audit.slice(-20).forEach(function (h) {
      var w = h.input.trim().split(/\s+/);
      rows.push([w[1] || '', w.slice(2).join(' '), 'minikube', 'student', MINIKUBE, auditTime(h.at), auditTime(h.at + 1000)]);
    });
    var out = ['', '==> Audit <=='].concat(P.box(rows));
    if (auditOnly) return out;
    out.push('', '', '==> Last Start <==',
      'Log file created at: ' + logStamp(t0),
      'Running on machine: kubelab',
      'Binary: Built with gc ' + V.go + ' for linux/amd64',
      'Log line format: [IWEF]mmdd hh:mm:ss.uuuuuu threadid file:line] msg',
      'I' + P.klogTime(t0) + '  14231 out.go:345] Setting OutFile to fd 1 ...',
      'I' + P.klogTime(t0 + 2) + '  14231 start.go:928] validating driver "docker" against <nil>',
      'I' + P.klogTime(t0 + 900) + '  14231 cache.go:121] Beginning downloading kic base image for docker with docker',
      'I' + P.klogTime(t0 + 3200) + '  14231 start.go:360] acquireMachinesLock for minikube: {Name:mk Clock:{} Delay:500ms Timeout:10m0s Cancel:<nil>}',
      'I' + P.klogTime(t0 + 9100) + '  14231 kubeadm.go:310] [init] Using Kubernetes version: ' + prof.k8s,
      'I' + P.klogTime(t0 + 21000) + '  14231 start.go:255] waiting for startup goroutines ...',
      'I' + P.klogTime(t0 + 21400) + '  14231 start.go:294] kubectl: ' + V.kubectl.replace(/^v/, '') + ', cluster: ' + prof.k8s.replace(/^v/, '') + ' (minor skew: ' + Math.abs(parseInt(V.kubectl.split('.')[1], 10) - parseInt(prof.k8s.split('.')[1], 10)) + ')');
    if (prof.runtime === 'docker') {
      out.push('', '', '==> Docker <==');
      out.push(P.syslogTime(t0 + 1000) + ' minikube systemd[1]: Started Docker Application Container Engine.',
        P.syslogTime(t0 + 1100) + ' minikube cri-dockerd[1215]: time="' + U().isoTime(t0 + 1100) + '" level=info msg="Start cri-dockerd grpc backend"');
    } else {
      out.push('', '', '==> containerd <==');
      out.push(P.syslogTime(t0 + 800) + ' minikube systemd[1]: Started containerd container runtime.',
        P.syslogTime(t0 + 900) + ' minikube containerd[845]: time="' + U().isoTime(t0 + 900) + '" level=info msg="containerd successfully booted in 0.031772s"',
        P.syslogTime(t0 + 1200) + ' minikube containerd[845]: time="' + U().isoTime(t0 + 1200) + '" level=info msg="Start streaming server"');
    }
    out.push('', '', '==> container status <==');
    var crows = [['CONTAINER', 'IMAGE', 'CREATED', 'STATE', 'NAME', 'ATTEMPT', 'POD ID', 'POD', 'NAMESPACE']];
    nodeContainers(c, 'minikube').forEach(function (k) { crows.push([k.id.slice(0, 13), k.imageId.slice(0, 13), P.humanDuration(now - k.created) + ' ago', k.state, k.name, String(k.attempt), k.podId.slice(0, 13), k.pod, k.ns]); });
    U().table(crows, { minWidth: 20, padding: 3 }).forEach(function (l) { out.push(l); });
    ['coredns', 'etcd', 'kube-apiserver', 'kube-controller-manager', 'kube-proxy', 'kube-scheduler', 'storage-provisioner'].forEach(function (comp) {
      out.push('', '', '==> ' + comp + ' [' + P.digest(comp + t0, 12) + '] <==');
      var pod = P.all(c, 'Pod', 'kube-system').filter(function (p) { return p.metadata.name.indexOf(comp) === 0; })[0];
      var ll = pod ? c.logs('kube-system', pod.metadata.name, { tailLines: 6 }) : null;
      ((ll && ll.ok && ll.lines) || []).forEach(function (l) { out.push(typeof l === 'string' ? l : (l.text || '')); });
    });
    out.push('', '', '==> describe nodes <==');
    out.push('Name:               minikube', 'Roles:              control-plane', 'Labels:             kubernetes.io/hostname=minikube', '                    minikube.k8s.io/version=' + MINIKUBE, 'Conditions:', '  Type             Status  Reason                       Message', '  ----             ------  ------                       -------', '  Ready            True    KubeletReady                 kubelet is posting ready status');
    out.push('', '', '==> kubelet <==');
    kubeletJournal(c, 'minikube', prof).slice(-12).forEach(function (l) { out.push(l); });
    return out;
  }
  function auditTime(ms) { var d = new Date(ms); return p2(d.getUTCDate()) + ' ' + MONTHS[d.getUTCMonth()] + ' ' + String(d.getUTCFullYear()).slice(2) + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ' UTC'; }
  function logStamp(ms) { var d = new Date(ms); return d.getUTCFullYear() + '/' + p2(d.getUTCMonth() + 1) + '/' + p2(d.getUTCDate()) + ' ' + hms(d); }

  /* ---------- minikube kubectl ---------- */

  async function cmdKubectl(ctx, args) {
    var rest = args[0] === '--' ? args.slice(1) : args;
    var st = P.state(ctx.cluster);
    if (!st.kubectlDownloaded) {
      st.kubectlDownloaded = true;
      await step(ctx, '    > kubectl.sha256:  64 B / 64 B [-------------------------] 100.00% ? p/s 0s', 200);
      await step(ctx, '    > kubectl:  57.34 MiB / 57.34 MiB [------------] 100.00% 31.27 MiB p/s 2.0s', 800);
    }
    if (ctx.shell && typeof ctx.shell.exec === 'function') return ctx.shell.exec(['kubectl'].concat(rest));
    var r = await KS.kubectl.run(ctx.world, rest, { ctx: ctx, stdin: ctx.stdin });
    if (r.out) ctx.out(r.out);
    if (r.err) ctx.err(r.err);
    return r.code;
  }

  /* ---------- image ---------- */

  function imageListRefs(ctx) {
    var seen = {};
    function add(ref) {
      var r = KS.images.parseRef(ref);
      if (!r.error) seen[r.full + ':' + (r.tag || 'latest')] = 1;
    }
    P.all(ctx.cluster, 'Pod', null).forEach(function (p) {
      (p.spec.containers || []).concat(p.spec.initContainers || []).forEach(function (c) { add(c.image); });
    });
    nodeImageRefs(ctx.cluster, 'minikube').forEach(add);
    add('registry.k8s.io/pause:' + V.pause);
    return Object.keys(seen);
  }

  function imageExit(ctx, id, msg) {
    ctx.err('');
    ctx.err('❌  Exiting due to ' + id + ': ' + msg);
    ctx.err('');
    return 80;
  }

  async function cmdImage(ctx, args) {
    var prof = profileOf(ctx);
    var rc = requireRunning(ctx, prof);
    if (rc) return rc;
    var sub = args[0];
    var rest = args.slice(1);
    if (sub === 'ls' || sub === 'list') {
      var fmt = (rest.filter(function (x) { return /^--format(=|$)/.test(x); })[0] || '').replace(/^--format=?/, '') || rest[rest.indexOf('--format') + 1] || 'short';
      var refs = imageListRefs(ctx).sort().reverse();
      if (fmt === 'json') {
        ctx.out(JSON.stringify(refs.map(function (r) {
          var res = KS.images.resolve(r);
          var pr = KS.images.parseRef(r);
          return { id: P.digest('img:' + r, 64).slice(0, 13), repoDigests: [], repoTags: [r], size: String(res && !res.error ? res.sizeBytes : 50e6) };
        })));
        return 0;
      }
      refs.forEach(function (i) { ctx.out(i); });
      return 0;
    }
    if ((sub === 'load' || sub === 'pull') && rest.filter(function (x) { return x[0] !== '-'; }).length) {
      var names = rest.filter(function (x) { return x[0] !== '-'; });
      for (var i = 0; i < names.length; i++) {
        var r = KS.docker && KS.docker.loadIntoNode ? KS.docker.loadIntoNode(ctx, names[i], 'minikube') : { ok: true };
        if (r.error) {
          if (sub === 'pull') return imageExit(ctx, 'GUEST_IMAGE_PULL', 'Failed to pull image: ' + r.error);
          return imageExit(ctx, 'GUEST_IMAGE_LOAD', 'Failed to load image: save to dir: caching images: caching image "' + HOME + '/.minikube/cache/images/amd64/' + names[i].replace(/:/g, '_') + '": write: unable to calculate manifest: Error: No such image: ' + names[i]);
        }
      }
      return 0;
    }
    if (sub === 'rm' || sub === 'remove') {
      var rtn = ctx.cluster.runtime && ctx.cluster.runtime.nodes && ctx.cluster.runtime.nodes.minikube;
      rest.filter(function (x) { return x[0] !== '-'; }).forEach(function (name) {
        var res = KS.images.resolve(name);
        if (rtn && !res.error) delete rtn.images[res.ref];
      });
      return 0;
    }
    if (sub === 'build') {
      // minikube builds inside the node with BuildKit (buildctl on containerd, docker build on the docker runtime); the image lands in the node, not in the host docker.
      var tags = [], pos = [], extra = [];
      for (var k = 0; k < rest.length; k++) {
        var a = rest[k];
        if (a === '-t' || a === '--tag') tags.push(rest[++k]);
        else if (/^--tag=/.test(a)) tags.push(a.slice(6));
        else if (a === '-f' || a === '--file') { extra.push('-f', rest[++k]); }
        else if (/^--(build-arg|push|cache-from)/.test(a) || a === '--build-opt') { if (a.indexOf('=') < 0 && a !== '--push') k++; }
        else if (a[0] === '-') { /* ignored flag */ }
        else pos.push(a);
      }
      if (!pos.length) return exitWith(ctx, 14, 'MK_USAGE', 'Please provide a path or url to build');
      if (!tags.length) tags.push('');
      var dargs = ['build', '--progress=plain'].concat(extra);
      tags.forEach(function (t) { if (t) dargs.push('-t', t); });
      dargs.push(pos[0]);
      var code = await ctx.shell.exec(['docker'].concat(dargs));
      if (code) return imageExit(ctx, 'GUEST_IMAGE_BUILD', 'Failed to build image: exit status 1');
      tags.filter(Boolean).forEach(function (t) {
        if (KS.docker && KS.docker.loadIntoNode) {
          KS.docker.loadIntoNode(ctx, t, 'minikube');
          if (KS.docker.removeHostTag) KS.docker.removeHostTag(ctx.world, t);
        }
      });
      return 0;
    }
    ctx.out('Manage images\n\nAvailable Commands:\n  build         Build a container image in minikube\n  load          Load an image into minikube\n  ls            List images\n  pull          Pull images\n  rm            Remove one or more images\n\nUsage:\n  minikube image COMMAND [flags] [options]\n\nUse "minikube <command> --help" for more information about a given command.');
    return sub ? 1 : 0;
  }

  /* =====================================================================
   * minikube ssh: node shells
   * ===================================================================== */

  function nodeContainers(c, node) {
    var out = [];
    P.all(c, 'Pod', null).filter(function (p) { return p.spec && p.spec.nodeName === node; }).forEach(function (p) {
      var uid = p.metadata.uid || p.metadata.name;
      var podId = P.digest('pod' + uid, 64);
      var created = U().parseTime(p.status && p.status.startTime) || U().parseTime(p.metadata.creationTimestamp) || c.now();
      out.push({ pause: true, id: P.digest('pause' + uid, 64), imageId: P.digest('img:registry.k8s.io/pause:' + V.pause, 64), image: 'registry.k8s.io/pause:' + V.pause, name: 'POD', pod: p.metadata.name, ns: p.metadata.namespace, podUid: uid, podId: podId, created: created, state: 'Running', attempt: 0, command: '/pause' });
      ((p.status || {}).containerStatuses || []).forEach(function (cs) {
        var st = cs.state || {};
        var running = !!st.running;
        var term = st.terminated || (cs.lastState || {}).terminated;
        if (!running && !term) return;
        var spec = (p.spec.containers || []).filter(function (x) { return x.name === cs.name; })[0] || {};
        out.push({
          id: P.digest('ctr' + uid + cs.name + (cs.restartCount || 0), 64), imageId: P.digest('img:' + cs.image, 64), image: cs.image, name: cs.name,
          pod: p.metadata.name, ns: p.metadata.namespace, podUid: uid, podId: podId,
          created: U().parseTime((st.running || {}).startedAt) || U().parseTime((term || {}).startedAt) || created,
          state: running ? 'Running' : 'Exited', exitCode: term ? term.exitCode : 0, finished: term ? U().parseTime(term.finishedAt) : null,
          attempt: cs.restartCount || 0, command: (spec.command || spec.args || [cs.image.split(':')[0].split('/').pop()]).join(' '),
        });
      });
    });
    return out;
  }

  // Refs of the images present on a node, from the cluster's node runtime (pulled images, not only running containers).
  function nodeImageRefs(c, node) {
    try {
      var view = typeof c.nodeView === 'function' ? c.nodeView(node) : null;
      if (view && view.view) view = view.view;
      return view && view.images ? view.images().map(function (im) { return im.ref; }) : [];
    } catch (e) { return []; }
  }

  var sudoDepth = 0;   // > 0 while a command runs under `sudo` inside minikube ssh
  var DOCKER_DOWN = 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?';

  function nodeCommands(c, node, prof) {
    var stamp = function () { return c.now(); };
    function out(ctx, lines) { lines.forEach(function (l) { ctx.out(l); }); }
    var cmds = {
      sudo: async function (ctx) {
        var a = ctx.args.filter(function (x, i) { return !(i === 0 && /^-[iEnH]+$/.test(x)); });
        if (!a.length) { ctx.err('usage: sudo -h | -K | -k | -V\nusage: sudo [-ABbEHknPS] [-g group] [-u user] [command [arg ...]]'); return 1; }
        sudoDepth++;
        try { return await ctx.shell.exec(a); } finally { sudoDepth--; }
      },
      docker: function (ctx) {
        var a = ctx.args, sub = a[0];
        if (prof.runtime !== 'docker') {
          // containerd runtime: the node has the docker CLI but dockerd is not running (minikube disables it).
          var E = KS.dockerEngine || {};
          if (sub === '--version' || sub === '-v') { ctx.out('Docker version ' + DOCKER + ', build ' + (E.clientCommit || '')); return 0; }
          if (!sub || sub === '--help' || sub === '-h' || sub === 'help') { ctx.out('Usage:  docker [OPTIONS] COMMAND\n\nA self-sufficient runtime for containers\n\nRun \'docker COMMAND --help\' for more information on a command.'); return 0; }
          if (sub === 'version') {
            out(ctx, ['Client: Docker Engine - Community', ' Version:           ' + DOCKER, ' API version:       ' + E.api, ' Go version:        ' + E.go, ' Git commit:        ' + E.clientCommit, ' Built:             ' + E.built, ' OS/Arch:           linux/amd64', ' Context:           default']);
            ctx.err(DOCKER_DOWN);
            return 1;
          }
          if (/^(ps|images|info|run|pull|build|exec|logs|stop|rm|rmi|inspect|start|restart|kill|tag|push|load|save|stats|top|volume|network|system|container|image)$/.test(sub)) { ctx.err(DOCKER_DOWN); return 1; }
          ctx.err('docker: \'' + (sub || '') + '\' is not a docker command.\nSee \'docker --help\'');
          return 1;
        }
        var all = a.indexOf('-a') >= 0 || a.indexOf('--all') >= 0;
        if (sub === 'ps') {
          var rows = [['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'PORTS', 'NAMES']];
          nodeContainers(c, node).filter(function (k) { return all || k.state === 'Running'; }).sort(function (x, y) { return y.created - x.created; }).forEach(function (k) {
            var cmd = '"' + (k.command.length > 19 ? k.command.slice(0, 19) + '…' : k.command) + '"';
            var image = k.pause ? k.image : k.imageId.slice(0, 12);
            var status = k.state === 'Running' ? 'Up ' + P.humanDuration(stamp() - k.created) : 'Exited (' + k.exitCode + ') ' + P.humanDuration(stamp() - (k.finished || k.created)) + ' ago';
            var name = 'k8s_' + k.name + '_' + k.pod + '_' + k.ns + '_' + k.podUid + '_' + k.attempt;
            rows.push([k.id.slice(0, 12), image, cmd, P.humanDuration(stamp() - k.created) + ' ago', status, '', name]);
          });
          out(ctx, U().table(rows, { minWidth: 10, padding: 3 }));
          return 0;
        }
        if (sub === 'images') {
          var seen = {}, irows = [['REPOSITORY', 'TAG', 'IMAGE ID', 'CREATED', 'SIZE']];
          nodeContainers(c, node).forEach(function (k) {
            if (seen[k.image]) return;
            seen[k.image] = 1;
            var r = KS.images.resolve(k.image);
            var repo = k.image.replace(/:[^:/]+$/, ''), tag = /:([^:/]+)$/.exec(k.image);
            irows.push([repo, tag ? tag[1] : 'latest', k.imageId.slice(0, 12), (2 + U().hashString(k.image) % 9) + ' weeks ago', r && !r.error ? Math.round(r.sizeBytes / 1e6) + 'MB' : '50MB']);
          });
          out(ctx, U().table(irows, { minWidth: 10, padding: 3 }));
          return 0;
        }
        if (sub === 'version' || sub === '--version' || sub === '-v') {
          if (sub !== 'version') { ctx.out('Docker version ' + DOCKER + ', build e180ab8'); return 0; }
          out(ctx, ['Client: Docker Engine - Community', ' Version:           ' + DOCKER, ' API version:       ' + KS.dockerEngine.api, ' Go version:        ' + KS.dockerEngine.go, ' OS/Arch:           linux/amd64', '', 'Server: Docker Engine - Community', ' Engine:', '  Version:          ' + DOCKER, '  API version:      ' + KS.dockerEngine.api + ' (minimum version ' + KS.dockerEngine.minApi + ')', '  OS/Arch:          linux/amd64']);
          return 0;
        }
        ctx.err('docker: \'' + (sub || '') + '\' is not a docker command.\nSee \'docker --help\'');
        return 1;
      },
      crictl: function (ctx) {
        var a = ctx.args, sub = a[0];
        var dockerRt = prof.runtime === 'docker';
        var endpoint = dockerRt ? 'unix:///var/run/cri-dockerd.sock' : 'unix:///run/containerd/containerd.sock';
        if (sub === '--version' || sub === '-v') { ctx.out('crictl version v1.35.0'); return 0; }
        if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { ctx.out('NAME:\n   crictl - client for CRI\n\nUSAGE:\n   crictl [global options] command [command options] [arguments...]\n\nVERSION:\n   v1.35.0'); return 0; }
        if (sudoDepth < 1) {
          // /etc/crictl.yaml points at the runtime socket, which only root can open.
          ctx.err('time="' + U().isoTime(stamp()).replace(/\.\d+Z$/, 'Z') + '" level=fatal msg="validate service connection: validate CRI v1 runtime API for endpoint \\"' + endpoint + '\\": rpc error: code = Unavailable desc = connection error: desc = \\"transport: Error while dialing: dial unix ' + endpoint.replace('unix://', '') + ': connect: permission denied\\""');
          return 1;
        }
        var all = a.indexOf('-a') >= 0 || a.indexOf('--all') >= 0;
        var ni = a.indexOf('--name'), nameFilter = ni >= 0 ? a[ni + 1] : null;
        var nsi = a.indexOf('--namespace'), nsFilter = nsi >= 0 ? a[nsi + 1] : null;
        var ks = nodeContainers(c, node);
        if (sub === 'ps') {
          var rows = [['CONTAINER', 'IMAGE', 'CREATED', 'STATE', 'NAME', 'ATTEMPT', 'POD ID', 'POD', 'NAMESPACE']];
          ks.filter(function (k) { return !k.pause && (all || k.state === 'Running') && (!nameFilter || new RegExp(nameFilter).test(k.name)) && (!nsFilter || k.ns === nsFilter); })
            .sort(function (x, y) { return y.created - x.created; })
            .forEach(function (k) { rows.push([k.id.slice(0, 13), k.imageId.slice(0, 13), P.humanDuration(stamp() - k.created) + ' ago', k.state, k.name, String(k.attempt), k.podId.slice(0, 13), k.pod, k.ns]); });
          out(ctx, U().table(rows, { minWidth: 20, padding: 3 }));
          return 0;
        }
        if (sub === 'pods') {
          var prow = [['POD ID', 'CREATED', 'STATE', 'NAME', 'NAMESPACE', 'ATTEMPT', 'RUNTIME']];
          ks.filter(function (k) { return k.pause && (!nameFilter || k.pod.indexOf(nameFilter) >= 0) && (!nsFilter || k.ns === nsFilter); })
            .sort(function (x, y) { return y.created - x.created; })
            .forEach(function (k) { prow.push([k.podId.slice(0, 13), P.humanDuration(stamp() - k.created) + ' ago', 'Ready', k.pod, k.ns, '0', '(default)']); });
          out(ctx, U().table(prow, { minWidth: 20, padding: 3 }));
          return 0;
        }
        if (sub === 'images' || sub === 'image' || sub === 'img') {
          // containerd lists fully qualified names (docker.io/library/nginx), the config digest as IMAGE ID and decimal sizes.
          var seen = {}, irows = [['IMAGE', 'TAG', 'IMAGE ID', 'SIZE']];
          var refs = [V.pause ? 'registry.k8s.io/pause:' + V.pause : null].concat(nodeImageRefs(c, node)).concat(ks.map(function (k) { return k.image; }));
          refs.forEach(function (ref) {
            if (!ref) return;
            var pr = KS.images.parseRef(ref);
            if (pr.error) return;
            var key = pr.full + ':' + (pr.tag || 'latest');
            if (seen[key]) return;
            seen[key] = 1;
            var r = KS.images.resolve(ref);
            var bytes = r && !r.error ? r.sizeBytes : 50e6;
            irows.push([pr.full, pr.tag || '<none>', P.digest('img:' + ref, 64).slice(0, 13), bytes < 1e6 ? Math.round(bytes / 1e3) + 'kB' : (bytes / 1e6).toFixed(1) + 'MB']);
          });
          irows = [irows[0]].concat(irows.slice(1).sort(function (x, y) { return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : (x[1] < y[1] ? -1 : 1); }));
          out(ctx, U().table(irows, { minWidth: 20, padding: 3 }));
          return 0;
        }
        if (sub === 'logs' && a[1]) {
          var k = ks.filter(function (x) { return x.id.indexOf(a[a.length - 1]) === 0; })[0];
          if (!k) { ctx.err('E' + P.klogTime(stamp()) + ' rpc error: code = NotFound desc = an error occurred when try to find container "' + a[a.length - 1] + '": not found'); return 1; }
          var r2 = c.logs(k.ns, k.pod, { container: k.name });
          ((r2 && r2.lines) || []).forEach(function (l) { ctx.out(typeof l === 'string' ? l : l.text); });
          return 0;
        }
        if (sub === 'version') { out(ctx, ['Version:  0.1.0', 'RuntimeName:  ' + (dockerRt ? 'docker' : 'containerd'), 'RuntimeVersion:  ' + (dockerRt ? DOCKER : 'v' + V.containerd), 'RuntimeApiVersion:  v1']); return 0; }
        if (sub === 'info') { ctx.out('{\n  "status": {\n    "conditions": [\n      {\n        "type": "RuntimeReady",\n        "status": true\n      },\n      {\n        "type": "NetworkReady",\n        "status": true\n      }\n    ]\n  }\n}'); return 0; }
        ctx.err('No help topic for \'' + (sub || '') + '\'');
        return 1;
      },
      systemctl: function (ctx) {
        var a = ctx.args.filter(function (x) { return x[0] !== '-'; });
        var sub = a[0], unit = (a[1] || '').replace(/\.service$/, '');
        var units = { kubelet: 'kubelet: The Kubernetes Node Agent', docker: 'Docker Application Container Engine', containerd: 'containerd container runtime', 'cri-docker': 'CRI Interface for Docker Application Container Engine' };
        if (sub === 'is-active') { ctx.out(units[unit] ? (prof.status === 'Running' ? 'active' : 'inactive') : 'inactive'); return units[unit] ? 0 : 3; }
        if (sub === 'is-enabled') { ctx.out(unit === 'kubelet' ? 'disabled' : 'enabled'); return 0; }
        if (sub === 'status') {
          if (!units[unit]) { ctx.err('Unit ' + unit + '.service could not be found.'); return 4; }
          var since = prof.startedAt, now = stamp();
          var ago = Math.max(1, Math.floor((now - since) / 60000));
          var pid = unit === 'kubelet' ? 1453 : unit === 'docker' ? 1012 : unit === 'containerd' ? 845 : 1215;
          var lines = ['● ' + unit + '.service - ' + units[unit],
            '     Loaded: loaded (/lib/systemd/system/' + unit + '.service; ' + (unit === 'kubelet' ? 'disabled' : 'enabled') + '; vendor preset: enabled)'];
          if (unit === 'kubelet') lines.push('    Drop-In: /etc/systemd/system/kubelet.service.d', '             └─10-kubeadm.conf');
          lines.push('     Active: active (running) since ' + DAYS[new Date(since).getUTCDay()] + ' ' + U().isoTime(since).replace('T', ' ').replace('Z', '') + ' UTC; ' + (ago < 60 ? ago + 'min' : Math.floor(ago / 60) + 'h ' + (ago % 60) + 'min') + ' ago');
          if (unit === 'kubelet') lines.push('       Docs: http://kubernetes.io/docs/');
          lines.push('   Main PID: ' + pid + ' (' + (unit === 'cri-docker' ? 'cri-dockerd' : unit === 'docker' ? 'dockerd' : unit) + ')', '      Tasks: ' + (unit === 'kubelet' ? 15 : 21) + ' (limit: 18936)', '     Memory: ' + (unit === 'kubelet' ? '41.3M' : '87.9M'), '        CPU: ' + (unit === 'kubelet' ? (8 + ago * 0.7).toFixed(3) : (3 + ago * 0.2).toFixed(3)) + 's', '     CGroup: /docker/' + P.digest('kic' + since, 64) + '/system.slice/' + unit + '.service');
          if (unit === 'kubelet') lines.push('             └─1453 /var/lib/minikube/binaries/' + prof.k8s + '/kubelet --bootstrap-kubeconfig=/etc/kubernetes/bootstrap-kubelet.conf --config=/var/lib/kubelet/config.yaml --hostname-override=' + node + ' --kubeconfig=/etc/kubernetes/kubelet.conf --node-ip=' + nodeIPOf(node));
          lines.push('');
          if (unit === 'kubelet') kubeletJournal(c, node, prof).slice(-10).forEach(function (l) { lines.push(l); });
          out(ctx, lines);
          return 0;
        }
        if (sub === 'restart' || sub === 'start' || sub === 'stop' || sub === 'daemon-reload' || sub === 'enable') return 0;
        if (sub === 'list-units') {
          out(ctx, ['  UNIT                         LOAD   ACTIVE SUB     DESCRIPTION', '  containerd.service           loaded active running containerd container runtime', '  cri-docker.service           loaded active running CRI Interface for Docker Application Container Engine', '  docker.service               loaded active running Docker Application Container Engine', '  kubelet.service              loaded active running kubelet: The Kubernetes Node Agent', '  ssh.service                  loaded active running OpenBSD Secure Shell server']);
          return 0;
        }
        ctx.err('Unknown command verb ' + (sub || '') + '.');
        return 1;
      },
      journalctl: function (ctx) {
        var a = ctx.args;
        var ui = a.indexOf('-u'), unit = ui >= 0 ? (a[ui + 1] || '').replace(/\.service$/, '') : null;
        var ni = a.indexOf('-n'), n = ni >= 0 ? parseInt(a[ni + 1], 10) : null;
        var lines = unit === 'kubelet' || !unit ? kubeletJournal(c, node, prof) : [P.syslogTime(prof.startedAt) + ' ' + node + ' systemd[1]: Started ' + unit + '.service.'];
        if (n) lines = lines.slice(-n);
        out(ctx, lines);
        return 0;
      },
      ps: function (ctx) {
        var rows = nodeProcesses(c, node, prof);
        var wide = ctx.args.join(' ');
        if (/-ef|-e/.test(wide) && !/aux/.test(wide)) {
          out(ctx, ['UID          PID    PPID  C STIME TTY          TIME CMD'].concat(rows.map(function (r) { return P.pad(r.user, 8) + ' ' + String(r.pid).padStart(7) + ' ' + String(r.ppid).padStart(7) + '  0 ' + r.start + ' ?        00:00:0' + (r.pid % 9) + ' ' + r.cmd; })));
          return 0;
        }
        out(ctx, ['USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND'].concat(rows.map(function (r) {
          return P.pad(r.user, 8) + ' ' + String(r.pid).padStart(7) + ' ' + r.cpu.padStart(4) + ' ' + r.mem.padStart(4) + ' ' + String(r.vsz).padStart(6) + ' ' + String(r.rss).padStart(5) + ' ?        Ssl  ' + r.start + '   0:0' + (r.pid % 9) + ' ' + r.cmd;
        })));
        return 0;
      },
      free: function (ctx) {
        var mem = prof.memory || 4096, human = ctx.args.indexOf('-h') >= 0;
        var used = Math.round(mem * 0.38), free = Math.round(mem * 0.21), cache = mem - used - free;
        var f = function (x) { return human ? (x >= 1024 ? (x / 1024).toFixed(1) + 'Gi' : x + 'Mi') : String(x); };
        out(ctx, ['               total        used        free      shared  buff/cache   available',
          'Mem:' + f(mem).padStart(15) + f(used).padStart(12) + f(free).padStart(12) + f(3).padStart(12) + f(cache).padStart(12) + f(mem - used).padStart(12),
          'Swap:' + f(0).padStart(14) + f(0).padStart(12) + f(0).padStart(12)]);
        return 0;
      },
      df: function (ctx) {
        out(ctx, ['Filesystem      Size  Used Avail Use% Mounted on', 'overlay          20G  6.1G   13G  33% /', 'tmpfs            64M     0   64M   0% /dev', 'shm              64M     0   64M   0% /dev/shm', '/dev/sda1        20G  6.1G   13G  33% /var', 'tmpfs           7.8G   12K  7.8G   1% /var/lib/kubelet/pods']);
        return 0;
      },
      uptime: function (ctx) {
        var mins = Math.max(1, Math.floor((stamp() - prof.startedAt) / 60000));
        var d = new Date(stamp());
        ctx.out(' ' + hms(d) + ' up ' + (mins < 60 ? mins + ' min' : Math.floor(mins / 60) + ':' + p2(mins % 60)) + ',  0 users,  load average: 0.52, 0.41, 0.37');
        return 0;
      },
    };
    return cmds;
  }

  function nodeIPOf(node) {
    var m = /^minikube(?:-m(\d+))?$/.exec(node);
    return m ? nodeIP(m[1] ? parseInt(m[1], 10) - 1 : 0) : nodeIP(0);
  }

  function nodeProcesses(c, node, prof) {
    var start = P.syslogTime(prof.startedAt).slice(7, 12);
    var rows = [
      { user: 'root', pid: 1, ppid: 0, cmd: '/sbin/init', cpu: '0.0', mem: '0.1', vsz: 20220, rss: 11320 },
      { user: 'root', pid: 845, ppid: 1, cmd: '/usr/bin/containerd', cpu: '0.3', mem: '0.3', vsz: 1871560, rss: 48332 },
      { user: 'root', pid: 1012, ppid: 1, cmd: '/usr/bin/dockerd -H tcp://0.0.0.0:2376 -H unix:///var/run/docker.sock --default-ulimit=nofile=1048576:1048576 --tlsverify --tlscacert /etc/docker/ca.pem --tlscert /etc/docker/server.pem --tlskey /etc/docker/server-key.pem --label provider=docker --insecure-registry 10.96.0.0/12', cpu: '1.1', mem: '0.6', vsz: 2390444, rss: 92020 },
      { user: 'root', pid: 1215, ppid: 1, cmd: '/usr/bin/cri-dockerd --container-runtime-endpoint fd:// --pod-infra-container-image=registry.k8s.io/pause:' + V.pause + ' --network-plugin=cni --hairpin-mode=hairpin-veth', cpu: '0.4', mem: '0.2', vsz: 1376040, rss: 33144 },
      { user: 'root', pid: 1453, ppid: 1, cmd: '/var/lib/minikube/binaries/' + prof.k8s + '/kubelet --bootstrap-kubeconfig=/etc/kubernetes/bootstrap-kubelet.conf --config=/var/lib/kubelet/config.yaml --hostname-override=' + node + ' --kubeconfig=/etc/kubernetes/kubelet.conf --node-ip=' + nodeIPOf(node), cpu: '2.1', mem: '0.5', vsz: 2034820, rss: 87812 },
    ];
    var dockerRt = prof.runtime === 'docker';
    if (!dockerRt) rows = rows.filter(function (r) { return !/dockerd|cri-dockerd/.test(r.cmd); });
    var pid = 1600;
    nodeContainers(c, node).filter(function (k) { return k.state === 'Running'; }).forEach(function (k) {
      pid += 13 + (U().hashString(k.id) % 40);
      rows.push({ user: k.pause ? '65535' : 'root', pid: pid, ppid: dockerRt ? 1215 : 1, cmd: k.pause ? '/pause' : k.command, cpu: k.pause ? '0.0' : '0.' + (U().hashString(k.id) % 9), mem: k.pause ? '0.0' : '0.' + (1 + U().hashString(k.name) % 8), vsz: k.pause ? 1020 : 740000 + U().hashString(k.id) % 900000, rss: k.pause ? 512 : 20000 + U().hashString(k.name) % 90000 });
    });
    rows.forEach(function (r) { r.start = start; });
    return rows;
  }

  function kubeletJournal(c, node, prof) {
    var t0 = prof.startedAt, pid = 1453, kv = prof.k8s;
    var lines = [
      P.syslogTime(t0) + ' ' + node + ' systemd[1]: Started kubelet: The Kubernetes Node Agent.',
      P.syslogTime(t0 + 300) + ' ' + node + ' kubelet[' + pid + ']: I' + P.klogTime(t0 + 300) + '    ' + pid + ' server.go:530] "Kubelet version" kubeletVersion="' + kv + '"',
      P.syslogTime(t0 + 310) + ' ' + node + ' kubelet[' + pid + ']: I' + P.klogTime(t0 + 310) + '    ' + pid + ' server.go:532] "Golang settings" GOGC="" GOMAXPROCS="" GOTRACEBACK=""',
      P.syslogTime(t0 + 900) + ' ' + node + ' kubelet[' + pid + ']: I' + P.klogTime(t0 + 900) + '    ' + pid + ' kubelet_node_status.go:75] "Attempting to register node" node="' + node + '"',
      P.syslogTime(t0 + 1300) + ' ' + node + ' kubelet[' + pid + ']: I' + P.klogTime(t0 + 1300) + '    ' + pid + ' kubelet_node_status.go:78] "Successfully registered node" node="' + node + '"',
    ];
    var evs = P.all(c, 'Event', null).filter(function (e) {
      return e.involvedObject && e.involvedObject.kind === 'Pod' && (!e.source || !e.source.host || e.source.host === node);
    }).sort(function (a, b) { return (U().parseTime(a.lastTimestamp || a.eventTime) || 0) - (U().parseTime(b.lastTimestamp || b.eventTime) || 0); });
    evs.slice(-30).forEach(function (e) {
      var t = U().parseTime(e.lastTimestamp || e.eventTime || e.firstTimestamp) || c.now();
      var podRef = e.involvedObject.namespace + '/' + e.involvedObject.name;
      var head = P.syslogTime(t) + ' ' + node + ' kubelet[' + pid + ']: ';
      if (e.reason === 'Scheduled') lines.push(head + 'I' + P.klogTime(t) + '    ' + pid + ' kubelet.go:2537] "SyncLoop ADD" source="api" pods=["' + podRef + '"]');
      else if (e.reason === 'Started') lines.push(head + 'I' + P.klogTime(t) + '    ' + pid + ' pod_startup_latency_tracker.go:104] "Observed pod startup duration" pod="' + podRef + '"');
      else if (e.type === 'Warning') lines.push(head + 'E' + P.klogTime(t) + '    ' + pid + ' pod_workers.go:1301] "Error syncing pod, skipping" err="' + String(e.message || e.reason).replace(/"/g, '\\"') + '" pod="' + podRef + '"');
      else if (e.reason === 'Killing') lines.push(head + 'I' + P.klogTime(t) + '    ' + pid + ' kuberuntime_container.go:809] "Killing container with a grace period" pod="' + podRef + '"');
    });
    return lines;
  }

  /* Static files a minikube node has (kubeadm manifests etc.), written into the node filesystem on first ssh. */
  function staticPod(name, image, cmd, port, extra) {
    var ip = nodeIP(0);
    var doc = {
      apiVersion: 'v1', kind: 'Pod',
      metadata: Object.assign({ creationTimestamp: null, labels: { component: name, tier: 'control-plane' }, name: name, namespace: 'kube-system' }, extra.meta || {}),
      spec: {
        containers: [{
          command: [name].concat(cmd), image: image, imagePullPolicy: 'IfNotPresent',
          livenessProbe: { failureThreshold: 8, httpGet: { host: extra.probeHost || '127.0.0.1', path: extra.probePath || '/healthz', port: port, scheme: extra.scheme || 'HTTPS' }, initialDelaySeconds: 10, periodSeconds: 10, timeoutSeconds: 15 },
          name: name, resources: { requests: { cpu: extra.cpu } },
          startupProbe: { failureThreshold: 24, httpGet: { host: extra.probeHost || '127.0.0.1', path: extra.probePath || '/healthz', port: port, scheme: extra.scheme || 'HTTPS' }, initialDelaySeconds: 10, periodSeconds: 10, timeoutSeconds: 15 },
          volumeMounts: extra.mounts.map(function (m) { return { mountPath: m[1], name: m[0], readOnly: m[2] || undefined }; }),
        }],
        hostNetwork: true, priority: 2000001000, priorityClassName: 'system-node-critical', securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
        volumes: extra.mounts.map(function (m) { return { hostPath: { path: m[1], type: m[3] || 'DirectoryOrCreate' }, name: m[0] }; }),
      },
      status: {},
    };
    if (extra.ports) doc.spec.containers[0].ports = extra.ports;
    return KS.yaml.stringify(JSON.parse(JSON.stringify(doc)));
  }

  function nodeFiles(prof) {
    var ip = nodeIP(0), kv = prof.k8s, certs = '/var/lib/minikube/certs';
    var files = {};
    files['/etc/kubernetes/manifests/etcd.yaml'] = staticPod('etcd', 'registry.k8s.io/etcd:' + V.etcd, [
      '--advertise-client-urls=https://' + ip + ':2379', '--cert-file=' + certs + '/etcd/server.crt', '--client-cert-auth=true', '--data-dir=/var/lib/minikube/etcd',
      '--experimental-initial-corrupt-check=true', '--experimental-watch-progress-notify-interval=5s', '--initial-advertise-peer-urls=https://' + ip + ':2380',
      '--initial-cluster=minikube=https://' + ip + ':2380', '--key-file=' + certs + '/etcd/server.key', '--listen-client-urls=https://127.0.0.1:2379,https://' + ip + ':2379',
      '--listen-metrics-urls=http://127.0.0.1:2381', '--listen-peer-urls=https://' + ip + ':2380', '--name=minikube', '--peer-cert-file=' + certs + '/etcd/peer.crt',
      '--peer-client-cert-auth=true', '--peer-key-file=' + certs + '/etcd/peer.key', '--peer-trusted-ca-file=' + certs + '/etcd/ca.crt', '--proxy-refresh-interval=70000',
      '--snapshot-count=10000', '--trusted-ca-file=' + certs + '/etcd/ca.crt'], 2381,
      { cpu: '100m', scheme: 'HTTP', probePath: '/livez', meta: { annotations: { 'kubeadm.kubernetes.io/etcd.advertise-client-urls': 'https://' + ip + ':2379' } }, mounts: [['etcd-certs', certs + '/etcd'], ['etcd-data', '/var/lib/minikube/etcd']] });
    files['/etc/kubernetes/manifests/kube-apiserver.yaml'] = staticPod('kube-apiserver', 'registry.k8s.io/kube-apiserver:' + kv, [
      '--advertise-address=' + ip, '--allow-privileged=true', '--authorization-mode=Node,RBAC', '--client-ca-file=' + certs + '/ca.crt',
      '--enable-admission-plugins=NamespaceLifecycle,LimitRanger,ServiceAccount,DefaultStorageClass,DefaultTolerationSeconds,NodeRestriction,MutatingAdmissionWebhook,ValidatingAdmissionWebhook,ResourceQuota',
      '--enable-bootstrap-token-auth=true', '--etcd-cafile=' + certs + '/etcd/ca.crt', '--etcd-certfile=' + certs + '/apiserver-etcd-client.crt', '--etcd-keyfile=' + certs + '/apiserver-etcd-client.key',
      '--etcd-servers=https://127.0.0.1:2379', '--kubelet-client-certificate=' + certs + '/apiserver-kubelet-client.crt', '--kubelet-client-key=' + certs + '/apiserver-kubelet-client.key',
      '--kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname', '--proxy-client-cert-file=' + certs + '/front-proxy-client.crt', '--proxy-client-key-file=' + certs + '/front-proxy-client.key',
      '--requestheader-allowed-names=front-proxy-client', '--requestheader-client-ca-file=' + certs + '/front-proxy-ca.crt', '--requestheader-extra-headers-prefix=X-Remote-Extra-',
      '--requestheader-group-headers=X-Remote-Group', '--requestheader-username-headers=X-Remote-User', '--secure-port=8443', '--service-account-issuer=https://kubernetes.default.svc.cluster.local',
      '--service-account-key-file=' + certs + '/sa.pub', '--service-account-signing-key-file=' + certs + '/sa.key', '--service-cluster-ip-range=10.96.0.0/12',
      '--tls-cert-file=' + certs + '/apiserver.crt', '--tls-private-key-file=' + certs + '/apiserver.key'], 'probe-port',
      { cpu: '250m', probeHost: ip, probePath: '/livez', ports: [{ containerPort: 8443, name: 'probe-port', protocol: 'TCP' }], meta: { annotations: { 'kubeadm.kubernetes.io/kube-apiserver.advertise-address.endpoint': ip + ':8443' } },
        mounts: [['ca-certs', '/etc/ssl/certs', true], ['etc-ca-certificates', '/etc/ca-certificates', true], ['k8s-certs', certs, true], ['usr-local-share-ca-certificates', '/usr/local/share/ca-certificates', true], ['usr-share-ca-certificates', '/usr/share/ca-certificates', true]] });
    files['/etc/kubernetes/manifests/kube-controller-manager.yaml'] = staticPod('kube-controller-manager', 'registry.k8s.io/kube-controller-manager:' + kv, [
      '--allocate-node-cidrs=true', '--authentication-kubeconfig=/etc/kubernetes/controller-manager.conf', '--authorization-kubeconfig=/etc/kubernetes/controller-manager.conf',
      '--bind-address=127.0.0.1', '--client-ca-file=' + certs + '/ca.crt', '--cluster-cidr=10.244.0.0/16', '--cluster-name=mk', '--cluster-signing-cert-file=' + certs + '/ca.crt',
      '--cluster-signing-key-file=' + certs + '/ca.key', '--controllers=*,bootstrapsigner,tokencleaner', '--kubeconfig=/etc/kubernetes/controller-manager.conf', '--leader-elect=false',
      '--requestheader-client-ca-file=' + certs + '/front-proxy-ca.crt', '--root-ca-file=' + certs + '/ca.crt', '--service-account-private-key-file=' + certs + '/sa.key',
      '--service-cluster-ip-range=10.96.0.0/12', '--use-service-account-credentials=true'], 10257,
      { cpu: '200m', mounts: [['ca-certs', '/etc/ssl/certs', true], ['flexvolume-dir', '/usr/libexec/kubernetes/kubelet-plugins/volume/exec'], ['k8s-certs', certs, true], ['kubeconfig', '/etc/kubernetes/controller-manager.conf', true, 'FileOrCreate']] });
    files['/etc/kubernetes/manifests/kube-scheduler.yaml'] = staticPod('kube-scheduler', 'registry.k8s.io/kube-scheduler:' + kv, [
      '--authentication-kubeconfig=/etc/kubernetes/scheduler.conf', '--authorization-kubeconfig=/etc/kubernetes/scheduler.conf', '--bind-address=127.0.0.1',
      '--kubeconfig=/etc/kubernetes/scheduler.conf', '--leader-elect=false'], 10259,
      { cpu: '100m', mounts: [['kubeconfig', '/etc/kubernetes/scheduler.conf', true, 'FileOrCreate']] });
    files['/var/lib/kubelet/config.yaml'] = 'apiVersion: kubelet.config.k8s.io/v1beta1\nauthentication:\n  anonymous:\n    enabled: false\n  webhook:\n    cacheTTL: 0s\n    enabled: true\n  x509:\n    clientCAFile: ' + certs + '/ca.crt\nauthorization:\n  mode: Webhook\ncgroupDriver: cgroupfs\nclusterDNS:\n- 10.96.0.10\nclusterDomain: cluster.local\ncontainerRuntimeEndpoint: unix:///var/run/cri-dockerd.sock\nevictionHard:\n  imagefs.available: 0%\n  nodefs.available: 0%\n  nodefs.inodesFree: 0%\nfailSwapOn: false\nhairpinMode: hairpin-veth\nkind: KubeletConfiguration\nstaticPodPath: /etc/kubernetes/manifests\n';
    files['/etc/os-release'] = 'PRETTY_NAME="Ubuntu 22.04.5 LTS"\nNAME="Ubuntu"\nVERSION_ID="22.04"\nVERSION="22.04.5 LTS (Jammy Jellyfish)"\nVERSION_CODENAME=jammy\nID=ubuntu\nID_LIKE=debian\nHOME_URL="https://www.ubuntu.com/"\nSUPPORT_URL="https://help.ubuntu.com/"\nBUG_REPORT_URL="https://bugs.launchpad.net/ubuntu/"\nUBUNTU_CODENAME=jammy\n';
    files['/etc/hostname'] = 'minikube\n';
    return files;
  }

  /* An in-memory raw fs for nodes when the cluster has no nodeView. */
  function memFs(files) {
    var data = {}, dirs = { '/': true };
    function addDirs(p) { var parts = p.split('/'); for (var i = 2; i < parts.length; i++) dirs[parts.slice(0, i).join('/')] = true; }
    Object.keys(files).forEach(function (p) { data[p] = files[p]; addDirs(p); });
    return {
      read: function (p) { return data[p] !== undefined ? data[p] : null; },
      write: function (p, d, o) { data[p] = (o && o.append && data[p] ? data[p] : '') + d; addDirs(p); return null; },
      list: function (p) {
        p = p.replace(/\/$/, '') || '/';
        if (!dirs[p]) return null;
        var pre = p === '/' ? '/' : p + '/', seen = {};
        Object.keys(data).concat(Object.keys(dirs)).forEach(function (k) {
          if (k.indexOf(pre) === 0 && k !== p) seen[k.slice(pre.length).split('/')[0]] = 1;
        });
        return Object.keys(seen).sort();
      },
      stat: function (p) { p = p.replace(/\/$/, '') || '/'; return dirs[p] ? { type: 'dir', size: 4096 } : data[p] !== undefined ? { type: 'file', size: data[p].length } : null; },
      mkdir: function (p) { dirs[p.replace(/\/$/, '')] = true; addDirs(p + '/x'); return null; },
      remove: function (p) { delete data[p]; delete dirs[p]; return null; },
    };
  }

  function nodeEnv(c, node, prof) {
    var st = P.state(c);
    st.nodeFs = st.nodeFs || {};
    var view = null;
    try { view = typeof c.nodeView === 'function' ? c.nodeView(node) : null; } catch (e) { view = null; }
    if (view && view.ok === false) view = null;
    if (view && view.view) view = view.view;
    var fs = view && view.fs;
    var files = node === 'minikube' ? nodeFiles(prof) : { '/etc/os-release': nodeFiles(prof)['/etc/os-release'], '/etc/hostname': node + '\n' };
    if (fs) {
      Object.keys(files).forEach(function (p) {
        var have = fs.read(p);
        if (have === null || have === undefined || typeof have !== 'string' || have === '') {
          var dir = p.replace(/\/[^/]+$/, '');
          if (fs.mkdir) fs.mkdir(dir, { parents: true });
          fs.write(p, files[p]);
        }
      });
      if (fs.mkdir) fs.mkdir('/home/docker', { parents: true });
    } else {
      fs = st.nodeFs[node] = st.nodeFs[node] || memFs(Object.assign({ '/home/docker/.bashrc': '# ~/.bashrc\n' }, files));
    }
    return { fs: fs, source: (view && view.source) || { kind: 'node', node: node } };
  }

  function nodeFrame(ctx, node, prof) {
    var SH = KS.shell;
    var env = nodeEnv(ctx.cluster, node, prof);
    var backend = new SH.RawFs(env.fs, {});
    var commands = nodeCommands(ctx.cluster, node, prof);
    return {
      env: env, commands: commands,
      frame: function () {
        return new SH.Frame({
          kind: 'node', fs: backend, cwd: '/home/docker', home: '/home/docker', user: KS.session.normUser({ uid: 1000, gid: 999, name: 'docker' }), hostname: node,
          env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: '/home/docker', USER: 'docker', SHELL: '/bin/bash', TERM: 'xterm-256color' },
          shell: 'bash', userland: 'gnu', source: env.source, commands: commands, tools: null, prompt: null, argv0: '-bash', pid: ctx.world.nextPid(),
        });
      },
    };
  }

  async function cmdSsh(ctx, args) {
    var f = P.parseFlags(args, { bool: ['native-ssh'], value: ['node', 'profile'], short: { n: 'node', p: 'profile' } });
    if (f.error) return cobraError(ctx, f.error, 'ssh');
    var prof = profileOf(ctx);
    var rc = requireRunning(ctx, prof);
    if (rc) return rc;
    var node = f.opts.node || 'minikube';
    if (/^m\d+$/.test(node)) node = 'minikube-' + node;
    var idx = -1;
    for (var i = 0; i < prof.nodes; i++) if (nodeName(i) === node) idx = i;
    if (idx < 0) return exitWith(ctx, 85, 'GUEST_NODE_RETRIEVE', 'retrieving node: Could not find node ' + node);
    var cmd = f.rest !== null ? f.rest : f.pos;
    var nf = nodeFrame(ctx, node, prof);
    if (cmd.length) {
      var argv = cmd.length === 1 && /\s/.test(cmd[0]) ? null : cmd;
      if (argv) return ctx.shell.exec(argv, { frame: nf.frame() });
      return KS.shell.runSource(cmd[0], Object.assign({}, ctx.shell.ex, { frame: nf.frame() }), { catchExit: true });
    }
    return ctx.session.enterSubshell({
      kind: 'node', fs: nf.env.fs, cwd: '/home/docker', home: '/home/docker', hostname: node, user: { uid: 1000, gid: 999, name: 'docker' },
      env: { HOME: '/home/docker', USER: 'docker' }, commands: nf.commands, source: nf.env.source,
      prompt: function (dir) { return 'docker@' + node + ':' + dir + '$ '; },
      onExit: function () {},
    });
  }

  /* =====================================================================
   * Addons
   * ===================================================================== */

  var ADDON_TABLE = [
    ['ambassador', '3rd party (Ambassador)'], ['amd-gpu-device-plugin', '3rd party (AMD)'], ['auto-pause', 'minikube'], ['cloud-spanner', 'Google'],
    ['csi-hostpath-driver', 'Kubernetes'], ['dashboard', 'Kubernetes'], ['default-storageclass', 'Kubernetes'], ['efk', '3rd party (Elastic)'],
    ['freshpod', 'Google'], ['gcp-auth', 'Google'], ['gvisor', 'minikube'], ['headlamp', '3rd party (kinvolk.io)'], ['inaccel', '3rd party (InAccel [info@inaccel.com])'],
    ['ingress', 'Kubernetes'], ['ingress-dns', 'minikube'], ['inspektor-gadget', '3rd party (inspektor-gadget.io)'], ['istio', '3rd party (Istio)'],
    ['istio-provisioner', '3rd party (Istio)'], ['kong', '3rd party (Kong HQ)'], ['kubeflow', '3rd party'], ['kubetail', '3rd party (kubetail.com)'], ['kubevirt', '3rd party (KubeVirt)'],
    ['logviewer', '3rd party (unknown)'], ['metallb', '3rd party (MetalLB)'], ['metrics-server', 'Kubernetes'], ['nvidia-device-plugin', '3rd party (NVIDIA)'],
    ['nvidia-driver-installer', '3rd party (NVIDIA)'], ['nvidia-gpu-device-plugin', '3rd party (NVIDIA)'], ['olm', '3rd party (Operator Framework)'],
    ['pod-security-policy', '3rd party (unknown)'], ['portainer', '3rd party (Portainer.io)'], ['registry', 'minikube'], ['registry-aliases', '3rd party (unknown)'],
    ['registry-creds', '3rd party (UPMC Enterprises)'], ['storage-provisioner', 'minikube'], ['storage-provisioner-gluster', '3rd party (Gluster)'],
    ['storage-provisioner-rancher', '3rd party (Rancher)'], ['traefik', '3rd party (Traefik Labs)'], ['volcano', 'third-party (volcano)'], ['volumesnapshots', 'Kubernetes'], ['yakd', '3rd party (marcnuri.com)'],
  ];
  function addonNames() { return ADDON_TABLE.map(function (a) { return a[0]; }); }
  var MAINTAINER = {};
  ADDON_TABLE.forEach(function (a) { MAINTAINER[a[0]] = a[1]; });

  var ADDON_LABEL = 'kubernetes.io/minikube-addons';

  function meta(name, ns, labels, extra) {
    var m = { name: name, labels: labels || {} };
    if (ns) m.namespace = ns;
    return Object.assign(m, extra || {});
  }

  function ingressObjects() {
    var ns = 'ingress-nginx';
    var L = function (comp) { return { 'app.kubernetes.io/component': comp, 'app.kubernetes.io/instance': 'ingress-nginx', 'app.kubernetes.io/name': 'ingress-nginx' }; };
    var ctrl = 'registry.k8s.io/ingress-nginx/controller:v1.15.1';
    var certgen = 'registry.k8s.io/ingress-nginx/kube-webhook-certgen:v1.6.9';
    return [
      { apiVersion: 'v1', kind: 'Namespace', metadata: meta(ns, null, { 'app.kubernetes.io/instance': 'ingress-nginx', 'app.kubernetes.io/name': 'ingress-nginx' }) },
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta('ingress-nginx', ns, L('controller')), automountServiceAccountToken: true },
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta('ingress-nginx-admission', ns, L('admission-webhook')) },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: meta('ingress-nginx', null, L('controller')), rules: [{ apiGroups: [''], resources: ['configmaps', 'endpoints', 'nodes', 'pods', 'secrets', 'namespaces'], verbs: ['list', 'watch'] }, { apiGroups: ['networking.k8s.io'], resources: ['ingresses', 'ingressclasses'], verbs: ['get', 'list', 'watch'] }, { apiGroups: ['networking.k8s.io'], resources: ['ingresses/status'], verbs: ['update'] }] },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: meta('ingress-nginx', null, L('controller')), roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'ingress-nginx' }, subjects: [{ kind: 'ServiceAccount', name: 'ingress-nginx', namespace: ns }] },
      { apiVersion: 'v1', kind: 'ConfigMap', metadata: meta('ingress-nginx-controller', ns, L('controller')), data: { 'allow-snippet-annotations': 'false', 'hsts': 'false' } },
      { apiVersion: 'v1', kind: 'Service', metadata: meta('ingress-nginx-controller', ns, L('controller')), spec: { type: 'NodePort', ipFamilies: ['IPv4'], ipFamilyPolicy: 'SingleStack', ports: [{ appProtocol: 'http', name: 'http', port: 80, protocol: 'TCP', targetPort: 'http' }, { appProtocol: 'https', name: 'https', port: 443, protocol: 'TCP', targetPort: 'https' }], selector: L('controller') } },
      { apiVersion: 'v1', kind: 'Service', metadata: meta('ingress-nginx-controller-admission', ns, L('controller')), spec: { type: 'ClusterIP', ports: [{ appProtocol: 'https', name: 'https-webhook', port: 443, targetPort: 'webhook' }], selector: L('controller') } },
      { apiVersion: 'apps/v1', kind: 'Deployment', metadata: meta('ingress-nginx-controller', ns, Object.assign({}, L('controller'), { 'addonmanager.kubernetes.io/mode': 'Reconcile' })),
        spec: { minReadySeconds: 0, revisionHistoryLimit: 10, selector: { matchLabels: L('controller') }, strategy: { rollingUpdate: { maxUnavailable: 1 }, type: 'RollingUpdate' },
          template: { metadata: { labels: Object.assign({ 'gcp-auth-skip-secret': 'true' }, L('controller')) },
            spec: { serviceAccountName: 'ingress-nginx', terminationGracePeriodSeconds: 0, dnsPolicy: 'ClusterFirst', nodeSelector: { 'kubernetes.io/os': 'linux', 'minikube.k8s.io/primary': 'true' },
              tolerations: [{ effect: 'NoSchedule', key: 'node-role.kubernetes.io/master', operator: 'Equal' }],
              containers: [{ name: 'controller', image: ctrl, imagePullPolicy: 'IfNotPresent',
                args: ['/nginx-ingress-controller', '--election-id=ingress-nginx-leader', '--controller-class=k8s.io/ingress-nginx', '--watch-ingress-without-class=true', '--configmap=$(POD_NAMESPACE)/ingress-nginx-controller', '--tcp-services-configmap=$(POD_NAMESPACE)/tcp-services', '--udp-services-configmap=$(POD_NAMESPACE)/udp-services', '--validating-webhook=:8443', '--validating-webhook-certificate=/usr/local/certificates/cert', '--validating-webhook-key=/usr/local/certificates/key'],
                env: [{ name: 'POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } }, { name: 'POD_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } }, { name: 'LD_PRELOAD', value: '/usr/local/lib/libmimalloc.so' }],
                ports: [{ containerPort: 80, hostPort: 80, name: 'http', protocol: 'TCP' }, { containerPort: 443, hostPort: 443, name: 'https', protocol: 'TCP' }, { containerPort: 8443, name: 'webhook', protocol: 'TCP' }],
                readinessProbe: { failureThreshold: 3, httpGet: { path: '/healthz', port: 10254, scheme: 'HTTP' }, initialDelaySeconds: 10, periodSeconds: 10, successThreshold: 1, timeoutSeconds: 1 },
                livenessProbe: { failureThreshold: 5, httpGet: { path: '/healthz', port: 10254, scheme: 'HTTP' }, initialDelaySeconds: 10, periodSeconds: 10, successThreshold: 1, timeoutSeconds: 1 },
                resources: { requests: { cpu: '100m', memory: '90Mi' } },
                securityContext: { allowPrivilegeEscalation: false, capabilities: { add: ['NET_BIND_SERVICE'], drop: ['ALL'] }, runAsGroup: 82, runAsNonRoot: true, runAsUser: 101, seccompProfile: { type: 'RuntimeDefault' } } }] } } } },
      { apiVersion: 'batch/v1', kind: 'Job', metadata: meta('ingress-nginx-admission-create', ns, L('admission-webhook')), spec: { template: { metadata: { labels: L('admission-webhook') }, spec: { serviceAccountName: 'ingress-nginx-admission', restartPolicy: 'OnFailure', containers: [{ name: 'create', image: certgen, args: ['create', '--host=ingress-nginx-controller-admission,ingress-nginx-controller-admission.$(POD_NAMESPACE).svc', '--namespace=$(POD_NAMESPACE)', '--secret-name=ingress-nginx-admission'], env: [{ name: 'POD_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } }] }] } } } },
      { apiVersion: 'batch/v1', kind: 'Job', metadata: meta('ingress-nginx-admission-patch', ns, L('admission-webhook')), spec: { template: { metadata: { labels: L('admission-webhook') }, spec: { serviceAccountName: 'ingress-nginx-admission', restartPolicy: 'OnFailure', containers: [{ name: 'patch', image: certgen, args: ['patch', '--webhook-name=ingress-nginx-admission', '--namespace=$(POD_NAMESPACE)', '--patch-mutating=false', '--secret-name=ingress-nginx-admission', '--patch-failure-policy=Fail'], env: [{ name: 'POD_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } }] }] } } } },
      { apiVersion: 'networking.k8s.io/v1', kind: 'IngressClass', metadata: meta('nginx', null, L('controller'), { annotations: { 'ingressclass.kubernetes.io/is-default-class': 'true' } }), spec: { controller: 'k8s.io/ingress-nginx' } },
    ];
  }

  function dashboardObjects() {
    var ns = 'kubernetes-dashboard';
    var lab = function (app) { return { 'k8s-app': app, 'addonmanager.kubernetes.io/mode': 'Reconcile', 'kubernetes.io/minikube-addons': 'dashboard' }; };
    return [
      { apiVersion: 'v1', kind: 'Namespace', metadata: meta(ns, null, { 'addonmanager.kubernetes.io/mode': 'Reconcile', 'kubernetes.io/minikube-addons': 'dashboard' }) },
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta('kubernetes-dashboard', ns, lab('kubernetes-dashboard')) },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: meta('kubernetes-dashboard', null, lab('kubernetes-dashboard')), rules: [{ apiGroups: ['metrics.k8s.io'], resources: ['pods', 'nodes'], verbs: ['get', 'list', 'watch'] }] },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: meta('kubernetes-dashboard', null, lab('kubernetes-dashboard')), roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'ServiceAccount', name: 'kubernetes-dashboard', namespace: ns }] },
      { apiVersion: 'v1', kind: 'Secret', metadata: meta('kubernetes-dashboard-csrf', ns, lab('kubernetes-dashboard')), type: 'Opaque', data: { csrf: KS.util.b64encode(P.digest('csrf', 32)) } },
      { apiVersion: 'v1', kind: 'Secret', metadata: meta('kubernetes-dashboard-key-holder', ns, lab('kubernetes-dashboard')), type: 'Opaque' },
      { apiVersion: 'v1', kind: 'ConfigMap', metadata: meta('kubernetes-dashboard-settings', ns, lab('kubernetes-dashboard')) },
      { apiVersion: 'v1', kind: 'Service', metadata: meta('kubernetes-dashboard', ns, lab('kubernetes-dashboard')), spec: { ports: [{ port: 80, targetPort: 9090 }], selector: { 'k8s-app': 'kubernetes-dashboard' } } },
      { apiVersion: 'v1', kind: 'Service', metadata: meta('dashboard-metrics-scraper', ns, lab('dashboard-metrics-scraper')), spec: { ports: [{ port: 8000, targetPort: 8000 }], selector: { 'k8s-app': 'dashboard-metrics-scraper' } } },
      { apiVersion: 'apps/v1', kind: 'Deployment', metadata: meta('kubernetes-dashboard', ns, lab('kubernetes-dashboard')), spec: { replicas: 1, revisionHistoryLimit: 10, selector: { matchLabels: { 'k8s-app': 'kubernetes-dashboard' } },
        template: { metadata: { labels: { 'k8s-app': 'kubernetes-dashboard', 'gcp-auth-skip-secret': 'true' } }, spec: { serviceAccountName: 'kubernetes-dashboard', nodeSelector: { 'kubernetes.io/os': 'linux' },
          containers: [{ name: 'kubernetes-dashboard', image: 'docker.io/kubernetesui/dashboard:v2.7.0', imagePullPolicy: 'IfNotPresent', args: ['--namespace=kubernetes-dashboard', '--enable-skip-login', '--disable-settings-authorizer'], ports: [{ containerPort: 9090, protocol: 'TCP' }],
            livenessProbe: { httpGet: { path: '/', port: 9090, scheme: 'HTTP' }, initialDelaySeconds: 30, timeoutSeconds: 30 }, securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, runAsGroup: 2001, runAsUser: 1001 },
            volumeMounts: [{ mountPath: '/tmp', name: 'tmp-volume' }] }], volumes: [{ name: 'tmp-volume', emptyDir: {} }] } } } },
      { apiVersion: 'apps/v1', kind: 'Deployment', metadata: meta('dashboard-metrics-scraper', ns, lab('dashboard-metrics-scraper')), spec: { replicas: 1, revisionHistoryLimit: 10, selector: { matchLabels: { 'k8s-app': 'dashboard-metrics-scraper' } },
        template: { metadata: { labels: { 'k8s-app': 'dashboard-metrics-scraper' } }, spec: { serviceAccountName: 'kubernetes-dashboard', nodeSelector: { 'kubernetes.io/os': 'linux' },
          containers: [{ name: 'dashboard-metrics-scraper', image: 'docker.io/kubernetesui/metrics-scraper:v1.0.8', ports: [{ containerPort: 8000, protocol: 'TCP' }],
            livenessProbe: { httpGet: { path: '/', port: 8000, scheme: 'HTTP' }, initialDelaySeconds: 30, timeoutSeconds: 30 }, securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, runAsGroup: 2001, runAsUser: 1001 },
            volumeMounts: [{ mountPath: '/tmp', name: 'tmp-volume' }] }], volumes: [{ name: 'tmp-volume', emptyDir: {} }] } } } },
    ];
  }

  function storageProvisionerPod() {
    return { apiVersion: 'v1', kind: 'Pod', metadata: meta('storage-provisioner', 'kube-system', { 'addonmanager.kubernetes.io/mode': 'Reconcile', 'integration-test': 'storage-provisioner' }),
      spec: { serviceAccountName: 'storage-provisioner', hostNetwork: true, containers: [{ name: 'storage-provisioner', image: 'gcr.io/k8s-minikube/storage-provisioner:v5', command: ['/storage-provisioner'], imagePullPolicy: 'IfNotPresent', volumeMounts: [{ mountPath: '/tmp', name: 'tmp' }] }],
        volumes: [{ name: 'tmp', hostPath: { path: '/tmp', type: 'Directory' } }] } };
  }

  function applyAll(c, objs) {
    var errors = [];
    sortForInstall(objs).forEach(function (o) {
      var r = P.upsert(c, o, {});
      var rbacName = /^(Cluster)?Role(Binding)?$/.test(o.kind) && /:/.test(o.metadata.name);
      if (r && !r.ok && !rbacName && !(r.status && r.status.reason === 'AlreadyExists')) errors.push((r.status && r.status.message) || 'error');
    });
    return errors;
  }
  function deleteAll(c, objs) {
    sortForInstall(objs).reverse().forEach(function (o) { if (P.find(c, o.kind, o.metadata.namespace || null, o.metadata.name)) P.remove(c, o); });
  }
  var INSTALL_ORDER = ['Namespace', 'NetworkPolicy', 'ResourceQuota', 'LimitRange', 'PodSecurityPolicy', 'PodDisruptionBudget', 'ServiceAccount', 'Secret', 'SecretList', 'ConfigMap',
    'StorageClass', 'PersistentVolume', 'PersistentVolumeClaim', 'CustomResourceDefinition', 'ClusterRole', 'ClusterRoleList', 'ClusterRoleBinding', 'ClusterRoleBindingList',
    'Role', 'RoleList', 'RoleBinding', 'RoleBindingList', 'Service', 'DaemonSet', 'Pod', 'ReplicationController', 'ReplicaSet', 'Deployment', 'HorizontalPodAutoscaler',
    'StatefulSet', 'Job', 'CronJob', 'IngressClass', 'Ingress', 'APIService', 'MutatingWebhookConfiguration', 'ValidatingWebhookConfiguration'];
  P.INSTALL_ORDER = INSTALL_ORDER;
  function sortForInstall(objs) {
    var rank = function (o) { var i = INSTALL_ORDER.indexOf(o.kind); return i < 0 ? INSTALL_ORDER.length : i; };
    return objs.map(function (o, i) { return { o: o, i: i }; }).sort(function (a, b) { return rank(a.o) - rank(b.o) || a.i - b.i; }).map(function (x) { return x.o; });
  }
  P.sortForInstall = sortForInstall;

  var ADDONS = {
    'metrics-server': {
      images: ['registry.k8s.io/metrics-server/metrics-server:' + V.metricsServer],
      objects: function () { return P.metricsServerObjects({ addon: true }); },
      enabled: function (c) { return !!P.find(c, 'Deployment', 'kube-system', 'metrics-server'); },
    },
    ingress: {
      images: ['registry.k8s.io/ingress-nginx/controller:v1.15.1', 'registry.k8s.io/ingress-nginx/kube-webhook-certgen:v1.6.9', 'registry.k8s.io/ingress-nginx/kube-webhook-certgen:v1.6.9'],
      objects: ingressObjects,
      verify: 'ingress',
      enabled: function (c) { return !!P.find(c, 'Deployment', 'ingress-nginx', 'ingress-nginx-controller'); },
    },
    dashboard: {
      images: ['docker.io/kubernetesui/dashboard:v2.7.0', 'docker.io/kubernetesui/metrics-scraper:v1.0.8'],
      objects: dashboardObjects,
      enabled: function (c) { return !!P.find(c, 'Deployment', 'kubernetes-dashboard', 'kubernetes-dashboard'); },
    },
    'storage-provisioner': {
      images: ['gcr.io/k8s-minikube/storage-provisioner:v5'],
      objects: function () { return [storageProvisionerPod()]; },
      enabled: function (c) { return !!P.find(c, 'Pod', 'kube-system', 'storage-provisioner'); },
    },
    'default-storageclass': {
      images: [],
      install: function (c) {
        var sc = P.find(c, 'StorageClass', null, 'standard');
        if (sc) c.patch('StorageClass', null, 'standard', { metadata: { annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' } } }, 'merge');
        else c.create({ apiVersion: 'storage.k8s.io/v1', kind: 'StorageClass', metadata: { name: 'standard', labels: { 'addonmanager.kubernetes.io/mode': 'EnsureExists' }, annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' } }, provisioner: 'k8s.io/minikube-hostpath', reclaimPolicy: 'Delete', volumeBindingMode: 'Immediate' });
      },
      uninstall: function (c) {
        if (P.find(c, 'StorageClass', null, 'standard')) c.patch('StorageClass', null, 'standard', { metadata: { annotations: { 'storageclass.kubernetes.io/is-default-class': 'false' } } }, 'merge');
      },
      enabled: function (c) {
        var sc = P.find(c, 'StorageClass', null, 'standard');
        return !!(sc && sc.metadata.annotations && sc.metadata.annotations['storageclass.kubernetes.io/is-default-class'] === 'true');
      },
    },
  };

  function installAddon(c, name) {
    var a = ADDONS[name];
    if (!a) { var st = P.state(c); st.addonsOn = st.addonsOn || {}; st.addonsOn[name] = true; return []; }
    if (a.install) { a.install(c); return []; }
    var objs = a.objects().map(function (o) {
      var x = KS.util.clone(o);
      if (name !== 'ingress') { x.metadata.labels = x.metadata.labels || {}; if (!x.metadata.labels[ADDON_LABEL]) x.metadata.labels[ADDON_LABEL] = name; }
      return x;
    });
    return applyAll(c, objs);
  }
  function uninstallAddon(c, name) {
    var a = ADDONS[name];
    if (!a) { var on = P.state(c).addonsOn || {}; delete on[name]; return; }
    if (a.uninstall) { a.uninstall(c); return; }
    deleteAll(c, a.objects());
  }
  function addonEnabled(c, name) {
    var a = ADDONS[name];
    if (a) { try { return a.enabled(c); } catch (e) { return false; } }
    return !!(P.state(c).addonsOn || {})[name];
  }
  P.addonEnabled = addonEnabled;

  Object.keys(ADDONS).forEach(function (name) {
    KS.addons.register(name, {
      install: function (c) { installAddon(c, name); },
      uninstall: function (c) { uninstallAddon(c, name); },
      enabled: function (c) { return addonEnabled(c, name); },
      defaultEnabled: name === 'storage-provisioner' || name === 'default-storageclass',
      images: ADDONS[name].images,
    });
  });

  async function cmdAddons(ctx, args) {
    var sub = args[0];
    var prof = profileOf(ctx);
    var c = ctx.cluster;
    if (!sub || sub === '--help' || sub === '-h') {
      ctx.out('addons modifies minikube addons files using subcommands like "minikube addons enable dashboard"\n\nAvailable Commands:\n  configure     Configures the addon w/ADDON_NAME within minikube (example: minikube addons configure registry-creds). For a list of available addons use: minikube addons list\n  disable       Disables the addon w/ADDON_NAME within minikube (example: minikube addons disable dashboard). For a list of available addons use: minikube addons list\n  enable        Enables the addon w/ADDON_NAME within minikube. For a list of available addons use: minikube addons list\n  images        List image names the addon w/ADDON_NAME used. For a list of available addons use: minikube addons list\n  list          Lists all available minikube addons as well as their current statuses (enabled/disabled)\n  open          Opens the addon w/ADDON_NAME within minikube (example: minikube addons open dashboard). For a list of available addons use: minikube addons list\n\nUsage:\n  minikube addons SUBCOMMAND [flags] [options]\n\nUse "minikube <command> --help" for more information about a given command.');
      return 0;
    }
    if (prof.status === 'none') { ctx.out(NOT_FOUND.join('\n')); return 85; }
    if (sub === 'list') {
      var f = P.parseFlags(args.slice(1), { bool: ['docs'], value: ['output', 'profile'], short: { o: 'output', d: 'docs', p: 'profile' } });
      if (f.error) return cobraError(ctx, f.error, 'addons list');
      if (prof.status !== 'Running') { ctx.out(STOPPED_HOST.join('\n')); return 83; }
      if (f.opts.output === 'json') {
        var o = {};
        addonNames().forEach(function (n) { o[n] = { Profile: 'minikube', Status: addonEnabled(c, n) ? 'enabled' : 'disabled' }; });
        ctx.out(JSON.stringify(o));
        return 0;
      }
      var rows = [['ADDON NAME', 'PROFILE', 'STATUS', 'MAINTAINER']];
      addonNames().forEach(function (n) { rows.push([n, 'minikube', addonEnabled(c, n) ? 'enabled ✅' : 'disabled', MAINTAINER[n]]); });
      P.box(rows).forEach(function (l) { ctx.out(l); });
      ctx.out('💡  To see addons list for other profiles use: `minikube addons -p name list`');
      return 0;
    }
    var name = args[1];
    if (sub === 'enable' || sub === 'disable') {
      if (!name) { ctx.err('❌  Exiting due to MK_USAGE: usage: minikube addons ' + sub + ' ADDON_NAME'); return 64; }
      if (!MAINTAINER[name]) {
        var sug = P.suggest(name, addonNames());
        return exitWith(ctx, 11, 'MK_ADDON_' + sub.toUpperCase(), (sub === 'enable' ? 'enable failed: run callbacks: ' : 'disable failed: run callbacks: ') + name + ' is not a valid addon', sug.length ? ['💡  Suggestion: Did you mean: ' + sug[0] + '?'] : []);
      }
      if (prof.status !== 'Running') {
        prof.pendingAddons = prof.pendingAddons || {};
        prof.pendingAddons[name] = sub === 'enable';
        ctx.out(sub === 'enable' ? '🌟  The \'' + name + '\' addon is enabled' : '🌑  "The \'' + name + '\' addon is disabled"');
        return 0;
      }
      if (sub === 'disable') {
        uninstallAddon(c, name);
        await ctx.sleep(500);
        ctx.out('🌑  "The \'' + name + '\' addon is disabled"');
        return 0;
      }
      var maint = MAINTAINER[name];
      if (maint === 'minikube') {
        /* minikube-maintained addons print no maintainer banner */
      } else if (/^3rd party|^third-party/.test(maint)) {
        ctx.out('❗  ' + name + ' is a 3rd party addon and is not maintained or verified by minikube maintainers, enable at your own risk.');
        ctx.out('❗  ' + name + ' does not currently have an associated maintainer.');
      } else {
        ctx.out('💡  ' + name + ' is an addon maintained by ' + maint + '. For any concerns contact minikube on GitHub.');
        ctx.out('You can view the list of minikube maintainers at: https://github.com/kubernetes/minikube/blob/master/OWNERS');
      }
      var a = ADDONS[name];
      for (var i = 0; a && i < a.images.length; i++) await step(ctx, '    ▪ Using image ' + a.images[i], 150);
      if (a && a.verify) await step(ctx, '🔎  Verifying ' + a.verify + ' addon...', 3000);
      var errs = installAddon(c, name);
      if (errs.length) return exitWith(ctx, 11, 'MK_ADDON_ENABLE', 'enable failed: run callbacks: running callbacks: [' + errs.join('; ') + ']');
      if (name === 'dashboard') {
        ctx.out('💡  Some dashboard features require the metrics-server addon. To enable all features please run:');
        ctx.out('');
        ctx.out('\tminikube addons enable metrics-server');
        ctx.out('');
      }
      await ctx.sleep(300);
      ctx.out('🌟  The \'' + name + '\' addon is enabled');
      return 0;
    }
    if (sub === 'images') {
      var a2 = ADDONS[name];
      if (!a2) { ctx.out('❌  Exiting due to MK_ADDON_ENABLE: ' + name + ' is not a valid addon'); return 11; }
      ctx.out('💡  ' + name + ' has the following images:');
      ctx.out('');
      var rows2 = [['IMAGE NAME', 'DEFAULT IMAGE', 'DEFAULT REGISTRY']];
      a2.images.forEach(function (img) { var p = KS.images.parseRef(img); rows2.push([p.path.split('/').pop(), p.path + ':' + p.tag, p.host]); });
      P.box(rows2).forEach(function (l) { ctx.out(l); });
      return 0;
    }
    if (sub === 'open') { return cmdService(ctx, [name === 'dashboard' ? 'kubernetes-dashboard' : name, '-n', name === 'dashboard' ? 'kubernetes-dashboard' : 'kube-system']); }
    ctx.err('Error: unknown command "' + sub + '" for "minikube addons"\nRun \'minikube addons --help\' for usage.');
    return 1;
  }

  /* =====================================================================
   * Command dispatch
   * ===================================================================== */

  var HELP = [
    'minikube provisions and manages local Kubernetes clusters optimized for development workflows.', '',
    'Basic Commands:',
    '  start            Starts a local Kubernetes cluster',
    '  status           Gets the status of a local Kubernetes cluster',
    '  stop             Stops a running local Kubernetes cluster',
    '  delete           Deletes a local Kubernetes cluster',
    '  dashboard        Access the Kubernetes dashboard running within the minikube cluster',
    '  pause            pause Kubernetes',
    '  unpause          unpause Kubernetes', '',
    'Images Commands:',
    '  docker-env       Provides instructions to point your terminal\'s docker-cli to the Docker Engine inside minikube.',
    '  podman-env       Configure environment to use minikube\'s Podman service',
    '  cache            Manage cache for images',
    '  image            Manage images', '',
    'Configuration and Management Commands:',
    '  addons           Enable or disable a minikube addon',
    '  config           Modify persistent configuration values',
    '  profile          Get or list the current profiles (clusters)',
    '  update-context   Update kubeconfig in case of an IP or port change', '',
    'Networking and Connectivity Commands:',
    '  service          Returns a URL to connect to a service',
    '  tunnel           Connect to LoadBalancer services', '',
    'Advanced Commands:',
    '  mount            Mounts the specified directory into minikube',
    '  ssh              Log into the minikube environment (for debugging)',
    '  kubectl          Run a kubectl binary matching the cluster version',
    '  node             Add, remove, or list additional nodes',
    '  cp               Copy the specified file into minikube', '',
    'Troubleshooting Commands:',
    '  ssh-key          Retrieve the ssh identity key path of the specified node',
    '  ssh-host         Retrieve the ssh host key of the specified node',
    '  ip               Retrieves the IP address of the specified node',
    '  logs             Returns logs to debug a local Kubernetes cluster',
    '  update-check     Print current and latest version number',
    '  version          Print the version of minikube',
    '  options          Show a list of global command-line options (applies to all commands).', '',
    'Other Commands:',
    '  completion       Generate command completion for a shell',
    '  license          Mount the license files for minikube', '',
    'Use "minikube <command> --help" for more information about a given command.',
  ];

  var SUBCOMMANDS = {
    start: cmdStart, stop: cmdStop, delete: cmdDelete, status: cmdStatus, ip: cmdIP, version: cmdVersion, ssh: cmdSsh,
    addons: cmdAddons, addon: cmdAddons, service: cmdService, svc: cmdService, tunnel: cmdTunnel, dashboard: cmdDashboard, logs: cmdLogs,
    profile: cmdProfile, kubectl: cmdKubectl, node: cmdNode, config: cmdConfig, image: cmdImage, 'update-context': cmdUpdateContext,
    'update-check': function (ctx) { ctx.out('CurrentVersion: ' + MINIKUBE); ctx.out('LatestVersion: ' + MINIKUBE); return 0; },
    pause: function (ctx) { var p = profileOf(ctx); var rc = requireRunning(ctx, p); if (rc) return rc; ctx.out('⏸️  Pausing node minikube ... '); ctx.out('⏯️  Paused 14 containers in: kube-system, kubernetes-dashboard, storage-gluster, istio-operator'); return 0; },
    unpause: function (ctx) { var p = profileOf(ctx); var rc = requireRunning(ctx, p); if (rc) return rc; ctx.out('⏸️  Unpausing node minikube ... '); ctx.out('⏸️  Unpaused 14 containers in: kube-system, kubernetes-dashboard, storage-gluster, istio-operator'); return 0; },
    'docker-env': function (ctx) {
      var p = profileOf(ctx); var rc = requireRunning(ctx, p); if (rc) return rc;
      if (p.nodes > 1) return exitWith(ctx, 81, 'ENV_MULTINODE_CONFLICT', "The docker-env command is incompatible with multi-node clusters. Use the 'registry' add-on: https://minikube.sigs.k8s.io/docs/handbook/registry/");
      var hint = ['', '# To point your shell to minikube\'s docker-daemon, run:', '# eval $(minikube -p minikube docker-env)'];
      if (p.runtime === 'docker') {
        ['export DOCKER_TLS_VERIFY="1"', 'export DOCKER_HOST="tcp://' + nodeIP(0) + ':2376"', 'export DOCKER_CERT_PATH="' + HOME + '/.minikube/certs"', 'export MINIKUBE_ACTIVE_DOCKERD="minikube"'].concat(hint).forEach(function (l) { ctx.out(l); });
        return 0;
      }
      // containerd runtime on the docker driver (cmd/minikube/cmd/docker-env.go): experimental, talks to nerdctld over SSH, so --ssh-host and --ssh-add are implied.
      ctx.err('❗  Using the docker-env command with the containerd runtime is a highly experimental feature, please provide feedback or contribute to make it better');
      ['export DOCKER_HOST="ssh://docker@127.0.0.1:32772"', 'export MINIKUBE_ACTIVE_DOCKERD="minikube"', 'export SSH_AUTH_SOCK="/tmp/ssh-XXXXXXXXXXXX/agent.4318"', 'export SSH_AGENT_PID="4319"'].concat(hint).forEach(function (l) { ctx.out(l); });
      return 0;
    },
    'ssh-key': function (ctx) { ctx.out(HOME + '/.minikube/machines/minikube/id_rsa'); return 0; },
  };

  function cobraError(ctx, msg, cmd) {
    ctx.err('Error: ' + msg);
    ctx.err('See \'minikube ' + cmd + ' --help\' for usage.');
    return 1;
  }

  async function minikube(ctx) {
    var args = ctx.args.slice();
    var sub = args.shift();
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') { HELP.forEach(function (l) { ctx.out(l); }); return 0; }
    if (sub === '--version' || sub === '-v') return cmdVersion(ctx, []);
    var fn = SUBCOMMANDS[sub];
    if (!fn) {
      var sug = P.suggest(sub, Object.keys(SUBCOMMANDS));
      ctx.err('Error: unknown command "' + sub + '" for "minikube"');
      if (sug.length) { ctx.err(''); ctx.err('Did you mean this?'); sug.forEach(function (s) { ctx.err('\t' + s); }); ctx.err(''); }
      ctx.err('Run \'minikube --help\' for usage.');
      return 1;
    }
    if (args[0] === '--help' || args[0] === '-h') { ctx.out(subHelp(sub)); return 0; }
    var prof = profileOf(ctx);
    if (prof.pendingAddons && prof.status === 'Running') {
      Object.keys(prof.pendingAddons).forEach(function (n) { if (prof.pendingAddons[n]) installAddon(ctx.cluster, n); else uninstallAddon(ctx.cluster, n); });
      prof.pendingAddons = null;
    }
    return fn(ctx, args);
  }

  function subHelp(sub) {
    var H = {
      start: 'Starts a local Kubernetes cluster\n\nOptions:\n    --addons=[]: Enable one or more addons, in a comma-separated format.\n    --cni=\'\': CNI plug-in to use. Valid options: auto, bridge, calico, cilium, flannel, kindnet, or path to a CNI manifest (default: auto)\n    --cpus=\'2\': Number of CPUs allocated to Kubernetes. Use "max" to use the maximum number of CPUs.\n    --driver=\'\': Driver is one of: docker, podman, ssh, none, qemu2 (experimental), virtualbox, kvm2 (defaults to auto-detect)\n    --kubernetes-version=\'\': The Kubernetes version that the minikube VM will use (ex: v1.2.3, \'stable\' for ' + K8S + ', \'latest\' for ' + K8S + '). Defaults to \'stable\'.\n    --memory=\'\': Amount of RAM to allocate to Kubernetes (format: <number>[<unit>], where unit = b, k, m or g). Use "max" to use the maximum amount of memory.\n-n, --nodes=1: The total number of nodes to spin up. Defaults to 1.\n\nUsage:\n  minikube start [flags] [options]',
      service: 'Returns the Kubernetes URL(s) for service(s) in your local cluster. In the case of multiple URLs they will be printed one at a time.\n\nExamples:\nminikube service --namespace=<namespace> <service>\n\nOptions:\n    --all=false: Forwards all services in a namespace (defaults to "false")\n    --https=false: Open the service URL with https instead of http (defaults to "false")\n-n, --namespace=\'default\': The service namespace\n    --url=false: Display the Kubernetes service URL in the CLI instead of opening it in the default browser\n\nUsage:\n  minikube service [flags] SERVICE [options]',
      tunnel: 'tunnel creates a route to services deployed with type LoadBalancer and sets their Ingress to their ClusterIP. for a detailed example see https://minikube.sigs.k8s.io/docs/tasks/loadbalancer\n\nOptions:\n-c, --cleanup=true: call ssh to clean up tunnels\n\nUsage:\n  minikube tunnel [flags] [options]',
      ssh: 'Log into or run a command on a machine with SSH; similar to \'docker-machine ssh\'.\n\nOptions:\n-n, --node=\'\': The node to ssh into. Defaults to the primary control plane.\n\nUsage:\n  minikube ssh [flags] [options]',
    };
    return H[sub] || (HELP.filter(function (l) { return l.indexOf('  ' + sub + ' ') === 0; })[0] || sub).trim().replace(/^\S+\s+/, '') + '\n\nUsage:\n  minikube ' + sub + ' [flags] [options]';
  }

  function complete(ctx, words) {
    if (words.length <= 2) return Object.keys(SUBCOMMANDS).filter(function (s) { return s !== 'addon' && s !== 'svc'; });
    if (words[1] === 'addons') {
      if (words.length === 3) return ['list', 'enable', 'disable', 'images', 'open', 'configure'];
      return addonNames();
    }
    if (words[1] === 'service' && ctx.cluster) return P.all(ctx.cluster, 'Service', 'default').map(function (s) { return s.metadata.name; });
    return [];
  }

  KS.commands.register('minikube', minikube, { summary: 'Run and manage a local Kubernetes cluster', complete: complete, hostOnly: true });

  P.minikube = { nodeName: nodeName, nodeIP: nodeIP, profileOf: profileOf, installAddon: installAddon, uninstallAddon: uninstallAddon, addons: ADDONS, nodeFiles: nodeFiles, nodeContainers: nodeContainers };

  /* Images used by the ingress and dashboard addons. */
  function simpleServer(ports, body, logs) {
    return function () {
      return {
        startLogs: logs || [], ports: ports, memoryMi: 20,
        http: function (req) {
          var path = P.parseUrl(req.path).path;
          if (/healthz|readyz|livez/.test(path)) return P.text(200, 'ok');
          return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: body };
        },
      };
    };
  }
  P.serverImage('docker.io/kubernetesui/dashboard', { tags: ['v2.7.0'], aliases: ['kubernetesui/dashboard'], sizeBytes: 74300000, user: { uid: 1001, gid: 2001, name: '1001' }, entrypoint: ['/dashboard'], cmd: ['--insecure-bind-address=0.0.0.0', '--bind-address=0.0.0.0'] },
    simpleServer([9090, 8443], '<!--\nCopyright 2017 The Kubernetes Authors.\n--><!DOCTYPE html><html lang="en" dir="ltr"><head><meta charset="utf-8"><title>Kubernetes Dashboard</title></head><body><kd-root></kd-root></body></html>\n',
      ['2026/11/22 10:00:00 Starting overwatch', '2026/11/22 10:00:00 Using namespace: kubernetes-dashboard', '2026/11/22 10:00:00 Using in-cluster config to connect to apiserver', '2026/11/22 10:00:00 Successful initial request to the apiserver, version: ' + K8S, '2026/11/22 10:00:00 Serving insecurely on HTTP port: 9090']));
  P.serverImage('docker.io/kubernetesui/metrics-scraper', { tags: ['v1.0.8'], aliases: ['kubernetesui/metrics-scraper'], sizeBytes: 19700000, user: { uid: 1001, gid: 2001, name: '1001' }, entrypoint: ['/metrics-sidecar'] },
    simpleServer([8000], '', ['{"level":"info","msg":"Kubernetes host: https://10.96.0.1:443","time":"2026-11-22T10:00:00Z"}', '{"level":"info","msg":"Namespace(s): []","time":"2026-11-22T10:00:00Z"}']));
  KS.images.register('registry.k8s.io/ingress-nginx/kube-webhook-certgen', {
    tags: ['v1.6.9', 'v1.6.2', 'v1.5.2', 'v1.4.4'], sizeBytes: 62700000, user: { uid: 65532, gid: 65532, name: 'nonroot' }, shells: [], tools: [], entrypoint: ['/kube-webhook-certgen'], behavior: 'exit', memoryMi: 8,
    program: function (argv) {
      var op = argv.indexOf('create') >= 0 ? 'create' : 'patch';
      return KS.images.exitProgram(0, [op === 'create' ? '{"level":"info","msg":"creating new secret","source":"k8s/k8s.go:45","time":"2026-11-22T10:00:01Z"}' : '{"level":"info","msg":"patching webhook configurations \'ingress-nginx-admission\' mutating=false, validating=true, failurePolicy=Fail","source":"k8s/k8s.go:118","time":"2026-11-22T10:00:02Z"}'], 1500);
    },
  });
})();
