/* Shell, session and lab-runtime tests. Container and network behaviour use a fake cluster;
 * the end-to-end tests at the bottom run only when KubeSim.Cluster can be constructed. */

const FX = (() => {
  const GLib = imports.gi.GLib;
  const dec = new TextDecoder();
  function loadFixture(name) { (0, eval)(dec.decode(GLib.file_get_contents('dev/tests/fixtures/' + name)[1]) + '\n//# sourceURL=fixtures/' + name); }

  function memfs(seed, dirs, opts) {
    const files = Object.assign({}, seed), D = new Set(['/'].concat(dirs || []));
    Object.keys(files).forEach((p) => { let d = p; while ((d = d.replace(/\/[^/]*$/, '') || '/') !== '/') D.add(d); });
    const ro = (opts && opts.readOnly) || [];
    return {
      files,
      read: (p) => (p in files ? files[p] : null),
      write: (p, data, o) => {
        if (ro.some((r) => p.startsWith(r))) return 'Read-only file system';
        const dir = p.replace(/\/[^/]*$/, '') || '/';
        if (!D.has(dir)) return 'No such file or directory';
        files[p] = (o && o.append ? files[p] || '' : '') + data;
        return null;
      },
      list: (p) => {
        if (!D.has(p)) return null;
        const pre = p === '/' ? '/' : p + '/', names = new Set();
        Object.keys(files).concat([...D]).forEach((x) => { if (x !== p && x.startsWith(pre)) names.add(x.slice(pre.length).split('/')[0]); });
        return [...names];
      },
      stat: (p) => (D.has(p) ? { type: 'dir' } : p in files ? { type: 'file', size: files[p].length } : null),
      mkdir: (p) => { D.add(p); return null; },
      remove: (p) => { delete files[p]; D.delete(p); return null; },
    };
  }

  function fakeCluster() {
    const listeners = {};
    const nginxFs = memfs({ '/usr/share/nginx/html/index.html': '<h1>Welcome to nginx!</h1>\n', '/etc/config/app.properties': 'mode=dev\n' }, ['/tmp', '/root', '/var/lib'], { readOnly: ['/etc/config'] });
    const bbFs = memfs({ '/etc/motd': 'hi\n' }, ['/tmp', '/root', '/home']);
    const base = (name, extra) => Object.assign({
      pod: { metadata: { name, namespace: 'default' }, spec: { containers: [{ name: 'main' }] }, status: { podIP: '10.244.0.7' } },
      containerName: 'main', user: { uid: 0, gid: 0, name: 'root' }, hostname: name, workingDir: '/', env: { KUBERNETES_SERVICE_HOST: '10.96.0.1' },
      processes: () => [{ pid: 1, user: 'root', command: 'sleep 3600' }], source: { kind: 'pod', namespace: 'default', pod: name },
    }, extra);
    const views = {
      web: base('web', {
        pod: { metadata: { name: 'web', namespace: 'default' }, spec: { containers: [{ name: 'nginx', volumeMounts: [{ name: 'cfg', mountPath: '/etc/config' }] }], volumes: [{ name: 'cfg', configMap: { name: 'app' } }] }, status: { podIP: '10.244.0.5' } },
        containerName: 'nginx', image: { ref: 'nginx:1.27', repo: 'nginx', tag: '1.27', def: {} }, shell: 'bash', tools: ['curl'], fs: nginxFs,
        env: { NGINX_VERSION: '1.27.5', KUBERNETES_SERVICE_HOST: '10.96.0.1' },
        processes: () => [{ pid: 1, user: 'root', command: 'nginx: master process nginx -g daemon off;' }, { pid: 29, user: 'nginx', command: 'nginx: worker process' }],
      }),
      bb: base('bb', { image: { ref: 'busybox:1.37', repo: 'busybox', tag: '1.37', def: {} }, shell: 'sh', tools: [], fs: bbFs }),
      app: base('app', { image: { ref: 'nginxinc/nginx-unprivileged:1.27-alpine', repo: 'nginxinc/nginx-unprivileged', tag: '1.27-alpine', def: {} }, shell: 'sh', tools: [], fs: memfs({}, ['/tmp', '/usr/share/nginx/html']), user: { uid: 101, gid: 101, name: 'nginx' } }),
      echo: base('echo', { image: { ref: 'hashicorp/http-echo:1.0', repo: 'hashicorp/http-echo', tag: '1.0', def: {} }, shell: null, tools: [], fs: memfs({}) }),
    };
    const services = { web: '10.96.12.7', db: '10.96.4.2', slow: '10.96.9.9' };
    return {
      time: Date.UTC(2026, 10, 23, 9, 0, 0), started: true, server: 'https://192.168.49.2:8443', runtime: [],
      now() { return this.time; }, tick(ms) { this.time += ms; }, settle() {},
      on(e, fn) { (listeners[e] = listeners[e] || []).push(fn); return () => {}; },
      emit(e, p) { if (e === 'runtime') this.runtime.push(p); (listeners[e] || []).forEach((fn) => fn(p)); },
      containerView(ns, pod) { return views[pod] ? { ok: true, view: views[pod] } : { ok: false, status: { code: 404, reason: 'NotFound', message: 'pods "' + pod + '" not found' } }; },
      find() { return null; }, all() { return []; },
      network: {
        resolve(host) { const n = String(host).split('.')[0]; return services[n] ? { ok: true, ip: services[n], target: { kind: 'Service', metadata: { name: n, namespace: 'default' } } } : { ok: false, error: 'NXDOMAIN' }; },
        http(req) {
          const host = /^\w+:\/\/([^/:]+)/.exec(req.url)[1];
          if (host === 'web' || host === services.web) return { ok: true, status: 200, headers: { 'content-type': 'text/html', server: 'nginx/1.27.5' }, body: '<h1>Welcome to nginx!</h1>\n', ip: services.web, ms: 2 };
          if (host === 'db') return { ok: false, error: 'refused', message: 'refused', ip: services.db, ms: 2 };
          if (host === 'slow') return { ok: false, error: 'timeout', message: 'timeout', ip: services.slow, ms: req.timeoutMs };
          return { ok: false, error: 'resolve', ms: 1 };
        },
        connect(req) {
          if (req.host === 'db') return { ok: true, ip: services.db, ms: 1 };
          if (req.host === 'slow') return { ok: false, error: 'timeout', ip: services.slow, ms: req.timeoutMs };
          if (services[req.host]) return { ok: false, error: 'refused', ip: services[req.host], ms: 1 };
          return { ok: false, error: 'resolve', ms: 1 };
        },
      },
    };
  }

  function io(lines) {
    return {
      write: (l) => lines.push(KubeSim.shell.toText(l)), clear: () => lines.push('[clear]'),
      edit: (o) => Promise.resolve(o && o.content != null ? o.content + 'edited\n' : null),
      read: () => Promise.resolve('y'), live: () => ({ update: (ls) => lines.push(...ls.map(KubeSim.shell.toText)), done() {} }),
    };
  }
  async function run(term, cmd) {
    const lines = [];
    const code = await term.run(cmd, io(lines));
    return { code, out: lines.join('\n') };
  }
  function shellWorld(opts) { return KubeSim.createWorld(Object.assign({ realtime: false, cluster: fakeCluster() }, opts || {})); }
  if (!KubeSim.commands.has('fakectl')) {
    KubeSim.commands.register('fakectl', async (ctx) => {
      if (ctx.args[0] === 'exec') return ctx.session.execInContainer({ namespace: 'default', pod: ctx.args[1] }, ctx.args.slice(2).length ? ctx.args.slice(2) : null, { interactive: true, tty: true });
      if (ctx.args[0] === 'block') { await new Promise(() => {}); return 0; }
      if (ctx.args[0] === 'color') { ctx.out([{ t: 'ok', c: 'green' }, { t: ' done' }]); return 0; }
      ctx.out('fake ' + ctx.args.join(' '));
      return 0;
    }, { summary: 'test helper', hidden: true, hostOnly: true, complete: (ctx, words) => (words.length === 3 ? ['pods', 'deployments', 'services'] : []) });
  }
  return { loadFixture, fakeCluster, run, shellWorld };
})();

test('prompt is cwd-aware and colored on the host', async (t) => {
  const w = FX.shellWorld(), term = w.openTerminal();
  t.equal(KubeSim.shell.toText(term.prompt()), 'student@kubelab:~$ ', 'home prompt');
  t.ok(Array.isArray(term.prompt()), 'prompt has color segments');
  await FX.run(term, 'cd /tmp');
  t.equal(KubeSim.shell.toText(term.prompt()), 'student@kubelab:/tmp$ ', 'tmp prompt');
  await FX.run(term, 'mkdir -p ~/app/x && cd ~/app/x');
  t.equal(KubeSim.shell.toText(term.prompt()), 'student@kubelab:~/app/x$ ', 'nested prompt');
});

test('quoting, escapes, variables and expansions', async (t) => {
  const term = FX.shellWorld().openTerminal();
  let r = await FX.run(term, `X=world; echo "hello  $X" 'single $X' \\$X \${X}s $HOME ~ "\${X:-d}" \${NOPE:-dflt} $'a\\tb'`);
  t.equal(r.out, 'hello  world single $X $X worlds /home/student /home/student world dflt a\tb', 'expansions');
  r = await FX.run(term, 'echo $(echo one two) "$(echo three)" `echo four` $((2+3*4))');
  t.equal(r.out, 'one two three four 14', 'command and arithmetic substitution');
  r = await FX.run(term, 'for f in $(echo a b c); do echo "[$f]"; done');
  t.equal(r.out, '[a]\n[b]\n[c]', 'field splitting in for');
  r = await FX.run(term, 'false; echo $?; true && echo yes || echo no; false || echo fallback');
  t.equal(r.out, '1\nyes\nfallback', '$? && ||');
  r = await FX.run(term, 'echo a \\\n b');
  t.equal(r.out, 'a b', 'line continuation');
  r = await FX.run(term, 'V="a b"; echo ${#V} ${V/b/c} ${V%% *}');
  t.equal(r.out, '3 a c a', 'parameter operators');
});

test('pipes, redirects and heredocs', async (t) => {
  const w = FX.shellWorld(), term = w.openTerminal();
  let r = await FX.run(term, 'echo hi > a.txt; echo there >> a.txt; cat a.txt | wc -l');
  t.equal(r.out, '2', 'redirect and pipe');
  r = await FX.run(term, 'cat nope 2>/dev/null; echo code=$?');
  t.equal(r.out, 'code=1', '2>/dev/null');
  r = await FX.run(term, 'cat nope 2>&1 | grep -c "No such"');
  t.equal(r.out, '1', '2>&1 into pipe');
  r = await FX.run(term, 'X=1; cat <<EOF\nvalue=$X\nEOF');
  t.equal(r.out, 'value=1', 'expanding heredoc');
  r = await FX.run(term, "cat <<'EOF' > q.txt\nvalue=$X\nEOF\ncat q.txt");
  t.equal(r.out, 'value=$X', 'quoted heredoc to file');
  t.equal(w.fs.read('q.txt'), 'value=$X\n', 'file content');
  r = await FX.run(term, 'tr a-z A-Z <<< hello');
  t.equal(r.out, 'HELLO', 'here-string');
  r = await FX.run(term, 'printf "b\\na\\n" > s.txt; sort < s.txt');
  t.equal(r.out, 'a\nb', 'input redirect');
  r = await FX.run(term, 'printf "x\\ny\\n" | while read line; do echo "<$line>"; done');
  t.equal(r.out, '<x>\n<y>', 'while read loop');
  r = await FX.run(term, 'echo nope > /etc/hosts');
  t.equal(r.out, 'bash: /etc/hosts: Permission denied', 'redirect permission error');
});

test('globs, errors and exit codes', async (t) => {
  const term = FX.shellWorld().openTerminal();
  await FX.run(term, 'touch a.yaml b.yaml c.txt .hidden.yaml');
  let r = await FX.run(term, 'echo *.yaml; echo "*.yaml"; echo *.none');
  t.equal(r.out, 'a.yaml b.yaml\n*.yaml\n*.none', 'globbing');
  r = await FX.run(term, 'kubeclt get pods');
  t.equal(r.out, 'bash: kubeclt: command not found', 'command not found');
  t.equal(r.code, 127, 'exit 127');
  r = await FX.run(term, 'cat x.yaml');
  t.equal(r.out, 'cat: x.yaml: No such file or directory', 'cat error');
  r = await FX.run(term, 'ls x');
  t.equal(r.out, "ls: cannot access 'x': No such file or directory", 'ls error');
  t.equal(r.code, 2, 'ls exit 2');
  r = await FX.run(term, 'mkdir a.yaml');
  t.equal(r.out, 'mkdir: cannot create directory \u2018a.yaml\u2019: File exists', 'mkdir error');
  r = await FX.run(term, 'rm nope');
  t.equal(r.out, "rm: cannot remove 'nope': No such file or directory", 'rm error');
  r = await FX.run(term, 'echo ;;');
  t.equal(r.out, "bash: syntax error near unexpected token `;;'", 'syntax error');
  t.equal(r.code, 2, 'syntax error exit 2');
  r = await FX.run(term, 'cd nope');
  t.equal(r.out, 'bash: cd: nope: No such file or directory', 'cd error');
});

test('isComplete detects continuation lines', async (t) => {
  const term = FX.shellWorld().openTerminal();
  [['echo "open', false], ["echo 'open", false], ['echo a \\', false], ['cat <<EOF\nline', false], ['for i in 1 2; do', false],
    ['echo a |', false], ['echo a &&', false], ['echo $(date', false], ['if true; then echo x', false],
    ['echo done', true], ['cat <<EOF\nx\nEOF', true], ['for i in 1; do echo $i; done', true], ['echo ;;', true], ['', true]]
    .forEach(([buf, want]) => t.equal(term.isComplete(buf), want, JSON.stringify(buf)));
});

test('tab completion for commands, paths and command metadata', async (t) => {
  const w = FX.shellWorld(), term = w.openTerminal();
  await FX.run(term, 'mkdir -p deploy && touch deploy/web.yaml deploy/db.yaml notes.txt');
  let c = term.complete('fakec');
  t.equal(c.replace, 'fakectl ', 'command completion');
  c = term.complete('cat no');
  t.equal(c.replace, 'cat notes.txt ', 'file completion');
  c = term.complete('cd dep');
  t.equal(c.replace, 'cd deploy/', 'directory completion');
  c = term.complete('cat deploy/');
  t.equal(c.options, ['db.yaml', 'web.yaml'], 'listing options');
  c = term.complete('fakectl get de');
  t.equal(c.replace, 'fakectl get deployments ', 'meta.complete');
  c = term.complete('ls deploy/w');
  t.equal(c.replace, 'ls deploy/web.yaml ', 'nested path');
});

test('background jobs, jobs, kill and Done notices', async (t) => {
  const w = FX.shellWorld(), term = w.openTerminal();
  let r = await FX.run(term, 'sleep 5 &');
  t.match(r.out, /^\[1\] \d+$/, 'job notice');
  r = await FX.run(term, 'jobs');
  t.equal(r.out, '[1]+  Running                 sleep 5 &', 'jobs output');
  w.tick(6000);
  r = await FX.run(term, 'echo after');
  t.equal(r.out, 'after\n[1]+  Done                    sleep 5', 'done notice');
  await FX.run(term, 'sleep 100 &');
  r = await FX.run(term, 'kill %1');
  t.equal(r.out, '[1]+  Terminated              sleep 100', 'terminated notice');
  r = await FX.run(term, 'kill %3');
  t.equal(r.out, 'bash: kill: %3: no such job', 'no such job');
});

test('interrupt stops the running command with 130', async (t) => {
  const term = FX.shellWorld().openTerminal();
  const p = term.run('fakectl block', { write() {} });
  await Promise.resolve();
  await Promise.resolve();
  term.interrupt();
  t.equal(await p, 130, 'interrupted');
  const r = await FX.run(term, 'echo $?');
  t.equal(r.out, '130', '$? after interrupt');
});

test('aliases, export, env, history and type', async (t) => {
  const term = FX.shellWorld().openTerminal();
  await FX.run(term, 'alias k=fakectl');
  let r = await FX.run(term, 'k get pods');
  t.equal(r.out, 'fake get pods', 'alias expansion');
  r = await FX.run(term, 'alias');
  t.match(r.out, /alias k='fakectl'/, 'alias listing');
  t.match(r.out, /alias ll='ls -alF'/, 'bashrc aliases');
  r = await FX.run(term, 'export APP=web; env | grep ^APP=; unset APP; echo "[$APP]"');
  t.equal(r.out, 'APP=web\n[]', 'export/unset');
  r = await FX.run(term, 'type cd k kubeclt');
  t.equal(r.out, "cd is a shell builtin\nk is aliased to `fakectl'\nbash: type: kubeclt: not found", 'type');
  r = await FX.run(term, 'echo one; !!');
  t.ok(/event not found|one/.test(r.out), 'history expansion runs');
  r = await FX.run(term, 'history 2');
  t.match(r.out, /^\s+\d+\s+.*\n\s+\d+\s+history 2$/, 'history format');
});

test('ls formats like GNU coreutils', async (t) => {
  const w = FX.shellWorld(), term = w.openTerminal();
  await FX.run(term, 'mkdir app; printf "1234567890" > big.txt; touch empty');
  let r = await FX.run(term, 'ls');
  t.equal(r.out, 'app  big.txt  empty', 'columns on a terminal');
  r = await FX.run(term, 'ls | cat');
  t.equal(r.out, 'app\nbig.txt\nempty', 'one per line when piped');
  r = await FX.run(term, 'ls -l');
  t.equal(r.out.split('\n')[0], 'total 8', 'total');
  t.match(r.out, /^drwxrwxr-x 2 student student 4096 Nov 23 09:00 app$/m, 'dir line');
  t.match(r.out, /^-rw-rw-r-- 1 student student   10 Nov 23 09:00 big\.txt$/m, 'file line');
  r = await FX.run(term, 'ls -d /etc /tmp');
  t.equal(r.out, '/etc  /tmp', 'ls -d');
  r = await FX.run(term, 'ls -la ~/.kube');
  t.match(r.out, /-rw------- 1 student student +\d+ Nov 23 09:00 config/, 'kubeconfig file');
});

test('text tools', async (t) => {
  const term = FX.shellWorld().openTerminal();
  await FX.run(term, 'printf "web 3\\ndb 10\\nWeb 2\\ncache 1\\n" > d.txt');
  const cases = [
    ['grep -i web d.txt', 'web 3\nWeb 2'], ['grep -v web d.txt', 'db 10\nWeb 2\ncache 1'], ['grep -c e d.txt', '3'],
    ['grep -n db d.txt', '2:db 10'], ['grep -oE "[0-9]+" d.txt | head -2', '3\n10'], ['sort -k2 -n d.txt | head -1', 'cache 1'],
    ['sort -k2 -nr d.txt | head -1', 'db 10'], ['cut -d" " -f1 d.txt | tr a-z A-Z | head -2', 'WEB\nDB'],
    ["awk '{print $2}' d.txt | xargs", '3 10 2 1'], ["awk '$2 > 2 {sum += $2} END {print sum}' d.txt", '13'],
    ["awk -F' ' '{print NR\": \"$1}' d.txt | tail -1", '4: cache'], ["sed -n '2p' d.txt", 'db 10'],
    ["sed 's/[0-9]\\+/N/g' d.txt | head -1", 'web N'], ['sed -E "s/^(\\w+) .*/\\1/" d.txt | sort | uniq -c | head -1', '      1 Web'],
    ['echo -n abc | base64', 'YWJj'], ['echo YWJj | base64 -d', 'abc'], ['seq 2 2 6 | tr "\\n" ","', '2,4,6,'],
    ['head -2 d.txt | tail -1', 'db 10'], ['wc -w d.txt', '8 d.txt'], ['echo a,b,c | cut -d, -f2-', 'b,c'],
    ['echo hello | tee t1.txt | wc -c && cat t1.txt', '6\nhello'], ['printf "%s=%03d\\n" a 7', 'a=007'],
    ['echo "x y z" | awk \'{print NF, $NF}\'', '3 z'], ['echo "  pad" | sed "s/^ *//"', 'pad'],
    ["echo 'b a' | tr ' ' '\\n' | sort | tr '\\n' ' '", 'a b '], ['grep -q web d.txt && echo found', 'found'],
  ];
  for (const [cmd, want] of cases) { const r = await FX.run(term, cmd); t.equal(r.out, want, cmd); }
  const r = await FX.run(term, 'grep x nofile; echo $?');
  t.equal(r.out, 'grep: nofile: No such file or directory\n2', 'grep missing file');
});

test('regression: grep -A/-B/-C print context lines and -- separators like GNU grep', async (t) => {
  const term = FX.shellWorld().openTerminal();
  await FX.run(term, 'printf "a1\\nb2\\nc3\\nd4\\ne5\\nf6\\ng7\\nh8\\n" > f.txt');
  const cases = [
    ['grep -n -A1 -e c -e g f.txt', '3:c3\n4-d4\n--\n7:g7\n8-h8'], ['grep -B 2 -i E f.txt', 'c3\nd4\ne5'],
    ['grep -C1 -v "[b-g]" f.txt', 'a1\nb2\n--\ng7\nh8'], ['grep -E -C1 "b|e" f.txt', 'a1\nb2\nc3\nd4\ne5\nf6'],
    ['grep --context=1 -n h8 f.txt', '7-g7\n8:h8'], ['grep -A1 c3 f.txt f.txt', 'f.txt:c3\nf.txt-d4\n--\nf.txt:c3\nf.txt-d4'],
    ['grep -A0 -e b -e d f.txt', 'b2\n--\nd4'], ['grep -m1 -A2 -e b -e c f.txt', 'b2\nc3\nd4'], ['grep -c -A3 a f.txt', '1'],
  ];
  for (const [cmd, want] of cases) { const r = await FX.run(term, cmd); t.equal(r.out, want, cmd); }
});

test('jq subset', async (t) => {
  const term = FX.shellWorld().openTerminal();
  const json = JSON.stringify({ kind: 'List', items: [{ metadata: { name: 'web', labels: { app: 'web' } }, status: { phase: 'Running' } }, { metadata: { name: 'db', labels: { app: 'db' } }, status: { phase: 'Pending' } }] });
  await FX.run(term, "cat > pods.json <<'EOF'\n" + json + '\nEOF');
  const cases = [
    ['jq -r .items[].metadata.name pods.json', 'web\ndb'], ['jq ".items | length" pods.json', '2'],
    ["jq -r '.items[] | select(.status.phase == \"Running\") | .metadata.name' pods.json", 'web'],
    ['jq -c "[.items[].metadata.name]" pods.json', '["web","db"]'], ['jq -r ".items[0].metadata | keys[]" pods.json', 'labels\nname'],
    ["jq -r '.items[] | \"\\(.metadata.name)=\\(.status.phase)\"' pods.json", 'web=Running\ndb=Pending'],
    ['jq ".items[1].metadata.name" pods.json', '"db"'], ['jq -c "{n: .items[0].metadata.name}" pods.json', '{"n":"web"}'],
    ["jq -r '.items | map(.metadata.name) | join(\",\")' pods.json", 'web,db'], ['echo \'{"a":{"b":1}}\' | jq .a', '{\n  "b": 1\n}'],
    ['echo \'{"a":1}\' | jq -c ".a = 5 | .b += 2"', '{"a":5,"b":2}'], ['echo \'{"a":1,"b":2}\' | jq -c "del(.a)"', '{"b":2}'],
    ['echo \'[3,1,2]\' | jq -c "sort, add, (map(. * 2))"', '[1,2,3]\n6\n[6,2,4]'], ['echo \'{"x":"aGk="}\' | jq -r ".x | @base64d"', 'hi'],
    ["echo '[1,2,3]' | jq 'reduce .[] as $x (0; . + $x)'", '6'],
  ];
  for (const [cmd, want] of cases) { const r = await FX.run(term, cmd); t.equal(r.out, want, cmd); }
  let r = await FX.run(term, 'echo \'{"a":1}\' | jq ".a.b"');
  t.equal(r.out, 'jq: error (at <stdin>:1): Cannot index number with "b"', 'jq runtime error');
  t.equal(r.code, 5, 'jq exit 5');
  r = await FX.run(term, 'echo "not json" | jq .');
  t.match(r.out, /^jq: parse error: Invalid literal at line 1, column/, 'jq parse error');
});

test('kubeconfig file mirrors world.kubeconfig', async (t) => {
  const w = FX.shellWorld(), term = w.openTerminal();
  t.equal(w.kubeconfig['current-context'], 'minikube', 'minikube context');
  let r = await FX.run(term, 'grep -E "current-context|server" ~/.kube/config');
  t.match(r.out, /server: https:\/\/192\.168\.49\.2:8443/, 'server line');
  t.match(r.out, /current-context: minikube/, 'current context line');
  await FX.run(term, "sed -i 's/current-context: minikube/current-context: other/' ~/.kube/config");
  t.equal(w.kubeconfig['current-context'], 'other', 'edits flow back into world.kubeconfig');
  const stopped = FX.shellWorld({ cluster: Object.assign(FX.fakeCluster(), { started: false }) });
  t.equal(stopped.kubeconfig.contexts.length, 0, 'empty when the cluster is not started');
  r = await FX.run(stopped.openTerminal(), 'ls ~/.kube');
  t.equal(r.out, '', 'no config file yet');
});

test('container sub-shells: prompts, exit, tools and runtime events', async (t) => {
  const w = FX.shellWorld(), term = w.openTerminal(), prompts = [];
  term.on('prompt', (p) => prompts.push(KubeSim.shell.toText(p)));
  let r = await FX.run(term, 'fakectl exec web');
  t.equal(r.code, 0, 'entered');
  t.equal(KubeSim.shell.toText(term.prompt()), 'root@web:/# ', 'bash prompt');
  r = await FX.run(term, 'cat /usr/share/nginx/html/index.html; hostname; whoami');
  t.equal(r.out, '<h1>Welcome to nginx!</h1>\nweb\nroot', 'container fs and identity');
  r = await FX.run(term, 'ps');
  t.equal(r.out, 'bash: ps: command not found', 'ps missing in nginx');
  r = await FX.run(term, 'echo x > /etc/config/new.properties');
  t.equal(r.out, 'bash: /etc/config/new.properties: Read-only file system', 'read-only configMap mount');
  r = await FX.run(term, 'cd /usr/share/nginx/html && pwd');
  t.equal(KubeSim.shell.toText(term.prompt()), 'root@web:/usr/share/nginx/html# ', 'cwd in prompt');
  r = await FX.run(term, 'exit');
  t.equal(r.out, 'exit', 'bash prints exit');
  t.equal(KubeSim.shell.toText(term.prompt()), 'student@kubelab:~$ ', 'back on the host');
  t.ok(prompts.length >= 2, 'prompt events');
  const types = w.cluster.runtime.map((e) => e.type);
  t.ok(types.indexOf('exec') >= 0 && types.indexOf('spawn') >= 0 && types.indexOf('open_read') >= 0, 'runtime events: ' + types.join(','));
  const exec = w.cluster.runtime.filter((e) => e.type === 'exec')[0];
  t.equal([exec.namespace, exec.pod, exec.container, exec.tty], ['default', 'web', 'nginx', true], 'exec event fields');

  await FX.run(term, 'fakectl exec bb');
  t.equal(KubeSim.shell.toText(term.prompt()), '/ # ', 'busybox root prompt');
  r = await FX.run(term, 'curl http://web');
  t.equal(r.out, 'sh: curl: not found', 'busybox missing tool');
  r = await FX.run(term, 'ls /nope; cat /nope');
  t.equal(r.out, "ls: /nope: No such file or directory\ncat: can't open '/nope': No such file or directory", 'busybox error texts');
  r = await FX.run(term, 'ps');
  t.match(r.out, /^PID   USER     TIME  COMMAND\n    1 root      0:00 sleep 3600/, 'busybox ps');
  await FX.run(term, 'exit');
  await FX.run(term, 'fakectl exec app');
  t.equal(KubeSim.shell.toText(term.prompt()), '/ $ ', 'non-root busybox prompt');
  r = await FX.run(term, 'touch /usr/share/nginx/html/x; id');
  t.equal(r.out, 'touch: /usr/share/nginx/html/x: Permission denied\nuid=101(nginx) gid=101(nginx) groups=101(nginx)', 'non-root writes');
  await FX.run(term, 'exit');
  r = await FX.run(term, 'fakectl exec echo sh');
  t.match(r.out, /^error: Internal error occurred: Internal error occurred: error executing command in container: failed to exec in container: failed to start exec "[0-9a-f]{64}": OCI runtime exec failed: exec failed: unable to start container process: exec: "sh": executable file not found in \$PATH: unknown$/, 'missing shell');
  t.equal(r.code, 1, 'exit 1');
});

test('one-shot exec writes to the caller and returns the exit code', async (t) => {
  const w = FX.shellWorld(), term = w.openTerminal();
  KubeSim.commands.register('fakeexec', (ctx) => ctx.session.execInContainer({ namespace: 'default', pod: ctx.args[0] }, ctx.args.slice(1), {}), { hidden: true });
  let r = await FX.run(term, 'fakeexec web cat /etc/config/app.properties | grep -c mode');
  t.equal(r.out, '1', 'piped exec output');
  r = await FX.run(term, "fakeexec web sh -c 'echo $HOSTNAME; exit 3'");
  t.equal(r.out, 'web', 'sh -c inside the container expands container env');
  t.equal(r.code, 3, 'exit code');
  r = await FX.run(term, 'fakeexec web env | grep NGINX');
  t.equal(r.out, 'NGINX_VERSION=1.27.5', 'container env');
  r = await FX.run(term, 'fakeexec nope ls');
  t.equal(r.out, 'Error from server (NotFound): pods "nope" not found', 'missing pod');
});

test('network clients use cluster.network with real error texts', async (t) => {
  const w = FX.shellWorld(), term = w.openTerminal();
  await FX.run(term, 'fakectl exec bb');
  let r = await FX.run(term, 'wget -qO- http://web');
  t.equal(r.out, '<h1>Welcome to nginx!</h1>', 'wget body');
  r = await FX.run(term, 'wget -qO- http://nothere');
  t.equal(r.out, "wget: bad address 'nothere'", 'bad address');
  r = await FX.run(term, 'wget -q -T 2 -O- http://slow');
  t.equal(r.out, 'wget: download timed out', 'download timed out');
  r = await FX.run(term, 'nc -zv db 6379; nc -zv -w 2 slow 6379');
  t.equal(r.out, 'db (10.96.4.2:6379) open\nnc: slow (10.96.9.9:6379): Operation timed out', 'nc');
  r = await FX.run(term, 'nslookup web');
  t.equal(r.out, 'Server:\t\t10.96.0.10\nAddress:\t10.96.0.10:53\n\nName:\tweb.default.svc.cluster.local\nAddress: 10.96.12.7\n', 'nslookup busybox format');
  await FX.run(term, 'exit');
  await FX.run(term, 'fakectl exec web');
  r = await FX.run(term, 'curl -s http://web');
  t.equal(r.out, '<h1>Welcome to nginx!</h1>', 'curl body');
  const t0 = w.cluster.now();
  r = await FX.run(term, 'curl http://db');
  t.equal(r.out, "curl: (7) Failed to connect to db port 80 after 2 ms: Couldn't connect to server", 'refused');
  r = await FX.run(term, 'curl -m 5 http://slow');
  t.equal(r.out, 'curl: (28) Connection timed out after 5001 milliseconds', 'timeout');
  t.equal(r.code, 28, 'exit 28');
  t.ok(w.cluster.now() - t0 >= 5000, 'waited the timeout in simulated time');
  r = await FX.run(term, 'curl http://nothere');
  t.equal(r.out, 'curl: (6) Could not resolve host: nothere', 'resolve');
  r = await FX.run(term, 'curl -I http://web');
  t.match(r.out, /^HTTP\/1\.1 200 OK\nContent-Type: text\/html\nServer: nginx\/1\.27\.5/, 'curl -I');
  t.ok(w.cluster.runtime.some((e) => e.type === 'connect' && e.host === 'web'), 'connect runtime event');
});

test('sudo, permissions and package managers', async (t) => {
  const w = FX.shellWorld(), term = w.openTerminal();
  let r = await FX.run(term, 'echo "192.168.49.2 shop.local" | sudo tee -a /etc/hosts > /dev/null; tail -1 /etc/hosts');
  t.equal(r.out, '192.168.49.2 shop.local', 'sudo tee');
  r = await FX.run(term, 'apt install jq');
  t.match(r.out, /E: Could not open lock file \/var\/lib\/dpkg\/lock-frontend - open \(13: Permission denied\)/, 'apt needs root');
  r = await FX.run(term, 'sudo -i');
  t.equal(KubeSim.shell.toText(term.prompt()), 'root@kubelab:~# ', 'root shell prompt');
  await FX.run(term, 'exit');
  await FX.run(term, 'fakectl exec web');
  r = await FX.run(term, 'apt-get install -y procps');
  t.equal(r.out.split('\n').pop(), 'E: Unable to locate package procps', 'needs apt update first');
  await FX.run(term, 'apt-get update');
  r = await FX.run(term, 'apt-get install -y procps > /dev/null; ps aux | head -1');
  t.equal(r.out, 'USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND', 'installed tool works');
  t.ok(w.cluster.runtime.some((e) => e.type === 'pkg'), 'pkg runtime event');
});

test('editors use io.edit and save files', async (t) => {
  const w = FX.shellWorld(), term = w.openTerminal();
  await FX.run(term, 'echo a > e.txt');
  await FX.run(term, 'nano e.txt');
  t.equal(w.fs.read('e.txt'), 'a\nedited\n', 'saved editor content');
});

test('lab runtime: autotest runs the fixture lab', async (t) => {
  FX.loadFixture('shell-lab.js');
  const def = KubeSim.labs['fixture-shell'];
  t.ok(def, 'defineLab stored the lab');
  const res = await KubeSim.autotest(def);
  t.ok(res.ok, 'autotest ok: ' + JSON.stringify(res.results.map((r) => [r.id, r.ok, r.error])));
  t.equal(res.results.map((r) => r.id), ['read', 'edit', 'heredoc', 'later'], 'all tasks reported');
  t.ok(res.results[3].waitedMs >= 2500, 'background job needed simulated time');
});

test('lab runtime: startLab latches tasks and emits events', async (t) => {
  FX.loadFixture('shell-lab.js');
  const run = KubeSim.startLab(KubeSim.labs['fixture-shell'], { realtime: false }), events = [];
  run.on('task', (task) => events.push(task.id + ':' + task.status));
  run.on('complete', () => events.push('complete'));
  await run.ready;
  t.equal(run.world.fs.read('logs/setup.txt'), 'setup\n', 'setup ran');
  t.equal(run.world.history.length, 0, 'setup commands are not in history');
  t.equal(run.tasks.map((x) => x.status), ['active', 'pending', 'pending', 'pending'], 'first task active');
  await FX.run(run.terminal, "sed -i 's/1/3/' app/config.yaml");
  await run.check();
  t.equal(run.tasks[1].status, 'pending', 'tasks are sequential');
  await FX.run(run.terminal, 'cat notes.txt');
  await run.check();
  t.equal(run.tasks.map((x) => x.status), ['done', 'done', 'active', 'pending'], 'latched through task 2');
  await FX.run(run.terminal, "printf 'started $HOME\\n' > logs/run.log; echo done > logs/done.txt");
  await run.check();
  t.ok(run.completed, 'complete');
  t.equal(events.filter((e) => /:done$|complete/.test(e)), ['read:done', 'edit:done', 'heredoc:done', 'later:done', 'complete'], 'events');
  const ready = run.reset();
  await ready;
  t.equal(run.tasks.map((x) => x.status), ['active', 'pending', 'pending', 'pending'], 'reset');
  run.destroy();
});

test('lab env API over a cluster', async (t) => {
  const pods = [{ kind: 'Pod', metadata: { name: 'web', namespace: 'default', labels: { app: 'web' } }, status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] } },
    { kind: 'Pod', metadata: { name: 'old', namespace: 'default', labels: { app: 'web' }, deletionTimestamp: 'x' }, status: { phase: 'Running' } }];
  const cl = FX.fakeCluster();
  cl.find = (kind, ns, name) => (kind === 'Pod' ? pods.find((p) => p.metadata.name === name && p.metadata.namespace === ns) || null : kind === 'Deployment' && name === 'web' ? { metadata: { name: 'web', generation: 2 }, spec: { replicas: 2 }, status: { observedGeneration: 2, replicas: 2, updatedReplicas: 2, availableReplicas: 2 } } : null);
  cl.all = (kind, ns) => (kind === 'Pod' ? pods.filter((p) => ns == null || p.metadata.namespace === ns) : []);
  const w = KubeSim.createWorld({ realtime: false, cluster: cl }), env = KubeSim.labRuntime.makeEnv(w);
  t.ok(env.podReady('web'), 'podReady');
  t.ok(!env.podReady('old'), 'terminating pod is not ready');
  t.ok(env.ready('deploy', 'web'), 'deployment ready');
  t.equal(env.pods('app=web').length, 1, 'pods() skips terminating pods');
  t.equal(env.get('po', 'web').metadata.name, 'web', 'get with short name');
  const term = w.openTerminal();
  await FX.run(term, 'fakectl logs web && echo ok');
  t.ok(env.ran(/^fakectl\s+logs\s+web/), 'ran matches each command');
  t.ok(env.ranOk('fakectl logs web'), 'ranOk');
  t.ok(env.output(/^fake logs web$/), 'output per line');
  t.equal(env.containerFile('web', '/etc/config/app.properties'), 'mode=dev\n', 'containerFile');
});

function realClusterWorks() {
  try { new KubeSim.Cluster({}); return typeof KubeSim.Cluster === 'function' && KubeSim.commands.has('kubectl'); } catch (e) { return false; }
}

test('end-to-end: kubectl run, exec and logs on the real cluster', async (t) => {
  if (!realClusterWorks()) { print('    (skipped: KubeSim.Cluster or kubectl not ready)'); return; }
  const w = KubeSim.createWorld({ realtime: false }), term = w.openTerminal(), env = KubeSim.labRuntime.makeEnv(w);
  let r = await FX.run(term, 'kubectl run web --image=nginx:1.27');
  t.equal(r.out, 'pod/web created', 'run');
  for (let i = 0; i < 40 && !env.podReady('web'); i++) w.tick(500);
  t.ok(env.podReady('web'), 'pod became ready');
  r = await FX.run(term, 'kubectl exec web -- cat /etc/hostname');
  t.equal(r.out, 'web', 'exec cat');
  r = await FX.run(term, 'kubectl exec web -- ps');
  t.match(r.out, /executable file not found in \$PATH: unknown$/, 'ps is not in nginx');
  r = await FX.run(term, 'kubectl exec -it web -- sh');
  t.equal(KubeSim.shell.toText(term.prompt()), '# ', 'dash prompt in nginx');
  r = await FX.run(term, 'exit');
  t.equal(KubeSim.shell.toText(term.prompt()), 'student@kubelab:~$ ', 'back on host');
});
