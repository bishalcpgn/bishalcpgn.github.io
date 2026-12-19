/* Lab for lesson 02, "Your lab: kubectl and Minikube": start Minikube from nothing and see how kubectl finds it. */
(function () {
  'use strict';

  // A kubectl (or k) command line that contains every pattern, in any order.
  function kubectl() {
    var parts = Array.prototype.slice.call(arguments);
    return new RegExp('^(?:kubectl|k)\\s' + parts.map(function (p) { return '(?=.*' + p.source + ')'; }).join(''));
  }

  KubeSim.defineLab({
    id: 'setup',
    title: 'Start your own cluster',
    intro: 'kubectl and Minikube are installed, but no cluster exists yet.',
    cluster: { started: false },
    tasks: [
      {
        id: 'no-cluster',
        title: 'Try kubectl without a cluster',
        body: '<p>Print the kubectl version with <code>kubectl version --client</code>, then run <code>kubectl get nodes</code>.</p>',
        hint: 'The second command is expected to fail; read the last line of its error.',
        learn: '<p>The version check works because it never contacts a cluster and prints <code>Client Version: v1.37.3</code>. <code>kubectl get nodes</code> needs a cluster, and the kubeconfig names none yet. kubectl falls back to <code>localhost:8080</code>, where nothing answers, so the connection is refused.</p>',
        solution: ['kubectl version --client', 'kubectl get nodes'],
        check: function (env) {
          return env.ran(kubectl(/\bversion\b/, /--client\b/)) && env.ran(kubectl(/\bget\s+(no|nodes?)\b/));
        },
      },
      {
        id: 'start',
        title: 'Start Minikube',
        body: '<p>Start a cluster with the <code>docker</code> driver, <strong>4</strong> CPUs and <strong>4096</strong> MB of memory.</p>',
        hint: 'The command is <code>minikube start</code> with the flags <code>--driver</code>, <code>--cpus</code> and <code>--memory</code>.',
        learn: '<p>Minikube creates a container named <code>minikube</code> that acts as the node, then boots Kubernetes v1.37.3 inside it. It enables two storage add-ons and writes a context to the kubeconfig. The final <code>Done!</code> line says kubectl now points at the new cluster.</p>',
        solution: ['minikube start --driver=docker --cpus=4 --memory=4096'],
        check: function (env) {
          return env.ranOk(/^minikube\s+start\b/) && !!env.get('node', 'minikube');
        },
      },
      {
        id: 'health',
        title: 'Check the cluster\'s health',
        body: '<p>Run <code>minikube status</code>, then list the cluster\'s nodes with kubectl.</p>',
        hint: 'The node list comes from the same kubectl command that failed in the first task.',
        learn: '<p><code>minikube status</code> reports <code>host</code>, <code>kubelet</code> and <code>apiserver</code> as <code>Running</code> and the kubeconfig as <code>Configured</code>. <code>kubectl get nodes</code> now succeeds and shows one node, <code>minikube</code>, with status <code>Ready</code> and role <code>control-plane</code>.</p>',
        solution: ['minikube status', 'kubectl get nodes'],
        check: function (env) {
          return env.ranOk(/^minikube\s+status\b/) && env.output(/minikube\s+Ready\s+control-plane/);
        },
      },
      {
        id: 'contexts',
        title: 'Find out how kubectl found it',
        body: '<p>Print the current kubeconfig context, then list every context.</p>',
        hint: 'Both are subcommands of <code>kubectl config</code>: <code>current-context</code> and <code>get-contexts</code>.',
        learn: '<p>The current context is <code>minikube</code>, which <code>minikube start</code> added. The list has one row, marked with <code>*</code>, pairing the <code>minikube</code> cluster with the <code>minikube</code> user and the <code>default</code> namespace.</p>',
        solution: ['kubectl config current-context', 'kubectl config get-contexts'],
        check: function (env) {
          return env.ranOk(kubectl(/\bconfig\s+current-context\b/)) && env.ranOk(kubectl(/\bconfig\s+get-contexts\b/));
        },
      },
      {
        id: 'addons',
        title: 'Browse the add-ons',
        body: '<p>List Minikube\'s add-ons and find the two that are enabled.</p>',
        hint: 'Add-ons are managed with <code>minikube addons</code>.',
        learn: '<p>Add-ons are optional extras that Minikube can switch on, such as an ingress controller or a metrics server. Only <code>default-storageclass</code> and <code>storage-provisioner</code> are enabled; together they give Pods disk space on request. Later lessons turn on a few more.</p>',
        solution: ['minikube addons list'],
        check: function (env) {
          return env.ranOk(/^minikube\s+addons\s+list\b/);
        },
      },
    ],
    done: '<p>Done. You started a cluster, checked its health and saw that kubectl finds it through a kubeconfig context.</p>',
  });
})();
