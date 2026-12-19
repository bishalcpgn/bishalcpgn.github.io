/* Lab 15: StatefulSet with a headless Service, DaemonSet, Job and CronJob on three nodes. */
(function () {
  'use strict';

  var WEB_YAML = [
    'apiVersion: v1',
    'kind: Service',
    'metadata:',
    '  name: web',
    'spec:',
    '  clusterIP: None          # headless: one DNS name per Pod, no virtual IP',
    '  selector:',
    '    app: web',
    '  ports:',
    '  - port: 80',
    '---',
    'apiVersion: apps/v1',
    'kind: StatefulSet',
    'metadata:',
    '  name: web',
    'spec:',
    '  serviceName: web         # the headless Service above',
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
    '        volumeMounts:',
    '        - name: data',
    '          mountPath: /usr/share/nginx/html',
    '  volumeClaimTemplates:    # one claim per Pod: data-web-0, data-web-1',
    '  - metadata:',
    '      name: data',
    '    spec:',
    '      accessModes: ["ReadWriteOnce"]',
    '      resources:',
    '        requests:',
    '          storage: 1Gi',
    '',
  ].join('\n');

  var AGENT_YAML = [
    'apiVersion: apps/v1',
    'kind: DaemonSet',
    'metadata:',
    '  name: log-agent',
    'spec:',
    '  selector:',
    '    matchLabels:',
    '      app: log-agent',
    '  template:',
    '    metadata:',
    '      labels:',
    '        app: log-agent',
    '    spec:',
    '      containers:',
    '      - name: agent',
    '        image: busybox:1.37',
    '        command: ["sh", "-c", "while true; do echo shipping node logs; sleep 30; done"]',
    '        volumeMounts:',
    '        - name: varlog',
    '          mountPath: /var/log',
    '          readOnly: true          # read the node\'s logs, never change them',
    '      volumes:',
    '      - name: varlog',
    '        hostPath:',
    '          path: /var/log',
    '',
  ].join('\n');

  var IMPORT_YAML = [
    'apiVersion: batch/v1',
    'kind: Job',
    'metadata:',
    '  name: import',
    'spec:',
    '  completions: 3        # three successful Pods in total',
    '  parallelism: 2        # at most two at a time',
    '  backoffLimit: 2       # failures allowed before the Job is marked Failed',
    '  template:',
    '    spec:',
    '      restartPolicy: Never',
    '      containers:',
    '      - name: import',
    '        image: busybox:1.37',
    '        command: ["sh", "-c", "echo importing a batch of orders; sleep 5; echo batch done"]',
    '',
  ].join('\n');

  var PAGE = '/usr/share/nginx/html/index.html';
  var DELETE_WEB0 = /\bdelete\b.*\b(pods?|po)\b.*\bweb-0\b|\bdelete\b.*\bpods?\/web-0\b/;
  var WRITE_WEB0 = /hello from web-0/;

  // True when the learner deleted web-0 after writing the page (falls back to "both ran").
  function deletedAfterWrite(env) {
    var h = env.world && env.world.history;
    if (!Array.isArray(h)) return env.ran(WRITE_WEB0) && env.ran(DELETE_WEB0);
    var wrote = false;
    for (var i = 0; i < h.length; i++) {
      var input = String((h[i] && h[i].input) || '').trim();
      if (WRITE_WEB0.test(input) && !DELETE_WEB0.test(input)) wrote = true;
      else if (DELETE_WEB0.test(input) && (wrote || !h.some(function (e) { return WRITE_WEB0.test(String(e.input || '')); }))) return true;
    }
    return false;
  }

  function jobFromCronJob(job, cronName) {
    return (job.metadata.ownerReferences || []).some(function (o) {
      return o.kind === 'CronJob' && o.name === cronName;
    });
  }

  KubeSim.defineLab({
    id: 'workload-types',
    title: 'StatefulSets, DaemonSets and Jobs',
    intro: "A three-node cluster with web.yaml, agent.yaml and import.yaml in your home directory; give each part of the shop backend the right controller.",
    cluster: { nodes: 3 },
    files: {
      'web.yaml': WEB_YAML,
      'agent.yaml': AGENT_YAML,
      'import.yaml': IMPORT_YAML,
    },
    tasks: [
      {
        id: 'statefulset',
        title: "Start a StatefulSet",
        body: "<p>Apply <code>web.yaml</code>, which holds a headless Service and a StatefulSet, both named <code>web</code>, and wait until <code>web-0</code> and <code>web-1</code> are Running.</p>",
        hint: "Run <code>kubectl apply -f web.yaml</code>, then <code>kubectl get pods -l app=web</code> a few times, and <code>kubectl get pvc</code> to see the claims.",
        learn: "<p>The apply prints <code>service/web created</code> and <code>statefulset.apps/web created</code>. Only <code>web-0</code> appears at first; <code>web-1</code> is created once <code>web-0</code> is ready. Each Pod gets its own claim, and <code>kubectl get pvc</code> lists <code>data-web-0</code> and <code>data-web-1</code> as <code>Bound</code>.</p>",
        solution: ['kubectl apply -f web.yaml', 'kubectl get pods -l app=web'],
        check: function (env) {
          return env.ready('statefulset', 'web') && env.podReady('web-0') && env.podReady('web-1');
        },
      },
      {
        id: 'identity',
        title: "Prove the identity sticks",
        body: "<p>Write <code>hello from web-0</code> into <code>/usr/share/nginx/html/index.html</code> inside <code>web-0</code>, delete the Pod <code>web-0</code>, and read the file again once it is back.</p>",
        hint: "Write with <code>kubectl exec web-0 -- sh -c 'echo hello from web-0 &gt; /usr/share/nginx/html/index.html'</code>, then read with <code>kubectl exec web-0 -- cat /usr/share/nginx/html/index.html</code>.",
        learn: "<p>The StatefulSet notices that <code>web-0</code> is missing and creates a new Pod with exactly the same name. The new Pod mounts the same claim, <code>data-web-0</code>, so the file written before the delete is still there.</p>",
        solution: [
          "kubectl exec web-0 -- sh -c 'echo hello from web-0 > " + PAGE + "'",
          'kubectl delete pod web-0',
        ],
        check: function (env) {
          var p = env.get('pod', 'web-0');
          if (!p || p.metadata.deletionTimestamp || !env.podReady('web-0') || !deletedAfterWrite(env)) return false;
          var page = env.containerFile('web-0', PAGE);
          return typeof page === 'string' && page.indexOf('hello from web-0') !== -1;
        },
      },
      {
        id: 'dns',
        title: "Look up one Pod by name",
        body: "<p>From a throwaway <code>busybox:1.37</code> Pod, look up the DNS name <code>web-0.web</code>.</p>",
        hint: "Run <code>kubectl run -it --rm dns-test --image=busybox:1.37 --restart=Never -- nslookup web-0.web</code>.",
        learn: "<p>The answer comes from cluster DNS at <code>10.96.0.10</code>. The full name is <code>web-0.web.default.svc.cluster.local</code>, and its address is <code>web-0</code>'s own Pod IP, the same as in <code>kubectl get pod web-0 -o wide</code>. The <code>--rm</code> flag deletes the test Pod when the lookup ends.</p>",
        solution: ['kubectl run -it --rm dns-test --image=busybox:1.37 --restart=Never -- nslookup web-0.web'],
        check: function (env) {
          return env.ran(/nslookup\s+web-0\.web\b/) && env.output(/web-0\.web\.default\.svc\.cluster\.local/);
        },
      },
      {
        id: 'daemonset',
        title: "Run an agent on every node",
        body: "<p>Apply <code>agent.yaml</code>, a DaemonSet named <code>log-agent</code>, and check that one of its Pods runs on each of the three nodes.</p>",
        hint: "Run <code>kubectl apply -f agent.yaml</code>, then <code>kubectl get pods -l app=log-agent -o wide</code>.",
        learn: "<p>The DaemonSet has no replica count. It creates one Pod per node, so the <code>NODE</code> column shows <code>minikube</code>, <code>minikube-m02</code> and <code>minikube-m03</code>. Each agent mounts its node's <code>/var/log</code> read-only.</p>",
        solution: ['kubectl apply -f agent.yaml', 'kubectl get pods -l app=log-agent -o wide'],
        check: function (env) {
          if (!env.ready('daemonset', 'log-agent')) return false;
          var pods = env.pods('app=log-agent') || [];
          var nodes = {};
          pods.forEach(function (p) { nodes[p.spec.nodeName] = true; });
          return pods.length === 3 && Object.keys(nodes).length === 3;
        },
      },
      {
        id: 'job',
        title: "Run a batch Job",
        body: "<p>Apply <code>import.yaml</code>, a Job that needs 3 successful Pods, 2 at a time, and read its output once it is complete.</p>",
        hint: "Run <code>kubectl apply -f import.yaml</code>, wait with <code>kubectl wait --for=condition=complete job/import</code>, then run <code>kubectl logs job/import</code>.",
        learn: "<p>The Job starts two Pods, then a third once one finishes, and stops at <code>COMPLETIONS 3/3</code>. <code>kubectl logs job/import</code> prints <code>Found 3 pods</code>, picks one and shows its two lines of output. The finished Pods stay listed as <code>Completed</code>.</p>",
        solution: [
          'kubectl apply -f import.yaml',
          'kubectl wait --for=condition=complete job/import --timeout=60s',
          'kubectl logs job/import',
        ],
        check: function (env) { return env.ready('job', 'import'); },
      },
      {
        id: 'cronjob',
        title: "Schedule a report, run it now",
        body: "<p>Create a CronJob named <code>report</code> from <code>busybox:1.37</code> that runs <code>echo nightly report done</code> at <code>0 2 * * *</code>, then create a Job named <code>report-now</code> from it and read its logs.</p>",
        hint: "Use <code>kubectl create cronjob</code> with <code>--image</code>, a quoted <code>--schedule</code> and the command after <code>--</code>, then <code>kubectl create job report-now --from=cronjob/report</code>.",
        learn: "<p>The CronJob only stores a schedule and a Job template, so nothing runs until 02:00. <code>--from=cronjob/report</code> copies that template into a new Job straight away. Its logs print <code>nightly report done</code>.</p>",
        solution: [
          "kubectl create cronjob report --image=busybox:1.37 --schedule='0 2 * * *' -- sh -c 'echo nightly report done'",
          'kubectl create job report-now --from=cronjob/report',
          'kubectl wait --for=condition=complete job/report-now --timeout=60s',
          'kubectl logs job/report-now',
        ],
        check: function (env) {
          var cj = env.get('cronjob', 'report');
          if (!cj || String(cj.spec.schedule).trim() !== '0 2 * * *') return false;
          return (env.list('job') || []).some(function (j) {
            return (j.metadata.name === 'report-now' || jobFromCronJob(j, 'report')) && env.ready('job', j.metadata.name);
          });
        },
      },
    ],
    done: "<p>Done. Each workload now has its controller: a StatefulSet with its own disks, a DaemonSet on every node, a finished Job and a tested CronJob.</p>",
  });
})();
