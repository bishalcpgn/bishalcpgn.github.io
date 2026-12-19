/* Platform tools at their current releases: Gateway API, Traefik, Argo CD, kube-prometheus-stack, Falco, Trivy, cosign.
   Versions come from KubeSim.versions; the canonical install commands are the ones in the course labs. */

const V = () => KubeSim.versions;
const GW_URL = (v, ch) => 'https://github.com/kubernetes-sigs/gateway-api/releases/download/' + v + '/' + (ch || 'standard') + '-install.yaml';

test('platform-v2 gateway: any released version URL installs that version, server-side too', async (t) => {
  const w = t.world();
  const r = await t.sh(w, 'kubectl apply --server-side -f ' + GW_URL(V().gatewayApi));
  t.equal(r.code, 0, 'canonical server-side apply succeeds');
  const crd = w.cluster.find('CustomResourceDefinition', null, 'httproutes.gateway.networking.k8s.io');
  t.ok(crd, 'httproutes CRD installed');
  t.equal(crd.metadata.annotations['gateway.networking.k8s.io/bundle-version'], V().gatewayApi, 'bundle-version is the KS.versions release');
  t.ok(w.cluster.find('CustomResourceDefinition', null, 'listenersets.gateway.networking.k8s.io'), 'v1.7 standard channel ships ListenerSet');
  const w2 = t.world();
  await t.sh(w2, 'kubectl apply -f ' + GW_URL('v1.6.1'));
  const old = w2.cluster.find('CustomResourceDefinition', null, 'httproutes.gateway.networking.k8s.io');
  t.equal(old.metadata.annotations['gateway.networking.k8s.io/bundle-version'], 'v1.6.1', 'v1.6.1 still installs v1.6.1');
});

test('platform-v2 traefik: chart 43.1.0 with Gateway API, NOTES and image', async (t) => {
  const w = t.world();
  await t.sh(w, 'kubectl apply --server-side -f ' + GW_URL(V().gatewayApi));
  await t.sh(w, 'helm repo add traefik https://traefik.github.io/charts');
  const r = await t.sh(w, 'helm install traefik traefik/traefik --namespace traefik --create-namespace --version ' + V().traefikChart + ' --set providers.kubernetesGateway.enabled=true');
  t.equal(r.code, 0, 'canonical install succeeds');
  t.match(r.out, new RegExp('traefik with docker.io/traefik:' + V().traefik.replace(/\./g, '\\.') + ' has been deployed successfully on traefik namespace!'), 'chart NOTES name the image');
  t.tick(w, 15000);
  const dep = w.cluster.find('Deployment', 'traefik', 'traefik');
  t.ok(dep, 'traefik Deployment');
  t.equal(dep.spec.template.spec.containers[0].image, 'docker.io/traefik:' + V().traefik, 'image tag follows KS.versions.traefik');
  t.match((await t.sh(w, 'kubectl get gatewayclass')).out, /traefik\s+traefik\.io\/gateway-controller\s+True/, 'GatewayClass accepted');
  const w2 = t.world();
  await t.sh(w2, 'helm repo add traefik https://traefik.github.io/charts');
  await t.sh(w2, 'helm install my-proxy traefik/traefik --version ' + V().traefikChart);
  const up = await t.sh(w2, 'helm upgrade my-proxy traefik/traefik --version ' + V().traefikChart + ' --set deployment.replicas=2');
  t.equal(up.code, 0, 'lab 18 upgrade succeeds');
  t.equal(w2.cluster.find('Deployment', 'default', 'my-proxy-traefik').spec.replicas, 2, 'replicas applied');
});

test('platform-v2 gitops: Argo CD manifest at KS.versions.argocd', async (t) => {
  const w = t.world();
  await t.sh(w, 'kubectl create namespace argocd');
  const r = await t.sh(w, 'kubectl apply -n argocd --server-side --force-conflicts -f https://raw.githubusercontent.com/argoproj/argo-cd/' + V().argocd + '/manifests/install.yaml');
  t.equal(r.code, 0, 'canonical install succeeds');
  t.tick(w, 20000);
  const dep = w.cluster.find('Deployment', 'argocd', 'argocd-server');
  t.ok(dep.spec.template.spec.containers[0].image.endsWith(':' + V().argocd), 'argocd-server image is the release');
  t.ok(w.cluster.find('Service', 'argocd', 'argocd-application-controller') || w.cluster.find('Service', 'argocd', 'argocd-server'), 'services created');
  const old = t.world();
  await t.sh(old, 'kubectl create namespace argocd');
  const o = await t.sh(old, 'kubectl apply -n argocd --server-side --force-conflicts -f https://raw.githubusercontent.com/argoproj/argo-cd/v3.4.5/manifests/install.yaml');
  t.equal(o.code, 0, 'older v3.4.5 manifest still installs');
});

test('platform-v2 observability: kube-prometheus-stack 94.5.0 comes up', async (t) => {
  const w = t.world();
  await t.sh(w, 'helm repo add prometheus-community https://prometheus-community.github.io/helm-charts');
  const r = await t.sh(w, 'helm install kps prometheus-community/kube-prometheus-stack --namespace monitoring --create-namespace --version ' + V().kubePrometheusStack);
  t.equal(r.code, 0, 'canonical install succeeds');
  t.tick(w, 90000);
  const op = w.cluster.find('Deployment', 'monitoring', 'kps-kube-prometheus-stack-operator');
  t.ok(op, 'operator Deployment');
  t.ok(op.spec.template.spec.containers[0].image.endsWith(':' + V().prometheusOperator), 'operator image is KS.versions.prometheusOperator');
  t.ok(w.cluster.find('CustomResourceDefinition', null, 'prometheuses.monitoring.coreos.com'), 'monitoring CRDs');
});

test('platform-v2 falco: chart 9 modern_ebpf installs; removed engine kinds fail like the chart', async (t) => {
  const w = t.world();
  await t.sh(w, 'helm repo add falcosecurity https://falcosecurity.github.io/charts');
  const r = await t.sh(w, 'helm install falco falcosecurity/falco -n falco --create-namespace --set driver.kind=modern_ebpf --set tty=true --wait');
  t.equal(r.code, 0, 'canonical install succeeds');
  t.match(r.out, /Falco agents are spinning up on each node in your cluster/, 'chart NOTES');
  t.match((await t.sh(w, 'helm list -n falco')).out, new RegExp('falco-' + V().falcoChart.replace(/\./g, '\\.') + '\\s+' + V().falco.replace(/\./g, '\\.')), 'chart and app version in helm list');
  t.ok(w.cluster.find('DaemonSet', 'falco', 'falco').spec.template.spec.containers[0].image.endsWith(':' + V().falco), 'falco image is KS.versions.falco');
  const w2 = t.world();
  await t.sh(w2, 'helm repo add falcosecurity https://falcosecurity.github.io/charts');
  const bad = await t.sh(w2, 'helm install falco falcosecurity/falco -n falco --create-namespace --set driver.kind=ebpf');
  t.ok(bad.code !== 0, 'driver.kind=ebpf is rejected by chart 9');
  t.match(bad.out, /Error: .*falco/i, 'Helm error output');
});

test('platform-v2 trivy: version, current vs EOL images', async (t) => {
  const w = t.world();
  t.match((await t.sh(w, 'trivy --version')).out, new RegExp('^Version: ' + V().trivy.replace(/\./g, '\\.')), 'trivy --version');
  const eol = (await t.sh(w, 'trivy image nginx:1.21 2>&1')).out;
  t.match(eol, /HIGH: [1-9]/, 'nginx:1.21 has HIGH findings');
  const cur = (await t.sh(w, 'trivy image -q --severity HIGH,CRITICAL --exit-code 1 nginx:1.30-alpine; echo rc=$?')).out;
  t.match(cur, /rc=\d/, 'nginx:1.30-alpine scan completes');
  for (const img of ['nginx:1.29', 'nginx:1.31-alpine', 'busybox:1.38', 'alpine:3.25', 'nginx/nginx-unprivileged:1.30-alpine', 'stefanprodan/podinfo:6.15.0', 'curlimages/curl:8.23.0']) {
    const out = (await t.sh(w, 'trivy image -q ' + img + ' 2>&1')).out;
    t.ok(!/unable to find the specified image|FATAL/.test(out), img + ' resolves');
  }
});

test('platform-v2 cosign: version output at KS.versions.cosign', async (t) => {
  const w = t.world();
  const out = (await t.sh(w, 'cosign version')).out;
  t.match(out, new RegExp('GitVersion:\\s+' + V().cosign.replace(/\./g, '\\.')), 'GitVersion');
  t.match(out, /GitCommit:\s+[0-9a-f]{40}/, 'GitCommit is a full sha');
});
