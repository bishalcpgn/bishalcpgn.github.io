/* Lab 25: Network policies (Calico enforces them). See docs/authoring.md §4. */
(function () {
  'use strict';

  var NS = 'shop';

  var APP = [
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: frontend',
    '  namespace: shop',
    '  labels:',
    '    app: frontend',
    'spec:',
    '  containers:',
    '  - name: frontend',
    '    image: ghcr.io/stefanprodan/podinfo:6.15.0',
    '    ports:',
    '    - containerPort: 9898',
    '---',
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: database',
    '  namespace: shop',
    '  labels:',
    '    app: database',
    'spec:',
    '  containers:',
    '  - name: database',
    '    image: redis:7-alpine',
    '    ports:',
    '    - containerPort: 6379',
    '---',
    'apiVersion: v1',
    'kind: Service',
    'metadata:',
    '  name: frontend',
    '  namespace: shop',
    'spec:',
    '  selector:',
    '    app: frontend',
    '  ports:',
    '  - port: 9898',
    '---',
    'apiVersion: v1',
    'kind: Service',
    'metadata:',
    '  name: database',
    '  namespace: shop',
    'spec:',
    '  selector:',
    '    app: database',
    '  ports:',
    '  - port: 6379',
  ].join('\n');

  var DEFAULT_DENY = [
    "cat <<'EOF' > default-deny.yaml",
    'apiVersion: networking.k8s.io/v1',
    'kind: NetworkPolicy',
    'metadata:',
    '  name: default-deny-ingress',
    '  namespace: shop',
    'spec:',
    '  podSelector: {}',
    '  policyTypes:',
    '  - Ingress',
    'EOF',
  ].join('\n');

  var ALLOW_FRONTEND = [
    "cat <<'EOF' > allow-frontend-to-db.yaml",
    'apiVersion: networking.k8s.io/v1',
    'kind: NetworkPolicy',
    'metadata:',
    '  name: allow-frontend-to-db',
    '  namespace: shop',
    'spec:',
    '  podSelector:',
    '    matchLabels:',
    '      app: database',
    '  policyTypes:',
    '  - Ingress',
    '  ingress:',
    '  - from:',
    '    - podSelector:',
    '        matchLabels:',
    '          app: frontend',
    '    ports:',
    '    - protocol: TCP',
    '      port: 6379',
    'EOF',
  ].join('\n');

  var FRONTEND_EGRESS = [
    "cat <<'EOF' > frontend-egress.yaml",
    'apiVersion: networking.k8s.io/v1',
    'kind: NetworkPolicy',
    'metadata:',
    '  name: frontend-egress',
    '  namespace: shop',
    'spec:',
    '  podSelector:',
    '    matchLabels:',
    '      app: frontend',
    '  policyTypes:',
    '  - Egress',
    '  egress:',
    '  - to:',
    '    - podSelector:',
    '        matchLabels:',
    '          app: database',
    '    ports:',
    '    - protocol: TCP',
    '      port: 6379',
    '  - ports:',
    '    - protocol: UDP',
    '      port: 53',
    '    - protocol: TCP',
    '      port: 53',
    'EOF',
  ].join('\n');

  var NC_FROM_FRONTEND = /\bexec\b(?=.*\bfrontend\b)(?=.*\bnc\b)(?=.*\bdatabase\b)(?=.*\b6379\b)/;

  function selects(sel, key, value) { return !!(sel && sel.matchLabels && sel.matchLabels[key] === value); }
  function emptySelector(sel) {
    return !sel || (!Object.keys(sel.matchLabels || {}).length && !(sel.matchExpressions || []).length);
  }
  function hasPort(rule, port) { return (rule.ports || []).some(function (p) { return String(p.port) === String(port); }); }
  function policies(env) { return env.list('networkpolicy', NS); }

  function defaultDenyOk(env) {
    return policies(env).some(function (np) {
      var s = np.spec || {};
      return emptySelector(s.podSelector) && (s.policyTypes || ['Ingress']).indexOf('Ingress') !== -1 && !(s.ingress || []).length;
    });
  }

  function allowFrontendOk(env) {
    return policies(env).some(function (np) {
      var s = np.spec || {};
      return selects(s.podSelector, 'app', 'database') && (s.ingress || []).some(function (rule) {
        var fromFrontend = (rule.from || []).some(function (f) { return selects(f.podSelector, 'app', 'frontend') && !f.namespaceSelector; });
        return fromFrontend && hasPort(rule, 6379);
      });
    });
  }

  function frontendEgressOk(env) {
    return policies(env).some(function (np) {
      var s = np.spec || {};
      if (!selects(s.podSelector, 'app', 'frontend') || (s.policyTypes || []).indexOf('Egress') === -1) return false;
      var rules = s.egress || [];
      var dns = rules.some(function (r) { return hasPort(r, 53); });
      var db = rules.some(function (r) {
        return (r.to || []).some(function (t) { return selects(t.podSelector, 'app', 'database'); }) && hasPort(r, 6379);
      });
      var allowAll = rules.some(function (r) { return !(r.ports || []).length && !(r.to || []).length; });
      return dns && db && !allowAll;
    });
  }

  KubeSim.defineLab({
    id: 'network-policies',
    title: 'Segment the shop network',
    intro: "The shop namespace runs a frontend (podinfo) and a Redis database on a Calico cluster that enforces NetworkPolicies.",
    cluster: { cni: 'calico' },
    setup: function (env) {
      env.kubectl('create namespace shop');
      env.apply(APP);
    },
    tasks: [
      {
        id: 'baseline',
        title: "See how open it is",
        body: "<p>List the Pods in <code>shop</code> with their labels, then run <code>nc -zv -w 3 database 6379</code> from <code>frontend</code>.</p>",
        hint: "<code>kubectl get pods -n shop --show-labels</code>, then <code>kubectl exec -n shop frontend -- &lt;command&gt;</code>.",
        learn: "<p>The two Pods carry the labels <code>app=frontend</code> and <code>app=database</code>. No policy selects them yet, so <code>nc</code> prints <code>database (10.x.x.x:6379) open</code>: the connection went straight through.</p>",
        solution: ['kubectl get pods -n shop --show-labels', 'kubectl exec -n shop frontend -- nc -zv -w 3 database 6379'],
        check: function (env) { return env.ran(NC_FROM_FRONTEND); },
      },
      {
        id: 'default-deny',
        title: "Deny all ingress",
        body: "<p>Apply a NetworkPolicy named <code>default-deny-ingress</code> in <code>shop</code> that selects every Pod and allows no ingress, then run the same <code>nc</code> test again.</p>",
        hint: "An empty <code>podSelector: {}</code> selects every Pod, and <code>policyTypes: [Ingress]</code> with no <code>ingress</code> rules lets nothing in.",
        learn: "<p>Calico now drops every packet that enters a Pod in <code>shop</code>. The test prints <code>Operation timed out</code> and exits with code 1, because the database never answers.</p>",
        solution: [DEFAULT_DENY, 'kubectl apply -f default-deny.yaml', 'kubectl exec -n shop frontend -- nc -zv -w 3 database 6379'],
        check: defaultDenyOk,
      },
      {
        id: 'allow-frontend',
        title: "Allow frontend to database",
        body: "<p>Apply a policy named <code>allow-frontend-to-db</code> that lets Pods labelled <code>app=frontend</code> reach Pods labelled <code>app=database</code> on TCP port 6379, then test again.</p>",
        hint: "Select the database with <code>podSelector.matchLabels</code>; under <code>ingress</code>, one rule holds a <code>from</code> list with a <code>podSelector</code> and a <code>ports</code> list.",
        learn: "<p>The new policy adds one allowed path to the database Pod. The frontend's label matches it, so <code>nc</code> prints <code>open</code> again. All other traffic into <code>shop</code> stays blocked.</p>",
        solution: [ALLOW_FRONTEND, 'kubectl apply -f allow-frontend-to-db.yaml', 'kubectl exec -n shop frontend -- nc -zv -w 3 database 6379'],
        check: allowFrontendOk,
      },
      {
        id: 'attacker',
        title: "Prove a stranger is blocked",
        body: "<p>Start a Pod named <code>attacker</code> in <code>shop</code> from <code>busybox:1.37</code> running <code>sleep 3600</code>, and run the same <code>nc</code> test from it.</p>",
        hint: "Everything after <code>--</code> in <code>kubectl run</code> becomes the container's command; wait until the Pod is Running before you exec into it.",
        learn: "<p>The <code>attacker</code> Pod sits in the same namespace but has no <code>app=frontend</code> label. No policy allows it, so its connection times out. Being inside the namespace grants nothing.</p>",
        solution: [
          'kubectl run attacker -n shop --image=busybox:1.37 --restart=Never -- sleep 3600',
          'kubectl wait --for=condition=Ready pod/attacker -n shop --timeout=60s',
          'kubectl exec -n shop attacker -- nc -zv -w 3 database 6379',
        ],
        check: function (env) {
          return (!!env.get('pod', 'attacker', NS) && env.ran(/\bexec\b(?=.*\battacker\b)(?=.*\bnc\b)(?=.*\bdatabase\b)/)) ||
            env.ran(/\brun\b(?=.*\battacker\b)(?=.*\bnc\b)(?=.*\bdatabase\b)/);
        },
      },
      {
        id: 'egress',
        title: "Limit the frontend's egress",
        body: "<p>Apply a policy named <code>frontend-egress</code> for <code>app=frontend</code> that allows egress only to <code>app=database</code> on TCP 6379 and to port 53 (UDP and TCP), then run <code>nc -zv -w 3 1.1.1.1 80</code> from <code>frontend</code>.</p>",
        hint: "Use <code>policyTypes: [Egress]</code> and two <code>egress</code> rules: one with <code>to</code> plus port 6379, and one with only a <code>ports</code> list for 53.",
        learn: "<p>The frontend is now isolated for outgoing traffic too. <code>nslookup kubernetes.default</code> still answers through the DNS server at <code>10.96.0.10</code>, and the database still prints <code>open</code>. The connection to <code>1.1.1.1</code> times out, because no rule allows it.</p>",
        solution: [
          FRONTEND_EGRESS,
          'kubectl apply -f frontend-egress.yaml',
          'kubectl exec -n shop frontend -- nslookup kubernetes.default',
          'kubectl exec -n shop frontend -- nc -zv -w 3 database 6379',
          'kubectl exec -n shop frontend -- nc -zv -w 3 1.1.1.1 80',
        ],
        check: function (env) {
          return frontendEgressOk(env) && env.ran(/\bexec\b(?=.*\bfrontend\b)(?=.*\bnc\b)(?=.*\b1\.1\.1\.1\b)/);
        },
      },
    ],
    done: "<p>You closed a flat network with default-deny, reopened exactly one path and limited the frontend to its database and DNS.</p>",
  });
})();
