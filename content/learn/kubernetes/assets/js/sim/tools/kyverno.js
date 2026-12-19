/* tools/kyverno.js: owner tools (security). The kyverno/kyverno Helm chart (controllers, CRDs; chart 3.10.0 =
 * Kyverno v1.20.0 is the default, older charts stay installable), two admission engines active while the
 * admission controller is ready, background PolicyReports, and the kyverno CLI (apply, test, version).
 *
 *  - The legacy engine (kyverno.io ClusterPolicy / Policy: validate patterns, deny, podSecurity, mutate
 *    patchStrategicMerge/JSON6902, verifyImages, generate, PolicyException). It only runs while the installed
 *    Kyverno is older than 1.20; from 1.20 these kinds are stored but not enforced (Ready=False, Unsupported).
 *  - The CEL engine (policies.kyverno.io: ValidatingPolicy, NamespacedValidatingPolicy, MutatingPolicy,
 *    ImageValidatingPolicy, PolicyException), which uses KubeSim.cel and works on every chart. GeneratingPolicy
 *    and DeletingPolicy are registered (CRDs, Ready status) but do not act. */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var U = KS.util;
  var T = KS.sectools;
  var APP_VERSION = (KS.versions && KS.versions.kyverno) || 'v1.20.0';
  var CHART_VERSION = (KS.versions && KS.versions.kyvernoChart) || '3.10.0';
  // Chart version -> Kyverno app version (chart index of https://kyverno.github.io/kyverno/). Newest first.
  var CHART_APPS = { [CHART_VERSION]: APP_VERSION, '3.9.2': 'v1.19.2', '3.6.1': 'v1.16.1', '3.6.0': 'v1.16.0', '3.5.2': 'v1.15.2' };
  var LEGACY_MIGRATION_URL = 'https://kyverno.io/docs/guides/migration-to-cel/';
  var BUILD_DATE = '2026-11-12T10:17:36Z';
  function appMinor(app) { var m = /^v?(\d+)\.(\d+)/.exec(String(app || '')); return m ? parseInt(m[1], 10) * 100 + parseInt(m[2], 10) : 0; }
  function legacyEnforcedIn(app) { return appMinor(app) < 120; }
  var REG = 'reg.kyverno.io/kyverno/';

  /* =====================================================================
   * CRDs, chart, images
   * ===================================================================== */

  function crd(group, kind, plural, shortNames, scope, versions, columns, categories, status, chartVersion, extra) {
    return {
      apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition',
      metadata: { name: plural + '.' + group, labels: { 'app.kubernetes.io/component': 'crds', 'app.kubernetes.io/instance': 'kyverno', 'app.kubernetes.io/part-of': 'kyverno', 'app.kubernetes.io/version': chartVersion || CHART_VERSION },
        annotations: { 'controller-gen.kubebuilder.io/version': 'v0.17.3' } },
      spec: {
        group: group, scope: scope,
        names: { kind: kind, listKind: kind + 'List', plural: plural, singular: kind.toLowerCase(), shortNames: shortNames, categories: categories || [] },
        versions: versions.map(function (v, i) {
          return Object.assign({ name: v, served: true, storage: i === 0, additionalPrinterColumns: columns,
            schema: { openAPIV3Schema: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true } }, subresources: status ? { status: {} } : {} }, extra || {});
        }),
      },
    };
  }

  var AGE = { name: 'AGE', type: 'date', jsonPath: '.metadata.creationTimestamp' };
  var POLICY_COLS = [
    { name: 'ADMISSION', type: 'boolean', jsonPath: '.spec.admission' },
    { name: 'BACKGROUND', type: 'boolean', jsonPath: '.spec.background' },
    { name: 'READY', type: 'string', jsonPath: '.status.conditions[?(@.type == "Ready")].status' },
    AGE,
    { name: 'FAILURE POLICY', type: 'string', jsonPath: '.spec.failurePolicy', priority: 1 },
    { name: 'VALIDATE', type: 'integer', jsonPath: '.status.rulecount.validate', priority: 1 },
    { name: 'MUTATE', type: 'integer', jsonPath: '.status.rulecount.mutate', priority: 1 },
    { name: 'GENERATE', type: 'integer', jsonPath: '.status.rulecount.generate', priority: 1 },
    { name: 'VERIFY IMAGES', type: 'integer', jsonPath: '.status.rulecount.verifyimages', priority: 1 },
    { name: 'MESSAGE', type: 'string', jsonPath: '.status.conditions[?(@.type == "Ready")].message' },
  ];
  var REPORT_COLS = [
    { name: 'Kind', type: 'string', jsonPath: '.scope.kind' }, { name: 'Name', type: 'string', jsonPath: '.scope.name' },
    { name: 'Pass', type: 'integer', jsonPath: '.summary.pass' }, { name: 'Fail', type: 'integer', jsonPath: '.summary.fail' },
    { name: 'Warn', type: 'integer', jsonPath: '.summary.warn' }, { name: 'Error', type: 'integer', jsonPath: '.summary.error' },
    { name: 'Skip', type: 'integer', jsonPath: '.summary.skip' }, { name: 'Age', type: 'date', jsonPath: '.metadata.creationTimestamp' },
  ];

  var LEGACY_DEPRECATION = 'kyverno.io/v1 ClusterPolicy is deprecated and will be removed in a future release; migrate to ValidatingPolicy, MutatingPolicy, GeneratingPolicy or ImageValidatingPolicy (policies.kyverno.io)';

  // policies.kyverno.io served versions: v1 arrived in Kyverno 1.17 (approximate; earlier releases serve v1beta1/v1alpha1 only).
  function kyvernoCRDs(chartVersion, app) {
    var cv = chartVersion || CHART_VERSION, min = appMinor(app || APP_VERSION);
    var vers = min >= 117 ? ['v1', 'v1beta1', 'v1alpha1'] : ['v1beta1', 'v1alpha1'];
    // READY comes from .status.conditionStatus.ready and AGE is listed first (research: kyverno 1.20 CRDs).
    var vpCols = [AGE, { name: 'READY', type: 'string', jsonPath: '.status.conditionStatus.ready' }];
    var legacyExtra = min >= 120 ? { deprecated: true, deprecationWarning: LEGACY_DEPRECATION } : {};
    function legacy(kind, plural, shorts, scope, v, cols, status) { return crd('kyverno.io', kind, plural, shorts, scope, v, cols, ['kyverno'], status, cv, legacyExtra); }
    function cel(kind, plural, shorts, scope, cols) { return crd('policies.kyverno.io', kind, plural, shorts, scope, vers, cols, ['kyverno'], true, cv); }
    return [
      legacy('ClusterPolicy', 'clusterpolicies', ['cpol'], 'Cluster', ['v1', 'v2beta1'], POLICY_COLS, true),
      legacy('Policy', 'policies', ['pol'], 'Namespaced', ['v1', 'v2beta1'], POLICY_COLS, true),
      legacy('PolicyException', 'policyexceptions', ['polex'], 'Namespaced', ['v2', 'v2beta1'], [AGE], false),
      legacy('CleanupPolicy', 'cleanuppolicies', ['cleanpol'], 'Namespaced', ['v2', 'v2beta1'], [{ name: 'SCHEDULE', type: 'string', jsonPath: '.spec.schedule' }, AGE], true),
      legacy('ClusterCleanupPolicy', 'clustercleanuppolicies', ['ccleanpol'], 'Cluster', ['v2', 'v2beta1'], [{ name: 'SCHEDULE', type: 'string', jsonPath: '.spec.schedule' }, AGE], true),
      crd('kyverno.io', 'UpdateRequest', 'updaterequests', ['ur'], 'Namespaced', ['v2', 'v1beta1'], [
        { name: 'POLICY', type: 'string', jsonPath: '.spec.policy' }, { name: 'RULETYPE', type: 'string', jsonPath: '.spec.requestType' },
        { name: 'RESOURCEKIND', type: 'string', jsonPath: '.spec.resource.kind' }, { name: 'RESOURCENAME', type: 'string', jsonPath: '.spec.resource.name' },
        { name: 'RESOURCENAMESPACE', type: 'string', jsonPath: '.spec.resource.namespace' }, { name: 'STATUS', type: 'string', jsonPath: '.status.state' }, AGE], ['kyverno'], true, cv),
      crd('kyverno.io', 'GlobalContextEntry', 'globalcontextentries', ['gctxentry'], 'Cluster', ['v2alpha1'], [AGE], ['kyverno'], true, cv),
      cel('ValidatingPolicy', 'validatingpolicies', ['vpol'], 'Cluster', vpCols),
      cel('NamespacedValidatingPolicy', 'namespacedvalidatingpolicies', ['nvpol'], 'Namespaced', vpCols),
      cel('MutatingPolicy', 'mutatingpolicies', ['mpol'], 'Cluster', vpCols),
      cel('ImageValidatingPolicy', 'imagevalidatingpolicies', ['ivpol'], 'Cluster', vpCols),
      cel('GeneratingPolicy', 'generatingpolicies', ['gpol'], 'Cluster', [AGE]),
      cel('DeletingPolicy', 'deletingpolicies', ['dpol'], 'Cluster', vpCols),
      crd('policies.kyverno.io', 'PolicyException', 'policyexceptions', [], 'Namespaced', vers, [], ['kyverno'], false, cv),
      crd('wgpolicyk8s.io', 'PolicyReport', 'policyreports', ['polr'], 'Namespaced', ['v1alpha2'], REPORT_COLS, [], false, cv),
      crd('wgpolicyk8s.io', 'ClusterPolicyReport', 'clusterpolicyreports', ['cpolr'], 'Cluster', ['v1alpha2'], REPORT_COLS, [], false, cv),
      crd('reports.kyverno.io', 'EphemeralReport', 'ephemeralreports', ['ephrep', 'erep'], 'Namespaced', ['v1'], [
        { name: 'SOURCE', type: 'string', jsonPath: '.metadata.labels["audit.kyverno.io/source"]' }, AGE].concat(REPORT_COLS.slice(2, 7)), [], false, cv),
      crd('reports.kyverno.io', 'ClusterEphemeralReport', 'clusterephemeralreports', ['cephrep', 'cerep'], 'Cluster', ['v1'], [AGE].concat(REPORT_COLS.slice(2, 7)), [], false, cv),
    ];
  }

  var COMPONENTS = [
    { name: 'admission-controller', image: 'kyverno', ports: [{ name: 'https', containerPort: 9443 }, { name: 'metrics-port', containerPort: 8000 }], https: true },
    { name: 'background-controller', image: 'background-controller', ports: [{ name: 'metrics', containerPort: 8000 }] },
    { name: 'cleanup-controller', image: 'cleanup-controller', ports: [{ name: 'https', containerPort: 9443 }, { name: 'metrics', containerPort: 8000 }], https: true },
    { name: 'reports-controller', image: 'reports-controller', ports: [{ name: 'metrics', containerPort: 8000 }] },
  ];

  function chartLabels(release, component) {
    var cv = release.chartVersion || CHART_VERSION;
    return { 'app.kubernetes.io/component': component, 'app.kubernetes.io/instance': release.name, 'app.kubernetes.io/managed-by': 'Helm',
      'app.kubernetes.io/part-of': 'kyverno', 'app.kubernetes.io/version': cv, 'helm.sh/chart': 'kyverno-' + cv };
  }

  // Legacy kyverno.io objects that Kyverno 1.20 no longer executes (they block a helm upgrade to 1.20 until acknowledged).
  var LEGACY_KEYS = ['clusterpolicies.kyverno.io', 'policies.kyverno.io', 'cleanuppolicies.kyverno.io', 'clustercleanuppolicies.kyverno.io', 'policyexceptions.kyverno.io'];
  function legacyResources(cluster) {
    var out = [];
    if (!cluster || !cluster.all) return out;
    LEGACY_KEYS.forEach(function (key) {
      cluster.all(key, null).forEach(function (o) { out.push(o.kind + '/' + (o.metadata.namespace ? o.metadata.namespace + '/' : '') + o.metadata.name); });
    });
    return out;
  }

  function renderChart(values, release, cluster) {
    values = values || {};
    var ns = release.namespace, out = [];
    var app = release.appVersion || APP_VERSION, cv = release.chartVersion || CHART_VERSION;
    var feat = (values.features || {}).policyExceptions || {};
    // The legacy-policy gate exists from 1.20. The real error text is unverified: this wording is approximate.
    if (appMinor(app) >= 120 && !((values.upgrade || {}).acknowledgeLegacyPoliciesNotEnforced === true) && ((values.upgrade || {}).legacyPolicyCheck || {}).enabled !== false) {
      var found = legacyResources(cluster);
      if (found.length) {
        throw new Error('execution error at (kyverno/templates/hooks/legacy-policy-check.yaml:1:4): Kyverno ' + app + ' no longer executes legacy kyverno.io policies. ' +
          'Found ' + found.length + ' legacy resource(s): ' + found.join(', ') + '. Migrate them to policies.kyverno.io (' + LEGACY_MIGRATION_URL + '). ' +
          'To upgrade anyway, set upgrade.acknowledgeLegacyPoliciesNotEnforced=true (they are kept, but not enforced). See https://kyverno.io/docs/installation/upgrading/');
      }
    }
    // Also approximate: the chart refuses to render with exceptions enabled and no namespace.
    if (feat.enabled === true && !feat.namespace) {
      throw new Error('execution error at (kyverno/templates/admission-controller/deployment.yaml:1:4): features.policyExceptions.namespace is required when features.policyExceptions.enabled is true (use "*" to allow every namespace)');
    }
    // The CRDs are chart templates, so a helm upgrade updates them.
    kyvernoCRDs(cv, app).forEach(function (o) { out.push(o); });
    var cfgLabels = chartLabels(release, 'config');
    out.push({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'kyverno', namespace: ns, labels: cfgLabels },
      data: { defaultRegistry: 'docker.io', enableDefaultRegistryMutation: 'true', excludeGroups: 'system:nodes', generateSuccessEvents: 'false',
        resourceFilters: '[*/*,' + ns + ',*] [Event,*,*] [*/*,kube-system,*] [*/*,kube-public,*] [*/*,kube-node-lease,*] [Node,*,*] [Node/*,*,*] [APIService,*,*] [APIService/*,*,*] [TokenReview,*,*] [SubjectAccessReview,*,*] [SelfSubjectAccessReview,*,*] [Binding,*,*] [Pod/binding,*,*] [ReplicaSet,*,*] [ReplicaSet/*,*,*] [EphemeralReport,*,*] [ClusterEphemeralReport,*,*] [ClusterRole,*,kyverno:*] [ClusterRoleBinding,*,kyverno:*] [ServiceAccount,' + ns + ',kyverno-*] [ConfigMap,' + ns + ',kyverno] [ConfigMap,' + ns + ',kyverno-metrics] [Deployment,' + ns + ',kyverno-*] [Job,' + ns + ',kyverno-*] [Pod,' + ns + ',kyverno-*] [Secret,' + ns + ',kyverno-svc.' + ns + '.svc.*] [Service,' + ns + ',kyverno-svc]',
        webhookAnnotations: '{"admissions.enforcer/disabled":"true"}', webhooks: '{"namespaceSelector":{"matchExpressions":[{"key":"kubernetes.io/metadata.name","operator":"NotIn","values":["' + ns + '"]}]}}' } });
    out.push({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'kyverno-metrics', namespace: ns, labels: cfgLabels }, data: { namespaces: '{"exclude":[],"include":[]}', metricsExposure: '{}' } });
    COMPONENTS.forEach(function (c) {
      var key = c.name.replace(/-(\w)/g, function (a, b) { return b.toUpperCase(); });
      var cv2 = values[key] || {};
      if (c.name !== 'admission-controller' && cv2.enabled === false) return;
      var labels = chartLabels(release, c.name);
      var sel = { 'app.kubernetes.io/component': c.name, 'app.kubernetes.io/instance': release.name, 'app.kubernetes.io/part-of': 'kyverno' };
      var sa = 'kyverno-' + c.name;
      out.push({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: sa, namespace: ns, labels: labels } });
      out.push({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'kyverno-' + c.name, labels: labels },
        rules: [{ apiGroups: ['*'], resources: ['*'], verbs: ['get', 'list', 'watch'] }, { apiGroups: ['kyverno.io', 'wgpolicyk8s.io', 'reports.kyverno.io', 'policies.kyverno.io'], resources: ['*'], verbs: ['*'] }] });
      out.push({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: 'kyverno-' + c.name, labels: labels },
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'kyverno-' + c.name }, subjects: [{ kind: 'ServiceAccount', name: sa, namespace: ns }] });
      var args = ['--loggingFormat=text', '--disableMetrics=false', '--otelConfig=prometheus', '--metricsPort=8000'];
      if (c.name === 'admission-controller' && feat.enabled === true) args.push('--enablePolicyException=true', '--exceptionNamespace=' + feat.namespace);
      var container = { name: c.name === 'admission-controller' ? 'kyverno' : 'controller', image: REG + c.image + ':' + app, imagePullPolicy: 'IfNotPresent',
        args: args, ports: c.ports,
        env: [{ name: 'KYVERNO_SERVICEACCOUNT_NAME', value: sa }, { name: 'KYVERNO_DEPLOYMENT', value: 'kyverno-' + c.name }, { name: 'KYVERNO_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } }],
        resources: { limits: { memory: c.name === 'admission-controller' ? '384Mi' : '128Mi' }, requests: { cpu: '100m', memory: c.name === 'admission-controller' ? '128Mi' : '64Mi' } },
        securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, privileged: false, readOnlyRootFilesystem: true, runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } } };
      if (c.https) {
        container.readinessProbe = { httpGet: { path: '/health/readiness', port: 9443, scheme: 'HTTPS' }, initialDelaySeconds: 5, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 6, successThreshold: 1 };
        container.livenessProbe = { httpGet: { path: '/health/liveness', port: 9443, scheme: 'HTTPS' }, initialDelaySeconds: 15, periodSeconds: 30, timeoutSeconds: 5, failureThreshold: 2, successThreshold: 1 };
      }
      var podSpec = { serviceAccountName: sa, containers: [container], dnsPolicy: 'ClusterFirst' };
      if (c.name === 'admission-controller') {
        podSpec.initContainers = [{ name: 'kyverno-pre', image: REG + 'kyvernopre:' + app, imagePullPolicy: 'IfNotPresent', args: ['--loggingFormat=text'],
          resources: { limits: { cpu: '100m', memory: '256Mi' }, requests: { cpu: '10m', memory: '64Mi' } },
          securityContext: container.securityContext }];
      }
      out.push({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'kyverno-' + c.name, namespace: ns, labels: labels },
        spec: { replicas: cv2.replicas === undefined ? 1 : Number(cv2.replicas), revisionHistoryLimit: 10, strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: 1, maxUnavailable: '40%' } },
          selector: { matchLabels: sel }, template: { metadata: { labels: Object.assign({}, labels) }, spec: podSpec } } });
      var metricsName = c.name === 'admission-controller' ? 'kyverno-svc-metrics' : 'kyverno-' + c.name + '-metrics';
      out.push({ apiVersion: 'v1', kind: 'Service', metadata: { name: metricsName, namespace: ns, labels: labels },
        spec: { type: 'ClusterIP', selector: sel, ports: [{ name: 'metrics-port', port: 8000, targetPort: 8000, protocol: 'TCP' }] } });
      if (c.https) {
        out.push({ apiVersion: 'v1', kind: 'Service', metadata: { name: c.name === 'admission-controller' ? 'kyverno-svc' : 'kyverno-cleanup-controller', namespace: ns, labels: labels },
          spec: { type: 'ClusterIP', selector: sel, ports: [{ name: 'https', port: 443, targetPort: 'https', protocol: 'TCP' }] } });
      }
    });
    return out;
  }

  function logLines(component, t, version) {
    var ts = U.isoTime(t), v = version || APP_VERSION;
    var head = [
      ts + '\tINFO\tsetup.maxprocs\tmaxprocs/maxprocs.go:47\tmaxprocs: Leaving GOMAXPROCS=4: CPU quota undefined',
      ts + '\tINFO\tsetup.logging\tinternal/setup.go:21\tsetup logging\t{"strict": false}',
      ts + '\tINFO\tsetup\tinternal/setup.go:35\tkyverno is starting...\t{"version": "' + v + '", "commit": "8f0e6d9b2", "date": "' + BUILD_DATE + '"}',
    ];
    var tail = {
      'admission-controller': ['webhooks.policy.validate\tcertmanager/controller.go:121\tstarting controller', 'webhook-controller\twebhook/controller.go:220\tconfigured webhooks', 'setup\tkyverno/main.go:575\tstarting webhook server\t{"address": ":9443"}'],
      'background-controller': ['background-controller\tbackground/update_request_controller.go:153\tstarting', 'setup\tbackground-controller/main.go:166\tleader election started'],
      'cleanup-controller': ['cleanup-controller\tcleanup/controller.go:121\tstarting', 'setup\tcleanup-controller/main.go:310\tstarting webhook server\t{"address": ":9443"}'],
      'reports-controller': ['report-aggregate-controller\taggregate/controller.go:140\tstarting', 'background-scan-controller\tbackground/controller.go:162\tstarting\t{"workers": 2}'],
    }[component] || [];
    return head.concat(tail.map(function (l) { return ts + '\tINFO\t' + l; }));
  }

  var ALL_APP_VERSIONS = Object.keys(CHART_APPS).map(function (k) { return CHART_APPS[k]; });
  function tagVersion(resolved) { var t = resolved && resolved.tag; return /^v\d+\.\d+\.\d+/.test(String(t || '')) ? t : APP_VERSION; }

  COMPONENTS.forEach(function (c) {
    KS.images.register(REG + c.image, {
      aliases: ['ghcr.io/kyverno/' + c.image], tags: ALL_APP_VERSIONS.concat(['latest']), sizeBytes: c.image === 'kyverno' ? 98400000 : 74200000,
      user: { uid: 65534, gid: 65534, name: 'nobody' }, shells: [], tools: [], entrypoint: ['./' + c.image], behavior: 'server', memoryMi: 60,
      program: function (argv, rt, resolved) {
        return KS.images.makeServer({
          ports: c.ports.map(function (p) { return p.containerPort; }), memoryMi: c.name === 'admission-controller' ? 110 : 45, cpuMilli: 8, readyAfterMs: 1500,
          startLogs: logLines(c.name, rt && rt.now ? rt.now() : T.BASE_TIME, tagVersion(resolved)),
          http: function () { return { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'ok' }; },
        });
      },
    });
  });
  KS.images.register(REG + 'kyvernopre', {
    aliases: ['ghcr.io/kyverno/kyvernopre'], tags: ALL_APP_VERSIONS.concat(['latest']), sizeBytes: 41200000, user: { uid: 65534, gid: 65534, name: 'nobody' },
    shells: [], tools: [], entrypoint: ['./kyvernopre'], behavior: 'exit',
    program: function (argv, rt, resolved) {
      var ts = U.isoTime(rt && rt.now ? rt.now() : T.BASE_TIME);
      return KS.images.exitProgram(0, [ts + '\tINFO\tsetup\tinternal/setup.go:35\tkyverno is starting...\t{"version": "' + tagVersion(resolved) + '"}', ts + '\tINFO\tkyvernopre\tkyverno-init/main.go:142\tcleanup completed'], 800);
    },
  });

  KS.charts.register('kyverno/kyverno', {
    repo: 'kyverno', repoUrl: 'https://kyverno.github.io/kyverno/', name: 'kyverno',
    versions: Object.keys(CHART_APPS), appVersions: CHART_APPS, appVersion: APP_VERSION, description: 'Kubernetes Native Policy Management',
    values: [
      'admissionController:', '  replicas: 1', 'backgroundController:', '  enabled: true', '  replicas: 1', 'cleanupController:', '  enabled: true', '  replicas: 1',
      'reportsController:', '  enabled: true', '  replicas: 1', 'features:', '  policyExceptions:', '    enabled: false', '    namespace: ""', '  admissionReports:', '    enabled: true',
      'upgrade:', '  # 1.20+: the install or upgrade is blocked while legacy kyverno.io policies exist, unless this is true', '  acknowledgeLegacyPoliciesNotEnforced: false',
      '  legacyPolicyCheck:', '    enabled: true', '    ttlSecondsAfterFinished: 300', '    activeDeadlineSeconds: 120', '  fromV2: false',
      'config:', '  webhooks:', '    namespaceSelector:', '      matchExpressions:', '      - key: kubernetes.io/metadata.name', '        operator: NotIn', '        values:', '        - kyverno', '',
    ].join('\n'),
    render: function (values, release, cluster) { return renderChart(values, release, cluster); },
    notes: function (values, release) {
      var cv = release.chartVersion || CHART_VERSION, app = release.appVersion || APP_VERSION;
      return 'Chart version: ' + cv + '\nKyverno version: ' + app + '\n\nThank you for installing kyverno! Your release is named ' + release.name + '.\n\n' +
        'The following components have been installed in your cluster:\n- CRDs\n- Admission controller\n- Reports controller\n- Cleanup controller\n- Background controller\n\n\n' +
        '⚠️  WARNING: Setting the admission controller replica count below 2 means Kyverno is not running in high availability mode.\n\n' +
        '💡 Note: There is a trade-off when deciding which approach to take regarding Namespace exclusions. Please see the documentation at https://kyverno.io/docs/installation/#security-vs-operability to understand the risks.\n';
    },
    waitMs: 8000,
  });

  /* =====================================================================
   * Policy model
   * ===================================================================== */

  var AUTOGEN_KINDS = ['DaemonSet', 'Deployment', 'Job', 'ReplicaSet', 'ReplicationController', 'StatefulSet'];
  var TEMPLATE_PATH = { DaemonSet: ['spec', 'template'], Deployment: ['spec', 'template'], Job: ['spec', 'template'], ReplicaSet: ['spec', 'template'],
    ReplicationController: ['spec', 'template'], StatefulSet: ['spec', 'template'], CronJob: ['spec', 'jobTemplate', 'spec', 'template'] };

  function resourceBlocks(block) {
    if (!block) return [];
    var list = [];
    (block.any || []).concat(block.all || []).forEach(function (f) { if (f && f.resources) list.push(f.resources); });
    if (block.resources) list.push(block.resources);
    return list;
  }

  function ruleKinds(rule) {
    var kinds = [];
    resourceBlocks(rule.match).forEach(function (r) { kinds = kinds.concat(r.kinds || []); });
    return kinds.map(function (k) { return String(k).split('/').pop(); });
  }

  function autogenControllers(policy) {
    var ann = ((policy.metadata || {}).annotations || {})['pod-policies.kyverno.io/autogen-controllers'];
    if (ann === 'none') return [];
    if (ann) return ann.split(',').map(function (s) { return s.trim(); });
    return AUTOGEN_KINDS.concat(['CronJob']);
  }

  // Rules with Kyverno's autogen rules appended: [{ rule, name, via: null | 'template' | 'cronjob', kinds }]
  function expandRules(policy) {
    var out = [], ctrls = autogenControllers(policy);
    ((policy.spec || {}).rules || []).forEach(function (rule) {
      out.push({ rule: rule, name: rule.name, via: null });
      var kinds = ruleKinds(rule);
      var podOnly = kinds.length && kinds.every(function (k) { return k === 'Pod'; }) && !rule.generate;
      if (!podOnly) return;
      var tplKinds = AUTOGEN_KINDS.filter(function (k) { return ctrls.indexOf(k) >= 0; });
      if (tplKinds.length) out.push({ rule: rule, name: 'autogen-' + rule.name, via: 'template', kinds: tplKinds });
      if (ctrls.indexOf('CronJob') >= 0) out.push({ rule: rule, name: 'autogen-cronjob-' + rule.name, via: 'cronjob', kinds: ['CronJob'] });
    });
    return out;
  }

  function ruleType(rule) {
    if (rule.validate) return 'validate';
    if (rule.mutate) return 'mutate';
    if (rule.generate) return 'generate';
    if (rule.verifyImages) return 'verifyImages';
    return null;
  }

  function nsLabels(cluster, ns) {
    if (!cluster || !ns) return {};
    var o = cluster.find('Namespace', null, ns);
    return Object.assign({ 'kubernetes.io/metadata.name': ns }, (o && o.metadata.labels) || {});
  }

  function kindMatches(spec, obj) {
    var parts = String(spec).split('/');
    var kind = parts.pop();
    if (kind !== '*' && kind !== obj.kind) return false;
    if (parts.length) {
      var gv = parts.join('/');
      if (gv !== '*' && gv !== obj.apiVersion && gv !== String(obj.apiVersion).split('/').pop()) return false;
    }
    return true;
  }

  function anyWild(list, value) { return (list || []).some(function (p) { return T.wildcard(p, value || ''); }); }

  function resourceDescMatches(rd, obj, ctx) {
    var md = obj.metadata || {};
    if (rd.kinds && rd.kinds.length && !rd.kinds.some(function (k) { return kindMatches(k, obj); })) return false;
    if (rd.name && !T.wildcard(rd.name, md.name || '')) return false;
    if (rd.names && rd.names.length && !anyWild(rd.names, md.name)) return false;
    if (rd.namespaces && rd.namespaces.length) {
      var ns = obj.kind === 'Namespace' ? md.name : md.namespace;
      if (!ns || !anyWild(rd.namespaces, ns)) return false;
    }
    if (rd.selector && !U.matchLabels(rd.selector, md.labels || {})) return false;
    if (rd.namespaceSelector && !U.matchLabels(rd.namespaceSelector, nsLabels(ctx.cluster, obj.kind === 'Namespace' ? md.name : md.namespace))) return false;
    if (rd.annotations && !Object.keys(rd.annotations).every(function (k) { return T.wildcard(rd.annotations[k], ((md.annotations || {})[k]) || ''); })) return false;
    if (rd.operations && rd.operations.length && ctx.operation && rd.operations.indexOf(ctx.operation) < 0) return false;
    return true;
  }

  function subjectMatches(f, ctx) {
    var user = ctx.user || {};
    if (f.subjects && f.subjects.length) {
      var ok = f.subjects.some(function (s) {
        if (s.kind === 'User') return T.wildcard(s.name, user.name || '');
        if (s.kind === 'Group') return (user.groups || []).some(function (g) { return T.wildcard(s.name, g); });
        if (s.kind === 'ServiceAccount') return user.name === 'system:serviceaccount:' + s.namespace + ':' + s.name;
        return false;
      });
      if (!ok) return false;
    }
    if (f.clusterRoles && f.clusterRoles.length && !(user.groups || []).some(function (g) { return g === 'system:masters'; })) return false;
    return true;
  }

  function filterMatches(f, obj, ctx) {
    if (f.resources && !resourceDescMatches(f.resources, obj, ctx)) return false;
    return subjectMatches(f, ctx);
  }

  function blockMatches(block, obj, ctx) {
    if (!block) return false;
    if (block.any && block.any.length) return block.any.some(function (f) { return filterMatches(f, obj, ctx); });
    if (block.all && block.all.length) return block.all.every(function (f) { return filterMatches(f, obj, ctx); });
    if (block.resources || block.subjects) return filterMatches(block, obj, ctx);
    return false;
  }

  // The object a rule should see: the resource itself, or a Pod view of a controller's template.
  function subjectFor(er, obj) {
    if (!er.via) return { obj: obj, prefix: '' };
    if (er.kinds.indexOf(obj.kind) < 0) return null;
    var path = TEMPLATE_PATH[obj.kind];
    var t = obj;
    path.forEach(function (k) { t = t ? t[k] : undefined; });
    if (!t) return null;
    var podView = { apiVersion: 'v1', kind: 'Pod', metadata: Object.assign({ namespace: (obj.metadata || {}).namespace }, U.clone(t.metadata || {})), spec: U.clone(t.spec || {}) };
    return { obj: podView, prefix: '/' + path.join('/'), path: path };
  }

  function ruleApplies(er, obj, ctx) {
    var s = subjectFor(er, obj);
    if (!s) return null;
    var target = er.via ? obj : s.obj;
    var match = er.rule.match;
    if (er.via) {
      var rds = resourceBlocks(match);
      var extra = rds.every(function (rd) {
        var copy = Object.assign({}, rd);
        delete copy.kinds;
        return resourceDescMatches(copy, target, ctx);
      });
      if (!extra) return null;
    } else if (!blockMatches(match, target, ctx)) return null;
    if (er.rule.exclude && blockMatches(er.rule.exclude, target, ctx)) return null;
    return s;
  }

  /* ---------------- variables (a small JMESPath subset) ---------------- */

  function lookupPath(root, path) {
    var cur = root;
    var re = /([^.[\]]+)|\[(\d+|'[^']*'|"[^"]*")\]/g, m;
    while ((m = re.exec(path)) !== null) {
      if (cur === undefined || cur === null) return undefined;
      var key = m[1] !== undefined ? m[1] : m[2].replace(/^['"]|['"]$/g, '');
      cur = cur[key];
    }
    return cur;
  }

  function evalExpr(expr, vars) {
    var alts = expr.split('||').map(function (s) { return s.trim(); });
    for (var i = 0; i < alts.length; i++) {
      var a = alts[i], v;
      if (/^'.*'$|^`.*`$|^".*"$/.test(a)) v = a.slice(1, -1);
      else if (/^-?\d+(\.\d+)?$/.test(a)) v = Number(a);
      else if (/^length\((.*)\)$/.test(a)) { var inner = evalExpr(RegExp.$1, vars); v = inner == null ? 0 : (inner.length !== undefined ? inner.length : Object.keys(inner).length); }
      else v = lookupPath(vars, a.replace(/^@\./, ''));
      if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)) return v;
      if (i === alts.length - 1) return v;
    }
    return undefined;
  }

  function substitute(value, vars) {
    if (typeof value === 'string') {
      var whole = /^\{\{\s*(.*?)\s*\}\}$/.exec(value);
      if (whole) { var v = evalExpr(whole[1], vars); return v === undefined ? null : v; }
      return value.replace(/\\?\{\{\s*(.*?)\s*\}\}/g, function (all, e) {
        if (all[0] === '\\') return all.slice(1);
        var x = evalExpr(e, vars);
        return x === undefined || x === null ? '' : (typeof x === 'object' ? JSON.stringify(x) : String(x));
      });
    }
    if (Array.isArray(value)) return value.map(function (x) { return substitute(x, vars); });
    if (value && typeof value === 'object') {
      var o = {};
      Object.keys(value).forEach(function (k) { o[k] = substitute(value[k], vars); });
      return o;
    }
    return value;
  }

  function imageInfo(img) {
    var p = KS.images.parseRef(img);
    if (p.error) return { registry: '', path: img, name: img, tag: '', digest: '' };
    return { registry: p.host === 'docker.io' ? 'docker.io' : p.host, path: p.path, name: p.path.split('/').pop(), tag: p.explicitTag ? p.tag : (p.digest ? '' : 'latest'), digest: p.digest || '', reference: img };
  }

  function contextVars(obj, ctx) {
    var images = { containers: {}, initContainers: {}, ephemeralContainers: {} };
    var spec = obj.kind === 'Pod' ? obj.spec || {} : null;
    if (spec) ['containers', 'initContainers', 'ephemeralContainers'].forEach(function (k) { (spec[k] || []).forEach(function (c) { images[k][c.name] = imageInfo(c.image); }); });
    var user = ctx.user || {};
    return {
      request: { object: obj, oldObject: ctx.oldObject || null, operation: ctx.operation || 'CREATE', namespace: (obj.metadata || {}).namespace || '', name: (obj.metadata || {}).name,
        userInfo: { username: user.name || 'kubernetes-admin', groups: user.groups || [] }, roles: [], clusterRoles: [] },
      images: images, serviceAccountName: '', serviceAccountNamespace: '', '@': obj,
    };
  }

  /* ---------------- pattern validation ---------------- */

  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

  function anchorOf(key) {
    var m = /^(\(|=\(|\^\(|X\(|\+\(|<\()(.*)\)$/.exec(key);
    if (!m) return { type: null, key: key };
    return { type: { '(': 'cond', '=(': 'equality', '^(': 'existence', 'X(': 'negation', '+(': 'add', '<(': 'global' }[m[1]], key: m[2] };
  }

  function numberish(v) {
    if (typeof v === 'number') return v;
    if (typeof v !== 'string' || !v) return null;
    if (/^-?\d+(\.\d+)?$/.test(v)) return parseFloat(v);
    if (U.isQuantity && U.isQuantity(v)) { try { return U.parseQuantity(v); } catch (e) { return null; } }
    return null;
  }

  function compareOp(value, op, operand) {
    var a = numberish(value), b = numberish(operand);
    if (a === null || b === null) {
      if (op === '!') return !T.wildcard(operand, value);
      return false;
    }
    return { '>': a > b, '<': a < b, '>=': a >= b, '<=': a <= b, '!': a !== b }[op];
  }

  function scalarMatches(value, pattern) {
    if (pattern === null) return value === null || value === undefined;
    if (typeof pattern === 'boolean') return value === pattern || String(value) === String(pattern);
    if (typeof pattern === 'number') return numberish(value) === pattern;
    if (typeof pattern !== 'string') return false;
    if (pattern === '*') return value !== undefined && value !== null;
    if (value === undefined || value === null) return false;
    if (isObj(value) || Array.isArray(value)) return false;
    return pattern.split('|').some(function (alt) {
      return alt.split('&').every(function (part) { return singleMatches(String(value), value, part.trim()); });
    });
  }

  function singleMatches(text, raw, p) {
    var m;
    if ((m = /^(>=|<=|>|<)(.+)$/.exec(p))) return compareOp(raw, m[1], m[2].trim());
    if ((m = /^(-?[\d.]+[A-Za-z]*)(!?-)(-?[\d.]+[A-Za-z]*)$/.exec(p)) && numberish(m[1]) !== null && numberish(m[3]) !== null) {
      var v = numberish(raw), inside = v !== null && v >= numberish(m[1]) && v <= numberish(m[3]);
      return m[2] === '!-' ? !inside : inside;
    }
    if (p[0] === '!') return !T.wildcard(p.slice(1), text);
    if (p === '?*') return text.length > 0;
    if (numberish(p) !== null && numberish(raw) !== null && !/[*?]/.test(p) && typeof raw === 'number') return numberish(raw) === numberish(p);
    return T.wildcard(p, text);
  }

  // Returns { ok: true } | { ok: false, path } | { skip: true, reason }
  function validateElement(value, pattern, path) {
    if (isObj(pattern)) {
      if (!isObj(value)) return { ok: false, path: path };
      return validateMap(value, pattern, path);
    }
    if (Array.isArray(pattern)) {
      if (!Array.isArray(value)) return { ok: false, path: path };
      if (pattern.length && isObj(pattern[0])) {
        var applied = 0;
        for (var i = 0; i < value.length; i++) {
          var r = validateElement(value[i], pattern[0], path + i + '/');
          if (r.skip) continue;
          applied++;
          if (!r.ok) return r;
        }
        return { ok: true, applied: applied };
      }
      for (var j = 0; j < pattern.length; j++) {
        if (!value.some(function (v) { return scalarMatches(v, pattern[j]); })) return { ok: false, path: path };
      }
      return { ok: true };
    }
    return scalarMatches(value, pattern) ? { ok: true } : { ok: false, path: path };
  }

  function validateMap(value, pattern, path) {
    var keys = Object.keys(pattern);
    var anchorsFirst = keys.filter(function (k) { var a = anchorOf(k).type; return a === 'cond' || a === 'global' || a === 'existence'; })
      .concat(keys.filter(function (k) { var a = anchorOf(k).type; return !(a === 'cond' || a === 'global' || a === 'existence'); }));
    for (var i = 0; i < anchorsFirst.length; i++) {
      var raw = anchorsFirst[i], a = anchorOf(raw), pv = pattern[raw], v = value[a.key], p2 = path + a.key + '/';
      if (a.type === 'cond' || a.type === 'global') {
        if (v === undefined) return { skip: true, reason: a.type === 'global' ? 'global anchor mismatch' : 'conditional anchor mismatch' };
        var cr = validateElement(v, pv, p2);
        if (!cr.ok) return { skip: true, reason: (a.type === 'global' ? 'global' : 'conditional') + ' anchor mismatch at path ' + p2 };
        continue;
      }
      if (a.type === 'equality') { if (v === undefined) continue; var er = validateElement(v, pv, p2); if (!er.ok && !er.skip) return er; continue; }
      if (a.type === 'negation') { if (v !== undefined) return { ok: false, path: p2 }; continue; }
      if (a.type === 'existence') {
        if (!Array.isArray(v)) return { ok: false, path: p2 };
        var pat = Array.isArray(pv) ? pv[0] : pv;
        if (!v.some(function (x, idx) { var rr = validateElement(x, pat, p2 + idx + '/'); return rr.ok; })) return { ok: false, path: p2 };
        continue;
      }
      if (a.type === 'add') continue;
      if (v === undefined && pv !== null && !(typeof pv === 'string' && pv === '*')) {
        if (isObj(pv) || Array.isArray(pv)) {
          var allOptional = isObj(pv) && Object.keys(pv).every(function (k) { var t = anchorOf(k).type; return t === 'equality' || t === 'negation' || t === 'cond'; });
          if (allOptional) continue;
        }
        return { ok: false, path: p2 };
      }
      var res = validateElement(v, pv, p2);
      if (res.skip) return res;
      if (!res.ok) return res;
    }
    return { ok: true };
  }

  /* ---------------- conditions (preconditions, deny) ---------------- */

  function asList(v) { return Array.isArray(v) ? v : (v === undefined || v === null ? [] : [v]); }

  function conditionTrue(c, vars) {
    var key = substitute(c.key, vars), val = substitute(c.value, vars), op = String(c.operator || 'Equals');
    var eq = function (a, b) { return typeof b === 'string' && typeof a === 'string' ? T.wildcard(b, a) : JSON.stringify(a) === JSON.stringify(b) || String(a) === String(b); };
    var kl = asList(key), vl = asList(val);
    switch (op) {
      case 'Equal': case 'Equals': return eq(key, val);
      case 'NotEqual': case 'NotEquals': return !eq(key, val);
      case 'In': case 'AllIn': return kl.length > 0 && kl.every(function (k) { return vl.some(function (v) { return eq(k, v); }); });
      case 'AnyIn': return kl.some(function (k) { return vl.some(function (v) { return eq(k, v); }); });
      case 'NotIn': case 'AllNotIn': return kl.every(function (k) { return !vl.some(function (v) { return eq(k, v); }); });
      case 'AnyNotIn': return kl.some(function (k) { return !vl.some(function (v) { return eq(k, v); }); });
      case 'GreaterThan': return numberish(key) > numberish(val);
      case 'GreaterThanOrEquals': return numberish(key) >= numberish(val);
      case 'LessThan': return numberish(key) < numberish(val);
      case 'LessThanOrEquals': return numberish(key) <= numberish(val);
      default: return false;
    }
  }

  function conditionsTrue(block, vars) {
    if (!block) return true;
    if (Array.isArray(block)) return block.every(function (c) { return conditionTrue(c, vars); });
    var anyOk = !block.any || !block.any.length || block.any.some(function (c) { return conditionTrue(c, vars); });
    var allOk = !block.all || block.all.every(function (c) { return conditionTrue(c, vars); });
    return anyOk && allOk;
  }

  /* =====================================================================
   * Rule evaluation
   * ===================================================================== */

  function byName(a, b) { var x = policyKey(a), y = policyKey(b); return x < y ? -1 : x > y ? 1 : 0; }
  function policyKey(p) { return p.metadata.namespace ? p.metadata.namespace + '/' + p.metadata.name : p.metadata.name; }

  // Legacy kyverno.io policies are only enforced by Kyverno older than 1.20.
  function policiesFor(cluster, ns) {
    if (!cluster || !legacyEnforced(cluster)) return [];
    return cluster.all('ClusterPolicy', null).concat(ns ? cluster.all('Policy', ns) : []).sort(byName);
  }

  // Legacy kyverno.io PolicyException objects count only while the exceptions feature is on in the chart values.
  function legacyExceptions(c) { return exceptionConfig(c).enabled ? c.all('policyexceptions.kyverno.io', null) : []; }

  function exceptionFor(exceptions, policy, ruleName, obj, ctx) {
    return (exceptions || []).filter(function (ex) {
      var spec = ex.spec || {};
      var hit = (spec.exceptions || []).some(function (e) {
        return (e.policyName === policyKey(policy) || e.policyName === policy.metadata.name) && (e.ruleNames || []).some(function (r) { return T.wildcard(r, ruleName); });
      });
      return hit && blockMatches(spec.match, obj, ctx) && (!spec.conditions || conditionsTrue(spec.conditions, contextVars(obj, ctx)));
    })[0] || null;
  }

  function failureAction(policy, rule, ns) {
    var spec = policy.spec || {};
    var a = (rule.validate && rule.validate.failureAction) || spec.validationFailureAction || 'Audit';
    (spec.validationFailureActionOverrides || []).forEach(function (o) {
      if ((o.namespaces || []).some(function (n) { return T.wildcard(n, ns || ''); })) a = o.action;
    });
    return /^enforce$/i.test(a) ? 'Enforce' : 'Audit';
  }

  var PSS_CONTROLS = {
    'Capabilities': ['non-default capabilities', 'unrestricted capabilities'], 'Host Namespaces': ['host namespaces'], 'HostPath Volumes': ['hostPath volumes'],
    'Host Ports': ['hostPort'], 'Privileged Containers': ['privileged'], 'Privilege Escalation': ['allowPrivilegeEscalation != false'],
    'Running as Non-root': ['runAsNonRoot != true'], 'Running as Non-root user': ['runAsUser=0'], 'Seccomp': ['seccompProfile'], 'Volume Types': ['restricted volume types'],
    'Sysctls': ['forbidden sysctls'], 'SELinux': ['seLinuxOptions'], '/proc Mount Type': ['procMount'], 'AppArmor': ['forbidden AppArmor profile', 'forbidden AppArmor profiles'],
  };

  // Returns { status: pass|fail|skip|error, message }
  function runValidate(policy, er, s, ctx) {
    var rule = er.rule, v = rule.validate || {}, vars = contextVars(s.obj, ctx);
    if (!conditionsTrue(rule.preconditions, vars)) return { status: 'skip', message: 'preconditions not met' };
    var msg = v.message ? String(substitute(v.message, vars)).trim() : '';
    function failedAt(paths) {
      return 'validation error: ' + (msg ? msg + ' ' : '') + paths.map(function (p, i) {
        return 'rule ' + er.name + (paths.length > 1 ? '[' + i + ']' : '') + ' failed at path ' + (s.prefix || '') + p;
      }).join(' ');
    }
    if (v.pattern) {
      var r = validateElement(s.obj, substitute(v.pattern, vars), '/');
      if (r.skip) return { status: 'skip', message: r.reason };
      return r.ok ? { status: 'pass', message: 'validation rule \'' + er.name + '\' passed.' } : { status: 'fail', message: failedAt([r.path]) };
    }
    if (v.anyPattern) {
      var paths = [], skipped = 0;
      for (var i = 0; i < v.anyPattern.length; i++) {
        var ar = validateElement(s.obj, substitute(v.anyPattern[i], vars), '/');
        if (ar.ok) return { status: 'pass', message: 'validation rule \'' + er.name + '\' anyPattern[' + i + '] passed.' };
        if (ar.skip) { skipped++; paths.push('/'); } else paths.push(ar.path);
      }
      if (skipped === v.anyPattern.length) return { status: 'skip', message: 'conditional anchor mismatch' };
      return { status: 'fail', message: failedAt(paths) };
    }
    if (v.deny) {
      return conditionsTrue((v.deny || {}).conditions, vars) ? { status: 'fail', message: msg || 'validation error: rule ' + er.name + ' failed' } : { status: 'pass', message: 'validation rule \'' + er.name + '\' passed.' };
    }
    if (v.podSecurity) {
      if (s.obj.kind !== 'Pod' || !KS.security) return { status: 'skip', message: 'podSecurity applies to Pods' };
      var level = v.podSecurity.level || 'baseline', version = v.podSecurity.version || 'latest';
      var excluded = [];
      (v.podSecurity.exclude || []).forEach(function (e) { excluded = excluded.concat(PSS_CONTROLS[e.controlName] || []); });
      var viol = KS.security.evaluate(level, s.obj.metadata, s.obj.spec).filter(function (x) { return excluded.indexOf(x.reason) < 0; });
      if (!viol.length) return { status: 'pass', message: 'validation rule \'' + er.name + '\' passed.' };
      return { status: 'fail', message: 'Validation rule \'' + er.name + '\' failed. It violates PodSecurity "' + level + ':' + version + '": ' +
        viol.map(function (x) { return '(Forbidden reason: ' + x.reason + ', field error list: [' + x.detail + '])'; }).join('') };
    }
    return { status: 'skip', message: 'rule type not supported by this simulator' };
  }

  function stripAnchors(v) {
    if (Array.isArray(v)) return v.map(stripAnchors);
    if (!isObj(v)) return v;
    var o = {};
    Object.keys(v).forEach(function (k) {
      var a = anchorOf(k);
      if (a.type === 'cond' || a.type === 'equality' || a.type === 'negation' || a.type === 'global' || a.type === 'existence') return;
      o[a.key] = stripAnchors(v[k]);
    });
    return o;
  }

  function condsHold(res, pat) {
    return Object.keys(pat).every(function (k) {
      var a = anchorOf(k);
      if (a.type !== 'cond' && a.type !== 'global') return true;
      if (!isObj(res) || res[a.key] === undefined) return false;
      return validateElement(res[a.key], pat[k], '/').ok;
    });
  }

  function mergePatch(res, pat, path, ops) {
    if (!condsHold(res, pat)) return;
    Object.keys(pat).forEach(function (k) {
      var a = anchorOf(k), pv = pat[k], p = path + '/' + a.key.replace(/~/g, '~0').replace(/\//g, '~1');
      if (a.type === 'cond' || a.type === 'equality' || a.type === 'negation' || a.type === 'global' || a.type === 'existence') return;
      if (a.type === 'add') {
        if (res[a.key] === undefined) { res[a.key] = stripAnchors(U.clone(pv)); ops.push('added ' + p); }
        return;
      }
      var cur = res[a.key];
      if (isObj(pv)) {
        if (!isObj(cur)) {
          if (!condsHold({}, pv) && Object.keys(pv).some(function (x) { return anchorOf(x).type === 'cond'; })) return;
          res[a.key] = {};
          ops.push('added ' + p);
        }
        mergePatch(res[a.key], pv, p, ops);
        return;
      }
      if (Array.isArray(pv)) {
        if (!Array.isArray(cur)) { res[a.key] = stripAnchors(U.clone(pv)); ops.push('added ' + p); return; }
        pv.forEach(function (el) {
          if (!isObj(el)) { if (cur.indexOf(el) < 0) { cur.push(el); ops.push('added ' + p + '/' + (cur.length - 1)); } return; }
          var hasCond = Object.keys(el).some(function (x) { return anchorOf(x).type === 'cond'; });
          if (hasCond) { cur.forEach(function (item, i) { if (isObj(item)) mergePatch(item, el, p + '/' + i, ops); }); return; }
          var name = el.name;
          var idx = name !== undefined ? cur.findIndex(function (item) { return item && item.name === name; }) : -1;
          if (idx >= 0) mergePatch(cur[idx], el, p + '/' + idx, ops);
          else { cur.push(stripAnchors(U.clone(el))); ops.push('added ' + p + '/' + (cur.length - 1)); }
        });
        return;
      }
      if (cur !== pv) { res[a.key] = pv; ops.push((cur === undefined ? 'added ' : 'replaced ') + p); }
    });
  }

  function jsonPointer(path) { return String(path).split('/').slice(1).map(function (s) { return s.replace(/~1/g, '/').replace(/~0/g, '~'); }); }

  function applyJson6902(obj, text, ops) {
    var list;
    try { list = typeof text === 'string' ? (KS.yaml.parse(text) || [])[0] : text; } catch (e) { return 'invalid patchesJson6902: ' + e.message; }
    (list || []).forEach(function (op) {
      var parts = jsonPointer(op.path), last = parts.pop(), parent = obj;
      for (var i = 0; i < parts.length; i++) {
        if (parent[parts[i]] === undefined && op.op === 'add') parent[parts[i]] = /^\d+$/.test(parts[i + 1] || last) ? [] : {};
        parent = parent[parts[i]];
        if (parent === undefined) return;
      }
      if (op.op === 'remove') { if (Array.isArray(parent)) parent.splice(Number(last), 1); else delete parent[last]; }
      else if (Array.isArray(parent) && last === '-') parent.push(op.value);
      else if (Array.isArray(parent) && op.op === 'add') parent.splice(Number(last), 0, op.value);
      else parent[last] = op.value;
      ops.push((op.op === 'remove' ? 'removed ' : op.op === 'replace' ? 'replaced ' : 'added ') + op.path);
    });
    return null;
  }

  function writeBack(obj, s, view) {
    if (!s.path) return view;
    var t = obj;
    s.path.forEach(function (k) { t = t[k]; });
    t.metadata = Object.assign({}, view.metadata);
    delete t.metadata.namespace;
    t.spec = view.spec;
    return obj;
  }

  function runMutate(policy, er, obj, ctx) {
    var s = ruleApplies(er, obj, ctx);
    if (!s) return null;
    var rule = er.rule, vars = contextVars(s.obj, ctx);
    if (!conditionsTrue(rule.preconditions, vars)) return { status: 'skip', ops: [] };
    var view = s.obj, ops = [];
    if (rule.mutate.patchStrategicMerge) mergePatch(view, substitute(rule.mutate.patchStrategicMerge, vars), '', ops);
    if (rule.mutate.patchesJson6902) applyJson6902(view, substitute(rule.mutate.patchesJson6902, vars), ops);
    var prefixed = ops.map(function (o) { return o.replace(/ (\/.*)$/, ' ' + (s.prefix || '') + '$1'); });
    return { status: 'pass', ops: prefixed, obj: er.via ? writeBack(obj, s, view) : view };
  }

  /* ---------------- verifyImages ---------------- */

  function podImages(view) {
    var out = [];
    ['initContainers', 'containers', 'ephemeralContainers'].forEach(function (k) {
      ((view.spec || {})[k] || []).forEach(function (c, i) { out.push({ list: k, index: i, container: c }); });
    });
    return out;
  }

  function attestorPasses(att, sigs, ai) {
    var entries = att.entries || [];
    var need = att.count || entries.length;
    var passed = 0, firstErr = null;
    entries.forEach(function (e, ei) {
      var where = '.attestors[' + ai + '].entries[' + ei + ']';
      var ok;
      if (e.keyless) {
        var kl = e.keyless;
        ok = sigs.some(function (s) {
          if (!s.keyless) return false;
          var subj = kl.subject ? T.wildcard(kl.subject, s.identity) : (kl.subjectRegExp ? new RegExp(kl.subjectRegExp).test(s.identity) : true);
          var iss = kl.issuer ? T.wildcard(kl.issuer, s.issuer) : (kl.issuerRegExp ? new RegExp(kl.issuerRegExp).test(s.issuer) : true);
          return subj && iss;
        });
        if (!ok && !firstErr) {
          var last = sigs.filter(function (s) { return s.keyless; }).pop();
          firstErr = where + '.keyless: ' + (!sigs.length ? 'no signatures found' : 'no matching signatures: ' + (last ? 'subject mismatch: expected ' + (kl.subject || kl.subjectRegExp) + ', received ' + last.identity : 'no keyless signatures found'));
        }
      } else if (e.keys) {
        var ids = String(e.keys.publicKeys || '').split(/(?=-----BEGIN PUBLIC KEY-----)/).filter(function (k) { return /BEGIN PUBLIC KEY/.test(k); }).map(function (k) { return KS.cosign ? KS.cosign.keyIdOf(k) : k; });
        ok = sigs.some(function (s) { return !s.keyless && ids.indexOf(s.keyId) >= 0; });
        if (!ok && !firstErr) firstErr = where + '.keys: ' + (!sigs.length ? 'no signatures found' : 'no matching signatures:\nerror verifying signature: invalid signature when validating ASN.1 encoded signature');
      } else ok = false;
      if (ok) passed++;
    });
    return passed >= need ? null : (firstErr || '.attestors[' + ai + ']: no matching signatures');
  }

  function runVerifyImages(policy, er, obj, ctx) {
    var s = ruleApplies(er, obj, ctx);
    if (!s) return null;
    var reg = KS.registry.forCluster(ctx.cluster);
    var view = s.obj, failures = [], verified = {}, changed = false;
    (er.rule.verifyImages || []).forEach(function (vi) {
      var refs = vi.imageReferences || (vi.image ? [vi.image] : []);
      var mutateDigest = vi.mutateDigest !== false;
      podImages(view).forEach(function (pi) {
        var image = pi.container.image;
        if (!refs.some(function (r) { return T.wildcard(r, image) || T.wildcard(r, image.replace(/@sha256:.*$/, '')); })) return;
        if ((vi.skipImageReferences || []).some(function (r) { return T.wildcard(r, image); })) return;
        var res = reg.resolve(image);
        if (!res) { failures.push({ vi: vi, message: 'failed to verify image ' + image + ': .attestors[0].entries[0]: GET https://' + imageInfo(image).registry + '/v2/' + imageInfo(image).path + '/manifests/' + (imageInfo(image).tag || 'latest') + ': MANIFEST_UNKNOWN: manifest unknown' }); return; }
        var arts = reg.artifacts(res.digest);
        var sigs = arts.filter(function (a) { return a.kind === 'signature'; });
        var err = null;
        (vi.attestors || []).some(function (att, ai) { err = attestorPasses(att, sigs, ai); return !!err; });
        if (!err) {
          (vi.attestations || []).some(function (at, ti) {
            var type = at.type || at.predicateType;
            var atts = arts.filter(function (a) { return a.kind === 'attestation' && a.predicateType === type; });
            if (!atts.length) { err = '.attestations[' + ti + ']: no attestations found for predicate type ' + type; return true; }
            (at.attestors || []).some(function (att, ai) { var e2 = attestorPasses(att, atts, ai); if (e2) err = '.attestations[' + ti + ']' + e2; return !!e2; });
            return !!err;
          });
        }
        if (err) { failures.push({ vi: vi, message: 'failed to verify image ' + image + ': ' + err }); return; }
        var finalImage = image;
        if (mutateDigest && image.indexOf('@') < 0) { finalImage = image + '@' + res.digest; pi.container.image = finalImage; changed = true; }
        verified[finalImage] = 'pass';
      });
    });
    return { s: s, failures: failures, verified: verified, obj: changed ? (er.via ? writeBack(obj, s, view) : view) : obj, changed: changed };
  }

  /* ---------------- messages ---------------- */

  // go-yaml v2 single-quoted scalar with line folding at 80 columns.
  function yamlString(value, column, indent) {
    var s = String(value);
    var plain = !/: |^[\s'"&*!|>%@`#{}[\],?-]| #|\n|:$/.test(s) && s.length > 0;
    var text = plain ? s : s.replace(/'/g, "''");
    var out = plain ? '' : "'", col = column + (plain ? 0 : 1), spaces = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (ch === ' ') {
        if (!spaces && col > 80 && i > 0 && i < text.length - 1 && text[i + 1] !== ' ') { out += '\n' + T.repeat(' ', indent); col = indent; }
        else { out += ' '; col++; }
        spaces = true;
      } else { out += ch; col++; spaces = false; }
    }
    return out + (plain ? '' : "'");
  }

  function denialMessage(webhook, obj, fails) {
    var md = obj.metadata || {};
    var by = {};
    fails.forEach(function (f) { (by[f.policy] = by[f.policy] || {})[f.rule] = f.message; });
    var body = Object.keys(by).sort().map(function (p) {
      return p + ':\n' + Object.keys(by[p]).sort().map(function (r) { return '  ' + r + ': ' + yamlString(by[p][r], 4 + r.length, 4); }).join('\n');
    }).join('\n');
    return 'admission webhook "' + webhook + '" denied the request: \n\nresource ' + obj.kind + '/' + (md.namespace || '') + '/' + (md.name || '') +
      ' was blocked due to the following policies \n\n' + body;
  }

  /* =====================================================================
   * Engine state, admission
   * ===================================================================== */

  var states = new WeakMap();
  function stateOf(cluster) {
    var s = states.get(cluster);
    if (!s) { s = { admissions: Object.create(null), pending: [], acc: 0, reportAcc: 0, webhooks: false, ns: 'kyverno' }; states.set(cluster, s); }
    return s;
  }

  function componentReady(cluster, component) {
    return cluster.all('Deployment', null, 'app.kubernetes.io/part-of=kyverno,app.kubernetes.io/component=' + component)
      .some(function (d) { return (d.status || {}).readyReplicas >= 1; });
  }

  var FILTER_KINDS = toSet(['Event', 'Node', 'APIService', 'TokenReview', 'SubjectAccessReview', 'SelfSubjectAccessReview', 'LocalSubjectAccessReview', 'Binding', 'ReplicaSet',
    'EphemeralReport', 'ClusterEphemeralReport', 'PolicyReport', 'ClusterPolicyReport', 'UpdateRequest', 'Lease', 'Endpoints', 'EndpointSlice', 'ControllerRevision',
    'CustomResourceDefinition', 'ValidatingWebhookConfiguration', 'MutatingWebhookConfiguration', 'PolicyException', 'ClusterPolicy', 'Policy',
    'CleanupPolicy', 'ClusterCleanupPolicy', 'ValidatingPolicy', 'NamespacedValidatingPolicy', 'MutatingPolicy', 'ImageValidatingPolicy', 'GeneratingPolicy', 'DeletingPolicy']);
  function toSet(l) { var o = Object.create(null); l.forEach(function (x) { o[x] = true; }); return o; }

  function filtered(st, kind, ns, name) {
    if (FILTER_KINDS[kind]) return true;
    var sys = { 'kube-system': 1, 'kube-public': 1, 'kube-node-lease': 1 };
    sys[st.ns] = 1;
    if (ns && sys[ns]) return true;
    if (kind === 'Namespace' && sys[name]) return true;
    return false;
  }

  function reqCtx(req) { return { cluster: req.cluster, operation: req.operation, user: req.user, oldObject: req.oldObject }; }

  function webhookDown(req, type, prefix) {
    var st = stateOf(req.cluster);
    if (!st.webhooks) return undefined;
    var hook = (prefix ? prefix + '.' : '') + type + '.kyverno.svc-fail';
    return { allowed: false, status: { code: 500, reason: 'InternalError',
      message: 'Internal error occurred: failed calling webhook "' + hook + '": failed to call webhook: Post "https://kyverno-svc.' + st.ns + '.svc:443/' + (prefix ? prefix + '/' : '') + type + '/fail?timeout=10s": no endpoints available for service "kyverno-svc"' } };
  }

  function rulesOfType(policies, type) {
    return policies.some(function (p) { return ((p.spec || {}).rules || []).some(function (r) { return ruleType(r) === type; }); });
  }

  function mutatingAdmit(req) {
    var c = req.cluster;
    if (req.operation === 'DELETE' || req.subresource || !c) return undefined;
    var st = stateOf(c);
    if (filtered(st, req.kind, req.namespace, req.name)) return undefined;
    var policies = policiesFor(c, req.namespace).filter(function (p) { return (p.spec || {}).admission !== false; });
    if (!rulesOfType(policies, 'mutate') && !rulesOfType(policies, 'verifyImages')) return undefined;
    if (!componentReady(c, 'admission-controller')) return webhookDown(req, 'mutate');
    var ctx = reqCtx(req), obj = U.clone(req.object), patches = [], verified = {}, fails = [], changed = false, warnings = [];
    var exceptions = legacyExceptions(c);
    policies.forEach(function (p) {
      expandRules(p).forEach(function (er) {
        var type = ruleType(er.rule);
        if (type !== 'mutate' && type !== 'verifyImages') return;
        if (!ruleApplies(er, obj, ctx)) return;
        if (exceptionFor(exceptions, p, er.name, obj, ctx)) return;
        if (type === 'mutate') {
          var m = runMutate(p, er, obj, ctx);
          if (m && m.ops.length) { obj = m.obj; changed = true; m.ops.forEach(function (o) { patches.push(er.name + '.' + p.metadata.name + '.kyverno.io: ' + o); }); }
          return;
        }
        var v = runVerifyImages(p, er, obj, ctx);
        if (!v) return;
        if (v.changed) { obj = v.obj; changed = true; }
        Object.keys(v.verified).forEach(function (k) { verified[k] = 'pass'; });
        v.failures.forEach(function (f) {
          var action = f.vi.failureAction || (p.spec || {}).validationFailureAction || 'Audit';
          record(c, req, p, er.name, 'fail', f.message);
          if (/^enforce$/i.test(action) && f.vi.required !== false) fails.push({ policy: p.metadata.name, rule: er.name, message: f.message });
          else warnings.push('policy ' + p.metadata.name + '.' + er.name + ': ' + f.message);
        });
      });
    });
    if (fails.length) return { allowed: false, status: { code: 400, reason: 'Unknown', message: denialMessage('mutate.kyverno.svc-fail', req.object, fails) } };
    if (!changed && !Object.keys(verified).length) return undefined;
    obj.metadata = obj.metadata || {};
    obj.metadata.annotations = Object.assign({}, obj.metadata.annotations || {});
    if (patches.length) obj.metadata.annotations['policies.kyverno.io/last-applied-patches'] = patches.join('\n') + '\n';
    if (Object.keys(verified).length) obj.metadata.annotations['kyverno.io/verify-images'] = JSON.stringify(verified);
    return { allowed: true, object: obj };
  }

  function record(cluster, req, policy, rule, result, message) {
    var st = stateOf(cluster);
    var key = req.kind + '/' + (req.namespace || '') + '/' + (req.name || (req.object.metadata || {}).name);
    var entry = st.admissions[key] = st.admissions[key] || {};
    entry[policyKey(policy) + '|' + rule] = { policy: policy, rule: rule, result: result, message: message, at: cluster.now() };
  }

  // From 1.20 the legacy kinds are stored but not enforced; creating one still works and prints the CRD's deprecation warning.
  function legacyWarning(req) {
    return appMinor(installedApp(req.cluster)) >= 120 ? { allowed: true, warnings: [LEGACY_DEPRECATION] } : undefined;
  }

  function validatePolicyObject(req) {
    var c = req.cluster, p = req.object, spec = p.spec || {};
    if (!componentReady(c, 'admission-controller')) return undefined;
    var errs = [];
    if (!spec.rules || !spec.rules.length) errs.push('spec.rules: Required value: a policy must have at least one rule');
    (spec.rules || []).forEach(function (r, i) {
      var types = ['validate', 'mutate', 'generate', 'verifyImages'].filter(function (t) { return r[t]; });
      if (types.length !== 1) errs.push('spec.rules[' + i + ']: Invalid value: ' + JSON.stringify(r.name || '') + ': a rule must have exactly one of validate, mutate, generate or verifyImages');
      if (!r.match) errs.push('spec.rules[' + i + '].match: Required value: match is required');
      if (r.validate && !r.validate.pattern && !r.validate.anyPattern && !r.validate.deny && !r.validate.podSecurity && !r.validate.cel && !r.validate.foreach && !r.validate.manifests) {
        errs.push('spec.rules[' + i + '].validate: Invalid value: "object": a validate rule must specify pattern, anyPattern, deny, podSecurity, cel or foreach');
      }
    });
    var action = spec.validationFailureAction;
    if (action !== undefined && !/^(audit|enforce)$/i.test(action)) errs.push('spec.validationFailureAction: Unsupported value: "' + action + '": supported values: "Audit", "Enforce"');
    if (errs.length) {
      return { allowed: false, status: { code: 400, reason: 'Unknown', message: 'admission webhook "validate-policy.kyverno.svc" denied the request: ' + errs.join(', ') } };
    }
    var warnings = [];
    if (action === 'audit' || action === 'enforce') warnings.push('Validation failure actions enforce/audit are deprecated, use Enforce/Audit instead.');
    return warnings.length ? { allowed: true, warnings: warnings } : undefined;
  }

  function validatingAdmit(req) {
    var c = req.cluster;
    if (req.operation === 'DELETE' || req.subresource || !c) return undefined;
    if (LEGACY_KINDS[req.kind] && req.def && req.def.group === 'kyverno.io') return legacyEnforced(c) ? ((req.kind === 'ClusterPolicy' || req.kind === 'Policy') ? validatePolicyObject(req) : undefined) : legacyWarning(req);
    var st = stateOf(c);
    if (filtered(st, req.kind, req.namespace, req.name)) return undefined;
    var policies = policiesFor(c, req.namespace).filter(function (p) { return (p.spec || {}).admission !== false; });
    var hasGenerate = rulesOfType(policies, 'generate');
    if (!rulesOfType(policies, 'validate') && !hasGenerate) return undefined;
    if (!componentReady(c, 'admission-controller')) return webhookDown(req, 'validate');
    var ctx = reqCtx(req), obj = req.object, fails = [], warnings = [];
    var exceptions = legacyExceptions(c);
    policies.forEach(function (p) {
      expandRules(p).forEach(function (er) {
        var type = ruleType(er.rule);
        var s = ruleApplies(er, obj, ctx);
        if (!s) return;
        if (type === 'generate') { if (req.operation === 'CREATE' && !req.dryRun) st.pending.push({ policy: p, er: er, obj: U.clone(obj), at: c.now() }); return; }
        if (type !== 'validate') return;
        var ex = exceptionFor(exceptions, p, er.name, obj, ctx);
        if (ex) { record(c, req, p, er.name, 'skip', 'rule ' + er.name + ' skipped due to policy exception ' + ex.metadata.namespace + '/' + ex.metadata.name); return; }
        var r = runValidate(p, er, s, ctx);
        record(c, req, p, er.name, r.status, r.message);
        if (r.status !== 'fail') return;
        if (failureAction(p, er.rule, req.namespace) === 'Enforce') {
          if (req.operation === 'UPDATE' && req.oldObject) {
            var so = ruleApplies(er, req.oldObject, ctx);
            if (so && runValidate(p, er, so, Object.assign({}, ctx, { oldObject: null })).status === 'fail') return;
          }
          fails.push({ policy: p.metadata.name, rule: er.name, message: r.message });
        } else if ((p.spec || {}).emitWarning) warnings.push('policy ' + p.metadata.name + '.' + er.name + ': ' + r.message);
      });
    });
    if (fails.length) return { allowed: false, status: { code: 400, reason: 'Unknown', message: denialMessage('validate.kyverno.svc-fail', obj, fails) } };
    return warnings.length ? { allowed: true, warnings: warnings } : undefined;
  }

  /* =====================================================================
   * CEL policies (policies.kyverno.io): ValidatingPolicy, NamespacedValidatingPolicy, MutatingPolicy,
   * ImageValidatingPolicy and PolicyException. Expressions run on KubeSim.cel.
   * ===================================================================== */

  var CEL = KS.cel;
  var CK = {
    ValidatingPolicy: 'validatingpolicies.policies.kyverno.io', NamespacedValidatingPolicy: 'namespacedvalidatingpolicies.policies.kyverno.io',
    MutatingPolicy: 'mutatingpolicies.policies.kyverno.io', ImageValidatingPolicy: 'imagevalidatingpolicies.policies.kyverno.io',
    GeneratingPolicy: 'generatingpolicies.policies.kyverno.io', DeletingPolicy: 'deletingpolicies.policies.kyverno.io', PolicyException: 'policyexceptions.policies.kyverno.io',
  };
  var CEL_POLICY_KINDS = ['ValidatingPolicy', 'NamespacedValidatingPolicy', 'MutatingPolicy', 'ImageValidatingPolicy', 'GeneratingPolicy', 'DeletingPolicy'];
  // Admission webhook names ("vpol.validate.kyverno.svc-fail" is from real denials; the nvpol and mpol prefixes are guessed) and report sources.
  var CEL_INFO = {
    ValidatingPolicy: { hook: 'vpol', source: 'KyvernoValidatingPolicy' },
    NamespacedValidatingPolicy: { hook: 'nvpol', source: 'KyvernoNamespacedValidatingPolicy' },
    MutatingPolicy: { hook: 'mpol', source: 'KyvernoMutatingPolicy' },
    ImageValidatingPolicy: { hook: 'ivpol', source: 'KyvernoImageValidatingPolicy' },
  };
  var CEL_NAMES = ['object', 'oldObject', 'request', 'namespaceObject', 'variables', 'exceptions', 'authorizer'];
  var IVPOL_NAMES = ['images', 'attestors', 'attestations'];
  var IVPOL_FUNCS = ['verifyImageSignatures', 'verifyAttestationSignatures', 'extractPayload'];

  // Pod controllers that policies matching pods are auto-generated for. Which controllers are on by default is
  // INFERRED from the CRD description (all supported pod controllers); the docs only show an explicit list.
  var CONTROLLERS = {
    deployments: { kind: 'Deployment', group: 'apps', version: 'v1', path: ['spec', 'template'] },
    daemonsets: { kind: 'DaemonSet', group: 'apps', version: 'v1', path: ['spec', 'template'] },
    statefulsets: { kind: 'StatefulSet', group: 'apps', version: 'v1', path: ['spec', 'template'] },
    replicasets: { kind: 'ReplicaSet', group: 'apps', version: 'v1', path: ['spec', 'template'] },
    replicationcontrollers: { kind: 'ReplicationController', group: '', version: 'v1', path: ['spec', 'template'] },
    jobs: { kind: 'Job', group: 'batch', version: 'v1', path: ['spec', 'template'] },
    cronjobs: { kind: 'CronJob', group: 'batch', version: 'v1', path: ['spec', 'jobTemplate', 'spec', 'template'] },
  };

  function celKey(p) { return p.metadata.namespace ? p.metadata.namespace + '/' + p.metadata.name : p.metadata.name; }
  function celByName(a, b) { var x = celKey(a), y = celKey(b); return x < y ? -1 : x > y ? 1 : 0; }

  function admissionDeployment(c) {
    return c.all('Deployment', null, 'app.kubernetes.io/part-of=kyverno,app.kubernetes.io/component=admission-controller')[0] || null;
  }
  // The Kyverno version that is actually running: the image tag of the admission controller.
  function installedApp(c) {
    var d = admissionDeployment(c);
    var ct = d && ((d.spec.template.spec.containers || [])[0]);
    var m = ct && /:(v?\d[^@:]*)(@.*)?$/.exec(ct.image || '');
    return m ? (m[1][0] === 'v' ? m[1] : 'v' + m[1]) : APP_VERSION;
  }
  function legacyEnforced(c) { return legacyEnforcedIn(installedApp(c)); }
  // features.policyExceptions.* become admission controller flags in the chart.
  function exceptionConfig(c) {
    var d = admissionDeployment(c), cfg = { enabled: false, namespace: '' };
    var ct = d && (d.spec.template.spec.containers || [])[0];
    ((ct && ct.args) || []).forEach(function (a) {
      var m = /^--(enablePolicyException|exceptionNamespace)=(.*)$/.exec(a);
      if (!m) return;
      if (m[1] === 'enablePolicyException') cfg.enabled = m[2] === 'true'; else cfg.namespace = m[2];
    });
    return cfg;
  }

  function celPolicies(c, kinds, ns) {
    var out = [];
    kinds.forEach(function (k) { out = out.concat(c.all(CK[k], k.indexOf('Namespaced') === 0 ? (ns || '__none__') : null)); });
    return out.sort(celByName);
  }

  function listHas(list, v) { list = list || []; return list.indexOf('*') >= 0 || list.indexOf(v) >= 0; }

  function ruleHits(rr, r, ignoreOps) {
    if (!ignoreOps && !listHas(rr.operations, r.operation)) return false;
    if (!listHas(rr.apiGroups, r.group || '') || !listHas(rr.apiVersions, r.version)) return false;
    var res = rr.resources || [];
    if (!res.some(function (x) { return x === '*' || x === '*/*' || x === r.resource; })) return false;
    if (rr.resourceNames && rr.resourceNames.length && rr.resourceNames.indexOf(r.name) < 0) return false;
    if (rr.scope === 'Namespaced' && !r.namespace) return false;
    if (rr.scope === 'Cluster' && r.namespace) return false;
    return true;
  }

  // matchConstraints as in a ValidatingAdmissionPolicy. matchPolicy is not modelled: every rule matches only the version it lists.
  function matchesConstraints(mc, r, ignoreOps) {
    mc = mc || {};
    if (!(mc.resourceRules || []).some(function (rr) { return ruleHits(rr, r, ignoreOps); })) return false;
    if ((mc.excludeResourceRules || []).some(function (rr) { return ruleHits(rr, r, ignoreOps); })) return false;
    var md = (r.object || r.oldObject || {}).metadata || {};
    if (mc.namespaceSelector && !U.matchLabels(mc.namespaceSelector, nsLabels(r.cluster, r.kind === 'Namespace' ? md.name : r.namespace))) return false;
    if (mc.objectSelector && !U.matchLabels(mc.objectSelector, md.labels || {})) return false;
    return true;
  }

  function autogenControllers(spec) {
    var ag = spec.autogen || {}, pc = ag.podControllers || {};
    if (pc.enabled === false || (ag.validatingAdmissionPolicy && ag.validatingAdmissionPolicy.enabled) || (ag.mutatingAdmissionPolicy && ag.mutatingAdmissionPolicy.enabled)) return [];
    if (Array.isArray(pc.controllers)) return pc.controllers;
    return Object.keys(CONTROLLERS);
  }

  function templateOf(obj, path) {
    var t = obj;
    path.forEach(function (k) { t = t ? t[k] : undefined; });
    return t || null;
  }
  function podViewOf(obj, path) {
    var t = templateOf(obj, path);
    if (!t) return null;
    return { apiVersion: 'v1', kind: 'Pod', metadata: Object.assign({ namespace: (obj.metadata || {}).namespace }, U.clone(t.metadata || {})), spec: U.clone(t.spec || {}) };
  }
  function writeView(obj, path, view) {
    var t = obj;
    path.forEach(function (k) { t[k] = t[k] || {}; t = t[k]; });
    var md = Object.assign({}, view.metadata);
    delete md.namespace;
    if (Object.keys(md).length || t.metadata) t.metadata = md;
    t.spec = view.spec;
    return obj;
  }

  // The things a policy runs against for one request: the object itself, or (autogen) the Pod template of a controller.
  function celTargets(p, r, ignoreOps) {
    var spec = p.spec || {};
    if (matchesConstraints(spec.matchConstraints, r, ignoreOps)) return [{ r: r, via: null }];
    var ctl = CONTROLLERS[r.resource];
    if (!ctl || r.group !== ctl.group || autogenControllers(spec).indexOf(r.resource) < 0) return [];
    var view = r.object ? podViewOf(r.object, ctl.path) : null;
    if (!view) return [];
    var podReq = Object.assign({}, r, { kind: 'Pod', group: '', version: 'v1', resource: 'pods', object: view, oldObject: r.oldObject ? podViewOf(r.oldObject, ctl.path) : null });
    if (!matchesConstraints(spec.matchConstraints, podReq, ignoreOps)) return [];
    return [{ r: podReq, via: ctl, original: r }];
  }

  function reqOf(req, obj) {
    return { cluster: req.cluster, operation: req.operation, kind: req.kind, group: req.group || '', version: req.version, resource: req.resource, namespace: req.namespace,
      name: req.name, object: obj === undefined ? req.object : obj, oldObject: req.oldObject || null, user: req.user, dryRun: req.dryRun };
  }

  function nsObjectOf(c, r) {
    if (!r.namespace || !c) return null;
    var n = c.find('Namespace', null, r.namespace);
    return n ? U.clone(n) : null;
  }

  function requestOf(r) {
    var u = r.user || {};
    return { kind: { group: r.group || '', version: r.version, kind: r.kind }, resource: { group: r.group || '', version: r.version, resource: r.resource },
      name: r.name || ((r.object || {}).metadata || {}).name || '', namespace: r.namespace || '', operation: r.operation || 'CREATE',
      userInfo: { username: u.name || 'minikube-user', uid: '', groups: u.groups || [], extra: {} }, dryRun: !!r.dryRun };
  }

  function celScope(c, p, tr, exceptions, extra, fnOpts) {
    var r = tr.r, spec = p.spec || {};
    var vars = spec.variables || [];
    var b = { object: r.object || null, oldObject: r.oldObject || null, request: requestOf(r), namespaceObject: nsObjectOf(c, r), exceptions: exceptions || {}, authorizer: {} };
    Object.keys(extra || {}).forEach(function (k) { b[k] = extra[k]; });
    b.variables = new CEL.LazyMap(function (name) {
      var v = vars.filter(function (x) { return x.name === name; })[0];
      try { return CEL.evaluate(v.expression, b, fnOpts); }
      catch (e) { if (e instanceof CEL.CelError && !/^failed to load context/.test(e.message)) throw new CEL.CelError('failed to load context: ' + e.message); throw e; }
    }, vars.map(function (x) { return x.name; }));
    return b;
  }

  function oneLine(v) { return typeof v === 'string' && v.trim() !== '' && v.indexOf('\n') < 0; }

  function failureText(v, scope, fnOpts) {
    if (v.messageExpression) {
      try { var m = CEL.evaluate(v.messageExpression, scope, fnOpts); if (oneLine(m)) return m; } catch (e) { if (!(e instanceof CEL.CelError)) throw e; }
    }
    return v.message || ('failed expression: ' + String(v.expression || '').trim());
  }

  // PolicyException (policies.kyverno.io/v1): needs features.policyExceptions.enabled; it lives in the configured namespace.
  // INFERRED semantics: matchConditions decide which requests the exception skips (no conditions and no images/allowedValues = skips everything);
  // images and allowedValues are only exposed to expressions as exceptions.allowedImages and exceptions.allowedValues.
  function celExceptions(c, p, tr, extra, fnOpts) {
    var out = { skip: null, bindings: {} };
    var cfg = exceptionConfig(c);
    if (!cfg.enabled) return out;
    var now = c.now();
    c.all(CK.PolicyException, null).forEach(function (ex) {
      var sp = ex.spec || {}, ens = ex.metadata.namespace;
      if (cfg.namespace !== '*' && ens !== cfg.namespace) return;
      if (p.metadata.namespace && ens !== p.metadata.namespace) return;
      if (sp.expiresAt && Date.parse(sp.expiresAt) < now) return;
      if (!(sp.policyRefs || []).some(function (ref) { return ref.name === p.metadata.name && (!ref.kind || ref.kind === p.kind); })) return;
      var binds = (sp.images && sp.images.length) || (sp.allowedValues && sp.allowedValues.length);
      if (sp.images) out.bindings.allowedImages = (out.bindings.allowedImages || []).concat(sp.images);
      if (sp.allowedValues) out.bindings.allowedValues = (out.bindings.allowedValues || []).concat(sp.allowedValues);
      var mcs = sp.matchConditions || [];
      if (mcs.length) {
        var scope = celScope(c, p, tr, {}, extra, fnOpts);
        var hit = mcs.every(function (mc) { try { return CEL.evaluate(mc.expression, scope, fnOpts) === true; } catch (e) { if (!(e instanceof CEL.CelError)) throw e; return false; } });
        if (hit && !out.skip) out.skip = ex;
      } else if (!binds && !out.skip) out.skip = ex;
    });
    return out;
  }

  // Evaluate one policy against one target. opts: { extra, fnOpts, pre(scope) -> message | null }.
  // Returns { status: pass | fail | error | skip, message, exception }.
  function celCheck(c, p, tr, opts) {
    opts = opts || {};
    var spec = p.spec || {}, fp = spec.failurePolicy || 'Fail';
    var ex = celExceptions(c, p, tr, opts.extra, opts.fnOpts);
    if (ex.skip) return { status: 'skip', exception: ex.skip, message: 'rule is skipped due to policy exception: ' + ex.skip.metadata.namespace + '/' + ex.skip.metadata.name };
    var scope = celScope(c, p, tr, ex.bindings, opts.extra, opts.fnOpts);
    function problem(e) { return fp === 'Ignore' ? { status: 'skip', message: e.message } : { status: 'error', message: e.message }; }
    try {
      var mcs = spec.matchConditions || [];
      for (var i = 0; i < mcs.length; i++) {
        var m = CEL.evaluate(mcs[i].expression, scope, opts.fnOpts);
        if (typeof m !== 'boolean') throw new CEL.CelError('matchCondition "' + mcs[i].name + '" must evaluate to bool');
        if (!m) return { status: 'skip', message: '', unmatched: true };
      }
      if (opts.pre) { var pm = opts.pre(scope); if (pm) return { status: 'fail', message: pm }; }
      var vs = spec.validations || [];
      for (var j = 0; j < vs.length; j++) {
        var v = CEL.evaluate(vs[j].expression, scope, opts.fnOpts);
        if (typeof v !== 'boolean') throw new CEL.CelError('validation expression must evaluate to bool, got ' + CEL.typeName(v));
        if (!v) return { status: 'fail', message: failureText(vs[j], scope, opts.fnOpts) };
      }
      return { status: 'pass', message: '' };
    } catch (e) {
      if (e instanceof CEL.CelError) return problem(e);
      throw e;
    }
  }

  function recordCel(c, r, p, result, message, props) {
    var st = stateOf(c);
    var key = r.kind + '/' + (r.namespace || '') + '/' + (r.name || ((r.object || {}).metadata || {}).name);
    var entry = st.admissions[key] = st.admissions[key] || {};
    entry['cel|' + p.kind + '|' + celKey(p)] = { cel: true, policy: p, result: result, message: message, props: props, at: c.now() };
  }

  function celWebhookDown(req, p, type) {
    var info = CEL_INFO[p.kind] || CEL_INFO.ValidatingPolicy;
    return webhookDown(req, type, info.hook);
  }

  function celDenial(p, hookType, denials) {
    var info = CEL_INFO[p.kind];
    var fp = (p.spec || {}).failurePolicy === 'Ignore' ? 'ignore' : 'fail';
    return { allowed: false, status: { code: 400, reason: 'Unknown',
      message: 'admission webhook "' + info.hook + '.' + hookType + '.kyverno.svc-' + fp + '" denied the request: ' + denials.map(function (d) { return d.text; }).join('; ') } };
  }

  function admissionEnabled(p) { return ((((p.spec || {}).evaluation || {}).admission || {}).enabled) !== false; }
  function backgroundEnabled(p) { return ((((p.spec || {}).evaluation || {}).background || {}).enabled) !== false; }
  function actionsOf(p) { var a = (p.spec || {}).validationActions; return a && a.length ? a : ['Audit']; }

  function celApplies(c, req) {
    if (!c || req.operation === 'DELETE' || req.subresource) return false;
    return !filtered(stateOf(c), req.kind, req.namespace, req.name);
  }

  // Shared by ValidatingPolicy / NamespacedValidatingPolicy and ImageValidatingPolicy.
  function celValidate(req, kinds, hookType, optsFor) {
    var c = req.cluster;
    if (!celApplies(c, req)) return undefined;
    var policies = celPolicies(c, kinds, req.namespace).filter(admissionEnabled);
    if (!policies.length) return undefined;
    var r = reqOf(req), denials = [], warnings = [], first = null;
    for (var i = 0; i < policies.length; i++) {
      var p = policies[i], targets = celTargets(p, r);
      if (!targets.length) continue;
      if (!componentReady(c, 'admission-controller')) {
        if ((p.spec || {}).failurePolicy === 'Ignore') continue;
        return celWebhookDown(req, p, hookType);
      }
      var acts = actionsOf(p);
      for (var t = 0; t < targets.length; t++) {
        var tr = targets[t], opts = optsFor(p, tr);
        var res = celCheck(c, p, tr, opts);
        if (res.unmatched) continue;
        if (res.status === 'pass') { recordCel(c, r, p, 'pass', ''); continue; }
        if (res.status === 'skip') {
          if (res.exception) recordCel(c, r, p, 'skip', res.message, { exceptions: res.exception.metadata.name });
          continue;
        }
        var text = 'Policy ' + p.metadata.name + (res.status === 'error' ? ' error: ' : ' failed: ') + res.message;
        var tolerated = false;
        if (acts.indexOf('Deny') >= 0 && req.operation === 'UPDATE' && req.oldObject) {
          // Like the legacy engine: an UPDATE that was already failing before the change is not blocked.
          var oldTr = { r: Object.assign({}, tr.r, { object: tr.r.oldObject || (tr.via ? null : req.oldObject), oldObject: null }), via: tr.via };
          if (oldTr.r.object) { var old = celCheck(c, p, oldTr, optsFor(p, oldTr)); tolerated = old.status === 'fail' || old.status === 'error'; }
        }
        if (acts.indexOf('Deny') >= 0 && !tolerated) { denials.push({ p: p, text: text }); if (!first) first = p; continue; }
        if (acts.indexOf('Warn') >= 0) warnings.push(text);
        if (acts.indexOf('Audit') >= 0 || tolerated) recordCel(c, r, p, res.status === 'error' ? 'error' : 'fail', res.message);
      }
    }
    if (denials.length) { var d = celDenial(first, hookType, denials); if (warnings.length) d.warnings = warnings; return d; }
    return warnings.length ? { allowed: true, warnings: warnings } : undefined;
  }

  function vpolAdmit(req) {
    return celValidate(req, ['ValidatingPolicy', 'NamespacedValidatingPolicy'], 'validate', function () { return {}; });
  }

  /* ---------------- MutatingPolicy ---------------- */

  // Server-side-apply style merge for the ApplyConfiguration patch type: maps merge, lists of objects merge by
  // their merge key (containers by name, ports by containerPort/protocol, ...), every other list is replaced.
  var MERGE_KEYS = { containers: ['name'], initContainers: ['name'], ephemeralContainers: ['name'], volumes: ['name'], env: ['name'], imagePullSecrets: ['name'],
    volumeMounts: ['mountPath'], volumeDevices: ['devicePath'], ports: ['containerPort', 'protocol'], topologySpreadConstraints: ['topologyKey', 'whenUnsatisfiable'] };

  function mergeApply(dst, src, field) {
    if (isObj(src) && isObj(dst)) {
      Object.keys(src).forEach(function (k) { dst[k] = k in dst ? mergeApply(dst[k], src[k], k) : U.clone(src[k]); });
      return dst;
    }
    if (Array.isArray(src) && Array.isArray(dst) && MERGE_KEYS[field]) {
      var keys = MERGE_KEYS[field];
      var same = function (a, b) { return keys.every(function (k) { var x = a[k], y = b[k]; if (k === 'protocol') { x = x || 'TCP'; y = y || 'TCP'; } return x === y; }); };
      src.forEach(function (item) {
        var i = isObj(item) ? dst.findIndex(function (d) { return isObj(d) && same(d, item); }) : -1;
        if (i >= 0) dst[i] = mergeApply(dst[i], item, null); else dst.push(U.clone(item));
      });
      return dst;
    }
    return U.clone(src);
  }

  function pointerParts(path) {
    if (typeof path !== 'string' || (path !== '' && path[0] !== '/')) throw new Error('JSON Pointer must start with "/": ' + JSON.stringify(path));
    return path === '' ? [] : path.slice(1).split('/').map(function (s) { return s.replace(/~1/g, '/').replace(/~0/g, '~'); });
  }

  // RFC 6902 on a JS value; returns the (possibly replaced) document. Errors mimic evanphx/json-patch.
  function applyJsonPatch(doc, ops) {
    ops.forEach(function (op) {
      var parts = pointerParts(op.path), last = parts.pop(), parent = doc, i;
      var missing = function () { return new Error(op.op + ' operation does not apply: doc is missing path: "' + op.path + '": missing value'); };
      for (i = 0; i < parts.length; i++) {
        parent = Array.isArray(parent) ? parent[Number(parts[i])] : (parent || {})[parts[i]];
        if (parent === undefined || parent === null || typeof parent !== 'object') throw missing();
      }
      if (op.op === 'test') {
        if (!CEL.equals(Array.isArray(parent) ? parent[Number(last)] : parent[last], op.value)) throw new Error('testing value ' + op.path + ' failed: test failed');
        return;
      }
      if (op.op === 'copy' || op.op === 'move') {
        var from = pointerParts(op.from), fl = from.pop(), fp = doc;
        from.forEach(function (k) { fp = fp && fp[k]; });
        if (!fp || fp[fl] === undefined) throw new Error(op.op + ' operation does not apply: doc is missing from path: "' + op.from + '"');
        var val = U.clone(fp[fl]);
        if (op.op === 'move') { if (Array.isArray(fp)) fp.splice(Number(fl), 1); else delete fp[fl]; }
        op = { op: 'add', path: op.path, value: val };
      }
      if (op.path === '' ) { doc = U.clone(op.value); return; }
      if (Array.isArray(parent)) {
        var idx = last === '-' ? parent.length : Number(last);
        if (op.op === 'add') { if (!(idx >= 0 && idx <= parent.length)) throw missing(); parent.splice(idx, 0, U.clone(op.value)); }
        else if (op.op === 'replace') { if (!(idx >= 0 && idx < parent.length)) throw missing(); parent[idx] = U.clone(op.value); }
        else if (op.op === 'remove') { if (!(idx >= 0 && idx < parent.length)) throw missing(); parent.splice(idx, 1); }
        else throw new Error('Unexpected kind: ' + op.op);
      } else if (op.op === 'add') parent[last] = U.clone(op.value);
      else if (op.op === 'replace') { if (!(last in parent)) throw missing(); parent[last] = U.clone(op.value); }
      else if (op.op === 'remove') { if (!(last in parent)) throw missing(); delete parent[last]; }
      else throw new Error('Unexpected kind: ' + op.op);
    });
    return doc;
  }

  function mutatingCelAdmit(req) {
    var c = req.cluster;
    if (!celApplies(c, req)) return undefined;
    var policies = celPolicies(c, ['MutatingPolicy'], req.namespace).filter(admissionEnabled);
    if (!policies.length) return undefined;
    var obj = U.clone(req.object), changed = false;
    for (var i = 0; i < policies.length; i++) {
      var p = policies[i], spec = p.spec || {}, fp = spec.failurePolicy || 'Fail';
      var targets = celTargets(p, reqOf(req, obj));
      if (!targets.length) continue;
      if (!componentReady(c, 'admission-controller')) { if (fp === 'Ignore') continue; return celWebhookDown(req, p, 'mutate'); }
      for (var t = 0; t < targets.length; t++) {
        var tr = targets[t];
        var view = tr.via ? tr.r.object : obj;
        try {
          var skip = false;
          var ex = celExceptions(c, p, tr, null, null);
          if (ex.skip) continue;
          (spec.matchConditions || []).forEach(function (mc) {
            var s0 = celScope(c, p, { r: Object.assign({}, tr.r, { object: view }), via: tr.via }, ex.bindings);
            if (CEL.evaluate(mc.expression, s0) !== true) skip = true;
          });
          if (skip) continue;
          (spec.mutations || []).forEach(function (m) {
            var scope = celScope(c, p, { r: Object.assign({}, tr.r, { object: view }), via: tr.via }, ex.bindings);
            if (m.patchType === 'JSONPatch' || (!m.patchType && m.jsonPatch)) {
              var ops = CEL.toJS(CEL.evaluate(((m.jsonPatch || {}).expression) || '[]', scope));
              if (!Array.isArray(ops)) throw new CEL.CelError('JSONPatch expression must return a list of JSONPatch objects');
              view = applyJsonPatch(view, ops);
            } else {
              var cfg = CEL.toJS(CEL.evaluate(((m.applyConfiguration || {}).expression) || 'Object{}', scope));
              if (!isObj(cfg)) throw new CEL.CelError('ApplyConfiguration expression must return an object');
              view = mergeApply(view, cfg, null);
            }
          });
        } catch (e) {
          if (e instanceof CEL.CelError || e instanceof Error) {
            if (fp === 'Ignore') continue;
            return { allowed: false, status: { code: 400, reason: 'Unknown',
              message: 'admission webhook "' + CEL_INFO.MutatingPolicy.hook + '.mutate.kyverno.svc-fail" denied the request: Policy ' + p.metadata.name + ' error: ' + e.message } };
          }
          throw e;
        }
        if (tr.via) obj = writeView(obj, tr.via.path, view); else obj = view;
        changed = true;
      }
    }
    return changed ? { allowed: true, object: obj } : undefined;
  }

  /* ---------------- ImageValidatingPolicy ---------------- */

  var IMAGE_LISTS = ['containers', 'initContainers', 'ephemeralContainers'];

  function normalizedImage(ref) {
    var pr = KS.images.parseRef(ref);
    return pr.error ? ref : pr.full + (pr.digest ? '@' + pr.digest : ':' + (pr.tag || 'latest'));
  }

  function imageSelected(p, image) {
    var refs = (p.spec || {}).matchImageReferences || [];
    return refs.some(function (m) {
      if (m.glob) return T.wildcard(m.glob, image) || T.wildcard(m.glob, normalizedImage(image)) || T.wildcard(m.glob, image.replace(/@sha256:.*$/, ''));
      if (m.expression) {
        try { return CEL.evaluate(m.expression, { image: CEL.evaluate('image(s)', { s: image }) }) === true; } catch (e) { if (e instanceof CEL.CelError) return false; throw e; }
      }
      return false;
    });
  }

  function keylessMatches(kl, sig) {
    return (kl.identities || []).some(function (id) {
      var subj = id.subject ? T.wildcard(id.subject, sig.identity || '') : id.subjectRegExp ? new RegExp(id.subjectRegExp).test(sig.identity || '') : false;
      var iss = id.issuer ? T.wildcard(id.issuer, sig.issuer || '') : id.issuerRegExp ? new RegExp(id.issuerRegExp).test(sig.issuer || '') : false;
      return subj && iss;
    });
  }

  function attestorVerifies(att, artifacts) {
    var co = (att || {}).cosign || {};
    if (co.keyless) return artifacts.some(function (a) { return a.keyless && keylessMatches(co.keyless, a); });
    if (co.key && co.key.data) {
      var id = KS.cosign ? KS.cosign.keyIdOf(co.key.data) : co.key.data;
      return artifacts.some(function (a) { return !a.keyless && a.keyId === id; });
    }
    return false;
  }

  // verifyImageSignatures(image, [attestors.x]) -> how many of the listed attestors verified a signature on the image.
  // It reads the same registry and signature store the cosign simulator writes.
  function imageFunctions(c) {
    var reg = KS.registry.forCluster(c);
    function artifactsOf(image) { var res = reg.resolve(image); return res ? reg.artifacts(res.digest) : []; }
    function listArg(fn, a, i) { if (!Array.isArray(a[i])) throw new CEL.CelError('found no matching overload for \'' + fn + '\' applied to \'(' + a.map(CEL.typeName).join(', ') + ')\''); return a[i]; }
    return {
      verifyImageSignatures: function (a) {
        if (typeof a[0] !== 'string') throw new CEL.CelError('found no matching overload for \'verifyImageSignatures\' applied to \'(' + a.map(CEL.typeName).join(', ') + ')\'');
        var sigs = artifactsOf(a[0]).filter(function (x) { return x.kind === 'signature'; });
        return listArg('verifyImageSignatures', a, 1).filter(function (att) { return attestorVerifies(att, sigs); }).length;
      },
      verifyAttestationSignatures: function (a) {
        var type = ((a[1] || {}).intoto || {}).type;
        var atts = artifactsOf(a[0]).filter(function (x) { return x.kind === 'attestation' && x.predicateType === type; });
        return listArg('verifyAttestationSignatures', a, 2).filter(function (att) { return attestorVerifies(att, atts); }).length;
      },
      extractPayload: function (a) {
        var type = ((a[1] || {}).intoto || {}).type;
        var hit = artifactsOf(a[0]).filter(function (x) { return x.kind === 'attestation' && x.predicateType === type; })[0];
        if (!hit) throw new CEL.CelError('no attestation of type ' + type + ' found for ' + a[0]);
        return { predicateType: hit.predicateType, predicate: hit.predicate };
      },
    };
  }

  function mapByName(list) { var o = {}; (list || []).forEach(function (x) { o[x.name] = x; }); return o; }

  function ivpolOpts(c, p, tr) {
    var view = tr.r.object || {}, images = { containers: [], initContainers: [], ephemeralContainers: [] };
    IMAGE_LISTS.forEach(function (k) { (((view.spec || {})[k]) || []).forEach(function (ct) { if (ct.image && imageSelected(p, ct.image)) images[k].push(ct.image); }); });
    var vc = (p.spec || {}).validationConfigurations || {};
    return {
      extra: { images: images, attestors: mapByName((p.spec || {}).attestors), attestations: mapByName((p.spec || {}).attestations) },
      fnOpts: { functions: imageFunctions(c) },
      pre: function () {
        if (vc.verifyDigest === false) return null;
        var bare = [].concat(images.containers, images.initContainers, images.ephemeralContainers).filter(function (i) { return i.indexOf('@sha256:') < 0; })[0];
        return bare ? 'missing digest for ' + bare : null;
      },
    };
  }

  function ivpolAdmit(req) {
    var c = req.cluster;
    return celValidate(req, ['ImageValidatingPolicy'], 'validate', function (p, tr) { return ivpolOpts(c, p, tr); });
  }

  // mutateDigest (on by default): rewrite image tags to digests before validation, like the mutating webhook ivpol.mutate.kyverno.svc.
  function ivpolMutate(req) {
    var c = req.cluster;
    if (!celApplies(c, req)) return undefined;
    var policies = celPolicies(c, ['ImageValidatingPolicy'], req.namespace).filter(admissionEnabled);
    if (!policies.length) return undefined;
    var reg = KS.registry.forCluster(c), obj = U.clone(req.object), changed = false;
    policies.forEach(function (p) {
      var vc = (p.spec || {}).validationConfigurations || {};
      if (vc.mutateDigest === false) return;
      celTargets(p, reqOf(req, obj)).forEach(function (tr) {
        var view = tr.via ? tr.r.object : obj, touched = false;
        IMAGE_LISTS.forEach(function (k) {
          (((view.spec || {})[k]) || []).forEach(function (ct) {
            if (!ct.image || ct.image.indexOf('@sha256:') >= 0 || !imageSelected(p, ct.image)) return;
            var res = reg.resolve(ct.image);
            if (!res) return;
            // Keeps the tag next to the digest (repo:tag@sha256:...), as the legacy engine did. Kyverno 1.20 most likely drops the tag
            // (repo@sha256:...), but the simulated kubelet cannot pull a digest-only reference yet.
            ct.image = ct.image + '@' + res.digest;
            touched = true;
          });
        });
        if (touched) { if (tr.via) obj = writeView(obj, tr.via.path, view); changed = true; }
      });
    });
    if (!changed) return undefined;
    return { allowed: true, object: obj };
  }

  /* ---------------- policy objects: defaults and validation ---------------- */

  function celPolicyDefaults(req) {
    if (CEL_POLICY_KINDS.indexOf(req.kind) < 0 || req.def.group !== 'policies.kyverno.io' || req.operation === 'DELETE' || req.subresource) return undefined;
    var o = U.clone(req.object), spec = o.spec = o.spec || {};
    // CRD defaults (INFERRED from the documented defaults: admission and background evaluation on, Kubernetes mode, failurePolicy Fail).
    spec.evaluation = spec.evaluation || {};
    spec.evaluation.admission = Object.assign({ enabled: true }, spec.evaluation.admission);
    if (req.kind !== 'MutatingPolicy' && req.kind !== 'GeneratingPolicy' && req.kind !== 'DeletingPolicy') spec.evaluation.background = Object.assign({ enabled: true }, spec.evaluation.background);
    spec.evaluation.mode = spec.evaluation.mode || 'Kubernetes';
    if (req.kind !== 'GeneratingPolicy' && req.kind !== 'DeletingPolicy' && !spec.failurePolicy) spec.failurePolicy = 'Fail';
    return { allowed: true, object: o };
  }

  function invalidPolicy(req, errs) {
    return { allowed: false, status: { code: 422, reason: 'Invalid', message: req.kind + '.policies.kyverno.io "' + req.name + '" is invalid: ' + errs.join(', '),
      details: { name: req.name, group: 'policies.kyverno.io', kind: req.kind } } };
  }

  function celCompile(errs, path, expr, names, funcs) {
    if (typeof expr !== 'string' || !expr.trim()) { errs.push(path + ': Required value: expression is required'); return; }
    var e = CEL.check(expr, names, funcs);
    if (e) errs.push(path + ': Invalid value: ' + JSON.stringify(expr) + ': compilation failed: ' + e.compileMessage(expr));
  }

  function validateCelPolicy(req) {
    var kind = req.kind, p = req.object, spec = p.spec || {}, errs = [];
    if (CEL_POLICY_KINDS.indexOf(kind) < 0 || req.def.group !== 'policies.kyverno.io' || req.operation === 'DELETE' || req.subresource) return undefined;
    var ivp = kind === 'ImageValidatingPolicy';
    var names = CEL_NAMES.concat(ivp ? IVPOL_NAMES : []), funcs = ivp ? IVPOL_FUNCS : [];
    if (kind === 'GeneratingPolicy' || kind === 'DeletingPolicy') return undefined;
    if (!(spec.matchConstraints && (spec.matchConstraints.resourceRules || []).length)) errs.push('spec.matchConstraints.resourceRules: Required value: at least one resource rule is required');
    (spec.matchConstraints && spec.matchConstraints.resourceRules || []).forEach(function (rr, i) {
      ['apiGroups', 'apiVersions', 'resources'].forEach(function (f) { if (!rr[f] || !rr[f].length) errs.push('spec.matchConstraints.resourceRules[' + i + '].' + f + ': Required value: ' + f + ' must be specified'); });
    });
    var acts = spec.validationActions;
    if (kind !== 'MutatingPolicy') {
      (acts || []).forEach(function (a, i) {
        if (['Deny', 'Audit', 'Warn'].indexOf(a) < 0) errs.push('spec.validationActions[' + i + ']: Unsupported value: ' + JSON.stringify(a) + ': supported values: "Audit", "Deny", "Warn"');
      });
      if (acts && acts.indexOf('Deny') >= 0 && acts.indexOf('Warn') >= 0) errs.push('spec.validationActions: Invalid value: ["Deny","Warn"]: Deny and Warn may not be used together');
      if (acts && acts.length !== acts.filter(function (a, i) { return acts.indexOf(a) === i; }).length) errs.push('spec.validationActions: Duplicate value: ' + JSON.stringify(acts));
      if (!(spec.validations || []).length) errs.push('spec.validations: Required value: at least one validation is required');
    } else if (!(spec.mutations || []).length) errs.push('spec.mutations: Required value: at least one mutation is required');
    if (spec.failurePolicy !== undefined && ['Fail', 'Ignore'].indexOf(spec.failurePolicy) < 0) errs.push('spec.failurePolicy: Unsupported value: ' + JSON.stringify(spec.failurePolicy) + ': supported values: "Fail", "Ignore"');
    if (ivp && !(spec.matchImageReferences || []).length) errs.push('spec.matchImageReferences: Required value: at least one image reference matcher is required');
    (spec.matchConditions || []).forEach(function (m, i) { celCompile(errs, 'spec.matchConditions[' + i + '].expression', m.expression, names, funcs); });
    var vnames = names.slice();
    (spec.variables || []).forEach(function (v, i) { celCompile(errs, 'spec.variables[' + i + '].expression', v.expression, vnames, funcs); });
    (spec.validations || []).forEach(function (v, i) {
      celCompile(errs, 'spec.validations[' + i + '].expression', v.expression, names, funcs);
      if (v.messageExpression) celCompile(errs, 'spec.validations[' + i + '].messageExpression', v.messageExpression, names, funcs);
    });
    (spec.mutations || []).forEach(function (m, i) {
      if (['ApplyConfiguration', 'JSONPatch'].indexOf(m.patchType) < 0) { errs.push('spec.mutations[' + i + '].patchType: Unsupported value: ' + JSON.stringify(m.patchType) + ': supported values: "ApplyConfiguration", "JSONPatch"'); return; }
      var ex = m.patchType === 'JSONPatch' ? (m.jsonPatch || {}).expression : (m.applyConfiguration || {}).expression;
      celCompile(errs, 'spec.mutations[' + i + '].' + (m.patchType === 'JSONPatch' ? 'jsonPatch' : 'applyConfiguration') + '.expression', ex, names, funcs);
    });
    // The wording of these errors is approximate: they are modelled on the Kubernetes API server's CRD and CEL messages.
    return errs.length ? invalidPolicy(req, errs) : undefined;
  }

  // PolicyException needs the feature switched on (chart values features.policyExceptions.*); the wording is approximate.
  function exceptionAdmit(req) {
    var c = req.cluster;
    if (req.kind !== 'PolicyException' || req.def.group !== 'policies.kyverno.io' || req.operation === 'DELETE' || req.subresource) return undefined;
    var sp = (req.object || {}).spec || {}, errs = [];
    if (!(sp.policyRefs || []).length) errs.push('spec.policyRefs: Required value: at least one policy reference is required');
    (sp.policyRefs || []).forEach(function (r, i) {
      if (!r.name) errs.push('spec.policyRefs[' + i + '].name: Required value');
      if (!r.kind) errs.push('spec.policyRefs[' + i + '].kind: Required value');
    });
    (sp.matchConditions || []).forEach(function (m, i) { celCompile(errs, 'spec.matchConditions[' + i + '].expression', m.expression, CEL_NAMES, []); });
    if (errs.length) return invalidPolicy(req, errs);
    var cfg = exceptionConfig(c);
    if (!cfg.enabled) return { allowed: true, warnings: ['PolicyException resources would not be processed until it is enabled (features.policyExceptions.enabled=true)'] };
    if (cfg.namespace !== '*' && cfg.namespace !== req.namespace) {
      return { allowed: false, status: { code: 400, reason: 'Unknown', message: 'admission webhook "kyverno-svc.' + stateOf(c).ns + '.svc" denied the request: PolicyException resource namespace must match the defined namespace.' } };
    }
    return undefined;
  }

  // On 1.20 the legacy kinds are accepted with a deprecation warning (from the CRD's deprecationWarning).
  var LEGACY_KINDS = { ClusterPolicy: 1, Policy: 1, CleanupPolicy: 1, ClusterCleanupPolicy: 1, PolicyException: 1 };

  /* =====================================================================
   * Controllers: policy status, webhooks, background reports, generate
   * ===================================================================== */

  function ruleCounts(policy) {
    var c = { generate: 0, mutate: 0, validate: 0, verifyimages: 0 };
    ((policy.spec || {}).rules || []).forEach(function (r) { var t = ruleType(r); if (t) c[t === 'verifyImages' ? 'verifyimages' : t] += 1; });
    return c;
  }

  function autogenStatus(policy) {
    return expandRules(policy).filter(function (er) { return er.via; }).map(function (er) {
      var r = U.clone(er.rule);
      r.name = er.name;
      r.match = { any: [{ resources: { kinds: er.kinds } }] };
      return r;
    });
  }

  var UNSUPPORTED_MESSAGE = 'policy is not enforced: legacy kyverno.io policies are no longer supported, migrate to policies.kyverno.io (see ' + LEGACY_MIGRATION_URL + ')';

  function syncPolicyStatus(c) {
    var unsupported = appMinor(installedApp(c)) >= 120;
    var now = U.isoTime(c.now());
    var legacy = c.all('ClusterPolicy', null).concat(c.all('Policy', null));
    // kyverno-init writes this single condition on every legacy kind in 1.20 (cmd/kyverno-init/legacy_status.go).
    if (unsupported) legacy = legacy.concat(c.all('CleanupPolicy', null), c.all('ClusterCleanupPolicy', null));
    legacy.forEach(function (p) {
      var prev = p.status || {};
      var ready = (prev.conditions || []).filter(function (x) { return x.type === 'Ready'; })[0];
      var desired;
      if (unsupported) {
        var same = ready && ready.status === 'False' && ready.reason === 'Unsupported';
        desired = Object.assign({}, prev, { conditions: [{ lastTransitionTime: same ? ready.lastTransitionTime : now, message: UNSUPPORTED_MESSAGE, reason: 'Unsupported', status: 'False', type: 'Ready' }], ready: false });
      } else if (p.kind === 'CleanupPolicy' || p.kind === 'ClusterCleanupPolicy') {
        return;
      } else {
        var auto = autogenStatus(p);
        desired = {
          autogen: auto.length ? { rules: auto } : {},
          conditions: [{ lastTransitionTime: ready && ready.status === 'True' ? ready.lastTransitionTime : now, message: 'Ready', reason: 'Succeeded', status: 'True', type: 'Ready' }],
          ready: true, rulecount: ruleCounts(p), validatingadmissionpolicy: { generated: false, message: '' },
        };
      }
      if (U.deepEqual(prev, desired)) return;
      p.status = desired;
      c.update(p, { subresource: 'status' });
    });
    CEL_POLICY_KINDS.forEach(function (kind) {
      c.all(CK[kind], null).forEach(function (p) {
        var prev = p.status || {};
        var cs = prev.conditionStatus || {};
        var rd = (cs.conditions || []).filter(function (x) { return x.type === 'Ready'; })[0];
        var desired = { conditionStatus: { conditions: [{ lastTransitionTime: rd && rd.status === 'True' ? rd.lastTransitionTime : now, message: 'Ready', reason: 'Succeeded', status: 'True', type: 'Ready' }], ready: true } };
        if (U.deepEqual(prev, desired)) return;
        p.status = desired;
        c.update(p, { subresource: 'status' });
      });
    });
  }

  function webhookConfigs(ns) {
    var labels = { 'webhook.kyverno.io/managed-by': 'kyverno' };
    var svc = function (path) { return { service: { name: 'kyverno-svc', namespace: ns, path: path, port: 443 }, caBundle: U.b64encode('-----BEGIN CERTIFICATE-----kyverno-ca-----END CERTIFICATE-----') }; };
    var hook = function (name, path, policy) {
      return { name: name, clientConfig: svc(path), failurePolicy: policy || 'Fail', matchPolicy: 'Equivalent', sideEffects: 'NoneOnDryRun', timeoutSeconds: 10, admissionReviewVersions: ['v1'],
        namespaceSelector: { matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'NotIn', values: [ns] }] },
        rules: [{ apiGroups: ['*'], apiVersions: ['*'], operations: ['CREATE', 'UPDATE', 'DELETE', 'CONNECT'], resources: ['*/*'], scope: '*' }] };
    };
    var v = function (name, hooks) { return { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingWebhookConfiguration', metadata: { name: name, labels: labels }, webhooks: hooks }; };
    var m = function (name, hooks) { return { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'MutatingWebhookConfiguration', metadata: { name: name, labels: labels }, webhooks: hooks }; };
    return [
      v('kyverno-cleanup-validating-webhook-cfg', [hook('kyverno-cleanup-controller.kyverno.svc', '/validate')]),
      v('kyverno-exception-validating-webhook-cfg', [hook('kyverno-svc.kyverno.svc', '/exceptionvalidate')]),
      v('kyverno-global-context-validating-webhook-cfg', [hook('kyverno-svc.kyverno.svc', '/globalcontextvalidate')]),
      v('kyverno-policy-validating-webhook-cfg', [hook('validate-policy.kyverno.svc', '/policyvalidate')]),
      v('kyverno-resource-validating-webhook-cfg', [hook('validate.kyverno.svc-fail', '/validate/fail'), hook('validate.kyverno.svc-ignore', '/validate/ignore', 'Ignore')]),
      v('kyverno-ttl-validating-webhook-cfg', [hook('kyverno-cleanup-controller.kyverno.svc', '/validate/ttl')]),
      m('kyverno-policy-mutating-webhook-cfg', [hook('mutate-policy.kyverno.svc', '/policymutate')]),
      m('kyverno-resource-mutating-webhook-cfg', [hook('mutate.kyverno.svc-fail', '/mutate/fail'), hook('mutate.kyverno.svc-ignore', '/mutate/ignore', 'Ignore')]),
      m('kyverno-verify-mutating-webhook-cfg', [hook('monitor-webhooks.kyverno.svc', '/verifymutate', 'Ignore')]),
    ];
  }

  function syncWebhooks(c, st) {
    var deps = c.all('Deployment', null, 'app.kubernetes.io/part-of=kyverno,app.kubernetes.io/component=admission-controller');
    var ready = deps.filter(function (d) { return (d.status || {}).readyReplicas >= 1; })[0];
    if (ready && !st.webhooks) {
      st.ns = ready.metadata.namespace;
      webhookConfigs(st.ns).forEach(function (o) { if (!c.find(o.kind, null, o.metadata.name)) c.create(o); });
      st.webhooks = true;
    } else if (!deps.length && st.webhooks) {
      webhookConfigs(st.ns).forEach(function (o) { if (c.find(o.kind, null, o.metadata.name)) c.delete(o.kind, null, o.metadata.name, {}); });
      st.webhooks = false;
    }
  }

  var REPORT_KINDS = { Pod: 'v1', Deployment: 'apps/v1', StatefulSet: 'apps/v1', DaemonSet: 'apps/v1', Job: 'batch/v1', CronJob: 'batch/v1', ReplicationController: 'v1',
    Service: 'v1', ConfigMap: 'v1', Secret: 'v1', Namespace: 'v1', Ingress: 'networking.k8s.io/v1', NetworkPolicy: 'networking.k8s.io/v1', ServiceAccount: 'v1',
    Role: 'rbac.authorization.k8s.io/v1', RoleBinding: 'rbac.authorization.k8s.io/v1', ClusterRole: 'rbac.authorization.k8s.io/v1', ClusterRoleBinding: 'rbac.authorization.k8s.io/v1',
    PersistentVolumeClaim: 'v1', HorizontalPodAutoscaler: 'autoscaling/v2' };

  function policyMeta(p, key) { return ((p.metadata || {}).annotations || {})['policies.kyverno.io/' + key]; }

  // Results for one resource against background-enabled validate rules (plus recorded admission results).
  function evaluateResource(c, obj, policies, exceptions, st) {
    var ctx = { cluster: c, operation: 'CREATE', user: null };
    var results = [];
    policies.forEach(function (p) {
      var background = (p.spec || {}).background !== false;
      expandRules(p).forEach(function (er) {
        var type = ruleType(er.rule);
        if (type !== 'validate' && type !== 'verifyImages') return;
        var key = obj.kind + '/' + (obj.metadata.namespace || '') + '/' + obj.metadata.name;
        var rec = st && st.admissions[key] && st.admissions[key][policyKey(p) + '|' + er.name];
        if (!background || type === 'verifyImages') {
          if (rec && rec.result !== 'pass') results.push(resultEntry(c, p, er.name, rec.result, rec.message));
          else if (rec) results.push(resultEntry(c, p, er.name, 'pass', rec.message));
          return;
        }
        var s = ruleApplies(er, obj, ctx);
        if (!s) return;
        var ex = exceptionFor(exceptions, p, er.name, obj, ctx);
        if (ex) { results.push(resultEntry(c, p, er.name, 'skip', 'rule ' + er.name + ' skipped due to policy exception ' + ex.metadata.namespace + '/' + ex.metadata.name)); return; }
        var r = runValidate(p, er, s, ctx);
        if (r.status === 'skip' && /not supported/.test(r.message)) return;
        results.push(resultEntry(c, p, er.name, r.status, r.message));
      });
    });
    return results;
  }

  function resultEntry(c, p, rule, result, message) {
    var e = { message: message, policy: policyKey(p), result: result, rule: rule, scored: true, source: 'kyverno', timestamp: { nanos: 0, seconds: Math.floor(c.now() / 1000) } };
    var sev = policyMeta(p, 'severity'), cat = policyMeta(p, 'category');
    if (cat) e.category = cat;
    if (sev) e.severity = sev;
    return e;
  }

  function summaryOf(results) {
    var s = { error: 0, fail: 0, pass: 0, skip: 0, warn: 0 };
    results.forEach(function (r) { s[r.result] = (s[r.result] || 0) + 1; });
    return s;
  }

  function sameResults(a, b) {
    var strip = function (l) { return (l || []).map(function (r) { return r.policy + '|' + r.rule + '|' + r.result + '|' + r.message; }).sort().join('\n'); };
    return strip(a) === strip(b);
  }

  /* ---- reports for the CEL policies ---- */

  function celEntry(c, p, result, message, props) {
    var e = { policy: celKey(p), result: result, scored: true, source: CEL_INFO[p.kind].source, timestamp: { nanos: 0, seconds: Math.floor(c.now() / 1000) } };
    if (result === 'skip' && props && props.exceptions) e.rule = 'exception';
    if (message) e.message = message;
    if (props) e.properties = props;
    var sev = policyMeta(p, 'severity'), cat = policyMeta(p, 'category');
    if (cat) e.category = cat;
    if (sev) e.severity = sev;
    return e;
  }

  // Kinds a CEL policy reports on: the plurals in its matchConstraints, plus the pod controllers autogen covers.
  function celReportKinds(c, p) {
    var out = {}, spec = p.spec || {};
    var byPlural = function (pl) { var d = c.kinds.all().filter(function (x) { return x.plural === pl && REPORT_KINDS[x.kind]; })[0]; return d ? d.kind : null; };
    var rules = (spec.matchConstraints || {}).resourceRules || [];
    rules.forEach(function (rr) {
      (rr.resources || []).forEach(function (pl) {
        if (pl === '*' || pl === '*/*') Object.keys(REPORT_KINDS).forEach(function (k) { out[k] = 1; });
        else { var k = byPlural(pl); if (k) out[k] = 1; }
        if (pl === 'pods' && (rr.apiGroups || []).concat('').indexOf('') >= 0) autogenControllers(spec).forEach(function (pc) { if (CONTROLLERS[pc]) out[CONTROLLERS[pc].kind] = 1; });
      });
    });
    return Object.keys(out);
  }

  function celResults(c, obj, st) {
    var results = [], ns = obj.metadata.namespace, def = c._defFor(obj);
    if (!def) return results;
    var key = obj.kind + '/' + (ns || '') + '/' + obj.metadata.name;
    var recs = (st.admissions[key]) || {};
    var r = { cluster: c, operation: 'CREATE', kind: obj.kind, group: def.group || '', version: def.version, resource: def.plural, namespace: ns, name: obj.metadata.name, object: obj, oldObject: null, user: null };
    celPolicies(c, ['ValidatingPolicy', 'NamespacedValidatingPolicy', 'ImageValidatingPolicy'], ns).forEach(function (p) {
      var rec = recs['cel|' + p.kind + '|' + celKey(p)];
      var admissionProps = function (x) { return Object.assign({ process: 'admission review' }, x || {}); };
      if (p.kind === 'ImageValidatingPolicy' || !backgroundEnabled(p)) {
        if (rec) results.push(celEntry(c, p, rec.result, rec.message, admissionProps(rec.props)));
        return;
      }
      var tr = celTargets(p, r, true)[0];
      if (!tr) return;
      var res = celCheck(c, p, tr, {});
      if (res.unmatched) return;
      var acts = actionsOf(p);
      if (res.status === 'skip') { if (res.exception) results.push(celEntry(c, p, 'skip', res.message, { exceptions: res.exception.metadata.name, process: 'background scan' })); return; }
      var result = res.status === 'pass' ? 'pass' : res.status === 'error' ? 'error' : (acts.indexOf('Audit') >= 0 || acts.indexOf('Deny') >= 0 ? 'fail' : 'warn');
      results.push(celEntry(c, p, result, res.message, { process: 'background scan' }));
    });
    return results;
  }

  function syncReports(c, st) {
    var policies = legacyEnforced(c) ? c.all('ClusterPolicy', null).concat(c.all('Policy', null)).sort(byName) : [];
    var exceptions = legacyExceptions(c);
    var kinds = {};
    celPolicies(c, ['ValidatingPolicy', 'NamespacedValidatingPolicy', 'ImageValidatingPolicy'], '*').forEach(function (p) {
      celReportKinds(c, p).forEach(function (k) { kinds[k] = 1; });
    });
    policies.forEach(function (p) {
      expandRules(p).forEach(function (er) {
        var t = ruleType(er.rule);
        if (t !== 'validate' && t !== 'verifyImages') return;
        (er.via ? er.kinds : ruleKinds(er.rule)).forEach(function (k) { if (k === '*') Object.keys(REPORT_KINDS).forEach(function (x) { kinds[x] = 1; }); else if (REPORT_KINDS[k]) kinds[k] = 1; });
      });
    });
    var seen = {};
    Object.keys(kinds).forEach(function (kind) {
      c.all(kind, null).forEach(function (obj) {
        var md = obj.metadata;
        if (md.deletionTimestamp || filtered(st, kind, md.namespace, md.name)) return;
        var relevant = policies.filter(function (p) { return p.kind === 'ClusterPolicy' || p.metadata.namespace === md.namespace; });
        var results = evaluateResource(c, obj, relevant, exceptions, st).concat(celResults(c, obj, st));
        var namespaced = !!md.namespace;
        var rkind = namespaced ? 'PolicyReport' : 'ClusterPolicyReport';
        seen[md.uid] = true;
        var existing = c.find(rkind, namespaced ? md.namespace : null, md.uid);
        if (!results.length) { if (existing) c.delete(rkind, namespaced ? md.namespace : null, md.uid, {}); return; }
        if (existing && sameResults(existing.results, results)) return;
        var report = {
          apiVersion: 'wgpolicyk8s.io/v1alpha2', kind: rkind,
          metadata: { name: md.uid, labels: { 'app.kubernetes.io/managed-by': 'kyverno' },
            ownerReferences: [{ apiVersion: obj.apiVersion || REPORT_KINDS[kind], kind: kind, name: md.name, uid: md.uid }] },
          scope: { apiVersion: obj.apiVersion || REPORT_KINDS[kind], kind: kind, name: md.name, uid: md.uid },
          results: results, summary: summaryOf(results),
        };
        if (namespaced) { report.metadata.namespace = md.namespace; report.scope.namespace = md.namespace; }
        if (existing) { report.metadata = Object.assign({}, existing.metadata, { labels: report.metadata.labels }); c.update(report); } else c.create(report);
      });
    });
    // Reports of resources that no policy covers any more (a policy was deleted, or stopped being enforced).
    ['PolicyReport', 'ClusterPolicyReport'].forEach(function (rk) {
      c.all(rk, null, 'app.kubernetes.io/managed-by=kyverno').forEach(function (r) { if (!seen[r.metadata.name]) c.delete(rk, r.metadata.namespace || null, r.metadata.name, {}); });
    });
  }

  function runGenerate(c, st) {
    var keep = [];
    st.pending.forEach(function (item) {
      if (c.now() - item.at < 600) { keep.push(item); return; }
      var g = item.er.rule.generate || {}, trig = item.obj, vars = contextVars(trig, { operation: 'CREATE' });
      var name = substitute(g.name, vars), ns = substitute(g.namespace, vars), obj;
      if (g.data) obj = substitute(U.clone(g.data), vars);
      else if (g.clone) { var src = c.find(g.kind, g.clone.namespace, g.clone.name); if (!src) return; obj = U.clone(src); delete obj.status; }
      else return;
      obj.apiVersion = g.apiVersion || obj.apiVersion;
      obj.kind = g.kind;
      var md = obj.metadata = Object.assign({}, obj.metadata || {});
      md.name = name;
      if (ns) md.namespace = ns;
      ['uid', 'resourceVersion', 'creationTimestamp', 'managedFields', 'ownerReferences'].forEach(function (k) { delete md[k]; });
      md.labels = Object.assign({}, md.labels || {}, {
        'app.kubernetes.io/managed-by': 'kyverno', 'generate.kyverno.io/policy-name': item.policy.metadata.name, 'generate.kyverno.io/policy-namespace': item.policy.metadata.namespace || '',
        'generate.kyverno.io/rule-name': item.er.name, 'generate.kyverno.io/trigger-group': '', 'generate.kyverno.io/trigger-kind': trig.kind,
        'generate.kyverno.io/trigger-namespace': trig.metadata.namespace || '', 'generate.kyverno.io/trigger-version': 'v1' });
      if (!c.find(obj.kind, ns || null, name)) c.create(obj);
    });
    st.pending = keep;
  }

  KS.clusterHooks.push(function (cluster) {
    var st = stateOf(cluster);
    cluster.addAdmission({ name: 'kyverno-policy-defaults', phase: 'mutating', fn: function (req) {
      if ((req.kind !== 'ClusterPolicy' && req.kind !== 'Policy') || req.operation === 'DELETE' || req.subresource) return undefined;
      var spec = req.object.spec || {};
      if (spec.admission !== undefined && spec.background !== undefined) return undefined;
      var o = U.clone(req.object);
      o.spec = Object.assign({ admission: true, background: true }, o.spec || {});
      return { allowed: true, object: o };
    } });
    cluster.addAdmission({ name: 'kyverno-policies-defaults', phase: 'mutating', fn: celPolicyDefaults });
    cluster.addAdmission({ name: 'kyverno-mutate', phase: 'mutating', fn: mutatingAdmit });
    cluster.addAdmission({ name: 'kyverno-mutatingpolicy', phase: 'mutating', fn: mutatingCelAdmit });
    cluster.addAdmission({ name: 'kyverno-imagevalidatingpolicy-mutate', phase: 'mutating', fn: ivpolMutate });
    cluster.addAdmission({ name: 'kyverno-validate', phase: 'validating', fn: validatingAdmit });
    cluster.addAdmission({ name: 'kyverno-policy-validate', phase: 'validating', fn: function (req) { return validateCelPolicy(req) || exceptionAdmit(req); } });
    cluster.addAdmission({ name: 'kyverno-validatingpolicy', phase: 'validating', fn: vpolAdmit });
    cluster.addAdmission({ name: 'kyverno-imagevalidatingpolicy', phase: 'validating', fn: ivpolAdmit });
    cluster.addController('kyverno', function (c, dt) {
      st.acc += dt || 100;
      st.reportAcc += dt || 100;
      if (st.acc < 1000) return;
      st.acc = 0;
      if (!c.kinds || !c.kinds.resolve || !c.kinds.resolve('clusterpolicies')) { if (st.webhooks) syncWebhooks(c, st); return; }
      syncWebhooks(c, st);
      if (!componentReady(c, 'admission-controller')) return;
      syncPolicyStatus(c);
      if (st.pending.length && componentReady(c, 'background-controller')) runGenerate(c, st);
      if (st.reportAcc >= 3000 && componentReady(c, 'reports-controller')) { st.reportAcc = 0; syncReports(c, st); }
    });
  });

  /* =====================================================================
   * kyverno CLI
   * ===================================================================== */

  function loadDocs(ctx, paths) {
    var docs = [], errors = [];
    (paths || []).forEach(function (p) {
      var st = ctx.fs.stat(p);
      if (!st) { errors.push('failed to load resources: open ' + p + ': no such file or directory'); return; }
      var files = st.type === 'dir' ? T.walk(ctx, ctx.fs.resolve(p)).filter(function (f) { return /\.ya?ml$|\.json$/.test(f); }).map(function (f) { return ctx.fs.resolve(p).replace(/\/$/, '') + '/' + f; }) : [p];
      files.forEach(function (f) {
        var r = T.readFile(ctx, f);
        if (!r.ok) return;
        try { (KS.yaml.parse(r.text) || []).forEach(function (d) { if (d && typeof d === 'object') docs.push(d); }); }
        catch (e) { errors.push('failed to parse ' + f + ': ' + (e.message || e)); }
      });
    });
    return { docs: docs, errors: errors };
  }

  function isPolicy(d) { return d.kind === 'ClusterPolicy' || d.kind === 'Policy'; }

  function applyOne(policies, resource, opts) {
    var ctx = { cluster: opts.cluster || null, operation: 'CREATE', user: null };
    var obj = U.clone(resource);
    obj.metadata = obj.metadata || {};
    if (!obj.metadata.namespace && !/^(Namespace|ClusterRole|ClusterRoleBinding|Node|PersistentVolume|StorageClass)$/.test(obj.kind)) obj.metadata.namespace = 'default';
    var out = { pass: 0, fail: 0, warn: 0, error: 0, skip: 0, failures: [], mutated: [] };
    policies.forEach(function (p) {
      var failed = [], mutatedHere = false;
      expandRules(p).forEach(function (er) {
        var type = ruleType(er.rule);
        var s = ruleApplies(er, obj, ctx);
        if (!s) { out.skip++; return; }
        if (type === 'mutate') {
          var m = runMutate(p, er, obj, ctx);
          if (m && m.ops.length) { obj = m.obj; mutatedHere = true; }
          out.pass++;
          return;
        }
        if (type === 'validate') {
          var r = runValidate(p, er, s, ctx);
          if (r.status === 'fail') {
            if (opts.auditWarn && failureAction(p, er.rule, obj.metadata.namespace) === 'Audit') { out.warn++; failed.push({ rule: er.name, message: r.message }); }
            else { out.fail++; failed.push({ rule: er.name, message: r.message }); }
          } else out[r.status === 'pass' ? 'pass' : r.status === 'skip' ? 'skip' : 'error']++;
          return;
        }
        if (type === 'verifyImages' && opts.cluster) {
          var v = runVerifyImages(p, er, obj, ctx);
          if (v && v.failures.length) { out.fail++; failed.push({ rule: er.name, message: v.failures[0].message }); } else out.pass++;
          return;
        }
        out.pass++;
      });
      if (failed.length) out.failures.push({ policy: p, items: failed });
      if (mutatedHere) out.mutated.push({ policy: p, obj: U.clone(obj) });
    });
    return out;
  }

  function resourceLabel(r) { return (r.metadata.namespace || 'default') + '/' + r.kind + '/' + r.metadata.name; }

  async function cmdApply(ctx, args) {
    var o = T.parseArgs(args, { str: ['resource', 'output', 'namespace', 'values-file', 'set', 'userinfo', 'git-branch'], multi: ['resource', 'set'],
      bool: ['cluster', 'policy-report', 'audit-warn', 'detailed-results', 'table', 'stdin', 'remove-color', 'continue-on-fail'],
      alias: { r: 'resource', o: 'output', n: 'namespace', p: 'policy-report', f: 'values-file', s: 'set', t: 'table', i: 'stdin', u: 'userinfo' } });
    if (o.unknown.length) { ctx.err('Error: unknown flag: ' + o.unknown[0]); return 1; }
    if (!o.positional.length) { ctx.err('Error: require policy'); return 1; }
    var pol = loadDocs(ctx, o.positional);
    if (pol.errors.length) { ctx.err('Error: failed to load policies (' + pol.errors[0] + ')'); return 1; }
    var policies = pol.docs.filter(isPolicy);
    if (!policies.length) { ctx.err('Error: no policies found in the provided paths'); return 1; }
    var resources = [];
    if (o.flags.resource) {
      var res = loadDocs(ctx, o.flags.resource);
      if (res.errors.length) { ctx.err('Error: failed to load resources (' + res.errors[0] + ')'); return 1; }
      resources = res.docs.filter(function (d) { return d.kind && !isPolicy(d); });
    } else if (o.flags.cluster && ctx.cluster) {
      ['Pod', 'Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob'].forEach(function (k) {
        ctx.cluster.all(k, o.flags.namespace || null).forEach(function (x) { if (!filtered(stateOf(ctx.cluster), k, x.metadata.namespace, x.metadata.name)) resources.push(x); });
      });
    } else { ctx.err('Error: resource file(s) or cluster required'); return 1; }
    var ruleCount = policies.reduce(function (a, p) { return a + expandRules(p).length; }, 0);
    ctx.out('');
    ctx.out('Applying ' + ruleCount + ' policy rule(s) to ' + resources.length + ' resource(s)...');
    var total = { pass: 0, fail: 0, warn: 0, error: 0, skip: 0 };
    resources.forEach(function (r) {
      var res = applyOne(policies, r, { auditWarn: o.flags['audit-warn'], cluster: o.flags.cluster ? ctx.cluster : null });
      ['pass', 'fail', 'warn', 'error', 'skip'].forEach(function (k) { total[k] += res[k]; });
      res.mutated.forEach(function (m) {
        ctx.out('');
        ctx.out('mutate policy ' + m.policy.metadata.name + ' applied to ' + resourceLabel(r) + ':');
        KS.yaml.stringify(m.obj).replace(/\n$/, '').split('\n').forEach(function (l) { ctx.out(l); });
        ctx.out('---');
      });
      res.failures.forEach(function (f) {
        ctx.out('');
        ctx.out('policy ' + f.policy.metadata.name + ' -> resource ' + resourceLabel(r) + ' failed:');
        f.items.forEach(function (it, i) { ctx.out((i + 1) + '. ' + it.rule + ': ' + it.message); });
      });
    });
    ctx.out('');
    ctx.out('pass: ' + total.pass + ', fail: ' + total.fail + ', warn: ' + total.warn + ', error: ' + total.error + ', skip: ' + total.skip + ' ');
    return total.fail || total.error ? 1 : 0;
  }

  function cliTable(rows) {
    var widths = rows[0].map(function (h, i) { return Math.max.apply(null, rows.map(function (r) { return String(r[i]).length; })) + 2; });
    var sep = '│' + widths.map(function (w) { return T.repeat('─', w); }).join('│') + '│';
    var line = function (r) { return '│' + r.map(function (c, i) { return ' ' + T.padEnd(String(c), widths[i] - 1); }).join('│') + '│'; };
    var out = [sep, line(rows[0]), sep];
    rows.slice(1).forEach(function (r) { out.push(line(r)); });
    out.push(sep);
    return out;
  }

  async function cmdTest(ctx, args) {
    var o = T.parseArgs(args, { str: ['file-name', 'test-case-selector'], bool: ['detailed-results', 'fail-only', 'remove-color'], alias: { f: 'file-name' } });
    var dir = o.positional[0] || '.';
    var fname = o.flags['file-name'] || 'kyverno-test.yaml';
    var st = ctx.fs.stat(dir);
    if (!st) { ctx.err('Error: failed to load test files: lstat ' + dir + ': no such file or directory'); return 1; }
    var base = ctx.fs.resolve(dir);
    var files = st.type === 'dir' ? T.walk(ctx, base).filter(function (f) { return f.replace(/^.*\//, '') === fname; }).map(function (f) { return base + '/' + f; }) : [base];
    if (!files.length) { ctx.out('No test yamls available'); return 0; }
    var passed = 0, failed = 0;
    files.forEach(function (file) {
      var r = T.readFile(ctx, file);
      var test = r.ok ? (KS.yaml.parse(r.text) || [])[0] : null;
      var rel = file.slice(base.length + 1) || file.replace(/^.*\//, '');
      ctx.out('Loading test  ( ' + rel + ' ) ...');
      if (!test) { ctx.out('  Error: failed to load test file'); failed++; return; }
      var dirOf = file.replace(/\/[^/]*$/, '');
      var resolveAll = function (list) { return (list || []).map(function (p) { return p[0] === '/' ? p : dirOf + '/' + p; }); };
      ctx.out('  Loading values/variables ...');
      ctx.out('  Loading policies ...');
      var policies = loadDocs(ctx, resolveAll(test.policies)).docs.filter(isPolicy);
      ctx.out('  Loading resources ...');
      var resources = loadDocs(ctx, resolveAll(test.resources)).docs.filter(function (d) { return d.kind && !isPolicy(d); });
      ctx.out('  Loading exceptions ...');
      ctx.out('  Applying ' + policies.length + ' ' + (policies.length === 1 ? 'policy' : 'policies') + ' to ' + resources.length + ' ' + (resources.length === 1 ? 'resource' : 'resources') + ' with 0 exceptions ...');
      ctx.out('  Checking results ...');
      ctx.out('');
      var rows = [['ID', 'POLICY', 'RULE', 'RESOURCE', 'RESULT', 'REASON']], id = 0;
      (test.results || []).forEach(function (exp) {
        var names = exp.resources || (exp.resource ? [exp.resource] : []);
        names.forEach(function (rn) {
          id++;
          var res = resources.filter(function (x) { return x.metadata && x.metadata.name === rn && (!exp.kind || x.kind === exp.kind); })[0];
          var p = policies.filter(function (x) { return x.metadata.name === exp.policy; })[0];
          var got = 'skip';
          if (res && p) {
            var er = expandRules(p).filter(function (e) { return e.name === exp.rule; })[0];
            var c2 = { cluster: null, operation: 'CREATE' };
            var s = er && ruleApplies(er, res, c2);
            if (s && ruleType(er.rule) === 'validate') got = runValidate(p, er, s, c2).status;
            else if (s) got = 'pass';
          }
          var ok = got === exp.result;
          if (ok) passed++; else failed++;
          var label = (res ? res.apiVersion : 'v1') + '/' + (exp.kind || (res && res.kind) || 'Pod') + '/' + ((res && res.metadata.namespace) || 'default') + '/' + rn;
          rows.push([id, exp.policy, exp.rule, label, ok ? 'Pass' : 'Fail', ok ? 'Ok' : 'Want ' + exp.result + ', got ' + got]);
        });
      });
      cliTable(rows).forEach(function (l) { ctx.out(l); });
      ctx.out('');
    });
    ctx.out('');
    ctx.out('Test Summary: ' + passed + ' tests passed and ' + failed + ' tests failed');
    if (failed) { ctx.err(''); ctx.err('Error: ' + failed + ' tests failed'); return 1; }
    return 0;
  }

  var HELP = [
    'To enable experimental commands, KYVERNO_EXPERIMENTAL should be configured with true or 1.', '',
    'Usage:', '  kyverno [command]', '',
    'Available Commands:',
    '  apply       Applies policies on resources.',
    '  completion  Generate the autocompletion script for the specified shell',
    '  create      Helps with the creation of various Kyverno resources.',
    '  docs        Generates reference documentation.',
    '  help        Help about any command',
    '  jp          Provides a command-line interface to JMESPath, enhanced with Kyverno specific custom functions.',
    '  test        Run tests from a local filesystem or a remote git repository.',
    '  version     Prints the version of Kyverno CLI.', '',
    'Flags:', '  -h, --help   help for kyverno', '',
    'Use "kyverno [command] --help" for more information about a command.',
  ];

  async function kyverno(ctx) {
    var args = ctx.args.slice();
    if (!args.length || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') { HELP.forEach(function (l) { ctx.out(l); }); return 0; }
    var sub = args.shift();
    if (sub === 'version') {
      ctx.out('Version: ' + APP_VERSION.replace(/^v/, ''));
      ctx.out('Time: ' + BUILD_DATE);
      ctx.out('Git commit ID: 8f0e6d9b2c4a1e7f3d5b9a0c6e8f2d4b1a3c5e7f');
      return 0;
    }
    if (sub === 'apply') return cmdApply(ctx, args);
    if (sub === 'test') return cmdTest(ctx, args);
    ctx.err('Error: unknown command "' + sub + '" for "kyverno"');
    ctx.err("Run 'kyverno --help' for usage.");
    return 1;
  }

  KS.commands.register('kyverno', kyverno, {
    summary: 'Kyverno CLI: apply and test policies offline',
    complete: function (ctx, words) { return words.length <= 2 ? ['apply', 'test', 'version'] : []; },
  });

  KS.kyverno = {
    validateElement: validateElement, expandRules: expandRules, runValidate: runValidate, runMutate: runMutate, ruleApplies: ruleApplies,
    denialMessage: denialMessage, yamlString: yamlString, evaluateResource: evaluateResource, applyOne: applyOne, conditionsTrue: conditionsTrue,
  };
})();
