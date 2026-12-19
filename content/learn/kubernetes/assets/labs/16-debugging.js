/* Lab 16: a debugging challenge. Setup seeds four broken apps; each task diagnoses and fixes one. */
(function () {
  'use strict';

  function deployment(name, replicas, containerLines) {
    return [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: ' + name,
      'spec:',
      '  replicas: ' + replicas,
      '  selector:',
      '    matchLabels:',
      '      app: ' + name,
      '  template:',
      '    metadata:',
      '      labels:',
      '        app: ' + name,
      '    spec:',
      '      containers:',
    ].concat(containerLines);
  }

  var WEB_YAML = deployment('web', 2, [
    '      - name: nginx',
    '        image: nginx:1.307',
    '        ports:',
    '        - containerPort: 80',
  ]).concat(['']).join('\n');

  var DB_CONTAINER = [
    '      - name: postgres',
    '        image: postgres:16',
    '        ports:',
    '        - containerPort: 5432',
  ];
  var DB_YAML = deployment('db', 1, DB_CONTAINER).concat(['']).join('\n');
  var DB_FIXED = deployment('db', 1, DB_CONTAINER.concat([
    '        env:',
    '        - name: POSTGRES_PASSWORD',
    '          valueFrom:',
    '            secretKeyRef:',
    '              name: db-credentials',
    '              key: POSTGRES_PASSWORD',
  ])).join('\n');

  var REPORT_YAML = deployment('report', 1, [
    '      - name: worker',
    '        image: busybox:1.37',
    '        command: ["sh", "-c", "while true; do echo building report; sleep 30; done"]',
    '        resources:',
    '          requests:',
    '            cpu: "6"',
    '            memory: 64Mi',
  ]).concat(['']).join('\n');

  var API_YAML = deployment('api', 2, [
    '      - name: echo',
    '        image: hashicorp/http-echo:1.0',
    '        args: ["-text=hello from api"]',
    '        ports:',
    '        - containerPort: 5678',
  ]).concat([
    '---',
    'apiVersion: v1',
    'kind: Service',
    'metadata:',
    '  name: api',
    'spec:',
    '  selector:',
    '    app: api-server',
    '  ports:',
    '  - port: 80',
    '    targetPort: 5678',
    '',
  ]).join('\n');

  var SECRET_YAML = [
    'apiVersion: v1',
    'kind: Secret',
    'metadata:',
    '  name: db-credentials',
    'type: Opaque',
    'stringData:',
    '  POSTGRES_PASSWORD: Sh0p-Db-Pa55',
    '',
  ].join('\n');

  // A Deployment with at least one replica, fully rolled out and available.
  function healthy(env, name) {
    var d = env.get('deployment', name);
    return !!d && (d.spec.replicas == null || d.spec.replicas >= 1) && env.ready('deployment', name);
  }

  function usesSecret(d, secretName) {
    return ((d && d.spec.template.spec.containers) || []).some(function (c) {
      var fromEnv = (c.env || []).some(function (e) {
        return e.name === 'POSTGRES_PASSWORD' && e.valueFrom && e.valueFrom.secretKeyRef &&
          e.valueFrom.secretKeyRef.name === secretName;
      });
      var fromEnvFrom = (c.envFrom || []).some(function (e) { return e.secretRef && e.secretRef.name === secretName; });
      return fromEnv || fromEnvFrom;
    });
  }

  function list(env, kind, ns, selector) {
    try { return env.list(kind, ns, selector) || []; } catch (e) { return []; }
  }

  // The Service selects at least one ready Pod, and its endpoints show it.
  function hasEndpoints(env, name) {
    var svc = env.get('service', name);
    var sel = svc && svc.spec && svc.spec.selector;
    if (!sel || !Object.keys(sel).length) return false;
    var selector = Object.keys(sel).map(function (k) { return k + '=' + sel[k]; }).join(',');
    var ready = (env.pods(selector) || []).filter(function (p) { return env.podReady(p.metadata.name); });
    if (!ready.length) return false;
    var slices = list(env, 'endpointslice', 'default', 'kubernetes.io/service-name=' + name);
    if (slices.length) {
      return slices.some(function (s) {
        return (s.endpoints || []).some(function (e) { return !e.conditions || e.conditions.ready !== false; });
      });
    }
    var ep = env.get('endpoints', name);
    return !ep || (ep.subsets || []).some(function (s) { return (s.addresses || []).length > 0; });
  }

  KubeSim.defineLab({
    id: 'debugging',
    title: 'Fix the broken apps',
    intro: "Four shop apps (web, db, report and api) were deployed on Friday and none works; their manifests are in your home directory.",
    files: {
      'web.yaml': WEB_YAML,
      'db.yaml': DB_YAML,
      'report.yaml': REPORT_YAML,
      'api.yaml': API_YAML,
    },
    setup: function (env) {
      return env.apply([SECRET_YAML, WEB_YAML, DB_YAML, REPORT_YAML, API_YAML].join('---\n'));
    },
    tasks: [
      {
        id: 'survey',
        title: "Survey the damage",
        body: "<p>List the Pods and note the READY, STATUS and RESTARTS of each.</p>",
        hint: "Run <code>kubectl get pods</code>.",
        learn: "<p>The <code>web</code> Pods show <code>ImagePullBackOff</code>, <code>db</code> shows <code>CrashLoopBackOff</code> with a rising restart count, and <code>report</code> is <code>Pending</code>. The <code>api</code> Pods look healthy at <code>1/1 Running</code>; their problem sits in the Service, which this list does not show.</p>",
        solution: ['kubectl get pods'],
        check: function (env) { return env.ran(/\b(kubectl|k)\b.*\bget\s+(pods?|po|all|deployments?|deploy)\b/); },
      },
      {
        id: 'web',
        title: "Fix the web Deployment",
        body: "<p>Find out why the <code>web</code> Pods never start, then change the Deployment to the image <code>nginx:1.30</code> so both replicas run.</p>",
        hint: "Read the Events in <code>kubectl describe pod -l app=web</code>, then use <code>kubectl set image</code>.",
        learn: "<p>The Events show <code>Failed to pull image \"nginx:1.307\"</code> with <code>manifest unknown</code>: that tag does not exist. <code>kubectl set image deployment/web nginx=nginx:1.30</code> starts a rollout, and the new Pods download the right image and start.</p>",
        solution: ['kubectl describe pod -l app=web', 'kubectl set image deployment/web nginx=nginx:1.30'],
        check: function (env) { return healthy(env, 'web'); },
      },
      {
        id: 'db',
        title: "Fix the db Deployment",
        body: "<p>Find out what <code>db</code> says before it crashes, then give its container the variable it needs from the Secret <code>db-credentials</code>, key <code>POSTGRES_PASSWORD</code>.</p>",
        hint: "Run <code>kubectl logs -l app=db --previous</code>, then add an <code>env</code> entry with <code>valueFrom.secretKeyRef</code> to <code>db.yaml</code> and apply it.",
        learn: "<p>The crashed run printed <code>Database is uninitialized and superuser password is not specified</code>. After the apply, the Deployment creates a new Pod, and the kubelet reads the password from the Secret into the container's environment. PostgreSQL starts and the restarts stop.</p>",
        solution: [
          'kubectl logs -l app=db --previous',
          "cat <<'EOF' > db.yaml\n" + DB_FIXED + '\nEOF',
          'kubectl apply -f db.yaml',
        ],
        check: function (env) { return healthy(env, 'db') && usesSecret(env.get('deployment', 'db'), 'db-credentials'); },
      },
      {
        id: 'report',
        title: "Fix the report Deployment",
        body: "<p>Find the scheduler's reason for the Pending <code>report</code> Pod, then lower its CPU request to <code>250m</code>.</p>",
        hint: "Read the Events in <code>kubectl describe pod -l app=report</code>, then use <code>kubectl set resources</code> with <code>--requests</code>.",
        learn: "<p>The <code>FailedScheduling</code> event says <code>0/1 nodes are available: 1 Insufficient cpu</code>: the Pod asked for 6 CPUs, more than the node has. With a request of <code>250m</code>, a quarter of a CPU, the scheduler places the new Pod at once.</p>",
        solution: ['kubectl describe pod -l app=report', 'kubectl set resources deployment/report --requests=cpu=250m'],
        check: function (env) { return healthy(env, 'report'); },
      },
      {
        id: 'api',
        title: "Reconnect the api Service",
        body: "<p>Find out why the Service <code>api</code> has no endpoints, then change its selector to <code>app: api</code>.</p>",
        hint: "Compare the Selector in <code>kubectl describe service api</code> with <code>kubectl get pods --show-labels</code>, then use <code>kubectl patch</code> or <code>kubectl edit</code>.",
        learn: "<p>describe shows <code>Selector: app=api-server</code> and an empty <code>Endpoints</code> line, while the Pods carry <code>app=api</code>. After the patch, the two ready <code>api</code> Pods match, and their addresses appear as the Service's endpoints.</p>",
        solution: [
          'kubectl describe service api',
          'kubectl patch service api -p \'{"spec":{"selector":{"app":"api"}}}\'',
        ],
        check: function (env) { return hasEndpoints(env, 'api'); },
      },
    ],
    done: "<p>Done. A wrong image tag, a missing Secret reference, an oversized CPU request and a selector typo were each found with get, describe and logs.</p>",
  });
})();
