/* kubectl.test.js (owner: kubectl). Unit tests against hand-built objects and a small in-memory fake
 * cluster (via KubeSim.kubectl.run), plus end-to-end tests through t.world()/t.sh() that run once the
 * real engine (KubeSim.Cluster + createWorld) is available. */

const NOW = Date.UTC(2026, 10, 22, 10, 0, 0);
const ago = (s) => new Date(NOW - s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

function eq(t, got, want, msg) {
  if (got !== want) t.failures.push(`${msg}\n----- expected -----\n${want}\n----- got -----\n${got}\n--------------------`);
}

/* ------------------------------------------------------------ fake cluster */

const KINDS = [
  ['Pod', '', 'v1', 'pods', ['po'], true, ['all']], ['Service', '', 'v1', 'services', ['svc'], true, ['all']],
  ['Namespace', '', 'v1', 'namespaces', ['ns'], false], ['Node', '', 'v1', 'nodes', ['no'], false],
  ['ConfigMap', '', 'v1', 'configmaps', ['cm'], true], ['Secret', '', 'v1', 'secrets', [], true],
  ['ServiceAccount', '', 'v1', 'serviceaccounts', ['sa'], true], ['Event', '', 'v1', 'events', ['ev'], true],
  ['Endpoints', '', 'v1', 'endpoints', ['ep'], true], ['EndpointSlice', 'discovery.k8s.io', 'v1', 'endpointslices', [], true], ['PersistentVolumeClaim', '', 'v1', 'persistentvolumeclaims', ['pvc'], true],
  ['Deployment', 'apps', 'v1', 'deployments', ['deploy'], true, ['all']], ['ReplicaSet', 'apps', 'v1', 'replicasets', ['rs'], true, ['all']],
  ['StatefulSet', 'apps', 'v1', 'statefulsets', ['sts'], true, ['all']], ['DaemonSet', 'apps', 'v1', 'daemonsets', ['ds'], true, ['all']],
  ['Job', 'batch', 'v1', 'jobs', [], true, ['all']], ['CronJob', 'batch', 'v1', 'cronjobs', ['cj'], true, ['all']],
  ['HorizontalPodAutoscaler', 'autoscaling', 'v2', 'horizontalpodautoscalers', ['hpa'], true, ['all']],
  ['Role', 'rbac.authorization.k8s.io', 'v1', 'roles', [], true], ['RoleBinding', 'rbac.authorization.k8s.io', 'v1', 'rolebindings', [], true],
  ['ClusterRole', 'rbac.authorization.k8s.io', 'v1', 'clusterroles', [], false],
  ['Ingress', 'networking.k8s.io', 'v1', 'ingresses', ['ing'], true], ['ControllerRevision', 'apps', 'v1', 'controllerrevisions', [], true],
].map(([kind, group, version, plural, shortNames, namespaced, categories]) => ({
  kind, group, version, apiVersion: group ? `${group}/${version}` : version, plural, singular: kind.toLowerCase(), shortNames, namespaced, categories: categories || [],
}));

function fakeCluster(seed) {
  const store = new Map();
  let clock = NOW, rv = 1000;
  const def = (kind) => KINDS.find((d) => d.kind === kind);
  const key = (kind, ns, name) => `${kind}/${ns || ''}/${name}`;
  const ref = (d) => d.plural + (d.group ? '.' + d.group : '');
  const notFound = (d, name) => ({ ok: false, status: { code: 404, reason: 'NotFound', message: `${ref(d)} "${name}" not found` }, warnings: [] });
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const matches = (sel, labels) => !sel || sel.split(',').every((p) => { const [k, v] = p.split('='); return (labels || {})[k] === v; });
  const c = {
    started: true, server: 'https://192.168.49.2:8443', options: {},
    now: () => clock, tick: (ms) => { clock += ms; },
    kinds: {
      all: () => KINDS.slice(),
      resolve: (n) => {
        const s = String(n);
        return KINDS.find((d) => [d.plural, d.singular, d.kind, ...d.shortNames].includes(s) || [d.plural, d.singular, ...d.shortNames].map((x) => x + '.' + d.group).includes(s)) || null;
      },
    },
    get(kind, ns, name) {
      const d = def(kind), o = store.get(key(kind, d.namespaced ? ns : '', name));
      return o ? { ok: true, object: clone(o), warnings: [] } : notFound(d, name);
    },
    list(kind, opts = {}) {
      const items = [...store.values()].filter((o) => o.kind === kind && (opts.namespace == null || o.metadata.namespace === opts.namespace) && matches(opts.labelSelector, o.metadata.labels));
      return { ok: true, items: clone(items), warnings: [] };
    },
    create(obj) {
      const d = def(obj.kind), o = clone(obj);
      const k = key(o.kind, d.namespaced ? o.metadata.namespace : '', o.metadata.name);
      if (store.has(k)) return { ok: false, status: { code: 409, reason: 'AlreadyExists', message: `${ref(d)} "${o.metadata.name}" already exists` }, warnings: [] };
      o.metadata.uid = 'uid-' + o.metadata.name;
      o.metadata.creationTimestamp = new Date(clock).toISOString().replace(/\.\d{3}Z$/, 'Z');
      o.metadata.resourceVersion = String(rv += 1);
      store.set(k, o);
      return { ok: true, object: clone(o), warnings: [], action: 'created' };
    },
    update(obj) {
      const d = def(obj.kind), k = key(obj.kind, d.namespaced ? obj.metadata.namespace : '', obj.metadata.name);
      if (!store.has(k)) return notFound(d, obj.metadata.name);
      const o = clone(obj);
      o.metadata.resourceVersion = String(rv += 1);
      store.set(k, o);
      return { ok: true, object: clone(o), warnings: [] };
    },
    apply(obj, opts = {}) {
      const d = def(obj.kind), k = key(obj.kind, d.namespaced ? obj.metadata.namespace : '', obj.metadata.name);
      const cfg = JSON.stringify(obj);
      const prev = store.get(k);
      const next = clone(obj);
      next.metadata.annotations = Object.assign({}, next.metadata.annotations, { 'kubectl.kubernetes.io/last-applied-configuration': cfg + '\n' });
      if (!prev) return opts.dryRun ? { ok: true, object: next, action: 'created', warnings: [] } : this.create(next);
      const action = (prev.metadata.annotations || {})['kubectl.kubernetes.io/last-applied-configuration'] === cfg + '\n' ? 'unchanged' : 'configured';
      const merged = Object.assign(clone(prev), clone(next), { metadata: Object.assign(clone(prev.metadata), next.metadata) });
      if (action === 'configured') merged.metadata.generation = (prev.metadata.generation || 1) + 1;
      if (!opts.dryRun) store.set(k, merged);
      return { ok: true, object: clone(merged), action, warnings: [] };
    },
    patch(kind, ns, name, patch) {
      const r = this.get(kind, ns, name);
      if (!r.ok) return r;
      const merge = (a, b) => { Object.keys(b).forEach((x) => { if (b[x] === null) delete a[x]; else if (b[x] && typeof b[x] === 'object' && !Array.isArray(b[x]) && a[x] && typeof a[x] === 'object') merge(a[x], b[x]); else a[x] = b[x]; }); return a; };
      return this.update(merge(r.object, patch));
    },
    delete(kind, ns, name) {
      const d = def(kind), k = key(kind, d.namespaced ? ns : '', name);
      if (!store.has(k)) return notFound(d, name);
      store.delete(k);
      return { ok: true, warnings: [] };
    },
    evict(ns, name) { return this.delete('Pod', ns, name); },
    find(kind, ns, name) { const r = this.get(kind, ns, name); return r.ok ? r.object : null; },
    all(kind, ns) { return this.list(kind, { namespace: ns }).items; },
    eventsFor(obj) { return [...store.values()].filter((e) => e.kind === 'Event' && e.involvedObject.name === obj.metadata.name && e.involvedObject.kind === obj.kind); },
    watch: () => () => {},
    logs: (ns, pod) => ({ ok: true, lines: [`hello from ${pod}`] }),
    authorize: (user, attrs) => ({ allowed: (user.groups || []).includes('system:masters') || (attrs.verb === 'get' && attrs.resource === 'pods') }),
    serviceAccountUser: (ns, sa) => ({ name: `system:serviceaccount:${ns}:${sa}`, groups: ['system:serviceaccounts', `system:serviceaccounts:${ns}`, 'system:authenticated'] }),
    metrics: { available: () => false },
  };
  (seed || []).forEach((o) => { const d = def(o.kind); store.set(key(o.kind, d.namespaced ? o.metadata.namespace : '', o.metadata.name), clone(o)); });
  return c;
}

function fakeFs(files) {
  const map = Object.assign({}, files);
  const isDir = (p) => Object.keys(map).some((f) => f.startsWith(p.replace(/\/$/, '') + '/'));
  return {
    stat: (p) => (p in map ? { type: 'file' } : isDir(p) ? { type: 'dir' } : null),
    read: (p) => (p in map ? map[p] : null),
    write: (p, d) => { map[p] = d; },
    list: (p) => [...new Set(Object.keys(map).filter((f) => f.startsWith(p + '/')).map((f) => f.slice(p.length + 1).split('/')[0]))].sort(),
    files: map,
  };
}

const MINIKUBE_KC = () => ({
  apiVersion: 'v1', kind: 'Config', preferences: {}, 'current-context': 'minikube',
  clusters: [{ name: 'minikube', cluster: { server: 'https://192.168.49.2:8443', 'certificate-authority': '/home/student/.minikube/ca.crt' } }],
  contexts: [{ name: 'minikube', context: { cluster: 'minikube', user: 'minikube', namespace: 'default' } }],
  users: [{ name: 'minikube', user: { 'client-certificate': '/home/student/.minikube/profiles/minikube/client.crt', 'client-key': '/home/student/.minikube/profiles/minikube/client.key' } }],
});

function pod(name, opts = {}) {
  return {
    apiVersion: 'v1', kind: 'Pod',
    metadata: { name, namespace: opts.ns || 'default', uid: 'uid-' + name, creationTimestamp: ago(opts.age != null ? opts.age : 300), labels: opts.labels || { run: name }, ownerReferences: opts.owner },
    spec: Object.assign({ containers: (opts.containers || [name]).map((c) => ({ name: c, image: opts.image || 'nginx:1.27', resources: {} })), nodeName: 'minikube', restartPolicy: 'Always', serviceAccountName: 'default' }, opts.spec || {}),
    status: Object.assign({ phase: 'Running', podIP: '10.244.0.5', podIPs: [{ ip: '10.244.0.5' }], hostIP: '192.168.49.2', startTime: ago(opts.age != null ? opts.age : 300), qosClass: 'BestEffort',
      conditions: [{ type: 'PodReadyToStartContainers', status: 'True' }, { type: 'Initialized', status: 'True' }, { type: 'Ready', status: 'True' }, { type: 'ContainersReady', status: 'True' }, { type: 'PodScheduled', status: 'True' }],
      containerStatuses: (opts.containers || [name]).map((c) => ({ name: c, ready: true, restartCount: 0, started: true, image: 'nginx:1.27', imageID: 'docker.io/library/nginx@sha256:abc', containerID: 'containerd://0123456789ab', state: { running: { startedAt: ago((opts.age != null ? opts.age : 300) - 4) } } })) }, opts.status || {}),
  };
}

function fakeWorld(seed, extra = {}) {
  return Object.assign({ cluster: fakeCluster(seed), kubeconfig: MINIKUBE_KC(), fs: fakeFs(extra.files || {}) }, extra.world || {});
}
const kubectl = (world, args, opts) => KubeSim.kubectl.run(world, args, opts);

/* ---------------------------------------------------------------- parsing */

test('flag parsing: interspersed, shorthand groups, = values and --', async (t) => {
  const K = KubeSim.kubectl;
  const defs = [K.F('namespace', 'string', '', '', { short: 'n' }), K.F('output', 'string', '', '', { short: 'o' }), K.F('stdin', 'bool', false, '', { short: 'i' }),
    K.F('tty', 'bool', false, '', { short: 't' }), K.F('selector', 'string', '', '', { short: 'l' }), K.F('env', 'strings', [], ''), K.F('dry-run', 'string', 'none', '', { noOpt: 'unchanged' })];
  const s = K.parseFlags(['web', '-n', 'dev', '-owide', '-it', '-l=app=web', '--env', 'A=1', '--env=B=2', '--dry-run', 'x', '--', 'sh', '-c', 'ls'], defs);
  t.equal(s.args, ['web', 'x'], 'positional args');
  t.equal([s.flags.namespace, s.flags.output, s.flags.stdin, s.flags.tty, s.flags.selector], ['dev', 'wide', true, true, 'app=web'], 'flag values');
  t.equal(s.flags.env, ['A=1', 'B=2'], 'string arrays');
  t.equal(s.flags['dry-run'], 'unchanged', 'NoOptDefVal flag does not consume the next arg');
  t.equal(s.dash, ['sh', '-c', 'ls'], 'args after --');
  const f = K.findCommand(['-n', 'kube-system', 'rollout', 'status', 'deploy/web']);
  t.equal(f.node.path, 'kubectl rollout status', 'finds nested command past global flags');
  t.equal(f.rest, ['-n', 'kube-system', 'deploy/web'], 'command words removed');
});

test('cobra-style errors: unknown command, flag, shorthand and resource type', async (t) => {
  const w = fakeWorld([]);
  let r = await kubectl(w, ['gte', 'pods']);
  eq(t, r.err, 'error: unknown command "gte" for "kubectl"\n\nDid you mean this?\n        get', 'did you mean');
  t.equal(r.code, 1, 'exit 1');
  r = await kubectl(w, ['get', 'pods', '--foo']);
  eq(t, r.err, "error: unknown flag: --foo\nSee 'kubectl get --help' for usage.", 'unknown flag');
  r = await kubectl(w, ['get', 'pods', '-n']);
  eq(t, r.err, "error: flag needs an argument: 'n' in -n\nSee 'kubectl get --help' for usage.", 'missing value');
  r = await kubectl(w, ['get', 'podz']);
  eq(t, r.err, 'error: the server doesn\'t have a resource type "podz"', 'unknown type');
  r = await kubectl(w, ['scale', 'deploy/web', '--replicas=abc']);
  eq(t, r.err, 'error: invalid argument "abc" for "--replicas" flag: strconv.ParseInt: parsing "abc": invalid syntax\nSee \'kubectl scale --help\' for usage.', 'bad int');
  r = await kubectl(w, ['rollout', 'stauts', 'deploy/web']);
  eq(t, r.err, "error: unknown command \"stauts deploy/web\"\nSee 'kubectl rollout -h' for help and examples", 'unknown subcommand');
  r = await kubectl(w, []);
  t.match(r.out, /^kubectl controls the Kubernetes cluster manager\.\n\n Find more information at: https:\/\/kubernetes\.io\/docs\/reference\/kubectl\/\n\nBasic Commands \(Beginner\):\n  create          Create a resource from a file or from stdin\n/, 'root help');
  r = await kubectl(w, ['get']);
  t.match(r.err, /^You must specify the type of resource to get\. Use "kubectl api-resources" for a complete list of supported resources\.\n\nerror: Required resource not specified\./, 'get without type');
});

test('connection errors follow the kubeconfig', async (t) => {
  const w = fakeWorld([], { world: { kubeconfig: { apiVersion: 'v1', kind: 'Config', clusters: null, contexts: null, 'current-context': '', preferences: {}, users: null } } });
  w.cluster.started = false;
  let r = await kubectl(w, ['get', 'pods']);
  t.match(r.err, /^E1122 10:00:00\.\d{6} +\d+ memcache\.go:265\] "Unhandled Error" err="couldn't get current server API group list: Get \\"http:\/\/localhost:8080\/api\?timeout=32s\\": dial tcp \[::1\]:8080: connect: connection refused" logger="UnhandledError"\n/, 'klog line');
  t.match(r.err, /\nThe connection to the server localhost:8080 was refused - did you specify the right host or port\?$/, 'localhost refused');
  t.equal(r.err.split('\n').length, 6, 'five memcache lines + message');
  const w2 = fakeWorld([]);
  w2.cluster.started = false;
  r = await kubectl(w2, ['version']);
  eq(t, r.out, 'Client Version: ' + KubeSim.versions.kubectl + '\nKustomize Version: ' + KubeSim.versions.kustomize, 'version prints client lines');
  eq(t, r.err, 'The connection to the server 192.168.49.2:8443 was refused - did you specify the right host or port?', 'stopped minikube');
  r = await kubectl(w2, ['run', 'web', '--image=nginx', '--dry-run=client', '-o', 'name']);
  eq(t, r.out, 'pod/web', 'client dry-run works offline');
});

/* ---------------------------------------------------------------- printers */

test('pod STATUS, READY and RESTARTS follow printPod', async (t) => {
  const K = KubeSim.kubectl;
  const s = (p) => { const r = K.podStatus(p); return `${r.ready} ${r.reason} ${r.restarts}`; };
  t.equal(s(pod('a')), '1/1 Running 0', 'running');
  t.equal(s(pod('b', { status: { phase: 'Pending', conditions: [], containerStatuses: [{ name: 'b', ready: false, restartCount: 0, state: { waiting: { reason: 'ContainerCreating' } } }] } })), '0/1 ContainerCreating 0', 'creating');
  t.equal(s(pod('c', { status: { phase: 'Pending', containerStatuses: [{ name: 'c', ready: false, restartCount: 0, state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image' } } }] } })), '0/1 ImagePullBackOff 0', 'image pull');
  t.equal(s(pod('d', { status: { containerStatuses: [{ name: 'd', ready: false, restartCount: 4, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 1, reason: 'Error', finishedAt: ago(20) } } }] } })), '0/1 CrashLoopBackOff 4', 'crashloop');
  t.equal(s(pod('e', { status: { phase: 'Succeeded', containerStatuses: [{ name: 'e', ready: false, restartCount: 0, state: { terminated: { exitCode: 0, reason: 'Completed' } } }] } })), '0/1 Completed 0', 'completed');
  t.equal(s(pod('f', { status: { containerStatuses: [{ name: 'f', ready: false, restartCount: 1, state: { terminated: { exitCode: 137, reason: 'OOMKilled' } } }] } })), '0/1 OOMKilled 1', 'oom');
  const init = pod('g', { spec: { initContainers: [{ name: 'wait', image: 'busybox' }] }, status: { phase: 'Pending', conditions: [{ type: 'Initialized', status: 'False' }], initContainerStatuses: [{ name: 'wait', ready: false, restartCount: 0, state: { running: { startedAt: ago(5) } } }], containerStatuses: [{ name: 'g', ready: false, restartCount: 0, state: { waiting: { reason: 'PodInitializing' } } }] } });
  t.equal(s(init), '0/1 Init:0/1 0', 'init');
  const term = pod('h');
  term.metadata.deletionTimestamp = ago(-30);
  t.equal(s(term), '1/1 Terminating 0', 'terminating');
  t.equal(s(pod('i', { status: { reason: 'Evicted', phase: 'Failed', containerStatuses: [] } })), '0/1 Evicted 0', 'evicted');
});

test('kubectl get pods: table, wide, labels, -A and no resources', async (t) => {
  const crash = pod('crash', { status: { containerStatuses: [{ name: 'crash', ready: false, restartCount: 3, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 1, reason: 'Error', finishedAt: ago(20) } } }] } });
  const w = fakeWorld([pod('web'), crash, pod('web-7c5ddbdf54-abcde', { age: 120, labels: { app: 'web', 'pod-template-hash': '7c5ddbdf54' } }), pod('coredns-674b8bbfcf-x7k2p', { ns: 'kube-system', age: 600 })]);
  let r = await kubectl(w, ['get', 'pods']);
  eq(t, r.out, [
    'NAME                   READY   STATUS             RESTARTS      AGE',
    'crash                  0/1     CrashLoopBackOff   3 (20s ago)   5m',
    'web                    1/1     Running            0             5m',
    'web-7c5ddbdf54-abcde   1/1     Running            0             2m'].join('\n'), 'get pods');
  r = await kubectl(w, ['get', 'po', 'web', '-o', 'wide']);
  eq(t, r.out, ['NAME   READY   STATUS    RESTARTS   AGE   IP           NODE       NOMINATED NODE   READINESS GATES',
    'web    1/1     Running   0          5m    10.244.0.5   minikube   <none>           <none>'].join('\n'), 'wide');
  r = await kubectl(w, ['get', 'pod/web', '--show-labels']);
  eq(t, r.out, 'NAME   READY   STATUS    RESTARTS   AGE   LABELS\nweb    1/1     Running   0          5m    run=web', 'show labels');
  r = await kubectl(w, ['get', 'pods', '-l', 'app=web', '-L', 'app']);
  eq(t, r.out, 'NAME                   READY   STATUS    RESTARTS   AGE   APP\nweb-7c5ddbdf54-abcde   1/1     Running   0          2m    web', '-l and -L');
  r = await kubectl(w, ['get', 'pods', '-A', '--no-headers']);
  t.match(r.out, /^default       crash +0\/1 +CrashLoopBackOff/, '-A namespace column');
  t.match(r.out, /\nkube-system   coredns-674b8bbfcf-x7k2p   1\/1 +Running +0 +10m$/, '-A sorted by namespace');
  r = await kubectl(w, ['get', 'pods', '-n', 'shop']);
  eq(t, r.err, 'No resources found in shop namespace.', 'no resources (stderr)');
  eq(t, r.out, '', 'nothing on stdout');
  r = await kubectl(w, ['get', 'pod', 'nope']);
  eq(t, r.err, 'Error from server (NotFound): pods "nope" not found', 'not found');
  t.equal(r.code, 1, 'exit code');
});

test('kubectl get all prints kind-prefixed sections', async (t) => {
  const dep = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'default', uid: 'd1', creationTimestamp: ago(120), labels: { app: 'web' } },
    spec: { replicas: 2, selector: { matchLabels: { app: 'web' } }, template: { metadata: { labels: { app: 'web' } }, spec: { containers: [{ name: 'nginx', image: 'nginx:1.27' }] } } },
    status: { replicas: 2, readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2 } };
  const rs = { apiVersion: 'apps/v1', kind: 'ReplicaSet', metadata: { name: 'web-7c5ddbdf54', namespace: 'default', uid: 'r1', creationTimestamp: ago(120), ownerReferences: [{ kind: 'Deployment', name: 'web', uid: 'd1', controller: true, apiVersion: 'apps/v1' }] },
    spec: { replicas: 2, selector: { matchLabels: { app: 'web' } }, template: dep.spec.template }, status: { replicas: 2, readyReplicas: 2 } };
  const svc = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'kubernetes', namespace: 'default', creationTimestamp: ago(600) }, spec: { type: 'ClusterIP', clusterIP: '10.96.0.1', ports: [{ port: 443, protocol: 'TCP' }] } };
  const np = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'web', namespace: 'default', creationTimestamp: ago(60) }, spec: { type: 'NodePort', clusterIP: '10.104.12.34', selector: { app: 'web' }, ports: [{ port: 80, nodePort: 30080, protocol: 'TCP', targetPort: 80 }] } };
  const w = fakeWorld([pod('web-7c5ddbdf54-abcde', { age: 120 }), dep, rs, svc, np]);
  const r = await kubectl(w, ['get', 'all']);
  eq(t, r.out, [
    'NAME                       READY   STATUS    RESTARTS   AGE',
    'pod/web-7c5ddbdf54-abcde   1/1     Running   0          2m',
    '',
    'NAME                 TYPE        CLUSTER-IP     EXTERNAL-IP   PORT(S)        AGE',
    'service/kubernetes   ClusterIP   10.96.0.1      <none>        443/TCP        10m',
    'service/web          NodePort    10.104.12.34   <none>        80:30080/TCP   60s',
    '',
    'NAME                  READY   UP-TO-DATE   AVAILABLE   AGE',
    'deployment.apps/web   2/2     2            2           2m',
    '',
    'NAME                             DESIRED   CURRENT   READY   AGE',
    'replicaset.apps/web-7c5ddbdf54   2         2         2       2m'].join('\n'), 'get all');
  const r2 = await kubectl(w, ['get', 'deploy', '-o', 'wide']);
  eq(t, r2.out, 'NAME   READY   UP-TO-DATE   AVAILABLE   AGE   CONTAINERS   IMAGES       SELECTOR\nweb    2/2     2            2           2m    nginx        nginx:1.27   app=web', 'deploy wide');
});

test('output formats: yaml, json, name, jsonpath, custom-columns, go-template, sort-by', async (t) => {
  const sec = { apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: { name: 'db', namespace: 'default', creationTimestamp: ago(60) }, data: { password: KubeSim.util.b64encode('s3cr3t') } };
  const w = fakeWorld([pod('web'), pod('api', { image: 'busybox:1.37' }), sec]);
  let r = await kubectl(w, ['get', 'secret', 'db', '-o', 'jsonpath={.data.password}']);
  eq(t, r.out, 'czNjcjN0', 'jsonpath');
  r = await kubectl(w, ['get', 'pods', '-o', 'jsonpath={.items[*].metadata.name}']);
  eq(t, r.out, 'api web', 'jsonpath list');
  r = await kubectl(w, ['get', 'pods', '-o', 'name']);
  eq(t, r.out, 'pod/api\npod/web', 'name');
  r = await kubectl(w, ['get', 'pods', '-o', 'custom-columns=NAME:.metadata.name,IMAGE:.spec.containers[*].image']);
  eq(t, r.out, 'NAME   IMAGE\napi    busybox:1.37\nweb    nginx:1.27', 'custom-columns');
  r = await kubectl(w, ['get', 'secret', 'db', '-o', 'go-template={{.data.password | base64decode}}']);
  eq(t, r.out, 's3cr3t', 'go-template');
  r = await kubectl(w, ['get', 'pods', '--sort-by=.spec.containers[0].image', '-o', 'name']);
  eq(t, r.out, 'pod/api\npod/web', 'sort-by');
  r = await kubectl(w, ['get', 'secret', 'db', '-o', 'yaml']);
  eq(t, r.out, 'apiVersion: v1\ndata:\n  password: czNjcjN0\nkind: Secret\nmetadata:\n  creationTimestamp: "2026-11-22T09:59:00Z"\n  name: db\n  namespace: default\ntype: Opaque', 'yaml sorted keys');
  r = await kubectl(w, ['get', 'secret', 'db', '-o', 'json']);
  t.match(r.out, /^\{\n    "apiVersion": "v1",\n    "data": \{\n        "password": "czNjcjN0"\n    \},\n    "kind": "Secret",/, 'json 4-space sorted');
  r = await kubectl(w, ['get', 'pods', '-o', 'yaml']);
  t.match(r.out, /^apiVersion: v1\nitems:\n- apiVersion: v1\n  kind: Pod\n[\s\S]*\nkind: List\nmetadata:\n  resourceVersion: ""$/, 'list yaml');
  r = await kubectl(w, ['get', 'pods', '-o', 'yml']);
  t.match(r.err, /^error: unable to match a printer suitable for the output format "yml", allowed formats are: custom-columns,/, 'bad format');
});

/* ---------------------------------------------------------------- describe */

test('describe pod layout', async (t) => {
  const p = pod('web', { owner: [{ apiVersion: 'apps/v1', kind: 'ReplicaSet', name: 'web-7c5ddbdf54', uid: 'r1', controller: true }] });
  p.spec.containers[0].ports = [{ containerPort: 80, protocol: 'TCP' }];
  p.spec.containers[0].volumeMounts = [{ name: 'kube-api-access-abcde', mountPath: '/var/run/secrets/kubernetes.io/serviceaccount', readOnly: true }];
  p.spec.volumes = [{ name: 'kube-api-access-abcde', projected: { sources: [{ serviceAccountToken: { expirationSeconds: 3607, path: 'token' } }, { configMap: { name: 'kube-root-ca.crt' } }, { downwardAPI: {} }] } }];
  p.spec.tolerations = [{ key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 }, { key: 'node.kubernetes.io/unreachable', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 }];
  p.spec.priority = 0;
  const ev = (reason, msg, from, s) => ({ kind: 'Event', apiVersion: 'v1', metadata: { name: 'web.' + reason, namespace: 'default' }, involvedObject: { kind: 'Pod', name: 'web' }, type: 'Normal', reason, message: msg, source: { component: from }, firstTimestamp: ago(s), lastTimestamp: ago(s), count: 1 });
  const w = fakeWorld([p, ev('Scheduled', 'Successfully assigned default/web to minikube', 'default-scheduler', 10), ev('Pulled', 'Container image "nginx:1.27" already present on machine', 'kubelet', 9)]);
  const r = await kubectl(w, ['describe', 'pod', 'web']);
  eq(t, r.out, [
    'Name:             web',
    'Namespace:        default',
    'Priority:         0',
    'Service Account:  default',
    'Node:             minikube/192.168.49.2',
    'Start Time:       Sun, 22 Nov 2026 09:55:00 +0000',
    'Labels:           run=web',
    'Annotations:      <none>',
    'Status:           Running',
    'IP:               10.244.0.5',
    'IPs:',
    '  IP:           10.244.0.5',
    'Controlled By:  ReplicaSet/web-7c5ddbdf54',
    'Containers:',
    '  web:',
    '    Container ID:   containerd://0123456789ab',
    '    Image:          nginx:1.27',
    '    Image ID:       docker.io/library/nginx@sha256:abc',
    '    Port:           80/TCP',
    '    Host Port:      0/TCP',
    '    State:          Running',
    '      Started:      Sun, 22 Nov 2026 09:55:04 +0000',
    '    Ready:          True',
    '    Restart Count:  0',
    '    Environment:    <none>',
    '    Mounts:',
    '      /var/run/secrets/kubernetes.io/serviceaccount from kube-api-access-abcde (ro)',
    'Conditions:',
    '  Type                        Status',
    '  PodReadyToStartContainers   True ',
    '  Initialized                 True ',
    '  Ready                       True ',
    '  ContainersReady             True ',
    '  PodScheduled                True ',
    'Volumes:',
    '  kube-api-access-abcde:',
    '    Type:                    Projected (a volume that contains injected data from multiple sources)',
    '    TokenExpirationSeconds:  3607',
    '    ConfigMapName:           kube-root-ca.crt',
    '    Optional:                false',
    '    DownwardAPI:             true',
    'QoS Class:                   BestEffort',
    'Node-Selectors:              <none>',
    'Tolerations:                 node.kubernetes.io/not-ready:NoExecute op=Exists for 300s',
    '                             node.kubernetes.io/unreachable:NoExecute op=Exists for 300s',
    'Events:',
    '  Type    Reason     Age   From               Message',
    '  ----    ------     ----  ----               -------',
    '  Normal  Scheduled  10s   default-scheduler  Successfully assigned default/web to minikube',
    '  Normal  Pulled     9s    kubelet            Container image "nginx:1.27" already present on machine'].join('\n'), 'describe pod');
  const r2 = await kubectl(w, ['describe', 'pod', 'we']);
  t.match(r2.out, /^Name: +web\n/, 'name prefix matching');
});

test('describe deployment, service, configmap, secret', async (t) => {
  const dep = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'default', uid: 'd1', creationTimestamp: ago(120), labels: { app: 'web' }, annotations: { 'deployment.kubernetes.io/revision': '1' }, generation: 1 },
    spec: { replicas: 3, selector: { matchLabels: { app: 'web' } }, strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: '25%', maxSurge: '25%' } },
      template: { metadata: { labels: { app: 'web' } }, spec: { containers: [{ name: 'nginx', image: 'nginx:1.27' }] } } },
    status: { replicas: 3, updatedReplicas: 3, availableReplicas: 3, readyReplicas: 3, conditions: [{ type: 'Available', status: 'True', reason: 'MinimumReplicasAvailable' }, { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable' }] } };
  const rs = { apiVersion: 'apps/v1', kind: 'ReplicaSet', metadata: { name: 'web-7c5ddbdf54', namespace: 'default', uid: 'r1', creationTimestamp: ago(120), annotations: { 'deployment.kubernetes.io/revision': '1' }, ownerReferences: [{ kind: 'Deployment', name: 'web', uid: 'd1', controller: true, apiVersion: 'apps/v1' }] },
    spec: { replicas: 3, selector: { matchLabels: { app: 'web' } }, template: { metadata: { labels: { app: 'web', 'pod-template-hash': '7c5ddbdf54' } }, spec: { containers: [{ name: 'nginx', image: 'nginx:1.27' }] } } }, status: { replicas: 3 } };
  const svc = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'web', namespace: 'default', labels: { app: 'web' } },
    spec: { type: 'NodePort', selector: { app: 'web' }, clusterIP: '10.104.12.34', clusterIPs: ['10.104.12.34'], ipFamilies: ['IPv4'], ipFamilyPolicy: 'SingleStack', ports: [{ port: 80, targetPort: 80, nodePort: 30080, protocol: 'TCP' }], sessionAffinity: 'None', externalTrafficPolicy: 'Cluster', internalTrafficPolicy: 'Cluster' } };
  const ep = { apiVersion: 'v1', kind: 'Endpoints', metadata: { name: 'web', namespace: 'default' }, subsets: [{ addresses: [{ ip: '10.244.0.5' }, { ip: '10.244.0.6' }], ports: [{ port: 80, protocol: 'TCP' }] }] };
  const cm = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'app-config', namespace: 'default' }, data: { APP_COLOR: 'blue', LOG_LEVEL: 'debug' } };
  const sec = { apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: { name: 'db', namespace: 'default' }, data: { password: KubeSim.util.b64encode('s3cr3t'), username: KubeSim.util.b64encode('admin') } };
  const eps = { apiVersion: 'discovery.k8s.io/v1', kind: 'EndpointSlice', metadata: { name: 'web-abcde', namespace: 'default', labels: { 'kubernetes.io/service-name': 'web' } }, addressType: 'IPv4', endpoints: [{ addresses: ['10.244.0.5'], conditions: { ready: true } }, { addresses: ['10.244.0.6'], conditions: { ready: true } }], ports: [{ port: 80, protocol: 'TCP' }] };
  const w = fakeWorld([dep, rs, svc, ep, eps, cm, sec]);
  let r = await kubectl(w, ['describe', 'deploy', 'web']);
  eq(t, r.out, [
    'Name:                   web',
    'Namespace:              default',
    'CreationTimestamp:      Sun, 22 Nov 2026 09:58:00 +0000',
    'Labels:                 app=web',
    'Annotations:            deployment.kubernetes.io/revision: 1',
    'Selector:               app=web',
    'Replicas:               3 desired | 3 updated | 3 total | 3 available | 0 unavailable',
    'StrategyType:           RollingUpdate',
    'MinReadySeconds:        0',
    'RollingUpdateStrategy:  25% max unavailable, 25% max surge',
    'Pod Template:',
    '  Labels:  app=web',
    '  Containers:',
    '   nginx:',
    '    Image:         nginx:1.27',
    '    Port:          <none>',
    '    Host Port:     <none>',
    '    Environment:   <none>',
    '    Mounts:        <none>',
    '  Volumes:         <none>',
    '  Node-Selectors:  <none>',
    '  Tolerations:     <none>',
    'Conditions:',
    '  Type           Status  Reason',
    '  ----           ------  ------',
    '  Available      True    MinimumReplicasAvailable',
    '  Progressing    True    NewReplicaSetAvailable',
    'OldReplicaSets:  <none>',
    'NewReplicaSet:   web-7c5ddbdf54 (3/3 replicas created)',
    'Events:          <none>'].join('\n'), 'describe deployment');
  r = await kubectl(w, ['describe', 'svc', 'web']);
  eq(t, r.out, [
    'Name:                     web',
    'Namespace:                default',
    'Labels:                   app=web',
    'Annotations:              <none>',
    'Selector:                 app=web',
    'Type:                     NodePort',
    'IP Family Policy:         SingleStack',
    'IP Families:              IPv4',
    'IP:                       10.104.12.34',
    'IPs:                      10.104.12.34',
    'Port:                     <unset>  80/TCP',
    'TargetPort:               80/TCP',
    'NodePort:                 <unset>  30080/TCP',
    'Endpoints:                10.244.0.5:80,10.244.0.6:80',
    'Session Affinity:         None',
    'External Traffic Policy:  Cluster',
    'Internal Traffic Policy:  Cluster',
    'Events:                   <none>'].join('\n'), 'describe service');
  r = await kubectl(w, ['describe', 'cm', 'app-config']);
  eq(t, r.out, 'Name:         app-config\nNamespace:    default\nLabels:       <none>\nAnnotations:  <none>\n\nData\n====\nAPP_COLOR:\n----\nblue\n\nLOG_LEVEL:\n----\ndebug\n\n\nBinaryData\n====\n\nEvents:  <none>', 'describe configmap');
  r = await kubectl(w, ['describe', 'secret', 'db']);
  eq(t, r.out, 'Name:         db\nNamespace:    default\nLabels:       <none>\nAnnotations:  <none>\n\nType:  Opaque\n\nData\n====\npassword:  6 bytes\nusername:  5 bytes', 'describe secret');
});

/* ------------------------------------------------------------ generators */

test('create --dry-run=client -o yaml generators', async (t) => {
  const w = fakeWorld([]);
  const y = async (args) => { const i = args.indexOf('--'); const a = i < 0 ? args.concat(['--dry-run=client', '-o', 'yaml']) : args.slice(0, i).concat(['--dry-run=client', '-o', 'yaml'], args.slice(i)); return (await kubectl(w, a)).out; };
  eq(t, await y(['create', 'deployment', 'web', '--image=nginx:1.27', '--replicas=3', '--port=80']), [
    'apiVersion: apps/v1', 'kind: Deployment', 'metadata:', '  creationTimestamp: null', '  labels:', '    app: web', '  name: web', 'spec:', '  replicas: 3',
    '  selector:', '    matchLabels:', '      app: web', '  strategy: {}', '  template:', '    metadata:', '      creationTimestamp: null', '      labels:', '        app: web',
    '    spec:', '      containers:', '      - image: nginx:1.27', '        name: nginx', '        ports:', '        - containerPort: 80', '        resources: {}', 'status: {}'].join('\n'), 'create deployment');
  eq(t, await y(['run', 'web', '--image=nginx:1.27']), [
    'apiVersion: v1', 'kind: Pod', 'metadata:', '  creationTimestamp: null', '  labels:', '    run: web', '  name: web', 'spec:', '  containers:', '  - image: nginx:1.27',
    '    name: web', '    resources: {}', '  dnsPolicy: ClusterFirst', '  restartPolicy: Always', 'status: {}'].join('\n'), 'run');
  eq(t, await y(['run', 'tmp', '--image=busybox', '--restart=Never', '--command', '--', 'sleep', '3600']), [
    'apiVersion: v1', 'kind: Pod', 'metadata:', '  creationTimestamp: null', '  labels:', '    run: tmp', '  name: tmp', 'spec:', '  containers:', '  - command:', '    - sleep', '    - "3600"',
    '    image: busybox', '    name: tmp', '    resources: {}', '  dnsPolicy: ClusterFirst', '  restartPolicy: Never', 'status: {}'].join('\n'), 'run --command');
  eq(t, await y(['create', 'service', 'clusterip', 'web', '--tcp=80:8080']), [
    'apiVersion: v1', 'kind: Service', 'metadata:', '  creationTimestamp: null', '  labels:', '    app: web', '  name: web', 'spec:', '  ports:', '  - name: 80-8080', '    port: 80',
    '    protocol: TCP', '    targetPort: 8080', '  selector:', '    app: web', '  type: ClusterIP', 'status:', '  loadBalancer: {}'].join('\n'), 'create service');
  eq(t, await y(['create', 'configmap', 'app', '--from-literal=APP_COLOR=blue', '--from-literal=REPLICAS=3']), [
    'apiVersion: v1', 'data:', '  APP_COLOR: blue', '  REPLICAS: "3"', 'kind: ConfigMap', 'metadata:', '  creationTimestamp: null', '  name: app'].join('\n'), 'configmap');
  eq(t, await y(['create', 'secret', 'generic', 'db', '--from-literal=password=s3cr3t']), [
    'apiVersion: v1', 'data:', '  password: czNjcjN0', 'kind: Secret', 'metadata:', '  creationTimestamp: null', '  name: db'].join('\n'), 'secret');
  eq(t, await y(['create', 'namespace', 'shop']), 'apiVersion: v1\nkind: Namespace\nmetadata:\n  creationTimestamp: null\n  name: shop\nspec: {}\nstatus: {}', 'namespace');
  eq(t, await y(['create', 'role', 'pod-reader', '--verb=get,list,watch', '--resource=pods']), [
    'apiVersion: rbac.authorization.k8s.io/v1', 'kind: Role', 'metadata:', '  creationTimestamp: null', '  name: pod-reader', 'rules:', '- apiGroups:', '  - ""', '  resources:', '  - pods',
    '  verbs:', '  - get', '  - list', '  - watch'].join('\n'), 'role');
  eq(t, await y(['create', 'rolebinding', 'read-pods', '--role=pod-reader', '--serviceaccount=dev:viewer']), [
    'apiVersion: rbac.authorization.k8s.io/v1', 'kind: RoleBinding', 'metadata:', '  creationTimestamp: null', '  name: read-pods', 'roleRef:', '  apiGroup: rbac.authorization.k8s.io',
    '  kind: Role', '  name: pod-reader', 'subjects:', '- kind: ServiceAccount', '  name: viewer', '  namespace: dev'].join('\n'), 'rolebinding');
  eq(t, await y(['create', 'cronjob', 'hello', '--image=busybox', '--schedule=*/1 * * * *', '--', 'date']), [
    'apiVersion: batch/v1', 'kind: CronJob', 'metadata:', '  creationTimestamp: null', '  name: hello', 'spec:', '  jobTemplate:', '    metadata:', '      creationTimestamp: null', '      name: hello',
    '    spec:', '      template:', '        metadata:', '          creationTimestamp: null', '        spec:', '          containers:', '          - command:', '            - date', '            image: busybox',
    '            name: hello', '            resources: {}', '          restartPolicy: OnFailure', "  schedule: '*/1 * * * *'", 'status: {}'].join('\n'), 'cronjob');
  const r = await kubectl(w, ['create', 'deployment', 'web', '--image=nginx', '--dry-run=client']);
  eq(t, r.out, 'deployment.apps/web created (dry run)', 'dry run line');
  const r2 = await kubectl(w, ['create', 'deployment', 'web']);
  eq(t, r2.err, 'error: required flag(s) "image" not set', 'required image');
  const r3 = await kubectl(w, ['create', 'deployment', '--image=nginx']);
  eq(t, r3.err, "error: exactly one NAME is required, got 0\nSee 'kubectl create deployment -h' for help and examples", 'name required');
});

/* ------------------------------------------------------------- mutations */

test('create, apply, label, scale, delete against a cluster', async (t) => {
  const w = fakeWorld([pod('web')], { files: {
    '/home/student/web.yaml': 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: 2\n  selector:\n    matchLabels:\n      app: web\n  template:\n    metadata:\n      labels:\n        app: web\n    spec:\n      containers:\n      - name: nginx\n        image: nginx:1.27\n',
  } });
  let r = await kubectl(w, ['create', 'deployment', 'api', '--image=nginx']);
  eq(t, r.out, 'deployment.apps/api created', 'create');
  r = await kubectl(w, ['create', 'deployment', 'api', '--image=nginx']);
  eq(t, r.err, 'Error from server (AlreadyExists): deployments.apps "api" already exists', 'already exists');
  r = await kubectl(w, ['apply', '-f', 'web.yaml']);
  eq(t, r.out, 'deployment.apps/web created', 'apply create');
  r = await kubectl(w, ['apply', '-f', 'web.yaml']);
  eq(t, r.out, 'deployment.apps/web unchanged', 'apply unchanged');
  r = await kubectl(w, ['apply', '-f', 'api.yaml']);
  eq(t, r.err, 'error: the path "api.yaml" does not exist', 'missing file');
  r = await kubectl(w, ['label', 'pod', 'web', 'env=prod']);
  eq(t, r.out, 'pod/web labeled', 'label');
  r = await kubectl(w, ['label', 'pod', 'web', 'env=dev']);
  eq(t, r.err, "error: 'env' already has a value (prod), and --overwrite is false", 'overwrite');
  r = await kubectl(w, ['label', 'pod', 'web', 'env-']);
  eq(t, r.out, 'pod/web unlabeled', 'unlabel');
  r = await kubectl(w, ['scale', 'deploy/web', '--replicas=5']);
  eq(t, r.out, 'deployment.apps/web scaled', 'scale');
  t.equal(w.cluster.find('Deployment', 'default', 'web').spec.replicas, 5, 'replicas updated');
  r = await kubectl(w, ['set', 'image', 'deployment/web', 'nginx=nginx:1.28']);
  eq(t, r.out, 'deployment.apps/web image updated', 'set image');
  r = await kubectl(w, ['set', 'image', 'deployment/web', 'ngnx=nginx:1.28']);
  eq(t, r.err, 'error: unable to find container named "ngnx"', 'set image bad container');
  r = await kubectl(w, ['annotate', 'pod', 'web', 'team=blue']);
  eq(t, r.out, 'pod/web annotated', 'annotate');
  r = await kubectl(w, ['delete', 'pod', 'web']);
  eq(t, r.out, 'pod "web" deleted from default namespace', 'delete');
  r = await kubectl(w, ['delete', 'pod', 'web']);
  eq(t, r.err, 'Error from server (NotFound): pods "web" not found', 'delete missing');
  r = await kubectl(w, ['delete', 'pods']);
  eq(t, r.err, 'error: resource(s) were provided, but no name was specified', 'delete without name');
  r = await kubectl(w, ['expose', 'deployment', 'web', '--port=80', '--type=NodePort', '--dry-run=client', '-o', 'yaml']);
  eq(t, r.out, 'apiVersion: v1\nkind: Service\nmetadata:\n  creationTimestamp: null\n  name: web\nspec:\n  ports:\n  - port: 80\n    protocol: TCP\n    targetPort: 80\n  selector:\n    app: web\n  type: NodePort\nstatus:\n  loadBalancer: {}', 'expose');
});

test('config, auth and misc commands', async (t) => {
  const w = fakeWorld([pod('web')]);
  let r = await kubectl(w, ['config', 'get-contexts']);
  eq(t, r.out, 'CURRENT   NAME       CLUSTER    AUTHINFO   NAMESPACE\n*         minikube   minikube   minikube   default', 'get-contexts');
  r = await kubectl(w, ['config', 'set-context', '--current', '--namespace=shop']);
  eq(t, r.out, 'Context "minikube" modified.', 'set-context');
  t.equal(w.kubeconfig.contexts[0].context.namespace, 'shop', 'namespace stored');
  r = await kubectl(w, ['get', 'pods']);
  eq(t, r.err, 'No resources found in shop namespace.', 'context namespace used');
  r = await kubectl(w, ['config', 'use-context', 'dev']);
  eq(t, r.err, 'error: no context exists with the name: "dev"', 'use-context missing');
  r = await kubectl(w, ['config', 'current-context']);
  eq(t, r.out, 'minikube', 'current-context');
  r = await kubectl(w, ['config', 'view', '--minify', '-o', 'jsonpath={.contexts[0].context.namespace}']);
  eq(t, r.out, 'shop', 'view jsonpath');
  r = await kubectl(w, ['auth', 'can-i', 'create', 'deployments']);
  eq(t, r.out, 'yes', 'admin can-i');
  r = await kubectl(w, ['auth', 'can-i', 'delete', 'pods', '--as=system:serviceaccount:dev:viewer']);
  t.equal([r.out, r.code], ['no', 1], 'sa cannot');
  r = await kubectl(w, ['auth', 'whoami']);
  eq(t, r.out, 'ATTRIBUTE   VALUE\nUsername    minikube-user\nGroups      [system:masters system:authenticated]', 'whoami');
  r = await kubectl(w, ['top', 'pods']);
  eq(t, r.err, 'error: Metrics API not available', 'top without metrics');
  r = await kubectl(w, ['explain', 'pod.spec.restartPolicy']);
  t.match(r.out, /^KIND:       Pod\nVERSION:    v1\n\nFIELD: restartPolicy <string>\nENUM:\n    Always\n    Never\n    OnFailure\n\n\nDESCRIPTION:\n    Restart policy for all containers within the pod\./, 'explain field');
  r = await kubectl(w, ['explain', 'deploy.spec.replica']);
  eq(t, r.err, 'error: field "replica" does not exist', 'explain bad field');
  r = await kubectl(w, ['explain', 'deployment.spec.strategy']);
  t.match(r.out, /^GROUP:      apps\nKIND:       Deployment\nVERSION:    v1\n/, 'explain group line');
  t.match(r.out, /\nFIELDS:\n  rollingUpdate\s+<RollingUpdateDeployment>\n    Rolling update config params/, 'explain fields');
});

test('unified diff hunks', async (t) => {
  const d = KubeSim.kubectl.unifiedDiff(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], ['a', 'b', 'c', 'D', 'e', 'f', 'g', 'h', 'i']);
  eq(t, d.join('\n'), '@@ -1,8 +1,9 @@\n a\n b\n c\n-d\n+D\n e\n f\n g\n h\n+i', 'hunk');
});

/* ------------------------------------------------ streaming / interactive */

function deployment(name, opts = {}) {
  return {
    apiVersion: 'apps/v1', kind: 'Deployment',
    metadata: { name, namespace: 'default', uid: 'uid-' + name, creationTimestamp: ago(300), generation: opts.generation || 1, labels: { app: name }, annotations: { 'deployment.kubernetes.io/revision': String(opts.revision || 1) } },
    spec: { replicas: 3, selector: { matchLabels: { app: name } }, template: { metadata: { labels: { app: name } }, spec: { containers: [{ name: 'nginx', image: opts.image || 'nginx:1.27' }] } } },
    status: Object.assign({ observedGeneration: opts.generation || 1, replicas: 3, updatedReplicas: 3, readyReplicas: 3, availableReplicas: 3 }, opts.status || {}),
  };
}
function replicaSet(dep, hash, rev, image, cause) {
  return {
    apiVersion: 'apps/v1', kind: 'ReplicaSet',
    metadata: { name: `${dep}-${hash}`, namespace: 'default', uid: 'rs-' + hash, creationTimestamp: ago(300 - rev), annotations: Object.assign({ 'deployment.kubernetes.io/revision': String(rev) }, cause ? { 'kubernetes.io/change-cause': cause } : {}),
      ownerReferences: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: dep, uid: 'uid-' + dep, controller: true }] },
    spec: { replicas: 0, selector: { matchLabels: { app: dep, 'pod-template-hash': hash } }, template: { metadata: { labels: { app: dep, 'pod-template-hash': hash } }, spec: { containers: [{ name: 'nginx', image }] } } },
    status: { replicas: 0 },
  };
}
// A ctx for KubeSim.kubectl.run whose sleep advances a scripted timeline.
function scripted(world, steps) {
  let elapsed = 0;
  return {
    sleep(ms) { elapsed += ms; world.cluster.tick(ms); steps.filter((s) => !s.done && s.at <= elapsed).forEach((s) => { s.done = true; s.run(world.cluster); }); return Promise.resolve(true); },
    waitForInterrupt() { steps.forEach((s) => { if (!s.done) { s.done = true; s.run(world.cluster); } }); return Promise.resolve(); },
    interrupted: false, fs: world.fs, env: {}, cwd: '/home/student',
  };
}
function setStatus(name, status, generation) {
  return (c) => { const d = c.find('Deployment', 'default', name); Object.assign(d.status, status); if (generation) d.metadata.generation = generation; c.update(d); };
}

test('rollout status streams kubectl\'s waiting lines', async (t) => {
  const w = fakeWorld([deployment('web', { generation: 2, status: { observedGeneration: 1 } })]);
  const ctx = scripted(w, [
    { at: 250, run: setStatus('web', { observedGeneration: 2, updatedReplicas: 1, replicas: 4, availableReplicas: 3 }) },
    { at: 750, run: setStatus('web', { updatedReplicas: 2 }) },
    { at: 1250, run: setStatus('web', { updatedReplicas: 3, replicas: 4 }) },
    { at: 1750, run: setStatus('web', { replicas: 3, availableReplicas: 2 }) },
    { at: 2250, run: setStatus('web', { availableReplicas: 3 }) },
  ]);
  const r = await kubectl(w, ['rollout', 'status', 'deployment/web'], { ctx });
  eq(t, r.out, ['Waiting for deployment spec update to be observed...',
    'Waiting for deployment "web" rollout to finish: 1 out of 3 new replicas have been updated...',
    'Waiting for deployment "web" rollout to finish: 2 out of 3 new replicas have been updated...',
    'Waiting for deployment "web" rollout to finish: 1 old replicas are pending termination...',
    'Waiting for deployment "web" rollout to finish: 2 of 3 updated replicas are available...',
    'deployment "web" successfully rolled out'].join('\n'), 'status lines');
  t.equal(r.code, 0, 'exit 0');
  const w2 = fakeWorld([deployment('api', { status: { updatedReplicas: 1, conditions: [{ type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded' }] } })]);
  const r2 = await kubectl(w2, ['rollout', 'status', 'deploy/api']);
  eq(t, r2.err, 'error: deployment "api" exceeded its progress deadline', 'deadline');
  t.equal(r2.code, 1, 'deadline exit 1');
});

test('rollout history and undo use ReplicaSet revisions', async (t) => {
  const w = fakeWorld([deployment('web', { image: 'nginx:1.28', revision: 2 }), replicaSet('web', '7c5ddbdf54', 1, 'nginx:1.27'), replicaSet('web', '6d4b75cb6d', 2, 'nginx:1.28', 'kubectl set image deployment/web nginx=nginx:1.28')]);
  let r = await kubectl(w, ['rollout', 'history', 'deployment/web']);
  eq(t, r.out, 'deployment.apps/web \nREVISION  CHANGE-CAUSE\n1         <none>\n2         kubectl set image deployment/web nginx=nginx:1.28\n', 'history');
  r = await kubectl(w, ['rollout', 'history', 'deployment/web', '--revision=1']);
  t.match(r.out, /^deployment\.apps\/web with revision #1\nPod Template:\n  Labels:       app=web\n        pod-template-hash=7c5ddbdf54\n  Containers:\n   nginx:\n    Image:      nginx:1\.27\n/, 'revision detail with literal tabs');
  r = await kubectl(w, ['rollout', 'undo', 'deployment/web']);
  eq(t, r.out, 'deployment.apps/web rolled back', 'undo');
  t.equal(w.cluster.find('Deployment', 'default', 'web').spec.template.spec.containers[0].image, 'nginx:1.27', 'template restored');
  t.equal(w.cluster.find('Deployment', 'default', 'web').spec.template.metadata.labels['pod-template-hash'], undefined, 'hash label dropped');
  r = await kubectl(w, ['rollout', 'undo', 'deployment/web', '--to-revision=9']);
  eq(t, r.err, 'error: unable to find specified revision 9 in history', 'bad revision');
  r = await kubectl(w, ['rollout', 'restart', 'deployment/web']);
  eq(t, r.out, 'deployment.apps/web restarted', 'restart');
  t.ok(w.cluster.find('Deployment', 'default', 'web').spec.template.metadata.annotations['kubectl.kubernetes.io/restartedAt'], 'restartedAt');
  r = await kubectl(w, ['rollout', 'pause', 'deployment/web']);
  r = await kubectl(w, ['rollout', 'pause', 'deployment/web']);
  eq(t, r.err, 'error: deployments.apps "web" is already paused', 'already paused');
});

test('get -w prints rows as objects change', async (t) => {
  const w = fakeWorld([pod('web')]);
  const listeners = [];
  w.cluster.watch = (spec, fn) => { listeners.push(fn); return () => {}; };
  const changed = pod('api', { age: 0, status: { phase: 'Pending', conditions: [], containerStatuses: [{ name: 'api', ready: false, restartCount: 0, state: { waiting: { reason: 'ContainerCreating' } } }] } });
  const ctx = { sleep: () => Promise.resolve(true), waitForInterrupt() { listeners.forEach((fn) => { fn({ type: 'ADDED', object: changed }); fn({ type: 'MODIFIED', object: pod('api', { age: 0 }) }); }); return Promise.resolve(); }, interrupted: false };
  const r = await kubectl(w, ['get', 'pods', '-w'], { ctx });
  eq(t, r.out, ['NAME   READY   STATUS    RESTARTS   AGE', 'web    1/1     Running   0          5m',
    'api    0/1     ContainerCreating   0          0s', 'api    1/1     Running             0          0s'].join('\n'), 'watch rows');
});

test('port-forward, exec, logs -f and run --rm -it', async (t) => {
  const w = fakeWorld([pod('web', { spec: { containers: [{ name: 'web', image: 'nginx:1.27', ports: [{ containerPort: 80, name: 'http' }] }] } })]);
  const fwds = [];
  w.cluster.network = { addPortForward(o) { fwds.push(o); return fwds.length; }, removePortForward() {} };
  const ctx = { sleep: () => Promise.resolve(true), waitForInterrupt() { fwds.forEach((f) => f.onConnection && f.onConnection()); return Promise.resolve(); }, interrupted: false };
  let r = await kubectl(w, ['port-forward', 'pod/web', '8080:80'], { ctx });
  eq(t, r.out, 'Forwarding from 127.0.0.1:8080 -> 80\nForwarding from [::1]:8080 -> 80\nHandling connection for 8080', 'port-forward');
  t.equal([fwds[0].localPort, fwds[0].remotePort, fwds[0].target], [8080, 80, 'web'], 'forward spec');
  const calls = [];
  const session = { execInContainer(target, argv, opts) { calls.push({ target, argv, opts }); return Promise.resolve(argv && argv[0] === 'false' ? 1 : 0); } };
  r = await kubectl(w, ['exec', 'web', '--', 'false'], { ctx: { session } });
  eq(t, r.err, 'command terminated with exit code 1', 'exit code message');
  t.equal(r.code, 1, 'exec exit code');
  r = await kubectl(w, ['exec', '-it', 'web', '--', 'sh'], { ctx: { session } });
  t.equal([calls[1].argv, calls[1].opts], [['sh'], { interactive: true, tty: true }], 'interactive exec');
  w.cluster.onLog = (ns, p, c, fn) => { fn('GET / 200'); return () => {}; };
  r = await kubectl(w, ['logs', '-f', 'web']);
  eq(t, r.out, 'hello from web\nGET / 200', 'logs -f');
  const created = [];
  const realCreate = w.cluster.create.bind(w.cluster);
  w.cluster.create = (obj, opts) => { created.push(obj); const res = realCreate(obj, opts); const p = w.cluster.find('Pod', 'default', obj.metadata.name); Object.assign(p, { status: pod(obj.metadata.name).status }); w.cluster.update(p); return res; };
  r = await kubectl(w, ['run', 'tmp', '--rm', '-it', '--restart=Never', '--image=busybox', '--', 'sh'], { ctx: { session } });
  eq(t, r.err, "If you don't see a command prompt, try pressing enter.", 'attach hint');
  eq(t, r.out, 'pod "tmp" deleted from default namespace', 'rm');
  t.equal([created[0].spec.containers[0].stdin, created[0].spec.containers[0].tty, created[0].spec.restartPolicy], [true, true, 'Never'], 'stdin/tty in spec');
  t.equal(calls[2].argv, ['sh'], 'attached shell');
  t.equal(w.cluster.find('Pod', 'default', 'tmp'), null, 'pod removed');
});

test('drain refuses DaemonSet and unmanaged pods like kubectl', async (t) => {
  const node = { apiVersion: 'v1', kind: 'Node', metadata: { name: 'minikube', creationTimestamp: ago(600) }, spec: {}, status: { conditions: [{ type: 'Ready', status: 'True' }] } };
  const ds = pod('kube-proxy-q2v8x', { ns: 'kube-system', owner: [{ apiVersion: 'apps/v1', kind: 'DaemonSet', name: 'kube-proxy', uid: 'ds1', controller: true }] });
  const web = pod('web-7c5ddbdf54-abcde', { owner: [{ apiVersion: 'apps/v1', kind: 'ReplicaSet', name: 'web-7c5ddbdf54', uid: 'r1', controller: true }] });
  const w = fakeWorld([node, ds, web, pod('storage-provisioner', { ns: 'kube-system' })]);
  let r = await kubectl(w, ['drain', 'minikube']);
  eq(t, r.out, 'node/minikube cordoned', 'cordoned first');
  eq(t, r.err, ['error: unable to drain node "minikube" due to error: [cannot delete DaemonSet-managed Pods (use --ignore-daemonsets to ignore): kube-system/kube-proxy-q2v8x, cannot delete Pods that declare no controller (use --force to override): kube-system/storage-provisioner], continuing command...',
    'There are pending nodes to be drained:', ' minikube',
    'cannot delete DaemonSet-managed Pods (use --ignore-daemonsets to ignore): kube-system/kube-proxy-q2v8x',
    'cannot delete Pods that declare no controller (use --force to override): kube-system/storage-provisioner'].join('\n'), 'drain errors');
  r = await kubectl(w, ['drain', 'minikube', '--ignore-daemonsets', '--force']);
  eq(t, r.out, ['node/minikube already cordoned', 'evicting pod default/web-7c5ddbdf54-abcde', 'evicting pod kube-system/storage-provisioner',
    'pod/web-7c5ddbdf54-abcde evicted', 'pod/storage-provisioner evicted', 'node/minikube drained'].join('\n'), 'drain output');
  eq(t, r.err, 'Warning: ignoring DaemonSet-managed Pods: kube-system/kube-proxy-q2v8x; deleting Pods that declare no controller: kube-system/storage-provisioner', 'drain warnings');
  r = await kubectl(w, ['uncordon', 'minikube']);
  eq(t, r.out, 'node/minikube uncordoned', 'uncordon');
});

/* ------------------------------------------------- end-to-end (real engine) */

// Workload e2e tests need the real engine (cluster, controllers, shell). Until it can run a Pod they
// are skipped with a note instead of failing on other areas' work in progress.
let ENGINE = null;
function engine(t, needsPods) {
  if (ENGINE === null) {
    ENGINE = { world: false, pods: false };
    try {
      const w = KubeSim.createWorld({ realtime: false });
      ENGINE.world = !!(w.cluster && w.cluster.started && w.cluster.kinds && w.cluster.kinds.all().length > 10 && typeof w.cluster.authorize === 'function');
      const res = w.cluster.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'probe', namespace: 'default' }, spec: { containers: [{ name: 'c', image: 'nginx:1.27' }] } });
      if (res.ok) { w.cluster.tick(15000); const p = w.cluster.find('Pod', 'default', 'probe'); ENGINE.pods = !!(p && p.status && p.status.phase === 'Running'); }
      if (w.destroy) w.destroy();
    } catch (e) { /* engine not ready */ }
  }
  const ok = ENGINE.world && (!needsPods || ENGINE.pods);
  if (!ok) print(`    (skipped: the engine cannot ${ENGINE.world ? 'run Pods' : 'create a world'} yet)`);
  return ok;
}

test('e2e: run, get, describe, logs and delete a pod', async (t) => {
  if (!engine(t, true)) return;
  const w = t.world();
  let r = await t.sh(w, 'kubectl run web --image=nginx:1.27');
  eq(t, r.out, 'pod/web created', 'run');
  t.tick(w, 8000);
  r = await t.sh(w, 'kubectl get pods');
  t.match(r.out, /^NAME   READY   STATUS    RESTARTS   AGE\nweb    1\/1     Running   0          \d+s$/, 'get pods');
  r = await t.sh(w, 'kubectl describe pod web');
  t.match(r.out, /\nEvents:\n  Type    Reason     Age   From               Message\n  ----    ------     ----  ----               -------\n  Normal  Scheduled  /, 'describe events');
  r = await t.sh(w, 'kubectl logs web');
  t.equal(r.code, 0, 'logs ok');
  r = await t.sh(w, 'kubectl delete pod web');
  eq(t, r.out, 'pod "web" deleted from default namespace', 'delete');
});

test('e2e: deployment, scale, expose, rollout', async (t) => {
  if (!engine(t, true)) return;
  const w = t.world();
  let r = await t.sh(w, 'kubectl create deployment web --image=nginx:1.27 --replicas=2');
  eq(t, r.out, 'deployment.apps/web created', 'create');
  r = await t.sh(w, 'kubectl rollout status deployment/web');
  t.match(r.out, /deployment "web" successfully rolled out$/, 'rollout status');
  r = await t.sh(w, 'kubectl scale deploy web --replicas=3');
  eq(t, r.out, 'deployment.apps/web scaled', 'scale');
  r = await t.sh(w, 'kubectl expose deployment web --port=80 --type=NodePort');
  eq(t, r.out, 'service/web exposed', 'expose');
  r = await t.sh(w, 'kubectl set image deployment/web nginx=nginx:1.28');
  eq(t, r.out, 'deployment.apps/web image updated', 'set image');
  r = await t.sh(w, 'kubectl rollout status deploy/web');
  t.match(r.out, /Waiting for deployment "web" rollout to finish: \d+ out of 3 new replicas have been updated\.\.\./, 'rollout waiting lines');
  r = await t.sh(w, 'kubectl rollout history deploy/web');
  t.match(r.out, /^deployment\.apps\/web \nREVISION  CHANGE-CAUSE\n1         <none>\n2         <none>\n?$/, 'history');
  r = await t.sh(w, 'kubectl rollout undo deploy/web');
  eq(t, r.out, 'deployment.apps/web rolled back', 'undo');
  r = await t.sh(w, 'kubectl get secret -n default -o name');
  t.equal(r.code, 0, 'get secrets');
});

test('e2e: configmaps, secrets and jsonpath | base64 -d', async (t) => {
  if (!engine(t, false)) return;
  const w = t.world();
  await t.sh(w, 'kubectl create secret generic db --from-literal=password=s3cr3t');
  const r = await t.sh(w, "kubectl get secret db -o jsonpath='{.data.password}' | base64 -d");
  eq(t, r.out, 's3cr3t', 'decode');
  const r2 = await t.sh(w, 'kubectl create configmap app --from-literal=APP_COLOR=blue && kubectl get cm app -o jsonpath={.data.APP_COLOR}');
  eq(t, r2.out, 'configmap/app created\nblue', 'configmap');
});

test('e2e: RBAC can-i with a ServiceAccount', async (t) => {
  if (!engine(t, false)) return;
  const w = t.world();
  await t.sh(w, 'kubectl create namespace dev');
  await t.sh(w, 'kubectl create serviceaccount viewer -n dev');
  await t.sh(w, 'kubectl create role pod-reader --verb=get,list --resource=pods -n dev');
  await t.sh(w, 'kubectl create rolebinding read-pods --role=pod-reader --serviceaccount=dev:viewer -n dev');
  let r = await t.sh(w, 'kubectl auth can-i list pods -n dev --as=system:serviceaccount:dev:viewer');
  eq(t, r.out, 'yes', 'allowed');
  r = await t.sh(w, 'kubectl auth can-i delete pods -n dev --as=system:serviceaccount:dev:viewer');
  eq(t, r.out, 'no', 'denied');
  r = await t.sh(w, 'kubectl get pods -n dev --as=system:serviceaccount:dev:viewer');
  eq(t, r.out, 'No resources found in dev namespace.', 'list allowed but empty');
  r = await t.sh(w, 'kubectl get secrets -n dev --as=system:serviceaccount:dev:viewer');
  eq(t, r.out, 'Error from server (Forbidden): secrets is forbidden: User "system:serviceaccount:dev:viewer" cannot list resource "secrets" in API group "" in the namespace "dev"', 'forbidden');
});

test('regression: annotating a Deployment sets the change-cause of its newest revision', async (t) => {
  if (!engine(t, true)) return;
  const w = t.world();
  await t.sh(w, 'kubectl create deployment web --image=nginx:1.26');
  t.tick(w, 10000);
  await t.sh(w, 'kubectl set image deployment/web nginx=nginx:1.27');
  t.tick(w, 10000);
  await t.sh(w, 'kubectl annotate deployment/web kubernetes.io/change-cause="Upgrade to nginx 1.27" --overwrite');
  t.tick(w, 1000);
  eq(t, (await t.sh(w, 'kubectl rollout history deployment/web')).out, 'deployment.apps/web \nREVISION  CHANGE-CAUSE\n1         <none>\n2         Upgrade to nginx 1.27\n', 'history');
});

test('regression: auth can-i --list prints one row per Non-Resource URL like kubectl', async (t) => {
  if (!engine(t, false)) return;
  const w = t.world();
  const urls = ['/api/*', '/api', '/apis/*', '/apis', '/healthz', '/healthz', '/livez', '/livez', '/openapi/*', '/openapi', '/readyz', '/readyz', '/version/', '/version/', '/version', '/version'];
  const pad = (s, n) => s + ' '.repeat(Math.max(0, n - s.length));
  const row = (res, url, verbs) => pad(res, 48) + pad(url, 20) + pad('[]', 17) + verbs;
  const base = [row('selfsubjectreviews.authentication.k8s.io', '[]', '[create]'), row('selfsubjectaccessreviews.authorization.k8s.io', '[]', '[create]'),
    row('selfsubjectrulesreviews.authorization.k8s.io', '[]', '[create]')].concat(urls.map((u) => row('', '[' + u + ']', '[get]')));
  const want = (rows) => [pad('Resources', 48) + 'Non-Resource URLs   Resource Names   Verbs'].concat(rows).join('\n');
  eq(t, (await t.sh(w, 'kubectl auth can-i --list')).out, want([row('*.*', '[]', '[*]'), row('', '[*]', '[*]')].concat(base)), 'admin');
  await t.sh(w, 'kubectl create serviceaccount bot');
  eq(t, (await t.sh(w, 'kubectl auth can-i --list --as=system:serviceaccount:default:bot')).out, want(base), 'service account');
});
