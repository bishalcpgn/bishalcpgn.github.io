/* session.js: owner shell. Worlds (cluster + host filesystem + kubeconfig + history), terminals
 * (prompt, run, interrupt, completion), processes and background jobs, container sub-shells.
 * See docs/engine.md §5.3. */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var SH = KS.shell;

  var HOME = '/home/student';
  var STUDENT = { uid: 1000, gid: 1000, name: 'student', groups: [4, 24, 27, 30, 46, 100, 101, 988] };
  var ROOT = { uid: 0, gid: 0, name: 'root', groups: [0] };
  var STUB_EPOCH = Date.UTC(2026, 11, 7, 9, 0, 0);
  var SHELLS = { sh: 1, bash: 1, ash: 1, dash: 1, zsh: 1 };

  /* ------------------------------------------------------------------ helpers */

  function makeRng(seed) {
    if (KS.util && typeof KS.util.rng === 'function') {
      var r = KS.util.rng(seed);
      return { next: function () { return r.next(); }, int: function (n) { return r.int ? r.int(n) : Math.floor(r.next() * n); } };
    }
    var a = (seed >>> 0) || 1;
    var next = function () {
      a = (a + 0x6d2b79f5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { next: next, int: function (n) { return Math.floor(next() * n); } };
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function rfc1123(ms) {
    var d = new Date(ms);
    return DAYS[d.getUTCDay()] + ', ' + pad2(d.getUTCDate()) + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear() + ' ' +
      pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds()) + ' UTC';
  }
  function flushMicrotasks(n) {
    var p = Promise.resolve();
    for (var i = 0; i < (n || 20); i++) p = p.then(function () {});
    return p;
  }
  function isTermSink(s) { return s instanceof SH.TermSink; }

  /* Minimal YAML emitter, used only when KubeSim.yaml is not available. */
  function miniYaml(v, indent) {
    indent = indent || '';
    if (v === null || v === undefined) return 'null';
    if (typeof v !== 'object') return typeof v === 'string' ? (v === '' || /[:#{}\[\],&*?|<>=!%@`'"]|^\s|\s$|^(true|false|null|\d+)$/.test(v) ? JSON.stringify(v) : v) : String(v);
    if (Array.isArray(v)) {
      if (!v.length) return '[]';
      return '\n' + v.map(function (x) {
        var body = miniYaml(x, indent + '  ');
        return indent + '- ' + (body[0] === '\n' ? body.replace(/^\n\s*/, '') : body);
      }).join('\n');
    }
    var keys = Object.keys(v);
    if (!keys.length) return '{}';
    return '\n' + keys.map(function (k) {
      var body = miniYaml(v[k], indent + '  ');
      return indent + k + ':' + (body[0] === '\n' ? body : ' ' + body);
    }).join('\n');
  }
  function yamlStringify(obj) {
    if (KS.yaml && typeof KS.yaml.stringify === 'function') return KS.yaml.stringify(obj);
    return miniYaml(obj).replace(/^\n/, '') + '\n';
  }
  function yamlParseOne(text) {
    if (KS.yaml && typeof KS.yaml.parse === 'function') return (KS.yaml.parse(text) || [])[0];
    return JSON.parse(text);
  }

  /* ------------------------------------------------------------------ stub cluster (until KubeSim.Cluster exists) */

  function StubCluster(opts) {
    this.options = Object.assign({ nodes: 1, seed: 1 }, opts || {});
    this.time = STUB_EPOCH;
    this.started = this.options.started !== false;
    this.server = 'https://192.168.49.2:8443';
    this.listeners = {};
    this.stub = true;
  }
  StubCluster.prototype.now = function () { return this.time; };
  StubCluster.prototype.tick = function (ms) { this.time += Math.max(0, ms || 0); };
  StubCluster.prototype.settle = function () {};
  StubCluster.prototype.on = function (evt, fn) {
    var l = this.listeners[evt] = this.listeners[evt] || [];
    l.push(fn);
    return function () { var i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); };
  };
  StubCluster.prototype.emit = function (evt, payload) { (this.listeners[evt] || []).slice().forEach(function (fn) { fn(payload); }); };
  StubCluster.prototype.find = function () { return null; };
  StubCluster.prototype.all = function () { return []; };

  function makeCluster(opt, world) {
    if (opt && typeof opt.now === 'function' && typeof opt.tick === 'function') return opt;
    var o = Object.assign({ seed: 1 }, opt || {});
    if (typeof KS.Cluster === 'function') {
      try { return new KS.Cluster(o); }
      catch (e) {
        world.clusterError = e;
        if (globalThis.console && typeof console.warn === 'function') console.warn('KubeSim: the cluster failed to start (' + ((e && e.message) || e) + '); the terminal runs without it.');
      }
    }
    return new StubCluster(o);
  }

  /* ------------------------------------------------------------------ kubeconfig */

  function emptyKubeconfig() {
    return { apiVersion: 'v1', clusters: [], contexts: [], 'current-context': '', kind: 'Config', preferences: {}, users: [] };
  }
  function minikubeKubeconfig(world, profile) {
    var name = profile || 'minikube', c = world.cluster, stamp = rfc1123(c.now());
    var version = KS.versions.minikube;
    var ext = function (n) { return [{ extension: { 'last-update': stamp, provider: 'minikube.sigs.k8s.io', version: version }, name: n }]; };
    return {
      cluster: { cluster: { 'certificate-authority': HOME + '/.minikube/ca.crt', extensions: ext('cluster_info'), server: c.server || 'https://192.168.49.2:8443' }, name: name },
      context: { context: { cluster: name, extensions: ext('context_info'), namespace: 'default', user: name }, name: name },
      user: { name: name, user: { 'client-certificate': HOME + '/.minikube/profiles/' + name + '/client.crt', 'client-key': HOME + '/.minikube/profiles/' + name + '/client.key' } },
    };
  }
  /* Adds (on = true) or removes the minikube cluster/context/user entries in place. */
  function setMinikubeContext(world, on, profile) {
    var kc = world.kubeconfig, name = profile || 'minikube';
    ['clusters', 'contexts', 'users'].forEach(function (k) {
      if (!Array.isArray(kc[k])) kc[k] = [];
      kc[k] = kc[k].filter(function (e) { return e.name !== name; });
    });
    if (on) {
      var e = minikubeKubeconfig(world, name);
      kc.clusters.push(e.cluster);
      kc.contexts.push(e.context);
      kc.users.push(e.user);
      kc['current-context'] = name;
      seedMinikubeHome(world, name);
    } else if (kc['current-context'] === name) kc['current-context'] = '';
    return kc;
  }
  function replaceInPlace(target, src) {
    Object.keys(target).forEach(function (k) { delete target[k]; });
    Object.assign(target, src);
  }
  var PEM = '-----BEGIN CERTIFICATE-----\nMIIDBjCCAe6gAwIBAgIBATANBgkqhkiG9w0BAQsFADAVMRMwEQYDVQQDEwptaW5p\na3ViZUNBMB4XDTI2MTEyMjA5MDAwMFoXDTM2MTEyMDA5MDAwMFowFTETMBEGA1UE\n-----END CERTIFICATE-----\n';
  function seedMinikubeHome(world, name) {
    var fs = world.hostFs, owner = { uid: 1000, gid: 1000 };
    if (fs.stat(HOME + '/.minikube/ca.crt')) return;
    fs.seed(HOME + '/.minikube/ca.crt', PEM, Object.assign({ mode: 0o644 }, owner));
    fs.seed(HOME + '/.minikube/profiles/' + name + '/client.crt', PEM, Object.assign({ mode: 0o644 }, owner));
    fs.seed(HOME + '/.minikube/profiles/' + name + '/client.key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAu3kubelab0secret0key0material0not0real0AAAAAAAAAAAA\n-----END RSA PRIVATE KEY-----\n', Object.assign({ mode: 0o600 }, owner));
  }

  /* ------------------------------------------------------------------ host filesystem */

  var BASHRC = [
    '# ~/.bashrc: executed by bash(1) for non-login shells.',
    '# see /usr/share/doc/bash/examples/startup-files (in the package bash-doc)',
    '# for examples', '',
    "# don't put duplicate lines or lines starting with space in the history.",
    '# See bash(1) for more options', 'HISTCONTROL=ignoreboth', '',
    "# append to the history file, don't overwrite it", 'shopt -s histappend', '',
    '# for setting history length see HISTSIZE and HISTFILESIZE in bash(1)', 'HISTSIZE=1000', 'HISTFILESIZE=2000', '',
    '# enable color support of ls and also add handy aliases',
    "alias ls='ls --color=auto'", "alias grep='grep --color=auto'", "alias fgrep='fgrep --color=auto'", "alias egrep='egrep --color=auto'", '',
    '# some more ls aliases', "alias ll='ls -alF'", "alias la='ls -A'", "alias l='ls -CF'", '',
  ].join('\n');
  var PROFILE = [
    '# ~/.profile: executed by the command interpreter for login shells.',
    '# This file is not read by bash(1), if ~/.bash_profile or ~/.bash_login', '# exists.', '',
    '# if running bash', 'if [ -n "$BASH_VERSION" ]; then', '    # include .bashrc if it exists',
    '    if [ -f "$HOME/.bashrc" ]; then', '\t. "$HOME/.bashrc"', '    fi', 'fi', '',
    "# set PATH so it includes user's private bin if it exists", 'if [ -d "$HOME/bin" ] ; then', '    PATH="$HOME/bin:$PATH"', 'fi', '',
    "# set PATH so it includes user's private bin if it exists", 'if [ -d "$HOME/.local/bin" ] ; then', '    PATH="$HOME/.local/bin:$PATH"', 'fi', '',
  ].join('\n');
  var BASH_LOGOUT = '# ~/.bash_logout: executed by bash(1) when login shell exits.\n\n# when leaving the console clear the screen to increase privacy\n\nif [ "$SHLVL" = 1 ]; then\n    [ -x /usr/bin/clear_console ] && /usr/bin/clear_console -q\nfi\n';
  var ETC = {
    '/etc/hostname': 'kubelab\n',
    '/etc/hosts': '127.0.0.1 localhost\n127.0.1.1 kubelab\n\n# The following lines are desirable for IPv6 capable hosts\n::1     ip6-localhost ip6-loopback\nfe00::0 ip6-localnet\nff00::0 ip6-mcastprefix\nff02::1 ip6-allnodes\nff02::2 ip6-allrouters\n',
    '/etc/resolv.conf': '# This is /run/systemd/resolve/stub-resolv.conf managed by man:systemd-resolved(8).\n# Do not edit.\nnameserver 127.0.0.53\noptions edns0 trust-ad\nsearch .\n',
    '/etc/os-release': 'PRETTY_NAME="Ubuntu 24.04.3 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nVERSION="24.04.3 LTS (Noble Numbat)"\nVERSION_CODENAME=noble\nID=ubuntu\nID_LIKE=debian\nHOME_URL="https://www.ubuntu.com/"\nSUPPORT_URL="https://help.ubuntu.com/"\nBUG_REPORT_URL="https://bugs.launchpad.net/ubuntu/"\nPRIVACY_POLICY_URL="https://www.ubuntu.com/legal/terms-and-policies/privacy-policy"\nUBUNTU_CODENAME=noble\nLOGO=ubuntu-logo\n',
    '/etc/passwd': 'root:x:0:0:root:/root:/bin/bash\ndaemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin\nbin:x:2:2:bin:/bin:/usr/sbin/nologin\nsys:x:3:3:sys:/dev:/usr/sbin/nologin\nsync:x:4:65534:sync:/bin:/bin/sync\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\nsystemd-network:x:998:998:systemd Network Management:/:/usr/sbin/nologin\nmessagebus:x:100:102::/nonexistent:/usr/sbin/nologin\nsshd:x:101:65534::/run/sshd:/usr/sbin/nologin\nstudent:x:1000:1000:Kubernetes Labs:/home/student:/bin/bash\n',
    '/etc/group': 'root:x:0:\nadm:x:4:syslog,student\ncdrom:x:24:student\nsudo:x:27:student\ndip:x:30:student\nshadow:x:42:\nplugdev:x:46:student\nusers:x:100:student\nlxd:x:101:student\ndocker:x:988:student\nstudent:x:1000:\n',
    '/etc/shadow': 'root:*:20412:0:99999:7:::\nstudent:$y$j9T$kubelab$notarealhash:20412:0:99999:7:::\n',
    '/etc/lsb-release': 'DISTRIB_ID=Ubuntu\nDISTRIB_RELEASE=24.04\nDISTRIB_CODENAME=noble\nDISTRIB_DESCRIPTION="Ubuntu 24.04.3 LTS"\n',
  };
  function seedHostFs(world, files) {
    var fs = world.hostFs, owner = { uid: 1000, gid: 1000 };
    ['/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/media', '/mnt', '/opt', '/proc', '/run', '/sbin', '/srv', '/sys', '/usr', '/usr/bin', '/usr/local', '/usr/local/bin', '/usr/sbin', '/usr/share', '/var', '/var/lib', '/var/log', '/var/tmp']
      .forEach(function (d) { fs.seedDir(d, { mode: 0o755 }); });
    fs.seedDir('/tmp', { mode: 0o1777 });
    fs.seedDir('/var/tmp', { mode: 0o1777 });
    fs.seedDir('/root', { mode: 0o700 });
    Object.keys(ETC).forEach(function (p) { fs.seed(p, ETC[p], { mode: 0o644 }); });
    fs.chmod('/etc/shadow', 0o640);
    fs.chown('/etc/shadow', 0, 42);
    fs.seed('/dev/null', '', { mode: 0o666 });
    fs.seedDir(HOME, Object.assign({ mode: 0o750 }, owner));
    fs.seed(HOME + '/.bashrc', BASHRC, Object.assign({ mode: 0o644 }, owner));
    fs.seed(HOME + '/.profile', PROFILE, Object.assign({ mode: 0o644 }, owner));
    fs.seed(HOME + '/.bash_logout', BASH_LOGOUT, Object.assign({ mode: 0o644 }, owner));
    fs.seedDir(HOME + '/.kube', Object.assign({ mode: 0o750 }, owner));
    fs.defineFile(HOME + '/.kube/config', {
      exists: function () {
        var kc = world.kubeconfig;
        return !!kc && ((kc.clusters || []).length + (kc.contexts || []).length + (kc.users || []).length > 0 || world.kubeconfigWritten);
      },
      get: function () { return yamlStringify(world.kubeconfig); },
      set: function (text) {
        world.kubeconfigWritten = true;
        try {
          var obj = yamlParseOne(text);
          if (obj && typeof obj === 'object') replaceInPlace(world.kubeconfig, obj);
          else replaceInPlace(world.kubeconfig, emptyKubeconfig());
          world.kubeconfigError = null;
        } catch (e) { world.kubeconfigError = e; }
        return null;
      },
      remove: function () { world.kubeconfigWritten = false; replaceInPlace(world.kubeconfig, emptyKubeconfig()); },
    }, Object.assign({ mode: 0o600 }, owner));
    Object.keys(files || {}).forEach(function (rel) {
      var path = SH.resolvePath(HOME, rel, HOME);
      var dir = SH.dirname(path);
      fs.makeDir(dir, { parents: true, user: { uid: 1000, gid: 1000, bypass: true } });
      fs.writeFile(path, String(files[rel]), { user: { uid: 1000, gid: 1000, bypass: true }, mode: /\.sh$/.test(path) ? 0o775 : 0o664 });
    });
  }

  /* ------------------------------------------------------------------ processes */

  function Proc(world, opts) {
    this.world = world;
    this.background = !!(opts && opts.background);
    this.interrupted = false;
    this.dead = false;
    this.signal = null;
    this.waiters = [];
  }
  Proc.prototype.interrupt = function (sig) {
    if (this.interrupted) return;
    this.interrupted = true;
    this.signal = sig || 'INT';
    var w = this.waiters;
    this.waiters = [];
    w.forEach(function (fn) { try { fn(); } catch (e) { /* listener errors must not stop the signal */ } });
  };
  Proc.prototype.onInterrupt = function (fn) {
    if (this.interrupted) { fn(); return function () {}; }
    var w = this.waiters;
    w.push(fn);
    return function () { var i = w.indexOf(fn); if (i >= 0) w.splice(i, 1); };
  };
  Proc.prototype.sleep = function (ms) { return this.world.sleepFor(ms, this); };
  Proc.prototype.waitForInterrupt = function () {
    var self = this;
    if (this.interrupted) return Promise.resolve();
    if (!this.world.realtime && !this.background && this.deadline != null) {
      return this.world.sleepFor(Math.max(0, this.deadline - this.world.cluster.now()), this).then(function () {});
    }
    if (!this.world.realtime && !this.background) return Promise.resolve();
    return new Promise(function (res) { self.onInterrupt(res); });
  };

  /* ------------------------------------------------------------------ world */

  function World(opts) {
    opts = opts || {};
    var self = this;
    this.realtime = opts.realtime !== false;
    this.listeners = {};
    this.history = [];
    this.commandLog = [];
    this.terminals = [];
    this.timers = [];
    this.destroyed = false;
    this.termCounter = 0;
    this.pidCounter = 4241;
    this.rng = makeRng((opts.cluster && opts.cluster.seed) || opts.seed || 1);
    this.cluster = makeCluster(opts.cluster, this);
    this.kubeconfig = emptyKubeconfig();
    this.hostFs = new SH.FS({
      now: function () { return self.cluster.now(); },
      onChange: function (ev) { self.emit('fs', ev); },
      users: { 0: 'root', 1000: 'student' },
      groups: { 0: 'root', 42: 'shadow', 1000: 'student' },
    });
    this.fs = new SH.FsView(this.hostFs, HOME, HOME, { uid: 1000, gid: 1000, name: 'student', bypass: true });
    seedHostFs(this, opts.files);
    if (this.cluster.started !== false) setMinikubeContext(this, true);
    this.unsubs = [];
    if (typeof this.cluster.on === 'function') {
      ['change', 'event'].forEach(function (evt) {
        var off = self.cluster.on(evt, function (p) { self.emit(evt, p); });
        if (typeof off === 'function') self.unsubs.push(off);
      });
    }
    if (this.realtime) this.startTicker();
  }
  World.prototype.on = function (evt, fn) {
    var l = this.listeners[evt] = this.listeners[evt] || [];
    l.push(fn);
    return function () { var i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); };
  };
  World.prototype.emit = function (evt, payload) {
    (this.listeners[evt] || []).slice().forEach(function (fn) {
      try { fn(payload); } catch (e) { /* a broken listener must not break the shell */ }
    });
  };
  World.prototype.random = function (n) { return this.rng.int(n); };
  World.prototype.nextPid = function () { this.pidCounter += 1 + this.rng.int(3); return this.pidCounter; };
  World.prototype.hex = function (n) { var s = ''; while (s.length < n) s += this.rng.int(16).toString(16); return s; };
  World.prototype.yieldTurn = function () {
    if (this.realtime) return new Promise(function (r) { setTimeout(r, 0); });
    return Promise.resolve();
  };
  World.prototype.openTerminal = function (opts) {
    var term = new Terminal(this, opts || {});
    this.terminals.push(term);
    return term;
  };
  World.prototype._nextTimer = function () {
    var best = null;
    this.timers.forEach(function (t) { if (!best || t.at < best.at) best = t; });
    return best;
  };
  World.prototype._tickTo = function (t) {
    var d = t - this.cluster.now();
    if (d > 0) this.cluster.tick(d);
    var due = this.timers.filter(function (x) { return x.at <= t; });
    this.timers = this.timers.filter(function (x) { return x.at > t; });
    due.sort(function (a, b) { return a.at - b.at; }).forEach(function (x) { x.fire(); });
    this.emit('tick', { now: this.cluster.now() });
  };
  /* Advance simulated time (headless driver, tests, autotest; the realtime ticker in browsers). */
  World.prototype.tick = function (ms) {
    if (this.destroyed || !(ms > 0)) return;
    var end = this.cluster.now() + ms;
    for (var guard = 0; guard < 100000; guard++) {
      var t = this._nextTimer();
      if (!t || t.at > end) break;
      this._tickTo(t.at);
    }
    this._tickTo(end);
  };
  World.prototype._advanceHeadless = async function (ms) {
    var end = this.cluster.now() + ms;
    for (var guard = 0; guard < 100000; guard++) {
      var t = this._nextTimer();
      if (!t || t.at > end) break;
      this._tickTo(t.at);
      await flushMicrotasks(30);
    }
    this._tickTo(end);
  };
  /* ctx.sleep: realtime waits for real; headless foreground advances the clock at once;
   * headless background jobs park on a simulated-time timer driven by world.tick. */
  World.prototype.sleepFor = function (ms, proc) {
    var self = this;
    ms = Math.max(0, Number(ms) || 0);
    if (proc.interrupted || this.destroyed) return Promise.resolve(false);
    if (this.realtime) {
      return new Promise(function (resolve) {
        var done = false, off = function () {};
        var id = setTimeout(function () { if (!done) { done = true; off(); resolve(true); } }, ms);
        off = proc.onInterrupt(function () { if (!done) { done = true; clearTimeout(id); resolve(false); } });
      });
    }
    if (proc.background) {
      return new Promise(function (resolve) {
        var off = function () {};
        var timer = { at: self.cluster.now() + ms, fire: function () { off(); resolve(!proc.interrupted); } };
        off = proc.onInterrupt(function () {
          self.timers = self.timers.filter(function (x) { return x !== timer; });
          resolve(false);
        });
        self.timers.push(timer);
      });
    }
    if (proc.deadline != null && this.cluster.now() + ms >= proc.deadline) {
      return this._advanceHeadless(Math.max(0, proc.deadline - this.cluster.now())).then(function () { proc.interrupt('TERM'); return false; });
    }
    return this._advanceHeadless(ms).then(function () { return !proc.interrupted; });
  };
  World.prototype.startTicker = function () {
    var self = this;
    var step = function () {
      if (self.destroyed) return;
      try { self.tick(200); } catch (e) { self.lastError = e; }
      self.tickTimer = setTimeout(step, 200);
    };
    this.tickTimer = setTimeout(step, 200);
  };
  World.prototype.destroy = function () {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.terminals.forEach(function (t) { t.destroy(); });
    this.unsubs.forEach(function (off) { try { off(); } catch (e) { /* ignore */ } });
    this.timers.forEach(function (t) { t.fire(); });
    this.timers = [];
    this.emit('destroy', {});
  };
  World.prototype.logCommand = function (entry) {
    this.commandLog.push(entry);
    if (this.commandLog.length > 5000) this.commandLog.splice(0, 1000);
  };

  /* ------------------------------------------------------------------ containers */

  var BASE_GNU = ('ls cat echo env id whoami hostname touch rm mkdir rmdir df mount umount pwd sleep date head tail grep egrep fgrep ' +
    'sed awk wc sort uniq cut tr tee xargs mv cp ln chmod chown uname printf true false test [ seq base64 find du basename ' +
    'dirname readlink realpath stat yes nproc timeout expr kill which clear tar gzip gunzip more sh').split(' ');
  var BASE_BUSYBOX = ('ls cat echo env id whoami hostname ps touch rm mkdir rmdir df mount umount pwd sleep date head tail grep egrep ' +
    'fgrep sed awk wc sort uniq cut tr tee xargs mv cp ln chmod chown uname printf true false test [ seq base64 find du free top ' +
    'vi wget nc nslookup ping netstat ifconfig ip route kill which more less basename dirname readlink realpath stat yes nproc ' +
    'timeout expr clear tar gzip gunzip unzip diff watch sh ash').split(' ');

  function imageRef(view) {
    var im = view.image || {};
    return String(im.ref || ((im.repo || '') + ':' + (im.tag || '')));
  }
  function detectUserland(view) {
    var def = (view.image && view.image.def) || {};
    if (def.userland) return def.userland;
    if (def.os) return /alpine|busybox/.test(def.os) ? 'busybox' : 'gnu';
    if (/busybox|alpine|curlimages\/curl|netshoot|podinfo|hello-app/.test(imageRef(view))) return 'busybox';
    return view.shell === 'sh' ? 'busybox' : 'gnu';
  }
  function toList(t) {
    if (!t) return [];
    if (Array.isArray(t)) return t.slice();
    if (typeof t.forEach === 'function') { var out = []; t.forEach(function (x) { out.push(x); }); return out; }
    return Object.keys(t);
  }
  function computeTools(view, userland) {
    var set = new Set(toList(view.tools)), ref = imageRef(view);
    var comprehensive = set.has('ls') || set.has('cat');
    if (!view.shell && !comprehensive) return set;
    if (!comprehensive) (userland === 'busybox' ? BASE_BUSYBOX : BASE_GNU).forEach(function (t) { set.add(t); });
    if (view.shell === 'bash') set.add('bash');
    if (view.shell) set.add('sh');
    if (!comprehensive) {
      if (/alpine|curlimages|netshoot|podinfo/.test(ref)) set.add('apk');
      else if (userland === 'gnu' && !/mysql/.test(ref)) ['apt', 'apt-get', 'dpkg'].forEach(function (t) { set.add(t); });
      if (/redis/.test(ref)) { set.add('redis-cli'); set.add('redis-server'); }
    }
    return set;
  }
  function normUser(u) {
    u = u || {};
    var uid = u.uid != null ? Number(u.uid) : 0;
    var name = u.name !== undefined ? u.name : (uid === 0 ? 'root' : null);
    return { uid: uid, gid: u.gid != null ? Number(u.gid) : (uid === 0 ? 0 : uid), name: name || null, groups: u.groups || null, home: u.home || null };
  }
  function podOf(view) { return view.pod || {}; }
  function podMeta(view) { return podOf(view).metadata || {}; }
  function containerSpec(view) {
    var spec = podOf(view).spec || {}, all = (spec.containers || []).concat(spec.initContainers || [], spec.ephemeralContainers || []);
    for (var i = 0; i < all.length; i++) if (all[i].name === view.containerName) return all[i];
    return (spec.containers || [])[0] || {};
  }
  function volumeMounts(view) {
    var spec = podOf(view).spec || {}, c = containerSpec(view), vols = {};
    (spec.volumes || []).forEach(function (v) { vols[v.name] = v; });
    var mounts = (c.volumeMounts || []).map(function (m) {
      var v = vols[m.name] || {};
      var type = v.configMap ? 'configMap' : v.secret ? 'secret' : v.emptyDir ? 'emptyDir' : v.persistentVolumeClaim ? 'pvc' :
        v.hostPath ? 'hostPath' : v.projected ? 'projected' : v.downwardAPI ? 'downwardAPI' : 'other';
      var ro = !!m.readOnly || ['configMap', 'secret', 'projected', 'downwardAPI'].indexOf(type) >= 0;
      return { path: m.mountPath, name: m.name, type: type, readOnly: ro, medium: v.emptyDir && v.emptyDir.medium, claim: v.persistentVolumeClaim && v.persistentVolumeClaim.claimName };
    });
    var sa = '/var/run/secrets/kubernetes.io/serviceaccount';
    if (spec.automountServiceAccountToken !== false && !mounts.some(function (m) { return m.path === sa; })) {
      mounts.push({ path: sa, name: 'kube-api-access', type: 'projected', readOnly: true });
    }
    return mounts;
  }
  function readOnlyRoot(view) {
    var sc = containerSpec(view).securityContext || {};
    return !!sc.readOnlyRootFilesystem;
  }
  function k8sHosts(view) {
    var ip = (podOf(view).status || {}).podIP || '10.244.0.5';
    return '# Kubernetes-managed hosts file.\n127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\nfe00::0\tip6-localnet\nfe00::0\tip6-mcastprefix\nfe00::1\tip6-allnodes\nfe00::2\tip6-allrouters\n' +
      ip + '\t' + (view.hostname || podMeta(view).name || 'pod') + '\n';
  }
  function resolvConf(view) {
    var ns = podMeta(view).namespace || 'default';
    return 'nameserver 10.96.0.10\nsearch ' + ns + '.svc.cluster.local svc.cluster.local cluster.local\noptions ndots:5\n';
  }
  var OS_RELEASE = {
    alpine: 'NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.22.2\nPRETTY_NAME="Alpine Linux v3.22"\nHOME_URL="https://alpinelinux.org/"\nBUG_REPORT_URL="https://gitlab.alpinelinux.org/alpine/aports/-/issues"\n',
    busybox: null,
    ubuntu: ETC['/etc/os-release'],
    debian: 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nNAME="Debian GNU/Linux"\nVERSION_ID="12"\nVERSION="12 (bookworm)"\nVERSION_CODENAME=bookworm\nID=debian\nHOME_URL="https://www.debian.org/"\nSUPPORT_URL="https://www.debian.org/support"\nBUG_REPORT_URL="https://bugs.debian.org/"\n',
  };
  function osFamily(view) {
    var ref = imageRef(view);
    if (/^busybox|\/busybox/.test(ref)) return 'busybox';
    if (/alpine|curlimages|netshoot|podinfo|hello-app/.test(ref)) return 'alpine';
    if (/ubuntu/.test(ref)) return 'ubuntu';
    return 'debian';
  }
  function containerFallback(view, frame) {
    return function (path) {
      switch (path) {
        case '/etc/hostname': return frame.hostname + '\n';
        case '/etc/hosts': return k8sHosts(view);
        case '/etc/resolv.conf': return resolvConf(view);
        case '/etc/os-release': return OS_RELEASE[osFamily(view)] || null;
      }
      return null;
    };
  }
  function nonRootWriteRule(view, frame) {
    var mounts = volumeMounts(view), def = (view.image && view.image.def) || {};
    var under = function (path, base) { return path === base || path.indexOf(base.replace(/\/$/, '') + '/') === 0; };
    return function (path, opts, st) {
      var mount = null;
      mounts.forEach(function (m) { if (under(path, m.path) && (!mount || m.path.length > mount.path.length)) mount = m; });
      if (mount) return mount.readOnly ? 'EROFS' : null;
      if (readOnlyRoot(view)) return 'EROFS';
      if (frame.user.uid === 0) return null;
      if (st && st.uid === frame.user.uid) return null;
      if (/^\/(tmp|var\/tmp|dev\/shm)(\/|$)/.test(path)) return null;
      if (frame.home && frame.home !== '/' && under(path, frame.home)) return null;
      if ((def.writablePaths || []).some(function (p) { return under(path, p); })) return null;
      return 'EACCES';
    };
  }
  function emitRuntime(world, frame, ev) {
    var c = world.cluster;
    if (!c || typeof c.emit !== 'function') return;
    var src = frame.source || {};
    var payload = Object.assign({
      namespace: src.namespace, pod: src.pod, container: frame.view ? frame.view.containerName : undefined,
      user: frame.user.name || String(frame.user.uid), uid: frame.user.uid, tty: !!frame.tty,
      command: frame.meta.current || '', image: frame.view ? imageRef(frame.view) : undefined,
    }, ev);
    try { c.emit('runtime', payload); } catch (e) { world.lastError = e; }
  }
  function containerEnv(view, user, tty) {
    var env = { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOSTNAME: view.hostname || podMeta(view).name || 'localhost' };
    Object.keys(view.env || {}).forEach(function (k) { env[k] = String(view.env[k]); });
    if (tty) env.TERM = 'xterm';
    if (!env.HOME) env.HOME = user.uid === 0 ? '/root' : (user.home || '/');
    return env;
  }
  function containerFrame(term, view, shellName, opts) {
    opts = opts || {};
    var world = term.world, userland = detectUserland(view);
    var shell = shellName === 'bash' ? 'bash' : (userland === 'busybox' ? 'ash' : 'dash');
    var user = normUser(view.user), env = containerEnv(view, user, opts.tty);
    var meta = podMeta(view);
    var frame = new SH.Frame({
      kind: 'container', cwd: view.workingDir || '/', home: env.HOME, user: user,
      hostname: view.hostname || meta.name || 'localhost', env: env, shell: shell, userland: userland,
      source: view.source || { kind: 'pod', namespace: meta.namespace || 'default', pod: meta.name },
      view: view, tools: computeTools(view, userland), argv0: shell === 'bash' ? 'bash' : 'sh', pid: 1 + world.random(40) + 6,
    });
    frame.tty = !!opts.tty;
    frame.fs = new SH.RawFs(view.fs, {
      fallback: containerFallback(view, frame),
      fallbackDirs: { '/etc': ['hostname', 'hosts', 'resolv.conf'] },
      onRead: function (path) { emitRuntime(world, frame, { type: 'open_read', path: path }); },
      onWrite: function (path) { emitRuntime(world, frame, { type: 'open_write', path: path }); },
      canWrite: nonRootWriteRule(view, frame),
    });
    frame.onExec = function (argv, ex, res) {
      frame.meta.current = argv.join(' ');
      emitRuntime(world, frame, { type: 'spawn', command: argv.join(' '), argv: argv.slice(), path: res.path || null, dropped: !!res.dropped, parent: frame.shell });
    };
    return frame;
  }
  function containerHas(frame, cmd) {
    var name = SH.basename(cmd);
    if (cmd.indexOf('/') >= 0) {
      var r = frame.resolvePath(cmd);
      return !r.error && !r.notFound;
    }
    return frame.tools.has(name) || !!frame.binaryOnPath(name);
  }
  function ociNotFound(world, cmd) {
    var why = cmd.indexOf('/') >= 0 ? 'exec: "' + cmd + '": stat ' + cmd + ': no such file or directory' : 'exec: "' + cmd + '": executable file not found in $PATH';
    return 'error: Internal error occurred: Internal error occurred: error executing command in container: failed to exec in container: failed to start exec "' +
      world.hex(64) + '": OCI runtime exec failed: exec failed: unable to start container process: ' + why + ': unknown';
  }
  /* Failures before the exec starts are thrown in kubectl's error shape ({ kubectl, text, code }) so
   * kubectl prints them verbatim instead of adding "command terminated with exit code 1". */
  function execError(text) { return { kubectl: true, execError: true, text: text, code: 1, message: text }; }
  function formatApiError(res) {
    if (!res) return 'error: unable to upgrade connection: container not found';
    var st = res.status || {}, msg = st.message || res.message || res.error || 'unable to upgrade connection: container not found';
    if (/^(error:|Error from server)/.test(msg)) return msg;
    if (st.reason && st.code) return 'Error from server (' + st.reason + '): ' + msg;
    return 'error: ' + msg;
  }

  /* ------------------------------------------------------------------ terminal */

  var JOB_STATUS_WIDTH = 24;

  function Terminal(world, opts) {
    this.world = world;
    this.id = ++world.termCounter;
    this.opts = opts;
    this.quiet = !!opts.quiet;
    this.realtime = world.realtime;
    this.listeners = {};
    this.history = [];
    this.jobs = [];
    this.io = null;
    this.fg = null;
    this.capture = null;
    this.currentRun = null;
    this.destroyed = false;
    var host = new SH.Frame({
      kind: 'host', fs: world.hostFs, cwd: HOME, home: HOME, user: STUDENT, hostname: 'kubelab',
      env: {
        SHELL: '/bin/bash', PWD: HOME, LOGNAME: 'student', HOME: HOME, LANG: 'C.UTF-8', TERM: 'xterm-256color', USER: 'student', SHLVL: '1',
        PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin',
      },
      locals: { BASH_VERSION: '5.2.21(1)-release', HOSTNAME: 'kubelab', PS1: '\\[\\e]0;\\u@\\h: \\w\\a\\]${debian_chroot:+($debian_chroot)}\\[\\033[01;32m\\]\\u@\\h\\[\\033[00m\\]:\\[\\033[01;34m\\]\\w\\[\\033[00m\\]\\$ ' },
      shell: 'bash', userland: 'gnu', source: { kind: 'host' }, colorPrompt: true, argv0: '-bash', pid: world.nextPid(), interactive: true,
    });
    this.frames = [host];
    var self = this;
    this.ready = this.init();
    this.ready.catch(function (e) { self.world.lastError = e; });
  }
  Object.defineProperty(Terminal.prototype, 'frame', { get: function () { return this.frames[this.frames.length - 1]; } });
  Terminal.prototype.init = async function () {
    var rc = this.world.hostFs.readFile(HOME + '/.bashrc');
    if (!rc.ok) return;
    var was = this.quiet;
    this.quiet = true;
    var proc = new Proc(this.world, {}), sink = new SH.BufferSink();
    try { await SH.runSource(rc.data, { frame: this.frames[0], term: this, proc: proc, stdin: null, fds: { 1: sink, 2: sink } }, { catchExit: true }); }
    finally { this.quiet = was; this.frames[0].status = 0; }
  };
  Terminal.prototype.on = function (evt, fn) {
    var l = this.listeners[evt] = this.listeners[evt] || [];
    l.push(fn);
    return function () { var i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); };
  };
  Terminal.prototype.emit = function (evt, payload) {
    (this.listeners[evt] || []).slice().forEach(function (fn) { try { fn(payload); } catch (e) { /* ignore */ } });
  };
  Terminal.prototype.prompt = function () { return this.frame.prompt(); };
  Terminal.prototype.isComplete = function (buffer) { return SH.isComplete(String(buffer == null ? '' : buffer)); };
  Terminal.prototype.yieldTurn = function () { return this.world.yieldTurn(); };
  Terminal.prototype.emitLine = function (line, stream, proc) {
    if (proc && proc.dead) return;
    if (this.capture) this.capture.push(SH.toText(line));
    if (this.io && typeof this.io.write === 'function') {
      try { this.io.write(line); } catch (e) { this.world.lastError = e; }
    }
  };
  Terminal.prototype.logCommand = function (entry) {
    if (this.quiet) return;
    var f = entry.frame;
    this.world.logCommand({
      text: String(entry.src || entry.argv.join(' ')).trim(), argv: entry.argv.slice(), argvText: entry.argv.join(' '),
      code: entry.code, where: f.kind, host: f.hostname, terminal: this.id, at: this.world.cluster.now(),
    });
  };
  Terminal.prototype.defaultEx = function () {
    var proc = this.fg || new Proc(this.world, {});
    return { frame: this.frame, term: this, proc: proc, stdin: null, fds: { 1: new SH.TermSink(this, 'out', proc), 2: new SH.TermSink(this, 'err', proc) } };
  };
  Terminal.prototype.sessionFor = function (ex) {
    var term = this;
    return {
      terminal: term,
      world: term.world,
      execInContainer: function (target, argv, opts) { return term.execInContainer(target, argv, opts, ex); },
      enterSubshell: function (opts) { return term.enterSubshell(opts, ex); },
      prompt: function () { return term.prompt(); },
      get kubeconfig() { return term.world.kubeconfig; },
    };
  };
  Terminal.prototype.addHistory = function (text) {
    if (this.quiet) return;
    var line = text.replace(/\n+$/, '');
    if (/^\s/.test(line)) return;
    if (this.history[this.history.length - 1] !== line) this.history.push(line);
    if (this.history.length > 1000) this.history.shift();
  };

  function expandHistory(text, hist) {
    var out = '', i = 0, changed = false, inSingle = false;
    while (i < text.length) {
      var c = text[i];
      if (c === "'") { inSingle = !inSingle; out += c; i++; continue; }
      if (c === '\\' && text[i + 1] === '!') { out += '\\!'; i += 2; continue; }
      if (c !== '!' || inSingle) { out += c; i++; continue; }
      var rest = text.slice(i + 1), m, ev = null, len = 0, token = '';
      if (rest[0] === '!') { ev = hist[hist.length - 1]; len = 1; token = '!'; }
      else if (rest[0] === '$') {
        var lastCmd = hist[hist.length - 1];
        if (lastCmd != null) { var ws = lastCmd.trim().split(/\s+/); ev = ws[ws.length - 1]; }
        len = 1; token = '$';
      } else if ((m = /^-?\d+/.exec(rest))) {
        var n = +m[0];
        ev = n < 0 ? hist[hist.length + n] : hist[n - 1];
        len = m[0].length; token = m[0];
      } else if ((m = /^[A-Za-z.\/_][^\s;|&()<>'"]*/.exec(rest))) {
        token = m[0]; len = m[0].length;
        for (var k = hist.length - 1; k >= 0; k--) if (hist[k].indexOf(token) === 0) { ev = hist[k]; break; }
      } else { out += c; i++; continue; }
      if (ev == null) return { error: 'bash: !' + token + ': event not found' };
      out += ev;
      i += 1 + len;
      changed = true;
    }
    return { text: out, changed: changed };
  }

  Terminal.prototype.run = async function (input, io) {
    if (this.world.destroyed || this.destroyed) return 1;
    if (io) this.io = io;
    var proc = new Proc(this.world, {});
    this.fg = proc;
    try { await this.ready; } catch (e) { /* .bashrc problems never block the terminal */ }
    var frame = this.frame, text = String(input == null ? '' : input), self = this;
    if (proc.interrupted) { if (this.fg === proc) this.fg = null; frame.status = 130; return 130; }
    if (!text.trim()) { if (this.fg === proc) this.fg = null; this.reportJobs(); return frame.status; }
    var capture = [];
    this.capture = capture;
    if (frame.shell === 'bash' && text.indexOf('!') >= 0) {
      var hx = expandHistory(text, this.history);
      if (hx.error) { this.emitLine(hx.error, 'err'); this.capture = null; frame.status = 1; this.recordHistory(text, 1, capture, frame); return 1; }
      if (hx.changed) { this.emitLine(hx.text, 'out'); text = hx.text; }
    }
    this.addHistory(text);
    frame.lineNo++;
    var out = new SH.TermSink(this, 'out', proc), err = new SH.TermSink(this, 'err', proc);
    var ex = { frame: frame, term: this, proc: proc, stdin: null, fds: { 1: out, 2: err } };
    var run = { proc: proc, frame: frame, out: out, err: err, onSuspend: null };
    var suspended = new Promise(function (res) { run.onSuspend = function () { res({ kind: 'suspended' }); }; });
    var interrupted = new Promise(function (res) { proc.onInterrupt(function () { res({ kind: 'interrupted' }); }); });
    this.currentRun = run;
    run.promise = frame.rawHandler ? this.executeRaw(frame, text, ex) : this.execute(text, ex);
    var outcome = await Promise.race([run.promise.then(function (c) { return { kind: 'done', code: c }; }), suspended, interrupted]);
    if (this.currentRun === run) this.currentRun = null;
    var code;
    if (outcome.kind === 'interrupted') {
      await Promise.race([run.promise, this.realtime ? new Promise(function (r) { setTimeout(r, 300); }) : flushMicrotasks(200)]);
      proc.dead = true;
      code = 130;
    } else if (outcome.kind === 'suspended') {
      code = 0;
      run.promise.then(function (c) { frame.status = c; if (run.entry) run.entry.code = c; });
    } else code = outcome.code;
    out.flush();
    err.flush();
    if (outcome.kind !== 'suspended' && this.frames.indexOf(frame) >= 0) frame.status = code;
    if (this.fg === proc) this.fg = null;
    this.reportJobs();
    this.capture = null;
    run.entry = this.recordHistory(text, code, capture, frame);
    return code;
  };
  Terminal.prototype.recordHistory = function (text, code, capture, frame) {
    if (this.quiet) return null;
    var entry = {
      input: text, code: code, output: capture.join('\n'), at: this.world.cluster.now(),
      terminal: this.id, where: frame.kind, host: frame.hostname,
    };
    this.world.history.push(entry);
    if (this.world.history.length > 2000) this.world.history.splice(0, 500);
    this.world.emit('command', entry);
    this.emit('command', entry);
    return entry;
  };
  Terminal.prototype.execute = async function (text, ex) {
    try { return await SH.runSource(text, ex, { catchExit: false }); }
    catch (e) {
      if (e && e.exitSignal) return this.exitFrame(ex.frame, e.code, ex);
      if (e && e.loopSignal) return 0;
      this.emitLine('kubesim: internal error: ' + ((e && e.message) || e), 'err', ex.proc);
      this.world.lastError = e;
      return 1;
    }
  };
  Terminal.prototype.executeRaw = async function (frame, text, ex) {
    try { return SH.normalizeCode(await frame.rawHandler(text, ex)); }
    catch (e) {
      if (e && e.exitSignal) return this.exitFrame(frame, e.code, ex);
      this.emitLine('kubesim: internal error: ' + ((e && e.message) || e), 'err', ex.proc);
      this.world.lastError = e;
      return 1;
    }
  };
  Terminal.prototype.interrupt = function () {
    if (this.fg && !this.fg.interrupted) this.fg.interrupt('INT');
  };
  Terminal.prototype.pushFrame = function (frame) {
    var self = this, run = this.currentRun;
    frame.interactive = true;
    frame.suspended = run || null;
    this.frames.push(frame);
    var p = new Promise(function (res) { frame.resolveExit = res; });
    if (run && run.onSuspend) run.onSuspend();
    this.emit('prompt', this.prompt());
    return p.then(function (code) { self.emit('prompt', self.prompt()); return code; });
  };
  Terminal.prototype.exitFrame = async function (frame, code, ex) {
    if (code == null) code = frame.status;
    if (this.frames.length <= 1 || this.frame !== frame) {
      if (frame.shell === 'bash') this.emitLine('exit', 'err', ex.proc);
      this.emit('exit', { code: code });
      return code;
    }
    if (frame.shell === 'bash') this.emitLine('exit', 'err', ex.proc);
    this.frames.pop();
    frame.closed = true;
    if (frame.onExit) { try { frame.onExit(code); } catch (e) { this.world.lastError = e; } }
    if (frame.resolveExit) frame.resolveExit(code);
    var result = code;
    if (frame.suspended && frame.suspended.promise) {
      var r = await Promise.race([
        frame.suspended.promise.then(function (c) { return { c: c }; }),
        new Promise(function (res) { ex.proc.onInterrupt(function () { res(null); }); }),
      ]);
      if (r) result = r.c;
      if (frame.suspended.out) { frame.suspended.out.flush(); frame.suspended.err.flush(); }
    }
    this.frame.status = result;
    return result;
  };

  /* Run argv inside a container. Interactive shells push a sub-shell and resolve when it exits. */
  Terminal.prototype.execInContainer = async function (target, argv, opts, ex) {
    opts = opts || {};
    ex = ex || this.defaultEx();
    target = target || {};
    var world = this.world, cluster = world.cluster;
    if (!cluster || typeof cluster.containerView !== 'function') throw execError('error: unable to upgrade connection: container not found ("' + (target.container || target.pod || '') + '")');
    var res;
    try { res = cluster.containerView(target.namespace || 'default', target.pod, target.container); }
    catch (e) { res = { ok: false, status: { message: (e && e.message) || String(e) } }; }
    if (!res || res.ok === false || !res.view) throw execError(formatApiError(res));
    var view = res.view;
    argv = argv && argv.length ? argv.map(String) : null;
    var first = argv ? argv[0] : (view.shell || 'sh');
    var shellName = SH.basename(first);
    var interactiveShell = !!SHELLS[shellName] && (!argv || argv.slice(1).every(function (a) { return /^-[il]+$/.test(a) || a === '--login'; })) &&
      !!(opts.interactive || opts.tty);
    var frame = containerFrame(this, view, SHELLS[shellName] ? shellName : (view.shell === 'bash' ? 'bash' : 'sh'), { tty: !!opts.tty });
    if (!containerHas(frame, first) || (SHELLS[shellName] && !view.shell && !frame.tools.has(shellName))) throw execError(ociNotFound(world, first));
    frame.meta.current = argv ? argv.join(' ') : first;
    emitRuntime(world, frame, { type: 'exec', command: argv ? argv.join(' ') : first, argv: argv || [first], tty: !!opts.tty, interactive: !!opts.interactive });
    if (interactiveShell) {
      if (opts.tty === false && !opts.interactive) return 0;
      return this.pushFrame(frame);
    }
    var stdin = opts.stdin != null ? String(opts.stdin) : (opts.interactive ? ex.stdin : null);
    var sub = { frame: frame, term: this, proc: ex.proc, stdin: stdin, fds: ex.fds };
    try { return await SH.execArgv(argv || [first], sub, { stdin: stdin }); }
    catch (e) { if (e && e.exitSignal) return e.code; throw e; }
  };
  /* Generic interactive sub-shell (minikube ssh, docker exec -it, ...). Resolves with the exit code. */
  Terminal.prototype.enterSubshell = function (opts, ex) {
    opts = opts || {};
    var backend = this.world.hostFs;
    if (opts.fs) {
      if (opts.fs instanceof SH.FsView) backend = opts.fs.backend;
      else if (typeof opts.fs.readFile === 'function' && typeof opts.fs.readdir === 'function') backend = opts.fs;
      else backend = new SH.RawFs(opts.fs, {});
    }
    var user = normUser(opts.user || { uid: 1000, gid: 1000, name: 'docker' });
    var home = opts.home || (opts.env && opts.env.HOME) || opts.cwd || '/';
    var frame = new SH.Frame({
      kind: opts.kind || (opts.source && opts.source.kind === 'node' ? 'node' : 'shell'),
      fs: backend, cwd: opts.cwd || home, home: home, user: user, hostname: opts.hostname || 'minikube',
      env: Object.assign({ PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: home, USER: user.name || '', SHELL: '/bin/bash', TERM: 'xterm-256color' }, opts.env || {}),
      shell: opts.shell || 'bash', userland: opts.userland || 'gnu', source: opts.source || { kind: 'host' },
      commands: opts.commands || null, tools: opts.tools ? new Set(toList(opts.tools)) : null,
      prompt: typeof opts.prompt === 'function' ? function (f) { return opts.prompt(SH.displayPath(f.cwd, f.home), f); } : (opts.prompt || null),
      argv0: '-bash', pid: this.world.nextPid(),
    });
    frame.onExit = opts.onExit || null;
    if (opts.view) frame.view = opts.view;
    if (opts.welcome && ex) SH.emitTo(ex.fds[1], opts.welcome);
    return this.pushFrame(frame);
  };
  Terminal.prototype.startJob = function (node, ex) {
    var term = this, world = this.world;
    var proc = new Proc(world, { background: true });
    var id = this.jobs.reduce(function (m, j) { return Math.max(m, j.id); }, 0) + 1;
    var job = { id: id, pid: world.nextPid(), cmd: String(node.src || '').trim(), proc: proc, state: 'Running', code: null, frame: ex.frame };
    this.jobs.push(job);
    ex.frame.lastBg = job.pid;
    SH.emitTo(ex.fds[2], '[' + id + '] ' + job.pid);
    var fds = {
      1: isTermSink(ex.fds[1]) ? new SH.TermSink(term, 'out', proc) : ex.fds[1],
      2: isTermSink(ex.fds[2]) ? new SH.TermSink(term, 'err', proc) : ex.fds[2],
    };
    var jex = Object.assign({}, ex, { proc: proc, fds: fds, stdin: null, frame: ex.frame.fork() });
    job.promise = (async function () {
      await null;
      try { return await SH.execAndOr(node, jex); }
      catch (e) { if (e && e.exitSignal) return e.code; world.lastError = e; return 1; }
    })().then(function (code) {
      if (fds[1].flush) fds[1].flush();
      if (fds[2].flush) fds[2].flush();
      job.code = code;
      job.state = proc.signal === 'KILL' ? 'Killed' : proc.signal === 'TERM' ? 'Terminated' : proc.signal === 'INT' ? 'Interrupt' :
        code === 0 ? 'Done' : 'Exit ' + code;
      job.finished = true;
      job.notify = true;
      term.emit('job', job);
      return code;
    });
    return 0;
  };
  Terminal.prototype.jobMark = function (job) {
    var ids = this.jobs.map(function (j) { return j.id; }).sort(function (a, b) { return b - a; });
    return job.id === ids[0] ? '+' : job.id === ids[1] ? '-' : ' ';
  };
  Terminal.prototype.jobLine = function (job, opts) {
    opts = opts || {};
    var status = job.state;
    while (status.length < JOB_STATUS_WIDTH) status += ' ';
    return '[' + job.id + ']' + this.jobMark(job) + '  ' + (opts.pid ? job.pid + ' ' : '') + status + job.cmd + (opts.amp && job.state === 'Running' ? ' &' : '');
  };
  Terminal.prototype.reportJobs = function () {
    var self = this, done = this.jobs.filter(function (j) { return j.notify; });
    if (!done.length) return;
    done.forEach(function (j) { self.emitLine(self.jobLine(j), 'err'); });
    this.jobs = this.jobs.filter(function (j) { return !j.notify; });
  };
  Terminal.prototype.findJob = function (spec) {
    var s = String(spec == null ? '%+' : spec), jobs = this.jobs.filter(function (j) { return !j.finished || j.notify; });
    if (s === '%%' || s === '%+' || s === '%') return jobs.slice().sort(function (a, b) { return b.id - a.id; })[0] || null;
    if (s === '%-') return jobs.slice().sort(function (a, b) { return b.id - a.id; })[1] || null;
    var m = /^%(\d+)$/.exec(s);
    if (m) return jobs.filter(function (j) { return j.id === +m[1]; })[0] || null;
    if (/^\d+$/.test(s)) return jobs.filter(function (j) { return j.pid === +s; })[0] || null;
    if (s[0] === '%') { var pre = s.slice(1); return jobs.filter(function (j) { return j.cmd.indexOf(pre) === 0; })[0] || null; }
    return null;
  };
  Terminal.prototype.edit = function (opts) {
    var io = this.io;
    if (!io || typeof io.edit !== 'function') return Promise.resolve(null);
    return Promise.resolve(io.edit(opts || {})).then(function (v) { return v == null ? null : String(v); });
  };
  Terminal.prototype.read = function (prompt, opts) {
    var io = this.io;
    if (!io || typeof io.read !== 'function') return Promise.resolve('');
    return Promise.resolve(io.read(prompt, opts || {})).then(function (v) { return v == null ? '' : String(v); });
  };
  Terminal.prototype.live = function (ex) {
    var out = ex.fds[1], io = this.io, term = this, last = [];
    if (out.isTTY && io && typeof io.live === 'function') {
      var block = io.live();
      return {
        update: function (lines) { if (ex.proc.dead) return; last = (lines || []).slice(); block.update(last); },
        done: function () { if (block.done) block.done(); if (term.capture) last.forEach(function (l) { term.capture.push(SH.toText(l)); }); },
      };
    }
    return {
      update: function (lines) { last = (lines || []).slice(); },
      done: function () { last.forEach(function (l) { SH.emitTo(out, l); }); },
    };
  };
  Terminal.prototype.destroy = function () {
    if (this.destroyed) return;
    this.destroyed = true;
    this.jobs.forEach(function (j) { j.proc.interrupt('KILL'); j.proc.dead = true; });
    if (this.fg) { this.fg.interrupt('KILL'); this.fg.dead = true; }
  };

  /* ------------------------------------------------------------------ completion */

  var CMD_POSITION_AFTER = { sudo: 1, watch: 1, time: 1, xargs: 1, nohup: 1, exec: 1, command: 1, timeout: 0, which: 1, type: 1, man: 1, env: 0 };
  function splitForCompletion(text) {
    var words = [], cur = '', raw = '', start = 0, inQ = null, i = 0, active = false;
    function endWord() { if (active) words.push(cur); cur = ''; raw = ''; active = false; }
    for (; i < text.length; i++) {
      var c = text[i];
      if (inQ) { if (c === inQ) inQ = null; else cur += c; raw += c; continue; }
      if (c === "'" || c === '"') { if (!active) { start = i; active = true; } inQ = c; raw += c; continue; }
      if (c === '\\' && i + 1 < text.length) { if (!active) { start = i; active = true; } cur += text[i + 1]; raw += c + text[i + 1]; i++; continue; }
      if (c === ' ' || c === '\t') { endWord(); continue; }
      if (c === '|' || c === ';' || c === '&' || c === '(' || c === ')') { endWord(); words = []; continue; }
      if (!active) { start = i; active = true; }
      cur += c;
      raw += c;
    }
    if (!active) start = text.length;
    return { words: words, current: cur, start: start, quoted: inQ };
  }
  function commonPrefix(list) {
    if (!list.length) return '';
    var p = list[0];
    list.forEach(function (s) { while (s.indexOf(p) !== 0) p = p.slice(0, -1); });
    return p;
  }
  function escapeWord(s) { return s.replace(/([\s'"\\$`!&|;()<>*?#])/g, '\\$1'); }
  Terminal.prototype.commandNames = function () {
    var f = this.frame, names = new Set();
    (KS.commands ? KS.commands.list() : []).forEach(function (n) {
      var meta = KS.commands.meta(n) || {};
      if (f.allows(n, meta) && (f.kind === 'host' || !f.tools || f.tools.has(n) || meta.shellBuiltin)) names.add(n);
    });
    if (f.commands && !Array.isArray(f.commands)) Object.keys(f.commands).forEach(function (n) { names.add(n); });
    if (f.tools) f.tools.forEach(function (n) { if (KS.commands.has(n)) names.add(n); });
    Object.keys(f.aliases).forEach(function (n) { names.add(n); });
    ['for', 'while', 'until', 'if', 'then', 'else', 'fi', 'do', 'done'].forEach(function (n) { names.add(n); });
    return Array.from(names).sort();
  };
  Terminal.prototype.completePath = function (word, opts) {
    var f = this.frame, view = f.fsView();
    var expanded = SH.expandHome(word, f.home);
    var slash = expanded.lastIndexOf('/');
    var dirPart = slash >= 0 ? expanded.slice(0, slash + 1) : '';
    var base = slash >= 0 ? expanded.slice(slash + 1) : expanded;
    var ls = view.readdir(dirPart || '.');
    if (!ls.ok) return [];
    var shownDir = slash >= 0 ? word.slice(0, word.lastIndexOf('/') + 1) : '';
    return ls.entries.filter(function (n) {
      if (n.indexOf(base) !== 0) return false;
      if (n[0] === '.' && base[0] !== '.') return false;
      if (opts && opts.dirsOnly && !view.isDir(dirPart + n)) return false;
      return true;
    }).map(function (n) { return shownDir + n + (view.isDir(dirPart + n) ? '/' : ''); });
  };
  Terminal.prototype.complete = function (input) {
    var text = String(input == null ? '' : input), f = this.frame;
    var sp = splitForCompletion(text), words = sp.words, current = sp.current;
    var cmdIdx = 0;
    for (var k = 0; k < words.length; k++) {
      if (CMD_POSITION_AFTER[words[k]] === 1 && k === cmdIdx) cmdIdx = k + 1;
    }
    var atCommand = words.length === cmdIdx;
    var candidates = [], isPath = false;
    if (atCommand && current.indexOf('/') < 0) {
      candidates = this.commandNames().filter(function (n) { return n.indexOf(current) === 0; });
    } else {
      var cmdWords = words.slice(cmdIdx);
      var name = cmdWords[0];
      var meta = name && KS.commands && KS.commands.has(name) ? (KS.commands.meta(name) || {}) : {};
      var aliasTarget = name && f.aliases[name] ? f.aliases[name].split(/\s+/)[0] : null;
      if (aliasTarget && KS.commands && KS.commands.has(aliasTarget)) { meta = KS.commands.meta(aliasTarget) || {}; cmdWords = f.aliases[name].split(/\s+/).concat(cmdWords.slice(1)); }
      if (!atCommand && typeof meta.complete === 'function') {
        try {
          var ctx = {
            world: this.world, cluster: this.world.cluster, fs: f.fsView(), env: Object.assign({}, f.env), cwd: f.cwd,
            session: this.sessionFor(this.defaultEx()), argv: cmdWords.concat([current]), words: cmdWords.concat([current]),
            source: f.source, user: f.user,
          };
          var res = meta.complete(ctx, cmdWords.concat([current]));
          candidates = (Array.isArray(res) ? res : []).map(String).filter(function (n) { return n.indexOf(current) === 0; });
        } catch (e) { candidates = []; }
      }
      if (!candidates.length) {
        isPath = true;
        candidates = this.completePath(current, { dirsOnly: name === 'cd' || name === 'pushd' || name === 'rmdir' });
      }
    }
    candidates = Array.from(new Set(candidates)).sort();
    if (!candidates.length) return { options: [] };
    var before = text.slice(0, sp.start);
    var lcp = commonPrefix(candidates);
    if (candidates.length === 1) {
      var only = candidates[0];
      var suffix = /\/$/.test(only) || /=$/.test(only) ? '' : ' ';
      return { replace: before + escapeWord(only) + suffix, options: [] };
    }
    var display = candidates.map(function (c) {
      if (!isPath) return c;
      var trimmed = c.replace(/\/$/, '');
      return trimmed.slice(trimmed.lastIndexOf('/') + 1) + (/\/$/.test(c) ? '/' : '');
    });
    var out = { options: display };
    if (lcp.length > current.length) out.replace = before + escapeWord(lcp);
    return out;
  };

  /* ------------------------------------------------------------------ exports */

  KS.createWorld = function (opts) { return new World(opts || {}); };
  KS.session = {
    World: World, Terminal: Terminal, Proc: Proc, StubCluster: StubCluster, HOME: HOME, STUDENT: STUDENT, ROOT: ROOT,
    minikubeKubeconfig: minikubeKubeconfig, setMinikubeContext: setMinikubeContext, emptyKubeconfig: emptyKubeconfig,
    volumeMounts: volumeMounts, readOnlyRoot: readOnlyRoot, containerSpec: containerSpec, detectUserland: detectUserland,
    computeTools: computeTools, osFamily: osFamily, imageRef: imageRef, containerFrame: containerFrame, emitRuntime: emitRuntime,
    formatApiError: formatApiError, ociNotFound: ociNotFound, normUser: normUser, rfc1123: rfc1123, yamlStringify: yamlStringify,
    expandHistory: expandHistory, splitForCompletion: splitForCompletion, MONTHS: MONTHS, DAYS: DAYS,
  };
})();
