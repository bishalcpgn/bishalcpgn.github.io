/* Tests for the Kyverno 1.20 simulation: the CEL policy types (ValidatingPolicy, MutatingPolicy, ImageValidatingPolicy,
 * PolicyException), the PolicyReports they produce, and the version gating of the legacy ClusterPolicy engine.
 * Policy files are written with heredocs, so expressions here avoid "!" (bash history expansion would hit it). */

function kvHas() { return typeof KubeSim.createWorld === 'function'; }

async function kvRun(t, w, cmds) {
  var out = [];
  for (var i = 0; i < cmds.length; i++) {
    var c = cmds[i];
    if (/^\+\d+s$/.test(c)) { t.tick(w, parseInt(c.slice(1), 10) * 1000); out.push({ out: '', code: 0 }); continue; }
    out.push(await t.sh(w, c));
  }
  return out;
}
function kvFile(name, text) { return "cat <<'EOF' > " + name + '\n' + text + '\nEOF'; }

async function kvInstall(t, w, version, extraSet) {
  await kvRun(t, w, [
    'helm repo add kyverno https://kyverno.github.io/kyverno/',
    'helm install kyverno kyverno/kyverno -n kyverno --create-namespace' + (version ? ' --version ' + version : '') + (extraSet ? ' ' + extraSet : '') + ' --wait', '+30s',
  ]);
}

var KV_RULES_PODS = '  matchConstraints:\n    resourceRules:\n    - apiGroups: [""]\n      apiVersions: ["v1"]\n      operations: ["CREATE", "UPDATE"]\n      resources: ["pods"]\n';

function kvVpol(name, actions, extra) {
  return 'apiVersion: policies.kyverno.io/v1\nkind: ValidatingPolicy\nmetadata:\n  name: ' + name + '\nspec:\n  validationActions: ' + actions + '\n' + KV_RULES_PODS + (extra || '') +
    '  validations:\n  - expression: "object.spec.containers.all(c, c.image.endsWith(\':latest\') == false)"\n    message: "Using a mutable image tag e.g. \'latest\' is not allowed."\n';
}

var KV_LEGACY = 'apiVersion: kyverno.io/v1\nkind: ClusterPolicy\nmetadata:\n  name: legacy-latest\nspec:\n  validationFailureAction: Enforce\n  rules:\n  - name: no-latest\n    match:\n      any:\n      - resources:\n          kinds: ["Pod"]\n    validate:\n      message: "legacy says no :latest"\n      pattern:\n        spec:\n          containers:\n          - image: "!*:latest"\n';

test('kyverno 1.20: the CEL types are registered with their short names and columns', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w);
  var r = await kvRun(t, w, ['kubectl api-resources --api-group=policies.kyverno.io', 'kubectl get vpol', 'kubectl get crd validatingpolicies.policies.kyverno.io -o jsonpath=\'{.spec.versions[0].additionalPrinterColumns[*].name}\'', 'helm list -n kyverno', 'kubectl get deploy -n kyverno kyverno-admission-controller -o jsonpath=\'{.spec.template.spec.containers[0].image}\'']);
  ['vpol\\s+policies.kyverno.io/v1\\s+false\\s+ValidatingPolicy', 'nvpol\\s+policies.kyverno.io/v1\\s+true\\s+NamespacedValidatingPolicy', 'mpol\\s+policies.kyverno.io/v1\\s+false\\s+MutatingPolicy',
    'ivpol\\s+policies.kyverno.io/v1\\s+false\\s+ImageValidatingPolicy', 'gpol\\s+policies.kyverno.io/v1\\s+false\\s+GeneratingPolicy', 'dpol\\s+policies.kyverno.io/v1\\s+false\\s+DeletingPolicy',
    'policies.kyverno.io/v1\\s+true\\s+PolicyException'].forEach(function (re) { t.match(r[0].out, new RegExp(re), re); });
  t.match(r[1].out, /No resources found/, 'empty list');
  t.equal(r[2].out.trim(), 'AGE READY', 'AGE comes before READY');
  t.match(r[3].out, /kyverno\s+kyverno\s+1\s+.*deployed\s+kyverno-3\.10\.0\s+v1\.20\.0/, 'chart 3.10.0 is the default and installs v1.20.0');
  t.match(r[4].out, /kyverno:v1\.20\.0$/, 'image tag');
});

test('kyverno vpol: Audit admits and reports, Deny blocks, Warn warns', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w);
  var r = await kvRun(t, w, [
    kvFile('audit.yaml', kvVpol('no-latest', '[Audit]')), 'kubectl apply -f audit.yaml', '+3s', 'kubectl get vpol',
    'kubectl run old-web --image=nginx:latest', '+8s',
    'kubectl get policyreport -A', 'kubectl get polr -A -o jsonpath=\'{.items[0].results[0].message}|{.items[0].results[0].source}|{.items[0].results[0].result}|{.items[0].results[0].policy}\'',
    'kubectl run fine --image=nginx:1.30', '+8s', 'kubectl get polr -A',
    "sed -i 's/\\[Audit\\]/[Deny]/' audit.yaml", 'kubectl apply -f audit.yaml',
    'kubectl run new-web --image=nginx:latest', 'kubectl get pod new-web', 'kubectl get pod old-web',
    'kubectl create deployment d1 --image=nginx:latest',
    "sed -i 's/\\[Deny\\]/[Warn]/' audit.yaml", 'kubectl apply -f audit.yaml',
    'kubectl run warned --image=nginx:latest', 'kubectl get pod warned',
  ]);
  t.match(r[3].out, /NAME\s+AGE\s+READY\s*\nno-latest\s+\d+s\s+true/, 'vpol is Ready (AGE before READY)');
  t.equal(r[4].code, 0, 'Audit admits the Pod');
  t.match(r[6].out, /default\s+\S+\s+Pod\s+old-web\s+0\s+1\s+0\s+0\s+0/, 'report counts one fail');
  t.equal(r[7].out.trim(), 'Using a mutable image tag e.g. \'latest\' is not allowed.|KyvernoValidatingPolicy|fail|no-latest', 'report result');
  t.match(r[10].out, /old-web\s+0\s+1[\s\S]*fine\s+1\s+0|fine\s+1\s+0[\s\S]*old-web\s+0\s+1/, 'passing Pod reports a pass');
  t.match(r[13].out, /^Error from server: admission webhook "vpol\.validate\.kyverno\.svc-fail" denied the request: Policy no-latest failed: Using a mutable image tag e\.g\. 'latest' is not allowed\./, 'Deny message');
  t.ok(r[13].code !== 0 && r[14].code !== 0, 'denied Pod was not created');
  t.equal(r[15].code, 0, 'the Pod admitted earlier stays');
  t.match(r[16].out, /denied the request: Policy no-latest failed:/, 'autogen denies a Deployment through its Pod template');
  t.match(r[19].out, /Warning: Policy no-latest failed: Using a mutable image tag/, 'Warn prints a warning');
  t.equal(r[19].code, 0, 'Warn admits');
  t.equal(r[20].code, 0, 'warned Pod exists');
});

test('kyverno vpol: matchConditions, variables, messageExpression, errors and failurePolicy', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w);
  var pol = 'apiVersion: policies.kyverno.io/v1\nkind: ValidatingPolicy\nmetadata:\n  name: env-label\nspec:\n  validationActions: [Deny]\n' + KV_RULES_PODS +
    '  matchConditions:\n  - name: only-prod-ns\n    expression: "namespaceObject.metadata.name == \'prod\'"\n' +
    '  variables:\n  - name: want\n    expression: "\'platform\'"\n' +
    '  validations:\n  - expression: "object.metadata.?labels[\'team\'].orValue(\'\') == variables.want"\n    messageExpression: "\'Pod \' + object.metadata.name + \' needs team=\' + variables.want"\n    message: "fallback"\n';
  var err = 'apiVersion: policies.kyverno.io/v1\nkind: ValidatingPolicy\nmetadata:\n  name: broken\nspec:\n  validationActions: [Deny]\n' + KV_RULES_PODS +
    '  validations:\n  - expression: "object.spec.nothing.size() > 0"\n    message: "x"\n';
  var r = await kvRun(t, w, [
    'kubectl create namespace prod', kvFile('p.yaml', pol), 'kubectl apply -f p.yaml',
    'kubectl run a --image=nginx:1.30 -n prod', 'kubectl run b --image=nginx:1.30 -n prod --labels=team=platform', 'kubectl run c --image=nginx:1.30',
    'kubectl delete vpol env-label',
    kvFile('e.yaml', err), 'kubectl apply -f e.yaml', 'kubectl run d --image=nginx:1.30',
    "sed -i 's/Deny/Audit/' e.yaml", "sed -i 's/  validations:/  failurePolicy: Ignore\\n  validations:/' e.yaml", 'kubectl apply -f e.yaml', 'kubectl run e --image=nginx:1.30',
    kvFile('bad.yaml', 'apiVersion: policies.kyverno.io/v1\nkind: ValidatingPolicy\nmetadata:\n  name: typo\nspec:\n  validationActions: [Block]\n' + KV_RULES_PODS + '  validations:\n  - expression: "object.spec.containers.all(c, c.image.endsWith(foo))"\n'),
    'kubectl apply -f bad.yaml',
    kvFile('bad2.yaml', 'apiVersion: policies.kyverno.io/v1\nkind: ValidatingPolicy\nmetadata:\n  name: typo2\nspec:\n  validationActions: [Deny, Warn]\n' + KV_RULES_PODS + '  validations:\n  - expression: "1 +"\n'),
    'kubectl apply -f bad2.yaml',
  ]);
  t.equal(r[2].code, 0, 'policy applied: ' + r[2].out);
  t.match(r[3].out, /denied the request: Policy env-label failed: Pod a needs team=platform/, 'messageExpression');
  t.equal(r[4].code, 0, 'compliant Pod in prod');
  t.equal(r[5].code, 0, 'matchConditions skips other namespaces');
  t.match(r[9].out, /denied the request: Policy broken error: no such key: nothing/, 'runtime error with failurePolicy Fail denies');
  t.equal(r[13].code, 0, 'failurePolicy Ignore admits when the expression errors: ' + r[13].out);
  t.match(r[15].out, /ValidatingPolicy "typo" is invalid: .*spec\.validationActions\[0\]: Unsupported value: "Block"/, 'unknown action');
  t.match(r[15].out, /compilation failed: ERROR: <input>:1:\d+: undeclared reference to 'foo' \(in container ''\)/, 'undeclared reference');
  t.match(r[17].out, /Syntax error: mismatched input '<EOF>' expecting/, 'syntax error');
  t.match(r[17].out, /Deny and Warn may not be used together/, 'Deny and Warn together');
});

test('kyverno vpol: autogen can be turned off with spec.autogen.podControllers.controllers', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w);
  var r = await kvRun(t, w, [
    kvFile('p.yaml', kvVpol('no-latest', '[Deny]', '  autogen:\n    podControllers:\n      controllers: []\n')), 'kubectl apply -f p.yaml',
    'kubectl create deployment d1 --image=nginx:latest', 'kubectl run p1 --image=nginx:latest',
  ]);
  t.equal(r[2].code, 0, 'Deployment admitted with autogen off: ' + r[2].out);
  t.ok(r[3].code !== 0, 'Pod still denied');
});

test('kyverno nvpol: only applies in its own namespace', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w);
  var pol = kvVpol('ns-latest', '[Deny]').replace('kind: ValidatingPolicy', 'kind: NamespacedValidatingPolicy').replace('  name: ns-latest', '  name: ns-latest\n  namespace: team-a');
  var r = await kvRun(t, w, ['kubectl create namespace team-a', kvFile('n.yaml', pol), 'kubectl apply -f n.yaml', '+3s', 'kubectl get nvpol -n team-a',
    'kubectl run x --image=nginx:latest -n team-a', 'kubectl run y --image=nginx:latest']);
  t.match(r[4].out, /ns-latest\s+\d+s\s+true/, 'ready');
  t.match(r[5].out, /denied the request: Policy ns-latest failed:/, 'denied in team-a');
  t.equal(r[6].code, 0, 'default namespace unaffected');
});

test('kyverno mpol: ApplyConfiguration and JSONPatch', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w);
  var apply = 'apiVersion: policies.kyverno.io/v1\nkind: MutatingPolicy\nmetadata:\n  name: add-owner-label\nspec:\n' + KV_RULES_PODS.replace('"CREATE", "UPDATE"', '"CREATE"') +
    '  mutations:\n  - patchType: ApplyConfiguration\n    applyConfiguration:\n      expression: >\n        Object{\n          metadata: Object.metadata{\n            labels: Object.metadata.labels{\n              owner: "platform-team"\n            }\n          }\n        }\n';
  var jp = 'apiVersion: policies.kyverno.io/v1\nkind: MutatingPolicy\nmetadata:\n  name: managed-jsonpatch\nspec:\n' + KV_RULES_PODS.replace('"CREATE", "UPDATE"', '"CREATE"') +
    '  mutations:\n  - patchType: JSONPatch\n    jsonPatch:\n      expression: |\n        has(object.metadata.labels) ?\n        [JSONPatch{op: "add", path: "/metadata/labels/managed", value: "true"}] :\n        [JSONPatch{op: "add", path: "/metadata/labels", value: {"managed": "true"}}]\n';
  var side = 'apiVersion: policies.kyverno.io/v1\nkind: MutatingPolicy\nmetadata:\n  name: add-sidecar\nspec:\n' + KV_RULES_PODS.replace('"CREATE", "UPDATE"', '"CREATE"') +
    '  matchConditions:\n  - name: opt-in\n    expression: "object.metadata.?labels[\'sidecar\'].orValue(\'\') == \'yes\'"\n' +
    '  mutations:\n  - patchType: ApplyConfiguration\n    applyConfiguration:\n      expression: >\n        Object{\n          spec: Object.spec{\n            containers: [Object.spec.containers{ name: "log", image: "busybox:1.37" }]\n          }\n        }\n';
  var r = await kvRun(t, w, [
    kvFile('a.yaml', apply), 'kubectl apply -f a.yaml', '+3s', 'kubectl get mpol',
    'kubectl run labeled --image=nginx:1.30', 'kubectl get pod labeled --show-labels',
    'kubectl run keeps --image=nginx:1.30 --labels=tier=web', 'kubectl get pod keeps -o jsonpath=\'{.metadata.labels}\'',
    kvFile('j.yaml', jp), 'kubectl apply -f j.yaml', 'kubectl run jp --image=nginx:1.30', 'kubectl get pod jp -o jsonpath=\'{.metadata.labels.managed}\'',
    kvFile('s.yaml', side), 'kubectl apply -f s.yaml', 'kubectl run plain --image=nginx:1.30', 'kubectl run withside --image=nginx:1.30 --labels=sidecar=yes',
    "kubectl get pod withside -o jsonpath='{.spec.containers[*].name}'", "kubectl get pod plain -o jsonpath='{.spec.containers[*].name}'",
    'kubectl create deployment dep --image=nginx:1.30', '+5s', "kubectl get pods -l app=dep --show-labels",
    "kubectl get deploy dep -o jsonpath='{.spec.template.metadata.labels.owner}'",
  ]);
  t.match(r[3].out, /NAME\s+AGE\s+READY\s*\nadd-owner-label\s+\d+s\s+true/, 'mpol Ready');
  t.match(r[5].out, /labeled\s+\S+\s+\S+\s+\d+\s+\S+\s+owner=platform-team/, 'owner label added: ' + r[5].out);
  t.match(r[7].out, /"owner":"platform-team"/, 'merge keeps existing labels');
  t.match(r[7].out, /"tier":"web"/, 'merge keeps existing labels (tier)');
  t.equal(r[11].out.trim(), 'true', 'JSONPatch added the label');
  t.equal(r[16].out.trim(), 'withside log', 'ApplyConfiguration merged a container by name');
  t.equal(r[17].out.trim(), 'plain', 'matchConditions kept the other Pod unchanged');
  t.match(r[20].out, /owner=platform-team/, 'Pods of a Deployment get the label');
  t.equal(r[21].out.trim(), 'platform-team', 'autogen mutated the Deployment template');
});

async function kvSignedImage(t, w) {
  await kvRun(t, w, [
    'echo lab-token | docker login ghcr.io -u student --password-stdin',
    'docker pull nginx:1.25', 'docker tag nginx:1.25 ghcr.io/student/demo-app:v1.0', 'docker push ghcr.io/student/demo-app:v1.0',
    'docker tag nginx:1.25 ghcr.io/student/legacy-app:v0.9', 'docker push ghcr.io/student/legacy-app:v0.9',
    'cosign sign --yes ghcr.io/student/demo-app:v1.0',
  ]);
}

function kvIvpol(extraSpec, subject, actions) {
  return 'apiVersion: policies.kyverno.io/v1\nkind: ImageValidatingPolicy\nmetadata:\n  name: require-signed-images\nspec:\n  validationActions: ' + (actions || '[Deny]') + '\n  evaluation:\n    background:\n      enabled: false\n' + KV_RULES_PODS +
    '  matchImageReferences:\n  - glob: "ghcr.io/student/*"\n  attestors:\n  - name: cosign\n    cosign:\n      keyless:\n        identities:\n        - subject: "' + (subject || 'student@example.com') + '"\n          issuer: "https://github.com/login/oauth"\n        ctlog:\n          url: https://rekor.sigstore.dev\n' + (extraSpec || '') +
    '  validations:\n  - expression: "images.containers.map(image, verifyImageSignatures(image, [attestors.cosign])).all(e, e > 0)"\n    message: "Failed image signature verification"\n';
}

test('kyverno ivpol: verifies cosign keyless identity and mutates tags to digests', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w);
  await kvSignedImage(t, w);
  var r = await kvRun(t, w, [
    kvFile('iv.yaml', kvIvpol()), 'kubectl apply -f iv.yaml', '+3s', 'kubectl get ivpol',
    'kubectl run legacy --image=ghcr.io/student/legacy-app:v0.9', 'kubectl get pod legacy',
    'kubectl run demo --image=ghcr.io/student/demo-app:v1.0', '+10s', "kubectl get pod demo -o jsonpath='{.spec.containers[0].image}'", 'kubectl get pod demo',
    'kubectl run other --image=nginx:1.30',
    'kubectl create deployment dd --image=ghcr.io/student/legacy-app:v0.9',
    "docker inspect --format='{{index .RepoDigests 0}}' ghcr.io/student/demo-app:v1.0",
    kvFile('iv2.yaml', kvIvpol('', 'attacker@example.com')), 'kubectl apply -f iv2.yaml', 'kubectl run demo2 --image=ghcr.io/student/demo-app:v1.0',
    kvFile('iv3.yaml', kvIvpol('', 'student@example.com', '[Audit]').replace('subject: "student@example.com"', 'subjectRegExp: "^student@.*"').replace('issuer: "https://github.com/login/oauth"', 'issuerRegExp: "github\\\\.com"')),
    'kubectl apply -f iv3.yaml', 'kubectl run demo3 --image=ghcr.io/student/demo-app:v1.0',
  ]);
  t.match(r[3].out, /require-signed-images\s+\d+s\s+true/, 'ivpol Ready');
  t.match(r[4].out, /^Error from server: admission webhook "ivpol\.validate\.kyverno\.svc-fail" denied the request: Policy require-signed-images failed: Failed image signature verification$/, 'unsigned image denied with the policy message: ' + r[4].out);
  t.ok(r[5].code !== 0, 'legacy Pod does not exist');
  t.equal(r[6].code, 0, 'signed image admitted: ' + r[6].out);
  t.match(r[8].out, /^ghcr\.io\/student\/demo-app:v1\.0@sha256:[a-f0-9]{64}$/, 'the digest is pinned onto the tag');
  t.match(r[9].out, /demo\s+1\/1\s+Running/, 'signed Pod runs');
  t.equal(r[10].code, 0, 'images outside matchImageReferences are skipped');
  t.match(r[11].out, /denied the request: Policy require-signed-images failed/, 'Deployment denied through autogen');
  t.equal(r[8].out.replace(/^.*@/, ''), r[12].out.trim().replace(/^.*@/, ''), 'digest equals the pushed digest');
  t.match(r[15].out, /denied the request: Policy require-signed-images failed: Failed image signature verification/, 'wrong subject identity is rejected');
  t.equal(r[18].code, 0, 'regexp identities in Audit admit: ' + r[18].out);
});

test('kyverno ivpol: validationConfigurations.mutateDigest false leaves the tag, and verifyDigest then rejects it', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w);
  await kvSignedImage(t, w);
  var r = await kvRun(t, w, [
    kvFile('iv.yaml', kvIvpol('  validationConfigurations:\n    mutateDigest: false\n    verifyDigest: false\n')), 'kubectl apply -f iv.yaml',
    'kubectl run demo --image=ghcr.io/student/demo-app:v1.0', "kubectl get pod demo -o jsonpath='{.spec.containers[0].image}'",
    kvFile('iv2.yaml', kvIvpol('  validationConfigurations:\n    mutateDigest: false\n').replace('name: require-signed-images', 'name: strict')), 'kubectl delete ivpol require-signed-images', 'kubectl apply -f iv2.yaml',
    'kubectl run demo2 --image=ghcr.io/student/demo-app:v1.0',
  ]);
  t.equal(r[3].out.trim(), 'ghcr.io/student/demo-app:v1.0', 'tag kept');
  t.match(r[7].out, /denied the request: Policy strict failed: missing digest for ghcr\.io\/student\/demo-app:v1\.0/, 'verifyDigest rejects a tag');
});

test('kyverno PolicyException v1: needs features.policyExceptions, then skips the policy for matching resources', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w, null, '--set features.policyExceptions.enabled=true --set features.policyExceptions.namespace=kyverno');
  var ex = 'apiVersion: policies.kyverno.io/v1\nkind: PolicyException\nmetadata:\n  name: allow-legacy\n  namespace: kyverno\nspec:\n  policyRefs:\n  - name: no-latest\n    kind: ValidatingPolicy\n  matchConditions:\n  - name: legacy-pod\n    expression: "object.metadata.name == \'legacy-pod\'"\n';
  var r = await kvRun(t, w, [
    kvFile('p.yaml', kvVpol('no-latest', '[Deny]')), 'kubectl apply -f p.yaml',
    'kubectl run legacy-pod --image=nginx:latest', 'kubectl get deploy -n kyverno kyverno-admission-controller -o jsonpath=\'{.spec.template.spec.containers[0].args}\'',
    kvFile('ex.yaml', ex), 'kubectl apply -f ex.yaml', 'kubectl run legacy-pod --image=nginx:latest', 'kubectl run other-pod --image=nginx:latest',
    'kubectl apply -f ex.yaml -n default 2>&1; sed -i "s/namespace: kyverno/namespace: default/" ex.yaml; kubectl apply -f ex.yaml',
    '+8s', 'kubectl get polr -A -o jsonpath=\'{.items[*].results[*].result}\'',
  ]);
  t.match(r[2].out, /denied the request: Policy no-latest failed/, 'denied before the exception');
  t.match(r[3].out, /--enablePolicyException=true/, 'flag from the chart value');
  t.equal(r[5].code, 0, 'exception created: ' + r[5].out);
  t.equal(r[6].code, 0, 'exception exempts the Pod: ' + r[6].out);
  t.match(r[7].out, /denied the request: Policy no-latest failed/, 'other Pods are still denied');
  t.match(r[8].out, /PolicyException resource namespace must match the defined namespace/, 'exception outside the configured namespace is rejected');

  var w2 = t.world();
  await kvInstall(t, w2);
  var r2 = await kvRun(t, w2, [kvFile('p.yaml', kvVpol('no-latest', '[Deny]')), 'kubectl apply -f p.yaml', kvFile('ex.yaml', ex), 'kubectl apply -f ex.yaml', 'kubectl run legacy-pod --image=nginx:latest']);
  t.match(r2[3].out, /Warning: PolicyException resources would not be processed until it is enabled/, 'warns while the feature is off');
  t.match(r2[4].out, /denied the request/, 'and does not exempt anything');

  var w3 = t.world();
  var r3 = await kvRun(t, w3, ['helm repo add kyverno https://kyverno.github.io/kyverno/', 'helm install kyverno kyverno/kyverno -n kyverno --create-namespace --set features.policyExceptions.enabled=true']);
  t.ok(r3[1].code !== 0, 'enabling exceptions without a namespace fails to render: ' + r3[1].out);
});

test('kyverno 1.20: legacy ClusterPolicy is stored but not enforced and shows Ready False', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w);
  var r = await kvRun(t, w, [
    kvFile('legacy.yaml', KV_LEGACY), 'kubectl apply -f legacy.yaml', '+3s',
    'kubectl get cpol', 'kubectl get cpol legacy-latest -o jsonpath=\'{.status.conditions[0].reason}|{.status.conditions[0].status}\'',
    'kubectl run old --image=nginx:latest', '+8s', 'kubectl get polr -A',
  ]);
  t.match(r[1].out, /Warning: kyverno\.io\/v1 ClusterPolicy is deprecated and will be removed in a future release; migrate to ValidatingPolicy, MutatingPolicy, GeneratingPolicy or ImageValidatingPolicy \(policies\.kyverno\.io\)/, 'deprecation warning on create');
  t.match(r[1].out, /clusterpolicy\.kyverno\.io\/legacy-latest created/, 'created');
  t.match(r[3].out, /NAME\s+ADMISSION\s+BACKGROUND\s+READY\s+AGE\s+MESSAGE\s*\nlegacy-latest\s+true\s+true\s+False\s+\d+s\s+policy is not enforced: legacy kyverno\.io policies are no longer supported, migrate to policies\.kyverno\.io \(see https:\/\/kyverno\.io\/docs\/guides\/migration-to-cel\/\)/, 'READY False with the message: ' + r[3].out);
  t.equal(r[4].out.trim(), 'Unsupported|False', 'condition reason');
  t.equal(r[5].code, 0, 'Enforce policy is not enforced');
  t.match(r[7].out, /No resources found/, 'no report from the legacy policy');
});

test('kyverno 1.19 (chart 3.9.2): legacy ClusterPolicy is still enforced and the CEL types work too', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w, '3.9.2');
  var r = await kvRun(t, w, [
    'helm list -n kyverno', kvFile('legacy.yaml', KV_LEGACY), 'kubectl apply -f legacy.yaml', '+3s', 'kubectl get cpol',
    'kubectl run old --image=nginx:latest', kvFile('p.yaml', kvVpol('no-latest', '[Deny]')), 'kubectl apply -f p.yaml', 'kubectl run old2 --image=busybox:latest',
    'kubectl get deploy -n kyverno kyverno-admission-controller -o jsonpath=\'{.spec.template.spec.containers[0].image}\'',
  ]);
  t.match(r[0].out, /kyverno-3\.9\.2\s+v1\.19\.2/, 'chart 3.9.2 = v1.19.2');
  t.ok(!/Warning:/.test(r[2].out), 'no deprecation warning before 1.20');
  t.match(r[4].out, /legacy-latest\s+true\s+true\s+True/, 'Ready True');
  t.match(r[5].out, /denied the request: \n\nresource Pod\/default\/old was blocked due to the following policies/, 'legacy denial');
  t.match(r[8].out, /denied the request/, 'denied');
  t.match(r[9].out, /kyverno:v1\.19\.2$/, 'image tag');
});

test('kyverno helm upgrade to 1.20 is blocked by legacy policies until acknowledged', async (t) => {
  if (!kvHas()) return;
  var w = t.world();
  await kvInstall(t, w, '3.9.2');
  var r = await kvRun(t, w, [
    kvFile('legacy.yaml', KV_LEGACY), 'kubectl apply -f legacy.yaml',
    'helm upgrade kyverno kyverno/kyverno -n kyverno --version 3.10.0', 'helm list -n kyverno',
    'helm upgrade kyverno kyverno/kyverno -n kyverno --version 3.10.0 --set upgrade.acknowledgeLegacyPoliciesNotEnforced=true --wait', '+40s',
    'helm list -n kyverno', 'kubectl get cpol', 'kubectl run old --image=nginx:latest',
    'kubectl delete cpol legacy-latest', 'helm upgrade kyverno kyverno/kyverno -n kyverno --version 3.9.2 --wait', '+30s',
  ]);
  t.ok(r[2].code !== 0, 'upgrade fails');
  t.match(r[2].out, /UPGRADE FAILED:.*legacy kyverno\.io policies/, 'says why');
  t.match(r[2].out, /ClusterPolicy\/legacy-latest/, 'names the resource');
  t.match(r[2].out, /upgrade\.acknowledgeLegacyPoliciesNotEnforced=true/, 'names the flag');
  t.match(r[3].out, /kyverno-3\.9\.2\s+v1\.19\.2/, 'release is unchanged');
  t.equal(r[4].code, 0, 'acknowledged upgrade works: ' + r[4].out);
  t.match(r[6].out, /kyverno-3\.10\.0\s+v1\.20\.0/, 'now on 1.20');
  t.match(r[7].out, /legacy-latest\s+true\s+true\s+False/, 'legacy policy is kept but NotReady');
  t.equal(r[8].code, 0, 'and no longer enforced');

  var w2 = t.world();
  await kvInstall(t, w2, '3.9.2');
  var r2 = await kvRun(t, w2, ['helm upgrade kyverno kyverno/kyverno -n kyverno --version 3.10.0 --wait', '+40s', 'helm list -n kyverno']);
  t.equal(r2[0].code, 0, 'with no legacy policies the upgrade just works: ' + r2[0].out);
  t.match(r2[2].out, /kyverno-3\.10\.0\s+v1\.20\.0/, 'upgraded');
});
