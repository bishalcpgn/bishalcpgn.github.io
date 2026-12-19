/* Lab 13: resources, QoS classes, ResourceQuota and LimitRange. */
(function () {
  'use strict';

  var API_YAML = [
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: api',
    'spec:',
    '  containers:',
    '  - name: api',
    '    image: nginx:1.30',
    '    resources:',
    '      requests:',
    '        cpu: 250m',
    '        memory: 128Mi',
    '      # TODO: add limits equal to the requests',
    '',
  ].join('\n');

  var API_FIXED = [
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: api',
    'spec:',
    '  containers:',
    '  - name: api',
    '    image: nginx:1.30',
    '    resources:',
    '      requests:',
    '        cpu: 250m',
    '        memory: 128Mi',
    '      limits:',
    '        cpu: 250m',
    '        memory: 128Mi',
  ].join('\n');

  var BIG_YAML = [
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: big',
    '  namespace: shop',
    'spec:',
    '  containers:',
    '  - name: big',
    '    image: nginx:1.30',
    '    resources:',
    '      requests:',
    '        cpu: "2"',
    '        memory: 256Mi',
    '      limits:',
    '        cpu: "2"',
    '        memory: 256Mi',
    '',
  ].join('\n');

  var DEFAULTS_YAML = [
    'apiVersion: v1',
    'kind: LimitRange',
    'metadata:',
    '  name: defaults',
    '  namespace: shop',
    'spec:',
    '  limits:',
    '  - type: Container',
    '    defaultRequest:     # used when a container sets no request',
    '      cpu: 100m',
    '      memory: 64Mi',
    '    default:            # used when a container sets no limit',
    '      cpu: 200m',
    '      memory: 128Mi',
    '    max:                # anything bigger is rejected',
    '      cpu: "1"',
    '      memory: 512Mi',
    '',
  ].join('\n');

  // Quantity in cores or bytes ("250m", "1", "128Mi", "1G").
  function qty(v) {
    if (v === undefined || v === null || v === '') return null;
    var m = /^\s*([0-9]*\.?[0-9]+)\s*([a-zA-Z]*)\s*$/.exec(String(v));
    if (!m) return NaN;
    var mult = { '': 1, m: 0.001, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12,
      Ki: 1024, Mi: 1048576, Gi: 1073741824, Ti: 1099511627776 }[m[2]];
    return mult === undefined ? NaN : parseFloat(m[1]) * mult;
  }
  function same(a, b) {
    var x = qty(a), y = qty(b);
    return x !== null && y !== null && Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(y));
  }

  // The class the cluster reports, or the one Kubernetes would derive from the spec.
  function qos(pod) {
    if (!pod) return null;
    if (pod.status && pod.status.qosClass) return pod.status.qosClass;
    var spec = pod.spec || {};
    var any = false, guaranteed = true;
    (spec.containers || []).concat(spec.initContainers || []).forEach(function (c) {
      var r = c.resources || {}, req = r.requests || {}, lim = r.limits || {};
      ['cpu', 'memory'].forEach(function (k) {
        if (req[k] != null || lim[k] != null) any = true;
        if (lim[k] == null) guaranteed = false;
        else if (req[k] != null && !same(req[k], lim[k])) guaranteed = false;
      });
    });
    if (!any) return 'BestEffort';
    return guaranteed ? 'Guaranteed' : 'Burstable';
  }

  function hard(quota, key, want, alias) {
    var h = (quota && quota.spec && quota.spec.hard) || {};
    var v = h[key] != null ? h[key] : (alias ? h[alias] : null);
    return v != null && same(v, want);
  }

  KubeSim.defineLab({
    id: 'resources-quotas',
    title: 'Resources, QoS and quotas',
    intro: "Classify Pods by their resources, then give the shop namespace a budget and defaults, using api.yaml, big.yaml and defaults.yaml.",
    files: {
      'api.yaml': API_YAML,
      'big.yaml': BIG_YAML,
      'defaults.yaml': DEFAULTS_YAML,
    },
    tasks: [
      {
        id: 'capacity',
        title: "Check what the node can offer",
        body: "<p>Describe node <code>minikube</code> and find its <strong>Allocatable</strong> CPU and memory and the <strong>Allocated resources</strong> table.</p>",
        hint: "Use <code>kubectl describe node</code> with the node name; the table is near the end of the output.",
        learn: "<p><code>Allocatable</code> is what Pods may use here: 4 CPUs and about 3.8 GiB of memory. <code>Allocated resources</code> sums the requests of Pods already on the node. The system Pods have requested <code>850m</code> CPU, 21% of the node.</p>",
        solution: ['kubectl describe node minikube'],
        check: function (env) { return env.ran(/\b(kubectl|k)\b.*\bdescribe\s+(nodes?|no)\b/); },
      },
      {
        id: 'guaranteed',
        title: "Make a Guaranteed Pod",
        body: "<p>Add <code>limits</code> equal to the requests (<code>cpu: 250m</code>, <code>memory: 128Mi</code>) to <code>api.yaml</code>, apply it, and print the Pod's QoS class.</p>",
        hint: "Edit with <code>nano api.yaml</code>, put <code>limits:</code> at the same indent as <code>requests:</code>, and print the class with <code>kubectl get pod api -o jsonpath='{.status.qosClass}'</code>.",
        learn: "<p>The only container sets CPU and memory limits equal to its requests, so Kubernetes stores <code>Guaranteed</code> in the Pod's status. Under memory pressure this Pod is removed last.</p>",
        solution: [
          "cat <<'EOF' > api.yaml\n" + API_FIXED + '\nEOF',
          'kubectl apply -f api.yaml',
          "kubectl get pod api -o jsonpath='{.status.qosClass}'",
        ],
        check: function (env) { return qos(env.get('pod', 'api')) === 'Guaranteed'; },
      },
      {
        id: 'besteffort',
        title: "Compare with a BestEffort Pod",
        body: "<p>Run a Pod named <code>cache</code> from <code>redis:7</code> with no resources, then list both Pods with their QoS classes.</p>",
        hint: "Use <code>kubectl get pods -o custom-columns=NAME:.metadata.name,QOS:.status.qosClass</code>.",
        learn: "<p>A plain <code>kubectl run</code> sets no requests or limits, so <code>cache</code> is <code>BestEffort</code>. The table shows <code>api Guaranteed</code> and <code>cache BestEffort</code>: if the node ran out of memory, <code>cache</code> would go first.</p>",
        solution: [
          'kubectl run cache --image=redis:7',
          'kubectl get pods -o custom-columns=NAME:.metadata.name,QOS:.status.qosClass',
        ],
        check: function (env) {
          return qos(env.get('pod', 'cache')) === 'BestEffort' &&
            env.ran(/qosClass|\bdescribe\b.*\b(pods?|po)\b/i);
        },
      },
      {
        id: 'quota',
        title: "Give the shop namespace a budget",
        body: "<p>Create namespace <code>shop</code> and a ResourceQuota <code>shop-quota</code> in it with <code>requests.cpu=1</code>, <code>requests.memory=1Gi</code>, <code>limits.cpu=2</code>, <code>limits.memory=2Gi</code> and <code>pods=5</code>.</p>",
        hint: "<code>kubectl create quota</code> takes the whole list in one <code>--hard=</code> flag, separated by commas, plus <code>-n shop</code>.",
        learn: "<p>The quota is stored in <code>shop</code> and starts at 0 used for every item. From now on the API server checks each new Pod in <code>shop</code> against these totals.</p>",
        solution: [
          'kubectl create namespace shop',
          'kubectl create quota shop-quota -n shop --hard=requests.cpu=1,requests.memory=1Gi,limits.cpu=2,limits.memory=2Gi,pods=5',
        ],
        check: function (env) {
          var q = env.get('resourcequota', 'shop-quota', 'shop');
          return !!q && hard(q, 'requests.cpu', '1', 'cpu') && hard(q, 'requests.memory', '1Gi', 'memory') &&
            hard(q, 'limits.cpu', '2') && hard(q, 'limits.memory', '2Gi') && hard(q, 'pods', '5');
        },
      },
      {
        id: 'over-quota',
        title: "Ask for more than the budget",
        body: "<p>Apply <code>big.yaml</code>, a Pod in <code>shop</code> that requests 2 CPUs, and read the error.</p>",
        hint: "Apply it like any manifest; the rejection is the expected result.",
        learn: "<p>The API server refuses the Pod with <code>exceeded quota: shop-quota, requested: requests.cpu=2, used: requests.cpu=0, limited: requests.cpu=1</code>. Nothing is created, so no Pod named <code>big</code> exists.</p>",
        solution: ['kubectl apply -f big.yaml'],
        check: function (env) {
          return env.ran(/big\.yaml/) && env.output(/exceeded quota/) && !env.get('pod', 'big', 'shop');
        },
      },
      {
        id: 'defaults',
        title: "Fill in defaults with a LimitRange",
        body: "<p>Apply <code>defaults.yaml</code>, run a Pod <code>web</code> from <code>nginx:1.30</code> in <code>shop</code> with no resources, and describe it.</p>",
        hint: "After the LimitRange exists, run <code>kubectl run web --image=nginx:1.30 -n shop</code>, then <code>kubectl describe pod web -n shop</code>.",
        learn: "<p>Without the LimitRange this Pod would be rejected with <code>must specify requests.cpu</code>. Now the LimitRange adds requests of <code>100m</code> and <code>64Mi</code> and limits of <code>200m</code> and <code>128Mi</code>. Requests are lower than limits, so <code>QoS Class</code> is <code>Burstable</code>.</p>",
        solution: [
          'kubectl apply -f defaults.yaml',
          'kubectl run web --image=nginx:1.30 -n shop',
          'kubectl describe pod web -n shop',
        ],
        check: function (env) {
          if (!env.list('limitrange', 'shop').length) return false;
          var web = env.get('pod', 'web', 'shop');
          var c = web && (web.spec.containers || [])[0];
          var r = (c && c.resources) || {};
          return !!(r.requests && r.requests.cpu && r.limits && r.limits.cpu) &&
            env.ran(/\bdescribe\b(?=.*\bweb\b)(?=.*\b(pods?|po)\b)/);
        },
      },
    ],
    done: "<p>Done. You compared QoS classes, capped the <code>shop</code> namespace with a quota and filled in defaults with a LimitRange.</p>",
  });
})();
