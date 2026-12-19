/*
 * dev/ui-demo.js: a mock KubeSim for building and testing the UI without the real engine.
 * It implements the documented world / terminal / lab API (docs/engine.md §5.3 and §5.4)
 * loosely, loads ui/*.js like load.js does, then fires "kubesim:ready".
 *
 * Mock commands: help, echo, clear, ls, cat (incl. heredocs), nano/vi FILE, sleep N, seq N,
 * colors, login (io.read + secret), watch CMD (io.live), exit, kubectl get pods|nodes [-w] [-A],
 * kubectl run NAME --image=IMG, kubectl delete pod NAME, kubectl logs NAME [-f],
 * kubectl exec -it NAME -- sh, kubectl apply -f FILE, kubectl version.
 */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var base = document.currentScript.src.replace(/[^/]*$/, '');
  var UI_FILES = ['../assets/js/sim/ui/terminal.js', '../assets/js/sim/ui/editor.js', '../assets/js/sim/ui/lab-ui.js'];

  KS.versions = KS.versions || { kubernetes: 'v1.37.3', kubectl: 'v1.37.3', kustomize: 'v5.8.1', minikube: 'v1.39.0', helm: 'v4.3.2', docker: '29.10.1' };  // demo-only fallback when util.js is not loaded
  KS.labs = KS.labs || {};
  KS.defineLab = function (def) { KS.labs[def.id] = def; return def; };

  function seg(t, c) { return c ? { t: t, c: c } : { t: t }; }

  function emitter() {
    var map = {};
    return {
      on: function (name, fn) {
        (map[name] = map[name] || []).push(fn);
        return function () { var l = map[name] || []; var i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); };
      },
      emit: function (name, payload) { (map[name] || []).slice().forEach(function (fn) { fn(payload); }); },
    };
  }

  function age(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    return s < 120 ? s + 's' : Math.floor(s / 60) + 'm' + (s % 60) + 's';
  }

  function table(rows) {
    var widths = rows[0].map(function (_, c) {
      return rows.reduce(function (max, row) { return Math.max(max, String(row[c]).length); }, 0);
    });
    return rows.map(function (row) {
      return row.map(function (cell, c) { return c === row.length - 1 ? String(cell) : String(cell) + new Array(widths[c] - String(cell).length + 4).join(' '); }).join('');
    });
  }

  /* ------------------------------------------------------------------ world */

  function createWorld() {
    var events = emitter();
    var world = {
      files: {
        'web-pod.yaml': 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web\n  labels:\n    app: web\nspec:\n  containers:\n  - name: web\n    image: nginx:1.30\n    ports:\n    - containerPort: 80\n',
        'notes.txt': 'Remember: kubectl get, describe, logs.\n',
      },
      pods: {},
      history: [],
      on: events.on,
      emit: events.emit,
      openTerminal: function () { return createTerm(world); },
      destroy: function () {},
    };
    return world;
  }

  function podPhase(pod) {
    if (/1\.277|ngnix/.test(pod.image)) return Date.now() - pod.created < 2500 ? 'ErrImagePull' : 'ImagePullBackOff';
    return Date.now() - pod.created < 2500 ? 'ContainerCreating' : 'Running';
  }

  function podRows(world, all) {
    var rows = [all ? ['NAMESPACE', 'NAME', 'READY', 'STATUS', 'RESTARTS', 'AGE'] : ['NAME', 'READY', 'STATUS', 'RESTARTS', 'AGE']];
    if (all) {
      [['coredns-7d764666f9-x8k2p'], ['etcd-minikube'], ['kube-apiserver-minikube'], ['kube-proxy-5wq2m'], ['kube-scheduler-minikube'], ['storage-provisioner']].forEach(function (p) {
        rows.push(['kube-system', p[0], '1/1', 'Running', '0', '6m12s']);
      });
    }
    Object.keys(world.pods).sort().forEach(function (name) {
      var pod = world.pods[name];
      var phase = podPhase(pod);
      var row = [name, phase === 'Running' ? '1/1' : '0/1', phase, '0', age(Date.now() - pod.created)];
      rows.push(all ? ['default'].concat(row) : row);
    });
    return rows;
  }

  function colourRows(lines, statusCol) {
    return lines.map(function (line, i) {
      if (i === 0) return line;
      var m = /\b(Running|ContainerCreating|ErrImagePull|ImagePullBackOff|Completed)\b/.exec(line);
      if (!m) return line;
      var c = m[1] === 'Running' || m[1] === 'Completed' ? 'green' : m[1] === 'ContainerCreating' ? 'yellow' : 'red';
      return [seg(line.slice(0, m.index)), seg(m[1], c), seg(line.slice(m.index + m[1].length))];
    });
  }

  /* ------------------------------------------------------------------ terminal */

  var COMMANDS = ['cat', 'clear', 'colors', 'echo', 'exit', 'help', 'kubectl', 'login', 'ls', 'nano', 'seq', 'sleep', 'vi', 'watch'];
  var KUBECTL = ['apply', 'delete', 'describe', 'exec', 'get', 'logs', 'run', 'version'];
  var RESOURCES = ['pods', 'nodes', 'deployments', 'services', 'namespaces', 'configmaps', 'secrets'];

  function isComplete(buffer) {
    var lines = buffer.split('\n');
    var m = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(lines[0]);
    if (m) return lines.slice(1).some(function (l) { return l.trim() === m[2]; });
    if (/\\$/.test(buffer)) return false;
    var single = false;
    var double = false;
    for (var i = 0; i < buffer.length; i++) {
      var ch = buffer.charAt(i);
      if (ch === "'" && !double) single = !single;
      else if (ch === '"' && !single) double = !double;
    }
    return !single && !double;
  }

  function commonPrefix(list) {
    return list.reduce(function (prefix, item) {
      var i = 0;
      while (i < prefix.length && prefix.charAt(i) === item.charAt(i)) i++;
      return prefix.slice(0, i);
    });
  }

  function createTerm(world) {
    var events = emitter();
    var stops = [];
    var inPod = null;

    var term = {
      history: [],
      prompt: function () {
        return inPod
          ? [seg('root@' + inPod + ':/# ')]
          : [seg('student@kubelab', 'green bold'), seg(':'), seg('~', 'blue bold'), seg('$ ')];
      },
      isComplete: isComplete,
      run: function (input, io) {
        term.history.push(input);
        return Promise.resolve(runInput(input, io)).then(function (code) {
          world.history.push({ input: input.trim(), code: code });
          world.emit('command', { input: input, code: code });
          return code;
        });
      },
      interrupt: function () {
        var list = stops;
        stops = [];
        list.forEach(function (fn) { fn(); });
      },
      complete: function (input) {
        var m = /^(.*?)(\S*)$/.exec(input);
        var head = m[1];
        var word = m[2];
        var words = head.trim() ? head.trim().split(/\s+/) : [];
        var pool = COMMANDS;
        if (words[0] === 'kubectl') pool = words.length === 1 ? KUBECTL : (words[1] === 'get' || words[1] === 'delete' || words[1] === 'describe') ? RESOURCES.concat(Object.keys(world.pods)) : Object.keys(world.pods);
        else if (words.length) pool = Object.keys(world.files);
        var options = pool.filter(function (o) { return o.indexOf(word) === 0; }).sort();
        if (!options.length) return { options: [] };
        if (options.length === 1) return { replace: head + options[0] + ' ', options: options };
        return { replace: head + commonPrefix(options), options: options };
      },
      on: events.on,
    };

    function sleep(ms) {
      return new Promise(function (resolve) {
        var stop = function () { clearTimeout(timer); resolve(false); };
        var timer = setTimeout(function () {
          var i = stops.indexOf(stop);
          if (i >= 0) stops.splice(i, 1);
          resolve(true);
        }, ms);
        stops.push(stop);
      });
    }

    function out(io, text) {
      String(text).split('\n').forEach(function (line) { io.write(line); });
    }

    async function runInput(input, io) {
      var text = input.trim();
      if (!text) return 0;
      var heredoc = /^cat\s+<<-?\s*(['"]?)(\w+)\1\s*>\s*(\S+)/.exec(text);
      if (heredoc) {
        var lines = input.split('\n').slice(1);
        var end = lines.findIndex(function (l) { return l.trim() === heredoc[2]; });
        world.files[heredoc[3].replace(/^~\//, '')] = lines.slice(0, end).join('\n') + '\n';
        return 0;
      }
      var argv = text.match(/"[^"]*"|'[^']*'|\S+/g).map(function (w) { return w.replace(/^(["'])(.*)\1$/, '$2'); });
      var cmd = argv[0];
      if (inPod && cmd === 'exit') { inPod = null; events.emit('prompt'); return 0; }
      switch (cmd) {
        case 'help':
          out(io, 'Mock commands: ' + COMMANDS.join(', '));
          out(io, 'kubectl: ' + KUBECTL.join(', '));
          return 0;
        case 'echo': io.write(argv.slice(1).join(' ')); return 0;
        case 'clear': io.clear(); return 0;
        case 'ls':
          io.write(Object.keys(world.files).sort().map(function (f) { return f; }).join('  '));
          return 0;
        case 'cat':
          if (!argv[1]) return 0;
          if (world.files[argv[1]] === undefined) { io.write('cat: ' + argv[1] + ': No such file or directory'); return 1; }
          out(io, world.files[argv[1]].replace(/\n$/, ''));
          return 0;
        case 'nano': case 'vi': case 'vim': {
          if (!argv[1]) { io.write('Usage: nano FILE'); return 1; }
          var result = await io.edit({ path: argv[1], content: world.files[argv[1]] || '' });
          if (result !== null) world.files[argv[1]] = result;
          return 0;
        }
        case 'sleep': {
          var ok = await sleep(parseFloat(argv[1] || '1') * 1000);
          return ok ? 0 : 130;
        }
        case 'seq': {
          var n = Math.min(10000, parseInt(argv[1] || '10', 10));
          for (var i = 1; i <= n; i++) io.write(String(i));
          return 0;
        }
        case 'colors':
          io.write(['red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'gray'].map(function (c) { return seg(c + ' ', c); }));
          io.write([seg('bold ', 'bold'), seg('dim ', 'dim'), seg('italic ', 'italic'), seg('underline ', 'underline'), seg(' inverse ', 'inverse'), seg(' ok ', 'green inverse')]);
          io.write('multi\nline write');
          return 0;
        case 'login': {
          var user = await io.read('Username: ');
          var pass = await io.read('Password: ', { secret: true });
          if (!user && !pass) return 130;
          io.write(pass ? [seg('Login Succeeded', 'green')] : [seg('Error: password required', 'red')]);
          return pass ? 0 : 1;
        }
        case 'watch': {
          var live = io.live();
          var inner = argv.slice(1).join(' ') || 'kubectl get pods';
          for (;;) {
            var header = 'Every 2.0s: ' + inner + '    kubelab: ' + new Date().toTimeString().slice(0, 8);
            live.update([seg(header, 'bold'), ''].concat(colourRows(table(podRows(world, false)))));
            if (!(await sleep(2000))) break;
          }
          live.done();
          return 0;
        }
        case 'exit':
          io.write('exit: this is the lab terminal; use the Exit lab button to leave');
          return 1;
        case 'kubectl':
          return kubectl(argv.slice(1), io);
        default:
          io.write(inPod ? 'sh: ' + cmd + ': not found' : cmd + ': command not found');
          return 127;
      }
    }

    async function kubectl(args, io) {
      var sub = args[0];
      if (!sub) { io.write('kubectl controls the Kubernetes cluster manager. (mock)'); return 0; }
      if (sub === 'version') { io.write('Client Version: ' + KS.versions.kubectl); io.write('Kustomize Version: ' + KS.versions.kustomize); io.write('Server Version: ' + KS.versions.kubernetes); return 0; }
      if (sub === 'get') {
        var what = args[1] || '';
        var watch = args.indexOf('-w') >= 0 || args.indexOf('--watch') >= 0;
        var all = args.indexOf('-A') >= 0 || args.indexOf('--all-namespaces') >= 0;
        if (/^(no|nodes?)$/.test(what)) {
          colourRows(table([['NAME', 'STATUS', 'ROLES', 'AGE', 'VERSION'], ['minikube', 'Ready', 'control-plane', '6m30s', KS.versions.kubernetes]])).forEach(io.write);
          return 0;
        }
        if (!/^(po|pods?)$/.test(what)) { io.write([seg('error: the server doesn\'t have a resource type "' + what + '"', 'red')]); return 1; }
        var rows = podRows(world, all);
        if (rows.length === 1) { io.write('No resources found in default namespace.'); if (!watch) return 0; }
        else colourRows(table(rows)).forEach(io.write);
        if (!watch) return 0;
        var seen = JSON.stringify(rows.slice(1).map(function (r) { return r[2]; }));
        while (await sleep(1000)) {
          var nextRows = podRows(world, all);
          var key = JSON.stringify(nextRows.slice(1).map(function (r) { return r[2]; }));
          if (key !== seen) { seen = key; colourRows(table(nextRows)).slice(1).forEach(io.write); }
        }
        return 0;
      }
      if (sub === 'run') {
        var name = args[1];
        var image = (args.join(' ').match(/--image[= ](\S+)/) || [])[1];
        if (!name || !image) { io.write([seg('error: required flag(s) "image" not set', 'red')]); return 1; }
        if (world.pods[name]) { io.write([seg('Error from server (AlreadyExists): pods "' + name + '" already exists', 'red')]); return 1; }
        world.pods[name] = { image: image, created: Date.now() };
        io.write('pod/' + name + ' created');
        return 0;
      }
      if (sub === 'delete') {
        var target = (args[1] === 'pod' || args[1] === 'pods' || args[1] === 'po') ? args[2] : String(args[1] || '').replace(/^pods?\//, '');
        if (!world.pods[target]) { io.write([seg('Error from server (NotFound): pods "' + target + '" not found', 'red')]); return 1; }
        io.write('pod "' + target + '" deleted');
        await sleep(1200);
        delete world.pods[target];
        return 0;
      }
      if (sub === 'logs') {
        var pod = String(args[1] || '').replace(/^pods?\//, '');
        if (!world.pods[pod]) { io.write([seg('Error from server (NotFound): pods "' + pod + '" not found', 'red')]); return 1; }
        ['/docker-entrypoint.sh: Configuration complete; ready for start up',
          '2026/11/23 10:12:01 [notice] 1#1: nginx/1.30.6',
          '2026/11/23 10:12:01 [notice] 1#1: start worker processes'].forEach(io.write);
        if (args.indexOf('-f') < 0) return 0;
        var n = 0;
        while (await sleep(1500)) io.write('10.244.0.1 - - [23/Nov/2026:10:12:' + String(10 + (n++ % 50)) + ' +0000] "GET / HTTP/1.1" 200 615 "-" "curl/8.17.0"');
        return 0;
      }
      if (sub === 'exec') {
        var target2 = args.filter(function (a) { return a[0] !== '-'; })[1];
        if (!world.pods[target2]) { io.write([seg('Error from server (NotFound): pods "' + target2 + '" not found', 'red')]); return 1; }
        inPod = target2;
        events.emit('prompt');
        return 0;
      }
      if (sub === 'apply') {
        var file = args[args.indexOf('-f') + 1];
        var content = world.files[file];
        if (content === undefined) { io.write([seg('error: the path "' + file + '" does not exist', 'red')]); return 1; }
        var podName = (/name:\s*(\S+)/.exec(content) || [])[1] || 'web';
        var img = (/image:\s*(\S+)/.exec(content) || [])[1] || 'nginx:1.30';
        var existed = !!world.pods[podName];
        world.pods[podName] = world.pods[podName] || { image: img, created: Date.now() };
        io.write('pod/' + podName + (existed ? ' unchanged' : ' created'));
        return 0;
      }
      io.write([seg('error: unknown command "' + sub + '" for "kubectl"', 'red')]);
      return 1;
    }

    return term;
  }

  /* ------------------------------------------------------------------ lab runtime */

  KS.createWorld = function () { return createWorld(); };

  KS.startLab = function (def) {
    var world = createWorld();
    var events = emitter();
    var tasks = (def.tasks || []).map(function (t, i) {
      return { id: t.id, title: t.title, body: t.body, hint: t.hint, solution: t.solution, status: i === 0 ? 'active' : 'pending' };
    });
    var env = {
      world: world,
      podReady: function (name) { var p = world.pods[name]; return !!p && podPhase(p) === 'Running'; },
      ran: function (re) {
        return world.history.some(function (h) { return re instanceof RegExp ? re.test(h.input) : h.input.indexOf(re) >= 0; });
      },
      file: function (path) { var v = world.files[String(path).replace(/^~\//, '')]; return v === undefined ? null : v; },
    };
    function check() {
      var changed = false;
      for (var i = 0; i < tasks.length; i++) {
        if (tasks[i].status === 'done') continue;
        if (tasks[i].status !== 'active') break;
        var ok = false;
        try { ok = !!def.tasks[i].check(env); } catch (e) { ok = false; }
        if (!ok) break;
        tasks[i].status = 'done';
        changed = true;
        events.emit('task', tasks[i]);
        if (tasks[i + 1]) tasks[i + 1].status = 'active';
      }
      if (changed) {
        events.emit('change');
        if (tasks.every(function (t) { return t.status === 'done'; })) events.emit('complete');
      }
    }
    var off = world.on('command', function () { setTimeout(check, 0); });
    var timer = setInterval(check, 1000);
    return {
      world: world,
      terminal: world.openTerminal(),
      tasks: tasks,
      ready: new Promise(function (resolve) { setTimeout(resolve, 300); }),
      check: check,
      on: events.on,
      reset: function () {},
      destroy: function () { clearInterval(timer); off(); },
    };
  };

  KS.defineLab({
    id: 'demo',
    title: 'Mock lab: your first Pod',
    intro: '<p>A <strong>mock</strong> cluster for UI development. Run a Pod, write a file with a heredoc, then read the logs.</p>',
    cluster: { nodes: 1, addons: ['metrics-server'] },
    tasks: [
      {
        id: 'run',
        title: 'Run an nginx Pod',
        body: '<p>Create a Pod named <code>web</code> from the image <code>nginx:1.30</code>, then wait until it is <code>Running</code>.</p>',
        hint: 'The command is <code>kubectl run</code>; pass the image with <code>--image</code>.',
        solution: ['kubectl run web --image=nginx:1.30'],
        check: function (env) { return env.podReady('web'); },
      },
      {
        id: 'heredoc',
        title: 'Write a file with a heredoc',
        body: '<p>Create <code>~/hello.txt</code> that contains the word <code>hello</code>.</p>',
        hint: 'A heredoc starts with <code>cat &lt;&lt;\'EOF\' &gt; hello.txt</code> and ends with a line that says <code>EOF</code>.',
        solution: ["cat <<'EOF' > hello.txt\nhello\nEOF"],
        check: function (env) { return /hello/.test(env.file('hello.txt') || ''); },
      },
      {
        id: 'logs',
        title: 'Read its logs',
        body: '<p>Print the logs of <code>web</code>.</p>',
        hint: '<code>kubectl logs</code> takes the Pod name.',
        solution: ['kubectl logs web'],
        check: function (env) { return env.ran(/^kubectl\s+logs\s+(pod\/)?web\b/); },
      },
    ],
    done: '<p>You ran a Pod, wrote a file with a heredoc and read the logs. (This was the mock lab.)</p>',
  });

  /* ------------------------------------------------------------------ load the UI like load.js */

  function loadScripts(list, done) {
    var failed = [];
    var pending = list.length;
    list.forEach(function (path) {
      var script = document.createElement('script');
      script.src = new URL(path, base).href;
      script.async = false;
      script.onload = finish;
      script.onerror = function () { failed.push(script.src); finish(); };
      document.head.appendChild(script);
    });
    function finish() {
      pending -= 1;
      if (!pending) done(failed);
    }
  }

  loadScripts(UI_FILES, function (failed) {
    KS.loaded = failed.length === 0;
    KS.loadErrors = failed;
    document.dispatchEvent(new CustomEvent('kubesim:ready', { detail: { failed: failed } }));
    var host = document.getElementById('demo-term');
    if (host && KS.ui && KS.ui.terminal) {
      var view = KS.ui.terminal.create(createWorld().openTerminal(), { label: 'Demo terminal' });
      host.appendChild(view.el);
      view.write([seg('Standalone mock terminal. ', 'gray'), seg('Try ', 'gray'), seg('help', 'bold'), seg('.', 'gray')]);
      globalThis.demoTerminal = view;
    }
  });
})();
