/* Lab for lesson 05, "Deployments": the Deployment > ReplicaSet > Pod chain, self-healing and scaling. */
(function () {
  'use strict';

  // A kubectl (or k) command line that contains every pattern, in any order.
  function kubectl() {
    var parts = Array.prototype.slice.call(arguments);
    return new RegExp('^(?:kubectl|k)\\s' + parts.map(function (p) { return '(?=.*' + p.source + ')'; }).join(''));
  }

  function replicas(env) {
    var d = env.get('deployment', 'web');
    return d ? d.spec.replicas : null;
  }

  function allReady(env, pods) {
    return pods.every(function (p) { return env.podReady(p.metadata.name); });
  }

  KubeSim.defineLab({
    id: 'deployments',
    title: 'Self-healing and scaling',
    intro: "A fresh Minikube cluster, ready for your first Deployment.",
    tasks: [
      {
        id: 'create',
        title: 'Create a Deployment',
        body: "<p>Create a Deployment named <code>web</code> with <strong>3</strong> replicas of <code>nginx:1.30</code> and wait until READY shows <code>3/3</code>.</p>",
        hint: "Use <code>kubectl create deployment</code> with <code>--image</code> and <code>--replicas</code>, then <code>kubectl get deployment web</code>.",
        learn: "<p>The Deployment controller created a ReplicaSet, and the ReplicaSet created three Pods. Right after creation READY shows <code>0/3</code>; a few seconds later all three are ready and it shows <code>3/3</code>.</p>",
        solution: ['kubectl create deployment web --image=nginx:1.30 --replicas=3', 'kubectl get deployment web'],
        check: function (env) {
          var d = env.get('deployment', 'web');
          return !!d && d.spec.replicas === 3 &&
            d.spec.template.spec.containers.some(function (c) { return c.image === 'nginx:1.30'; }) &&
            env.ready('deployment', 'web');
        },
      },
      {
        id: 'chain',
        title: 'Follow the chain to the Pods',
        body: "<p>List the ReplicaSets, then list the Pods with their labels.</p>",
        hint: "<code>kubectl get replicasets</code>, then <code>kubectl get pods --show-labels</code>.",
        learn: "<p>There is one ReplicaSet, such as <code>web-757b6975cc</code>, with <code>DESIRED</code>, <code>CURRENT</code> and <code>READY</code> all at 3. Every Pod name starts with the ReplicaSet's name, and every Pod carries the labels <code>app=web</code> and <code>pod-template-hash=757b6975cc</code>.</p>",
        solution: ['kubectl get replicasets', 'kubectl get pods --show-labels'],
        check: function (env) {
          return env.ran(kubectl(/\bget\s+(\S*\b(rs|replicasets?)\b|all\b)/)) &&
            env.ran(kubectl(/\bget\s+\S*\b(po|pods?)\b/, /--show-labels\b/));
        },
      },
      {
        id: 'heal',
        title: "Delete a Pod, watch it return",
        body: "<p>Delete one <code>web</code> Pod, then list the Pods again with <code>-o wide</code>.</p>",
        hint: "Copy a Pod name from <code>kubectl get pods</code> into <code>kubectl delete pod</code>.",
        learn: "<p>The ReplicaSet counted two Pods where three were wanted and created a new one at once. The replacement has the same prefix but a new suffix, a new IP address and an AGE of a second or two.</p>",
        solution: ['kubectl delete $(kubectl get pods -l app=web -o name | head -n 1)', 'kubectl get pods -l app=web -o wide'],
        check: function (env) {
          var pods = env.pods('app=web');
          return env.ran(kubectl(/\bdelete\b/, /\b(po|pods?)\b/)) && pods.length === 3 && allReady(env, pods);
        },
      },
      {
        id: 'scale-up',
        title: 'Scale up to 5',
        body: "<p>Scale <code>web</code> to <strong>5</strong> replicas and wait until all five are ready.</p>",
        hint: "<code>kubectl scale deployment web</code> takes a <code>--replicas</code> count.",
        learn: "<p>The Deployment raised its ReplicaSet's count to 5, and the ReplicaSet created two more Pods. The three original Pods kept running, and READY reached <code>5/5</code>.</p>",
        solution: ['kubectl scale deployment web --replicas=5', 'kubectl get deployment web'],
        check: function (env) {
          return replicas(env) === 5 && env.ready('deployment', 'web');
        },
      },
      {
        id: 'scale-down',
        title: 'Scale down to 2',
        body: "<p>Scale <code>web</code> down to <strong>2</strong> replicas, then list the Pods.</p>",
        hint: "The same command with a smaller number; list the Pods straight away to catch the <code>Terminating</code> ones.",
        learn: "<p>The ReplicaSet removed three Pods, here the newest ones, which showed <code>Terminating</code> while nginx shut down. The two oldest Pods kept running untouched.</p>",
        solution: ['kubectl scale deployment web --replicas=2', 'kubectl get pods -l app=web'],
        check: function (env) {
          return replicas(env) === 2 && env.ready('deployment', 'web') && env.pods('app=web').length === 2;
        },
      },
      {
        id: 'events',
        title: 'Read the scaling history',
        body: "<p>Describe the <code>web</code> Deployment and read its events.</p>",
        hint: "Run <code>kubectl describe deployment web</code> and look at the bottom.",
        learn: "<p>Each change appears as a <code>ScalingReplicaSet</code> event from the <code>deployment-controller</code>: from 0 to 3, from 3 to 5 and from 5 to 2. Deleting a Pod left no event here, because the ReplicaSet repaired it without any change to the Deployment.</p>",
        solution: ['kubectl describe deployment web'],
        check: function (env) {
          return env.output(/Scaled down replica set web-/);
        },
      },
    ],
    done: "<p>Done. You traced a Deployment to its Pods, watched it replace one and scaled it by changing one number.</p>",
  });
})();
