# KubeSim engine: architecture and API contract

KubeSim is the in-browser Kubernetes simulator behind every "Start lab" button. It is plain
JavaScript (no build step, no dependencies), it runs on GitHub Pages and from `file://`, and
everything except `ui/*` runs without a DOM so it can be tested headlessly with `gjs`.

The goal is **realism**: a learner who later types the same commands on a real Minikube cluster
should see the same shapes of output, the same status transitions, and the same error messages.
When in doubt, copy what real `kubectl` v1.37 / Kubernetes v1.37 prints.

---

## 1. Files, load order, ownership

`assets/js/sim/load.js` holds the ordered file list and loads it (browser) or publishes it
(`globalThis.KUBESIM_FILES`, used by the gjs runner). **Do not rename or add files** (several people
edit in parallel). Put everything for your area inside your own files.

| Order | File | Owner | DOM? |
|---|---|---|---|
| 1 | `util.js` | cluster | no |
| 2 | `yaml.js` | cluster | no |
| 3 | `images.js` | cluster | no |
| 4 | `cluster.js` | cluster | no |
| 5 | `controllers.js` | cluster | no |
| 6 | `network.js` | cluster | no |
| 7–10 | `kubectl.js`, `kubectl-get.js`, `kubectl-write.js`, `kubectl-misc.js` | kubectl | no |
| 11–14 | `shell.js`, `builtins.js`, `session.js`, `lab-runtime.js` | shell | no |
| 15–25 | `tools/minikube.js`, `tools/helm.js`, `tools/gateway.js`, `tools/observability.js`, `tools/gitops.js` | tools (platform) | no |
| 15–25 | `tools/docker.js`, `tools/trivy.js`, `tools/cosign.js`, `cel.js` (CEL evaluator), `tools/kyverno.js`, `tools/security.js`, `tools/falco.js` | tools (security) | no |
| 26–28 | `ui/terminal.js`, `ui/editor.js`, `ui/lab-ui.js` | ui | yes |

Rules for every file:

- Wrap the file in an IIFE and attach what you export to `globalThis.KubeSim` (the loader creates
  the object first). Never rely on top-level `const`/`let` being visible from another file.
- Start with `'use strict';`. No ES modules, no `import`, no external libraries, no network calls.
- Non-`ui/` files must not touch `window`, `document`, `localStorage` or `setInterval`. Use
  `globalThis` only. They must also not use `atob`, `btoa`, `structuredClone` or
  `crypto.randomUUID` directly (gjs lacks them); use `KubeSim.util` helpers.
- Never call `Date.now()` or `Math.random()` for simulated behaviour: use `cluster.now()` and
  `KubeSim.util.rng(...)` so headless runs are deterministic.
- Rendering in `ui/` must use `textContent` / DOM APIs, never `innerHTML` with learner input.
- Keep behaviour data-driven where you can (tables of images, charts, messages) so it is easy to extend.

---

## 2. Shared helpers (`util.js`, `yaml.js`) — owner: cluster

```js
KubeSim.versions = { kubernetes: 'v1.37.3', kubectl: 'v1.37.3', kustomize: 'v5.8.1', minikube: 'v1.39.0',
  helm: 'v4.3.2', docker: '29.10.1', trivy: '0.76.1', cosign: 'v3.1.4', kyverno: 'v1.20.0',
  kyvernoChart: '3.10.0', argocd: 'v3.6.4', falco: '0.45.2', traefik: 'v3.8.0', traefikChart: '43.1.0',
  gatewayApi: 'v1.7.0', go: 'go1.26.11', etcd: '3.7.0-0', coredns: 'v1.14.6',
  containerRuntime: 'containerd://2.3.4' /* ...plus the other keys in util.js */ };

// KS.versions in assets/js/sim/util.js is the single source of truth for every version the
// simulator prints. Code reads KS.versions.<key>; never repeat the literal. Bumping a tool is a
// one-line change there (the listing above is abbreviated and may lag).

KubeSim.util = {
  clone(obj), merge(target, patch) /* JSON merge patch */, deepEqual(a, b),
  rng(seed) -> { next(): float in [0,1), int(n), pick(arr), hex(n) },
  randomSuffix(rng, n = 5)       // k8s alphabet "bcdfghjklmnpqrstvwxz2456789"
  podTemplateHash(template)      // stable 8-10 char hash for ReplicaSet names
  uid(rng)                       // "3f2c..." uuid v4 shape
  b64encode(str), b64decode(str) // UTF-8 safe
  parseQuantity('250m'|'1'|'128Mi'|'1G') -> number (cpu cores or bytes), formatCpu(milli), formatMem(bytes)
  parseSelector('app=web,tier!=db,env in (a,b),!legacy') -> matcher; matchLabels(selectorObj, labels)
  age(ms) -> kubectl "HumanDuration" ("0s","45s","119s","5m3s","45m","3h20m","20h","3d4h","200d","2y30d")
  table(rows: string[][], { header: true }) -> string[] aligned with 3 spaces like kubectl
  jsonPath(obj, expr) -> string  // kubectl jsonpath subset: {.a.b}, {.items[*].metadata.name}, {.items[0]...},
                                 // {range .items[*]}...{end}, {"\n"}, filters [?(@.type=="Ready")]
  sleepMs? (no - sleeping belongs to the shell context)
};

KubeSim.fmt = { // output segments, see §5
  seg(text, cls), red(t), green(t), yellow(t), blue(t), magenta(t), cyan(t), gray(t), bold(t), dim(t),
  toText(line) -> string           // flatten segments (for pipes)
};

// Registries created by load.js before any file runs (so files can register in any order):
KubeSim.commands      // register(name, handler, meta), get(name), meta(name), has(name), list()
KubeSim.remote        // fake internet for `kubectl apply -f URL`, `curl -LO URL`, `helm repo add`, `git clone`:
                      // register(url, textOrFn), fetch(url) -> string | null, has(url)
KubeSim.addons        // register(name, { install(cluster), uninstall(cluster), defaultEnabled }), get(name), list()
KubeSim.clusterHooks  // [] of functions(cluster) run at the end of every Cluster constructor
                      // (tools add admission plugins, controllers, network handlers here)
KubeSim.charts        // Helm charts: register('traefik/traefik', chartDef), get(name), list() - see §6
KubeSim.labs, KubeSim.defineLab(def)   // lab-runtime.js may replace defineLab but must keep KubeSim.labs

KubeSim.yaml = {
  parse(text) -> object[]          // multi-document; throws { name:'YAMLError', line, message } with kubectl-like messages
  stringify(obj) -> string          // kubectl style: 2-space indent, list items NOT indented under their key
};
```

The YAML parser is hand-written (no dependency). It must cover what learners type in manifests:
block maps and sequences (incl. `- name: x` maps in lists), plain/single/double-quoted scalars,
numbers/booleans/null, `|`, `|-`, `>`, `>-` block scalars, comments, `---` documents, and simple
flow collections (`["a", "b"]`, `{a: 1}`). Tabs for indentation and bad indentation must raise
errors such as `yaml: line 7: mapping values are not allowed in this context` or
`yaml: line 3: found character that cannot start any token`.

---

## 3. The cluster model (`images.js`, `cluster.js`, `controllers.js`, `network.js`) — owner: cluster

Objects are **plain JSON in the real Kubernetes shape** (`apiVersion`, `kind`, `metadata`, `spec`,
`status`). Every other component reads and writes these shapes, so fill `status` the way a real
cluster does (pod `phase`, `conditions`, `containerStatuses[].state.waiting.reason`, `restartCount`,
deployment `readyReplicas`/`updatedReplicas`/`availableReplicas`/`conditions`, and so on).

### 3.1 Construction and time

```js
const cluster = new KubeSim.Cluster({
  nodes: 1,              // number, or [{ name, labels, taints, cpu: '4', memory: '4Gi' }]
  started: true,         // false = API unreachable until cluster.start() (minikube start)
  addons: [],            // extra minikube addons, already running at boot like the system pods, e.g. ['metrics-server']
  cni: 'bridge',         // 'bridge' (NetworkPolicy NOT enforced, like default minikube) | 'calico' (adds the
                         // calico-node DaemonSet and calico-kube-controllers to kube-system) | 'cilium'
  seed: 1,
  bootAgeMs: 6 * 60e3,   // how long the cluster has "existed" before the lab begins (system pod AGEs)
});
cluster.now()            // simulated epoch ms
cluster.tick(ms)         // advance time; runs controllers in <=100 ms steps
cluster.settle(maxMs)    // tick until nothing is pending (or maxMs), used after lab setup
cluster.started; cluster.start(opts); cluster.stop(); cluster.reset(opts)   // minikube start/stop/delete
cluster.server           // 'https://192.168.49.2:8443'
cluster.options          // the resolved options (cni, nodes, ...)
```

Boot state must look like a fresh `minikube start --cpus=4 --memory=4096`: node `minikube`
(multi-node: `minikube-m02`, `minikube-m03`; IPs 192.168.49.2/3/4; no control-plane taint),
namespaces `default`, `kube-system`, `kube-public`, `kube-node-lease`; kube-system pods `coredns-…`,
`etcd-minikube`, `kube-apiserver-minikube`, `kube-controller-manager-minikube`, `kube-proxy-…`
(DaemonSet), `kube-scheduler-minikube`, `storage-provisioner`; Services `kubernetes` (10.96.0.1)
and `kube-dns` (10.96.0.10); StorageClass `standard` (default, `k8s.io/minikube-hostpath`);
default ServiceAccount per namespace; ClusterRoles `cluster-admin`, `admin`, `edit`, `view` (+ a few
`system:` ones). Pod IPs from 10.244.N.0/24 per node, ClusterIPs from 10.96.0.0/12, NodePorts
30000–32767.

### 3.2 Kinds

```js
cluster.kinds.resolve('po' | 'pods' | 'pod' | 'Pod' | 'deployments.apps' | 'deploy') -> KindDef | null
cluster.kinds.all() -> KindDef[]
cluster.kinds.register(def)    // CRDs call this; applying a CustomResourceDefinition object registers its kind
// KindDef = { kind, group, version, apiVersion, plural, singular, shortNames, namespaced,
//             categories: ['all']?, columns?: [{ name, jsonPath, type, priority }] }  // columns = additionalPrinterColumns
```

Built-in kinds: v1 Namespace, Pod, Service, Endpoints, ConfigMap, Secret, ServiceAccount,
PersistentVolume, PersistentVolumeClaim, Node, Event, ResourceQuota, LimitRange; apps/v1 Deployment,
ReplicaSet, StatefulSet, DaemonSet, ControllerRevision; batch/v1 Job, CronJob; autoscaling/v2
HorizontalPodAutoscaler; networking.k8s.io/v1 NetworkPolicy, Ingress, IngressClass;
storage.k8s.io/v1 StorageClass; rbac.authorization.k8s.io/v1 Role, RoleBinding, ClusterRole,
ClusterRoleBinding; policy/v1 PodDisruptionBudget; discovery.k8s.io/v1 EndpointSlice;
apiextensions.k8s.io/v1 CustomResourceDefinition; admissionregistration.k8s.io/v1
ValidatingWebhookConfiguration, MutatingWebhookConfiguration (stored only).

### 3.3 API calls

API calls **never throw** for API errors. They return a result:

```js
// ok:    { ok: true,  object | items, warnings: [], action?: 'created'|'configured'|'unchanged'|'deleted' }
// error: { ok: false, status: { code, reason, message }, warnings: [] }
//        reason in NotFound | AlreadyExists | Forbidden | Invalid | BadRequest | Conflict | TooManyRequests | ServiceUnavailable
// opts:  { user?: UserInfo, dryRun?: boolean }   (default user = minikube-user in system:masters)

cluster.get(kind, namespace, name, opts)
cluster.list(kind, { namespace /* null = all */, labelSelector, fieldSelector, user })   // -> { ok, items }
cluster.create(obj, opts)
cluster.update(obj, opts)               // replace
cluster.apply(obj, opts)                // client-side-apply semantics with kubectl.kubernetes.io/last-applied-configuration
cluster.patch(kind, ns, name, patch, 'merge' | 'strategic' | 'json', opts)
cluster.delete(kind, ns, name, { gracePeriodSeconds, user, dryRun })   // cascades to dependents (ownerReferences)
cluster.evict(ns, podName)             // respects PodDisruptionBudgets (429 TooManyRequests)

// Read helpers for tools and lab checks (no RBAC, return clones):
cluster.find(kind, ns, name) -> object | null
cluster.all(kind, ns /* null = all */, labelSelector) -> object[]
```

Status messages must match real Kubernetes, for example `pods "web" not found`,
`deployments.apps "web" already exists`, `namespaces "dev" not found`,
`Deployment.apps "web" is invalid: spec.template.metadata.labels: Invalid value: ...: selector does not match template labels`.
Unknown fields in core kinds are rejected like the API server's strict field validation
(`strict decoding error: unknown field "spec.containers[0].imagee"`), and required fields
(`spec.containers`, `image`, Deployment `selector`) are enforced.

Request pipeline: authenticate → authorize (RBAC unless the user is in `system:masters`) →
mutating admission (defaults, LimitRange, ServiceAccount, tool plugins) → validation → validating
admission (ResourceQuota, tool plugins such as Pod Security and Kyverno) → store → watch events.

```js
cluster.addAdmission({ name, phase: 'mutating' | 'validating', fn(req) })
// req = { operation: 'CREATE'|'UPDATE'|'DELETE', kind, namespace, name, object, oldObject, user, dryRun, cluster }
// return undefined (no opinion) or { allowed, status?, warnings?, object? /* mutated copy */ }
cluster.addController(name, fn(cluster, dtMs))
cluster.watch({ kind, namespace, labelSelector, name }, fn({ type: 'ADDED'|'MODIFIED'|'DELETED', object })) -> unsubscribe
cluster.on('change' | 'event' | 'runtime' | 'log', fn) -> unsubscribe
cluster.emit(name, payload)
cluster.recordEvent(involvedObject, 'Normal'|'Warning', reason, message, component)
cluster.eventsFor(object) -> Event[]   // oldest first
```

### 3.4 Workload behaviour (controllers.js)

Use realistic but short timings (real time in the browser, simulated time headless):
scheduling ~0.3 s; image pull 2–4 s first time per node, then "already present on machine";
container start ~0.5 s; termination ~2 s (shell-based `sleep` containers ~5 s);
CrashLoopBackOff/ImagePullBackOff back-off 10 s, 20 s, 40 s … (cap 300 s).

Implement: Deployment → ReplicaSet → Pods (rolling updates honouring `maxSurge`, `maxUnavailable`,
`minReadySeconds`, `progressDeadlineSeconds`, `paused`, revision annotations and
`kubernetes.io/change-cause`); ReplicaSet self-healing; StatefulSet (ordered start/stop, stable
names `web-0`, per-pod PVCs from `volumeClaimTemplates`, headless-service DNS); DaemonSet (one pod per
eligible node); Job (`completions`, `parallelism`, `backoffLimit`, `activeDeadlineSeconds`,
`ttlSecondsAfterFinished`); CronJob (5-field schedules, `concurrencyPolicy`, history limits,
`suspend`, `kubectl create job --from=cronjob/x` support via owner refs); HPA autoscaling/v2 on CPU
and memory utilisation (sync every 5 s, `<unknown>` until metrics exist); Service → Endpoints and
EndpointSlices from ready pods; PVC dynamic provisioning (`pvc-<uid>` PV, Bound within ~1 s, reclaim
`Delete`); namespace termination; garbage collection by ownerReferences.

Scheduler: resource requests vs allocatable, `nodeSelector`, node affinity (required/preferred),
pod (anti-)affinity on `kubernetes.io/hostname`, taints/tolerations (`NoSchedule`,
`PreferNoSchedule`, `NoExecute` evicts), `unschedulable` (cordon), `nodeName`. FailedScheduling
messages in the real format, e.g.
`0/3 nodes are available: 1 node(s) had untolerated taint {dedicated: gpu}, 2 Insufficient cpu. preemption: 0/3 nodes are available: 3 Preemption is not helpful for scheduling.`

Kubelet: image pull (catalog in images.js; unknown repo → `ErrImagePull` "pull access denied …
repository does not exist or may require 'docker login'"; unknown tag → "manifest unknown"),
`CreateContainerConfigError` for missing ConfigMap/Secret keys and for `runAsNonRoot` with a root
image, init containers (`Init:0/1`, `PodInitializing`, native sidecars with `restartPolicy: Always`),
probes (httpGet against the image's HTTP behaviour, tcpSocket against declared ports, exec such as
`cat /tmp/healthy` against the container filesystem), liveness restarts, readiness gating endpoints,
`OOMKilled` when a container's simulated memory exceeds its limit, QoS class, resource usage for
metrics, and events with the real reasons/messages (`Scheduled`, `Pulling`, `Pulled`, `Created`,
`Started`, `Killing`, `BackOff`, `Unhealthy`, `FailedScheduling`, `FailedMount`,
`ScalingReplicaSet`, `SuccessfulCreate`, `SuccessfulDelete`, `FailedCreate`, `SuccessfulRescale` …).

Container programs: the image catalog says what a container does by default. Commands and args
in the pod spec override it. Interpret simple shell scripts (`sh -c "…"`) well enough for labs:
`echo` (logs; `>`/`>>` write files), `sleep N`, `while true; do …; sleep N; done` loops (repeating
logs), `touch`/`rm`, `date`, `cat`, `exit N`, `wget`/`curl` loops (these become a **load generator**
that raises the target pods' CPU, used by the HPA lab), and env var expansion. A script that ends
→ `Completed` (exit 0) or `Error` (non-zero); a long-running one stays `Running`.

### 3.5 Image catalog (images.js)

```js
KubeSim.images.register(repo, {
  tags: ['1.30', 'latest', ...], aliases?: ['docker.io/library/nginx'], sizeBytes, digestSeed,
  user: { uid: 0, name: 'root' }, shell: 'bash' | 'sh' | null, tools: ['curl', 'wget', ...],
  ports: [80], cmd: [...], behavior: 'server' | 'exit' | 'sleep',
  files: { '/usr/share/nginx/html/index.html': '...' }, env: {},
  logs: { start: [...], request(req) -> line }, http(req) -> { status, headers, body }, memoryMi, cpuMilli
});
KubeSim.images.resolve('nginx:1.30') -> { repo, tag, ref, def, digest } | { error: 'not-found' | 'unknown-tag', message }
```

The cluster owner registers the core images listed in `docs/authoring.md` §6; the tools owner
registers the ecosystem images their charts use. Images pushed with `docker push` (tools) are
registered at runtime.

### 3.6 Containers, nodes, logs

```js
cluster.logs(ns, pod, { container, previous, tailLines, sinceSeconds, timestamps }) -> { ok, lines } | error result
cluster.onLog(ns, pod, container, fn(line)) -> unsubscribe     // kubectl logs -f
cluster.appendLog(ns, pod, container, line)                     // used by tools (e.g. falco alerts)
cluster.containerView(ns, pod, container) -> { ok, view } | error result   // errors if not running
// view = { pod, containerName, image: { ref, repo, tag, def }, user: { uid, gid, name }, hostname,
//          workingDir, env: { ... } (incl. envFrom, configMap/secret refs, service env vars, KUBERNETES_*),
//          shell: 'bash'|'sh'|null, tools: Set<string>,
//          fs: { read(path), write(path, data, { append }), list(path), stat(path), mkdir(path, { parents }), remove(path, { recursive }) },
//              // mounts resolved: configMap/secret (read-only, one file per key, secrets decoded), emptyDir (pod lifetime),
//              // persistentVolumeClaim (survives pod deletion), hostPath (node lifetime), projected SA token,
//              // readOnlyRootFilesystem honoured ("Read-only file system"); fs errors return a message string
//          processes() -> [{ pid, user, command }],
//          source: { kind: 'pod', namespace, pod } }
cluster.nodeView(nodeName) -> { hostname, fs, processes(), containers() /* for docker ps / crictl ps */, source: { kind: 'node', node } }
```

Runtime events (for Falco): whoever executes commands inside a container (the shell owner) calls
`cluster.emit('runtime', { type: 'exec' | 'spawn' | 'open_read' | 'open_write' | 'connect' | 'pkg', namespace, pod, container, command, path, user, tty })`.

### 3.7 Network (network.js)

```js
// Source = { kind: 'host' } | { kind: 'node', node } | { kind: 'pod', namespace, pod }
cluster.network.resolve(host, source) -> { ok, ip, target } | { ok: false, error: 'NXDOMAIN' }
cluster.network.http({ source, method, url, headers, body, timeoutMs }) ->
    { ok: true, status, headers, body, ip, ms } | { ok: false, error: 'resolve'|'refused'|'timeout'|'reset', message, ms }
cluster.network.connect({ source, host, port, protocol, timeoutMs }) -> { ok, ip, ms } | { ok: false, error, message, ms }
cluster.network.addPortForward({ localPort, namespace, target /* pod name */, remotePort }) -> id; removePortForward(id)
cluster.network.addHttpHandler(fn(req) -> response | undefined)   // tools: gateway routing, Prometheus/Argo CD APIs
cluster.network.addPolicy(fn(conn) -> 'allow' | 'deny' | undefined) // tools: NetworkPolicy (only when options.cni !== 'bridge')
cluster.setTunnel(on)   // minikube tunnel: LoadBalancer services get EXTERNAL-IP (else <pending>)
```

Calls are synchronous; callers that want realism wait `ms` themselves. DNS follows cluster rules
(`svc`, `svc.ns`, `svc.ns.svc.cluster.local`, `pod-0.headless-svc`), the host can reach node IPs and
NodePorts and `localhost:<port-forward>`, but not ClusterIPs or pod IPs (timeout, like real
Minikube). Unready endpoints receive no traffic; a Service with no endpoints refuses connections.
A connection dropped by policy is a **timeout**, not a refusal.

### 3.8 Metrics and RBAC

```js
cluster.metrics.available()            // true once Deployment kube-system/metrics-server has a ready replica
cluster.metrics.pod(ns, name)          // { containers: [{ name, cpuMilli, memoryBytes }] } | null
cluster.metrics.node(name)             // { cpuMilli, memoryBytes, cpuPercent, memoryPercent } | null
cluster.authorize(user, { verb, resource, subresource, group, namespace, name }) -> { allowed, reason }
cluster.rulesFor(user, namespace) -> rules[]       // kubectl auth can-i --list
cluster.serviceAccountUser(ns, sa) -> UserInfo     // { name: 'system:serviceaccount:ns:sa', groups: [...] }
```

Forbidden messages use the real text, e.g.
`pods is forbidden: User "system:serviceaccount:dev:viewer" cannot list resource "pods" in API group "" in the namespace "default"`.

---

## 4. kubectl (`kubectl*.js`) — owner: kubectl

Register with `KubeSim.commands.register('kubectl', handler, { complete, summary })` (and the
alias `k` is up to the learner via `alias`). Implement the command surface in
`docs/authoring.md` §5 with real output formats: the per-kind table columns of kubectl v1.37
(pod STATUS logic, `RESTARTS 2 (15s ago)`, `-o wide`), `describe` layouts with an Events
section, `-o yaml|json|name|jsonpath=|custom-columns=`, `--show-labels`, `-L`, `-l`, `--field-selector`,
`-A`, `--sort-by`, `-w`, `--no-headers`, `--dry-run=client|server`, `Warning:` lines for warnings,
`Error from server (Reason): message` for API errors, `error: …` for client errors, and
"Did you mean this?" suggestions for typos. `kubectl` with no args prints the real help summary;
`--help` works for the main subcommands.

kubeconfig lives on the world (`world.kubeconfig`, §5.3); `kubectl config …` reads and edits it and
the current context's namespace is the default namespace. When `cluster.started` is false, every
API command prints `The connection to the server localhost:8080 was refused - did you specify the right host or port?`
if minikube was never started, or `… 192.168.49.2:8443 was refused …` after `minikube stop`.

Interactive bits go through the context (§5.2): `kubectl edit` uses `ctx.edit()`; `kubectl exec`
and `kubectl run --rm -it` use `ctx.session.execInContainer()`; `kubectl port-forward`,
`logs -f`, `get -w`, `rollout status` and `wait` block on `ctx.sleep()` / `ctx.waitForInterrupt()`.

Expose helpers other tools can reuse: `KubeSim.kubectl.run(world, argsArray, { stdin })` for
internal calls (e.g. helm printing objects), `KubeSim.kubectl.applyText(world, yamlText, opts)`
returning the per-object lines (`deployment.apps/web created`), and `KubeSim.kubectl.complete`.

---

## 5. Shell, sessions, lab runtime — owner: shell

### 5.1 Output lines

A **line** is either a string (no newline) or an array of segments `{ t: 'text', c?: 'red bold' }`.
Classes: `red green yellow blue magenta cyan white gray bold dim italic underline inverse`.
`KubeSim.fmt` builds segments. When stdout is piped or redirected, segments are flattened to text.

### 5.2 Commands

```js
KubeSim.commands.register(name, async function handler(ctx) { ...; return exitCode; }, {
  summary: 'one line for `help`', complete(ctx, words) -> string[], containerOnly?: false, hostOnly?: false
});
// ctx = {
//   argv, args,              // after expansion; argv[0] is the command name
//   stdin,                   // string | null (pipe, < file, heredoc)
//   out(lineOrText), err(lineOrText),   // text with \n is split into lines
//   world, cluster, fs, env, cwd,
//   session,                 // the terminal: execInContainer(), enterSubshell(), kubeconfig via world
//   isTTY,                   // false when stdout is piped/redirected
//   sleep(ms) -> Promise<boolean>   // false if interrupted; headless = advances the clock instantly
//   waitForInterrupt() -> Promise    // resolves on Ctrl+C (headless: resolves immediately)
//   interrupted                      // boolean getter
//   edit({ path, content, title }) -> Promise<string | null>   // editor; null = cancelled
//   read(prompt, { secret }) -> Promise<string>                 // interactive input (headless: '')
//   live() -> { update(lines), done() }                         // in-place block (watch)
//   run(cmdline) -> Promise<{ code, stdout }>                   // nested command (e.g. $(...))
//   source                   // network source: { kind: 'host' } or the container's pod source
// }
```

### 5.3 World and terminals

```js
const world = KubeSim.createWorld({ cluster: clusterOptions, files: { 'path': 'content' }, realtime: true });
world.cluster; world.fs; world.kubeconfig; world.history /* [{ input, code, output, at }] across terminals */;
world.on('command' | 'change' | 'fs', fn); world.tick(ms) /* headless */; world.destroy();
const term = world.openTerminal();
term.prompt() -> line                  // 'student@kubelab:~$ ' ; inside containers e.g. 'root@web-7c9…:/# ' or '/ # '
term.isComplete(buffer) -> boolean     // false for open quotes, trailing \, unfinished heredoc → UI shows '> '
term.run(input, io) -> Promise<number> // io = { write(line), clear(), edit(opts), read(prompt, opts), live() }
term.interrupt(); term.complete(input) -> { replace?: string, options: string[] }; term.history
term.on('prompt', fn)                  // prompt changed (entered/left a container shell)
term.execInContainer({ namespace, pod, container }, argv | null, { interactive, tty }) -> Promise<number>
term.enterSubshell({ prompt, cwd, fs, env, commands, source, onExit })   // minikube ssh, kubectl exec -it
```

`world.kubeconfig` is a real kubeconfig object (`apiVersion: v1`, `kind: Config`,
`current-context`, `contexts: [{ name, context: { cluster, user, namespace } }]`,
`clusters: [{ name, cluster: { server, certificate-authority } }]`, `users: [{ name, user: {
client-certificate, client-key } }]`, `preferences: {}`). `createWorld` fills in the `minikube`
context when the cluster starts out running and leaves it empty otherwise; `minikube start` /
`minikube delete` (tools) add and remove it; kubectl reads and edits it.

Timers: in `realtime: true` worlds, `session.js` drives `world.tick()` with a `setTimeout` loop
(about every 200 ms of real time) and `ctx.sleep()` really waits. In `realtime: false` worlds
nothing may create timers: `ctx.sleep(ms)` advances the clock by `ms` and resolves at once, and
`waitForInterrupt()` resolves at once, so headless runs never hang.

The shell supports: quotes and escapes, `$VAR`/`${VAR}`/`$?`/`$(…)`, `~`, globs, `|`, `>`, `>>`,
`<`, `2>&1`, `2>/dev/null`, `<<EOF` heredocs, `\` continuations, `&&`, `||`, `;`, `&` background jobs
(`jobs`, `kill %1`), simple `for x in …; do …; done`, `alias`, `export`. Built-ins are listed in
`docs/authoring.md` §5. The home directory is `/home/student` and `~/.kube/config` renders
`world.kubeconfig` as YAML.

### 5.4 Labs

```js
KubeSim.defineLab(def)            // called by assets/labs/*.js; stores in KubeSim.labs[def.id]
const run = KubeSim.startLab(def, { realtime: true })
//  run.world, run.terminal, run.tasks [{ id, title, body, hint, solution, status: 'pending'|'active'|'done' }],
//  run.ready (Promise), run.check(), run.on('task' | 'complete' | 'change', fn), run.reset(), run.destroy()
KubeSim.autotest(def) -> Promise<{ ok, results: [{ id, title, ok, error, transcript }] }>
```

Tasks are sequential and **latch**: once a task's check passes it stays done. The active task is
checked after every command and every second. `autotest` creates a headless world, runs each
task's `solution` commands, advances simulated time in 500 ms steps (max 180 s) until the check
passes, and reports failures with the terminal transcript. The check/setup `env` API is defined in
`docs/authoring.md` §4.

---

## 6. Tools (`tools/*.js`) — owner: tools

Each tool registers commands, images, remote URLs, addons, charts, kinds (CRDs), admission
plugins, controllers and network handlers via the APIs above. Tools are split between two owners:
**platform** (`minikube.js`, `helm.js`, `gateway.js`, `observability.js`, `gitops.js`) and
**security** (`docker.js`, `trivy.js`, `cosign.js`, `cel.js`, `kyverno.js`, `security.js`, `falco.js`).

Chart contract (platform owns the `helm` command; anyone may register charts):

```js
KubeSim.charts.register('kyverno/kyverno', {
  repo: 'kyverno', repoUrl: 'https://kyverno.github.io/kyverno/', name: 'kyverno',
  versions: ['3.6.1', '3.6.0'], appVersion: 'v1.16.1', description: 'Kubernetes Native Policy Management',
  values: 'replicaCount: 1\n…',                       // default values.yaml text
  crds(values) -> object[],                           // optional, applied first
  render(values, release, cluster) -> object[],       // release = { name, namespace, revision, isUpgrade }
  notes(values, release) -> string,                   // optional NOTES.txt
  waitMs: 4000,                                       // optional: how long --wait takes
});
```

Container registry model (security owns it, in `docker.js`): `KubeSim.registry` with
`push(ref, { base, layers })`, `resolve(ref) -> { repo, tag, digest } | null`,
`attach(digest, { kind: 'signature' | 'attestation' | 'sbom', … })`, `artifacts(digest)`. Pushed
images also get `KubeSim.images.register(...)` so Pods can run them.

Scope:

- **minikube**: start (realistic emoji output; `--cni=calico`, `--nodes=3`, `--cpus`, `--memory`,
  `--driver`, `--kubernetes-version`), stop, delete, status, ip, ssh (node shell with `docker ps`,
  `crictl ps`, `systemctl status kubelet`, `ls /etc/kubernetes/manifests`), addons list/enable/disable
  (metrics-server, ingress, dashboard, storage-provisioner, default-storageclass),
  service `--url`, tunnel, dashboard `--url`, logs, profile list, version, kubectl.
- **docker**: version, info, build (reads `Dockerfile` from the virtual FS), tag, push, pull,
  images, run, inspect, login; a local registry model with digests (`ttl.sh`, `localhost:5000`,
  `ghcr.io/<user>`). Pushed images become runnable in the cluster (behave like their `FROM` base).
- **helm** v4: repo add/update/list/remove, search repo/hub, install (`--namespace`,
  `--create-namespace`, `--set`, `-f values.yaml`, `--version`, `--wait`, `--dry-run`), upgrade
  (`--install`, `--reuse-values`), rollback, uninstall, list (`-A`), status, history, get
  values/manifest/notes, show values/chart, template, create (scaffold files), lint, package,
  pull (incl. `oci://`). Releases are stored as Secrets `sh.helm.release.v1.<name>.v<rev>`.
  Charts: traefik/traefik (43.1.0, Gateway API provider), prometheus-community/kube-prometheus-stack,
  kyverno/kyverno, falcosecurity/falco, aqua/trivy-operator, argo/argo-cd, bitnami-style demo charts,
  plus local charts from `helm create` (render the scaffold from values.yaml; a Go-template subset is
  a bonus).
- **trivy**: image (table/json/sarif/cyclonedx, `--severity`, `--ignore-unfixed`, `--exit-code`,
  `--scanners`, `-o`), config (KSV checks on manifests in the virtual FS), fs (secret scanning),
  k8s (`--report summary`), sbom, version, `.trivyignore`; a curated vulnerability DB per image tag.
- **cosign**: generate-key-pair, sign (key and keyless with a simulated OIDC flow, `--yes`), verify
  (`--key`, `--certificate-identity`, `--certificate-oidc-issuer`), attest (`--predicate`,
  `--type cyclonedx`), verify-attestation, tree, version.
- **kyverno**: Helm-installed controller (chart 3.10.0 = Kyverno v1.20.0) with the CEL policy types
  of `policies.kyverno.io/v1` evaluated by `cel.js`: ValidatingPolicy (`vpol`, `validationActions`
  Audit/Deny/Warn), NamespacedValidatingPolicy (`nvpol`), MutatingPolicy (`mpol`) and
  ImageValidatingPolicy (`ivpol`, against the cosign/registry model); GeneratingPolicy (`gpol`) and
  DeletingPolicy (`dpol`) are registered only. PolicyReports, `PolicyException`, the real denial format
  (`admission webhook "vpol.validate.kyverno.svc-fail" denied the request: Policy <name> failed: ...`),
  and the `kyverno apply` and `kyverno version` CLI. The legacy `kyverno.io` engine (ClusterPolicy and
  Policy) is gated by version: below 1.20 it is enforced, from 1.20 the objects are stored but report
  Ready=False (Unsupported). `helm upgrade` to 1.20 is blocked while legacy policies exist unless
  `--set upgrade.acknowledgeLegacyPoliciesNotEnforced=true`.
- **security**: Pod Security Admission from namespace labels (privileged/baseline/restricted,
  enforce/warn/audit, exact upstream messages), NetworkPolicy evaluation (ingress, egress, DNS on
  port 53, namespaceSelector, podSelector, ipBlock) when `cluster.options.cni` is calico/cilium.
- **gateway**: Gateway API v1.7.0 CRDs via the release URL, GatewayClass/Gateway/HTTPRoute status
  conditions, Traefik routing (paths, hostnames, headers, weights) for traffic to the Traefik service.
- **observability**: metrics-server addon, kube-prometheus-stack objects and CRDs
  (ServiceMonitor, PodMonitor, PrometheusRule), Prometheus HTTP API with a small PromQL subset
  (selectors, `rate`, `sum/avg/count by`), Grafana and Alertmanager API stubs behind port-forwards.
- **gitops**: Argo CD install manifest URL (v3.6.4), CRDs (Application, AppProject,
  ApplicationSet), an Application controller (sync, automated, selfHeal, prune, health), the
  `argocd` CLI (login, app list/get/sync/diff/history/rollback, admin initial-password), and a
  minimal `git` (clone/status/add/commit/push/log/diff) over fake remotes including
  `https://github.com/argoproj/argocd-example-apps.git` (`guestbook`).
- **falco**: DaemonSet via Helm; turns `runtime` events into realistic alerts in the falco pods'
  logs (Terminal shell in container, Read sensitive file untrusted, Drop and execute new binary in
  container, Launch Package Management Process in Container, Contact K8S API Server From Container)
  plus simple custom rules from `customRules` values.

---

## 7. UI (`ui/*.js`) — owner: ui

`ui/terminal.js` renders a terminal for a `term` (§5.3): prompt, input line, output lines with
segment classes, history (↑/↓), Tab completion, Ctrl+C / Ctrl+L / Ctrl+A / Ctrl+E / Ctrl+U,
multi-line paste, continuation prompts, `io.live()` blocks, `io.read()`, scrollback cap, copy on
selection, mobile-friendly input. `ui/editor.js` is the nano-style editor behind `io.edit()`.
`ui/lab-ui.js` renders the lab card in lesson pages and the full-screen lab workspace (task panel +
terminal), and records progress through `KubeCourse.progress` (see `docs/authoring.md` §7).

---

## 8. Testing

From the `kubernetes-v2/` folder, with Node.js 18 or later (`dev/run.cjs`), or gjs (`dev/gjs/run.js`, same arguments):

```bash
node dev/run.cjs tests                 # every dev/tests/*.test.js
node dev/run.cjs tests cluster         # only files whose name contains "cluster"
node dev/run.cjs labs                  # autotest every lab in assets/labs/
node dev/run.cjs labs 04-pods          # one lab
node dev/run.cjs sh 'kubectl get pods -A' 'kubectl run web --image=nginx:1.30' '+5s' 'kubectl get pods'
```

`sh` runs commands in a fresh headless world and prints the transcript; an argument like `+5s`
advances simulated time. Test files call `test(name, async (t) => { ... })` with `t.ok(cond, msg)`,
`t.equal(a, b, msg)`, `t.match(text, /re/, msg)`, and helpers `t.world(opts)` and
`await t.sh(world, 'cmd')` → `{ code, out }`. Name your test files after your area:
`cluster.test.js`, `kubectl.test.js`, `shell.test.js`, `tools.test.js`.

Every test file is evaluated in one shared global scope, so give file-level helpers a name that is unique
to the file (`coreRun`, `integRun`) or keep them inside the test body; two files that both declare
`async function run(...)` silently share the last one loaded. A test file that fails to load counts as a
failed test, so CI cannot pass with a file skipped. `shell.test.js` reads its fixtures through
`imports.gi.GLib.file_get_contents`, which `dev/run.cjs` provides under Node.
