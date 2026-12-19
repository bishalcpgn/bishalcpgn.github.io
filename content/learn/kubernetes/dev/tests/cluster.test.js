/* Tests for the cluster model: util.js, yaml.js, images.js, cluster.js, controllers.js, network.js. */

const U = KubeSim.util;
const Y = KubeSim.yaml;

function yamlErr(text) {
  try { Y.parse(text); return null; } catch (e) { return e.message; }
}

/* ---------- util ---------- */

test('util: age() matches kubectl HumanDuration', async (t) => {
  const s = 1000, m = 60 * s, h = 60 * m, d = 24 * h;
  t.equal(U.age(0), '0s');
  t.equal(U.age(45 * s), '45s');
  t.equal(U.age(119 * s), '119s');
  t.equal(U.age(5 * m + 3 * s), '5m3s');
  t.equal(U.age(45 * m), '45m');
  t.equal(U.age(3 * h + 20 * m), '3h20m');
  t.equal(U.age(20 * h), '20h');
  t.equal(U.age(3 * d + 4 * h), '3d4h');
  t.equal(U.age(200 * d), '200d');
  t.equal(U.age(2 * 365 * d + 30 * d), '2y30d');
});

test('util: table() aligns like kubectl tabwriter', async (t) => {
  const lines = U.table([['NAME', 'READY', 'STATUS', 'RESTARTS', 'AGE'], ['web', '1/1', 'Running', '0', '12s']]);
  t.equal(lines[0], 'NAME   READY   STATUS    RESTARTS   AGE');
  t.equal(lines[1], 'web    1/1     Running   0          12s');
});

test('util: quantities, selectors, base64, hashes', async (t) => {
  t.equal(U.parseQuantity('250m'), 0.25);
  t.equal(U.parseQuantity('128Mi'), 134217728);
  t.equal(U.parseQuantity('1G'), 1e9);
  t.ok(isNaN(U.parseQuantity('128 Mi')), 'space is invalid');
  t.equal(U.formatCpu(250), '250m');
  t.equal(U.formatCpu(2000), '2');
  t.equal(U.formatMem(134217728), '128Mi');
  t.equal(U.canonicalQuantity('0.5'), '500m');
  t.equal(U.canonicalQuantity('1024Mi'), '1Gi');
  t.equal(U.canonicalQuantity('1.5Gi'), '1536Mi');
  t.equal(U.canonicalQuantity('2000m'), '2');
  const sel = U.parseSelector('app=web,tier!=db,env in (a,b),!legacy');
  t.ok(sel({ app: 'web', env: 'a' }), 'matches');
  t.ok(!sel({ app: 'web', env: 'c' }), 'env not in set');
  t.ok(!sel({ app: 'web', env: 'a', legacy: 'x' }), '!legacy');
  t.ok(!sel({ app: 'web', env: 'a', tier: 'db' }), 'tier!=db');
  t.ok(U.parseSelector('app=').error === null, 'empty value ok');
  t.ok(U.parseSelector('app in (a').error, 'parse error reported');
  t.ok(U.matchLabels({ matchLabels: { app: 'web' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['fe'] }] }, { app: 'web', tier: 'fe' }));
  t.ok(U.matchLabels({ app: 'web' }, { app: 'web', x: '1' }), 'service selector map');
  t.equal(U.b64encode('héllo ✓'), 'aMOpbGxvIOKckw==');
  t.equal(U.b64decode('aMOpbGxvIOKckw=='), 'héllo ✓');
  t.equal(U.b64validate('cGFzc3dvcmQ='), -1);
  t.equal(U.b64validate('password'), -1);
  t.equal(U.b64validate('pass word'), 4);
  t.equal(U.b64validate('hello'), 4);
  const h = U.podTemplateHash({ spec: { containers: [{ name: 'web', image: 'nginx' }] } });
  t.match(h, /^[4-9bcdf]{6,10}$/, 'pod-template-hash alphabet');
  t.equal(h, U.podTemplateHash({ spec: { containers: [{ image: 'nginx', name: 'web' }] } }), 'hash is stable across key order');
  const r = U.rng(42);
  t.match(U.randomSuffix(r), /^[bcdfghjklmnpqrstvwxz2456789]{5}$/);
  t.match(U.uid(r), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  t.equal(U.isoTime(Date.UTC(2026, 0, 2, 3, 4, 5)), '2026-01-02T03:04:05Z');
  t.equal(U.parseDuration('1h30m'), 5400000);
});

test('util: jsonPath subset', async (t) => {
  const list = { items: [
    { metadata: { name: 'a', labels: { app: 'web' } }, status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] }, spec: { containers: [{ image: 'nginx:1.27' }, { image: 'busybox' }] } },
    { metadata: { name: 'b', labels: { 'app.kubernetes.io/name': 'x' } }, status: { phase: 'Pending', conditions: [{ type: 'Ready', status: 'False' }] }, spec: { containers: [{ image: 'redis' }] } },
  ] };
  t.equal(U.jsonPath(list, '{.items[*].metadata.name}'), 'a b');
  t.equal(U.jsonPath(list, '{.items[0].metadata.name}'), 'a');
  t.equal(U.jsonPath(list, '{range .items[*]}{.metadata.name}{"\\t"}{.status.phase}{"\\n"}{end}'), 'a\tRunning\nb\tPending\n');
  t.equal(U.jsonPath(list, '{.items[?(@.status.phase=="Pending")].metadata.name}'), 'b');
  t.equal(U.jsonPath(list.items[0], '{.status.conditions[?(@.type=="Ready")].status}'), 'True');
  t.equal(U.jsonPath(list, '{..image}'), 'nginx:1.27 busybox redis');
  t.equal(U.jsonPath(list.items[0], '{.metadata.labels}'), '{"app":"web"}');
  t.equal(U.jsonPath(list.items[1], '{.metadata.labels.app\\.kubernetes\\.io/name}'), 'x');
  t.equal(U.jsonPath(list, '{.items[-1:].metadata.name}'), 'b');
  t.equal(U.jsonPath(list, 'names: {.items[*].metadata.name}'), 'names: a b');
  t.equal(U.jsonPath(list, '{.missing.field}'), '');
});

/* ---------- yaml ---------- */

test('yaml: parses manifests learners write', async (t) => {
  const docs = Y.parse(`# a comment
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  labels:
    app: web   # trailing comment
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels: {app: web, tier: "front end"}
    spec:
      containers:
      - name: web
        image: nginx:1.27
        args: ["-g", 'daemon off;']
        ports:
          - containerPort: 80
            name: http
        env:
        - name: GREETING
          value: "hello: world"
        - name: EMPTY
          value: ''
        command:
        - sh
        - -c
        - |
          echo hi
          sleep 3600
---
apiVersion: v1
kind: ConfigMap
metadata: {name: cfg}
data:
  folded: >-
    one
    two

    three
  enabled: "true"
  port: "8080"
  path: /usr/share/nginx/html
  url: http://example.com:8080/x?y=1#frag
`);
  t.equal(docs.length, 2, 'two documents');
  const d = docs[0];
  t.equal(d.spec.replicas, 3);
  t.equal(d.metadata.labels.app, 'web');
  t.equal(d.spec.template.metadata.labels.tier, 'front end');
  const c = d.spec.template.spec.containers[0];
  t.equal(c.image, 'nginx:1.27');
  t.equal(c.args, ['-g', 'daemon off;']);
  t.equal(c.ports, [{ containerPort: 80, name: 'http' }]);
  t.equal(c.env[0].value, 'hello: world');
  t.equal(c.env[1].value, '');
  t.equal(c.command, ['sh', '-c', 'echo hi\nsleep 3600\n']);
  const cm = docs[1];
  t.equal(cm.data.folded, 'one two\nthree');
  t.equal(cm.data.enabled, 'true');
  t.equal(cm.data.url, 'http://example.com:8080/x?y=1#frag');
});

test('yaml: YAML 1.1 scalars like go-yaml v2', async (t) => {
  const [v] = Y.parse('a: yes\nb: off\nc: 0755\nd: 0x1F\ne: 1.5\nf: ~\ng: 1_000\nh: "123"\ni: 2024-01-02\nj: !!str 42\nk: .5\nl: -3\n');
  t.equal(v, { a: true, b: false, c: 493, d: 31, e: 1.5, f: null, g: 1000, h: '123', i: '2024-01-02T00:00:00Z', j: '42', k: 0.5, l: -3 });
  t.equal(Y.parse('---\n---\n# only comments\n'), [], 'empty documents are skipped');
  t.equal(Y.parse('{"kind": "Pod", "spec": {"containers": [{"name": "x"}]}}'), [{ kind: 'Pod', spec: { containers: [{ name: 'x' }] } }], 'JSON input');
  t.equal(Y.parse('x: &base {a: 1}\nz:\n  <<: *base\n  b: 2\n')[0].z, { a: 1, b: 2 }, 'anchors and merge keys');
  t.equal(Object.keys(Y.parse('y: 1\n')[0]), ['true'], 'YAML 1.1: y is a boolean key');
  t.equal(Y.parse('cmd: [sh, -c,\n  "echo a b"]\n')[0].cmd, ['sh', '-c', 'echo a b'], 'multi-line flow');
  t.equal(Y.parse('k: "a\\tb\\u00e9"\n')[0].k, 'a\tbé');
  t.equal(Y.parse("k: 'it''s'\n")[0].k, "it's");
  t.equal(Y.parse('k: long\n  plain\n  text\n')[0].k, 'long plain text');
  t.equal(Y.parse('- - a\n  - b\n- c\n')[0], [['a', 'b'], 'c']);
  t.equal(Y.parse('k: |+\n  a\n\n')[0].k, 'a\n\n');
  t.equal(Y.parse('k: |2-\n    indented\n')[0].k, '  indented');
  t.equal(Y.parse('-name: web\n')[0], { '-name': 'web' }, 'missing space after dash is a plain key');
});

test('yaml: error messages match kubectl', async (t) => {
  t.equal(yamlErr('apiVersion: v1\nkind: Pod\n\tmetadata:\n'), 'yaml: line 3: found character that cannot start any token');
  t.equal(yamlErr('metadata:\n  name: web\n    labels:\n      app: web\n'), 'yaml: line 3: mapping values are not allowed in this context');
  t.equal(yamlErr('spec:\n  containers:\n  - name: web\n    image: nginx\n      ports:\n'), 'yaml: line 5: mapping values are not allowed in this context');
  t.equal(yamlErr('apiVersion: v1\nkind: Pod\nmetadata:\n  name: test\n labels:\n    app: x\n'), 'yaml: line 4: did not find expected key');
  t.equal(yamlErr('containers:\n  - name: a\n - name: b\n'), 'yaml: line 2: did not find expected key');
  t.equal(yamlErr('args:\n  - a\n  b: c\n'), "yaml: line 2: did not find expected '-' indicator");
  t.equal(yamlErr('containers:\n- name: web\n  image nginx\n  ports: []\n'), "yaml: line 4: could not find expected ':'");
  t.equal(yamlErr('name: web: x\n'), 'yaml: line 1: mapping values are not allowed in this context');
  t.equal(yamlErr('a: "unterminated\nb: c\n'), 'yaml: line 3: found unexpected end of stream');
  t.equal(yamlErr('a: [1, 2\n'), "yaml: line 1: did not find expected ',' or ']'");
  t.equal(yamlErr('a: 1\na: 2\n'), 'yaml: unmarshal errors:\n  line 2: key "a" already set in map');
  t.equal(yamlErr('a: 1\n--- x\n'), 'invalid Yaml document separator: x');
  t.equal(yamlErr('a: - b\n'), 'yaml: line 1: block sequence entries are not allowed in this context');
  const err = (() => { try { Y.parse('a: 1\n---\nb:\n  c: 1\n d: 2\n'); } catch (e) { return e; } })();
  t.equal(err.message, 'yaml: line 2: did not find expected key', 'line numbers are relative to the document');
  t.equal(err.name, 'YAMLError');
});

test('yaml: stringify like kubectl -o yaml', async (t) => {
  const obj = {
    kind: 'Pod', apiVersion: 'v1',
    metadata: { name: 'web', creationTimestamp: '2026-01-02T03:04:05Z', labels: { run: 'web' }, annotations: { 'deployment.kubernetes.io/revision': '1' } },
    spec: { containers: [{ name: 'web', image: 'nginx', ports: [{ containerPort: 80 }], resources: {}, args: [] }], schedule: '*/1 * * * *' },
    status: { message: 'containers with unready status: [web]', empty: '', yes: 'yes', multi: 'line1\nline2\n', null: null, n: 3, b: true },
  };
  const out = Y.stringify(obj);
  t.equal(out, `apiVersion: v1
kind: Pod
metadata:
  annotations:
    deployment.kubernetes.io/revision: "1"
  creationTimestamp: "2026-01-02T03:04:05Z"
  labels:
    run: web
  name: web
spec:
  containers:
  - args: []
    image: nginx
    name: web
    ports:
    - containerPort: 80
    resources: {}
  schedule: '*/1 * * * *'
status:
  b: true
  empty: ""
  message: 'containers with unready status: [web]'
  multi: |
    line1
    line2
  "n": 3
  "null": null
  "yes": "yes"
`);
  t.ok(U.deepEqual(Y.parse(out)[0], obj), 'round trip');
  const long = { message: '0/1 nodes are available: 1 node(s) had untolerated taint {node.kubernetes.io/not-ready: }. preemption: 0/1 nodes are available: 1 Preemption is not helpful for scheduling.' };
  const wrapped = Y.stringify({ status: long });
  t.equal(wrapped, "status:\n  message: '0/1 nodes are available: 1 node(s) had untolerated taint {node.kubernetes.io/not-ready:\n    }. preemption: 0/1 nodes are available: 1 Preemption is not helpful for scheduling.'\n");
  t.equal(Y.parse(wrapped)[0].status, long, 'wrapped string round trips');
  t.equal(Y.stringify([['a', 'b'], { x: 1, y: [1, 2] }]), '- - a\n  - b\n- x: 1\n  "y":\n  - 1\n  - 2\n');
  t.equal(Y.stringify({ k10: 1, k9: 2, K: 3, '-x': 4 }), '-x: 4\nK: 3\nk9: 2\nk10: 1\n', 'natural key order');
  t.equal(Y.stringify({ s: 'tab\there', lead: ' x', colon: 'a:b', hash: 'a #b' }), 'colon: a:b\nhash: \'a #b\'\nlead: \' x\'\ns: "tab\\there"\n');
});

/* ---------- cluster model ---------- */

function mk(opts) { return new KubeSim.Cluster(Object.assign({ seed: 7 }, opts || {})); }
function applyYaml(c, text, opts) { return Y.parse(text).map((o) => c.apply(o, opts)); }
function getPod(c, name, ns) { return c.find('pods', ns || 'default', name); }
function until(c, fn, maxMs) { for (let t = 0; t <= (maxMs || 60000); t += 100) { if (fn()) return t; c.tick(100); } return -1; }
function cstat(p, i) { return p && p.status.containerStatuses && p.status.containerStatuses[i || 0]; }
function waitingReason(p) { const s = cstat(p); return s && s.state.waiting && s.state.waiting.reason; }
function ready(p) { return !!p && (p.status.conditions || []).some((x) => x.type === 'Ready' && x.status === 'True'); }
function reasons(c, obj) { return c.eventsFor(obj).map((e) => e.reason); }
function podYaml(name, image, extra) {
  return { apiVersion: 'v1', kind: 'Pod', metadata: { name, labels: { app: name } }, spec: Object.assign({ containers: [Object.assign({ name, image }, (extra && extra.container) || {})] }, (extra && extra.spec) || {}) };
}

test('cluster: boot looks like a fresh minikube', async (t) => {
  const c = mk({ nodes: 3 });
  t.equal(c.all('nodes').map((n) => n.metadata.name), ['minikube', 'minikube-m02', 'minikube-m03']);
  t.equal(c.all('ns').map((n) => n.metadata.name).sort(), ['default', 'kube-node-lease', 'kube-public', 'kube-system']);
  const sys = c.all('pods', 'kube-system');
  t.ok(sys.every((p) => p.status.phase === 'Running' && ready(p)), 'system pods running and ready');
  t.equal(sys.filter((p) => /^kube-proxy-/.test(p.metadata.name)).length, 3, 'kube-proxy per node');
  t.ok(sys.some((p) => /^coredns-[4-9bcdf]+-[a-z0-9]{5}$/.test(p.metadata.name)), 'coredns pod name');
  t.equal(c.find('svc', 'default', 'kubernetes').spec.clusterIP, '10.96.0.1');
  t.equal(c.find('svc', 'kube-system', 'kube-dns').spec.clusterIP, '10.96.0.10');
  t.ok(c.find('sc', null, 'standard').metadata.annotations['storageclass.kubernetes.io/is-default-class'] === 'true', 'default storage class');
  t.ok(c.find('sa', 'default', 'default') && c.find('cm', 'default', 'kube-root-ca.crt'), 'default SA and root CA');
  t.ok(['cluster-admin', 'admin', 'edit', 'view'].every((r) => c.find('clusterrole', null, r)), 'default cluster roles');
  t.equal(c.find('node', null, 'minikube-m02').status.addresses[0].address, '192.168.49.3');
  const age = c.now() - Date.parse(c.find('pod', 'kube-system', 'etcd-minikube').metadata.creationTimestamp);
  t.ok(age > 5 * 60e3, 'system pods are minutes old');
  t.equal(c.get('pods', 'default', 'nope').status.message, 'pods "nope" not found');
  const off = mk({ started: false });
  t.equal(off.list('pods').status.code, 503, 'API down before start');
});

test('cluster: pod lifecycle, events and logs', async (t) => {
  const c = mk();
  const r = c.create(podYaml('web', 'nginx:1.27'));
  t.ok(r.ok, 'created');
  let p = getPod(c, 'web');
  t.equal(p.status.phase, 'Pending');
  t.equal(p.status.qosClass, 'BestEffort');
  t.equal(p.spec.containers[0].imagePullPolicy, 'IfNotPresent');
  t.equal(p.spec.containers[0].terminationMessagePath, '/dev/termination-log');
  t.equal(p.spec.serviceAccountName, 'default');
  t.ok(p.spec.volumes[0].name.startsWith('kube-api-access-'), 'projected SA volume');
  t.equal(p.spec.tolerations.length, 2, 'default tolerations');
  c.tick(400);
  p = getPod(c, 'web');
  t.equal(p.spec.nodeName, 'minikube', 'scheduled');
  t.equal(waitingReason(p), 'ContainerCreating');
  const took = until(c, () => ready(getPod(c, 'web')), 10000);
  t.ok(took > 1500 && took < 7000, 'ready after pulling: ' + took);
  p = getPod(c, 'web');
  t.match(p.status.podIP, /^10\.244\.0\.\d+$/);
  t.equal(cstat(p).image, 'nginx:1.27');
  t.match(cstat(p).imageID, /^docker\.io\/library\/nginx@sha256:[0-9a-f]{64}$/);
  t.equal(reasons(c, p), ['Scheduled', 'Pulling', 'Pulled', 'Created', 'Started']);
  t.match(c.eventsFor(p)[2].message, /^Successfully pulled image "nginx:1\.27" in [\d.]+s \([\d.]+s including waiting\)\. Image size: \d+ bytes\.$/);
  const logs = c.logs('default', 'web');
  t.ok(logs.ok && logs.lines.some((l) => /Configuration complete; ready for start up/.test(l)), 'nginx logs');
  c.create(podYaml('web2', 'nginx:1.27'));
  until(c, () => ready(getPod(c, 'web2')), 5000);
  t.equal(c.eventsFor(getPod(c, 'web2'))[1].message, 'Container image "nginx:1.27" already present on machine');
  const d = c.delete('pods', 'default', 'web');
  t.ok(d.ok && getPod(c, 'web').metadata.deletionTimestamp, 'terminating');
  t.ok(until(c, () => !getPod(c, 'web'), 10000) >= 0, 'gone after grace');
});

test('cluster: image pull errors', async (t) => {
  const c = mk();
  c.create(podYaml('bad', 'nginx:1.277'));
  c.create(podYaml('typo', 'ngnix'));
  c.create(podYaml('upper', 'Nginx:1.27'));
  c.tick(4000);
  const bad = getPod(c, 'bad');
  t.ok(['ErrImagePull', 'ImagePullBackOff'].includes(waitingReason(bad)), 'pull error');
  t.ok(c.eventsFor(bad).some((e) => e.message === 'Failed to pull image "nginx:1.277": Error response from daemon: manifest for nginx:1.277 not found: manifest unknown: manifest unknown'), 'manifest unknown event');
  c.tick(3000);
  t.equal(waitingReason(getPod(c, 'bad')), 'ImagePullBackOff');
  t.match(cstat(getPod(c, 'bad')).state.waiting.message, /^Back-off pulling image "nginx:1\.277": ErrImagePull: /);
  t.ok(c.eventsFor(getPod(c, 'typo')).some((e) => /pull access denied for ngnix, repository does not exist or may require 'docker login'/.test(e.message)), 'unknown repository');
  t.equal(waitingReason(getPod(c, 'upper')), 'InvalidImageName');
  t.equal(getPod(c, 'bad').status.phase, 'Pending');
  t.match(c.logs('default', 'bad').status.message, /is waiting to start: trying and failing to pull image/);
});

test('cluster: crash loops back off and keep previous logs', async (t) => {
  const c = mk();
  c.create(podYaml('bb', 'busybox:1.36'));
  c.create(podYaml('pg', 'postgres:16'));
  c.create(podYaml('loop', 'busybox:1.36', { container: { command: ['sh', '-c', 'echo starting; sleep 2; echo boom; exit 3'] } }));
  until(c, () => (cstat(getPod(c, 'bb')) || {}).restartCount >= 2, 60000);
  const bb = getPod(c, 'bb');
  t.ok(cstat(bb).restartCount >= 2, 'restarts');
  t.equal(cstat(bb).lastState.terminated.reason, 'Completed');
  t.equal(cstat(bb).lastState.terminated.exitCode, 0);
  t.equal(bb.status.phase, 'Running');
  until(c, () => waitingReason(getPod(c, 'bb')) === 'CrashLoopBackOff', 30000);
  t.match(cstat(getPod(c, 'bb')).state.waiting.message, /^back-off (10|20|40)s restarting failed container=bb pod=bb_default\(/);
  t.ok(c.eventsFor(getPod(c, 'bb')).some((e) => e.reason === 'BackOff' && /^Back-off restarting failed container bb in pod bb_default\(/.test(e.message)), 'BackOff event');
  until(c, () => (cstat(getPod(c, 'pg')) || {}).restartCount >= 1, 30000);
  const pgLogs = c.logs('default', 'pg', { previous: true });
  t.ok(pgLogs.ok && pgLogs.lines[0] === 'Error: Database is uninitialized and superuser password is not specified.', 'postgres error text');
  t.equal(cstat(getPod(c, 'pg')).lastState.terminated.exitCode, 1);
  until(c, () => (cstat(getPod(c, 'loop')) || {}).restartCount >= 1, 30000);
  const prev = c.logs('default', 'loop', { previous: true });
  t.equal(prev.lines, ['starting', 'boom'], 'script output');
  t.equal(cstat(getPod(c, 'loop')).lastState.terminated.exitCode, 3);
  t.equal(cstat(getPod(c, 'loop')).lastState.terminated.reason, 'Error');
});

test('cluster: probes gate readiness and restart unhealthy containers', async (t) => {
  const c = mk();
  c.create(podYaml('rp', 'nginx:1.27', { container: { readinessProbe: { httpGet: { path: '/', port: 8080 }, periodSeconds: 2 } } }));
  c.create(podYaml('lp', 'busybox:1.36', { container: {
    command: ['sh', '-c', 'touch /tmp/healthy; sleep 5; rm -f /tmp/healthy; sleep 600'],
    livenessProbe: { exec: { command: ['cat', '/tmp/healthy'] }, initialDelaySeconds: 2, periodSeconds: 2 },
  } }));
  c.create({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'rp' }, spec: { selector: { app: 'rp' }, ports: [{ port: 80 }] } });
  c.tick(12000);
  const rp = getPod(c, 'rp');
  t.equal(rp.status.phase, 'Running');
  t.ok(!ready(rp), 'not ready');
  t.ok(c.eventsFor(rp).some((e) => e.reason === 'Unhealthy' && /^Readiness probe failed: Get "http:\/\/10\.244\.0\.\d+:8080\/": dial tcp 10\.244\.0\.\d+:8080: connect: connection refused$/.test(e.message)), 'readiness event');
  const ep = c.find('endpoints', 'default', 'rp');
  t.ok(ep.subsets[0].notReadyAddresses && !ep.subsets[0].addresses, 'unready endpoint');
  until(c, () => (cstat(getPod(c, 'lp')) || {}).restartCount >= 1, 40000);
  const lp = getPod(c, 'lp');
  t.ok(cstat(lp).restartCount >= 1, 'liveness restart');
  const evs = c.eventsFor(lp).map((e) => e.message);
  t.ok(evs.includes("Liveness probe failed: cat: can't open '/tmp/healthy': No such file or directory"), 'exec probe message');
  t.ok(evs.includes('Container lp failed liveness probe, will be restarted'), 'killing event');
});

test('cluster: API validation and error messages', async (t) => {
  const c = mk();
  const unknown = c.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'x' }, spec: { containers: [{ name: 'x', imagee: 'nginx' }] } });
  t.equal(unknown.status.message, 'Pod in version "v1" cannot be handled as a Pod: strict decoding error: unknown field "spec.containers[0].imagee"');
  t.equal(unknown.status.reason, 'BadRequest');
  const typeErr = c.create({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'd' }, spec: { replicas: '3' } });
  t.equal(typeErr.status.message, 'Deployment in version "v1" cannot be handled as a Deployment: json: cannot unmarshal string into Go struct field DeploymentSpec.spec.replicas of type int32');
  const envErr = c.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'e' }, spec: { containers: [{ name: 'e', image: 'nginx', env: [{ name: 'PORT', value: 8080 }] }] } });
  t.equal(envErr.status.message, 'Pod in version "v1" cannot be handled as a Pod: json: cannot unmarshal number into Go struct field EnvVar.spec.containers.env.value of type string');
  const q = c.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'q' }, spec: { containers: [{ name: 'q', image: 'nginx', resources: { limits: { memory: '128 Mi' } } }] } });
  t.match(q.status.message, /quantities must match the regular expression/);
  const sel = c.create({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web' }, spec: { selector: { matchLabels: { app: 'web' } }, template: { metadata: { labels: { app: 'api' } }, spec: { containers: [{ name: 'n', image: 'nginx' }] } } } });
  t.equal(sel.status.message, 'Deployment.apps "web" is invalid: spec.template.metadata.labels: Invalid value: map[string]string{"app":"api"}: `selector` does not match template `labels`');
  t.equal(sel.status.code, 422);
  const noImg = c.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'n' }, spec: { containers: [{ name: 'n' }] } });
  t.equal(noImg.status.message, 'Pod "n" is invalid: spec.containers[0].image: Required value');
  const badName = c.create(podYaml('Web', 'nginx'));
  t.match(badName.status.message, /^Pod "Web" is invalid: \[metadata\.name: Invalid value: "Web": a lowercase RFC 1123 subdomain/);
  const nsMissing = c.create(Object.assign(podYaml('w', 'nginx'), { metadata: { name: 'w', namespace: 'dev' } }));
  t.equal(nsMissing.status.message, 'namespaces "dev" not found');
  c.create(podYaml('dup', 'nginx'));
  t.equal(c.create(podYaml('dup', 'nginx')).status.message, 'pods "dup" already exists');
  const kindErr = c.create({ apiVersion: 'v1', kind: 'Deployment', metadata: { name: 'x' } });
  t.equal(kindErr.status.message, 'no matches for kind "Deployment" in version "v1"');
  const labels = c.create({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'c', labels: { version: 1.27 } } });
  t.equal(labels.status.message, 'ConfigMap in version "v1" cannot be handled as a ConfigMap: json: cannot unmarshal number into Go struct field ObjectMeta.metadata.labels of type string');
  const secret = c.create({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 's' }, data: { password: 'not base64!' } });
  t.equal(secret.status.message, 'Secret in version "v1" cannot be handled as a Secret: illegal base64 data at input byte 3');
  const svc = c.create({ apiVersion: 'v1', kind: 'Service', metadata: { name: 's' }, spec: { type: 'NodePort', selector: { app: 'x' }, ports: [{ port: 80, nodePort: 80 }] } });
  t.equal(svc.status.message, 'Service "s" is invalid: spec.ports[0].nodePort: Invalid value: 80: provided port is not in the valid range. The range of valid ports is 30000-32767');
  const job = c.create({ apiVersion: 'batch/v1', kind: 'Job', metadata: { name: 'j' }, spec: { template: { spec: { containers: [{ name: 'j', image: 'busybox' }] } } } });
  t.equal(job.status.message, 'Job.batch "j" is invalid: spec.template.spec.restartPolicy: Required value: valid values: "OnFailure", "Never"');
  const cron = c.create({ apiVersion: 'batch/v1', kind: 'CronJob', metadata: { name: 'cj' }, spec: { schedule: '*/1 * * *', jobTemplate: { spec: { template: { spec: { restartPolicy: 'Never', containers: [{ name: 'j', image: 'busybox' }] } } } } } });
  t.equal(cron.status.message, 'CronJob.batch "cj" is invalid: spec.schedule: Invalid value: "*/1 * * *": expected exactly 5 fields, found 4: */1 * * *');
  const upd = c.patch('pods', 'default', 'dup', { spec: { containers: [{ name: 'dup', ports: [{ containerPort: 80 }] }] } });
  t.match(upd.status.message, /^Pod "dup" is invalid: spec: Forbidden: pod updates may not change fields other than/);
  const ok = c.patch('pods', 'default', 'dup', { spec: { containers: [{ name: 'dup', image: 'nginx:1.28' }] } });
  t.ok(ok.ok && ok.object.spec.containers[0].image === 'nginx:1.28', 'image update allowed');
});

test('cluster: deployments roll out, roll back and self-heal', async (t) => {
  const c = mk();
  applyYaml(c, `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  annotations:
    kubernetes.io/change-cause: initial
spec:
  replicas: 3
  selector: {matchLabels: {app: web}}
  template:
    metadata: {labels: {app: web}}
    spec:
      containers:
      - name: nginx
        image: nginx:1.27
`);
  t.equal(c.all('rs', 'default').length, 1, 'rs created synchronously');
  until(c, () => (c.find('deploy', 'default', 'web').status.availableReplicas || 0) === 3, 30000);
  let d = c.find('deploy', 'default', 'web');
  t.equal(d.metadata.annotations['deployment.kubernetes.io/revision'], '1');
  t.equal(d.status.conditions.map((x) => x.type + ':' + x.reason), ['Available:MinimumReplicasAvailable', 'Progressing:NewReplicaSetAvailable']);
  const rs1 = c.all('rs', 'default')[0];
  t.equal(rs1.metadata.annotations['kubernetes.io/change-cause'], 'initial');
  t.match(rs1.metadata.name, /^web-[4-9bcdf]{6,10}$/);
  t.equal(c.all('pods', 'default').filter((p) => p.metadata.labels['pod-template-hash'] === rs1.metadata.labels['pod-template-hash']).length, 3);
  c.patch('deployments.apps', 'default', 'web', { spec: { template: { spec: { containers: [{ name: 'nginx', image: 'nginx:1.28' }] } } } });
  c.tick(200);
  d = c.find('deploy', 'default', 'web');
  t.equal(d.status.updatedReplicas, 1, 'surge one at a time');
  until(c, () => { const x = c.find('deploy', 'default', 'web'); return x.status.updatedReplicas === 3 && x.status.replicas === 3 && x.status.availableReplicas === 3; }, 60000);
  d = c.find('deploy', 'default', 'web');
  t.equal(d.metadata.annotations['deployment.kubernetes.io/revision'], '2');
  t.equal(c.all('rs', 'default').map((x) => x.spec.replicas).sort(), [0, 3]);
  const ev = c.eventsFor(d).map((e) => e.message);
  t.ok(ev.includes('Scaled up replica set ' + rs1.metadata.name + ' from 0 to 3'), 'scale up event');
  t.ok(ev.some((m) => /^Scaled down replica set web-\w+ from 3 to 2$/.test(m)), 'scale down event');
  c.patch('deployments.apps', 'default', 'web', { spec: { template: rs1.spec.template.metadata ? { metadata: { labels: { app: 'web' } }, spec: { containers: [{ name: 'nginx', image: 'nginx:1.27' }] } } : {} } });
  until(c, () => c.find('rs', 'default', rs1.metadata.name).spec.replicas === 3 && c.find('deploy', 'default', 'web').status.updatedReplicas === 3 && c.all('pods', 'default').length === 3, 60000);
  const back = c.find('rs', 'default', rs1.metadata.name);
  t.equal(back.metadata.annotations['deployment.kubernetes.io/revision'], '3', 'rollback reuses rs as revision 3');
  t.equal(back.metadata.annotations['deployment.kubernetes.io/revision-history'], '1');
  const victim = c.all('pods', 'default').filter((p) => !p.metadata.deletionTimestamp)[0];
  c.delete('pods', 'default', victim.metadata.name);
  c.tick(500);
  t.equal(c.all('pods', 'default').filter((p) => !p.metadata.deletionTimestamp).length, 3, 'replacement created');
  c.patch('deployments.apps', 'default', 'web', { spec: { replicas: 1 } }, 'merge');
  until(c, () => c.all('pods', 'default').length === 1, 20000);
  t.equal(c.all('pods', 'default').length, 1, 'scaled down');
});

test('cluster: services, DNS and HTTP', async (t) => {
  const c = mk();
  applyYaml(c, `apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec:
  replicas: 2
  selector: {matchLabels: {app: web}}
  template:
    metadata: {labels: {app: web}}
    spec:
      containers:
      - {name: echo, image: "hashicorp/http-echo:1.0", args: ["-text=hello from web"], ports: [{containerPort: 5678, name: http}]}
---
apiVersion: v1
kind: Service
metadata: {name: web}
spec:
  type: NodePort
  selector: {app: web}
  ports: [{port: 80, targetPort: http}]
`);
  c.create(podYaml('client', 'busybox:1.36', { container: { command: ['sleep', '3600'] } }));
  c.settle(30000);
  const svc = c.find('svc', 'default', 'web');
  t.match(svc.spec.clusterIP, /^10\.(9[6-9]|1[01]\d)\.\d+\.\d+$/);
  t.ok(svc.spec.ports[0].nodePort >= 30000 && svc.spec.ports[0].nodePort <= 32767, 'node port');
  const ep = c.find('endpoints', 'default', 'web');
  t.equal(ep.subsets[0].addresses.length, 2);
  t.equal(ep.subsets[0].ports[0].port, 5678, 'named targetPort resolved');
  const slice = c.all('endpointslices', 'default', 'kubernetes.io/service-name=web')[0];
  t.equal(slice.endpoints.length, 2);
  const src = { kind: 'pod', namespace: 'default', pod: 'client' };
  const net = c.network;
  t.equal(net.resolve('web', src).ip, svc.spec.clusterIP);
  t.equal(net.resolve('web.default.svc.cluster.local', src).ip, svc.spec.clusterIP);
  t.equal(net.resolve('kubernetes.default', src).ip, '10.96.0.1');
  t.equal(net.resolve('nope', src).error, 'NXDOMAIN');
  const r = net.http({ source: src, url: 'http://web' });
  t.ok(r.ok && r.status === 200 && r.body === 'hello from web\n', 'pod to service');
  t.equal(net.http({ source: { kind: 'host' }, url: 'http://' + svc.spec.clusterIP }).error, 'timeout', 'host cannot reach ClusterIP');
  const np = net.http({ source: { kind: 'host' }, url: 'http://192.168.49.2:' + svc.spec.ports[0].nodePort });
  t.ok(np.ok && np.body === 'hello from web\n', 'NodePort from host');
  const pod = c.all('pods', 'default', 'app=web')[0];
  const id = net.addPortForward({ localPort: 8080, namespace: 'default', target: pod.metadata.name, remotePort: 5678 });
  t.equal(net.http({ source: { kind: 'host' }, url: 'http://localhost:8080/' }).body, 'hello from web\n', 'port-forward');
  net.removePortForward(id);
  t.equal(net.http({ source: { kind: 'host' }, url: 'http://localhost:8080/' }).error, 'refused');
  t.ok(c.all('pods', 'default', 'app=web').some((p) => c.logs('default', p.metadata.name).lines.some((l) => /"GET \/ HTTP\/1\.1" 200 15 "/.test(l))), 'access log');
  c.patch('deployments.apps', 'default', 'web', { spec: { replicas: 0 } }, 'merge');
  c.tick(3000);
  t.equal(net.http({ source: src, url: 'http://web' }).error, 'refused', 'no endpoints refuses');
  const ext = net.http({ source: src, url: 'https://example.com' });
  t.ok(ext.ok && /Example Domain/.test(ext.body), 'internet from pods');
});

test('cluster: config, secrets, mounts and container filesystem', async (t) => {
  const c = mk();
  c.create({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'db' }, stringData: { password: 's3cr3t' } });
  c.create(podYaml('app', 'nginx:1.27', {
    container: {
      env: [{ name: 'COLOR', valueFrom: { configMapKeyRef: { name: 'cfg', key: 'color' } } }, { name: 'PASS', valueFrom: { secretKeyRef: { name: 'db', key: 'password' } } }],
      volumeMounts: [{ name: 'conf', mountPath: '/etc/app' }, { name: 'sec', mountPath: '/etc/secret', readOnly: true }, { name: 'cache', mountPath: '/cache' }],
    },
    spec: { volumes: [{ name: 'conf', configMap: { name: 'cfg' } }, { name: 'sec', secret: { secretName: 'db' } }, { name: 'cache', emptyDir: {} }] },
  }));
  c.tick(6000);
  let p = getPod(c, 'app');
  t.ok(c.eventsFor(p).some((e) => e.reason === 'FailedMount' && e.message === 'MountVolume.SetUp failed for volume "conf" : configmap "cfg" not found'), 'FailedMount');
  t.equal(waitingReason(p), 'ContainerCreating');
  c.create({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'cfg' }, data: { other: 'x' } });
  c.tick(6000);
  p = getPod(c, 'app');
  t.equal(waitingReason(p), 'CreateContainerConfigError');
  t.equal(cstat(p).state.waiting.message, "couldn't find key color in ConfigMap default/cfg");
  c.patch('configmaps', 'default', 'cfg', { data: { color: 'blue' } }, 'merge');
  until(c, () => ready(getPod(c, 'app')), 15000);
  const v = c.containerView('default', 'app').view;
  t.equal(v.env.COLOR, 'blue');
  t.equal(v.env.PASS, 's3cr3t');
  t.equal(v.env.KUBERNETES_SERVICE_HOST, '10.96.0.1');
  t.equal(v.fs.read('/etc/app/color'), 'blue');
  t.equal(v.fs.read('/etc/secret/password'), 's3cr3t');
  t.equal(v.fs.write('/etc/secret/x', 'y'), 'Read-only file system');
  t.equal(v.fs.read('/var/run/secrets/kubernetes.io/serviceaccount/namespace'), 'default');
  t.match(v.fs.read('/var/run/secrets/kubernetes.io/serviceaccount/token'), /^ey[\w-]+\.ey[\w-]+\.[\w-]+$/);
  t.equal(v.fs.write('/cache/a.txt', 'hi'), null);
  t.equal(v.fs.read('/cache/a.txt'), 'hi');
  t.equal(v.fs.write('/usr/share/nginx/html/index.html', 'custom page'), null);
  t.equal(c.network.http({ source: { kind: 'pod', namespace: 'default', pod: 'app' }, url: 'http://localhost/' }).body, 'custom page', 'nginx serves the container filesystem');
  t.ok(v.fs.list('/etc/app').includes('color'), 'list mount');
  t.equal(v.fs.read('/etc/hostname'), 'app\n');
  t.match(v.fs.read('/etc/resolv.conf'), /search default\.svc\.cluster\.local svc\.cluster\.local cluster\.local/);
  t.equal(c.containerView('default', 'missing').status.message, 'pods "missing" not found');
  c.create(podYaml('ro', 'busybox:1.36', { container: { command: ['sleep', '3600'], securityContext: { readOnlyRootFilesystem: true, runAsUser: 1000 } } }));
  until(c, () => ready(getPod(c, 'ro')), 10000);
  const rov = c.containerView('default', 'ro').view;
  t.equal(rov.fs.write('/tmp/x', 'y'), 'Read-only file system');
  t.equal(rov.user.uid, 1000);
  c.create(podYaml('nr', 'nginx:1.27', { container: { securityContext: { runAsNonRoot: true } } }));
  c.tick(8000);
  t.equal(waitingReason(getPod(c, 'nr')), 'CreateContainerConfigError');
  t.match(cstat(getPod(c, 'nr')).state.waiting.message, /^container has runAsNonRoot and image will run as root \(pod: "nr_default\(/);
});

test('cluster: persistent volumes keep data across pods', async (t) => {
  const c = mk();
  applyYaml(c, `apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: data}
spec:
  accessModes: [ReadWriteOnce]
  resources: {requests: {storage: 1Gi}}
`);
  c.tick(1500);
  const pvc = c.find('pvc', 'default', 'data');
  t.equal(pvc.status.phase, 'Bound');
  t.equal(pvc.spec.storageClassName, 'standard');
  t.equal(pvc.spec.volumeName, 'pvc-' + pvc.metadata.uid);
  const pv = c.find('pv', null, pvc.spec.volumeName);
  t.equal(pv.spec.persistentVolumeReclaimPolicy, 'Delete');
  t.equal(pv.spec.claimRef.name, 'data');
  t.ok(reasons(c, pvc).includes('ProvisioningSucceeded'), 'provisioning events');
  const mount = { container: { command: ['sleep', '3600'], volumeMounts: [{ name: 'd', mountPath: '/data' }] }, spec: { volumes: [{ name: 'd', persistentVolumeClaim: { claimName: 'data' } }] } };
  c.create(podYaml('w1', 'busybox:1.36', mount));
  until(c, () => ready(getPod(c, 'w1')), 10000);
  t.equal(c.containerView('default', 'w1').view.fs.write('/data/notes.txt', 'survives\n'), null);
  c.delete('pods', 'default', 'w1', { gracePeriodSeconds: 0, force: true });
  c.create(podYaml('w2', 'busybox:1.36', mount));
  until(c, () => ready(getPod(c, 'w2')), 10000);
  t.equal(c.containerView('default', 'w2').view.fs.read('/data/notes.txt'), 'survives\n');
  t.equal(c.nodeView('minikube').fs.read('/tmp/hostpath-provisioner/default/data/notes.txt'), 'survives\n', 'data on the node');
  c.delete('pvc', 'default', 'data');
  c.tick(1000);
  t.ok(c.find('pvc', 'default', 'data').metadata.deletionTimestamp, 'pvc protected while in use');
  c.delete('pods', 'default', 'w2', { gracePeriodSeconds: 0, force: true });
  c.tick(2000);
  t.ok(!c.find('pvc', 'default', 'data') && !c.find('pv', null, pv.metadata.name), 'claim and volume deleted');
  c.create({ apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'rwx' }, spec: { storageClassName: '', accessModes: ['ReadWriteMany'], resources: { requests: { storage: '1Gi' } } } });
  c.tick(2000);
  t.equal(c.find('pvc', 'default', 'rwx').status.phase, 'Pending');
  t.ok(c.eventsFor(c.find('pvc', 'default', 'rwx')).some((e) => e.message === 'no persistent volumes available for this claim and no storage class is set'));
});

test('cluster: jobs and cronjobs', async (t) => {
  const c = mk();
  applyYaml(c, `apiVersion: batch/v1
kind: Job
metadata: {name: pi}
spec:
  completions: 2
  template:
    spec:
      restartPolicy: Never
      containers:
      - {name: pi, image: "perl:5.40-slim", command: ["perl", "-Mbignum=bpi", "-wle", "print bpi(50)"]}
---
apiVersion: batch/v1
kind: Job
metadata: {name: fail}
spec:
  backoffLimit: 1
  template:
    spec:
      restartPolicy: Never
      containers:
      - {name: f, image: "busybox:1.36", command: ["sh", "-c", "exit 1"]}
`);
  const job = c.find('job', 'default', 'pi');
  t.equal(job.spec.selector.matchLabels['batch.kubernetes.io/controller-uid'], job.metadata.uid);
  t.equal(job.metadata.labels['job-name'], 'pi');
  until(c, () => !!(c.find('job', 'default', 'pi').status.conditions || []).find((x) => x.type === 'Complete'), 60000);
  const done = c.find('job', 'default', 'pi');
  t.equal(done.status.succeeded, 2);
  t.equal(done.status.conditions.map((x) => x.type), ['SuccessCriteriaMet', 'Complete']);
  const pods = c.all('pods', 'default', 'job-name=pi');
  t.equal(pods.length, 2);
  t.ok(pods.every((p) => p.status.phase === 'Succeeded' && cstat(p).state.terminated.reason === 'Completed'), 'completed pods');
  t.equal(c.logs('default', pods[0].metadata.name).lines, ['3.1415926535897932384626433832795028841971693993751']);
  until(c, () => !!(c.find('job', 'default', 'fail').status.conditions || []).find((x) => x.type === 'Failed'), 60000);
  const failed = c.find('job', 'default', 'fail');
  t.equal(failed.status.conditions.filter((x) => x.type === 'Failed')[0].reason, 'BackoffLimitExceeded');
  t.equal(failed.status.failed, 2);
  applyYaml(c, `apiVersion: batch/v1
kind: CronJob
metadata: {name: hello}
spec:
  schedule: "*/1 * * * *"
  successfulJobsHistoryLimit: 2
  jobTemplate:
    spec:
      ttlSecondsAfterFinished: 600
      template:
        spec:
          restartPolicy: OnFailure
          containers:
          - {name: hello, image: "busybox:1.36", command: ["sh", "-c", "date; echo Hello from the Kubernetes cluster"]}
`);
  c.tick(3 * 60e3 + 30e3);
  const jobs = c.all('jobs', 'default').filter((j) => /^hello-\d+$/.test(j.metadata.name));
  t.equal(jobs.length, 2, 'history limit keeps 2: ' + jobs.map((j) => j.metadata.name));
  t.ok(jobs.every((j) => j.metadata.annotations['batch.kubernetes.io/cronjob-scheduled-timestamp']), 'scheduled timestamp');
  const cj = c.find('cronjob', 'default', 'hello');
  t.ok(cj.status.lastScheduleTime && cj.status.lastSuccessfulTime, 'cronjob status');
  const hpod = c.all('pods', 'default').filter((p) => /^hello-/.test(p.metadata.name))[0];
  t.equal(c.logs('default', hpod.metadata.name).lines[1], 'Hello from the Kubernetes cluster');
});

test('cluster: statefulsets and daemonsets', async (t) => {
  const c = mk({ nodes: 2 });
  applyYaml(c, `apiVersion: v1
kind: Service
metadata: {name: nginx}
spec: {clusterIP: None, selector: {app: db}, ports: [{port: 80}]}
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: web}
spec:
  serviceName: nginx
  replicas: 3
  selector: {matchLabels: {app: db}}
  template:
    metadata: {labels: {app: db}}
    spec:
      containers: [{name: nginx, image: "nginx:1.27", volumeMounts: [{name: data, mountPath: /usr/share/nginx/html}]}]
  volumeClaimTemplates:
  - metadata: {name: data}
    spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Gi}}}
---
apiVersion: apps/v1
kind: DaemonSet
metadata: {name: agent}
spec:
  selector: {matchLabels: {app: agent}}
  template:
    metadata: {labels: {app: agent}}
    spec:
      containers: [{name: agent, image: "busybox:1.36", command: [sleep, "3600"]}]
`);
  c.tick(1500);
  t.ok(getPod(c, 'web-0') && !getPod(c, 'web-1'), 'ordered start');
  until(c, () => (c.find('sts', 'default', 'web').status.readyReplicas || 0) === 3, 60000);
  t.equal(c.all('pvc', 'default').map((p) => p.metadata.name).sort(), ['data-web-0', 'data-web-1', 'data-web-2']);
  const w0 = getPod(c, 'web-0');
  t.equal(w0.spec.hostname, 'web-0');
  t.equal(w0.spec.subdomain, 'nginx');
  t.equal(w0.metadata.labels['statefulset.kubernetes.io/pod-name'], 'web-0');
  t.ok(Date.parse(getPod(c, 'web-1').metadata.creationTimestamp) > Date.parse(w0.metadata.creationTimestamp), 'web-1 after web-0');
  const src = { kind: 'pod', namespace: 'default', pod: 'web-1' };
  t.equal(c.network.resolve('web-0.nginx', src).ip, w0.status.podIP, 'stable pod DNS');
  t.equal(c.network.resolve('nginx', src).ips.length, 3, 'headless service returns pod IPs');
  c.patch('statefulsets.apps', 'default', 'web', { spec: { replicas: 1 } }, 'merge');
  c.tick(300);
  t.ok(getPod(c, 'web-2').metadata.deletionTimestamp && !getPod(c, 'web-1').metadata.deletionTimestamp, 'scale down from the highest ordinal');
  until(c, () => !getPod(c, 'web-1'), 30000);
  t.equal(c.all('pvc', 'default').length, 3, 'claims retained');
  const ds = c.find('ds', 'default', 'agent');
  until(c, () => (c.find('ds', 'default', 'agent').status.numberReady || 0) === 2, 30000);
  t.equal(c.all('pods', 'default', 'app=agent').map((p) => p.spec.nodeName).sort(), ['minikube', 'minikube-m02']);
  t.ok(ds && c.all('pods', 'default', 'app=agent')[0].spec.tolerations.some((x) => x.key === 'node.kubernetes.io/unschedulable'), 'daemonset tolerations');
});

test('cluster: HPA scales on CPU under a load generator', async (t) => {
  const c = mk();
  applyYaml(c, `apiVersion: apps/v1
kind: Deployment
metadata: {name: php-apache}
spec:
  selector: {matchLabels: {run: php-apache}}
  template:
    metadata: {labels: {run: php-apache}}
    spec:
      containers:
      - name: php-apache
        image: registry.k8s.io/hpa-example
        ports: [{containerPort: 80}]
        resources: {limits: {cpu: 500m}, requests: {cpu: 200m}}
---
apiVersion: v1
kind: Service
metadata: {name: php-apache}
spec: {selector: {run: php-apache}, ports: [{port: 80}]}
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: {name: php-apache}
spec:
  scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: php-apache}
  minReplicas: 1
  maxReplicas: 10
  metrics:
  - type: Resource
    resource: {name: cpu, target: {type: Utilization, averageUtilization: 50}}
`);
  c.tick(12000);
  let hpa = c.find('hpa', 'default', 'php-apache');
  t.equal(hpa.status.conditions.filter((x) => x.type === 'ScalingActive')[0].reason, 'FailedGetResourceMetric', 'no metrics yet');
  t.ok(!hpa.status.currentMetrics, 'unknown metrics');
  c.enableAddon('metrics-server');
  until(c, () => c.metrics.available(), 60000);
  t.ok(c.metrics.available(), 'metrics-server ready');
  c.tick(10000);
  t.ok(c.metrics.node('minikube').cpuMilli > 0, 'node metrics');
  c.create(podYaml('load', 'busybox:1.36', { container: { command: ['/bin/sh', '-c', 'while sleep 0.01; do wget -q -O- http://php-apache; done'] } }));
  until(c, () => (c.find('deploy', 'default', 'php-apache').spec.replicas || 1) > 1, 90000);
  hpa = c.find('hpa', 'default', 'php-apache');
  t.ok(hpa.status.currentMetrics[0].resource.current.averageUtilization > 50, 'utilization above target');
  t.ok(c.eventsFor(hpa).some((e) => /^New size: \d+; reason: cpu resource utilization \(percentage of request\) above target$/.test(e.message)), 'rescale event');
  const lg = c.logs('default', 'load');
  t.ok(lg.ok && /^(OK!)+$/.test(lg.lines[lg.lines.length - 1]), 'load generator prints OK!');
  c.delete('pods', 'default', 'load', { gracePeriodSeconds: 0, force: true });
  const metricsPod = c.all('pods', 'default', 'run=php-apache')[0];
  t.ok(c.metrics.pod('default', metricsPod.metadata.name).containers[0].cpuMilli >= 1, 'pod metrics');
});

test('cluster: quotas, limit ranges and scheduling constraints', async (t) => {
  const c = mk({ nodes: 2 });
  c.create({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'shop' } });
  t.ok(c.find('sa', 'shop', 'default'), 'namespace gets default SA');
  c.create({ apiVersion: 'v1', kind: 'ResourceQuota', metadata: { name: 'compute', namespace: 'shop' }, spec: { hard: { 'requests.cpu': '1', 'requests.memory': '1Gi', pods: '2' } } });
  const noReq = c.create(Object.assign(podYaml('a', 'nginx'), { metadata: { name: 'a', namespace: 'shop' } }));
  t.equal(noReq.status.message, 'pods "a" is forbidden: failed quota: compute: must specify requests.cpu for: a; requests.memory for: a');
  const withReq = (n, cpu) => Object.assign(podYaml(n, 'nginx', { container: { resources: { requests: { cpu: cpu, memory: '128Mi' } } } }), { metadata: { name: n, namespace: 'shop' } });
  t.ok(c.create(withReq('b', '600m')).ok, 'first fits');
  t.equal(c.create(withReq('c', '500m')).status.message, 'pods "c" is forbidden: exceeded quota: compute, requested: requests.cpu=500m, used: requests.cpu=600m, limited: requests.cpu=1');
  c.tick(1500);
  t.equal(c.find('quota', 'shop', 'compute').status.used['requests.cpu'], '600m');
  c.create({ apiVersion: 'v1', kind: 'LimitRange', metadata: { name: 'lr', namespace: 'shop' }, spec: { limits: [{ type: 'Container', default: { cpu: '200m', memory: '256Mi' }, defaultRequest: { cpu: '100m', memory: '128Mi' }, max: { cpu: '1' } }] } });
  const lr = c.create(Object.assign(podYaml('d', 'nginx'), { metadata: { name: 'd', namespace: 'shop' } }));
  t.ok(lr.ok, 'limit range defaults satisfy quota');
  t.equal(lr.object.spec.containers[0].resources, { limits: { cpu: '200m', memory: '256Mi' }, requests: { cpu: '100m', memory: '128Mi' } });
  t.equal(lr.object.metadata.annotations['kubernetes.io/limit-ranger'], 'LimitRanger plugin set: cpu, memory request for container d; cpu, memory limit for container d');
  t.equal(lr.object.status.qosClass, 'Burstable');
  c.patch('nodes', null, 'minikube', { spec: { taints: [{ key: 'dedicated', value: 'gpu', effect: 'NoSchedule' }] } });
  c.patch('nodes', null, 'minikube-m02', { spec: { unschedulable: true } });
  c.create(podYaml('p', 'nginx'));
  c.tick(1500);
  const sched = getPod(c, 'p').status.conditions.filter((x) => x.type === 'PodScheduled')[0];
  t.equal(sched.message, '0/2 nodes are available: 1 node(s) had untolerated taint {dedicated: gpu}, 1 node(s) were unschedulable. preemption: 0/2 nodes are available: 2 Preemption is not helpful for scheduling.');
  t.ok(reasons(c, getPod(c, 'p')).includes('FailedScheduling'), 'FailedScheduling event');
  t.ok(c.find('node', null, 'minikube-m02').spec.taints.some((x) => x.key === 'node.kubernetes.io/unschedulable'), 'cordon taint');
  c.patch('nodes', null, 'minikube-m02', { spec: { unschedulable: false } });
  c.tick(2500);
  t.equal(getPod(c, 'p').spec.nodeName, 'minikube-m02', 'scheduled after uncordon');
  c.create(podYaml('big', 'nginx', { container: { resources: { requests: { cpu: '8' } } }, spec: { tolerations: [{ key: 'dedicated', operator: 'Equal', value: 'gpu', effect: 'NoSchedule' }] } }));
  c.tick(1500);
  t.equal(getPod(c, 'big').status.conditions[0].message, '0/2 nodes are available: 2 Insufficient cpu. preemption: 0/2 nodes are available: 2 No preemption victims found for incoming pod.');
  c.create(podYaml('sel', 'nginx', { spec: { nodeSelector: { disktype: 'ssd' } } }));
  c.tick(1500);
  t.equal(getPod(c, 'sel').status.conditions[0].message, "0/2 nodes are available: 1 node(s) didn't match Pod's node affinity/selector, 1 node(s) had untolerated taint {dedicated: gpu}. preemption: 0/2 nodes are available: 2 Preemption is not helpful for scheduling.");
  c.patch('nodes', null, 'minikube-m02', { metadata: { labels: { disktype: 'ssd' } } });
  c.tick(1500);
  t.equal(getPod(c, 'sel').spec.nodeName, 'minikube-m02');
  c.patch('nodes', null, 'minikube-m02', { spec: { taints: [{ key: 'maintenance', value: 'true', effect: 'NoExecute' }] } });
  c.tick(3000);
  t.ok(!getPod(c, 'sel') || getPod(c, 'sel').metadata.deletionTimestamp, 'NoExecute evicts');
});

test('cluster: RBAC authorizer and forbidden messages', async (t) => {
  const c = mk();
  c.create({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'dev' } });
  c.create({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'viewer', namespace: 'dev' } });
  c.create({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'pod-reader', namespace: 'dev' }, rules: [{ apiGroups: [''], resources: ['pods', 'pods/log'], verbs: ['get', 'list', 'watch'] }] });
  c.create({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: 'read', namespace: 'dev' }, subjects: [{ kind: 'ServiceAccount', name: 'viewer', namespace: 'dev' }], roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'pod-reader' } });
  const u = c.serviceAccountUser('dev', 'viewer');
  t.equal(u.groups, ['system:serviceaccounts', 'system:serviceaccounts:dev', 'system:authenticated']);
  t.ok(c.authorize(u, { verb: 'list', resource: 'pods', group: '', namespace: 'dev' }).allowed, 'allowed');
  t.ok(!c.authorize(u, { verb: 'delete', resource: 'pods', group: '', namespace: 'dev' }).allowed, 'denied');
  t.ok(!c.authorize(u, { verb: 'list', resource: 'pods', group: '', namespace: 'default' }).allowed, 'other namespace');
  t.equal(c.list('pods', { namespace: 'default', user: u }).status.message, 'pods is forbidden: User "system:serviceaccount:dev:viewer" cannot list resource "pods" in API group "" in the namespace "default"');
  t.equal(c.list('nodes', { user: u }).status.message, 'nodes is forbidden: User "system:serviceaccount:dev:viewer" cannot list resource "nodes" in API group "" at the cluster scope');
  t.equal(c.create({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'x', namespace: 'dev' }, spec: {} }, { user: u }).status.message, 'deployments.apps is forbidden: User "system:serviceaccount:dev:viewer" cannot create resource "deployments" in API group "apps" in the namespace "dev"');
  t.ok(c.list('pods', { namespace: 'dev', user: u }).ok, 'list allowed');
  t.ok(c.rulesFor(u, 'dev').some((r) => r.resources.includes('pods') && r.verbs.includes('list')), 'rulesFor');
  const jane = c.userInfo('jane', []);
  c.create({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: 'jane-view' }, subjects: [{ kind: 'User', name: 'jane', apiGroup: 'rbac.authorization.k8s.io' }], roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'view' } });
  t.ok(c.authorize(jane, { verb: 'get', resource: 'deployments', group: 'apps', namespace: 'kube-system' }).allowed, 'view allows reading deployments');
  t.ok(!c.authorize(jane, { verb: 'get', resource: 'secrets', group: '', namespace: 'default' }).allowed, 'view hides secrets');
  const badRef = c.create({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: 'b', namespace: 'dev' }, subjects: [{ kind: 'Serviceaccount', name: 'x' }], roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'r' } });
  t.equal(badRef.status.message, 'RoleBinding.rbac.authorization.k8s.io "b" is invalid: subjects[0].kind: Unsupported value: "Serviceaccount": supported values: "ServiceAccount", "User", "Group"');
});

test('cluster: apply, patch, namespaces, CRDs and watch', async (t) => {
  const c = mk();
  const seen = [];
  const stop = c.watch({ kind: 'configmaps', namespace: 'default' }, (e) => seen.push(e.type + ':' + e.object.metadata.name));
  const cm = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'app' }, data: { a: '1', b: '2' } };
  t.equal(c.apply(cm).action, 'created');
  t.equal(c.apply(cm).action, 'unchanged');
  t.equal(c.apply(Object.assign({}, cm, { data: { a: '1' } })).action, 'configured');
  const live = c.find('cm', 'default', 'app');
  t.equal(live.data, { a: '1' }, 'removed key dropped');
  t.equal(live.metadata.annotations['kubectl.kubernetes.io/last-applied-configuration'], '{"apiVersion":"v1","data":{"a":"1"},"kind":"ConfigMap","metadata":{"annotations":{},"name":"app","namespace":"default"}}\n');
  c.delete('cm', 'default', 'app');
  stop();
  t.equal(seen, ['ADDED:app', 'MODIFIED:app', 'DELETED:app']);
  c.create(podYaml('p', 'nginx:1.27'));
  const jp = c.patch('pods', 'default', 'p', [{ op: 'replace', path: '/spec/containers/0/image', value: 'nginx:1.28' }], 'json');
  t.equal(jp.object.spec.containers[0].image, 'nginx:1.28');
  t.equal(c.patch('pods', 'default', 'p', [{ op: 'replace', path: '/spec/foo', value: 1 }], 'json').status.message, 'jsonpatch replace operation does not apply: doc is missing key: /spec/foo: missing value');
  const lbl = c.patch('pods', 'default', 'p', { metadata: { labels: { tier: 'web' } } }, 'merge');
  t.equal(lbl.object.metadata.labels, { app: 'p', tier: 'web' });
  c.create({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'tmp' } });
  c.create(Object.assign(podYaml('x', 'nginx:1.27'), { metadata: { name: 'x', namespace: 'tmp' } }));
  c.tick(6000);
  c.delete('ns', null, 'tmp');
  t.equal(c.find('ns', null, 'tmp').status.phase, 'Terminating');
  t.equal(c.create({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'late', namespace: 'tmp' } }).status.message, 'configmaps "late" is forbidden: unable to create new content in namespace tmp because it is being terminated');
  until(c, () => !c.find('ns', null, 'tmp'), 20000);
  t.ok(!c.find('ns', null, 'tmp'), 'namespace removed');
  t.equal(c.delete('ns', null, 'default').status.message, 'namespaces "default" is forbidden: this namespace may not be deleted');
  const crd = Y.parse(`apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: {name: widgets.example.com}
spec:
  group: example.com
  scope: Namespaced
  names: {plural: widgets, singular: widget, kind: Widget, shortNames: [wd]}
  versions:
  - name: v1
    served: true
    storage: true
    additionalPrinterColumns:
    - {name: Size, type: integer, jsonPath: .spec.size}
    schema:
      openAPIV3Schema:
        type: object
        properties:
          spec:
            type: object
            required: [size]
            properties:
              size: {type: integer, minimum: 1}
              color: {type: string, enum: [red, blue]}
`)[0];
  t.ok(c.create(crd).ok, 'crd created');
  t.equal(c.find('crd', null, 'widgets.example.com').status.conditions.map((x) => x.type), ['NamesAccepted', 'Established']);
  t.equal(c.kinds.resolve('wd').kind, 'Widget');
  t.equal(c.kinds.resolve('widgets.example.com').columns[0].name, 'Size');
  t.ok(c.create({ apiVersion: 'example.com/v1', kind: 'Widget', metadata: { name: 'w' }, spec: { size: 3 } }).ok, 'custom resource');
  t.equal(c.create({ apiVersion: 'example.com/v1', kind: 'Widget', metadata: { name: 'bad' }, spec: { size: 'big' } }).status.message, 'Widget.example.com "bad" is invalid: spec.size: Invalid value: "string": spec.size in body must be of type integer: "string"');
  t.equal(c.create({ apiVersion: 'example.com/v1', kind: 'Widget', metadata: { name: 'x' }, spec: { size: 1, shape: 'round' } }).status.message, 'Widget in version "v1" cannot be handled as a Widget: strict decoding error: unknown field "spec.shape"');
  t.equal(c.patch('widgets.example.com', 'default', 'w', { spec: { size: 2 } }).status.reason, 'UnsupportedMediaType');
  c.delete('crd', null, 'widgets.example.com');
  t.equal(c.kinds.resolve('widgets'), null, 'kind removed with its CRD');
  const out = Y.stringify(getPod(c, 'p'));
  t.ok(U.deepEqual(Y.parse(out)[0], getPod(c, 'p')), 'live objects round-trip through YAML');
});

test('cluster: OOMKilled, init containers and non-root images', async (t) => {
  const c = mk();
  c.create(podYaml('oom', 'polinux/stress', { container: { command: ['stress'], args: ['--vm', '1', '--vm-bytes', '250M', '--vm-hang', '1'], resources: { limits: { memory: '100Mi' }, requests: { memory: '50Mi' } } } }));
  c.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'init' }, spec: {
    initContainers: [{ name: 'wait', image: 'busybox:1.36', command: ['sh', '-c', 'until nslookup mysvc.default.svc.cluster.local; do echo waiting for mysvc; sleep 2; done'] }],
    containers: [{ name: 'app', image: 'busybox:1.36', command: ['sh', '-c', 'echo The app is running! && sleep 3600'] }] } });
  c.create(podYaml('np', 'nginxinc/nginx-unprivileged:1.27'));
  c.tick(12000);
  const oom = getPod(c, 'oom');
  t.equal(cstat(oom).lastState.terminated.reason, 'OOMKilled');
  t.equal(cstat(oom).lastState.terminated.exitCode, 137);
  t.ok(cstat(oom).restartCount <= 2, 'back-off applies to OOM restarts');
  const init = getPod(c, 'init');
  t.equal(init.status.phase, 'Pending');
  t.equal(init.status.initContainerStatuses[0].state.running !== undefined, true);
  t.equal(init.status.containerStatuses[0].state.waiting.reason, 'PodInitializing');
  t.equal(init.status.conditions.filter((x) => x.type === 'Initialized')[0].message, 'containers with incomplete status: [wait]');
  c.create({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'mysvc' }, spec: { ports: [{ port: 80 }] } });
  until(c, () => ready(getPod(c, 'init')), 10000);
  t.equal(c.logs('default', 'init').lines, ['The app is running!']);
  t.equal(getPod(c, 'init').status.initContainerStatuses[0].state.terminated.reason, 'Completed');
  const v = c.containerView('default', 'np').view;
  t.equal(v.user.uid, 101);
  t.equal(v.fs.write('/etc/x', 'y'), 'Permission denied');
  t.equal(c.network.http({ source: { kind: 'pod', namespace: 'default', pod: 'np' }, url: 'http://localhost:8080/' }).status, 200);
});

/* ---------- regressions reported during integration ---------- */

test('regression: cascading deletion removes ReplicaSets, Jobs and their Pods', async (t) => {
  const c = mk({ nodes: 2 });
  applyYaml(c, `apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec:
  replicas: 2
  selector: {matchLabels: {app: web}}
  template: {metadata: {labels: {app: web}}, spec: {containers: [{name: nginx, image: "nginx:1.27"}]}}
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: db}
spec:
  serviceName: db
  replicas: 2
  selector: {matchLabels: {app: db}}
  template: {metadata: {labels: {app: db}}, spec: {containers: [{name: r, image: "redis:7"}]}}
---
apiVersion: apps/v1
kind: DaemonSet
metadata: {name: agent}
spec:
  selector: {matchLabels: {app: agent}}
  template: {metadata: {labels: {app: agent}}, spec: {containers: [{name: a, image: "busybox:1.36", command: [sleep, "3600"]}]}}
---
apiVersion: batch/v1
kind: Job
metadata: {name: once}
spec:
  template: {spec: {restartPolicy: Never, containers: [{name: s, image: "busybox:1.36", command: [sleep, "3600"]}]}}
---
apiVersion: batch/v1
kind: CronJob
metadata: {name: tick}
spec:
  schedule: "* * * * *"
  jobTemplate: {spec: {template: {spec: {restartPolicy: Never, containers: [{name: s, image: "busybox:1.36", command: [sleep, "3600"]}]}}}}
`);
  c.tick(65000);
  const appPods = () => c.all('pods', 'default').filter((p) => !/^(once|tick)-/.test(p.metadata.name) || true);
  t.ok(appPods().length >= 8, 'workloads running: ' + appPods().length);
  t.ok(c.all('jobs', 'default').some((j) => /^tick-/.test(j.metadata.name)), 'cronjob created a job');
  ['deployments.apps/web', 'statefulsets.apps/db', 'daemonsets.apps/agent', 'jobs.batch/once', 'cronjobs.batch/tick'].forEach((k) => {
    const [kind, name] = k.split('/');
    t.ok(c.delete(kind, 'default', name).ok, 'deleted ' + k);
  });
  c.tick(1000);
  t.equal(c.all('rs', 'default').length, 0, 'replicasets collected');
  t.equal(c.all('jobs', 'default').length, 0, 'jobs collected');
  t.ok(c.all('pods', 'default').length > 0 && c.all('pods', 'default').every((p) => p.metadata.deletionTimestamp), 'pods terminating');
  until(c, () => c.all('pods', 'default').length === 0, 15000);
  t.equal(c.all('pods', 'default').length, 0, 'pods gone');
  t.equal(c.all('controllerrevisions', 'default').length, 0, 'controller revisions collected');
});

test('regression: metrics warm-up counts from when metrics-server became ready', async (t) => {
  const c = mk();
  c.enableAddon('metrics-server');
  c.tick(40000);
  t.ok(c.metrics.available(), 'first call after warm-up already succeeds');
  t.ok(c.metrics.node('minikube') && c.metrics.pod('kube-system', c.all('pods', 'kube-system', 'k8s-app=metrics-server')[0].metadata.name), 'first top works');
});

test('regression: RBAC names may contain colons', async (t) => {
  const c = mk();
  t.ok(c.create({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'system:metrics-server' }, rules: [] }).ok, 'colon allowed');
  t.ok(c.create({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: 'system:metrics-server:binding' }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'system:metrics-server' }, subjects: [] }).ok);
  t.equal(c.create({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'a/b' }, rules: [] }).status.message, 'Role.rbac.authorization.k8s.io "a/b" is invalid: metadata.name: Invalid value: "a/b": may not contain \'/\'');
});

test('regression: start({ bootAgeMs: 0 }) never creates future timestamps', async (t) => {
  const c = mk({ started: false, nodes: 2 });
  c.start({ bootAgeMs: 0 });
  t.equal(c.options.bootAgeMs, 0);
  const now = c.now();
  const future = [];
  Object.keys(c.db).forEach((key) => c.db[key].forEach((o) => { if (Date.parse(o.metadata.creationTimestamp) > now) future.push(key + '/' + o.metadata.name); }));
  t.equal(future, [], 'no object created in the future');
  c.all('pods', 'kube-system').forEach((p) => {
    t.ok(Date.parse(p.status.startTime) <= now, 'start time ' + p.metadata.name);
    t.ok(Date.parse(cstat(p).state.running.startedAt) <= now, 'container start ' + p.metadata.name);
  });
  t.equal(cstat(getPod(c, 'storage-provisioner', 'kube-system')).restartCount, 0, 'no fake restart on a brand-new cluster');
});

test('regression: reset() re-runs clusterHooks once and keeps their kinds', async (t) => {
  let runs = 0;
  const hook = (cl) => {
    runs++;
    cl.kinds.register({ kind: 'Gadget', group: 'tools.example.com', version: 'v1', plural: 'gadgets', namespaced: true, builtin: false });
    cl.addAdmission({ name: 'test-hook', phase: 'validating', fn: () => undefined });
    cl.addController('test-hook', () => {});
    cl.network.addHttpHandler(() => undefined);
  };
  KubeSim.clusterHooks.push(hook);
  try {
    const c = mk();
    const counts = () => [c.admissionPlugins.length, c.controllers.length, c.network.handlers.length];
    const before = counts();
    t.ok(c.kinds.resolve('gadgets'), 'hook kind registered');
    c.reset();
    t.equal(runs, 2, 'hook re-ran on reset');
    c.start({ bootAgeMs: 0 });
    t.ok(c.kinds.resolve('gadgets'), 'kind survives minikube delete + start');
    t.equal(counts(), before, 'no duplicate plugins, controllers or handlers');
    t.ok(c.create({ apiVersion: 'tools.example.com/v1', kind: 'Gadget', metadata: { name: 'g' } }).ok, 'custom kind usable');
    t.ok(c.all('pods', 'kube-system').length > 0, 'cluster booted again');
  } finally {
    KubeSim.clusterHooks.splice(KubeSim.clusterHooks.indexOf(hook), 1);
  }
});

test('regression: ValidatingAdmissionPolicy kinds, images.addTags and TLS port-forwards', async (t) => {
  const c = mk();
  t.equal(c.kinds.resolve('validatingadmissionpolicybindings').apiVersion, 'admissionregistration.k8s.io/v1');
  t.ok(c.create({ apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicyBinding', metadata: { name: 'b' }, spec: { policyName: 'p', validationActions: ['Deny'] } }).ok, 'binding stored');
  t.ok(c.create({ apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicy', metadata: { name: 'p' }, spec: { validations: [{ expression: 'true' }] } }).ok, 'policy stored');
  t.equal(KubeSim.images.resolve('busybox:1.36.9').error, 'unknown-tag');
  t.ok(KubeSim.images.addTags('busybox', { '1.36.9': '1.36' }), 'addTags');
  t.equal(KubeSim.images.resolve('busybox:1.36.9').info.version, '1.36.1');
  t.ok(KubeSim.images.addTags('nginx', ['1.27.99']) && !KubeSim.images.resolve('nginx:1.27.99').error, 'addTags on a tagInfo image');
  KubeSim.images.register('kubesim/tls-demo', {
    tags: ['1.0'], sizeBytes: 5e6, user: { uid: 999, gid: 999, name: 'app' }, shells: [], tools: [], entrypoint: ['/server'],
    servers: { server: () => ({ ports: [8080], tls: true, http: () => ({ status: 200, headers: { 'Content-Type': 'text/plain' }, body: 'secure hello\n' }) }) },
  });
  c.create(podYaml('tls', 'kubesim/tls-demo:1.0'));
  c.create(podYaml('plain', 'nginx:1.27'));
  until(c, () => ready(getPod(c, 'tls')) && ready(getPod(c, 'plain')), 10000);
  c.tick(200);
  const net = c.network;
  net.addPortForward({ localPort: 8080, namespace: 'default', target: 'tls', remotePort: 8080 });
  net.addPortForward({ localPort: 9090, namespace: 'default', target: 'plain', remotePort: 80 });
  const ok = net.http({ source: { kind: 'host' }, url: 'https://localhost:8080/' });
  t.ok(ok.ok && ok.status === 200 && ok.body === 'secure hello\n', 'https through a port-forward to a TLS server');
  t.equal(net.http({ source: { kind: 'host' }, url: 'http://localhost:8080/' }).body, 'Client sent an HTTP request to an HTTPS server.\n');
  t.equal(net.http({ source: { kind: 'host' }, url: 'https://localhost:9090/' }).error, 'reset', 'https to a plain HTTP port fails the TLS handshake');
});

test('regression: NetworkPolicy hooks see external egress; DNS needs only UDP 53', async (t) => {
  const c = mk({ cni: 'calico' });
  c.create(podYaml('client', 'busybox:1.36', { container: { command: ['sleep', '3600'] } }));
  until(c, () => ready(getPod(c, 'client')), 10000);
  const src = { kind: 'pod', namespace: 'default', pod: 'client' };
  t.ok(c.network.connect({ source: src, host: '1.1.1.1', port: 80, timeoutMs: 3000 }).ok, 'internet reachable without policies');
  const seen = [];
  const off = c.network.addPolicy((conn) => {
    seen.push(conn.dest && conn.dest.kind + ':' + conn.dest.ip);
    if (conn.dest && conn.dest.kind === 'external') return 'deny';
    if (conn.port === 53 && conn.protocol === 'TCP') return 'deny';
    return undefined;
  });
  const r = c.network.connect({ source: src, host: '1.1.1.1', port: 80, timeoutMs: 3000 });
  t.equal([r.error, r.ms], ['timeout', 3000], 'egress to an external IP is dropped');
  t.ok(seen.includes('external:1.1.1.1'), 'hook saw { kind: external, ip }');
  t.ok(c.network.resolve('kubernetes.default', src).ok, 'DNS works with only UDP 53 allowed');
  t.equal(c.network.http({ source: src, url: 'http://example.com', timeoutMs: 2000 }).error, 'timeout');
  off();
  t.ok(c.network.http({ source: src, url: 'http://example.com' }).ok, 'allowed again without the hook');
  if (KubeSim.security) {
    c.create({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'dns-only' }, spec: { podSelector: {}, policyTypes: ['Egress'], egress: [{ ports: [{ port: 53, protocol: 'UDP' }, { port: 53, protocol: 'TCP' }] }] } });
    t.equal(c.network.connect({ source: src, host: '1.1.1.1', port: 80, timeoutMs: 3000 }).error, 'timeout', 'a real egress policy blocks the internet');
    t.ok(c.network.resolve('kubernetes.default', src).ok, 'and still allows DNS');
  }
});

test('regression: Alpine and Debian images ship base files and the right tools', async (t) => {
  const c = mk();
  c.create(podYaml('alp', 'nginx:1.27-alpine'));
  c.create(podYaml('deb', 'nginx:1.27'));
  c.create(podYaml('bb', 'busybox:1.36', { container: { command: ['sleep', '3600'] } }));
  until(c, () => ready(getPod(c, 'alp')) && ready(getPod(c, 'deb')) && ready(getPod(c, 'bb')), 15000);
  const a = c.containerView('default', 'alp').view;
  const d = c.containerView('default', 'deb').view;
  t.match(a.fs.read('/etc/shadow'), /^root:\*::0:::::\n/);
  t.match(a.fs.read('/etc/passwd'), /\nnginx:x:101:101:nginx:\/var\/cache\/nginx:\/sbin\/nologin\n/);
  t.match(a.fs.read('/etc/os-release'), /Alpine Linux/);
  t.equal(a.fs.stat('/etc/shadow').mode, 416, 'shadow is 0640');
  t.ok(a.tools.has('wget') && a.tools.has('nc') && a.tools.has('curl') && a.tools.has('apk'), 'busybox tools on Alpine');
  t.equal([a.shell, a.shellFlavor], ['sh', 'ash'], 'no bash on Alpine');
  t.match(d.fs.read('/etc/shadow'), /^root:\*:20300:0:99999:7:::\n/);
  t.match(d.fs.read('/etc/os-release'), /bookworm/);
  t.ok(!d.tools.has('wget') && d.tools.has('curl'), 'Debian nginx has curl but not wget');
  t.equal(d.shell, 'bash');
  t.ok(c.containerView('default', 'bb').view.fs.read('/etc/shadow') !== null, 'busybox has /etc/shadow');
  const ip = getPod(c, 'deb').status.podIP;
  c.create(podYaml('fetch', 'nginx:1.27-alpine', { container: { command: ['sh', '-c', 'wget -qO- http://' + ip + '/ | head -n 1; sleep 3600'] } }));
  until(c, () => ready(getPod(c, 'fetch')), 10000);
  c.tick(500);
  t.equal(c.logs('default', 'fetch').lines, ['<!DOCTYPE html>'], 'busybox wget runs inside nginx:alpine');
});

test('regression: re-applying a dry-run manifest is unchanged; real changes and removals still apply', async (t) => {
  const c = mk();
  const text = `apiVersion: apps/v1
kind: Deployment
metadata:
  creationTimestamp: null
  labels:
    app: web
  name: web
spec:
  replicas: 1
  selector:
    matchLabels:
      app: web
  strategy: {}
  template:
    metadata:
      creationTimestamp: null
      labels:
        app: web
    spec:
      containers:
      - image: nginx:1.27
        name: nginx
        resources: {}
status: {}
`;
  const action = (yaml) => { const r = applyYaml(c, yaml)[0]; return r.ok ? r.action : r.status.message; };
  t.equal(action(text), 'created');
  c.tick(5000);
  t.equal(action(text), 'unchanged', 'same file twice');
  const two = text.replace('replicas: 1', 'replicas: 2');
  t.equal(action(two), 'configured', 'real change');
  t.equal(c.find('deploy', 'default', 'web').spec.replicas, 2);
  t.equal(action(two), 'unchanged');
  const labelled = two.replace('  labels:\n    app: web\n  name: web', '  labels:\n    app: web\n    tier: front\n  name: web');
  t.equal(action(labelled), 'configured');
  t.equal(c.find('deploy', 'default', 'web').metadata.labels.tier, 'front');
  t.equal(action(two), 'configured', 'field removed from the file');
  t.equal(c.find('deploy', 'default', 'web').metadata.labels, { app: 'web' }, 'label removed from the live object');
  t.ok(c.find('deploy', 'default', 'web').metadata.creationTimestamp, 'server-set creationTimestamp kept');
});

test('regression: kubectl top answers within 10 s of metrics-server becoming Available', async (t) => {
  const w = t.world();
  const c = w.cluster;
  c.enableAddon('metrics-server');
  t.match((await t.sh(w, 'kubectl top nodes')).out, /^error: Metrics API not available$/, 'API not there before Available');
  const available = () => ((c.find('deploy', 'kube-system', 'metrics-server').status || {}).conditions || []).some((x) => x.type === 'Available' && x.status === 'True');
  t.ok(until(c, available, 90000) >= 0, 'metrics-server becomes Available');
  t.match((await t.sh(w, 'kubectl top pods -A')).out, /^error: metrics not available yet$/, 'no samples right after Available');
  t.match((await t.sh(w, 'kubectl top nodes')).out, /^error: metrics not available yet$/, 'no node samples either');
  t.tick(w, 10000);
  t.match((await t.sh(w, 'kubectl top nodes')).out, /^minikube\s+\d+m\s+\d+%\s+\d+Mi\s+\d+%/m, 'top nodes');
  t.match((await t.sh(w, 'kubectl top pods -A')).out, /^kube-system\s+metrics-server-\S+\s+\d+m\s+\d+Mi/m, 'top pods');
});

test('regression: addons requested at construction already run when the cluster starts', async (t) => {
  const c = mk({ addons: ['metrics-server'] });
  const dep = c.find('deploy', 'kube-system', 'metrics-server');
  t.ok(dep && dep.status.availableReplicas === 1, 'Deployment available at boot');
  const pod = c.all('pods', 'kube-system', 'k8s-app=metrics-server')[0];
  t.ok(ready(pod), 'Pod ready at boot');
  t.ok(c.now() - Date.parse(pod.metadata.creationTimestamp) > 5 * 60000, 'as old as the system Pods');
  t.ok(c.metrics.node('minikube') && c.metrics.pod('kube-system', pod.metadata.name), 'metrics right away');
  c.tick(30000);
  t.ok(ready(c.find('pods', 'kube-system', pod.metadata.name)) && c.all('pods', 'kube-system', 'k8s-app=metrics-server').length === 1, 'probes keep it ready, no second Pod');
  const w = t.world({ cluster: { addons: ['metrics-server'] } });
  t.match((await t.sh(w, 'kubectl top pods -n kube-system')).out, /^metrics-server-\S+\s+\d+m\s+\d+Mi/m, 'kubectl top works when the lab starts');
});

test('regression: calico clusters run calico-node on every node and calico-kube-controllers', async (t) => {
  const c = mk({ cni: 'calico', nodes: 2 });
  const nodes = c.all('pods', 'kube-system', 'k8s-app=calico-node');
  t.equal(nodes.map((p) => p.spec.nodeName).sort(), ['minikube', 'minikube-m02'], 'one calico-node Pod per node');
  t.ok(nodes.every((p) => /^calico-node-[a-z0-9]{5}$/.test(p.metadata.name) && p.spec.containers[0].image === 'docker.io/calico/node:' + KubeSim.versions.calico), 'DaemonSet Pods');
  t.ok(c.find('ds', 'kube-system', 'calico-node') && c.find('deploy', 'kube-system', 'calico-kube-controllers'), 'DaemonSet and Deployment');
  c.tick(60000);
  const calico = c.all('pods', 'kube-system').filter((p) => /^calico-/.test(p.metadata.name));
  t.equal(calico.length, 3, 'three calico Pods');
  t.ok(calico.every((p) => p.status.phase === 'Running' && ready(p) && cstat(p).restartCount === 0), 'Running and Ready (exec probes pass)');
  t.equal(mk().all('pods', 'kube-system').filter((p) => /^calico-/.test(p.metadata.name)).length, 0, 'bridge clusters have none');
});
