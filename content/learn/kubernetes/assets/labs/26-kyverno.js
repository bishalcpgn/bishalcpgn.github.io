/* Lab 26: Policy as code with Kyverno. See docs/authoring.md §4. */
(function () {
  'use strict';

  // A ValidatingPolicy (policies.kyverno.io/v1, CEL). validationActions picks Audit, Deny or Warn.
  var DISALLOW_LATEST = [
    'apiVersion: policies.kyverno.io/v1',
    'kind: ValidatingPolicy',
    'metadata:',
    '  name: disallow-latest-tag',
    'spec:',
    '  validationActions: [Audit]',
    '  evaluation:',
    '    background:',
    '      enabled: true',
    '  matchConstraints:',
    '    resourceRules:',
    "    - apiGroups: ['']",
    '      apiVersions: [v1]',
    '      operations: [CREATE, UPDATE]',
    '      resources: [pods]',
    '  validations:',
    '  - expression: "object.spec.containers.all(c, !c.image.endsWith(\':latest\'))"',
    '    message: "The :latest tag is not allowed. Pin a version such as nginx:1.30."',
    '',
  ].join('\n');

  var LIMITED_POD = [
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: limited',
    'spec:',
    '  containers:',
    '  - name: web',
    '    image: nginx:1.30',
    '    resources:',
    '      requests:',
    '        cpu: 100m',
    '        memory: 64Mi',
    '      limits:',
    '        cpu: 250m',
    '        memory: 128Mi',
    '',
  ].join('\n');

  var ADD_OWNER = [
    "cat <<'EOF' > add-owner-label.yaml",
    'apiVersion: policies.kyverno.io/v1',
    'kind: MutatingPolicy',
    'metadata:',
    '  name: add-owner-label',
    'spec:',
    '  matchConstraints:',
    '    resourceRules:',
    "    - apiGroups: ['']",
    '      apiVersions: [v1]',
    '      operations: [CREATE]',
    '      resources: [pods]',
    '  mutations:',
    '  - patchType: ApplyConfiguration',
    '    applyConfiguration:',
    '      expression: >',
    '        Object{',
    '          metadata: Object.metadata{',
    '            labels: Object.metadata.labels{',
    '              owner: "platform-team"',
    '            }',
    '          }',
    '        }',
    'EOF',
  ].join('\n');

  var REQUIRE_LIMITS = [
    "cat <<'EOF' > require-limits.yaml",
    'apiVersion: policies.kyverno.io/v1',
    'kind: ValidatingPolicy',
    'metadata:',
    '  name: require-limits',
    'spec:',
    '  validationActions: [Deny]',
    '  matchConstraints:',
    '    resourceRules:',
    "    - apiGroups: ['']",
    '      apiVersions: [v1]',
    '      operations: [CREATE, UPDATE]',
    '      resources: [pods]',
    '  validations:',
    '  - expression: >-',
    '      object.spec.containers.all(c, has(c.resources) && has(c.resources.limits) &&',
    '      has(c.resources.limits.cpu) && has(c.resources.limits.memory))',
    '    message: "Every container needs CPU and memory limits."',
    'EOF',
  ].join('\n');

  // validationActions of a ValidatingPolicy (it defaults to Audit when unset).
  function actions(env, name) {
    var p = env.get('validatingpolicy', name);
    return p ? ((p.spec || {}).validationActions || ['Audit']) : null;
  }
  function policyReady(p) { return !!p && ((p.status || {}).conditionStatus || {}).ready === true; }

  // The failing PolicyReport entry that Kyverno wrote for a resource.
  function failedReport(env, podName) {
    return env.list('policyreport', '*').some(function (r) {
      return (r.scope || {}).name === podName && (r.results || []).some(function (x) { return x.result === 'fail' && x.policy === 'disallow-latest-tag'; });
    });
  }

  function deploymentsReady(env, ns) {
    var list = env.list('deployment', ns);
    return list.length > 0 && list.every(function (d) { return env.ready('deployment', d.metadata.name, ns); });
  }

  function limitsSet(pod) {
    return !!pod && (pod.spec.containers || []).every(function (c) {
      var l = (c.resources && c.resources.limits) || {};
      return !!l.cpu && !!l.memory;
    });
  }

  KubeSim.defineLab({
    id: 'kyverno',
    title: 'Write your own admission rules',
    intro: "Kyverno is not installed yet; install it, then roll out three rules: no :latest tags, an owner label on every Pod and limits on every container.",
    files: {
      'disallow-latest.yaml': DISALLOW_LATEST,
      'limited-pod.yaml': LIMITED_POD,
    },
    tasks: [
      {
        id: 'install',
        title: "Install Kyverno with Helm",
        body: "<p>Add the chart repository <code>https://kyverno.github.io/kyverno/</code> as <code>kyverno</code>, then install chart <code>kyverno/kyverno</code> version <code>3.10.0</code> as release <code>kyverno</code> in a new <code>kyverno</code> namespace and wait until its Pods are Running.</p>",
        hint: "<code>helm repo add &lt;name&gt; &lt;url&gt;</code>, then <code>helm install kyverno kyverno/kyverno -n kyverno --create-namespace --version 3.10.0 --wait</code>.",
        learn: "<p>Helm installs the policy resource types and four controllers: admission, background, cleanup and reports. The admission controller registers Kyverno's webhooks with the API server. <code>helm list -n kyverno</code> shows chart <code>kyverno-3.10.0</code> with app version <code>v1.20.0</code>.</p>",
        solution: [
          'helm repo add kyverno https://kyverno.github.io/kyverno/',
          'helm install kyverno kyverno/kyverno -n kyverno --create-namespace --version 3.10.0 --wait',
        ],
        check: function (env) {
          var d = env.get('deployment', 'kyverno-admission-controller', 'kyverno');
          var image = d ? d.spec.template.spec.containers[0].image : '';
          return deploymentsReady(env, 'kyverno') && /:v1\.20\./.test(image);
        },
      },
      {
        id: 'audit-policy',
        title: "Apply a policy in Audit",
        body: "<p>Read <code>disallow-latest.yaml</code>, a ValidatingPolicy with <code>validationActions: [Audit]</code>, apply it and list ValidatingPolicies with <code>kubectl get vpol</code>.</p>",
        hint: "<code>cat</code> the file, then <code>kubectl apply -f</code> it; give Kyverno a few seconds to mark the policy ready.",
        learn: "<p>The API server stores the policy, and Kyverno loads its CEL expression. <code>kubectl get vpol</code> shows <code>disallow-latest-tag</code> with <code>READY true</code>. In Audit, a failing Pod is still admitted.</p>",
        solution: ['cat disallow-latest.yaml', 'kubectl apply -f disallow-latest.yaml', 'kubectl get vpol'],
        check: function (env) {
          var a = actions(env, 'disallow-latest-tag');
          return !!a && a.length === 1 && a[0] === 'Audit' && policyReady(env.get('validatingpolicy', 'disallow-latest-tag'));
        },
      },
      {
        id: 'audit-report',
        title: "Break the rule, read the report",
        body: "<p>Run a Pod named <code>old-web</code> from <code>nginx:latest</code>, then list the PolicyReports in all namespaces.</p>",
        hint: "<code>kubectl get policyreport -A</code> (short name <code>polr</code>); if the list is empty, wait a few seconds and run it again.",
        learn: "<p>The Pod was created, because Audit never blocks. A few seconds later the reports controller writes a PolicyReport for <code>old-web</code> with <code>FAIL 1</code>. <code>-o yaml</code> shows the policy's message.</p>",
        solution: ['kubectl run old-web --image=nginx:latest', 'kubectl get policyreport -A'],
        check: function (env) { return !!env.get('pod', 'old-web') && failedReport(env, 'old-web'); },
      },
      {
        id: 'enforce',
        title: "Switch the policy to Deny",
        body: "<p>Change <code>[Audit]</code> to <code>[Deny]</code> in <code>disallow-latest.yaml</code>, apply it again and try <code>kubectl run new-web --image=nginx:latest</code>.</p>",
        hint: "Edit the file with <code>nano</code>, or write a changed copy with <code>sed 's/Audit/Deny/'</code> and move it back.",
        learn: "<p>The apply prints <code>configured</code>, and the webhook now rejects failing requests. <code>new-web</code> is refused with <code>Policy disallow-latest-tag failed:</code> followed by the policy's message. <code>old-web</code> keeps running, because Deny only checks new creates and updates.</p>",
        solution: [
          "sed 's/Audit/Deny/' disallow-latest.yaml > tmp.yaml",
          'mv tmp.yaml disallow-latest.yaml',
          'kubectl apply -f disallow-latest.yaml',
          'kubectl run new-web --image=nginx:latest',
        ],
        check: function (env) {
          var a = actions(env, 'disallow-latest-tag');
          return !!a && a.indexOf('Deny') >= 0 && !env.get('pod', 'new-web') && !!env.get('pod', 'old-web') &&
            (env.output(/Policy disallow-latest-tag failed/) || env.ran(/\bkubectl\s+run\s+new-web\b/));
        },
      },
      {
        id: 'mutate',
        title: "Add a label automatically",
        body: "<p>Write and apply a MutatingPolicy named <code>add-owner-label</code> that adds <code>owner: platform-team</code> to every new Pod, then run a Pod named <code>labeled</code> from <code>nginx:1.30</code> and show its labels.</p>",
        hint: "Copy <code>matchConstraints</code> from <code>disallow-latest.yaml</code> with <code>operations: [CREATE]</code>, and use the <code>ApplyConfiguration</code> mutation shown in the lesson.",
        learn: "<p>Before the Pod is stored, Kyverno merges the label into it. <code>kubectl get pod labeled --show-labels</code> shows <code>owner=platform-team,run=labeled</code>: the new label was added and the existing one kept.</p>",
        solution: [ADD_OWNER, 'kubectl apply -f add-owner-label.yaml', 'kubectl run labeled --image=nginx:1.30', 'kubectl get pod labeled --show-labels'],
        check: function (env) {
          var pod = env.get('pod', 'labeled'), mp = env.get('mutatingpolicy', 'add-owner-label');
          return !!mp && !!pod && (pod.metadata.labels || {}).owner === 'platform-team' && (pod.metadata.labels || {}).run === 'labeled';
        },
      },
      {
        id: 'limits',
        title: "Require CPU and memory limits",
        body: "<p>Write and apply a ValidatingPolicy named <code>require-limits</code> with <code>validationActions: [Deny]</code> that requires CPU and memory limits on every container, then show that <code>kubectl run nolimits --image=nginx:1.30</code> is denied and <code>limited-pod.yaml</code> is admitted.</p>",
        hint: "Keep the <code>matchConstraints</code> of <code>disallow-latest.yaml</code> and use <code>object.spec.containers.all(c, has(c.resources) &amp;&amp; has(c.resources.limits) &amp;&amp; has(c.resources.limits.cpu) &amp;&amp; has(c.resources.limits.memory))</code>.",
        learn: "<p><code>kubectl run</code> sets no limits, so the webhook rejects <code>nolimits</code> with <code>Every container needs CPU and memory limits.</code> The Pod in <code>limited-pod.yaml</code> sets both limits, so its expression is true and the Pod is created.</p>",
        solution: [REQUIRE_LIMITS, 'kubectl apply -f require-limits.yaml', 'kubectl run nolimits --image=nginx:1.30', 'kubectl apply -f limited-pod.yaml'],
        check: function (env) {
          var a = actions(env, 'require-limits');
          return !!a && a.indexOf('Deny') >= 0 && limitsSet(env.get('pod', 'limited')) &&
            !env.get('pod', 'nolimits') && env.ran(/\bkubectl\s+run\s+nolimits\b/);
        },
      },
    ],
    done: "<p>You installed Kyverno, audited a policy before enforcing it, added labels automatically and required resource limits.</p>",
  });
})();
