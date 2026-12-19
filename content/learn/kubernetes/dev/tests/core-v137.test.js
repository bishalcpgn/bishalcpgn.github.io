/* core-v137.test.js (owner: sim-core). Kubernetes v1.37.3 / minikube v1.39.0 / containerd / Docker 29 / Helm 4 behaviours. */

const V = () => KubeSim.versions;

async function coreRun(t, w, cmds, tickMs) {
  const out = [];
  for (const c of cmds) {
    if (typeof c === 'number') { t.tick(w, c); continue; }
    out.push(await t.sh(w, c));
  }
  return out;
}

test('core-v137: versions come from KubeSim.versions', async (t) => {
  t.equal(V().kubernetes, 'v1.37.3');
  t.equal(V().minikube, 'v1.39.0');
  t.equal(V().helm, 'v4.3.2');
  t.equal(V().docker, '29.10.1');
  const w = t.world();
  const [r, h, d] = await coreRun(t, w, ['kubectl version', 'helm version', 'docker version']);
  t.match(r.out, /Client Version: v1\.37\.3/);
  t.match(r.out, /Server Version: v1\.37\.3/);
  t.match(r.out, /Kustomize Version: v5\.8\.1/);
  t.match(h.out, /Version:"v4\.3\.2"/);
  t.match(h.out, /KubeClientVersion:"v1\.37"/);
  t.match(d.out, /Version:\s+29\.10\.1/);
});

test('core-v137: containerd node runtime and kindnet', async (t) => {
  const w = t.world();
  const [nodes, pods, dsc] = await coreRun(t, w, ['kubectl get nodes -o wide', 'kubectl get pods -n kube-system', 'kubectl get ds -n kube-system']);
  t.match(nodes.out, /containerd:\/\/2\.3\.4/);
  t.ok(!/docker:\/\//.test(nodes.out), 'no docker runtime');
  t.match(pods.out, /kindnet-\w+/);
  t.match(dsc.out, /kindnet/);
});

test('core-v137: node shell uses crictl, not docker', async (t) => {
  const w = t.world();
  const [a, b, c] = await coreRun(t, w, ['minikube ssh -- docker ps', 'minikube ssh -- sudo crictl ps', 'minikube ssh -- sudo crictl pods']);
  t.ok(a.code !== 0, 'docker ps fails on node');
  t.match(b.out, /CONTAINER\s+IMAGE\s+CREATED/);
  t.match(c.out, /POD ID/);
});

test('core-v137: describe pod shows containerd container and image ID', async (t) => {
  const w = t.world();
  await coreRun(t, w, ['kubectl run web --image=nginx:1.30-alpine', 5000]);
  t.tick(w, 8000);
  const [d] = await coreRun(t, w, ['kubectl describe pod web']);
  t.match(d.out, /Container ID:\s+containerd:\/\/[0-9a-f]{64}/);
  t.match(d.out, /Image ID:\s+docker\.io\/library\/nginx@sha256:[0-9a-f]{64}/);
});

test('core-v137: docker-env on containerd, minikube image load/ls', async (t) => {
  const w = t.world();
  const [env, build, ls] = await coreRun(t, w, ['minikube docker-env', 'docker pull busybox:1.38', 'minikube image load busybox:1.38', 'minikube image ls']).then((r) => [r[0], r[1], r[3]]);
  t.ok(env.out.length > 0, 'docker-env prints');
  t.match(ls.out, /busybox:1\.38/);
});

test('core-v137: EndpointSlice describe', async (t) => {
  const w = t.world();
  await coreRun(t, w, ['kubectl create deploy web --image=nginx:1.30-alpine --replicas=2', 'kubectl expose deploy web --port=80', 8000]);
  t.tick(w, 8000);
  const [d] = await coreRun(t, w, ['kubectl describe endpointslice -l kubernetes.io/service-name=web']);
  t.match(d.out, /AddressType:\s+IPv4/);
  t.match(d.out, /Ports:/);
  t.match(d.out, /Endpoints:/);
  t.match(d.out, /ready: true|Ready:\s+true/i);
});

test('core-v137: -o kyaml', async (t) => {
  const w = t.world();
  const [a, b, c] = await coreRun(t, w, ['kubectl create cm c1 --from-literal=k=v', 'kubectl get cm c1 -o kyaml', 'kubectl get cm c1 -o foo']);
  t.match(b.out, /^---\n\{\n {2}apiVersion: "v1",\n {2}data: \{\n {4}k: "v",\n {2}\},\n {2}kind: "ConfigMap",/);
  t.match(b.out, /\n\}$/);
  t.match(c.out, /allowed formats are: .*json.*kyaml.*name/);
});

test('core-v137: digest pulls', async (t) => {
  const w = t.world();
  const [pull] = await coreRun(t, w, ['docker pull nginx:1.30-alpine']);
  const m = /Digest: (sha256:[0-9a-f]{64})/.exec(pull.out);
  t.ok(m, 'docker pull prints digest');
  if (!m) return;
  await coreRun(t, w, [`kubectl run byd --image=nginx@${m[1]}`, `kubectl run bytd --image=nginx:1.30-alpine@${m[1]}`]);
  t.tick(w, 10000);
  const [g] = await coreRun(t, w, ['kubectl get pods']);
  t.match(g.out, /byd\s+1\/1\s+Running/);
  t.match(g.out, /bytd\s+1\/1\s+Running/);
});

test('core-v137: every new tag pulls and runs', async (t) => {
  const w = t.world();
  const imgs = ['nginx:1.29', 'nginx:1.30', 'nginx:1.31', 'nginx:1.30-alpine', 'alpine:3.22', 'alpine:3.25', 'busybox:1.38', 'curlimages/curl:8.23.0', 'stefanprodan/podinfo:6.15.0'];
  for (const i of imgs) {
    const name = 'p' + imgs.indexOf(i);
    await coreRun(t, w, [`kubectl run ${name} --image=${i} -- sleep 3600`]);
  }
  t.tick(w, 30000);
  const [g] = await coreRun(t, w, ['kubectl get pods']);
  imgs.forEach((i, n) => t.match(g.out, new RegExp('p' + n + '\\s+1/1\\s+Running'), i + ' runs'));
});

test('core-v137: minikube start prints containerd transcript', async (t) => {
  const w = t.world({ started: false });
  const [s] = await coreRun(t, w, ['minikube start']);
  t.match(s.out, /minikube v1\.39\.0/);
  t.match(s.out, /Preparing Kubernetes v1\.37\.3 on containerd 2\.3\.4/);
});
