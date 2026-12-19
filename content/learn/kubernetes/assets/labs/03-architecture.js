/* Lab for lesson 03, "How a cluster works": find every architecture component on a live cluster. */
(function () {
  'use strict';

  // A kubectl (or k) command line that contains every pattern, in any order.
  function kubectl() {
    var parts = Array.prototype.slice.call(arguments);
    return new RegExp('^(?:kubectl|k)\\s' + parts.map(function (p) { return '(?=.*' + p.source + ')'; }).join(''));
  }

  KubeSim.defineLab({
    id: 'architecture',
    title: 'Tour the cluster',
    intro: 'A Minikube cluster with a Deployment named <code>api</code> that runs two Pods.',
    setup: function (env) {
      env.apply([
        'apiVersion: apps/v1',
        'kind: Deployment',
        'metadata:',
        '  name: api',
        '  labels:',
        '    app: api',
        'spec:',
        '  replicas: 2',
        '  selector:',
        '    matchLabels:',
        '      app: api',
        '  template:',
        '    metadata:',
        '      labels:',
        '        app: api',
        '    spec:',
        '      containers:',
        '      - name: nginx',
        '        image: nginx:1.30',
      ].join('\n'));
    },
    tasks: [
      {
        id: 'control-plane',
        title: 'Find the control plane',
        body: '<p>List the Pods in the <code>kube-system</code> namespace.</p>',
        hint: 'Choose a namespace with <code>-n kube-system</code>.',
        learn: '<p>Four Pods end in <code>-minikube</code>: <code>etcd</code>, <code>kube-apiserver</code>, <code>kube-controller-manager</code> and <code>kube-scheduler</code>. These are the control plane, run as static Pods. The others, such as <code>coredns</code> and <code>kube-proxy</code>, are helpers that every cluster runs.</p>',
        solution: ['kubectl get pods -n kube-system'],
        check: function (env) {
          return env.ran(kubectl(/\bget\s+(po|pods?)\b/, /((-n|--namespace)[=\s]*kube-system\b|\s-A\b|--all-namespaces)/));
        },
      },
      {
        id: 'readyz',
        title: 'Check the API server\'s health',
        body: '<p>Read the API server\'s <code>/readyz?verbose</code> page.</p>',
        hint: 'Run <code>kubectl get --raw=\'/readyz?verbose\'</code>; the quotes keep the shell away from the <code>?</code>.',
        learn: '<p>The API server runs a list of self-checks and prints one <code>[+]… ok</code> line for each. The line <code>[+]etcd ok</code> shows it can reach the database. The last line, <code>readyz check passed</code>, means it is ready to serve requests.</p>',
        solution: ["kubectl get --raw='/readyz?verbose'"],
        check: function (env) {
          return env.output(/readyz check passed/);
        },
      },
      {
        id: 'schedule',
        title: 'Run a Pod and find its node',
        body: '<p>Run a Pod named <code>web</code> from <code>nginx:1.30</code>, then list it with <code>-o wide</code>.</p>',
        hint: 'Start it with <code>kubectl run web --image=nginx:1.30</code>.',
        learn: '<p>The API server stored the Pod, the scheduler chose a node and the kubelet started the container. The wide output shows the Pod\'s own IP address, such as <code>10.244.0.5</code>, and <code>NODE</code> reads <code>minikube</code>, the only node there is.</p>',
        solution: ['kubectl run web --image=nginx:1.30', 'kubectl get pod web -o wide'],
        check: function (env) {
          return env.podReady('web') && env.ran(kubectl(/\bget\s+(po|pods?)\b/, /(-o|--output)[=\s]*wide\b/));
        },
      },
      {
        id: 'scheduled-event',
        title: 'Read the scheduler\'s decision',
        body: '<p>Show the details of <code>web</code> and find the event in which it was assigned to a node.</p>',
        hint: 'Events sit at the bottom of <code>kubectl describe pod web</code>.',
        learn: '<p>The first event, <code>Scheduled</code>, comes from <code>default-scheduler</code> and reads <code>Successfully assigned default/web to minikube</code>. The next three, <code>Pulled</code>, <code>Created</code> and <code>Started</code>, come from the <code>kubelet</code>. Each component leaves its own record of what it did.</p>',
        solution: ['kubectl describe pod web'],
        check: function (env) {
          return env.output(/Successfully assigned default\/web to minikube/);
        },
      },
      {
        id: 'reconcile',
        title: 'Watch a controller close a gap',
        body: '<p>Delete both Pods with the label <code>app=api</code> in one command, then list them again.</p>',
        hint: '<code>kubectl delete pods</code> accepts a label selector with <code>-l app=api</code>.',
        learn: '<p>The desired state still asks for two Pods, so a controller in the controller manager created two new ones at once. Their names end differently and their AGE is only a few seconds. Nobody had to recreate them by hand.</p>',
        solution: ['kubectl delete pods -l app=api', 'kubectl get pods -l app=api'],
        check: function (env) {
          var pods = env.pods('app=api');
          return env.ran(kubectl(/\bdelete\b/, /\b(po|pods?)\b/, /\bapi\b/)) && pods.length === 2 &&
            pods.every(function (p) { return env.podReady(p.metadata.name); });
        },
      },
      {
        id: 'node',
        title: 'Look inside the node',
        body: '<p>Open a shell on the node with <code>minikube ssh</code>, list <code>/etc/kubernetes/manifests</code>, run <code>sudo crictl ps</code>, then <code>exit</code>.</p>',
        hint: '<code>ls</code> lists a folder, and <code>crictl</code> talks to the node\'s container runtime.',
        learn: '<p>The folder holds four files, <code>etcd.yaml</code>, <code>kube-apiserver.yaml</code>, <code>kube-controller-manager.yaml</code> and <code>kube-scheduler.yaml</code>: the static Pods the kubelet starts on its own. <code>crictl ps</code> lists every running container on the node, from <code>web</code> and the <code>api</code> copies to the control plane itself.</p>',
        solution: ['minikube ssh', 'ls /etc/kubernetes/manifests', 'sudo crictl ps', 'exit'],
        check: function (env) {
          return env.output(/kube-apiserver\.yaml/) && env.ranOk(/^sudo\s+crictl\s+ps\b/) && env.output(/CONTAINER\s+IMAGE\s+CREATED/);
        },
      },
    ],
    done: '<p>Done. You found the control plane, read its health and traced a Pod from the scheduler to a container on the node.</p>',
  });
})();
