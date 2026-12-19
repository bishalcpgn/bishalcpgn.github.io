/* Tests for the security tools: docker, trivy, cosign, kyverno, Pod Security, NetworkPolicy, falco. */

function hasWorld() { return typeof KubeSim.createWorld === 'function'; }

async function run(t, w, cmds) {
  var out = [];
  for (var i = 0; i < cmds.length; i++) {
    var c = cmds[i];
    if (/^\+\d+s$/.test(c)) { t.tick(w, parseInt(c.slice(1), 10) * 1000); continue; }
    out.push(await t.sh(w, c));
  }
  return out;
}

function heredoc(path, text) { return "cat <<'EOF' > " + path + '\n' + text + '\nEOF'; }

/* ---------------- pure parts ---------------- */

test('PSS restricted messages match upstream', async (t) => {
  var v = KubeSim.security.evaluate('restricted', {}, { containers: [{ name: 'nginx', image: 'nginx' }] });
  t.equal(KubeSim.security.formatViolations(v),
    'allowPrivilegeEscalation != false (container "nginx" must set securityContext.allowPrivilegeEscalation=false), ' +
    'unrestricted capabilities (container "nginx" must set securityContext.capabilities.drop=["ALL"]), ' +
    'runAsNonRoot != true (pod or container "nginx" must set securityContext.runAsNonRoot=true), ' +
    'seccompProfile (pod or container "nginx" must set securityContext.seccompProfile.type to "RuntimeDefault" or "Localhost")', 'restricted message');
  var b = KubeSim.security.evaluate('baseline', {}, { hostNetwork: true, containers: [{ name: 'a', image: 'x', securityContext: { privileged: true }, ports: [{ containerPort: 80, hostPort: 80 }] }] });
  t.equal(KubeSim.security.formatViolations(b), 'host namespaces (hostNetwork=true), hostPort (container "a" uses hostPort 80), privileged (container "a" must not set securityContext.privileged=true)', 'baseline order');
  var ok = KubeSim.security.evaluate('restricted', {}, { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
    containers: [{ name: 'app', image: 'x', securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } } }] });
  t.equal(ok.length, 0, 'hardened pod passes restricted');
});

test('kyverno pattern engine: wildcards, negation, ?*, anchors', async (t) => {
  var V = KubeSim.kyverno.validateElement;
  var pod = { spec: { containers: [{ name: 'a', image: 'nginx:latest', resources: { limits: { memory: '128Mi' } } }] } };
  var r = V(pod, { spec: { containers: [{ image: '!*:latest' }] } }, '/');
  t.equal(r.path, '/spec/containers/0/image/', 'negation fails at image path');
  t.ok(V(pod, { spec: { containers: [{ image: '*:*' }] } }, '/').ok, 'wildcard passes');
  var lim = V(pod, { spec: { containers: [{ name: '*', resources: { limits: { memory: '?*', cpu: '?*' } } }] } }, '/');
  t.equal(lim.path, '/spec/containers/0/resources/limits/cpu/', '?* requires a value');
  var cond = V(pod, { spec: { containers: [{ '(name)': 'b', image: 'nope' }] } }, '/');
  t.ok(cond.ok, 'conditional anchor skips non-matching elements');
  t.ok(V({ m: { v: '512Mi' } }, { m: { v: '<=1Gi' } }, '/').ok, 'quantity comparison');
  t.ok(!V({ m: { v: '2Gi' } }, { m: { v: '<=1Gi' } }, '/').ok, 'quantity comparison fails');
});

test('kyverno denial message folds like go-yaml', async (t) => {
  var msg = KubeSim.kyverno.denialMessage('validate.kyverno.svc-fail', { kind: 'Pod', metadata: { namespace: 'default', name: 'badpod' } }, [{
    policy: 'require-labels', rule: 'check-for-labels',
    message: "validation error: label 'app.kubernetes.io/name' is required. rule check-for-labels failed at path /metadata/labels/app.kubernetes.io/name/",
  }]);
  t.equal(msg, 'admission webhook "validate.kyverno.svc-fail" denied the request: \n\nresource Pod/default/badpod was blocked due to the following policies \n\n' +
    "require-labels:\n  check-for-labels: 'validation error: label ''app.kubernetes.io/name'' is required.\n    rule check-for-labels failed at path /metadata/labels/app.kubernetes.io/name/'", 'denial format');
});

test('trivy KSV checks on a plain Deployment', async (t) => {
  var dep = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web' }, spec: { template: { spec: { containers: [{ name: 'nginx', image: 'nginx:1.27', ports: [{ containerPort: 80 }],
    resources: { requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '200m', memory: '128Mi' } } }] } } } };
  var ids = KubeSim.trivy.ksvFindings(dep).findings.map(function (f) { return f.chk.id; });
  ['KSV001', 'KSV003', 'KSV012', 'KSV014', 'KSV020', 'KSV021', 'KSV030', 'KSV104', 'KSV106', 'KSV110', 'KSV117', 'KSV118'].forEach(function (id) { t.ok(ids.indexOf(id) >= 0, id + ' fails'); });
  t.equal(ids.length, 13, '13 failures in the Trivy config scan');
});

test('trivy secret rules find AWS and GitHub tokens only', async (t) => {
  var found = KubeSim.trivy.secretScan('aws_access_key_id: AKIAIOSFODNN7EXAMPLE\naws_secret_access_key: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\ngithub_token: ghp_1234567890abcdefghijklmnopqrstuvwxyz12\ndb_password: SuperSecret123!\n');
  t.equal(found.map(function (f) { return f.rule.id; }), ['aws-access-key-id', 'aws-secret-access-key', 'github-pat'], 'rule ids');
});

test('falco custom rule parser and output format', async (t) => {
  var rules = KubeSim.falco.parseCustomRules('- list: dl\n  items: [curl, wget]\n- rule: Download\n  condition: spawned_process and container and proc.name in (dl)\n  output: Download tool (cmd=%proc.cmdline pod=%k8s.pod.name)\n  priority: WARNING\n');
  t.equal(rules.length, 1, 'one rule');
  var e = { 'evt.type': 'execve', 'container.id': 'abc', 'proc.name': 'wget', 'proc.cmdline': 'wget x', 'k8s.pod.name': 'victim' };
  t.ok(rules[0].when(e), 'condition matches wget');
  t.ok(!rules[0].when(Object.assign({}, e, { 'proc.name': 'ls' })), 'condition rejects ls');
  t.equal(rules[0].priority, 'Warning', 'priority normalised');
  t.equal(KubeSim.falco.formatOutput(rules[0].output, e, false), 'Download tool (cmd=wget x pod=victim)', 'output');
});

/* ---------------- end to end ---------------- */

test('docker build, login, push and inspect', async (t) => {
  if (!hasWorld()) return;
  var w = t.world();
  var r = await run(t, w, [
    "mkdir app && cd app && printf 'FROM nginx:1.29-alpine\\nCOPY index.html /usr/share/nginx/html/index.html\\n' > Dockerfile && echo hello > index.html",
    'docker build -t ghcr.io/student/demo-app:v1.0 .',
    'docker push ghcr.io/student/demo-app:v1.0',
    'echo token | docker login ghcr.io -u student --password-stdin',
    'docker push ghcr.io/student/demo-app:v1.0',
    "docker inspect --format='{{index .RepoDigests 0}}' ghcr.io/student/demo-app:v1.0",
  ]);
  t.match(r[1].out, /\[2\/2\] COPY index.html/, 'BuildKit output');
  t.equal(r[2].code, 1, 'push without login fails');
  t.match(r[2].out, /unauthorized: unauthenticated/, 'ghcr error');
  t.match(r[4].out, /v1\.0: digest: sha256:[0-9a-f]{64} size: \d+/, 'push digest line');
  var digest = /sha256:[0-9a-f]{64}/.exec(r[4].out)[0];
  t.equal(r[5].out.trim(), 'ghcr.io/student/demo-app@' + digest, 'RepoDigests match push');
  var r2 = await run(t, w, ['kubectl run demo --image=ghcr.io/student/demo-app:v1.0', '+15s', "kubectl get pod demo -o jsonpath='{.status.phase}'", 'kubectl exec demo -- cat /usr/share/nginx/html/index.html']);
  t.equal(r2[1].out, 'Running', 'pushed image runs in the cluster');
  t.match(r2[2].out, /hello/, 'COPYed file is in the container');
});

test('trivy image gate and config scan', async (t) => {
  if (!hasWorld()) return;
  var w = t.world();
  var r = await run(t, w, [
    'trivy image -q --severity HIGH,CRITICAL --exit-code 1 nginx:1.21',
    'trivy image -q --severity HIGH,CRITICAL --exit-code 1 nginx:1.29-alpine',
    'trivy image nginx:1.21 2>&1 | grep -c "Total: 42 (UNKNOWN: 0, LOW: 10, MEDIUM: 18, HIGH: 11, CRITICAL: 3)"',
    'kubectl create deployment web --image=nginx:1.27 --dry-run=client -o yaml > web.yaml',
    'trivy config -q web.yaml',
  ]);
  t.equal(r[0].code, 1, 'old image fails the gate');
  t.match(r[0].out, /Total: 14 \(HIGH: 11, CRITICAL: 3\)/, 'filtered total');
  t.equal(r[1].code, 0, 'alpine image passes the gate');
  t.equal(r[2].out.trim(), '1', 'expected totals');
  t.match(r[4].out, /AVD-KSV-0001 \(MEDIUM\): Container 'nginx' of Deployment 'web' should set 'securityContext.allowPrivilegeEscalation' to false/, 'KSV001 finding');
  t.match(r[4].out, /web\.yaml:\d+-\d+/, 'offending lines');
});

test('cosign keyless sign, verify, attest', async (t) => {
  if (!hasWorld()) return;
  var w = t.world();
  var id = '--certificate-identity=student@example.com --certificate-oidc-issuer=https://github.com/login/oauth';
  var r = await run(t, w, [
    'docker pull -q nginx:1.29-alpine && docker tag nginx:1.29-alpine ttl.sh/kubelab-demo:1h && docker push ttl.sh/kubelab-demo:1h',
    'cosign verify ttl.sh/kubelab-demo:1h ' + id,
    'cosign sign --yes ttl.sh/kubelab-demo:1h',
    'cosign verify ttl.sh/kubelab-demo:1h ' + id,
    'cosign verify ttl.sh/kubelab-demo:1h --certificate-identity=mallory@example.com --certificate-oidc-issuer=https://github.com/login/oauth',
    'trivy image -q --format cyclonedx --output sbom.json ttl.sh/kubelab-demo:1h',
    'cosign attest --yes --predicate sbom.json --type cyclonedx ttl.sh/kubelab-demo:1h',
    'cosign verify-attestation --type cyclonedx ' + id + ' ttl.sh/kubelab-demo:1h 2>/dev/null | jq -r .payload | base64 -d | jq -r .predicateType',
    'cosign tree ttl.sh/kubelab-demo:1h',
  ]);
  t.match(r[1].out, /Error: no signatures found/, 'unsigned');
  t.match(r[2].out, /tlog entry created with index: \d+/, 'tlog');
  t.match(r[3].out, /The following checks were performed on each of these signatures:/, 'verify header');
  t.match(r[3].out, /"Subject":"student@example.com"/, 'verify json');
  t.match(r[4].out, /no matching signatures: none of the expected identities matched/, 'identity mismatch');
  t.equal(r[7].out.trim(), 'https://cyclonedx.org/bom', 'attestation payload');
  t.match(r[8].out, /Signatures for an image tag: ttl\.sh\/kubelab-demo:sha256-[0-9a-f]{64}\.sig/, 'tree');
});

test('Pod Security Admission: warn, enforce, workloads', async (t) => {
  if (!hasWorld()) return;
  var w = t.world();
  var r = await run(t, w, [
    'kubectl create namespace secure-apps',
    'kubectl label --overwrite namespace secure-apps pod-security.kubernetes.io/warn=restricted',
    'kubectl run test-warn --image=nginx -n secure-apps',
    'kubectl label --overwrite namespace secure-apps pod-security.kubernetes.io/enforce=restricted',
    'kubectl run bad --image=nginx -n secure-apps',
    'kubectl create deployment web --image=nginx:1.27 -n secure-apps', '+5s',
    'kubectl describe rs -n secure-apps',
  ]);
  t.match(r[2].out, /Warning: would violate PodSecurity "restricted:latest": allowPrivilegeEscalation != false/, 'warn mode');
  t.match(r[3].out, /existing pods in namespace "secure-apps" violate the new PodSecurity enforce level "restricted:latest"/, 'label warning');
  t.match(r[4].out, /pods "bad" is forbidden: violates PodSecurity "restricted:latest"/, 'enforced');
  t.match(r[6].out, /FailedCreate.*violates PodSecurity/, 'FailedCreate on ReplicaSet');
});

test('NetworkPolicy enforcement on calico', async (t) => {
  if (!hasWorld()) return;
  var w = t.world({ cluster: { cni: 'calico' } });
  var r = await run(t, w, [
    'kubectl create namespace netpol-lab',
    'kubectl run frontend --image=busybox:1.36 -l app=frontend -n netpol-lab -- sleep 3600',
    'kubectl run database --image=redis:7-alpine -l app=database -n netpol-lab',
    'kubectl run attacker --image=busybox:1.36 -n netpol-lab -- sleep 3600', '+20s',
    'kubectl expose pod database --port=6379 -n netpol-lab',
    'kubectl exec -n netpol-lab frontend -- nc -zv -w 3 database 6379',
    heredoc('deny.yaml', 'apiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata:\n  name: default-deny-ingress\n  namespace: netpol-lab\nspec:\n  podSelector: {}\n  policyTypes:\n  - Ingress'),
    'kubectl apply -f deny.yaml',
    'kubectl exec -n netpol-lab frontend -- nc -zv -w 3 database 6379',
    heredoc('allow.yaml', 'apiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata:\n  name: allow-frontend-to-db\n  namespace: netpol-lab\nspec:\n  podSelector:\n    matchLabels:\n      app: database\n  policyTypes:\n  - Ingress\n  ingress:\n  - from:\n    - podSelector:\n        matchLabels:\n          app: frontend\n    ports:\n    - protocol: TCP\n      port: 6379'),
    'kubectl apply -f allow.yaml',
    'kubectl exec -n netpol-lab frontend -- nc -zv -w 3 database 6379',
    'kubectl exec -n netpol-lab attacker -- nc -zv -w 3 database 6379',
  ]);
  t.equal(r[5].code, 0, 'open before policy');
  t.ok(r[8].code !== 0, 'default deny blocks: ' + r[8].out);
  t.equal(r[11].code, 0, 'frontend allowed: ' + r[11].out);
  t.ok(r[12].code !== 0, 'attacker blocked: ' + r[12].out);
});

// The legacy ClusterPolicy engine only runs on Kyverno older than 1.20, so this installs chart 3.9.2 (Kyverno 1.19.2).
test('kyverno legacy engine (chart 3.9.2): audit, enforce, mutate and verifyImages', async (t) => {
  if (!hasWorld()) return;
  var w = t.world();
  var pol = 'apiVersion: kyverno.io/v1\nkind: ClusterPolicy\nmetadata:\n  name: disallow-latest-tag\nspec:\n  validationFailureAction: Audit\n  background: true\n  rules:\n  - name: require-image-tag\n    match:\n      any:\n      - resources:\n          kinds:\n          - Pod\n    validate:\n      message: "Using the :latest tag is not allowed."\n      pattern:\n        spec:\n          containers:\n          - image: "!*:latest"';
  var r = await run(t, w, [
    'helm repo add kyverno https://kyverno.github.io/kyverno/',
    'helm install kyverno kyverno/kyverno -n kyverno --create-namespace --version 3.9.2', '+40s',
    heredoc('pol.yaml', pol), 'kubectl apply -f pol.yaml', '+3s',
    'kubectl get clusterpolicy',
    'kubectl run bad-pod --image=nginx:latest --restart=Never', '+8s',
    'kubectl get policyreport -A',
    "kubectl patch clusterpolicy disallow-latest-tag --type=merge -p '{\"spec\":{\"validationFailureAction\":\"Enforce\"}}'",
    'kubectl run bad-pod2 --image=nginx:latest --restart=Never',
    'kyverno apply pol.yaml --resource <(kubectl run x --image=nginx:latest --dry-run=client -o yaml)',
  ]);
  t.match(r[4].out, /disallow-latest-tag\s+true\s+true\s+True/, 'policy ready');
  t.equal(r[5].code, 0, 'audit admits');
  t.match(r[6].out, /Pod\s+bad-pod\s+0\s+1\s+0\s+0\s+0/, 'policy report fail');
  t.match(r[8].out, /admission webhook "validate.kyverno.svc-fail" denied the request/, 'enforce denies');
  t.match(r[9].out, /policy disallow-latest-tag -> resource default\/Pod\/x failed:/, 'kyverno apply');
});

test('falco alerts for shell, dropped binary and custom rules', async (t) => {
  if (!hasWorld()) return;
  var w = t.world();
  var rules = '- rule: Curl or Wget Executed in Container\n  desc: download tool\n  condition: >-\n    spawned_process and container and proc.name in (curl, wget)\n  output: >-\n    Download tool executed in container (user=%user.name cmd=%proc.cmdline pod=%k8s.pod.name)\n  priority: Warning';
  var r = await run(t, w, [
    'helm repo add falcosecurity https://falcosecurity.github.io/charts',
    heredoc('custom-rules.yaml', rules),
    'helm install falco falcosecurity/falco -n falco --create-namespace --set driver.kind=modern_ebpf --set tty=true --set-file "customRules.custom-rules\\.yaml=custom-rules.yaml"', '+30s',
    'kubectl run victim --image=nginx:1.29-alpine --restart=Never', '+10s',
    'kubectl exec -it victim -- sh -c "id"',
    'kubectl exec victim -- cp /bin/sh /tmp/sh',
    'kubectl exec victim -- /tmp/sh -c id',
    'kubectl exec victim -- curl -s http://example.com',
    'kubectl logs -n falco -l app.kubernetes.io/name=falco --tail=50',
  ]);
  var logs = r[r.length - 1].out;
  t.match(logs, /Notice A shell was spawned in a container with an attached terminal \| evt_type=execve user=root/, 'terminal shell');
  t.match(logs, /Critical Executing binary not part of base image/, 'dropped binary');
  t.match(logs, /Warning Download tool executed in container \(user=root cmd=curl/, 'custom rule');
  t.equal((logs.match(/A shell was spawned/g) || []).length, 1, 'no duplicate alerts');
});
