/*
 * KubeSim loader. In a browser it loads the simulator files in order, then the page's lab
 * (data-lab, relative to the page), then fires "kubesim:ready" on document. Under gjs (no
 * document) it only publishes the file list for dev/gjs/run.js. The list is fixed: see docs/engine.md.
 */
(function () {
  'use strict';

  var FILES = [
    'util.js', 'yaml.js', 'images.js', 'cluster.js', 'controllers.js', 'network.js',
    'kubectl.js', 'kubectl-get.js', 'kubectl-write.js', 'kubectl-misc.js',
    'shell.js', 'builtins.js', 'session.js', 'lab-runtime.js',
    'tools/minikube.js', 'tools/docker.js', 'tools/helm.js', 'tools/trivy.js', 'tools/cosign.js',
    'cel.js', 'tools/kyverno.js', 'tools/security.js', 'tools/gateway.js', 'tools/observability.js',
    'tools/gitops.js', 'tools/falco.js',
    'ui/terminal.js', 'ui/editor.js', 'ui/lab-ui.js',
  ];

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  globalThis.KUBESIM_FILES = FILES.slice();

  // Shared registries, created here so every file can register at load time in any order.
  function registry() {
    var map = Object.create(null);
    return {
      register: function (name, value, meta) { map[name] = meta ? { value: value, meta: meta } : { value: value, meta: {} }; },
      get: function (name) { return map[name] ? map[name].value : undefined; },
      meta: function (name) { return map[name] ? map[name].meta : undefined; },
      has: function (name) { return Object.prototype.hasOwnProperty.call(map, name); },
      list: function () { return Object.keys(map).sort(); },
    };
  }
  KS.commands = KS.commands || registry();      // register(name, handler, { summary, complete, containerOnly, hostOnly })
  KS.addons = KS.addons || registry();          // register(name, { install(cluster), uninstall(cluster), defaultEnabled })
  KS.remote = KS.remote || (function () {       // fake internet: register(url, textOrFn), fetch(url) -> string | null
    var r = registry();
    return {
      register: function (url, textOrFn) { r.register(url, textOrFn); },
      has: function (url) { return r.has(url); },
      fetch: function (url) {
        var v = r.get(url);
        if (v === undefined) return null;
        return typeof v === 'function' ? v(url) : v;
      },
      list: r.list,
    };
  })();
  KS.charts = KS.charts || registry();          // register('repo/chart', chartDef) - see docs/engine.md §6
  KS.clusterHooks = KS.clusterHooks || [];      // functions(cluster) run at the end of every Cluster constructor
  KS.labs = KS.labs || {};
  KS.defineLab = KS.defineLab || function (def) { KS.labs[def.id] = def; return def; };

  if (typeof document === 'undefined') return;

  var me = document.currentScript;
  var base = me.src.replace(/[^/]*$/, '');
  var urls = FILES.map(function (f) { return base + f; });
  var lab = me.getAttribute('data-lab');
  if (lab) urls.push(new URL(lab, document.baseURI).href);

  var failed = [];
  var pending = urls.length;
  urls.forEach(function (url) {
    var s = document.createElement('script');
    s.src = url;
    s.async = false;
    s.onload = done;
    s.onerror = function () {
      failed.push(url);
      console.error('KubeSim: failed to load ' + url);
      done();
    };
    document.head.appendChild(s);
  });

  function done() {
    pending -= 1;
    if (pending) return;
    globalThis.KubeSim.loaded = failed.length === 0;
    globalThis.KubeSim.loadErrors = failed;
    document.dispatchEvent(new CustomEvent('kubesim:ready', { detail: { failed: failed } }));
  }
})();
