/* lab-runtime.js: owner shell. defineLab, startLab (setup, sequential latching tasks, checks after
 * every command and every second) and autotest (headless solution runs). See docs/engine.md §5.4
 * and the env API in docs/authoring.md §4. */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var SH = KS.shell;
  KS.labs = KS.labs || {};

  var CHECK_STEP_MS = 500;
  var CHECK_MAX_MS = 180000;

  /* ------------------------------------------------------------------ kinds */

  var KIND_ALIASES = {
    po: 'Pod', pod: 'Pod', pods: 'Pod', svc: 'Service', service: 'Service', services: 'Service',
    deploy: 'Deployment', deployment: 'Deployment', deployments: 'Deployment', rs: 'ReplicaSet', replicaset: 'ReplicaSet', replicasets: 'ReplicaSet',
    sts: 'StatefulSet', statefulset: 'StatefulSet', statefulsets: 'StatefulSet', ds: 'DaemonSet', daemonset: 'DaemonSet', daemonsets: 'DaemonSet',
    job: 'Job', jobs: 'Job', cj: 'CronJob', cronjob: 'CronJob', cronjobs: 'CronJob', ns: 'Namespace', namespace: 'Namespace', namespaces: 'Namespace',
    cm: 'ConfigMap', configmap: 'ConfigMap', configmaps: 'ConfigMap', secret: 'Secret', secrets: 'Secret', sa: 'ServiceAccount',
    serviceaccount: 'ServiceAccount', serviceaccounts: 'ServiceAccount', pv: 'PersistentVolume', persistentvolume: 'PersistentVolume',
    persistentvolumes: 'PersistentVolume', pvc: 'PersistentVolumeClaim', persistentvolumeclaim: 'PersistentVolumeClaim',
    persistentvolumeclaims: 'PersistentVolumeClaim', no: 'Node', node: 'Node', nodes: 'Node', ev: 'Event', event: 'Event', events: 'Event',
    hpa: 'HorizontalPodAutoscaler', horizontalpodautoscaler: 'HorizontalPodAutoscaler', horizontalpodautoscalers: 'HorizontalPodAutoscaler',
    netpol: 'NetworkPolicy', networkpolicy: 'NetworkPolicy', networkpolicies: 'NetworkPolicy', ing: 'Ingress', ingress: 'Ingress', ingresses: 'Ingress',
    sc: 'StorageClass', storageclass: 'StorageClass', storageclasses: 'StorageClass', role: 'Role', roles: 'Role', rolebinding: 'RoleBinding',
    rolebindings: 'RoleBinding', clusterrole: 'ClusterRole', clusterroles: 'ClusterRole', clusterrolebinding: 'ClusterRoleBinding',
    clusterrolebindings: 'ClusterRoleBinding', quota: 'ResourceQuota', resourcequota: 'ResourceQuota', resourcequotas: 'ResourceQuota',
    limits: 'LimitRange', limitrange: 'LimitRange', limitranges: 'LimitRange', pdb: 'PodDisruptionBudget', poddisruptionbudget: 'PodDisruptionBudget',
    ep: 'Endpoints', endpoints: 'Endpoints', crd: 'CustomResourceDefinition', crds: 'CustomResourceDefinition',
  };
  var CLUSTER_SCOPED = { Namespace: 1, Node: 1, PersistentVolume: 1, StorageClass: 1, ClusterRole: 1, ClusterRoleBinding: 1, CustomResourceDefinition: 1, IngressClass: 1 };

  function resolveKind(cluster, kind) {
    var def = null;
    if (cluster && cluster.kinds && typeof cluster.kinds.resolve === 'function') {
      try { def = cluster.kinds.resolve(kind); } catch (e) { def = null; }
    }
    if (def) return { kind: def.kind, namespaced: def.namespaced !== false };
    var k = KIND_ALIASES[String(kind).toLowerCase()] || KIND_ALIASES[String(kind).toLowerCase().split('.')[0]] || String(kind);
    return { kind: k, namespaced: !CLUSTER_SCOPED[k] };
  }
  function selectorString(sel) {
    if (sel == null || typeof sel === 'string') return sel || undefined;
    var labels = sel.matchLabels || sel;
    return Object.keys(labels).map(function (k) { return k + '=' + labels[k]; }).join(',');
  }
  function condition(obj, type) {
    var c = ((obj && obj.status && obj.status.conditions) || []).filter(function (x) { return x.type === type; })[0];
    return c ? c.status === 'True' : null;
  }
  function podIsReady(p) {
    if (!p || (p.metadata && p.metadata.deletionTimestamp)) return false;
    var st = p.status || {};
    if (st.phase !== 'Running') return false;
    var ready = condition(p, 'Ready');
    if (ready !== null) return ready;
    var cs = st.containerStatuses || [];
    return cs.length > 0 && cs.every(function (c) { return c.ready; });
  }
  var READY = {
    Pod: podIsReady,
    Deployment: function (o) {
      var want = o.spec && o.spec.replicas != null ? o.spec.replicas : 1, st = o.status || {};
      if (st.observedGeneration != null && o.metadata.generation != null && st.observedGeneration < o.metadata.generation) return false;
      return (st.updatedReplicas || 0) === want && (st.availableReplicas || 0) === want && (st.replicas || 0) === want;
    },
    ReplicaSet: function (o) { var want = o.spec && o.spec.replicas != null ? o.spec.replicas : 1; return ((o.status || {}).readyReplicas || 0) === want; },
    StatefulSet: function (o) {
      var want = o.spec && o.spec.replicas != null ? o.spec.replicas : 1, st = o.status || {};
      return (st.readyReplicas || 0) === want && (st.replicas || 0) === want;
    },
    DaemonSet: function (o) {
      var st = o.status || {}, want = st.desiredNumberScheduled || 0;
      return want > 0 && (st.numberReady || 0) === want && (st.updatedNumberScheduled == null || st.updatedNumberScheduled === want);
    },
    Job: function (o) {
      if (condition(o, 'Complete')) return true;
      var want = o.spec && o.spec.completions != null ? o.spec.completions : 1;
      return ((o.status || {}).succeeded || 0) >= want;
    },
    PersistentVolumeClaim: function (o) { return (o.status || {}).phase === 'Bound'; },
    PersistentVolume: function (o) { var ph = (o.status || {}).phase; return ph === 'Bound' || ph === 'Available'; },
    Namespace: function (o) { var ph = (o.status || {}).phase; return !ph || ph === 'Active'; },
    Node: function (o) { return condition(o, 'Ready') === true; },
  };

  /* ------------------------------------------------------------------ env */

  function matcher(x) {
    if (x instanceof RegExp) return function (s) { x.lastIndex = 0; return x.test(String(s)); };
    var needle = String(x).trim().replace(/\s+/g, ' ');
    return function (s) { return String(s).replace(/\s+/g, ' ').indexOf(needle) >= 0; };
  }
  function lineMatcher(x) {
    var m = matcher(x);
    return function (text) { return m(text) || String(text).split('\n').some(m); };
  }
  function linesOf(v) {
    if (v == null) return [];
    if (Array.isArray(v)) return v.map(SH.toText);
    if (typeof v === 'object' && Array.isArray(v.lines)) return v.lines.map(SH.toText);
    return String(v).split('\n');
  }

  function makeEnv(world, opts) {
    opts = opts || {};
    var cluster = world.cluster;
    var env = {
      world: world,
      cluster: cluster,
      get: function (kind, name, ns) {
        var k = resolveKind(cluster, kind);
        if (typeof cluster.find !== 'function') return null;
        return cluster.find(k.kind, k.namespaced ? (ns || 'default') : null, name) || null;
      },
      list: function (kind, ns, labelSelector) {
        var k = resolveKind(cluster, kind);
        if (typeof cluster.all !== 'function') return [];
        var space = !k.namespaced || ns === '*' ? null : (ns || 'default');
        return cluster.all(k.kind, space, selectorString(labelSelector)) || [];
      },
      podReady: function (name, ns) { return podIsReady(env.get('Pod', name, ns)); },
      ready: function (kind, name, ns) {
        var k = resolveKind(cluster, kind), o = env.get(kind, name, ns);
        if (!o) return false;
        var fn = READY[k.kind];
        if (fn) return !!fn(o);
        var rc = condition(o, 'Ready');
        return rc === null ? true : rc;
      },
      pods: function (labelSelector, ns) {
        return env.list('Pod', ns || 'default', labelSelector).filter(function (p) { return !(p.metadata && p.metadata.deletionTimestamp); });
      },
      ran: function (x) {
        var m = matcher(x);
        return world.history.some(function (h) { return m(h.input.trim()); }) ||
          world.commandLog.some(function (c) { return m(c.text) || m(c.argvText); });
      },
      ranOk: function (x) {
        var m = matcher(x);
        return world.history.some(function (h) { return h.code === 0 && m(h.input.trim()); }) ||
          world.commandLog.some(function (c) { return c.code === 0 && (m(c.text) || m(c.argvText)); });
      },
      output: function (x) {
        var m = lineMatcher(x);
        return world.history.some(function (h) { return m(h.output); });
      },
      file: function (path) { return world.fs.read(path); },
      containerFile: function (pod, path, ns, container) {
        if (typeof cluster.containerView !== 'function') return null;
        var res;
        try { res = cluster.containerView(ns || 'default', pod, container); } catch (e) { return null; }
        if (!res || res.ok === false || !res.view) return null;
        var r = new SH.RawFs(res.view.fs, {}).readFile(path);
        return r.ok ? r.data : null;
      },
      events: function (ns) { return env.list('Event', ns || 'default'); },
    };
    if (opts.setup) addSetupApi(env, world);
    return env;
  }

  /* Setup calls run in order; each returns a thenable { code, out } that is filled in when it ran. */
  function addSetupApi(env, world) {
    var chain = Promise.resolve(), pending = 0, log = [], term = null;
    function hidden() { if (!term) term = world.openTerminal({ quiet: true }); return term; }
    function record(label, r) { log.push({ call: label, code: r.code, out: r.out }); return r; }
    function settle(result, r) { result.code = r.code; result.out = r.out; return { code: r.code, out: r.out }; }
    function enqueue(label, fn) {
      var result = { code: null, out: '' }, p;
      if (!pending) {
        var v;
        try { v = fn(); } catch (e) { v = { code: 1, out: 'error: ' + ((e && e.message) || e) }; }
        if (v && typeof v.then === 'function') {
          pending++;
          p = v.then(function (r) { pending--; return settle(result, record(label, r)); }, function (e) { pending--; return settle(result, record(label, { code: 1, out: String(e && e.message || e) })); });
          chain = p;
        } else p = Promise.resolve(settle(result, record(label, v)));
      } else {
        pending++;
        p = chain.then(function () { return fn(); }).then(
          function (r) { pending--; return settle(result, record(label, r)); },
          function (e) { pending--; return settle(result, record(label, { code: 1, out: String(e && e.message || e) })); });
        chain = p;
      }
      Object.defineProperty(result, 'then', { value: function (a, b) { return p.then(a, b); }, enumerable: false });
      return result;
    }
    function runHidden(cmdline) {
      var lines = [];
      var io = { write: function (l) { lines.push(SH.toText(l)); }, clear: function () {}, edit: function () { return Promise.resolve(null); }, read: function () { return Promise.resolve(''); } };
      return hidden().run(cmdline, io).then(function (code) { return { code: code, out: lines.join('\n') }; });
    }
    function applyYaml(yaml) {
      if (KS.kubectl && typeof KS.kubectl.applyText === 'function') {
        var r = KS.kubectl.applyText(world, String(yaml), {});
        var fin = function (v) {
          if (v && typeof v === 'object' && !Array.isArray(v) && 'code' in v) return { code: v.code, out: linesOf(v.lines || v.out).join('\n') };
          var ls = linesOf(v);
          return { code: ls.some(function (l) { return /^(error|Error)/.test(l); }) ? 1 : 0, out: ls.join('\n') };
        };
        return r && typeof r.then === 'function' ? r.then(fin) : fin(r);
      }
      return applyDirect(world, yaml);
    }
    env.kubectl = function (cmd) { return enqueue('kubectl ' + cmd, function () { return runHidden('kubectl ' + cmd); }); };
    env.sh = function (cmd) { return enqueue(cmd, function () { return runHidden(cmd); }); };
    env.apply = function (yaml) { return enqueue('apply', function () { return applyYaml(yaml); }); };
    env.writeFile = function (path, text) {
      return enqueue('writeFile ' + path, function () {
        world.fs.mkdir(SH.dirname(world.fs.resolve(path)), { parents: true });
        var err = world.fs.write(path, String(text == null ? '' : text));
        return err ? { code: 1, out: path + ': ' + err } : { code: 0, out: '' };
      });
    };
    env._drain = function () { return chain.then(function () { return log; }, function () { return log; }); };
    env._log = log;
  }

  function applyDirect(world, yaml) {
    var cluster = world.cluster, docs, out = [], code = 0;
    if (!KS.yaml || typeof cluster.apply !== 'function') return { code: 1, out: 'error: no YAML parser or cluster available' };
    try { docs = KS.yaml.parse(String(yaml)); } catch (e) { return { code: 1, out: 'error: ' + (e.message || e) }; }
    var items = [];
    (docs || []).forEach(function (d) { if (d && d.kind === 'List' && Array.isArray(d.items)) items = items.concat(d.items); else if (d) items.push(d); });
    items.forEach(function (obj) {
      var k = resolveKind(cluster, obj.kind);
      obj.metadata = obj.metadata || {};
      if (k.namespaced && !obj.metadata.namespace) obj.metadata.namespace = 'default';
      var res = cluster.apply(obj);
      if (res && res.ok) out.push(String(obj.kind).toLowerCase() + '/' + obj.metadata.name + ' ' + (res.action || 'configured'));
      else { code = 1; out.push('Error from server (' + ((res && res.status && res.status.reason) || 'BadRequest') + '): ' + ((res && res.status && res.status.message) || 'apply failed')); }
    });
    return { code: code, out: out.join('\n') };
  }

  /* ------------------------------------------------------------------ runs */

  function normalizeTasks(def) {
    return (def.tasks || []).map(function (t, i) {
      return {
        id: t.id || 'task-' + (i + 1), title: t.title || '', body: t.body || '', hint: t.hint || '', learn: t.learn || '',
        solution: Array.isArray(t.solution) ? t.solution.slice() : t.solution ? [String(t.solution)] : [],
        status: 'pending', check: t.check,
      };
    });
  }
  async function evaluate(task, env) {
    if (typeof task.check !== 'function') return false;
    try {
      var v = task.check(env);
      if (v && typeof v.then === 'function') v = await v;
      task.lastError = null;
      return !!v;
    } catch (e) { task.lastError = e; return false; }
  }

  function LabRun(def, opts) {
    this.def = def;
    this.opts = opts || {};
    this.realtime = this.opts.realtime !== false;
    this.listeners = {};
    this.tasks = normalizeTasks(def);
    this.destroyed = false;
    this.boot();
  }
  LabRun.prototype.on = function (evt, fn) {
    var l = this.listeners[evt] = this.listeners[evt] || [];
    l.push(fn);
    return function () { var i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); };
  };
  LabRun.prototype.emit = function (evt, a, b) {
    (this.listeners[evt] || []).slice().forEach(function (fn) { try { fn(a, b); } catch (e) { /* UI listener errors stay in the UI */ } });
  };
  LabRun.prototype.boot = function () {
    var self = this, def = this.def;
    this.index = -1;
    this.completed = false;
    this.setupLog = [];
    this.tasks.forEach(function (t) { t.status = 'pending'; t.lastError = null; });
    var world = this.world = KS.createWorld({ cluster: def.cluster || {}, files: def.files || {}, realtime: this.realtime });
    this.terminal = world.openTerminal();
    this.env = makeEnv(world);
    this.ready = (async function () {
      if (typeof def.setup === 'function') {
        var senv = makeEnv(world, { setup: true });
        var r = def.setup(senv);
        if (r && typeof r.then === 'function') await r;
        self.setupLog = await senv._drain();
      }
      if (world.destroyed) return self;
      if (typeof world.cluster.settle === 'function') world.cluster.settle(120000);
      world.history.length = 0;
      world.commandLog.length = 0;
      self.activate(0);
      self.subscribe(world);
      return self;
    })();
    this.ready.catch(function (e) { self.setupError = e; self.emit('error', e); });
  };
  LabRun.prototype.subscribe = function (world) {
    var self = this;
    this.unsubs = [world.on('command', function () { self.check(); })];
    if (this.realtime) {
      var loop = function () {
        if (self.destroyed || world.destroyed) return;
        self.check();
        self.timer = setTimeout(loop, 1000);
      };
      this.timer = setTimeout(loop, 1000);
    } else {
      var last = world.cluster.now();
      this.unsubs.push(world.on('tick', function (ev) {
        if (ev.now - last >= 1000) { last = ev.now; self.check(); }
      }));
    }
  };
  LabRun.prototype.activate = function (i) {
    this.index = i;
    if (i >= this.tasks.length) {
      if (!this.completed) { this.completed = true; this.emit('complete', this); this.emit('change', this); }
      return;
    }
    this.tasks[i].status = 'active';
    this.emit('task', this.tasks[i], i);
    this.emit('change', this);
  };
  LabRun.prototype.check = function () {
    var self = this;
    if (this.checking) { this.again = true; return this.checking; }
    this.checking = (async function () {
      try {
        do {
          self.again = false;
          while (!self.destroyed && self.index >= 0 && self.index < self.tasks.length) {
            var world = self.world, task = self.tasks[self.index];
            var ok = await evaluate(task, self.env);
            if (!ok || world !== self.world || self.destroyed) break;
            task.status = 'done';
            self.emit('task', task, self.index);
            self.activate(self.index + 1);
          }
        } while (self.again && !self.destroyed);
      } finally { self.checking = null; }
      return self.completed;
    })();
    return this.checking;
  };
  Object.defineProperty(LabRun.prototype, 'active', { get: function () { return this.tasks[this.index] || null; } });
  LabRun.prototype.teardown = function () {
    if (this.timer) clearTimeout(this.timer);
    (this.unsubs || []).forEach(function (off) { off(); });
    this.unsubs = [];
    if (this.world) this.world.destroy();
  };
  LabRun.prototype.reset = function () {
    this.teardown();
    this.boot();
    this.emit('reset', this);
    this.emit('change', this);
    return this.ready;
  };
  LabRun.prototype.destroy = function () {
    this.destroyed = true;
    this.teardown();
  };

  function startLab(def, opts) {
    if (typeof def === 'string') def = KS.labs[def];
    if (!def) throw new Error('startLab: unknown lab');
    return new LabRun(def, opts || {});
  }

  /* ------------------------------------------------------------------ autotest */

  function transcriptIO(lines) {
    return {
      write: function (l) { lines.push(SH.toText(l)); },
      clear: function () {},
      edit: function () { return Promise.resolve(null); },
      read: function () { return Promise.resolve(''); },
      live: function () { return { update: function (ls) { (ls || []).forEach(function (l) { lines.push(SH.toText(l)); }); }, done: function () {} }; },
    };
  }
  function describeError(e) { return (e && (e.stack || e.message)) || String(e); }

  async function autotest(def) {
    var run;
    try { run = startLab(def, { realtime: false }); await run.ready; }
    catch (e) { if (run) run.destroy(); return { ok: false, error: 'setup failed: ' + describeError(e), results: [] }; }
    var term = run.terminal, world = run.world, results = [];
    for (var i = 0; i < run.tasks.length; i++) {
      var task = run.tasks[i], lines = [], io = transcriptIO(lines);
      var early = task.solution.length ? await evaluate(task, run.env) : false;
      for (var c = 0; c < task.solution.length; c++) {
        var cmd = task.solution[c];
        lines.push(SH.toText(term.prompt()) + String(cmd).split('\n').join('\n> '));
        var code = await term.run(cmd, io);
        if (code) lines.push('# exit ' + code);
      }
      var ok = false, waited = 0;
      while (!world.destroyed) {
        ok = await evaluate(task, run.env);
        if (ok || waited >= CHECK_MAX_MS) break;
        world.tick(CHECK_STEP_MS);
        waited += CHECK_STEP_MS;
        await Promise.resolve();
      }
      results.push({
        id: task.id, title: task.title, ok: ok, waitedMs: waited,
        error: ok ? null : task.lastError ? 'check threw: ' + describeError(task.lastError) : 'check did not pass within ' + (CHECK_MAX_MS / 1000) + ' s of simulated time',
        warning: early ? 'check already passed before the solution ran' : null,
        transcript: lines.join('\n'),
      });
      await run.check();
    }
    var setupProblems = (run.setupLog || []).filter(function (s) { return s.code; }).map(function (s) { return 'setup `' + s.call.split('\n')[0] + '` exited ' + s.code + (s.out ? ': ' + s.out.split('\n').slice(0, 3).join(' | ') : ''); });
    var completed = run.completed;
    run.destroy();
    var out = { ok: results.length > 0 && results.every(function (r) { return r.ok; }), results: results, completed: completed };
    if (!run.tasks.length) out.error = 'lab has no tasks';
    if (setupProblems.length) out.error = (out.error ? out.error + '\n' : '') + setupProblems.join('\n');
    return out;
  }

  KS.defineLab = function (def) {
    if (!def || !def.id) throw new Error('defineLab: a lab needs an id');
    KS.labs[def.id] = def;
    return def;
  };
  KS.startLab = startLab;
  KS.autotest = autotest;
  KS.labRuntime = { makeEnv: makeEnv, podIsReady: podIsReady, resolveKind: resolveKind, LabRun: LabRun, applyDirect: applyDirect, evaluate: evaluate };
})();
