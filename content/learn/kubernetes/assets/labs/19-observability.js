/* Lab for lesson 19: observability with Prometheus. See docs/authoring.md §4. */
(function () {
  'use strict';

  var PROM_SVC = 'kps-kube-prometheus-stack-prometheus';

  function revision(env, release, ns) {
    var re = new RegExp('^sh\\.helm\\.release\\.v1\\.' + release + '\\.v(\\d+)$');
    return env.list('Secret', ns).reduce(function (max, s) {
      var m = re.exec((s.metadata && s.metadata.name) || '');
      return m ? Math.max(max, Number(m[1])) : max;
    }, 0);
  }

  // A Service exists and at least one Pod behind it is ready.
  function serviceReady(env, name, ns) {
    var svc = env.get('Service', name, ns);
    var sel = svc && svc.spec && svc.spec.selector;
    if (!sel || !Object.keys(sel).length) return false;
    return env.pods(sel, ns).some(function (p) { return env.podReady(p.metadata.name, ns); });
  }

  // True when one command matched every regex in `inputs` and its own output passed `test`.
  function saw(env, inputs, test) {
    var hist = env.world && env.world.history;
    if (!Array.isArray(hist)) return inputs.every(function (r) { return env.ran(r); });
    return hist.some(function (h) {
      var input = String(h.input || '').trim();
      if (!inputs.every(function (r) { return r.test(input); })) return false;
      return test(String(h.output == null ? '' : h.output), input);
    });
  }

  // A Prometheus API answer with at least one series (raw JSON, or non-empty jq output).
  function promData(out, input) {
    if (/Failed to connect|Couldn't connect|Connection refused|"status"\s*:\s*"error"/.test(out)) return false;
    if (/\|\s*jq\b/.test(input)) return out.trim() !== '' && !/^jq:/m.test(out);
    return /"status"\s*:\s*"success"/.test(out) && /"result"\s*:\s*\[\s*\{/.test(out);
  }

  var CURL = /^curl\b/;
  var PROM = /(localhost|127\.0\.0\.1):9090\b/;

  KubeSim.defineLab({
    id: 'observability',
    title: 'Watch your cluster with Prometheus',
    intro: "A Minikube cluster with Helm installed and podinfo.yaml, a Deployment and its Service, in the home folder.",
    files: {
      'podinfo.yaml': [
        'apiVersion: apps/v1',
        'kind: Deployment',
        'metadata:',
        '  name: podinfo',
        'spec:',
        '  replicas: 1',
        '  selector:',
        '    matchLabels:',
        '      app: podinfo',
        '  template:',
        '    metadata:',
        '      labels:',
        '        app: podinfo',
        '    spec:',
        '      containers:',
        '      - name: podinfo',
        '        image: ghcr.io/stefanprodan/podinfo:6.15.0',
        '        ports:',
        '        - name: http',
        '          containerPort: 9898   # podinfo serves /metrics on this port',
        '---',
        'apiVersion: v1',
        'kind: Service',
        'metadata:',
        '  name: podinfo',
        '  labels:',
        '    app: podinfo              # the ServiceMonitor selects this label',
        'spec:',
        '  selector:',
        '    app: podinfo',
        '  ports:',
        '  - name: http                 # the ServiceMonitor scrapes this named port',
        '    port: 9898',
        '    targetPort: http',
        '',
      ].join('\n'),
    },
    tasks: [
      {
        id: 'top',
        title: "Read live resource usage",
        body: "<p>Enable the <code>metrics-server</code> addon, then show the CPU and memory use of the node and of the Pods in all namespaces.</p>",
        hint: "Run <code>minikube addons enable metrics-server</code>, then <code>kubectl top nodes</code> and <code>kubectl top pods -A</code>; until the first sample arrives after about a minute, top answers <code>Metrics API not available</code>.",
        learn: "<p>metrics-server asks the kubelet on each node for current usage and keeps only the latest reading. The node shows about <code>180m</code> of CPU, 180 millicores or 0.18 of a core, and the Pod list shows the cluster's own parts in <code>kube-system</code>. There is no history here, which is the gap Prometheus fills.</p>",
        solution: [
          'minikube addons enable metrics-server',
          'sleep 60',
          'kubectl top nodes',
          'kubectl top pods -A',
        ],
        check: function (env) {
          return env.ran(/^(kubectl|k)\b.*\btop\s+(nodes?|no)\b/) && env.ran(/^(kubectl|k)\b.*\btop\s+(pods?|po)\b/) &&
            saw(env, [/^(kubectl|k)\b.*\btop\b/], function (out) { return /CPU\(cores\)/.test(out); });
        },
      },
      {
        id: 'install',
        title: "Install kube-prometheus-stack",
        body: "<p>Add the repository <code>prometheus-community</code> at <code>https://prometheus-community.github.io/helm-charts</code>, install the chart <code>prometheus-community/kube-prometheus-stack</code> version <code>94.5.0</code> as release <code>kps</code> into a new namespace <code>monitoring</code>, and list its Pods.</p>",
        hint: "Use <code>helm repo add</code>, then <code>helm install</code> with <code>--namespace monitoring --create-namespace --version 94.5.0</code>, then <code>kubectl get pods -n monitoring</code>.",
        learn: "<p>One chart creates six Pods: Prometheus, Alertmanager, Grafana, the Prometheus Operator, kube-state-metrics and a node-exporter on the node. After about a minute they all show <code>Running</code>. The Operator then writes the Prometheus configuration from the stack's built-in ServiceMonitors.</p>",
        solution: [
          'helm repo add prometheus-community https://prometheus-community.github.io/helm-charts',
          'helm install kps prometheus-community/kube-prometheus-stack --namespace monitoring --create-namespace --version 94.5.0',
          'kubectl get pods -n monitoring',
        ],
        check: function (env) {
          return revision(env, 'kps', 'monitoring') >= 1 &&
            serviceReady(env, PROM_SVC, 'monitoring') && serviceReady(env, 'kps-grafana', 'monitoring') &&
            env.ran(/^(kubectl|k)\b(?=.*\bget\s+(pods?|po|all)\b)(?=.*(-n\s*|--namespace[=\s]+)monitoring\b|.*\s(-A|--all-namespaces)\b)/);
        },
      },
      {
        id: 'query-up',
        title: "Ask which targets are up",
        body: "<p>Forward local port <code>9090</code> to port <code>9090</code> of the Service <code>kps-kube-prometheus-stack-prometheus</code> in namespace <code>monitoring</code> in the background, then query <code>up</code> with <code>curl -s 'http://localhost:9090/api/v1/query?query=up'</code>.</p>",
        hint: "End <code>kubectl port-forward -n monitoring svc/NAME 9090:9090</code> with <code>&amp;</code>; piping the answer into <code>jq -r '.data.result[].metric.job'</code> lists only the job names.",
        learn: "<p>Prometheus answers with <code>\"status\":\"success\"</code> and one result per scrape target, such as <code>apiserver</code>, <code>kubelet</code>, <code>coredns</code> and <code>node-exporter</code>. Each value is <code>\"1\"</code>, so every last scrape worked. Prometheus creates <code>up</code> by itself for every target.</p>",
        solution: [
          'kubectl port-forward -n monitoring svc/' + PROM_SVC + ' 9090:9090 &',
          'sleep 1',
          "curl -s 'http://localhost:9090/api/v1/query?query=up'",
        ],
        check: function (env) {
          return saw(env, [CURL, PROM, /query=up(?![\w:])/], promData);
        },
      },
      {
        id: 'query-cpu',
        title: "Ask a CPU question",
        body: "<p>Query the CPU cores used by each namespace with <code>sum(rate(container_cpu_usage_seconds_total{container!=\"\"}[5m])) by (namespace)</code>.</p>",
        hint: "Braces and quotes must be encoded, so send it as <code>curl -sG http://localhost:9090/api/v1/query --data-urlencode 'query=…'</code>.",
        learn: "<p><code>rate()</code> turns each container's CPU counter into cores per second, and <code>sum … by (namespace)</code> adds them up per namespace. The answer has one result for <code>kube-system</code> and one for <code>monitoring</code>, each a small fraction of a core such as <code>0.01</code>.</p>",
        solution: [
          "curl -sG http://localhost:9090/api/v1/query --data-urlencode 'query=sum(rate(container_cpu_usage_seconds_total{container!=\"\"}[5m])) by (namespace)'",
        ],
        check: function (env) {
          return saw(env, [CURL, PROM, /cpu/i], promData);
        },
      },
      {
        id: 'servicemonitor',
        title: "Get podinfo scraped",
        body: "<p>Apply <code>podinfo.yaml</code>, then write and apply <code>podinfo-monitor.yaml</code>: a ServiceMonitor named <code>podinfo</code>, labelled <code>release: kps</code>, that selects Services labelled <code>app: podinfo</code> and scrapes their <code>http</code> port every <code>15s</code>.</p>",
        hint: "The ServiceMonitor in the lesson is almost what is needed; without <code>release: kps</code>, this Prometheus ignores it.",
        learn: "<p>kubectl answers <code>servicemonitor.monitoring.coreos.com/podinfo created</code>. The Prometheus Operator sees the new object, finds the podinfo Service by its label and adds it to the Prometheus configuration. No Prometheus file was edited by hand.</p>",
        solution: [
          'kubectl apply -f podinfo.yaml',
          [
            "cat <<'EOF' > podinfo-monitor.yaml",
            'apiVersion: monitoring.coreos.com/v1',
            'kind: ServiceMonitor',
            'metadata:',
            '  name: podinfo',
            '  labels:',
            '    release: kps',
            'spec:',
            '  selector:',
            '    matchLabels:',
            '      app: podinfo',
            '  endpoints:',
            '  - port: http',
            '    interval: 15s',
            'EOF',
          ].join('\n'),
          'kubectl apply -f podinfo-monitor.yaml',
        ],
        check: function (env) {
          if (!env.ready('Deployment', 'podinfo', 'default')) return false;
          return env.list('ServiceMonitor', '*').some(function (sm) {
            var labels = (sm.metadata && sm.metadata.labels) || {};
            var match = (sm.spec && sm.spec.selector && sm.spec.selector.matchLabels) || {};
            var ports = ((sm.spec && sm.spec.endpoints) || []).map(function (e) { return String(e.port || e.targetPort); });
            return labels.release === 'kps' && match.app === 'podinfo' && (ports.indexOf('http') >= 0 || ports.indexOf('9898') >= 0);
          });
        },
      },
      {
        id: 'query-app',
        title: "Query podinfo's metrics",
        body: "<p>Query <code>up{job=\"podinfo\"}</code> until it returns a result, then query <code>http_requests_total{job=\"podinfo\"}</code>.</p>",
        hint: "Use the same <code>curl -sG … --data-urlencode</code> form; an empty <code>\"result\":[]</code> means the first scrape has not happened yet, so wait a few seconds and repeat.",
        learn: "<p>Within about 30 seconds Prometheus scrapes podinfo for the first time, and <code>up{job=\"podinfo\"}</code> returns <code>\"1\"</code>. <code>http_requests_total</code> is podinfo's own counter of requests it has served. The app now appears next to the cluster's built-in targets.</p>",
        solution: [
          'sleep 30',
          "curl -sG http://localhost:9090/api/v1/query --data-urlencode 'query=up{job=\"podinfo\"}'",
          "curl -sG http://localhost:9090/api/v1/query --data-urlencode 'query=http_requests_total{job=\"podinfo\"}'",
        ],
        check: function (env) {
          return saw(env, [CURL, PROM, /podinfo/], function (out, input) {
            return promData(out, input) && (/podinfo/.test(out) || /\|\s*jq\b/.test(input));
          });
        },
      },
      {
        id: 'grafana',
        title: "Check that Grafana is healthy",
        body: "<p>Forward local port <code>3000</code> to port <code>80</code> of the Service <code>kps-grafana</code> in the background, then request <code>http://localhost:3000/api/health</code>.</p>",
        hint: "Use the same port-forward pattern with <code>svc/kps-grafana 3000:80 &amp;</code>, then <code>curl -s</code> the address.",
        learn: "<p>Grafana answers with a short JSON document that includes <code>\"database\": \"ok\"</code> and its version. On a real machine, a browser at <code>http://localhost:3000</code> would show the ready-made dashboards, drawn from Prometheus with PromQL.</p>",
        solution: [
          'kubectl port-forward -n monitoring svc/kps-grafana 3000:80 &',
          'sleep 1',
          'curl -s http://localhost:3000/api/health',
        ],
        check: function (env) {
          return saw(env, [CURL, /(localhost|127\.0\.0\.1):3000\b/, /\/api\/health/], function (out) {
            return /"database"\s*:\s*"ok"/.test(out);
          });
        },
      },
    ],
    done: "<p>Done. You read live usage, installed the Prometheus stack, asked it questions in PromQL and got a new app scraped.</p>",
  });
})();
