/* Lab for lesson 06, "Services": expose a Deployment, reach it by DNS and by NodePort, watch endpoints. */
(function () {
  'use strict';

  // A kubectl (or k) command line that contains every pattern, in any order.
  function kubectl() {
    var parts = Array.prototype.slice.call(arguments);
    return new RegExp('^(?:kubectl|k)\\s' + parts.map(function (p) { return '(?=.*' + p.source + ')'; }).join(''));
  }

  // Number of ready addresses behind a Service, from its EndpointSlices (or the legacy Endpoints object).
  function readyEndpoints(env, svc) {
    var slices = env.list('EndpointSlice', 'default', 'kubernetes.io/service-name=' + svc) || [];
    if (slices.length) {
      return slices.reduce(function (n, s) {
        return n + (s.endpoints || []).filter(function (e) {
          return !e.conditions || e.conditions.ready !== false;
        }).length;
      }, 0);
    }
    var ep = env.get('Endpoints', svc);
    return ep ? (ep.subsets || []).reduce(function (n, s) { return n + (s.addresses || []).length; }, 0) : 0;
  }

  KubeSim.defineLab({
    id: 'services',
    title: 'One stable address',
    intro: "A Deployment named <code>web</code> runs two nginx Pods, with no Service yet.",
    setup: function (env) {
      env.apply([
        'apiVersion: apps/v1',
        'kind: Deployment',
        'metadata:',
        '  name: web',
        '  labels:',
        '    app: web',
        'spec:',
        '  replicas: 2',
        '  selector:',
        '    matchLabels:',
        '      app: web',
        '  template:',
        '    metadata:',
        '      labels:',
        '        app: web',
        '    spec:',
        '      containers:',
        '      - name: nginx',
        '        image: nginx:1.30',
        '        ports:',
        '        - containerPort: 80',
      ].join('\n'));
    },
    tasks: [
      {
        id: 'pod-ips',
        title: 'Look at the Pod IPs',
        body: "<p>List the Pods with the label <code>app=web</code> and their IP addresses.</p>",
        hint: "Combine <code>-l app=web</code> with <code>-o wide</code>.",
        learn: "<p>Each Pod has its own address, such as <code>10.244.0.3</code> and <code>10.244.0.4</code>. A replacement Pod would get a different one, so no other program should store these addresses.</p>",
        solution: ['kubectl get pods -l app=web -o wide'],
        check: function (env) {
          return env.ran(kubectl(/\bget\s+(po|pods?)\b/, /(-o|--output)[=\s]*wide\b/));
        },
      },
      {
        id: 'expose',
        title: 'Expose the Deployment',
        body: "<p>Create a ClusterIP Service named <code>web</code> for the Deployment on port <strong>80</strong>.</p>",
        hint: "<code>kubectl expose deployment web</code> copies the selector; set the port with <code>--port</code>.",
        learn: "<p>The new Service has the selector <code>app=web</code>, copied from the Deployment. It received a ClusterIP, such as <code>10.104.2.209</code>, that stays the same for as long as the Service exists.</p>",
        solution: ['kubectl expose deployment web --port=80'],
        check: function (env) {
          var s = env.get('service', 'web');
          return !!s && (s.spec.type || 'ClusterIP') === 'ClusterIP' && !!s.spec.selector &&
            s.spec.selector.app === 'web' && (s.spec.ports || []).some(function (p) { return p.port === 80; });
        },
      },
      {
        id: 'endpoints',
        title: "Inspect the Service and its endpoints",
        body: "<p>Show the Service <code>web</code>, then its EndpointSlices.</p>",
        hint: "EndpointSlices carry the label <code>kubernetes.io/service-name=web</code>.",
        learn: "<p><code>kubectl get service web</code> shows type <code>ClusterIP</code> and port <code>80/TCP</code>. The EndpointSlice lists the same two Pod IPs as the first task, because both Pods match the selector and are ready.</p>",
        solution: ['kubectl get service web', 'kubectl get endpointslices -l kubernetes.io/service-name=web'],
        check: function (env) {
          return env.ran(kubectl(/\bdescribe\s+(svc|services?)(\s+|\/)web\b/)) ||
            env.ran(kubectl(/\bget\s+\S*\b(endpointslices?|ep|endpoints)\b/));
        },
      },
      {
        id: 'dns',
        title: 'Reach the Service by name',
        body: "<p>From a temporary <code>busybox:1.37</code> Pod, fetch <code>http://web</code> with <code>wget -qO-</code>.</p>",
        hint: "Use <code>kubectl run tmp --rm -it --image=busybox:1.37 --restart=Never -- wget -qO- http://web</code>.",
        learn: "<p>Inside the temporary Pod, CoreDNS turned the name <code>web</code> into the Service's ClusterIP, and the Service passed the request to one nginx Pod. The welcome page came back, and <code>--rm</code> deleted the Pod afterwards.</p>",
        solution: ['kubectl run tmp --rm -it --image=busybox:1.37 --restart=Never -- wget -qO- http://web'],
        check: function (env) {
          return env.ran(kubectl(/\brun\b/, /--rm\b/)) && env.output(/Welcome to nginx!/);
        },
      },
      {
        id: 'nodeport',
        title: "Open it to your machine",
        body: "<p>Change the Service type to NodePort with <code>kubectl patch service web -p '{\"spec\":{\"type\":\"NodePort\"}}'</code>, then fetch its URL with <code>curl</code>.</p>",
        hint: "<code>minikube service web --url</code> prints the URL; <code>curl $(minikube service web --url)</code> fetches it.",
        learn: "<p>The Service kept its ClusterIP and gained a node port, so <code>PORT(S)</code> now reads like <code>80:32159/TCP</code>. Minikube printed the node address with that port, such as <code>http://192.168.49.2:32159</code>, and the Web Preview tab shows the same page.</p>",
        solution: ['kubectl patch service web -p \'{"spec":{"type":"NodePort"}}\'', 'minikube service web --url', 'curl $(minikube service web --url)'],
        check: function (env) {
          var s = env.get('service', 'web');
          return !!s && s.spec.type === 'NodePort' && env.ran(/minikube\s+service\s+web\b/) && env.ranOk(/^curl\b/);
        },
      },
      {
        id: 'scale',
        title: "Scale up, watch the endpoints",
        body: "<p>Scale <code>web</code> to <strong>4</strong> replicas, then describe the Service.</p>",
        hint: "<code>kubectl scale deployment web --replicas=4</code>, then <code>kubectl describe service web</code>.",
        learn: "<p>The two new Pods carry the label <code>app=web</code>, so they joined the Service once ready. The <code>Endpoints</code> line now lists four addresses, while the Service's own IP and port stayed the same.</p>",
        solution: ['kubectl scale deployment web --replicas=4', 'kubectl describe service web'],
        check: function (env) {
          var d = env.get('deployment', 'web');
          return !!d && d.spec.replicas === 4 && env.ready('deployment', 'web') && readyEndpoints(env, 'web') === 4;
        },
      },
    ],
    done: "<p>Done. Your Pods sit behind one stable name, reached from inside and outside the cluster, and the endpoints followed the Pods by themselves.</p>",
  });
})();
