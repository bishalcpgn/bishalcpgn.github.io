/* Lab for lesson 01, "Why Kubernetes?": meet the cluster, declare a desired state, watch it heal. */
(function () {
  'use strict';

  // A kubectl (or k) command line that contains every pattern, in any order.
  function kubectl() {
    var parts = Array.prototype.slice.call(arguments);
    return new RegExp('^(?:kubectl|k)\\s' + parts.map(function (p) { return '(?=.*' + p.source + ')'; }).join(''));
  }

  function allReady(env, pods) {
    return pods.every(function (p) { return env.podReady(p.metadata.name); });
  }

  KubeSim.defineLab({
    id: 'why-kubernetes',
    title: 'Meet your cluster',
    intro: 'A ready Minikube cluster. Five short tasks, each checked automatically.',
    tasks: [
      {
        id: 'nodes',
        title: "Look at the cluster",
        body: "<p>List the nodes in the cluster, then show where the control plane runs.</p>",
        hint: "Run <code>kubectl get nodes</code>, then <code>kubectl cluster-info</code>.",
        learn: "<p>Minikube has one node, <code>minikube</code>. It runs the control plane, which makes decisions, and the applications. <code>Ready</code> means the node is healthy.</p>",
        solution: ['kubectl get nodes', 'kubectl cluster-info'],
        check: function (env) {
          return env.ran(kubectl(/\bget\s+(no|nodes?)\b/)) && env.ran(kubectl(/\bcluster-info\b/));
        },
      },
      {
        id: 'system-pods',
        title: "See what Kubernetes runs for itself",
        body: "<p>List the Pods in <strong>all</strong> namespaces.</p>",
        hint: "Add <code>-A</code> to <code>kubectl get pods</code>.",
        learn: "<p>Kubernetes runs its own parts as Pods in the <code>kube-system</code> namespace. Among them: <code>kube-apiserver</code> answers every kubectl command, <code>etcd</code> stores the cluster's data and <code>kube-controller-manager</code> runs the reconciliation loops.</p>",
        solution: ['kubectl get pods -A'],
        check: function (env) {
          return env.ran(kubectl(/\bget\s+(po|pods?)\b/, /(\s-A\b|--all-namespaces)/));
        },
      },
      {
        id: 'declare',
        title: "Declare three web servers",
        body: "<p>Create a Deployment named <code>web</code> with <strong>3</strong> replicas of the image <code>nginx:1.30</code>.</p>",
        hint: "Use <code>kubectl create deployment</code> with <code>--image</code> and <code>--replicas</code>.",
        learn: "<p>This command only records the desired state: three copies of nginx. Controllers then create the Pods, and the node downloads the image and starts the containers.</p>",
        solution: ['kubectl create deployment web --image=nginx:1.30 --replicas=3'],
        check: function (env) {
          var d = env.get('deployment', 'web');
          return !!d && d.spec.replicas === 3 &&
            d.spec.template.spec.containers.some(function (c) { return c.image === 'nginx:1.30'; });
        },
      },
      {
        id: 'actual',
        title: "Check the actual state",
        body: "<p>Check the <code>web</code> Deployment until READY shows <code>3/3</code>.</p>",
        hint: "Run <code>kubectl get deployment web</code>. If it shows fewer than 3, wait a few seconds and run it again.",
        learn: "<p><code>3/3</code> means three copies are ready out of three wanted. A moment after creation it may show <code>0/3</code> while the image downloads. The gap closes on its own.</p>",
        solution: ['kubectl get deployment web'],
        check: function (env) {
          return env.ran(kubectl(/\bget\s+(deploy|deployments?|deployments?\.apps|all)\b/)) && env.ready('deployment', 'web');
        },
      },
      {
        id: 'heal',
        title: "Delete a Pod and watch it return",
        body: "<p>Delete <strong>one</strong> <code>web</code> Pod, then list the Pods again.</p>",
        hint: "Run <code>kubectl get pods</code>, copy one name that starts with <code>web-</code>, then run <code>kubectl delete pod &lt;name&gt;</code>.",
        learn: "<p>The desired state still says three, so a controller creates a replacement right away. The new Pod has a different name and a young AGE. This is the reconciliation loop at work.</p>",
        solution: ['kubectl delete $(kubectl get pods -l app=web -o name | head -n 1)', 'kubectl get pods -l app=web'],
        check: function (env) {
          var pods = env.pods('app=web');
          return env.ran(kubectl(/\bdelete\b/, /\b(po|pods?)\b/)) && pods.length === 3 && allReady(env, pods);
        },
      },
    ],
    done: '<p>Done. You declared a desired state and watched Kubernetes defend it: observe, compare, act.</p>',
  });
})();
