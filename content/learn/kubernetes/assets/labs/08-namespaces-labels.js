/* Lab for lesson 08: namespaces, labels and selectors. See docs/authoring.md §4. */
(function () {
  'use strict';

  var K = '^(kubectl|k)\\s+';

  function labelsOf(env, name, ns) {
    var pod = env.get('pod', name, ns);
    return pod && pod.metadata ? pod.metadata.labels || {} : null;
  }

  function hasLabels(labels, want) {
    if (!labels) return false;
    return Object.keys(want).every(function (k) { return labels[k] === want[k]; });
  }

  // Namespace of the current kubeconfig context (docs/engine.md §5.3), or null if unknown.
  function contextNamespace(env) {
    var kc = env.world && env.world.kubeconfig;
    if (!kc || !kc.contexts) return null;
    var current = kc['current-context'];
    var ctx = kc.contexts.filter(function (c) { return c.name === current; })[0];
    if (!ctx) return null;
    return (ctx.context && ctx.context.namespace) || 'default';
  }

  // "kubectl get pods ... -l <selector>" in either style; tolerant of -l/--selector, quotes and flag order.
  var GET_PODS = K + 'get\\s+(pods?|po|all)\\b.*\\s(-l|--selector)[=\\s]*[\'"]?';
  var EQUALITY = new RegExp(GET_PODS + '[A-Za-z][\\w./-]*\\s*(==?|!=)\\s*[\\w.-]');
  var SET_IN = new RegExp(GET_PODS + '[^\'"]*\\b(in|notin)\\s*\\(');
  var SET_NOT = new RegExp(GET_PODS + '[^\'"]*!\\s*[A-Za-z]');
  var SET_EXISTS = new RegExp(GET_PODS + '[A-Za-z][\\w./-]*[\'"]?(\\s|$)');

  KubeSim.defineLab({
    id: 'namespaces-labels',
    title: 'Organise a shared cluster',
    intro: 'A ready Minikube cluster that one team will share for development and production.',
    tasks: [
      {
        id: 'namespaces',
        title: 'Create dev and prod',
        body: '<p>Create the namespaces <code>dev</code> and <code>prod</code>, then list all namespaces.</p>',
        hint: 'Run <code>kubectl create namespace NAME</code> once per name, then <code>kubectl get namespaces</code>.',
        learn: '<p>Each command added one Namespace object, and kubectl printed <code>namespace/dev created</code>. The list shows six namespaces with <code>STATUS Active</code>: your two, plus <code>default</code>, <code>kube-node-lease</code>, <code>kube-public</code> and <code>kube-system</code>.</p>',
        solution: [
          'kubectl create namespace dev',
          'kubectl create namespace prod',
          'kubectl get namespaces',
        ],
        check: function (env) {
          return !!env.get('namespace', 'dev') && !!env.get('namespace', 'prod');
        },
      },
      {
        id: 'run',
        title: 'Run Pods in both namespaces',
        body: '<p>Run a Pod <code>web</code> from <code>nginx:1.30</code> in both <code>dev</code> and <code>prod</code>, and a Pod <code>cache</code> from <code>redis:7.4</code> in <code>dev</code>.</p>',
        hint: 'Add <code>-n dev</code> or <code>-n prod</code> to <code>kubectl run web --image=nginx:1.30</code>.',
        learn: '<p>Both <code>web</code> Pods were accepted because each name is unique inside its own namespace. kubectl run also gave each Pod a label, <code>run=web</code> or <code>run=cache</code>. The node pulled the two images and started the containers.</p>',
        solution: [
          'kubectl run web --image=nginx:1.30 -n dev',
          'kubectl run web --image=nginx:1.30 -n prod',
          'kubectl run cache --image=redis:7.4 -n dev',
        ],
        check: function (env) {
          return env.podReady('web', 'dev') && env.podReady('web', 'prod') && env.podReady('cache', 'dev');
        },
      },
      {
        id: 'all-namespaces',
        title: 'List Pods in every namespace',
        body: '<p>Run <code>kubectl get pods</code>, then list the Pods of every namespace in one command.</p>',
        hint: 'Add <code>-A</code>, short for <code>--all-namespaces</code>.',
        learn: '<p>The first command looked only in <code>default</code> and printed <code>No resources found in default namespace.</code> With <code>-A</code>, a <code>NAMESPACE</code> column appears, showing your three Pods next to the <code>kube-system</code> Pods that run Kubernetes itself.</p>',
        solution: [
          'kubectl get pods',
          'kubectl get pods -A',
        ],
        check: function (env) {
          return env.ran(new RegExp(K + 'get\\b(?=.*\\s(-A|--all-namespaces)\\b)(?=.*\\s(pods?|po|all)\\b)'));
        },
      },
      {
        id: 'label',
        title: 'Label the shop Pods',
        body: '<p>Label all three Pods <code>app=shop</code>, plus <code>tier=frontend</code> on both <code>web</code> Pods, <code>tier=backend</code> on <code>cache</code>, and <code>env</code> set to the Pod\'s namespace (<code>dev</code> or <code>prod</code>).</p>',
        hint: '<code>kubectl label pod NAME -n NAMESPACE key=value key2=value2</code> adds several labels in one command.',
        learn: '<p>Each command added labels to the Pod\'s metadata and printed <code>pod/web labeled</code>. The Pods themselves did not restart. <code>--show-labels</code> lists them all, for example <code>app=shop,env=dev,run=web,tier=frontend</code>.</p>',
        solution: [
          'kubectl label pod web -n dev app=shop tier=frontend env=dev',
          'kubectl label pod cache -n dev app=shop tier=backend env=dev',
          'kubectl label pod web -n prod app=shop tier=frontend env=prod',
          'kubectl get pods -A -l app=shop --show-labels',
        ],
        check: function (env) {
          return hasLabels(labelsOf(env, 'web', 'dev'), { app: 'shop', tier: 'frontend', env: 'dev' }) &&
            hasLabels(labelsOf(env, 'cache', 'dev'), { app: 'shop', tier: 'backend', env: 'dev' }) &&
            hasLabels(labelsOf(env, 'web', 'prod'), { app: 'shop', tier: 'frontend', env: 'prod' });
        },
      },
      {
        id: 'select',
        title: 'Select with both styles',
        body: '<p>Across all namespaces, list the Pods with <code>tier=frontend</code>, then the Pods whose tier is <code>frontend</code> or <code>backend</code> using <code>in</code>.</p>',
        hint: 'Equality is <code>-l key=value</code>; the set style is <code>-l \'key in (a,b)\'</code> in single quotes.',
        learn: '<p>The API server returned only the Pods whose labels matched. The first query found the two <code>web</code> Pods. The second found all three, because <code>in</code> accepts any value from the list.</p>',
        solution: [
          'kubectl get pods -A -l tier=frontend',
          "kubectl get pods -A -l 'tier in (frontend,backend)'",
        ],
        check: function (env) {
          return env.ran(EQUALITY) && (env.ran(SET_IN) || env.ran(SET_NOT) || env.ran(SET_EXISTS));
        },
      },
      {
        id: 'quarantine',
        title: 'Quarantine the prod web Pod',
        body: '<p>In <code>prod</code>, change the <code>web</code> Pod\'s label to <code>app=quarantine</code>, remove its <code>tier</code> label, then list the Pods with <code>app=shop</code> in all namespaces.</p>',
        hint: 'Changing an existing label needs <code>--overwrite</code>, and a trailing minus such as <code>tier-</code> removes one.',
        learn: '<p>kubectl printed <code>pod/web labeled</code>, then <code>pod/web unlabeled</code>. The Pod is still running, but the <code>app=shop</code> query now finds only the two <code>dev</code> Pods. A Service selecting <code>app=shop</code> would stop sending it traffic in the same way.</p>',
        solution: [
          'kubectl label pod web -n prod app=quarantine --overwrite',
          'kubectl label pod web -n prod tier-',
          'kubectl get pods -A -l app=shop',
        ],
        check: function (env) {
          var labels = labelsOf(env, 'web', 'prod');
          return !!labels && labels.app === 'quarantine' && !Object.prototype.hasOwnProperty.call(labels, 'tier');
        },
      },
      {
        id: 'default-namespace',
        title: 'Make dev your default namespace',
        body: '<p>Set <code>dev</code> as the namespace of the current context, then run <code>kubectl get pods</code> without <code>-n</code>.</p>',
        hint: 'The command is <code>kubectl config set-context --current --namespace=dev</code>.',
        learn: '<p>kubectl changed only its own settings file and printed <code>Context &quot;minikube&quot; modified.</code> Nothing changed in the cluster. <code>kubectl get pods</code> now lists <code>cache</code> and <code>web</code> from <code>dev</code>, and <code>kubectl config get-contexts</code> shows <code>dev</code> in the NAMESPACE column.</p>',
        solution: [
          'kubectl config set-context --current --namespace=dev',
          'kubectl get pods',
        ],
        check: function (env) {
          var ns = contextNamespace(env);
          if (ns !== null) return ns === 'dev';
          return env.ranOk(new RegExp(K + 'config\\s+set-context\\b.*--namespace[=\\s]+dev\\b'));
        },
      },
    ],
    done: '<p>Done. You divided the cluster into namespaces, found Pods by their labels and took one out of service without deleting it.</p>',
  });
})();
