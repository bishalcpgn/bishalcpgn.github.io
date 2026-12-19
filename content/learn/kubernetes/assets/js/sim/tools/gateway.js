/* tools/gateway.js: owner tools (platform). Gateway API CRDs (any release URL, default KS.versions.gatewayApi), the Traefik chart and its
 * routing engine (Gateway API HTTPRoutes, Ingress, IngressRoute), Gateway API status conditions, and the
 * ingress-nginx controller used by `minikube addons enable ingress`. See docs/engine.md §6.
 */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var P = KS.platform;
  var U = function () { return KS.util; };
  var GW_VERSION = KS.versions.gatewayApi;
  var GW_GROUP = 'gateway.networking.k8s.io';
  var TRAEFIK_CTRL = 'traefik.io/gateway-controller';
  var EPOCH = '1970-01-01T00:00:00Z';

  /* =====================================================================
   * Gateway API CRDs
   * ===================================================================== */

  var S = {
    str: function (extra) { return Object.assign({ type: 'string' }, extra || {}); },
    int: function (extra) { return Object.assign({ type: 'integer', format: 'int32' }, extra || {}); },
    obj: function (props, req, extra) { var o = { type: 'object', properties: props || {} }; if (req && req.length) o.required = req; return Object.assign(o, extra || {}); },
    arr: function (items, extra) { return Object.assign({ type: 'array', items: items }, extra || {}); },
    open: function (desc) { return { type: 'object', 'x-kubernetes-preserve-unknown-fields': true, description: desc }; },
  };
  var NAME = S.str({ maxLength: 253, minLength: 1, pattern: '^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$' });
  var PARENT_REF = S.obj({ group: S.str(), kind: S.str(), name: S.str({ minLength: 1 }), namespace: S.str(), sectionName: S.str(), port: S.int({ minimum: 1, maximum: 65535 }) }, ['name'], { 'x-kubernetes-preserve-unknown-fields': true });
  var BACKEND_REF = S.obj({ group: S.str(), kind: S.str(), name: S.str({ minLength: 1 }), namespace: S.str(), port: S.int({ minimum: 1, maximum: 65535 }), weight: S.int({ minimum: 0, maximum: 1000000 }) }, ['name'], { 'x-kubernetes-preserve-unknown-fields': true });
  var PATH_MATCH = S.obj({ type: S.str({ enum: ['Exact', 'PathPrefix', 'RegularExpression'] }), value: S.str({ maxLength: 1024 }) }, [], { 'x-kubernetes-preserve-unknown-fields': true });
  var HEADER_MATCH = S.obj({ name: S.str({ minLength: 1 }), type: S.str({ enum: ['Exact', 'RegularExpression'] }), value: S.str() }, ['name', 'value']);
  var CONDITIONS = S.arr(S.open('Condition contains details for one aspect of the current state of this API Resource.'));

  function statusSchema(extra) { return S.obj(Object.assign({ conditions: CONDITIONS }, extra || {}), [], { 'x-kubernetes-preserve-unknown-fields': true }); }

  var CRDS = [
    { kind: 'GatewayClass', plural: 'gatewayclasses', short: ['gc'], scope: 'Cluster', versions: ['v1', 'v1beta1'],
      cols: [['Controller', '.spec.controllerName', 'string'], ['Accepted', '.status.conditions[?(@.type=="Accepted")].status', 'string'], ['Age', '.metadata.creationTimestamp', 'date'], ['Description', '.spec.description', 'string', 1]],
      spec: S.obj({ controllerName: S.str({ maxLength: 253, minLength: 1, pattern: '^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*\\/[A-Za-z0-9\\/\\-._~%!$&\'()*+,;=:]+$' }), description: S.str({ maxLength: 64 }), parametersRef: S.open('') }, ['controllerName'], { 'x-kubernetes-preserve-unknown-fields': true }),
      status: statusSchema({ supportedFeatures: S.arr(S.open('')) }),
      desc: 'GatewayClass describes a class of Gateways available to the user for creating\nGateway resources.' },
    { kind: 'Gateway', plural: 'gateways', short: ['gtw'], scope: 'Namespaced', versions: ['v1', 'v1beta1'],
      cols: [['Class', '.spec.gatewayClassName', 'string'], ['Address', '.status.addresses[*].value', 'string'], ['Programmed', '.status.conditions[?(@.type=="Programmed")].status', 'string'], ['Age', '.metadata.creationTimestamp', 'date']],
      spec: S.obj({
        gatewayClassName: S.str({ maxLength: 253, minLength: 1 }),
        listeners: S.arr(S.obj({ name: S.str({ maxLength: 253, minLength: 1, pattern: '^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$' }), hostname: S.str(), port: S.int({ minimum: 1, maximum: 65535 }), protocol: S.str({ maxLength: 255, minLength: 1, pattern: '^[a-zA-Z0-9]([-a-zA-Z0-9]*[a-zA-Z0-9])?$|[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*\\/[A-Za-z0-9]+$' }), tls: S.open(''), allowedRoutes: S.open('') }, ['name', 'port', 'protocol'], { 'x-kubernetes-preserve-unknown-fields': true }), { maxItems: 64, minItems: 1 }),
        addresses: S.arr(S.open('')), infrastructure: S.open(''),
      }, ['gatewayClassName', 'listeners'], { 'x-kubernetes-preserve-unknown-fields': true }),
      status: statusSchema({ addresses: S.arr(S.open('')), listeners: S.arr(S.open('')) }),
      desc: 'Gateway represents an instance of a service-traffic handling infrastructure\nby binding Listeners to a set of IP addresses.' },
    { kind: 'HTTPRoute', plural: 'httproutes', short: [], scope: 'Namespaced', versions: ['v1', 'v1beta1'],
      cols: [['Hostnames', '.spec.hostnames', 'string'], ['Age', '.metadata.creationTimestamp', 'date']],
      spec: S.obj({
        parentRefs: S.arr(PARENT_REF, { maxItems: 32 }), hostnames: S.arr(S.str({ maxLength: 253, minLength: 1, pattern: '^(\\*\\.)?[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$' }), { maxItems: 16 }),
        rules: S.arr(S.obj({ name: S.str(), matches: S.arr(S.obj({ path: PATH_MATCH, headers: S.arr(HEADER_MATCH), queryParams: S.arr(HEADER_MATCH), method: S.str({ enum: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'CONNECT', 'OPTIONS', 'TRACE', 'PATCH'] }) }, [], { 'x-kubernetes-preserve-unknown-fields': true }), { maxItems: 64 }), filters: S.arr(S.open('')), backendRefs: S.arr(BACKEND_REF), timeouts: S.open('') }, [], { 'x-kubernetes-preserve-unknown-fields': true }), { maxItems: 16 }),
      }, [], { 'x-kubernetes-preserve-unknown-fields': true }),
      status: statusSchema({ parents: S.arr(S.open('')) }),
      desc: 'HTTPRoute provides a way to route HTTP requests. This includes the capability\nto match requests by hostname, path, header, or query param. Filters can be\nused to specify additional processing steps. Backends specify where matching\nrequests should be routed.' },
    { kind: 'GRPCRoute', plural: 'grpcroutes', short: [], scope: 'Namespaced', versions: ['v1'],
      cols: [['Hostnames', '.spec.hostnames', 'string'], ['Age', '.metadata.creationTimestamp', 'date']],
      spec: S.obj({ parentRefs: S.arr(PARENT_REF), hostnames: S.arr(S.str()), rules: S.arr(S.open('')) }, [], { 'x-kubernetes-preserve-unknown-fields': true }),
      status: statusSchema({ parents: S.arr(S.open('')) }),
      desc: 'GRPCRoute provides a way to route gRPC requests. This includes the capability\nto match requests by hostname, gRPC service, gRPC method, or HTTP/2 header.' },
    { kind: 'ReferenceGrant', plural: 'referencegrants', short: ['refgrant'], scope: 'Namespaced', versions: ['v1beta1'], noStatus: true,
      cols: [['Age', '.metadata.creationTimestamp', 'date']],
      spec: S.obj({ from: S.arr(S.obj({ group: S.str(), kind: S.str(), namespace: S.str() }, ['group', 'kind', 'namespace']), { minItems: 1, maxItems: 16 }), to: S.arr(S.obj({ group: S.str(), kind: S.str(), name: S.str() }, ['group', 'kind']), { minItems: 1, maxItems: 16 }) }, ['from', 'to']),
      desc: 'ReferenceGrant identifies kinds of resources in other namespaces that are\ntrusted to reference the specified kinds of resources in the same namespace\nas the policy.' },
    { kind: 'BackendTLSPolicy', plural: 'backendtlspolicies', short: ['btlspolicy'], scope: 'Namespaced', versions: ['v1'],
      cols: [['Age', '.metadata.creationTimestamp', 'date']],
      spec: S.obj({ targetRefs: S.arr(S.open('')), validation: S.open(''), options: S.open('') }, ['targetRefs', 'validation'], { 'x-kubernetes-preserve-unknown-fields': true }),
      status: statusSchema({ ancestors: S.arr(S.open('')) }),
      desc: 'BackendTLSPolicy provides a way to configure how a Gateway\nconnects to a Backend via TLS.' },
  ];
  /* The remaining kinds. Experimental-channel kinds first, then the ones that graduated (ListenerSet, TCPRoute,
   * TLSRoute, UDPRoute). Which kinds, versions and served flags a release ships is in GW_RELEASES below
   * (read from the standard-install.yaml / experimental-install.yaml of each release). */
  var ROUTE_SPEC = S.obj({ parentRefs: S.arr(PARENT_REF, { maxItems: 32 }), hostnames: S.arr(S.str()), rules: S.arr(S.open('')) }, [], { 'x-kubernetes-preserve-unknown-fields': true });
  var MORE_CRDS = [
    { kind: 'ListenerSet', plural: 'listenersets', short: ['lset'], scope: 'Namespaced', cols: [['Accepted', '.status.conditions[?(@.type=="Accepted")].status', 'string'], ['Programmed', '.status.conditions[?(@.type=="Programmed")].status', 'string'], ['Age', '.metadata.creationTimestamp', 'date']], spec: S.obj({ parentRef: S.open(''), listeners: S.arr(S.open(''), { maxItems: 64, minItems: 1 }) }, ['parentRef', 'listeners'], { 'x-kubernetes-preserve-unknown-fields': true }), status: statusSchema({ listeners: S.arr(S.open('')) }), desc: 'ListenerSet defines a set of additional listeners to attach to an existing Gateway.\nThis resource provides a mechanism for users to add listeners to a Gateway without\nneeding to edit the Gateway itself.' },
    { kind: 'TLSRoute', plural: 'tlsroutes', short: [], scope: 'Namespaced', cols: [['Age', '.metadata.creationTimestamp', 'date']], spec: ROUTE_SPEC, status: statusSchema({ parents: S.arr(S.open('')) }), desc: 'The TLSRoute resource is similar to TCPRoute, but can be configured\nto match against TLS-specific metadata.' },
    { kind: 'TCPRoute', plural: 'tcproutes', short: [], scope: 'Namespaced', cols: [['Age', '.metadata.creationTimestamp', 'date']], spec: ROUTE_SPEC, status: statusSchema({ parents: S.arr(S.open('')) }), desc: 'TCPRoute provides a way to route TCP requests.' },
    { kind: 'UDPRoute', plural: 'udproutes', short: [], scope: 'Namespaced', cols: [['Age', '.metadata.creationTimestamp', 'date']], spec: ROUTE_SPEC, status: statusSchema({ parents: S.arr(S.open('')) }), desc: 'UDPRoute provides a way to route UDP traffic.' },
    { kind: 'XBackend', plural: 'xbackends', short: ['xbackend'], scope: 'Namespaced', group: 'gateway.networking.x-k8s.io', cols: [['Age', '.metadata.creationTimestamp', 'date']], spec: S.open(''), status: statusSchema({}), desc: 'XBackend describes a destination that a Gateway can route traffic to.' },
    { kind: 'XBackendTrafficPolicy', plural: 'xbackendtrafficpolicies', short: ['xbtrafficpolicy'], scope: 'Namespaced', group: 'gateway.networking.x-k8s.io', policy: 'Direct', cols: [['Age', '.metadata.creationTimestamp', 'date']], spec: S.open(''), status: statusSchema({ ancestors: S.arr(S.open('')) }), desc: 'XBackendTrafficPolicy defines the configuration for how traffic to a\ntarget backend should be handled.' },
    { kind: 'XMesh', plural: 'xmeshes', short: ['mesh'], scope: 'Cluster', group: 'gateway.networking.x-k8s.io', cols: [['Accepted', '.status.conditions[?(@.type=="Accepted")].status', 'string'], ['Age', '.metadata.creationTimestamp', 'date']], spec: S.open(''), status: statusSchema({}), desc: 'XMesh defines mesh-wide characteristics of a GAMMA-compliant service mesh.' },
    { kind: 'XTelemetryPolicy', plural: 'xtelemetrypolicies', short: ['xtelemetrypolicy'], scope: 'Namespaced', group: 'gateway.networking.x-k8s.io', policy: 'Direct', cols: [['Age', '.metadata.creationTimestamp', 'date']], spec: S.open(''), status: statusSchema({ ancestors: S.arr(S.open('')) }), desc: 'XTelemetryPolicy defines how telemetry is collected for the targeted resources.' },
    { kind: 'XListenerSet', plural: 'xlistenersets', short: ['lset'], scope: 'Namespaced', group: 'gateway.networking.x-k8s.io', cols: [['Accepted', '.status.conditions[?(@.type=="Accepted")].status', 'string'], ['Programmed', '.status.conditions[?(@.type=="Programmed")].status', 'string'], ['Age', '.metadata.creationTimestamp', 'date']], spec: S.open(''), status: statusSchema({}), desc: 'XListenerSet defines a set of additional listeners to attach to an existing Gateway.' },
  ];
  var BY_PLURAL = {};
  CRDS.concat(MORE_CRDS).forEach(function (d) { BY_PLURAL[d.plural] = d; });
  BY_PLURAL.xlistenersets.group = 'gateway.networking.x-k8s.io';
  // The gateway.networking.k8s.io group is the default; BackendTLSPolicy is a direct policy attachment.
  BY_PLURAL.backendtlspolicies.policy = 'Direct';

  /* Per release family: the CRDs of standard-install.yaml and experimental-install.yaml.
   * Version tokens: `*` storage version, `~` deprecated, `!` not served in the standard channel. */
  var STD_V17 = 'backendtlspolicies:v1*,v1alpha3~!|gatewayclasses:v1*,v1beta1|gateways:v1*,v1beta1|grpcroutes:v1*|httproutes:v1*,v1beta1|listenersets:v1*|referencegrants:v1,v1beta1*|tcproutes:v1*,v1alpha2~!|tlsroutes:v1*,v1alpha2~!,v1alpha3~!|udproutes:v1*,v1alpha2~!';
  var GW_RELEASES = {
    '1.7': { approved: 5371, vapFloor: 'v1.7.0', std: STD_V17, expExtra: 'xbackends:v1alpha1*|xbackendtrafficpolicies:v1alpha1*|xmeshes:v1alpha1*|xtelemetrypolicies:v1alpha1*' },
    '1.6': { approved: 4530, vapFloor: 'v1.5.0', std: STD_V17, expExtra: 'xbackends:v1alpha1*|xbackendtrafficpolicies:v1alpha1*|xmeshes:v1alpha1*' },
    '1.5': { approved: 4530, vapFloor: 'v1.5.0', std: 'backendtlspolicies:v1*,v1alpha3~!|gatewayclasses:v1*,v1beta1|gateways:v1*,v1beta1|grpcroutes:v1*|httproutes:v1*,v1beta1|listenersets:v1*|referencegrants:v1,v1beta1*|tlsroutes:v1*,v1alpha2~!,v1alpha3~!',
      expOnly: 'tcproutes:v1alpha2*|udproutes:v1alpha2*', expExtra: 'xbackendtrafficpolicies:v1alpha1*|xmeshes:v1alpha1*' },
    '1.4': { approved: 3328, std: 'backendtlspolicies:v1*,v1alpha3~!|gatewayclasses:v1*,v1beta1|gateways:v1*,v1beta1|grpcroutes:v1*|httproutes:v1*,v1beta1|referencegrants:v1beta1*',
      expOnly: 'tcproutes:v1alpha2*|tlsroutes:v1alpha2,v1alpha3*|udproutes:v1alpha2*', expExtra: 'xbackendtrafficpolicies:v1alpha1*|xlistenersets:v1alpha1*|xmeshes:v1alpha1*', year: 2025 },
    '1.3': { approved: 3328, std: 'gatewayclasses:v1*,v1beta1|gateways:v1*,v1beta1|grpcroutes:v1*|httproutes:v1*,v1beta1|referencegrants:v1beta1*',
      expOnly: 'backendtlspolicies:v1alpha3*|tcproutes:v1alpha2*|tlsroutes:v1alpha2*|udproutes:v1alpha2*', expExtra: 'xbackendtrafficpolicies:v1alpha1*|xlistenersets:v1alpha1*', year: 2025 },
  };
  GW_RELEASES['1.7'].expOnly = ''; GW_RELEASES['1.6'].expOnly = '';

  function parseGwVersion(v) {
    var m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(String(v || ''));
    return m ? { major: +m[1], minor: +m[2], patch: +m[3] } : null;
  }
  /* Releases that exist: v1.3.0 and later (the simulator knows no release past the one in KS.versions + 9 patches). */
  function gwKnownVersion(v) {
    var p = parseGwVersion(v), cur = parseGwVersion(GW_VERSION);
    if (!p || p.major !== 1 || p.minor < 3) return false;
    if (p.minor > cur.minor || (p.minor === cur.minor && p.patch > Math.max(cur.patch, 9))) return false;
    return p.patch <= 9;
  }
  function gwRelease(v) {
    var p = parseGwVersion(v), key = '1.' + Math.min(p.minor, 7);
    return GW_RELEASES[key];
  }
  function parseSpecList(s) {
    return (s || '').split('|').filter(Boolean).map(function (e) {
      var kv = e.split(':');
      return { plural: kv[0], versions: kv[1].split(',').map(function (t) { return { name: t.replace(/[*~!]/g, ''), storage: /\*/.test(t), deprecated: /~/.test(t), noServeStd: /!/.test(t) }; }) };
    });
  }

  function crdObject(d, channel, version, vspec, rel) {
    var group = d.group || GW_GROUP;
    var props = { apiVersion: S.str(), kind: S.str(), metadata: { type: 'object' }, spec: d.spec };
    if (!d.noStatus) props.status = d.status;
    var schema = { openAPIV3Schema: { description: d.desc, type: 'object', properties: props, required: d.kind === 'GatewayClass' || d.kind === 'Gateway' || d.kind === 'HTTPRoute' || d.kind === 'GRPCRoute' || d.kind === 'ReferenceGrant' ? ['spec'] : undefined } };
    if (!schema.openAPIV3Schema.required) delete schema.openAPIV3Schema.required;
    var versions = vspec.versions.map(function (v) {
      var out = {};
      if (!v.deprecated) out.additionalPrinterColumns = d.cols.map(function (c) { var o = { jsonPath: c[1], name: c[0], type: c[2] }; if (c[3]) o.priority = c[3]; return o; });
      else if (d.plural === 'tlsroutes' || d.plural === 'tcproutes' || d.plural === 'udproutes') out.additionalPrinterColumns = d.cols.map(function (c) { return { jsonPath: c[1], name: c[0], type: c[2] }; });
      if (v.deprecated) { out.deprecated = true; out.deprecationWarning = 'The ' + v.name + ' version of ' + d.kind + ' has been deprecated and will be removed in a future release of the API. Please upgrade to v1.'; }
      out.name = v.name; out.schema = U().clone(schema);
      out.served = !(channel === 'standard' && v.noServeStd); out.storage = v.storage;
      if (!d.noStatus) out.subresources = { status: {} };
      return out;
    });
    var meta = { annotations: { 'api-approved.kubernetes.io': 'https://github.com/kubernetes-sigs/gateway-api/pull/' + rel.approved, 'gateway.networking.k8s.io/bundle-version': version, 'gateway.networking.k8s.io/channel': channel }, name: d.plural + '.' + group };
    if (d.policy) meta.labels = { 'gateway.networking.k8s.io/policy': d.policy };
    return {
      apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition', metadata: meta,
      spec: { group: group, names: { categories: ['gateway-api'], kind: d.kind, listKind: d.kind + 'List', plural: d.plural, shortNames: d.short.length ? d.short : undefined, singular: d.kind.toLowerCase() }, scope: d.scope, versions: versions },
    };
  }

  /* The ValidatingAdmissionPolicy "safe-upgrades" that standard-install.yaml and experimental-install.yaml ship
   * from v1.5.0 on (taken from the v1.6.1 and v1.7.0 files). */
  var VAP_MSG_CHANNEL = 'Installing experimental CRDs on top of standard channel CRDs is prohibited by default. Uninstall ValidatingAdmissionPolicy safe-upgrades.gateway.networking.k8s.io to install experimental CRDs on top of standard channel CRDs.';
  var VAP_CHANNEL_EXPR = 'object.spec.group != \'gateway.networking.k8s.io\' || oldObject == null || ( has(object.metadata.annotations) && object.metadata.annotations.exists(k, k == \'gateway.networking.k8s.io/channel\') && object.metadata.annotations[\'gateway.networking.k8s.io/channel\'] == \'standard\' ) || ( oldObject != null && has(oldObject.metadata.annotations) && oldObject.metadata.annotations.exists(k, k == \'gateway.networking.k8s.io/channel\') && oldObject.metadata.annotations[\'gateway.networking.k8s.io/channel\'] == \'experimental\' )';
  function vapVersionExpr(floor) {
    var below = parseGwVersion(floor).minor - 1;
    if (floor === 'v1.5.0') return 'object.spec.group != \'gateway.networking.k8s.io\' || (has(object.metadata.annotations) && object.metadata.annotations.exists(k, k == \'gateway.networking.k8s.io/bundle-version\') && ( matches(object.metadata.annotations[\'gateway.networking.k8s.io/bundle-version\'], \'-(rc)\') || ( !matches(object.metadata.annotations[\'gateway.networking.k8s.io/bundle-version\'], \'v1.[0-' + below + '].\\\\d+\') && !matches(object.metadata.annotations[\'gateway.networking.k8s.io/bundle-version\'], \'v0\') ) ))';
    return 'object.spec.group != \'gateway.networking.k8s.io\' || (has(object.metadata.annotations) && object.metadata.annotations.exists(k, k == \'gateway.networking.k8s.io/bundle-version\') && !matches(object.metadata.annotations[\'gateway.networking.k8s.io/bundle-version\'], \'v1.[0-' + below + '].\\\\d+\') && !matches(object.metadata.annotations[\'gateway.networking.k8s.io/bundle-version\'], \'v0\'))';
  }
  function safeUpgradesPolicy(version, floor) {
    var ann = { 'gateway.networking.k8s.io/bundle-version': version, 'gateway.networking.k8s.io/channel': 'standard' };
    return [
      { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicy', metadata: { annotations: ann, name: 'safe-upgrades.gateway.networking.k8s.io' },
        spec: { failurePolicy: 'Fail', matchConstraints: { resourceRules: [{ apiGroups: ['apiextensions.k8s.io'], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['*'] }] },
          validations: [{ expression: VAP_CHANNEL_EXPR, message: VAP_MSG_CHANNEL, reason: 'Invalid' },
            { expression: vapVersionExpr(floor), message: 'Installing CRDs with version before ' + floor + ' is prohibited by default. Uninstall ValidatingAdmissionPolicy safe-upgrades.gateway.networking.k8s.io to install older versions.', reason: 'Invalid' }] } },
      { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicyBinding', metadata: { annotations: ann, name: 'safe-upgrades.gateway.networking.k8s.io' },
        spec: { policyName: 'safe-upgrades.gateway.networking.k8s.io', validationActions: ['Deny'], matchResources: { resourceRules: [{ apiGroups: ['apiextensions.k8s.io'], apiVersions: ['v1'], resources: ['customresourcedefinitions'], operations: ['CREATE', 'UPDATE'] }] } } },
    ];
  }

  function gwHeader(channel, rel) {
    var year = rel.year ? rel.year + ' ' : '';
    return '# Copyright ' + year + 'The Kubernetes Authors.\n#\n# Licensed under the Apache License, Version 2.0 (the "License");\n# you may not use this file except in compliance with the License.\n# You may obtain a copy of the License at\n#\n#     http://www.apache.org/licenses/LICENSE-2.0\n#\n# Unless required by applicable law or agreed to in writing, software\n# distributed under the License is distributed on an "AS IS" BASIS,\n# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.\n# See the License for the specific language governing permissions and\n# limitations under the License.\n\n#\n# Gateway API ' + (channel === 'experimental' ? 'Experimental' : 'Standard') + ' channel install\n#\n';
  }
  var cache = {};
  /* installYaml(channel[, version]): the text of <version>/<channel>-install.yaml (default: KS.versions.gatewayApi). */
  function installYaml(channel, version) {
    version = version || GW_VERSION;
    var ck = channel + '@' + version;
    if (cache[ck]) return cache[ck];
    var rel = gwRelease(version);
    var list = parseSpecList(rel.std);
    if (channel === 'experimental') list = list.concat(parseSpecList(rel.expOnly), parseSpecList(rel.expExtra)).filter(function (e, i, a) { return a.findIndex(function (x) { return x.plural === e.plural; }) === i; });
    // experimental release families replace some standard entries (e.g. TLSRoute at v1alpha3 in v1.4)
    if (channel === 'experimental') {
      var over = parseSpecList(rel.expOnly);
      list = list.map(function (e) { return over.filter(function (o) { return o.plural === e.plural; })[0] || e; });
    }
    list.sort(function (a, b) {
      var ga = BY_PLURAL[a.plural].group ? 1 : 0, gb = BY_PLURAL[b.plural].group ? 1 : 0;
      return ga !== gb ? ga - gb : a.plural < b.plural ? -1 : 1;
    });
    var docs = list.map(function (e) {
      var d = BY_PLURAL[e.plural];
      var path = 'config/crd/' + channel + '/' + (d.group || GW_GROUP) + '_' + d.plural + '.yaml';
      return '---\n#\n# ' + path + '\n#\n' + KS.yaml.stringify(JSON.parse(JSON.stringify(crdObject(d, channel, version, e, rel)))).replace(/\n$/, '');
    });
    var p = parseGwVersion(version);
    if (p.minor >= 5) {
      var vap = safeUpgradesPolicy(version, rel.vapFloor);
      docs.push('---\n#\n# config/crd/' + channel + '/gateway.networking.k8s.io_vap_safeupgrades.yaml\n#\n' + KS.yaml.stringify(vap[0]).replace(/\n$/, ''));
      docs.push('---\n' + KS.yaml.stringify(vap[1]).replace(/\n$/, ''));
    }
    cache[ck] = gwHeader(channel, rel) + docs.join('\n') + '\n';
    return cache[ck];
  }

  /* kubectl fetches https://github.com/kubernetes-sigs/gateway-api/releases/download/vX.Y.Z/{standard,experimental}-install.yaml:
   * any release the simulator knows resolves, not just the default one. */
  var GW_URL_RE = /^https:\/\/github\.com\/kubernetes-sigs\/gateway-api\/releases\/(?:download\/(v\d+\.\d+\.\d+)|latest\/download)\/(standard|experimental)-install\.yaml$/;
  function addRemotePattern(re, fn) {
    var r = KS.remote;
    if (!r || r.__patterns === undefined) {
      var fetch0 = r.fetch, has0 = r.has;
      r.__patterns = [];
      r.fetch = function (url) {
        for (var i = 0; i < r.__patterns.length; i++) { var m = r.__patterns[i].re.exec(url); if (m) { var out = r.__patterns[i].fn(url, m); if (out != null) return out; } }
        return fetch0.call(r, url);
      };
      r.has = function (url) {
        for (var i = 0; i < r.__patterns.length; i++) { var m = r.__patterns[i].re.exec(url); if (m && r.__patterns[i].fn(url, m, true)) return true; }
        return has0.call(r, url);
      };
    }
    r.__patterns.push({ re: re, fn: fn });
  }
  addRemotePattern(GW_URL_RE, function (url, m, probe) {
    var v = m[1] || GW_VERSION;
    if (!gwKnownVersion(v)) return null;
    return probe ? true : installYaml(m[2], v);
  });

  /* =====================================================================
   * Traefik chart
   * ===================================================================== */

  /* Chart versions from Artifact Hub (traefik/traefik), newest first, with the appVersion each ships. */
  var TRAEFIK_APP = { '43.1.0': 'v3.8.0', '43.0.1': 'v3.8.0', '43.0.0': 'v3.8.0', '42.4.3': 'v3.7.20', '42.4.2': 'v3.7.19', '42.4.1': 'v3.7.19', '42.4.0': 'v3.7.18', '42.3.2': 'v3.7.17', '42.3.1': 'v3.7.17', '42.3.0': 'v3.7.17', '42.2.0': 'v3.7.16', '42.1.3': 'v3.7.16', '42.1.2': 'v3.7.16', '42.1.1': 'v3.7.16', '42.1.0': 'v3.7.15', '42.0.0': 'v3.7.14', '41.7.1': 'v3.7.14', '41.7.0': 'v3.7.14', '41.6.1': 'v3.7.13', '41.6.0': 'v3.7.13', '41.5.0': 'v3.7.13', '41.4.0': 'v3.7.12', '41.3.0': 'v3.7.11', '41.2.0': 'v3.7.10', '41.1.1': 'v3.7.9', '37.4.0': 'v3.6.2', '37.3.0': 'v3.6.1', '36.3.0': 'v3.4.3', '35.4.0': 'v3.4.1', '34.5.0': 'v3.3.5', '34.4.1': 'v3.3.4', '34.4.0': 'v3.3.4', '34.3.0': 'v3.3.3', '33.2.1': 'v3.2.2' };
  var TRAEFIK_CODENAME = { '3.2': 'munster', '3.3': 'saintnectaire', '3.4': 'chaource', '3.5': 'chabichou', '3.6': 'ramequin', '3.7': 'ramequin', '3.8': 'ramequin' };

  /* values.yaml of chart traefik 43.1.0, verbatim (helm show values traefik/traefik --version 43.1.0). */
  var TRAEFIK_VALUES = [
    "# Default values for Traefik",
    "# This is a YAML-formatted file.",
    "# Declare variables to be passed into templates",
    "",
    "image:  # @schema additionalProperties: false",
    "  # -- Traefik image host registry. Defaults to `global.imageRegistry` when set, otherwise `docker.io` for Traefik Proxy and `ghcr.io` for Traefik Hub (when `hub.enabled` is true).",
    "  registry:  # @schema type:[string, null]",
    "  # -- Traefik image repository. Defaults to `traefik` for Traefik Proxy and `traefik/traefik-hub` for Traefik Hub (when `hub.enabled` is true).",
    "  repository:  # @schema type:[string, null]",
    "  # -- defaults to appVersion. It's used for version checking, even prefixed with experimental- or latest-.",
    "  # To pin by digest, prefer `image.digest`. A `<version>@<digest>` combo is also accepted here; in that case the digest is what Kubernetes verifies and the version is informational (and can drift from the underlying image).",
    "  tag:  # @schema type:[string, null]",
    "  # -- Traefik image digest (e.g. `sha256:abc...`). When set, takes precedence over `tag`. Set `versionOverride` alongside it so the chart's version-checking logic knows the version (it cannot be derived from the digest).",
    "  digest:  # @schema type:[string, null]; pattern:^sha256:[a-f0-9]{64}$",
    "  # -- Traefik image pull policy",
    "  pullPolicy: IfNotPresent",
    "",
    "# -- Pull secrets for fetching traefik container image when `deployment.imagePullSecrets` is empty",
    "imagePullSecrets: []",
    "",
    "# -- Add additional label to all resources",
    "commonLabels: {}",
    "",
    "deployment:",
    "  # -- Enable deployment",
    "  enabled: true",
    "  # -- Deployment or DaemonSet",
    "  kind: Deployment",
    "  # -- Number of pods of the deployment (only applies when kind == Deployment).",
    "  # Set to null to omit spec.replicas, e.g. when an external controller (HPA/KEDA) owns scaling.",
    "  replicas: 1  # @schema type:[integer, null];minimum:0",
    "  # -- (int) Number of old history to retain to allow rollback (If not set, default Kubernetes value is set to 10)",
    "  revisionHistoryLimit:  # @schema type:[integer, null];minimum:0",
    "  # -- Amount of time (in seconds) before Kubernetes will send the SIGKILL signal if Traefik does not shut down",
    "  terminationGracePeriodSeconds: 60",
    "  # -- The minimum number of seconds Traefik needs to be up and running before the DaemonSet/Deployment controller considers it available",
    "  minReadySeconds: 0",
    "  # -- (string/int) Override the liveness/readiness port. This is useful to integrate traefik",
    "  # with an external Load Balancer that performs healthchecks.",
    "  # @default -- `ports.traefik.port`",
    "  healthchecksPort:  # @schema type:[string, integer, null]; minimum:0",
    "  # -- Override the liveness/readiness host. Useful for getting ping to respond on non-default entryPoint.",
    "  # @default -- `ports.traefik.hostIP` when `hostNetwork` is enabled and set, otherwise Pod IP",
    "  healthchecksHost: \"\"",
    "  # -- Override the liveness/readiness scheme. Useful for getting ping to",
    "  # respond on websecure entryPoint.",
    "  healthchecksScheme:   # @schema enum:[HTTP, HTTPS, null]; type:[string, null]; default: HTTP",
    "  # -- Override the readiness path.",
    "  # @default -- `/ping`",
    "  readinessPath: \"\"",
    "  # -- Override the liveness path.",
    "  # @default -- `/ping`",
    "  livenessPath: \"\"",
    "  # -- Additional deployment annotations (e.g. for jaeger-operator sidecar injection)",
    "  annotations: {}",
    "  # -- Additional deployment labels (e.g. for filtering deployment by custom labels)",
    "  labels: {}",
    "  # -- Additional pod annotations (e.g. for mesh injection or prometheus scraping)",
    "  # It supports templating. One can set it with values like traefik/name: '{{ template \"traefik.name\" . }}'",
    "  podAnnotations: {}",
    "  # -- Additional Pod labels (e.g. for filtering Pod by custom labels)",
    "  # It supports templating. One can set it with values like traefik/name: '{{ template \"traefik.name\" . }}'",
    "  podLabels: {}",
    "  # -- Additional containers (e.g. for metric offloading sidecars)",
    "  additionalContainers: []",
    "  # https://docs.datadoghq.com/developers/dogstatsd/unix_socket/?tab=host",
    "  # - name: socat-proxy",
    "  #   image: alpine/socat:1.0.5",
    "  #   args: [\"-s\", \"-u\", \"udp-recv:8125\", \"unix-sendto:/socket/socket\"]",
    "  #   volumeMounts:",
    "  #     - name: dsdsocket",
    "  #       mountPath: /socket",
    "  # -- Additional volumes available for use with initContainers and additionalContainers.",
    "  # It supports templating. One can set it with values like name: '{{ .Release.Name }}-config'",
    "  additionalVolumes: []",
    "  # - name: dsdsocket",
    "  #   hostPath:",
    "  #     path: /var/run/statsd-exporter",
    "  # -- Additional initContainers (e.g. for setting file permission as shown below)",
    "  initContainers: []",
    "  # The \"volume-permissions\" init container is required if you run into permission issues.",
    "  # Related issue: https://github.com/traefik/traefik-helm-chart/issues/396",
    "  # - name: volume-permissions",
    "  #   image: busybox:latest",
    "  #   command: [\"sh\", \"-c\", \"touch /data/acme.json; chmod -v 600 /data/acme.json\"]",
    "  #   volumeMounts:",
    "  #     - name: data",
    "  #       mountPath: /data",
    "  # -- Use process namespace sharing",
    "  shareProcessNamespace: false",
    "  # -- (bool) Whether to use the host user namespace. Setting this to false enables user namespaces,",
    "  # which can improve security by isolating the pod's users from the host.",
    "  # See https://kubernetes.io/docs/concepts/workloads/pods/user-namespaces/",
    "  # @default -- unset (inherits cluster default)",
    "  hostUsers:  # @schema type:[boolean, null]",
    "  # -- Custom pod DNS policy. Apply if `hostNetwork: true`",
    "  dnsPolicy: \"\"",
    "  # -- Custom pod [DNS config](https://kubernetes.io/docs/reference/generated/kubernetes-api/v1.30/#poddnsconfig-v1-core)",
    "  dnsConfig: {}",
    "  # -- Custom [host aliases](https://kubernetes.io/docs/tasks/network/customize-hosts-file-for-pods/)",
    "  hostAliases: []",
    "  # -- Pull secrets for fetching traefik container image. Takes precedence over `imagePullSecrets` and `global.imagePullSecrets`",
    "  imagePullSecrets: []",
    "  # -- Pod lifecycle actions",
    "  lifecycle: {}",
    "  # preStop:",
    "  #   sleep:",
    "  #     seconds: 20",
    "  # postStart:",
    "  #   httpGet:",
    "  #     path: /ping",
    "  #     port: 8080",
    "  #     host: localhost",
    "  #     scheme: HTTP",
    "  # -- Set a runtimeClassName on pod",
    "  runtimeClassName: \"\"",
    "  # -- Percentage of memory limit to set for GOMEMLIMIT, set as decimal (0.9 = 90%, 0.95 = 95% etc). Only takes effect when resources.limits.memory is set. Set to 0 to disable (e.g. when using VPA or setting it via env)",
    "  goMemLimitPercentage: 0.9",
    "  tmpVolume:",
    "    # -- [EmptyDir](https://kubernetes.io/docs/concepts/storage/volumes/#emptydir) options for the tmp volume.",
    "    emptyDir: {}",
    "",
    "# -- [Pod Disruption Budget](https://kubernetes.io/docs/reference/kubernetes-api/policy-resources/pod-disruption-budget-v1/)",
    "# @default -- See _values.yaml_",
    "podDisruptionBudget:  # @schema additionalProperties: false",
    "  enabled: false",
    "  # -- (string/int) Maximum number or percentage of pods that can be unavailable.",
    "  maxUnavailable:  # @schema type:[string, integer, null];minimum:0",
    "  # -- (string/int) Minimum number or percentage of pods that must stay available.",
    "  minAvailable:    # @schema type:[string, integer, null];minimum:0",
    "  # -- Set [unhealthy pod eviction policy](https://kubernetes.io/docs/tasks/run-application/configure-pdb/#unhealthy-pod-eviction-policy). When unset, Kubernetes uses IfHealthyBudget.",
    "  unhealthyPodEvictionPolicy:  # @schema enum:[IfHealthyBudget, AlwaysAllow, null]; type:[string, null]",
    "",
    "ingressClass:  # @schema additionalProperties: false",
    "  # -- Create a default IngressClass for Traefik",
    "  enabled: true",
    "  isDefaultClass: true",
    "  name: \"\"",
    "",
    "core:  # @schema additionalProperties: false",
    "  # -- Can be used to use globally v2 router syntax. Deprecated since v3.4 /!\\.",
    "  # See https://doc.traefik.io/traefik/v3.0/migration/v2-to-v3/#new-v3-syntax-notable-changes",
    "  defaultRuleSyntax: \"\"",
    "  # -- Disables the unsafe fallback to default TLS options on conflict, mitigating [GHSA-g55h-rg46-x9c5](https://github.com/traefik/traefik/security/advisories/GHSA-g55h-rg46-x9c5). Requires traefik v3.7.11+.",
    "  strictTLSOptions: false",
    "",
    "# Traefik experimental features",
    "experimental:",
    "  # -- Defines whether all plugins must be loaded successfully for Traefik to start",
    "  abortOnPluginFailure: false",
    "  fastProxy:",
    "    # -- Enables the FastProxy implementation.",
    "    enabled: false",
    "    # -- Enable debug mode for the FastProxy implementation.",
    "    debug: false",
    "  kubernetesGateway:",
    "    # -- Enable traefik experimental GatewayClass CRD",
    "    enabled: false",
    "  # -- Enable experimental plugins",
    "  plugins: {}",
    "  # -- Enable experimental local plugins",
    "  localPlugins: {}",
    "  # -- Enable OTLP logging experimental feature.",
    "  otlpLogs: false",
    "  # -- Enable Knative provider experimental feature.",
    "  knative: false",
    "",
    "gateway:",
    "  # -- When providers.kubernetesGateway.enabled, deploy a default gateway",
    "  enabled: true",
    "  # -- Set a custom name to gateway",
    "  name: \"\"",
    "  # -- By default, Gateway is created in the same `Namespace` as Traefik.",
    "  namespace: \"\"",
    "  # -- Additional gateway annotations (e.g. for cert-manager.io/issuer)",
    "  annotations: {}",
    "  # -- [Infrastructure](https://kubernetes.io/blog/2023/11/28/gateway-api-ga/#gateway-infrastructure-labels)",
    "  infrastructure: {}",
    "  # -- Configure this Gateway as a [Default Gateway](https://kubernetes.io/blog/2025/11/06/gateway-api-v1-4/#introducing-default-gateways)",
    "  # by setting the `defaultScope` field (e.g. `All` or `Namespace`).",
    "  defaultScope:  # @schema enum:[\"All\", \"None\", null]; type:[string, null]; default: null",
    "  # -- Namespaces allowed to attach [ListenerSets](https://gateway-api.sigs.k8s.io/guides/user-guides/listener-set/) to this Gateway (Traefik >= v3.8).",
    "  # The Gateway API default (`from: None`) rejects every ListenerSet. See [AllowedListeners](https://gateway-api.sigs.k8s.io/reference/api-spec/1.7/spec/#allowedlisteners).",
    "  allowedListeners:  # @schema type:[object, null]",
    "  listeners:",
    "    web:",
    "      # -- Port is the network port. Multiple listeners may use the same port, subject to the Listener compatibility rules.",
    "      # The port must match a port declared in ports section.",
    "      port: 8000",
    "      # -- Optional hostname. See [Hostname](https://gateway-api.sigs.k8s.io/reference/api-spec/1.7/spec/#hostname)",
    "      hostname: \"\"",
    "      # Specify expected protocol on this listener. See [ProtocolType](https://gateway-api.sigs.k8s.io/reference/api-spec/1.7/spec/#protocoltype)",
    "      protocol: HTTP",
    "      # -- (object) Routes are restricted to namespace of the gateway [by default](https://gateway-api.sigs.k8s.io/reference/api-spec/1.7/spec/#fromnamespaces)",
    "      namespacePolicy:  # @schema type:[object, null]",
    "    # websecure listener is disabled by default because certificateRefs needs to be added,",
    "    # or you may specify TLS protocol with Passthrough mode.",
    "    # websecure:",
    "    #   # -- Port is the network port. Multiple listeners may use the same port, subject to the Listener compatibility rules.",
    "    #   # The port must match a port declared in ports section.",
    "    #   port: 8443",
    "    #   # -- Optional hostname. See [Hostname](https://gateway-api.sigs.k8s.io/reference/api-spec/1.7/spec/#hostname)",
    "    #   hostname:",
    "    #   # Specify expected protocol on this listener See [ProtocolType](https://gateway-api.sigs.k8s.io/reference/api-spec/1.7/spec/#protocoltype)",
    "    #   protocol: HTTPS",
    "    #   # -- Routes are restricted to namespace of the gateway [by default](https://gateway-api.sigs.k8s.io/reference/api-spec/1.7/spec/#fromnamespaces)",
    "    #   namespacePolicy:",
    "    #   # -- Add certificates for TLS or HTTPS protocols. See [GatewayTLSConfig](https://gateway-api.sigs.k8s.io/reference/api-spec/1.7/spec/#gatewaytlsconfig)",
    "    #   certificateRefs:",
    "    #   # -- TLS behavior for the TLS session initiated by the client. See [TLSModeType](https://gateway-api.sigs.k8s.io/reference/api-spec/1.7/spec/#tlsmodetype).",
    "    #   mode:",
    "",
    "gatewayClass:  # @schema additionalProperties: false",
    "  # -- When providers.kubernetesGateway.enabled and gateway.enabled, deploy a default gatewayClass",
    "  enabled: true",
    "  # -- Set a custom name to GatewayClass",
    "  name: \"\"",
    "  # -- Additional gatewayClass labels (e.g. for filtering gateway objects by custom labels)",
    "  labels: {}",
    "",
    "api:  # @schema additionalProperties: false",
    "  # -- Enable the dashboard",
    "  dashboard: true",
    "  # -- Custom name for the dashboard.",
    "  dashboardName: \"\"  # @schema type:[string, null]",
    "  # -- (bool) Disable the advertisement from the dashboard.",
    "  disableDashboardAd:  # @schema type:[boolean, null]",
    "  # -- (bool) Enable the insecure API (HTTP)",
    "  insecure:  # @schema type:[boolean, null]",
    "  # -- (bool) Enable the debug API",
    "  debug:  # @schema type:[boolean, null]",
    "  # -- Configure API basePath",
    "  basePath: \"\"  # @schema type:[string, null]; default: \"/\"",
    "",
    "# -- Only dashboard & healthcheck IngressRoute are supported.",
    "# It's recommended to create workloads CR outside of this Chart.",
    "# @default -- See _values.yaml_",
    "ingressRoute:",
    "  dashboard:",
    "    # -- Create an IngressRoute for the dashboard",
    "    enabled: false",
    "    # -- Additional ingressRoute annotations (e.g. for kubernetes.io/ingress.class)",
    "    annotations: {}",
    "    # -- Additional ingressRoute labels (e.g. for filtering IngressRoute by custom labels)",
    "    labels: {}",
    "    # -- The router match rule used for the dashboard ingressRoute",
    "    matchRule: PathPrefix(`/dashboard`) || PathPrefix(`/api`)",
    "    # -- The internal service used for the dashboard ingressRoute",
    "    # @default -- api@internal",
    "    services:",
    "      - name: api@internal",
    "        kind: TraefikService",
    "    # -- Specify the allowed entrypoints to use for the dashboard ingress route, (e.g. traefik, web, websecure).",
    "    # By default, it's using traefik entrypoint, which is not exposed.",
    "    # /!\\ Do not expose your dashboard without any protection over the internet /!\\",
    "    entryPoints: [\"traefik\"]",
    "    # -- Additional ingressRoute middlewares (e.g. for authentication)",
    "    middlewares: []",
    "    # -- TLS options (e.g. secret containing certificate)",
    "    tls: {}",
    "  healthcheck:",
    "    # -- Create an IngressRoute for the healthcheck probe",
    "    enabled: false",
    "    # -- Additional ingressRoute annotations (e.g. for kubernetes.io/ingress.class)",
    "    annotations: {}",
    "    # -- Additional ingressRoute labels (e.g. for filtering IngressRoute by custom labels)",
    "    labels: {}",
    "    # -- The router match rule used for the healthcheck ingressRoute",
    "    matchRule: PathPrefix(`/ping`)",
    "    # -- The internal service used for the healthcheck ingressRoute",
    "    # @default -- ping@internal",
    "    services:",
    "      - name: ping@internal",
    "        kind: TraefikService",
    "    # -- Specify the allowed entrypoints to use for the healthcheck ingress route, (e.g. traefik, web, websecure).",
    "    # By default, it's using traefik entrypoint, which is not exposed.",
    "    entryPoints: [\"traefik\"]",
    "    # -- Additional ingressRoute middlewares (e.g. for authentication)",
    "    middlewares: []",
    "    # -- TLS options (e.g. secret containing certificate)",
    "    tls: {}",
    "",
    "updateStrategy:  # @schema additionalProperties: false",
    "  # -- Customize updateStrategy of Deployment or DaemonSet",
    "  type: RollingUpdate",
    "  rollingUpdate:",
    "    maxUnavailable: 0  # @schema type:[integer, string, null]",
    "    maxSurge: 1        # @schema type:[integer, string, null]",
    "",
    "readinessProbe:  # @schema additionalProperties: false",
    "  # -- The number of consecutive failures allowed before considering the probe as failed.",
    "  failureThreshold: 1",
    "  # -- The number of seconds to wait before starting the first probe.",
    "  initialDelaySeconds: 2",
    "  # -- The number of seconds to wait between consecutive probes.",
    "  periodSeconds: 10",
    "  # -- The minimum consecutive successes required to consider the probe successful.",
    "  successThreshold: 1",
    "  # -- The number of seconds to wait for a probe response before considering it as failed.",
    "  timeoutSeconds: 2",
    "livenessProbe:  # @schema additionalProperties: false",
    "  # -- The number of consecutive failures allowed before considering the probe as failed.",
    "  failureThreshold: 3",
    "  # -- The number of seconds to wait before starting the first probe.",
    "  initialDelaySeconds: 2",
    "  # -- The number of seconds to wait between consecutive probes.",
    "  periodSeconds: 10",
    "  # -- The minimum consecutive successes required to consider the probe successful.",
    "  successThreshold: 1",
    "  # -- The number of seconds to wait for a probe response before considering it as failed.",
    "  timeoutSeconds: 2",
    "",
    "# -- Define [Startup Probe](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/#define-startup-probes)",
    "startupProbe: {}",
    "",
    "# @schema additionalProperties: false",
    "providers:",
    "  # -- Defines the routing precedence between providers. See [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/providers/overview/#routing-precedence) for the default order.",
    "  precedence: []",
    "  # @schema additionalProperties: false",
    "  kubernetesCRD:",
    "    # -- Load Kubernetes IngressRoute provider",
    "    enabled: true",
    "    # -- Allows IngressRoute to reference resources in namespace other than theirs",
    "    allowCrossNamespace: false",
    "    # -- Allows to reference ExternalName services in IngressRoute",
    "    allowExternalNameServices: false",
    "    # -- Allows to return 503 when there are no endpoints available",
    "    allowEmptyServices: true",
    "    # -- List of namespaces from which IngressRoute, IngressRouteTCP, IngressRouteUDP, and TraefikService are allowed to declare cross-provider references. Requires traefik v3.7.1+.",
    "    crossProviderNamespaces: []",
    "    # -- Restricts the namespace where the cluster-wide TLSOption and TLSStore named `default` can be defined. When empty, any namespace is allowed. Requires traefik v3.7.11+.",
    "    defaultTLSResourcesNamespace: \"\"",
    "    # -- When the parameter is set, only resources containing an annotation with the same value are processed. Otherwise, resources missing the annotation, having an empty value, or the value traefik are processed. It will also set required annotation on Dashboard and Healthcheck IngressRoute when enabled.",
    "    ingressClass: \"\"",
    "    # -- See [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/providers/kubernetes/kubernetes-ingress/#opt-providers-kubernetesIngress-labelselector)",
    "    labelSelector: \"\"",
    "    # -- Array of namespaces to watch. If left empty, Traefik watches all namespaces. . When using `rbac.namespaced`, it will watch helm release namespace and namespaces listed in this array.",
    "    namespaces: []",
    "    # -- Defines whether to use Native Kubernetes load-balancing mode by default.",
    "    nativeLBByDefault: false",
    "    # -- (bool) Enables collision-safe naming. Unset: Traefik default (logs a warning).  `false`: Explicitly opt out of safe naming (suppresses warning). `true`: Opt in to safe naming. \u26a0\ufe0f It can be breaking, see [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/providers/kubernetes/kubernetes-crd/#safenaming). Requires traefik v3.7.11+.",
    "    safeNaming:  # @schema type:[boolean, null]",
    "",
    "  # @schema additionalProperties: false",
    "  kubernetesIngress:",
    "    # -- Load Kubernetes Ingress provider",
    "    enabled: true",
    "    # -- Allows to reference ExternalName services in Ingress",
    "    allowExternalNameServices: false",
    "    # -- Allows to return 503 when there are no endpoints available",
    "    allowEmptyServices: true",
    "    # -- List of namespaces from which Ingresses or Services are allowed to declare Middlewares, TLSOptions, or ServersTransport references. Requires traefik v3.7.1+.",
    "    crossProviderNamespaces: []",
    "    # -- Only for Traefik v3.0, Deprecated since v3.1. See [upstream documentation](https://doc.traefik.io/traefik/v3.0/providers/kubernetes-ingress/#disableingressclasslookup)",
    "    disableIngressClassLookup: false",
    "    # -- When ingressClass is set, only Ingresses containing an annotation with the same value are processed. Otherwise, Ingresses missing the annotation, having an empty value, or the value traefik are processed.",
    "    ingressClass:  # @schema type:[string, null]",
    "    labelSelector:  # @schema type:[string, null]",
    "    # -- Array of namespaces to watch. If left empty, Traefik watches all namespaces. . When using `rbac.namespaced`, it will watch helm release namespace and namespaces listed in this array.",
    "    namespaces: []",
    "    # IP used for Kubernetes Ingress endpoints",
    "    publishedService:",
    "      # -- Enable [publishedService](https://doc.traefik.io/traefik/reference/install-configuration/providers/kubernetes/kubernetes-ingress/#ingressendpointpublishedservice),",
    "      # usually with the Service provided by this Chart. It's possible to use it with an external Service using pathOverride.",
    "      enabled: true",
    "      # -- Override path of Kubernetes Service used to copy status from. Format: namespace/servicename.",
    "      # Default to Service deployed with this Chart.",
    "      pathOverride: \"\"",
    "    # @schema additionalProperties: false",
    "    ingressEndpoint:",
    "      # -- Hostname used for Kubernetes Ingress endpoints",
    "      hostname: \"\"  # @schema type:[string, null]",
    "      # -- IP used for Kubernetes Ingress endpoints",
    "      ip: \"\"  # @schema type:[string, null]",
    "    # -- Defines whether to use Native Kubernetes load-balancing mode by default.",
    "    nativeLBByDefault: false",
    "    # -- Defines whether to make prefix matching strictly comply with the Kubernetes Ingress specification.",
    "    strictPrefixMatching: false",
    "    # -- (bool) Report node internal IPs in Ingress status (v3.8+). When true, it replaces publishedService and cannot be used with ingressEndpoint or rbac.namespaced.",
    "    reportNodeInternalIPs:  # @schema type:[boolean, null]",
    "",
    "  # @schema additionalProperties: false",
    "  kubernetesGateway:",
    "    # -- Enable Traefik Gateway provider for Gateway API",
    "    enabled: false",
    "    # -- List of namespaces from which Gateway API routes are allowed to declare TraefikService backendRef references. Requires traefik v3.7.1+.",
    "    crossProviderNamespaces: []",
    "    # -- Toggles support for Experimental Channel resources. Required for TCPRoute before Proxy v3.8.",
    "    experimentalChannel: false",
    "    # -- Array of namespaces to watch. If left empty, Traefik watches all namespaces. kubernetesGateway provider requires ClusterRole and as a consequence `rbac.namespaced` is not supported.",
    "    namespaces: []",
    "    # -- Name of the GatewayClass to watch (v3.8+)",
    "    # Defaults to the class created by this chart when gatewayClass.enabled is true and labelSelector is not set.",
    "    # Cannot be used with labelSelector.",
    "    gatewayClass: \"\"",
    "    # -- A label selector can be defined to filter on specific GatewayClass objects only. Deprecated in Proxy v3.8 in favor of gatewayClass; the two options are mutually exclusive.",
    "    labelSelector: \"\"",
    "    # -- Scopes the provider to specific Gateways, as a list of `name` and `namespace` (defaults to the release namespace) (v3.7.14+).",
    "    # If left empty, Traefik processes all Gateways.",
    "    gateways: []",
    "    # -- Defines whether to use Native Kubernetes load-balancing mode by default.",
    "    nativeLBByDefault: false",
    "    # -- (int) Maximum QPS to the Kubernetes API server. A negative value disables client-side ratelimiting (v3.7.3+). Defaults to 50.",
    "    qps:  # @schema type:[integer, null]",
    "    # -- (int) Maximum burst of requests to the Kubernetes API server (v3.7.3+). Defaults to 100.",
    "    burst:  # @schema type:[integer, null]",
    "    # -- (int) Maximum request body size in bytes buffered for HTTPRoute retries. A negative value disables the limit (v3.8+). Defaults to 2097152.",
    "    retryMaxRequestBodyBytes:  # @schema type:[integer, null]",
    "    statusAddress:",
    "      # -- This IP will get copied to the Gateway status.addresses, and currently only supports one IP value (IPv4 or IPv6).",
    "      ip: \"\"",
    "      # -- This Hostname will get copied to the Gateway status.addresses.",
    "      hostname: \"\"",
    "      service:",
    "        # -- The Kubernetes service to copy status addresses from. When using third parties tools like External-DNS, this option can be used to copy the service loadbalancer.status (containing the service's endpoints IPs) to the gateways. Default to Service of this Chart.",
    "        enabled: true",
    "        name: \"\"",
    "        namespace: \"\"",
    "",
    "  # @schema additionalProperties: false",
    "  file:",
    "    # -- Create a file provider",
    "    enabled: false",
    "    # -- Allows Traefik to automatically watch for file changes",
    "    watch: true",
    "    # -- File content as an object (will be YAML-formatted, go template supported) (see https://doc.traefik.io/traefik/reference/install-configuration/providers/others/file/)",
    "    content: {}",
    "",
    "  # @schema additionalProperties: false",
    "  kubernetesIngressNGINX:",
    "    # -- Enable Kubernetes Ingress NGINX provider",
    "    enabled: false",
    "    # -- Ingress Class Controller value this controller satisfies",
    "    controllerClass: \"k8s.io/ingress-nginx\"",
    "    # -- Name of the ingress class this controller satisfies",
    "    ingressClass: \"nginx\"",
    "    # -- Define if Ingress Controller should watch for Ingress Class by Name together with Controller Class",
    "    ingressClassByName: false",
    "    # -- Define if Ingress Controller should also watch for Ingresses without an IngressClass or the annotation specified",
    "    watchIngressWithoutClass: false",
    "    # -- Single namespace the controller watches for updates to Kubernetes objects. Mutually exclusive with watchNamespaceSelector.",
    "    watchNamespace: \"\"",
    "    # -- Select namespaces the controller watches for updates to Kubernetes objects. Mutually exclusive with watchNamespace.",
    "    # It requires a ClusterRole to list and watch namespaces, and is therefore incompatible with `rbac.namespaced`.",
    "    watchNamespaceSelector: \"\"",
    "    publishService:",
    "      # -- Enable publishService. Service fronting the Ingress controller, used to set the load-balancer status of Ingress objects.",
    "      # Usually the Service provided by this Chart. It's possible to use it with an external Service using pathOverride.",
    "      enabled: false",
    "      # -- Override path of Kubernetes Service used to copy status from. Format: namespace/servicename.",
    "      # Default to Service deployed with this Chart.",
    "      pathOverride: \"\"",
    "    # -- Customized address (or addresses, separated by comma) to set as the load-balancer status of Ingress objects this controller satisfies",
    "    publishStatusAddress: \"\"",
    "    # -- Service used to serve HTTP requests not matching any known server name (catch-all). Takes the form 'namespace/name'",
    "    defaultBackendService: \"\"",
    "    # -- Disable support for Services of type ExternalName",
    "    disableSvcExternalName: false",
    "    # -- Ingress refresh throttle duration",
    "    throttleDuration: \"\"",
    "    # -- Kubernetes certificate authority file path (not needed for in-cluster client)",
    "    certAuthFilePath: \"\"",
    "    # -- Kubernetes server endpoint (required for external cluster client)",
    "    endpoint: \"\"",
    "    # -- Kubernetes bearer token (not needed for in-cluster client). It accepts either a token value or a file path to the token",
    "    token: \"\"",
    "    # -- (bool) Defines whether to enable request buffering (default: false)",
    "    proxyRequestBuffering:  # @schema type:[boolean, null]",
    "    # -- (int) Default buffer size for reading client request body in bytes (default: 16384)",
    "    clientBodyBufferSize:  # @schema type:[integer, null]",
    "    # -- (int) Default maximum size of a client request body in bytes (default: 1048576)",
    "    proxyBodySize:  # @schema type:[integer, null]",
    "    # -- (bool) Defines whether to enable response buffering (default: false)",
    "    proxyBuffering:  # @schema type:[boolean, null]",
    "    # -- (int) Default buffer size for reading the response body in bytes (default: 8192)",
    "    proxyBufferSize:  # @schema type:[integer, null]",
    "    # -- (int) Default number of buffers for reading a response (default: 4)",
    "    proxyBuffersNumber:  # @schema type:[integer, null]",
    "    # -- (int) Amount of time to wait until a connection to a server can be established. Unitless, in seconds (default: 60)",
    "    proxyConnectTimeout:  # @schema type:[integer, null]",
    "    # -- (int) Amount of time between two successive read operations. Unitless, in seconds (default: 60)",
    "    proxyReadTimeout:  # @schema type:[integer, null]",
    "    # -- (int) Amount of time between two successive write operations. Unitless, in seconds (default: 60)",
    "    proxySendTimeout:  # @schema type:[integer, null]",
    "    # -- Defines in which cases a request should be retried (default: \"error timeout\")",
    "    proxyNextUpstream: \"\"",
    "    # -- (int) Limits the number of possible tries if the backend server does not reply (default: 3)",
    "    proxyNextUpstreamTries:  # @schema type:[integer, null]",
    "    # -- (int) Limits the total elapsed time to retry the request. Unitless, in seconds (default: 0)",
    "    proxyNextUpstreamTimeout:  # @schema type:[integer, null]",
    "    # -- Defines which HTTP status codes should result in calling the default backend to return an error page",
    "    customHTTPErrors: []",
    "    # -- (int) Defines the idle timeout for keep-alive connections to upstream servers. Unitless, in seconds (default: 60)",
    "    upstreamKeepaliveTimeout:  # @schema type:[integer, null]",
    "    # -- (bool) Allow Ingress to reference resources (e.g. ConfigMaps, Secrets) in different namespaces (default: false)",
    "    allowCrossNamespaceResources:  # @schema type:[boolean, null]",
    "    # -- List of allowed response headers inside the custom headers annotations",
    "    globalAllowedResponseHeaders: []",
    "    # -- URL to the service that provides authentication for all the locations. Per ingress auth-url annotation has precedence over this option.",
    "    globalAuthUrl: \"\"",
    "    # -- When set, the strategy is applied to every generated IPAllowList middleware.",
    "    # @default -- See below",
    "    ipAllowListStrategy:",
    "      # -- Number of trusted proxy hops to skip when extracting the client IP from the X-Forwarded-For header. 0 disables depth-based extraction. (default: 0)",
    "      depth: 0",
    "      # -- List of IPs to exclude when scanning the X-Forwarded-For header to find the client IP.",
    "      excludedIPS: []",
    "      # -- IPv6 subnet size used to group IPv6 addresses when checking the allow list. 0 disables subnet grouping.",
    "      ipv6Subnet: 0",
    "    # -- (bool) Enables parsing and adding -snippet annotations/directives (default: false)",
    "    allowSnippetAnnotations:  # @schema type:[boolean, null]",
    "    # -- (bool) Defines whether to reject the entire ingress when any path contains regex characters and pathType is Prefix or Exact (default: true)",
    "    strictValidatePathType:  # @schema type:[boolean, null]",
    "    # -- Defines the EntryPoint to use for HTTP requests",
    "    httpEntryPoint: \"web\"",
    "    # -- (bool) Disables the creation of non-TLS routers for Ingress resources (v3.8+). When true, httpEntryPoint is not set (default: false)",
    "    disableNonTLSRouters:  # @schema type:[boolean, null]",
    "    # -- Defines the EntryPoint to use for HTTPS requests",
    "    httpsEntryPoint: \"websecure\"",
    "    # @schema additionalProperties: false",
    "    modsec:",
    "      # -- Enable ModSec engine. Requires Traefik Hub.",
    "      enabled: false",
    "      # -- Enable OWASP Core Rules.",
    "      owaspCoreRules: false",
    "      # -- Custom ModSec rules snippet.",
    "      snippet: \"\"",
    "",
    "  # @schema additionalProperties: false",
    "  knative:",
    "    # -- Enable Knative provider",
    "    enabled: false",
    "    # -- Array of namespaces to watch. If left empty, Traefik watches all namespaces. . When using `rbac.namespaced`, it will watch helm release namespace and namespaces listed in this array.",
    "    namespaces: []",
    "    # -- Allow filtering Knative Ingress objects",
    "    labelSelector: \"\"",
    "",
    "# -- Add volumes to the traefik pod. The volume name will be passed to tpl.",
    "# This can be used to mount a cert pair or a configmap that holds a config.toml file.",
    "# After the volume has been mounted, add the configs into traefik by using the `additionalArguments` list below, eg:",
    "# `additionalArguments:",
    "# - \"--providers.file.filename=/config/dynamic.toml\"",
    "# - \"--ping\"",
    "# - \"--ping.entrypoint=web\"`",
    "volumes: []",
    "# - name: public-cert",
    "#   mountPath: \"/certs\"",
    "#   type: secret",
    "# - name: '{{ printf \"%s-configs\" .Release.Name }}'",
    "#   mountPath: \"/config\"",
    "#   type: configMap",
    "",
    "# -- Additional volumeMounts to add to the Traefik container",
    "additionalVolumeMounts: []",
    "# -- For instance when using a logshipper for access logs",
    "# - name: traefik-logs",
    "#   mountPath: /var/log/traefik",
    "",
    "# -- See [logs reference](https://doc.traefik.io/traefik/reference/install-configuration/observability/logs-and-accesslogs/)",
    "log:",
    "  # -- Set [logs format](https://doc.traefik.io/traefik/reference/install-configuration/observability/logs-and-accesslogs/#opt-log-format)",
    "  format:  # @schema enum:[\"common\", \"json\", null]; type:[string, null]; default: \"common\"",
    "  # By default, the level is set to INFO.",
    "  # -- Alternative logging levels are TRACE, DEBUG, INFO, WARN, ERROR, FATAL, and PANIC.",
    "  level: \"INFO\"  # @schema enum:[TRACE,DEBUG,INFO,WARN,ERROR,FATAL,PANIC]; default: \"INFO\"",
    "  # -- To write the logs into a log file, use the filePath option.",
    "  filePath: \"\"",
    "  # -- When set to true and format is common, it disables the colorized output.",
    "  noColor: false",
    "  otlp:",
    "    # -- Set to true in order to enable OpenTelemetry on logs. Note that experimental.otlpLogs needs to be enabled.",
    "    enabled: false",
    "    # -- Service name used in OTLP backend. Default: traefik.",
    "    serviceName:  # @schema type:[string, null]",
    "    http:",
    "      # -- Set to true in order to send logs to the OpenTelemetry Collector using HTTP.",
    "      enabled: false",
    "      # -- Format: <scheme>://<host>:<port><path>. Default: https://localhost:4318/v1/logs",
    "      endpoint: \"\"",
    "      # -- Additional headers sent with logs by the reporter to the OpenTelemetry Collector.",
    "      headers: {}",
    "      ## Defines the TLS configuration used by the reporter to send logs to the OpenTelemetry Collector.",
    "      tls:",
    "        # -- The path to the certificate authority, it defaults to the system bundle.",
    "        ca: \"\"",
    "        # -- The path to the public certificate. When using this option, setting the key option is required.",
    "        cert: \"\"",
    "        # -- The path to the private key. When using this option, setting the cert option is required.",
    "        key: \"\"",
    "        # -- (bool) When set to true, the TLS connection accepts any certificate presented by the server regardless of the hostnames it covers.",
    "        insecureSkipVerify:  # @schema type:[boolean, null]",
    "    grpc:",
    "      # -- Set to true in order to send logs  to the OpenTelemetry Collector using gRPC",
    "      enabled: false",
    "      # -- Format: <host>:<port>. Default: \"localhost:4317\"",
    "      endpoint: \"\"",
    "      # -- Allows reporter to send logs to the OpenTelemetry Collector without using a secured protocol.",
    "      insecure: false",
    "      ## Defines the TLS configuration used by the reporter to send logs to the OpenTelemetry Collector.",
    "      tls:",
    "        # -- The path to the certificate authority, it defaults to the system bundle.",
    "        ca: \"\"",
    "        # -- The path to the public certificate. When using this option, setting the key option is required.",
    "        cert: \"\"",
    "        # -- The path to the private key. When using this option, setting the cert option is required.",
    "        key: \"\"",
    "        # -- (bool) When set to true, the TLS connection accepts any certificate presented by the server regardless of the hostnames it covers.",
    "        insecureSkipVerify:  # @schema type:[boolean, null]",
    "    # -- Defines additional resource attributes to be sent to the collector.",
    "    resourceAttributes: {}",
    "",
    "# -- See [access logs reference](https://doc.traefik.io/traefik/reference/install-configuration/observability/logs-and-accesslogs/)",
    "accessLog:",
    "  # -- To enable access logs",
    "  enabled: false",
    "  # -- Set [access log format](https://doc.traefik.io/traefik/reference/install-configuration/observability/logs-and-accesslogs/#opt-accesslog-format)",
    "  format:  # @schema enum:[\"common\", \"genericCLF\", \"json\", null]; type:[string, null]; default: \"common\"",
    "  # filePath: \"/var/log/traefik/access.log",
    "  # -- (int) Set [bufferingSize](https://doc.traefik.io/traefik/reference/install-configuration/observability/logs-and-accesslogs/#opt-accesslog-bufferingSize)",
    "  bufferingSize:  # @schema type:[integer, null]",
    "  # -- Set [timezone](https://doc.traefik.io/traefik/reference/install-configuration/observability/logs-and-accesslogs/#time-zones)",
    "  timezone: \"\"",
    "  # -- Set [filtering](https://doc.traefik.io/traefik/observe/logs-and-access-logs/#access-log-filters)",
    "  # @default -- See below",
    "  filters:  # @schema additionalProperties: false",
    "    # -- Set statusCodes, to limit the access logs to requests with a status codes in the specified range",
    "    statusCodes: \"\"",
    "    # -- Set retryAttempts, to keep the access logs when at least one retry has happened",
    "    retryAttempts: false",
    "    # -- Set minDuration, to keep access logs when requests take longer than the specified duration",
    "    minDuration: \"\"",
    "  # -- Enables accessLogs for internal resources. Default: false.",
    "  addInternals: false",
    "  # -- Enables access log output alongside OTLP.",
    "  dualOutput: false",
    "  fields:",
    "    # -- Set default mode for fields.names",
    "    defaultMode: keep  # @schema enum:[keep, drop, redact]; default: keep",
    "    # -- Names of the fields to limit.",
    "    names: {}",
    "    headers:",
    "      # -- [Limit logged fields or headers](https://doc.traefik.io/traefik/observe/logs-and-access-logs/#log-fields-customization)",
    "      defaultMode: drop  # @schema enum:[keep, drop, redact]; default: drop",
    "      names: {}",
    "    queryParameters:",
    "      # -- Keep or drop all query parameters in the RequestPath access log field (v3.7.3+).",
    "      defaultMode:  # @schema enum:[keep, drop, null]; type:[string, null]; default: null",
    "  otlp:",
    "    # -- Set to true in order to enable OpenTelemetry on access logs. Note that experimental.otlpLogs needs to be enabled.",
    "    enabled: false",
    "    # -- Service name used in OTLP backend. Default: traefik.",
    "    serviceName:  # @schema type:[string, null]",
    "    http:",
    "      # -- Set to true in order to send access logs to the OpenTelemetry Collector using HTTP.",
    "      enabled: false",
    "      # -- Format: <scheme>://<host>:<port><path>. Default: https://localhost:4318/v1/logs",
    "      endpoint: \"\"",
    "      # -- Additional headers sent with access logs by the reporter to the OpenTelemetry Collector.",
    "      headers: {}",
    "      ## Defines the TLS configuration used by the reporter to send access logs to the OpenTelemetry Collector.",
    "      tls:",
    "        # -- The path to the certificate authority, it defaults to the system bundle.",
    "        ca: \"\"",
    "        # -- The path to the public certificate. When using this option, setting the key option is required.",
    "        cert: \"\"",
    "        # -- The path to the private key. When using this option, setting the cert option is required.",
    "        key: \"\"",
    "        # -- (bool) When set to true, the TLS connection accepts any certificate presented by the server regardless of the hostnames it covers.",
    "        insecureSkipVerify:  # @schema type:[boolean, null]",
    "    grpc:",
    "      # -- Set to true in order to send access logs to the OpenTelemetry Collector using gRPC",
    "      enabled: false",
    "      # -- Format: <host>:<port>. Default: \"localhost:4317\"",
    "      endpoint: \"\"",
    "      # -- Allows reporter to send access logs to the OpenTelemetry Collector without using a secured protocol.",
    "      insecure: false",
    "      ## Defines the TLS configuration used by the reporter to send access logs to the OpenTelemetry Collector.",
    "      tls:",
    "        # -- The path to the certificate authority, it defaults to the system bundle.",
    "        ca: \"\"",
    "        # -- The path to the public certificate. When using this option, setting the key option is required.",
    "        cert: \"\"",
    "        # -- The path to the private key. When using this option, setting the cert option is required.",
    "        key: \"\"",
    "        # -- (bool) When set to true, the TLS connection accepts any certificate presented by the server regardless of the hostnames it covers.",
    "        insecureSkipVerify:  # @schema type:[boolean, null]",
    "    # -- Defines additional resource attributes to be sent to the collector.",
    "    resourceAttributes: {}",
    "",
    "metrics:",
    "  # -- Enable metrics for internal resources. Default: false",
    "  addInternals: false",
    "",
    "  ## Prometheus is enabled by default.",
    "  ## It can be disabled by setting \"prometheus: null\"",
    "  prometheus:",
    "    # -- Entry point used to expose metrics.",
    "    entryPoint: metrics",
    "    # -- (bool) Enable metrics on entry points. Default: true",
    "    addEntryPointsLabels:  # @schema type:[boolean, null]",
    "    # -- (bool) Enable metrics on routers. Default: false",
    "    addRoutersLabels:  # @schema type:[boolean, null]",
    "    # -- (bool) Enable metrics on services. Default: true",
    "    addServicesLabels:  # @schema type:[boolean, null]",
    "    # -- Buckets for latency metrics. Default=\"0.1,0.3,1.2,5.0\"",
    "    buckets: \"\"",
    "    # -- When manualRouting is true, it disables the default internal router in",
    "    ## order to allow creating a custom router for prometheus@internal service.",
    "    manualRouting: false",
    "    # -- Add HTTP header labels to metrics. See EXAMPLES.md or upstream doc for usage.",
    "    headerLabels: {}  # @schema type:[object, null]",
    "    service:",
    "      # -- Create a dedicated metrics service to use with ServiceMonitor",
    "      enabled: false",
    "      labels: {}",
    "      annotations: {}",
    "    # -- (bool) When set to true, it won't check if Prometheus Operator CRDs are deployed",
    "    disableAPICheck:  # @schema type:[boolean, null]",
    "    serviceMonitor:",
    "      # -- Enable optional CR for Prometheus Operator. See EXAMPLES.md for more details.",
    "      enabled: false",
    "      apiVersion: \"monitoring.coreos.com/v1\"",
    "      metricRelabelings: []",
    "      relabelings: []",
    "      # -- Name of a label on the scraped Service whose value is used as the Prometheus job label. Defaults to the Service name.",
    "      jobLabel: \"\"",
    "      interval: \"\"",
    "      honorLabels: false",
    "      scrapeTimeout: \"\"",
    "      honorTimestamps: false",
    "      enableHttp2: false",
    "      followRedirects: false",
    "      additionalLabels: {}",
    "      namespace: \"\"",
    "      namespaceSelector: {}",
    "    prometheusRule:",
    "      # -- Enable optional CR for Prometheus Operator. See EXAMPLES.md for more details.",
    "      enabled: false",
    "      apiVersion: \"monitoring.coreos.com/v1\"",
    "      additionalLabels: {}",
    "      namespace: \"\"",
    "",
    "  #  datadog:",
    "  #    ## Address instructs exporter to send metrics to datadog-agent at this address.",
    "  #    address: \"127.0.0.1:8125\"",
    "  #    ## The interval used by the exporter to push metrics to datadog-agent. Default=10s",
    "  #    # pushInterval: 30s",
    "  #    ## The prefix to use for metrics collection. Default=\"traefik\"",
    "  #    # prefix: traefik",
    "  #    ## Enable metrics on entry points. Default=true",
    "  #    # addEntryPointsLabels: false",
    "  #    ## Enable metrics on routers. Default=false",
    "  #    # addRoutersLabels: true",
    "  #    ## Enable metrics on services. Default=true",
    "  #    # addServicesLabels: false",
    "  #  influxdb2:",
    "  #    ## Address instructs exporter to send metrics to influxdb v2 at this address.",
    "  #    address: localhost:8086",
    "  #    ## Token with which to connect to InfluxDB v2.",
    "  #    token: xxx",
    "  #    ## Organisation where metrics will be stored.",
    "  #    org: \"\"",
    "  #    ## Bucket where metrics will be stored.",
    "  #    bucket: \"\"",
    "  #    ## The interval used by the exporter to push metrics to influxdb. Default=10s",
    "  #    # pushInterval: 30s",
    "  #    ## Additional labels (influxdb tags) on all metrics.",
    "  #    # additionalLabels:",
    "  #    #   env: production",
    "  #    #   foo: bar",
    "  #    ## Enable metrics on entry points. Default=true",
    "  #    # addEntryPointsLabels: false",
    "  #    ## Enable metrics on routers. Default=false",
    "  #    # addRoutersLabels: true",
    "  #    ## Enable metrics on services. Default=true",
    "  #    # addServicesLabels: false",
    "  #  statsd:",
    "  #    ## Address instructs exporter to send metrics to statsd at this address.",
    "  #    address: localhost:8125",
    "  #    ## The interval used by the exporter to push metrics to influxdb. Default=10s",
    "  #    # pushInterval: 30s",
    "  #    ## The prefix to use for metrics collection. Default=\"traefik\"",
    "  #    # prefix: traefik",
    "  #    ## Enable metrics on entry points. Default=true",
    "  #    # addEntryPointsLabels: false",
    "  #    ## Enable metrics on routers. Default=false",
    "  #    # addRoutersLabels: true",
    "  #    ## Enable metrics on services. Default=true",
    "  #    # addServicesLabels: false",
    "  otlp:",
    "    # -- Set to true in order to enable the OpenTelemetry metrics",
    "    enabled: false",
    "    # -- (bool) Enable metrics on entry points. Default: true",
    "    addEntryPointsLabels:  # @schema type:[boolean, null]",
    "    # -- (bool) Enable metrics on routers. Default: false",
    "    addRoutersLabels:  # @schema type:[boolean, null]",
    "    # -- (bool) Enable metrics on services. Default: true",
    "    addServicesLabels:  # @schema type:[boolean, null]",
    "    # -- Explicit boundaries for Histogram data points. Default: [.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10]",
    "    explicitBoundaries: []",
    "    # -- Interval at which metrics are sent to the OpenTelemetry Collector. Default: 10s",
    "    pushInterval: \"\"",
    "    # -- Service name used in OTLP backend. Default: traefik.",
    "    serviceName:  # @schema type:[string, null]",
    "    http:",
    "      # -- Set to true in order to send metrics to the OpenTelemetry Collector using HTTP.",
    "      enabled: false",
    "      # -- Format: <scheme>://<host>:<port><path>. Default: https://localhost:4318/v1/metrics",
    "      endpoint: \"\"",
    "      # -- Additional headers sent with metrics by the reporter to the OpenTelemetry Collector.",
    "      headers: {}",
    "      ## Defines the TLS configuration used by the reporter to send metrics to the OpenTelemetry Collector.",
    "      tls:",
    "        # -- The path to the certificate authority, it defaults to the system bundle.",
    "        ca: \"\"",
    "        # -- The path to the public certificate. When using this option, setting the key option is required.",
    "        cert: \"\"",
    "        # -- The path to the private key. When using this option, setting the cert option is required.",
    "        key: \"\"",
    "        # -- (bool) When set to true, the TLS connection accepts any certificate presented by the server regardless of the hostnames it covers.",
    "        insecureSkipVerify:  # @schema type:[boolean, null]",
    "    grpc:",
    "      # -- Set to true in order to send metrics to the OpenTelemetry Collector using gRPC",
    "      enabled: false",
    "      # -- Format: <host>:<port>. Default: \"localhost:4317\"",
    "      endpoint: \"\"",
    "      # -- Allows reporter to send metrics to the OpenTelemetry Collector without using a secured protocol.",
    "      insecure: false",
    "      ## Defines the TLS configuration used by the reporter to send metrics to the OpenTelemetry Collector.",
    "      tls:",
    "        # -- The path to the certificate authority, it defaults to the system bundle.",
    "        ca: \"\"",
    "        # -- The path to the public certificate. When using this option, setting the key option is required.",
    "        cert: \"\"",
    "        # -- The path to the private key. When using this option, setting the cert option is required.",
    "        key: \"\"",
    "        # -- (bool) When set to true, the TLS connection accepts any certificate presented by the server regardless of the hostnames it covers.",
    "        insecureSkipVerify:  # @schema type:[boolean, null]",
    "    # -- Defines additional resource attributes to be sent to the collector.",
    "    resourceAttributes: {}",
    "",
    "ocsp:",
    "  # -- Enable OCSP stapling support.",
    "  # See https://doc.traefik.io/traefik/reference/install-configuration/tls/ocsp/",
    "  enabled: false",
    "  # -- Defines the OCSP responder URLs to use instead of the one provided by the certificate.",
    "  responderOverrides: {}",
    "",
    "## Tracing",
    "# -- https://doc.traefik.io/traefik/reference/install-configuration/observability/tracing/",
    "# @default -- See _values.yaml_",
    "tracing:  # @schema additionalProperties: false",
    "  # -- Enables tracing for internal resources. Default: false.",
    "  addInternals: false",
    "  # -- Service name used in selected backend. Default: traefik.",
    "  serviceName:  # @schema type:[string, null]",
    "  # -- Defines additional resource attributes to be sent to the collector.",
    "  resourceAttributes: {}",
    "  # -- Defines the list of request headers to add as attributes. It applies to client and server kind spans.",
    "  capturedRequestHeaders: []",
    "  # -- Defines the list of response headers to add as attributes. It applies to client and server kind spans.",
    "  capturedResponseHeaders: []",
    "  # -- By default, all query parameters are redacted. Defines the list of query parameters to not redact.",
    "  safeQueryParams: []",
    "  # -- (float) The proportion of requests to trace, specified between 0.0 and 1.0. Default: 1.0.",
    "  sampleRate:  # @schema type:[number, null]; minimum:0; maximum:1",
    "  otlp:",
    "    # -- See https://doc.traefik.io/traefik/reference/install-configuration/observability/tracing/#configuration-options",
    "    enabled: false",
    "    http:",
    "      # -- Set to true in order to send metrics to the OpenTelemetry Collector using HTTP.",
    "      enabled: false",
    "      # -- Format: <scheme>://<host>:<port><path>. Default: https://localhost:4318/v1/tracing",
    "      endpoint: \"\"",
    "      # -- Additional headers sent with metrics by the reporter to the OpenTelemetry Collector.",
    "      headers: {}",
    "      ## Defines the TLS configuration used by the reporter to send metrics to the OpenTelemetry Collector.",
    "      tls:",
    "        # -- The path to the certificate authority, it defaults to the system bundle.",
    "        ca: \"\"",
    "        # -- The path to the public certificate. When using this option, setting the key option is required.",
    "        cert: \"\"",
    "        # -- The path to the private key. When using this option, setting the cert option is required.",
    "        key: \"\"",
    "        # -- (bool) When set to true, the TLS connection accepts any certificate presented by the server regardless of the hostnames it covers.",
    "        insecureSkipVerify:  # @schema type:[boolean, null]",
    "    grpc:",
    "      # -- Set to true in order to send metrics to the OpenTelemetry Collector using gRPC",
    "      enabled: false",
    "      # -- Format: <host>:<port>. Default: \"localhost:4317\"",
    "      endpoint: \"\"",
    "      # -- Allows reporter to send metrics to the OpenTelemetry Collector without using a secured protocol.",
    "      insecure: false",
    "      ## Defines the TLS configuration used by the reporter to send metrics to the OpenTelemetry Collector.",
    "      tls:",
    "        # -- The path to the certificate authority, it defaults to the system bundle.",
    "        ca: \"\"",
    "        # -- The path to the public certificate. When using this option, setting the key option is required.",
    "        cert: \"\"",
    "        # -- The path to the private key. When using this option, setting the cert option is required.",
    "        key: \"\"",
    "        # -- (bool) When set to true, the TLS connection accepts any certificate presented by the server regardless of the hostnames it covers.",
    "        insecureSkipVerify:  # @schema type:[boolean, null]",
    "",
    "global:",
    "  checkNewVersion: true",
    "  # -- Please take time to consider whether or not you wish to share anonymous data with us",
    "  # See https://doc.traefik.io/traefik/contributing/data-collection/",
    "  sendAnonymousUsage: false",
    "  # -- Disable appending RemoteAddr to X-Forwarded-For header globally.",
    "  notAppendXForwardedFor: false",
    "  # -- Default strategy for request headers with non-alphanumeric characters in their names, applied to entry points without their own `http.aliasHeadersStrategy` or `http.underscoreHeadersStrategy` (v3.7.17+).",
    "  # See [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/#aliasheadersstrategy)",
    "  aliasHeadersStrategy:  # @schema enum:[keep, delete, reject, null]; type:[string, null]",
    "  # -- Registry for the Traefik image, e.g. a mirror. `image.registry` takes precedence over it. Leave empty to keep the default registry.",
    "  imageRegistry: \"\"  # @schema type:[string, null]",
    "  # -- Pull secrets for fetching traefik container image when `deployment.imagePullSecrets` and `imagePullSecrets` are empty",
    "  imagePullSecrets: []",
    "  # -- Required for Azure Marketplace integration.",
    "  # See https://learn.microsoft.com/en-us/partner-center/marketplace-offers/azure-container-technical-assets-kubernetes?tabs=linux,linux2#update-the-helm-chart",
    "  # @default -- See _values.yaml_",
    "  azure:",
    "    enabled: false",
    "    images:",
    "      proxy:",
    "        image: traefik",
    "        tag: latest",
    "        registry: docker.io/library",
    "      hub:",
    "        image: traefik-hub",
    "        tag: latest",
    "        registry: ghcr.io/traefik",
    "",
    "# @schema additionalProperties: false",
    "serversTransport:",
    "  # @schema additionalProperties: false",
    "  forwardingTimeouts:",
    "    # @schema type:[string, integer, null]",
    "    # -- Timeout for reading a response from the proxied server (v3.8+). `0` disables it.",
    "    # @default -- 0s",
    "    readTimeout:",
    "    # @schema type:[string, integer, null]",
    "    # -- Timeout for transmitting a request to the proxied server (v3.8+). `0` disables it.",
    "    # @default -- 0s",
    "    writeTimeout:",
    "",
    "# -- Additional arguments to be passed at Traefik's binary",
    "# See [CLI Reference](https://docs.traefik.io/reference/static-configuration/cli/)",
    "# Use curly braces to pass values: `helm install --set=\"additionalArguments={--providers.kubernetesingress.ingressclass=traefik-internal,--log.level=DEBUG}\"`",
    "additionalArguments: []",
    "#  - \"--providers.kubernetesingress.ingressclass=traefik-internal\"",
    "#  - \"--log.level=DEBUG\"",
    "",
    "# -- Additional Environment variables to be passed to Traefik's binary",
    "env: []",
    "",
    "# -- Environment variables to be passed to Traefik's binary from configMaps or secrets",
    "envFrom: []",
    "",
    "# @schema mergeProperties: true",
    "ports:",
    "  # @schema additionalProperties: false",
    "  traefik:",
    "    # -- Set to false to disable this entryPoint",
    "    enabled: true",
    "    port: 8080",
    "    # -- (int) Use hostPort if set.",
    "    hostPort:  # @schema type:[integer, null]; minimum:0",
    "    # -- With hostNetwork enabled, bind Traefik's entrypoint listener to this IP.",
    "    # Otherwise, only set the Kubernetes container port's hostIP field (typically",
    "    # with hostPort); Traefik listens on all pod interfaces.",
    "    hostIP:  # @schema type:[string, null]",
    "",
    "    # Defines whether the port is exposed if service.type is LoadBalancer or",
    "    # NodePort.",
    "    #",
    "    # -- You SHOULD NOT expose the traefik port on production deployments.",
    "    # If you want to access it from outside your cluster,",
    "    # use `kubectl port-forward` or create a secure ingress",
    "    expose:",
    "      default: false",
    "    # -- The exposed port for this service",
    "    exposedPort: 8080",
    "    # -- The port protocol (TCP/UDP)",
    "    protocol: TCP",
    "    observability:  # @schema additionalProperties: false",
    "      # -- (bool) Defines whether a router attached to this EntryPoint produces metrics by default.",
    "      metrics:  # @schema type:[boolean, null]; default: true",
    "      # -- (bool) Defines whether a router attached to this EntryPoint produces access-logs by default.",
    "      accessLogs:  # @schema type:[boolean, null]; default: true",
    "      # -- (bool) Defines whether a router attached to this EntryPoint produces traces by default.",
    "      tracing:  # @schema type:[boolean, null]; default: true",
    "      # -- Defines the tracing verbosity level for routers attached to this EntryPoint.",
    "      traceVerbosity:  # @schema enum:[minimal, detailed, null]; type:[string, null]; default: minimal",
    "  web:",
    "    # -- Set to false to disable this entryPoint",
    "    enabled: true",
    "    # -- (bool) Enable this entrypoint as a default entrypoint. When a service doesn't explicitly set an entrypoint it will only use this entrypoint.",
    "    asDefault:  # @schema type: [boolean, null]; default: null",
    "    port: 8000",
    "    # hostPort: 8000",
    "    # containerPort: 8000",
    "    expose:",
    "      default: true",
    "    exposedPort: 80",
    "    # -- (string/int) Different target traefik port on the cluster, useful for IP type LB",
    "    targetPort:  # @schema type:[string, integer, null]; minimum:0",
    "    # -- The port protocol (TCP/UDP)",
    "    protocol: TCP",
    "    # -- (int) See [upstream documentation](https://kubernetes.io/docs/concepts/services-networking/service/#type-nodeport)",
    "    nodePort:  # @schema type:[integer, null]; minimum:0",
    "    # -- See [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/#allowacmebypass)",
    "    allowACMEByPass: false",
    "    http:",
    "      redirections:",
    "        # -- Port Redirections",
    "        # Added in 2.2, one can make permanent redirects via entrypoints.",
    "        # Same sets of parameters: to, scheme, permanent and priority.",
    "        # https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/#configuration-example",
    "        entryPoint: {}",
    "    forwardedHeaders:",
    "      # -- Trust forwarded headers information (X-Forwarded-*).",
    "      trustedIPs: []",
    "      insecure: false",
    "      # -- Disable appending RemoteAddr to X-Forwarded-For header.",
    "      notAppendXForwardedFor: false",
    "      # -- (bool) Add the X-Forwarded-Scheme and X-Scheme headers (v3.8+).",
    "      addXForwardedSchemeHeaders:  # @schema type:[boolean, null]",
    "    proxyProtocol:",
    "      # -- Enable the Proxy Protocol header parsing for the entry point",
    "      trustedIPs: []",
    "      insecure: false",
    "    # -- Set transport settings for the entrypoint",
    "    # @default -- nil",
    "    transport:",
    "      respondingTimeouts:",
    "        readTimeout:   # @schema type:[string, integer, null]",
    "        writeTimeout:  # @schema type:[string, integer, null]",
    "        idleTimeout:   # @schema type:[string, integer, null]",
    "      lifeCycle:",
    "        # -- Keep accepting requests this long after SIGTERM, while Kubernetes removes the pod from Service endpoints.",
    "        # Avoids connection errors during rollouts. Set to 0 to stop accepting immediately.",
    "        requestAcceptGraceTimeout: 5s  # @schema type:[string, integer, null]",
    "        graceTimeOut:               # @schema type:[string, integer, null]",
    "      keepAliveMaxRequests:         # @schema type:[integer, null]; minimum:0",
    "      keepAliveMaxTime:             # @schema type:[string, integer, null]",
    "    # -- (bool) Enable this port as an uplink for multi cluster.",
    "    # \u26a0\ufe0f This feature is experimental and requires Traefik Hub with a specific subscription.",
    "    uplink:  # @schema type: [boolean, null]; default: null",
    "    observability:  # @schema additionalProperties: false",
    "      # -- (bool) Enables metrics for this entryPoint.",
    "      metrics:  # @schema type:[boolean, null]; default: true",
    "      # -- (bool) Enables access-logs for this entryPoint.",
    "      accessLogs:  # @schema type:[boolean, null]; default: true",
    "      # -- (bool) Enables tracing for this entryPoint.",
    "      tracing:  # @schema type:[boolean, null]; default: true",
    "      # -- Defines the tracing verbosity level for this entryPoint.",
    "      traceVerbosity:  # @schema enum:[minimal, detailed, null]; type:[string, null]; default: minimal",
    "  websecure:",
    "    # -- Set to false to disable this entryPoint",
    "    enabled: true",
    "    ## -- Enable this entrypoint as a default entrypoint. When a service doesn't explicitly set an entrypoint it will only use this entrypoint.",
    "    # asDefault: true",
    "    port: 8443",
    "    # -- (int) Use hostPort if set.",
    "    hostPort:  # @schema type:[integer, null]; minimum:0",
    "    # -- (int) Use containerPort if set.",
    "    containerPort:  # @schema type:[integer, null]; minimum:0",
    "    expose:",
    "      default: true",
    "    exposedPort: 443",
    "    # -- (string/int) Different target traefik port on the cluster, useful for IP type LB",
    "    targetPort:  # @schema type:[string, integer, null]; minimum:0",
    "    # -- The port protocol (TCP/UDP)",
    "    protocol: TCP",
    "    # -- (int) See [upstream documentation](https://kubernetes.io/docs/concepts/services-networking/service/#type-nodeport)",
    "    nodePort:  # @schema type:[integer, null]; minimum:0",
    "    # -- See [upstream documentation](https://kubernetes.io/docs/concepts/services-networking/service/#application-protocol)",
    "    appProtocol:  # @schema type:[string, null]",
    "    # -- See [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/#allowacmebypass)",
    "    allowACMEByPass: false",
    "    http:",
    "      # -- See [upstream documentation](https://doc.traefik.io/traefik/security/request-path/#encoded-character-filtering)",
    "      # @default -- nil",
    "      encodedCharacters:  # @schema additionalProperties: false",
    "        allowEncodedSlash:  # @schema type:[boolean, null]",
    "        allowEncodedBackSlash:  # @schema type:[boolean, null]",
    "        allowEncodedNullCharacter:  # @schema type:[boolean, null]",
    "        allowEncodedSemicolon:  # @schema type:[boolean, null]",
    "        allowEncodedPercent:  # @schema type:[boolean, null]",
    "        allowEncodedQuestionMark:  # @schema type:[boolean, null]",
    "        allowEncodedHash:  # @schema type:[boolean, null]",
    "      # -- (int) Maximum size of request headers in bytes. Default: 1048576 (1 MB)",
    "      maxHeaderBytes:  # @schema type:[integer, null]; minimum:0",
    "      # -- (int) Maximum number of request header values (v3.7.17+). Default: 500",
    "      maxHeaderValueCount:  # @schema type:[integer, null]; minimum:0",
    "      # -- See [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/#httpmiddlewares)",
    "      middlewares: []  # @schema type: [array, null]",
    "      # -- (bool) See [upstream documentation](https://doc.traefik.io/traefik/security/request-path/#path-sanitization)",
    "      sanitizePath:  # @schema type:[boolean, null]",
    "      # -- Defines how request headers with non-alphanumeric characters in their names are handled (v3.7.12+).",
    "      # See [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/#aliasheadersstrategy)",
    "      aliasHeadersStrategy:  # @schema enum:[keep, delete, reject, null]; type:[string, null]",
    "      # -- Defines how request headers with underscores in their names are handled (v3.7.6-v3.7.11).",
    "      # Replaced by the aliasHeadersStrategy option for Traefik v3.7.12+.",
    "      # See [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/#underscoreheadersstrategy)",
    "      underscoreHeadersStrategy:  # @schema deprecated; enum:[keep, delete, reject, null]; type:[string, null]",
    "      tls:",
    "        # -- See [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/#opt-http-tls)",
    "        # @default -- true",
    "        enabled: true",
    "        options: \"\"",
    "        certResolver: \"\"",
    "        domains: []",
    "    http3:",
    "      # -- Enable HTTP/3 on the entrypoint. It also enables the http3 experimental feature.",
    "      # See [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/#opt-http3).",
    "      # There are known limitations when trying to listen on same ports for TCP & UDP ([kubernetes#47249](https://github.com/kubernetes/kubernetes/issues/47249#issuecomment-587960741)): this chart works around it using a dual Service.",
    "      enabled: false",
    "      # -- (int) Defines the UDP port to advertise as the HTTP/3 authority.",
    "      advertisedPort:  # @schema type:[integer, null]; minimum:0",
    "    forwardedHeaders:",
    "        # -- Trust forwarded headers information (X-Forwarded-*).",
    "      trustedIPs: []",
    "      insecure: false",
    "      # -- Disable appending RemoteAddr to X-Forwarded-For header.",
    "      notAppendXForwardedFor: false",
    "      # -- (bool) Add the X-Forwarded-Scheme and X-Scheme headers (v3.8+).",
    "      addXForwardedSchemeHeaders:  # @schema type:[boolean, null]",
    "    proxyProtocol:",
    "      # -- Enable the Proxy Protocol header parsing for the entry point",
    "      trustedIPs: []",
    "      insecure: false",
    "    # -- Set transport settings for the entrypoint",
    "    # @default -- nil",
    "    transport:",
    "      respondingTimeouts:",
    "        readTimeout:   # @schema type:[string, integer, null]",
    "        writeTimeout:  # @schema type:[string, integer, null]",
    "        idleTimeout:   # @schema type:[string, integer, null]",
    "      lifeCycle:",
    "        # -- Keep accepting requests this long after SIGTERM, while Kubernetes removes the pod from Service endpoints.",
    "        # Avoids connection errors during rollouts. Set to 0 to stop accepting immediately.",
    "        requestAcceptGraceTimeout: 5s  # @schema type:[string, integer, null]",
    "        graceTimeOut:               # @schema type:[string, integer, null]",
    "      keepAliveMaxRequests:         # @schema type:[integer, null]; minimum:0",
    "      keepAliveMaxTime:             # @schema type:[string, integer, null]",
    "    observability:  # @schema additionalProperties: false",
    "      # -- (bool) Enables metrics for this entryPoint.",
    "      metrics:  # @schema type:[boolean, null]; default: true",
    "      # -- (bool) Enables access-logs for this entryPoint.",
    "      accessLogs:  # @schema type:[boolean, null]; default: true",
    "      # -- (bool) Enables tracing for this entryPoint.",
    "      tracing:  # @schema type:[boolean, null]; default: true",
    "      # -- Defines the tracing verbosity level for this entryPoint.",
    "      traceVerbosity:  # @schema enum:[minimal, detailed, null]; type:[string, null]; default: minimal",
    "  metrics:",
    "    # -- Set to false to disable this entryPoint",
    "    enabled: true",
    "    # -- When using hostNetwork, use another port to avoid conflict with node exporter:",
    "    # https://github.com/prometheus/prometheus/wiki/Default-port-allocations",
    "    port: 9100",
    "    # -- You may not want to expose the metrics port on production deployments.",
    "    # If you want to access it from outside your cluster,",
    "    # use `kubectl port-forward` or create a secure ingress",
    "    expose:",
    "      default: false",
    "    # -- The exposed port for this service",
    "    exposedPort: 9100",
    "    # -- The port protocol (TCP/UDP)",
    "    protocol: TCP",
    "    observability:  # @schema additionalProperties: false",
    "      # -- (bool) Enables metrics for this entryPoint.",
    "      metrics:  # @schema type:[boolean, null]; default: true",
    "      # -- (bool) Enables access-logs for this entryPoint.",
    "      accessLogs:  # @schema type:[boolean, null]; default: true",
    "      # -- (bool) Enables tracing for this entryPoint.",
    "      tracing:  # @schema type:[boolean, null]; default: true",
    "      # -- Defines the tracing verbosity level for this entryPoint.",
    "      traceVerbosity:  # @schema enum:[minimal, detailed, null]; type:[string, null]; default: minimal",
    "",
    "# -- TLS Options are created as [TLSOption CRDs](https://doc.traefik.io/traefik/reference/routing-configuration/kubernetes/crd/tls/tlsoption/)",
    "# When using `labelSelector`, you'll need to set labels on tlsOption accordingly.",
    "# See EXAMPLE.md for details.",
    "tlsOptions: {}",
    "",
    "# -- TLS Store are created as [TLSStore CRDs](https://doc.traefik.io/traefik/reference/routing-configuration/kubernetes/crd/tls/tlsstore/).",
    "# This is useful if you want to set a default certificate. See EXAMPLE.md for details.",
    "tlsStore: {}",
    "",
    "service:  # @schema additionalProperties: false",
    "  enabled: true",
    "  # -- Override the default Service name. Useful for adopting an existing Service (e.g., during migration from another ingress controller).",
    "  nameOverride: \"\"  # @schema type:[string, null]",
    "  # -- Single service exposing both TCP and UDP ports.",
    "  # When set to false, it will create two Service, one for TCP and one for UDP.",
    "  single: true",
    "  # -- Additional annotations applied to both TCP and UDP services (e.g. for cloud provider specific config)",
    "  annotations: {}",
    "  # -- Additional annotations for TCP service only",
    "  annotationsTCP: {}",
    "  # -- Additional annotations for UDP service only",
    "  annotationsUDP: {}",
    "  # -- Additional service labels (e.g. for filtering Service by custom labels)",
    "  labels: {}",
    "  # -- Additional entries here will be added to the Service [spec](https://kubernetes.io/docs/reference/generated/kubernetes-api/v1.35/#servicespec-v1-core).",
    "  # Cannot contain selector or ports entries.",
    "  spec:",
    "    type: LoadBalancer",
    "  # -- Can be used to create multiple Service.",
    "  # See EXAMPLES.md for more details.",
    "  additionalServices: {}  # @schema additionalProperties: {\"type\": \"object\", \"additionalProperties\": false, \"properties\": {\"enabled\": {\"type\": \"boolean\"}, \"single\": {\"type\": \"boolean\"}, \"spec\": {\"type\": \"object\"}, \"labels\": {\"type\": \"object\"}, \"annotations\": {\"type\": \"object\"}, \"annotationsTCP\": {\"type\": \"object\"}, \"annotationsUDP\": {\"type\": \"object\"}}}",
    "",
    "autoscaling:  # @schema additionalProperties: false",
    "  # -- Create HorizontalPodAutoscaler object.",
    "  # See EXAMPLES.md for more details.",
    "  enabled: false",
    "  # -- (int) minReplicas is the lower limit for the number of replicas to which the autoscaler can scale down. It defaults to 1 pod.",
    "  minReplicas:  # @schema type:[integer, null]; minimum:0",
    "  # -- (int) maxReplicas is the upper limit for the number of pods that can be set by the autoscaler; cannot be smaller than MinReplicas.",
    "  maxReplicas:  # @schema type:[integer, null]; minimum:0",
    "  # -- metrics contains the specifications for which to use to calculate the desired replica count (the maximum replica count across all metrics will be used).",
    "  metrics: []",
    "  # -- behavior configures the scaling behavior of the target in both Up and Down directions (scaleUp and scaleDown fields respectively).",
    "  behavior: {}",
    "  # -- scaleTargetRef points to the target resource to scale, and is used for the pods for which metrics should be collected, as well as to actually change the replica count.",
    "  # @default -- Traefik Deployment",
    "  scaleTargetRef:",
    "    apiVersion: apps/v1",
    "    kind: Deployment",
    "    name: \"{{ template \\\"traefik.fullname\\\" . }}\"",
    "",
    "persistence:",
    "  # -- Enable persistence using Persistent Volume Claims",
    "  # ref: http://kubernetes.io/docs/user-guide/persistent-volumes/.",
    "  # It can be used to store TLS certificates along with `certificatesResolvers.<name>.acme.storage`  option",
    "  enabled: false",
    "  name: data",
    "  existingClaim: \"\"",
    "  accessMode: ReadWriteOnce",
    "  size: 128Mi",
    "  storageClass:  # @schema type:[string, null]",
    "  volumeName: \"\"",
    "  path: /data",
    "  annotations: {}",
    "  # -- Only mount a subpath of the Volume into the pod",
    "  subPath: \"\"",
    "  # -- [EmptyDir](https://kubernetes.io/docs/concepts/storage/volumes/#emptydir) options when persistence is disabled",
    "  emptyDir: {}",
    "",
    "# -- Certificates resolvers configuration.",
    "# Ref: https://doc.traefik.io/traefik/reference/install-configuration/tls/certificate-resolvers/acme/",
    "# See EXAMPLES.md for more details.",
    "certificatesResolvers: {}",
    "",
    "# -- If hostNetwork is true, runs traefik in the host network namespace",
    "# To prevent unschedulable pods due to port collisions, if hostNetwork=true",
    "# and replicas>1, a pod anti-affinity is recommended and will be set if the",
    "# affinity is left as default.",
    "hostNetwork: false",
    "",
    "rbac:  # @schema additionalProperties: false",
    "  # -- Whether Role Based Access Control objects like roles and rolebindings should be created",
    "  enabled: true",
    "  # -- When set to true: <br />",
    "  # 1. It switches respectively the use of `ClusterRole` and `ClusterRoleBinding` to `Role` and `RoleBinding`.<br />",
    "  # 2. It adds `disableClusterScopeResources` on Ingress and CRD (Kubernetes) providers<br />",
    "  # **NOTE**: `IngressClass`, `NodePortLB` and **Gateway** provider cannot be used with namespaced RBAC. <br />",
    "  # **NOTE**: with Traefik Hub, a cluster-scoped `ValidatingAdmissionPolicy` is deployed by default but can be opt-out. See `hub.restrictSecretTypes`. <br />",
    "  # See [upstream documentation](https://doc.traefik.io/traefik/reference/install-configuration/providers/kubernetes/kubernetes-ingress/#opt-providers-kubernetesIngress-disableClusterScopeResources) for more details.",
    "  namespaced: false",
    "  # -- Enable user-facing roles",
    "  # https://kubernetes.io/docs/reference/access-authn-authz/rbac/#user-facing-roles",
    "  aggregateTo: []",
    "  # -- List of Kubernetes secrets that are accessible for Traefik when `rbac.namespaced` is true. If empty, then access is granted to every secret. Ignored when `rbac.namespaced` is false (ClusterRole), since Kubernetes RBAC does not support `resourceNames` on cluster-scoped list/watch rules.",
    "  secretResourceNames: []",
    "",
    "# -- The service account the pods will use to interact with the Kubernetes API",
    "serviceAccount:  # @schema additionalProperties: false",
    "  # If set, an existing service account is used",
    "  # If not set, a service account is created automatically using the fullname template",
    "  name: \"\"",
    "",
    "# -- Additional serviceAccount annotations (e.g. for oidc authentication)",
    "serviceAccountAnnotations: {}",
    "",
    "# -- [Resources](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/) for `traefik` container.",
    "resources: {}",
    "",
    "# -- This example pod anti-affinity forces the scheduler to put traefik pods",
    "# on nodes where no other traefik pods are scheduled.",
    "# It should be used when hostNetwork: true to prevent port conflicts",
    "affinity: {}",
    "#  podAntiAffinity:",
    "#    requiredDuringSchedulingIgnoredDuringExecution:",
    "#      - labelSelector:",
    "#          matchLabels:",
    "#            app.kubernetes.io/name: '{{ template \"traefik.name\" . }}'",
    "#            app.kubernetes.io/instance: '{{ .Release.Name }}-{{ include \"traefik.namespace\" . }}'",
    "#        topologyKey: kubernetes.io/hostname",
    "",
    "# -- nodeSelector is the simplest recommended form of node selection constraint.",
    "nodeSelector: {}",
    "# -- Tolerations allow the scheduler to schedule pods with matching taints.",
    "tolerations: []",
    "# -- You can use topology spread constraints to control",
    "# how Pods are spread across your cluster among failure-domains.",
    "topologySpreadConstraints: []",
    "# This example topologySpreadConstraints forces the scheduler to put traefik pods",
    "# on nodes where no other traefik pods are scheduled.",
    "#  - labelSelector:",
    "#      matchLabels:",
    "#        app.kubernetes.io/name: '{{ template \"traefik.name\" . }}'",
    "#    maxSkew: 1",
    "#    topologyKey: kubernetes.io/hostname",
    "#    whenUnsatisfiable: DoNotSchedule",
    "",
    "# -- [Pod Priority and Preemption](https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption/)",
    "priorityClassName: \"\"",
    "",
    "# -- [SecurityContext](https://kubernetes.io/docs/reference/kubernetes-api/workload-resources/pod-v1/#security-context-1)",
    "# @default -- See _values.yaml_",
    "securityContext:",
    "  allowPrivilegeEscalation: false",
    "  capabilities:",
    "    drop: [ALL]",
    "  readOnlyRootFilesystem: true",
    "",
    "# -- [Pod Security Context](https://kubernetes.io/docs/reference/kubernetes-api/workload-resources/pod-v1/#security-context)",
    "# @default -- See _values.yaml_",
    "podSecurityContext:",
    "  runAsGroup: 65532",
    "  runAsNonRoot: true",
    "  runAsUser: 65532",
    "  seccompProfile:",
    "    type: RuntimeDefault",
    "",
    "#",
    "# -- Extra objects to deploy (value evaluated as a template)",
    "#",
    "# In some cases, it can avoid the need for additional, extended or adhoc deployments.",
    "# See #595 for more details and traefik/tests/values/extra.yaml for example.",
    "extraObjects: []",
    "",
    "# -- This field overrides the default Release Namespace for Helm.",
    "# It will not affect optional CRDs such as `ServiceMonitor` and `PrometheusRules`",
    "namespaceOverride: \"\"",
    "",
    "# -- This field overrides the default app.kubernetes.io/instance label for all Objects.",
    "instanceLabelOverride: \"\"",
    "",
    "# -- This field overrides the default version extracted from image.tag. Required when pinning by `image.digest`, since the version cannot be derived from a digest.",
    "versionOverride: \"\"",
    "",
    "# -- overrides the app.kubernetes.io/name label",
    "nameOverride: \"\"",
    "# -- Overrides the resource name for templates (i.e deployment, service, etc..)",
    "fullnameOverride: \"\"",
    "",
    "# Traefik Hub configuration. See https://doc.traefik.io/traefik-hub/",
    "hub:  # @schema additionalProperties: false",
    "  # -- (bool) Install Traefik Hub. Without `hub.token`, it runs in proxy mode: a drop-in Traefik Proxy.",
    "  # @default -- `true` when `hub.token` is set",
    "  enabled:  # @schema type:[boolean, null]",
    "  # -- Name of `Secret` with key 'token' set to a valid license token.",
    "  # It enables API Gateway.",
    "  token: \"\"",
    "  # -- Mount path for token secret.",
    "  tokenMountPath: \"/etc/secrets\"",
    "  # -- Use the hardened image variant. It appends `-hardened` to the tag and defaults the image",
    "  # to `registry.traefik.io/traefik-hub`. Requires `hub.enabled`.",
    "  hardened: false",
    "  # -- (bool) Disables all external network connections.",
    "  offline:  # @schema type:[boolean, null]",
    "  # -- By default, Traefik Hub provider watches all namespaces. When using `rbac.namespaced`, it will watch helm release namespace and namespaces listed in this array.",
    "  namespaces: []  # @schema required:true",
    "  # -- Deploy a `ValidatingAdmissionPolicy` that only allows Traefik Hub to write `Opaque` and `kubernetes.io/tls` Secrets.",
    "  # It prevents Traefik Hub from creating `kubernetes.io/service-account-token` Secrets. Requires `hub.token`.",
    "  # **NOTE**: it is a cluster-scoped resource, also deployed with `rbac.namespaced`. Disable it only if the chart installer cannot create it.",
    "  restrictSecretTypes: true",
    "  apimanagement:",
    "    # -- Set to true in order to enable API Management. Requires a valid license token.",
    "    enabled: false",
    "    admission:",
    "      # -- WebHook admission server listen address. Default: \"0.0.0.0:9943\".",
    "      listenAddr: \"\"",
    "      # -- Certificate name of the WebHook admission server. Default: \"hub-agent-cert\".",
    "      secretName: \"hub-agent-cert\"",
    "      # -- By default, this chart handles directly the tls certificate required for the admission webhook. It's possible to disable this behavior and handle it outside of the chart. See EXAMPLES.md for more details.",
    "      selfManagedCertificate: false",
    "      # -- Set custom certificate for the WebHook admission server. The certificate should be specified with _tls.crt_ and _tls.key_ in base64 encoding.",
    "      customWebhookCertificate: {}",
    "      # -- Set it to false if you need to disable Traefik Hub pod restart when mutating webhook certificate is updated. It's done with a label update.",
    "      restartOnCertificateChange: true",
    "      # -- Set custom annotations.",
    "      annotations: {}",
    "    openApi:",
    "      # -- When set to true, it will only accept paths and methods that are explicitly defined in its OpenAPI specification",
    "      validateRequestMethodAndPath: false",
    "      # -- Interval to refresh the OpenAPI specification, as a Go duration. Must be at least `1m`.",
    "      # @default -- `1m` when unset",
    "      refreshInterval: \"\"",
    "",
    "  mcpgateway:",
    "    # -- Set to true in order to enable AI MCP Gateway. Requires a valid license token.",
    "    enabled: false",
    "    # -- (int) Hard limit for the size of request bodies inspected by the gateway. Accepts a plain integer representing **bytes**. The default value is `1048576` (1 MiB).",
    "    maxRequestBodySize:  # @schema type:[integer, null]; minimum:0",
    "",
    "  aigateway:",
    "    # -- Set to true in order to enable AI Gateway. Requires a valid license token.",
    "    enabled: false",
    "    # -- (int) Hard limit for the size of request bodies inspected by the gateway. Accepts a plain integer representing **bytes**. The default value is `1048576` (1 MiB).",
    "    maxRequestBodySize:  # @schema type:[integer, null]; minimum:0",
    "  providers:",
    "    consulCatalogEnterprise:",
    "      # -- Enable Consul Catalog Enterprise backend with default settings.",
    "      enabled: false",
    "      # -- (bool) Use local agent caching for catalog reads.",
    "      # @default -- false",
    "      cache:  # @schema type:[boolean, null]",
    "      # -- (bool) Enable Consul Connect support.",
    "      # @default -- false",
    "      connectAware:  # @schema type:[boolean, null]",
    "      # -- (bool) Consider every service as Connect capable by default.",
    "      # @default -- false",
    "      connectByDefault:  # @schema type:[boolean, null]",
    "      # -- Constraints is an expression that Traefik matches against the container's labels",
    "      constraints: \"\"",
    "      # -- Default rule.",
    "      # @default -- \"Host(`{{ normalize .Name }}`)\"",
    "      defaultRule: \"\"",
    "      endpoint:",
    "        # -- The address of the Consul server",
    "        address: \"\"",
    "        # -- Data center to use. If not provided, the default agent data center is used",
    "        datacenter: \"\"",
    "        # -- (int) WaitTime limits how long a Watch will block. If not provided, the agent default",
    "        endpointWaitTime:  # @schema type:[integer, null]",
    "        httpauth:",
    "          # -- Basic Auth password",
    "          password: \"\"",
    "          # -- Basic Auth username",
    "          username: \"\"",
    "        # -- The URI scheme for the Consul server",
    "        scheme: \"\"",
    "        tls:",
    "          # -- TLS CA",
    "          ca: \"\"",
    "          # -- TLS cert",
    "          cert: \"\"",
    "          # -- (bool) TLS insecure skip verify",
    "          # @default -- false",
    "          insecureSkipVerify:  # @schema type:[boolean, null]",
    "          # -- TLS key",
    "          key: \"\"",
    "        # -- Token is used to provide a per-request ACL token which overrides the agent's",
    "        token: \"\"",
    "      # -- (bool) Expose containers by default.",
    "      # @default -- true",
    "      exposedByDefault:  # @schema type:[boolean, null]",
    "      # -- Sets the namespaces used to discover services (Consul Enterprise only).",
    "      namespaces: \"\"",
    "      # -- Sets the partition used to discover services (Consul Enterprise only).",
    "      partition: \"\"",
    "      # -- Prefix for consul service tags.",
    "      # @default -- \"traefik\"",
    "      prefix: \"\"",
    "      # -- (int) Interval for checking Consul API.",
    "      # @default -- 15",
    "      refreshInterval:  # @schema type:[integer, null]",
    "      # -- (bool) Forces the read to be fully consistent.",
    "      # @default -- false",
    "      requireConsistent:  # @schema type:[boolean, null]",
    "      # -- Name of the Traefik service in Consul Catalog (needs to be registered via the",
    "      # @default -- \"traefik\"",
    "      serviceName: \"\"",
    "      # -- (bool) Use stale consistency for catalog reads.",
    "      # @default -- false",
    "      stale:  # @schema type:[boolean, null]",
    "      # -- A list of service health statuses to allow taking traffic.",
    "      # @default -- \"passing, warning\"",
    "      strictChecks: \"\"",
    "      # -- (bool) Watch Consul API events.",
    "      # @default -- false",
    "      watch:  # @schema type:[boolean, null]",
    "    # @schema additionalProperties: false",
    "    ec2:",
    "      # -- Enable AWS EC2 provider.",
    "      enabled: false",
    "      # -- AWS region used for EC2 API requests. When empty, the region is retrieved from the EC2 Instance Metadata Service.",
    "      region: \"\"",
    "      # -- AWS access key ID, set together with secretAccessKey. Readable from the Pod spec: prefer IRSA, the instance role or `env`.",
    "      accessKeyID: \"\"",
    "      # -- AWS secret access key, set together with accessKeyID. Readable from the Pod spec: prefer IRSA, the instance role or `env`.",
    "      secretAccessKey: \"\"",
    "      # -- AWS session token, required with temporary credentials (Hub v3.21.7+). Readable from the Pod spec: prefer IRSA, the instance role or `env`.",
    "      sessionToken: \"\"",
    "      # -- (bool) Expose instances by default. When false, only instances with the `traefik.enable=true` tag are exposed.",
    "      # @default -- true",
    "      exposedByDefault:  # @schema type:[boolean, null]",
    "      # -- (int) Polling interval, in seconds, for the EC2 API.",
    "      # @default -- 15",
    "      refreshSeconds:  # @schema type:[integer, null]",
    "      # -- Default rule applied to instances that do not define a router rule tag.",
    "      defaultRule: \"\"",
    "      # -- Expression matched against instance tags to determine whether to create routes for an instance.",
    "      constraints: \"\"",
    "      # -- Default backend IP mode: private, public or ipv6. Overridable per instance with the `traefik.ec2.ipmode` tag.",
    "      ipMode: \"\"  # @schema enum:[\"\", \"private\", \"public\", \"ipv6\"]",
    "      # -- EC2 API filters used to scope instance discovery. List of `{ name: \"<filter>\", values: [\"<value>\"] }` entries.",
    "      filters: []  # @schema item:object",
    "      # @schema additionalProperties: false",
    "      securityGroupPortDiscovery:",
    "        # -- Derive the backend port from the instance security-group rules when no port tag is set.",
    "        enabled: false",
    "        # -- Ports excluded from security-group port discovery. When empty, the provider excludes privileged ports except 80 and 443.",
    "        excludedPorts: []",
    "    microcks:",
    "      # -- Enable Microcks provider.",
    "      enabled: false",
    "      auth:",
    "        # -- Microcks API client ID.",
    "        clientId: \"\"",
    "        # -- Microcks API client secret.",
    "        clientSecret: \"\"",
    "        # -- Microcks API endpoint.",
    "        endpoint: \"\"",
    "        # -- Microcks API token.",
    "        token: \"\"",
    "      # -- Microcks API endpoint.",
    "      endpoint: \"\"",
    "      # -- (int) Polling interval for Microcks API.",
    "      # @default -- 30",
    "      pollInterval:  # @schema type:[integer, null]",
    "      # -- (int) Polling timeout for Microcks API.",
    "      # @default -- 5",
    "      pollTimeout:  # @schema type:[integer, null]",
    "      tls:",
    "        # -- TLS CA",
    "        ca: \"\"",
    "        # -- TLS cert",
    "        cert: \"\"",
    "        # -- (bool) TLS insecure skip verify",
    "        # @default -- false",
    "        insecureSkipVerify:  # @schema type:[boolean, null]",
    "        # -- TLS key",
    "        key: \"\"",
    "    multicluster:",
    "      # -- Enable Multi-cluster provider.",
    "      enabled: false",
    "      # -- (int) Polling interval for Multi-cluster.",
    "      # @default -- 5",
    "      pollInterval:  # @schema type:[integer, null]",
    "      # -- (int) Polling timeout for Multi-cluster.",
    "      # @default -- 5",
    "      pollTimeout:  # @schema type:[integer, null]",
    "      # @schema mergeProperties: true",
    "      # -- Child cluster configurations, keyed by a unique name.",
    "      # @default -- {}",
    "      children:",
    "        # @schema additionalProperties: false",
    "        cluster-1:",
    "          # -- URL of the child cluster's uplink entrypoint.",
    "          address: \"\"",
    "          # -- TLS and transport configuration for connecting to this child.",
    "          # @default -- {}",
    "          serversTransport:",
    "            # -- (bool) Disable TLS certificate verification. **Not recommended for production.**",
    "            # @default -- false",
    "            insecureSkipVerify:  # @schema type:[boolean, null]",
    "            # -- Server name used for SNI and certificate verification.",
    "            serverName: \"\"",
    "            rootCAs: []",
    "            certificates: []",
    "            # -- (int) Maximum idle connections per host.",
    "            # @default -- 200",
    "            maxIdleConnsPerHost:  # @schema type:[integer, null]",
    "            # -- (bool) Disable HTTP/2 for connections to this child.",
    "            # @default -- false",
    "            disableHTTP2:  # @schema type:[boolean, null]",
    "            # -- Minimum TLS version (e.g. `VersionTLS12`, `VersionTLS13`).",
    "            minVersion: \"\"",
    "            # -- Maximum TLS version (e.g. `VersionTLS12`, `VersionTLS13`).",
    "            maxVersion: \"\"",
    "            # -- List of supported cipher suites for TLS versions up to 1.2.",
    "            cipherSuites: []",
    "            # -- URI used to match against SAN URIs during the server's certificate verification.",
    "            peerCertURI: \"\"",
    "            forwardingTimeouts:",
    "              # @schema type:[string, integer, null]",
    "              # -- Timeout for establishing connections.",
    "              # @default -- 30s",
    "              dialTimeout:",
    "              # @schema type:[string, integer, null]",
    "              # -- Timeout for reading response headers.",
    "              # @default -- 0s",
    "              responseHeaderTimeout:",
    "              # @schema type:[string, integer, null]",
    "              # -- Timeout for idle connections.",
    "              # @default -- 90s",
    "              idleConnTimeout:",
    "              # @schema type:[string, integer, null]",
    "              # -- Timeout for HTTP/2 server ping frames.",
    "              # @default -- 15s",
    "              pingTimeout:",
    "              # @schema type:[string, integer, null]",
    "              # -- Timeout for HTTP/2 connection idle reads.",
    "              # @default -- 0s",
    "              readIdleTimeout:",
    "              # @schema type:[string, integer, null]",
    "              # -- Timeout for reading the request body.",
    "              # @default -- 0s",
    "              readTimeout:",
    "              # @schema type:[string, integer, null]",
    "              # -- Timeout for writing the response.",
    "              # @default -- 0s",
    "              writeTimeout:",
    "            spiffe:",
    "              ids: []",
    "              # @schema type:[string, integer, null]",
    "              # -- SPIFFE trust domain.",
    "              trustDomain: \"\"",
    "    # @schema additionalProperties: false",
    "    nutanixPrismCentral:",
    "      # -- Enable Nutanix Prism Central provider.",
    "      enabled: false",
    "      # -- Prism Central endpoint.",
    "      endpoint: \"\"",
    "      # -- Prism Central username.",
    "      username: \"\"",
    "      # -- Prism Central password.",
    "      password: \"\"",
    "      # -- Prism Central API key.",
    "      apiKey: \"\"",
    "      # -- SP Central tenant name. When set, back ends are discovered as this SP Central tenant.",
    "      tenantName: \"\"",
    "      # -- Base configuration file path.",
    "      filename: \"\"",
    "      # -- (int) Polling interval for Nutanix Prism Central API.",
    "      # @default -- 30",
    "      pollInterval:  # @schema type:[integer, null]",
    "      # -- (int) Polling timeout for Nutanix Prism Central API.",
    "      # @default -- 5",
    "      pollTimeout:  # @schema type:[integer, null]",
    "      # -- Category key used to derive the service name.",
    "      # @default -- \"TraefikServiceName\"",
    "      serviceNameCategoryKey: \"\"",
    "      # -- Filter VMs by VPCs. List of `{ uuid: \"<vpc-uuid>\" }` entries.",
    "      allowedVpcs: []",
    "      tls:",
    "        # -- TLS CA",
    "        ca: \"\"",
    "        # -- TLS cert",
    "        cert: \"\"",
    "        # -- TLS key",
    "        key: \"\"",
    "        # -- (bool) TLS insecure skip verify",
    "        # @default -- false",
    "        insecureSkipVerify:  # @schema type:[boolean, null]",
    "    # @schema additionalProperties: false",
    "    vcenter:",
    "      # -- Enable VMware vCenter provider.",
    "      enabled: false",
    "      # -- vCenter or ESXi endpoint (host, host:port or URL).",
    "      endpoint: \"\"",
    "      # -- vCenter username. Use it with `password`.",
    "      username: \"\"",
    "      # @schema additionalProperties: false",
    "      password:",
    "        # -- Name of the Secret that holds the vCenter password.",
    "        secretName: \"\"",
    "        # -- Key of the vCenter password in the Secret.",
    "        key: \"password\"",
    "      # @schema additionalProperties: false",
    "      solutionUser:",
    "        # -- Name of the Secret that holds the certificate and the private key of the vCenter SSO solution user.",
    "        secretName: \"\"",
    "        # -- Key of the certificate in the Secret.",
    "        certificateKey: \"tls.crt\"",
    "        # -- Key of the private key in the Secret.",
    "        privateKeyKey: \"tls.key\"",
    "      # @schema additionalProperties: false",
    "      tls:",
    "        # -- TLS CA",
    "        ca: \"\"",
    "        # -- TLS cert",
    "        cert: \"\"",
    "        # -- TLS key",
    "        key: \"\"",
    "        # -- (bool) TLS insecure skip verify. Default: false.",
    "        insecureSkipVerify:  # @schema type:[boolean, null]",
    "      # -- Limits discovery to one branch of the vSphere inventory.",
    "      inventoryPath: \"\"",
    "      # -- (bool) Expose VMs by default. A VM needs a port label to get a route. Default: false.",
    "      exposedByDefault:  # @schema type:[boolean, null]",
    "      # -- Expression that Traefik matches against the VM labels to create routes.",
    "      constraints: \"\"",
    "      # -- (string) Default backend IP mode: `ipv4` or `ipv6`. Default: `ipv4`.",
    "      ipMode:  # @schema enum:[ipv4, ipv6, null]; type:[string, null]",
    "",
    "  redis:",
    "    # -- (bool) Enable Redis Cluster. Default: true.",
    "    cluster:    # @schema type:[boolean, null]",
    "    # -- (int) Database used to store information. Default: 0.",
    "    database:   # @schema type:[integer, null]",
    "    # -- Endpoints of the Redis instances to connect to. Default: \"\".",
    "    endpoints: \"\"",
    "    # -- The username to use when connecting to Redis endpoints. Default: \"\".",
    "    username: \"\"",
    "    # -- The password to use when connecting to Redis endpoints. Default: \"\".",
    "    password: \"\"",
    "    sentinel:",
    "      # -- Name of the set of main nodes to use for main selection. Required when using Sentinel. Default: \"\".",
    "      masterset: \"\"",
    "      # -- Username to use for sentinel authentication (can be different from endpoint username). Default: \"\".",
    "      username: \"\"",
    "      # -- Password to use for sentinel authentication (can be different from endpoint password). Default: \"\".",
    "      password: \"\"",
    "    # -- Timeout applied on connection with redis. Default: \"0s\".",
    "    timeout: \"\"",
    "    tls:",
    "      # -- Path to the certificate authority used for the secured connection.",
    "      ca: \"\"",
    "      # -- Path to the public certificate used for the secure connection.",
    "      cert: \"\"",
    "      # -- Path to the private key used for the secure connection.",
    "      key: \"\"",
    "      # -- When insecureSkipVerify is set to true, the TLS connection accepts any certificate presented by the server. Default: false.",
    "      insecureSkipVerify: false",
    "  # -- (bool) Enable export of error logs to the platform. Default: true.",
    "  sendlogs:  # @schema type:[boolean, null]",
    "",
    "  # @schema additionalProperties: false",
    "  # -- Tamper-evident transparency logs. It's enabled as soon as a `driver` is configured.",
    "  # Requires a valid license token.",
    "  # @default -- See _values.yaml_",
    "  transparencyLogs:",
    "    # @schema additionalProperties: false",
    "    # -- Storage backend for the transparency log tree. Exactly one of `posix`, `gcp` or `aws` can be set.",
    "    driver:",
    "      # @schema additionalProperties: false",
    "      posix:",
    "        # -- Local filesystem path where the transparency log is stored.",
    "        path: \"\"",
    "      # @schema additionalProperties: false",
    "      gcp:",
    "        # -- Name of the GCS bucket used to store log state.",
    "        bucket: \"\"",
    "        # -- Prefix prepended to all log resource paths, to store multiple logs in one bucket.",
    "        bucketPrefix: \"\"",
    "        # -- GCP resource URI of the Spanner database instance to use.",
    "        spanner: \"\"",
    "      # @schema additionalProperties: false",
    "      aws:",
    "        # -- Name of the S3 bucket used to store log state.",
    "        bucket: \"\"",
    "        # -- Prefix prepended to all log resource paths, to store multiple logs in one bucket.",
    "        bucketPrefix: \"\"",
    "        # -- DSN of the MySQL instance to use. It carries the database password: treat it as a secret.",
    "        dsn: \"\"",
    "        # -- (int) Maximum number of open connections to the MySQL database.",
    "        maxOpenConns:  # @schema type:[integer, null]; minimum:0",
    "        # -- (int) Maximum number of idle connections in the MySQL connection pool.",
    "        maxIdleConns:  # @schema type:[integer, null]; minimum:0",
    "    # -- Private key used to sign each checkpoint, as a file path. It's required as soon as a `driver` is set and it needs to be mounted in the pod, see EXAMPLES.md.",
    "    signerPrivateKey: \"\"",
    "    # -- Interval between checkpoint writes, as a Go duration. Must be at least `100ms`.",
    "    # @default -- `1s` when unset",
    "    checkpointInterval: \"\"",
    "    # -- (bool) Also store the full rendered log line, not only its hash. Not recommended in production. Default: false.",
    "    debug:  # @schema type:[boolean, null]",
    "    # @schema additionalProperties: false",
    "    # -- Witnesses cosigning each checkpoint.",
    "    # @default -- See _values.yaml_",
    "    witnessGroup:",
    "      # -- (int) Minimum number of witnesses that must cosign for the group to be satisfied. It cannot exceed the number of configured witnesses. Default: 1.",
    "      threshold:  # @schema type:[integer, null]; minimum:1",
    "      # -- Maximum time to wait for witnesses to cosign a checkpoint, as a Go duration.",
    "      # @default -- `5s` when unset",
    "      timeout: \"\"",
    "      # -- (bool) Publish checkpoints even when the witness policy cannot be satisfied. Intended only for a non-blocking adoption of witnessing. Default: false.",
    "      failOpen:  # @schema type:[boolean, null]",
    "      # -- (list) Witnesses cosigning each checkpoint. At least one is required when `threshold`, `timeout` or `failOpen` is set. List of `{ url: \"<url>\", key: \"<path-or-content>\" }` entries.",
    "      witnesses:  # @schema type:[array, null]; item:object; minItems:1",
    "",
    "  tracing:",
    "    additionalTraceHeaders:",
    "      # -- Tracing headers to duplicate.",
    "      # To configure the following, tracing.otlp.enabled needs to be set to true.",
    "      # @default -- See below",
    "      enabled: false",
    "      traceContext:",
    "        # -- Name of the header that will contain the parent-id header copy.",
    "        parentId: \"\"",
    "        # -- Name of the header that will contain the trace-id copy.",
    "        traceId: \"\"",
    "        # -- Name of the header that will contain the traceparent copy.",
    "        traceParent: \"\"",
    "        # -- Name of the header that will contain the tracestate copy.",
    "        traceState: \"\"",
    "",
    "  # Define private plugin sources",
    "  pluginRegistry:",
    "    sources: {}",
    "",
    "# -- Required for OCI Marketplace integration.",
    "# See https://docs.public.content.oci.oraclecloud.com/en-us/iaas/Content/Marketplace/understanding-helm-charts.htm",
    "# @default -- See _values.yaml_",
    "oci_meta:",
    "  # -- Enable specific values for Oracle Cloud Infrastructure",
    "  enabled: false",
    "  # -- It needs to be an ocir repo",
    "  repo: traefik",
    "  images:",
    "    proxy:",
    "      image: traefik",
    "      tag: latest",
    "    hub:",
    "      image: traefik-hub",
    "      tag: latest",
    "",
    "# -- Required for IBM Cloud Marketplace integration.",
    "# Injected by IBM Cloud Catalog when deploying via IBM Cloud Schematics. This value is not used by the chart.",
    "offering_version: \"\"  # @schema type:[string, null]",
    "",
    "# -- Allow the Helm chart to be used as optional subchart.",
    "enabled: true  # @schema type:boolean; const:true",
    '',
  ].join('\n');

  var TRAEFIK_CRD_KINDS = [
    ['traefik.io', 'IngressRoute', 'ingressroutes'], ['traefik.io', 'IngressRouteTCP', 'ingressroutetcps'], ['traefik.io', 'IngressRouteUDP', 'ingressrouteudps'],
    ['traefik.io', 'Middleware', 'middlewares'], ['traefik.io', 'MiddlewareTCP', 'middlewaretcps'], ['traefik.io', 'ServersTransport', 'serverstransports'],
    ['traefik.io', 'ServersTransportTCP', 'serverstransporttcps'], ['traefik.io', 'TLSOption', 'tlsoptions'], ['traefik.io', 'TLSStore', 'tlsstores'], ['traefik.io', 'TraefikService', 'traefikservices'],
    ['hub.traefik.io', 'AccessControlPolicy', 'accesscontrolpolicies', 'Cluster'], ['hub.traefik.io', 'AIService', 'aiservices'], ['hub.traefik.io', 'APIAccess', 'apiaccesses'],
    ['hub.traefik.io', 'APIPlan', 'apiplans'], ['hub.traefik.io', 'APIPortal', 'apiportals'], ['hub.traefik.io', 'APIRateLimit', 'apiratelimits'], ['hub.traefik.io', 'API', 'apis'],
    ['hub.traefik.io', 'APIBundle', 'apibundles'], ['hub.traefik.io', 'APICatalogItem', 'apicatalogitems'], ['hub.traefik.io', 'APIVersion', 'apiversions'],
    ['hub.traefik.io', 'ManagedSubscription', 'managedsubscriptions'],
  ];
  function traefikCrds() {
    return TRAEFIK_CRD_KINDS.map(function (k) {
      var v = k[0] === 'traefik.io' ? 'v1alpha1' : 'v1alpha1';
      return {
        apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition',
        metadata: { annotations: { 'controller-gen.kubebuilder.io/version': 'v0.16.1' }, name: k[2] + '.' + k[0] },
        spec: { group: k[0], names: { kind: k[1], listKind: k[1] + 'List', plural: k[2], singular: k[1].toLowerCase() }, scope: k[3] || 'Namespaced',
          versions: [{ name: v, schema: { openAPIV3Schema: { description: k[1] + ' is the CRD implementation of a Traefik ' + k[1] + '.', type: 'object', properties: { apiVersion: { type: 'string' }, kind: { type: 'string' }, metadata: { type: 'object' }, spec: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true } }, required: ['metadata', 'spec'] } }, served: true, storage: true }] },
      };
    });
  }

  function trunc63(s) { return s.slice(0, 63).replace(/-+$/, ''); }
  function traefikNames(values, release) {
    var name = values.nameOverride || 'traefik';
    var full = values.fullnameOverride ? trunc63(values.fullnameOverride) : release.name.indexOf(name) >= 0 ? trunc63(release.name) : trunc63(release.name + '-' + name);
    var ns = values.namespaceOverride || release.namespace;
    var instance = values.instanceLabelOverride || trunc63(release.name + '-' + ns);
    return { full: full, ns: ns, instance: instance, name: name };
  }

  function proxyAtLeast(tag, min) {
    var a = /^(?:v)?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(tag).replace(/^(experimental|latest)-/, '')), b = /^v(\d+)\.(\d+)\.(\d+)/.exec(min);
    if (!a) return true;
    var x = [+a[1], +a[2], +(a[3] || 0)], y = [+b[1], +b[2], +b[3]];
    for (var i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
    return true;
  }
  function gwSpec(values, listeners) {
    var spec = { gatewayClassName: (values.gatewayClass && values.gatewayClass.name) || 'traefik' };
    if (values.gateway.infrastructure && Object.keys(values.gateway.infrastructure).length) spec.infrastructure = values.gateway.infrastructure;
    if (values.gateway.defaultScope) spec.defaultScope = values.gateway.defaultScope;
    if (values.gateway.allowedListeners) spec.allowedListeners = values.gateway.allowedListeners;
    spec.listeners = listeners;
    return spec;
  }
  /* The Gateway API release the chart's NOTES tell the user to install for a given proxy version (traefik.gatewayAPIVersion helper). */
  function gatewayApiFor(tag) {
    if (proxyAtLeast(tag, 'v3.8.0')) return 'v1.7.0';
    if (proxyAtLeast(tag, 'v3.7.15')) return 'v1.6.3';
    if (proxyAtLeast(tag, 'v3.7.14')) return 'v1.6.2';
    if (proxyAtLeast(tag, 'v3.7.10')) return 'v1.6.1';
    return 'v1.5.1';
  }

  function traefikRender(values, release, cluster) {
    var n = traefikNames(values, release);
    var tag = values.image.tag || release.appVersion || KS.versions.traefik;
    var image = (values.image.registry || (values.global && values.global.imageRegistry) || 'docker.io') + '/' + (values.image.repository || 'traefik') + ':' + tag;
    var sel = { 'app.kubernetes.io/name': n.name, 'app.kubernetes.io/instance': n.instance };
    var labels = Object.assign({}, sel, { 'helm.sh/chart': 'traefik-' + (release.chartVersion || KS.versions.traefikChart).replace('+', '_'), 'app.kubernetes.io/managed-by': 'Helm' }, values.commonLabels || {});
    var ports = values.ports || {};
    var portNames = Object.keys(ports).filter(function (p) { return ports[p] && ports[p].port && ports[p].enabled !== false; });
    var gw = values.providers && values.providers.kubernetesGateway && values.providers.kubernetesGateway.enabled;
    var args = [];
    var gl = values.global || {};
    if (gl.checkNewVersion === false) args.push('--global.checkNewVersion=false');
    if (gl.sendAnonymousUsage) args.push('--global.sendAnonymousUsage');
    if (gl.notAppendXForwardedFor) args.push('--global.notAppendXForwardedFor=true');
    if (gl.aliasHeadersStrategy) args.push('--global.aliasHeadersStrategy=' + gl.aliasHeadersStrategy);
    portNames.slice().sort().forEach(function (p) { args.push('--entryPoints.' + p + '.address=:' + ports[p].port + '/' + String(ports[p].protocol || 'TCP').toLowerCase()); });
    var apiV = values.api || {};
    if (apiV.dashboard !== undefined && apiV.dashboard !== null) args.push('--api.dashboard=' + apiV.dashboard);
    if (apiV.insecure) args.push('--api.insecure=true');
    if (apiV.debug) args.push('--api.debug=true');
    args.push('--ping=true');
    if (values.core && values.core.defaultRuleSyntax) args.push('--core.defaultRuleSyntax=' + values.core.defaultRuleSyntax);
    if (values.metrics && values.metrics.addInternals) args.push('--metrics.addinternals');
    if (values.metrics && values.metrics.prometheus) args.push('--metrics.prometheus=true', '--metrics.prometheus.entrypoint=' + (values.metrics.prometheus.entryPoint || 'metrics'));
    var prov = values.providers || {};
    if (prov.kubernetesCRD && prov.kubernetesCRD.enabled) {
      args.push('--providers.kubernetescrd');
      if (prov.kubernetesCRD.allowEmptyServices) args.push('--providers.kubernetescrd.allowEmptyServices=true');
    }
    if (prov.kubernetesIngress && prov.kubernetesIngress.enabled) {
      args.push('--providers.kubernetesingress');
      if (prov.kubernetesIngress.allowEmptyServices) args.push('--providers.kubernetesingress.allowEmptyServices=true');
      if (prov.kubernetesIngress.publishedService && prov.kubernetesIngress.publishedService.enabled) args.push('--providers.kubernetesingress.ingressendpoint.publishedservice=' + n.ns + '/' + n.full);
    }
    if (gw) {
      var kg = prov.kubernetesGateway || {};
      args.push('--providers.kubernetesgateway');
      if (kg.statusAddress && kg.statusAddress.ip) args.push('--providers.kubernetesgateway.statusaddress.ip=' + kg.statusAddress.ip);
      if (!kg.statusAddress || !kg.statusAddress.service || kg.statusAddress.service.enabled !== false) args.push('--providers.kubernetesgateway.statusaddress.service.name=' + ((kg.statusAddress && kg.statusAddress.service && kg.statusAddress.service.name) || n.full), '--providers.kubernetesgateway.statusaddress.service.namespace=' + ((kg.statusAddress && kg.statusAddress.service && kg.statusAddress.service.namespace) || n.ns));
      if (kg.experimentalChannel) args.push('--providers.kubernetesgateway.experimentalchannel=true');
      if (kg.labelSelector) args.push('--providers.kubernetesgateway.labelSelector=' + kg.labelSelector);
      var gcArg = kg.gatewayClass || (!kg.labelSelector && values.gatewayClass && values.gatewayClass.enabled && proxyAtLeast(tag, 'v3.8.0') ? (values.gatewayClass.name || 'traefik') : '');
      if (gcArg) args.push('--providers.kubernetesgateway.gatewayClass=' + gcArg);
    }
    portNames.slice().sort().forEach(function (pn) { var pt = ports[pn]; if ((pt.http && pt.http.tls && pt.http.tls.enabled) || (pt.tls && pt.tls.enabled)) args.push('--entryPoints.' + pn + '.http.tls=true'); });
    var logV = values.log || {};
    if (logV.format) args.push('--log.format=' + logV.format);
    if (logV.level) args.push('--log.level=' + String(logV.level).toUpperCase());
    if (values.accessLog && values.accessLog.enabled) args.push('--accesslog=true', '--accesslog.format=' + (values.accessLog.format || 'common'));
    args = args.concat(values.additionalArguments || []);
    var objs = [];
    var saName = (values.serviceAccount && values.serviceAccount.name) || n.full;
    if (!(values.serviceAccount && values.serviceAccount.name)) {
      objs.push({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: n.full, namespace: n.ns, labels: labels, annotations: values.serviceAccountAnnotations && Object.keys(values.serviceAccountAnnotations).length ? values.serviceAccountAnnotations : undefined }, automountServiceAccountToken: false });
    }
    if (values.rbac && values.rbac.enabled) {
      var rules = [
        { apiGroups: [''], resources: ['configmaps', 'nodes', 'services'], verbs: ['get', 'list', 'watch'] },
        { apiGroups: ['discovery.k8s.io'], resources: ['endpointslices'], verbs: ['list', 'watch'] },
        { apiGroups: [''], resources: ['secrets'], verbs: ['get', 'list', 'watch'] },
        { apiGroups: ['extensions', 'networking.k8s.io'], resources: ['ingressclasses', 'ingresses'], verbs: ['get', 'list', 'watch'] },
        { apiGroups: ['extensions', 'networking.k8s.io'], resources: ['ingresses/status'], verbs: ['update'] },
        { apiGroups: ['traefik.io'], resources: ['middlewares', 'middlewaretcps', 'ingressroutes', 'traefikservices', 'ingressroutetcps', 'ingressrouteudps', 'tlsoptions', 'tlsstores', 'serverstransports', 'serverstransporttcps'], verbs: ['get', 'list', 'watch'] },
      ];
      if (gw) {
        var v38 = proxyAtLeast(tag, 'v3.8.0');
        if (v38) rules.push({ apiGroups: ['certificates.k8s.io'], resources: ['clustertrustbundles'], verbs: ['list', 'watch'] });
        rules.push({ apiGroups: [''], resources: ['namespaces'], verbs: ['list', 'watch'] });
        rules.push({ apiGroups: ['gateway.networking.k8s.io'], resources: ['backendtlspolicies', 'gatewayclasses', 'gateways', 'grpcroutes', 'httproutes'].concat(v38 ? ['listenersets'] : [], ['referencegrants', 'tcproutes', 'tlsroutes']), verbs: ['get', 'list', 'watch'] });
        rules.push({ apiGroups: ['gateway.networking.k8s.io'], resources: ['backendtlspolicies/status', 'gatewayclasses/status', 'gateways/status', 'grpcroutes/status', 'httproutes/status'].concat(v38 ? ['listenersets/status'] : [], ['tcproutes/status', 'tlsroutes/status']), verbs: ['update'] });
      }
      objs.push({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: n.full + '-' + n.ns, labels: labels }, rules: rules });
      objs.push({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: n.full + '-' + n.ns, labels: labels }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: n.full + '-' + n.ns }, subjects: [{ kind: 'ServiceAccount', name: saName, namespace: n.ns }] });
    }
    var rp = values.readinessProbe || {}, lp = values.livenessProbe || {};
    var tport = (ports.traefik && ports.traefik.port) || 8080;
    var container = {
      image: image, imagePullPolicy: values.image.pullPolicy || 'IfNotPresent', name: 'traefik',
      resources: values.resources || {},
      readinessProbe: { httpGet: { path: '/ping', port: tport, scheme: 'HTTP' }, failureThreshold: rp.failureThreshold, initialDelaySeconds: rp.initialDelaySeconds, periodSeconds: rp.periodSeconds, successThreshold: rp.successThreshold, timeoutSeconds: rp.timeoutSeconds },
      livenessProbe: { httpGet: { path: '/ping', port: tport, scheme: 'HTTP' }, failureThreshold: lp.failureThreshold, initialDelaySeconds: lp.initialDelaySeconds, periodSeconds: lp.periodSeconds, successThreshold: lp.successThreshold, timeoutSeconds: lp.timeoutSeconds },
      lifecycle: undefined,
      ports: portNames.slice().sort().map(function (p) { return { name: p, containerPort: ports[p].port, protocol: ports[p].protocol || 'TCP' }; }),
      securityContext: values.securityContext,
      volumeMounts: [{ name: 'data', mountPath: '/data' }, { name: 'tmp', mountPath: '/tmp' }],
      args: args,
      env: [{ name: 'POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } }, { name: 'POD_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } }].concat(values.env || []),
    };
    var dep = values.deployment || {};
    var podSpec = {
      serviceAccountName: saName, automountServiceAccountToken: true, terminationGracePeriodSeconds: dep.terminationGracePeriodSeconds || 60, hostNetwork: false,
      containers: [container], volumes: [{ name: 'data', emptyDir: {} }, { name: 'tmp', emptyDir: {} }], securityContext: values.podSecurityContext,
    };
    if (values.nodeSelector && Object.keys(values.nodeSelector).length) podSpec.nodeSelector = values.nodeSelector;
    if (values.tolerations && values.tolerations.length) podSpec.tolerations = values.tolerations;
    if (values.priorityClassName) podSpec.priorityClassName = values.priorityClassName;
    var podMeta = { annotations: Object.assign({ 'prometheus.io/scrape': 'true', 'prometheus.io/path': '/metrics', 'prometheus.io/port': String((ports.metrics && ports.metrics.port) || 9100) }, dep.podAnnotations || {}), labels: Object.assign({}, labels, dep.podLabels || {}) };
    if (dep.enabled !== false) {
      if (dep.kind === 'DaemonSet') {
        objs.push({ apiVersion: 'apps/v1', kind: 'DaemonSet', metadata: { name: n.full, namespace: n.ns, labels: Object.assign({}, labels, dep.labels || {}), annotations: dep.annotations && Object.keys(dep.annotations).length ? dep.annotations : undefined },
          spec: { selector: { matchLabels: sel }, updateStrategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 1 } }, minReadySeconds: dep.minReadySeconds || 0, template: { metadata: podMeta, spec: podSpec } } });
      } else {
        var us = values.updateStrategy || {};
        objs.push({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: n.full, namespace: n.ns, labels: Object.assign({}, labels, dep.labels || {}), annotations: dep.annotations && Object.keys(dep.annotations).length ? dep.annotations : undefined },
          spec: { replicas: dep.replicas === undefined ? 1 : dep.replicas, revisionHistoryLimit: dep.revisionHistoryLimit === null ? undefined : dep.revisionHistoryLimit, selector: { matchLabels: sel },
            strategy: { type: us.type || 'RollingUpdate', rollingUpdate: us.type === 'Recreate' ? undefined : { maxUnavailable: us.rollingUpdate ? us.rollingUpdate.maxUnavailable : 0, maxSurge: us.rollingUpdate ? us.rollingUpdate.maxSurge : 1 } },
            minReadySeconds: dep.minReadySeconds || 0, template: { metadata: podMeta, spec: podSpec } } });
      }
    }
    var svc = values.service || {};
    if (svc.enabled !== false) {
      var sports = portNames.slice().sort().filter(function (p) { return ports[p].expose && ports[p].expose.default; }).map(function (p) {
        var o = { port: ports[p].exposedPort || ports[p].port, name: p, targetPort: ports[p].targetPort || p, protocol: ports[p].protocol || 'TCP' };
        if (ports[p].nodePort) o.nodePort = ports[p].nodePort;
        return o;
      });
      var sp = Object.assign({ type: svc.type || 'LoadBalancer', selector: sel, ports: sports }, svc.spec || {});
      objs.push({ apiVersion: 'v1', kind: 'Service', metadata: { name: n.full, namespace: n.ns, labels: Object.assign({}, labels, svc.labels || {}), annotations: svc.annotations && Object.keys(svc.annotations).length ? svc.annotations : undefined }, spec: sp });
    }
    if (values.ingressClass && values.ingressClass.enabled) {
      var icAnn = values.ingressClass.isDefaultClass ? { 'ingressclass.kubernetes.io/is-default-class': 'true' } : undefined;
      objs.push({ apiVersion: 'networking.k8s.io/v1', kind: 'IngressClass', metadata: { name: values.ingressClass.name || n.full, labels: labels, annotations: icAnn }, spec: { controller: 'traefik.io/ingress-controller' } });
    }
    var hasGwCrd = !!(cluster && P.find(cluster, 'CustomResourceDefinition', null, 'gatewayclasses.gateway.networking.k8s.io'));
    if (gw && hasGwCrd) {
      if (values.gatewayClass && values.gatewayClass.enabled) {
        objs.push({ apiVersion: 'gateway.networking.k8s.io/v1', kind: 'GatewayClass', metadata: { name: values.gatewayClass.name || 'traefik', labels: Object.assign({}, labels, values.gatewayClass.labels || {}) }, spec: { controllerName: TRAEFIK_CTRL } });
      }
      if (values.gateway && values.gateway.enabled) {
        var listeners = Object.keys(values.gateway.listeners || {}).map(function (lname) {
          var l = values.gateway.listeners[lname];
          var o = { name: lname, port: l.port, protocol: l.protocol || 'HTTP' };
          if (l.hostname) o.hostname = l.hostname;
          if (l.namespacePolicy) o.allowedRoutes = { namespaces: { from: l.namespacePolicy } };
          if (l.certificateRefs || l.mode) { o.tls = {}; if (l.mode) o.tls.mode = l.mode; if (l.certificateRefs) o.tls.certificateRefs = l.certificateRefs; }
          return o;
        });
        objs.push({ apiVersion: 'gateway.networking.k8s.io/v1', kind: 'Gateway', metadata: { name: values.gateway.name || 'traefik-gateway', namespace: values.gateway.namespace || n.ns, labels: labels, annotations: values.gateway.annotations && Object.keys(values.gateway.annotations).length ? values.gateway.annotations : undefined },
          spec: gwSpec(values, listeners) });
      }
    }
    (values.extraObjects || []).forEach(function (o) { if (o && typeof o === 'object') objs.push(o); });
    return objs;
  }

  KS.charts.register('traefik/traefik', {
    repo: 'traefik', repoUrl: 'https://traefik.github.io/charts', name: 'traefik', oci: 'oci://ghcr.io/traefik/helm/traefik',
    versions: Object.keys(TRAEFIK_APP), appVersion: KS.versions.traefik, appVersions: TRAEFIK_APP,
    description: 'A Traefik based Kubernetes ingress controller', home: 'https://traefik.io/',
    icon: 'https://raw.githubusercontent.com/traefik/traefik/v2.3.3/docs/content/assets/img/traefik.logo.png',
    keywords: ['traefik', 'ingress', 'networking'], kubeVersion: '>=1.30.0-0',
    sources: ['https://github.com/traefik/traefik', 'https://github.com/traefik/traefik-helm-chart'],
    maintainers: [{ email: 'michel.loiseleur@traefik.io', name: 'mloiseleur' }, { email: 'remi.buisson@traefik.io', name: 'darkweaver87' }, { name: 'jnoordsij' }],
    values: TRAEFIK_VALUES,
    readme: '# Traefik\n\n[Traefik](https://traefik.io/) is a modern HTTP reverse proxy and load balancer made to deploy\nmicroservices with ease.\n\n## Installing\n\n```bash\nhelm repo add traefik https://traefik.github.io/charts\nhelm repo update\nhelm install traefik traefik/traefik\n```\n',
    crds: function () { return traefikCrds(); },
    render: traefikRender,
    notes: function (values, release) {
      // templates/NOTES.txt of chart 43.x: the deploy line, then (Gateway provider on) the Gateway API CRD hint.
      var n = traefikNames(values, release);
      var tag = values.image.tag || release.appVersion;
      var img = (values.image.registry || (values.global && values.global.imageRegistry) || 'docker.io') + '/' + (values.image.repository || 'traefik') + ':' + tag;
      var out = '\n\n' + release.name + ' with ' + img + ' has been deployed successfully on ' + n.ns + ' namespace!\n';
      if (values.providers && values.providers.kubernetesGateway && values.providers.kubernetesGateway.enabled) {
        out += '\n\u2139\uFE0F Gateway API CRDs are not shipped with this chart. Install or update them before deploying Traefik:\n  kubectl apply -f https://github.com/kubernetes-sigs/gateway-api/releases/download/' + gatewayApiFor(tag) + '/standard-install.yaml\n';
        if (!proxyAtLeast(tag, 'v3.8.0') && values.providers.kubernetesGateway.experimentalChannel) out += 'For TCPRoute on this Proxy version, use experimental-install.yaml instead of standard-install.yaml.\n';
        if (values.providers.kubernetesGateway.labelSelector && proxyAtLeast(tag, 'v3.8.0')) out += '\n\u26A0\uFE0F DEPRECATION WARNING: \'providers.kubernetesGateway.labelSelector\' is deprecated in Traefik Proxy v3.8.\nSet \'providers.kubernetesGateway.gatewayClass\' to the name of the GatewayClass to watch instead.\nThe two options cannot be used together.\n';
      }
      return out;
    },
    sourceFor: function (o) {
      return { ServiceAccount: 'templates/rbac/serviceaccount.yaml', ClusterRole: 'templates/rbac/clusterrole.yaml', ClusterRoleBinding: 'templates/rbac/clusterrolebinding.yaml',
        Deployment: 'templates/deployment.yaml', DaemonSet: 'templates/daemonset.yaml', Service: 'templates/service.yaml', IngressClass: 'templates/ingressclass.yaml',
        GatewayClass: 'templates/gatewayclass.yaml', Gateway: 'templates/gateway.yaml' }[o.kind] || 'templates/extra-objects.yaml';
    },
    waitMs: 3000,
  });

  /* =====================================================================
   * Routing
   * ===================================================================== */

  function hostOf(req) { return String(P.header(req, 'Host') || req.host || '').replace(/:\d+$/, '').toLowerCase(); }
  function hostMatches(pattern, host) {
    pattern = String(pattern || '').toLowerCase();
    if (!pattern) return true;
    if (pattern.indexOf('*.') === 0) return host.length > pattern.length - 1 && host.slice(-(pattern.length - 1)) === pattern.slice(1);
    return pattern === host;
  }
  function hostsIntersect(listenerHost, routeHosts) {
    if (!routeHosts || !routeHosts.length) return true;
    if (!listenerHost) return true;
    return routeHosts.some(function (h) { return hostMatches(listenerHost, h.replace(/^\*\./, 'x.')) || hostMatches(h, listenerHost.replace(/^\*\./, 'x.')); });
  }
  function pathPrefixMatch(prefix, path) {
    var p = String(prefix || '/').replace(/\/+$/, '');
    if (!p) return true;
    return path === p || path.indexOf(p + '/') === 0;
  }

  function matchRule(m, req, path, query) {
    var pm = m.path || { type: 'PathPrefix', value: '/' };
    var t = pm.type || 'PathPrefix', v = pm.value === undefined ? '/' : pm.value;
    if (t === 'Exact' && path !== v) return false;
    if (t === 'PathPrefix' && !pathPrefixMatch(v, path)) return false;
    if (t === 'RegularExpression') { try { if (!new RegExp('^' + v + '$').test(path)) return false; } catch (e) { return false; } }
    if (m.method && String(req.method || 'GET').toUpperCase() !== m.method) return false;
    var hs = m.headers || [];
    for (var i = 0; i < hs.length; i++) {
      var hv = P.header(req, hs[i].name);
      if (hv === undefined) return false;
      if ((hs[i].type || 'Exact') === 'Exact' ? String(hv) !== hs[i].value : !new RegExp('^' + hs[i].value + '$').test(String(hv))) return false;
    }
    var qs = m.queryParams || [];
    for (var j = 0; j < qs.length; j++) {
      var qv = query[qs[j].name];
      if (qv === undefined) return false;
      if (Array.isArray(qv)) qv = qv[0];
      if ((qs[j].type || 'Exact') === 'Exact' ? qv !== qs[j].value : !new RegExp('^' + qs[j].value + '$').test(qv)) return false;
    }
    return true;
  }
  function matchScore(m) {
    var pm = m.path || { type: 'PathPrefix', value: '/' };
    return [pm.type === 'Exact' ? 1 : 0, String(pm.value || '/').length, m.method ? 1 : 0, (m.headers || []).length, (m.queryParams || []).length];
  }
  function cmpScore(a, b) { for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return b[i] - a[i]; return 0; }

  /* Smooth weighted round-robin, like Traefik's WRR balancer. */
  function pickWeighted(state, key, backends) {
    var live = backends.filter(function (b) { return (b.weight === undefined ? 1 : b.weight) > 0; });
    if (!live.length) return null;
    if (live.length === 1) return live[0];
    var st = state[key] = state[key] || {};
    var total = 0, best = null;
    live.forEach(function (b, i) {
      var w = b.weight === undefined ? 1 : b.weight;
      var id = i + ':' + b.name;
      st[id] = (st[id] || 0) + w;
      total += w;
      if (!best || st[id] > st[best.id]) best = { id: id, b: b };
    });
    st[best.id] -= total;
    return best.b;
  }

  function readyEndpoints(c, ns, name) {
    var ep = P.find(c, 'Endpoints', ns, name);
    var n = 0;
    ((ep && ep.subsets) || []).forEach(function (s) { n += (s.addresses || []).length; });
    return n;
  }

  function refGrantAllows(c, fromKind, fromNs, toNs, toName) {
    if (fromNs === toNs) return true;
    return P.all(c, 'referencegrants.gateway.networking.k8s.io', toNs).some(function (g) {
      var spec = g.spec || {};
      var fromOk = (spec.from || []).some(function (f) { return f.group === GW_GROUP && f.kind === fromKind && f.namespace === fromNs; });
      var toOk = (spec.to || []).some(function (t) { return (t.group || '') === '' && t.kind === 'Service' && (!t.name || t.name === toName); });
      return fromOk && toOk;
    });
  }

  /* backendRef check for status and routing: null when valid, else { reason, message } */
  function backendProblem(c, route, ref) {
    var ns = ref.namespace || route.metadata.namespace;
    var kind = ref.kind || 'Service', group = ref.group || '';
    var label = (group || '') + '/' + kind + '/' + ns + '/' + ref.name;
    if (kind !== 'Service' || group !== '') return { reason: 'InvalidKind', message: 'Cannot load HTTPBackendRef ' + label + ': unsupported HTTPBackendRef ' + group + '/' + kind };
    if (!refGrantAllows(c, route.kind || 'HTTPRoute', route.metadata.namespace, ns, ref.name)) return { reason: 'RefNotPermitted', message: 'Cannot load HTTPBackendRef ' + label + ': missing ReferenceGrant' };
    var svc = P.find(c, 'Service', ns, ref.name);
    if (!svc) return { reason: 'BackendNotFound', message: 'Cannot load HTTPBackendRef ' + label + ': service "' + ref.name + '" not found' };
    if (ref.port === undefined) return { reason: 'UnsupportedProtocol', message: 'Cannot load HTTPBackendRef ' + label + ': port is required for Kubernetes Service reference' };
    if (!(svc.spec.ports || []).some(function (p) { return p.port === ref.port; })) return { reason: 'BackendNotFound', message: 'Cannot load HTTPBackendRef ' + label + ': service port ' + ref.port + ' not found' };
    return null;
  }

  function applyHeaderMods(headers, mod) {
    var h = Object.assign({}, headers);
    if (!mod) return h;
    (mod.set || []).forEach(function (x) { Object.keys(h).forEach(function (k) { if (k.toLowerCase() === x.name.toLowerCase()) delete h[k]; }); h[x.name] = x.value; });
    (mod.add || []).forEach(function (x) { var ex = P.header({ headers: h }, x.name); h[x.name] = ex === undefined ? x.value : ex + ',' + x.value; });
    (mod.remove || []).forEach(function (n) { Object.keys(h).forEach(function (k) { if (k.toLowerCase() === String(n).toLowerCase()) delete h[k]; }); });
    return h;
  }

  function forward(rt, c, svcNs, svcName, port, req, path, extraHeaders, me) {
    if (!readyEndpoints(c, svcNs, svcName)) return { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'no available server\n' };
    var url = 'http://' + svcName + '.' + svcNs + '.svc.cluster.local:' + port + path;
    var headers = Object.assign({}, req.headers || {}, extraHeaders || {}, {
      'X-Forwarded-For': req.clientIP || '10.244.0.1', 'X-Forwarded-Host': P.header(req, 'Host') || '', 'X-Forwarded-Port': String(req.port || 80),
      'X-Forwarded-Proto': req.port === 8443 || req.port === 443 ? 'https' : 'http', 'X-Forwarded-Server': me || rt.hostname || 'traefik', 'X-Real-Ip': req.clientIP || '10.244.0.1',
    });
    var r = rt.network ? rt.network.http({ source: rt.source, method: req.method, url: url, headers: headers, body: req.body, timeoutMs: 30000 }) : null;
    if (!r) return { status: 502, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Bad Gateway' };
    if (!r.ok) {
      if (r.error === 'timeout') return { status: 504, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Gateway Timeout', ms: r.ms };
      return { status: 502, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Bad Gateway', ms: r.ms };
    }
    return { status: r.status, headers: Object.assign({}, r.headers || {}), body: r.body, ms: r.ms };
  }

  function redirectResponse(f, req, path, port) {
    var rr = f.requestRedirect || {};
    var scheme = rr.scheme || (port === 8443 || port === 443 ? 'https' : 'http');
    var host = rr.hostname || hostOf(req) || 'localhost';
    var p = path;
    if (rr.path && rr.path.type === 'ReplaceFullPath') p = rr.path.replaceFullPath;
    var defPort = scheme === 'https' ? 443 : 80;
    var outPort = rr.port || (rr.scheme ? defPort : null);
    var loc = scheme + '://' + host + (outPort && outPort !== defPort ? ':' + outPort : '') + p;
    var code = rr.statusCode || 302;
    return { status: code, headers: { Location: loc, 'Content-Type': 'text/plain; charset=utf-8' }, body: code === 301 ? 'Moved Permanently' : 'Found' };
  }

  var NOT_FOUND = { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' }, body: '404 page not found\n' };

  /* Gateway API routing for a Traefik pod receiving `req` on entry point port `port`. */
  function routeGateway(c, rt, cfg, req, me) {
    var url = P.parseUrl(req.path || '/');
    var path = url.path, host = hostOf(req), port = req.port || 8000;
    var cands = [];
    attachedRoutes(c, cfg).forEach(function (ar) {
      if (ar.listener.port !== port) return;
      if (ar.listener.hostname && !hostMatches(ar.listener.hostname, host)) return;
      var hosts = ar.route.spec.hostnames || [];
      var hostHit = !hosts.length ? 0 : hosts.filter(function (h) { return hostMatches(h, host); }).map(function (h) { return h[0] === '*' ? 1 : 2; }).sort().pop();
      if (hosts.length && !hostHit) return;
      (ar.route.spec.rules || []).forEach(function (rule, ri) {
        var matches = rule.matches && rule.matches.length ? rule.matches : [{ path: { type: 'PathPrefix', value: '/' } }];
        matches.forEach(function (m) {
          if (!matchRule(m, req, path, url.query)) return;
          cands.push({ route: ar.route, rule: rule, ri: ri, match: m, score: [hostHit || 0].concat(matchScore(m)), created: U().parseTime(ar.route.metadata.creationTimestamp) || 0 });
        });
      });
    });
    if (!cands.length) return null;
    cands.sort(function (a, b) {
      return cmpScore(a.score, b.score) || a.created - b.created || (a.route.metadata.namespace + '/' + a.route.metadata.name < b.route.metadata.namespace + '/' + b.route.metadata.name ? -1 : 1) || a.ri - b.ri;
    });
    var best = cands[0];
    var rule = best.rule;
    var headers = {};
    var fpath = path + (req.path.indexOf('?') >= 0 ? req.path.slice(req.path.indexOf('?')) : '');
    var resMods = null;
    for (var i = 0; i < (rule.filters || []).length; i++) {
      var f = rule.filters[i];
      if (f.type === 'RequestRedirect') return redirectResponse(f, req, path, port);
      if (f.type === 'RequestHeaderModifier') headers = applyHeaderMods(Object.assign({}, req.headers || {}, headers), f.requestHeaderModifier);
      if (f.type === 'ResponseHeaderModifier') resMods = f.responseHeaderModifier;
      if (f.type === 'URLRewrite' && f.urlRewrite) {
        var rw = f.urlRewrite;
        if (rw.hostname) headers.Host = rw.hostname;
        if (rw.path && rw.path.type === 'ReplaceFullPath') fpath = rw.path.replaceFullPath;
        if (rw.path && rw.path.type === 'ReplacePrefixMatch') {
          var pre = String((best.match.path || {}).value || '/').replace(/\/+$/, '');
          var rest = path.slice(pre.length);
          fpath = (String(rw.path.replacePrefixMatch || '/').replace(/\/+$/, '') + rest) || '/';
          if (fpath[0] !== '/') fpath = '/' + fpath;
        }
      }
    }
    var refs = (rule.backendRefs || []).filter(function (r) { return !backendProblem(c, best.route, r); });
    if (!(rule.backendRefs || []).length || !refs.length) return { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Internal Server Error' };
    var st = P.state(c);
    st.wrr = st.wrr || {};
    var pick = pickWeighted(st.wrr, best.route.metadata.uid + ':' + best.ri, refs);
    if (!pick) return { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Internal Server Error' };
    var res = forward(rt, c, pick.namespace || best.route.metadata.namespace, pick.name, pick.port, req, fpath, headers, me);
    if (resMods) res.headers = applyHeaderMods(res.headers, resMods);
    return res;
  }

  function ingressClassOf(c, ing) {
    if (ing.spec && ing.spec.ingressClassName) return ing.spec.ingressClassName;
    var ann = (ing.metadata.annotations || {})['kubernetes.io/ingress.class'];
    if (ann) return ann;
    var def = P.all(c, 'IngressClass', null).filter(function (ic) { return (ic.metadata.annotations || {})['ingressclass.kubernetes.io/is-default-class'] === 'true'; })[0];
    return def ? def.metadata.name : '';
  }
  function classController(c, name) { var ic = P.find(c, 'IngressClass', null, name); return ic ? ic.spec.controller : null; }

  /* Ingress routing for a controller (`controller` = IngressClass spec.controller value). */
  function routeIngress(c, rt, controller, req, me, nginxStyle) {
    var url = P.parseUrl(req.path || '/');
    var path = url.path, host = hostOf(req);
    var cands = [];
    P.all(c, 'Ingress', null).forEach(function (ing) {
      var cls = ingressClassOf(c, ing);
      if (classController(c, cls) !== controller && !(nginxStyle && !cls)) return;
      (ing.spec.rules || [{}]).forEach(function (rule) {
        if (rule.host && !hostMatches(rule.host, host)) return;
        ((rule.http && rule.http.paths) || []).forEach(function (p) {
          var pt = p.pathType || 'ImplementationSpecific', pv = p.path || '/';
          var ok = pt === 'Exact' ? path === pv : pt === 'Prefix' ? pathPrefixMatch(pv, path) : path.indexOf(pv) === 0;
          if (ok) cands.push({ ing: ing, p: p, score: [rule.host ? 1 : 0, pt === 'Exact' ? 1 : 0, pv.length] });
        });
      });
      if (ing.spec.defaultBackend && !cands.some(function (x) { return x.ing === ing; })) cands.push({ ing: ing, p: { backend: ing.spec.defaultBackend, path: '/' }, score: [0, 0, 0] });
    });
    if (!cands.length) return null;
    cands.sort(function (a, b) { return cmpScore(a.score, b.score); });
    var best = cands[0];
    var be = best.p.backend && best.p.backend.service;
    if (!be) return null;
    var ns = best.ing.metadata.namespace;
    var svc = P.find(c, 'Service', ns, be.name);
    if (!svc) return nginxStyle ? nginxError(503) : { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: '404 page not found\n' };
    var port = be.port && be.port.number ? be.port.number : ((svc.spec.ports || []).filter(function (x) { return x.name === (be.port && be.port.name); })[0] || {}).port;
    var fpath = req.path || '/';
    var rewrite = (best.ing.metadata.annotations || {})['nginx.ingress.kubernetes.io/rewrite-target'];
    if (nginxStyle && rewrite) fpath = rewrite;
    var r = forward(rt, c, ns, be.name, port, req, fpath, {}, me);
    if (nginxStyle && r.status === 503 && r.body === 'no available server\n') return nginxError(503);
    if (nginxStyle && r.status === 502) return nginxError(502);
    return r;
  }

  /* IngressRoute (traefik.io) with a small rule parser: Host, PathPrefix, Path, Header, Method joined by && or ||. */
  function ruleMatches(rule, req, path, host) {
    return String(rule || '').split('||').some(function (alt) {
      return alt.split('&&').every(function (term) {
        var m = /^\s*\(?\s*(Host|HostRegexp|PathPrefix|Path|PathRegexp|Header|Method|Query)\(\s*([^)]*)\)\s*\)?\s*$/.exec(term);
        if (!m) return false;
        var args = (m[2].match(/`[^`]*`/g) || []).map(function (a) { return a.slice(1, -1); });
        switch (m[1]) {
          case 'Host': return args.some(function (h) { return h.toLowerCase() === host; });
          case 'HostRegexp': return args.some(function (h) { try { return new RegExp(h).test(host); } catch (e) { return false; } });
          case 'PathPrefix': return args.some(function (p) { return path.indexOf(p) === 0; });
          case 'Path': return args.some(function (p) { return path === p; });
          case 'PathRegexp': return args.some(function (p) { try { return new RegExp(p).test(path); } catch (e) { return false; } });
          case 'Header': return P.header(req, args[0]) === args[1];
          case 'Method': return String(req.method || 'GET').toUpperCase() === String(args[0]).toUpperCase();
          case 'Query': return P.parseUrl(req.path).query[args[0]] === args[1];
        }
        return false;
      });
    });
  }
  function routeIngressRoute(c, rt, cfg, epName, req, me) {
    var url = P.parseUrl(req.path || '/'), host = hostOf(req);
    var cands = [];
    P.all(c, 'ingressroutes.traefik.io', null).forEach(function (ir) {
      var eps = (ir.spec && ir.spec.entryPoints) || [];
      if (eps.length && eps.indexOf(epName) < 0) return;
      ((ir.spec && ir.spec.routes) || []).forEach(function (r) {
        if (ruleMatches(r.match, req, url.path, host)) cands.push({ ir: ir, r: r, prio: r.priority || String(r.match || '').length });
      });
    });
    if (!cands.length) return null;
    cands.sort(function (a, b) { return b.prio - a.prio; });
    var best = cands[0];
    var svcs = (best.r.services || []).filter(function (s) { return !s.kind || s.kind === 'Service'; });
    if (!svcs.length) {
      if ((best.r.services || []).some(function (s) { return s.kind === 'TraefikService' && s.name === 'api@internal'; })) return traefikApi(c, cfg, req);
      return NOT_FOUND;
    }
    var st = P.state(c);
    st.wrr = st.wrr || {};
    var pick = pickWeighted(st.wrr, best.ir.metadata.uid + ':' + best.r.match, svcs);
    var ns = pick.namespace || best.ir.metadata.namespace;
    var svc = P.find(c, 'Service', ns, pick.name);
    if (!svc) return NOT_FOUND;
    var port = typeof pick.port === 'number' ? pick.port : ((svc.spec.ports || []).filter(function (p) { return p.name === pick.port; })[0] || {}).port;
    return forward(rt, c, ns, pick.name, port, req, req.path || '/', {}, me);
  }

  /* =====================================================================
   * Traefik instances, Gateway API status
   * ===================================================================== */

  function traefikConfig(pod) {
    var ctn = (pod.spec.containers || []).filter(function (x) { return /(^|\/)traefik(:|@|$)/.test(String(x.image).replace(/^docker\.io\//, '')); })[0] || (pod.spec.containers || [])[0] || {};
    var args = (ctn.args || []).concat(ctn.command || []);
    var cfg = { pod: pod, ns: pod.metadata.namespace, name: pod.metadata.name, entryPoints: {}, tls: {}, gateway: false, ingress: false, crd: false, statusSvc: null, image: ctn.image };
    args.forEach(function (a) {
      var m = /^--entry[pP]oints\.([^.=]+)\.address=:?(\d+)/i.exec(a);
      if (m) cfg.entryPoints[m[1]] = parseInt(m[2], 10);
      var t = /^--entry[pP]oints\.([^.=]+)\.http\.tls(=true)?$/i.exec(a);
      if (t) cfg.tls[t[1]] = true;
      if (/^--providers\.kubernetesgateway(=true)?$/i.test(a)) cfg.gateway = true;
      if (/^--providers\.kubernetesingress(=true)?$/i.test(a)) cfg.ingress = true;
      if (/^--providers\.kubernetescrd(=true)?$/i.test(a)) cfg.crd = true;
      var sn = /^--providers\.kubernetesgateway\.statusaddress\.service\.name=(.+)$/i.exec(a);
      if (sn) cfg.statusSvc = Object.assign(cfg.statusSvc || {}, { name: sn[1] });
      var sns = /^--providers\.kubernetesgateway\.statusaddress\.service\.namespace=(.+)$/i.exec(a);
      if (sns) cfg.statusSvc = Object.assign(cfg.statusSvc || {}, { namespace: sns[1] });
    });
    if (!Object.keys(cfg.entryPoints).length) cfg.entryPoints = { web: 80, websecure: 443, traefik: 8080 };
    return cfg;
  }
  function isTraefikPod(p) { return (p.spec.containers || []).some(function (x) { return /(^|\/)traefik(:|@|$)/.test(String(x.image).replace(/^docker\.io\//, '')); }); }
  function runningTraefik(c) {
    return P.podRunning(c, null).filter(isTraefikPod).map(traefikConfig);
  }

  function gatewaysFor(c) {
    return P.all(c, 'gateways.gateway.networking.k8s.io', null).filter(function (g) {
      var gc = P.find(c, 'gatewayclasses.gateway.networking.k8s.io', null, g.spec.gatewayClassName);
      return gc && gc.spec.controllerName === TRAEFIK_CTRL;
    });
  }
  function nsAllowed(c, gw, listener, routeNs) {
    var from = (((listener.allowedRoutes || {}).namespaces) || {}).from || 'Same';
    if (from === 'All') return true;
    if (from === 'Same') return routeNs === gw.metadata.namespace;
    if (from === 'Selector') {
      var ns = P.find(c, 'Namespace', null, routeNs);
      return !!ns && P.labelsMatch(listener.allowedRoutes.namespaces.selector || {}, ns.metadata.labels || {});
    }
    return false;
  }
  function kindAllowed(listener, kind) {
    var kinds = (listener.allowedRoutes || {}).kinds;
    if (!kinds || !kinds.length) return ['HTTP', 'HTTPS'].indexOf(listener.protocol) >= 0 ? kind === 'HTTPRoute' || kind === 'GRPCRoute' : false;
    return kinds.some(function (k) { return k.kind === kind; });
  }
  function listenerProblem(c, cfg, gw, l) {
    var ep = null;
    Object.keys(cfg.entryPoints).forEach(function (name) {
      if (cfg.entryPoints[name] !== l.port || ep) return;
      if (l.protocol === 'HTTP' && cfg.tls[name]) return;
      ep = name;
    });
    if (!ep) return { type: 'Accepted', reason: 'PortUnavailable', message: 'Cannot find entryPoint for Gateway: no matching entryPoint for port ' + l.port + ' and protocol "' + l.protocol + '"' };
    if (['HTTP', 'HTTPS', 'TCP', 'TLS', 'UDP'].indexOf(l.protocol) < 0) return { type: 'Accepted', reason: 'UnsupportedProtocol', message: 'Unsupported listener protocol "' + l.protocol + '"' };
    if (l.protocol === 'HTTPS') {
      var refs = (l.tls && l.tls.certificateRefs) || [];
      if (!refs.length) return { type: 'ResolvedRefs', reason: 'InvalidCertificateRef', message: 'One TLS configuration is required' };
      var missing = refs.filter(function (r) { return !P.find(c, 'Secret', r.namespace || gw.metadata.namespace, r.name); })[0];
      if (missing) return { type: 'ResolvedRefs', reason: 'InvalidCertificateRef', message: 'Error while retrieving certificate: secret ' + (missing.namespace || gw.metadata.namespace) + '/' + missing.name + ' does not exist' };
    }
    return null;
  }

  /* Routes attached to listeners of Traefik-managed gateways: [{ gw, listener, route }]. */
  function attachedRoutes(c, cfg) {
    var out = [];
    var gws = gatewaysFor(c);
    P.all(c, 'httproutes.gateway.networking.k8s.io', null).forEach(function (route) {
      (route.spec.parentRefs || []).forEach(function (pr) {
        if ((pr.kind || 'Gateway') !== 'Gateway' || (pr.group || GW_GROUP) !== GW_GROUP) return;
        var gw = gws.filter(function (g) { return g.metadata.name === pr.name && g.metadata.namespace === (pr.namespace || route.metadata.namespace); })[0];
        if (!gw) return;
        gw.spec.listeners.forEach(function (l) {
          if (pr.sectionName && pr.sectionName !== l.name) return;
          if (pr.port && pr.port !== l.port) return;
          if (cfg && listenerProblem(c, cfg, gw, l)) return;
          if (!nsAllowed(c, gw, l, route.metadata.namespace) || !kindAllowed(l, 'HTTPRoute')) return;
          if (!hostsIntersect(l.hostname, route.spec.hostnames)) return;
          out.push({ gw: gw, listener: l, route: route, parentRef: pr });
        });
      });
    });
    return out;
  }

  function cond(type, status, reason, message, gen, prev) {
    var old = (prev || []).filter(function (x) { return x.type === type; })[0];
    var t = old && old.status === status && old.reason === reason ? old.lastTransitionTime : null;
    return { lastTransitionTime: t || '__NOW__', message: message, observedGeneration: gen, reason: reason, status: status, type: type };
  }
  function stamp(obj, now) {
    return JSON.parse(JSON.stringify(obj).replace(/"__NOW__"/g, JSON.stringify(now)));
  }
  function sameStatus(a, b) {
    var strip = function (s) { return JSON.stringify(s || {}).replace(/"lastTransitionTime":"[^"]*"/g, ''); };
    return strip(a) === strip(b);
  }
  function writeStatus(c, plural, obj, status) {
    if (sameStatus(obj.status, status)) return;
    var st = stamp(status, P.rfc3339(c.now()));
    var ns = obj.metadata.namespace || null;
    var r = c.patch(plural, ns, obj.metadata.name, { status: st }, 'merge', { subresource: 'status' });
    if (r && !r.ok && r.status && r.status.code !== 404) {
      var live = P.find(c, plural, ns, obj.metadata.name);
      if (live) { live.status = st; c.update(live, { subresource: 'status' }); }
    }
  }

  function sameObj(a, b) { return a.metadata.namespace === b.metadata.namespace && a.metadata.name === b.metadata.name; }

  var PENDING = [{ lastTransitionTime: EPOCH, message: 'Waiting for controller', reason: 'Pending', status: 'Unknown', type: 'Accepted' }];

  function reconcileGatewayApi(c) {
    if (!P.kindDef(c, { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'Gateway' })) return;
    var traefiks = runningTraefik(c).filter(function (t) { return t.gateway; });
    var cfg = traefiks[0] || null;
    ensureTraefikGatewayClass(c);
    P.all(c, 'gatewayclasses.gateway.networking.k8s.io', null).forEach(function (gc) {
      var gen = gc.metadata.generation || 1;
      if (gc.spec.controllerName === TRAEFIK_CTRL && cfg) {
        writeStatus(c, 'gatewayclasses.gateway.networking.k8s.io', gc, { conditions: [cond('Accepted', 'True', 'Accepted', 'Handled by Traefik controller', gen, (gc.status || {}).conditions)],
          supportedFeatures: ['GRPCRoute', 'Gateway', 'GatewayPort8080', 'HTTPRoute', 'HTTPRouteDestinationPortMatching', 'HTTPRouteHostRewrite', 'HTTPRouteMethodMatching', 'HTTPRoutePathRedirect', 'HTTPRoutePathRewrite', 'HTTPRoutePortRedirect', 'HTTPRouteQueryParamMatching', 'HTTPRouteResponseHeaderModification', 'HTTPRouteSchemeRedirect', 'ReferenceGrant'].map(function (n) { return { name: n }; }) });
      } else if (!gc.status || !(gc.status.conditions || []).length) {
        writeStatus(c, 'gatewayclasses.gateway.networking.k8s.io', gc, { conditions: PENDING.slice() });
      }
    });
    var attached = cfg ? attachedRoutes(c, cfg) : [];
    P.all(c, 'gateways.gateway.networking.k8s.io', null).forEach(function (gw) {
      var gc = P.find(c, 'gatewayclasses.gateway.networking.k8s.io', null, gw.spec.gatewayClassName);
      var gen = gw.metadata.generation || 1;
      var prev = gw.status || {};
      if (!gc || gc.spec.controllerName !== TRAEFIK_CTRL || !cfg) {
        if (!prev.conditions || !prev.conditions.length) writeStatus(c, 'gateways.gateway.networking.k8s.io', gw, { conditions: [PENDING[0], { lastTransitionTime: EPOCH, message: 'Waiting for controller', reason: 'Pending', status: 'Unknown', type: 'Programmed' }] });
        return;
      }
      var invalid = false;
      var listeners = (gw.spec.listeners || []).map(function (l) {
        var prevL = (prev.listeners || []).filter(function (x) { return x.name === l.name; })[0] || {};
        var pc = prevL.conditions;
        var prob = listenerProblem(c, cfg, gw, l);
        var count = attached.filter(function (a) { return sameObj(a.gw, gw) && a.listener.name === l.name; }).length;
        var kinds = ['HTTP', 'HTTPS'].indexOf(l.protocol) >= 0 ? [{ group: GW_GROUP, kind: 'HTTPRoute' }, { group: GW_GROUP, kind: 'GRPCRoute' }] : [];
        var conds;
        if (prob) {
          invalid = true;
          conds = prob.type === 'Accepted'
            ? [cond('Accepted', 'False', prob.reason, prob.message, gen, pc)]
            : [cond('Accepted', 'True', 'Accepted', 'No error found', gen, pc), cond('ResolvedRefs', 'False', prob.reason, prob.message, gen, pc), cond('Programmed', 'False', 'Invalid', prob.message, gen, pc)];
        } else {
          conds = [cond('Accepted', 'True', 'Accepted', 'No error found', gen, pc), cond('ResolvedRefs', 'True', 'ResolvedRefs', 'No error found', gen, pc), cond('Programmed', 'True', 'Programmed', 'No error found', gen, pc)];
        }
        return { attachedRoutes: count, conditions: conds, name: l.name, supportedKinds: kinds };
      });
      var addresses = gatewayAddresses(c, cfg);
      var gconds = invalid
        ? [cond('Accepted', 'True', 'ListenersNotValid', 'All Listeners must be valid', gen, prev.conditions), cond('Programmed', 'False', 'Invalid', 'All Listeners must be valid', gen, prev.conditions)]
        : [cond('Accepted', 'True', 'Accepted', 'Gateway successfully scheduled', gen, prev.conditions), cond('Programmed', 'True', 'Programmed', 'Gateway successfully scheduled', gen, prev.conditions)];
      var status = { conditions: gconds, listeners: listeners };
      if (addresses.length) status.addresses = addresses;
      else if (prev.addresses) status.addresses = null;
      writeStatus(c, 'gateways.gateway.networking.k8s.io', gw, status);
    });
    P.all(c, 'httproutes.gateway.networking.k8s.io', null).forEach(function (route) {
      var gen = route.metadata.generation || 1;
      var prevParents = (route.status || {}).parents || [];
      var parents = [];
      (route.spec.parentRefs || []).forEach(function (pr) {
        var gwNs = pr.namespace || route.metadata.namespace;
        var gw = P.find(c, 'gateways.gateway.networking.k8s.io', gwNs, pr.name);
        if (!gw || !cfg) return;
        var gc = P.find(c, 'gatewayclasses.gateway.networking.k8s.io', null, gw.spec.gatewayClassName);
        if (!gc || gc.spec.controllerName !== TRAEFIK_CTRL) return;
        var prevP = prevParents.filter(function (x) { return x.parentRef && x.parentRef.name === pr.name && (x.parentRef.namespace || route.metadata.namespace) === gwNs && (x.parentRef.sectionName || '') === (pr.sectionName || ''); })[0] || {};
        var pc = prevP.conditions;
        var ref = { group: GW_GROUP, kind: 'Gateway', name: pr.name };
        if (pr.namespace) ref.namespace = pr.namespace;
        if (pr.sectionName) ref.sectionName = pr.sectionName;
        if (pr.port) ref.port = pr.port;
        var ok = attached.some(function (a) { return sameObj(a.route, route) && JSON.stringify(a.parentRef) === JSON.stringify(pr); });
        var accepted;
        if (ok) accepted = cond('Accepted', 'True', 'Accepted', 'Route successfully attached to Gateway', gen, pc);
        else {
          var listeners = (gw.spec.listeners || []).filter(function (l) { return (!pr.sectionName || pr.sectionName === l.name) && (!pr.port || pr.port === l.port); });
          if (!listeners.length) accepted = cond('Accepted', 'False', 'NoMatchingParent', 'No matching listener found for parentRef ' + (pr.sectionName ? 'sectionName ' + pr.sectionName : pr.name), gen, pc);
          else if (!listeners.some(function (l) { return nsAllowed(c, gw, l, route.metadata.namespace); })) accepted = cond('Accepted', 'False', 'NotAllowedByListeners', 'No listener allows routes from namespace ' + route.metadata.namespace, gen, pc);
          else if (!listeners.some(function (l) { return hostsIntersect(l.hostname, route.spec.hostnames); })) accepted = cond('Accepted', 'False', 'NoMatchingListenerHostname', 'No hostname match between listener and route', gen, pc);
          else accepted = cond('Accepted', 'False', 'NotAllowedByListeners', 'Cannot attach route to an invalid listener', gen, pc);
        }
        var probs = [];
        (route.spec.rules || []).forEach(function (rule) { (rule.backendRefs || []).forEach(function (br) { var p = backendProblem(c, route, br); if (p) probs.push(p); }); });
        var resolved = probs.length ? cond('ResolvedRefs', 'False', probs[0].reason, probs[0].message, gen, pc) : cond('ResolvedRefs', 'True', 'ResolvedRefs', 'Resolved all references', gen, pc);
        parents.push({ conditions: [accepted, resolved], controllerName: TRAEFIK_CTRL, parentRef: ref });
      });
      if (!parents.length && !prevParents.length) return;
      var others = prevParents.filter(function (p) { return p.controllerName !== TRAEFIK_CTRL; });
      writeStatus(c, 'httproutes.gateway.networking.k8s.io', route, { parents: others.concat(parents) });
    });
  }

  function gatewayAddresses(c, cfg) {
    var sv = cfg.statusSvc;
    if (!sv || !sv.name) return [];
    var svc = P.find(c, 'Service', sv.namespace || cfg.ns, sv.name);
    if (!svc) return [];
    if (svc.spec.type === 'LoadBalancer') {
      return (((svc.status || {}).loadBalancer || {}).ingress || []).map(function (i) { return i.ip ? { type: 'IPAddress', value: i.ip } : { type: 'Hostname', value: i.hostname }; });
    }
    return svc.spec.clusterIP ? [{ type: 'IPAddress', value: svc.spec.clusterIP }] : [];
  }

  /* Traefik installed with the Gateway provider before the CRDs existed: create its GatewayClass once they appear. */
  function ensureTraefikGatewayClass(c) {
    if (P.find(c, 'gatewayclasses.gateway.networking.k8s.io', null, 'traefik')) return;
    var dep = P.all(c, 'Deployment', null).filter(function (d) {
      var ct = (d.spec.template.spec.containers || [])[0] || {};
      return isTraefikPod(d.spec.template) && (ct.args || []).some(function (a) { return /^--providers\.kubernetesgateway$/i.test(a); });
    })[0];
    if (!dep) return;
    if (P.all(c, 'gatewayclasses.gateway.networking.k8s.io', null).some(function (g) { return g.spec.controllerName === TRAEFIK_CTRL; })) return;
    var ann = dep.metadata.annotations || {};
    var meta = { name: 'traefik', labels: Object.assign({}, dep.metadata.labels || {}) };
    if (ann['meta.helm.sh/release-name']) meta.annotations = { 'meta.helm.sh/release-name': ann['meta.helm.sh/release-name'], 'meta.helm.sh/release-namespace': ann['meta.helm.sh/release-namespace'] };
    c.create({ apiVersion: 'gateway.networking.k8s.io/v1', kind: 'GatewayClass', metadata: meta, spec: { controllerName: TRAEFIK_CTRL } });
  }

  /* Ingress status (ADDRESS column) for ingress-nginx and Traefik. */
  function reconcileIngressStatus(c) {
    var nginx = P.podRunning(c, 'ingress-nginx', 'app.kubernetes.io/component=controller').length > 0;
    var traefiks = runningTraefik(c).filter(function (t) { return t.ingress; });
    P.all(c, 'Ingress', null).forEach(function (ing) {
      var ctl = classController(c, ingressClassOf(c, ing));
      var want = null;
      if (ctl === 'k8s.io/ingress-nginx' && nginx) want = [{ ip: P.minikube.nodeIP(0) }];
      if (ctl === 'traefik.io/ingress-controller' && traefiks.length) {
        var t = traefiks[0];
        var svc = P.all(c, 'Service', t.ns).filter(function (s) { return s.spec.type === 'LoadBalancer' && P.labelsMatch(s.spec.selector ? { matchLabels: s.spec.selector } : null, t.pod.metadata.labels); })[0];
        var ips = svc ? (((svc.status || {}).loadBalancer || {}).ingress || []) : [];
        want = ips.length ? ips.map(function (i) { return { ip: i.ip }; }) : null;
      }
      var have = ((ing.status || {}).loadBalancer || {}).ingress || null;
      if (JSON.stringify(have || null) === JSON.stringify(want || null)) return;
      if (!want && !have) return;
      c.patch('Ingress', ing.metadata.namespace, ing.metadata.name, { status: { loadBalancer: want ? { ingress: want } : {} } }, 'merge', { subresource: 'status' });
    });
  }

  /* Built-in kinds the standard-install.yaml needs but the cluster does not register. */
  function ensureKinds(c) {
    if (!c.kinds || c.kinds.resolve('validatingadmissionpolicybindings.admissionregistration.k8s.io')) return;
    c.kinds.register({ kind: 'ValidatingAdmissionPolicyBinding', group: 'admissionregistration.k8s.io', version: 'v1', plural: 'validatingadmissionpolicybindings', singular: 'validatingadmissionpolicybinding', shortNames: [], namespaced: false, builtin: true });
  }
  P.ensureKinds = ensureKinds;

  /* The "safe-upgrades" ValidatingAdmissionPolicy that standard-install.yaml ships (v1.5.0+) is enforced for CRDs of the
   * gateway.networking.k8s.io group: no older bundle-version than the installed floor, no experimental CRDs over standard.
   * Messages and the "denied request" wrapper are the ones the policy and kube-apiserver produce (reason Invalid, HTTP 422). */
  function safeUpgradesAdmit(req) {
    if (req.kind !== 'CustomResourceDefinition' || (req.operation !== 'CREATE' && req.operation !== 'UPDATE')) return undefined;
    var obj = req.object;
    if (!obj.spec || obj.spec.group !== GW_GROUP) return undefined;
    var cl = req.cluster, POL = 'safe-upgrades.gateway.networking.k8s.io';
    var vap = P.find(cl, 'ValidatingAdmissionPolicy', null, POL), bind = P.find(cl, 'ValidatingAdmissionPolicyBinding', null, POL);
    if (!vap || !bind || (bind.spec.validationActions || []).indexOf('Deny') < 0) return undefined;
    var ann = (obj.metadata && obj.metadata.annotations) || {};
    var oldAnn = (req.oldObject && req.oldObject.metadata && req.oldObject.metadata.annotations) || null;
    var deny = null;
    (vap.spec.validations || []).forEach(function (v) {
      if (deny) return;
      var expr = String(v.expression || '');
      var ok = true;
      if (/gateway\.networking\.k8s\.io\/channel/.test(expr) && !/bundle-version/.test(expr)) {
        ok = !req.oldObject || ann['gateway.networking.k8s.io/channel'] === 'standard' || (oldAnn && oldAnn['gateway.networking.k8s.io/channel'] === 'experimental');
      } else if (/bundle-version/.test(expr)) {
        var m = /v1\.\[0-(\d)\]/.exec(expr), bv = ann['gateway.networking.k8s.io/bundle-version'];
        if (bv === undefined) ok = false;
        else if (/-\(rc\)/.test(expr) && /-(rc)/.test(bv)) ok = true;
        else ok = !(m && new RegExp('v1.[0-' + m[1] + '].\\d+').test(bv)) && !/v0/.test(bv);
      }
      if (!ok) deny = v;
    });
    if (!deny) return undefined;
    var wrapped = 'ValidatingAdmissionPolicy \'' + POL + '\' with binding \'' + bind.metadata.name + '\' denied request: ' + deny.message;
    return { allowed: false, status: { code: 422, reason: deny.reason || 'Invalid', message: 'customresourcedefinitions.apiextensions.k8s.io "' + obj.metadata.name + '" is forbidden: ' + wrapped,
      details: { group: 'apiextensions.k8s.io', kind: 'CustomResourceDefinition', name: obj.metadata.name, causes: [{ message: wrapped }] } } };
  }

  P.onCluster('gateway-api', function (c) {
    ensureKinds(c);
    c.addAdmission({ name: 'ValidatingAdmissionPolicy-safe-upgrades', phase: 'validating', fn: safeUpgradesAdmit });
    c.addController('gateway-api', function (cl) {
      ensureKinds(cl);
      if (cl.started === false) return;
      var st = P.state(cl);
      if (st.gwLast && cl.now() - st.gwLast < 1000) return;
      st.gwLast = cl.now();
      reconcileGatewayApi(cl);
      reconcileIngressStatus(cl);
    });
  });

  /* =====================================================================
   * Images: Traefik and ingress-nginx
   * ===================================================================== */

  function traefikVersion(rt) { return String((rt.imageInfo && rt.imageInfo.version) || KS.versions.traefik).replace(/^v/, ''); }

  function traefikApi(c, cfg, req, rt) {
    var path = P.parseUrl(req.path).path;
    var v = rt ? traefikVersion(rt) : KS.versions.traefik.replace(/^v/, '');
    if (path === '/ping') return { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'OK' };
    if (path === '/api/version') return P.json(200, { Version: v, Codename: TRAEFIK_CODENAME[v.split('.').slice(0, 2).join('.')] || 'ramequin', startDate: P.rfc3339(c.now() - 60000) });
    if (path === '/api/overview') return P.json(200, { http: { routers: { total: attachedRoutes(c, cfg).length + 4, warnings: 0, errors: 0 }, services: { total: 6, warnings: 0, errors: 0 }, middlewares: { total: 1, warnings: 0, errors: 0 } }, features: { tracing: '', metrics: 'Prometheus', accessLog: false }, providers: ['KubernetesIngress', 'KubernetesCRD', 'KubernetesGateway'].filter(function (p, i) { return [cfg.ingress, cfg.crd, cfg.gateway][i]; }) });
    if (path === '/api/http/routers') {
      var routers = attachedRoutes(c, cfg).map(function (a) {
        return { entryPoints: Object.keys(cfg.entryPoints).filter(function (e) { return cfg.entryPoints[e] === a.listener.port; }), service: 'httproute-' + a.route.metadata.namespace + '-' + a.route.metadata.name + '-gw-' + a.gw.metadata.namespace + '-' + a.gw.metadata.name + '-ep-' + a.listener.name + '-0-wrr', rule: (a.route.spec.hostnames || []).map(function (h) { return 'Host(`' + h + '`)'; }).join(' || ') || 'PathPrefix(`/`)', ruleSyntax: 'v3', status: 'enabled', using: [], name: 'httproute-' + a.route.metadata.namespace + '-' + a.route.metadata.name + '@kubernetesgateway', provider: 'kubernetesgateway' };
      });
      return P.json(200, routers);
    }
    if (path === '/dashboard' || path === '/') return { status: 302, headers: { Location: '/dashboard/' }, body: '' };
    if (path.indexOf('/dashboard/') === 0) return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: '<!DOCTYPE html><html><head><title>Traefik</title><meta charset="utf-8"></head><body><div id="q-app"></div></body></html>\n' };
    return NOT_FOUND;
  }

  function traefikMetrics(c, cfg) {
    return ['# HELP traefik_config_reloads_total Config reloads', '# TYPE traefik_config_reloads_total counter', 'traefik_config_reloads_total 3',
      '# HELP traefik_entrypoint_requests_total How many HTTP requests processed on an entrypoint, partitioned by status code, protocol, and method.',
      '# TYPE traefik_entrypoint_requests_total counter'].concat(Object.keys(cfg.entryPoints).map(function (e) { return 'traefik_entrypoint_requests_total{code="200",entrypoint="' + e + '",method="GET",protocol="http"} ' + ((P.state(c).traefikRequests || {})[e] || 0); })).join('\n') + '\n';
  }

  function podOfRt(c, rt) {
    var s = rt.source || {};
    return s.pod ? P.find(c, 'Pod', s.namespace, s.pod) : null;
  }

  function traefikServer(argv, rt) {
    var v = traefikVersion(rt);
    var providers = argv.filter(function (a) { return /^--providers\./i.test(a) && !/\./.test(a.replace(/^--providers\./i, '').replace(/=.*$/, '')); });
    return {
      ports: function () {
        var out = [];
        argv.forEach(function (a) { var m = /^--entry[pP]oints\.[^.=]+\.address=:?(\d+)/i.exec(a); if (m) out.push(parseInt(m[1], 10)); });
        return out.length ? out : [80, 8080];
      },
      startLogs: function (rt2) {
        var t = U().isoTime(rt2.now());
        var lines = [t + ' INF Traefik version ' + v + ' built on 2026-11-23T10:31:07Z version=' + v,
          t + ' INF Version check is enabled.',
          t + ' INF Traefik checks for new releases to notify you if your version is out of date.',
          t + ' INF It also collects usage data during this process.',
          t + ' INF Check the documentation to get more info: https://doc.traefik.io/traefik/contributing/data-collection/',
          t + ' INF Starting provider aggregator *aggregator.ProviderAggregator',
          t + ' INF Starting provider *traefik.Provider'];
        if (providers.some(function (a) { return /kubernetesingress/i.test(a); })) lines.push(t + ' INF Starting provider *ingress.Provider', t + ' INF ingress label selector is: "" providerName=kubernetes', t + ' INF Creating in-cluster Provider client providerName=kubernetes');
        if (providers.some(function (a) { return /kubernetescrd/i.test(a); })) lines.push(t + ' INF Starting provider *crd.Provider', t + ' INF label selector is: "" providerName=kubernetescrd', t + ' INF Creating in-cluster Provider client providerName=kubernetescrd');
        if (providers.some(function (a) { return /kubernetesgateway/i.test(a); })) lines.push(t + ' INF Starting provider *gateway.Provider', t + ' INF Creating in-cluster Provider client providerName=kubernetesgateway');
        lines.push(t + ' INF Starting provider *acme.ChallengeTLSALPN');
        return lines;
      },
      readyAfterMs: 300, memoryMi: 38, cpuMilli: 2, cpuPerRequestMs: 0.2,
      http: function (req, rt2) {
        var c = P.clusterOfRt(rt2);
        var pod = podOfRt(c, rt2);
        if (!c || !pod) return NOT_FOUND;
        var cfg = traefikConfig(pod);
        var port = req.port || 8000;
        var ep = Object.keys(cfg.entryPoints).filter(function (e) { return cfg.entryPoints[e] === port; })[0] || 'web';
        if (ep === 'traefik') return traefikApi(c, cfg, req, rt2);
        if (ep === 'metrics') return { status: 200, headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }, body: traefikMetrics(c, cfg) };
        var st = P.state(c);
        st.traefikRequests = st.traefikRequests || {};
        st.traefikRequests[ep] = (st.traefikRequests[ep] || 0) + 1;
        var res = (cfg.gateway && routeGateway(c, rt2, cfg, req, pod.metadata.name)) ||
          (cfg.crd && routeIngressRoute(c, rt2, cfg, ep, req, pod.metadata.name)) ||
          (cfg.ingress && routeIngress(c, rt2, 'traefik.io/ingress-controller', req, pod.metadata.name, false)) || NOT_FOUND;
        return res;
      },
      accessLog: function (req, res, rt2) {
        if (!/--accesslog(=true)?$/.test(argv.join(' ')) && argv.indexOf('--accesslog=true') < 0 && argv.indexOf('--accesslog') < 0) return null;
        return (req.clientIP || '10.244.0.1') + ' - - [' + KS.images.util.clfTime(rt2.now()) + '] "' + req.method + ' ' + req.path + ' HTTP/1.1" ' + res.status + ' ' + String(res.body || '').length + ' "-" "-" 1 "-" "-" 2ms';
      },
      stopMs: 500,
    };
  }

  var TRAEFIK_TAGS = [KS.versions.traefik, 'v3.8', '3.8', 'v3.7.20', 'v3.7.17', 'v3.7.14', 'v3.6.2', 'v3.6.1', 'v3.5.4', 'v3.4.3', 'v3.4.1', 'v3.3.6', 'v3.3.5', 'v3.3.4', 'v3.3.3', 'v3.2.2', 'latest', '3.6', 'v3.6', '3.7', 'v3.7'];
  P.serverImage('traefik', {
    aliases: ['docker.io/library/traefik', 'docker.io/traefik', 'library/traefik'], tags: TRAEFIK_TAGS,
    tagInfo: function (tag) { if (TRAEFIK_TAGS.indexOf(tag) < 0) return null; var vv = tag === 'latest' || !/\d+\.\d+\.\d+/.test(tag) ? KS.versions.traefik : tag; return { version: vv, variant: '' }; },
    sizeBytes: 56800000, user: { uid: 65532, gid: 65532, name: 'traefik' }, shells: ['sh'], shellFlavor: 'ash', tools: ['traefik'],
    entrypoint: ['/entrypoint.sh'], cmd: ['traefik'], ports: [80, 8080], memoryMi: 38,
  }, function (argv, rt) {
    var args = argv.filter(function (a) { return a[0] === '-'; });
    if (argv.some(function (a) { return /^(version|--version)$/.test(a); })) return null;
    return traefikServer(args, rt);
  });

  function nginxError(code) {
    var text = { 404: '404 Not Found', 502: '502 Bad Gateway', 503: '503 Service Temporarily Unavailable' }[code] || code + ' Error';
    return { status: code, headers: { 'Content-Type': 'text/html' }, body: '<html>\r\n<head><title>' + text + '</title></head>\r\n<body>\r\n<center><h1>' + text + '</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n' };
  }
  P.serverImage('registry.k8s.io/ingress-nginx/controller', {
    tags: ['v1.13.2', 'v1.13.1', 'v1.12.4', 'v1.11.3'], sizeBytes: 104000000, user: { uid: 101, gid: 82, name: 'www-data' }, shells: ['sh', 'bash'], shellFlavor: 'ash', tools: ['nginx', 'curl'],
    entrypoint: ['/usr/bin/dumb-init', '--'], cmd: ['/nginx-ingress-controller'], ports: [80, 443, 8443, 10254], memoryMi: 90,
  }, function (argv) {
    return {
      ports: [80, 443, 8443, 10254], readyAfterMs: 500, memoryMi: 90, cpuMilli: 3,
      startLogs: function (rt2) {
        var t = rt2.now();
        return ['-------------------------------------------------------------------------------', 'NGINX Ingress controller', '  Release:       v1.13.2', '  Build:         6f2a3e2bb2cfa1bb2b2d36a2f7a5adbbe8c5ec28', '  Repository:    https://github.com/kubernetes/ingress-nginx', '  nginx version: nginx/1.27.1', '', '-------------------------------------------------------------------------------', '',
          'W' + P.klogTime(t) + '       7 client_config.go:667] Neither --kubeconfig nor --master was specified.  Using the inClusterConfig.  This might not work.',
          'I' + P.klogTime(t + 1) + '       7 main.go:205] "Creating API client" host="https://10.96.0.1:443"',
          'I' + P.klogTime(t + 30) + '       7 main.go:248] "Running in Kubernetes cluster" major="1" minor="' + String(KS.versions.kubernetes).split('.')[1] + '" git="' + KS.versions.kubernetes + '" state="clean" platform="linux/amd64"',
          'I' + P.klogTime(t + 200) + '       7 main.go:101] "SSL fake certificate created" file="/etc/ingress-controller/ssl/default-fake-certificate.pem"',
          'I' + P.klogTime(t + 300) + '       7 nginx.go:271] "Starting NGINX Ingress controller"',
          'I' + P.klogTime(t + 900) + '       7 controller.go:214] "Configuration changes detected, backend reload required"',
          'I' + P.klogTime(t + 1000) + '       7 controller.go:224] "Backend successfully reloaded"'];
      },
      http: function (req, rt2) {
        var path = P.parseUrl(req.path).path;
        if (req.port === 10254) return /healthz/.test(path) ? P.text(200, 'ok') : (/metrics/.test(path) ? P.text(200, '# HELP nginx_ingress_controller_success Cumulative number of Ingress controller reload operations\nnginx_ingress_controller_success 1\n') : P.text(404, '404 page not found\n'));
        var c = P.clusterOfRt(rt2);
        if (!c) return nginxError(404);
        return routeIngress(c, rt2, 'k8s.io/ingress-nginx', req, rt2.hostname, true) || nginxError(404);
      },
      accessLog: function (req, res, rt2) {
        return (req.clientIP || '192.168.49.1') + ' - - [' + KS.images.util.clfTime(rt2.now()) + '] "' + req.method + ' ' + req.path + ' HTTP/1.1" ' + res.status + ' ' + String(res.body || '').length + ' "-" "' + (P.header(req, 'User-Agent') || '-') + '" 78 0.002 [-] [] - - - - ' + P.digest(req.path + rt2.now(), 32);
      },
    };
  });

  KS.gatewayApi = { installYaml: installYaml, routeGateway: routeGateway, attachedRoutes: attachedRoutes, reconcile: reconcileGatewayApi, traefikConfig: traefikConfig, pickWeighted: pickWeighted, hostMatches: hostMatches, pathPrefixMatch: pathPrefixMatch };
})();
