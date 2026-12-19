/* Lab for lesson 12: health probes and autoscaling. See docs/authoring.md §4. */
(function () {
  'use strict';

  var K = '^(kubectl|k)\\s+';

  var WEB_YAML = [
    'apiVersion: apps/v1',
    'kind: Deployment',
    'metadata:',
    '  name: web',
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
    '      - name: web',
    '        image: nginx:1.30',
    '        ports:',
    '        - containerPort: 80',
    '        readinessProbe:       # ready for traffic?',
    '          httpGet:',
    '            path: /healthz',
    '            port: 80',
    '          periodSeconds: 5',
    '        livenessProbe:        # still alive?',
    '          httpGet:',
    '            path: /',
    '            port: 80',
    '          initialDelaySeconds: 5',
    '          periodSeconds: 10',
    '---',
    'apiVersion: v1',
    'kind: Service',
    'metadata:',
    '  name: web',
    'spec:',
    '  selector:',
    '    app: web',
    '  ports:',
    '  - port: 80',
    '    targetPort: 80',
    '',
  ].join('\n');

  var PHP_YAML = [
    'apiVersion: apps/v1',
    'kind: Deployment',
    'metadata:',
    '  name: php-apache',
    'spec:',
    '  selector:',
    '    matchLabels:',
    '      run: php-apache',
    '  template:',
    '    metadata:',
    '      labels:',
    '        run: php-apache',
    '    spec:',
    '      containers:',
    '      - name: php-apache',
    '        image: registry.k8s.io/hpa-example   # burns CPU on every request',
    '        ports:',
    '        - containerPort: 80',
    '        resources:',
    '          requests:',
    '            cpu: 200m        # the HPA measures usage against this',
    '          limits:',
    '            cpu: 500m',
    '---',
    'apiVersion: v1',
    'kind: Service',
    'metadata:',
    '  name: php-apache',
    'spec:',
    '  selector:',
    '    run: php-apache',
    '  ports:',
    '  - port: 80',
    '',
  ].join('\n');

  function readinessPath(env) {
    var d = env.get('deployment', 'web');
    var c = d && d.spec && d.spec.template && d.spec.template.spec && d.spec.template.spec.containers;
    var probe = c && c[0] && c[0].readinessProbe;
    return probe && probe.httpGet ? probe.httpGet.path : null;
  }

  // Number of Ready endpoints behind a Service, from its EndpointSlices.
  function readyEndpoints(env, service) {
    var slices = env.list('EndpointSlice', 'default', 'kubernetes.io/service-name=' + service) || [];
    return slices.reduce(function (n, s) {
      return n + (s.endpoints || []).filter(function (e) {
        return e.conditions && e.conditions.ready === true;
      }).length;
    }, 0);
  }

  function hpaMatches(hpa) {
    if (!hpa || !hpa.spec) return false;
    var target = null;
    (hpa.spec.metrics || []).forEach(function (m) {
      if (m.type === 'Resource' && m.resource && m.resource.name === 'cpu' && m.resource.target) {
        target = m.resource.target.averageUtilization;
      }
    });
    if (target === null && hpa.spec.targetCPUUtilizationPercentage !== undefined) target = hpa.spec.targetCPUUtilizationPercentage;
    return (hpa.spec.minReplicas || 1) === 1 && hpa.spec.maxReplicas === 5 && Number(target) === 50;
  }

  KubeSim.defineLab({
    id: 'probes-autoscaling',
    title: 'Healthy, ready and scaling',
    intro: "Fix the readiness probe that keeps a web app out of its Service, then autoscale a CPU-hungry app under load.",
    files: {
      'web.yaml': WEB_YAML,
      'php-apache.yaml': PHP_YAML,
    },
    tasks: [
      {
        id: 'deploy',
        title: "Deploy the web app",
        body: "<p>Apply <code>web.yaml</code> and list the Pods with the label <code>app=web</code>, watching READY and RESTARTS.</p>",
        hint: "Run <code>kubectl apply -f web.yaml</code>, then <code>kubectl get pods -l app=web</code> after a few seconds.",
        learn: "<p>The file creates Deployment <code>web</code> with 2 nginx Pods and Service <code>web</code>. After a few seconds both Pods show <code>Running</code> but <code>0/1</code> READY with <code>0</code> restarts. The liveness probe on <code>/</code> passes, but the readiness probe on <code>/healthz</code> does not.</p>",
        solution: [
          'cat web.yaml',
          'kubectl apply -f web.yaml',
          'kubectl get pods -l app=web',
        ],
        check: function (env) {
          var running = env.pods('app=web').filter(function (p) { return p.status && p.status.phase === 'Running'; });
          return running.length >= 2 && !!env.get('service', 'web') &&
            env.ran(new RegExp(K + 'get\\s+(pods?|po|all)\\b'));
        },
      },
      {
        id: 'diagnose',
        title: "Find out why there is no traffic",
        body: "<p>Describe the EndpointSlice of Service <code>web</code>, then describe the <code>web</code> Pods to find the failing probe.</p>",
        hint: "Use <code>kubectl describe endpointslice -l kubernetes.io/service-name=web</code> and <code>kubectl describe pod -l app=web</code>.",
        learn: "<p>The EndpointSlice lists both Pod addresses with <code>Ready: false</code>, so the Service sends them nothing. The Pod Events show <code>Readiness probe failed: HTTP probe failed with statuscode: 404</code>: nginx has no page at <code>/healthz</code>.</p>",
        solution: [
          'kubectl describe endpointslice -l kubernetes.io/service-name=web',
          'kubectl describe pod -l app=web',
        ],
        check: function (env) {
          return env.ran(new RegExp(K + '((get|describe)\\s+(endpointslices?|endpoints|ep)\\b|describe\\s+(svc|services?)\\b)')) &&
            env.output(/Readiness probe failed/);
        },
      },
      {
        id: 'fix',
        title: "Fix the readiness probe",
        body: "<p>Change the readiness probe path of Deployment <code>web</code> to <code>/</code> and wait until both endpoints are ready.</p>",
        hint: "Edit the path with <code>kubectl edit deployment web</code>, or patch <code>/spec/template/spec/containers/0/readinessProbe/httpGet/path</code>.",
        learn: "<p>Changing the Pod template starts a rollout, which replaces both Pods. The new Pods get HTTP 200 on <code>/</code>, turn Ready, and <code>kubectl get endpointslices</code> lists their addresses as ready endpoints of the Service.</p>",
        solution: [
          'kubectl patch deployment web --type=json -p=\'[{"op":"replace","path":"/spec/template/spec/containers/0/readinessProbe/httpGet/path","value":"/"}]\'',
          'kubectl rollout status deployment/web',
          'kubectl get endpointslices -l kubernetes.io/service-name=web',
        ],
        check: function (env) {
          var path = readinessPath(env);
          return (path === '/' || path === '/index.html') && env.ready('deployment', 'web') && readyEndpoints(env, 'web') >= 2;
        },
      },
      {
        id: 'metrics',
        title: "Turn on metrics-server",
        body: "<p>Enable the <code>metrics-server</code> addon, wait until its Deployment in <code>kube-system</code> is Available, then run <code>kubectl top pods</code>.</p>",
        hint: "Run <code>minikube addons enable metrics-server</code>; if <code>kubectl top</code> says <code>metrics not available yet</code>, wait a minute and try again.",
        learn: "<p>Minikube installs metrics-server v0.9.0 in <code>kube-system</code>. It collects usage from the kubelet about once a minute, so the first <code>kubectl top</code> often fails. Later it prints each Pod's CPU, such as <code>0m</code>, and memory, such as <code>5Mi</code>.</p>",
        solution: [
          'minikube addons enable metrics-server',
          'kubectl wait --for=condition=Available deployment/metrics-server -n kube-system --timeout=120s',
          'kubectl top pods',
        ],
        check: function (env) {
          return env.ready('deployment', 'metrics-server', 'kube-system') && env.ran(new RegExp(K + 'top\\s+(pods?|po|nodes?|no)\\b'));
        },
      },
      {
        id: 'autoscale',
        title: "Autoscale the php-apache app",
        body: "<p>Apply <code>php-apache.yaml</code>, then create an autoscaler for Deployment <code>php-apache</code> with a 50% CPU target and 1 to 5 replicas.</p>",
        hint: "Use <code>kubectl autoscale deployment php-apache --cpu=50%</code> with <code>--min</code> and <code>--max</code>.",
        learn: "<p>The HPA now checks the Deployment every 15 seconds. At first <code>kubectl get hpa</code> shows <code>cpu: &lt;unknown&gt;/50%</code> because no metrics have arrived. About a minute later it settles near <code>cpu: 1%/50%</code> with 1 replica.</p>",
        solution: [
          'cat php-apache.yaml',
          'kubectl apply -f php-apache.yaml',
          'kubectl rollout status deployment/php-apache',
          'kubectl autoscale deployment php-apache --cpu=50% --min=1 --max=5',
          'kubectl get hpa',
        ],
        check: function (env) {
          return env.ready('deployment', 'php-apache') && hpaMatches(env.get('hpa', 'php-apache'));
        },
      },
      {
        id: 'load',
        title: "Generate load and watch it scale",
        body: "<p>Run a Pod named <code>load-generator</code> from <code>busybox:1.37</code> that requests <code>http://php-apache</code> in an endless loop, then watch the HPA until REPLICAS grows past 1.</p>",
        hint: "Use <code>kubectl run load-generator --image=busybox:1.37 --restart=Never -- /bin/sh -c \"while true; do wget -q -O- http://php-apache; done\"</code>, then <code>kubectl get hpa php-apache -w</code>.",
        learn: "<p>Every request makes the PHP app burn CPU, so usage climbs far above the 50% target. Within about 30 seconds the HPA raises the replica count, here to the maximum of 5. With 5 Pods the target still reads about <code>101%/50%</code>, because <code>maxReplicas</code> stops further growth.</p>",
        solution: [
          'kubectl run load-generator --image=busybox:1.37 --restart=Never -- /bin/sh -c "while true; do wget -q -O- http://php-apache; done"',
          'kubectl get hpa php-apache -w',
        ],
        // State-based so the task ticks while the learner is still watching with -w.
        check: function (env) {
          var d = env.get('deployment', 'php-apache');
          var hpa = env.get('hpa', 'php-apache');
          var wanted = hpa && hpa.status ? Math.max(hpa.status.desiredReplicas || 0, hpa.status.currentReplicas || 0) : 0;
          var scaled = !!d && !!d.spec && d.spec.replicas > 1 && wanted > 1;
          var loading = !!env.get('pod', 'load-generator') ||
            env.ran(/(^|[;&|]\s*)(kubectl|k)\s+(run|create)\b.*\b(busybox|wget|curl)\b/);
          return scaled && loading;
        },
      },
    ],
    done: "<p>Done. You fixed a readiness probe that blocked all traffic and watched an autoscaler add Pods as CPU climbed.</p>",
  });
})();
