/* Lab 14: nodeSelector, taints and tolerations, cordon and drain on a three-node cluster. */
(function () {
  'use strict';

  var DB_HEAD = [
    'apiVersion: apps/v1',
    'kind: Deployment',
    'metadata:',
    '  name: db',
    'spec:',
    '  replicas: 1',
    '  selector:',
    '    matchLabels:',
    '      app: db',
    '  template:',
    '    metadata:',
    '      labels:',
    '        app: db',
    '    spec:',
  ];
  var DB_TAIL = [
    '      containers:',
    '      - name: redis',
    '        image: redis:7',
    '        ports:',
    '        - containerPort: 6379',
  ];
  var DB_YAML = DB_HEAD.concat(['      # TODO: only run on nodes labelled disktype=ssd'], DB_TAIL, ['']).join('\n');
  var DB_FIXED = DB_HEAD.concat(['      nodeSelector:', '        disktype: ssd'], DB_TAIL).join('\n');

  var TRAINER = [
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: trainer',
    'spec:',
    '  nodeSelector:',
    '    kubernetes.io/hostname: minikube-m03   # the GPU node',
    '  containers:',
    '  - name: trainer',
    '    image: busybox:1.37',
    '    command: ["sh", "-c", "echo training the model; sleep 3600"]',
  ];
  var TRAINER_YAML = TRAINER.concat(['']).join('\n');
  var TRAINER_FIXED = TRAINER.concat([
    '  tolerations:',
    '  - key: dedicated',
    '    operator: Equal',
    '    value: gpu',
    '    effect: NoSchedule',
  ]).join('\n');

  function node(env, name) {
    return env.get('node', name) ||
      (env.list('node', '*') || []).filter(function (n) { return n.metadata.name === name; })[0] || null;
  }
  function live(env, ns) {
    return (env.list('pod', ns || 'default') || []).filter(function (p) { return !p.metadata.deletionTimestamp; });
  }
  function podsOn(env, nodeName) {
    return live(env).filter(function (p) { return p.spec && p.spec.nodeName === nodeName; });
  }
  function hasTaint(n, key, value, effect) {
    return !!n && ((n.spec && n.spec.taints) || []).some(function (t) {
      return t.key === key && (t.value || '') === value && t.effect === effect;
    });
  }
  function readyOn(env, selector, nodeName) {
    var pods = env.pods(selector) || [];
    return pods.length > 0 && pods.every(function (p) {
      return p.spec.nodeName === nodeName && env.podReady(p.metadata.name);
    });
  }

  KubeSim.defineLab({
    id: 'scheduling',
    title: 'Scheduling: taints and affinity',
    intro: "Steer Pods across three nodes with labels, taints and tolerations, then drain a node for maintenance, using db.yaml and trainer.yaml.",
    cluster: { nodes: 3 },
    files: {
      'db.yaml': DB_YAML,
      'trainer.yaml': TRAINER_YAML,
    },
    tasks: [
      {
        id: 'nodes',
        title: "Meet the three nodes",
        body: "<p>List the nodes with their labels, then show each node's taints.</p>",
        hint: "Use <code>kubectl get nodes --show-labels</code> and <code>kubectl describe nodes | grep Taints</code>.",
        learn: "<p>The cluster has <code>minikube</code> (the control plane), <code>minikube-m02</code> and <code>minikube-m03</code>. Each node carries built-in labels such as <code>kubernetes.io/hostname=minikube-m02</code>. All three show <code>Taints: &lt;none&gt;</code>, so any Pod may land anywhere.</p>",
        solution: ['kubectl get nodes --show-labels', 'kubectl describe nodes | grep Taints'],
        check: function (env) { return env.ran(/\b(kubectl|k)\b.*\b(get|describe)\s+(nodes?|no)\b/); },
      },
      {
        id: 'pin',
        title: "Pin the database to the SSD node",
        body: "<p>Label <code>minikube-m02</code> with <code>disktype=ssd</code>, add a matching <code>nodeSelector</code> to the Pod template in <code>db.yaml</code>, and apply it.</p>",
        hint: "Replace the TODO line in <code>db.yaml</code> with <code>nodeSelector:</code> and, indented below it, <code>disktype: ssd</code>.",
        learn: "<p>Only <code>minikube-m02</code> has the label, so the filter step removes the other two nodes. In <code>kubectl get pods -o wide</code>, the <code>NODE</code> column for the <code>db</code> Pod shows <code>minikube-m02</code>.</p>",
        solution: [
          'kubectl label node minikube-m02 disktype=ssd',
          "cat <<'EOF' > db.yaml\n" + DB_FIXED + '\nEOF',
          'kubectl apply -f db.yaml',
        ],
        check: function (env) {
          var n = node(env, 'minikube-m02');
          var d = env.get('deployment', 'db');
          var sel = d && d.spec.template.spec.nodeSelector;
          return !!n && (n.metadata.labels || {}).disktype === 'ssd' && !!sel && sel.disktype === 'ssd' &&
            readyOn(env, 'app=db', 'minikube-m02');
        },
      },
      {
        id: 'taint',
        title: "Reserve a node with a taint",
        body: "<p>Taint <code>minikube-m03</code> with <code>dedicated=gpu:NoSchedule</code>, then create a Deployment <code>web</code> from <code>nginx:1.30</code> with 4 replicas.</p>",
        hint: "The taint format is <code>key=value:Effect</code>, and <code>kubectl create deployment</code> accepts <code>--replicas</code>.",
        learn: "<p>No <code>web</code> Pod tolerates the taint, so the scheduler places all four on <code>minikube</code> and <code>minikube-m02</code>. <code>kubectl get pods -o wide</code> shows none on <code>minikube-m03</code>.</p>",
        solution: [
          'kubectl taint node minikube-m03 dedicated=gpu:NoSchedule',
          'kubectl create deployment web --image=nginx:1.30 --replicas=4',
          'kubectl get pods -o wide',
        ],
        check: function (env) {
          var d = env.get('deployment', 'web');
          if (!hasTaint(node(env, 'minikube-m03'), 'dedicated', 'gpu', 'NoSchedule')) return false;
          if (!d || d.spec.replicas !== 4 || !env.ready('deployment', 'web')) return false;
          return (env.pods('app=web') || []).every(function (p) { return p.spec.nodeName !== 'minikube-m03'; });
        },
      },
      {
        id: 'pending',
        title: "Find out why a Pod is Pending",
        body: "<p>Apply <code>trainer.yaml</code>, which must run on <code>minikube-m03</code>, and read why it stays <code>Pending</code>.</p>",
        hint: "The reason is in the Events at the end of <code>kubectl describe pod trainer</code>.",
        learn: "<p>The Pod's nodeSelector allows only <code>minikube-m03</code>, and that node's taint keeps it out. The event reads <code>0/3 nodes are available: 1 node(s) had untolerated taint {dedicated: gpu}, 2 node(s) didn't match Pod's node affinity/selector</code>.</p>",
        solution: ['kubectl apply -f trainer.yaml', 'kubectl describe pod trainer'],
        check: function (env) {
          var p = env.get('pod', 'trainer');
          return !!p && !p.spec.nodeName && (p.status || {}).phase === 'Pending' &&
            env.ran(/\bdescribe\b.*\btrainer\b|\bevents\b/);
        },
      },
      {
        id: 'tolerate',
        title: "Let the trainer in",
        body: "<p>Add a toleration for <code>dedicated=gpu:NoSchedule</code> to <code>trainer.yaml</code> and apply it again.</p>",
        hint: "Add a <code>tolerations:</code> list under <code>spec:</code> with <code>key</code>, <code>operator: Equal</code>, <code>value</code> and <code>effect</code>.",
        learn: "<p>Tolerations may be added to an existing Pod, so <code>apply</code> prints <code>pod/trainer configured</code>. The scheduler retries the Pending Pod, the taint no longer blocks it, and it starts on <code>minikube-m03</code>.</p>",
        solution: [
          "cat <<'EOF' > trainer.yaml\n" + TRAINER_FIXED + '\nEOF',
          'kubectl apply -f trainer.yaml',
        ],
        check: function (env) {
          var p = env.get('pod', 'trainer');
          return !!p && p.spec.nodeName === 'minikube-m03' && env.podReady('trainer') &&
            (p.spec.tolerations || []).some(function (t) { return t.key === 'dedicated'; });
        },
      },
      {
        id: 'drain',
        title: "Drain minikube-m02",
        body: "<p>Drain <code>minikube-m02</code>, then list the Pods with their nodes.</p>",
        hint: "Drain stops at DaemonSet Pods unless it gets <code>--ignore-daemonsets</code>.",
        learn: "<p>The node is cordoned, the DaemonSet Pods <code>kindnet</code> and <code>kube-proxy</code> are skipped, and the other Pods are evicted. New <code>web</code> Pods start on <code>minikube</code>. The new <code>db</code> Pod stays <code>Pending</code>, because no other node has <code>disktype=ssd</code>.</p>",
        solution: ['kubectl drain minikube-m02 --ignore-daemonsets', 'kubectl get pods -o wide'],
        check: function (env) {
          var n = node(env, 'minikube-m02');
          return !!n && n.spec.unschedulable === true && podsOn(env, 'minikube-m02').length === 0 &&
            env.ready('deployment', 'web');
        },
      },
      {
        id: 'uncordon',
        title: "Put the node back in service",
        body: "<p>Make <code>minikube-m02</code> schedulable again and check that <code>db</code> runs there.</p>",
        hint: "The opposite of cordon is <code>kubectl uncordon</code>.",
        learn: "<p>The node reopens and the scheduler retries the Pending <code>db</code> Pod, which starts on <code>minikube-m02</code> within seconds. The <code>web</code> Pods stay on <code>minikube</code>, because Kubernetes never moves running Pods to rebalance.</p>",
        solution: ['kubectl uncordon minikube-m02', 'kubectl get pods -o wide'],
        check: function (env) {
          var n = node(env, 'minikube-m02');
          return !!n && !n.spec.unschedulable && readyOn(env, 'app=db', 'minikube-m02');
        },
      },
    ],
    done: "<p>Done. You pinned, reserved, tolerated and drained, and saw that Pods never move back on their own after uncordon.</p>",
  });
})();
