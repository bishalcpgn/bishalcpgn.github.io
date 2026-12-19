/* tools/observability.js: owner tools (platform). metrics-server (addon objects, components.yaml, chart),
 * kube-prometheus-stack (CRDs, chart, Prometheus Operator), Prometheus (scraping into a small TSDB, PromQL subset,
 * rules and alerts, HTTP API), Grafana and Alertmanager APIs, kube-state-metrics and node-exporter.
 */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var P = KS.platform;
  var U = function () { return KS.util; };
  var MON = 'monitoring.coreos.com';

  /* =====================================================================
   * metrics-server
   * ===================================================================== */

  P.metricsServerObjects = function (opts) {
    opts = opts || {};
    var ns = 'kube-system';
    var L = opts.addon ? { 'k8s-app': 'metrics-server', 'addonmanager.kubernetes.io/mode': 'Reconcile', 'kubernetes.io/minikube-addons': 'metrics-server' } : { 'k8s-app': 'metrics-server' };
    var image = 'registry.k8s.io/metrics-server/metrics-server:' + (opts.tag || 'v0.8.0');
    var args = opts.addon
      ? ['--cert-dir=/tmp', '--secure-port=4443', '--kubelet-insecure-tls', '--metric-resolution=60s', '--kubelet-use-node-status-port', '--kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname']
      : ['--cert-dir=/tmp', '--secure-port=10250', '--kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname', '--kubelet-use-node-status-port', '--metric-resolution=15s'].concat(opts.insecure ? ['--kubelet-insecure-tls'] : []);
    var port = opts.addon ? 4443 : 10250;
    return [
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { labels: L, name: 'metrics-server', namespace: ns } },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { labels: Object.assign({ 'rbac.authorization.k8s.io/aggregate-to-admin': 'true', 'rbac.authorization.k8s.io/aggregate-to-edit': 'true', 'rbac.authorization.k8s.io/aggregate-to-view': 'true' }, L), name: 'system:aggregated-metrics-reader' }, rules: [{ apiGroups: ['metrics.k8s.io'], resources: ['pods', 'nodes'], verbs: ['get', 'list', 'watch'] }] },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { labels: L, name: 'system:metrics-server' }, rules: [{ apiGroups: [''], resources: ['nodes/metrics'], verbs: ['get'] }, { apiGroups: [''], resources: ['pods', 'nodes'], verbs: ['get', 'list', 'watch'] }] },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { labels: L, name: 'metrics-server-auth-reader', namespace: ns }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'extension-apiserver-authentication-reader' }, subjects: [{ kind: 'ServiceAccount', name: 'metrics-server', namespace: ns }] },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { labels: L, name: 'metrics-server:system:auth-delegator' }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'system:auth-delegator' }, subjects: [{ kind: 'ServiceAccount', name: 'metrics-server', namespace: ns }] },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { labels: L, name: 'system:metrics-server' }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'system:metrics-server' }, subjects: [{ kind: 'ServiceAccount', name: 'metrics-server', namespace: ns }] },
      { apiVersion: 'v1', kind: 'Service', metadata: { labels: L, name: 'metrics-server', namespace: ns }, spec: { ports: [{ name: 'https', port: 443, protocol: 'TCP', targetPort: 'https' }], selector: { 'k8s-app': 'metrics-server' } } },
      { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { labels: L, name: 'metrics-server', namespace: ns },
        spec: { selector: { matchLabels: { 'k8s-app': 'metrics-server' } }, strategy: { rollingUpdate: { maxUnavailable: 0 } },
          template: { metadata: { labels: { 'k8s-app': 'metrics-server' } },
            spec: { containers: [{ args: args, image: image, imagePullPolicy: 'IfNotPresent',
              livenessProbe: { failureThreshold: 3, httpGet: { path: '/livez', port: 'https', scheme: 'HTTPS' }, periodSeconds: 10 },
              name: 'metrics-server', ports: [{ containerPort: port, name: 'https', protocol: 'TCP' }],
              readinessProbe: { failureThreshold: 3, httpGet: { path: '/readyz', port: 'https', scheme: 'HTTPS' }, initialDelaySeconds: opts.addon ? 20 : 20, periodSeconds: 10 },
              resources: { requests: { cpu: '100m', memory: '200Mi' } },
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true, runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: 'RuntimeDefault' } },
              volumeMounts: [{ mountPath: '/tmp', name: 'tmp-dir' }] }],
              nodeSelector: { 'kubernetes.io/os': 'linux' }, priorityClassName: 'system-cluster-critical', serviceAccountName: 'metrics-server',
              volumes: [{ emptyDir: {}, name: 'tmp-dir' }] } } } },
      { apiVersion: 'apiregistration.k8s.io/v1', kind: 'APIService', metadata: { labels: L, name: 'v1beta1.metrics.k8s.io' }, spec: { group: 'metrics.k8s.io', groupPriorityMinimum: 100, insecureSkipTLSVerify: true, service: { name: 'metrics-server', namespace: ns }, version: 'v1beta1', versionPriority: 100 } },
    ];
  };
  function componentsYaml() {
    return P.metricsServerObjects({ addon: false }).map(function (o) { return '---\n' + KS.yaml.stringify(o).replace(/\n$/, ''); }).join('\n').replace(/^---\n/, '') + '\n';
  }
  ['https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml',
    'https://github.com/kubernetes-sigs/metrics-server/releases/download/v0.8.0/components.yaml'].forEach(function (u) { KS.remote.register(u, componentsYaml); });
  KS.remote.register('https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/high-availability-1.21+.yaml', componentsYaml);

  /* metrics-server without --kubelet-insecure-tls cannot scrape minikube's kubelet (no IP SANs): never Ready. */
  function metricsServerProgram(argv, rt) {
    var insecure = argv.indexOf('--kubelet-insecure-tls') >= 0;
    var portArg = argv.filter(function (a) { return /^--secure-port=/.test(a); })[0];
    var port = portArg ? parseInt(portArg.split('=')[1], 10) : 10250;
    var t0 = rt.now();
    return KS.images.makeServer({
      ports: [port], readyAfterMs: 50, memoryMi: 18, cpuMilli: 3,
      startLogs: function (rt2) {
        var t = rt2.now();
        return ['I' + P.klogTime(t) + '       1 serving.go:380] Generated self-signed cert (/tmp/apiserver.crt, /tmp/apiserver.key)',
          'I' + P.klogTime(t + 400) + '       1 handler.go:288] Adding GroupVersion metrics.k8s.io v1beta1 to ResourceManager',
          'I' + P.klogTime(t + 500) + '       1 requestheader_controller.go:180] Starting RequestHeaderAuthRequestController',
          'I' + P.klogTime(t + 510) + '       1 configmap_cafile_content.go:205] "Starting controller" name="client-ca::kube-system::extension-apiserver-authentication::client-ca-file"',
          'I' + P.klogTime(t + 600) + '       1 secure_serving.go:213] Serving securely on [::]:' + port,
          'I' + P.klogTime(t + 610) + '       1 tlsconfig.go:243] "Starting DynamicServingCertificateController"'];
      },
      onTick: function (rt2, prog) {
        if (insecure) return;
        prog.lastErr = prog.lastErr || 0;
        if (rt2.now() - prog.lastErr < 15000) return;
        prog.lastErr = rt2.now();
        rt2.log('E' + P.klogTime(rt2.now()) + '       1 scraper.go:149] "Failed to scrape node" err="Get \\"https://192.168.49.2:10250/metrics/resource\\": tls: failed to verify certificate: x509: cannot validate certificate for 192.168.49.2 because it doesn\'t contain any IP SANs" node="minikube"', 'stderr');
        if (rt2.now() - t0 > 20000) rt2.log('I' + P.klogTime(rt2.now() + 3) + '       1 server.go:191] "Failed probe" probe="metric-storage-ready" err="no metrics to serve"', 'stdout');
      },
      http: function (req) {
        var path = P.parseUrl(req.path).path;
        if (path === '/readyz' && !insecure) return { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: '[+]ping ok\n[+]log ok\n[-]metric-storage-ready failed: reason withheld\nreadyz check failed\n' };
        if (/livez|readyz|healthz/.test(path)) return P.text(200, 'ok');
        if (/metrics/.test(path)) return P.text(200, '# HELP metrics_server_kubelet_request_total Number of requests sent to Kubelet API\n# TYPE metrics_server_kubelet_request_total counter\nmetrics_server_kubelet_request_total{success="' + insecure + '"} 12\n');
        return P.text(404, '404 page not found\n');
      },
      processes: function () { return [{ pid: 1, user: '1000', command: '/metrics-server ' + argv.slice(1).join(' ') }]; },
    });
  }
  (function patchMetricsServerImage() {
    var def = KS.images.get('registry.k8s.io/metrics-server/metrics-server');
    if (def) { def.program = function (argv, rt) { return metricsServerProgram(argv, rt); }; if (def.tags && def.tags.indexOf('v0.7.2') < 0) def.tags.push('v0.7.2'); }
    else P.serverImage('registry.k8s.io/metrics-server/metrics-server', { tags: ['v0.8.0', 'v0.7.2'], sizeBytes: 72300000, entrypoint: ['/metrics-server'] }, function () { return null; }).program = metricsServerProgram;
  })();

  KS.charts.register('metrics-server/metrics-server', {
    repo: 'metrics-server', repoUrl: 'https://kubernetes-sigs.github.io/metrics-server/', name: 'metrics-server',
    versions: ['3.13.0', '3.12.2', '3.12.1'], appVersion: '0.8.0', appVersions: { '3.13.0': '0.8.0', '3.12.2': '0.7.2', '3.12.1': '0.7.1' },
    description: 'Metrics Server is a scalable, efficient source of container resource metrics for Kubernetes built-in autoscaling pipelines.',
    home: 'https://github.com/kubernetes-sigs/metrics-server', keywords: ['kubernetes', 'metrics-server', 'metrics'],
    values: 'image:\n  repository: registry.k8s.io/metrics-server/metrics-server\n  # Overrides the image tag whose default is v{{ .Chart.AppVersion }}\n  tag: ""\n  pullPolicy: IfNotPresent\n\nreplicas: 1\n\ndefaultArgs:\n  - --cert-dir=/tmp\n  - --kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname\n  - --kubelet-use-node-status-port\n  - --metric-resolution=15s\n\nargs: []\n\ncontainerPort: 10250\n\nservice:\n  type: ClusterIP\n  port: 443\n\nresources:\n  requests:\n    cpu: 100m\n    memory: 200Mi\n\napiService:\n  create: true\n  insecureSkipTLSVerify: true\n',
    render: function (values, release) {
      var objs = P.metricsServerObjects({ addon: false, tag: values.image.tag || 'v' + (release.appVersion || '0.8.0'), insecure: (values.args || []).indexOf('--kubelet-insecure-tls') >= 0 });
      var full = release.name.indexOf('metrics-server') >= 0 ? release.name : release.name + '-metrics-server';
      var labels = { 'app.kubernetes.io/name': 'metrics-server', 'app.kubernetes.io/instance': release.name, 'helm.sh/chart': 'metrics-server-' + release.chartVersion, 'app.kubernetes.io/version': release.appVersion, 'app.kubernetes.io/managed-by': 'Helm' };
      var sel = { 'app.kubernetes.io/name': 'metrics-server', 'app.kubernetes.io/instance': release.name };
      objs.forEach(function (o) {
        o.metadata.labels = labels;
        if (o.kind === 'ServiceAccount' || o.kind === 'Deployment' || o.kind === 'Service') { o.metadata.name = full; o.metadata.namespace = release.namespace; }
        if (o.subjects) o.subjects.forEach(function (s) { s.name = full; s.namespace = release.namespace; });
        if (o.kind === 'RoleBinding') o.metadata.name = full + '-auth-reader';
        if (o.kind === 'ClusterRoleBinding' && /auth-delegator/.test(o.metadata.name)) o.metadata.name = full + ':system:auth-delegator';
        else if (o.kind === 'ClusterRoleBinding') { o.metadata.name = 'system:' + full; o.roleRef.name = 'system:' + full; }
        if (o.kind === 'ClusterRole' && o.metadata.name === 'system:metrics-server') o.metadata.name = 'system:' + full;
        if (o.kind === 'ClusterRole' && /aggregated/.test(o.metadata.name)) o.metadata.name = 'system:' + full + '-aggregated-reader';
        if (o.kind === 'Service') { o.spec.selector = sel; o.spec.type = values.service.type; o.spec.ports[0].port = values.service.port; }
        if (o.kind === 'APIService') o.spec.service = { name: full, namespace: release.namespace };
        if (o.kind === 'Deployment') {
          o.spec.replicas = values.replicas;
          o.spec.selector = { matchLabels: sel };
          o.spec.template.metadata.labels = sel;
          o.spec.template.spec.serviceAccountName = full;
          var ct = o.spec.template.spec.containers[0];
          ct.args = (values.defaultArgs || []).concat(['--secure-port=' + values.containerPort]).concat(values.args || []);
          ct.ports[0].containerPort = values.containerPort;
          ct.resources = values.resources;
          ct.image = values.image.repository + ':' + (values.image.tag || 'v' + release.appVersion);
        }
      });
      return objs;
    },
    notes: function (values, release) { return '***********************************************************************\n* Metrics Server                                                      *\n***********************************************************************\n  Chart version: ' + release.chartVersion + '\n  App version:   ' + release.appVersion + '\n  Image tag:     ' + values.image.repository + ':' + (values.image.tag || 'v' + release.appVersion) + '\n***********************************************************************\n'; },
    waitMs: 25000,
  });

  /* =====================================================================
   * kube-prometheus-stack: CRDs
   * ===================================================================== */

  var CRD_DEFS = [
    ['Alertmanager', 'alertmanagers', ['am'], 'v1', [['Version', '.spec.version', 'string', 'The version of Alertmanager'], ['Replicas', '.spec.replicas', 'integer', 'The number of desired replicas'], ['Ready', '.status.availableReplicas', 'integer', 'The number of ready replicas'], ['Reconciled', ".status.conditions[?(@.type == 'Reconciled')].status", 'string'], ['Available', ".status.conditions[?(@.type == 'Available')].status", 'string'], ['Age', '.metadata.creationTimestamp', 'date'], ['Paused', '.status.paused', 'boolean', 'Whether the resource reconciliation is paused or not', 1]], true],
    ['AlertmanagerConfig', 'alertmanagerconfigs', ['amcfg'], 'v1alpha1', [], false],
    ['PodMonitor', 'podmonitors', ['pmon'], 'v1', [], false],
    ['Probe', 'probes', ['prb'], 'v1', [], false],
    ['PrometheusAgent', 'prometheusagents', ['promagent'], 'v1alpha1', [['Version', '.spec.version', 'string'], ['Desired', '.spec.replicas', 'integer'], ['Ready', '.status.availableReplicas', 'integer'], ['Reconciled', ".status.conditions[?(@.type == 'Reconciled')].status", 'string'], ['Available', ".status.conditions[?(@.type == 'Available')].status", 'string'], ['Age', '.metadata.creationTimestamp', 'date']], true],
    ['Prometheus', 'prometheuses', ['prom'], 'v1', [['Version', '.spec.version', 'string', 'The version of Prometheus'], ['Desired', '.spec.replicas', 'integer', 'The number of desired replicas'], ['Ready', '.status.availableReplicas', 'integer', 'The number of ready replicas'], ['Reconciled', ".status.conditions[?(@.type == 'Reconciled')].status", 'string'], ['Available', ".status.conditions[?(@.type == 'Available')].status", 'string'], ['Age', '.metadata.creationTimestamp', 'date'], ['Paused', '.status.paused', 'boolean', 'Whether the resource reconciliation is paused or not', 1]], true],
    ['PrometheusRule', 'prometheusrules', ['promrule'], 'v1', [], false],
    ['ScrapeConfig', 'scrapeconfigs', ['scfg'], 'v1alpha1', [], false],
    ['ServiceMonitor', 'servicemonitors', ['smon'], 'v1', [], false],
    ['ThanosRuler', 'thanosrulers', ['ruler'], 'v1', [['Version', '.spec.version', 'string'], ['Replicas', '.spec.replicas', 'integer'], ['Ready', '.status.availableReplicas', 'integer'], ['Reconciled', ".status.conditions[?(@.type == 'Reconciled')].status", 'string'], ['Available', ".status.conditions[?(@.type == 'Available')].status", 'string'], ['Age', '.metadata.creationTimestamp', 'date']], true],
  ];
  var SPEC_SCHEMA = {
    ServiceMonitor: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true, properties: { endpoints: { type: 'array', items: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true, properties: { port: { type: 'string' }, path: { type: 'string' }, interval: { type: 'string', pattern: '^(0|(([0-9]+)y)?(([0-9]+)w)?(([0-9]+)d)?(([0-9]+)h)?(([0-9]+)m)?(([0-9]+)s)?(([0-9]+)ms)?)$' }, scheme: { type: 'string', enum: ['http', 'https', 'HTTP', 'HTTPS'] } } } }, selector: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true }, jobLabel: { type: 'string' } }, required: ['selector'] },
    PodMonitor: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true, properties: { podMetricsEndpoints: { type: 'array', items: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true } }, selector: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true } }, required: ['selector'] },
    PrometheusRule: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true, properties: { groups: { type: 'array', items: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true, properties: { name: { type: 'string', minLength: 1 }, interval: { type: 'string' }, rules: { type: 'array', items: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true, properties: { alert: { type: 'string' }, record: { type: 'string' }, expr: { 'x-kubernetes-int-or-string': true }, for: { type: 'string' } }, required: ['expr'] } } }, required: ['name'] } } } },
  };
  function promCrds() {
    return CRD_DEFS.map(function (d) {
      var spec = SPEC_SCHEMA[d[0]] || { type: 'object', 'x-kubernetes-preserve-unknown-fields': true };
      var props = { apiVersion: { type: 'string' }, kind: { type: 'string' }, metadata: { type: 'object' }, spec: spec };
      if (d[5]) props.status = { type: 'object', 'x-kubernetes-preserve-unknown-fields': true };
      var ver = { name: d[3], schema: { openAPIV3Schema: { description: d[0] + ' defines a ' + d[0] + ' deployment.', type: 'object', properties: props, required: ['spec'] } }, served: true, storage: true };
      if (d[4].length) ver.additionalPrinterColumns = d[4].map(function (c) { var o = { jsonPath: c[1], name: c[0], type: c[2] }; if (c[3]) o.description = c[3]; if (c[4]) o.priority = c[4]; return o; });
      if (d[5]) ver.subresources = { status: {} };
      if (d[0] === 'Prometheus' || d[0] === 'Alertmanager' || d[0] === 'ThanosRuler' || d[0] === 'PrometheusAgent') ver.subresources = Object.assign(ver.subresources || {}, d[0] === 'ThanosRuler' ? {} : { scale: { labelSelectorPath: '.status.selector', specReplicasPath: '.spec.shards', statusReplicasPath: '.status.shards' } });
      return {
        apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition',
        metadata: { annotations: { 'controller-gen.kubebuilder.io/version': 'v0.16.4', 'operator.prometheus.io/version': '0.78.1' }, name: d[1] + '.' + MON },
        spec: { group: MON, names: { categories: ['prometheus-operator'], kind: d[0], listKind: d[0] + 'List', plural: d[1], shortNames: d[2], singular: d[0].toLowerCase() }, scope: 'Namespaced', versions: [ver] },
      };
    });
  }

  /* =====================================================================
   * kube-prometheus-stack: chart
   * ===================================================================== */

  /* Chart rows: app = prometheus-operator (chart appVersion), prom/am/grafana/sidecar/ksm/nodeExp/thanos = default image tags,
   * ksmChart/nodeChart/grafanaChart = bundled subchart versions. 94.5.0 is read from the chart's Chart.yaml and values.yaml
   * (Prometheus and Grafana images carry a -distroless tag). */
  var KPS = {
    '94.5.0': { app: 'v0.95.2', prom: 'v3.16.0-distroless', am: 'v0.35.1', grafana: '13.3.2-distroless', sidecar: '2.14.3', ksm: 'v2.20.0', nodeExp: 'v1.13.1', thanos: 'v0.42.5', certgen: '1.11.2', ksmChart: '9.1.1', nodeChart: '6.0.0', grafanaChart: '14.7.1' },
    '79.5.0': { app: 'v0.86.2', prom: 'v3.7.3', am: 'v0.29.0', grafana: '12.2.1', sidecar: '1.30.7', ksm: 'v2.17.0', nodeExp: 'v1.10.2', thanos: 'v0.40.1' },
    '75.15.1': { app: 'v0.84.1', prom: 'v3.5.0', am: 'v0.28.1', grafana: '12.1.0', sidecar: '1.30.3', ksm: 'v2.16.0', nodeExp: 'v1.9.1', thanos: 'v0.39.2' },
    '65.8.1': { app: 'v0.78.1', prom: 'v2.55.1', am: 'v0.27.0', grafana: '11.3.0', sidecar: '1.28.0', ksm: 'v2.13.0', nodeExp: 'v1.8.2', thanos: 'v0.36.1' },
  };
  var KPS_DEF = KPS[KS.versions.kubePrometheusStack];
  function kpsVersions(chartVersion) { return KPS[chartVersion] || KPS_DEF; }
  function kpsBase(v) { return String(v || '').replace(/-distroless$/, ''); }

  var KPS_VALUES = [
    '# Default values for kube-prometheus-stack.',
    '# This is a YAML-formatted file.',
    '# Declare variables to be passed into your templates.',
    '',
    '## Provide a name in place of kube-prometheus-stack for `app:` labels',
    '##',
    'nameOverride: ""',
    '',
    '## Override the deployment namespace',
    '##',
    'namespaceOverride: ""',
    '',
    '## Provide a name to substitute for the full names of resources',
    '##',
    'fullnameOverride: ""',
    '',
    '## Labels to apply to all resources',
    '##',
    'commonLabels: {}',
    '',
    '## Create default rules for monitoring the cluster',
    '##',
    'defaultRules:',
    '  create: true',
    '  rules:',
    '    alertmanager: true',
    '    etcd: true',
    '    general: true',
    '    k8sContainerCpuUsageSecondsTotal: true',
    '    kubeApiserverAvailability: true',
    '    kubeControllerManager: true',
    '    kubePrometheusNodeRecording: true',
    '    kubeProxy: true',
    '    kubeSchedulerAlerting: true',
    '    kubeStateMetrics: true',
    '    kubelet: true',
    '    kubernetesApps: true',
    '    kubernetesResources: true',
    '    kubernetesStorage: true',
    '    kubernetesSystem: true',
    '    node: true',
    '    nodeExporterAlerting: true',
    '    prometheus: true',
    '    prometheusOperator: true',
    '',
    '## Configuration for alertmanager',
    '## ref: https://prometheus.io/docs/alerting/alertmanager/',
    '##',
    'alertmanager:',
    '  ## Deploy alertmanager',
    '  ##',
    '  enabled: true',
    '  ## Alertmanager configuration directives',
    '  ## ref: https://prometheus.io/docs/alerting/configuration/#configuration-file',
    '  ##',
    '  config:',
    '    global:',
    '      resolve_timeout: 5m',
    '    inhibit_rules:',
    '      - source_matchers:',
    '          - \'severity = critical\'',
    '        target_matchers:',
    '          - \'severity =~ warning|info\'',
    '        equal:',
    '          - \'namespace\'',
    '          - \'alertname\'',
    '      - source_matchers:',
    '          - \'alertname = InfoInhibitor\'',
    '        target_matchers:',
    '          - \'severity = info\'',
    '        equal:',
    '          - \'namespace\'',
    '    route:',
    '      group_by: [\'namespace\']',
    '      group_wait: 30s',
    '      group_interval: 5m',
    '      repeat_interval: 12h',
    '      receiver: \'null\'',
    '      routes:',
    '      - receiver: \'null\'',
    '        matchers:',
    '          - alertname = "Watchdog"',
    '    receivers:',
    '    - name: \'null\'',
    '    templates:',
    '    - \'/etc/alertmanager/config/*.tmpl\'',
    '  service:',
    '    port: 9093',
    '    targetPort: 9093',
    '    type: ClusterIP',
    '  alertmanagerSpec:',
    '    replicas: 1',
    '    retention: 120h',
    '    logLevel: info',
    '    resources: {}',
    '',
    '## Using default values from https://github.com/grafana/helm-charts/blob/main/charts/grafana/values.yaml',
    '##',
    'grafana:',
    '  enabled: true',
    '  namespaceOverride: ""',
    '  ## Deploy default dashboards',
    '  ##',
    '  defaultDashboardsEnabled: true',
    '  ## Timezone for the default dashboards',
    '  ## Other options are: browser or a specific timezone, i.e. Europe/Luxembourg',
    '  ##',
    '  defaultDashboardsTimezone: utc',
    '  adminUser: admin',
    '  adminPassword: prom-operator',
    '  service:',
    '    portName: http-web',
    '    port: 80',
    '    type: ClusterIP',
    '  serviceMonitor:',
    '    # If true, a ServiceMonitor CRD is created for a prometheus operator',
    '    # https://github.com/coreos/prometheus-operator',
    '    #',
    '    enabled: true',
    '',
    '## Flag to disable all the kubernetes component scrapers',
    '##',
    'kubernetesServiceMonitors:',
    '  enabled: true',
    '',
    '## Component scraping the kube api server',
    '##',
    'kubeApiServer:',
    '  enabled: true',
    '',
    '## Component scraping the kubelet and kubelet-hosted cAdvisor',
    '##',
    'kubelet:',
    '  enabled: true',
    '  namespace: kube-system',
    '',
    '## Component scraping the kube controller manager',
    '##',
    'kubeControllerManager:',
    '  enabled: true',
    '',
    '## Component scraping coreDns. Use either this or kubeDns',
    '##',
    'coreDns:',
    '  enabled: true',
    '',
    '## Component scraping etcd',
    '##',
    'kubeEtcd:',
    '  enabled: true',
    '',
    '## Component scraping kube scheduler',
    '##',
    'kubeScheduler:',
    '  enabled: true',
    '',
    '## Component scraping kube proxy',
    '##',
    'kubeProxy:',
    '  enabled: true',
    '',
    '## Component scraping kube state metrics',
    '##',
    'kubeStateMetrics:',
    '  enabled: true',
    '',
    '## Configuration for kube-state-metrics subchart',
    '##',
    'kube-state-metrics:',
    '  namespaceOverride: ""',
    '  rbac:',
    '    create: true',
    '  prometheus:',
    '    monitor:',
    '      enabled: true',
    '',
    '## Deploy node exporter as a daemonset to all nodes',
    '##',
    'nodeExporter:',
    '  enabled: true',
    '',
    '## Configuration for prometheus-node-exporter subchart',
    '##',
    'prometheus-node-exporter:',
    '  namespaceOverride: ""',
    '  podLabels:',
    '    ## Add the \'node-exporter\' label to be used by serviceMonitor to match standard common usage in rules and grafana dashboards',
    '    ##',
    '    jobLabel: node-exporter',
    '  service:',
    '    portName: http-metrics',
    '',
    '## Manages Prometheus and Alertmanager components',
    '##',
    'prometheusOperator:',
    '  enabled: true',
    '  ## Admission webhook support for PrometheusRules resources added in Prometheus Operator 0.30 can be enabled to prevent incorrectly formatted',
    '  ## rules from making their way into prometheus and potentially preventing the container from starting',
    '  admissionWebhooks:',
    '    enabled: true',
    '  ## Resource limits & requests',
    '  ##',
    '  resources: {}',
    '',
    '## Deploy a Prometheus instance',
    '##',
    'prometheus:',
    '  enabled: true',
    '  ## Configuration for Prometheus service',
    '  ##',
    '  service:',
    '    port: 9090',
    '    targetPort: 9090',
    '    type: ClusterIP',
    '  ## Settings affecting prometheusSpec',
    '  ## ref: https://github.com/prometheus-operator/prometheus-operator/blob/main/Documentation/api-reference/api.md#prometheusspec',
    '  ##',
    '  prometheusSpec:',
    '    ## Interval between consecutive scrapes.',
    '    ## Defaults to 30s.',
    '    scrapeInterval: ""',
    '    ## Interval between consecutive evaluations.',
    '    ##',
    '    evaluationInterval: ""',
    '    ## If true, a nil or {} value for prometheus.prometheusSpec.ruleSelector will cause the',
    '    ## prometheus resource to be created with selectors based on values in the helm deployment,',
    '    ## which will also match the PrometheusRule resources created',
    '    ##',
    '    ruleSelectorNilUsesHelmValues: true',
    '    ruleSelector: {}',
    '    ## If true, a nil or {} value for prometheus.prometheusSpec.serviceMonitorSelector will cause the',
    '    ## prometheus resource to be created with selectors based on values in the helm deployment,',
    '    ## which will also match the servicemonitors created',
    '    ##',
    '    serviceMonitorSelectorNilUsesHelmValues: true',
    '    serviceMonitorSelector: {}',
    '    serviceMonitorNamespaceSelector: {}',
    '    podMonitorSelectorNilUsesHelmValues: true',
    '    podMonitorSelector: {}',
    '    podMonitorNamespaceSelector: {}',
    '    ## How long to retain metrics',
    '    ##',
    '    retention: 10d',
    '    replicas: 1',
    '    logLevel: info',
    '    resources: {}',
    '',
  ].join('\n');

  function kpsNames(values, release) {
    var name = values.nameOverride || 'kube-prometheus-stack';
    var full = values.fullnameOverride ? String(values.fullnameOverride).slice(0, 26).replace(/-+$/, '') : (release.name.indexOf(name) >= 0 ? release.name : release.name + '-' + name).slice(0, 26).replace(/-+$/, '');
    return { full: full, ns: values.namespaceOverride || release.namespace, rel: release.name };
  }

  var DEFAULT_RULES = [
    ['general.rules', [
      { alert: 'TargetDown', annotations: { description: '{{ printf "%.4g" $value }}% of the {{ $labels.job }}/{{ $labels.service }} targets in {{ $labels.namespace }} namespace are down.', runbook_url: 'https://runbooks.prometheus-operator.dev/runbooks/general/targetdown', summary: 'One or more targets are unreachable.' }, expr: '100 * (count(up == 0) BY (cluster, job, namespace, service) / count(up) BY (cluster, job, namespace, service)) > 10', for: '10m', labels: { severity: 'warning' } },
      { alert: 'Watchdog', annotations: { description: 'This is an alert meant to ensure that the entire alerting pipeline is functional.\nThis alert is always firing, therefore it should always be firing in Alertmanager\nand always fire against a receiver. There are integrations with various notification\nmechanisms that send a notification when this alert is not firing. For example the\n"DeadMansSnitch" integration in PagerDuty.\n', runbook_url: 'https://runbooks.prometheus-operator.dev/runbooks/general/watchdog', summary: 'An alert that should always be firing to certify that Alertmanager is working properly.' }, expr: 'vector(1)', labels: { severity: 'none' } },
      { alert: 'InfoInhibitor', annotations: { description: 'This is an alert that is used to inhibit info alerts.\nBy themselves, the info-level alerts are sometimes very noisy, but they are relevant when combined with\nother alerts.\n', runbook_url: 'https://runbooks.prometheus-operator.dev/runbooks/general/infoinhibitor', summary: 'Info-level alert inhibition.' }, expr: 'ALERTS{severity = "info"} == 1 unless on (namespace) ALERTS{alertname != "InfoInhibitor", severity =~ "warning|critical", alertstate="firing"} == 1', labels: { severity: 'none' } },
    ]],
    ['kubernetes-apps', [
      { alert: 'KubePodCrashLooping', annotations: { description: 'Pod {{ $labels.namespace }}/{{ $labels.pod }} ({{ $labels.container }}) is in waiting state (reason: "CrashLoopBackOff").', runbook_url: 'https://runbooks.prometheus-operator.dev/runbooks/kubernetes/kubepodcrashlooping', summary: 'Pod is crash looping.' }, expr: 'max_over_time(kube_pod_container_status_waiting_reason{reason="CrashLoopBackOff", job="kube-state-metrics", namespace=~".*"}[5m]) >= 1', for: '15m', labels: { severity: 'warning' } },
      { alert: 'KubePodNotReady', annotations: { description: 'Pod {{ $labels.namespace }}/{{ $labels.pod }} has been in a non-ready state for longer than 15 minutes.', runbook_url: 'https://runbooks.prometheus-operator.dev/runbooks/kubernetes/kubepodnotready', summary: 'Pod has been in a non-ready state for more than 15 minutes.' }, expr: 'sum by (namespace, pod, cluster) (max by (namespace, pod, cluster) (kube_pod_status_phase{job="kube-state-metrics", namespace=~".*", phase=~"Pending|Unknown|Failed"})) > 0', for: '15m', labels: { severity: 'warning' } },
      { alert: 'KubeDeploymentReplicasMismatch', annotations: { description: 'Deployment {{ $labels.namespace }}/{{ $labels.deployment }} has not matched the expected number of replicas for longer than 15 minutes.', runbook_url: 'https://runbooks.prometheus-operator.dev/runbooks/kubernetes/kubedeploymentreplicasmismatch', summary: 'Deployment has not matched the expected number of replicas.' }, expr: '(kube_deployment_spec_replicas{job="kube-state-metrics", namespace=~".*"} > kube_deployment_status_replicas_available{job="kube-state-metrics", namespace=~".*"}) and (changes(kube_deployment_status_replicas_updated{job="kube-state-metrics", namespace=~".*"}[10m]) == 0)', for: '15m', labels: { severity: 'warning' } },
      { alert: 'KubeContainerWaiting', annotations: { description: 'pod/{{ $labels.pod }} in namespace {{ $labels.namespace }} on container {{ $labels.container}} has been in waiting state for longer than 1 hour. (reason: "{{ $labels.reason }}").', runbook_url: 'https://runbooks.prometheus-operator.dev/runbooks/kubernetes/kubecontainerwaiting', summary: 'Pod container waiting longer than 1 hour' }, expr: 'kube_pod_container_status_waiting_reason{reason!="CrashLoopBackOff", job="kube-state-metrics", namespace=~".*"} > 0', for: '1h', labels: { severity: 'warning' } },
    ]],
    ['kubernetes-system-controller-manager', [
      { alert: 'KubeControllerManagerDown', annotations: { description: 'KubeControllerManager has disappeared from Prometheus target discovery.', runbook_url: 'https://runbooks.prometheus-operator.dev/runbooks/kubernetes/kubecontrollermanagerdown', summary: 'Target disappeared from Prometheus target discovery.' }, expr: 'absent(up{job="kube-controller-manager"} == 1)', for: '15m', labels: { severity: 'critical' } },
    ]],
    ['kubernetes-system-scheduler', [
      { alert: 'KubeSchedulerDown', annotations: { description: 'KubeScheduler has disappeared from Prometheus target discovery.', runbook_url: 'https://runbooks.prometheus-operator.dev/runbooks/kubernetes/kubeschedulerdown', summary: 'Target disappeared from Prometheus target discovery.' }, expr: 'absent(up{job="kube-scheduler"} == 1)', for: '15m', labels: { severity: 'critical' } },
    ]],
    ['kubernetes-system-kube-proxy', [
      { alert: 'KubeProxyDown', annotations: { description: 'KubeProxy has disappeared from Prometheus target discovery.', runbook_url: 'https://runbooks.prometheus-operator.dev/runbooks/kubernetes/kubeproxydown', summary: 'Target disappeared from Prometheus target discovery.' }, expr: 'absent(up{job="kube-proxy"} == 1)', for: '15m', labels: { severity: 'critical' } },
    ]],
    ['node-exporter', [
      { alert: 'NodeFilesystemAlmostOutOfSpace', annotations: { description: 'Filesystem on {{ $labels.device }}, mounted on {{ $labels.mountpoint }}, at {{ $labels.instance }} has only {{ printf "%.2f" $value }}% available space left.', runbook_url: 'https://runbooks.prometheus-operator.dev/runbooks/node/nodefilesystemalmostoutofspace', summary: 'Filesystem has less than 5% space left.' }, expr: '(node_filesystem_avail_bytes{job="node-exporter",fstype!="",mountpoint!=""} / node_filesystem_size_bytes{job="node-exporter",fstype!="",mountpoint!=""} * 100 < 5 and node_filesystem_readonly{job="node-exporter",fstype!="",mountpoint!=""} == 0)', for: '30m', labels: { severity: 'warning' } },
    ]],
    ['k8s.rules.container_cpu_usage_seconds_total', [
      { expr: 'sum by (cluster, namespace, pod, container) (rate(container_cpu_usage_seconds_total{job="kubelet", metrics_path="/metrics/cadvisor", image!=""}[5m]))', record: 'node_namespace_pod_container:container_cpu_usage_seconds_total:sum_rate5m' },
    ]],
  ];

  function kpsRender(values, release, cluster) {
    var N = kpsNames(values, release), full = N.full, ns = N.ns;
    var V = kpsVersions(release.chartVersion);
    var chartLabel = 'kube-prometheus-stack-' + release.chartVersion;
    var base = { 'app.kubernetes.io/managed-by': 'Helm', 'app.kubernetes.io/instance': N.rel, 'app.kubernetes.io/version': release.chartVersion, 'app.kubernetes.io/part-of': 'kube-prometheus-stack', chart: chartLabel, release: N.rel, heritage: 'Helm' };
    function lbl(app, extra) { return Object.assign({ app: full + '-' + app }, base, extra || {}); }
    var objs = [];
    var ps = (values.prometheus && values.prometheus.prometheusSpec) || {};
    var smSel = ps.serviceMonitorSelectorNilUsesHelmValues !== false && !Object.keys(ps.serviceMonitorSelector || {}).length ? { matchLabels: { release: N.rel } } : (ps.serviceMonitorSelector || {});
    var pmSel = ps.podMonitorSelectorNilUsesHelmValues !== false && !Object.keys(ps.podMonitorSelector || {}).length ? { matchLabels: { release: N.rel } } : (ps.podMonitorSelector || {});
    var ruleSel = ps.ruleSelectorNilUsesHelmValues !== false && !Object.keys(ps.ruleSelector || {}).length ? { matchLabels: { release: N.rel } } : (ps.ruleSelector || {});
    var gfName = N.rel.indexOf('grafana') >= 0 ? N.rel : N.rel + '-grafana';
    var ksmName = N.rel.indexOf('kube-state-metrics') >= 0 ? N.rel : N.rel + '-kube-state-metrics';
    var neName = N.rel.indexOf('prometheus-node-exporter') >= 0 ? N.rel : N.rel + '-prometheus-node-exporter';
    var srcAnn = function (o, src) { o.metadata.annotations = Object.assign({}, o.metadata.annotations || {}, { 'kubesim/source': src }); return o; };

    /* Prometheus Operator */
    if (values.prometheusOperator && values.prometheusOperator.enabled !== false) {
      var opName = full + '-operator';
      var opSel = { app: full + '-operator', release: N.rel };
      objs.push(srcAnn({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: opName, namespace: ns, labels: lbl('operator', { 'app.kubernetes.io/name': 'kube-prometheus-stack-prometheus-operator', 'app.kubernetes.io/component': 'prometheus-operator' }) }, automountServiceAccountToken: true }, 'templates/prometheus-operator/serviceaccount.yaml'));
      objs.push(srcAnn({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: opName, labels: lbl('operator') }, rules: [{ apiGroups: [MON], resources: ['alertmanagers', 'alertmanagers/finalizers', 'alertmanagers/status', 'alertmanagerconfigs', 'prometheuses', 'prometheuses/finalizers', 'prometheuses/status', 'prometheusagents', 'prometheusagents/finalizers', 'prometheusagents/status', 'thanosrulers', 'thanosrulers/finalizers', 'thanosrulers/status', 'scrapeconfigs', 'servicemonitors', 'podmonitors', 'probes', 'prometheusrules'], verbs: ['*'] }, { apiGroups: ['apps'], resources: ['statefulsets'], verbs: ['*'] }, { apiGroups: [''], resources: ['configmaps', 'secrets'], verbs: ['*'] }, { apiGroups: [''], resources: ['pods'], verbs: ['list', 'delete'] }, { apiGroups: [''], resources: ['services', 'services/finalizers', 'endpoints'], verbs: ['get', 'create', 'update', 'delete'] }, { apiGroups: [''], resources: ['nodes'], verbs: ['list', 'watch'] }, { apiGroups: [''], resources: ['namespaces'], verbs: ['get', 'list', 'watch'] }] }, 'templates/prometheus-operator/clusterrole.yaml'));
      objs.push(srcAnn({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: opName, labels: lbl('operator') }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: opName }, subjects: [{ kind: 'ServiceAccount', name: opName, namespace: ns }] }, 'templates/prometheus-operator/clusterrolebinding.yaml'));
      objs.push(srcAnn({ apiVersion: 'v1', kind: 'Service', metadata: { name: opName, namespace: ns, labels: lbl('operator') }, spec: { ports: [{ name: 'https', port: 443, targetPort: 'https' }], selector: opSel, type: 'ClusterIP' } }, 'templates/prometheus-operator/service.yaml'));
      objs.push(srcAnn({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: opName, namespace: ns, labels: lbl('operator', { 'app.kubernetes.io/name': 'kube-prometheus-stack-prometheus-operator', 'app.kubernetes.io/component': 'prometheus-operator' }) },
        spec: { replicas: 1, revisionHistoryLimit: 10, selector: { matchLabels: opSel },
          template: { metadata: { labels: lbl('operator', { 'app.kubernetes.io/name': 'kube-prometheus-stack-prometheus-operator', 'app.kubernetes.io/component': 'prometheus-operator' }) },
            spec: { containers: [{ name: 'kube-prometheus-stack', image: 'quay.io/prometheus-operator/prometheus-operator:' + V.app, imagePullPolicy: 'IfNotPresent',
              args: ['--kubelet-service=kube-system/' + full + '-kubelet', '--kubelet-endpoints=true', '--kubelet-endpointslice=false', '--localhost=127.0.0.1', '--prometheus-config-reloader=quay.io/prometheus-operator/prometheus-config-reloader:' + V.app, '--config-reloader-cpu-request=0', '--config-reloader-cpu-limit=0', '--config-reloader-memory-request=0', '--config-reloader-memory-limit=0', '--thanos-default-base-image=quay.io/thanos/thanos:' + V.thanos, '--secret-field-selector=type!=kubernetes.io/dockercfg,type!=kubernetes.io/service-account-token,type!=helm.sh/release.v1', '--web.enable-tls=true', '--web.cert-file=/cert/cert', '--web.key-file=/cert/key', '--web.listen-address=:10250', '--web.tls-min-version=VersionTLS13'],
              ports: [{ containerPort: 10250, name: 'https' }], env: [{ name: 'GOGC', value: '30' }], resources: (values.prometheusOperator || {}).resources || {},
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true },
              volumeMounts: [{ name: 'tls-secret', mountPath: '/cert', readOnly: true }],
              readinessProbe: { httpGet: { path: '/healthz', port: 'https', scheme: 'HTTPS' }, initialDelaySeconds: 0, periodSeconds: 10, timeoutSeconds: 1, successThreshold: 1, failureThreshold: 3 },
              livenessProbe: { httpGet: { path: '/healthz', port: 'https', scheme: 'HTTPS' }, initialDelaySeconds: 0, periodSeconds: 10, timeoutSeconds: 1, successThreshold: 1, failureThreshold: 3 } }],
              volumes: [{ name: 'tls-secret', secret: { defaultMode: 420, secretName: full + '-admission' } }],
              securityContext: { fsGroup: 65534, runAsGroup: 65534, runAsNonRoot: true, runAsUser: 65534, seccompProfile: { type: 'RuntimeDefault' } }, serviceAccountName: opName, automountServiceAccountToken: true } } } }, 'templates/prometheus-operator/deployment.yaml'));
      objs.push(srcAnn({ apiVersion: 'v1', kind: 'Secret', metadata: { name: full + '-admission', namespace: ns, labels: lbl('admission'), annotations: { 'helm.sh/hook': 'pre-install,pre-upgrade', 'helm.sh/hook-delete-policy': 'before-hook-creation' } }, type: 'Opaque', data: { ca: U().b64encode('-----BEGIN CERTIFICATE-----\n' + P.digest('ca' + N.rel, 64) + '\n-----END CERTIFICATE-----\n'), cert: U().b64encode('-----BEGIN CERTIFICATE-----\n' + P.digest('cert' + N.rel, 64) + '\n-----END CERTIFICATE-----\n'), key: U().b64encode('-----BEGIN EC PRIVATE KEY-----\n' + P.digest('key' + N.rel, 64) + '\n-----END EC PRIVATE KEY-----\n') } }, 'templates/prometheus-operator/admission-webhooks/job-patch/job-createSecret.yaml'));
      if (values.prometheusOperator.admissionWebhooks && values.prometheusOperator.admissionWebhooks.enabled !== false) {
        var wh = { name: 'prometheusrulemutate.monitoring.coreos.com', failurePolicy: 'Ignore', rules: [{ apiGroups: [MON], apiVersions: ['*'], resources: ['prometheusrules'], operations: ['CREATE', 'UPDATE'] }], clientConfig: { service: { namespace: ns, name: opName, path: '/admission-prometheusrules/mutate' } }, timeoutSeconds: 10, admissionReviewVersions: ['v1', 'v1beta1'], sideEffects: 'None' };
        objs.push(srcAnn({ apiVersion: 'admissionregistration.k8s.io/v1', kind: 'MutatingWebhookConfiguration', metadata: { name: full + '-admission', labels: lbl('admission') }, webhooks: [wh] }, 'templates/prometheus-operator/admission-webhooks/mutatingWebhookConfiguration.yaml'));
        var vw = U().clone(wh); vw.name = 'prometheusrulevalidate.monitoring.coreos.com'; vw.clientConfig.service.path = '/admission-prometheusrules/validate';
        objs.push(srcAnn({ apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingWebhookConfiguration', metadata: { name: full + '-admission', labels: lbl('admission') }, webhooks: [vw] }, 'templates/prometheus-operator/admission-webhooks/validatingWebhookConfiguration.yaml'));
      }
      objs.push(sm(full + '-operator', ns, lbl('operator'), { matchLabels: { app: full + '-operator', release: N.rel } }, [ns], [{ port: 'https', scheme: 'https', honorLabels: true, tlsConfig: { serverName: full + '-operator', ca: { secret: { name: full + '-admission', key: 'ca', optional: false } } } }], 'templates/prometheus-operator/servicemonitor.yaml'));
    }

    /* Prometheus */
    if (values.prometheus && values.prometheus.enabled !== false) {
      var pName = full + '-prometheus';
      objs.push(srcAnn({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: pName, namespace: ns, labels: lbl('prometheus', { 'app.kubernetes.io/name': 'kube-prometheus-stack-prometheus', 'app.kubernetes.io/component': 'prometheus' }) }, automountServiceAccountToken: true }, 'templates/prometheus/serviceaccount.yaml'));
      objs.push(srcAnn({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: pName, labels: lbl('prometheus') }, rules: [{ apiGroups: [''], resources: ['nodes', 'nodes/metrics', 'services', 'endpoints', 'pods'], verbs: ['get', 'list', 'watch'] }, { apiGroups: ['discovery.k8s.io'], resources: ['endpointslices'], verbs: ['get', 'list', 'watch'] }, { apiGroups: ['networking.k8s.io'], resources: ['ingresses'], verbs: ['get', 'list', 'watch'] }, { nonResourceURLs: ['/metrics', '/metrics/cadvisor'], verbs: ['get'] }] }, 'templates/prometheus/clusterrole.yaml'));
      objs.push(srcAnn({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: pName, labels: lbl('prometheus') }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: pName }, subjects: [{ kind: 'ServiceAccount', name: pName, namespace: ns }] }, 'templates/prometheus/clusterrolebinding.yaml'));
      var psvc = (values.prometheus && values.prometheus.service) || {};
      objs.push(srcAnn({ apiVersion: 'v1', kind: 'Service', metadata: { name: pName, namespace: ns, labels: lbl('prometheus', { 'self-monitor': 'true' }) },
        spec: { ports: [{ name: 'http-web', port: psvc.port || 9090, targetPort: psvc.targetPort || 9090 }, { name: 'reloader-web', appProtocol: 'http', port: 8080, targetPort: 'reloader-web' }], publishNotReadyAddresses: false, selector: { 'app.kubernetes.io/name': 'prometheus', 'operator.prometheus.io/name': pName }, sessionAffinity: 'None', type: psvc.type || 'ClusterIP' } }, 'templates/prometheus/service.yaml'));
      objs.push(srcAnn({ apiVersion: MON + '/v1', kind: 'Prometheus', metadata: { name: pName, namespace: ns, labels: lbl('prometheus') },
        spec: { alerting: { alertmanagers: values.alertmanager && values.alertmanager.enabled !== false ? [{ namespace: ns, name: full + '-alertmanager', port: 'http-web', pathPrefix: '/', apiVersion: 'v2' }] : [] },
          image: 'quay.io/prometheus/prometheus:' + V.prom, version: V.prom, externalUrl: 'http://' + pName + '.' + ns + ':9090', paused: false, replicas: ps.replicas || 1, shards: 1, logLevel: ps.logLevel || 'info', logFormat: 'logfmt', listenLocal: false, enableAdminAPI: false,
          retention: ps.retention || '10d', tsdb: { outOfOrderTimeWindow: '0s' }, walCompression: true, routePrefix: '/', serviceAccountName: pName,
          serviceMonitorSelector: smSel, serviceMonitorNamespaceSelector: ps.serviceMonitorNamespaceSelector || {}, podMonitorSelector: pmSel, podMonitorNamespaceSelector: ps.podMonitorNamespaceSelector || {},
          probeSelector: { matchLabels: { release: N.rel } }, probeNamespaceSelector: {}, ruleSelector: ruleSel, ruleNamespaceSelector: {}, scrapeConfigSelector: { matchLabels: { release: N.rel } }, scrapeConfigNamespaceSelector: {},
          scrapeInterval: ps.scrapeInterval || undefined, evaluationInterval: ps.evaluationInterval || undefined,
          securityContext: { fsGroup: 2000, runAsGroup: 2000, runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: 'RuntimeDefault' } }, portName: 'http-web', hostNetwork: false, resources: ps.resources || {} } }, 'templates/prometheus/prometheus.yaml'));
      objs.push(sm(pName, ns, lbl('prometheus'), { matchLabels: { app: full + '-prometheus', release: N.rel, 'self-monitor': 'true' } }, [ns], [{ port: 'http-web', path: '/metrics' }, { port: 'reloader-web', path: '/metrics' }], 'templates/prometheus/servicemonitor.yaml'));
      if (values.defaultRules && values.defaultRules.create !== false) {
        DEFAULT_RULES.forEach(function (g) {
          objs.push(srcAnn({ apiVersion: MON + '/v1', kind: 'PrometheusRule', metadata: { name: (full + '-' + g[0].replace(/_/g, '-')).slice(0, 63).replace(/[-.]+$/, ''), namespace: ns, labels: lbl('kube-prometheus-stack') }, spec: { groups: [{ name: g[0], rules: g[1] }] } }, 'templates/prometheus/rules-1.14/' + g[0].replace(/\.rules$/, '') + '.yaml'));
        });
      }
    }

    /* Alertmanager */
    if (values.alertmanager && values.alertmanager.enabled !== false) {
      var aName = full + '-alertmanager';
      var am = values.alertmanager, amSpec = am.alertmanagerSpec || {};
      objs.push(srcAnn({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: aName, namespace: ns, labels: lbl('alertmanager', { 'app.kubernetes.io/name': 'kube-prometheus-stack-alertmanager', 'app.kubernetes.io/component': 'alertmanager' }) }, automountServiceAccountToken: true }, 'templates/alertmanager/serviceaccount.yaml'));
      objs.push(srcAnn({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'alertmanager-' + aName, namespace: ns, labels: lbl('alertmanager') }, data: { 'alertmanager.yaml': U().b64encode(KS.yaml.stringify(am.config || {})) } }, 'templates/alertmanager/secret.yaml'));
      objs.push(srcAnn({ apiVersion: 'v1', kind: 'Service', metadata: { name: aName, namespace: ns, labels: lbl('alertmanager', { 'self-monitor': 'true' }) },
        spec: { ports: [{ name: 'http-web', port: (am.service || {}).port || 9093, targetPort: (am.service || {}).targetPort || 9093, protocol: 'TCP' }, { name: 'reloader-web', appProtocol: 'http', port: 8080, targetPort: 'reloader-web' }], selector: { 'app.kubernetes.io/name': 'alertmanager', alertmanager: aName }, sessionAffinity: 'None', type: (am.service || {}).type || 'ClusterIP' } }, 'templates/alertmanager/service.yaml'));
      objs.push(srcAnn({ apiVersion: MON + '/v1', kind: 'Alertmanager', metadata: { name: aName, namespace: ns, labels: lbl('alertmanager') },
        spec: { image: 'quay.io/prometheus/alertmanager:' + V.am, version: V.am, replicas: amSpec.replicas || 1, listenLocal: false, serviceAccountName: aName, externalUrl: 'http://' + aName + '.' + ns + ':9093', paused: false, logFormat: 'logfmt', logLevel: amSpec.logLevel || 'info', retention: amSpec.retention || '120h', alertmanagerConfigSelector: {}, alertmanagerConfigNamespaceSelector: {}, routePrefix: '/', securityContext: { fsGroup: 2000, runAsGroup: 2000, runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: 'RuntimeDefault' } }, portName: 'http-web', resources: amSpec.resources || {} } }, 'templates/alertmanager/alertmanager.yaml'));
      objs.push(sm(aName, ns, lbl('alertmanager'), { matchLabels: { app: full + '-alertmanager', release: N.rel, 'self-monitor': 'true' } }, [ns], [{ port: 'http-web', path: '/metrics' }, { port: 'reloader-web', path: '/metrics' }], 'templates/alertmanager/servicemonitor.yaml'));
    }

    /* Kubernetes component ServiceMonitors and their headless Services */
    function component(key, svcName, job, selector, port, portName, scheme, src) {
      objs.push(srcAnn({ apiVersion: 'v1', kind: 'Service', metadata: { name: full + '-' + svcName, namespace: 'kube-system', labels: lbl(svcName, { jobLabel: job }) }, spec: { clusterIP: 'None', ports: [{ name: portName, port: port, protocol: 'TCP', targetPort: port }], selector: selector, type: 'ClusterIP' } }, 'templates/exporters/' + key + '/service.yaml'));
      objs.push(sm(full + '-' + svcName, ns, lbl(svcName), { matchLabels: { app: full + '-' + svcName, release: N.rel } }, ['kube-system'], [{ port: portName, scheme: scheme, bearerTokenFile: scheme === 'https' ? '/var/run/secrets/kubernetes.io/serviceaccount/token' : undefined, tlsConfig: scheme === 'https' ? { caFile: '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt', insecureSkipVerify: true } : undefined }], 'templates/exporters/' + key + '/servicemonitor.yaml', 'jobLabel'));
    }
    if (values.kubernetesServiceMonitors && values.kubernetesServiceMonitors.enabled !== false) {
      if (values.kubeApiServer && values.kubeApiServer.enabled !== false) {
        objs.push(sm(full + '-apiserver', ns, lbl('apiserver'), { matchLabels: { component: 'apiserver', provider: 'kubernetes' } }, ['default'], [{ port: 'https', scheme: 'https', bearerTokenFile: '/var/run/secrets/kubernetes.io/serviceaccount/token', tlsConfig: { caFile: '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt', serverName: 'kubernetes', insecureSkipVerify: false }, metricRelabelings: [] }], 'templates/exporters/kube-api-server/servicemonitor.yaml', 'component'));
      }
      if (values.kubelet && values.kubelet.enabled !== false) {
        objs.push(sm(full + '-kubelet', ns, lbl('kubelet'), { matchLabels: { 'app.kubernetes.io/name': 'kubelet', 'k8s-app': 'kubelet' } }, ['kube-system'], [
          { port: 'https-metrics', scheme: 'https', honorLabels: true, honorTimestamps: true, path: '/metrics', bearerTokenFile: '/var/run/secrets/kubernetes.io/serviceaccount/token', tlsConfig: { caFile: '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt', insecureSkipVerify: true } },
          { port: 'https-metrics', scheme: 'https', honorLabels: true, honorTimestamps: true, path: '/metrics/cadvisor', interval: '10s', bearerTokenFile: '/var/run/secrets/kubernetes.io/serviceaccount/token', tlsConfig: { caFile: '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt', insecureSkipVerify: true } },
          { port: 'https-metrics', scheme: 'https', honorLabels: true, honorTimestamps: true, path: '/metrics/probes', bearerTokenFile: '/var/run/secrets/kubernetes.io/serviceaccount/token', tlsConfig: { caFile: '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt', insecureSkipVerify: true } }], 'templates/exporters/kubelet/servicemonitor.yaml', 'k8s-app'));
      }
      if (values.kubeControllerManager && values.kubeControllerManager.enabled !== false) component('kube-controller-manager', 'kube-controller-manager', 'kube-controller-manager', { component: 'kube-controller-manager' }, 10257, 'http-metrics', 'https');
      if (values.coreDns && values.coreDns.enabled !== false) component('core-dns', 'coredns', 'coredns', { 'k8s-app': 'kube-dns' }, 9153, 'http-metrics', 'http');
      if (values.kubeEtcd && values.kubeEtcd.enabled !== false) component('kube-etcd', 'kube-etcd', 'kube-etcd', { component: 'etcd' }, 2381, 'http-metrics', 'http');
      if (values.kubeScheduler && values.kubeScheduler.enabled !== false) component('kube-scheduler', 'kube-scheduler', 'kube-scheduler', { component: 'kube-scheduler' }, 10259, 'http-metrics', 'https');
      if (values.kubeProxy && values.kubeProxy.enabled !== false) component('kube-proxy', 'kube-proxy', 'kube-proxy', { 'k8s-app': 'kube-proxy' }, 10249, 'http-metrics', 'http');
    }

    /* Grafana (subchart) */
    var gf = values.grafana || {};
    if (gf.enabled !== false) {
      var gfNs = gf.namespaceOverride || ns;
      var gfL = { 'helm.sh/chart': 'grafana-' + (V.grafanaChart || (V.grafana === '11.3.0' ? '8.6.0' : '10.1.4')), 'app.kubernetes.io/name': 'grafana', 'app.kubernetes.io/instance': N.rel, 'app.kubernetes.io/version': kpsBase(V.grafana), 'app.kubernetes.io/managed-by': 'Helm' };
      var gfSel = { 'app.kubernetes.io/name': 'grafana', 'app.kubernetes.io/instance': N.rel };
      var gsrc = function (o, f) { return srcAnn(o, 'charts/grafana/templates/' + f); };
      objs.push(gsrc({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: gfName, namespace: gfNs, labels: gfL }, automountServiceAccountToken: false }, 'serviceaccount.yaml'));
      objs.push(gsrc({ apiVersion: 'v1', kind: 'Secret', metadata: { name: gfName, namespace: gfNs, labels: gfL }, type: 'Opaque', data: { 'admin-user': U().b64encode(String(gf.adminUser || 'admin')), 'admin-password': U().b64encode(String(gf.adminPassword || 'prom-operator')), 'ldap-toml': '' } }, 'secret.yaml'));
      objs.push(gsrc({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: gfName, namespace: gfNs, labels: gfL }, data: { 'grafana.ini': '[analytics]\ncheck_for_updates = true\n[grafana_net]\nurl = https://grafana.net\n[log]\nmode = console\n[paths]\ndata = /var/lib/grafana/\nlogs = /var/log/grafana\nplugins = /var/lib/grafana/plugins\nprovisioning = /etc/grafana/provisioning\n[server]\ndomain = \'\'\n' } }, 'configmap.yaml'));
      objs.push(gsrc({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: gfName + '-config-dashboards', namespace: gfNs, labels: gfL }, data: { 'provider.yaml': 'apiVersion: 1\nproviders:\n  - name: \'sidecarProvider\'\n    orgId: 1\n    type: file\n    disableDeletion: false\n    allowUiUpdates: false\n    updateIntervalSeconds: 30\n    options:\n      foldersFromFilesStructure: false\n      path: /tmp/dashboards\n' } }, 'configmap-dashboard-provider.yaml'));
      objs.push(srcAnn({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: full + '-grafana-datasource', namespace: gfNs, labels: lbl('kube-prometheus-stack-grafana', { grafana_datasource: '1' }) }, data: { 'datasource.yaml': 'apiVersion: 1\ndatasources:\n- name: "Prometheus"\n  type: prometheus\n  uid: prometheus\n  url: http://' + full + '-prometheus.' + ns + ':9090/\n  access: proxy\n  isDefault: true\n  jsonData:\n    httpMethod: POST\n    timeInterval: 30s\n- name: "Alertmanager"\n  type: alertmanager\n  uid: alertmanager\n  url: http://' + full + '-alertmanager.' + ns + ':9093/\n  access: proxy\n  jsonData:\n    handleGrafanaManagedAlerts: false\n    implementation: prometheus\n' } }, 'templates/grafana/configmaps-datasources.yaml'));
      if (gf.defaultDashboardsEnabled !== false) {
        DASHBOARDS.forEach(function (d) {
          var dcm = srcAnn({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: full + '-' + d[0], namespace: gfNs, labels: lbl('kube-prometheus-stack-grafana', { grafana_dashboard: '1' }) }, data: {} }, 'templates/grafana/dashboards-1.14/' + d[0] + '.yaml');
          dcm.data[d[0] + '.json'] = JSON.stringify({ title: d[1], uid: P.digest(d[0], 32), tags: ['kubernetes-mixin'], timezone: 'utc', schemaVersion: 39, panels: [] });
          objs.push(dcm);
        });
      }
      objs.push(gsrc({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: gfName + '-clusterrole', labels: gfL }, rules: [{ apiGroups: [''], resources: ['configmaps', 'secrets'], verbs: ['get', 'watch', 'list'] }] }, 'clusterrole.yaml'));
      objs.push(gsrc({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: gfName + '-clusterrolebinding', labels: gfL }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: gfName + '-clusterrole' }, subjects: [{ kind: 'ServiceAccount', name: gfName, namespace: gfNs }] }, 'clusterrolebinding.yaml'));
      objs.push(gsrc({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: gfName, namespace: gfNs, labels: gfL }, rules: [] }, 'role.yaml'));
      objs.push(gsrc({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: gfName, namespace: gfNs, labels: gfL }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: gfName }, subjects: [{ kind: 'ServiceAccount', name: gfName, namespace: gfNs }] }, 'rolebinding.yaml'));
      var gs = gf.service || {};
      objs.push(gsrc({ apiVersion: 'v1', kind: 'Service', metadata: { name: gfName, namespace: gfNs, labels: gfL }, spec: { type: gs.type || 'ClusterIP', ports: [{ name: gs.portName || 'http-web', port: gs.port || 80, protocol: 'TCP', targetPort: 3000 }], selector: gfSel } }, 'service.yaml'));
      var sidecarEnv = function (label, folder, type) {
        return [{ name: 'METHOD', value: 'WATCH' }, { name: 'LABEL', value: label }, { name: 'LABEL_VALUE', value: '1' }, { name: 'FOLDER', value: folder }, { name: 'RESOURCE', value: 'both' }, { name: 'NAMESPACE', value: 'ALL' }, { name: 'REQ_USERNAME', valueFrom: { secretKeyRef: { name: gfName, key: 'admin-user' } } }, { name: 'REQ_PASSWORD', valueFrom: { secretKeyRef: { name: gfName, key: 'admin-password' } } }, { name: 'REQ_URL', value: 'http://localhost:3000/api/admin/provisioning/' + type + '/reload' }, { name: 'REQ_METHOD', value: 'POST' }];
      };
      objs.push(gsrc({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: gfName, namespace: gfNs, labels: gfL },
        spec: { replicas: 1, revisionHistoryLimit: 10, selector: { matchLabels: gfSel }, strategy: { type: 'RollingUpdate' },
          template: { metadata: { labels: gfL, annotations: { 'checksum/config': P.digest('gfcfg' + N.rel, 64), 'checksum/sc-dashboard-provider-config': P.digest('gfprov' + N.rel, 64), 'checksum/secret': P.digest('gfsec' + gf.adminPassword, 64), 'kubectl.kubernetes.io/default-container': 'grafana' } },
            spec: { serviceAccountName: gfName, automountServiceAccountToken: true, securityContext: { fsGroup: 472, runAsGroup: 472, runAsNonRoot: true, runAsUser: 472 }, enableServiceLinks: true,
              containers: [
                { name: 'grafana-sc-dashboard', image: 'quay.io/kiwigrid/k8s-sidecar:' + V.sidecar, imagePullPolicy: 'IfNotPresent', env: sidecarEnv('grafana_dashboard', '/tmp/dashboards', 'dashboards'), securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } }, volumeMounts: [{ name: 'sc-dashboard-volume', mountPath: '/tmp/dashboards' }] },
                { name: 'grafana-sc-datasources', image: 'quay.io/kiwigrid/k8s-sidecar:' + V.sidecar, imagePullPolicy: 'IfNotPresent', env: sidecarEnv('grafana_datasource', '/etc/grafana/provisioning/datasources', 'datasources'), securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } }, volumeMounts: [{ name: 'sc-datasources-volume', mountPath: '/etc/grafana/provisioning/datasources' }] },
                { name: 'grafana', image: 'docker.io/grafana/grafana:' + V.grafana, imagePullPolicy: 'IfNotPresent', securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } },
                  volumeMounts: [{ name: 'config', mountPath: '/etc/grafana/grafana.ini', subPath: 'grafana.ini' }, { name: 'storage', mountPath: '/var/lib/grafana' }, { name: 'sc-dashboard-volume', mountPath: '/tmp/dashboards' }, { name: 'sc-dashboard-provider', mountPath: '/etc/grafana/provisioning/dashboards/sc-dashboardproviders.yaml', subPath: 'provider.yaml' }, { name: 'sc-datasources-volume', mountPath: '/etc/grafana/provisioning/datasources' }],
                  ports: [{ name: 'grafana', containerPort: 3000, protocol: 'TCP' }, { name: 'gossip-tcp', containerPort: 9094, protocol: 'TCP' }, { name: 'gossip-udp', containerPort: 9094, protocol: 'UDP' }, { name: 'profiling', containerPort: 6060, protocol: 'TCP' }],
                  env: [{ name: 'POD_IP', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } }, { name: 'GF_SECURITY_ADMIN_USER', valueFrom: { secretKeyRef: { name: gfName, key: 'admin-user' } } }, { name: 'GF_SECURITY_ADMIN_PASSWORD', valueFrom: { secretKeyRef: { name: gfName, key: 'admin-password' } } }, { name: 'GF_PATHS_DATA', value: '/var/lib/grafana/' }, { name: 'GF_PATHS_LOGS', value: '/var/log/grafana' }, { name: 'GF_PATHS_PLUGINS', value: '/var/lib/grafana/plugins' }, { name: 'GF_PATHS_PROVISIONING', value: '/etc/grafana/provisioning' }],
                  livenessProbe: { failureThreshold: 10, httpGet: { path: '/api/health', port: 3000 }, initialDelaySeconds: 60, timeoutSeconds: 30 },
                  readinessProbe: { httpGet: { path: '/api/health', port: 3000 } } }],
              volumes: [{ name: 'config', configMap: { name: gfName } }, { name: 'storage', emptyDir: {} }, { name: 'sc-dashboard-volume', emptyDir: {} }, { name: 'sc-dashboard-provider', configMap: { name: gfName + '-config-dashboards' } }, { name: 'sc-datasources-volume', emptyDir: {} }] } } } }, 'deployment.yaml'));
      if (!gf.serviceMonitor || gf.serviceMonitor.enabled !== false) {
        objs.push(gsrc({ apiVersion: MON + '/v1', kind: 'ServiceMonitor', metadata: { name: gfName, namespace: gfNs, labels: Object.assign({}, gfL, { release: N.rel }) }, spec: { endpoints: [{ port: gs.portName || 'http-web', scheme: 'http', path: '/metrics', honorLabels: true }], jobLabel: N.rel, selector: { matchLabels: gfSel }, namespaceSelector: { matchNames: [gfNs] } } }, 'servicemonitor.yaml'));
      }
    }

    /* kube-state-metrics (subchart) */
    if (values.kubeStateMetrics && values.kubeStateMetrics.enabled !== false) {
      var kv = values['kube-state-metrics'] || {};
      var kNs = kv.namespaceOverride || ns;
      var kL = { 'helm.sh/chart': 'kube-state-metrics-' + (V.ksmChart || '5.27.0'), 'app.kubernetes.io/managed-by': 'Helm', 'app.kubernetes.io/component': 'metrics', 'app.kubernetes.io/part-of': 'kube-state-metrics', 'app.kubernetes.io/name': 'kube-state-metrics', 'app.kubernetes.io/instance': N.rel, 'app.kubernetes.io/version': V.ksm.replace(/^v/, ''), release: N.rel };
      var kSel = { 'app.kubernetes.io/name': 'kube-state-metrics', 'app.kubernetes.io/instance': N.rel };
      var ksrc = function (o, f) { return srcAnn(o, 'charts/kube-state-metrics/templates/' + f); };
      objs.push(ksrc({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: ksmName, namespace: kNs, labels: kL }, automountServiceAccountToken: true }, 'serviceaccount.yaml'));
      objs.push(ksrc({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: ksmName, labels: kL }, rules: [{ apiGroups: ['', 'apps', 'batch', 'autoscaling', 'networking.k8s.io', 'policy', 'storage.k8s.io', 'certificates.k8s.io', 'admissionregistration.k8s.io', 'coordination.k8s.io', 'discovery.k8s.io'], resources: ['*'], verbs: ['list', 'watch'] }] }, 'role.yaml'));
      objs.push(ksrc({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: ksmName, labels: kL }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: ksmName }, subjects: [{ kind: 'ServiceAccount', name: ksmName, namespace: kNs }] }, 'clusterrolebinding.yaml'));
      objs.push(ksrc({ apiVersion: 'v1', kind: 'Service', metadata: { name: ksmName, namespace: kNs, labels: kL, annotations: { 'prometheus.io/scrape': 'true' } }, spec: { type: 'ClusterIP', ports: [{ name: 'http', protocol: 'TCP', port: 8080, targetPort: 8080 }], selector: kSel } }, 'service.yaml'));
      objs.push(ksrc({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: ksmName, namespace: kNs, labels: kL },
        spec: { selector: { matchLabels: kSel }, replicas: 1, strategy: { type: 'RollingUpdate' }, revisionHistoryLimit: 10,
          template: { metadata: { labels: kL }, spec: { automountServiceAccountToken: true, hostNetwork: false, serviceAccountName: ksmName, securityContext: { fsGroup: 65534, runAsGroup: 65534, runAsNonRoot: true, runAsUser: 65534, seccompProfile: { type: 'RuntimeDefault' } },
            containers: [{ name: 'kube-state-metrics', args: ['--port=8080', '--resources=certificatesigningrequests,configmaps,cronjobs,daemonsets,deployments,endpoints,horizontalpodautoscalers,ingresses,jobs,leases,limitranges,mutatingwebhookconfigurations,namespaces,networkpolicies,nodes,persistentvolumeclaims,persistentvolumes,poddisruptionbudgets,pods,replicasets,replicationcontrollers,resourcequotas,secrets,services,statefulsets,storageclasses,validatingwebhookconfigurations,volumeattachments'],
              imagePullPolicy: 'IfNotPresent', image: 'registry.k8s.io/kube-state-metrics/kube-state-metrics:' + V.ksm, ports: [{ containerPort: 8080, name: 'http' }],
              livenessProbe: { failureThreshold: 3, httpGet: { httpHeaders: null, path: '/livez', port: 8080, scheme: 'HTTP' }, initialDelaySeconds: 5, periodSeconds: 10, successThreshold: 1, timeoutSeconds: 5 },
              readinessProbe: { failureThreshold: 3, httpGet: { httpHeaders: null, path: '/readyz', port: 8081, scheme: 'HTTP' }, initialDelaySeconds: 5, periodSeconds: 10, successThreshold: 1, timeoutSeconds: 5 },
              resources: {}, securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true } }] } } } }, 'deployment.yaml'));
      objs.push(ksrc({ apiVersion: MON + '/v1', kind: 'ServiceMonitor', metadata: { name: ksmName, namespace: kNs, labels: kL }, spec: { jobLabel: 'app.kubernetes.io/name', selector: { matchLabels: kSel }, endpoints: [{ port: 'http', honorLabels: true }] } }, 'servicemonitor.yaml'));
    }

    /* prometheus-node-exporter (subchart) */
    if (values.nodeExporter && values.nodeExporter.enabled !== false) {
      var nv = values['prometheus-node-exporter'] || {};
      var nNs = nv.namespaceOverride || ns;
      var nL = { 'helm.sh/chart': 'prometheus-node-exporter-' + (V.nodeChart || '4.42.0'), 'app.kubernetes.io/managed-by': 'Helm', 'app.kubernetes.io/component': 'metrics', 'app.kubernetes.io/part-of': 'prometheus-node-exporter', 'app.kubernetes.io/name': 'prometheus-node-exporter', 'app.kubernetes.io/instance': N.rel, 'app.kubernetes.io/version': V.nodeExp.replace(/^v/, ''), release: N.rel };
      var nSel = { 'app.kubernetes.io/name': 'prometheus-node-exporter', 'app.kubernetes.io/instance': N.rel };
      var nsrc = function (o, f) { return srcAnn(o, 'charts/prometheus-node-exporter/templates/' + f); };
      var jobLabel = (nv.podLabels && nv.podLabels.jobLabel) || 'node-exporter';
      objs.push(nsrc({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: neName, namespace: nNs, labels: nL }, automountServiceAccountToken: false }, 'serviceaccount.yaml'));
      objs.push(nsrc({ apiVersion: 'v1', kind: 'Service', metadata: { name: neName, namespace: nNs, labels: Object.assign({}, nL, { jobLabel: jobLabel }), annotations: { 'prometheus.io/scrape': 'true' } }, spec: { type: 'ClusterIP', ports: [{ port: 9100, targetPort: 9100, protocol: 'TCP', name: (nv.service && nv.service.portName) || 'http-metrics' }], selector: nSel } }, 'service.yaml'));
      objs.push(nsrc({ apiVersion: 'apps/v1', kind: 'DaemonSet', metadata: { name: neName, namespace: nNs, labels: nL },
        spec: { selector: { matchLabels: nSel }, revisionHistoryLimit: 10, updateStrategy: { rollingUpdate: { maxUnavailable: 1 }, type: 'RollingUpdate' },
          template: { metadata: { annotations: { 'cluster-autoscaler.kubernetes.io/safe-to-evict': 'true' }, labels: Object.assign({}, nL, { jobLabel: jobLabel }) },
            spec: { automountServiceAccountToken: false, securityContext: { fsGroup: 65534, runAsGroup: 65534, runAsNonRoot: true, runAsUser: 65534 }, serviceAccountName: neName,
              containers: [{ name: 'node-exporter', image: 'quay.io/prometheus/node-exporter:' + V.nodeExp, imagePullPolicy: 'IfNotPresent',
                args: ['--path.procfs=/host/proc', '--path.sysfs=/host/sys', '--path.rootfs=/host/root', '--path.udev.data=/host/root/run/udev/data', '--web.listen-address=[$(HOST_IP)]:9100', '--collector.filesystem.mount-points-exclude=^/(dev|proc|sys|var/lib/docker/.+|var/lib/kubelet/.+)($|/)', '--collector.filesystem.fs-types-exclude=^(autofs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|rpc_pipefs|securityfs|selinuxfs|squashfs|erofs|sysfs|tracefs)$'],
                securityContext: { readOnlyRootFilesystem: true }, env: [{ name: 'HOST_IP', value: '0.0.0.0' }], ports: [{ name: (nv.service && nv.service.portName) || 'http-metrics', containerPort: 9100, protocol: 'TCP' }],
                livenessProbe: { failureThreshold: 3, httpGet: { httpHeaders: null, path: '/', port: 9100, scheme: 'HTTP' }, initialDelaySeconds: 0, periodSeconds: 10, successThreshold: 1, timeoutSeconds: 1 },
                readinessProbe: { failureThreshold: 3, httpGet: { httpHeaders: null, path: '/', port: 9100, scheme: 'HTTP' }, initialDelaySeconds: 0, periodSeconds: 10, successThreshold: 1, timeoutSeconds: 1 },
                volumeMounts: [{ name: 'proc', mountPath: '/host/proc', readOnly: true }, { name: 'sys', mountPath: '/host/sys', readOnly: true }, { name: 'root', mountPath: '/host/root', mountPropagation: 'HostToContainer', readOnly: true }] }],
              hostNetwork: true, hostPID: true, hostIPC: false, nodeSelector: { 'kubernetes.io/os': 'linux' }, tolerations: [{ effect: 'NoSchedule', operator: 'Exists' }],
              volumes: [{ name: 'proc', hostPath: { path: '/proc' } }, { name: 'sys', hostPath: { path: '/sys' } }, { name: 'root', hostPath: { path: '/' } }] } } } }, 'daemonset.yaml'));
      objs.push(nsrc({ apiVersion: MON + '/v1', kind: 'ServiceMonitor', metadata: { name: neName, namespace: nNs, labels: nL }, spec: { jobLabel: 'jobLabel', selector: { matchLabels: nSel }, attachMetadata: { node: false }, endpoints: [{ port: (nv.service && nv.service.portName) || 'http-metrics', scheme: 'http' }] } }, 'servicemonitor.yaml'));
    }
    return objs;

    function sm(name, smNs, labels, selector, nsNames, endpoints, src, jobLabel) {
      var spec = { endpoints: endpoints.map(function (e) { return JSON.parse(JSON.stringify(e)); }), namespaceSelector: { matchNames: nsNames }, selector: selector };
      if (jobLabel) spec.jobLabel = jobLabel;
      return srcAnn({ apiVersion: MON + '/v1', kind: 'ServiceMonitor', metadata: { name: name, namespace: smNs, labels: labels }, spec: spec }, src);
    }
  }

  var DASHBOARDS = [['alertmanager-overview', 'Alertmanager / Overview'], ['apiserver', 'Kubernetes / API server'], ['cluster-total', 'Kubernetes / Networking / Cluster'], ['controller-manager', 'Kubernetes / Controller Manager'], ['etcd', 'etcd'], ['grafana-overview', 'Grafana Overview'], ['k8s-coredns', 'Kubernetes / CoreDNS'],
    ['k8s-resources-cluster', 'Kubernetes / Compute Resources / Cluster'], ['k8s-resources-multicluster', 'Kubernetes / Compute Resources / Multi-Cluster'], ['k8s-resources-namespace', 'Kubernetes / Compute Resources / Namespace (Pods)'], ['k8s-resources-node', 'Kubernetes / Compute Resources / Node (Pods)'],
    ['k8s-resources-pod', 'Kubernetes / Compute Resources / Pod'], ['k8s-resources-workload', 'Kubernetes / Compute Resources / Workload'], ['k8s-resources-workloads-namespace', 'Kubernetes / Compute Resources / Namespace (Workloads)'], ['kubelet', 'Kubernetes / Kubelet'],
    ['namespace-by-pod', 'Kubernetes / Networking / Namespace (Pods)'], ['namespace-by-workload', 'Kubernetes / Networking / Namespace (Workload)'], ['node-cluster-rsrc-use', 'Node Exporter / USE Method / Cluster'], ['node-rsrc-use', 'Node Exporter / USE Method / Node'], ['nodes', 'Node Exporter / Nodes'],
    ['persistentvolumesusage', 'Kubernetes / Persistent Volumes'], ['pod-total', 'Kubernetes / Networking / Pod'], ['prometheus', 'Prometheus / Overview'], ['proxy', 'Kubernetes / Proxy'], ['scheduler', 'Kubernetes / Scheduler'], ['workload-total', 'Kubernetes / Networking / Workload']];

  KS.charts.register('prometheus-community/kube-prometheus-stack', {
    repo: 'prometheus-community', repoUrl: 'https://prometheus-community.github.io/helm-charts', name: 'kube-prometheus-stack', oci: 'oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack',
    versions: Object.keys(KPS), appVersion: KS.versions.prometheusOperator, appVersions: (function () { var o = {}; Object.keys(KPS).forEach(function (k) { o[k] = KPS[k].app; }); return o; })(),
    description: 'kube-prometheus-stack collects Kubernetes manifests, Grafana dashboards, and Prometheus rules combined with documentation and scripts to provide easy to operate end-to-end Kubernetes cluster monitoring with Prometheus using the Prometheus Operator.',
    home: 'https://github.com/prometheus-operator/kube-prometheus', icon: 'https://raw.githubusercontent.com/prometheus/prometheus.github.io/master/assets/prometheus_logo-cb55bb5c346.png',
    keywords: ['operator', 'prometheus', 'kube-prometheus'], kubeVersion: '>=1.19.0-0', sources: ['https://github.com/prometheus-community/helm-charts', 'https://github.com/prometheus-operator/kube-prometheus'],
    values: KPS_VALUES,
    crds: function () { return promCrds(); },
    render: kpsRender,
    notes: function (values, release) {
      var N = kpsNames(values, release);
      var gfName = N.rel.indexOf('grafana') >= 0 ? N.rel : N.rel + '-grafana';
      return 'kube-prometheus-stack has been installed. Check its status by running:\n  kubectl --namespace ' + N.ns + ' get pods -l "release=' + N.rel + '"\n\nGet Grafana \'admin\' user password by running:\n\n  kubectl --namespace ' + N.ns + ' get secrets ' + gfName + ' -o jsonpath="{.data.admin-password}" | base64 -d ; echo\n\nAccess Grafana local instance:\n\n  export POD_NAME=$(kubectl --namespace ' + N.ns + ' get pod -l "app.kubernetes.io/name=grafana,app.kubernetes.io/instance=' + N.rel + '" -oname)\n  kubectl --namespace ' + N.ns + ' port-forward $POD_NAME 3000\n\nVisit https://github.com/prometheus-operator/kube-prometheus for instructions on how to create & configure Alertmanager and Prometheus instances using the Operator.\n';
    },
    waitMs: 20000,
  });

  /* =====================================================================
   * Prometheus Operator (reconciles Prometheus / Alertmanager CRs)
   * ===================================================================== */

  function ownerRef(cr) { return { apiVersion: cr.apiVersion, kind: cr.kind, name: cr.metadata.name, uid: cr.metadata.uid, controller: true, blockOwnerDeletion: true }; }

  function promStatefulSet(cr) {
    var name = cr.metadata.name, ns = cr.metadata.namespace, s = cr.spec || {};
    var version = String(s.version || KPS_DEF.prom);
    var image = s.image || ('quay.io/prometheus/prometheus:' + version);
    var reloader = 'quay.io/prometheus-operator/prometheus-config-reloader:' + (KPS_BY_PROM[version] || KPS_DEF.app);
    var labels = { 'app.kubernetes.io/instance': name, 'app.kubernetes.io/managed-by': 'prometheus-operator', 'app.kubernetes.io/name': 'prometheus', 'app.kubernetes.io/version': kpsBase(version).replace(/^v/, ''), 'operator.prometheus.io/name': name, 'operator.prometheus.io/shard': '0', prometheus: name };
    var sel = { 'app.kubernetes.io/instance': name, 'app.kubernetes.io/managed-by': 'prometheus-operator', 'app.kubernetes.io/name': 'prometheus', 'operator.prometheus.io/name': name, 'operator.prometheus.io/shard': '0', prometheus: name };
    return {
      apiVersion: 'apps/v1', kind: 'StatefulSet',
      metadata: { name: 'prometheus-' + name, namespace: ns, labels: Object.assign({}, cr.metadata.labels || {}, { 'app.kubernetes.io/instance': name, 'app.kubernetes.io/managed-by': 'prometheus-operator', 'app.kubernetes.io/name': 'prometheus', 'operator.prometheus.io/mode': 'server', 'operator.prometheus.io/name': name, 'operator.prometheus.io/shard': '0' }), annotations: { 'prometheus-operator-input-hash': P.digest(JSON.stringify(s), 16) }, ownerReferences: [ownerRef(cr)] },
      spec: { replicas: s.replicas === undefined ? 1 : s.replicas, serviceName: 'prometheus-operated', podManagementPolicy: 'Parallel', selector: { matchLabels: sel }, updateStrategy: { type: 'RollingUpdate' },
        template: { metadata: { labels: labels, annotations: { 'kubectl.kubernetes.io/default-container': 'prometheus' } },
          spec: { serviceAccountName: s.serviceAccountName || 'default', automountServiceAccountToken: true, securityContext: s.securityContext, terminationGracePeriodSeconds: 600,
            initContainers: [{ name: 'init-config-reloader', image: reloader, command: ['/bin/prometheus-config-reloader'], args: ['--watch-interval=0', '--listen-address=:8081', '--config-file=/etc/prometheus/config/prometheus.yaml.gz', '--config-envsubst-file=/etc/prometheus/config_out/prometheus.env.yaml', '--watched-dir=/etc/prometheus/rules/prometheus-' + name + '-rulefiles-0'], ports: [{ containerPort: 8081, name: 'reloader-web' }], resources: {}, securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true } }],
            containers: [
              { name: 'prometheus', image: image, args: ['--web.console.templates=/etc/prometheus/consoles', '--web.console.libraries=/etc/prometheus/console_libraries', '--config.file=/etc/prometheus/config_out/prometheus.env.yaml', '--web.enable-lifecycle', '--web.external-url=' + (s.externalUrl || 'http://' + name + '.' + ns + ':9090'), '--web.route-prefix=/', '--storage.tsdb.retention.time=' + (s.retention || '10d'), '--storage.tsdb.path=/prometheus', '--storage.tsdb.wal-compression', '--web.config.file=/etc/prometheus/web_config/web-config.yaml'],
                ports: [{ containerPort: 9090, name: 'http-web', protocol: 'TCP' }], resources: s.resources || {},
                readinessProbe: { failureThreshold: 3, httpGet: { path: '/-/ready', port: 'http-web', scheme: 'HTTP' }, periodSeconds: 5, timeoutSeconds: 3 },
                startupProbe: { failureThreshold: 60, httpGet: { path: '/-/ready', port: 'http-web', scheme: 'HTTP' }, periodSeconds: 15, timeoutSeconds: 3 },
                securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true },
                volumeMounts: [{ mountPath: '/prometheus', name: 'prometheus-' + name + '-db' }] },
              { name: 'config-reloader', image: reloader, command: ['/bin/prometheus-config-reloader'], args: ['--listen-address=:8080', '--reload-url=http://127.0.0.1:9090/-/reload', '--config-file=/etc/prometheus/config/prometheus.yaml.gz', '--config-envsubst-file=/etc/prometheus/config_out/prometheus.env.yaml', '--watched-dir=/etc/prometheus/rules/prometheus-' + name + '-rulefiles-0'], ports: [{ containerPort: 8080, name: 'reloader-web', protocol: 'TCP' }], resources: {}, securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true } }],
            volumes: [{ name: 'prometheus-' + name + '-db', emptyDir: {} }] } } },
    };
  }
  var KPS_BY_PROM = {};
  Object.keys(KPS).forEach(function (k) { KPS_BY_PROM[KPS[k].prom] = KPS[k].app; KPS_BY_PROM[KPS[k].am] = KPS[k].app; KPS_BY_PROM[kpsBase(KPS[k].prom)] = KPS[k].app; });

  function amStatefulSet(cr) {
    var name = cr.metadata.name, ns = cr.metadata.namespace, s = cr.spec || {};
    var version = String(s.version || KPS_DEF.am);
    var reloader = 'quay.io/prometheus-operator/prometheus-config-reloader:' + (KPS_BY_PROM[version] || KPS_DEF.app);
    var labels = { alertmanager: name, 'app.kubernetes.io/instance': name, 'app.kubernetes.io/managed-by': 'prometheus-operator', 'app.kubernetes.io/name': 'alertmanager', 'app.kubernetes.io/version': kpsBase(version).replace(/^v/, '') };
    var sel = { alertmanager: name, 'app.kubernetes.io/instance': name, 'app.kubernetes.io/managed-by': 'prometheus-operator', 'app.kubernetes.io/name': 'alertmanager' };
    return {
      apiVersion: 'apps/v1', kind: 'StatefulSet',
      metadata: { name: 'alertmanager-' + name, namespace: ns, labels: Object.assign({}, cr.metadata.labels || {}, { 'app.kubernetes.io/instance': name, 'app.kubernetes.io/managed-by': 'prometheus-operator', 'app.kubernetes.io/name': 'alertmanager' }), annotations: { 'prometheus-operator-input-hash': P.digest(JSON.stringify(s), 16) }, ownerReferences: [ownerRef(cr)] },
      spec: { replicas: s.replicas === undefined ? 1 : s.replicas, serviceName: 'alertmanager-operated', podManagementPolicy: 'Parallel', selector: { matchLabels: sel }, updateStrategy: { type: 'RollingUpdate' },
        template: { metadata: { labels: labels, annotations: { 'kubectl.kubernetes.io/default-container': 'alertmanager' } },
          spec: { serviceAccountName: s.serviceAccountName || 'default', automountServiceAccountToken: true, securityContext: s.securityContext, terminationGracePeriodSeconds: 120,
            initContainers: [{ name: 'init-config-reloader', image: reloader, command: ['/bin/prometheus-config-reloader'], args: ['--watch-interval=0', '--listen-address=:8081', '--config-file=/etc/alertmanager/config/alertmanager.yaml.gz', '--config-envsubst-file=/etc/alertmanager/config_out/alertmanager.env.yaml'], ports: [{ containerPort: 8081, name: 'reloader-web' }], resources: {}, securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true } }],
            containers: [
              { name: 'alertmanager', image: s.image || ('quay.io/prometheus/alertmanager:' + version), args: ['--config.file=/etc/alertmanager/config_out/alertmanager.env.yaml', '--storage.path=/alertmanager', '--data.retention=' + (s.retention || '120h'), '--cluster.listen-address=', '--web.listen-address=:9093', '--web.external-url=' + (s.externalUrl || 'http://' + name + '.' + ns + ':9093'), '--web.route-prefix=/', '--cluster.label=' + ns + '/' + name, '--cluster.peer=alertmanager-' + name + '-0.alertmanager-operated:9094', '--cluster.reconnect-timeout=5m', '--web.config.file=/etc/alertmanager/web_config/web-config.yaml'],
                env: [{ name: 'POD_IP', valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'status.podIP' } } }],
                ports: [{ containerPort: 9093, name: 'http-web', protocol: 'TCP' }, { containerPort: 9094, name: 'mesh-tcp', protocol: 'TCP' }, { containerPort: 9094, name: 'mesh-udp', protocol: 'UDP' }],
                readinessProbe: { failureThreshold: 10, httpGet: { path: '/-/ready', port: 'http-web', scheme: 'HTTP' }, initialDelaySeconds: 3, periodSeconds: 5, timeoutSeconds: 3 },
                livenessProbe: { failureThreshold: 10, httpGet: { path: '/-/healthy', port: 'http-web', scheme: 'HTTP' }, periodSeconds: 10, timeoutSeconds: 3 },
                resources: Object.assign({ requests: { memory: '200Mi' } }, s.resources || {}), securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true },
                volumeMounts: [{ mountPath: '/alertmanager', name: 'alertmanager-' + name + '-db' }] },
              { name: 'config-reloader', image: reloader, command: ['/bin/prometheus-config-reloader'], args: ['--listen-address=:8080', '--web-config-file=/etc/alertmanager/web_config/web-config.yaml', '--reload-url=http://127.0.0.1:9093/-/reload', '--config-file=/etc/alertmanager/config/alertmanager.yaml.gz', '--config-envsubst-file=/etc/alertmanager/config_out/alertmanager.env.yaml'], ports: [{ containerPort: 8080, name: 'reloader-web', protocol: 'TCP' }], resources: {}, securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true } }],
            volumes: [{ name: 'alertmanager-' + name + '-db', emptyDir: {} }] } } },
    };
  }

  function operatorRunning(c) { return P.podRunning(c, null).some(function (p) { return (p.spec.containers || []).some(function (k) { return /prometheus-operator\/prometheus-operator:/.test(k.image); }); }); }

  function ensure(c, obj) {
    var live = P.find(c, obj.kind, obj.metadata.namespace || null, obj.metadata.name);
    if (!live) { c.create(obj); return; }
    if (obj.kind === 'StatefulSet' && live.spec.replicas !== obj.spec.replicas) c.patch('StatefulSet', obj.metadata.namespace, obj.metadata.name, { spec: { replicas: obj.spec.replicas } }, 'merge');
  }

  function reconcileOperator(c) {
    if (!operatorRunning(c)) return;
    if (!P.kindDef(c, { apiVersion: MON + '/v1', kind: 'Prometheus' })) return;
    var full = null;
    P.all(c, 'prometheuses.' + MON, null).forEach(function (cr) {
      if ((cr.spec || {}).paused) return;
      var ns = cr.metadata.namespace;
      ensure(c, { apiVersion: 'v1', kind: 'Service', metadata: { name: 'prometheus-operated', namespace: ns, labels: { 'managed-by': 'prometheus-operator', 'operated-prometheus': 'true' }, ownerReferences: [Object.assign(ownerRef(cr), { controller: false })] }, spec: { clusterIP: 'None', ports: [{ name: 'http-web', port: 9090, protocol: 'TCP', targetPort: 'http-web' }], selector: { 'app.kubernetes.io/name': 'prometheus' } } });
      ensure(c, { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'prometheus-' + cr.metadata.name, namespace: ns, labels: { 'managed-by': 'prometheus-operator' }, ownerReferences: [ownerRef(cr)] }, type: 'Opaque', data: { 'prometheus.yaml.gz': U().b64encode('H4sI' + P.digest(cr.metadata.name, 48)) } });
      ensure(c, { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'prometheus-' + cr.metadata.name + '-web-config', namespace: ns, labels: { 'managed-by': 'prometheus-operator' }, ownerReferences: [ownerRef(cr)] }, type: 'Opaque', data: { 'web-config.yaml': U().b64encode('tls_server_config: {}\nhttp_server_config: {}\n') } });
      ensure(c, { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'prometheus-' + cr.metadata.name + '-rulefiles-0', namespace: ns, labels: { 'managed-by': 'prometheus-operator', 'prometheus-name': cr.metadata.name }, ownerReferences: [ownerRef(cr)] }, data: ruleFiles(c, cr) });
      ensure(c, promStatefulSet(cr));
      crStatus(c, 'prometheuses.' + MON, cr, 'prometheus-' + cr.metadata.name);
      if (!full && /-prometheus$/.test(cr.metadata.name)) full = cr.metadata.name.replace(/-prometheus$/, '');
    });
    P.all(c, 'alertmanagers.' + MON, null).forEach(function (cr) {
      if ((cr.spec || {}).paused) return;
      var ns = cr.metadata.namespace;
      ensure(c, { apiVersion: 'v1', kind: 'Service', metadata: { name: 'alertmanager-operated', namespace: ns, labels: { 'managed-by': 'prometheus-operator', 'operated-alertmanager': 'true' }, ownerReferences: [Object.assign(ownerRef(cr), { controller: false })] }, spec: { clusterIP: 'None', ports: [{ name: 'http-web', port: 9093, protocol: 'TCP', targetPort: 'http-web' }, { name: 'tcp-mesh', port: 9094, protocol: 'TCP', targetPort: 9094 }, { name: 'udp-mesh', port: 9094, protocol: 'UDP', targetPort: 9094 }], selector: { 'app.kubernetes.io/name': 'alertmanager' } } });
      ensure(c, { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'alertmanager-' + cr.metadata.name + '-generated', namespace: ns, labels: { 'managed-by': 'prometheus-operator' }, ownerReferences: [ownerRef(cr)] }, type: 'Opaque', data: { 'alertmanager.yaml.gz': U().b64encode('H4sI' + P.digest(cr.metadata.name, 48)) } });
      ensure(c, amStatefulSet(cr));
      crStatus(c, 'alertmanagers.' + MON, cr, 'alertmanager-' + cr.metadata.name);
    });
    var opDep = P.all(c, 'Deployment', null).filter(function (d) { return (d.spec.template.spec.containers || []).some(function (k) { return /prometheus-operator\/prometheus-operator:/.test(k.image); }); })[0];
    var kubeletArg = opDep ? ((opDep.spec.template.spec.containers[0].args || []).filter(function (a) { return /^--kubelet-service=/.test(a); })[0] || '') : '';
    var km = /^--kubelet-service=([^/]+)\/(.+)$/.exec(kubeletArg);
    if (km && !P.find(c, 'Service', km[1], km[2])) {
      var nodes = P.all(c, 'Node', null);
      c.create({ apiVersion: 'v1', kind: 'Service', metadata: { name: km[2], namespace: km[1], labels: { 'app.kubernetes.io/managed-by': 'prometheus-operator', 'app.kubernetes.io/name': 'kubelet', 'k8s-app': 'kubelet' } }, spec: { clusterIP: 'None', ports: [{ name: 'https-metrics', port: 10250, protocol: 'TCP' }, { name: 'http-metrics', port: 10255, protocol: 'TCP' }, { name: 'cadvisor', port: 4194, protocol: 'TCP' }] } });
      c.create({ apiVersion: 'v1', kind: 'Endpoints', metadata: { name: km[2], namespace: km[1], labels: { 'app.kubernetes.io/managed-by': 'prometheus-operator', 'app.kubernetes.io/name': 'kubelet', 'k8s-app': 'kubelet' } },
        subsets: [{ addresses: nodes.map(function (n) { var ip = ((n.status || {}).addresses || []).filter(function (a) { return a.type === 'InternalIP'; })[0]; return { ip: ip ? ip.address : '192.168.49.2', targetRef: { kind: 'Node', name: n.metadata.name, uid: n.metadata.uid } }; }), ports: [{ name: 'https-metrics', port: 10250, protocol: 'TCP' }, { name: 'http-metrics', port: 10255, protocol: 'TCP' }, { name: 'cadvisor', port: 4194, protocol: 'TCP' }] }] });
    }
  }

  function crStatus(c, plural, cr, stsName) {
    var sts = P.find(c, 'StatefulSet', cr.metadata.namespace, stsName);
    var want = (cr.spec || {}).replicas === undefined ? 1 : cr.spec.replicas;
    var ready = sts && sts.status ? (sts.status.readyReplicas || 0) : 0;
    var t = P.rfc3339(c.now());
    var prev = (cr.status || {}).conditions || [];
    function cnd(type, st, reason, msg) {
      var old = prev.filter(function (x) { return x.type === type; })[0];
      return { lastTransitionTime: old && old.status === st ? old.lastTransitionTime : t, message: msg, observedGeneration: cr.metadata.generation || 1, reason: reason, status: st, type: type };
    }
    var status = { availableReplicas: ready, conditions: [ready >= want ? cnd('Available', 'True', '', '') : cnd('Available', ready ? 'Degraded' : 'False', ready ? 'SomePodsNotReady' : 'NoPodReady', ready ? '' : 'shard 0: pod ' + stsName + '-0: containers with incomplete status: [init-config-reloader]'), cnd('Reconciled', 'True', '', '')],
      paused: false, replicas: want, selector: Object.keys((sts && sts.spec.selector.matchLabels) || {}).sort().map(function (k) { return k + '=' + sts.spec.selector.matchLabels[k]; }).join(','), unavailableReplicas: Math.max(0, want - ready), updatedReplicas: want };
    if (plural.indexOf('prometheuses') === 0) { status.shardStatuses = [{ availableReplicas: ready, replicas: want, shardID: '0', unavailableReplicas: Math.max(0, want - ready), updatedReplicas: want }]; status.shards = 1; }
    var strip = function (s) { return JSON.stringify(s || {}).replace(/"lastTransitionTime":"[^"]*"/g, ''); };
    if (strip(cr.status) === strip(status)) return;
    c.patch(plural, cr.metadata.namespace, cr.metadata.name, { status: status }, 'merge', { subresource: 'status' });
  }

  P.onCluster('prometheus-operator', function (c) {
    c.addController('prometheus-operator', function (cl) {
      if (cl.started === false) return;
      var st = P.state(cl);
      if (st.opLast && cl.now() - st.opLast < 1000) return;
      st.opLast = cl.now();
      reconcileOperator(cl);
    });
  });

  /* =====================================================================
   * Discovery: ServiceMonitors / PodMonitors -> targets
   * ===================================================================== */

  function selectorMatch(sel, labels) {
    if (!sel || (!sel.matchLabels && !sel.matchExpressions)) return true;
    return P.labelsMatch(sel, labels || {});
  }
  function nsSelected(c, sel, ns) {
    if (!sel || !Object.keys(sel).length) return true;
    var nsObj = P.find(c, 'Namespace', null, ns);
    return !!nsObj && selectorMatch(sel, nsObj.metadata.labels || {});
  }
  function monitorNamespaces(mon) {
    var ns = (mon.spec || {}).namespaceSelector;
    if (!ns) return [mon.metadata.namespace];
    if (ns.any) return null;
    return ns.matchNames && ns.matchNames.length ? ns.matchNames : [mon.metadata.namespace];
  }
  function parseInterval(s, dflt) { var v = U().parseDuration(s || ''); return isNaN(v) || !v ? dflt : v; }

  function discover(c, prom) {
    var spec = prom.spec || {};
    var dflt = parseInterval(spec.scrapeInterval, 30000);
    var targets = [];
    P.all(c, 'servicemonitors.' + MON, null).forEach(function (sm) {
      if (!nsSelected(c, spec.serviceMonitorNamespaceSelector, sm.metadata.namespace)) return;
      if (!spec.serviceMonitorSelector || !selectorMatch(spec.serviceMonitorSelector, sm.metadata.labels)) return;
      var nss = monitorNamespaces(sm);
      P.all(c, 'Service', null).forEach(function (svc) {
        if (nss && nss.indexOf(svc.metadata.namespace) < 0) return;
        if (!selectorMatch(sm.spec.selector, svc.metadata.labels)) return;
        var ep = P.find(c, 'Endpoints', svc.metadata.namespace, svc.metadata.name);
        (sm.spec.endpoints || []).forEach(function (e, idx) {
          var job = sm.spec.jobLabel && (svc.metadata.labels || {})[sm.spec.jobLabel] ? svc.metadata.labels[sm.spec.jobLabel] : svc.metadata.name;
          ((ep && ep.subsets) || []).forEach(function (sub) {
            var port = (sub.ports || []).filter(function (p) { return e.port ? p.name === e.port : e.targetPort ? p.port === e.targetPort : true; })[0];
            if (!port) return;
            (sub.addresses || []).forEach(function (a) {
              var pod = a.targetRef && a.targetRef.kind === 'Pod' ? P.find(c, 'Pod', svc.metadata.namespace, a.targetRef.name) : null;
              var labels = { endpoint: e.port || String(port.port), instance: a.ip + ':' + port.port, job: job, namespace: svc.metadata.namespace, service: svc.metadata.name };
              if (pod) { labels.pod = pod.metadata.name; var ct = (pod.spec.containers || []).filter(function (k) { return (k.ports || []).some(function (p) { return p.containerPort === port.port; }); })[0]; if (ct) labels.container = ct.name; }
              if (e.path && e.path !== '/metrics') labels.metrics_path = e.path;
              if (job === 'kubelet') { labels.metrics_path = e.path || '/metrics'; labels.node = a.targetRef ? a.targetRef.name : 'minikube'; }
              targets.push({ pool: 'serviceMonitor/' + sm.metadata.namespace + '/' + sm.metadata.name + '/' + idx, labels: labels, scheme: (e.scheme || 'http').toLowerCase(), path: e.path || '/metrics', interval: parseInterval(e.interval, dflt), honorLabels: !!e.honorLabels, ip: a.ip, port: port.port, discovered: { __address__: a.ip + ':' + port.port, __meta_kubernetes_namespace: svc.metadata.namespace, __meta_kubernetes_service_name: svc.metadata.name, __meta_kubernetes_endpoint_port_name: port.name || '' } });
            });
          });
        });
      });
    });
    P.all(c, 'podmonitors.' + MON, null).forEach(function (pm) {
      if (!nsSelected(c, spec.podMonitorNamespaceSelector, pm.metadata.namespace)) return;
      if (!spec.podMonitorSelector || !selectorMatch(spec.podMonitorSelector, pm.metadata.labels)) return;
      var nss = monitorNamespaces(pm);
      P.podRunning(c, null).forEach(function (pod) {
        if (nss && nss.indexOf(pod.metadata.namespace) < 0) return;
        if (!selectorMatch(pm.spec.selector, pod.metadata.labels)) return;
        (pm.spec.podMetricsEndpoints || []).forEach(function (e, idx) {
          (pod.spec.containers || []).forEach(function (ct) {
            (ct.ports || []).forEach(function (p) {
              if (e.port ? p.name !== e.port : e.portNumber ? p.containerPort !== e.portNumber : false) return;
              var ip = (pod.status || {}).podIP;
              targets.push({ pool: 'podMonitor/' + pm.metadata.namespace + '/' + pm.metadata.name + '/' + idx, labels: { container: ct.name, endpoint: e.port || String(p.containerPort), instance: ip + ':' + p.containerPort, job: pm.spec.jobLabel && pod.metadata.labels[pm.spec.jobLabel] ? pod.metadata.labels[pm.spec.jobLabel] : pm.metadata.namespace + '/' + pm.metadata.name, namespace: pod.metadata.namespace, pod: pod.metadata.name },
                scheme: (e.scheme || 'http').toLowerCase(), path: e.path || '/metrics', interval: parseInterval(e.interval, dflt), honorLabels: !!e.honorLabels, ip: ip, port: p.containerPort, discovered: { __address__: ip + ':' + p.containerPort } });
            });
          });
        });
      });
    });
    return targets;
  }

  /* =====================================================================
   * Simulated exporters (metrics text from cluster state)
   * ===================================================================== */

  function esc(v) { return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n'); }
  function line(name, labels, value) {
    var keys = Object.keys(labels || {});
    return name + (keys.length ? '{' + keys.map(function (k) { return k + '="' + esc(labels[k]) + '"'; }).join(',') + '}' : '') + ' ' + fmtNum(value);
  }
  function fmtNum(v) {
    if (v === Infinity) return '+Inf';
    if (v === -Infinity) return '-Inf';
    if (isNaN(v)) return 'NaN';
    var s = String(v);
    if (/e/.test(s)) {
      if (Math.abs(v) < 1) { s = v.toFixed(20).replace(/0+$/, '').replace(/\.$/, ''); }
      else { s = BigIntFree(v); }
    }
    return s;
  }
  function BigIntFree(v) {
    var m = /^(-?)(\d)(?:\.(\d+))?e\+(\d+)$/.exec(v.toExponential());
    if (!m) return String(v);
    var digits = m[2] + (m[3] || ''), exp = parseInt(m[4], 10);
    while (digits.length <= exp) digits += '0';
    return m[1] + digits.slice(0, exp + 1) + (digits.slice(exp + 1).replace(/0+$/, '') ? '.' + digits.slice(exp + 1).replace(/0+$/, '') : '');
  }

  function podUsage(c, pod) {
    var m = null;
    try { m = c.metrics && c.metrics.pod ? c.metrics.pod(pod.metadata.namespace, pod.metadata.name) : null; } catch (e) { m = null; }
    return (pod.spec.containers || []).map(function (k) {
      var mc = m && (m.containers || []).filter(function (x) { return x.name === k.name; })[0];
      var seed = U().hashString(pod.metadata.name + k.name);
      return { name: k.name, cpuMilli: mc ? mc.cpuMilli : 1 + seed % 4, memoryBytes: mc ? mc.memoryBytes : (8 + seed % 40) * 1048576 };
    });
  }

  /* Counters that must keep increasing between scrapes (cAdvisor CPU, node CPU, network bytes). */
  function counters(c) { var st = P.state(c); st.obsCounters = st.obsCounters || { at: c.now(), v: {} }; return st.obsCounters; }
  function advanceCounters(c) {
    var k = counters(c), now = c.now(), dt = Math.max(0, now - k.at) / 1000;
    k.at = now;
    if (!dt) return k;
    P.all(c, 'Pod', null).forEach(function (pod) {
      if (!pod.status || pod.status.phase !== 'Running') return;
      podUsage(c, pod).forEach(function (u) {
        var key = 'cpu|' + pod.metadata.uid + '|' + u.name;
        k.v[key] = (k.v[key] || 0) + u.cpuMilli / 1000 * dt;
        var nk = 'net|' + pod.metadata.uid;
        k.v[nk] = (k.v[nk] || 0) + (300 + U().hashString(pod.metadata.name) % 900) * dt;
      });
    });
    P.all(c, 'Node', null).forEach(function (n) {
      var nm = null;
      try { nm = c.metrics && c.metrics.node ? c.metrics.node(n.metadata.name) : null; } catch (e) { nm = null; }
      var cpus = parseInt(((n.status || {}).capacity || {}).cpu, 10) || 4;
      var busy = (nm ? nm.cpuMilli : 250) / 1000;
      for (var i = 0; i < cpus; i++) {
        var share = busy / cpus;
        ['user', 'system', 'iowait', 'idle'].forEach(function (mode) {
          var f = mode === 'user' ? share * 0.62 : mode === 'system' ? share * 0.33 : mode === 'iowait' ? share * 0.05 : Math.max(0, 1 - share);
          var key = 'node|' + n.metadata.name + '|' + i + '|' + mode;
          k.v[key] = (k.v[key] || 0) + f * dt;
        });
      }
      var rk = 'nodenet|' + n.metadata.name;
      k.v[rk] = (k.v[rk] || 0) + 4200 * dt;
    });
    return k;
  }

  function nodeIPOf(n) { var a = ((n.status || {}).addresses || []).filter(function (x) { return x.type === 'InternalIP'; })[0]; return a ? a.address : '192.168.49.2'; }

  function kubeStateMetrics(c) {
    var out = [];
    function h(name, help, type) { out.push('# HELP ' + name + ' ' + help, '# TYPE ' + name + ' ' + type); }
    var pods = P.all(c, 'Pod', null);
    h('kube_pod_info', '[STABLE] Information about pod.', 'gauge');
    pods.forEach(function (p) {
      var owner = (p.metadata.ownerReferences || [])[0];
      out.push(line('kube_pod_info', { namespace: p.metadata.namespace, pod: p.metadata.name, uid: p.metadata.uid, host_ip: (p.status || {}).hostIP || '', pod_ip: (p.status || {}).podIP || '', node: p.spec.nodeName || '', created_by_kind: owner ? owner.kind : '<none>', created_by_name: owner ? owner.name : '<none>', priority_class: p.spec.priorityClassName || '', host_network: String(!!p.spec.hostNetwork) }, 1));
    });
    h('kube_pod_owner', '[STABLE] Information about the Pod\'s owner.', 'gauge');
    pods.forEach(function (p) { var o = (p.metadata.ownerReferences || [])[0]; out.push(line('kube_pod_owner', { namespace: p.metadata.namespace, pod: p.metadata.name, uid: p.metadata.uid, owner_kind: o ? o.kind : '<none>', owner_name: o ? o.name : '<none>', owner_is_controller: o ? String(!!o.controller) : '<none>' }, 1)); });
    h('kube_pod_status_phase', '[STABLE] The pods current phase.', 'gauge');
    pods.forEach(function (p) {
      ['Pending', 'Succeeded', 'Failed', 'Unknown', 'Running'].forEach(function (ph) { out.push(line('kube_pod_status_phase', { namespace: p.metadata.namespace, pod: p.metadata.name, uid: p.metadata.uid, phase: ph }, (p.status || {}).phase === ph ? 1 : 0)); });
    });
    h('kube_pod_status_ready', '[STABLE] Describes whether the pod is ready to serve requests.', 'gauge');
    pods.forEach(function (p) {
      var rc = ((p.status || {}).conditions || []).filter(function (x) { return x.type === 'Ready'; })[0];
      ['true', 'false', 'unknown'].forEach(function (cnd) { out.push(line('kube_pod_status_ready', { namespace: p.metadata.namespace, pod: p.metadata.name, uid: p.metadata.uid, condition: cnd }, rc && String(rc.status).toLowerCase() === cnd ? 1 : 0)); });
    });
    h('kube_pod_container_status_restarts_total', '[STABLE] The number of container restarts per container.', 'counter');
    var waiting = [], ready = [], running = [], info = [];
    pods.forEach(function (p) {
      ((p.status || {}).containerStatuses || []).forEach(function (cs) {
        var L = { namespace: p.metadata.namespace, pod: p.metadata.name, uid: p.metadata.uid, container: cs.name };
        out.push(line('kube_pod_container_status_restarts_total', L, cs.restartCount || 0));
        ready.push(line('kube_pod_container_status_ready', L, cs.ready ? 1 : 0));
        running.push(line('kube_pod_container_status_running', L, cs.state && cs.state.running ? 1 : 0));
        if (cs.state && cs.state.waiting) waiting.push(line('kube_pod_container_status_waiting_reason', Object.assign({}, L, { reason: cs.state.waiting.reason || 'ContainerCreating' }), 1));
        info.push(line('kube_pod_container_info', Object.assign({}, L, { image_spec: cs.image, image: cs.image, image_id: cs.imageID || '', container_id: cs.containerID || '' }), 1));
      });
    });
    h('kube_pod_container_status_ready', '[STABLE] Describes whether the containers readiness check succeeded.', 'gauge'); out.push.apply(out, ready);
    h('kube_pod_container_status_running', '[STABLE] Describes whether the container is currently in running state.', 'gauge'); out.push.apply(out, running);
    h('kube_pod_container_status_waiting_reason', '[STABLE] Describes the reason the container is currently in waiting state.', 'gauge'); out.push.apply(out, waiting);
    h('kube_pod_container_info', '[STABLE] Information about a container in a pod.', 'gauge'); out.push.apply(out, info);
    h('kube_pod_container_resource_requests', 'The number of requested request resource by a container.', 'gauge');
    pods.forEach(function (p) {
      (p.spec.containers || []).forEach(function (k) {
        var r = (k.resources || {}).requests || {};
        if (r.cpu) out.push(line('kube_pod_container_resource_requests', { namespace: p.metadata.namespace, pod: p.metadata.name, uid: p.metadata.uid, container: k.name, node: p.spec.nodeName || '', resource: 'cpu', unit: 'core' }, U().parseQuantity(r.cpu)));
        if (r.memory) out.push(line('kube_pod_container_resource_requests', { namespace: p.metadata.namespace, pod: p.metadata.name, uid: p.metadata.uid, container: k.name, node: p.spec.nodeName || '', resource: 'memory', unit: 'byte' }, U().parseQuantity(r.memory)));
      });
    });
    var deps = P.all(c, 'Deployment', null);
    [['kube_deployment_spec_replicas', 'Number of desired pods for a deployment.', function (d) { return d.spec.replicas === undefined ? 1 : d.spec.replicas; }],
      ['kube_deployment_status_replicas', 'The number of replicas per deployment.', function (d) { return (d.status || {}).replicas || 0; }],
      ['kube_deployment_status_replicas_available', 'The number of available replicas per deployment.', function (d) { return (d.status || {}).availableReplicas || 0; }],
      ['kube_deployment_status_replicas_unavailable', 'The number of unavailable replicas per deployment.', function (d) { return (d.status || {}).unavailableReplicas || 0; }],
      ['kube_deployment_status_replicas_updated', 'The number of updated replicas per deployment.', function (d) { return (d.status || {}).updatedReplicas || 0; }],
      ['kube_deployment_status_replicas_ready', 'The number of ready replicas per deployment.', function (d) { return (d.status || {}).readyReplicas || 0; }],
      ['kube_deployment_metadata_generation', 'Sequence number representing a specific generation of the desired state.', function (d) { return d.metadata.generation || 1; }],
      ['kube_deployment_status_observed_generation', 'The generation observed by the deployment controller.', function (d) { return (d.status || {}).observedGeneration || 0; }]].forEach(function (m) {
      h(m[0], '[STABLE] ' + m[1], 'gauge');
      deps.forEach(function (d) { out.push(line(m[0], { namespace: d.metadata.namespace, deployment: d.metadata.name }, m[2](d))); });
    });
    h('kube_statefulset_replicas', '[STABLE] Number of desired pods for a StatefulSet.', 'gauge');
    P.all(c, 'StatefulSet', null).forEach(function (s) { out.push(line('kube_statefulset_replicas', { namespace: s.metadata.namespace, statefulset: s.metadata.name }, s.spec.replicas === undefined ? 1 : s.spec.replicas)); });
    h('kube_statefulset_status_replicas_ready', '[STABLE] The number of ready replicas per StatefulSet.', 'gauge');
    P.all(c, 'StatefulSet', null).forEach(function (s) { out.push(line('kube_statefulset_status_replicas_ready', { namespace: s.metadata.namespace, statefulset: s.metadata.name }, (s.status || {}).readyReplicas || 0)); });
    h('kube_daemonset_status_number_ready', '[STABLE] The number of nodes that should be running the daemon pod and have one or more of the daemon pod running and ready.', 'gauge');
    P.all(c, 'DaemonSet', null).forEach(function (s) { out.push(line('kube_daemonset_status_number_ready', { namespace: s.metadata.namespace, daemonset: s.metadata.name }, (s.status || {}).numberReady || 0)); });
    h('kube_daemonset_status_desired_number_scheduled', '[STABLE] The number of nodes that should be running the daemon pod.', 'gauge');
    P.all(c, 'DaemonSet', null).forEach(function (s) { out.push(line('kube_daemonset_status_desired_number_scheduled', { namespace: s.metadata.namespace, daemonset: s.metadata.name }, (s.status || {}).desiredNumberScheduled || 0)); });
    var nodes = P.all(c, 'Node', null);
    h('kube_node_info', '[STABLE] Information about a cluster node.', 'gauge');
    nodes.forEach(function (n) { var ni = (n.status || {}).nodeInfo || {}; out.push(line('kube_node_info', { node: n.metadata.name, kernel_version: ni.kernelVersion || '6.12.0', os_image: ni.osImage || 'Ubuntu 22.04.5 LTS', container_runtime_version: ni.containerRuntimeVersion || 'docker://28.5.1', kubelet_version: ni.kubeletVersion || 'v1.36.1', kubeproxy_version: 'deprecated', internal_ip: nodeIPOf(n), pod_cidr: (n.spec || {}).podCIDR || '10.244.0.0/24', provider_id: '', system_uuid: ni.systemUUID || P.digest(n.metadata.name, 32) }, 1)); });
    h('kube_node_status_condition', '[STABLE] The condition of a cluster node.', 'gauge');
    nodes.forEach(function (n) { ((n.status || {}).conditions || []).forEach(function (cd) { ['true', 'false', 'unknown'].forEach(function (s) { out.push(line('kube_node_status_condition', { node: n.metadata.name, condition: cd.type, status: s }, String(cd.status).toLowerCase() === s ? 1 : 0)); }); }); });
    h('kube_node_status_allocatable', '[STABLE] The allocatable for different resources of a node that are available for scheduling.', 'gauge');
    nodes.forEach(function (n) { var a = (n.status || {}).allocatable || {}; if (a.cpu) out.push(line('kube_node_status_allocatable', { node: n.metadata.name, resource: 'cpu', unit: 'core' }, U().parseQuantity(a.cpu))); if (a.memory) out.push(line('kube_node_status_allocatable', { node: n.metadata.name, resource: 'memory', unit: 'byte' }, U().parseQuantity(a.memory))); if (a.pods) out.push(line('kube_node_status_allocatable', { node: n.metadata.name, resource: 'pods', unit: 'integer' }, +a.pods)); });
    h('kube_namespace_status_phase', '[STABLE] kubernetes namespace status phase.', 'gauge');
    P.all(c, 'Namespace', null).forEach(function (ns) { ['Active', 'Terminating'].forEach(function (ph) { out.push(line('kube_namespace_status_phase', { namespace: ns.metadata.name, phase: ph }, ((ns.status || {}).phase || 'Active') === ph ? 1 : 0)); }); });
    h('kube_service_info', '[STABLE] Information about service.', 'gauge');
    P.all(c, 'Service', null).forEach(function (s) { out.push(line('kube_service_info', { namespace: s.metadata.namespace, service: s.metadata.name, uid: s.metadata.uid, cluster_ip: s.spec.clusterIP || '', external_name: '', load_balancer_ip: '' }, 1)); });
    h('kube_horizontalpodautoscaler_status_current_replicas', '[STABLE] Current number of replicas of pods managed by this autoscaler.', 'gauge');
    P.all(c, 'HorizontalPodAutoscaler', null).forEach(function (a) { out.push(line('kube_horizontalpodautoscaler_status_current_replicas', { namespace: a.metadata.namespace, horizontalpodautoscaler: a.metadata.name }, (a.status || {}).currentReplicas || 0)); });
    h('kube_horizontalpodautoscaler_spec_max_replicas', '[STABLE] Upper limit for the number of pods that can be set by the autoscaler; cannot be smaller than MinReplicas.', 'gauge');
    P.all(c, 'HorizontalPodAutoscaler', null).forEach(function (a) { out.push(line('kube_horizontalpodautoscaler_spec_max_replicas', { namespace: a.metadata.namespace, horizontalpodautoscaler: a.metadata.name }, a.spec.maxReplicas || 0)); });
    h('kube_job_status_succeeded', '[STABLE] The number of pods which reached Phase Succeeded.', 'gauge');
    P.all(c, 'Job', null).forEach(function (j) { out.push(line('kube_job_status_succeeded', { namespace: j.metadata.namespace, job_name: j.metadata.name }, (j.status || {}).succeeded || 0)); });
    h('kube_persistentvolumeclaim_status_phase', '[STABLE] The phase the persistent volume claim is currently in.', 'gauge');
    P.all(c, 'PersistentVolumeClaim', null).forEach(function (v) { ['Lost', 'Bound', 'Pending'].forEach(function (ph) { out.push(line('kube_persistentvolumeclaim_status_phase', { namespace: v.metadata.namespace, persistentvolumeclaim: v.metadata.name, phase: ph }, ((v.status || {}).phase || 'Pending') === ph ? 1 : 0)); }); });
    return out.join('\n') + '\n';
  }

  function nodeExporterMetrics(c, nodeName) {
    var k = advanceCounters(c);
    var n = P.find(c, 'Node', null, nodeName) || P.all(c, 'Node', null)[0];
    if (!n) return '';
    var cap = (n.status || {}).capacity || {};
    var cpus = parseInt(cap.cpu, 10) || 4;
    var memTotal = U().parseQuantity(cap.memory || '3900Mi');
    var nm = null;
    try { nm = c.metrics && c.metrics.node ? c.metrics.node(n.metadata.name) : null; } catch (e) { nm = null; }
    var used = nm ? nm.memoryBytes : memTotal * 0.38;
    var out = ['# HELP node_cpu_seconds_total Seconds the CPUs spent in each mode.', '# TYPE node_cpu_seconds_total counter'];
    for (var i = 0; i < cpus; i++) ['idle', 'iowait', 'irq', 'nice', 'softirq', 'steal', 'system', 'user'].forEach(function (mode) { out.push(line('node_cpu_seconds_total', { cpu: String(i), mode: mode }, Math.round((k.v['node|' + n.metadata.name + '|' + i + '|' + mode] || (mode === 'idle' ? 300 : 1)) * 100) / 100)); });
    out.push('# HELP node_memory_MemTotal_bytes Memory information field MemTotal_bytes.', '# TYPE node_memory_MemTotal_bytes gauge', line('node_memory_MemTotal_bytes', {}, memTotal));
    out.push('# HELP node_memory_MemAvailable_bytes Memory information field MemAvailable_bytes.', '# TYPE node_memory_MemAvailable_bytes gauge', line('node_memory_MemAvailable_bytes', {}, Math.round(memTotal - used)));
    out.push('# HELP node_memory_MemFree_bytes Memory information field MemFree_bytes.', '# TYPE node_memory_MemFree_bytes gauge', line('node_memory_MemFree_bytes', {}, Math.round((memTotal - used) * 0.4)));
    out.push('# HELP node_memory_Cached_bytes Memory information field Cached_bytes.', '# TYPE node_memory_Cached_bytes gauge', line('node_memory_Cached_bytes', {}, Math.round((memTotal - used) * 0.5)));
    var fsL = { device: '/dev/sda1', fstype: 'ext4', mountpoint: '/' };
    out.push('# HELP node_filesystem_size_bytes Filesystem size in bytes.', '# TYPE node_filesystem_size_bytes gauge', line('node_filesystem_size_bytes', fsL, 21474836480));
    out.push('# HELP node_filesystem_avail_bytes Filesystem space available to non-root users in bytes.', '# TYPE node_filesystem_avail_bytes gauge', line('node_filesystem_avail_bytes', fsL, 13958643712));
    out.push('# HELP node_filesystem_free_bytes Filesystem free space in bytes.', '# TYPE node_filesystem_free_bytes gauge', line('node_filesystem_free_bytes', fsL, 14931722240));
    out.push('# HELP node_filesystem_readonly Filesystem read-only status.', '# TYPE node_filesystem_readonly gauge', line('node_filesystem_readonly', fsL, 0));
    var load = (nm ? nm.cpuMilli : 300) / 1000;
    out.push('# HELP node_load1 1m load average.', '# TYPE node_load1 gauge', line('node_load1', {}, Math.round(load * 100) / 100));
    out.push('# HELP node_load5 5m load average.', '# TYPE node_load5 gauge', line('node_load5', {}, Math.round(load * 90) / 100));
    out.push('# HELP node_load15 15m load average.', '# TYPE node_load15 gauge', line('node_load15', {}, Math.round(load * 80) / 100));
    out.push('# HELP node_network_receive_bytes_total Network device statistic receive_bytes.', '# TYPE node_network_receive_bytes_total counter', line('node_network_receive_bytes_total', { device: 'eth0' }, Math.round(k.v['nodenet|' + n.metadata.name] || 0)));
    out.push('# HELP node_network_transmit_bytes_total Network device statistic transmit_bytes.', '# TYPE node_network_transmit_bytes_total counter', line('node_network_transmit_bytes_total', { device: 'eth0' }, Math.round((k.v['nodenet|' + n.metadata.name] || 0) * 0.7)));
    var boot = Math.floor((U().parseTime(n.metadata.creationTimestamp) || c.now()) / 1000);
    out.push('# HELP node_boot_time_seconds Node boot time, in unixtime.', '# TYPE node_boot_time_seconds gauge', line('node_boot_time_seconds', {}, boot));
    out.push('# HELP node_time_seconds System time in seconds since epoch (1970).', '# TYPE node_time_seconds gauge', line('node_time_seconds', {}, Math.floor(c.now() / 1000)));
    out.push('# HELP node_uname_info Labeled system information as provided by the uname system call.', '# TYPE node_uname_info gauge', line('node_uname_info', { domainname: '(none)', machine: 'x86_64', nodename: n.metadata.name, release: '6.12.0-kubelab', sysname: 'Linux', version: '#1 SMP PREEMPT_DYNAMIC' }, 1));
    return out.join('\n') + '\n';
  }

  /* Metrics of components Prometheus scrapes on the node (kubelet, cAdvisor, API server, CoreDNS). */
  function virtualMetrics(c, t) {
    var job = t.labels.job;
    var out = [];
    if (job === 'kubelet' && t.labels.metrics_path === '/metrics/cadvisor') {
      var k = advanceCounters(c);
      P.all(c, 'Pod', null).filter(function (p) { return p.spec.nodeName === t.labels.node && p.status && p.status.phase === 'Running'; }).forEach(function (p) {
        podUsage(c, p).forEach(function (u) {
          var ct = (p.spec.containers || []).filter(function (x) { return x.name === u.name; })[0] || {};
          var L = { container: u.name, cpu: 'total', id: '/kubepods/burstable/pod' + p.metadata.uid + '/' + P.digest(p.metadata.uid + u.name, 64), image: ct.image || '', name: 'k8s_' + u.name + '_' + p.metadata.name, namespace: p.metadata.namespace, pod: p.metadata.name };
          out.push(line('container_cpu_usage_seconds_total', L, Math.round((k.v['cpu|' + p.metadata.uid + '|' + u.name] || 0) * 1e6) / 1e6));
          var M = Object.assign({}, L); delete M.cpu;
          out.push(line('container_memory_working_set_bytes', M, u.memoryBytes));
          out.push(line('container_memory_rss', M, Math.round(u.memoryBytes * 0.8)));
        });
        out.push(line('container_network_receive_bytes_total', { container: '', id: '/kubepods/pod' + p.metadata.uid, image: 'registry.k8s.io/pause:' + KS.versions.pause + '', interface: 'eth0', name: 'k8s_POD_' + p.metadata.name, namespace: p.metadata.namespace, pod: p.metadata.name }, Math.round(k.v['net|' + p.metadata.uid] || 0)));
      });
      return out.join('\n') + '\n';
    }
    if (job === 'kubelet' && t.labels.metrics_path === '/metrics/probes') {
      P.all(c, 'Pod', null).filter(function (p) { return p.spec.nodeName === t.labels.node; }).forEach(function (p) {
        (p.spec.containers || []).forEach(function (ct) {
          if (ct.readinessProbe) out.push(line('prober_probe_total', { container: ct.name, namespace: p.metadata.namespace, pod: p.metadata.name, pod_uid: p.metadata.uid, probe_type: 'Readiness', result: 'successful' }, Math.floor((c.now() - (U().parseTime(p.metadata.creationTimestamp) || c.now())) / 10000)));
        });
      });
      return out.join('\n') + '\n';
    }
    if (job === 'kubelet') {
      var pods = P.all(c, 'Pod', null).filter(function (p) { return p.spec.nodeName === t.labels.node; });
      out.push(line('kubelet_running_pods', {}, pods.filter(function (p) { return p.status && p.status.phase === 'Running'; }).length));
      out.push(line('kubelet_running_containers', { container_state: 'running' }, pods.reduce(function (a, p) { return a + ((p.status || {}).containerStatuses || []).filter(function (s) { return s.state && s.state.running; }).length; }, 0)));
      out.push(line('kubernetes_build_info', { git_version: KS.versions.kubernetes, platform: 'linux/amd64' }, 1));
      return out.join('\n') + '\n';
    }
    if (job === 'apiserver') {
      var base = Math.floor((c.now() - 1.76e12) / 1000);
      out.push(line('apiserver_request_total', { code: '200', component: 'apiserver', group: '', resource: 'pods', scope: 'namespace', verb: 'LIST', version: 'v1' }, 900 + base % 100000));
      out.push(line('apiserver_request_total', { code: '201', component: 'apiserver', group: 'apps', resource: 'deployments', scope: 'resource', verb: 'POST', version: 'v1' }, 12));
      out.push(line('apiserver_request_total', { code: '200', component: 'apiserver', group: '', resource: 'nodes', scope: 'resource', verb: 'GET', version: 'v1' }, 400 + base % 50000));
      out.push(line('kubernetes_build_info', { git_version: KS.versions.kubernetes, platform: 'linux/amd64' }, 1));
      return out.join('\n') + '\n';
    }
    if (job === 'coredns') {
      var q = Math.floor((c.now() - 1.76e12) / 2000);
      out.push(line('coredns_dns_requests_total', { family: '1', proto: 'udp', server: 'dns://:53', type: 'A', zone: '.' }, 300 + q % 100000));
      out.push(line('coredns_dns_responses_total', { plugin: '', rcode: 'NOERROR', server: 'dns://:53', zone: '.' }, 280 + q % 100000));
      out.push(line('coredns_build_info', { goversion: KS.versions.go, revision: '707c7c1', version: String(KS.versions.coredns).replace(/^v/, '') }, 1));
      return out.join('\n') + '\n';
    }
    if (job === 'kube-state-metrics') return kubeStateMetrics(c);
    if (job === 'node-exporter') return nodeExporterMetrics(c, t.labels.node || (P.all(c, 'Node', null).filter(function (n) { return nodeIPOf(n) === t.ip; })[0] || {}).metadata && P.all(c, 'Node', null).filter(function (n) { return nodeIPOf(n) === t.ip; })[0].metadata.name);
    return null;
  }

  var REFUSED_JOBS = { 'kube-controller-manager': 1, 'kube-scheduler': 1, 'kube-etcd': 1, 'kube-proxy': 1 };
  var VIRTUAL_JOBS = { kubelet: 1, apiserver: 1, coredns: 1 };

  /* =====================================================================
   * TSDB and scraping (state lives in the Prometheus container)
   * ===================================================================== */

  function parseExposition(text) {
    var out = [];
    String(text || '').split('\n').forEach(function (ln) {
      ln = ln.trim();
      if (!ln || ln[0] === '#') return;
      var m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})?\s+(\S+)(\s+\d+)?$/.exec(ln);
      if (!m) return;
      var labels = {};
      if (m[3]) {
        var re = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"/g, lm;
        while ((lm = re.exec(m[3])) !== null) labels[lm[1]] = lm[2].replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
      var v = m[4] === '+Inf' ? Infinity : m[4] === '-Inf' ? -Infinity : m[4] === 'NaN' ? NaN : parseFloat(m[4]);
      if (!isNaN(v) || m[4] === 'NaN') out.push({ name: m[1], labels: labels, v: v });
    });
    return out;
  }

  function seriesKey(labels) { return Object.keys(labels).sort().map(function (k) { return k + '\u0001' + labels[k]; }).join('\u0002'); }

  function Tsdb() { this.series = {}; }
  Tsdb.prototype.add = function (labels, t, v) {
    var key = seriesKey(labels);
    var s = this.series[key];
    if (!s) s = this.series[key] = { labels: labels, samples: [] };
    s.samples.push([t, v]);
    if (s.samples.length > 400) s.samples.splice(0, s.samples.length - 400);
  };
  Tsdb.prototype.markStale = function (keys, t) {
    var self = this;
    keys.forEach(function (k) { var s = self.series[k]; if (s) s.staleAt = t; });
  };

  function scrapeTarget(c, rt, st, t, now) {
    var started = now;
    var res, text = null, err = null;
    if (REFUSED_JOBS[t.labels.job]) err = 'Get "' + t.scheme + '://' + t.ip + ':' + t.port + t.path + '": dial tcp ' + t.ip + ':' + t.port + ': connect: connection refused';
    else if (VIRTUAL_JOBS[t.labels.job] || t.labels.job === 'kube-state-metrics' && false) text = virtualMetrics(c, t);
    else {
      res = rt.network ? rt.network.http({ source: rt.source, method: 'GET', url: 'http://' + t.ip + ':' + t.port + t.path, headers: { Accept: 'application/openmetrics-text;version=1.0.0,text/plain;version=0.0.4;q=0.5', 'User-Agent': 'Prometheus/3.7.3', 'X-Prometheus-Scrape-Timeout-Seconds': '10', 'X-Kubesim-Scrape': '1' }, timeoutMs: 10000 }) : null;
      if (!res) err = 'Get "http://' + t.ip + ':' + t.port + t.path + '": context deadline exceeded';
      else if (!res.ok) err = res.error === 'timeout' ? 'Get "http://' + t.ip + ':' + t.port + t.path + '": context deadline exceeded' : 'Get "http://' + t.ip + ':' + t.port + t.path + '": dial tcp ' + t.ip + ':' + t.port + ': connect: connection refused';
      else if (res.status !== 200) err = 'server returned HTTP status ' + res.status + ' ' + (KS.images.util.statusText ? KS.images.util.statusText(res.status) : '');
      else text = res.body;
    }
    var samples = text !== null ? parseExposition(text) : [];
    if (!samples.length && text !== null && !err) err = '';
    var tsec = now / 1000;
    var target = t.labels;
    var seen = [];
    samples.forEach(function (s) {
      var L = Object.assign({}, target);
      Object.keys(s.labels).forEach(function (k) {
        if (L[k] !== undefined && !t.honorLabels && L[k] !== s.labels[k]) L['exported_' + k] = s.labels[k];
        else L[k] = s.labels[k];
      });
      L.__name__ = s.name;
      st.db.add(L, tsec, s.v);
      seen.push(seriesKey(L));
    });
    var up = err === null || err === '' ? 1 : 0;
    st.db.add(Object.assign({ __name__: 'up' }, target), tsec, up);
    st.db.add(Object.assign({ __name__: 'scrape_duration_seconds' }, target), tsec, 0.004 + (U().hashString(t.labels.instance) % 30) / 1000);
    st.db.add(Object.assign({ __name__: 'scrape_samples_scraped' }, target), tsec, samples.length);
    var prev = st.lastSeen[t.pool + '|' + t.labels.instance] || [];
    var gone = prev.filter(function (k) { return seen.indexOf(k) < 0; });
    st.db.markStale(gone, tsec);
    st.lastSeen[t.pool + '|' + t.labels.instance] = seen;
    st.health[t.pool + '|' + t.labels.instance] = { health: up ? 'up' : 'down', lastError: err || '', lastScrape: now, duration: (now - started) / 1000 + 0.004 };
  }

  /* =====================================================================
   * PromQL subset
   * ===================================================================== */

  function PromError(msg) { this.message = msg; }

  var DUR = /^(\d+(?:ms|s|m|h|d|w|y))+$/;
  function durMs(s) {
    var total = 0, re = /(\d+)(ms|s|m|h|d|w|y)/g, m;
    var unit = { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5, y: 31536e6 };
    while ((m = re.exec(s)) !== null) total += parseInt(m[1], 10) * unit[m[2]];
    return total;
  }

  function lexPromQL(q) {
    var toks = [], i = 0;
    while (i < q.length) {
      var c = q[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === '#') { while (i < q.length && q[i] !== '\n') i++; continue; }
      var two = q.slice(i, i + 2);
      if (['==', '!=', '>=', '<=', '=~', '!~'].indexOf(two) >= 0) { toks.push({ t: 'op', v: two, pos: i }); i += 2; continue; }
      if ('+-*/%^<>='.indexOf(c) >= 0) { toks.push({ t: 'op', v: c, pos: i }); i++; continue; }
      if ('(){}[],:'.indexOf(c) >= 0) {
        if (c === '[') {
          var end = q.indexOf(']', i);
          if (end < 0) throw new PromError('1:' + (i + 1) + ': parse error: unclosed left bracket');
          var inner = q.slice(i + 1, end).replace(/\s/g, '');
          var parts = inner.split(':');
          if (!DUR.test(parts[0])) throw new PromError('1:' + (i + 2) + ': parse error: bad number or duration syntax: "' + parts[0] + '"');
          toks.push({ t: 'range', v: durMs(parts[0]), step: parts.length > 1 ? (parts[1] ? durMs(parts[1]) : 60000) : null, sub: parts.length > 1, pos: i });
          i = end + 1;
          continue;
        }
        toks.push({ t: c, pos: i }); i++; continue;
      }
      if (c === '"' || c === "'" || c === '`') {
        var j = i + 1, s = '';
        while (j < q.length && q[j] !== c) { if (q[j] === '\\' && c !== '`') { s += q[j + 1] === 'n' ? '\n' : q[j + 1]; j += 2; continue; } s += q[j++]; }
        if (j >= q.length) throw new PromError('1:' + (i + 1) + ': parse error: unterminated quoted string ' + q.slice(i, i + 3));
        toks.push({ t: 'str', v: s, pos: i });
        i = j + 1;
        continue;
      }
      var num = /^(0x[0-9a-fA-F]+|\d*\.?\d+(?:[eE][-+]?\d+)?|Inf\b|NaN\b|inf\b|nan\b)/.exec(q.slice(i));
      if (num && /[0-9.IiNn]/.test(c) && !/^(Inf|NaN|inf|nan)[A-Za-z_:0-9]/.test(q.slice(i))) {
        if (/^\d+(ms|s|m|h|d|w|y)/.test(q.slice(i)) && !/^\d+(e|E)/.test(q.slice(i))) {
          var dm = /^(\d+(?:ms|s|m|h|d|w|y))+/.exec(q.slice(i));
          toks.push({ t: 'dur', v: durMs(dm[0]), pos: i });
          i += dm[0].length;
          continue;
        }
        toks.push({ t: 'num', v: /^(inf|Inf)$/.test(num[0]) ? Infinity : /^(nan|NaN)$/.test(num[0]) ? NaN : Number(num[0]), pos: i });
        i += num[0].length;
        continue;
      }
      var id = /^[a-zA-Z_:][a-zA-Z0-9_:.]*/.exec(q.slice(i));
      if (id) { toks.push({ t: 'id', v: id[0], pos: i }); i += id[0].length; continue; }
      throw new PromError('1:' + (i + 1) + ': parse error: unexpected character: \'' + c + '\'');
    }
    toks.push({ t: 'eof', pos: q.length });
    return toks;
  }

  var AGGS = { sum: 1, avg: 1, min: 1, max: 1, count: 1, group: 1, stddev: 1, stdvar: 1, topk: 1, bottomk: 1, quantile: 1, count_values: 1 };
  var FUNCS = ['rate', 'irate', 'increase', 'delta', 'idelta', 'deriv', 'changes', 'resets', 'avg_over_time', 'sum_over_time', 'min_over_time', 'max_over_time', 'count_over_time', 'last_over_time', 'quantile_over_time', 'stddev_over_time',
    'abs', 'ceil', 'floor', 'round', 'sqrt', 'exp', 'ln', 'log2', 'log10', 'clamp', 'clamp_min', 'clamp_max', 'time', 'timestamp', 'vector', 'scalar', 'absent', 'absent_over_time', 'sort', 'sort_desc', 'histogram_quantile', 'label_replace', 'label_join', 'predict_linear', 'day_of_week', 'hour', 'minute', 'month', 'year'];
  var BIN_PREC = { or: 1, and: 2, unless: 2, '==': 3, '!=': 3, '<=': 3, '<': 3, '>=': 3, '>': 3, '+': 4, '-': 4, '*': 5, '/': 5, '%': 5, atan2: 5, '^': 6 };

  function parsePromQL(q) {
    var toks = lexPromQL(q), i = 0;
    function peek() { return toks[i]; }
    function next() { return toks[i++]; }
    function err(t, msg) { throw new PromError('1:' + ((t ? t.pos : q.length) + 1) + ': parse error: ' + msg); }
    function expect(type) { var t = next(); if (t.t !== type) err(t, 'unexpected ' + desc(t) + (type === ')' ? ', expected ")"' : type === '}' ? ' in label matching, expected "}"' : '')); return t; }
    function desc(t) { return t.t === 'eof' ? 'end of input' : t.t === 'id' ? 'identifier "' + t.v + '"' : t.t === 'num' ? 'number "' + t.v + '"' : t.t === 'str' ? 'string "' + t.v + '"' : t.t === 'op' ? '"' + t.v + '"' : '"' + t.t + '"'; }
    function binOp() {
      var t = peek();
      if (t.t === 'op' && BIN_PREC[t.v]) return t.v;
      if (t.t === 'id' && (t.v === 'and' || t.v === 'or' || t.v === 'unless' || t.v === 'atan2')) return t.v;
      return null;
    }
    function parseExpr(minPrec) {
      var lhs = parseUnary();
      while (true) {
        var op = binOp();
        if (!op || BIN_PREC[op] < minPrec) break;
        next();
        var node = { t: 'bin', op: op, bool: false, on: null, ignoring: null, group: null, include: [] };
        if (peek().t === 'id' && peek().v === 'bool') { next(); node.bool = true; }
        if (peek().t === 'id' && (peek().v === 'on' || peek().v === 'ignoring')) { var w = next().v; node[w] = labelList(); }
        if (peek().t === 'id' && (peek().v === 'group_left' || peek().v === 'group_right')) { node.group = next().v === 'group_left' ? 'left' : 'right'; if (peek().t === '(') node.include = labelList(); }
        var rhs = parseExpr(op === '^' ? BIN_PREC[op] : BIN_PREC[op] + 1);
        node.lhs = lhs; node.rhs = rhs;
        lhs = node;
      }
      return lhs;
    }
    function labelList() {
      expect('(');
      var out = [];
      while (peek().t !== ')') {
        var t = next();
        if (t.t !== 'id') err(t, 'unexpected ' + desc(t) + ' in grouping opts, expected label');
        out.push(t.v);
        if (peek().t === ',') next();
      }
      next();
      return out;
    }
    function parseUnary() {
      var t = peek();
      if (t.t === 'op' && (t.v === '-' || t.v === '+')) {
        next();
        var e = parseUnary();
        if (t.v === '+') return e;
        if (e.t === 'num') return { t: 'num', v: -e.v };
        return { t: 'neg', e: e };
      }
      return postfix(primary());
    }
    function postfix(node) {
      while (true) {
        var t = peek();
        if (t.t === 'range') {
          next();
          if (t.sub) node = { t: 'subq', e: node, range: t.v, step: t.step };
          else {
            if (node.t !== 'sel') err(t, 'ranges only allowed for vector selectors');
            node.range = t.v;
          }
          continue;
        }
        if (t.t === 'id' && t.v === 'offset') {
          next();
          var neg = peek().t === 'op' && peek().v === '-' ? (next(), -1) : 1;
          var d = next();
          if (d.t !== 'dur') err(d, 'unexpected ' + desc(d) + ' in offset, expected duration');
          node.offset = neg * d.v;
          continue;
        }
        break;
      }
      return node;
    }
    function selector(name, startTok) {
      var node = { t: 'sel', name: name, matchers: [], range: null, offset: 0 };
      if (peek().t === '{') {
        next();
        while (peek().t !== '}') {
          var l = next();
          if (l.t !== 'id') err(l, 'unexpected ' + desc(l) + ' in label matching, expected label');
          var op = next();
          if (op.t !== 'op' || ['=', '!=', '=~', '!~'].indexOf(op.v) < 0) err(op, 'unexpected ' + desc(op) + ' in label matching, expected label matching operator');
          var v = next();
          if (v.t !== 'str') err(v, 'unexpected ' + desc(v) + ' in label matching, expected string');
          var re = null;
          if (op.v === '=~' || op.v === '!~') { try { re = new RegExp('^(?:' + v.v + ')$'); } catch (e) { err(v, 'invalid regular expression in label matcher'); } }
          if (l.v === '__name__' && op.v === '=') node.name = node.name || v.v;
          node.matchers.push({ l: l.v, op: op.v, v: v.v, re: re });
          if (peek().t === ',') next();
          else if (peek().t !== '}') err(peek(), 'unexpected ' + desc(peek()) + ' in label matching, expected "," or "}"');
        }
        next();
      }
      if (!node.name && !node.matchers.some(function (m) { return m.op === '=' ? m.v !== '' : m.op === '=~' ? !m.re.test('') : false; })) err(startTok, 'vector selector must contain at least one non-empty matcher');
      return node;
    }
    function primary() {
      var t = next();
      if (t.t === 'num') return { t: 'num', v: t.v };
      if (t.t === 'str') return { t: 'str', v: t.v };
      if (t.t === '(') { var e = parseExpr(0); expect(')'); return { t: 'paren', e: e }; }
      if (t.t === '{') { i--; return selector(null, t); }
      if (t.t === 'id') {
        if (AGGS[t.v] && (peek().t === '(' || (peek().t === 'id' && (peek().v === 'by' || peek().v === 'without')))) return aggregation(t.v);
        if (peek().t === '(') {
          if (FUNCS.indexOf(t.v) < 0) err(t, 'unknown function with name "' + t.v + '"');
          next();
          var args = [];
          while (peek().t !== ')') { args.push(parseExpr(0)); if (peek().t === ',') next(); else if (peek().t !== ')') err(peek(), 'unexpected ' + desc(peek()) + ' in call, expected "," or ")"'); }
          next();
          return { t: 'call', fn: t.v, args: args };
        }
        if (/^(by|without|on|ignoring|bool|offset|and|or|unless)$/.test(t.v)) err(t, 'unexpected <' + t.v + '>');
        return selector(t.v, t);
      }
      if (t.t === 'eof') err(t, 'unexpected end of input');
      err(t, 'unexpected ' + desc(t));
    }
    function aggregation(op) {
      var node = { t: 'agg', op: op, by: null, without: null, param: null };
      if (peek().t === 'id' && (peek().v === 'by' || peek().v === 'without')) { var w = next().v; node[w] = labelList(); }
      expect('(');
      if (op === 'topk' || op === 'bottomk' || op === 'quantile' || op === 'count_values') { node.param = parseExpr(0); expect(','); }
      node.e = parseExpr(0);
      expect(')');
      if (peek().t === 'id' && (peek().v === 'by' || peek().v === 'without')) { var w2 = next().v; node[w2] = labelList(); }
      return node;
    }
    var root = parseExpr(0);
    if (peek().t !== 'eof') err(peek(), 'unexpected ' + desc(peek()));
    return root;
  }

  function matches(sel, labels) {
    if (sel.name && labels.__name__ !== sel.name) return false;
    for (var i = 0; i < sel.matchers.length; i++) {
      var m = sel.matchers[i], v = labels[m.l] === undefined ? '' : labels[m.l];
      if (m.op === '=' && v !== m.v) return false;
      if (m.op === '!=' && v === m.v) return false;
      if (m.op === '=~' && !m.re.test(v)) return false;
      if (m.op === '!~' && m.re.test(v)) return false;
    }
    return true;
  }
  function dropName(l) { var o = Object.assign({}, l); delete o.__name__; return o; }
  function sigOf(labels, on, ignoring) {
    var keys = Object.keys(labels).filter(function (k) { return k !== '__name__'; });
    if (on) keys = keys.filter(function (k) { return on.indexOf(k) >= 0; }).concat(on.filter(function (k) { return labels[k] === undefined; }));
    else if (ignoring) keys = keys.filter(function (k) { return ignoring.indexOf(k) < 0; });
    return keys.sort().map(function (k) { return k + '=' + (labels[k] || ''); }).join(',');
  }
  var LOOKBACK = 300;

  function Evaluator(db, extra) { this.db = db; this.extra = extra || {}; }
  Evaluator.prototype.series = function (sel) {
    var out = [];
    var db = this.db.series;
    for (var k in db) if (matches(sel, db[k].labels)) out.push(db[k]);
    (this.extra.alerts || []).forEach(function (s) { if (matches(sel, s.labels)) out.push(s); });
    return out;
  };
  Evaluator.prototype.instant = function (sel, T) {
    var t = T - (sel.offset || 0) / 1000;
    return this.series(sel).map(function (s) {
      var best = null;
      for (var i = s.samples.length - 1; i >= 0; i--) { if (s.samples[i][0] <= t) { best = s.samples[i]; break; } }
      if (!best || t - best[0] > LOOKBACK || (s.staleAt && s.staleAt <= t && s.staleAt > best[0])) return null;
      return { labels: s.labels, v: best[1] };
    }).filter(Boolean);
  };
  Evaluator.prototype.rangeSel = function (sel, T) {
    var t = T - (sel.offset || 0) / 1000, from = t - sel.range / 1000;
    return this.series(sel).map(function (s) {
      var pts = s.samples.filter(function (p) { return p[0] > from && p[0] <= t; });
      return pts.length ? { labels: s.labels, points: pts } : null;
    }).filter(Boolean);
  };

  function extrapolatedRate(pts, rangeStart, rangeEnd, isCounter, isRate) {
    if (pts.length < 2) return null;
    var first = pts[0], last = pts[pts.length - 1];
    var result = last[1] - first[1];
    if (isCounter) for (var i = 1; i < pts.length; i++) if (pts[i][1] < pts[i - 1][1]) result += pts[i - 1][1];
    var durToStart = first[0] - rangeStart, durToEnd = rangeEnd - last[0];
    var sampled = last[0] - first[0];
    var avg = sampled / (pts.length - 1);
    if (isCounter && result > 0 && first[1] >= 0) { var toZero = sampled * (first[1] / result); if (toZero < durToStart) durToStart = toZero; }
    var thr = avg * 1.1, ext = sampled;
    ext += durToStart < thr ? durToStart : avg / 2;
    ext += durToEnd < thr ? durToEnd : avg / 2;
    result = result * (ext / sampled);
    if (isRate) result /= (rangeEnd - rangeStart);
    return result;
  }

  Evaluator.prototype.eval = function (n, T) {
    var self = this;
    switch (n.t) {
      case 'num': return { type: 'scalar', v: n.v };
      case 'str': return { type: 'string', v: n.v };
      case 'paren': return this.eval(n.e, T);
      case 'neg': {
        var r = this.eval(n.e, T);
        if (r.type === 'scalar') return { type: 'scalar', v: -r.v };
        return { type: 'vector', v: r.v.map(function (s) { return { labels: dropName(s.labels), v: -s.v }; }) };
      }
      case 'sel':
        if (n.range) return { type: 'matrix', v: this.rangeSel(n, T) };
        return { type: 'vector', v: this.instant(n, T) };
      case 'subq': {
        var stepS = (n.step || 60000) / 1000, rs = [];
        var by = {};
        for (var ts = Math.ceil((T - n.range / 1000) / stepS) * stepS; ts <= T; ts += stepS) {
          var vr = this.eval(n.e, ts);
          (vr.v || []).forEach(function (s) { var k = seriesKey(s.labels); (by[k] = by[k] || { labels: s.labels, points: [] }).points.push([ts, s.v]); });
        }
        Object.keys(by).forEach(function (k) { rs.push(by[k]); });
        return { type: 'matrix', v: rs };
      }
      case 'call': return this.call(n, T);
      case 'agg': return this.agg(n, T);
      case 'bin': return this.bin(n, T);
    }
    throw new PromError('unsupported expression');
  };

  Evaluator.prototype.call = function (n, T) {
    var self = this, fn = n.fn, a = n.args;
    function vec(i) { var r = self.eval(a[i], T); if (r.type !== 'vector') throw new PromError('expected type instant vector in call to function "' + fn + '", got ' + typeLabel(r.type)); return r.v; }
    function mat(i) { var r = self.eval(a[i], T); if (r.type !== 'matrix') throw new PromError('expected type range vector in call to function "' + fn + '", got ' + typeLabel(r.type)); return r; }
    function scal(i) { var r = self.eval(a[i], T); if (r.type !== 'scalar') throw new PromError('expected type scalar in call to function "' + fn + '", got ' + typeLabel(r.type)); return r.v; }
    function mapV(f) { return { type: 'vector', v: vec(0).map(function (s) { return { labels: dropName(s.labels), v: f(s.v) }; }) }; }
    var rangeFns = { rate: 1, irate: 1, increase: 1, delta: 1, idelta: 1, deriv: 1, changes: 1, resets: 1, avg_over_time: 1, sum_over_time: 1, min_over_time: 1, max_over_time: 1, count_over_time: 1, last_over_time: 1, stddev_over_time: 1, absent_over_time: 1, predict_linear: 1 };
    if (rangeFns[fn]) {
      if (!a[0] || (a[0].t !== 'sel' || !a[0].range) && a[0].t !== 'subq') throw new PromError('expected type range vector in call to function "' + fn + '", got instant vector');
      var m = this.eval(a[0], T).v;
      var rangeS = (a[0].range || a[0].range === 0 ? a[0].range : a[0].range) / 1000;
      var start = T - rangeS;
      if (fn === 'absent_over_time') return { type: 'vector', v: m.length ? [] : [{ labels: absentLabels(a[0]), v: 1 }] };
      var out = [];
      m.forEach(function (s) {
        var p = s.points, v = null;
        switch (fn) {
          case 'rate': v = extrapolatedRate(p, start, T, true, true); break;
          case 'increase': v = extrapolatedRate(p, start, T, true, false); break;
          case 'delta': v = extrapolatedRate(p, start, T, false, false); break;
          case 'irate': if (p.length >= 2) { var x = p[p.length - 2], y = p[p.length - 1]; v = (y[1] < x[1] ? y[1] : y[1] - x[1]) / (y[0] - x[0]); } break;
          case 'idelta': if (p.length >= 2) v = p[p.length - 1][1] - p[p.length - 2][1]; break;
          case 'deriv': case 'predict_linear': if (p.length >= 2) { v = (p[p.length - 1][1] - p[0][1]) / (p[p.length - 1][0] - p[0][0]); if (fn === 'predict_linear') v = p[p.length - 1][1] + v * scal(1); } break;
          case 'changes': v = 0; for (var i = 1; i < p.length; i++) if (p[i][1] !== p[i - 1][1]) v++; break;
          case 'resets': v = 0; for (var j = 1; j < p.length; j++) if (p[j][1] < p[j - 1][1]) v++; break;
          case 'avg_over_time': v = p.reduce(function (acc, q) { return acc + q[1]; }, 0) / p.length; break;
          case 'sum_over_time': v = p.reduce(function (acc, q) { return acc + q[1]; }, 0); break;
          case 'min_over_time': v = Math.min.apply(null, p.map(function (q) { return q[1]; })); break;
          case 'max_over_time': v = Math.max.apply(null, p.map(function (q) { return q[1]; })); break;
          case 'count_over_time': v = p.length; break;
          case 'last_over_time': v = p[p.length - 1][1]; break;
          case 'stddev_over_time': { var mean = p.reduce(function (acc, q) { return acc + q[1]; }, 0) / p.length; v = Math.sqrt(p.reduce(function (acc, q) { return acc + Math.pow(q[1] - mean, 2); }, 0) / p.length); break; }
        }
        if (v !== null && !isNaN(v)) out.push({ labels: fn === 'last_over_time' ? s.labels : dropName(s.labels), v: v });
      });
      return { type: 'vector', v: out };
    }
    switch (fn) {
      case 'abs': return mapV(Math.abs);
      case 'ceil': return mapV(Math.ceil);
      case 'floor': return mapV(Math.floor);
      case 'round': { var to = a[1] ? scal(1) : 1; return mapV(function (x) { return Math.round(x / to) * to; }); }
      case 'sqrt': return mapV(Math.sqrt);
      case 'exp': return mapV(Math.exp);
      case 'ln': return mapV(Math.log);
      case 'log2': return mapV(Math.log2);
      case 'log10': return mapV(Math.log10);
      case 'clamp_min': { var mn = scal(1); return mapV(function (x) { return Math.max(x, mn); }); }
      case 'clamp_max': { var mx = scal(1); return mapV(function (x) { return Math.min(x, mx); }); }
      case 'clamp': { var lo = scal(1), hi = scal(2); return mapV(function (x) { return Math.min(Math.max(x, lo), hi); }); }
      case 'time': return { type: 'scalar', v: T };
      case 'timestamp': return { type: 'vector', v: vec(0).map(function (s) { return { labels: dropName(s.labels), v: T }; }) };
      case 'vector': return { type: 'vector', v: [{ labels: {}, v: scal(0) }] };
      case 'scalar': { var vv = vec(0); return { type: 'scalar', v: vv.length === 1 ? vv[0].v : NaN }; }
      case 'absent': return { type: 'vector', v: vec(0).length ? [] : [{ labels: absentLabels(a[0]), v: 1 }] };
      case 'sort': return { type: 'vector', v: vec(0).slice().sort(function (x, y) { return x.v - y.v; }), sorted: true };
      case 'sort_desc': return { type: 'vector', v: vec(0).slice().sort(function (x, y) { return y.v - x.v; }), sorted: true };
      case 'histogram_quantile': return { type: 'vector', v: histogramQuantile(scal(0), vec(1)) };
      case 'label_replace': {
        var dst = this.eval(a[1], T).v, repl = this.eval(a[2], T).v, src = this.eval(a[3], T).v, rx = new RegExp('^(?:' + this.eval(a[4], T).v + ')$');
        return { type: 'vector', v: vec(0).map(function (s) {
          var val = s.labels[src] || '';
          var mm = rx.exec(val);
          if (!mm) return s;
          var L = Object.assign({}, s.labels);
          L[dst] = repl.replace(/\$\{?(\d+)\}?/g, function (x, g) { return mm[+g] || ''; });
          if (!L[dst]) delete L[dst];
          return { labels: L, v: s.v };
        }) };
      }
      case 'label_join': {
        var dl = this.eval(a[1], T).v, sep = this.eval(a[2], T).v, srcs = a.slice(3).map(function (x) { return self.eval(x, T).v; });
        return { type: 'vector', v: vec(0).map(function (s) { var L = Object.assign({}, s.labels); L[dl] = srcs.map(function (k) { return s.labels[k] || ''; }).join(sep); return { labels: L, v: s.v }; }) };
      }
      case 'day_of_week': case 'hour': case 'minute': case 'month': case 'year': {
        var d = new Date(T * 1000);
        var val = { day_of_week: d.getUTCDay(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), month: d.getUTCMonth() + 1, year: d.getUTCFullYear() }[fn];
        return { type: 'vector', v: [{ labels: {}, v: val }] };
      }
    }
    throw new PromError('unknown function with name "' + fn + '"');
  };
  function typeLabel(t) { return { vector: 'instant vector', matrix: 'range vector', scalar: 'scalar', string: 'string' }[t] || t; }
  function absentLabels(sel) {
    var L = {};
    if (sel && sel.t === 'sel') sel.matchers.forEach(function (m) { if (m.op === '=' && m.l !== '__name__') L[m.l] = m.v; });
    return L;
  }
  function histogramQuantile(q, v) {
    var groups = {};
    v.forEach(function (s) {
      var L = dropName(s.labels), le = L.le;
      delete L.le;
      var k = seriesKey(L);
      (groups[k] = groups[k] || { labels: L, buckets: [] }).buckets.push({ le: le === '+Inf' ? Infinity : parseFloat(le), c: s.v });
    });
    return Object.keys(groups).map(function (k) {
      var b = groups[k].buckets.sort(function (x, y) { return x.le - y.le; });
      if (!b.length || b[b.length - 1].le !== Infinity) return null;
      var total = b[b.length - 1].c;
      if (!total) return { labels: groups[k].labels, v: NaN };
      var rank = q * total, prevLe = 0, prevC = 0;
      for (var i = 0; i < b.length; i++) {
        if (b[i].c >= rank) {
          if (b[i].le === Infinity) return { labels: groups[k].labels, v: b[i - 1] ? b[i - 1].le : 0 };
          return { labels: groups[k].labels, v: prevLe + (b[i].le - prevLe) * ((rank - prevC) / ((b[i].c - prevC) || 1)) };
        }
        prevLe = b[i].le; prevC = b[i].c;
      }
      return null;
    }).filter(Boolean);
  }

  Evaluator.prototype.agg = function (n, T) {
    var r = this.eval(n.e, T);
    if (r.type !== 'vector') throw new PromError('expected type instant vector in aggregation expression, got ' + typeLabel(r.type));
    var param = n.param ? this.eval(n.param, T).v : null;
    var groups = {};
    r.v.forEach(function (s) {
      var L = {};
      if (n.by) n.by.forEach(function (k) { if (s.labels[k] !== undefined) L[k] = s.labels[k]; });
      else if (n.without) { L = dropName(s.labels); n.without.forEach(function (k) { delete L[k]; }); }
      var k = seriesKey(L);
      (groups[k] = groups[k] || { labels: L, items: [] }).items.push(s);
    });
    var out = [];
    Object.keys(groups).forEach(function (k) {
      var g = groups[k], vals = g.items.map(function (s) { return s.v; });
      switch (n.op) {
        case 'sum': out.push({ labels: g.labels, v: vals.reduce(function (x, y) { return x + y; }, 0) }); break;
        case 'avg': out.push({ labels: g.labels, v: vals.reduce(function (x, y) { return x + y; }, 0) / vals.length }); break;
        case 'min': out.push({ labels: g.labels, v: Math.min.apply(null, vals) }); break;
        case 'max': out.push({ labels: g.labels, v: Math.max.apply(null, vals) }); break;
        case 'count': out.push({ labels: g.labels, v: vals.length }); break;
        case 'group': out.push({ labels: g.labels, v: 1 }); break;
        case 'stddev': case 'stdvar': {
          var mean = vals.reduce(function (x, y) { return x + y; }, 0) / vals.length;
          var vr = vals.reduce(function (x, y) { return x + Math.pow(y - mean, 2); }, 0) / vals.length;
          out.push({ labels: g.labels, v: n.op === 'stddev' ? Math.sqrt(vr) : vr });
          break;
        }
        case 'quantile': {
          var sorted = vals.slice().sort(function (x, y) { return x - y; });
          var rank = param * (sorted.length - 1), lo = Math.floor(rank), hi = Math.ceil(rank);
          out.push({ labels: g.labels, v: sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo) });
          break;
        }
        case 'topk': case 'bottomk': {
          var items = g.items.slice().sort(function (x, y) { return n.op === 'topk' ? y.v - x.v : x.v - y.v; }).slice(0, Math.max(0, Math.floor(param)));
          items.forEach(function (s) { out.push(s); });
          break;
        }
        case 'count_values': {
          var counts = {};
          vals.forEach(function (v) { counts[fmtNum(v)] = (counts[fmtNum(v)] || 0) + 1; });
          Object.keys(counts).forEach(function (cv) { var L = Object.assign({}, g.labels); L[param] = cv; out.push({ labels: L, v: counts[cv] }); });
          break;
        }
      }
    });
    return { type: 'vector', v: out };
  };

  function arith(op, a, b) {
    switch (op) {
      case '+': return a + b;
      case '-': return a - b;
      case '*': return a * b;
      case '/': return a / b;
      case '%': return a % b;
      case '^': return Math.pow(a, b);
      case 'atan2': return Math.atan2(a, b);
      case '==': return a === b;
      case '!=': return a !== b;
      case '>': return a > b;
      case '<': return a < b;
      case '>=': return a >= b;
      case '<=': return a <= b;
    }
    return NaN;
  }
  var CMP = { '==': 1, '!=': 1, '>': 1, '<': 1, '>=': 1, '<=': 1 };

  Evaluator.prototype.bin = function (n, T) {
    var L = this.eval(n.lhs, T), R = this.eval(n.rhs, T);
    var op = n.op;
    if (op === 'and' || op === 'or' || op === 'unless') {
      if (L.type !== 'vector' || R.type !== 'vector') throw new PromError('set operator "' + op + '" not allowed in binary scalar expression');
      var rs = {};
      R.v.forEach(function (s) { rs[sigOf(s.labels, n.on, n.ignoring)] = true; });
      if (op === 'and') return { type: 'vector', v: L.v.filter(function (s) { return rs[sigOf(s.labels, n.on, n.ignoring)]; }) };
      if (op === 'unless') return { type: 'vector', v: L.v.filter(function (s) { return !rs[sigOf(s.labels, n.on, n.ignoring)]; }) };
      var ls = {};
      L.v.forEach(function (s) { ls[sigOf(s.labels, n.on, n.ignoring)] = true; });
      return { type: 'vector', v: L.v.concat(R.v.filter(function (s) { return !ls[sigOf(s.labels, n.on, n.ignoring)]; })) };
    }
    if (L.type === 'scalar' && R.type === 'scalar') {
      if (CMP[op] && !n.bool) throw new PromError('comparisons between scalars must use BOOL modifier');
      var sv = arith(op, L.v, R.v);
      return { type: 'scalar', v: typeof sv === 'boolean' ? (sv ? 1 : 0) : sv };
    }
    if (L.type === 'vector' && R.type === 'scalar' || L.type === 'scalar' && R.type === 'vector') {
      var vecSide = L.type === 'vector' ? L.v : R.v, s = L.type === 'scalar' ? L.v : R.v, left = L.type === 'vector';
      var out = [];
      vecSide.forEach(function (x) {
        var res = left ? arith(op, x.v, s) : arith(op, s, x.v);
        if (CMP[op]) {
          if (n.bool) out.push({ labels: dropName(x.labels), v: res ? 1 : 0 });
          else if (res) out.push({ labels: x.labels, v: x.v });
        } else out.push({ labels: dropName(x.labels), v: res });
      });
      return { type: 'vector', v: out };
    }
    if (L.type === 'vector' && R.type === 'vector') {
      var right = {};
      R.v.forEach(function (x) { var k = sigOf(x.labels, n.on, n.ignoring); (right[k] = right[k] || []).push(x); });
      var outv = [];
      L.v.forEach(function (x) {
        var k = sigOf(x.labels, n.on, n.ignoring), cands = right[k];
        if (!cands) return;
        if (cands.length > 1 && n.group !== 'right') throw new PromError('found duplicate series for the match group ' + '{' + k + '} on the right hand-side of the operation; many-to-many matching not allowed: matching labels must be unique on one side');
        cands.forEach(function (y) {
          var res = arith(op, x.v, y.v);
          if (CMP[op]) {
            if (n.bool) outv.push({ labels: dropName(x.labels), v: res ? 1 : 0 });
            else if (res) outv.push({ labels: x.labels, v: x.v });
            return;
          }
          var labels = n.group === 'right' ? dropName(y.labels) : dropName(x.labels);
          if (n.on && !n.group) { labels = {}; n.on.forEach(function (lk) { if (x.labels[lk] !== undefined) labels[lk] = x.labels[lk]; }); }
          if (n.group) (n.include || []).forEach(function (lk) { var src = n.group === 'left' ? y : x; if (src.labels[lk] !== undefined) labels[lk] = src.labels[lk]; });
          outv.push({ labels: labels, v: res });
        });
      });
      return { type: 'vector', v: outv };
    }
    throw new PromError('binary expression must contain only scalar and instant vector types');
  };

  KS.promql = {
    parse: parsePromQL,
    eval: function (db, q, T, extra) { return new Evaluator(db, extra).eval(parsePromQL(q), T); },
    Tsdb: Tsdb, parseExposition: parseExposition, fmt: fmtNum, PromError: PromError,
  };

  /* =====================================================================
   * Prometheus server (image program)
   * ===================================================================== */

  function promState(rt) {
    var st = rt.runtimeState;
    if (!st.db) { st.db = new Tsdb(); st.lastSeen = {}; st.health = {}; st.targets = []; st.alerts = {}; st.rules = []; st.lastScrape = 0; st.lastEval = 0; st.startedAt = rt.now(); st.queries = 0; }
    return st;
  }
  function promCR(c, rt) {
    var pod = rt.source && rt.source.pod ? P.find(c, 'Pod', rt.source.namespace, rt.source.pod) : null;
    var name = pod && pod.metadata.labels ? pod.metadata.labels['operator.prometheus.io/name'] : null;
    return name ? P.find(c, 'prometheuses.' + MON, pod.metadata.namespace, name) : null;
  }

  function collectRules(c, prom) {
    var spec = prom.spec || {};
    var groups = [];
    P.all(c, 'prometheusrules.' + MON, null).forEach(function (pr) {
      if (!nsSelected(c, spec.ruleNamespaceSelector, pr.metadata.namespace)) return;
      if (!spec.ruleSelector || !selectorMatch(spec.ruleSelector, pr.metadata.labels)) return;
      ((pr.spec || {}).groups || []).forEach(function (g) {
        groups.push({ name: g.name, file: '/etc/prometheus/rules/prometheus-' + prom.metadata.name + '-rulefiles-0/' + pr.metadata.namespace + '-' + pr.metadata.name + '-' + pr.metadata.uid + '.yaml', rules: g.rules || [], interval: parseInterval(g.interval || spec.evaluationInterval, 30000) });
      });
    });
    return groups;
  }
  function ruleFiles(c, prom) {
    var out = {};
    P.all(c, 'prometheusrules.' + MON, null).forEach(function (pr) {
      var spec = prom.spec || {};
      if (!spec.ruleSelector || !selectorMatch(spec.ruleSelector, pr.metadata.labels)) return;
      out[pr.metadata.namespace + '-' + pr.metadata.name + '-' + pr.metadata.uid + '.yaml'] = KS.yaml.stringify({ groups: (pr.spec || {}).groups || [] });
    });
    return out;
  }

  function expandTemplate(text, labels, value) {
    try {
      return KS.gotemplate.render(String(text), { Labels: labels, Value: value }, { partials: {} }).replace(/\{\{\s*\$labels\.(\w+)\s*\}\}/g, function (m, k) { return labels[k] || ''; });
    } catch (e) {
      return String(text).replace(/\{\{\s*\$labels\.(\w+)\s*\}\}/g, function (m, k) { return labels[k] || ''; }).replace(/\{\{\s*\$value\s*\}\}/g, fmtNum(value)).replace(/\{\{\s*printf\s+"%\.\d+[fg]"\s+\$value\s*\}\}/g, fmtNum(Math.round(value * 100) / 100));
    }
  }
  function tplPrep(s) { return String(s).replace(/\$labels/g, '.Labels').replace(/\$value/g, '.Value'); }

  function evaluateRules(c, rt, st, prom, now) {
    var T = now / 1000;
    var groups = collectRules(c, prom);
    var extLabels = { prometheus: prom.metadata.namespace + '/' + prom.metadata.name };
    var alertSeries = [];
    Object.keys(st.alerts).forEach(function (k) {
      var a = st.alerts[k];
      if (a.state === 'inactive') return;
      alertSeries.push({ labels: Object.assign({ __name__: 'ALERTS', alertstate: a.state }, a.labels), samples: [[T, 1]] });
    });
    var ev = new Evaluator(st.db, { alerts: alertSeries });
    var seen = {};
    st.rules = groups.map(function (g) {
      return { name: g.name, file: g.file, interval: g.interval / 1000, rules: g.rules.map(function (r) {
        var expr = typeof r.expr === 'number' ? String(r.expr) : String(r.expr || '');
        var res, health = 'ok', lastError = '';
        try { res = ev.eval(parsePromQL(expr), T); }
        catch (e) { health = 'err'; lastError = e.message || String(e); res = { type: 'vector', v: [] }; }
        var vec = res.type === 'scalar' ? [{ labels: {}, v: res.v }] : (res.v || []);
        if (r.record) {
          vec.forEach(function (s) { st.db.add(Object.assign({}, dropName(s.labels), r.labels || {}, { __name__: r.record }), T, s.v); });
          return { name: r.record, query: expr, labels: r.labels || {}, health: health, lastError: lastError, type: 'recording', evaluationTime: 0.0004, lastEvaluation: P.rfc3339(now) };
        }
        var forMs = parseInterval(r.for, 0);
        var active = [];
        vec.forEach(function (s) {
          var labels = Object.assign({}, dropName(s.labels), r.labels || {}, { alertname: r.alert });
          var key = r.alert + '|' + seriesKey(labels);
          seen[key] = true;
          var a = st.alerts[key];
          if (!a || a.state === 'inactive') a = st.alerts[key] = { labels: labels, activeAt: now, state: 'pending', rule: r.alert, group: g.name };
          a.value = s.v;
          a.annotations = {};
          Object.keys(r.annotations || {}).forEach(function (ak) { a.annotations[ak] = expandTemplate(tplPrep(r.annotations[ak]), labels, s.v); });
          if (a.state === 'pending' && now - a.activeAt >= forMs) { a.state = 'firing'; a.firedAt = now; }
          a.lastSeen = now;
          active.push(a);
        });
        var ruleState = active.some(function (a) { return a.state === 'firing'; }) ? 'firing' : active.length ? 'pending' : 'inactive';
        return { state: ruleState, name: r.alert, query: expr, duration: forMs / 1000, labels: r.labels || {}, annotations: r.annotations || {}, alerts: active.map(function (a) { return alertJson(a, extLabels); }), health: health, lastError: lastError, type: 'alerting', evaluationTime: 0.0006, lastEvaluation: P.rfc3339(now), keepFiringFor: 0 };
      }) };
    });
    Object.keys(st.alerts).forEach(function (k) {
      if (!seen[k]) {
        var a = st.alerts[k];
        if (a.state === 'firing') { a.state = 'inactive'; a.resolvedAt = now; }
        else delete st.alerts[k];
      }
    });
    sendAlerts(c, rt, st, prom, now, extLabels);
  }
  function alertJson(a, ext) {
    return { labels: Object.assign({}, a.labels), annotations: a.annotations || {}, state: a.state, activeAt: P.rfc3339(a.activeAt).replace('Z', '.' + String(a.activeAt % 1000 + 1000).slice(1) + '123456Z'), value: fmtNum(a.value === undefined ? 1 : a.value) };
  }
  function sendAlerts(c, rt, st, prom, now, ext) {
    var ams = (((prom.spec || {}).alerting || {}).alertmanagers) || [];
    if (!ams.length || !rt.network) return;
    var payload = Object.keys(st.alerts).map(function (k) { return st.alerts[k]; }).filter(function (a) { return a.state === 'firing' || (a.state === 'inactive' && a.resolvedAt && now - a.resolvedAt < 15 * 60000); }).map(function (a) {
      return { labels: Object.assign({}, a.labels, ext), annotations: a.annotations || {}, startsAt: P.rfc3339(a.firedAt || a.activeAt), endsAt: a.state === 'inactive' ? P.rfc3339(a.resolvedAt) : P.rfc3339(now + 4 * 60000), generatorURL: 'http://' + prom.metadata.name + '.' + prom.metadata.namespace + ':9090/graph?g0.expr=' + encodeURIComponent(a.rule) + '&g0.tab=1' };
    });
    ams.forEach(function (am) {
      rt.network.http({ source: rt.source, method: 'POST', url: 'http://' + am.name + '.' + (am.namespace || prom.metadata.namespace) + '.svc.cluster.local:9093/api/v2/alerts', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Prometheus/3.7.3', 'X-Kubesim-Scrape': '1' }, body: JSON.stringify(payload), timeoutMs: 10000 });
    });
  }

  function promTick(rt, prog) {
    var c = P.clusterOfRt(rt);
    if (!c) return;
    var st = promState(rt);
    var now = rt.now();
    if (now - st.startedAt < 400) return;
    var prom = promCR(c, rt);
    if (!prom) return;
    var interval = parseInterval((prom.spec || {}).scrapeInterval, 30000);
    if (!st.lastScrape || now - st.lastScrape >= Math.min(interval, 15000)) {
      st.lastScrape = now;
      st.targets = discover(c, prom);
      st.targets.forEach(function (t) {
        var key = t.pool + '|' + t.labels.instance;
        var h = st.health[key];
        if (h && now - h.lastScrape < t.interval - 50) return;
        scrapeTarget(c, rt, st, t, now);
      });
      var self = { labels: { __name__: 'prometheus_tsdb_head_series', container: 'prometheus', instance: '127.0.0.1:9090', job: 'prometheus' } };
      st.db.add(self.labels, now / 1000, Object.keys(st.db.series).length);
    }
    var evalEvery = parseInterval((prom.spec || {}).evaluationInterval, 30000);
    if (!st.lastEval || now - st.lastEval >= evalEvery) { st.lastEval = now; evaluateRules(c, rt, st, prom, now); }
  }

  function apiOk(data, warnings) { var o = { status: 'success', data: data }; if (warnings && warnings.length) o.warnings = warnings; return P.json(200, o); }
  function apiErr(code, type, msg) { return P.json(code, { status: 'error', errorType: type, error: msg }); }
  function timeParam(v, dflt) {
    if (v === undefined || v === '') return dflt;
    if (/^-?\d+(\.\d+)?$/.test(v)) return parseFloat(v);
    var t = U().parseTime(v);
    return isNaN(t) ? NaN : t / 1000;
  }
  function resultJson(r, T) {
    var ts = Math.round(T * 1000) / 1000;
    if (r.type === 'scalar') return { resultType: 'scalar', result: [ts, fmtNum(r.v)] };
    if (r.type === 'string') return { resultType: 'string', result: [ts, r.v] };
    if (r.type === 'matrix') return { resultType: 'matrix', result: r.v.map(function (s) { return { metric: s.labels, values: s.points.map(function (p) { return [Math.round(p[0] * 1000) / 1000, fmtNum(p[1])]; }) }; }) };
    return { resultType: 'vector', result: r.v.map(function (s) { return { metric: s.labels, value: [ts, fmtNum(s.v)] }; }) };
  }

  function promHttp(req, rt) {
    var c = P.clusterOfRt(rt);
    var st = promState(rt);
    var u = P.parseUrl(req.path);
    var q = req.method === 'POST' ? Object.assign({}, u.query, P.formBody(req.body)) : u.query;
    var path = u.path, now = rt.now();
    var version = String((rt.imageInfo && rt.imageInfo.version) || kpsBase(KPS_DEF.prom).replace(/^v/, '')).replace(/^v/, '');
    st.queries++;
    if (path === '/-/healthy') return P.text(200, 'Prometheus Server is Healthy.\n');
    if (path === '/-/ready') return P.text(200, 'Prometheus Server is Ready.\n');
    if (path === '/-/reload') return P.text(200, '');
    if (path === '/') return { status: 302, headers: { Location: /^2\./.test(version) ? '/graph' : '/query', 'Content-Type': 'text/html; charset=utf-8' }, body: '<a href="' + (/^2\./.test(version) ? '/graph' : '/query') + '">Found</a>.\n\n' };
    if (/^\/(graph|query|targets|alerts|rules|status|config|service-discovery|tsdb-status|flags)$/.test(path)) return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Prometheus Time Series Collection and Processing Server</title></head><body><div id="root"></div></body></html>\n' };
    if (path === '/metrics') {
      var n = Object.keys(st.db.series).length;
      return { status: 200, headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }, body: ['# HELP prometheus_build_info A metric with a constant \'1\' value labeled by version, revision, branch, goversion from which prometheus was built, and the goos and goarch for the build.', '# TYPE prometheus_build_info gauge', 'prometheus_build_info{branch="HEAD",goarch="amd64",goos="linux",goversion="go1.25.4",revision="' + P.digest('prom' + version, 40) + '",tags="netgo,builtinassets",version="' + version + '"} 1', '# HELP prometheus_tsdb_head_series Total number of series in the head block.', '# TYPE prometheus_tsdb_head_series gauge', 'prometheus_tsdb_head_series ' + n, '# HELP prometheus_http_requests_total Counter of HTTP requests.', '# TYPE prometheus_http_requests_total counter', 'prometheus_http_requests_total{code="200",handler="/api/v1/query"} ' + st.queries, '# HELP prometheus_rule_evaluations_total The total number of rule evaluations.', '# TYPE prometheus_rule_evaluations_total counter', 'prometheus_rule_evaluations_total{rule_group="general.rules"} ' + Math.floor((now - st.startedAt) / 30000)].join('\n') + '\n' };
    }
    if (!c) return apiErr(503, 'unavailable', 'cluster unavailable');
    if (path === '/api/v1/query') {
      if (!q.query) return apiErr(400, 'bad_data', 'invalid parameter "query": 1:1: parse error: no expression found in input');
      var T = timeParam(q.time, now / 1000);
      if (isNaN(T)) return apiErr(400, 'bad_data', 'invalid parameter "time": cannot parse "' + q.time + '" to a valid timestamp');
      try {
        var ast = parsePromQL(q.query);
        var r = new Evaluator(st.db, { alerts: alertSeriesOf(st, T) }).eval(ast, T);
        return apiOk(resultJson(r, T));
      } catch (e) {
        if (e instanceof PromError) return apiErr(400, 'bad_data', 'invalid parameter "query": ' + e.message);
        return apiErr(422, 'execution', String(e && e.message || e));
      }
    }
    if (path === '/api/v1/query_range') {
      var start = timeParam(q.start, NaN), end = timeParam(q.end, NaN), step = parseFloat(q.step) || (U().parseDuration(q.step || '') / 1000);
      if (isNaN(start)) return apiErr(400, 'bad_data', 'invalid parameter "start": cannot parse "' + (q.start || '') + '" to a valid timestamp');
      if (isNaN(end)) return apiErr(400, 'bad_data', 'invalid parameter "end": cannot parse "' + (q.end || '') + '" to a valid timestamp');
      if (!(step > 0)) return apiErr(400, 'bad_data', 'invalid parameter "step": zero or negative query resolution step widths are not accepted. Try a positive integer');
      if ((end - start) / step > 11000) return apiErr(400, 'bad_data', 'exceeded maximum resolution of 11,000 points per timeseries. Try decreasing the query resolution (?step=XX)');
      try {
        var ast2 = parsePromQL(q.query || '');
        var by = {};
        var ev = new Evaluator(st.db);
        for (var t = start; t <= end + 1e-9; t += step) {
          var rr = ev.eval(ast2, t);
          var vv = rr.type === 'scalar' ? [{ labels: {}, v: rr.v }] : rr.v;
          vv.forEach(function (s) { var k = seriesKey(s.labels); (by[k] = by[k] || { labels: s.labels, points: [] }).points.push([t, s.v]); });
        }
        return apiOk({ resultType: 'matrix', result: Object.keys(by).map(function (k) { return { metric: by[k].labels, values: by[k].points.map(function (p) { return [Math.round(p[0] * 1000) / 1000, fmtNum(p[1])]; }) }; }) });
      } catch (e2) { return apiErr(400, 'bad_data', 'invalid parameter "query": ' + (e2.message || e2)); }
    }
    if (path === '/api/v1/targets') {
      var stateF = q.state || 'any';
      var active = st.targets.map(function (t) {
        var h = st.health[t.pool + '|' + t.labels.instance] || { health: 'unknown', lastError: '', lastScrape: 0, duration: 0 };
        return { discoveredLabels: Object.assign({ __address__: t.ip + ':' + t.port, __metrics_path__: t.path, __scheme__: t.scheme, __scrape_interval__: (t.interval / 1000) + 's', __scrape_timeout__: '10s', job: t.pool.replace(/\/\d+$/, '') }, t.discovered),
          labels: t.labels, scrapePool: t.pool, scrapeUrl: t.scheme + '://' + t.ip + ':' + t.port + t.path, globalUrl: t.scheme + '://' + t.ip + ':' + t.port + t.path, lastError: h.lastError,
          lastScrape: h.lastScrape ? U().isoTimeNano(h.lastScrape) : '0001-01-01T00:00:00Z', lastScrapeDuration: Math.round(h.duration * 1e6) / 1e6, health: h.health, scrapeInterval: (t.interval / 1000) + 's', scrapeTimeout: '10s' };
      });
      return apiOk({ activeTargets: stateF === 'dropped' ? [] : active, droppedTargets: [], droppedTargetCounts: {} });
    }
    if (path === '/api/v1/rules') {
      var typeF = q.type;
      var groups = (st.rules || []).map(function (g) {
        return { name: g.name, file: g.file, rules: g.rules.filter(function (r) { return !typeF || (typeF === 'alert' ? r.type === 'alerting' : r.type === 'recording'); }), interval: g.interval, limit: 0, evaluationTime: 0.001, lastEvaluation: P.rfc3339(st.lastEval || now) };
      });
      return apiOk({ groups: groups });
    }
    if (path === '/api/v1/alerts') {
      var alerts = Object.keys(st.alerts).map(function (k) { return st.alerts[k]; }).filter(function (a) { return a.state !== 'inactive'; }).map(function (a) { return alertJson(a); });
      return apiOk({ alerts: alerts });
    }
    if (path === '/api/v1/labels') {
      var names = {};
      Object.keys(st.db.series).forEach(function (k) { Object.keys(st.db.series[k].labels).forEach(function (l) { names[l] = 1; }); });
      return apiOk(Object.keys(names).sort());
    }
    var lv = /^\/api\/v1\/label\/([^/]+)\/values$/.exec(path);
    if (lv) {
      var vals = {};
      Object.keys(st.db.series).forEach(function (k) { var v = st.db.series[k].labels[lv[1]]; if (v !== undefined) vals[v] = 1; });
      return apiOk(Object.keys(vals).sort());
    }
    if (path === '/api/v1/series') {
      var ms = [].concat(q['match[]'] || []);
      if (!ms.length) return apiErr(400, 'bad_data', 'no match[] parameter provided');
      try {
        var out = [];
        ms.forEach(function (m) { var sel = parsePromQL(m); if (sel.t !== 'sel') throw new PromError('1:1: parse error: expected vector selector'); new Evaluator(st.db).series(sel).forEach(function (s) { out.push(s.labels); }); });
        return apiOk(out);
      } catch (e3) { return apiErr(400, 'bad_data', 'invalid parameter "match[]": ' + e3.message); }
    }
    if (path === '/api/v1/status/buildinfo') return apiOk({ version: version, revision: P.digest('prom' + version, 40), branch: 'HEAD', buildUser: 'root@kubelab', buildDate: '20251104-12:00:00', goVersion: 'go1.25.4' });
    if (path === '/api/v1/status/runtimeinfo') return apiOk({ startTime: U().isoTimeNano(st.startedAt), CWD: '/prometheus', reloadConfigSuccess: true, lastConfigTime: P.rfc3339(st.startedAt), corruptionCount: 0, goroutineCount: 212, GOMAXPROCS: 4, GOMEMLIMIT: 9223372036854775807, GOGC: '75', GODEBUG: '', storageRetention: '10d' });
    if (path === '/api/v1/status/config') {
      var pcr = promCR(c, rt);
      var jobs = {};
      (st.targets || []).forEach(function (t) { jobs[t.pool] = t; });
      return apiOk({ yaml: 'global:\n  scrape_interval: 30s\n  scrape_timeout: 10s\n  evaluation_interval: 30s\n  external_labels:\n    prometheus: ' + (pcr ? pcr.metadata.namespace + '/' + pcr.metadata.name : 'monitoring/prometheus') + '\n    prometheus_replica: ' + (rt.hostname || 'prometheus-0') + '\nscrape_configs:\n' + Object.keys(jobs).sort().map(function (j) { return '- job_name: ' + j + '\n  honor_labels: ' + jobs[j].honorLabels + '\n  scrape_interval: ' + (jobs[j].interval / 1000) + 's\n  metrics_path: ' + jobs[j].path + '\n  scheme: ' + jobs[j].scheme + '\n  kubernetes_sd_configs:\n  - role: endpoints\n'; }).join('') });
    }
    return P.text(404, '404 page not found\n');
  }
  function alertSeriesOf(st, T) {
    return Object.keys(st.alerts).map(function (k) { var a = st.alerts[k]; return a.state === 'inactive' ? null : { labels: Object.assign({ __name__: 'ALERTS', alertstate: a.state }, a.labels), samples: [[T, 1]] }; }).filter(Boolean);
  }

  var PROM_TAGS = [KPS_DEF.prom, kpsBase(KPS_DEF.prom), 'v3.7.3', 'v3.5.0', 'v2.55.1', 'latest'];
  function distrolessInfo(tags, latest) { return function (tag) { if (tags.indexOf(tag) < 0) return null; return { version: tag === 'latest' ? latest : kpsBase(tag), variant: /-distroless$/.test(tag) ? 'distroless' : '' }; }; }
  P.serverImage('quay.io/prometheus/prometheus', { aliases: ['prom/prometheus', 'docker.io/prom/prometheus'], tags: PROM_TAGS, tagInfo: distrolessInfo(PROM_TAGS, kpsBase(KPS_DEF.prom)), sizeBytes: 132000000, user: { uid: 65534, gid: 65534, name: 'nobody' }, shells: ['sh'], shellFlavor: 'ash', tools: ['promtool', 'wget'], entrypoint: ['/bin/prometheus'], cmd: ['--config.file=/etc/prometheus/prometheus.yml', '--storage.tsdb.path=/prometheus'], ports: [9090], memoryMi: 380 },
    function (argv, rt) {
      if (argv.some(function (a) { return a === '--version'; })) return null;
      var version = String((rt.imageInfo && rt.imageInfo.version) || kpsBase(KPS_DEF.prom).replace(/^v/, '')).replace(/^v/, '');
      return {
        ports: [9090], readyAfterMs: 1200, memoryMi: 380, cpuMilli: 12,
        startLogs: function (rt2) {
          var t = U().isoTimeNano(rt2.now()).replace(/(\.\d{3})\d+Z$/, '$1Z');
          return ['time=' + t + ' level=INFO source=main.go:1495 msg="Starting Prometheus Server" mode=server version="(version=' + version + ', branch=HEAD, revision=' + P.digest('prom' + version, 40) + ')"',
            'time=' + t + ' level=INFO source=main.go:1500 msg="operational information" build_context="(go=go1.25.4, platform=linux/amd64, user=root@kubelab, date=20251104-12:00:00, tags=netgo,builtinassets)" host_details="(Linux 6.12.0 x86_64 ' + (rt2.hostname || 'prometheus-0') + ' (none))" fd_limits="(soft=1048576, hard=1048576)" vm_limits="(soft=unlimited, hard=unlimited)"',
            'time=' + t + ' level=INFO source=web.go:661 msg="Start listening for connections" component=web address=0.0.0.0:9090',
            'time=' + t + ' level=INFO source=main.go:1018 msg="Starting TSDB ..."',
            'time=' + t + ' level=INFO source=tls_config.go:347 msg="Listening on" component=web address=[::]:9090',
            'time=' + t + ' level=INFO source=main.go:1033 msg="TSDB started"',
            'time=' + t + ' level=INFO source=main.go:1419 msg="Loading configuration file" filename=/etc/prometheus/config_out/prometheus.env.yaml',
            'time=' + t + ' level=INFO source=main.go:1458 msg="Completed loading of configuration file" db_storage=1.2µs remote_storage=2.1µs web_handler=500ns query_engine=800ns scrape=310.5µs scrape_sd=1.1ms notify=22.3µs notify_sd=12.8µs rules=4.9ms tracing=4.1µs filename=/etc/prometheus/config_out/prometheus.env.yaml totalDuration=7.8ms',
            'time=' + t + ' level=INFO source=main.go:1216 msg="Server is ready to receive web requests."',
            'time=' + t + ' level=INFO source=manager.go:175 msg="Starting rule manager..." component="rule manager"'];
        },
        onTick: promTick,
        http: promHttp,
      };
    });

  /* =====================================================================
   * Alertmanager, Grafana, exporters, operator images
   * ===================================================================== */

  function amHttp(req, rt) {
    var st = rt.runtimeState;
    st.alerts = st.alerts || {};
    st.silences = st.silences || [];
    var u = P.parseUrl(req.path), path = u.path, now = rt.now();
    if (path === '/-/healthy' || path === '/-/ready') return P.text(200, 'OK');
    if (path === '/-/reload') return P.text(200, '');
    if (path === '/') return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Alertmanager</title></head><body><script src="script.js"></script></body></html>\n' };
    if (path === '/api/v2/alerts' && req.method === 'POST') {
      var list = [];
      try { list = JSON.parse(req.body || '[]'); } catch (e) { return P.json(400, { code: 400, message: 'parsing alerts body' }); }
      list.forEach(function (a) {
        var key = seriesKey(a.labels || {});
        var prev = st.alerts[key];
        st.alerts[key] = { labels: a.labels, annotations: a.annotations || {}, startsAt: prev ? prev.startsAt : a.startsAt, endsAt: a.endsAt, generatorURL: a.generatorURL, updatedAt: P.rfc3339(now), fingerprint: P.digest(key, 16) };
      });
      return P.json(200, '');
    }
    if (path === '/api/v2/alerts' || path === '/api/v2/alerts/groups') {
      var activeOnly = u.query.active !== 'false';
      var alerts = Object.keys(st.alerts).map(function (k) { return st.alerts[k]; }).filter(function (a) { return U().parseTime(a.endsAt) > now; });
      var infoInhibited = alerts.some(function (a) { return a.labels.alertname === 'InfoInhibitor'; });
      var critical = alerts.filter(function (a) { return a.labels.severity === 'critical'; });
      var out = alerts.map(function (a) {
        var inhibitedBy = [];
        if (a.labels.severity === 'info' && infoInhibited) inhibitedBy.push(P.digest('InfoInhibitor', 16));
        critical.forEach(function (cr) { if (/warning|info/.test(a.labels.severity || '') && cr.labels.alertname === a.labels.alertname && cr.labels.namespace === a.labels.namespace) inhibitedBy.push(cr.fingerprint); });
        var silencedBy = st.silences.filter(function (s) { return s.status.state === 'active' && s.matchers.every(function (m) { return m.isRegex ? new RegExp('^(?:' + m.value + ')$').test(a.labels[m.name] || '') : (a.labels[m.name] || '') === m.value; }); }).map(function (s) { return s.id; });
        return { annotations: a.annotations, endsAt: a.endsAt, fingerprint: a.fingerprint, receivers: [{ name: 'null' }], startsAt: a.startsAt, status: { inhibitedBy: inhibitedBy, mutedBy: [], silencedBy: silencedBy, state: inhibitedBy.length || silencedBy.length ? 'suppressed' : 'active' }, updatedAt: a.updatedAt, generatorURL: a.generatorURL, labels: a.labels };
      }).filter(function (a) { return !activeOnly || a.status.state === 'active' || u.query.silenced !== 'false' || true; });
      var filters = [].concat(u.query.filter || []);
      filters.forEach(function (fl) {
        var m = /^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*(=~|!=|!~|=)\s*"?([^"]*)"?\s*$/.exec(fl);
        if (!m) return;
        out = out.filter(function (a) { var v = a.labels[m[1]] || ''; return m[2] === '=' ? v === m[3] : m[2] === '!=' ? v !== m[3] : m[2] === '=~' ? new RegExp('^(?:' + m[3] + ')$').test(v) : !new RegExp('^(?:' + m[3] + ')$').test(v); });
      });
      out.sort(function (a, b) { return a.labels.alertname < b.labels.alertname ? -1 : 1; });
      if (path === '/api/v2/alerts/groups') return P.json(200, out.length ? [{ alerts: out, labels: { namespace: '' }, receiver: { name: 'null' } }] : []);
      return P.json(200, out);
    }
    if (path === '/api/v2/silences' && req.method === 'POST') {
      var s;
      try { s = JSON.parse(req.body || '{}'); } catch (e2) { return P.json(400, { code: 400, message: 'invalid silence' }); }
      var id = U().uid(U().rng('silence' + now + st.silences.length));
      st.silences.push({ id: id, matchers: s.matchers || [], startsAt: s.startsAt || P.rfc3339(now), endsAt: s.endsAt || P.rfc3339(now + 3600000), createdBy: s.createdBy || '', comment: s.comment || '', updatedAt: P.rfc3339(now), status: { state: 'active' } });
      return P.json(200, { silenceID: id });
    }
    if (path === '/api/v2/silences') return P.json(200, st.silences);
    if (path === '/api/v2/status') {
      var version = String((rt.imageInfo && rt.imageInfo.version) || KPS_DEF.am).replace(/^v/, '');
      return P.json(200, { cluster: { name: P.digest('amcluster', 26).toUpperCase(), peers: [{ address: (req.host || '10.244.0.20') + ':9094', name: P.digest('amcluster', 26).toUpperCase() }], status: 'ready' }, config: { original: 'global:\n  resolve_timeout: 5m\nroute:\n  receiver: "null"\n  group_by:\n  - namespace\n  routes:\n  - receiver: "null"\n    matchers:\n    - alertname="Watchdog"\n  group_wait: 30s\n  group_interval: 5m\n  repeat_interval: 12h\nreceivers:\n- name: "null"\ntemplates:\n- /etc/alertmanager/config/*.tmpl\n' }, uptime: P.rfc3339(now - 60000), versionInfo: { branch: 'HEAD', buildDate: '20251104-12:00:00', buildUser: 'root@kubelab', goVersion: 'go1.25.4', revision: P.digest('am' + version, 40), version: version } });
    }
    if (path === '/api/v2/receivers') return P.json(200, [{ name: 'null' }]);
    if (path === '/metrics') return P.text(200, '# HELP alertmanager_alerts How many alerts by state.\n# TYPE alertmanager_alerts gauge\nalertmanager_alerts{state="active"} ' + Object.keys(st.alerts).length + '\nalertmanager_alerts{state="suppressed"} 0\n');
    return P.text(404, '404 page not found\n');
  }
  P.serverImage('quay.io/prometheus/alertmanager', { aliases: ['prom/alertmanager'], tags: [KPS_DEF.am, 'v0.29.0', 'v0.28.1', 'v0.27.0', 'latest'], sizeBytes: 71000000, user: { uid: 65534, gid: 65534, name: 'nobody' }, shells: ['sh'], shellFlavor: 'ash', tools: ['amtool', 'wget'], entrypoint: ['/bin/alertmanager'], ports: [9093, 9094], memoryMi: 26 },
    function (argv, rt) {
      var version = String((rt.imageInfo && rt.imageInfo.version) || KPS_DEF.am).replace(/^v/, '');
      return {
        ports: [9093, 9094], readyAfterMs: 400, memoryMi: 26, cpuMilli: 1, http: amHttp,
        startLogs: function (rt2) {
          var t = U().isoTimeNano(rt2.now()).replace(/(\.\d{3})\d+Z$/, '$1Z');
          return ['time=' + t + ' level=INFO source=main.go:191 msg="Starting Alertmanager" version="(version=' + version + ', branch=HEAD, revision=' + P.digest('am' + version, 40) + ')"',
            'time=' + t + ' level=INFO source=main.go:192 msg="Build context" build_context="(go=go1.25.4, platform=linux/amd64, user=root@kubelab, date=20251104-12:00:00, tags=netgo)"',
            'time=' + t + ' level=INFO source=coordinator.go:112 msg="Loading configuration file" component=configuration file=/etc/alertmanager/config_out/alertmanager.env.yaml',
            'time=' + t + ' level=INFO source=coordinator.go:125 msg="Completed loading of configuration file" component=configuration file=/etc/alertmanager/config_out/alertmanager.env.yaml',
            'time=' + t + ' level=INFO source=tls_config.go:347 msg="Listening on" address=[::]:9093'];
        },
      };
    });

  function grafanaHttp(req, rt) {
    var u = P.parseUrl(req.path), path = u.path;
    var version = String((rt.imageInfo && rt.imageInfo.version) || kpsBase(KPS_DEF.grafana));
    var commit = P.digest('grafana' + version, 40);
    var user = rt.env.GF_SECURITY_ADMIN_USER || 'admin', pass = rt.env.GF_SECURITY_ADMIN_PASSWORD || 'admin';
    if (path === '/api/health' || path === '/healthz') return path === '/healthz' ? P.text(200, 'Ok') : P.json(200, { commit: commit, database: 'ok', version: version }, 2);
    if (path === '/') return { status: 302, headers: { Location: '/login', 'Content-Type': 'text/html; charset=utf-8' }, body: '<a href="/login">Found</a>.\n\n' };
    if (path === '/login' && req.method === 'POST') {
      var body = {};
      try { body = JSON.parse(req.body || '{}'); } catch (e) { body = P.formBody(req.body); }
      if (body.user === user && body.password === pass) return P.json(200, { message: 'Logged in', redirectUrl: '/' }, 0, { 'Set-Cookie': 'grafana_session=' + P.digest('session' + pass, 32) + '; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax' });
      return P.json(401, { message: 'Invalid username or password', messageId: 'password-auth.failed', statusCode: 401, traceID: '' });
    }
    if (path === '/login') return { status: 200, headers: { 'Content-Type': 'text/html; charset=UTF-8' }, body: '<!DOCTYPE html>\n<html lang="en-US">\n  <head>\n    <meta charset="utf-8" />\n    <title>Grafana</title>\n    <base href="/" />\n  </head>\n  <body class="theme-dark app-grafana">\n    <div id="reactRoot"></div>\n  </body>\n</html>\n' };
    if (path === '/metrics') return P.text(200, '# HELP grafana_build_info A metric with a constant \'1\' value labeled by version, revision, branch, and goversion from which Grafana was built\n# TYPE grafana_build_info gauge\ngrafana_build_info{branch="HEAD",edition="oss",goversion="go1.25.4",revision="' + commit.slice(0, 10) + '",version="' + version + '"} 1\n');
    if (path.indexOf('/api/') === 0) {
      var auth = P.basicAuth(req);
      var cookie = /grafana_session=/.test(P.header(req, 'Cookie') || '');
      if (!cookie && (!auth || auth.user !== user || auth.password !== pass)) return P.json(401, { extra: null, message: auth ? 'Invalid username or password' : 'Unauthorized', messageId: auth ? 'password-auth.failed' : 'auth.unauthorized', statusCode: 401, traceID: '' });
      var c = P.clusterOfRt(rt);
      if (path === '/api/datasources') {
        var ns = rt.source && rt.source.namespace;
        var cm = c ? P.all(c, 'ConfigMap', ns).filter(function (m) { return (m.metadata.labels || {}).grafana_datasource === '1'; })[0] : null;
        var urlP = cm && /url: (http:\/\/[^\n]*-prometheus[^\n]*)/.exec(cm.data['datasource.yaml'] || '');
        var urlA = cm && /url: (http:\/\/[^\n]*-alertmanager[^\n]*)/.exec(cm.data['datasource.yaml'] || '');
        return P.json(200, [{ id: 1, uid: 'prometheus', orgId: 1, name: 'Prometheus', type: 'prometheus', typeName: 'Prometheus', typeLogoUrl: 'public/plugins/prometheus/img/prometheus_logo.svg', access: 'proxy', url: urlP ? urlP[1] : '', user: '', database: '', basicAuth: false, isDefault: true, jsonData: { httpMethod: 'POST', timeInterval: '30s' }, readOnly: true },
          { id: 2, uid: 'alertmanager', orgId: 1, name: 'Alertmanager', type: 'alertmanager', typeName: 'Alertmanager', typeLogoUrl: 'public/plugins/alertmanager/img/logo.svg', access: 'proxy', url: urlA ? urlA[1] : '', user: '', database: '', basicAuth: false, isDefault: false, jsonData: { handleGrafanaManagedAlerts: false, implementation: 'prometheus' }, readOnly: true }]);
      }
      if (path === '/api/search') {
        var dash = c ? P.all(c, 'ConfigMap', null).filter(function (m) { return (m.metadata.labels || {}).grafana_dashboard === '1'; }) : [];
        var items = [];
        dash.forEach(function (m) { Object.keys(m.data || {}).forEach(function (k) { try { var d = JSON.parse(m.data[k]); items.push({ id: items.length + 1, uid: d.uid, title: d.title, uri: 'db/' + d.uid, url: '/d/' + d.uid + '/' + String(d.title).toLowerCase().replace(/[^a-z0-9]+/g, '-'), slug: '', type: 'dash-db', tags: d.tags || [], isStarred: false, sortMeta: 0 }); } catch (e) { /* not a dashboard */ } }); });
        var qq = String(u.query.query || '').toLowerCase();
        return P.json(200, items.filter(function (i) { return !qq || i.title.toLowerCase().indexOf(qq) >= 0; }).sort(function (a, b) { return a.title < b.title ? -1 : 1; }));
      }
      if (path === '/api/user') return P.json(200, { id: 1, uid: P.digest('admin', 14), email: 'admin@localhost', name: '', login: user, theme: '', orgId: 1, isGrafanaAdmin: true, isDisabled: false, isExternal: false, authLabels: [], updatedAt: '2026-11-23T09:30:00Z', createdAt: '2026-11-23T09:30:00Z', avatarUrl: '/avatar/46d229b033af06a191ff2267bca9ae56', isProvisioned: false });
      if (path === '/api/org') return P.json(200, { id: 1, name: 'Main Org.', address: { address1: '', address2: '', city: '', zipCode: '', state: '', country: '' } });
      if (path === '/api/frontend/settings') return P.json(200, { buildInfo: { version: version, commit: commit, edition: 'Open Source' } });
      return P.json(404, { message: 'Not found' });
    }
    return P.text(404, 'Not found');
  }
  var GRAFANA_TAGS = [KPS_DEF.grafana, kpsBase(KPS_DEF.grafana), '12.2.1', '12.1.0', '11.3.0', 'latest'];
  P.serverImage('docker.io/grafana/grafana', { aliases: ['grafana/grafana'], tags: GRAFANA_TAGS, tagInfo: distrolessInfo(GRAFANA_TAGS, kpsBase(KPS_DEF.grafana)), sizeBytes: 196000000, user: { uid: 472, gid: 0, name: 'grafana' }, shells: ['sh', 'bash'], shellFlavor: 'ash', tools: ['grafana', 'curl'], entrypoint: ['/run.sh'], ports: [3000], memoryMi: 80 },
    function (argv, rt) {
      var version = String((rt.imageInfo && rt.imageInfo.version) || kpsBase(KPS_DEF.grafana));
      return {
        ports: [3000, 9094, 6060], readyAfterMs: 1500, memoryMi: 80, cpuMilli: 2, http: grafanaHttp,
        startLogs: function (rt2) {
          var t = U().isoTimeNano(rt2.now()).replace(/(\.\d{3})\d+Z$/, '.$1').replace(/\.\./, '.');
          var ts = U().isoTime(rt2.now()).replace(/Z$/, '');
          return ['logger=settings t=' + ts + '.106' + 'Z level=info msg="Starting Grafana" version=' + version + ' commit=' + P.digest('grafana' + version, 40) + ' branch=HEAD compiled=' + ts + 'Z',
            'logger=settings t=' + ts + '.107Z level=info msg="Config loaded from" file=/usr/share/grafana/conf/defaults.ini',
            'logger=settings t=' + ts + '.107Z level=info msg="Config loaded from" file=/etc/grafana/grafana.ini',
            'logger=sqlstore t=' + ts + '.110Z level=info msg="Connecting to DB" dbtype=sqlite3',
            'logger=migrator t=' + ts + '.112Z level=info msg="Starting DB migrations"',
            'logger=provisioning.datasources t=' + ts + '.640Z level=info msg="inserting datasource from configuration" name=Prometheus uid=prometheus',
            'logger=http.server t=' + ts + '.903Z level=info msg="HTTP Server Listen" address=[::]:3000 protocol=http subUrl= socket=',
            'logger=grafanaStorageLogger t=' + ts + '.910Z level=info msg="Storage starting"'];
        },
      };
    });

  function simpleTextServer(ports, ready, http, logs, mem) {
    return function () { return { ports: ports, readyAfterMs: ready || 200, memoryMi: mem || 20, cpuMilli: 1, http: http, startLogs: logs || [] }; };
  }
  P.serverImage('registry.k8s.io/kube-state-metrics/kube-state-metrics', { tags: [KPS_DEF.ksm, 'v2.17.0', 'v2.16.0', 'v2.13.0'], sizeBytes: 45800000, user: { uid: 65534, gid: 65534, name: 'nobody' }, entrypoint: ['./kube-state-metrics', '--port=8080', '--telemetry-port=8081'], ports: [8080, 8081], memoryMi: 24 },
    function (argv, rt) {
      return {
        ports: [8080, 8081], readyAfterMs: 400, memoryMi: 24, cpuMilli: 2,
        startLogs: function (rt2) {
          var t = rt2.now();
          return ['I' + P.klogTime(t) + '       1 wrapper.go:120] "Starting kube-state-metrics"', 'I' + P.klogTime(t + 10) + '       1 server.go:204] "Used resources" resources=["certificatesigningrequests","configmaps","cronjobs","daemonsets","deployments","endpoints","horizontalpodautoscalers","ingresses","jobs","leases","limitranges","mutatingwebhookconfigurations","namespaces","networkpolicies","nodes","persistentvolumeclaims","persistentvolumes","poddisruptionbudgets","pods","replicasets","replicationcontrollers","resourcequotas","secrets","services","statefulsets","storageclasses","validatingwebhookconfigurations","volumeattachments"]',
            'I' + P.klogTime(t + 20) + '       1 types.go:227] "Using all namespaces"', 'I' + P.klogTime(t + 30) + '       1 server.go:363] "Started metrics server" metricsServerAddress="[::]:8080"', 'I' + P.klogTime(t + 31) + '       1 server.go:352] "Started kube-state-metrics self metrics server" telemetryAddress="[::]:8081"'];
        },
        http: function (req, rt2) {
          var path = P.parseUrl(req.path).path;
          if (/^\/(livez|readyz|healthz)$/.test(path)) return P.text(200, 'OK');
          if (path === '/metrics' && req.port !== 8081) { var c = P.clusterOfRt(rt2); return { status: 200, headers: { 'Content-Type': 'text/plain; version=0.0.4' }, body: c ? kubeStateMetrics(c) : '' }; }
          if (path === '/metrics') return P.text(200, '# HELP kube_state_metrics_build_info A metric with a constant \'1\' value labeled by version, revision, branch, goversion from which kube_state_metrics was built, and the goos and goarch for the build.\n# TYPE kube_state_metrics_build_info gauge\nkube_state_metrics_build_info{branch="",goarch="amd64",goos="linux",goversion="go1.25.4",revision="unknown",tags="unknown",version="' + String(rt2.imageInfo.version) + '"} 1\n');
          return { status: 200, headers: { 'Content-Type': 'text/html' }, body: '<html>\n             <head><title>Kube Metrics Server</title></head>\n             <body>\n             <h1>Kube Metrics</h1>\n\t\t\t <ul>\n             <li><a href=\'/metrics\'>metrics</a></li>\n             <li><a href=\'/healthz\'>healthz</a></li>\n\t\t\t </ul>\n             </body>\n             </html>' };
        },
      };
    });
  P.serverImage('quay.io/prometheus/node-exporter', { aliases: ['prom/node-exporter'], tags: [KPS_DEF.nodeExp, 'v1.10.2', 'v1.9.1', 'v1.8.2', 'latest'], sizeBytes: 24400000, user: { uid: 65534, gid: 65534, name: 'nobody' }, entrypoint: ['/bin/node_exporter'], ports: [9100], memoryMi: 14 },
    function (argv, rt) {
      return {
        ports: [9100], readyAfterMs: 200, memoryMi: 14, cpuMilli: 1,
        startLogs: function (rt2) {
          var t = U().isoTimeNano(rt2.now()).replace(/(\.\d{3})\d+Z$/, '$1Z');
          return ['time=' + t + ' level=INFO source=node_exporter.go:216 msg="Starting node_exporter" version="(version=' + String(rt2.imageInfo.version).replace(/^v/, '') + ', branch=HEAD, revision=' + P.digest('ne', 40) + ')"', 'time=' + t + ' level=INFO source=node_exporter.go:135 msg="Enabled collectors"', 'time=' + t + ' level=INFO source=tls_config.go:347 msg="Listening on" address=[::]:9100'];
        },
        http: function (req, rt2) {
          var path = P.parseUrl(req.path).path;
          var c = P.clusterOfRt(rt2);
          if (path === '/metrics' && c) {
            var pod = rt2.source && rt2.source.pod ? P.find(c, 'Pod', rt2.source.namespace, rt2.source.pod) : null;
            return { status: 200, headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }, body: nodeExporterMetrics(c, pod ? pod.spec.nodeName : 'minikube') };
          }
          return { status: 200, headers: { 'Content-Type': 'text/html; charset=UTF-8' }, body: '<!DOCTYPE html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8">\n    <title>Node Exporter</title>\n  </head>\n  <body>\n    <h1>Node Exporter</h1>\n    <p>Prometheus Node Exporter</p>\n    <ul><li><a href="/metrics">Metrics</a></li></ul>\n  </body>\n</html>\n' };
        },
      };
    });
  P.serverImage('quay.io/prometheus-operator/prometheus-operator', { tags: [KPS_DEF.app, 'v0.86.2', 'v0.84.1', 'v0.78.1'], sizeBytes: 38900000, user: { uid: 65534, gid: 65534, name: 'nobody' }, entrypoint: ['/bin/operator'], ports: [8080, 10250], memoryMi: 30 },
    function (argv) {
      return {
        ports: [10250, 8080], readyAfterMs: 500, memoryMi: 30, cpuMilli: 3,
        startLogs: function (rt2) {
          var t = U().isoTimeNano(rt2.now()).replace(/(\.\d{3})\d+Z$/, '$1Z');
          var v = String(rt2.imageInfo.version).replace(/^v/, '');
          return ['time=' + t + ' level=info msg="Starting Prometheus Operator" version="(version=' + v + ', branch=, revision=' + P.digest('op' + v, 8) + ')"', 'time=' + t + ' level=info msg="operator running as" uid=65534', 'time=' + t + ' level=info msg="Kubernetes API capabilities" endpointslices=true', 'time=' + t + ' level=info msg="TLS enabled" address=[::]:10250', 'time=' + t + ' level=info msg="starting prometheus controller"', 'time=' + t + ' level=info msg="starting alertmanager controller"', 'time=' + t + ' level=info msg="sync prometheus" key=monitoring/prometheus'];
        },
        http: function (req) { var path = P.parseUrl(req.path).path; return path === '/healthz' ? P.text(200, 'OK') : /metrics/.test(path) ? P.text(200, '# HELP prometheus_operator_build_info Prometheus operator build information\nprometheus_operator_build_info 1\n') : P.text(404, '404 page not found\n'); },
      };
    });
  P.serverImage('quay.io/prometheus-operator/prometheus-config-reloader', { tags: [KPS_DEF.app, 'v0.86.2', 'v0.84.1', 'v0.78.1'], sizeBytes: 14200000, user: { uid: 65534, gid: 65534, name: 'nobody' }, entrypoint: ['/bin/prometheus-config-reloader'], ports: [8080], memoryMi: 8 },
    function (argv) {
      var watchOnce = argv.indexOf('--watch-interval=0') >= 0;
      if (watchOnce) return null;
      var listen = (argv.filter(function (a) { return /^--listen-address=/.test(a); })[0] || ':8080').replace(/^.*:/, '');
      return {
        ports: [parseInt(listen, 10) || 8080], readyAfterMs: 100, memoryMi: 8, cpuMilli: 0,
        startLogs: function (rt2) { var t = U().isoTimeNano(rt2.now()).replace(/(\.\d{3})\d+Z$/, '$1Z'); return ['level=info ts=' + t + ' caller=main.go:153 msg="Starting prometheus-config-reloader" version="(version=0.86.2, branch=, revision=)"', 'level=info ts=' + t + ' caller=reloader.go:260 msg="reloading via HTTP"', 'level=info ts=' + t + ' caller=main.go:219 msg="Starting web server for metrics" listen=:' + listen]; },
        http: function (req) { return /metrics/.test(req.path) ? P.text(200, '# HELP reloader_reloads_total Total number of reload requests.\nreloader_reloads_total 1\n') : P.text(200, 'OK'); },
      };
    });
  (function reloaderInitProgram() {
    var def = KS.images.get('quay.io/prometheus-operator/prometheus-config-reloader');
    var orig = def.program;
    def.program = function (argv, rt) {
      if (argv.indexOf('--watch-interval=0') >= 0) return KS.images.exitProgram(0, ['level=info ts=' + U().isoTimeNano(rt.now()).replace(/(\.\d{3})\d+Z$/, '$1Z') + ' caller=main.go:153 msg="Starting prometheus-config-reloader" version="(version=0.86.2, branch=, revision=)"'], 400);
      return orig(argv, rt);
    };
  })();
  P.serverImage('quay.io/kiwigrid/k8s-sidecar', { tags: [KPS_DEF.sidecar, '1.30.7', '1.30.3', '1.28.0'], sizeBytes: 31600000, user: { uid: 65534, gid: 65534, name: 'nobody' }, entrypoint: ['python', '-u', '/app/sidecar.py'], ports: [], memoryMi: 40 },
    function () {
      return { ports: [], readyAfterMs: 50, memoryMi: 40, cpuMilli: 1, http: function () { return { reset: true }; },
        startLogs: function (rt2) { var t = U().isoTime(rt2.now()); return ['{"time": "' + t + '", "msg": "Starting collector", "level": "INFO"}', '{"time": "' + t + '", "msg": "No folder annotation was provided, defaulting to k8s-sidecar-target-directory", "level": "WARNING"}', '{"time": "' + t + '", "msg": "Loading incluster config ...", "level": "INFO"}', '{"time": "' + t + '", "msg": "Config for cluster api at \'https://10.96.0.1:443\' loaded.", "level": "INFO"}', '{"time": "' + t + '", "msg": "Unique filenames will not be enforced.", "level": "INFO"}', '{"time": "' + t + '", "msg": "5xx response content will not be enabled.", "level": "INFO"}']; } };
    });

  KS.observability = { discover: discover, kubeStateMetrics: kubeStateMetrics, nodeExporterMetrics: nodeExporterMetrics, kpsRender: kpsRender, promCrds: promCrds };
})();
