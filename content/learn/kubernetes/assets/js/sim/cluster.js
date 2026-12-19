/* cluster.js: the API server model (owner: cluster). See docs/engine.md §3.
 * The file is split into several IIFEs that all extend KubeSim._c (internal) and KubeSim.Cluster. */

/* ---------- 1. kinds, API errors, strict decoding ---------- */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var U = KS.util;
  var C = KS._c = KS._c || {};

  var VERBS = ['create', 'delete', 'deletecollection', 'get', 'list', 'patch', 'update', 'watch'];

  function K(kind, group, version, plural, shortNames, namespaced, extra) {
    return Object.assign({
      kind: kind, group: group, version: version, apiVersion: group ? group + '/' + version : version,
      plural: plural, singular: kind.toLowerCase(), shortNames: shortNames || [], namespaced: namespaced,
      categories: [], verbs: VERBS.slice(), builtin: true,
    }, extra || {});
  }
  var ALL = { categories: ['all'] };

  C.BUILTIN_KINDS = [
    K('Pod', '', 'v1', 'pods', ['po'], true, ALL),
    K('Service', '', 'v1', 'services', ['svc'], true, ALL),
    K('Namespace', '', 'v1', 'namespaces', ['ns'], false),
    K('Node', '', 'v1', 'nodes', ['no'], false),
    K('Endpoints', '', 'v1', 'endpoints', ['ep'], true),
    K('ConfigMap', '', 'v1', 'configmaps', ['cm'], true),
    K('Secret', '', 'v1', 'secrets', [], true),
    K('ServiceAccount', '', 'v1', 'serviceaccounts', ['sa'], true),
    K('PersistentVolume', '', 'v1', 'persistentvolumes', ['pv'], false),
    K('PersistentVolumeClaim', '', 'v1', 'persistentvolumeclaims', ['pvc'], true),
    K('Event', '', 'v1', 'events', ['ev'], true),
    K('ResourceQuota', '', 'v1', 'resourcequotas', ['quota'], true),
    K('LimitRange', '', 'v1', 'limitranges', ['limits'], true),
    K('ReplicationController', '', 'v1', 'replicationcontrollers', ['rc'], true, ALL),
    K('PodTemplate', '', 'v1', 'podtemplates', [], true),
    K('Deployment', 'apps', 'v1', 'deployments', ['deploy'], true, ALL),
    K('ReplicaSet', 'apps', 'v1', 'replicasets', ['rs'], true, ALL),
    K('StatefulSet', 'apps', 'v1', 'statefulsets', ['sts'], true, ALL),
    K('DaemonSet', 'apps', 'v1', 'daemonsets', ['ds'], true, ALL),
    K('ControllerRevision', 'apps', 'v1', 'controllerrevisions', [], true),
    K('Job', 'batch', 'v1', 'jobs', [], true, ALL),
    K('CronJob', 'batch', 'v1', 'cronjobs', ['cj'], true, ALL),
    K('HorizontalPodAutoscaler', 'autoscaling', 'v2', 'horizontalpodautoscalers', ['hpa'], true, ALL),
    K('NetworkPolicy', 'networking.k8s.io', 'v1', 'networkpolicies', ['netpol'], true),
    K('Ingress', 'networking.k8s.io', 'v1', 'ingresses', ['ing'], true),
    K('IngressClass', 'networking.k8s.io', 'v1', 'ingressclasses', [], false),
    K('StorageClass', 'storage.k8s.io', 'v1', 'storageclasses', ['sc'], false),
    K('CSIDriver', 'storage.k8s.io', 'v1', 'csidrivers', [], false),
    K('Role', 'rbac.authorization.k8s.io', 'v1', 'roles', [], true),
    K('RoleBinding', 'rbac.authorization.k8s.io', 'v1', 'rolebindings', [], true),
    K('ClusterRole', 'rbac.authorization.k8s.io', 'v1', 'clusterroles', [], false),
    K('ClusterRoleBinding', 'rbac.authorization.k8s.io', 'v1', 'clusterrolebindings', [], false),
    K('PodDisruptionBudget', 'policy', 'v1', 'poddisruptionbudgets', ['pdb'], true),
    K('EndpointSlice', 'discovery.k8s.io', 'v1', 'endpointslices', [], true),
    K('CustomResourceDefinition', 'apiextensions.k8s.io', 'v1', 'customresourcedefinitions', ['crd', 'crds'], false),
    K('ValidatingWebhookConfiguration', 'admissionregistration.k8s.io', 'v1', 'validatingwebhookconfigurations', [], false),
    K('MutatingWebhookConfiguration', 'admissionregistration.k8s.io', 'v1', 'mutatingwebhookconfigurations', [], false),
    K('ValidatingAdmissionPolicy', 'admissionregistration.k8s.io', 'v1', 'validatingadmissionpolicies', [], false),
    K('ValidatingAdmissionPolicyBinding', 'admissionregistration.k8s.io', 'v1', 'validatingadmissionpolicybindings', [], false),
    K('PriorityClass', 'scheduling.k8s.io', 'v1', 'priorityclasses', ['pc'], false),
    K('Lease', 'coordination.k8s.io', 'v1', 'leases', [], true),
    K('APIService', 'apiregistration.k8s.io', 'v1', 'apiservices', [], false),
    K('CertificateSigningRequest', 'certificates.k8s.io', 'v1', 'certificatesigningrequests', ['csr'], false),
  ];

  function defKey(def) { return def.group ? def.plural + '.' + def.group : def.plural; }
  C.defKey = defKey;

  function Kinds() {
    this.defs = [];
    this.byKey = Object.create(null);
  }

  Kinds.prototype.register = function (def) {
    def = Object.assign({ categories: [], shortNames: [], verbs: VERBS.slice(), namespaced: true }, def);
    if (!def.apiVersion) def.apiVersion = def.group ? def.group + '/' + def.version : def.version;
    if (!def.singular) def.singular = def.kind.toLowerCase();
    if (!def.plural) def.plural = def.singular + 's';
    if (!def.versions) def.versions = [def.version];
    var key = defKey(def);
    def.key = key;
    var existing = this.byKey[key];
    if (existing) this.defs.splice(this.defs.indexOf(existing), 1, def);
    else this.defs.push(def);
    this.byKey[key] = def;
    return def;
  };

  Kinds.prototype.unregister = function (key) {
    var def = this.byKey[key];
    if (!def) return;
    this.defs.splice(this.defs.indexOf(def), 1);
    delete this.byKey[key];
  };

  Kinds.prototype.all = function () { return this.defs.slice(); };

  Kinds.prototype.resolve = function (name) {
    if (!name) return null;
    if (typeof name === 'object' && name.kind && name.plural) return this.byKey[defKey(name)] || name;
    var raw = String(name);
    var lower = raw.toLowerCase();
    var group = null;
    var base = lower;
    var dot = lower.indexOf('.');
    if (dot > 0) {
      base = lower.slice(0, dot);
      group = lower.slice(dot + 1);
    }
    var self = this;
    function match(def, n) {
      return def.plural === n || def.singular === n || def.kind.toLowerCase() === n || def.shortNames.indexOf(n) >= 0;
    }
    function find(n, g) {
      var hits = self.defs.filter(function (d) {
        if (!match(d, n)) return false;
        if (g === null) return true;
        if (d.group === g) return true;
        return (d.versions || [d.version]).some(function (v) { return g === v + '.' + d.group || (!d.group && g === v); });
      });
      hits.sort(function (a, b) { return (a.group ? 1 : 0) - (b.group ? 1 : 0); });
      return hits[0] || null;
    }
    return find(base, group) || (group !== null ? find(lower, null) : null);
  };

  Kinds.prototype.forObject = function (apiVersion, kind) {
    var group = '';
    var version = apiVersion || '';
    if (version.indexOf('/') >= 0) { group = version.split('/')[0]; version = version.split('/')[1]; }
    var defs = this.defs.filter(function (d) { return d.kind === kind && d.group === group; });
    for (var i = 0; i < defs.length; i++) {
      if ((defs[i].versions || [defs[i].version]).indexOf(version) >= 0) return defs[i];
    }
    return null;
  };

  C.Kinds = Kinds;

  /* ---- API results ---- */

  function resourceName(def) { return def.group ? def.plural + '.' + def.group : def.plural; }
  function qualifiedKind(def) { return def.group ? def.kind + '.' + def.group : def.kind; }
  C.resourceName = resourceName;
  C.qualifiedKind = qualifiedKind;

  function fail(code, reason, message, details) {
    return { ok: false, status: { kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message: message, reason: reason, details: details, code: code }, warnings: [] };
  }
  C.fail = fail;
  C.notFound = function (def, name) {
    return fail(404, 'NotFound', resourceName(def) + ' "' + name + '" not found', { name: name, group: def.group || undefined, kind: def.plural });
  };
  C.alreadyExists = function (def, name) {
    return fail(409, 'AlreadyExists', resourceName(def) + ' "' + name + '" already exists', { name: name, group: def.group || undefined, kind: def.plural });
  };
  C.badRequest = function (message) { return fail(400, 'BadRequest', message); };
  C.forbidden = function (message, def, name) { return fail(403, 'Forbidden', message, def ? { name: name, group: def.group || undefined, kind: def.plural } : undefined); };
  C.conflict = function (def, name) {
    return fail(409, 'Conflict', 'Operation cannot be fulfilled on ' + resourceName(def) + ' "' + name + '": the object has been modified; please apply your changes to the latest version and try again', { name: name, group: def.group || undefined, kind: def.plural });
  };
  C.invalid = function (def, name, errs) {
    var msgs = errs.map(function (e) { return e.message; });
    var message = qualifiedKind(def) + ' "' + name + '" is invalid: ' + (msgs.length === 1 ? msgs[0] : '[' + msgs.join(', ') + ']');
    return fail(422, 'Invalid', message, {
      name: name, group: def.group || undefined, kind: def.kind,
      causes: errs.map(function (e) { return { reason: e.reason, message: e.detailMessage, field: e.field }; }),
    });
  };
  C.ok = function (extra) { return Object.assign({ ok: true, warnings: [] }, extra); };

  /* ---- field errors (k8s.io/apimachinery/pkg/util/validation/field) ---- */

  function goValue(v) {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'string') return JSON.stringify(v);
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) {
      if (v.every(function (x) { return typeof x === 'string'; })) return '[]string{' + v.map(function (x) { return JSON.stringify(x); }).join(', ') + '}';
      return JSON.stringify(v);
    }
    var keys = Object.keys(v).sort();
    if (keys.every(function (k) { return typeof v[k] === 'string'; })) {
      return 'map[string]string{' + keys.map(function (k) { return JSON.stringify(k) + ':' + JSON.stringify(v[k]); }).join(', ') + '}';
    }
    return JSON.stringify(v);
  }
  C.goValue = goValue;

  function fe(reason, field, detail, raw) {
    return { reason: reason, field: field, detailMessage: raw, message: field + ': ' + detail };
  }
  C.F = {
    required: function (field, detail) { return fe('FieldValueRequired', field, 'Required value' + (detail ? ': ' + detail : ''), 'Required value' + (detail ? ': ' + detail : '')); },
    invalid: function (field, value, detail) { var d = 'Invalid value: ' + goValue(value) + (detail ? ': ' + detail : ''); return fe('FieldValueInvalid', field, d, d); },
    notSupported: function (field, value, valid) { var d = 'Unsupported value: ' + goValue(value) + (valid ? ': supported values: "' + valid.join('", "') + '"' : ''); return fe('FieldValueNotSupported', field, d, d); },
    duplicate: function (field, value) { var d = 'Duplicate value: ' + goValue(value); return fe('FieldValueDuplicate', field, d, d); },
    notFound: function (field, value) { var d = 'Not found: ' + goValue(value); return fe('FieldValueNotFound', field, d, d); },
    forbidden: function (field, detail) { var d = 'Forbidden: ' + detail; return fe('FieldValueForbidden', field, d, d); },
    tooMany: function (field, n, max) { var d = 'Too many: ' + n + ': must have at most ' + max + ' items'; return fe('FieldValueTooMany', field, d, d); },
  };

  /* ---- strict decoding schemas ---- */
  // Types: s string, i int32, l int64, b bool, q Quantity, x IntOrString, m map[string]string,
  // r ResourceList, a any, t time, B base64 bytes map, [T] list, Name struct.

  var S = Object.create(null);
  var GO = { s: 'string', i: 'int32', l: 'int64', b: 'bool', q: 'resource.Quantity', x: 'intstr.IntOrString', m: 'map[string]string', r: 'v1.ResourceList', t: 'v1.Time', B: 'map[string][]uint8', f: 'float64' };

  function st(name, go, spec) {
    var fields = Object.create(null);
    spec.trim().split(/\s+/).forEach(function (f) {
      var c = f.indexOf(':');
      fields[f.slice(0, c)] = f.slice(c + 1);
    });
    S[name] = { go: go, short: go.replace(/^[a-z0-9]+\./, ''), fields: fields };
  }

  st('ObjectMeta', 'v1.ObjectMeta', 'name:s generateName:s namespace:s selfLink:s uid:s resourceVersion:s generation:l creationTimestamp:t deletionTimestamp:t deletionGracePeriodSeconds:l labels:m annotations:m ownerReferences:[OwnerReference] finalizers:[s] managedFields:[a]');
  st('OwnerReference', 'v1.OwnerReference', 'apiVersion:s kind:s name:s uid:s controller:b blockOwnerDeletion:b');
  st('LabelSelector', 'v1.LabelSelector', 'matchLabels:m matchExpressions:[LabelSelectorRequirement]');
  st('LabelSelectorRequirement', 'v1.LabelSelectorRequirement', 'key:s operator:s values:[s]');
  st('PodTemplateSpec', 'v1.PodTemplateSpec', 'metadata:ObjectMeta spec:PodSpec');
  st('PodSpec', 'v1.PodSpec', 'volumes:[Volume] initContainers:[Container] containers:[Container] ephemeralContainers:[a] restartPolicy:s terminationGracePeriodSeconds:l activeDeadlineSeconds:l dnsPolicy:s nodeSelector:m serviceAccountName:s serviceAccount:s automountServiceAccountToken:b nodeName:s hostNetwork:b hostPID:b hostIPC:b shareProcessNamespace:b securityContext:PodSecurityContext imagePullSecrets:[LocalObjectReference] hostname:s subdomain:s affinity:a schedulerName:s tolerations:[Toleration] hostAliases:[HostAlias] priorityClassName:s priority:i dnsConfig:a readinessGates:[a] runtimeClassName:s enableServiceLinks:b preemptionPolicy:s overhead:r topologySpreadConstraints:[a] setHostnameAsFQDN:b os:a hostUsers:b schedulingGates:[a] resourceClaims:[a] resources:ResourceRequirements hostnameOverride:s');
  st('Container', 'v1.Container', 'name:s image:s command:[s] args:[s] workingDir:s ports:[ContainerPort] envFrom:[EnvFromSource] env:[EnvVar] resources:ResourceRequirements resizePolicy:[a] restartPolicy:s restartPolicyRules:[a] volumeMounts:[VolumeMount] volumeDevices:[a] livenessProbe:Probe readinessProbe:Probe startupProbe:Probe lifecycle:Lifecycle terminationMessagePath:s terminationMessagePolicy:s imagePullPolicy:s securityContext:SecurityContext stdin:b stdinOnce:b tty:b');
  st('ContainerPort', 'v1.ContainerPort', 'name:s hostPort:i containerPort:i protocol:s hostIP:s');
  st('EnvVar', 'v1.EnvVar', 'name:s value:s valueFrom:EnvVarSource');
  st('EnvVarSource', 'v1.EnvVarSource', 'fieldRef:ObjectFieldSelector resourceFieldRef:ResourceFieldSelector configMapKeyRef:KeySelector secretKeyRef:KeySelector fileKeyRef:a');
  st('ObjectFieldSelector', 'v1.ObjectFieldSelector', 'apiVersion:s fieldPath:s');
  st('ResourceFieldSelector', 'v1.ResourceFieldSelector', 'containerName:s resource:s divisor:q');
  st('KeySelector', 'v1.ConfigMapKeySelector', 'name:s key:s optional:b');
  st('EnvFromSource', 'v1.EnvFromSource', 'prefix:s configMapRef:EnvSource secretRef:EnvSource');
  st('EnvSource', 'v1.ConfigMapEnvSource', 'name:s optional:b');
  st('ResourceRequirements', 'v1.ResourceRequirements', 'limits:r requests:r claims:[a]');
  st('VolumeMount', 'v1.VolumeMount', 'name:s readOnly:b recursiveReadOnly:s mountPath:s subPath:s mountPropagation:s subPathExpr:s');
  st('Probe', 'v1.Probe', 'exec:ExecAction httpGet:HTTPGetAction tcpSocket:TCPSocketAction grpc:GRPCAction initialDelaySeconds:i timeoutSeconds:i periodSeconds:i successThreshold:i failureThreshold:i terminationGracePeriodSeconds:l');
  st('ExecAction', 'v1.ExecAction', 'command:[s]');
  st('HTTPGetAction', 'v1.HTTPGetAction', 'path:s port:x host:s scheme:s httpHeaders:[HTTPHeader]');
  st('HTTPHeader', 'v1.HTTPHeader', 'name:s value:s');
  st('TCPSocketAction', 'v1.TCPSocketAction', 'port:x host:s');
  st('GRPCAction', 'v1.GRPCAction', 'port:i service:s');
  st('Lifecycle', 'v1.Lifecycle', 'postStart:LifecycleHandler preStop:LifecycleHandler stopSignal:s');
  st('LifecycleHandler', 'v1.LifecycleHandler', 'exec:ExecAction httpGet:HTTPGetAction tcpSocket:TCPSocketAction sleep:a');
  st('SecurityContext', 'v1.SecurityContext', 'capabilities:Capabilities privileged:b seLinuxOptions:a windowsOptions:a runAsUser:l runAsGroup:l runAsNonRoot:b readOnlyRootFilesystem:b allowPrivilegeEscalation:b procMount:s seccompProfile:SeccompProfile appArmorProfile:SeccompProfile');
  st('Capabilities', 'v1.Capabilities', 'add:[s] drop:[s]');
  st('SeccompProfile', 'v1.SeccompProfile', 'type:s localhostProfile:s');
  st('PodSecurityContext', 'v1.PodSecurityContext', 'seLinuxOptions:a windowsOptions:a runAsUser:l runAsGroup:l runAsNonRoot:b supplementalGroups:[l] supplementalGroupsPolicy:s fsGroup:l sysctls:[a] fsGroupChangePolicy:s seccompProfile:SeccompProfile appArmorProfile:SeccompProfile seLinuxChangePolicy:s');
  st('Volume', 'v1.Volume', 'name:s hostPath:HostPathVolumeSource emptyDir:EmptyDirVolumeSource secret:SecretVolumeSource configMap:ConfigMapVolumeSource persistentVolumeClaim:PVCVolumeSource projected:a downwardAPI:a nfs:a csi:a ephemeral:a image:a gcePersistentDisk:a awsElasticBlockStore:a gitRepo:a iscsi:a glusterfs:a rbd:a flexVolume:a cinder:a cephfs:a flocker:a fc:a azureFile:a vsphereVolume:a quobyte:a azureDisk:a photonPersistentDisk:a portworxVolume:a scaleIO:a storageos:a');
  st('HostPathVolumeSource', 'v1.HostPathVolumeSource', 'path:s type:s');
  st('EmptyDirVolumeSource', 'v1.EmptyDirVolumeSource', 'medium:s sizeLimit:q');
  st('SecretVolumeSource', 'v1.SecretVolumeSource', 'secretName:s items:[KeyToPath] defaultMode:i optional:b');
  st('ConfigMapVolumeSource', 'v1.ConfigMapVolumeSource', 'name:s items:[KeyToPath] defaultMode:i optional:b');
  st('KeyToPath', 'v1.KeyToPath', 'key:s path:s mode:i');
  st('PVCVolumeSource', 'v1.PersistentVolumeClaimVolumeSource', 'claimName:s readOnly:b');
  st('Toleration', 'v1.Toleration', 'key:s operator:s value:s effect:s tolerationSeconds:l');
  st('HostAlias', 'v1.HostAlias', 'ip:s hostnames:[s]');
  st('LocalObjectReference', 'v1.LocalObjectReference', 'name:s');
  st('Pod', 'v1.Pod', 'apiVersion:s kind:s metadata:ObjectMeta spec:PodSpec status:a');
  st('Deployment', 'v1.Deployment', 'apiVersion:s kind:s metadata:ObjectMeta spec:DeploymentSpec status:a');
  st('DeploymentSpec', 'v1.DeploymentSpec', 'replicas:i selector:LabelSelector template:PodTemplateSpec strategy:DeploymentStrategy minReadySeconds:i revisionHistoryLimit:i paused:b progressDeadlineSeconds:i');
  st('DeploymentStrategy', 'v1.DeploymentStrategy', 'type:s rollingUpdate:RollingUpdate');
  st('RollingUpdate', 'v1.RollingUpdateDeployment', 'maxUnavailable:x maxSurge:x');
  st('ReplicaSet', 'v1.ReplicaSet', 'apiVersion:s kind:s metadata:ObjectMeta spec:ReplicaSetSpec status:a');
  st('ReplicaSetSpec', 'v1.ReplicaSetSpec', 'replicas:i minReadySeconds:i selector:LabelSelector template:PodTemplateSpec');
  st('StatefulSet', 'v1.StatefulSet', 'apiVersion:s kind:s metadata:ObjectMeta spec:StatefulSetSpec status:a');
  st('StatefulSetSpec', 'v1.StatefulSetSpec', 'replicas:i selector:LabelSelector template:PodTemplateSpec volumeClaimTemplates:[PersistentVolumeClaim] serviceName:s podManagementPolicy:s updateStrategy:StatefulSetUpdateStrategy revisionHistoryLimit:i minReadySeconds:i persistentVolumeClaimRetentionPolicy:a ordinals:a');
  st('StatefulSetUpdateStrategy', 'v1.StatefulSetUpdateStrategy', 'type:s rollingUpdate:a');
  st('DaemonSet', 'v1.DaemonSet', 'apiVersion:s kind:s metadata:ObjectMeta spec:DaemonSetSpec status:a');
  st('DaemonSetSpec', 'v1.DaemonSetSpec', 'selector:LabelSelector template:PodTemplateSpec updateStrategy:a minReadySeconds:i revisionHistoryLimit:i');
  st('Job', 'v1.Job', 'apiVersion:s kind:s metadata:ObjectMeta spec:JobSpec status:a');
  st('JobSpec', 'v1.JobSpec', 'parallelism:i completions:i activeDeadlineSeconds:l podFailurePolicy:a successPolicy:a backoffLimit:i backoffLimitPerIndex:i maxFailedIndexes:i selector:LabelSelector manualSelector:b template:PodTemplateSpec ttlSecondsAfterFinished:i completionMode:s suspend:b podReplacementPolicy:s managedBy:s');
  st('CronJob', 'v1.CronJob', 'apiVersion:s kind:s metadata:ObjectMeta spec:CronJobSpec status:a');
  st('CronJobSpec', 'v1.CronJobSpec', 'schedule:s timeZone:s startingDeadlineSeconds:l concurrencyPolicy:s suspend:b jobTemplate:JobTemplateSpec successfulJobsHistoryLimit:i failedJobsHistoryLimit:i');
  st('JobTemplateSpec', 'v1.JobTemplateSpec', 'metadata:ObjectMeta spec:JobSpec');
  st('Service', 'v1.Service', 'apiVersion:s kind:s metadata:ObjectMeta spec:ServiceSpec status:a');
  st('ServiceSpec', 'v1.ServiceSpec', 'ports:[ServicePort] selector:m clusterIP:s clusterIPs:[s] type:s externalIPs:[s] sessionAffinity:s loadBalancerIP:s loadBalancerSourceRanges:[s] externalName:s externalTrafficPolicy:s healthCheckNodePort:i publishNotReadyAddresses:b sessionAffinityConfig:a ipFamilies:[s] ipFamilyPolicy:s allocateLoadBalancerNodePorts:b loadBalancerClass:s internalTrafficPolicy:s trafficDistribution:s');
  st('ServicePort', 'v1.ServicePort', 'name:s protocol:s appProtocol:s port:i targetPort:x nodePort:i');
  st('ConfigMap', 'v1.ConfigMap', 'apiVersion:s kind:s metadata:ObjectMeta data:m binaryData:B immutable:b');
  st('Secret', 'v1.Secret', 'apiVersion:s kind:s metadata:ObjectMeta data:B stringData:m type:s immutable:b');
  st('Namespace', 'v1.Namespace', 'apiVersion:s kind:s metadata:ObjectMeta spec:a status:a');
  st('ServiceAccount', 'v1.ServiceAccount', 'apiVersion:s kind:s metadata:ObjectMeta secrets:[a] imagePullSecrets:[LocalObjectReference] automountServiceAccountToken:b');
  st('PersistentVolumeClaim', 'v1.PersistentVolumeClaim', 'apiVersion:s kind:s metadata:ObjectMeta spec:PVCSpec status:a');
  st('PVCSpec', 'v1.PersistentVolumeClaimSpec', 'accessModes:[s] selector:LabelSelector resources:VolumeResources volumeName:s storageClassName:s volumeMode:s dataSource:a dataSourceRef:a volumeAttributesClassName:s');
  st('VolumeResources', 'v1.VolumeResourceRequirements', 'limits:r requests:r');
  st('PersistentVolume', 'v1.PersistentVolume', 'apiVersion:s kind:s metadata:ObjectMeta spec:PVSpec status:a');
  st('PVSpec', 'v1.PersistentVolumeSpec', 'capacity:r accessModes:[s] persistentVolumeReclaimPolicy:s storageClassName:s mountOptions:[s] volumeMode:s nodeAffinity:a claimRef:a volumeAttributesClassName:s hostPath:HostPathVolumeSource local:a nfs:a csi:a gcePersistentDisk:a awsElasticBlockStore:a iscsi:a glusterfs:a rbd:a fc:a flexVolume:a cinder:a cephfs:a flocker:a azureFile:a azureDisk:a vsphereVolume:a quobyte:a photonPersistentDisk:a portworxVolume:a scaleIO:a storageos:a');
  st('HorizontalPodAutoscaler', 'v2.HorizontalPodAutoscaler', 'apiVersion:s kind:s metadata:ObjectMeta spec:HPASpec status:a');
  st('HPASpec', 'v2.HorizontalPodAutoscalerSpec', 'scaleTargetRef:a minReplicas:i maxReplicas:i metrics:[a] behavior:a');
  st('Role', 'v1.Role', 'apiVersion:s kind:s metadata:ObjectMeta rules:[PolicyRule]');
  st('ClusterRole', 'v1.ClusterRole', 'apiVersion:s kind:s metadata:ObjectMeta rules:[PolicyRule] aggregationRule:a');
  st('PolicyRule', 'v1.PolicyRule', 'verbs:[s] apiGroups:[s] resources:[s] resourceNames:[s] nonResourceURLs:[s]');
  st('RoleBinding', 'v1.RoleBinding', 'apiVersion:s kind:s metadata:ObjectMeta subjects:[Subject] roleRef:RoleRef');
  st('ClusterRoleBinding', 'v1.ClusterRoleBinding', 'apiVersion:s kind:s metadata:ObjectMeta subjects:[Subject] roleRef:RoleRef');
  st('Subject', 'v1.Subject', 'kind:s apiGroup:s name:s namespace:s');
  st('RoleRef', 'v1.RoleRef', 'apiGroup:s kind:s name:s');
  st('ResourceQuota', 'v1.ResourceQuota', 'apiVersion:s kind:s metadata:ObjectMeta spec:QuotaSpec status:a');
  st('QuotaSpec', 'v1.ResourceQuotaSpec', 'hard:r scopes:[s] scopeSelector:a');
  st('LimitRange', 'v1.LimitRange', 'apiVersion:s kind:s metadata:ObjectMeta spec:LimitRangeSpec');
  st('LimitRangeSpec', 'v1.LimitRangeSpec', 'limits:[LimitRangeItem]');
  st('LimitRangeItem', 'v1.LimitRangeItem', 'type:s max:r min:r default:r defaultRequest:r maxLimitRequestRatio:r');
  st('PodDisruptionBudget', 'v1.PodDisruptionBudget', 'apiVersion:s kind:s metadata:ObjectMeta spec:PDBSpec status:a');
  st('PDBSpec', 'v1.PodDisruptionBudgetSpec', 'minAvailable:x selector:LabelSelector maxUnavailable:x unhealthyPodEvictionPolicy:s');
  st('NetworkPolicy', 'v1.NetworkPolicy', 'apiVersion:s kind:s metadata:ObjectMeta spec:NetPolSpec');
  st('NetPolSpec', 'v1.NetworkPolicySpec', 'podSelector:LabelSelector ingress:[a] egress:[a] policyTypes:[s]');
  st('Ingress', 'v1.Ingress', 'apiVersion:s kind:s metadata:ObjectMeta spec:IngressSpec status:a');
  st('IngressSpec', 'v1.IngressSpec', 'ingressClassName:s defaultBackend:a tls:[a] rules:[a]');
  st('StorageClass', 'v1.StorageClass', 'apiVersion:s kind:s metadata:ObjectMeta provisioner:s parameters:m reclaimPolicy:s mountOptions:[s] allowVolumeExpansion:b volumeBindingMode:s allowedTopologies:[a]');

  C.SCHEMAS = S;

  var KIND_SCHEMA = {
    Pod: 'Pod', Deployment: 'Deployment', ReplicaSet: 'ReplicaSet', StatefulSet: 'StatefulSet', DaemonSet: 'DaemonSet',
    Job: 'Job', CronJob: 'CronJob', Service: 'Service', ConfigMap: 'ConfigMap', Secret: 'Secret', Namespace: 'Namespace',
    ServiceAccount: 'ServiceAccount', PersistentVolumeClaim: 'PersistentVolumeClaim', PersistentVolume: 'PersistentVolume',
    HorizontalPodAutoscaler: 'HorizontalPodAutoscaler', Role: 'Role', ClusterRole: 'ClusterRole', RoleBinding: 'RoleBinding',
    ClusterRoleBinding: 'ClusterRoleBinding', ResourceQuota: 'ResourceQuota', LimitRange: 'LimitRange',
    PodDisruptionBudget: 'PodDisruptionBudget', NetworkPolicy: 'NetworkPolicy', Ingress: 'Ingress', StorageClass: 'StorageClass',
  };

  function jsonType(v) {
    if (v === null || v === undefined) return 'null';
    if (Array.isArray(v)) return 'array';
    if (typeof v === 'object') return 'object';
    return typeof v;
  }

  function goTypeName(t) {
    if (t[0] === '[') return '[]' + goTypeName(t.slice(1, -1));
    if (GO[t]) return GO[t];
    if (S[t]) return S[t].go;
    return 'interface {}';
  }

  var QUANTITY_MSG = "quantities must match the regular expression '^([+-]?[0-9.]+)([eEinumkKMGTP]*[-+]?[0-9]*)$'";

  // Returns { error } (fatal decoding error) or { unknown: [paths] }.
  function decode(obj, kindName) {
    var root = KIND_SCHEMA[kindName];
    if (!root) return { unknown: [] };
    var unknown = [];
    var fatal = null;

    function typeErr(got, owner, goPath, t, value) {
      if (fatal) return;
      var num = got === 'number' && value !== undefined ? 'number ' + value : got;
      fatal = 'json: cannot unmarshal ' + num + ' into Go struct field ' + owner + '.' + goPath + ' of type ' + goTypeName(t);
    }

    function walk(value, t, path, goPath, owner) {
      if (fatal || value === null || value === undefined) return;
      var jt = jsonType(value);
      if (t === 'a' || t === 't') return;
      if (t[0] === '[') {
        if (jt !== 'array') return typeErr(jt, owner, goPath, t);
        var inner = t.slice(1, -1);
        value.forEach(function (item, i) { walk(item, inner, path + '[' + i + ']', goPath, owner); });
        return;
      }
      switch (t) {
        case 's': if (jt !== 'string') typeErr(jt, owner, goPath, t); return;
        case 'b': if (jt !== 'boolean') typeErr(jt, owner, goPath, t); return;
        case 'i': case 'l':
          if (jt !== 'number') return typeErr(jt, owner, goPath, t);
          if (!Number.isInteger(value) || (t === 'i' && Math.abs(value) > 2147483647)) typeErr('number', owner, goPath, t, value);
          return;
        case 'f': if (jt !== 'number') typeErr(jt, owner, goPath, t); return;
        case 'x':
          if (jt !== 'number' && jt !== 'string') typeErr(jt, owner, goPath, t);
          return;
        case 'q':
          if (!U.isQuantity(value)) fatal = fatal || QUANTITY_MSG;
          return;
        case 'm':
          if (jt !== 'object') return typeErr(jt, owner, goPath, t);
          Object.keys(value).forEach(function (k) {
            var vt = jsonType(value[k]);
            if (vt !== 'string' && vt !== 'null') typeErr(vt, owner, goPath, 's');
          });
          return;
        case 'r':
          if (jt !== 'object') return typeErr(jt, owner, goPath, t);
          Object.keys(value).forEach(function (k) {
            if (value[k] !== null && !U.isQuantity(value[k])) fatal = fatal || QUANTITY_MSG;
          });
          return;
        case 'B':
          if (jt !== 'object') return typeErr(jt, owner, goPath, t);
          Object.keys(value).forEach(function (k) {
            var v = value[k];
            if (v === null) return;
            if (typeof v !== 'string') return typeErr(jsonType(v), owner, goPath, '[s]');
            var bad = U.b64validate(v);
            if (bad >= 0) fatal = fatal || 'illegal base64 data at input byte ' + bad;
          });
          return;
        default:
          var sch = S[t];
          if (!sch) return;
          if (jt !== 'object') return typeErr(jt, owner, goPath, t);
          Object.keys(value).forEach(function (k) {
            var ft = sch.fields[k];
            var p = path ? path + '.' + k : k;
            var gp = goPath ? goPath + '.' + k : k;
            if (ft === undefined) { unknown.push(p); return; }
            walk(value[k], ft, p, gp, sch.short);
          });
      }
    }

    walk(obj, root, '', '', S[root].short);
    if (fatal) return { error: fatal };
    return { unknown: unknown };
  }
  C.decode = decode;
  C.QUANTITY_MSG = QUANTITY_MSG;
})();

/* ---------- 2. defaults and validation ---------- */
(function () {
  'use strict';

  var KS = globalThis.KubeSim;
  var U = KS.util;
  var C = KS._c;
  var F = C.F;

  var SUBDOMAIN_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
  var LABEL_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
  var DNS1035_RE = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;
  var MSG = {
    subdomain: "a lowercase RFC 1123 subdomain must consist of lower case alphanumeric characters, '-' or '.', and must start and end with an alphanumeric character (e.g. 'example.com', regex used for validation is '[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*')",
    label: "a lowercase RFC 1123 label must consist of lower case alphanumeric characters or '-', and must start and end with an alphanumeric character (e.g. 'my-name',  or '123-abc', regex used for validation is '[a-z0-9]([-a-z0-9]*[a-z0-9])?')",
    dns1035: "a DNS-1035 label must consist of lower case alphanumeric characters or '-', start with an alphabetic character, and end with an alphanumeric character (e.g. 'my-name',  or 'abc-123', regex used for validation is '[a-z]([-a-z0-9]*[a-z0-9])?')",
    labelKey: "name part must consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character (e.g. 'MyName',  or 'my.name',  or '123-abc', regex used for validation is '([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]')",
    labelValue: "a valid label must be an empty string or consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character (e.g. 'MyValue',  or 'my_value',  or '12345', regex used for validation is '(([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9])?')",
    configKey: "a valid config key must consist of alphanumeric characters, '-', '_' or '.' (e.g. 'key.name',  or 'KEY_NAME',  or 'key-name', regex used for validation is '[-._a-zA-Z0-9]+')",
    portName: 'must contain only alpha-numeric characters (a-z, 0-9), and hyphens (-)',
    portRange: 'must be between 1 and 65535, inclusive',
  };
  C.MSG = MSG;

  function nameErrors(kind, name, field) {
    field = field || 'metadata.name';
    var errs = [];
    if (kind === 'path') {
      if (name === '.' || name === '..') errs.push(F.invalid(field, name, "may not be '" + name + "'"));
      if (name.indexOf('/') >= 0) errs.push(F.invalid(field, name, "may not contain '/'"));
      if (name.indexOf('%') >= 0) errs.push(F.invalid(field, name, "may not contain '%'"));
      return errs;
    }
    var re = kind === 'label' ? LABEL_RE : kind === 'dns1035' ? DNS1035_RE : SUBDOMAIN_RE;
    if (!re.test(name)) errs.push(F.invalid(field, name, MSG[kind]));
    var max = kind === 'subdomain' ? 253 : 63;
    if (name.length > max) errs.push(F.invalid(field, name, 'must be no more than ' + max + ' characters'));
    return errs;
  }
  C.nameErrors = nameErrors;

  var NAME_KIND = { Namespace: 'label', Service: 'dns1035', StatefulSet: 'label', Role: 'path', ClusterRole: 'path', RoleBinding: 'path', ClusterRoleBinding: 'path' };

  function labelErrors(labels, field) {
    var errs = [];
    Object.keys(labels || {}).forEach(function (k) {
      var parts = k.split('/');
      var name = parts[parts.length - 1];
      if (parts.length > 2 || !/^([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]$/.test(name) || name.length > 63 ||
          (parts.length === 2 && !SUBDOMAIN_RE.test(parts[0]))) {
        errs.push(F.invalid(field, k, MSG.labelKey));
      }
      var v = labels[k] === null ? '' : String(labels[k]);
      if (v.length > 63) errs.push(F.invalid(field, v, 'must be no more than 63 characters'));
      else if (!/^(([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9])?$/.test(v)) errs.push(F.invalid(field, v, MSG.labelValue));
    });
    return errs;
  }
  C.labelErrors = labelErrors;

  function selectorGo(sel) {
    sel = sel || {};
    var ml = sel.matchLabels ? 'map[string]string{' + Object.keys(sel.matchLabels).sort().map(function (k) { return JSON.stringify(k) + ':' + JSON.stringify(String(sel.matchLabels[k])); }).join(', ') + '}' : 'map[string]string(nil)';
    var me = sel.matchExpressions && sel.matchExpressions.length ? '[]v1.LabelSelectorRequirement{' + sel.matchExpressions.map(function (e) {
      return 'v1.LabelSelectorRequirement{Key:' + JSON.stringify(e.key) + ', Operator:' + JSON.stringify(e.operator) + ', Values:[]string{' + (e.values || []).map(function (v) { return JSON.stringify(v); }).join(', ') + '}}';
    }).join(', ') + '}' : '[]v1.LabelSelectorRequirement(nil)';
    return 'v1.LabelSelector{MatchLabels:' + ml + ', MatchExpressions:' + me + '}';
  }
  C.selectorGo = selectorGo;

  function intstrGo(v) {
    if (typeof v === 'number') return 'intstr.IntOrString{Type:0, IntVal:' + v + ', StrVal:""}';
    return 'intstr.IntOrString{Type:1, IntVal:0, StrVal:' + JSON.stringify(String(v)) + '}';
  }

  function raw(field, detail) { return { reason: 'FieldValueInvalid', field: field, detailMessage: detail, message: field + ': ' + detail }; }

  /* ---- defaults ---- */

  function isLatest(image) {
    if (!image) return true;
    var ref = image.split('@')[0];
    var lastSlash = ref.lastIndexOf('/');
    var colon = ref.lastIndexOf(':');
    if (colon <= lastSlash) return image.indexOf('@') < 0;
    return ref.slice(colon + 1) === 'latest';
  }

  function defaultProbe(p) {
    if (!p) return;
    if (p.timeoutSeconds === undefined) p.timeoutSeconds = 1;
    if (p.periodSeconds === undefined) p.periodSeconds = 10;
    if (p.successThreshold === undefined) p.successThreshold = 1;
    if (p.failureThreshold === undefined) p.failureThreshold = 3;
    if (p.httpGet) {
      if (p.httpGet.path === undefined) p.httpGet.path = '/';
      if (p.httpGet.scheme === undefined) p.httpGet.scheme = 'HTTP';
    }
    if (p.grpc && p.grpc.service === undefined) p.grpc.service = '';
  }

  function defaultContainer(c) {
    if (!c || typeof c !== 'object') return;
    if (c.imagePullPolicy === undefined) c.imagePullPolicy = isLatest(c.image) ? 'Always' : 'IfNotPresent';
    if (c.terminationMessagePath === undefined) c.terminationMessagePath = '/dev/termination-log';
    if (c.terminationMessagePolicy === undefined) c.terminationMessagePolicy = 'File';
    if (c.resources === undefined) c.resources = {};
    (c.ports || []).forEach(function (p) { if (p && p.protocol === undefined) p.protocol = 'TCP'; });
    (c.env || []).forEach(function (e) {
      if (e && e.valueFrom && e.valueFrom.fieldRef && e.valueFrom.fieldRef.apiVersion === undefined) e.valueFrom.fieldRef.apiVersion = 'v1';
      if (e && e.valueFrom && e.valueFrom.resourceFieldRef && e.valueFrom.resourceFieldRef.divisor === undefined) e.valueFrom.resourceFieldRef.divisor = '0';
    });
    defaultProbe(c.livenessProbe);
    defaultProbe(c.readinessProbe);
    defaultProbe(c.startupProbe);
    ['limits', 'requests'].forEach(function (k) {
      var rl = c.resources && c.resources[k];
      if (rl) Object.keys(rl).forEach(function (r) { rl[r] = U.canonicalQuantity(rl[r]); });
    });
    var lim = c.resources && c.resources.limits;
    if (lim && (!c.resources.requests || Object.keys(c.resources.requests).length === 0 || true)) {
      Object.keys(lim).forEach(function (r) {
        c.resources.requests = c.resources.requests || {};
        if (c.resources.requests[r] === undefined) c.resources.requests[r] = lim[r];
      });
    }
  }

  function defaultPodSpec(spec) {
    if (!spec || typeof spec !== 'object') return;
    if (spec.restartPolicy === undefined) spec.restartPolicy = 'Always';
    if (spec.terminationGracePeriodSeconds === undefined) spec.terminationGracePeriodSeconds = 30;
    if (spec.dnsPolicy === undefined) spec.dnsPolicy = 'ClusterFirst';
    if (spec.securityContext === undefined) spec.securityContext = {};
    if (spec.schedulerName === undefined) spec.schedulerName = 'default-scheduler';
    if (spec.enableServiceLinks === undefined) spec.enableServiceLinks = true;
    (spec.containers || []).forEach(defaultContainer);
    (spec.initContainers || []).forEach(defaultContainer);
    (spec.volumes || []).forEach(function (v) {
      if (!v) return;
      if (v.configMap && v.configMap.defaultMode === undefined) v.configMap.defaultMode = 420;
      if (v.secret && v.secret.defaultMode === undefined) v.secret.defaultMode = 420;
      if (v.projected && v.projected.defaultMode === undefined) v.projected.defaultMode = 420;
      if (v.hostPath && v.hostPath.type === undefined) v.hostPath.type = '';
      if (v.downwardAPI && v.downwardAPI.defaultMode === undefined) v.downwardAPI.defaultMode = 420;
    });
    (spec.tolerations || []).forEach(function (t) { if (t && t.operator === undefined && t.key !== undefined) t.operator = 'Equal'; });
  }

  function defaultTemplate(tpl) {
    if (!tpl || typeof tpl !== 'object') return;
    defaultPodSpec(tpl.spec);
  }

  var DEFAULTS = {
    Pod: function (o) { defaultPodSpec(o.spec); },
    Deployment: function (o) {
      var s = o.spec = o.spec || {};
      if (s.replicas === undefined) s.replicas = 1;
      if (s.strategy === undefined) s.strategy = {};
      if (s.strategy.type === undefined) s.strategy.type = 'RollingUpdate';
      if (s.strategy.type === 'RollingUpdate') {
        s.strategy.rollingUpdate = s.strategy.rollingUpdate || {};
        if (s.strategy.rollingUpdate.maxUnavailable === undefined) s.strategy.rollingUpdate.maxUnavailable = '25%';
        if (s.strategy.rollingUpdate.maxSurge === undefined) s.strategy.rollingUpdate.maxSurge = '25%';
      }
      if (s.revisionHistoryLimit === undefined) s.revisionHistoryLimit = 10;
      if (s.progressDeadlineSeconds === undefined) s.progressDeadlineSeconds = 600;
      defaultTemplate(s.template);
    },
    ReplicaSet: function (o) {
      var s = o.spec = o.spec || {};
      if (s.replicas === undefined) s.replicas = 1;
      defaultTemplate(s.template);
    },
    StatefulSet: function (o) {
      var s = o.spec = o.spec || {};
      if (s.replicas === undefined) s.replicas = 1;
      if (s.podManagementPolicy === undefined) s.podManagementPolicy = 'OrderedReady';
      if (s.updateStrategy === undefined) s.updateStrategy = { type: 'RollingUpdate' };
      if (s.updateStrategy.type === 'RollingUpdate' && s.updateStrategy.rollingUpdate === undefined) s.updateStrategy.rollingUpdate = { partition: 0 };
      if (s.revisionHistoryLimit === undefined) s.revisionHistoryLimit = 10;
      if (s.persistentVolumeClaimRetentionPolicy === undefined) s.persistentVolumeClaimRetentionPolicy = { whenDeleted: 'Retain', whenScaled: 'Retain' };
      (s.volumeClaimTemplates || []).forEach(function (t) {
        if (!t) return;
        t.apiVersion = t.apiVersion || 'v1';
        t.kind = t.kind || 'PersistentVolumeClaim';
        t.spec = t.spec || {};
        if (t.spec.volumeMode === undefined) t.spec.volumeMode = 'Filesystem';
        if (t.status === undefined) t.status = { phase: 'Pending' };
      });
      defaultTemplate(s.template);
    },
    DaemonSet: function (o) {
      var s = o.spec = o.spec || {};
      if (s.updateStrategy === undefined) s.updateStrategy = { type: 'RollingUpdate' };
      if (s.updateStrategy.type === 'RollingUpdate') {
        s.updateStrategy.rollingUpdate = s.updateStrategy.rollingUpdate || {};
        if (s.updateStrategy.rollingUpdate.maxUnavailable === undefined) s.updateStrategy.rollingUpdate.maxUnavailable = 1;
        if (s.updateStrategy.rollingUpdate.maxSurge === undefined) s.updateStrategy.rollingUpdate.maxSurge = 0;
      }
      if (s.revisionHistoryLimit === undefined) s.revisionHistoryLimit = 10;
      defaultTemplate(s.template);
    },
    Job: function (o) {
      var s = o.spec = o.spec || {};
      if (s.completions === undefined && s.parallelism === undefined) s.completions = 1;
      if (s.parallelism === undefined) s.parallelism = 1;
      if (s.backoffLimit === undefined) s.backoffLimit = 6;
      if (s.completionMode === undefined) s.completionMode = 'NonIndexed';
      if (s.suspend === undefined) s.suspend = false;
      if (s.podReplacementPolicy === undefined) s.podReplacementPolicy = 'TerminatingOrFailed';
      if (s.manualSelector === undefined) {
        // selector and labels are generated at creation time (needs the uid)
      }
      defaultTemplate(s.template);
    },
    CronJob: function (o) {
      var s = o.spec = o.spec || {};
      if (s.concurrencyPolicy === undefined) s.concurrencyPolicy = 'Allow';
      if (s.suspend === undefined) s.suspend = false;
      if (s.successfulJobsHistoryLimit === undefined) s.successfulJobsHistoryLimit = 3;
      if (s.failedJobsHistoryLimit === undefined) s.failedJobsHistoryLimit = 1;
      if (s.jobTemplate && s.jobTemplate.spec) {
        var js = s.jobTemplate.spec;
        if (js.completions === undefined && js.parallelism === undefined) js.completions = 1;
        if (js.parallelism === undefined) js.parallelism = 1;
        if (js.backoffLimit === undefined) js.backoffLimit = 6;
        if (js.completionMode === undefined) js.completionMode = 'NonIndexed';
        if (js.suspend === undefined) js.suspend = false;
        if (js.podReplacementPolicy === undefined) js.podReplacementPolicy = 'TerminatingOrFailed';
        defaultTemplate(js.template);
      }
    },
    Service: function (o) {
      var s = o.spec = o.spec || {};
      if (s.type === undefined) s.type = 'ClusterIP';
      if (s.sessionAffinity === undefined) s.sessionAffinity = 'None';
      if (s.type !== 'ExternalName') {
        if (s.internalTrafficPolicy === undefined) s.internalTrafficPolicy = 'Cluster';
        if (s.ipFamilies === undefined) s.ipFamilies = ['IPv4'];
        if (s.ipFamilyPolicy === undefined) s.ipFamilyPolicy = 'SingleStack';
      }
      if ((s.type === 'NodePort' || s.type === 'LoadBalancer') && s.externalTrafficPolicy === undefined) s.externalTrafficPolicy = 'Cluster';
      if (s.type === 'LoadBalancer' && s.allocateLoadBalancerNodePorts === undefined) s.allocateLoadBalancerNodePorts = true;
      (s.ports || []).forEach(function (p) {
        if (!p) return;
        if (p.protocol === undefined) p.protocol = 'TCP';
        if (p.targetPort === undefined && p.port !== undefined) p.targetPort = p.port;
      });
    },
    PersistentVolumeClaim: function (o) {
      var s = o.spec = o.spec || {};
      if (s.volumeMode === undefined) s.volumeMode = 'Filesystem';
      var req = s.resources && s.resources.requests;
      if (req) Object.keys(req).forEach(function (k) { req[k] = U.canonicalQuantity(req[k]); });
    },
    PersistentVolume: function (o) {
      var s = o.spec = o.spec || {};
      if (s.persistentVolumeReclaimPolicy === undefined) s.persistentVolumeReclaimPolicy = 'Retain';
      if (s.volumeMode === undefined) s.volumeMode = 'Filesystem';
      if (s.hostPath && s.hostPath.type === undefined) s.hostPath.type = '';
    },
    Namespace: function (o) {
      o.spec = o.spec || {};
      if (!o.spec.finalizers) o.spec.finalizers = ['kubernetes'];
      o.metadata.labels = o.metadata.labels || {};
      o.metadata.labels['kubernetes.io/metadata.name'] = o.metadata.name;
    },
    Secret: function (o) {
      if (o.type === undefined) o.type = 'Opaque';
      if (o.stringData) {
        o.data = o.data || {};
        Object.keys(o.stringData).forEach(function (k) { o.data[k] = U.b64encode(o.stringData[k] === null ? '' : String(o.stringData[k])); });
        delete o.stringData;
      }
    },
    HorizontalPodAutoscaler: function (o) {
      var s = o.spec = o.spec || {};
      if (s.minReplicas === undefined) s.minReplicas = 1;
      s.behavior = s.behavior || {};
      var b = s.behavior;
      b.scaleUp = b.scaleUp || {};
      if (b.scaleUp.stabilizationWindowSeconds === undefined) b.scaleUp.stabilizationWindowSeconds = 0;
      if (b.scaleUp.selectPolicy === undefined) b.scaleUp.selectPolicy = 'Max';
      if (b.scaleUp.policies === undefined) b.scaleUp.policies = [{ type: 'Pods', value: 4, periodSeconds: 15 }, { type: 'Percent', value: 100, periodSeconds: 15 }];
      b.scaleDown = b.scaleDown || {};
      if (b.scaleDown.stabilizationWindowSeconds === undefined) b.scaleDown.stabilizationWindowSeconds = 300;
      if (b.scaleDown.selectPolicy === undefined) b.scaleDown.selectPolicy = 'Max';
      if (b.scaleDown.policies === undefined) b.scaleDown.policies = [{ type: 'Percent', value: 100, periodSeconds: 15 }];
      (s.metrics || []).forEach(function (m) {
        if (m && m.resource && m.resource.target && m.resource.target.averageValue !== undefined) m.resource.target.averageValue = U.canonicalQuantity(m.resource.target.averageValue);
      });
    },
    StorageClass: function (o) {
      if (o.reclaimPolicy === undefined) o.reclaimPolicy = 'Delete';
      if (o.volumeBindingMode === undefined) o.volumeBindingMode = 'Immediate';
    },
    NetworkPolicy: function (o) {
      var s = o.spec = o.spec || {};
      if (s.podSelector === undefined) s.podSelector = {};
      if (s.policyTypes === undefined) {
        s.policyTypes = ['Ingress'];
        if (s.egress && s.egress.length) s.policyTypes.push('Egress');
      }
    },
    LimitRange: function (o) {
      ((o.spec && o.spec.limits) || []).forEach(function (l) {
        if (!l || l.type !== 'Container') return;
        if (l.max && !l.default) l.default = Object.assign({}, l.max);
        if (l.max && l.default) Object.keys(l.max).forEach(function (k) { if (l.default[k] === undefined) l.default[k] = l.max[k]; });
        if (l.default && !l.defaultRequest) l.defaultRequest = Object.assign({}, l.default);
        if (l.min && l.defaultRequest) Object.keys(l.min).forEach(function (k) { if (l.defaultRequest[k] === undefined) l.defaultRequest[k] = l.min[k]; });
        ['max', 'min', 'default', 'defaultRequest', 'maxLimitRequestRatio'].forEach(function (k) {
          if (l[k]) Object.keys(l[k]).forEach(function (r) { l[k][r] = U.canonicalQuantity(l[k][r]); });
        });
      });
    },
    ResourceQuota: function (o) {
      var h = o.spec && o.spec.hard;
      if (h) Object.keys(h).forEach(function (k) { h[k] = U.canonicalQuantity(h[k]); });
    },
    Ingress: function (o) {
      ((o.spec && o.spec.rules) || []).forEach(function (r) {
        ((r && r.http && r.http.paths) || []).forEach(function (p) { if (p && p.path === undefined && p.pathType === 'ImplementationSpecific') p.path = '/'; });
      });
    },
  };

  C.defaults = function (def, obj) {
    var fn = def.builtin && DEFAULTS[def.kind];
    if (fn) fn(obj);
  };
  C.isLatest = isLatest;

  /* ---- validation ---- */

  var RESTART = ['Always', 'OnFailure', 'Never'];
  var PULL = ['Always', 'IfNotPresent', 'Never'];
  var PROTO = ['SCTP', 'TCP', 'UDP'];
  var EFFECTS = ['NoSchedule', 'PreferNoSchedule', 'NoExecute'];

  function validatePort(field, value, errs, allowName) {
    if (typeof value === 'string' && allowName) {
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(value) || !/[a-z]/.test(value) || /--/.test(value)) errs.push(F.invalid(field, value, MSG.portName));
      else if (value.length > 15) errs.push(F.invalid(field, value, 'must be no more than 15 characters'));
      return;
    }
    var n = typeof value === 'string' ? parseInt(value, 10) : value;
    if (!(n >= 1 && n <= 65535)) errs.push(F.invalid(field, value, MSG.portRange));
  }

  function validateProbe(p, field, errs, isLiveness) {
    if (!p) return;
    var handlers = ['exec', 'httpGet', 'tcpSocket', 'grpc'].filter(function (h) { return p[h]; });
    if (!handlers.length) errs.push(F.required(field, 'must specify a handler type'));
    if (handlers.length > 1) errs.push(F.forbidden(field + '.' + handlers[1], 'may not specify more than 1 handler type'));
    if (p.httpGet) {
      if (p.httpGet.port === undefined) errs.push(F.required(field + '.httpGet.port', ''));
      else validatePort(field + '.httpGet.port', p.httpGet.port, errs, true);
      if (p.httpGet.scheme && ['HTTP', 'HTTPS'].indexOf(p.httpGet.scheme) < 0) errs.push(F.notSupported(field + '.httpGet.scheme', p.httpGet.scheme, ['HTTP', 'HTTPS']));
    }
    if (p.tcpSocket) {
      if (p.tcpSocket.port === undefined) errs.push(F.required(field + '.tcpSocket.port', ''));
      else validatePort(field + '.tcpSocket.port', p.tcpSocket.port, errs, true);
    }
    if (p.exec && (!p.exec.command || !p.exec.command.length)) errs.push(F.required(field + '.exec.command', ''));
    if (isLiveness && p.successThreshold !== undefined && p.successThreshold !== 1) errs.push(F.invalid(field + '.successThreshold', p.successThreshold, 'must be 1'));
    ['initialDelaySeconds', 'timeoutSeconds', 'periodSeconds', 'successThreshold', 'failureThreshold'].forEach(function (k) {
      if (p[k] !== undefined && p[k] < (k === 'initialDelaySeconds' ? 0 : 1)) errs.push(F.invalid(field + '.' + k, p[k], 'must be greater than or equal to ' + (k === 'initialDelaySeconds' ? 0 : 1)));
    });
  }

  function validateContainers(list, field, volumes, errs, isInit) {
    var names = {};
    (list || []).forEach(function (c, i) {
      var f = field + '[' + i + ']';
      if (!c || typeof c !== 'object') return;
      if (!c.name) errs.push(F.required(f + '.name', ''));
      else {
        if (!LABEL_RE.test(c.name)) errs.push(F.invalid(f + '.name', c.name, MSG.label));
        if (names[c.name]) errs.push(F.duplicate(f + '.name', c.name));
        names[c.name] = true;
      }
      if (!c.image) errs.push(F.required(f + '.image', ''));
      if (c.imagePullPolicy && PULL.indexOf(c.imagePullPolicy) < 0) errs.push(F.notSupported(f + '.imagePullPolicy', c.imagePullPolicy, PULL));
      var portNames = {};
      (c.ports || []).forEach(function (p, j) {
        var pf = f + '.ports[' + j + ']';
        if (p.containerPort === undefined || p.containerPort === 0) {
          if (p.containerPort === undefined) errs.push(F.required(pf + '.containerPort', ''));
          else errs.push(F.invalid(pf + '.containerPort', 0, MSG.portRange));
        } else validatePort(pf + '.containerPort', p.containerPort, errs, false);
        if (p.hostPort) validatePort(pf + '.hostPort', p.hostPort, errs, false);
        if (p.protocol && PROTO.indexOf(p.protocol) < 0) errs.push(F.notSupported(pf + '.protocol', p.protocol, PROTO));
        if (p.name) {
          validatePort(pf + '.name', p.name, errs, true);
          if (portNames[p.name]) errs.push(F.duplicate(pf + '.name', p.name));
          portNames[p.name] = true;
        }
      });
      (c.env || []).forEach(function (e, j) {
        var ef = f + '.env[' + j + ']';
        if (!e || !e.name) { errs.push(F.required(ef + '.name', '')); return; }
        if (/=/.test(e.name) || /[^\x20-\x7e]/.test(e.name)) errs.push(F.invalid(ef + '.name', e.name, "a valid environment variable name must consist only of printable ASCII characters other than '='"));
        if (e.valueFrom && e.value) errs.push(F.invalid(ef + '.valueFrom', '', 'may not be specified when `value` is not empty'));
        var vf = e.valueFrom;
        if (vf) {
          var srcs = ['fieldRef', 'resourceFieldRef', 'configMapKeyRef', 'secretKeyRef', 'fileKeyRef'].filter(function (k) { return vf[k]; });
          if (srcs.length !== 1) errs.push(F.invalid(ef + '.valueFrom', '', 'must specify one of: `fieldRef`, `resourceFieldRef`, `configMapKeyRef` or `secretKeyRef`'));
          ['configMapKeyRef', 'secretKeyRef'].forEach(function (k) {
            if (vf[k] && !vf[k].key) errs.push(F.required(ef + '.valueFrom.' + k + '.key', ''));
            if (vf[k] && !vf[k].name) errs.push(F.required(ef + '.valueFrom.' + k + '.name', ''));
          });
        }
      });
      var mountPaths = {};
      (c.volumeMounts || []).forEach(function (m, j) {
        var mf = f + '.volumeMounts[' + j + ']';
        if (!m.name) errs.push(F.required(mf + '.name', ''));
        else if (!volumes[m.name]) errs.push(F.notFound(mf + '.name', m.name));
        if (!m.mountPath) errs.push(F.required(mf + '.mountPath', ''));
        else {
          if (mountPaths[m.mountPath]) errs.push(F.invalid(mf + '.mountPath', m.mountPath, 'must be unique'));
          mountPaths[m.mountPath] = true;
        }
      });
      var res = c.resources || {};
      Object.keys(res.limits || {}).forEach(function (r) {
        var req = res.requests && res.requests[r];
        if (req !== undefined && U.parseQuantity(req) > U.parseQuantity(res.limits[r])) {
          errs.push(F.invalid(f + '.resources.requests', String(req), 'must be less than or equal to ' + r + ' limit of ' + res.limits[r]));
        }
      });
      validateProbe(c.livenessProbe, f + '.livenessProbe', errs, true);
      validateProbe(c.readinessProbe, f + '.readinessProbe', errs, false);
      validateProbe(c.startupProbe, f + '.startupProbe', errs, true);
      if (c.restartPolicy !== undefined) {
        if (!isInit) errs.push(F.forbidden(f + '.restartPolicy', 'may not be set for non-init containers'));
        else if (c.restartPolicy !== 'Always') errs.push(F.notSupported(f + '.restartPolicy', c.restartPolicy, ['Always']));
      }
      if (isInit && c.restartPolicy !== 'Always') {
        if (c.readinessProbe) errs.push(F.forbidden(f + '.readinessProbe', 'may not be set for init containers without restartPolicy=Always'));
        if (c.livenessProbe) errs.push(F.forbidden(f + '.livenessProbe', 'may not be set for init containers without restartPolicy=Always'));
      }
    });
    return names;
  }

  var VOLUME_SOURCES = ['hostPath', 'emptyDir', 'gcePersistentDisk', 'awsElasticBlockStore', 'gitRepo', 'secret', 'nfs', 'iscsi', 'glusterfs', 'persistentVolumeClaim', 'rbd', 'flexVolume', 'cinder', 'cephfs', 'flocker', 'downwardAPI', 'fc', 'azureFile', 'configMap', 'vsphereVolume', 'quobyte', 'azureDisk', 'photonPersistentDisk', 'projected', 'portworxVolume', 'scaleIO', 'storageos', 'csi', 'ephemeral', 'image'];

  function validatePodSpec(spec, field, errs, opts) {
    opts = opts || {};
    if (!spec || typeof spec !== 'object') { errs.push(F.required(field, '')); return; }
    var volumes = {};
    (spec.volumes || []).forEach(function (v, i) {
      var vf = field + '.volumes[' + i + ']';
      if (!v || !v.name) { errs.push(F.required(vf + '.name', '')); return; }
      if (!LABEL_RE.test(v.name)) errs.push(F.invalid(vf + '.name', v.name, MSG.label));
      if (volumes[v.name]) errs.push(F.duplicate(vf + '.name', v.name));
      volumes[v.name] = true;
      var srcs = VOLUME_SOURCES.filter(function (s) { return v[s]; });
      if (!srcs.length) errs.push(F.required(vf, 'must specify a volume type'));
      else if (srcs.length > 1) errs.push(F.forbidden(vf + '.' + srcs[1], 'may not specify more than 1 volume type'));
      if (v.configMap && !v.configMap.name) errs.push(F.required(vf + '.configMap.name', ''));
      if (v.secret && !v.secret.secretName) errs.push(F.required(vf + '.secret.secretName', ''));
      if (v.persistentVolumeClaim && !v.persistentVolumeClaim.claimName) errs.push(F.required(vf + '.persistentVolumeClaim.claimName', ''));
      if (v.hostPath && !v.hostPath.path) errs.push(F.required(vf + '.hostPath.path', ''));
    });
    (opts.extraVolumes || []).forEach(function (n) { if (n) volumes[n] = true; });
    if (!spec.containers || !spec.containers.length) errs.push(F.required(field + '.containers', ''));
    var names = validateContainers(spec.containers, field + '.containers', volumes, errs, false);
    var initNames = validateContainers(spec.initContainers, field + '.initContainers', volumes, errs, true);
    Object.keys(initNames).forEach(function (n) {
      if (names[n]) errs.push(F.duplicate(field + '.initContainers[' + (spec.initContainers || []).map(function (c) { return c.name; }).indexOf(n) + '].name', n));
    });
    var allowed = opts.restartPolicies || RESTART;
    if (spec.restartPolicy !== undefined && allowed.indexOf(spec.restartPolicy) < 0) {
      if (opts.jobRestart && spec.restartPolicy === 'Always') errs.push(F.required(field + '.restartPolicy', 'valid values: "OnFailure", "Never"'));
      else errs.push(F.notSupported(field + '.restartPolicy', spec.restartPolicy, allowed));
    }
    if (spec.dnsPolicy && ['ClusterFirstWithHostNet', 'ClusterFirst', 'Default', 'None'].indexOf(spec.dnsPolicy) < 0) {
      errs.push(F.notSupported(field + '.dnsPolicy', spec.dnsPolicy, ['ClusterFirst', 'ClusterFirstWithHostNet', 'Default', 'None']));
    }
    (spec.tolerations || []).forEach(function (t, i) {
      var tf = field + '.tolerations[' + i + ']';
      if (t.operator && ['Exists', 'Equal'].indexOf(t.operator) < 0) errs.push(F.notSupported(tf + '.operator', t.operator, ['Equal', 'Exists']));
      if (t.operator === 'Exists' && t.value) errs.push(F.invalid(tf + '.operator', t.operator, "value must be empty when `operator` is 'Exists'"));
      if (t.effect && EFFECTS.indexOf(t.effect) < 0) errs.push(F.notSupported(tf + '.effect', t.effect, EFFECTS));
      if (t.tolerationSeconds !== undefined && t.effect !== 'NoExecute') errs.push(F.invalid(tf + '.effect', t.effect || '', "effect must be 'NoExecute' when `tolerationSeconds` is set"));
    });
    if (spec.nodeSelector) labelErrors(spec.nodeSelector, field + '.nodeSelector').forEach(function (e) { errs.push(e); });
    if (spec.terminationGracePeriodSeconds !== undefined && spec.terminationGracePeriodSeconds < 0) {
      errs.push(F.invalid(field + '.terminationGracePeriodSeconds', spec.terminationGracePeriodSeconds, 'must be greater than or equal to 0'));
    }
  }

  function validateTemplate(spec, field, errs, opts) {
    var tpl = spec.template;
    if (!tpl) { errs.push(F.required(field + '.template', '')); return; }
    var labels = (tpl.metadata && tpl.metadata.labels) || {};
    labelErrors(labels, field + '.template.metadata.labels').forEach(function (e) { errs.push(e); });
    if (opts.selector !== false) {
      if (!spec.selector) errs.push(F.required(field + '.selector', ''));
      else if (!(spec.selector.matchLabels && Object.keys(spec.selector.matchLabels).length) && !(spec.selector.matchExpressions && spec.selector.matchExpressions.length)) {
        errs.push(F.invalid(field + '.selector', null, 'empty selector is invalid for ' + opts.what).constructor && raw(field + '.selector', 'Invalid value: ' + selectorGo(spec.selector) + ': empty selector is invalid for ' + opts.what));
      } else if (!U.matchLabels(spec.selector, labels)) {
        errs.push(raw(field + '.template.metadata.labels', 'Invalid value: ' + C.goValue(labels) + ': `selector` does not match template `labels`'));
      }
    }
    validatePodSpec(tpl.spec, field + '.template.spec', errs, opts);
  }

  function nonNegative(obj, keys, field, errs) {
    keys.forEach(function (k) {
      if (obj[k] !== undefined && obj[k] < 0) errs.push(F.invalid(field + '.' + k, obj[k], 'must be greater than or equal to 0'));
    });
  }

  function pct(v) { return typeof v === 'string' && /^\d+%$/.test(v); }

  var CRON_FIELD = /^(\*|\?|[0-9A-Za-z]+(-[0-9A-Za-z]+)?)(\/\d+)?(,(\*|[0-9A-Za-z]+(-[0-9A-Za-z]+)?)(\/\d+)?)*$/;

  function cronError(schedule) {
    if (typeof schedule !== 'string' || !schedule.trim()) return 'Required value';
    var s = schedule.trim();
    if (/^@(yearly|annually|monthly|weekly|daily|midnight|hourly)$/.test(s) || /^@every\s+\S+$/.test(s)) return null;
    var tz = /^(CRON_TZ|TZ)=\S+\s+(.*)$/.exec(s);
    if (tz) return 'cannot use TZ or CRON_TZ in schedule, use timeZone field instead';
    var fields = s.split(/\s+/);
    if (fields.length !== 5) return 'expected exactly 5 fields, found ' + fields.length + ': ' + s;
    for (var i = 0; i < 5; i++) {
      if (!CRON_FIELD.test(fields[i])) return 'failed to parse int from ' + fields[i].replace(/^.*[^0-9A-Za-z]/, '') + ': strconv.Atoi: parsing "' + fields[i] + '": invalid syntax';
    }
    return null;
  }
  C.cronError = cronError;

  var VALIDATORS = {
    Pod: function (o, old) {
      var errs = [];
      validatePodSpec(o.spec, 'spec', errs);
      if (old) {
        var a = U.clone(o.spec), b = U.clone(old.spec);
        (a.containers || []).forEach(function (c) { delete c.image; });
        (b.containers || []).forEach(function (c) { delete c.image; });
        (a.initContainers || []).forEach(function (c) { delete c.image; });
        (b.initContainers || []).forEach(function (c) { delete c.image; });
        delete a.activeDeadlineSeconds; delete b.activeDeadlineSeconds;
        delete a.tolerations; delete b.tolerations;
        delete a.terminationGracePeriodSeconds; delete b.terminationGracePeriodSeconds;
        if (!U.deepEqual(a, b)) {
          errs.push(F.forbidden('spec', 'pod updates may not change fields other than `spec.containers[*].image`,`spec.initContainers[*].image`,`spec.activeDeadlineSeconds`,`spec.tolerations` (only additions to existing tolerations),`spec.terminationGracePeriodSeconds` (allow it to be set to 1 if it was previously negative)'));
        }
      }
      return errs;
    },
    Deployment: function (o, old) {
      var errs = [];
      var s = o.spec || {};
      nonNegative(s, ['replicas', 'minReadySeconds', 'revisionHistoryLimit'], 'spec', errs);
      validateTemplate(s, 'spec', errs, { what: 'deployment', restartPolicies: ['Always'] });
      var st = s.strategy || {};
      if (st.type && ['Recreate', 'RollingUpdate'].indexOf(st.type) < 0) errs.push(F.notSupported('spec.strategy.type', st.type, ['Recreate', 'RollingUpdate']));
      if (st.type === 'Recreate' && st.rollingUpdate) errs.push(F.forbidden('spec.strategy.rollingUpdate', "may not be specified when strategy `type` is 'Recreate'"));
      var ru = st.rollingUpdate;
      if (st.type === 'RollingUpdate' && ru) {
        var zero = function (v) { return v === 0 || v === '0%' || v === '0'; };
        if (zero(ru.maxUnavailable) && zero(ru.maxSurge)) errs.push(raw('spec.strategy.rollingUpdate.maxUnavailable', 'Invalid value: ' + intstrGo(ru.maxUnavailable) + ': may not be 0 when `maxSurge` is 0'));
        ['maxUnavailable', 'maxSurge'].forEach(function (k) {
          var v = ru[k];
          if (typeof v === 'string' && !pct(v)) errs.push(F.invalid('spec.strategy.rollingUpdate.' + k, v, "a valid percent string must be a numeric string followed by an ending '%' (e.g. '1%',  or '93%', regex used for validation is '[0-9]+%')"));
          if (pct(v) && k === 'maxUnavailable' && parseInt(v, 10) > 100) errs.push(F.invalid('spec.strategy.rollingUpdate.maxUnavailable', v, 'must not be greater than 100%'));
        });
      }
      if (s.progressDeadlineSeconds !== undefined && s.progressDeadlineSeconds <= (s.minReadySeconds || 0)) {
        errs.push(F.invalid('spec.progressDeadlineSeconds', s.progressDeadlineSeconds, 'must be greater than minReadySeconds'));
      }
      if (old && old.spec && !U.deepEqual(old.spec.selector, s.selector)) {
        errs.push(raw('spec.selector', 'Invalid value: ' + selectorGo(s.selector) + ': field is immutable'));
      }
      return errs;
    },
    ReplicaSet: function (o, old) {
      var errs = [];
      nonNegative(o.spec || {}, ['replicas', 'minReadySeconds'], 'spec', errs);
      validateTemplate(o.spec || {}, 'spec', errs, { what: 'replicaset', restartPolicies: ['Always'] });
      if (old && old.spec && !U.deepEqual(old.spec.selector, o.spec.selector)) errs.push(raw('spec.selector', 'Invalid value: ' + selectorGo(o.spec.selector) + ': field is immutable'));
      return errs;
    },
    StatefulSet: function (o, old) {
      var errs = [];
      var s = o.spec || {};
      nonNegative(s, ['replicas', 'minReadySeconds'], 'spec', errs);
      validateTemplate(s, 'spec', errs, { what: 'statefulset', restartPolicies: ['Always'], extraVolumes: (s.volumeClaimTemplates || []).map(function (t) { return t && t.metadata && t.metadata.name; }) });
      if (s.podManagementPolicy && ['OrderedReady', 'Parallel'].indexOf(s.podManagementPolicy) < 0) errs.push(F.notSupported('spec.podManagementPolicy', s.podManagementPolicy, ['OrderedReady', 'Parallel']));
      if (old) {
        var a = U.clone(s), b = U.clone(old.spec || {});
        ['replicas', 'ordinals', 'template', 'updateStrategy', 'persistentVolumeClaimRetentionPolicy', 'minReadySeconds'].forEach(function (k) { delete a[k]; delete b[k]; });
        if (!U.deepEqual(a, b)) errs.push(F.forbidden('spec', "updates to statefulset spec for fields other than 'replicas', 'ordinals', 'template', 'updateStrategy', 'persistentVolumeClaimRetentionPolicy' and 'minReadySeconds' are forbidden"));
      }
      return errs;
    },
    DaemonSet: function (o, old) {
      var errs = [];
      validateTemplate(o.spec || {}, 'spec', errs, { what: 'daemonset', restartPolicies: ['Always'] });
      if (old && old.spec && !U.deepEqual(old.spec.selector, o.spec.selector)) errs.push(raw('spec.selector', 'Invalid value: ' + selectorGo(o.spec.selector) + ': field is immutable'));
      return errs;
    },
    Job: function (o, old) {
      var errs = [];
      var s = o.spec || {};
      nonNegative(s, ['parallelism', 'completions', 'backoffLimit', 'ttlSecondsAfterFinished'], 'spec', errs);
      if (s.activeDeadlineSeconds !== undefined && s.activeDeadlineSeconds <= 0) errs.push(F.invalid('spec.activeDeadlineSeconds', s.activeDeadlineSeconds, 'must be greater than 0'));
      if (s.completionMode && ['NonIndexed', 'Indexed'].indexOf(s.completionMode) < 0) errs.push(F.notSupported('spec.completionMode', s.completionMode, ['NonIndexed', 'Indexed']));
      validateTemplate(s, 'spec', errs, { selector: s.manualSelector ? true : false, what: 'job', restartPolicies: ['OnFailure', 'Never'], jobRestart: true });
      var rp = s.template && s.template.spec && s.template.spec.restartPolicy;
      if (s.template && s.template.spec && rp === undefined) errs.push(F.required('spec.template.spec.restartPolicy', 'valid values: "OnFailure", "Never"'));
      if (old && old.spec && !U.deepEqual(stripJobLabels(old.spec.template), stripJobLabels(s.template))) {
        errs.push(raw('spec.template', 'Invalid value: core.PodTemplateSpec{...}: field is immutable'));
      }
      return errs;
    },
    CronJob: function (o) {
      var errs = [];
      var s = o.spec || {};
      var ce = cronError(s.schedule);
      if (ce === 'Required value') errs.push(F.required('spec.schedule', ''));
      else if (ce) errs.push(F.invalid('spec.schedule', s.schedule, ce));
      if (s.concurrencyPolicy && ['Allow', 'Forbid', 'Replace'].indexOf(s.concurrencyPolicy) < 0) errs.push(F.notSupported('spec.concurrencyPolicy', s.concurrencyPolicy, ['Allow', 'Forbid', 'Replace']));
      if (!s.jobTemplate) errs.push(F.required('spec.jobTemplate', ''));
      else {
        var js = s.jobTemplate.spec || {};
        validateTemplate(js, 'spec.jobTemplate.spec', errs, { selector: false, what: 'job', restartPolicies: ['OnFailure', 'Never'], jobRestart: true });
        if (js.template && js.template.spec && js.template.spec.restartPolicy === undefined) errs.push(F.required('spec.jobTemplate.spec.template.spec.restartPolicy', 'valid values: "OnFailure", "Never"'));
      }
      if (s.timeZone && !/^[A-Za-z_]+(\/[A-Za-z_+-]+)*$|^UTC$|^Etc\/UTC$/.test(s.timeZone)) errs.push(F.invalid('spec.timeZone', s.timeZone, 'unknown time zone ' + s.timeZone));
      return errs;
    },
    Service: function (o, old, cluster) {
      var errs = [];
      var s = o.spec || {};
      var types = ['ClusterIP', 'ExternalName', 'LoadBalancer', 'NodePort'];
      if (types.indexOf(s.type) < 0) errs.push(F.notSupported('spec.type', s.type, types));
      var headless = s.clusterIP === 'None';
      if (s.type === 'ExternalName') {
        if (!s.externalName) errs.push(F.required('spec.externalName', ''));
      } else if ((!s.ports || !s.ports.length) && !headless) errs.push(F.required('spec.ports', ''));
      var names = {};
      (s.ports || []).forEach(function (p, i) {
        var f = 'spec.ports[' + i + ']';
        if ((s.ports.length > 1) && !p.name) errs.push(F.required(f + '.name', ''));
        if (p.name) {
          if (names[p.name]) errs.push(F.duplicate(f + '.name', p.name));
          names[p.name] = true;
          if (!LABEL_RE.test(p.name)) errs.push(F.invalid(f + '.name', p.name, MSG.label));
        }
        if (p.port === undefined) errs.push(F.required(f + '.port', ''));
        else validatePort(f + '.port', p.port, errs, false);
        if (p.protocol && PROTO.indexOf(p.protocol) < 0) errs.push(F.notSupported(f + '.protocol', p.protocol, PROTO));
        if (p.targetPort !== undefined) validatePort(f + '.targetPort', p.targetPort, errs, true);
        if (p.nodePort !== undefined && p.nodePort !== null) {
          if (s.type === 'ClusterIP' || s.type === 'ExternalName') errs.push(F.forbidden(f + '.nodePort', "may not be used when `type` is '" + s.type + "'"));
          else if (p.nodePort < 30000 || p.nodePort > 32767) errs.push(F.invalid(f + '.nodePort', p.nodePort, 'provided port is not in the valid range. The range of valid ports is 30000-32767'));
        }
      });
      if (s.selector) labelErrors(s.selector, 'spec.selector').forEach(function (e) { errs.push(e); });
      if (old && old.spec && old.spec.clusterIP && s.clusterIP && old.spec.clusterIP !== s.clusterIP && old.spec.type !== 'ExternalName' && s.type !== 'ExternalName') {
        errs.push(raw('spec.clusterIPs[0]', 'Invalid value: ' + C.goValue([s.clusterIP]) + ': may not change once set'));
      }
      void cluster;
      return errs;
    },
    ConfigMap: function (o, old) {
      var errs = [];
      ['data', 'binaryData'].forEach(function (k) {
        Object.keys(o[k] || {}).forEach(function (key) {
          if (!/^[-._a-zA-Z0-9]+$/.test(key) || key.length > 253) errs.push(F.invalid(k + '[' + key + ']', key, MSG.configKey));
          if (k === 'binaryData' && o.data && o.data[key] !== undefined) errs.push(F.invalid('data[' + key + ']', key, 'duplicate of key present in binaryData'));
        });
      });
      if (old && old.immutable) {
        if (!U.deepEqual(old.data || {}, o.data || {})) errs.push(F.forbidden('data', 'field is immutable when `immutable` is set'));
        if (!o.immutable) errs.push(F.forbidden('immutable', 'field is immutable when `immutable` is set'));
      }
      return errs;
    },
    Secret: function (o, old) {
      var errs = [];
      Object.keys(o.data || {}).forEach(function (key) {
        if (!/^[-._a-zA-Z0-9]+$/.test(key)) errs.push(F.invalid('data[' + key + ']', key, MSG.configKey));
      });
      var data = o.data || {};
      if (o.type === 'kubernetes.io/tls') {
        if (data['tls.crt'] === undefined) errs.push(F.required('data[tls.crt]', ''));
        if (data['tls.key'] === undefined) errs.push(F.required('data[tls.key]', ''));
      }
      if (o.type === 'kubernetes.io/dockerconfigjson' && data['.dockerconfigjson'] === undefined) errs.push(F.required('data[.dockerconfigjson]', ''));
      if (o.type === 'kubernetes.io/basic-auth' && data.username === undefined && data.password === undefined) errs.push(F.required('data[username]', 'either username or password is required'));
      if (old) {
        if (old.type !== o.type) errs.push(F.invalid('type', o.type, 'field is immutable'));
        if (old.immutable && !U.deepEqual(old.data || {}, data)) errs.push(F.forbidden('data', 'field is immutable when `immutable` is set'));
      }
      return errs;
    },
    PersistentVolumeClaim: function (o, old) {
      var errs = [];
      var s = o.spec || {};
      var modes = ['ReadOnlyMany', 'ReadWriteMany', 'ReadWriteOnce', 'ReadWriteOncePod'];
      if (!s.accessModes || !s.accessModes.length) errs.push(F.required('spec.accessModes', 'at least 1 access mode is required'));
      (s.accessModes || []).forEach(function (m) { if (modes.indexOf(m) < 0) errs.push(F.notSupported('spec.accessModes', m, modes)); });
      var storage = s.resources && s.resources.requests && s.resources.requests.storage;
      if (storage === undefined) errs.push(F.required('spec.resources[storage]', ''));
      else if (U.parseQuantity(storage) <= 0) errs.push(F.invalid('spec.resources[storage]', storage, 'must be greater than zero'));
      if (old) {
        var a = U.clone(s), b = U.clone(old.spec || {});
        if (a.resources) delete a.resources.requests;
        if (b.resources) delete b.resources.requests;
        delete a.volumeName; delete b.volumeName;
        delete a.volumeAttributesClassName; delete b.volumeAttributesClassName;
        if (!U.deepEqual(a, b)) errs.push(F.forbidden('spec', 'spec is immutable after creation except resources.requests and volumeAttributesClassName for bound claims'));
        var oldSize = U.parseQuantity(old.spec.resources.requests.storage), newSize = U.parseQuantity(storage);
        if (newSize < oldSize) errs.push(F.forbidden('spec.resources.requests.storage', 'field can not be less than status.capacity'));
      }
      return errs;
    },
    PersistentVolume: function (o) {
      var errs = [];
      var s = o.spec || {};
      if (!s.capacity || s.capacity.storage === undefined) errs.push(F.required('spec.capacity', ''));
      if (!s.accessModes || !s.accessModes.length) errs.push(F.required('spec.accessModes', ''));
      var srcs = ['hostPath', 'local', 'nfs', 'csi', 'gcePersistentDisk', 'awsElasticBlockStore', 'iscsi', 'fc', 'cephfs', 'rbd', 'azureDisk', 'azureFile'].filter(function (k) { return s[k]; });
      if (!srcs.length) errs.push(F.required('spec', 'must specify a volume type'));
      if (s.persistentVolumeReclaimPolicy && ['Delete', 'Recycle', 'Retain'].indexOf(s.persistentVolumeReclaimPolicy) < 0) errs.push(F.notSupported('spec.persistentVolumeReclaimPolicy', s.persistentVolumeReclaimPolicy, ['Delete', 'Recycle', 'Retain']));
      return errs;
    },
    HorizontalPodAutoscaler: function (o) {
      var errs = [];
      var s = o.spec || {};
      var ref = s.scaleTargetRef;
      if (!ref) errs.push(F.required('spec.scaleTargetRef', ''));
      else {
        if (!ref.kind) errs.push(F.required('spec.scaleTargetRef.kind', ''));
        if (!ref.name) errs.push(F.required('spec.scaleTargetRef.name', ''));
      }
      if (s.minReplicas !== undefined && s.minReplicas < 1) errs.push(F.invalid('spec.minReplicas', s.minReplicas, 'must be greater than or equal to 1'));
      if (s.maxReplicas === undefined) errs.push(F.required('spec.maxReplicas', ''));
      else if (s.maxReplicas < (s.minReplicas || 1)) errs.push(F.invalid('spec.maxReplicas', s.maxReplicas, 'must be greater than or equal to `minReplicas`'));
      (s.metrics || []).forEach(function (m, i) {
        var f = 'spec.metrics[' + i + ']';
        var types = ['ContainerResource', 'External', 'Object', 'Pods', 'Resource'];
        if (types.indexOf(m.type) < 0) { errs.push(F.notSupported(f + '.type', m.type, types)); return; }
        if (m.type === 'Resource') {
          if (!m.resource) { errs.push(F.required(f + '.resource', 'must populate information for the given metric source')); return; }
          var t = m.resource.target || {};
          if (['Utilization', 'Value', 'AverageValue'].indexOf(t.type) < 0) errs.push(F.notSupported(f + '.resource.target.type', t.type, ['Utilization', 'Value', 'AverageValue']));
          if (t.type === 'Utilization' && t.averageUtilization === undefined) errs.push(F.required(f + '.resource.target.averageUtilization', 'must set either a target raw value or a target utilization'));
        }
      });
      return errs;
    },
    Role: function (o) { return validateRules(o.rules); },
    ClusterRole: function (o) { return validateRules(o.rules); },
    RoleBinding: function (o, old) { return validateBinding(o, old, 'RoleBinding'); },
    ClusterRoleBinding: function (o, old) { return validateBinding(o, old, 'ClusterRoleBinding'); },
    Ingress: function (o) {
      var errs = [];
      ((o.spec && o.spec.rules) || []).forEach(function (r, i) {
        ((r && r.http && r.http.paths) || []).forEach(function (p, j) {
          var f = 'spec.rules[' + i + '].http.paths[' + j + ']';
          if (!p.pathType) errs.push(F.required(f + '.pathType', 'pathType must be specified'));
          else if (['Exact', 'Prefix', 'ImplementationSpecific'].indexOf(p.pathType) < 0) errs.push(F.notSupported(f + '.pathType', p.pathType, ['Exact', 'ImplementationSpecific', 'Prefix']));
          if (p.path && p.path[0] !== '/') errs.push(F.invalid(f + '.path', p.path, "must be an absolute path"));
          if (!p.backend) errs.push(F.required(f + '.backend', ''));
        });
      });
      return errs;
    },
    PodDisruptionBudget: function (o) {
      var s = o.spec || {};
      if (s.minAvailable !== undefined && s.maxUnavailable !== undefined) return [F.invalid('spec', 'policy.PodDisruptionBudgetSpec{...}', 'minAvailable and maxUnavailable cannot be both set')];
      return [];
    },
  };

  function stripJobLabels(tpl) {
    var t = U.clone(tpl || {});
    var l = t.metadata && t.metadata.labels;
    if (l) ['batch.kubernetes.io/controller-uid', 'batch.kubernetes.io/job-name', 'controller-uid', 'job-name'].forEach(function (k) { delete l[k]; });
    return t;
  }

  function validateRules(rules) {
    var errs = [];
    (rules || []).forEach(function (r, i) {
      var f = 'rules[' + i + ']';
      if (!r.verbs || !r.verbs.length) errs.push(F.required(f + '.verbs', 'verbs must contain at least one value'));
      if (r.nonResourceURLs && r.nonResourceURLs.length) {
        if (r.resources && r.resources.length) errs.push(F.invalid(f + '.nonResourceURLs', r.nonResourceURLs, 'rules cannot apply to both regular resources and non-resource URLs'));
      } else if (!r.apiGroups || !r.apiGroups.length) {
        errs.push(F.required(f + '.apiGroups', 'resource rules must supply at least one api group'));
      } else if (!r.resources || !r.resources.length) {
        errs.push(F.required(f + '.resources', 'resource rules must supply at least one resource'));
      }
    });
    return errs;
  }

  function validateBinding(o, old, kind) {
    var errs = [];
    var ref = o.roleRef;
    if (!ref || !ref.name) errs.push(F.required('roleRef.name', ''));
    if (ref && ['Role', 'ClusterRole'].indexOf(ref.kind) < 0) errs.push(F.notSupported('roleRef.kind', ref.kind, kind === 'ClusterRoleBinding' ? ['ClusterRole'] : ['Role', 'ClusterRole']));
    if (kind === 'ClusterRoleBinding' && ref && ref.kind === 'Role') errs.push(F.notSupported('roleRef.kind', ref.kind, ['ClusterRole']));
    if (ref && ref.apiGroup !== 'rbac.authorization.k8s.io') errs.push(F.notSupported('roleRef.apiGroup', ref.apiGroup || '', ['rbac.authorization.k8s.io']));
    (o.subjects || []).forEach(function (s, i) {
      var f = 'subjects[' + i + ']';
      if (['ServiceAccount', 'User', 'Group'].indexOf(s.kind) < 0) { errs.push(F.notSupported(f + '.kind', s.kind, ['ServiceAccount', 'User', 'Group'])); return; }
      if (!s.name) errs.push(F.required(f + '.name', ''));
      if (s.kind === 'ServiceAccount') {
        if (s.apiGroup) errs.push(F.notSupported(f + '.apiGroup', s.apiGroup, ['']));
        if (kind === 'ClusterRoleBinding' && !s.namespace) errs.push(F.required(f + '.namespace', ''));
      } else if (s.apiGroup !== 'rbac.authorization.k8s.io') {
        errs.push(F.notSupported(f + '.apiGroup', s.apiGroup || '', ['rbac.authorization.k8s.io']));
      }
    });
    if (old && old.roleRef && !U.deepEqual(old.roleRef, o.roleRef)) {
      errs.push(raw('roleRef', 'Invalid value: rbac.RoleRef{APIGroup:' + JSON.stringify(ref.apiGroup || '') + ', Kind:' + JSON.stringify(ref.kind || '') + ', Name:' + JSON.stringify(ref.name || '') + '}: cannot change roleRef'));
    }
    return errs;
  }

  C.validate = function (def, obj, old, cluster) {
    var errs = [];
    var meta = obj.metadata || {};
    if (meta.name) nameErrors(NAME_KIND[def.kind] || 'subdomain', meta.name).forEach(function (e) { errs.push(e); });
    labelErrors(meta.labels, 'metadata.labels').forEach(function (e) { errs.push(e); });
    Object.keys(meta.annotations || {}).forEach(function (k) {
      var parts = k.split('/');
      if (parts.length > 2 || !/^([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]$/.test(parts[parts.length - 1])) errs.push(F.invalid('metadata.annotations', k, MSG.labelKey));
    });
    var fn = def.builtin && VALIDATORS[def.kind];
    if (fn) fn(obj, old, cluster).forEach(function (e) { if (e) errs.push(e); });
    return errs;
  };
})();

/* ---------- 3. Cluster core: store, API calls, admission, watch, events, time ---------- */
(function () {
  'use strict';

  var KS = globalThis.KubeSim;
  var U = KS.util;
  var C = KS._c;
  var F = C.F;

  var MASTER = { name: 'minikube-user', groups: ['system:masters', 'system:authenticated'] };
  var CONTROLLER = { name: 'system:kube-controller-manager', groups: ['system:authenticated'], internal: true };
  C.MASTER = MASTER;
  C.CONTROLLER = CONTROLLER;

  var GENERATION_KINDS = { Pod: 1, Deployment: 1, ReplicaSet: 1, StatefulSet: 1, DaemonSet: 1, Job: 1, CronJob: 1, HorizontalPodAutoscaler: 1, PodDisruptionBudget: 1, NetworkPolicy: 1, Ingress: 1, CustomResourceDefinition: 1 };
  var STATUS_KINDS = { Pod: 1, Deployment: 1, ReplicaSet: 1, StatefulSet: 1, DaemonSet: 1, Job: 1, CronJob: 1, HorizontalPodAutoscaler: 1, Service: 1, Namespace: 1, Node: 1, PersistentVolume: 1, PersistentVolumeClaim: 1, ResourceQuota: 1, PodDisruptionBudget: 1, Ingress: 1, CustomResourceDefinition: 1, APIService: 1, CertificateSigningRequest: 1 };
  var PROTECTED_NS = { 'default': 1, 'kube-system': 1, 'kube-public': 1, 'kube-node-lease': 1 };
  var META_ORDER = ['name', 'generateName', 'namespace', 'selfLink', 'uid', 'resourceVersion', 'generation', 'creationTimestamp', 'deletionTimestamp', 'deletionGracePeriodSeconds', 'labels', 'annotations', 'ownerReferences', 'finalizers', 'managedFields'];
  var LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

  // Container runtime of the simulated nodes: containerd 2.x (minikube default) or Docker via cri-dockerd (--container-runtime=docker).
  C.runtimeInfo = function (cluster) {
    var name = (cluster && cluster.options && cluster.options.runtime) || 'containerd';
    if (name === 'docker') return { name: 'docker', scheme: 'docker://', version: 'docker://' + KS.versions.docker, socket: 'unix:///var/run/cri-dockerd.sock' };
    return { name: 'containerd', scheme: 'containerd://', version: KS.versions.containerRuntime, socket: 'unix:///run/containerd/containerd.sock' };
  };

  function resolveOptions(o) {
    var nodes = o.nodes === undefined ? 1 : o.nodes;
    // minikube v1.39 defaults to containerd; the docker runtime (cri-dockerd) is opt-in. CNI default follows minikube's chooseDefault:
    // kindnet for CRI runtimes (and for multi-node), bridge for the docker runtime on a single node.
    var runtime = o.runtime || 'containerd';
    var multi = Array.isArray(nodes) ? nodes.length > 1 : nodes > 1;
    return {
      nodes: nodes,
      runtime: runtime,
      started: o.started !== false,
      addons: (o.addons || []).slice(),
      cni: o.cni || (runtime === 'docker' && !multi ? 'bridge' : 'kindnet'),
      seed: o.seed === undefined ? 1 : o.seed,
      bootAgeMs: o.bootAgeMs === undefined ? 6 * 60e3 : o.bootAgeMs,
      startTime: o.startTime || o.now || Date.UTC(2026, 11, 7, 9, 30, 0),
      cpus: o.cpus || 4,
      memory: o.memory || '3900Mi',
      kubernetesVersion: o.kubernetesVersion || KS.versions.kubernetes,
      driver: o.driver || 'docker',
    };
  }

  function canonical(obj) {
    var out = {};
    if (obj.apiVersion !== undefined) out.apiVersion = obj.apiVersion;
    if (obj.kind !== undefined) out.kind = obj.kind;
    if (obj.metadata) {
      var m = {};
      META_ORDER.forEach(function (k) { if (obj.metadata[k] !== undefined) m[k] = obj.metadata[k]; });
      Object.keys(obj.metadata).forEach(function (k) { if (m[k] === undefined && obj.metadata[k] !== undefined) m[k] = obj.metadata[k]; });
      out.metadata = m;
    }
    Object.keys(obj).forEach(function (k) { if (out[k] === undefined && k !== 'status' && obj[k] !== undefined) out[k] = obj[k]; });
    if (obj.status !== undefined) out.status = obj.status;
    return out;
  }
  C.canonical = canonical;

  function replaceInPlace(target, source) {
    Object.keys(target).forEach(function (k) { delete target[k]; });
    Object.keys(source).forEach(function (k) { target[k] = source[k]; });
  }

  function Cluster(opts) {
    opts = opts || {};
    this.options = resolveOptions(opts);
    this.kinds = new C.Kinds();
    var self = this;
    C.BUILTIN_KINDS.forEach(function (k) { self.kinds.register(Object.assign({}, k)); });
    this.server = 'https://192.168.49.2:8443';
    this.started = false;
    this.everStarted = false;
    this.tunnel = false;
    this.listeners = { change: [], event: [], runtime: [], log: [] };
    this.watchers = [];
    this._resetState();
    this._installExtensions();
    if (this.options.started) this.start();
    this._runHooks();
  }

  // Kinds, admission plugins, controllers and the network: everything clusterHooks extend.
  Cluster.prototype._installExtensions = function () {
    var self = this;
    this.kinds = new C.Kinds();
    C.BUILTIN_KINDS.forEach(function (k) { self.kinds.register(Object.assign({}, k)); });
    this._gvk = Object.create(null);
    this.admissionPlugins = [];
    this.controllers = [];
    this._ctrlErrors = null;
    if (C.installBuiltinAdmission) C.installBuiltinAdmission(this);
    if (C.installControllers) C.installControllers(this);
    this.network = KS.Network ? new KS.Network(this) : null;
  };

  Cluster.prototype._runHooks = function () {
    var hooks = (KS.clusterHooks || []).slice();
    for (var i = 0; i < hooks.length; i++) {
      try { hooks[i](this); } catch (e) { if (typeof printerr === 'function') printerr('clusterHook failed: ' + (e && e.stack || e)); }
    }
  };

  Cluster.prototype._resetState = function () {
    this.db = Object.create(null);
    this.rv = 600;
    this.time = this.options.startTime;
    this.rng = U.rng(this.options.seed);
    this.runtime = { pods: Object.create(null), nodes: Object.create(null), volumes: Object.create(null) };
    this.ownerIdx = Object.create(null);
    this.eventIdx = Object.create(null);
    this.eventSeq = 0;
    this.usedIPs = Object.create(null);
    this.usedNodePorts = Object.create(null);
    this._gvk = Object.create(null);
    this._dirty = true;
  };

  /* ---- time ---- */

  Cluster.prototype.now = function () { return this.time; };

  Cluster.prototype.tick = function (ms) {
    var remaining = Math.max(0, ms || 0);
    if (remaining === 0) { this._runControllers(0); return; }
    while (remaining > 0) {
      var step = Math.min(100, remaining);
      this.time += step;
      remaining -= step;
      this._runControllers(step);
    }
  };

  Cluster.prototype._react = function (opts) {
    if (this._inSync || (opts && (opts.internal || (opts.user && opts.user.internal) || opts.dryRun))) return;
    this._runControllers(0);
  };

  Cluster.prototype._runControllers = function (dt) {
    if (!this.started || this._inSync) return;
    this._inSync = true;
    try { this._runControllerList(dt); } finally { this._inSync = false; }
  };

  Cluster.prototype._runControllerList = function (dt) {
    for (var i = 0; i < this.controllers.length; i++) {
      try {
        this.controllers[i].fn(this, dt);
      } catch (e) {
        if (!this._ctrlErrors) this._ctrlErrors = {};
        if (!this._ctrlErrors[this.controllers[i].name]) {
          this._ctrlErrors[this.controllers[i].name] = true;
          if (typeof printerr === 'function') printerr('controller ' + this.controllers[i].name + ' failed: ' + (e && e.stack || e));
          else if (typeof console !== 'undefined') console.error('controller ' + this.controllers[i].name + ' failed', e);
        }
      }
    }
  };

  Cluster.prototype.addController = function (name, fn) {
    if (typeof name === 'function') { fn = name; name = 'controller-' + this.controllers.length; }
    this.controllers.push({ name: name, fn: fn });
    var self = this;
    return function () { self.controllers = self.controllers.filter(function (c) { return c.fn !== fn; }); };
  };

  Cluster.prototype.settle = function (maxMs) {
    var limit = maxMs === undefined ? 60000 : maxMs;
    var waited = 0;
    var calm = 0;
    while (waited < limit) {
      this.tick(100);
      waited += 100;
      if (this.isSettled()) { calm++; if (calm >= 3) break; } else calm = 0;
    }
    return waited;
  };

  var STUCK = { CrashLoopBackOff: 1, ImagePullBackOff: 1, ErrImagePull: 1, CreateContainerConfigError: 1, InvalidImageName: 1, RunContainerError: 1, CreateContainerError: 1 };

  Cluster.prototype.isSettled = function () {
    if (!this.started) return true;
    var pods = this._list('pods', null);
    for (var i = 0; i < pods.length; i++) {
      var p = pods[i];
      if (p.metadata.deletionTimestamp) return false;
      var phase = p.status && p.status.phase;
      if (phase === 'Succeeded' || phase === 'Failed') continue;
      if (!p.spec.nodeName) {
        var cond = (p.status.conditions || []).filter(function (c) { return c.type === 'PodScheduled'; })[0];
        if (cond && cond.reason === 'Unschedulable') continue;
        return false;
      }
      var statuses = (p.status.containerStatuses || []).concat(p.status.initContainerStatuses || []);
      if (!statuses.length) return false;
      for (var j = 0; j < statuses.length; j++) {
        var cs = statuses[j];
        if (cs.ready) continue;
        if (cs.state && cs.state.waiting && STUCK[cs.state.waiting.reason]) continue;
        if (cs.state && cs.state.terminated && (p.spec.restartPolicy === 'Never')) continue;
        if (cs.state && cs.state.running && cs.started === true && this._readinessFailing(p, cs.name)) continue;
        if (cs.state && cs.state.terminated && cs.state.terminated.reason === 'Completed' && (p.spec.initContainers || []).some(function (c) { return c.name === cs.name; })) continue;
        return false;
      }
    }
    var self = this;
    var pending = ['deployments.apps', 'replicasets.apps', 'statefulsets.apps', 'daemonsets.apps', 'persistentvolumeclaims', 'namespaces'].some(function (key) {
      return self._list(key, null).some(function (o) { return !self._objectSettled(key, o); });
    });
    return !pending;
  };

  Cluster.prototype._readinessFailing = function (pod, name) {
    var rt = this.runtime.pods[pod.metadata.uid];
    var c = rt && rt.containers[name];
    return !!(c && c.readinessFailures > 0);
  };

  Cluster.prototype._objectSettled = function (key, o) {
    if (o.metadata.deletionTimestamp) return false;
    var s = o.status || {};
    switch (key) {
      case 'deployments.apps':
        if ((s.observedGeneration || 0) < o.metadata.generation) return false;
        if ((s.updatedReplicas || 0) !== o.spec.replicas || (s.replicas || 0) !== o.spec.replicas) return this._ownedPodsStuck(o);
        return (s.availableReplicas || 0) === o.spec.replicas || this._ownedPodsStuck(o);
      case 'replicasets.apps': return (s.replicas || 0) === o.spec.replicas || this._ownedPodsStuck(o);
      case 'statefulsets.apps': return (s.readyReplicas || 0) === o.spec.replicas || this._ownedPodsStuck(o);
      case 'daemonsets.apps': return (s.numberReady || 0) === (s.desiredNumberScheduled || 0) || this._ownedPodsStuck(o);
      case 'persistentvolumeclaims': return s.phase !== 'Pending' || !!o.metadata.annotations && o.metadata.annotations['volume.kubernetes.io/selected-node'] === undefined && this._pvcWaitsForConsumer(o);
      case 'namespaces': return s.phase !== 'Terminating';
      default: return true;
    }
  };

  Cluster.prototype._pvcWaitsForConsumer = function (pvc) {
    var sc = pvc.spec.storageClassName ? this._get('storageclasses.storage.k8s.io', null, pvc.spec.storageClassName) : null;
    return !sc || sc.volumeBindingMode === 'WaitForFirstConsumer' || !/minikube-hostpath|hostpath/.test(sc.provisioner || '');
  };

  Cluster.prototype._ownedPodsStuck = function (owner) {
    var self = this;
    var pods = this._list('pods', owner.metadata.namespace).filter(function (p) {
      return U.matchLabels(owner.spec.selector, p.metadata.labels || {});
    });
    if (!pods.length) return false;
    return pods.some(function (p) {
      if (!p.spec.nodeName) return true;
      return (p.status.containerStatuses || []).some(function (cs) { return cs.state && cs.state.waiting && STUCK[cs.state.waiting.reason]; }) ||
        (p.status.containerStatuses || []).some(function (cs) { return cs.state && cs.state.running && !cs.ready && self._readinessFailing(p, cs.name); });
    });
  };

  /* ---- lifecycle ---- */

  Cluster.prototype.start = function (opts) {
    opts = opts || {};
    if (!this.everStarted) {
      var o = this.options;
      ['nodes', 'cni', 'cpus', 'memory', 'bootAgeMs', 'kubernetesVersion', 'driver'].forEach(function (k) { if (opts[k] !== undefined && opts[k] !== null) o[k] = opts[k]; });
      if (opts.addons) opts.addons.forEach(function (a) { if (o.addons.indexOf(a) < 0) o.addons.push(a); });
    }
    if (!this.everStarted) {
      this.started = true;
      this.everStarted = true;
      if (C.boot) C.boot(this);
      var self = this, addonAge = Math.max(0, this.options.bootAgeMs - 20000);
      this.options.addons.forEach(function (a) { if (C.bootAddon) C.bootAddon(self, a, addonAge); else self.enableAddon(a); });
    } else if (!this.started) {
      this.started = true;
      if (C.restartNodes) C.restartNodes(this);
    }
    return this;
  };

  Cluster.prototype.stop = function () {
    if (!this.started) return this;
    if (C.stopNodes) C.stopNodes(this);
    this.started = false;
    return this;
  };

  Cluster.prototype.reset = function (opts) {
    if (opts) this.options = resolveOptions(Object.assign({}, this.options, opts, { startTime: this.time }));
    var keep = this.time;
    this._resetState();
    this.time = keep;
    this.started = false;
    this.everStarted = false;
    this.tunnel = false;
    this.enabledAddons = {};
    this._installExtensions();
    if (opts && opts.started) this.start();
    this._runHooks();
    return this;
  };

  Cluster.prototype.enableAddon = function (name) {
    var addon = KS.addons.get(name) || (C.builtinAddons && C.builtinAddons[name]);
    if (!addon) return false;
    if (addon.install) addon.install(this);
    this.enabledAddons = this.enabledAddons || {};
    this.enabledAddons[name] = true;
    return true;
  };

  Cluster.prototype.disableAddon = function (name) {
    var addon = KS.addons.get(name) || (C.builtinAddons && C.builtinAddons[name]);
    if (addon && addon.uninstall) addon.uninstall(this);
    if (this.enabledAddons) delete this.enabledAddons[name];
  };

  /* ---- store ---- */

  Cluster.prototype._def = function (kind) {
    if (kind && typeof kind === 'object') return this.kinds.byKey[kind.key || C.defKey(kind)] || kind;
    return this.kinds.byKey[kind] || this.kinds.resolve(kind);
  };

  Cluster.prototype._defFor = function (obj) {
    var k = obj.apiVersion + '|' + obj.kind;
    var d = this._gvk[k];
    if (d && this.kinds.byKey[d.key] === d) return d;
    d = this.kinds.forObject(obj.apiVersion, obj.kind);
    if (d) this._gvk[k] = d;
    return d;
  };

  Cluster.prototype._map = function (def) {
    var key = def.key || C.defKey(def);
    var m = this.db[key];
    if (!m) m = this.db[key] = new Map();
    return m;
  };

  function skey(ns, name) { return ns ? ns + '/' + name : name; }

  Cluster.prototype._get = function (kind, ns, name) {
    var def = this._def(kind);
    if (!def) return null;
    var m = this.db[def.key];
    if (!m) return null;
    return m.get(skey(def.namespaced ? ns || 'default' : null, name)) || null;
  };

  Cluster.prototype._list = function (kind, ns) {
    var def = this._def(kind);
    if (!def) return [];
    var m = this.db[def.key];
    if (!m) return [];
    var out = [];
    m.forEach(function (o) {
      if (!ns || !def.namespaced || o.metadata.namespace === ns) out.push(o);
    });
    return out;
  };

  Cluster.prototype._nextRV = function () { this.rv += 1; return String(this.rv); };

  Cluster.prototype._indexOwners = function (obj, add) {
    var key = (this._defFor(obj) || {}).key + '|' + (obj.metadata.namespace || '') + '|' + obj.metadata.name;
    var idx = this.ownerIdx;
    (obj.metadata.ownerReferences || []).forEach(function (ref) {
      if (!ref || !ref.uid) return;
      var set = idx[ref.uid] || (idx[ref.uid] = new Set());
      if (add) set.add(key); else set.delete(key);
    });
  };

  Cluster.prototype._insert = function (def, obj) {
    obj.metadata.resourceVersion = this._nextRV();
    var ordered = canonical(obj);
    replaceInPlace(obj, ordered);
    this._map(def).set(skey(def.namespaced ? obj.metadata.namespace : null, obj.metadata.name), obj);
    this._indexOwners(obj, true);
    this._notify('ADDED', def, obj);
    return obj;
  };

  Cluster.prototype._modified = function (obj, def) {
    def = def || this._defFor(obj);
    if (!def) return obj;
    obj.metadata.resourceVersion = this._nextRV();
    this._notify('MODIFIED', def, obj);
    return obj;
  };

  Cluster.prototype._setStatus = function (obj, status) {
    if (U.deepEqual(obj.status, status)) return false;
    obj.status = status;
    this._modified(obj);
    return true;
  };

  Cluster.prototype._remove = function (def, obj) {
    var m = this._map(def);
    var key = skey(def.namespaced ? obj.metadata.namespace : null, obj.metadata.name);
    if (m.get(key) !== obj) return false;
    m.delete(key);
    this._indexOwners(obj, false);
    this._notify('DELETED', def, obj);
    if (C.onRemoved) C.onRemoved(this, def, obj);
    var deps = this.ownerIdx[obj.metadata.uid];
    if (deps && deps.size) {
      this._gcQueue = this._gcQueue || [];
      this._gcQueue.push({ uid: obj.metadata.uid, at: this.time + 300, orphan: obj._orphan });
    }
    return true;
  };

  Cluster.prototype.dependents = function (uid) {
    var set = this.ownerIdx[uid];
    if (!set) return [];
    var self = this;
    var out = [];
    set.forEach(function (key) {
      var parts = key.split('|');
      var o = self._get(parts[0], parts[1] || null, parts[2]);
      if (o && (o.metadata.ownerReferences || []).some(function (r) { return r.uid === uid; })) out.push(o);
    });
    return out;
  };

  /* ---- watch and listeners ---- */

  Cluster.prototype._notify = function (type, def, obj) {
    this._dirty = true;
    var cached = null;
    var get = function () { return cached || (cached = U.clone(obj)); };
    var ns = obj.metadata.namespace;
    for (var i = 0; i < this.watchers.length; i++) {
      var w = this.watchers[i];
      if (w.key && w.key !== def.key) continue;
      if (w.namespace && ns !== w.namespace) continue;
      if (w.name && obj.metadata.name !== w.name) continue;
      if (w.matcher && !w.matcher(obj.metadata.labels || {})) continue;
      try { w.fn({ type: type, object: get() }); } catch (e) { /* listener errors never break the cluster */ }
    }
    var ls = this.listeners.change;
    if (ls.length) {
      var payload = { type: type, kind: def.kind, key: def.key, namespace: ns, name: obj.metadata.name };
      Object.defineProperty(payload, 'object', { get: get, enumerable: true });
      for (var j = 0; j < ls.length; j++) { try { ls[j](payload); } catch (e2) { /* ignore */ } }
    }
  };

  Cluster.prototype.watch = function (spec, fn) {
    spec = spec || {};
    var def = spec.kind ? this._def(spec.kind) : null;
    var w = {
      key: def ? def.key : null, namespace: spec.namespace || null, name: spec.name || null,
      matcher: spec.labelSelector ? U.parseSelector(spec.labelSelector) : null, fn: fn,
    };
    this.watchers.push(w);
    var self = this;
    return function () { self.watchers = self.watchers.filter(function (x) { return x !== w; }); };
  };

  Cluster.prototype.on = function (name, fn) {
    var list = this.listeners[name] || (this.listeners[name] = []);
    list.push(fn);
    var self = this;
    return function () { self.listeners[name] = (self.listeners[name] || []).filter(function (f) { return f !== fn; }); };
  };

  Cluster.prototype.emit = function (name, payload) {
    var list = this.listeners[name] || [];
    for (var i = 0; i < list.length; i++) { try { list[i](payload); } catch (e) { /* ignore */ } }
  };

  /* ---- events ---- */

  Cluster.prototype.recordEvent = function (involved, type, reason, message, component, extra) {
    if (!involved || !involved.metadata) return null;
    extra = extra || {};
    var def = this._defFor(involved);
    var ns = involved.metadata.namespace || 'default';
    var fieldPath = extra.fieldPath;
    var key = involved.metadata.uid + '|' + reason + '|' + message + '|' + (component || '') + '|' + (fieldPath || '');
    var nowIso = U.isoTime(this.time);
    var existing = this.eventIdx[key];
    if (existing && this._get('events', ns, existing.metadata.name) === existing) {
      existing.count = (existing.count || 1) + 1;
      existing.lastTimestamp = nowIso;
      this._modified(existing);
      this.emit('event', existing);
      return existing;
    }
    this.eventSeq += 1;
    var nano = (this.time * 1e6 + this.eventSeq * 1000);
    var name = involved.metadata.name + '.' + nano.toString(16).slice(-16).padStart(16, '1');
    var host = extra.host || (component === 'kubelet' ? (involved.spec && involved.spec.nodeName) || 'minikube' : undefined);
    var ev = {
      apiVersion: 'v1', kind: 'Event',
      metadata: { name: name, namespace: ns, uid: U.uid(this.rng), creationTimestamp: nowIso },
      involvedObject: {
        kind: involved.kind, namespace: involved.metadata.namespace, name: involved.metadata.name, uid: involved.metadata.uid,
        apiVersion: def ? def.apiVersion : involved.apiVersion, resourceVersion: involved.metadata.resourceVersion, fieldPath: fieldPath,
      },
      reason: reason, message: message,
      source: host ? { component: component, host: host } : { component: component },
      firstTimestamp: nowIso, lastTimestamp: nowIso, count: 1, type: type || 'Normal', eventTime: null,
      reportingComponent: component || '', reportingInstance: host || '',
    };
    if (!ev.involvedObject.namespace) delete ev.involvedObject.namespace;
    if (!fieldPath) delete ev.involvedObject.fieldPath;
    this._insert(this.kinds.byKey.events, ev);
    this.eventIdx[key] = ev;
    this._trimEvents(ns);
    this.emit('event', ev);
    return ev;
  };

  Cluster.prototype._trimEvents = function (ns) {
    var evs = this._list('events', ns);
    if (evs.length <= 600) return;
    evs.sort(function (a, b) { return a.lastTimestamp < b.lastTimestamp ? -1 : 1; });
    for (var i = 0; i < evs.length - 500; i++) this._remove(this.kinds.byKey.events, evs[i]);
  };

  Cluster.prototype.eventsFor = function (obj) {
    if (!obj || !obj.metadata) return [];
    var uid = obj.metadata.uid;
    var ns = obj.metadata.namespace;
    var evs = (ns ? this._list('events', ns) : this._list('events', null)).filter(function (e) {
      return e.involvedObject.uid === uid || (!uid && e.involvedObject.name === obj.metadata.name && e.involvedObject.kind === obj.kind);
    });
    evs.sort(function (a, b) {
      var x = a.lastTimestamp || a.firstTimestamp, y = b.lastTimestamp || b.firstTimestamp;
      return x < y ? -1 : x > y ? 1 : 0;
    });
    return evs.map(U.clone);
  };

  /* ---- authorization helpers ---- */

  Cluster.prototype._userOf = function (opts) { return (opts && opts.user) || MASTER; };

  Cluster.prototype._authz = function (user, verb, def, ns, name, subresource) {
    user = user || MASTER;
    if (user.internal || (user.groups || []).indexOf('system:masters') >= 0) return null;
    var res = this.authorize(user, { verb: verb, resource: def.plural, subresource: subresource, group: def.group, namespace: def.namespaced ? ns : undefined, name: name });
    if (res.allowed) return null;
    var what = C.resourceName(def) + (name ? ' "' + name + '"' : '');
    var scope = def.namespaced && ns ? ' in the namespace "' + ns + '"' : ' at the cluster scope';
    return C.forbidden(what + ' is forbidden: User "' + user.name + '" cannot ' + verb + ' resource "' + def.plural + (subresource ? '/' + subresource : '') + '" in API group "' + (def.group || '') + '"' + scope, def, name);
  };

  Cluster.prototype._precheck = function () {
    if (!this.started) {
      return C.fail(503, 'ServiceUnavailable', 'The connection to the server ' + (this.everStarted ? '192.168.49.2:8443' : 'localhost:8080') + ' was refused - did you specify the right host or port?');
    }
    return null;
  };

  Cluster.prototype._kindForObject = function (obj) {
    if (!obj.kind) return C.badRequest("Object 'Kind' is missing in '" + JSON.stringify(obj) + "'");
    if (!obj.apiVersion) return C.badRequest("Object 'apiVersion' is missing in '" + JSON.stringify(obj) + "'");
    var def = this._defFor(obj);
    if (!def) {
      var r = C.fail(404, 'NotFound', 'no matches for kind "' + obj.kind + '" in version "' + obj.apiVersion + '"', { kind: obj.kind, group: obj.apiVersion.indexOf('/') >= 0 ? obj.apiVersion.split('/')[0] : '' });
      r.noKindMatch = true;
      return r;
    }
    return def;
  };

  Cluster.prototype._decode = function (def, obj) {
    var res;
    if (def.builtin) res = C.decode(obj, def.kind);
    else if (def.schema && C.decodeCustom) res = C.decodeCustom(obj, def);
    else return null;
    var version = def.apiVersion.indexOf('/') >= 0 ? def.apiVersion.split('/')[1] : def.apiVersion;
    var prefix = def.kind + ' in version "' + version + '" cannot be handled as a ' + def.kind + ': ';
    if (res.error) return C.badRequest(prefix + res.error);
    if (res.unknown && res.unknown.length) {
      return C.badRequest(prefix + 'strict decoding error: ' + res.unknown.map(function (p) { return 'unknown field "' + p + '"'; }).join(', '));
    }
    return null;
  };

  /* ---- admission ---- */

  Cluster.prototype.addAdmission = function (plugin) {
    plugin = Object.assign({ phase: 'validating' }, plugin);
    this.admissionPlugins.push(plugin);
    var self = this;
    return function () { self.admissionPlugins = self.admissionPlugins.filter(function (p) { return p !== plugin; }); };
  };

  Cluster.prototype._admit = function (op, def, obj, old, opts) {
    var user = this._userOf(opts);
    var warnings = [];
    var req = {
      operation: op, kind: def.kind, resource: def.plural, group: def.group, version: def.version, def: def,
      namespace: obj.metadata.namespace, name: obj.metadata.name, object: obj, oldObject: old ? U.clone(old) : null,
      user: user, dryRun: !!(opts && opts.dryRun), cluster: this, subresource: opts && opts.subresource,
    };
    var phases = ['mutating', 'validating'];
    for (var p = 0; p < phases.length; p++) {
      if (phases[p] === 'validating') {
        C.defaults(def, req.object);
        var errs = C.validate(def, req.object, old, this);
        if (errs.length) return C.invalid(def, req.object.metadata.name, errs);
      }
      var plugins = this.admissionPlugins.filter(function (pl) { return pl.phase === phases[p]; });
      for (var i = 0; i < plugins.length; i++) {
        var r;
        try { r = plugins[i].fn(req); } catch (e) { r = undefined; if (typeof printerr === 'function') printerr('admission ' + plugins[i].name + ' failed: ' + (e && e.stack || e)); }
        if (!r) continue;
        if (r.warnings) warnings = warnings.concat(r.warnings);
        if (r.allowed === false) {
          var st = r.status || {};
          var res = C.fail(st.code || 403, st.reason || 'Forbidden', st.message || (C.resourceName(def) + ' "' + req.name + '" is forbidden: admission denied by ' + plugins[i].name), st.details);
          res.warnings = warnings;
          return res;
        }
        if (r.object) { req.object = r.object; obj = r.object; }
      }
    }
    return { ok: true, object: req.object, warnings: warnings };
  };

  /* ---- read API ---- */

  Cluster.prototype.get = function (kind, ns, name, opts) {
    var pre = this._precheck(); if (pre) return pre;
    var def = this._def(kind);
    if (!def) return C.fail(404, 'NotFound', 'the server doesn\'t have a resource type "' + kind + '"');
    var err = this._authz(this._userOf(opts), 'get', def, ns || 'default', name);
    if (err) return err;
    var o = this._get(def, ns, name);
    if (!o) return C.notFound(def, name);
    return C.ok({ object: U.clone(o), warnings: this._warningsFor(def) });
  };

  Cluster.prototype._warningsFor = function (def) {
    if (def.kind === 'Endpoints') return ['v1 Endpoints is deprecated in v1.33+; use discovery.k8s.io/v1 EndpointSlice'];
    if (def.deprecationWarning) return [def.deprecationWarning];
    return [];
  };

  var FIELD_GETTERS = {
    'metadata.name': function (o) { return o.metadata.name; },
    'metadata.namespace': function (o) { return o.metadata.namespace; },
    'spec.nodeName': function (o) { return o.spec && o.spec.nodeName || ''; },
    'spec.restartPolicy': function (o) { return o.spec && o.spec.restartPolicy; },
    'spec.schedulerName': function (o) { return o.spec && o.spec.schedulerName; },
    'spec.serviceAccountName': function (o) { return o.spec && o.spec.serviceAccountName; },
    'spec.hostNetwork': function (o) { return String(!!(o.spec && o.spec.hostNetwork)); },
    'spec.unschedulable': function (o) { return String(!!(o.spec && o.spec.unschedulable)); },
    'spec.clusterIP': function (o) { return o.spec && o.spec.clusterIP; },
    'spec.type': function (o) { return o.spec && o.spec.type; },
    'status.phase': function (o) { return o.status && o.status.phase || ''; },
    'status.podIP': function (o) { return o.status && o.status.podIP || ''; },
    'status.nominatedNodeName': function (o) { return o.status && o.status.nominatedNodeName || ''; },
    'status.successful': function (o) { return String(o.status && o.status.succeeded || 0); },
    'type': function (o) { return o.type; },
    'reason': function (o) { return o.reason; },
    'reportingComponent': function (o) { return o.reportingComponent; },
    'source': function (o) { return o.source && o.source.component; },
    'involvedObject.kind': function (o) { return o.involvedObject && o.involvedObject.kind; },
    'involvedObject.name': function (o) { return o.involvedObject && o.involvedObject.name; },
    'involvedObject.namespace': function (o) { return o.involvedObject && o.involvedObject.namespace; },
    'involvedObject.uid': function (o) { return o.involvedObject && o.involvedObject.uid; },
    'involvedObject.apiVersion': function (o) { return o.involvedObject && o.involvedObject.apiVersion; },
    'involvedObject.fieldPath': function (o) { return o.involvedObject && o.involvedObject.fieldPath; },
  };

  function parseFieldSelector(text) {
    if (!text) return { fn: null };
    var reqs = [];
    var parts = String(text).split(',');
    for (var i = 0; i < parts.length; i++) {
      var m = /^\s*([^!=\s]+)\s*(!=|==|=)\s*(.*?)\s*$/.exec(parts[i]);
      if (!m) return { error: 'invalid selector: \'' + text + '\'; can\'t understand \'' + parts[i] + '\'' };
      if (!FIELD_GETTERS[m[1]]) return { error: 'field label not supported: ' + m[1] };
      reqs.push({ get: FIELD_GETTERS[m[1]], neg: m[2] === '!=', value: m[3] });
    }
    return {
      fn: function (o) {
        return reqs.every(function (r) { var v = r.get(o); v = v === undefined || v === null ? '' : String(v); return r.neg ? v !== r.value : v === r.value; });
      },
    };
  }

  Cluster.prototype.list = function (kind, opts) {
    opts = opts || {};
    var pre = this._precheck(); if (pre) return pre;
    var def = this._def(kind);
    if (!def) return C.fail(404, 'NotFound', 'the server doesn\'t have a resource type "' + kind + '"');
    var ns = def.namespaced ? (opts.namespace || null) : null;
    var err = this._authz(this._userOf(opts), 'list', def, ns, undefined);
    if (err) return err;
    var matcher = null;
    if (opts.labelSelector) {
      matcher = typeof opts.labelSelector === 'string' ? U.parseSelector(opts.labelSelector) : function (l) { return U.matchLabels(opts.labelSelector, l); };
      if (matcher.error) return C.badRequest('unable to parse requirement: ' + matcher.error.replace(/^unable to parse requirement: /, ''));
    }
    var fs = parseFieldSelector(opts.fieldSelector);
    if (fs.error) return C.badRequest(fs.error);
    var items = this._list(def, ns).filter(function (o) {
      return (!matcher || matcher(o.metadata.labels || {})) && (!fs.fn || fs.fn(o));
    });
    items.sort(function (a, b) {
      var x = (a.metadata.namespace || '') + '/' + a.metadata.name, y = (b.metadata.namespace || '') + '/' + b.metadata.name;
      return x < y ? -1 : x > y ? 1 : 0;
    });
    return C.ok({ items: items.map(U.clone), kind: def.kind + 'List', apiVersion: def.apiVersion, metadata: { resourceVersion: String(this.rv) }, warnings: this._warningsFor(def) });
  };

  Cluster.prototype.find = function (kind, ns, name) {
    var o = this._get(kind, ns, name);
    return o ? U.clone(o) : null;
  };

  Cluster.prototype.all = function (kind, ns, labelSelector) {
    var def = this._def(kind);
    if (!def) return [];
    var matcher = labelSelector ? (typeof labelSelector === 'string' ? U.parseSelector(labelSelector) : function (l) { return U.matchLabels(labelSelector, l); }) : null;
    return this._list(def, ns === '*' ? null : ns).filter(function (o) { return !matcher || matcher(o.metadata.labels || {}); }).map(U.clone);
  };

  /* ---- write API ---- */

  Cluster.prototype.create = function (input, opts) {
    opts = opts || {};
    var pre = this._precheck(); if (pre) return pre;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return C.badRequest('the body of the request was in an unknown format - accepted media types include: application/json, application/yaml, application/vnd.kubernetes.protobuf, application/cbor');
    var def = this._kindForObject(input);
    if (def.ok === false) return def;
    var obj = U.clone(input);
    var dec = this._decode(def, obj);
    if (dec) return dec;
    obj.metadata = obj.metadata || {};
    var ns;
    if (def.namespaced) ns = obj.metadata.namespace = obj.metadata.namespace || opts.namespace || 'default';
    else delete obj.metadata.namespace;
    if (!obj.metadata.name && obj.metadata.generateName) obj.metadata.name = obj.metadata.generateName + U.randomSuffix(this.rng, 5);
    if (!obj.metadata.name) return C.invalid(def, '', [F.required('metadata.name', 'name or generateName is required')]);
    var name = obj.metadata.name;
    var err = this._authz(this._userOf(opts), 'create', def, ns, undefined);
    if (err) return err;
    if (def.namespaced) {
      var nsObj = this._get('namespaces', null, ns);
      if (!nsObj) return C.notFound(this.kinds.byKey.namespaces, ns);
      if (nsObj.status && nsObj.status.phase === 'Terminating') {
        return C.forbidden(C.resourceName(def) + ' "' + name + '" is forbidden: unable to create new content in namespace ' + ns + ' because it is being terminated', def, name);
      }
    }
    if (this._get(def, ns, name)) return C.alreadyExists(def, name);
    ['uid', 'resourceVersion', 'creationTimestamp', 'deletionTimestamp', 'deletionGracePeriodSeconds', 'generation', 'managedFields', 'selfLink'].forEach(function (k) { delete obj.metadata[k]; });
    if (STATUS_KINDS[def.kind] || (def.subresources && def.subresources.status)) delete obj.status;
    obj.metadata.uid = U.uid(this.rng);
    if (opts.annotate) obj.metadata.annotations = Object.assign({}, obj.metadata.annotations || {}, opts.annotate);
    C.defaults(def, obj);
    if (C.beforeAdmit) { var b = C.beforeAdmit(this, def, obj, null, opts); if (b) return b; }
    var adm = this._admit('CREATE', def, obj, null, opts);
    if (!adm.ok) return adm;
    obj = adm.object;
    if (C.prepareCreate) { var p = C.prepareCreate(this, def, obj, opts); if (p) { p.warnings = adm.warnings; return p; } }
    obj.metadata.creationTimestamp = U.isoTime(this.time);
    if (GENERATION_KINDS[def.kind] || !def.builtin) obj.metadata.generation = 1;
    if (opts.dryRun) {
      if (C.releaseCreate) C.releaseCreate(this, def, obj);
      return C.ok({ object: U.clone(canonical(obj)), warnings: adm.warnings, action: 'created' });
    }
    this._insert(def, obj);
    if (C.afterCreate) C.afterCreate(this, def, obj, opts);
    return C.ok({ object: U.clone(obj), warnings: adm.warnings, action: 'created', live: opts.internal ? obj : undefined });
  };

  Cluster.prototype._replace = function (def, existing, obj, opts, action) {
    var name = existing.metadata.name;
    obj.metadata = obj.metadata || {};
    obj.metadata.name = name;
    if (def.namespaced) obj.metadata.namespace = existing.metadata.namespace;
    obj.metadata.uid = existing.metadata.uid;
    obj.metadata.creationTimestamp = existing.metadata.creationTimestamp;
    obj.metadata.resourceVersion = existing.metadata.resourceVersion;
    if (existing.metadata.deletionTimestamp) obj.metadata.deletionTimestamp = existing.metadata.deletionTimestamp;
    if (existing.metadata.deletionGracePeriodSeconds !== undefined) obj.metadata.deletionGracePeriodSeconds = existing.metadata.deletionGracePeriodSeconds;
    if (existing.metadata.generation !== undefined) obj.metadata.generation = existing.metadata.generation;
    if ((STATUS_KINDS[def.kind] || (def.subresources && def.subresources.status)) && !(opts && opts.subresource === 'status')) obj.status = U.clone(existing.status);
    C.defaults(def, obj);
    if (C.beforeAdmit) { var b = C.beforeAdmit(this, def, obj, existing, opts); if (b) return b; }
    var adm = this._admit('UPDATE', def, obj, existing, opts);
    if (!adm.ok) return adm;
    obj = adm.object;
    if (C.prepareUpdate) { var p = C.prepareUpdate(this, def, obj, existing, opts); if (p) return p; }
    var specChanged = !U.deepEqual(stripForGeneration(existing), stripForGeneration(obj));
    if (specChanged && obj.metadata.generation !== undefined) obj.metadata.generation = existing.metadata.generation + 1;
    obj = canonical(obj);
    if (U.deepEqual(obj, existing)) return C.ok({ object: U.clone(existing), warnings: adm.warnings, action: 'unchanged' });
    if (opts && opts.dryRun) return C.ok({ object: U.clone(obj), warnings: adm.warnings, action: action });
    var old = U.clone(existing);
    replaceInPlace(existing, obj);
    this._indexOwners(old, false);
    this._indexOwners(existing, true);
    this._modified(existing, def);
    if (C.afterUpdate) C.afterUpdate(this, def, existing, old, opts);
    return C.ok({ object: U.clone(existing), warnings: adm.warnings, action: action });
  };

  function stripForGeneration(o) {
    var c = {};
    Object.keys(o).forEach(function (k) { if (k !== 'metadata' && k !== 'status') c[k] = o[k]; });
    return c;
  }

  Cluster.prototype.update = function (input, opts) {
    opts = opts || {};
    var pre = this._precheck(); if (pre) return pre;
    if (!input || typeof input !== 'object') return C.badRequest('the body of the request was in an unknown format');
    var def = this._kindForObject(input);
    if (def.ok === false) return def;
    var obj = U.clone(input);
    var dec = this._decode(def, obj);
    if (dec) return dec;
    obj.metadata = obj.metadata || {};
    var ns = def.namespaced ? (obj.metadata.namespace || opts.namespace || 'default') : null;
    var name = obj.metadata.name;
    var err = this._authz(this._userOf(opts), 'update', def, ns, name);
    if (err) return err;
    var existing = this._get(def, ns, name);
    if (!existing) return C.notFound(def, name);
    if (obj.metadata.resourceVersion && obj.metadata.resourceVersion !== existing.metadata.resourceVersion) return C.conflict(def, name);
    var r = this._replace(def, existing, obj, opts, 'replaced');
    if (r.ok && r.action === 'unchanged') r.action = 'replaced';
    return r;
  };

  /* ---- apply (client-side, last-applied-configuration) ---- */

  var MERGE_KEYS = { containers: 'name', initContainers: 'name', ephemeralContainers: 'name', volumes: 'name', env: 'name', imagePullSecrets: 'name', volumeMounts: 'mountPath', hostAliases: 'ip', conditions: 'type', topologySpreadConstraints: 'topologyKey', resourceClaims: 'name' };

  function mergeKeyFor(field, items) {
    if (field === 'ports') {
      var first = (items || []).filter(Boolean)[0] || {};
      return first.containerPort !== undefined ? 'containerPort' : 'port';
    }
    return MERGE_KEYS[field] || null;
  }

  function quantityEqual(a, b) {
    if (typeof a !== typeof b && (typeof a === 'number' || typeof b === 'number') && U.isQuantity(a) && U.isQuantity(b)) return U.parseQuantity(a) === U.parseQuantity(b);
    if (typeof a === 'string' && typeof b === 'string' && a !== b && U.isQuantity(a) && U.isQuantity(b) && /\d/.test(a) && /[a-zA-Z]|\./.test(a + b)) return U.canonicalQuantity(a) === U.canonicalQuantity(b);
    return false;
  }

  function subsetEqual(cfg, live) {
    if (cfg === live) return true;
    if (cfg === null || cfg === undefined) return live === null || live === undefined;
    if (Array.isArray(cfg)) {
      if (!Array.isArray(live) || live.length !== cfg.length) return false;
      for (var i = 0; i < cfg.length; i++) if (!subsetEqual(cfg[i], live[i])) return false;
      return true;
    }
    if (typeof cfg === 'object') {
      if (!live || typeof live !== 'object' || Array.isArray(live)) return false;
      return Object.keys(cfg).every(function (k) { return cfg[k] === null || subsetEqual(cfg[k], live[k]); });
    }
    return cfg === live || quantityEqual(cfg, live);
  }

  // kubectl's three-way merge: deletions come from last-applied -> config (a field present in
  // last-applied but missing or null in the config); changes come from live -> config, where a
  // null in the config is never a change.
  function threeWay(last, cfg, live) {
    var patch = {};
    var changed = false;
    if (last && typeof last === 'object' && !Array.isArray(last)) {
      Object.keys(last).forEach(function (k) {
        if (last[k] === null || last[k] === undefined) return;
        if ((cfg[k] === undefined || cfg[k] === null) && live && live[k] !== undefined) { patch[k] = null; changed = true; }
      });
    }
    Object.keys(cfg).forEach(function (k) {
      var cv = cfg[k], lv = live ? live[k] : undefined, la = last ? last[k] : undefined;
      if (cv === null || cv === undefined) return;
      if (U.isPlainObject(cv) && U.isPlainObject(lv)) {
        var sub = threeWay(U.isPlainObject(la) ? la : null, cv, lv);
        if (sub) { patch[k] = sub; changed = true; }
      } else if (!subsetEqual(cv, lv)) {
        patch[k] = cv; changed = true;
      }
    });
    return changed ? patch : null;
  }

  function applyPatchDoc(live, patch, last, field) {
    if (!U.isPlainObject(patch)) return U.clone(patch);
    var out = U.isPlainObject(live) ? U.clone(live) : {};
    Object.keys(patch).forEach(function (k) {
      var pv = patch[k];
      if (pv === null) { delete out[k]; return; }
      var la = last && U.isPlainObject(last) ? last[k] : undefined;
      if (Array.isArray(pv)) {
        var mk = mergeKeyFor(k, pv);
        if (mk && Array.isArray(out[k])) {
          out[k] = pv.map(function (item) {
            if (!U.isPlainObject(item)) return U.clone(item);
            var liveItem = out[k].filter(function (x) { return x && x[mk] === item[mk]; })[0];
            var lastItem = Array.isArray(la) ? la.filter(function (x) { return x && x[mk] === item[mk]; })[0] : null;
            if (!liveItem) return U.clone(item);
            var base = U.clone(liveItem);
            if (lastItem) Object.keys(lastItem).forEach(function (lk) { if (item[lk] === undefined) delete base[lk]; });
            return deepMerge(base, item);
          });
        } else out[k] = U.clone(pv);
        return;
      }
      if (U.isPlainObject(pv)) { out[k] = applyPatchDoc(out[k], pv, la, k); return; }
      out[k] = pv;
    });
    void field;
    return out;
  }

  function deepMerge(base, over) {
    if (!U.isPlainObject(over) || !U.isPlainObject(base)) return U.clone(over);
    var out = U.clone(base);
    Object.keys(over).forEach(function (k) {
      if (over[k] === null) delete out[k];
      else if (U.isPlainObject(over[k]) && U.isPlainObject(out[k])) out[k] = deepMerge(out[k], over[k]);
      else out[k] = U.clone(over[k]);
    });
    return out;
  }

  var SERVER_META = ['creationTimestamp', 'uid', 'resourceVersion', 'generation', 'managedFields', 'selfLink', 'deletionTimestamp', 'deletionGracePeriodSeconds'];
  function stripServerMeta(o) {
    if (o && o.metadata) SERVER_META.forEach(function (k) { delete o.metadata[k]; });
    return o;
  }

  function sortedJSON(v) {
    if (Array.isArray(v)) return '[' + v.map(sortedJSON).join(',') + ']';
    if (U.isPlainObject(v)) return '{' + Object.keys(v).filter(function (k) { return v[k] !== undefined; }).sort().map(function (k) { return JSON.stringify(k) + ':' + sortedJSON(v[k]); }).join(',') + '}';
    return JSON.stringify(v === undefined ? null : v);
  }

  Cluster.prototype.lastAppliedFor = function (input, ns) {
    var cfg = U.clone(input);
    cfg.metadata = cfg.metadata || {};
    if (ns && !cfg.metadata.namespace) cfg.metadata.namespace = ns;
    var ann = Object.assign({}, cfg.metadata.annotations || {});
    delete ann[LAST_APPLIED];
    cfg.metadata.annotations = ann;
    delete cfg.status;
    return sortedJSON(cfg) + '\n';
  };

  Cluster.prototype.apply = function (input, opts) {
    opts = opts || {};
    var pre = this._precheck(); if (pre) return pre;
    if (!input || typeof input !== 'object') return C.badRequest('the body of the request was in an unknown format');
    var def = this._kindForObject(input);
    if (def.ok === false) return def;
    var cfg = U.clone(input);
    var dec = this._decode(def, U.clone(cfg));
    if (dec) return dec;
    cfg.metadata = cfg.metadata || {};
    var ns = def.namespaced ? (cfg.metadata.namespace || opts.namespace || 'default') : null;
    if (def.namespaced) cfg.metadata.namespace = ns;
    if (!cfg.metadata.name) return C.invalid(def, '', [F.required('metadata.name', 'name or generateName is required')]);
    var lastApplied = this.lastAppliedFor(cfg, ns);
    var existing = this._get(def, ns, cfg.metadata.name);
    if (!existing) {
      var getErr = this._authz(this._userOf(opts), 'get', def, ns, cfg.metadata.name);
      if (getErr) return getErr;
      var toCreate = U.clone(cfg);
      toCreate.metadata.annotations = Object.assign({}, toCreate.metadata.annotations || {});
      toCreate.metadata.annotations[LAST_APPLIED] = lastApplied;
      var res = this.create(toCreate, opts);
      if (res.ok) res.action = 'created';
      return res;
    }
    var err = this._authz(this._userOf(opts), 'patch', def, ns, cfg.metadata.name);
    if (err) return err;
    var warnings = [];
    var prevText = existing.metadata.annotations && existing.metadata.annotations[LAST_APPLIED];
    var prev = null;
    if (prevText) { try { prev = JSON.parse(prevText); } catch (e) { prev = null; } }
    else {
      warnings.push('resource ' + C.resourceName(def) + '/' + existing.metadata.name + ' is missing the kubectl.kubernetes.io/last-applied-configuration annotation which is required by kubectl apply. kubectl apply should only be used on resources created declaratively by either kubectl create --save-config or kubectl apply. The missing annotation will be patched automatically.');
    }
    var live = U.clone(existing);
    var cfgNoStatus = stripServerMeta(U.clone(cfg));
    if (prev) prev = stripServerMeta(prev);
    delete cfgNoStatus.status;
    cfgNoStatus.metadata.annotations = Object.assign({}, cfgNoStatus.metadata.annotations || {});
    delete cfgNoStatus.metadata.annotations[LAST_APPLIED];
    var patch = threeWay(prev, cfgNoStatus, live);
    if (!patch && prevText === lastApplied) return C.ok({ object: U.clone(existing), warnings: warnings, action: 'unchanged' });
    var next = applyPatchDoc(live, patch || {}, prev, null);
    next.metadata.annotations = Object.assign({}, next.metadata.annotations || {});
    next.metadata.annotations[LAST_APPLIED] = lastApplied;
    var r = this._replace(def, existing, next, opts, 'configured');
    r.warnings = warnings.concat(r.warnings || []);
    if (r.ok && r.action === 'unchanged') r.action = patch ? 'configured' : 'unchanged';
    return r;
  };

  /* ---- patch ---- */

  function smp(target, patch, field) {
    if (!U.isPlainObject(patch)) return U.clone(patch);
    if (patch.$patch === 'replace') { var rep = U.clone(patch); delete rep.$patch; return rep; }
    if (patch.$patch === 'delete') return undefined;
    var out = U.isPlainObject(target) ? U.clone(target) : {};
    Object.keys(patch).forEach(function (k) {
      if (k === '$patch' || /^\$setElementOrder\//.test(k) || k === '$retainKeys') return;
      var dm = /^\$deleteFromPrimitiveList\/(.+)$/.exec(k);
      if (dm) {
        if (Array.isArray(out[dm[1]])) out[dm[1]] = out[dm[1]].filter(function (x) { return patch[k].indexOf(x) < 0; });
        return;
      }
      var pv = patch[k];
      if (pv === null) { delete out[k]; return; }
      if (Array.isArray(pv)) {
        var mk = mergeKeyFor(k, pv);
        if (k === 'finalizers' && Array.isArray(out[k])) {
          var merged = out[k].slice();
          pv.forEach(function (x) { if (merged.indexOf(x) < 0) merged.push(x); });
          out[k] = merged;
        } else if (mk && Array.isArray(out[k])) {
          var list = out[k].map(U.clone);
          pv.forEach(function (item) {
            if (!U.isPlainObject(item)) return;
            var idx = -1;
            for (var i = 0; i < list.length; i++) if (list[i] && list[i][mk] === item[mk]) { idx = i; break; }
            if (item.$patch === 'delete') { if (idx >= 0) list.splice(idx, 1); return; }
            if (idx >= 0) list[idx] = smp(list[idx], item, null);
            else { var add = U.clone(item); delete add.$patch; list.push(add); }
          });
          out[k] = list;
        } else {
          out[k] = pv.filter(function (x) { return !(U.isPlainObject(x) && x.$patch === 'delete'); }).map(U.clone);
        }
        return;
      }
      if (U.isPlainObject(pv)) {
        var r = smp(out[k], pv, k);
        if (r === undefined) delete out[k]; else out[k] = r;
        return;
      }
      out[k] = pv;
    });
    void field;
    return out;
  }
  C.strategicMerge = smp;

  function decodePointer(p) {
    if (p === '') return [];
    if (p[0] !== '/') return null;
    return p.slice(1).split('/').map(function (s) { return s.replace(/~1/g, '/').replace(/~0/g, '~'); });
  }

  function jsonPatch(doc, ops) {
    if (!Array.isArray(ops)) return { error: 'json: cannot unmarshal object into Go value of type jsonpatch.Patch' };
    for (var i = 0; i < ops.length; i++) {
      var op = ops[i] || {};
      var path = decodePointer(op.path || '');
      if (!path) return { error: 'the server rejected our request due to an error in our request' };
      var parentPath = path.slice(0, -1);
      var last = path[path.length - 1];
      var parent = doc;
      for (var j = 0; j < parentPath.length; j++) {
        parent = parent === null || parent === undefined ? undefined : parent[Array.isArray(parent) ? parseInt(parentPath[j], 10) : parentPath[j]];
      }
      var exists = parent !== undefined && parent !== null && (Array.isArray(parent) ? (last === '-' || parseInt(last, 10) < parent.length) : Object.prototype.hasOwnProperty.call(parent, last));
      switch (op.op) {
        case 'add':
          if (parent === undefined || parent === null) return { error: 'jsonpatch add operation does not apply: doc is missing path: "' + op.path + '": missing value' };
          if (Array.isArray(parent)) { if (last === '-') parent.push(U.clone(op.value)); else parent.splice(parseInt(last, 10), 0, U.clone(op.value)); }
          else parent[last] = U.clone(op.value);
          break;
        case 'replace':
          if (!exists) return { error: 'jsonpatch replace operation does not apply: doc is missing key: ' + op.path + ': missing value' };
          parent[Array.isArray(parent) ? parseInt(last, 10) : last] = U.clone(op.value);
          break;
        case 'remove':
          if (!exists) return { error: 'jsonpatch remove operation does not apply: doc is missing path: "' + op.path + '": missing value' };
          if (Array.isArray(parent)) parent.splice(parseInt(last, 10), 1); else delete parent[last];
          break;
        case 'test':
          if (!exists || !U.deepEqual(parent[last], op.value)) return { error: 'testing value ' + op.path + ' failed: test failed' };
          break;
        case 'copy':
        case 'move':
          var from = decodePointer(op.from || '');
          var src = doc;
          for (var k = 0; k < from.length; k++) src = src === undefined || src === null ? undefined : src[from[k]];
          if (src === undefined) return { error: 'jsonpatch ' + op.op + ' operation does not apply: doc is missing from path: ' + op.from + ': missing value' };
          var val = U.clone(src);
          if (op.op === 'move') {
            var fp = doc;
            for (var m = 0; m < from.length - 1; m++) fp = fp[from[m]];
            if (Array.isArray(fp)) fp.splice(parseInt(from[from.length - 1], 10), 1); else delete fp[from[from.length - 1]];
          }
          if (Array.isArray(parent)) parent.splice(last === '-' ? parent.length : parseInt(last, 10), 0, val); else parent[last] = val;
          break;
        default:
          return { error: 'Unexpected kind: ' + op.op };
      }
    }
    return { doc: doc };
  }

  Cluster.prototype.patch = function (kind, ns, name, patch, type, opts) {
    opts = opts || {};
    var pre = this._precheck(); if (pre) return pre;
    var def = this._def(kind);
    if (!def) return C.fail(404, 'NotFound', 'the server doesn\'t have a resource type "' + kind + '"');
    ns = def.namespaced ? ns || 'default' : null;
    var err = this._authz(this._userOf(opts), 'patch', def, ns, name, opts.subresource);
    if (err) return err;
    var existing = this._get(def, ns, name);
    if (!existing) return C.notFound(def, name);
    type = type || 'strategic';
    if (typeof patch === 'string') {
      try { patch = JSON.parse(patch); } catch (e) {
        try { patch = KS.yaml.parse(patch)[0]; } catch (e2) { return C.badRequest('error decoding patch: ' + (e2.message || e2)); }
      }
    }
    var doc = U.clone(existing);
    var next;
    if (type === 'json') {
      var jp = jsonPatch(doc, patch);
      if (jp.error) return C.fail(422, 'Invalid', jp.error);
      next = jp.doc;
    } else if (type === 'merge') {
      next = U.merge(doc, patch);
    } else {
      if (!def.builtin) return C.fail(415, 'UnsupportedMediaType', 'the body of the request was in an unknown format - accepted media types include: application/json-patch+json, application/merge-patch+json, application/apply-patch+yaml');
      next = smp(doc, patch, null);
    }
    if (!next || typeof next !== 'object') return C.badRequest('invalid patch');
    var dec = this._decode(def, next);
    if (dec) return dec;
    var r = this._replace(def, existing, next, opts, 'patched');
    return r;
  };

  /* ---- delete and evict ---- */

  Cluster.prototype.delete = function (kind, ns, name, opts) {
    opts = opts || {};
    var pre = this._precheck(); if (pre) return pre;
    var def = this._def(kind);
    if (!def) return C.fail(404, 'NotFound', 'the server doesn\'t have a resource type "' + kind + '"');
    ns = def.namespaced ? ns || 'default' : null;
    var err = this._authz(this._userOf(opts), 'delete', def, ns, name);
    if (err) return err;
    var existing = this._get(def, ns, name);
    if (!existing) return C.notFound(def, name);
    if (def.kind === 'Namespace' && PROTECTED_NS[name]) return C.forbidden('namespaces "' + name + '" is forbidden: this namespace may not be deleted', def, name);
    if (opts.dryRun) return C.ok({ object: U.clone(existing), action: 'deleted' });
    var admDel = this._admitDelete(def, existing, opts);
    if (admDel) return admDel;
    var snapshot;
    if (def.kind === 'Pod') {
      snapshot = this._deletePod(existing, opts);
    } else if (def.kind === 'Namespace') {
      if (!existing.metadata.deletionTimestamp) {
        existing.metadata.deletionTimestamp = U.isoTime(this.time);
        existing.status = Object.assign({}, existing.status, { phase: 'Terminating' });
        this._modified(existing, def);
      }
      snapshot = U.clone(existing);
    } else {
      var policy = opts.propagationPolicy || (opts.cascade === 'orphan' ? 'Orphan' : opts.cascade === 'foreground' ? 'Foreground' : 'Background');
      var finalizers = existing.metadata.finalizers || [];
      if (policy === 'Orphan') {
        this.dependents(existing.metadata.uid).forEach(function (d) {
          d.metadata.ownerReferences = (d.metadata.ownerReferences || []).filter(function (r) { return r.uid !== existing.metadata.uid; });
          if (!d.metadata.ownerReferences.length) delete d.metadata.ownerReferences;
          this._indexOwners(d, true);
          this._modified(d);
        }, this);
      }
      if (policy === 'Foreground' && this.dependents(existing.metadata.uid).length) {
        existing.metadata.finalizers = finalizers.concat(['foregroundDeletion']);
        finalizers = existing.metadata.finalizers;
      }
      if (finalizers.length) {
        if (!existing.metadata.deletionTimestamp) {
          existing.metadata.deletionTimestamp = U.isoTime(this.time);
          existing.metadata.deletionGracePeriodSeconds = 0;
          this._modified(existing, def);
        }
        snapshot = U.clone(existing);
      } else {
        snapshot = U.clone(existing);
        this._remove(def, existing);
      }
    }
    if (C.afterDelete) C.afterDelete(this, def, snapshot, opts);
    return C.ok({ object: snapshot, action: 'deleted' });
  };

  Cluster.prototype._admitDelete = function (def, existing, opts) {
    var req = { operation: 'DELETE', kind: def.kind, resource: def.plural, group: def.group, def: def, namespace: existing.metadata.namespace, name: existing.metadata.name, object: null, oldObject: U.clone(existing), user: this._userOf(opts), dryRun: !!opts.dryRun, cluster: this };
    var plugins = this.admissionPlugins.filter(function (p) { return p.deletes === true || (p.operations && p.operations.indexOf('DELETE') >= 0); });
    for (var i = 0; i < plugins.length; i++) {
      var r;
      try { r = plugins[i].fn(req); } catch (e) { r = undefined; }
      if (r && r.allowed === false) {
        var st = r.status || {};
        return C.fail(st.code || 403, st.reason || 'Forbidden', st.message || 'admission denied');
      }
    }
    return null;
  };

  Cluster.prototype._deletePod = function (pod, opts) {
    var def = this.kinds.byKey.pods;
    var grace = opts.gracePeriodSeconds !== undefined && opts.gracePeriodSeconds !== null ? opts.gracePeriodSeconds : (pod.spec.terminationGracePeriodSeconds !== undefined ? pod.spec.terminationGracePeriodSeconds : 30);
    var immediate = (grace === 0 && opts.force) || !pod.spec.nodeName || (pod.status && (pod.status.phase === 'Succeeded' || pod.status.phase === 'Failed') && grace === 0);
    var node = pod.spec.nodeName && this._get('nodes', null, pod.spec.nodeName);
    if (!node) immediate = true;
    if (immediate) {
      var snap = U.clone(pod);
      this._remove(def, pod);
      return snap;
    }
    if (grace === 0) grace = 1;
    if (!pod.metadata.deletionTimestamp) {
      pod.metadata.deletionTimestamp = U.isoTime(this.time + grace * 1000);
      pod.metadata.deletionGracePeriodSeconds = grace;
      this._modified(pod, def);
    } else if (grace < pod.metadata.deletionGracePeriodSeconds) {
      pod.metadata.deletionTimestamp = U.isoTime(this.time + grace * 1000);
      pod.metadata.deletionGracePeriodSeconds = grace;
      this._modified(pod, def);
    }
    return U.clone(pod);
  };

  Cluster.prototype.evict = function (ns, podName, opts) {
    opts = opts || {};
    var pre = this._precheck(); if (pre) return pre;
    var def = this.kinds.byKey.pods;
    ns = ns || 'default';
    var err = this._authz(this._userOf(opts), 'create', def, ns, podName, 'eviction');
    if (err) return err;
    var pod = this._get(def, ns, podName);
    if (!pod) return C.notFound(def, podName);
    if (!pod.metadata.deletionTimestamp && pod.status.phase !== 'Succeeded' && pod.status.phase !== 'Failed') {
      var pdbs = this._list('poddisruptionbudgets.policy', ns).filter(function (b) { return U.matchLabels(b.spec.selector || {}, pod.metadata.labels || {}); });
      if (pdbs.length > 1) return C.fail(500, 'InternalError', 'This pod has more than one PodDisruptionBudget, which the eviction subresource does not support.');
      var pdb = pdbs[0];
      if (pdb) {
        var st = pdb.status || {};
        var podReady = (pod.status.conditions || []).some(function (c) { return c.type === 'Ready' && c.status === 'True'; });
        if ((st.disruptionsAllowed || 0) < 1 && podReady) {
          var res = C.fail(429, 'TooManyRequests', 'Cannot evict pod as it would violate the pod\'s disruption budget.', {
            causes: [{ reason: 'DisruptionBudget', message: 'The disruption budget ' + pdb.metadata.name + ' needs ' + (st.desiredHealthy || 0) + ' healthy pods and has ' + (st.currentHealthy || 0) + ' currently' }],
          });
          return res;
        }
        if (podReady) {
          pdb.status = Object.assign({}, st, { disruptionsAllowed: Math.max(0, (st.disruptionsAllowed || 0) - 1) });
          this._modified(pdb);
        }
      }
    }
    if (opts.dryRun) return C.ok({ object: U.clone(pod), action: 'evicted' });
    var snap = this._deletePod(pod, { gracePeriodSeconds: opts.gracePeriodSeconds });
    return C.ok({ object: snap, action: 'evicted' });
  };

  ['create', 'update', 'apply', 'patch', 'delete'].forEach(function (m) {
    var orig = Cluster.prototype[m];
    Cluster.prototype[m] = function () {
      var res = orig.apply(this, arguments);
      var opts = m === 'patch' ? arguments[5] : m === 'delete' ? arguments[3] : arguments[1];
      if (res && res.ok) this._react(opts);
      return res;
    };
  });
  var origEvict = Cluster.prototype.evict;
  Cluster.prototype.evict = function (ns, name, opts) {
    var res = origEvict.call(this, ns, name, opts);
    if (res && res.ok) this._react(opts);
    return res;
  };

  KS.Cluster = Cluster;
  C.threeWay = threeWay;
  C.jsonPatch = jsonPatch;
  C.LAST_APPLIED = LAST_APPLIED;
  C.skey = skey;
})();

/* ---------- 4. RBAC, built-in admission, per-kind hooks ---------- */
(function () {
  'use strict';

  var KS = globalThis.KubeSim;
  var U = KS.util;
  var C = KS._c;
  var F = C.F;
  var Cluster = KS.Cluster;

  /* ---- RBAC ---- */

  function rule(groups, resources, verbs) { return { apiGroups: groups, resources: resources, verbs: verbs }; }
  var RO = ['get', 'list', 'watch'];
  var RW = ['create', 'delete', 'deletecollection', 'patch', 'update'];

  var VIEW_RULES = [
    rule([''], ['configmaps', 'endpoints', 'persistentvolumeclaims', 'persistentvolumeclaims/status', 'pods', 'replicationcontrollers', 'replicationcontrollers/scale', 'serviceaccounts', 'services', 'services/status'], RO),
    rule([''], ['bindings', 'events', 'limitranges', 'namespaces/status', 'pods/log', 'pods/status', 'replicationcontrollers/status', 'resourcequotas', 'resourcequotas/status'], RO),
    rule([''], ['namespaces'], RO),
    rule(['discovery.k8s.io'], ['endpointslices'], RO),
    rule(['apps'], ['controllerrevisions', 'daemonsets', 'daemonsets/status', 'deployments', 'deployments/scale', 'deployments/status', 'replicasets', 'replicasets/scale', 'replicasets/status', 'statefulsets', 'statefulsets/scale', 'statefulsets/status'], RO),
    rule(['autoscaling'], ['horizontalpodautoscalers', 'horizontalpodautoscalers/status'], RO),
    rule(['batch'], ['cronjobs', 'cronjobs/status', 'jobs', 'jobs/status'], RO),
    rule(['policy'], ['poddisruptionbudgets', 'poddisruptionbudgets/status'], RO),
    rule(['networking.k8s.io'], ['ingresses', 'ingresses/status', 'networkpolicies'], RO),
    rule(['metrics.k8s.io'], ['pods', 'nodes'], RO),
  ];
  var EDIT_RULES = [
    rule([''], ['pods/attach', 'pods/exec', 'pods/portforward', 'pods/proxy', 'secrets', 'services/proxy'], RO),
    rule([''], ['serviceaccounts'], ['impersonate']),
    rule([''], ['pods', 'pods/attach', 'pods/exec', 'pods/portforward', 'pods/proxy'], RW),
    rule([''], ['pods/eviction'], ['create']),
    rule([''], ['configmaps', 'events', 'persistentvolumeclaims', 'replicationcontrollers', 'replicationcontrollers/scale', 'secrets', 'serviceaccounts', 'services', 'services/proxy'], RW),
    rule([''], ['serviceaccounts/token'], ['create']),
    rule(['apps'], ['daemonsets', 'deployments', 'deployments/rollback', 'deployments/scale', 'replicasets', 'replicasets/scale', 'statefulsets', 'statefulsets/scale'], RW),
    rule(['autoscaling'], ['horizontalpodautoscalers'], RW),
    rule(['batch'], ['cronjobs', 'jobs'], RW),
    rule(['networking.k8s.io'], ['ingresses', 'networkpolicies'], RW),
    rule(['policy'], ['poddisruptionbudgets'], RW),
  ].concat(VIEW_RULES);
  var ADMIN_RULES = [
    rule(['rbac.authorization.k8s.io'], ['rolebindings', 'roles'], RW.concat(RO)),
    rule(['authorization.k8s.io'], ['localsubjectaccessreviews'], ['create']),
  ].concat(EDIT_RULES);

  C.DEFAULT_CLUSTER_ROLES = {
    'cluster-admin': [{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }, { nonResourceURLs: ['*'], verbs: ['*'] }],
    admin: ADMIN_RULES,
    edit: EDIT_RULES,
    view: VIEW_RULES,
    'system:basic-user': [rule(['authorization.k8s.io'], ['selfsubjectaccessreviews', 'selfsubjectrulesreviews'], ['create']), rule(['authentication.k8s.io'], ['selfsubjectreviews'], ['create'])],
    'system:discovery': [{ nonResourceURLs: ['/api', '/api/*', '/apis', '/apis/*', '/healthz', '/livez', '/openapi', '/openapi/*', '/readyz', '/version', '/version/'], verbs: ['get'] }],
    'system:public-info-viewer': [{ nonResourceURLs: ['/healthz', '/livez', '/readyz', '/version', '/version/'], verbs: ['get'] }],
  };
  C.SYSTEM_CLUSTER_ROLES = ['system:aggregate-to-admin', 'system:aggregate-to-edit', 'system:aggregate-to-view', 'system:auth-delegator',
    'system:certificates.k8s.io:certificatesigningrequests:nodeclient', 'system:certificates.k8s.io:certificatesigningrequests:selfnodeclient',
    'system:certificates.k8s.io:kube-apiserver-client-approver', 'system:certificates.k8s.io:kubelet-serving-approver', 'system:certificates.k8s.io:legacy-unknown-approver',
    'system:controller:attachdetach-controller', 'system:controller:certificate-controller', 'system:controller:clusterrole-aggregation-controller',
    'system:controller:cronjob-controller', 'system:controller:daemon-set-controller', 'system:controller:deployment-controller',
    'system:controller:disruption-controller', 'system:controller:endpoint-controller', 'system:controller:endpointslice-controller',
    'system:controller:endpointslicemirroring-controller', 'system:controller:ephemeral-volume-controller', 'system:controller:expand-controller',
    'system:controller:generic-garbage-collector', 'system:controller:horizontal-pod-autoscaler', 'system:controller:job-controller',
    'system:controller:legacy-service-account-token-cleaner', 'system:controller:namespace-controller', 'system:controller:node-controller',
    'system:controller:persistent-volume-binder', 'system:controller:pod-garbage-collector', 'system:controller:pv-protection-controller',
    'system:controller:pvc-protection-controller', 'system:controller:replicaset-controller', 'system:controller:replication-controller',
    'system:controller:resourcequota-controller', 'system:controller:root-ca-cert-publisher', 'system:controller:route-controller',
    'system:controller:service-account-controller', 'system:controller:service-controller', 'system:controller:statefulset-controller',
    'system:controller:ttl-after-finished-controller', 'system:controller:ttl-controller', 'system:controller:validatingadmissionpolicy-status-controller',
    'system:coredns', 'system:heapster', 'system:kube-aggregator', 'system:kube-controller-manager', 'system:kube-dns', 'system:kube-scheduler',
    'system:kubelet-api-admin', 'system:monitoring', 'system:node', 'system:node-bootstrapper', 'system:node-problem-detector', 'system:node-proxier',
    'system:persistent-volume-provisioner', 'system:service-account-issuer-discovery', 'system:volume-scheduler', 'kubeadm:get-nodes'];

  function subjectMatches(s, user, bindingNs) {
    if (!s) return false;
    if (s.kind === 'User') return s.name === user.name;
    if (s.kind === 'Group') return (user.groups || []).indexOf(s.name) >= 0;
    if (s.kind === 'ServiceAccount') return user.name === 'system:serviceaccount:' + (s.namespace || bindingNs) + ':' + s.name;
    return false;
  }

  Cluster.prototype._bindingRules = function (user, ns) {
    var self = this;
    var out = [];
    function roleRules(ref, bindingNs) {
      if (!ref) return [];
      var role = ref.kind === 'ClusterRole' ? self._get('clusterroles.rbac.authorization.k8s.io', null, ref.name) : self._get('roles.rbac.authorization.k8s.io', bindingNs, ref.name);
      return role ? role.rules || [] : [];
    }
    this._list('clusterrolebindings.rbac.authorization.k8s.io', null).forEach(function (b) {
      if ((b.subjects || []).some(function (s) { return subjectMatches(s, user, null); })) {
        roleRules(b.roleRef, null).forEach(function (r) { out.push({ rule: r, binding: b, scope: 'cluster' }); });
      }
    });
    if (ns) {
      this._list('rolebindings.rbac.authorization.k8s.io', ns).forEach(function (b) {
        if ((b.subjects || []).some(function (s) { return subjectMatches(s, user, ns); })) {
          roleRules(b.roleRef, ns).forEach(function (r) { out.push({ rule: r, binding: b, scope: 'namespace' }); });
        }
      });
    }
    return out;
  };

  function has(list, v) { return (list || []).indexOf(v) >= 0 || (list || []).indexOf('*') >= 0; }

  function ruleAllows(r, a) {
    if (!has(r.verbs, a.verb)) return false;
    if (a.path) {
      return (r.nonResourceURLs || []).some(function (u) { return u === '*' || u === a.path || (/\*$/.test(u) && a.path.indexOf(u.slice(0, -1)) === 0); });
    }
    if (!r.resources || !r.resources.length) return false;
    if (!has(r.apiGroups, a.group || '')) return false;
    var res = a.resource + (a.subresource ? '/' + a.subresource : '');
    var ok = (r.resources || []).some(function (x) {
      return x === '*' || x === res || (a.subresource && (x === a.resource + '/*' || x === '*/' + a.subresource));
    });
    if (!ok) return false;
    if (r.resourceNames && r.resourceNames.length) return !!a.name && r.resourceNames.indexOf(a.name) >= 0;
    return true;
  }

  Cluster.prototype.authorize = function (user, attrs) {
    user = user || C.MASTER;
    attrs = attrs || {};
    if (user.internal || (user.groups || []).indexOf('system:masters') >= 0) return { allowed: true, reason: '' };
    var rules = this._bindingRules(user, attrs.namespace);
    for (var i = 0; i < rules.length; i++) {
      if (ruleAllows(rules[i].rule, attrs)) {
        var b = rules[i].binding;
        return { allowed: true, reason: 'RBAC: allowed by ' + b.kind + ' "' + b.metadata.name + (b.metadata.namespace ? '/' + b.metadata.namespace : '') + '" of ' + b.roleRef.kind + ' "' + b.roleRef.name + '" to ' + user.name };
      }
    }
    return { allowed: false, reason: '' };
  };

  Cluster.prototype.rulesFor = function (user, ns) {
    user = user || C.MASTER;
    var seen = {};
    var out = [];
    var rules = this._bindingRules(user, ns).map(function (x) { return x.rule; });
    // system:masters: cluster-admin's rules even without its binding, plus the system:authenticated roles (basic-user, discovery, ...)
    if ((user.groups || []).indexOf('system:masters') >= 0) rules = C.DEFAULT_CLUSTER_ROLES['cluster-admin'].concat(rules);
    rules.forEach(function (r) {
      var norm = { verbs: (r.verbs || []).slice(), apiGroups: (r.apiGroups || []).slice(), resources: (r.resources || []).slice(), resourceNames: (r.resourceNames || []).slice(), nonResourceURLs: (r.nonResourceURLs || []).slice() };
      var key = JSON.stringify(norm);
      if (!seen[key]) { seen[key] = true; out.push(norm); }
    });
    return out;
  };

  Cluster.prototype.serviceAccountUser = function (ns, sa) {
    return { name: 'system:serviceaccount:' + ns + ':' + sa, groups: ['system:serviceaccounts', 'system:serviceaccounts:' + ns, 'system:authenticated'], uid: (this._get('serviceaccounts', ns, sa) || { metadata: {} }).metadata.uid };
  };

  Cluster.prototype.userInfo = function (name, groups) {
    if (/^system:serviceaccount:[^:]+:[^:]+$/.test(name || '')) {
      var p = name.split(':');
      var u = this.serviceAccountUser(p[2], p[3]);
      if (groups && groups.length) u.groups = groups.concat(['system:authenticated']);
      return u;
    }
    return { name: name, groups: (groups || []).concat(['system:authenticated']) };
  };

  /* ---- resource accounting (quota, LimitRange, QoS) ---- */

  function containerRes(c, kind, res) {
    var r = c.resources && c.resources[kind] && c.resources[kind][res];
    return r === undefined ? null : U.parseQuantity(r);
  }

  function podResource(pod, kind, res) {
    var spec = pod.spec || {};
    var sum = 0, any = false;
    (spec.containers || []).concat((spec.initContainers || []).filter(function (c) { return c.restartPolicy === 'Always'; })).forEach(function (c) {
      var v = containerRes(c, kind, res);
      if (v !== null) { sum += v; any = true; }
    });
    (spec.initContainers || []).filter(function (c) { return c.restartPolicy !== 'Always'; }).forEach(function (c) {
      var v = containerRes(c, kind, res);
      if (v !== null && v > sum) { sum = v; any = true; }
    });
    return any ? sum : 0;
  }
  C.podResource = podResource;

  C.qosClass = function (pod) {
    var cs = (pod.spec.containers || []).concat(pod.spec.initContainers || []);
    var anySet = false, guaranteed = true;
    cs.forEach(function (c) {
      var req = (c.resources && c.resources.requests) || {}, lim = (c.resources && c.resources.limits) || {};
      ['cpu', 'memory'].forEach(function (r) {
        if (req[r] !== undefined || lim[r] !== undefined) anySet = true;
        if (lim[r] === undefined || (req[r] !== undefined && U.parseQuantity(req[r]) !== U.parseQuantity(lim[r]))) guaranteed = false;
      });
    });
    if (!anySet) return 'BestEffort';
    return guaranteed ? 'Guaranteed' : 'Burstable';
  };

  var COMPUTE = ['requests.cpu', 'requests.memory', 'limits.cpu', 'limits.memory', 'cpu', 'memory', 'requests.ephemeral-storage', 'limits.ephemeral-storage'];

  function podQuotaUsage(pod) {
    var u = { pods: 1, 'count/pods': 1 };
    u['requests.cpu'] = u.cpu = podResource(pod, 'requests', 'cpu');
    u['requests.memory'] = u.memory = podResource(pod, 'requests', 'memory');
    u['limits.cpu'] = podResource(pod, 'limits', 'cpu');
    u['limits.memory'] = podResource(pod, 'limits', 'memory');
    return u;
  }

  function objectQuotaUsage(def, obj) {
    var u = {};
    u['count/' + C.defKey(def)] = 1;
    switch (def.kind) {
      case 'Pod': return Object.assign(u, podQuotaUsage(obj));
      case 'Service':
        u.services = 1;
        if (obj.spec.type === 'NodePort' || obj.spec.type === 'LoadBalancer') u['services.nodeports'] = (obj.spec.ports || []).length;
        if (obj.spec.type === 'LoadBalancer') u['services.loadbalancers'] = 1;
        return u;
      case 'ConfigMap': u.configmaps = 1; return u;
      case 'Secret': u.secrets = 1; return u;
      case 'ReplicationController': u.replicationcontrollers = 1; return u;
      case 'ResourceQuota': u.resourcequotas = 1; return u;
      case 'PersistentVolumeClaim':
        u.persistentvolumeclaims = 1;
        u['requests.storage'] = U.parseQuantity(obj.spec.resources.requests.storage);
        if (obj.spec.storageClassName) {
          u[obj.spec.storageClassName + '.storageclass.storage.k8s.io/requests.storage'] = u['requests.storage'];
          u[obj.spec.storageClassName + '.storageclass.storage.k8s.io/persistentvolumeclaims'] = 1;
        }
        return u;
      default: return u;
    }
  }

  function quotaCounts(pod, now) {
    if (!pod.status) return true;
    if (pod.status.phase === 'Succeeded' || pod.status.phase === 'Failed') return false;
    if (pod.metadata.deletionTimestamp && Date.parse(pod.metadata.deletionTimestamp) < now) return false;
    return true;
  }

  Cluster.prototype.quotaUsed = function (quota) {
    var ns = quota.metadata.namespace;
    var hard = (quota.spec && quota.spec.hard) || {};
    var used = {};
    var self = this;
    Object.keys(hard).forEach(function (r) { used[r] = 0; });
    var byKind = {};
    Object.keys(hard).forEach(function (r) {
      var m = /^count\/(.+)$/.exec(r);
      if (m) byKind[m[1]] = true;
    });
    var kinds = ['pods', 'services', 'configmaps', 'secrets', 'persistentvolumeclaims', 'replicationcontrollers', 'resourcequotas'].concat(Object.keys(byKind));
    var seenKinds = {};
    kinds.forEach(function (key) {
      var def = self._def(key);
      if (!def || seenKinds[def.key]) return;
      seenKinds[def.key] = true;
      self._list(def, ns).forEach(function (o) {
        if (def.kind === 'Pod' && !quotaCounts(o, self.time)) return;
        var u = objectQuotaUsage(def, o);
        Object.keys(used).forEach(function (r) { if (u[r]) used[r] += u[r]; });
      });
    });
    return used;
  };

  function formatQuota(res, v) {
    if (/cpu$/.test(res)) return U.formatCpu(Math.round(v * 1000));
    if (/memory$|storage$/.test(res)) return U.canonicalQuantity(String(Math.round(v)));
    return String(v);
  }
  C.formatQuota = formatQuota;

  function quotaAdmission(req) {
    if (req.operation !== 'CREATE' && !(req.operation === 'UPDATE' && (req.kind === 'Service' || req.kind === 'PersistentVolumeClaim'))) return undefined;
    var cluster = req.cluster;
    var quotas = cluster._list('resourcequotas', req.namespace);
    if (!quotas.length) return undefined;
    var def = req.def;
    var usage = objectQuotaUsage(def, req.object);
    if (req.operation === 'UPDATE' && req.oldObject) {
      var oldU = objectQuotaUsage(def, req.oldObject);
      Object.keys(usage).forEach(function (k) { usage[k] = (usage[k] || 0) - (oldU[k] || 0); });
    }
    var names = (req.name ? C.resourceName(def) + ' "' + req.name + '"' : C.resourceName(def));
    for (var i = 0; i < quotas.length; i++) {
      var q = quotas[i];
      var hard = (q.spec && q.spec.hard) || {};
      if (def.kind === 'Pod' && req.operation === 'CREATE') {
        var missing = [];
        Object.keys(hard).sort().forEach(function (r) {
          if (COMPUTE.indexOf(r) < 0) return;
          var parts = r.indexOf('.') > 0 ? r.split('.') : ['requests', r];
          var kind = parts[0], res = parts[1];
          var lacking = (req.object.spec.containers || []).filter(function (c) { return containerRes(c, kind, res) === null; }).map(function (c) { return c.name; });
          if (lacking.length) missing.push(r + ' for: ' + lacking.join(','));
        });
        if (missing.length) {
          return { allowed: false, status: { code: 403, reason: 'Forbidden', message: names + ' is forbidden: failed quota: ' + q.metadata.name + ': must specify ' + missing.join('; ') } };
        }
      }
      var used = cluster.quotaUsed(q);
      var exceeded = Object.keys(hard).sort().filter(function (r) {
        return usage[r] > 0 && used[r] + usage[r] > U.parseQuantity(hard[r]) + 1e-9;
      });
      if (exceeded.length) {
        var part = function (fn) { return exceeded.map(function (r) { return r + '=' + fn(r); }).join(','); };
        return { allowed: false, status: { code: 403, reason: 'Forbidden', message: names + ' is forbidden: exceeded quota: ' + q.metadata.name +
          ', requested: ' + part(function (r) { return formatQuota(r, usage[r]); }) +
          ', used: ' + part(function (r) { return formatQuota(r, used[r]); }) +
          ', limited: ' + part(function (r) { return hard[r]; }) } };
      }
    }
    return undefined;
  }

  function limitRanger(req) {
    if (req.operation !== 'CREATE') return undefined;
    var cluster = req.cluster;
    var ranges = cluster._list('limitranges', req.namespace);
    if (!ranges.length) return undefined;
    var obj = req.object;
    if (req.kind === 'Pod') {
      var setMsgs = [];
      ranges.forEach(function (lr) {
        ((lr.spec && lr.spec.limits) || []).filter(function (l) { return l.type === 'Container'; }).forEach(function (l) {
          (obj.spec.containers || []).concat(obj.spec.initContainers || []).forEach(function (c) {
            c.resources = c.resources || {};
            var setReq = [], setLim = [];
            ['cpu', 'memory', 'ephemeral-storage'].forEach(function (r) {
              if (l.default && l.default[r] !== undefined && !(c.resources.limits && c.resources.limits[r] !== undefined)) {
                c.resources.limits = c.resources.limits || {};
                c.resources.limits[r] = l.default[r];
                setLim.push(r);
              }
              if (l.defaultRequest && l.defaultRequest[r] !== undefined && !(c.resources.requests && c.resources.requests[r] !== undefined)) {
                c.resources.requests = c.resources.requests || {};
                c.resources.requests[r] = c.resources.limits && c.resources.limits[r] !== undefined && setLim.indexOf(r) < 0 ? c.resources.limits[r] : l.defaultRequest[r];
                setReq.push(r);
              }
            });
            if (setReq.length) setMsgs.push(setReq.join(', ') + ' request for ' + (obj.spec.initContainers && obj.spec.initContainers.indexOf(c) >= 0 ? 'init container ' : 'container ') + c.name);
            if (setLim.length) setMsgs.push(setLim.join(', ') + ' limit for ' + (obj.spec.initContainers && obj.spec.initContainers.indexOf(c) >= 0 ? 'init container ' : 'container ') + c.name);
          });
        });
      });
      if (setMsgs.length) {
        obj.metadata.annotations = obj.metadata.annotations || {};
        obj.metadata.annotations['kubernetes.io/limit-ranger'] = 'LimitRanger plugin set: ' + setMsgs.join('; ');
      }
      return { object: obj };
    }
    return undefined;
  }

  function limitRangeValidate(req) {
    if (req.operation !== 'CREATE') return undefined;
    var ranges = req.cluster._list('limitranges', req.namespace);
    if (!ranges.length) return undefined;
    var obj = req.object;
    var name = C.resourceName(req.def) + ' "' + req.name + '"';
    var problems = [];
    ranges.forEach(function (lr) {
      ((lr.spec && lr.spec.limits) || []).forEach(function (l) {
        if (req.kind === 'Pod' && (l.type === 'Container' || l.type === 'Pod')) {
          var targets = l.type === 'Container' ? (obj.spec.containers || []) : [null];
          targets.forEach(function (c) {
            ['cpu', 'memory', 'ephemeral-storage'].forEach(function (r) {
              var reqV = c ? containerRes(c, 'requests', r) : podResource(obj, 'requests', r);
              var limV = c ? containerRes(c, 'limits', r) : podResource(obj, 'limits', r);
              var what = l.type === 'Container' ? 'Container' : 'Pod';
              if (l.max && l.max[r] !== undefined) {
                if (limV === null) problems.push('maximum ' + r + ' usage per ' + what + ' is ' + l.max[r] + '.  No limit is specified');
                else if (limV > U.parseQuantity(l.max[r])) problems.push('maximum ' + r + ' usage per ' + what + ' is ' + l.max[r] + ', but limit is ' + formatQuota(r, limV));
              }
              if (l.min && l.min[r] !== undefined) {
                if (reqV === null) problems.push('minimum ' + r + ' usage per ' + what + ' is ' + l.min[r] + '.  No request is specified');
                else if (reqV < U.parseQuantity(l.min[r])) problems.push('minimum ' + r + ' usage per ' + what + ' is ' + l.min[r] + ', but request is ' + formatQuota(r, reqV));
              }
              if (l.maxLimitRequestRatio && l.maxLimitRequestRatio[r] !== undefined && reqV && limV && limV / reqV > U.parseQuantity(l.maxLimitRequestRatio[r])) {
                problems.push(r + ' max limit to request ratio per ' + what + ' is ' + l.maxLimitRequestRatio[r] + ', but provided ratio is ' + (limV / reqV).toFixed(6));
              }
            });
          });
        }
        if (req.kind === 'PersistentVolumeClaim' && l.type === 'PersistentVolumeClaim') {
          var size = U.parseQuantity(obj.spec.resources.requests.storage);
          if (l.max && l.max.storage && size > U.parseQuantity(l.max.storage)) problems.push('maximum storage usage per PersistentVolumeClaim is ' + l.max.storage + ', but request is ' + obj.spec.resources.requests.storage);
          if (l.min && l.min.storage && size < U.parseQuantity(l.min.storage)) problems.push('minimum storage usage per PersistentVolumeClaim is ' + l.min.storage + ', but request is ' + obj.spec.resources.requests.storage);
        }
      });
    });
    if (!problems.length) return undefined;
    return { allowed: false, status: { code: 403, reason: 'Forbidden', message: name + ' is forbidden: [' + problems.join(', ') + ']' } };
  }

  var SA_MOUNT = '/var/run/secrets/kubernetes.io/serviceaccount';

  function serviceAccountAdmission(req) {
    if (req.kind !== 'Pod' || req.operation !== 'CREATE') return undefined;
    var pod = req.object;
    var spec = pod.spec;
    var cluster = req.cluster;
    if (!spec.serviceAccountName) spec.serviceAccountName = spec.serviceAccount || 'default';
    spec.serviceAccount = spec.serviceAccountName;
    var sa = cluster._get('serviceaccounts', req.namespace, spec.serviceAccountName);
    if (!sa) {
      return { allowed: false, status: { code: 403, reason: 'Forbidden', message: 'pods "' + req.name + '" is forbidden: error looking up service account ' + req.namespace + '/' + spec.serviceAccountName + ': serviceaccount "' + spec.serviceAccountName + '" not found' } };
    }
    var automount = spec.automountServiceAccountToken !== undefined ? spec.automountServiceAccountToken : sa.automountServiceAccountToken !== false;
    if (!automount) return { object: pod };
    var all = (spec.containers || []).concat(spec.initContainers || []);
    if (all.some(function (c) { return (c.volumeMounts || []).some(function (m) { return m.mountPath === SA_MOUNT; }); })) return { object: pod };
    var volName = 'kube-api-access-' + U.randomSuffix(cluster.rng, 5);
    spec.volumes = (spec.volumes || []).concat([{
      name: volName,
      projected: {
        defaultMode: 420,
        sources: [
          { serviceAccountToken: { expirationSeconds: 3607, path: 'token' } },
          { configMap: { name: 'kube-root-ca.crt', items: [{ key: 'ca.crt', path: 'ca.crt' }] } },
          { downwardAPI: { items: [{ fieldRef: { apiVersion: 'v1', fieldPath: 'metadata.namespace' }, path: 'namespace' }] } },
        ],
      },
    }]);
    all.forEach(function (c) {
      c.volumeMounts = (c.volumeMounts || []).concat([{ name: volName, readOnly: true, mountPath: SA_MOUNT }]);
    });
    return { object: pod };
  }

  var PRIORITY = { 'system-node-critical': 2000001000, 'system-cluster-critical': 2000000000 };

  function priorityAdmission(req) {
    if (req.kind !== 'Pod' || req.operation !== 'CREATE') return undefined;
    var spec = req.object.spec;
    if (spec.priorityClassName) {
      var pc = req.cluster._get('priorityclasses.scheduling.k8s.io', null, spec.priorityClassName);
      if (!pc && PRIORITY[spec.priorityClassName] === undefined) {
        return { allowed: false, status: { code: 403, reason: 'Forbidden', message: 'pods "' + req.name + '" is forbidden: no PriorityClass with name ' + spec.priorityClassName + ' was found' } };
      }
      spec.priority = pc ? pc.value : PRIORITY[spec.priorityClassName];
      if (spec.preemptionPolicy === undefined) spec.preemptionPolicy = (pc && pc.preemptionPolicy) || 'PreemptLowerPriority';
    } else {
      if (spec.priority === undefined) spec.priority = 0;
      if (spec.preemptionPolicy === undefined) spec.preemptionPolicy = 'PreemptLowerPriority';
    }
    return { object: req.object };
  }

  function tolerationSecondsAdmission(req) {
    if (req.kind !== 'Pod' || req.operation !== 'CREATE') return undefined;
    var spec = req.object.spec;
    var tol = spec.tolerations || [];
    ['node.kubernetes.io/not-ready', 'node.kubernetes.io/unreachable'].forEach(function (key) {
      var exists = tol.some(function (t) { return (t.key === key || (!t.key && t.operator === 'Exists')) && (!t.effect || t.effect === 'NoExecute'); });
      if (!exists) tol.push({ key: key, operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 });
    });
    spec.tolerations = tol;
    return { object: req.object };
  }

  function storageAdmission(req) {
    if (req.operation !== 'CREATE') return undefined;
    var obj = req.object;
    if (req.kind === 'PersistentVolumeClaim') {
      if (obj.spec.storageClassName === undefined) {
        var def = req.cluster._list('storageclasses.storage.k8s.io', null).filter(function (sc) {
          return sc.metadata.annotations && sc.metadata.annotations['storageclass.kubernetes.io/is-default-class'] === 'true';
        })[0];
        if (def) obj.spec.storageClassName = def.metadata.name;
      }
      obj.metadata.finalizers = (obj.metadata.finalizers || []).concat(obj.metadata.finalizers && obj.metadata.finalizers.indexOf('kubernetes.io/pvc-protection') >= 0 ? [] : ['kubernetes.io/pvc-protection']);
      return { object: obj };
    }
    if (req.kind === 'PersistentVolume') {
      obj.metadata.finalizers = (obj.metadata.finalizers || []).concat(obj.metadata.finalizers && obj.metadata.finalizers.indexOf('kubernetes.io/pv-protection') >= 0 ? [] : ['kubernetes.io/pv-protection']);
      return { object: obj };
    }
    return undefined;
  }

  C.installBuiltinAdmission = function (cluster) {
    cluster.addAdmission({ name: 'LimitRanger', phase: 'mutating', builtin: true, fn: limitRanger });
    cluster.addAdmission({ name: 'ServiceAccount', phase: 'mutating', builtin: true, fn: serviceAccountAdmission });
    cluster.addAdmission({ name: 'Priority', phase: 'mutating', builtin: true, fn: priorityAdmission });
    cluster.addAdmission({ name: 'DefaultTolerationSeconds', phase: 'mutating', builtin: true, fn: tolerationSecondsAdmission });
    cluster.addAdmission({ name: 'DefaultStorageClass', phase: 'mutating', builtin: true, fn: storageAdmission });
    cluster.addAdmission({ name: 'LimitRangerValidation', phase: 'validating', builtin: true, fn: limitRangeValidate });
    cluster.addAdmission({ name: 'ResourceQuota', phase: 'validating', builtin: true, fn: quotaAdmission });
  };

  /* ---- service IPs and node ports ---- */

  function ipToInt(ip) { return ip.split('.').reduce(function (a, b) { return a * 256 + parseInt(b, 10); }, 0); }
  function intToIp(n) { return [n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255].join('.'); }
  var SVC_BASE = ipToInt('10.96.0.0');
  var SVC_SIZE = 1 << 20;

  Cluster.prototype._allocateIP = function (wanted) {
    if (wanted) {
      var n = ipToInt(wanted);
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(wanted) || n < SVC_BASE || n >= SVC_BASE + SVC_SIZE) return { error: 'failed to allocate IP ' + wanted + ': the provided IP (' + wanted + ') is not in the valid range. The range of valid IPs is 10.96.0.0/12' };
      if (this.usedIPs[wanted]) return { error: 'failed to allocate IP ' + wanted + ': provided IP is already allocated' };
      this.usedIPs[wanted] = true;
      return { ip: wanted };
    }
    for (var tries = 0; tries < 1000; tries++) {
      var cand = intToIp(SVC_BASE + 16 + this.rng.int(SVC_SIZE - 32));
      if (!this.usedIPs[cand] && !/\.(0|255)$/.test(cand)) { this.usedIPs[cand] = true; return { ip: cand }; }
    }
    return { error: 'range is full' };
  };

  Cluster.prototype._allocateNodePort = function (wanted) {
    if (wanted) {
      if (this.usedNodePorts[wanted]) return { error: true };
      this.usedNodePorts[wanted] = true;
      return { port: wanted };
    }
    for (var tries = 0; tries < 5000; tries++) {
      var p = 30000 + this.rng.int(2768);
      if (!this.usedNodePorts[p]) { this.usedNodePorts[p] = true; return { port: p }; }
    }
    return { error: true };
  };

  function releaseService(cluster, svc) {
    var s = svc.spec || {};
    (s.clusterIPs || (s.clusterIP ? [s.clusterIP] : [])).forEach(function (ip) { if (ip !== 'None') delete cluster.usedIPs[ip]; });
    (s.ports || []).forEach(function (p) { if (p.nodePort) delete cluster.usedNodePorts[p.nodePort]; });
  }

  function prepareService(cluster, def, svc, old) {
    var s = svc.spec;
    var errs = [];
    if (s.type === 'ExternalName') {
      delete s.clusterIP; delete s.clusterIPs;
    } else if (s.clusterIP === 'None') {
      s.clusterIPs = ['None'];
    } else if (old && old.spec.clusterIP && old.spec.type !== 'ExternalName' && (!s.clusterIP || s.clusterIP === old.spec.clusterIP)) {
      s.clusterIP = old.spec.clusterIP;
      s.clusterIPs = old.spec.clusterIPs || [old.spec.clusterIP];
    } else {
      var a = cluster._allocateIP(s.clusterIP);
      if (a.error) errs.push({ reason: 'FieldValueInvalid', field: 'spec.clusterIPs', detailMessage: 'Invalid value: ' + C.goValue([s.clusterIP]) + ': ' + a.error, message: 'spec.clusterIPs: Invalid value: ' + C.goValue([s.clusterIP]) + ': ' + a.error });
      else { s.clusterIP = a.ip; s.clusterIPs = [a.ip]; }
    }
    var needsNodePort = s.type === 'NodePort' || (s.type === 'LoadBalancer' && s.allocateLoadBalancerNodePorts !== false);
    var oldPorts = old ? (old.spec.ports || []) : [];
    (s.ports || []).forEach(function (p, i) {
      if (!needsNodePort) { delete p.nodePort; return; }
      var prev = oldPorts.filter(function (op) { return op.port === p.port && op.protocol === p.protocol && op.nodePort; })[0];
      if (prev && (!p.nodePort || p.nodePort === prev.nodePort)) { p.nodePort = prev.nodePort; cluster.usedNodePorts[p.nodePort] = true; return; }
      var r = cluster._allocateNodePort(p.nodePort);
      if (r.error) errs.push(F.invalid('spec.ports[' + i + '].nodePort', p.nodePort, 'provided port is already allocated'));
      else p.nodePort = r.port;
    });
    if (old) {
      var keepPorts = {};
      (s.ports || []).forEach(function (p) { if (p.nodePort) keepPorts[p.nodePort] = true; });
      oldPorts.forEach(function (op) { if (op.nodePort && !keepPorts[op.nodePort]) delete cluster.usedNodePorts[op.nodePort]; });
      if (old.spec.clusterIP && old.spec.clusterIP !== 'None' && old.spec.clusterIP !== s.clusterIP) delete cluster.usedIPs[old.spec.clusterIP];
    }
    if (s.type === 'LoadBalancer' && !svc.status) svc.status = { loadBalancer: {} };
    if (!svc.status) svc.status = { loadBalancer: {} };
    if (errs.length) {
      if (!old) releaseService(cluster, svc);
      return C.invalid(def, svc.metadata.name, errs);
    }
    return null;
  }

  C.prepareCreate = function (cluster, def, obj) {
    if (!def.builtin) {
      if (def.subresources && def.subresources.status) obj.status = obj.status || undefined;
      return null;
    }
    switch (def.kind) {
      case 'Service': return prepareService(cluster, def, obj, null);
      case 'Pod':
        obj.status = { phase: 'Pending', qosClass: C.qosClass(obj) };
        return null;
      case 'Job':
        var s = obj.spec;
        var uid = obj.metadata.uid;
        if (!s.manualSelector) {
          s.selector = { matchLabels: { 'batch.kubernetes.io/controller-uid': uid } };
          s.template.metadata = s.template.metadata || {};
          s.template.metadata.labels = Object.assign({}, s.template.metadata.labels || {}, {
            'batch.kubernetes.io/controller-uid': uid, 'batch.kubernetes.io/job-name': obj.metadata.name, 'controller-uid': uid, 'job-name': obj.metadata.name,
          });
        }
        if (!obj.metadata.labels || !Object.keys(obj.metadata.labels).length) obj.metadata.labels = Object.assign({}, s.template.metadata.labels);
        obj.status = {};
        return null;
      case 'PersistentVolumeClaim': obj.status = { phase: 'Pending' }; return null;
      case 'PersistentVolume': obj.status = { phase: 'Pending' }; return null;
      case 'Namespace': obj.status = { phase: 'Active' }; return null;
      case 'Deployment': case 'ReplicaSet': case 'StatefulSet': case 'DaemonSet': case 'CronJob': obj.status = {}; return null;
      case 'HorizontalPodAutoscaler': obj.status = { currentReplicas: 0, desiredReplicas: 0 }; return null;
      case 'ResourceQuota': obj.status = { hard: U.clone(obj.spec.hard || {}), used: {} }; return null;
      case 'PodDisruptionBudget': obj.status = { currentHealthy: 0, desiredHealthy: 0, disruptionsAllowed: 0, expectedPods: 0 }; return null;
      case 'CustomResourceDefinition': return C.prepareCRD ? C.prepareCRD(cluster, def, obj) : null;
      case 'Ingress': obj.status = { loadBalancer: {} }; return null;
      default: return null;
    }
  };

  C.releaseCreate = function (cluster, def, obj) {
    if (def.kind === 'Service') releaseService(cluster, obj);
  };

  C.prepareUpdate = function (cluster, def, obj, old) {
    if (def.kind === 'Service') return prepareService(cluster, def, obj, old);
    if (def.kind === 'Pod') obj.status = old.status;
    return null;
  };

  C.afterCreate = function (cluster, def, obj) {
    if (def.kind === 'Namespace') C.seedNamespace(cluster, obj);
    if (def.kind === 'CustomResourceDefinition' && C.registerCRD) C.registerCRD(cluster, obj);
  };

  C.onRemoved = function (cluster, def, obj) {
    if (def.kind === 'Service') releaseService(cluster, obj);
    if (def.kind === 'CustomResourceDefinition' && C.unregisterCRD) C.unregisterCRD(cluster, obj);
    if (def.kind === 'Pod' && C.podRemoved) C.podRemoved(cluster, obj);
    if (def.kind === 'PersistentVolume') delete cluster.runtime.volumes['pv:' + obj.metadata.name];
  };

  /* ---- namespaces ---- */

  C.ROOT_CA = '-----BEGIN CERTIFICATE-----\nMIIDBjCCAe6gAwIBAgIBATANBgkqhkiG9w0BAQsFADAVMRMwEQYDVQQDEwptaW5p\na3ViZUNBMB4XDTI2MTEyMjA5MjQwMFoXDTM2MTEyMDA5MjQwMFowFTETMBEGA1UE\nAxMKbWluaWt1YmVDQTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALc2\nKUBELABmK8sv4fq3mE2PX0FZPUJ9bS1rOh3Yi8m0EAsR0P7Q5ZQ1bqgNn4Z7vBfQ\n-----END CERTIFICATE-----\n';

  C.seedNamespace = function (cluster, ns, ageMs) {
    var name = ns.metadata.name;
    var at = U.isoTime(cluster.time - (ageMs || 0));
    if (!cluster._get('serviceaccounts', name, 'default')) {
      C.seed(cluster, { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'default', namespace: name } }, ageMs);
    }
    if (!cluster._get('configmaps', name, 'kube-root-ca.crt')) {
      C.seed(cluster, { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'kube-root-ca.crt', namespace: name, annotations: { 'kubernetes.io/description': 'Contains a CA bundle that can be used to verify the kube-apiserver when using internal endpoints such as the internal service IP or kubernetes.default.svc. No other usage is guaranteed across distributions of Kubernetes clusters.' } }, data: { 'ca.crt': C.ROOT_CA } }, ageMs);
    }
    void at;
  };

  // Inserts an object directly (boot state and controllers), with defaults but without admission.
  C.seed = function (cluster, obj, ageMs) {
    var def = cluster._defFor(obj);
    obj.metadata = obj.metadata || {};
    if (def.namespaced && !obj.metadata.namespace) obj.metadata.namespace = 'default';
    obj.metadata.uid = obj.metadata.uid || U.uid(cluster.rng);
    obj.metadata.creationTimestamp = obj.metadata.creationTimestamp || U.isoTime(cluster.time - Math.max(0, ageMs || 0));
    if ({ Pod: 1, Deployment: 1, ReplicaSet: 1, StatefulSet: 1, DaemonSet: 1, Job: 1, CronJob: 1 }[def.kind] && obj.metadata.generation === undefined) obj.metadata.generation = 1;
    C.defaults(def, obj);
    if (def.kind === 'Service') prepareService(cluster, def, obj, null);
    if (def.kind === 'Namespace' && !obj.status) obj.status = { phase: 'Active' };
    cluster._insert(def, obj);
    return obj;
  };
})();

/* ---------- 5. boot state, CRDs, built-in addons ---------- */
(function () {
  'use strict';

  var KS = globalThis.KubeSim;
  var U = KS.util;
  var C = KS._c;
  var F = C.F;
  var V = KS.versions;

  function nodeName(i) { return i === 0 ? 'minikube' : 'minikube-m' + String(i + 1).padStart(2, '0'); }
  C.nodeName = nodeName;

  function nodeSpecs(cluster) {
    var o = cluster.options;
    var list = typeof o.nodes === 'number' ? Array.apply(null, Array(Math.max(1, o.nodes))).map(function () { return {}; }) : o.nodes;
    return list.map(function (n, i) {
      return {
        name: n.name || nodeName(i), ip: '192.168.49.' + (i + 2), index: i, labels: n.labels || {}, taints: n.taints || [],
        cpu: String(n.cpu || o.cpus || 4), memory: n.memory || o.memory || '3900Mi', primary: i === 0,
      };
    });
  }

  function makeNode(cluster, n, ageMs) {
    var memKi = Math.round(U.parseQuantity(n.memory) / 1024) + 'Ki';
    var cap = { cpu: n.cpu, 'ephemeral-storage': '61202244Ki', 'hugepages-1Gi': '0', 'hugepages-2Mi': '0', memory: memKi, pods: '110' };
    var t = U.isoTime(cluster.time - ageMs);
    var updated = new Date(cluster.time - ageMs);
    var stamp = updated.getUTCFullYear() + '_' + String(updated.getUTCMonth() + 1).padStart(2, '0') + '_' + String(updated.getUTCDate()).padStart(2, '0') + 'T' +
      String(updated.getUTCHours()).padStart(2, '0') + '_' + String(updated.getUTCMinutes()).padStart(2, '0') + '_' + String(updated.getUTCSeconds()).padStart(2, '0') + '_0700';
    var labels = {
      'beta.kubernetes.io/arch': 'amd64', 'beta.kubernetes.io/os': 'linux', 'kubernetes.io/arch': 'amd64', 'kubernetes.io/hostname': n.name, 'kubernetes.io/os': 'linux',
      'minikube.k8s.io/commit': U.hexDigest('minikube-commit', 40), 'minikube.k8s.io/name': 'minikube', 'minikube.k8s.io/primary': String(n.primary),
      'minikube.k8s.io/updated_at': stamp, 'minikube.k8s.io/version': V.minikube,
    };
    if (n.primary) { labels['node-role.kubernetes.io/control-plane'] = ''; labels['node.kubernetes.io/exclude-from-external-load-balancers'] = ''; }
    Object.assign(labels, n.labels);
    function cond(type, status, reason, message) {
      return { lastHeartbeatTime: U.isoTime(cluster.time - Math.min(30000, Math.max(0, ageMs))), lastTransitionTime: t, message: message, reason: reason, status: status, type: type };
    }
    var node = {
      apiVersion: 'v1', kind: 'Node',
      metadata: {
        name: n.name, labels: labels,
        annotations: { 'kubeadm.alpha.kubernetes.io/cri-socket': C.runtimeInfo(cluster).socket, 'node.alpha.kubernetes.io/ttl': '0', 'volumes.kubernetes.io/controller-managed-attach-detach': 'true' },
      },
      spec: { podCIDR: '10.244.' + n.index + '.0/24', podCIDRs: ['10.244.' + n.index + '.0/24'] },
      status: {
        addresses: [{ address: n.ip, type: 'InternalIP' }, { address: n.name, type: 'Hostname' }],
        allocatable: U.clone(cap), capacity: cap,
        conditions: [
          cond('MemoryPressure', 'False', 'KubeletHasSufficientMemory', 'kubelet has sufficient memory available'),
          cond('DiskPressure', 'False', 'KubeletHasNoDiskPressure', 'kubelet has no disk pressure'),
          cond('PIDPressure', 'False', 'KubeletHasSufficientPID', 'kubelet has sufficient PID available'),
          cond('Ready', 'True', 'KubeletReady', 'kubelet is posting ready status'),
        ],
        daemonEndpoints: { kubeletEndpoint: { Port: 10250 } },
        nodeInfo: {
          architecture: 'amd64', bootID: U.uid(cluster.rng), containerRuntimeVersion: C.runtimeInfo(cluster).version, kernelVersion: '6.10.14-linuxkit',
          kubeProxyVersion: '', kubeletVersion: V.kubernetes, machineID: U.hexDigest('machine' + n.name, 32), operatingSystem: 'linux',
          osImage: 'Debian GNU/Linux 12 (bookworm)', systemUUID: U.uid(cluster.rng),
        },
      },
    };
    if (n.taints.length) node.spec.taints = U.clone(n.taints);
    return C.seed(cluster, node, ageMs);
  }

  var COREFILE = '.:53 {\n    log\n    errors\n    health {\n       lameduck 5s\n    }\n    ready\n    kubernetes cluster.local in-addr.arpa ip6.arpa {\n       pods insecure\n       fallthrough in-addr.arpa ip6.arpa\n       ttl 30\n    }\n    prometheus :9153\n    hosts {\n       192.168.49.1 host.minikube.internal\n       fallthrough\n    }\n    forward . /etc/resolv.conf {\n       max_concurrent 1000\n    }\n    cache 30 {\n       disable success cluster.local\n       disable denial cluster.local\n    }\n    loop\n    reload\n    loadbalance\n}\n';

  function staticPod(cluster, name, component, image, command, extra, node, ageMs) {
    var hash = U.hexDigest('static' + name, 32);
    var pod = {
      apiVersion: 'v1', kind: 'Pod',
      metadata: {
        name: name + '-' + node.name, namespace: 'kube-system',
        labels: { component: component, tier: 'control-plane' },
        annotations: Object.assign({ 'kubernetes.io/config.hash': hash, 'kubernetes.io/config.mirror': hash, 'kubernetes.io/config.seen': U.isoTimeNano(cluster.time - ageMs), 'kubernetes.io/config.source': 'file' }, extra.annotations || {}),
        ownerReferences: [{ apiVersion: 'v1', controller: true, kind: 'Node', name: node.name, uid: node.uid }],
      },
      spec: {
        containers: [{
          name: name, image: image, imagePullPolicy: 'IfNotPresent', command: command,
          resources: { requests: { cpu: extra.cpu || '100m' } },
          livenessProbe: extra.probe ? { failureThreshold: 8, httpGet: { host: extra.probeHost || '127.0.0.1', path: extra.probe.path, port: extra.probe.port, scheme: 'HTTPS' }, initialDelaySeconds: 10, periodSeconds: 10, timeoutSeconds: 15 } : undefined,
          volumeMounts: (extra.mounts || []).map(function (m) { return { mountPath: m[1], name: m[0], readOnly: !!m[2] }; }),
        }],
        hostNetwork: true, nodeName: node.name, priority: 2000001000, priorityClassName: 'system-node-critical',
        securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
        tolerations: [{ effect: 'NoExecute', operator: 'Exists' }],
        volumes: (extra.mounts || []).map(function (m) { return { hostPath: { path: m[1], type: m[3] || 'DirectoryOrCreate' }, name: m[0] }; }),
      },
    };
    if (extra.requestsMemory) pod.spec.containers[0].resources.requests.memory = extra.requestsMemory;
    return pod;
  }

  function apiserverCommand() {
    return ['kube-apiserver', '--advertise-address=192.168.49.2', '--allow-privileged=true', '--authorization-mode=Node,RBAC',
      '--client-ca-file=/var/lib/minikube/certs/ca.crt', '--enable-admission-plugins=NamespaceLifecycle,LimitRanger,ServiceAccount,DefaultStorageClass,DefaultTolerationSeconds,NodeRestriction,MutatingAdmissionWebhook,ValidatingAdmissionWebhook,ResourceQuota',
      '--enable-bootstrap-token-auth=true', '--etcd-cafile=/var/lib/minikube/certs/etcd/ca.crt', '--etcd-certfile=/var/lib/minikube/certs/apiserver-etcd-client.crt',
      '--etcd-keyfile=/var/lib/minikube/certs/apiserver-etcd-client.key', '--etcd-servers=https://127.0.0.1:2379', '--kubelet-client-certificate=/var/lib/minikube/certs/apiserver-kubelet-client.crt',
      '--kubelet-client-key=/var/lib/minikube/certs/apiserver-kubelet-client.key', '--kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname',
      '--proxy-client-cert-file=/var/lib/minikube/certs/front-proxy-client.crt', '--proxy-client-key-file=/var/lib/minikube/certs/front-proxy-client.key',
      '--requestheader-allowed-names=front-proxy-client', '--requestheader-client-ca-file=/var/lib/minikube/certs/front-proxy-ca.crt',
      '--requestheader-extra-headers-prefix=X-Remote-Extra-', '--requestheader-group-headers=X-Remote-Group', '--requestheader-username-headers=X-Remote-User',
      '--secure-port=8443', '--service-account-issuer=https://kubernetes.default.svc.cluster.local', '--service-account-key-file=/var/lib/minikube/certs/sa.pub',
      '--service-account-signing-key-file=/var/lib/minikube/certs/sa.key', '--service-cluster-ip-range=10.96.0.0/12',
      '--tls-cert-file=/var/lib/minikube/certs/apiserver.crt', '--tls-private-key-file=/var/lib/minikube/certs/apiserver.key'];
  }

  C.boot = function (cluster) {
    var age = cluster.options.bootAgeMs;
    var nodes = nodeSpecs(cluster).map(function (n) {
      var obj = makeNode(cluster, n, age);
      cluster.runtime.nodes[n.name] = { name: n.name, ip: n.ip, images: {}, fs: new C.MemFS(cluster.time - age), podCIDR: '10.244.' + n.index + '.', nextIP: 2 };
      return { name: n.name, uid: obj.metadata.uid, ip: n.ip, spec: n };
    });
    var primary = nodes[0];
    ['default', 'kube-node-lease', 'kube-public', 'kube-system'].forEach(function (name) {
      var ns = C.seed(cluster, { apiVersion: 'v1', kind: 'Namespace', metadata: { name: name } }, age);
      C.seedNamespace(cluster, ns, age);
    });
    var roles = C.DEFAULT_CLUSTER_ROLES;
    Object.keys(roles).forEach(function (name) {
      var labels = { 'kubernetes.io/bootstrapping': 'rbac-defaults' };
      if (/^(admin|edit|view)$/.test(name)) labels['rbac.authorization.k8s.io/aggregate-to-' + (name === 'view' ? 'edit' : name === 'edit' ? 'admin' : 'admin')] = 'true';
      C.seed(cluster, { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: name, labels: labels, annotations: { 'rbac.authorization.kubernetes.io/autoupdate': 'true' } }, rules: U.clone(roles[name]) }, age);
    });
    C.SYSTEM_CLUSTER_ROLES.forEach(function (name) {
      C.seed(cluster, { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: name, labels: { 'kubernetes.io/bootstrapping': 'rbac-defaults' }, annotations: { 'rbac.authorization.kubernetes.io/autoupdate': 'true' } }, rules: [] }, age);
    });
    function crb(name, role, subjects) {
      C.seed(cluster, { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: name, labels: { 'kubernetes.io/bootstrapping': 'rbac-defaults' }, annotations: { 'rbac.authorization.kubernetes.io/autoupdate': 'true' } }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: role }, subjects: subjects }, age);
    }
    var G = function (n) { return { apiGroup: 'rbac.authorization.k8s.io', kind: 'Group', name: n }; };
    var SA = function (ns, n) { return { kind: 'ServiceAccount', name: n, namespace: ns }; };
    crb('cluster-admin', 'cluster-admin', [G('system:masters')]);
    crb('system:basic-user', 'system:basic-user', [G('system:authenticated')]);
    crb('system:discovery', 'system:discovery', [G('system:authenticated')]);
    crb('system:public-info-viewer', 'system:public-info-viewer', [G('system:authenticated'), G('system:unauthenticated')]);
    crb('system:coredns', 'system:coredns', [SA('kube-system', 'coredns')]);
    crb('system:kube-controller-manager', 'system:kube-controller-manager', [{ apiGroup: 'rbac.authorization.k8s.io', kind: 'User', name: 'system:kube-controller-manager' }]);
    crb('system:kube-scheduler', 'system:kube-scheduler', [{ apiGroup: 'rbac.authorization.k8s.io', kind: 'User', name: 'system:kube-scheduler' }]);
    crb('system:node-proxier', 'system:node-proxier', [SA('kube-system', 'kube-proxy')]);
    crb('kubeadm:cluster-admins', 'cluster-admin', [G('kubeadm:cluster-admins')]);
    crb('kubeadm:get-nodes', 'kubeadm:get-nodes', [G('system:bootstrappers:kubeadm:default-node-token')]);
    crb('minikube-rbac', 'cluster-admin', [SA('kube-system', 'default')]);
    crb('storage-provisioner', 'system:persistent-volume-provisioner', [SA('kube-system', 'storage-provisioner')]);
    C.seed(cluster, { apiVersion: 'scheduling.k8s.io/v1', kind: 'PriorityClass', metadata: { name: 'system-cluster-critical' }, value: 2000000000, globalDefault: false, description: 'Used for system critical pods that must run in the cluster, but can be moved to another node if necessary.', preemptionPolicy: 'PreemptLowerPriority' }, age);
    C.seed(cluster, { apiVersion: 'scheduling.k8s.io/v1', kind: 'PriorityClass', metadata: { name: 'system-node-critical' }, value: 2000001000, globalDefault: false, description: 'Used for system critical pods that must not be moved from their current node.', preemptionPolicy: 'PreemptLowerPriority' }, age);
    var scLast = '{"apiVersion":"storage.k8s.io/v1","kind":"StorageClass","metadata":{"annotations":{"storageclass.kubernetes.io/is-default-class":"true"},"labels":{"addonmanager.kubernetes.io/mode":"EnsureExists"},"name":"standard"},"provisioner":"k8s.io/minikube-hostpath"}\n';
    C.seed(cluster, { apiVersion: 'storage.k8s.io/v1', kind: 'StorageClass', metadata: { name: 'standard', labels: { 'addonmanager.kubernetes.io/mode': 'EnsureExists' }, annotations: { 'kubectl.kubernetes.io/last-applied-configuration': scLast, 'storageclass.kubernetes.io/is-default-class': 'true' } }, provisioner: 'k8s.io/minikube-hostpath', reclaimPolicy: 'Delete', volumeBindingMode: 'Immediate' }, age);
    ['attachdetach-controller', 'bootstrap-signer', 'certificate-controller', 'clusterrole-aggregation-controller', 'coredns', 'cronjob-controller', 'daemon-set-controller',
      'deployment-controller', 'disruption-controller', 'endpoint-controller', 'endpointslice-controller', 'endpointslicemirroring-controller', 'ephemeral-volume-controller',
      'expand-controller', 'generic-garbage-collector', 'horizontal-pod-autoscaler', 'job-controller', 'kube-proxy', 'legacy-service-account-token-cleaner', 'namespace-controller',
      'node-controller', 'persistent-volume-binder', 'pod-garbage-collector', 'pv-protection-controller', 'pvc-protection-controller', 'replicaset-controller',
      'replication-controller', 'resourcequota-controller', 'root-ca-cert-publisher', 'service-account-controller', 'service-cidrs-controller', 'statefulset-controller',
      'storage-provisioner', 'token-cleaner', 'ttl-after-finished-controller', 'ttl-controller', 'validatingadmissionpolicy-status-controller', 'volumeattributesclass-protection-controller'].forEach(function (n) {
      if (!cluster._get('serviceaccounts', 'kube-system', n)) C.seed(cluster, { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: n, namespace: 'kube-system' } }, age);
    });
    C.seed(cluster, { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'coredns', namespace: 'kube-system' }, data: { Corefile: COREFILE } }, age);
    C.seed(cluster, { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'extension-apiserver-authentication', namespace: 'kube-system' }, data: { 'client-ca-file': C.ROOT_CA, 'requestheader-allowed-names': '["front-proxy-client"]', 'requestheader-client-ca-file': C.ROOT_CA, 'requestheader-extra-headers-prefix': '["X-Remote-Extra-"]', 'requestheader-group-headers': '["X-Remote-Group"]', 'requestheader-username-headers': '["X-Remote-User"]' } }, age);
    C.seed(cluster, { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'kube-apiserver-legacy-service-account-token-tracking', namespace: 'kube-system' }, data: { since: U.isoTime(cluster.time - age).slice(0, 10) } }, age);
    C.seed(cluster, { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'kube-proxy', namespace: 'kube-system', labels: { app: 'kube-proxy' } }, data: { 'config.conf': 'apiVersion: kubeproxy.config.k8s.io/v1alpha1\nbindAddress: 0.0.0.0\nclusterCIDR: 10.244.0.0/16\nkind: KubeProxyConfiguration\nmode: ""\n', 'kubeconfig.conf': 'apiVersion: v1\nkind: Config\nclusters:\n- cluster:\n    certificate-authority: /var/lib/kube-proxy/ca.crt\n    server: https://control-plane.minikube.internal:8443\n  name: default\n' } }, age);
    C.seed(cluster, { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'kubeadm-config', namespace: 'kube-system' }, data: { ClusterConfiguration: 'apiServer:\n  certSANs:\n  - 127.0.0.1\n  - localhost\n  - 192.168.49.2\napiVersion: kubeadm.k8s.io/v1beta4\nclusterName: mk\ncontrolPlaneEndpoint: control-plane.minikube.internal:8443\nkind: ClusterConfiguration\nkubernetesVersion: ' + V.kubernetes + '\nnetworking:\n  dnsDomain: cluster.local\n  podSubnet: 10.244.0.0/16\n  serviceSubnet: 10.96.0.0/12\n' } }, age);
    C.seed(cluster, { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'kubelet-config', namespace: 'kube-system' }, data: { kubelet: 'apiVersion: kubelet.config.k8s.io/v1beta1\nauthentication:\n  anonymous:\n    enabled: false\ncgroupDriver: systemd\nclusterDNS:\n- 10.96.0.10\nclusterDomain: cluster.local\nkind: KubeletConfiguration\n' } }, age);
    C.seed(cluster, { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'cluster-info', namespace: 'kube-public' }, data: { kubeconfig: 'apiVersion: v1\nclusters:\n- cluster:\n    certificate-authority-data: ' + U.b64encode(C.ROOT_CA) + '\n    server: https://control-plane.minikube.internal:8443\n  name: ""\ncontexts: null\ncurrent-context: ""\nkind: Config\npreferences: {}\nusers: null\n' } }, age);
    var kubeSvc = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'kubernetes', namespace: 'default', labels: { component: 'apiserver', provider: 'kubernetes' } }, spec: { clusterIP: '10.96.0.1', ports: [{ name: 'https', port: 443, protocol: 'TCP', targetPort: 8443 }], sessionAffinity: 'None', type: 'ClusterIP' } };
    C.seed(cluster, kubeSvc, age);
    C.seed(cluster, { apiVersion: 'v1', kind: 'Service', metadata: { name: 'kube-dns', namespace: 'kube-system', labels: { 'k8s-app': 'kube-dns', 'kubernetes.io/cluster-service': 'true', 'kubernetes.io/name': 'CoreDNS' }, annotations: { 'prometheus.io/port': '9153', 'prometheus.io/scrape': 'true' } }, spec: { clusterIP: '10.96.0.10', ports: [{ name: 'dns', port: 53, protocol: 'UDP', targetPort: 53 }, { name: 'dns-tcp', port: 53, protocol: 'TCP', targetPort: 53 }, { name: 'metrics', port: 9153, protocol: 'TCP', targetPort: 9153 }], selector: { 'k8s-app': 'kube-dns' } } }, age);
    nodes.forEach(function (n) {
      C.seed(cluster, { apiVersion: 'coordination.k8s.io/v1', kind: 'Lease', metadata: { name: n.name, namespace: 'kube-node-lease', ownerReferences: [{ apiVersion: 'v1', kind: 'Node', name: n.name, uid: n.uid }] }, spec: { holderIdentity: n.name, leaseDurationSeconds: 40, renewTime: U.isoTimeNano(cluster.time - 5000) } }, age);
    });
    ['', 'admissionregistration.k8s.io', 'apiextensions.k8s.io', 'apiregistration.k8s.io', 'apps', 'authentication.k8s.io', 'authorization.k8s.io', 'autoscaling', 'batch',
      'certificates.k8s.io', 'coordination.k8s.io', 'discovery.k8s.io', 'events.k8s.io', 'flowcontrol.apiserver.k8s.io', 'networking.k8s.io', 'node.k8s.io', 'policy',
      'rbac.authorization.k8s.io', 'resource.k8s.io', 'scheduling.k8s.io', 'storage.k8s.io'].forEach(function (g) {
      var versions = g === 'autoscaling' ? ['v1', 'v2'] : ['v1'];
      versions.forEach(function (v) {
        C.seed(cluster, { apiVersion: 'apiregistration.k8s.io/v1', kind: 'APIService', metadata: { name: v + '.' + g, labels: { 'kube-aggregator.kubernetes.io/automanaged': 'onstart' } }, spec: { group: g, groupPriorityMinimum: 1000, version: v, versionPriority: 15 }, status: { conditions: [{ lastTransitionTime: U.isoTime(cluster.time - age), message: 'Local APIServices are always available', reason: 'Local', status: 'True', type: 'Available' }] } }, age);
      });
    });
    bootWorkloads(cluster, nodes, primary, age);
    if (cluster.options.cni === 'calico') C.bootAddon(cluster, 'calico', age - 15000);
    if (C.endpointsController) {
      var saved = cluster.time;
      cluster.time = saved - Math.max(0, age - 20000);
      C.endpointsController(cluster);
      cluster.time = saved;
    }
  };

  function bootWorkloads(cluster, nodes, primary, age) {
    var pAge = age - 15000;
    var dnsTemplate = {
      metadata: { labels: { 'k8s-app': 'kube-dns' } },
      spec: {
        affinity: { podAntiAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ podAffinityTerm: { labelSelector: { matchExpressions: [{ key: 'k8s-app', operator: 'In', values: ['kube-dns'] }] }, topologyKey: 'kubernetes.io/hostname' }, weight: 100 }] } },
        containers: [{
          args: ['-conf', '/etc/coredns/Corefile'], image: 'registry.k8s.io/coredns/coredns:' + V.coredns, imagePullPolicy: 'IfNotPresent', name: 'coredns',
          livenessProbe: { failureThreshold: 5, httpGet: { path: '/health', port: 8080, scheme: 'HTTP' }, initialDelaySeconds: 60, periodSeconds: 10, successThreshold: 1, timeoutSeconds: 5 },
          ports: [{ containerPort: 53, name: 'dns', protocol: 'UDP' }, { containerPort: 53, name: 'dns-tcp', protocol: 'TCP' }, { containerPort: 9153, name: 'metrics', protocol: 'TCP' }, { containerPort: 8080, name: 'liveness-probe', protocol: 'TCP' }, { containerPort: 8181, name: 'readiness-probe', protocol: 'TCP' }],
          readinessProbe: { failureThreshold: 3, httpGet: { path: '/ready', port: 8181, scheme: 'HTTP' }, periodSeconds: 10, successThreshold: 1, timeoutSeconds: 1 },
          resources: { limits: { memory: '170Mi' }, requests: { cpu: '100m', memory: '70Mi' } },
          securityContext: { allowPrivilegeEscalation: false, capabilities: { add: ['NET_BIND_SERVICE'], drop: ['ALL'] }, readOnlyRootFilesystem: true },
          volumeMounts: [{ mountPath: '/etc/coredns', name: 'config-volume', readOnly: true }],
        }],
        dnsPolicy: 'Default', nodeSelector: { 'kubernetes.io/os': 'linux' }, priorityClassName: 'system-cluster-critical', serviceAccountName: 'coredns',
        tolerations: [{ key: 'CriticalAddonsOnly', operator: 'Exists' }, { effect: 'NoSchedule', key: 'node-role.kubernetes.io/control-plane' }],
        volumes: [{ configMap: { defaultMode: 420, items: [{ key: 'Corefile', path: 'Corefile' }], name: 'coredns' }, name: 'config-volume' }],
      },
    };
    if (C.bootDeployment) C.bootDeployment(cluster, { name: 'coredns', namespace: 'kube-system', labels: { 'k8s-app': 'kube-dns' }, replicas: 1, template: dnsTemplate, maxUnavailable: 1, maxSurge: '25%' }, pAge);
    var proxyTemplate = {
      metadata: { labels: { 'k8s-app': 'kube-proxy' } },
      spec: {
        containers: [{
          command: ['/usr/local/bin/kube-proxy', '--config=/var/lib/kube-proxy/config.conf', '--hostname-override=$(NODE_NAME)'],
          env: [{ name: 'NODE_NAME', valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'spec.nodeName' } } }],
          image: 'registry.k8s.io/kube-proxy:' + V.kubernetes, imagePullPolicy: 'IfNotPresent', name: 'kube-proxy', securityContext: { privileged: true },
          volumeMounts: [{ mountPath: '/var/lib/kube-proxy', name: 'kube-proxy' }, { mountPath: '/run/xtables.lock', name: 'xtables-lock' }, { mountPath: '/lib/modules', name: 'lib-modules', readOnly: true }],
        }],
        hostNetwork: true, nodeSelector: { 'kubernetes.io/os': 'linux' }, priorityClassName: 'system-node-critical', serviceAccountName: 'kube-proxy',
        tolerations: [{ operator: 'Exists' }],
        volumes: [{ configMap: { defaultMode: 420, name: 'kube-proxy' }, name: 'kube-proxy' }, { hostPath: { path: '/run/xtables.lock', type: 'FileOrCreate' }, name: 'xtables-lock' }, { hostPath: { path: '/lib/modules', type: '' }, name: 'lib-modules' }],
      },
    };
    if (C.bootDaemonSet) C.bootDaemonSet(cluster, { name: 'kube-proxy', namespace: 'kube-system', labels: { 'k8s-app': 'kube-proxy' }, template: proxyTemplate }, pAge);
    if (cluster.options.cni === 'kindnet') {
      // minikube's kindnet manifest (pkg/minikube/cni/kindnet.go): ServiceAccount, ClusterRole/Binding and the kindnet DaemonSet.
      var kl = { tier: 'node', app: 'kindnet', 'k8s-app': 'kindnet' };
      C.seed(cluster, { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'kindnet', namespace: 'kube-system' } }, pAge);
      C.seed(cluster, { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'kindnet' }, rules: [
        { apiGroups: ['policy'], resources: ['podsecuritypolicies'], verbs: ['use'], resourceNames: ['kindnet'] },
        { apiGroups: [''], resources: ['nodes', 'namespaces', 'pods'], verbs: ['list', 'watch', 'patch'] },
        { apiGroups: [''], resources: ['configmaps'], verbs: ['get'] },
        { apiGroups: ['networking.k8s.io'], resources: ['networkpolicies'], verbs: ['get', 'list', 'watch'] }] }, pAge);
      C.seed(cluster, { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: 'kindnet' }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'kindnet' },
        subjects: [{ kind: 'ServiceAccount', name: 'kindnet', namespace: 'kube-system' }] }, pAge);
      var kindnetTemplate = {
        metadata: { labels: U.clone(kl) },
        spec: {
          containers: [{
            env: [{ name: 'HOST_IP', valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'status.hostIP' } } }, { name: 'POD_IP', valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'status.podIP' } } }, { name: 'POD_SUBNET', value: '10.244.0.0/16' }],
            image: 'docker.io/kindest/kindnetd:v20260820-69b56db7', imagePullPolicy: 'IfNotPresent', name: 'kindnet-cni',
            resources: { limits: { cpu: '100m', memory: '50Mi' }, requests: { cpu: '100m', memory: '50Mi' } },
            securityContext: { capabilities: { add: ['NET_RAW', 'NET_ADMIN'] }, privileged: false },
            volumeMounts: [{ mountPath: '/etc/cni/net.d', name: 'cni-cfg' }, { mountPath: '/run/xtables.lock', name: 'xtables-lock' }, { mountPath: '/lib/modules', name: 'lib-modules', readOnly: true }],
          }],
          hostNetwork: true, serviceAccountName: 'kindnet', tolerations: [{ effect: 'NoSchedule', operator: 'Exists' }],
          volumes: [{ hostPath: { path: '/etc/cni/net.d', type: 'DirectoryOrCreate' }, name: 'cni-cfg' }, { hostPath: { path: '/run/xtables.lock', type: 'FileOrCreate' }, name: 'xtables-lock' }, { hostPath: { path: '/lib/modules', type: '' }, name: 'lib-modules' }],
        },
      };
      if (C.bootDaemonSet) C.bootDaemonSet(cluster, { name: 'kindnet', namespace: 'kube-system', labels: U.clone(kl), template: kindnetTemplate }, pAge);
    }
    var node = { name: primary.name, uid: primary.uid };
    var statics = [
      staticPod(cluster, 'etcd', 'etcd', 'registry.k8s.io/etcd:' + V.etcd, ['etcd', '--advertise-client-urls=https://192.168.49.2:2379', '--cert-file=/var/lib/minikube/certs/etcd/server.crt', '--client-cert-auth=true', '--data-dir=/var/lib/minikube/etcd', '--listen-client-urls=https://127.0.0.1:2379,https://192.168.49.2:2379', '--listen-metrics-urls=http://127.0.0.1:2381', '--name=minikube', '--snapshot-count=10000'],
        { annotations: { 'kubeadm.kubernetes.io/etcd.advertise-client-urls': 'https://192.168.49.2:2379' }, requestsMemory: '100Mi', probe: { path: '/livez', port: 2381 }, mounts: [['etcd-certs', '/var/lib/minikube/certs/etcd'], ['etcd-data', '/var/lib/minikube/etcd']] }, node, age),
      staticPod(cluster, 'kube-apiserver', 'kube-apiserver', 'registry.k8s.io/kube-apiserver:' + V.kubernetes, apiserverCommand(),
        { annotations: { 'kubeadm.kubernetes.io/kube-apiserver.advertise-address.endpoint': '192.168.49.2:8443' }, cpu: '250m', probe: { path: '/livez', port: 8443 }, probeHost: '192.168.49.2', mounts: [['ca-certs', '/etc/ssl/certs', true], ['k8s-certs', '/var/lib/minikube/certs', true]] }, node, age),
      staticPod(cluster, 'kube-controller-manager', 'kube-controller-manager', 'registry.k8s.io/kube-controller-manager:' + V.kubernetes, ['kube-controller-manager', '--allocate-node-cidrs=true', '--authentication-kubeconfig=/etc/kubernetes/controller-manager.conf', '--authorization-kubeconfig=/etc/kubernetes/controller-manager.conf', '--bind-address=127.0.0.1', '--cluster-cidr=10.244.0.0/16', '--cluster-name=mk', '--controllers=*,bootstrapsigner,tokencleaner', '--kubeconfig=/etc/kubernetes/controller-manager.conf', '--leader-elect=false', '--service-cluster-ip-range=10.96.0.0/12', '--use-service-account-credentials=true'],
        { cpu: '200m', probe: { path: '/healthz', port: 10257 }, mounts: [['ca-certs', '/etc/ssl/certs', true], ['kubeconfig', '/etc/kubernetes/controller-manager.conf', true, 'FileOrCreate']] }, node, age),
      staticPod(cluster, 'kube-scheduler', 'kube-scheduler', 'registry.k8s.io/kube-scheduler:' + V.kubernetes, ['kube-scheduler', '--authentication-kubeconfig=/etc/kubernetes/scheduler.conf', '--authorization-kubeconfig=/etc/kubernetes/scheduler.conf', '--bind-address=127.0.0.1', '--kubeconfig=/etc/kubernetes/scheduler.conf', '--leader-elect=false'],
        { probe: { path: '/livez', port: 10259 }, mounts: [['kubeconfig', '/etc/kubernetes/scheduler.conf', true, 'FileOrCreate']] }, node, age),
    ];
    statics.forEach(function (p) {
      var pod = C.seed(cluster, p, age - 2000);
      if (C.bootPod) C.bootPod(cluster, pod, age - 4000);
    });
    var sp = C.seed(cluster, {
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name: 'storage-provisioner', namespace: 'kube-system', labels: { 'addonmanager.kubernetes.io/mode': 'Reconcile', 'integration-test': 'storage-provisioner' },
        annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"apiVersion":"v1","kind":"Pod","metadata":{"annotations":{},"labels":{"addonmanager.kubernetes.io/mode":"Reconcile","integration-test":"storage-provisioner"},"name":"storage-provisioner","namespace":"kube-system"},"spec":{"containers":[{"command":["/storage-provisioner"],"image":"gcr.io/k8s-minikube/storage-provisioner:v5","imagePullPolicy":"IfNotPresent","name":"storage-provisioner","volumeMounts":[{"mountPath":"/tmp","name":"tmp"}]}],"hostNetwork":true,"serviceAccountName":"storage-provisioner","volumes":[{"hostPath":{"path":"/tmp","type":"Directory"},"name":"tmp"}]}}\n' } },
      spec: { containers: [{ command: ['/storage-provisioner'], image: 'gcr.io/k8s-minikube/storage-provisioner:v5', imagePullPolicy: 'IfNotPresent', name: 'storage-provisioner', volumeMounts: [{ mountPath: '/tmp', name: 'tmp' }] }],
        hostNetwork: true, nodeName: primary.name, serviceAccountName: 'storage-provisioner', serviceAccount: 'storage-provisioner',
        tolerations: [{ effect: 'NoExecute', key: 'node.kubernetes.io/not-ready', operator: 'Exists', tolerationSeconds: 300 }, { effect: 'NoExecute', key: 'node.kubernetes.io/unreachable', operator: 'Exists', tolerationSeconds: 300 }],
        volumes: [{ hostPath: { path: '/tmp', type: 'Directory' }, name: 'tmp' }], priority: 0 },
    }, age - 20000);
    if (C.bootPod) C.bootPod(cluster, sp, age - 52000, { restarts: age > 120000 ? 1 : 0 });
    void nodes;
  }

  /* ---- CustomResourceDefinitions ---- */

  C.prepareCRD = function (cluster, def, crd) {
    var s = crd.spec || {};
    var errs = [];
    var names = s.names || {};
    if (!s.group) errs.push(F.required('spec.group', ''));
    if (!names.plural) errs.push(F.required('spec.names.plural', ''));
    if (!names.kind) errs.push(F.required('spec.names.kind', ''));
    if (['Namespaced', 'Cluster'].indexOf(s.scope) < 0) errs.push(s.scope ? F.notSupported('spec.scope', s.scope, ['Cluster', 'Namespaced']) : F.required('spec.scope', ''));
    if (!s.versions || !s.versions.length) errs.push(F.required('spec.versions', 'must have exactly one version marked as storage version'));
    else if (s.versions.filter(function (v) { return v.storage; }).length !== 1) errs.push(F.invalid('spec.versions', s.versions.map(function (v) { return v.name; }), 'must have exactly one version marked as storage version'));
    if (names.plural && s.group && crd.metadata.name !== names.plural + '.' + s.group) errs.push(F.invalid('metadata.name', crd.metadata.name, 'must be spec.names.plural+"."+spec.group'));
    if (errs.length) return C.invalid(def, crd.metadata.name, errs);
    names.singular = names.singular || names.kind.toLowerCase();
    names.listKind = names.listKind || names.kind + 'List';
    crd.status = { acceptedNames: { kind: '', plural: '' }, conditions: [], storedVersions: [] };
    return null;
  };

  C.registerCRD = function (cluster, crd) {
    var s = crd.spec;
    var served = s.versions.filter(function (v) { return v.served !== false; });
    var storage = s.versions.filter(function (v) { return v.storage; })[0] || served[0];
    var cols = (storage.additionalPrinterColumns || []).map(function (c) {
      return { name: c.name, jsonPath: c.jsonPath, type: c.type, priority: c.priority || 0, description: c.description, format: c.format };
    });
    cluster.kinds.register({
      kind: s.names.kind, group: s.group, version: storage.name, versions: served.map(function (v) { return v.name; }),
      plural: s.names.plural, singular: s.names.singular, shortNames: s.names.shortNames || [], namespaced: s.scope === 'Namespaced',
      categories: s.names.categories || [], columns: cols.length ? cols : undefined, builtin: false, crd: crd.metadata.name,
      schema: storage.schema && storage.schema.openAPIV3Schema, subresources: storage.subresources || {},
    });
    var t = U.isoTime(cluster.time);
    crd.status = {
      acceptedNames: U.clone(s.names),
      conditions: [
        { lastTransitionTime: t, message: 'no conflicts found', reason: 'NoConflicts', status: 'True', type: 'NamesAccepted' },
        { lastTransitionTime: t, message: 'the initial names have been accepted', reason: 'InitialNamesAccepted', status: 'True', type: 'Established' },
      ],
      storedVersions: [storage.name],
    };
    cluster._modified(crd);
  };

  C.unregisterCRD = function (cluster, crd) {
    var key = crd.spec.names.plural + '.' + crd.spec.group;
    var def = cluster.kinds.byKey[key];
    if (!def) return;
    cluster._list(def, null).forEach(function (o) { cluster._remove(def, o); });
    cluster.kinds.unregister(key);
  };

  // Strict decoding for custom resources: unknown fields only where the schema lists properties.
  C.decodeCustom = function (obj, def) {
    var unknown = [];
    function walk(v, sch, path) {
      if (!sch || v === null || v === undefined) return;
      if (sch['x-kubernetes-preserve-unknown-fields'] && !sch.properties) return;
      if (Array.isArray(v)) { if (sch.items) v.forEach(function (x, i) { walk(x, sch.items, path + '[' + i + ']'); }); return; }
      if (typeof v !== 'object') return;
      if (sch.properties) {
        Object.keys(v).forEach(function (k) {
          var p = path ? path + '.' + k : k;
          if (sch.properties[k]) walk(v[k], sch.properties[k], p);
          else if (!sch['x-kubernetes-preserve-unknown-fields'] && !sch.additionalProperties && path !== '' && !(path === 'metadata')) unknown.push(p);
        });
      } else if (sch.additionalProperties && typeof sch.additionalProperties === 'object') {
        Object.keys(v).forEach(function (k) { walk(v[k], sch.additionalProperties, path ? path + '.' + k : k); });
      }
    }
    var schema = def.schema || {};
    var props = schema.properties || {};
    Object.keys(obj).forEach(function (k) {
      if (k === 'apiVersion' || k === 'kind' || k === 'metadata') return;
      if (props[k]) walk(obj[k], props[k], k);
      else if (schema.properties && !schema['x-kubernetes-preserve-unknown-fields'] && k !== 'status') unknown.push(k);
    });
    return { unknown: unknown };
  };

  function schemaErrors(v, sch, path, errs) {
    if (!sch || v === undefined) return;
    if (v === null) { if (!sch.nullable && sch.type && sch.type !== 'null') return; return; }
    var t = sch.type;
    var jt = Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v;
    if (sch['x-kubernetes-int-or-string']) { if (jt !== 'integer' && jt !== 'string') errs.push(F.invalid(path, v, path + ' in body must be of type integer,string: "' + jt + '"')); return; }
    if (t && !(t === jt || (t === 'number' && jt === 'integer'))) {
      var shown = jt === 'object' ? 'object' : jt;
      errs.push({ reason: 'FieldValueTypeInvalid', field: path, detailMessage: 'Invalid value: "' + shown + '": ' + path + ' in body must be of type ' + t + ': "' + shown + '"', message: path + ': Invalid value: "' + shown + '": ' + path + ' in body must be of type ' + t + ': "' + shown + '"' });
      return;
    }
    if (sch.enum && sch.enum.indexOf(v) < 0) errs.push(F.notSupported(path, v, sch.enum.map(String)));
    if (typeof v === 'number') {
      if (sch.minimum !== undefined && v < sch.minimum) errs.push(F.invalid(path, v, path + ' in body should be greater than or equal to ' + sch.minimum));
      if (sch.maximum !== undefined && v > sch.maximum) errs.push(F.invalid(path, v, path + ' in body should be less than or equal to ' + sch.maximum));
    }
    if (typeof v === 'string' && sch.pattern) {
      try { if (!new RegExp(sch.pattern).test(v)) errs.push(F.invalid(path, v, path + ' in body should match \'' + sch.pattern + '\'')); } catch (e) { /* ignore bad patterns */ }
    }
    if (jt === 'array' && sch.items) v.forEach(function (x, i) { schemaErrors(x, sch.items, path + '[' + i + ']', errs); });
    if (jt === 'object') {
      (sch.required || []).forEach(function (r) { if (v[r] === undefined) errs.push(F.required(path ? path + '.' + r : r, '')); });
      Object.keys(sch.properties || {}).forEach(function (k) { schemaErrors(v[k], sch.properties[k], path ? path + '.' + k : k, errs); });
    }
  }

  var baseValidate = C.validate;
  C.validate = function (def, obj, old, cluster) {
    var errs = baseValidate(def, obj, old, cluster);
    if (!def.builtin && def.schema) {
      var props = def.schema.properties || {};
      (def.schema.required || []).forEach(function (r) { if (obj[r] === undefined && r !== 'metadata' && r !== 'apiVersion' && r !== 'kind') errs.push(F.required(r, '')); });
      Object.keys(props).forEach(function (k) {
        if (k === 'metadata' || k === 'apiVersion' || k === 'kind' || (k === 'status' && def.subresources && def.subresources.status)) return;
        schemaErrors(obj[k], props[k], k, errs);
      });
    }
    return errs;
  };

  /* ---- built-in addons (tools may override them by registering the same names) ---- */

  C.builtinAddons = {
    'metrics-server': {
      defaultEnabled: false,
      install: function (cluster) {
        var ns = 'kube-system';
        if (cluster._get('deployments.apps', ns, 'metrics-server')) return;
        cluster.create({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'metrics-server', namespace: ns, labels: { 'k8s-app': 'metrics-server', 'addonmanager.kubernetes.io/mode': 'Reconcile', 'kubernetes.io/minikube-addons': 'metrics-server' } } });
        cluster.create({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'system:metrics-server', labels: { 'k8s-app': 'metrics-server' } }, rules: [{ apiGroups: [''], resources: ['nodes/metrics'], verbs: ['get'] }, { apiGroups: [''], resources: ['pods', 'nodes'], verbs: ['get', 'list', 'watch'] }] });
        cluster.create({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: 'system:metrics-server', labels: { 'k8s-app': 'metrics-server' } }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'system:metrics-server' }, subjects: [{ kind: 'ServiceAccount', name: 'metrics-server', namespace: ns }] });
        cluster.create({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'metrics-server', namespace: ns, labels: { 'k8s-app': 'metrics-server', 'kubernetes.io/minikube-addons': 'metrics-server', 'kubernetes.io/name': 'Metrics-server' } }, spec: { ports: [{ name: 'https', port: 443, protocol: 'TCP', targetPort: 'https' }], selector: { 'k8s-app': 'metrics-server' } } });
        cluster.create({
          apiVersion: 'apps/v1', kind: 'Deployment',
          metadata: { name: 'metrics-server', namespace: ns, labels: { 'k8s-app': 'metrics-server', 'addonmanager.kubernetes.io/mode': 'Reconcile', 'kubernetes.io/minikube-addons': 'metrics-server' } },
          spec: {
            selector: { matchLabels: { 'k8s-app': 'metrics-server' } },
            template: {
              metadata: { labels: { 'k8s-app': 'metrics-server' }, name: 'metrics-server' },
              spec: {
                containers: [{
                  name: 'metrics-server', image: 'registry.k8s.io/metrics-server/metrics-server:' + V.metricsServer, imagePullPolicy: 'IfNotPresent',
                  args: ['--cert-dir=/tmp', '--secure-port=4443', '--kubelet-preferred-address-types=InternalIP,ExternalIP,Hostname', '--kubelet-use-node-status-port', '--metric-resolution=60s', '--kubelet-insecure-tls'],
                  ports: [{ containerPort: 4443, name: 'https', protocol: 'TCP' }],
                  readinessProbe: { failureThreshold: 3, httpGet: { path: '/readyz', port: 'https', scheme: 'HTTPS' }, periodSeconds: 10 },
                  livenessProbe: { failureThreshold: 3, httpGet: { path: '/livez', port: 'https', scheme: 'HTTPS' }, periodSeconds: 10 },
                  resources: { requests: { cpu: '100m', memory: '200Mi' } },
                  securityContext: { readOnlyRootFilesystem: true, runAsNonRoot: true, runAsUser: 1000, allowPrivilegeEscalation: false },
                  volumeMounts: [{ mountPath: '/tmp', name: 'tmp-dir' }],
                }],
                priorityClassName: 'system-cluster-critical', serviceAccountName: 'metrics-server',
                volumes: [{ emptyDir: {}, name: 'tmp-dir' }],
              },
            },
          },
        });
        cluster.create({ apiVersion: 'apiregistration.k8s.io/v1', kind: 'APIService', metadata: { name: 'v1beta1.metrics.k8s.io', labels: { 'k8s-app': 'metrics-server' } }, spec: { group: 'metrics.k8s.io', groupPriorityMinimum: 100, insecureSkipTLSVerify: true, service: { name: 'metrics-server', namespace: ns }, version: 'v1beta1', versionPriority: 100 } });
      },
      uninstall: function (cluster) {
        cluster.delete('deployments.apps', 'kube-system', 'metrics-server');
        cluster.delete('services', 'kube-system', 'metrics-server');
        cluster.delete('apiservices.apiregistration.k8s.io', null, 'v1beta1.metrics.k8s.io');
      },
    },
  };
  if (!KS.addons.has('metrics-server')) KS.addons.register('metrics-server', C.builtinAddons['metrics-server']);

  /* ---- Calico (cni: 'calico', minikube start --cni=calico): what its manifest runs in kube-system ---- */

  var CALICO_CNI_CONFIG = '{\n  "name": "k8s-pod-network",\n  "cniVersion": "0.3.1",\n  "plugins": [\n    {\n      "type": "calico",\n      "log_level": "info",\n      "log_file_path": "/var/log/calico/cni/cni.log",\n      "datastore_type": "kubernetes",\n      "nodename": "__KUBERNETES_NODE_NAME__",\n      "mtu": __CNI_MTU__,\n      "ipam": {\n          "type": "calico-ipam"\n      },\n      "policy": {\n          "type": "k8s"\n      },\n      "kubernetes": {\n          "kubeconfig": "__KUBECONFIG_FILEPATH__"\n      }\n    },\n    {\n      "type": "portmap",\n      "snat": true,\n      "capabilities": {"portMappings": true}\n    },\n    {\n      "type": "bandwidth",\n      "capabilities": {"bandwidth": true}\n    }\n  ]\n}';

  function calicoObjects() {
    var ns = 'kube-system';
    var img = function (name) { return 'docker.io/calico/' + name + ':' + V.calico; };
    var cfg = function (key) { return { configMapKeyRef: { key: key, name: 'calico-config' } }; };
    var hostPath = function (name, path, type) { return { hostPath: type === undefined ? { path: path } : { path: path, type: type }, name: name }; };
    var node = { 'k8s-app': 'calico-node' }, kc = { 'k8s-app': 'calico-kube-controllers' };
    return [
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'calico-kube-controllers', namespace: ns } },
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'calico-node', namespace: ns } },
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'calico-cni-plugin', namespace: ns } },
      { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'calico-config', namespace: ns }, data: { calico_backend: 'bird', cni_network_config: CALICO_CNI_CONFIG, typha_service_name: 'none', veth_mtu: '0' } },
      { apiVersion: 'apps/v1', kind: 'DaemonSet', metadata: { name: 'calico-node', namespace: ns, labels: U.clone(node) },
        spec: { selector: { matchLabels: U.clone(node) }, updateStrategy: { rollingUpdate: { maxUnavailable: 1 }, type: 'RollingUpdate' },
          template: { metadata: { labels: U.clone(node) }, spec: {
            containers: [{
              env: [{ name: 'DATASTORE_TYPE', value: 'kubernetes' }, { name: 'WAIT_FOR_DATASTORE', value: 'true' }, { name: 'NODENAME', valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } } },
                { name: 'CALICO_NETWORKING_BACKEND', valueFrom: cfg('calico_backend') }, { name: 'CLUSTER_TYPE', value: 'k8s,bgp' }, { name: 'IP', value: 'autodetect' },
                { name: 'CALICO_IPV4POOL_IPIP', value: 'Always' }, { name: 'CALICO_IPV4POOL_VXLAN', value: 'Never' }, { name: 'CALICO_IPV6POOL_VXLAN', value: 'Never' },
                { name: 'FELIX_IPINIPMTU', valueFrom: cfg('veth_mtu') }, { name: 'FELIX_VXLANMTU', valueFrom: cfg('veth_mtu') }, { name: 'FELIX_WIREGUARDMTU', valueFrom: cfg('veth_mtu') },
                { name: 'CALICO_IPV4POOL_CIDR', value: '10.244.0.0/16' }, { name: 'CALICO_DISABLE_FILE_LOGGING', value: 'true' }, { name: 'FELIX_DEFAULTENDPOINTTOHOSTACTION', value: 'ACCEPT' },
                { name: 'FELIX_IPV6SUPPORT', value: 'false' }, { name: 'FELIX_HEALTHENABLED', value: 'true' }],
              image: img('node'), imagePullPolicy: 'IfNotPresent', lifecycle: { preStop: { exec: { command: ['/bin/calico-node', '-shutdown'] } } },
              livenessProbe: { exec: { command: ['/bin/calico-node', '-felix-live', '-bird-live'] }, failureThreshold: 6, initialDelaySeconds: 10, periodSeconds: 10, timeoutSeconds: 10 },
              name: 'calico-node',
              readinessProbe: { exec: { command: ['/bin/calico-node', '-felix-ready', '-bird-ready'] }, periodSeconds: 10, timeoutSeconds: 10 },
              resources: { requests: { cpu: '250m' } }, securityContext: { privileged: true },
              volumeMounts: [{ mountPath: '/host/etc/cni/net.d', name: 'cni-net-dir' }, { mountPath: '/lib/modules', name: 'lib-modules', readOnly: true }, { mountPath: '/run/xtables.lock', name: 'xtables-lock' },
                { mountPath: '/var/run/calico', name: 'var-run-calico' }, { mountPath: '/var/lib/calico', name: 'var-lib-calico' }, { mountPath: '/var/run/nodeagent', name: 'policysync' },
                { mountPath: '/var/log/calico/cni', name: 'cni-log-dir', readOnly: true }],
            }],
            hostNetwork: true, nodeSelector: { 'kubernetes.io/os': 'linux' }, priorityClassName: 'system-node-critical', serviceAccountName: 'calico-node', terminationGracePeriodSeconds: 0,
            tolerations: [{ effect: 'NoSchedule', operator: 'Exists' }, { key: 'CriticalAddonsOnly', operator: 'Exists' }, { effect: 'NoExecute', operator: 'Exists' }],
            volumes: [hostPath('lib-modules', '/lib/modules'), hostPath('var-run-calico', '/var/run/calico', 'DirectoryOrCreate'), hostPath('var-lib-calico', '/var/lib/calico', 'DirectoryOrCreate'),
              hostPath('xtables-lock', '/run/xtables.lock', 'FileOrCreate'), hostPath('cni-bin-dir', '/opt/cni/bin', 'DirectoryOrCreate'), hostPath('cni-net-dir', '/etc/cni/net.d'),
              hostPath('cni-log-dir', '/var/log/calico/cni'), hostPath('host-local-net-dir', '/var/lib/cni/networks'), hostPath('policysync', '/var/run/nodeagent', 'DirectoryOrCreate')],
          } } } },
      { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'calico-kube-controllers', namespace: ns, labels: U.clone(kc) },
        spec: { replicas: 1, selector: { matchLabels: U.clone(kc) }, strategy: { type: 'Recreate' },
          template: { metadata: { labels: U.clone(kc) }, spec: {
            containers: [{
              env: [{ name: 'ENABLED_CONTROLLERS', value: 'node,loadbalancer' }, { name: 'DATASTORE_TYPE', value: 'kubernetes' }],
              image: img('kube-controllers'), imagePullPolicy: 'IfNotPresent',
              livenessProbe: { exec: { command: ['/usr/bin/check-status', '-l'] }, failureThreshold: 6, initialDelaySeconds: 10, periodSeconds: 10, timeoutSeconds: 10 },
              name: 'calico-kube-controllers', readinessProbe: { exec: { command: ['/usr/bin/check-status', '-r'] }, periodSeconds: 10 }, securityContext: { runAsNonRoot: true },
            }],
            nodeSelector: { 'kubernetes.io/os': 'linux' }, priorityClassName: 'system-cluster-critical', serviceAccountName: 'calico-kube-controllers',
            tolerations: [{ key: 'CriticalAddonsOnly', operator: 'Exists' }, { effect: 'NoSchedule', key: 'node-role.kubernetes.io/master' }, { effect: 'NoSchedule', key: 'node-role.kubernetes.io/control-plane' }],
          } } } },
    ];
  }
  // Not a minikube addon: cluster.enableAddon('calico') applies the manifest (minikube start --cni=calico on a running cluster).
  C.builtinAddons.calico = {
    install: function (cluster) { calicoObjects().forEach(function (o) { if (!cluster._get(cluster._defFor(o).key, o.metadata.namespace, o.metadata.name)) cluster.create(o); }); },
  };

  /* ---- addons enabled at boot ---- */

  // Addons asked for at construction (and the Calico manifest) are part of the boot state: their objects are as old as
  // the cluster and their workloads already run, like the system Pods.
  C.bootAddon = function (cluster, name, ageMs) {
    var added = [];
    var collect = function (e) { if (e.type === 'ADDED') added.push(e); };
    var inSync = cluster._inSync;
    cluster.listeners.change.push(collect);
    cluster._inSync = true;                       // no controller may start the workloads now
    var ok;
    try { ok = cluster.enableAddon(name); } finally {
      cluster._inSync = inSync;
      cluster.listeners.change.splice(cluster.listeners.change.indexOf(collect), 1);
    }
    var t = U.isoTime(cluster.time - Math.max(0, ageMs));
    added.forEach(function (e) {
      var obj = cluster._get(e.key, e.namespace || null, e.name);
      if (!obj || e.kind === 'Job') return;        // Jobs simply run now
      obj.metadata.creationTimestamp = t;
      if (e.kind === 'Deployment') C.bootDeploymentPods(cluster, obj, ageMs);
      else if (e.kind === 'DaemonSet') C.bootDaemonSetPods(cluster, obj, ageMs);
      else if (e.kind === 'Pod' && !obj.spec.nodeName) { C.bindPodQuiet(cluster, obj, nodeName(0)); C.bootPod(cluster, obj, ageMs - 2000); }
    });
    if (C.endpointsController && added.some(function (e) { return e.kind === 'Service'; })) {
      var saved = cluster.time;
      cluster.time = saved - Math.max(0, ageMs - 20000);
      C.endpointsController(cluster);
      cluster.time = saved;
    }
    return ok;
  };
})();

/* ---------- 6. filesystems, logs, containerView, nodeView ---------- */
(function () {
  'use strict';

  var KS = globalThis.KubeSim;
  var U = KS.util;
  var C = KS._c;
  var Cluster = KS.Cluster;

  var ERR = { noent: 'No such file or directory', isdir: 'Is a directory', notdir: 'Not a directory', exist: 'File exists', rofs: 'Read-only file system', perm: 'Permission denied', notempty: 'Directory not empty', busy: 'Device or resource busy' };
  C.FSERR = ERR;

  function norm(p) {
    var out = [];
    String(p || '/').split('/').forEach(function (s) {
      if (!s || s === '.') return;
      if (s === '..') out.pop(); else out.push(s);
    });
    return '/' + out.join('/');
  }
  function parentOf(p) { var i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); }
  function baseName(p) { return p.slice(p.lastIndexOf('/') + 1); }
  C.normPath = norm;

  /* ---- MemFS: a plain in-memory tree ---- */

  function MemFS(t, rootMode) {
    this.nodes = new Map();
    this.kids = new Map();
    this.nodes.set('/', { type: 'dir', mode: rootMode || 493, uid: 0, gid: 0, mtime: t || 0 });
    this.kids.set('/', new Set());
    this.clock = null;
  }
  MemFS.prototype.now = function () { return this.clock ? this.clock() : 0; };
  MemFS.prototype.stat = function (p) {
    var n = this.nodes.get(norm(p));
    if (!n) return null;
    return { type: n.type, size: n.type === 'file' ? U.utf8Bytes(n.data).length : 4096, mode: n.mode, uid: n.uid, gid: n.gid, mtime: n.mtime, target: n.target };
  };
  MemFS.prototype.node = function (p) { return this.nodes.get(norm(p)) || null; };
  MemFS.prototype.read = function (p) {
    var n = this.nodes.get(norm(p));
    return n && n.type === 'file' ? n.data : null;
  };
  MemFS.prototype.list = function (p) {
    var k = this.kids.get(norm(p));
    return k ? Array.from(k).sort() : null;
  };
  MemFS.prototype._link = function (path, node) {
    this.nodes.set(path, node);
    if (node.type === 'dir' && !this.kids.has(path)) this.kids.set(path, new Set());
    var par = parentOf(path);
    if (path !== '/') this.kids.get(par).add(baseName(path));
  };
  MemFS.prototype.mkdir = function (p, opts) {
    opts = opts || {};
    var path = norm(p);
    var existing = this.nodes.get(path);
    if (existing) return opts.parents && existing.type === 'dir' ? null : ERR.exist;
    var par = parentOf(path);
    var pn = this.nodes.get(par);
    if (!pn) {
      if (!opts.parents) return ERR.noent;
      var e = this.mkdir(par, opts);
      if (e) return e;
    } else if (pn.type !== 'dir') return ERR.notdir;
    this._link(path, { type: 'dir', mode: opts.mode || 493, uid: opts.uid || 0, gid: opts.gid || 0, mtime: this.now() });
    return null;
  };
  MemFS.prototype.write = function (p, data, opts) {
    opts = opts || {};
    var path = norm(p);
    var n = this.nodes.get(path);
    if (n && n.type === 'dir') return ERR.isdir;
    if (!n) {
      var pn = this.nodes.get(parentOf(path));
      if (!pn) {
        if (!opts.parents) return ERR.noent;
        this.mkdir(parentOf(path), { parents: true });
      } else if (pn.type !== 'dir') return ERR.notdir;
      this._link(path, { type: 'file', data: '', mode: opts.mode || 420, uid: opts.uid || 0, gid: opts.gid || 0, mtime: this.now() });
      n = this.nodes.get(path);
    }
    n.data = opts.append ? n.data + String(data) : String(data);
    n.mtime = this.now();
    return null;
  };
  MemFS.prototype.remove = function (p, opts) {
    opts = opts || {};
    var path = norm(p);
    if (path === '/') return ERR.busy;
    var n = this.nodes.get(path);
    if (!n) return ERR.noent;
    if (n.type === 'dir') {
      var kids = this.kids.get(path);
      if (kids && kids.size && !opts.recursive) return opts.dirOk ? ERR.notempty : ERR.isdir;
      if (!opts.recursive && !opts.dirOk) return ERR.isdir;
      var self = this;
      Array.from(kids || []).forEach(function (k) { self.remove(path + '/' + k, { recursive: true }); });
      this.kids.delete(path);
    }
    this.nodes.delete(path);
    var parKids = this.kids.get(parentOf(path));
    if (parKids) parKids.delete(baseName(path));
    return null;
  };
  MemFS.prototype.writable = function () { return true; };
  C.MemFS = MemFS;

  // A view of a subtree of another filesystem (hostPath, PV data, subPath mounts).
  function SubFS(fs, root) { this.fs = fs; this.root = norm(root); }
  ['stat', 'read', 'list', 'node'].forEach(function (m) {
    SubFS.prototype[m] = function (p) { return this.fs[m] ? this.fs[m](norm(this.root + '/' + p)) : null; };
  });
  ['write', 'mkdir', 'remove'].forEach(function (m) {
    SubFS.prototype[m] = function (p, a, b) {
      return m === 'write' ? this.fs.write(norm(this.root + '/' + p), a, b) : this.fs[m](norm(this.root + '/' + p), a);
    };
  });
  C.SubFS = SubFS;

  /* ---- virtual volumes (configMap, secret, projected, downwardAPI) ---- */

  function VirtualDir(filesFn, mtime, mode) { this.filesFn = filesFn; this.mtime = mtime; this.mode = mode || 420; this.readOnly = true; }
  VirtualDir.prototype.files = function () { return this.filesFn() || {}; };
  VirtualDir.prototype.stat = function (p) {
    var path = norm(p);
    if (path === '/') return { type: 'dir', size: 4096, mode: 1023, uid: 0, gid: 0, mtime: this.mtime };
    var f = this.files();
    var rel = path.slice(1);
    if (f[rel] !== undefined) return { type: 'file', size: U.utf8Bytes(f[rel]).length, mode: this.mode, uid: 0, gid: 0, mtime: this.mtime };
    if (rel === '..data') return { type: 'dir', size: 4096, mode: 493, uid: 0, gid: 0, mtime: this.mtime };
    var prefix = rel + '/';
    if (Object.keys(f).some(function (k) { return k.indexOf(prefix) === 0; })) return { type: 'dir', size: 4096, mode: 493, uid: 0, gid: 0, mtime: this.mtime };
    return null;
  };
  VirtualDir.prototype.read = function (p) {
    var f = this.files();
    var rel = norm(p).slice(1).replace(/^\.\.data\//, '');
    return f[rel] !== undefined ? f[rel] : null;
  };
  VirtualDir.prototype.list = function (p) {
    var path = norm(p);
    var rel = path === '/' ? '' : path.slice(1) + '/';
    if (path === '/..data') rel = '';
    var names = {};
    Object.keys(this.files()).forEach(function (k) {
      if (k.indexOf(rel) !== 0) return;
      names[k.slice(rel.length).split('/')[0]] = true;
    });
    if (path === '/') names['..data'] = true;
    return this.stat(p) ? Object.keys(names).sort() : null;
  };
  VirtualDir.prototype.write = function () { return ERR.rofs; };
  VirtualDir.prototype.mkdir = function () { return ERR.rofs; };
  VirtualDir.prototype.remove = function () { return ERR.rofs; };

  function base64url(s) { return U.b64encode(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }

  C.saToken = function (cluster, ns, sa, pod) {
    var now = Math.floor(cluster.time / 1000);
    var saObj = cluster._get('serviceaccounts', ns, sa);
    var payload = {
      aud: ['https://kubernetes.default.svc.cluster.local'], exp: now + 3607, iat: now, iss: 'https://kubernetes.default.svc.cluster.local',
      jti: U.uid(U.rng(ns + sa + (pod ? pod.metadata.uid : ''))),
      'kubernetes.io': { namespace: ns, node: pod && pod.spec.nodeName ? { name: pod.spec.nodeName, uid: (cluster._get('nodes', null, pod.spec.nodeName) || { metadata: {} }).metadata.uid } : undefined,
        pod: pod ? { name: pod.metadata.name, uid: pod.metadata.uid } : undefined, serviceaccount: { name: sa, uid: saObj ? saObj.metadata.uid : '' }, warnafter: now + 3600 },
      nbf: now, sub: 'system:serviceaccount:' + ns + ':' + sa,
    };
    var header = { alg: 'RS256', kid: U.hexDigest('sa-key', 43) };
    return base64url(JSON.stringify(header)) + '.' + base64url(JSON.stringify(payload)) + '.' + base64url(U.hexDigest('sig' + payload.jti, 256));
  };

  function itemsFiles(data, items, decode) {
    var out = {};
    if (items && items.length) {
      items.forEach(function (it) { if (data[it.key] !== undefined) out[it.path] = decode ? U.b64decode(data[it.key]) : data[it.key]; });
    } else {
      Object.keys(data).forEach(function (k) { out[k] = decode ? U.b64decode(data[k]) : data[k]; });
    }
    return out;
  }

  function fieldValue(pod, path) {
    var m = /^metadata\.(labels|annotations)(?:\['(.+)'\])?$/.exec(path);
    if (m) {
      var map = pod.metadata[m[1]] || {};
      if (m[2]) return map[m[2]] || '';
      return Object.keys(map).sort().map(function (k) { return k + '="' + map[k] + '"'; }).join('\n');
    }
    var map2 = {
      'metadata.name': pod.metadata.name, 'metadata.namespace': pod.metadata.namespace, 'metadata.uid': pod.metadata.uid,
      'spec.nodeName': pod.spec.nodeName, 'spec.serviceAccountName': pod.spec.serviceAccountName,
      'status.hostIP': pod.status && pod.status.hostIP, 'status.podIP': pod.status && pod.status.podIP, 'status.podIPs': pod.status && pod.status.podIP,
      'status.hostIPs': pod.status && pod.status.hostIP,
    };
    return map2[path] === undefined ? '' : String(map2[path] || '');
  }
  C.fieldValue = fieldValue;

  function resourceValue(pod, ref, containerName) {
    var c = (pod.spec.containers || []).filter(function (x) { return x.name === (ref.containerName || containerName); })[0] || {};
    var parts = ref.resource.split('.');
    var q = c.resources && c.resources[parts[0]] && c.resources[parts[0]][parts[1]];
    var divisor = U.parseQuantity(ref.divisor || '0') || 1;
    if (q === undefined) {
      if (parts[0] === 'limits') return parts[1] === 'cpu' ? '4' : String(Math.round(U.parseQuantity('3900Mi') / divisor));
      return '0';
    }
    return String(Math.ceil(U.parseQuantity(q) / divisor));
  }
  C.resourceValue = resourceValue;

  // Builds the provider for one pod volume. Returns { fs } or { error: 'configmap "x" not found' }.
  C.volumeProvider = function (cluster, pod, vol, podRt) {
    var ns = pod.metadata.namespace;
    var mtime = cluster.time;
    if (vol.emptyDir) {
      podRt.emptyDirs = podRt.emptyDirs || {};
      if (!podRt.emptyDirs[vol.name]) {
        var fs = new MemFS(cluster.time, 511);
        fs.clock = function () { return cluster.time; };
        podRt.emptyDirs[vol.name] = fs;
      }
      return { fs: podRt.emptyDirs[vol.name] };
    }
    if (vol.configMap) {
      var cmName = vol.configMap.name;
      var cm0 = cluster._get('configmaps', ns, cmName);
      if (!cm0 && !vol.configMap.optional) return { error: 'configmap "' + cmName + '" not found' };
      return { fs: new VirtualDir(function () { var cm = cluster._get('configmaps', ns, cmName); return cm ? itemsFiles(cm.data || {}, vol.configMap.items) : {}; }, mtime, vol.configMap.defaultMode) };
    }
    if (vol.secret) {
      var sName = vol.secret.secretName;
      var s0 = cluster._get('secrets', ns, sName);
      if (!s0 && !vol.secret.optional) return { error: 'secret "' + sName + '" not found' };
      return { fs: new VirtualDir(function () { var s = cluster._get('secrets', ns, sName); return s ? itemsFiles(s.data || {}, vol.secret.items, true) : {}; }, mtime, vol.secret.defaultMode) };
    }
    if (vol.projected) {
      var srcs = vol.projected.sources || [];
      return { fs: new VirtualDir(function () {
        var out = {};
        srcs.forEach(function (src) {
          if (src.serviceAccountToken) out[src.serviceAccountToken.path || 'token'] = C.saToken(cluster, ns, pod.spec.serviceAccountName || 'default', pod);
          if (src.configMap) { var cm = cluster._get('configmaps', ns, src.configMap.name); if (cm) Object.assign(out, itemsFiles(cm.data || {}, src.configMap.items)); }
          if (src.secret) { var se = cluster._get('secrets', ns, src.secret.name); if (se) Object.assign(out, itemsFiles(se.data || {}, src.secret.items, true)); }
          if (src.downwardAPI) (src.downwardAPI.items || []).forEach(function (it) { out[it.path] = it.fieldRef ? fieldValue(pod, it.fieldRef.fieldPath) : resourceValue(pod, it.resourceFieldRef); });
        });
        return out;
      }, mtime, vol.projected.defaultMode) };
    }
    if (vol.downwardAPI) {
      return { fs: new VirtualDir(function () {
        var out = {};
        (vol.downwardAPI.items || []).forEach(function (it) { out[it.path] = it.fieldRef ? fieldValue(pod, it.fieldRef.fieldPath) : resourceValue(pod, it.resourceFieldRef); });
        return out;
      }, mtime, vol.downwardAPI.defaultMode) };
    }
    if (vol.persistentVolumeClaim) {
      var claim = vol.persistentVolumeClaim.claimName;
      var pvc = cluster._get('persistentvolumeclaims', ns, claim);
      if (!pvc) return { error: 'persistentvolumeclaim "' + claim + '" not found' };
      if (!pvc.spec.volumeName || pvc.status.phase !== 'Bound') return { error: 'persistentvolumeclaim "' + claim + '" is not bound' };
      var pvFs = C.pvStorage(cluster, pvc.spec.volumeName, pod.spec.nodeName);
      if (!pvFs) return { error: 'persistentvolume "' + pvc.spec.volumeName + '" not found' };
      return { fs: pvFs, readOnly: !!vol.persistentVolumeClaim.readOnly };
    }
    if (vol.hostPath) {
      var nfs = C.nodeFs(cluster, pod.spec.nodeName);
      var p = norm(vol.hostPath.path);
      var t = vol.hostPath.type || '';
      var st = nfs.stat(p);
      if (!st) {
        if (t === 'DirectoryOrCreate' || t === '') nfs.mkdir(p, { parents: true, mode: 493 });
        else if (t === 'FileOrCreate') nfs.write(p, '', { parents: true });
        else return { error: 'hostPath type check failed: ' + p + ' is not a ' + (t === 'Directory' ? 'directory' : t === 'File' ? 'file' : t.toLowerCase()) };
      }
      return { fs: new SubFS(nfs, p) };
    }
    var empty = new MemFS(cluster.time, 511);
    return { fs: empty };
  };

  C.nodeFs = function (cluster, node) {
    var rt = cluster.runtime.nodes[node] || cluster.runtime.nodes.minikube;
    if (!rt) {
      rt = cluster.runtime.nodes[node || 'minikube'] = { name: node, images: {}, fs: new MemFS(cluster.time) };
    }
    if (!rt.fs._seeded) seedNodeFs(cluster, rt);
    rt.fs.clock = function () { return cluster.time; };
    return rt.fs;
  };

  C.pvStorage = function (cluster, pvName, nodeName) {
    var pv = cluster._get('persistentvolumes', null, pvName);
    if (!pv) return null;
    var host = pv.spec.hostPath ? norm(pv.spec.hostPath.path) : '/var/lib/kubesim/pv/' + pvName;
    var targetNode = pv.metadata.annotations && pv.metadata.annotations['pv.kubernetes.io/provisioned-by'] ? 'minikube' : (nodeName || 'minikube');
    if (!cluster.runtime.nodes[targetNode]) targetNode = Object.keys(cluster.runtime.nodes)[0];
    var nfs = C.nodeFs(cluster, targetNode);
    if (!nfs.stat(host)) nfs.mkdir(host, { parents: true, mode: 511 });
    return new SubFS(nfs, host);
  };

  function seedNodeFs(cluster, rt) {
    var fs = rt.fs;
    fs._seeded = true;
    ['/etc/kubernetes/manifests', '/var/lib/kubelet/pods', '/var/lib/minikube/certs/etcd', '/var/lib/minikube/etcd', '/var/log/pods', '/var/log/containers', '/tmp/hostpath-provisioner', '/data', '/home/docker', '/run', '/opt'].forEach(function (d) { fs.mkdir(d, { parents: true }); });
    fs.write('/etc/hostname', rt.name + '\n');
    fs.write('/etc/os-release', 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nNAME="Debian GNU/Linux"\nVERSION_ID="12"\nVERSION="12 (bookworm)"\nID=debian\n');
    fs.write('/var/lib/kubelet/config.yaml', 'apiVersion: kubelet.config.k8s.io/v1beta1\nauthentication:\n  anonymous:\n    enabled: false\n  webhook:\n    enabled: true\n  x509:\n    clientCAFile: /var/lib/minikube/certs/ca.crt\ncgroupDriver: systemd\nclusterDNS:\n- 10.96.0.10\nclusterDomain: cluster.local\ncontainerRuntimeEndpoint: unix:///var/run/cri-dockerd.sock\nevictionHard:\n  imagefs.available: 0%\n  nodefs.available: 0%\n  nodefs.inodesFree: 0%\nfailSwapOn: false\nhairpinMode: hairpin-veth\nkind: KubeletConfiguration\nstaticPodPath: /etc/kubernetes/manifests\n');
    ['admin.conf', 'controller-manager.conf', 'kubelet.conf', 'scheduler.conf'].forEach(function (f) {
      fs.write('/etc/kubernetes/' + f, 'apiVersion: v1\nclusters:\n- cluster:\n    certificate-authority-data: ' + U.b64encode(C.ROOT_CA).slice(0, 60) + '...\n    server: https://control-plane.minikube.internal:8443\n  name: mk\nkind: Config\n');
    });
    fs.write('/var/lib/minikube/certs/ca.crt', C.ROOT_CA);
    if (rt.name === 'minikube' || rt.primary) {
      cluster._list('pods', 'kube-system').forEach(function (p) {
        if (!p.metadata.annotations || p.metadata.annotations['kubernetes.io/config.source'] !== 'file') return;
        var manifest = { apiVersion: 'v1', kind: 'Pod', metadata: { annotations: {}, labels: p.metadata.labels, name: p.metadata.labels.component, namespace: 'kube-system' }, spec: { containers: p.spec.containers.map(function (c) { return { command: c.command, image: c.image, imagePullPolicy: c.imagePullPolicy, name: c.name, resources: c.resources }; }), hostNetwork: true, priority: 2000001000, priorityClassName: 'system-node-critical' } };
        fs.write('/etc/kubernetes/manifests/' + p.metadata.labels.component + '.yaml', KS.yaml.stringify(manifest));
      });
    }
  }

  /* ---- container filesystem: image layer + writable layer + mounts ---- */

  var BASE_DIRS = ['/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/media', '/mnt', '/opt', '/proc', '/root', '/run', '/sbin', '/srv', '/sys', '/tmp', '/usr', '/usr/bin', '/usr/lib', '/usr/local', '/usr/local/bin', '/usr/sbin', '/usr/share', '/var', '/var/cache', '/var/lib', '/var/log', '/var/run', '/var/tmp'];
  var imageTrees = Object.create(null);

  function osRelease(resolved) {
    var v = resolved.info && resolved.info.variant;
    if (v === 'alpine' || /busybox|alpine|curl|netshoot|agnhost|hello-app|podinfo|stress/.test(resolved.repo)) {
      if (/busybox/.test(resolved.repo)) return null;
      return 'NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.22.2\nPRETTY_NAME="Alpine Linux v3.22"\nHOME_URL="https://alpinelinux.org/"\n';
    }
    if (/ubuntu/.test(resolved.repo)) return null;
    if (/mysql/.test(resolved.repo)) return 'NAME="Oracle Linux Server"\nVERSION="9.6"\nID="ol"\nVERSION_ID="9.6"\nPRETTY_NAME="Oracle Linux Server 9.6"\n';
    return 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nNAME="Debian GNU/Linux"\nVERSION_ID="12"\nVERSION="12 (bookworm)"\nVERSION_CODENAME=bookworm\nID=debian\nHOME_URL="https://www.debian.org/"\n';
  }

  function imageTree(resolved, t) {
    // The cache key includes the image content: pushed or loaded images reuse a repo:tag with different files in another world.
    var files = KS.images.files(resolved);
    var key = resolved.repo + ':' + resolved.tag + '#' + U.hashString(JSON.stringify(files));
    if (imageTrees[key]) return imageTrees[key];
    var fs = new MemFS(t);
    BASE_DIRS.forEach(function (d) { fs.mkdir(d, { parents: true, mode: d === '/tmp' || d === '/var/tmp' ? 1023 : d === '/root' ? 448 : 493 }); });
    var def = resolved.def;
    var user = def.user || { uid: 0, gid: 0, name: 'root' };
    if (user.uid !== 0) fs.mkdir('/home/' + user.name, { parents: true, uid: user.uid, gid: user.gid || user.uid, mode: 493 });
    var base = KS.images.baseFiles ? KS.images.baseFiles(resolved) : {};
    Object.keys(base).forEach(function (p) { fs.write(p, base[p], { parents: true, mode: p === '/etc/shadow' ? 416 : 420, gid: p === '/etc/shadow' ? 42 : 0 }); });
    if (!base['/etc/os-release']) {
      var os = osRelease(resolved);
      if (os) fs.write('/etc/os-release', os);
    }
    Object.keys(files).forEach(function (p) {
      if (files[p] === null) fs.mkdir(p, { parents: true });
      else fs.write(p, files[p], { parents: true });
    });
    (def.writable || []).forEach(function (d) {
      if (!fs.node(d)) fs.mkdir(d, { parents: true });
      var n = fs.node(d);
      n.uid = user.uid; n.gid = user.gid || user.uid;
    });
    if (def.workingDir && !fs.node(def.workingDir)) fs.mkdir(def.workingDir, { parents: true, uid: user.uid, gid: user.gid || user.uid });
    imageTrees[key] = fs;
    return fs;
  }

  function ContainerFS(opts) {
    this.base = opts.base;
    this.layer = opts.layer;
    this.whiteouts = opts.whiteouts;
    this.mounts = (opts.mounts || []).slice().sort(function (a, b) { return b.path.length - a.path.length; });
    this.user = opts.user;
    this.readOnlyRoot = !!opts.readOnlyRoot;
  }

  ContainerFS.prototype._resolve = function (p) {
    var path = norm(p);
    for (var i = 0; i < this.mounts.length; i++) {
      var m = this.mounts[i];
      if (path === m.path || path.indexOf(m.path + '/') === 0 || m.path === '/') {
        var rel = path === m.path ? '/' : path.slice(m.path.length);
        return { mount: m, rel: m.file ? (rel === '/' ? m.file : null) : rel, path: path };
      }
    }
    return { mount: null, rel: path, path: path };
  };

  ContainerFS.prototype._rootNode = function (path) {
    if (this.whiteouts.has(path)) return null;
    for (var p = path; p !== '/'; p = parentOf(p)) if (this.whiteouts.has(p)) return null;
    return this.layer.node(path) || this.base.node(path);
  };

  ContainerFS.prototype.stat = function (p) {
    var r = this._resolve(p);
    if (r.mount) {
      if (r.rel === null) return null;
      return r.mount.fs.stat(r.rel);
    }
    var n = this._rootNode(r.path);
    var mountChild = this.mounts.some(function (m) { return parentOf(m.path) === r.path || m.path.indexOf(r.path === '/' ? '/' : r.path + '/') === 0; });
    if (!n && mountChild) return { type: 'dir', size: 4096, mode: 493, uid: 0, gid: 0, mtime: 0 };
    if (!n) return null;
    return { type: n.type, size: n.type === 'file' ? U.utf8Bytes(n.data).length : 4096, mode: n.mode, uid: n.uid, gid: n.gid, mtime: n.mtime };
  };

  ContainerFS.prototype.read = function (p) {
    var r = this._resolve(p);
    if (r.mount) return r.rel === null ? null : r.mount.fs.read(r.rel);
    var n = this._rootNode(r.path);
    return n && n.type === 'file' ? n.data : null;
  };

  ContainerFS.prototype.list = function (p) {
    var r = this._resolve(p);
    var names = {};
    if (r.mount) {
      if (r.rel === null) return null;
      var l = r.mount.fs.list(r.rel);
      if (!l) return null;
      l.forEach(function (x) { names[x] = true; });
    } else {
      var st = this.stat(r.path);
      if (!st || st.type !== 'dir') return null;
      var self = this;
      (this.base.list(r.path) || []).concat(this.layer.list(r.path) || []).forEach(function (x) {
        var full = (r.path === '/' ? '' : r.path) + '/' + x;
        if (!self.whiteouts.has(full)) names[x] = true;
      });
    }
    var prefix = r.path === '/' ? '/' : r.path + '/';
    this.mounts.forEach(function (m) {
      if (m.path.indexOf(prefix) === 0 && m.path !== r.path) names[m.path.slice(prefix.length).split('/')[0]] = true;
    });
    return Object.keys(names).sort();
  };

  ContainerFS.prototype._canWrite = function (dirPath) {
    if (this.user.uid === 0) return true;
    var n = this._rootNode(dirPath);
    if (!n) return true;
    if ((n.mode & 2) !== 0) return true;
    return n.uid === this.user.uid && (n.mode & 128) !== 0;
  };

  ContainerFS.prototype._copyUp = function (path) {
    if (this.layer.node(path)) return;
    var parent = parentOf(path);
    if (parent !== path && !this.layer.node(parent)) this._copyUp(parent);
    var b = this.base.node(path);
    if (!b) return;
    if (b.type === 'dir') this.layer._link(path, { type: 'dir', mode: b.mode, uid: b.uid, gid: b.gid, mtime: b.mtime });
    else this.layer._link(path, { type: 'file', data: b.data, mode: b.mode, uid: b.uid, gid: b.gid, mtime: b.mtime });
  };

  ContainerFS.prototype._ensureParent = function (path) {
    var parent = parentOf(path);
    var st = this.stat(parent);
    if (!st) return ERR.noent;
    if (st.type !== 'dir') return ERR.notdir;
    if (!this.layer.node(parent)) this._copyUp(parent);
    if (!this.layer.node(parent)) this.layer.mkdir(parent, { parents: true });
    return null;
  };

  ContainerFS.prototype.write = function (p, data, opts) {
    opts = opts || {};
    var r = this._resolve(p);
    if (r.mount) {
      if (r.mount.readOnly) return ERR.rofs;
      if (r.rel === null) return ERR.noent;
      return r.mount.fs.write(r.rel, data, Object.assign({ uid: this.user.uid, gid: this.user.gid }, opts));
    }
    if (this.readOnlyRoot) return ERR.rofs;
    var existing = this._rootNode(r.path);
    if (existing && existing.type === 'dir') return ERR.isdir;
    if (existing && this.user.uid !== 0 && existing.uid !== this.user.uid && (existing.mode & 2) === 0) return ERR.perm;
    if (!existing && !this._canWrite(parentOf(r.path))) return ERR.perm;
    var e = this._ensureParent(r.path);
    if (e) return e;
    this.whiteouts.delete(r.path);
    if (existing && !this.layer.node(r.path)) this._copyUp(r.path);
    return this.layer.write(r.path, data, { append: opts.append, uid: this.user.uid, gid: this.user.gid });
  };

  ContainerFS.prototype.mkdir = function (p, opts) {
    opts = opts || {};
    var r = this._resolve(p);
    if (r.mount) {
      if (r.mount.readOnly) return ERR.rofs;
      return r.rel === null ? ERR.exist : r.mount.fs.mkdir(r.rel, Object.assign({ uid: this.user.uid, gid: this.user.gid }, opts));
    }
    var st = this.stat(r.path);
    if (st) return opts.parents && st.type === 'dir' ? null : ERR.exist;
    if (this.readOnlyRoot) return ERR.rofs;
    var parent = parentOf(r.path);
    if (!this.stat(parent)) {
      if (!opts.parents) return ERR.noent;
      var pe = this.mkdir(parent, opts);
      if (pe) return pe;
    }
    if (!this._canWrite(parent)) return ERR.perm;
    var e = this._ensureParent(r.path);
    if (e) return e;
    this.whiteouts.delete(r.path);
    return this.layer.mkdir(r.path, { uid: this.user.uid, gid: this.user.gid, mode: 493 });
  };

  ContainerFS.prototype.remove = function (p, opts) {
    opts = opts || {};
    var r = this._resolve(p);
    if (this.mounts.some(function (m) { return m.path === r.path; })) return ERR.busy;
    if (r.mount) {
      if (r.mount.readOnly) return ERR.rofs;
      return r.mount.fs.remove(r.rel, opts);
    }
    var st = this.stat(r.path);
    if (!st) return ERR.noent;
    if (this.readOnlyRoot) return ERR.rofs;
    if (st.type === 'dir' && !opts.recursive) return opts.dirOk ? ERR.notempty : ERR.isdir;
    if (!this._canWrite(parentOf(r.path))) return ERR.perm;
    if (this.layer.node(r.path)) this.layer.remove(r.path, { recursive: true });
    if (this.base.node(r.path)) this.whiteouts.add(r.path);
    return null;
  };

  ContainerFS.prototype.writable = function (p) {
    var r = this._resolve(p);
    if (r.mount) return !r.mount.readOnly && !(r.mount.fs instanceof VirtualDir);
    if (this.readOnlyRoot) return false;
    var n = this._rootNode(r.path);
    if (n) return this.user.uid === 0 || n.uid === this.user.uid || (n.mode & 2) !== 0;
    return this._canWrite(parentOf(r.path));
  };

  ContainerFS.prototype.touch = function (p) {
    var r = this._resolve(p);
    var n = r.mount ? (r.mount.fs.node ? r.mount.fs.node(r.rel) : null) : this.layer.node(r.path);
    if (n) n.mtime = this.layer.now();
  };

  function hostsFile(pod) {
    var lines = ['# Kubernetes-managed hosts file.', '127.0.0.1\tlocalhost', '::1\tlocalhost ip6-localhost ip6-loopback', 'fe00::0\tip6-localnet', 'fe00::0\tip6-mcastprefix', 'fe00::1\tip6-allnodes', 'fe00::2\tip6-allrouters'];
    var host = pod.spec.hostname || pod.metadata.name;
    var fqdn = pod.spec.subdomain ? host + '.' + pod.spec.subdomain + '.' + pod.metadata.namespace + '.svc.cluster.local\t' + host : host;
    if (pod.status && pod.status.podIP) lines.push(pod.status.podIP + '\t' + fqdn);
    (pod.spec.hostAliases || []).forEach(function (a) { lines.push('', '# Entries added by HostAliases.', a.ip + '\t' + (a.hostnames || []).join('\t')); });
    return lines.join('\n') + '\n';
  }

  // Creates the filesystem for one container instance. Returns { fs } or { error }.
  C.buildContainerFs = function (cluster, pod, podRt, rtc) {
    var spec = rtc.spec;
    var base = imageTree(rtc.resolved, cluster.time);
    var layer = new MemFS(cluster.time);
    layer.clock = function () { return cluster.time; };
    var user = rtc.user;
    var mounts = [];
    var volumes = {};
    (pod.spec.volumes || []).forEach(function (v) { volumes[v.name] = v; });
    var mountList = spec.volumeMounts || [];
    for (var i = 0; i < mountList.length; i++) {
      var vm = mountList[i];
      var v = volumes[vm.name];
      if (!v) continue;
      var prov = C.volumeProvider(cluster, pod, v, podRt);
      if (prov.error) return { error: prov.error };
      var fs = prov.fs;
      var file = null;
      if (vm.subPath) {
        var st = fs.stat('/' + vm.subPath);
        if (st && st.type === 'file') file = '/' + vm.subPath;
        else {
          if (!st && fs.mkdir) fs.mkdir('/' + vm.subPath, { parents: true });
          fs = new SubFS(fs, '/' + vm.subPath);
        }
      }
      mounts.push({ path: norm(vm.mountPath), fs: fs, file: file, readOnly: !!vm.readOnly || !!prov.readOnly || fs instanceof VirtualDir, volume: vm.name });
    }
    var cfs = new ContainerFS({ base: base, layer: layer, whiteouts: new Set(), mounts: mounts, user: user, readOnlyRoot: !!(spec.securityContext && spec.securityContext.readOnlyRootFilesystem) });
    var hostname = rtc.hostname;
    var etc = new MemFS(cluster.time);
    void etc;
    layer.mkdir('/etc', { parents: true });
    layer.write('/etc/hostname', hostname + '\n');
    layer.write('/etc/hosts', hostsFile(pod));
    var ns = pod.metadata.namespace;
    layer.write('/etc/resolv.conf', pod.spec.dnsPolicy === 'Default' || pod.spec.hostNetwork && pod.spec.dnsPolicy !== 'ClusterFirstWithHostNet'
      ? 'nameserver 192.168.49.1\noptions edns0 trust-ad ndots:0\n'
      : 'nameserver 10.96.0.10\nsearch ' + ns + '.svc.cluster.local svc.cluster.local cluster.local\noptions ndots:5\n');
    layer.mkdir('/dev', { parents: true });
    layer.write('/dev/termination-log', '', { mode: 438 });
    layer.write('/dev/null', '', { mode: 438 });
    return { fs: cfs };
  };

  /* ---- logs ---- */

  C.writeLog = function (cluster, podRt, rtc, text, stream, at) {
    stream = stream || 'stdout';
    at = at === undefined ? cluster.time : at;
    var buf = (rtc.partial[stream] || '') + String(text);
    var parts = buf.split('\n');
    rtc.partial[stream] = parts.pop();
    if (rtc.partial[stream].length > 4096) { parts.push(rtc.partial[stream]); rtc.partial[stream] = ''; }
    for (var i = 0; i < parts.length; i++) C.pushLog(cluster, podRt, rtc, parts[i], stream, at);
  };

  C.pushLog = function (cluster, podRt, rtc, line, stream, at) {
    var entry = { t: at === undefined ? cluster.time : at, s: stream || 'stdout', x: String(line) };
    rtc.logs.push(entry);
    if (rtc.logs.length > 5000) rtc.logs.splice(0, rtc.logs.length - 4000);
    var ls = podRt.logListeners || [];
    for (var j = 0; j < ls.length; j++) {
      if (ls[j].container === rtc.name) { try { ls[j].fn(entry.x, entry); } catch (e) { /* ignore */ } }
    }
    cluster.emit('log', { namespace: podRt.ns, pod: podRt.name, container: rtc.name, line: entry.x, stream: entry.s, time: entry.t });
  };

  function defaultContainerName(pod) {
    var ann = pod.metadata.annotations && pod.metadata.annotations['kubectl.kubernetes.io/default-container'];
    if (ann) return ann;
    return pod.spec.containers[0].name;
  }

  function allContainerNames(pod) {
    return (pod.spec.containers || []).map(function (c) { return c.name; })
      .concat((pod.spec.initContainers || []).map(function (c) { return c.name; }))
      .concat((pod.spec.ephemeralContainers || []).map(function (c) { return c.name; }));
  }

  Cluster.prototype.logs = function (ns, podName, opts) {
    opts = opts || {};
    var pre = this._precheck(); if (pre) return pre;
    ns = ns || 'default';
    var def = this.kinds.byKey.pods;
    var err = this._authz(this._userOf(opts), 'get', def, ns, podName, 'log');
    if (err) return err;
    var pod = this._get(def, ns, podName);
    if (!pod) return C.notFound(def, podName);
    var name = opts.container || defaultContainerName(pod);
    var names = allContainerNames(pod);
    if (names.indexOf(name) < 0) return C.badRequest('container ' + name + ' is not valid for pod ' + podName);
    var rt = this.runtime.pods[pod.metadata.uid];
    var rtc = rt && rt.containers[name];
    var entries;
    if (opts.previous) {
      if (!rtc || !rtc.prevLogs) return C.badRequest('previous terminated container "' + name + '" in pod "' + podName + '" not found');
      entries = rtc.prevLogs.slice();
    } else {
      if (!rtc || (!rtc.logs.length && rtc.state === 'waiting' && !rtc.everStarted)) {
        var reason = rtc && rtc.reason ? rtc.reason : 'ContainerCreating';
        if (reason === 'ErrImagePull' || reason === 'ImagePullBackOff') reason = 'trying and failing to pull image';
        return C.badRequest('container "' + name + '" in pod "' + podName + '" is waiting to start: ' + reason);
      }
      entries = rtc.logs.slice();
      ['stdout', 'stderr'].forEach(function (s) {
        if (rtc.partial[s]) entries.push({ t: rtc.partialAt || this.time, s: s, x: rtc.partial[s] });
      }, this);
    }
    if (opts.sinceSeconds) {
      var since = this.time - opts.sinceSeconds * 1000;
      entries = entries.filter(function (e) { return e.t >= since; });
    }
    if (opts.sinceTime) {
      var st = Date.parse(opts.sinceTime);
      entries = entries.filter(function (e) { return e.t >= st; });
    }
    if (opts.tailLines !== undefined && opts.tailLines !== null && opts.tailLines >= 0) entries = entries.slice(Math.max(0, entries.length - opts.tailLines));
    var lines = entries.map(function (e) { return opts.timestamps ? U.isoTimeNano(e.t) + ' ' + e.x : e.x; });
    if (opts.limitBytes) {
      var total = 0;
      lines = lines.filter(function (l) { total += l.length + 1; return total <= opts.limitBytes; });
    }
    return C.ok({ lines: lines, container: name, defaulted: !opts.container && pod.spec.containers.length > 1, containerNames: pod.spec.containers.map(function (c) { return c.name; }) });
  };

  Cluster.prototype.onLog = function (ns, podName, container, fn) {
    var pod = this._get('pods', ns || 'default', podName);
    if (!pod) return function () {};
    var rt = this.runtime.pods[pod.metadata.uid];
    if (!rt) return function () {};
    var entry = { container: container || defaultContainerName(pod), fn: fn };
    rt.logListeners = rt.logListeners || [];
    rt.logListeners.push(entry);
    return function () { rt.logListeners = rt.logListeners.filter(function (x) { return x !== entry; }); };
  };

  Cluster.prototype.appendLog = function (ns, podName, container, line) {
    var pod = this._get('pods', ns || 'default', podName);
    if (!pod) return false;
    var rt = this.runtime.pods[pod.metadata.uid];
    var rtc = rt && rt.containers[container || defaultContainerName(pod)];
    if (!rtc) return false;
    C.pushLog(this, rt, rtc, line, 'stdout');
    return true;
  };

  /* ---- container and node views ---- */

  function binContext(cluster, rtc, out) {
    var rt = rtc.rt;
    return {
      rt: rt,
      write: function (t) { out.stdout += t; },
      writeErr: function (t) { out.stderr += t; },
      clock: function () { return cluster.time; },
      flavor: rtc.resolved.def.shellFlavor || 'ash',
    };
  }

  Cluster.prototype.containerView = function (ns, podName, container, opts) {
    var pre = this._precheck(); if (pre) return pre;
    ns = ns || 'default';
    var def = this.kinds.byKey.pods;
    var pod = this._get(def, ns, podName);
    if (!pod) return C.notFound(def, podName);
    var err = this._authz(this._userOf(opts), 'create', def, ns, podName, 'exec');
    if (err) return err;
    var name = container || defaultContainerName(pod);
    if (allContainerNames(pod).indexOf(name) < 0) return C.badRequest('container ' + name + ' is not valid for pod ' + podName);
    var phase = pod.status && pod.status.phase;
    if (phase === 'Succeeded' || phase === 'Failed') return C.badRequest('cannot exec into a container in a completed pod; current phase is ' + phase);
    var rt = this.runtime.pods[pod.metadata.uid];
    var rtc = rt && rt.containers[name];
    if (!rtc || rtc.state !== 'running') {
      var r = C.badRequest('unable to upgrade connection: container not found ("' + name + '")');
      r.notRunning = true;
      return r;
    }
    var self = this;
    var resolved = rtc.resolved;
    var shells = resolved.def.shells || [];
    var view = {
      pod: U.clone(pod), containerName: name,
      image: { ref: rtc.imageRef, repo: resolved.repo, tag: resolved.tag, def: resolved.def, digest: resolved.digest, version: resolved.info && resolved.info.version },
      user: { uid: rtc.user.uid, gid: rtc.user.gid, name: rtc.user.name },
      hostname: rtc.hostname, workingDir: rtc.workingDir || '/', env: Object.assign({}, rtc.env),
      shell: shells.indexOf('bash') >= 0 ? 'bash' : shells.indexOf('sh') >= 0 ? 'sh' : null,
      shellFlavor: resolved.def.shellFlavor || 'ash',
      tools: new Set((resolved.def.tools || []).concat(Object.keys(resolved.def.bins || {})).concat(shells)),
      fs: rtc.fs, ip: pod.status.podIP, node: pod.spec.nodeName,
      processes: function () { return rtc.program && rtc.program.processes ? rtc.program.processes(rtc.rt) : [{ pid: 1, user: rtc.user.name, command: rtc.argv.join(' ') }]; },
      source: { kind: 'pod', namespace: ns, pod: podName, container: name },
      run: function (argv, runOpts) {
        var base = String(argv[0] || '').replace(/^.*\//, '');
        var bin = resolved.def.bins && resolved.def.bins[base];
        if (!bin) return null;
        var out = { stdout: '', stderr: '' };
        var ctx = binContext(self, rtc, out);
        ctx.stdin = runOpts && runOpts.stdin;
        var res = bin.call(ctx, argv.slice(1), ctx);
        if (res && typeof res.next === 'function') { var g; do { g = res.next(); } while (!g.done); res = g.value; }
        return { code: res && typeof res.code === 'number' ? res.code : 0, stdout: out.stdout, stderr: out.stderr };
      },
      listening: function (port) { return !!(rtc.program && rtc.program.listening && rtc.program.listening(port, rtc.rt)); },
    };
    return C.ok({ view: view, container: name, defaulted: !container && pod.spec.containers.length > 1, containerNames: pod.spec.containers.map(function (c) { return c.name; }) });
  };

  Cluster.prototype.nodeView = function (nodeName) {
    var node = this._get('nodes', null, nodeName || 'minikube');
    if (!node) return null;
    var self = this;
    var name = node.metadata.name;
    return {
      hostname: name, fs: C.nodeFs(this, name), source: { kind: 'node', node: name }, ip: (node.status.addresses || [])[0] && node.status.addresses[0].address,
      processes: function () {
        var procs = [{ pid: 1, user: 'root', command: '/sbin/init' }].concat(C.runtimeInfo(self).name === 'docker' ? [
          { pid: 95, user: 'root', command: '/usr/bin/dockerd -H tcp://0.0.0.0:2376 -H unix:///var/run/docker.sock' },
          { pid: 110, user: 'root', command: '/usr/bin/cri-dockerd --container-runtime-endpoint fd:// --pod-infra-container-image=registry.k8s.io/pause:' + KS.versions.pause }] : [
          { pid: 95, user: 'root', command: '/usr/bin/containerd' }]).concat([
          { pid: 1501, user: 'root', command: '/var/lib/minikube/binaries/' + KS.versions.kubernetes + '/kubelet --bootstrap-kubeconfig=/etc/kubernetes/bootstrap-kubelet.conf --config=/var/lib/kubelet/config.yaml --hostname-override=' + name + ' --kubeconfig=/etc/kubernetes/kubelet.conf --node-ip=' + ((node.status.addresses || [])[0] || {}).address }]);
        var pid = 2000;
        self.nodeView(name).containers().forEach(function (c) { if (c.state === 'running' && c.container !== 'POD') procs.push({ pid: pid += 37, user: 'root', command: c.command }); });
        return procs;
      },
      containers: function () {
        var out = [];
        self._list('pods', null).filter(function (p) { return p.spec.nodeName === name; }).forEach(function (p) {
          var rt = self.runtime.pods[p.metadata.uid];
          if (!rt) return;
          out.push({ id: U.hexDigest('sandbox' + p.metadata.uid, 64), image: 'registry.k8s.io/pause:' + KS.versions.pause, command: '/pause', created: rt.sandboxAt || self.time, state: 'running', pod: p.metadata.name, namespace: p.metadata.namespace, podUid: p.metadata.uid, container: 'POD', attempt: 0, name: 'k8s_POD_' + p.metadata.name + '_' + p.metadata.namespace + '_' + p.metadata.uid + '_0' });
          Object.keys(rt.containers).forEach(function (cn) {
            var c = rt.containers[cn];
            if (c.state !== 'running' && c.state !== 'terminated') return;
            out.push({ id: c.containerID ? c.containerID.replace(/^[a-z-]+:\/\//, '') : U.hexDigest(cn, 64), image: c.imageRef, imageID: c.resolved && c.resolved.imageID, command: (c.argv || []).join(' '), created: c.startedAt || self.time, state: c.state, exitCode: c.exitCode, pod: p.metadata.name, namespace: p.metadata.namespace, podUid: p.metadata.uid, container: cn, attempt: c.restartCount || 0, name: 'k8s_' + cn + '_' + p.metadata.name + '_' + p.metadata.namespace + '_' + p.metadata.uid + '_' + (c.restartCount || 0) });
          });
        });
        return out;
      },
      images: function () {
        var rt = self.runtime.nodes[name];
        return rt ? Object.keys(rt.images).map(function (ref) { return rt.images[ref]; }) : [];
      },
    };
  };
})();
