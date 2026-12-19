/* Lab 24: Least-privilege RBAC. See docs/authoring.md §4. */
(function () {
  'use strict';

  var NS = 'shop';
  var SUBJECT = '--as[= ]["\']?system:serviceaccount:shop:dashboard\\b';

  var DASHBOARD_POD = [
    "cat <<'EOF' > dashboard-pod.yaml",
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: dashboard',
    '  namespace: shop',
    'spec:',
    '  serviceAccountName: dashboard',
    '  containers:',
    '  - name: dashboard',
    '    image: nginx:1.30',
    'EOF',
  ].join('\n');

  var WEB_POD = [
    "cat <<'EOF' > web-pod.yaml",
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: web',
    '  namespace: shop',
    'spec:',
    '  automountServiceAccountToken: false',
    '  containers:',
    '  - name: web',
    '    image: nginx:1.30',
    'EOF',
  ].join('\n');

  // can-i as the dashboard ServiceAccount: an allowed read of pods, and anything else (a denied probe).
  var CAN_I_ALLOWED = new RegExp('^(?=.*\\bauth\\s+can-i\\b)(?=.*' + SUBJECT + ')(?=.*\\b(get|list|watch)\\s+(pods?|po)(?![\\w/]))');
  var CAN_I_DENIED = new RegExp('^(?=.*\\bauth\\s+can-i\\b)(?=.*' + SUBJECT + ')(?!.*--list\\b)(?!.*\\b(get|list|watch)\\s+(pods?|po)(?![\\w/]))');
  var CAN_I_LIST = new RegExp('^(?=.*\\bauth\\s+can-i\\b)(?=.*--list\\b)(?=.*' + SUBJECT + ')');

  function roleOk(env) {
    var role = env.get('role', 'pod-reader', NS);
    if (!role || !Array.isArray(role.rules) || !role.rules.length) return false;
    var verbs = {}, resources = {}, coreOnly = true;
    role.rules.forEach(function (rule) {
      (rule.verbs || []).forEach(function (v) { verbs[v] = true; });
      (rule.resources || []).forEach(function (r) { resources[r] = true; });
      if (!(rule.apiGroups || []).every(function (g) { return g === ''; })) coreOnly = false;
    });
    var v = Object.keys(verbs).sort().join(','), r = Object.keys(resources).join(',');
    return coreOnly && r === 'pods' && v === 'get,list,watch';
  }

  function bindingOk(env) {
    return env.list('rolebinding', NS).some(function (rb) {
      var ref = rb.roleRef || {};
      return ref.kind === 'Role' && ref.name === 'pod-reader' && (rb.subjects || []).some(function (s) {
        return s.kind === 'ServiceAccount' && s.name === 'dashboard' && (s.namespace || NS) === NS;
      });
    });
  }

  KubeSim.defineLab({
    id: 'rbac',
    title: 'Least privilege for a dashboard',
    intro: "Build a read-only identity for the shop's dashboard, prove its limits and remove an API token where it is not needed.",
    tasks: [
      {
        id: 'identity',
        title: "Create the dashboard identity",
        body: "<p>Create the namespace <code>shop</code> and a ServiceAccount named <code>dashboard</code> in it.</p>",
        hint: "<code>kubectl create serviceaccount</code> works like <code>kubectl create namespace</code>; add <code>-n shop</code>.",
        learn: "<p>The API server stores a new ServiceAccount object in <code>shop</code>. From now on, RBAC knows this identity as <code>system:serviceaccount:shop:dashboard</code>, but it holds no permissions yet.</p>",
        solution: ['kubectl create namespace shop', 'kubectl create serviceaccount dashboard -n shop'],
        check: function (env) { return !!env.get('serviceaccount', 'dashboard', NS); },
      },
      {
        id: 'role',
        title: "Write a read-only Role",
        body: "<p>Create a Role named <code>pod-reader</code> in <code>shop</code> that allows only <code>get</code>, <code>list</code> and <code>watch</code> on <code>pods</code>.</p>",
        hint: "<code>kubectl create role</code> takes <code>--verb</code> (comma-separated) and <code>--resource</code>.",
        learn: "<p>kubectl builds a Role with one rule: the core API group, the resource <code>pods</code> and the three read verbs. The output is <code>role.rbac.authorization.k8s.io/pod-reader created</code>. A Role on its own grants nothing to anyone.</p>",
        solution: ['kubectl create role pod-reader --verb=get,list,watch --resource=pods -n shop'],
        check: roleOk,
      },
      {
        id: 'binding',
        title: "Bind the Role",
        body: "<p>Create a RoleBinding in <code>shop</code> that grants <code>pod-reader</code> to the ServiceAccount <code>dashboard</code>.</p>",
        hint: "<code>kubectl create rolebinding</code> takes <code>--role</code> and <code>--serviceaccount=&lt;namespace&gt;:&lt;name&gt;</code>.",
        learn: "<p>The RoleBinding joins the subject to the Role inside <code>shop</code>. From this moment the API server answers yes when <code>dashboard</code> asks to read Pods there.</p>",
        solution: ['kubectl create rolebinding dashboard-pod-reader --role=pod-reader --serviceaccount=shop:dashboard -n shop'],
        check: bindingOk,
      },
      {
        id: 'can-i',
        title: "Test allowed and denied actions",
        body: "<p>Acting as <code>system:serviceaccount:shop:dashboard</code>, check one allowed action (list Pods in <code>shop</code>) and at least one denied action, such as deleting Pods or reading Secrets.</p>",
        hint: "<code>kubectl auth can-i &lt;verb&gt; &lt;resource&gt; -n shop --as=&lt;subject&gt;</code> answers yes or no.",
        learn: "<p>The API server checks every binding for that subject and prints <code>yes</code> for listing Pods. Deleting Pods and reading Secrets print <code>no</code>, and kubectl exits with code 1. Nothing is actually listed or deleted.</p>",
        solution: [
          'kubectl auth can-i list pods -n shop --as=system:serviceaccount:shop:dashboard',
          'kubectl auth can-i delete pods -n shop --as=system:serviceaccount:shop:dashboard',
          'kubectl auth can-i get secrets -n shop --as=system:serviceaccount:shop:dashboard',
        ],
        check: function (env) { return env.ran(CAN_I_ALLOWED) && env.ran(CAN_I_DENIED); },
      },
      {
        id: 'list',
        title: "List every permission",
        body: "<p>Print every permission <code>dashboard</code> has in <code>shop</code>; apart from the self-review entries, <code>pods</code> must be the only resource.</p>",
        hint: "<code>kubectl auth can-i</code> has a <code>--list</code> flag; keep <code>-n</code> and <code>--as</code>.",
        learn: "<p>The table shows <code>pods</code> with <code>[get list watch]</code>. The three self-review rows and the read-only URLs such as <code>/healthz</code> and <code>/version</code> are given to every identity. Nothing else appears, so the boundary holds.</p>",
        solution: ['kubectl auth can-i --list -n shop --as=system:serviceaccount:shop:dashboard'],
        check: function (env) { return env.ran(CAN_I_LIST); },
      },
      {
        id: 'run-as-sa',
        title: "Run a Pod as dashboard",
        body: "<p>Create a Pod named <code>dashboard</code> in <code>shop</code> (image <code>nginx:1.30</code>) with <code>serviceAccountName: dashboard</code>, then list <code>/var/run/secrets/kubernetes.io/serviceaccount</code> inside it.</p>",
        hint: "Set <code>serviceAccountName</code> under <code>spec</code> in a Pod manifest, apply it, then run <code>kubectl exec dashboard -n shop -- ls &lt;path&gt;</code>.",
        learn: "<p>The kubelet requested a token for this Pod and placed it in the container. The listing shows <code>ca.crt</code>, <code>namespace</code> and <code>token</code>. Any process in the container can read that token and act as <code>dashboard</code>.</p>",
        solution: [
          DASHBOARD_POD,
          'kubectl apply -f dashboard-pod.yaml',
          'kubectl wait --for=condition=Ready pod/dashboard -n shop --timeout=60s',
          'kubectl exec dashboard -n shop -- ls /var/run/secrets/kubernetes.io/serviceaccount',
        ],
        check: function (env) {
          var pod = env.get('pod', 'dashboard', NS);
          return !!pod && pod.spec.serviceAccountName === 'dashboard' && env.podReady('dashboard', NS) &&
            env.ran(/\bexec\b(?=.*\bdashboard\b)(?=.*\/var\/run\/secrets)/);
        },
      },
      {
        id: 'no-token',
        title: "Remove an unused token",
        body: "<p>Create a Pod named <code>web</code> in <code>shop</code> (image <code>nginx:1.30</code>) with <code>automountServiceAccountToken: false</code>, then list the same token directory inside it.</p>",
        hint: "<code>automountServiceAccountToken</code> sits directly under <code>spec</code>; the listing should fail with \"No such file or directory\".",
        learn: "<p>With automounting off, the kubelet adds no token to the container. <code>ls</code> reports that the directory does not exist and exits with code 2. Code running in <code>web</code> has no API identity to steal.</p>",
        solution: [
          WEB_POD,
          'kubectl apply -f web-pod.yaml',
          'kubectl wait --for=condition=Ready pod/web -n shop --timeout=60s',
          'kubectl exec web -n shop -- ls /var/run/secrets/kubernetes.io/serviceaccount',
        ],
        check: function (env) {
          var pod = env.get('pod', 'web', NS);
          return !!pod && pod.spec.automountServiceAccountToken === false && env.podReady('web', NS) &&
            env.ran(/\bexec\b(?=.*\bweb\b)(?=.*\/var\/run\/secrets)/);
        },
      },
    ],
    done: "<p>You built a least-privilege identity, proved its limits with <code>auth can-i</code> and removed a token that was never needed.</p>",
  });
})();
