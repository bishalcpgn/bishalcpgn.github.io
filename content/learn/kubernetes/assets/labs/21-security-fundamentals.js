/* Lab for lesson 21: security fundamentals. See docs/authoring.md §4. */
(function () {
  'use strict';

  // True when one command matched every regex in `inputs` and its own output passed `test`.
  function saw(env, inputs, test) {
    var hist = env.world && env.world.history;
    if (!Array.isArray(hist)) return inputs.every(function (r) { return env.ran(r); });
    return hist.some(function (h) {
      var input = String(h.input || '').trim();
      if (!inputs.every(function (r) { return r.test(input); })) return false;
      return test.test(String(h.output == null ? '' : h.output));
    });
  }

  var KUBECTL = /^(kubectl|k)\b/;
  var EXEC = /^(kubectl|k)\b.*\bexec\b.*\bposture-demo\b/;

  KubeSim.defineLab({
    id: 'security-fundamentals',
    title: 'Find the security layers on your cluster',
    intro: "A fresh Minikube cluster plus one namespace, payments, set up the way many teams start out.",
    setup: function (env) {
      env.apply([
        'apiVersion: v1',
        'kind: Namespace',
        'metadata:',
        '  name: payments',
        '  labels:',
        '    pod-security.kubernetes.io/enforce: restricted',
      ].join('\n'));
    },
    tasks: [
      {
        id: 'admission',
        title: "List the admission plugins",
        body: "<p>Describe the Pod <code>kube-apiserver-minikube</code> in <code>kube-system</code> and show only its <code>--enable-admission-plugins</code> line.</p>",
        hint: "Pipe <code>kubectl describe pod kube-apiserver-minikube -n kube-system</code> into <code>grep enable-admission-plugins</code>.",
        learn: "<p>The API server runs as a Pod, and its start-up flags list nine plugins, among them <code>NodeRestriction</code>, <code>ResourceQuota</code>, <code>MutatingAdmissionWebhook</code> and <code>ValidatingAdmissionWebhook</code>. The two webhook plugins are the doors that Kyverno uses later. Right now no webhook is registered, so they let everything through.</p>",
        solution: ['kubectl describe pod kube-apiserver-minikube -n kube-system | grep enable-admission-plugins'],
        check: function (env) {
          return saw(env, [KUBECTL, /kube-apiserver/], /enable-admission-plugins=/);
        },
      },
      {
        id: 'psa',
        title: "Find who enforces Pod Security",
        body: "<p>List all namespaces with their labels and find the one with a <code>pod-security.kubernetes.io/enforce</code> label.</p>",
        hint: "<code>kubectl get namespaces</code> shows labels only with <code>--show-labels</code>.",
        learn: "<p>Every namespace carries <code>kubernetes.io/metadata.name</code>, its own name as a label. Only <code>payments</code> also has <code>pod-security.kubernetes.io/enforce=restricted</code>, so the API server rejects unsafe Pods there. In every other namespace, any Pod is accepted.</p>",
        solution: ['kubectl get namespaces --show-labels'],
        check: function (env) {
          return saw(env, [KUBECTL, /\b(get|describe)\s+(ns|namespaces?)\b/], /pod-security\.kubernetes\.io\/enforce/);
        },
      },
      {
        id: 'rbac',
        title: "Ask what you are allowed to do",
        body: "<p>List every action your own user may take, then the same for the ServiceAccount <code>default</code> in namespace <code>default</code>.</p>",
        hint: "Use <code>kubectl auth can-i --list</code>, then add <code>--as=system:serviceaccount:default:default</code>.",
        learn: "<p>For your user, the first row reads <code>*.*</code> with verbs <code>[*]</code>: every action on every object, a full administrator. The <code>default</code> ServiceAccount may only ask about its own rights and read public paths such as <code>/version</code> and <code>/healthz</code>. Pods are safe from the API only as long as nobody grants that account more.</p>",
        solution: [
          'kubectl auth can-i --list',
          'kubectl auth can-i --list --as=system:serviceaccount:default:default',
        ],
        check: function (env) {
          return env.ran(/^(kubectl|k)\b(?=.*\bauth\s+can-i\b)(?!.*--as\b)/) &&
            env.ran(/^(kubectl|k)\b(?=.*\bauth\s+can-i\b)(?=.*--as[=\s]+system:serviceaccount:)/);
        },
      },
      {
        id: 'posture',
        title: "Read an ordinary Pod's settings",
        body: "<p>Run a Pod named <code>posture-demo</code> from <code>nginx:1.30</code> without any security settings, wait until it is ready, and print <code>{.spec.containers[0].securityContext}</code> with <code>-o jsonpath</code>.</p>",
        hint: "Use <code>kubectl run</code>, <code>kubectl wait --for=condition=Ready pod/posture-demo</code>, then <code>kubectl get pod posture-demo -o jsonpath='…'</code>.",
        learn: "<p>The jsonpath query prints nothing at all. The securityContext is empty, so no rule limits the user, the files or the Linux rights of this container. Most manifests written without security in mind look exactly like this.</p>",
        solution: [
          'kubectl run posture-demo --image=nginx:1.30',
          'kubectl wait --for=condition=Ready pod/posture-demo --timeout=60s',
          "kubectl get pod posture-demo -o jsonpath='{.spec.containers[0].securityContext}'",
        ],
        check: function (env) {
          return env.podReady('posture-demo', 'default') && env.ran(/^(kubectl|k)\b(?=.*\bposture-demo\b)(?=.*securityContext)/i);
        },
      },
      {
        id: 'root',
        title: "Show it runs as root",
        body: "<p>Run <code>id</code> inside <code>posture-demo</code>, then list <code>/var/run/secrets/kubernetes.io/serviceaccount</code> inside it.</p>",
        hint: "<code>kubectl exec posture-demo -- COMMAND</code> runs one command in the container.",
        learn: "<p><code>id</code> prints <code>uid=0(root) gid=0(root)</code>, so nginx runs as root. The folder holds <code>ca.crt</code>, <code>namespace</code> and <code>token</code>: Kubernetes mounted the ServiceAccount's token into the Pod automatically. Anyone who breaks into this container can use that token to call the API server.</p>",
        solution: [
          'kubectl exec posture-demo -- id',
          'kubectl exec posture-demo -- ls /var/run/secrets/kubernetes.io/serviceaccount',
        ],
        check: function (env) {
          return saw(env, [EXEC, /\bid\b/], /uid=0\b/) && saw(env, [EXEC, /serviceaccount/], /\btoken\b/);
        },
      },
      {
        id: 'netpol',
        title: "Look for NetworkPolicies",
        body: "<p>List the NetworkPolicies in all namespaces.</p>",
        hint: "The short name is <code>netpol</code>, and <code>-A</code> covers every namespace.",
        learn: "<p>The answer is <code>No resources found</code>. Without any NetworkPolicy, every Pod can open a connection to every other Pod on any port. A storefront taken over by an attacker could reach the payments database directly.</p>",
        solution: ['kubectl get networkpolicies -A'],
        check: function (env) {
          return env.ran(/^(kubectl|k)\b(?=.*\bget\s+(netpol|networkpolic(y|ies))\b)(?=.*(\s-A\b|--all-namespaces))/);
        },
      },
    ],
    done: "<p>Done. Your baseline: webhook plugins on but unused, Pod Security only in <code>payments</code>, a full-admin user, Pods running as root with a token, and an open Pod network.</p>",
  });
})();
