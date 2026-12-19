/* Platform tools: minikube, helm, gateway, observability, gitops.  gjs dev/gjs/run.js tests platform */

const gw = `apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: demo-gateway
spec:
  gatewayClassName: traefik
  listeners:
  - name: http
    protocol: HTTP
    port: 8000
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: app1-route
spec:
  parentRefs:
  - name: demo-gateway
    sectionName: http
  hostnames:
  - demo.local
  rules:
  - matches:
    - path:
        type: PathPrefix
        value: /app1
    backendRefs:
    - name: app1
      port: 5678
`;

function file(name, text) { return "cat <<'EOF' > " + name + '\n' + text + 'EOF'; }

test('Go templates: Helm scaffold idioms and errors', async (t) => {
  const R = (src, data, partials) => KubeSim.gotemplate.render(src, data || {}, { partials: partials || {} });
  t.equal(R('{{ .Values.x | default "d" | quote }}', { Values: {} }), '"d"', 'default + quote');
  t.equal(R('{{- if .Values.on }}yes{{ else }}no{{ end -}}', { Values: { on: false } }), 'no', 'if/else with trim');
  t.equal(R('{{ range $i, $v := .Values.l }}{{ $i }}={{ $v }};{{ end }}', { Values: { l: ['a', 'b'] } }), '0=a;1=b;', 'range with index');
  t.equal(R('{{ with .Values.m }}{{ toYaml . | nindent 2 }}{{ end }}', { Values: { m: { b: 1, a: 'x' } } }), '\n  a: x\n  b: 1', 'toYaml sorts keys, nindent');
  t.equal(R('{{ printf "%s-%s" "rel" "chart" | trunc 5 | trimSuffix "-" }}', {}), 'rel-c', 'printf | trunc | trimSuffix');
  t.equal(R('{{ include "n" . }}', { Values: { a: 7 } }, { 'templates/_h.tpl': '{{- define "n" -}}v{{ .Values.a }}{{- end -}}' }), 'v7', 'define/include');
  t.equal(R('[{{ .Values.missing }}]', { Values: {} }), '[]', 'missing value renders empty');
  let err = '';
  try { R('{{ .Values.foo.bar }}', { Values: {} }); } catch (e) { err = e.message; }
  t.match(err, /nil pointer evaluating interface \{\}\.bar/, 'nil pointer error');
  try { R('{{ nosuchfn 1 }}', {}); } catch (e) { err = e.message; }
  t.match(err, /function "nosuchfn" not defined/, 'unknown function');
  t.ok(KubeSim.gotemplate.semverSatisfies('>=1.19-0', 'v1.36.1'), 'semverCompare');
});

test('helm --set parsing and values coalescing', async (t) => {
  const v = KubeSim.helm.parseSet('a.b=c,d[1]=x,e={1,2},f=true,g=null,h=010,i\\.j=k', {}, 'set');
  t.equal(v, { a: { b: 'c' }, d: [null, 'x'], e: [1, 2], f: true, g: null, h: '010', 'i.j': 'k' }, 'strvals');
  t.equal(KubeSim.helm.parseSet('n=5', {}, 'string'), { n: '5' }, '--set-string');
  t.equal(KubeSim.helm.coalesce({ a: { b: 1, c: 2 }, d: 1 }, { a: { c: null }, d: 3 }), { a: { b: 1 }, d: 3 }, 'null deletes defaults');
});

test('PromQL subset: selectors, rate, aggregation, comparison', async (t) => {
  const db = new KubeSim.promql.Tsdb();
  for (let s = 0; s <= 120; s += 15) {
    db.add({ __name__: 'http_requests_total', job: 'a', pod: 'p1' }, 1000 + s, s * 2);
    db.add({ __name__: 'http_requests_total', job: 'a', pod: 'p2' }, 1000 + s, s * 4);
    db.add({ __name__: 'up', job: 'a' }, 1000 + s, 1);
    db.add({ __name__: 'up', job: 'b' }, 1000 + s, 0);
  }
  const q = (expr) => KubeSim.promql.eval(db, expr, 1120);
  const r = q('sum(rate(http_requests_total[1m])) by (job)');
  t.equal(r.v.length, 1, 'one group');
  t.ok(Math.abs(r.v[0].v - 6) < 0.01, 'rate summed: ' + r.v[0].v);
  t.equal(q('up == 1').v.map((s) => s.labels.job), ['a'], 'comparison filter keeps series');
  t.equal(q('count(up) by (job)').v.length, 2, 'count by');
  t.equal(q('absent(nope{job="x"})').v[0].labels, { job: 'x' }, 'absent');
  t.equal(q('2 * 3').v, 6, 'scalar arithmetic');
  let err = '';
  try { KubeSim.promql.parse('sum(rate(x[5m])'); } catch (e) { err = e.message; }
  t.match(err, /parse error/, 'parse error');
});

test('minikube: status, stop, delete and start with new options', async (t) => {
  const w = t.world();
  t.match((await t.sh(w, 'minikube status')).out, /host: Running\nkubelet: Running\napiserver: Running\nkubeconfig: Configured/, 'status running');
  t.equal((await t.sh(w, 'minikube ip')).out, '192.168.49.2', 'ip');
  await t.sh(w, 'minikube stop');
  const st = await t.sh(w, 'minikube status');
  t.equal(st.code, 7, 'stopped status exit code');
  t.match((await t.sh(w, 'kubectl get pods')).out, /192\.168\.49\.2:8443 was refused/, 'kubectl after stop');
  await t.sh(w, 'minikube delete');
  t.match((await t.sh(w, 'kubectl get pods')).out, /localhost:8080 was refused/, 'kubectl after delete');
  t.equal((await t.sh(w, 'minikube status')).code, 85, 'no profile');
  const start = await t.sh(w, 'minikube start --nodes=2 --cni=calico --cpus=4 --memory=4096');
  t.match(start.out, /Creating docker container \(CPUs=4, Memory=4096MB\)/, 'start output');
  t.match(start.out, /Configuring Calico/, 'calico');
  t.match(start.out, /Done! kubectl is now configured to use "minikube" cluster/, 'done');
  t.equal(w.cluster.options.cni, 'calico', 'cluster cni');
  t.match((await t.sh(w, 'kubectl get nodes')).out, /minikube-m02\s+Ready/, 'second node');
  const sys = (await t.sh(w, 'kubectl get pods -n kube-system')).out;
  t.equal((sys.match(/^calico-node-[a-z0-9]{5}\s+1\/1\s+Running/mg) || []).length, 2, 'calico-node on both nodes');
  t.match(sys, /^calico-kube-controllers-[a-z0-9]+-[a-z0-9]{5}\s+1\/1\s+Running/m, 'calico-kube-controllers');
  t.match((await t.sh(w, 'minikube start --memory=8192')).out, /You cannot change the memory size for an existing minikube cluster/, 'existing profile warning');
});

test('minikube: start --cni=calico on a running cluster applies Calico', async (t) => {
  const w = t.world();
  t.match((await t.sh(w, 'minikube start --cni=calico')).out, /Configuring Calico/, 'configures calico');
  t.tick(w, 30000);
  const sys = (await t.sh(w, 'kubectl get pods -n kube-system')).out;
  t.match(sys, /^calico-node-[a-z0-9]{5}\s+1\/1\s+Running/m, 'calico-node running');
  t.match(sys, /^calico-kube-controllers-[a-z0-9]+-[a-z0-9]{5}\s+1\/1\s+Running/m, 'calico-kube-controllers running');
});

test('minikube: addons, ssh node shell, service --url', async (t) => {
  const w = t.world();
  t.match((await t.sh(w, 'minikube addons list')).out, /│ metrics-server\s+│ minikube │ disabled\s+│ Kubernetes/, 'addons table');
  t.match((await t.sh(w, 'minikube addons enable metrics-server')).out, /The 'metrics-server' addon is enabled/, 'enable');
  t.ok(w.cluster.find('Deployment', 'kube-system', 'metrics-server'), 'metrics-server deployment');
  t.tick(w, 40000);
  t.ok(w.cluster.metrics.available() || (t.tick(w, 9000), w.cluster.metrics.available()), 'metrics API available');
  t.match((await t.sh(w, 'minikube ssh -- sudo ls /etc/kubernetes/manifests')).out, /kube-apiserver\.yaml/, 'static pod manifests');
  t.match((await t.sh(w, 'minikube ssh -- sudo cat /etc/kubernetes/manifests/etcd.yaml')).out, /--data-dir=\/var\/lib\/minikube\/etcd/, 'etcd manifest');
  t.match((await t.sh(w, 'minikube ssh -- sudo crictl ps')).out, /CONTAINER\s+IMAGE\s+CREATED\s+STATE\s+NAME/, 'crictl ps');
  t.match((await t.sh(w, 'minikube ssh -- systemctl status kubelet')).out, /Active: active \(running\)/, 'kubelet status');
  await t.sh(w, 'kubectl create deployment web --image=nginx:1.27');
  await t.sh(w, 'kubectl expose deployment web --type=NodePort --port=80');
  t.tick(w, 8000);
  const url = (await t.sh(w, 'minikube service web --url')).out;
  t.match(url, /^http:\/\/192\.168\.49\.2:3\d{4}$/, 'service url');
  t.match((await t.sh(w, 'curl -s ' + url)).out, /Welcome to nginx!/, 'nodeport reachable');
});

test('helm: repo, install, upgrade, rollback, release secrets, errors', async (t) => {
  const w = t.world();
  t.equal((await t.sh(w, 'helm install x traefik/traefik')).out, 'Error: INSTALLATION FAILED: repo traefik not found', 'repo not found');
  t.equal((await t.sh(w, 'helm repo add traefik https://traefik.github.io/charts')).out, '"traefik" has been added to your repositories', 'repo add');
  const inst = await t.sh(w, 'helm install my-proxy traefik/traefik --version 34.4.0');
  t.match(inst.out, /^NAME: my-proxy\nLAST DEPLOYED: \w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d 2026\nNAMESPACE: default\nSTATUS: deployed\nREVISION: 1\nTEST SUITE: None\nNOTES:/, 'install summary');
  t.equal((await t.sh(w, 'helm install my-proxy traefik/traefik')).out, 'Error: INSTALLATION FAILED: cannot re-use a name that is still in use', 'name in use');
  t.match((await t.sh(w, 'helm list')).out, /my-proxy\s*\tdefault\s*\t1\s*\t.*\tdeployed\s*\ttraefik-34\.4\.0\s*\tv3\.3\.4/, 'helm list');
  await t.sh(w, 'helm upgrade my-proxy traefik/traefik --version 34.4.0 --set deployment.replicas=2');
  t.equal(w.cluster.find('Deployment', 'default', 'my-proxy-traefik').spec.replicas, 2, '--set took effect');
  t.match((await t.sh(w, 'helm get values my-proxy')).out, /USER-SUPPLIED VALUES:\ndeployment:\n  replicas: 2/, 'get values');
  t.equal((await t.sh(w, 'helm rollback my-proxy 1')).out, 'Rollback was a success! Happy Helming!', 'rollback');
  t.equal(w.cluster.find('Deployment', 'default', 'my-proxy-traefik').spec.replicas, 1, 'rolled back');
  t.match((await t.sh(w, 'helm history my-proxy')).out, /3\s*\t.*\tdeployed\s*\ttraefik-34\.4\.0\s*\tv3\.3\.4\s*\tRollback to 1/, 'history');
  const secrets = w.cluster.all('Secret', 'default').filter((s) => s.type === 'helm.sh/release.v1').map((s) => s.metadata.name).sort();
  t.equal(secrets, ['sh.helm.release.v1.my-proxy.v1', 'sh.helm.release.v1.my-proxy.v2', 'sh.helm.release.v1.my-proxy.v3'], 'release secrets');
  t.equal((await t.sh(w, 'helm install x traefik/traefik -n nope')).out, 'Error: INSTALLATION FAILED: create: failed to create: namespaces "nope" not found', 'namespace missing');
  t.equal((await t.sh(w, 'helm uninstall my-proxy')).out, 'release "my-proxy" uninstalled', 'uninstall');
  t.ok(!w.cluster.find('Deployment', 'default', 'my-proxy-traefik'), 'objects removed');
});

test('helm: create, lint, template, install a local chart from edited values', async (t) => {
  const w = t.world();
  await t.sh(w, 'helm create my-app');
  t.ok(w.fs.read('/home/student/my-app/templates/httproute.yaml'), 'scaffold has httproute.yaml');
  t.match((await t.sh(w, 'helm lint my-app')).out, /1 chart\(s\) linted, 0 chart\(s\) failed/, 'lint');
  const tpl = (await t.sh(w, 'helm template my-release my-app')).out;
  t.match(tpl, /# Source: my-app\/templates\/deployment\.yaml\napiVersion: apps\/v1\nkind: Deployment\nmetadata:\n  name: my-release-my-app/, 'template output');
  t.match(tpl, /image: "nginx:1\.16\.0"/, 'appVersion default tag');
  await t.sh(w, "sed -i 's/replicaCount: 1/replicaCount: 2/; s/tag: \"\"/tag: \"1.27\"/' my-app/values.yaml");
  await t.sh(w, 'helm install my-release my-app');
  const d = w.cluster.find('Deployment', 'default', 'my-release-my-app');
  t.equal(d.spec.replicas, 2, 'replicas from edited values');
  t.equal(d.spec.template.spec.containers[0].image, 'nginx:1.27', 'image tag from edited values');
  t.match((await t.sh(w, 'helm package my-app')).out, /Successfully packaged chart and saved it to: \/home\/student\/my-app-0\.1\.0\.tgz/, 'package');
});

test('gateway: CRDs, Traefik GatewayClass, statuses and routing', async (t) => {
  const w = t.world();
  await t.sh(w, 'kubectl apply -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.6.1/standard-install.yaml');
  t.ok(w.cluster.find('CustomResourceDefinition', null, 'httproutes.gateway.networking.k8s.io'), 'CRDs installed');
  await t.sh(w, 'helm repo add traefik https://traefik.github.io/charts');
  await t.sh(w, 'helm install traefik traefik/traefik --namespace traefik --create-namespace --set providers.kubernetesGateway.enabled=true --version 34.4.0');
  t.tick(w, 12000);
  t.match((await t.sh(w, 'kubectl get gatewayclass')).out, /traefik\s+traefik\.io\/gateway-controller\s+True/, 'GatewayClass accepted');
  await t.sh(w, 'kubectl create deployment app1 --image=hashicorp/http-echo:1.0 -- /http-echo -text="Hello from APP 1"');
  await t.sh(w, 'kubectl expose deployment app1 --port=5678 --target-port=5678');
  await t.sh(w, file('demo-gateway.yaml', gw));
  await t.sh(w, 'kubectl apply -f demo-gateway.yaml');
  t.tick(w, 10000);
  t.match((await t.sh(w, 'kubectl get gateway demo-gateway')).out, /demo-gateway\s+traefik\s+True/, 'Gateway programmed');
  const route = w.cluster.find('httproutes.gateway.networking.k8s.io', 'default', 'app1-route');
  t.equal(route.status.parents[0].conditions.map((c) => c.type + '=' + c.status), ['Accepted=True', 'ResolvedRefs=True'], 'route conditions');
  await t.sh(w, 'kubectl port-forward -n traefik svc/traefik 8080:80 &');
  t.tick(w, 1000);
  t.equal((await t.sh(w, 'curl -s -H "Host: demo.local" http://localhost:8080/app1')).out.split('\n').pop(), 'Hello from APP 1', 'routed by host and path');
  t.equal((await t.sh(w, 'curl -s http://localhost:8080/app1')).out, '404 page not found', 'no host match');
  t.equal((await t.sh(w, 'curl -s -H "Host: demo.local" http://localhost:8080/app10')).out, '404 page not found', 'path prefix is segment aware');
});

test('observability: kube-prometheus-stack targets, PromQL API, Grafana, Watchdog', async (t) => {
  const w = t.world();
  await t.sh(w, 'helm repo add prometheus-community https://prometheus-community.github.io/helm-charts');
  await t.sh(w, 'kubectl create namespace monitoring');
  const inst = await t.sh(w, 'helm install kps prometheus-community/kube-prometheus-stack --namespace monitoring --version 65.8.1');
  t.match(inst.out, /STATUS: deployed/, 'installed');
  t.tick(w, 40000);
  t.ok(w.cluster.find('StatefulSet', 'monitoring', 'prometheus-kps-kube-prometheus-stack-prometheus'), 'operator created Prometheus StatefulSet');
  t.equal((await t.sh(w, 'kubectl get secret -n monitoring kps-grafana -o jsonpath="{.data.admin-password}" | base64 -d')).out, 'prom-operator', 'grafana password');
  await t.sh(w, 'kubectl port-forward -n monitoring svc/kps-kube-prometheus-stack-prometheus 9090:9090 &');
  await t.sh(w, 'kubectl port-forward -n monitoring svc/kps-grafana 3000:80 &');
  await t.sh(w, 'kubectl port-forward -n monitoring svc/kps-kube-prometheus-stack-alertmanager 9093:9093 &');
  t.tick(w, 35000);
  t.match((await t.sh(w, 'curl -s localhost:9090/-/ready')).out, /Prometheus Server is Ready\./, 'ready');
  const targets = (await t.sh(w, "curl -s localhost:9090/api/v1/targets | jq -r '.data.activeTargets[] | .labels.job + \" \" + .health' | sort -u")).out;
  t.match(targets, /kube-state-metrics up/, 'ksm target up');
  t.match(targets, /kube-scheduler down/, 'scheduler down on minikube');
  const q = (await t.sh(w, "curl -s 'localhost:9090/api/v1/query?query=sum(kube_deployment_spec_replicas)' | jq -r '.data.result[0].value[1]'")).out;
  t.ok(+q >= 4, 'PromQL over kube-state-metrics: ' + q);
  t.match((await t.sh(w, 'curl -s localhost:3000/api/health')).out, /"database": "ok"/, 'grafana health');
  t.match((await t.sh(w, "curl -s localhost:9093/api/v2/alerts | jq -r '.[].labels.alertname'")).out, /Watchdog/, 'Watchdog firing');
});

test('gitops: Argo CD install, guestbook sync, self-heal, git push, CLI', async (t) => {
  const w = t.world();
  await t.sh(w, 'kubectl create namespace argocd');
  await t.sh(w, 'kubectl apply -n argocd --server-side --force-conflicts -f https://raw.githubusercontent.com/argoproj/argo-cd/v3.4.5/manifests/install.yaml');
  t.tick(w, 20000);
  t.ok(w.cluster.find('Secret', 'argocd', 'argocd-initial-admin-secret'), 'initial admin secret');
  await t.sh(w, 'kubectl port-forward svc/argocd-server -n argocd 8080:443 &');
  t.tick(w, 1000);
  t.match((await t.sh(w, 'argocd login localhost:8080 --insecure --username admin --password "$(argocd admin initial-password -n argocd | head -1)"')).out, /'admin:login' logged in successfully\nContext 'localhost:8080' updated$/, 'login');
  await t.sh(w, 'argocd app create guestbook --repo https://github.com/argoproj/argocd-example-apps.git --path guestbook --dest-server https://kubernetes.default.svc --dest-namespace default --sync-policy automated --self-heal --auto-prune');
  t.tick(w, 15000);
  t.match((await t.sh(w, 'kubectl get application -n argocd')).out, /guestbook\s+Synced\s+Healthy/, 'synced and healthy');
  await t.sh(w, 'kubectl scale deployment guestbook-ui --replicas=0');
  t.tick(w, 2000);
  t.match((await t.sh(w, 'kubectl get application guestbook -n argocd')).out, /OutOfSync/, 'drift detected');
  t.tick(w, 8000);
  t.equal(w.cluster.find('Deployment', 'default', 'guestbook-ui').spec.replicas, 1, 'self-healed');
  await t.sh(w, 'argocd app create demo --repo https://github.com/student/gitops-demo.git --path . --dest-server https://kubernetes.default.svc --dest-namespace demo --sync-policy automated --sync-option CreateNamespace=true');
  t.tick(w, 3000);
  await t.sh(w, 'git clone https://github.com/student/gitops-demo.git');
  await t.sh(w, "sed -i 's/replicas: 2/replicas: 3/' gitops-demo/deployment.yaml");
  t.match((await t.sh(w, 'git -C gitops-demo diff')).out, /-  replicas: 2\n\+  replicas: 3/, 'git diff');
  t.match((await t.sh(w, 'git -C gitops-demo commit -am "Scale web to 3"')).out, /^\[main [0-9a-f]{7}\] Scale web to 3\n 1 file changed, 1 insertion\(\+\), 1 deletion\(-\)$/, 'commit');
  t.match((await t.sh(w, 'git -C gitops-demo push')).out, /main -> main/, 'push');
  t.tick(w, 12000);
  t.equal(w.cluster.find('Deployment', 'demo', 'web').spec.replicas, 3, 'Argo CD followed the push');
  t.match((await t.sh(w, 'argocd app history demo')).out, /SOURCE  https:\/\/github\.com\/student\/gitops-demo\.git\nID\s+DATE\s+REVISION\n0 .*\n1 /, 'history');
  t.match((await t.sh(w, 'git -C gitops-demo push')).out, /Everything up-to-date/, 'nothing to push');
  await t.sh(w, 'argocd app delete guestbook -y');
  t.tick(w, 5000);
  t.ok(!w.cluster.find('applications.argoproj.io', 'argocd', 'guestbook'), 'app deleted');
  t.ok(!w.cluster.find('Deployment', 'default', 'guestbook-ui'), 'cascade deleted resources');
});
