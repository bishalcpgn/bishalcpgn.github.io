/* Lab for lesson 17: HTTP routing with the Gateway API. See docs/authoring.md §4. */
(function () {
  'use strict';

  var CRDS_URL = 'https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.7.0/standard-install.yaml';

  function at(obj, path) {
    return String(path).split('.').reduce(function (o, k) { return o == null ? undefined : o[k]; }, obj);
  }

  function condTrue(conds, type) {
    return (conds || []).some(function (c) { return c && c.type === type && String(c.status) === 'True'; });
  }

  // True when one command matched every regex in `inputs` and its own output passed `test`.
  function saw(env, inputs, test) {
    var hist = env.world && env.world.history;
    if (!Array.isArray(hist)) return inputs.every(function (r) { return env.ran(r); });
    return hist.some(function (h) {
      var input = String(h.input || '').trim();
      if (!inputs.every(function (r) { return r.test(input); })) return false;
      return test(String(h.output == null ? '' : h.output), h);
    });
  }

  // The HTTPRoute (any name) that sends `path` to Service `svc`, or null.
  function routeFor(env, path, svc) {
    return env.list('HTTPRoute', 'default').filter(function (r) {
      return (at(r, 'spec.rules') || []).some(function (rule) {
        var paths = (rule.matches || []).map(function (m) { return at(m, 'path.value'); });
        var backends = (rule.backendRefs || []).map(function (b) { return b.name; });
        return paths.indexOf(path) >= 0 && backends.indexOf(svc) >= 0;
      });
    })[0] || null;
  }

  function accepted(route) {
    return !!route && (at(route, 'status.parents') || []).some(function (p) { return condTrue(p.conditions, 'Accepted'); });
  }

  var CURL = /^curl\b/;
  var LOCAL = /(localhost|127\.0\.0\.1):8080\b/;

  KubeSim.defineLab({
    id: 'gateway-api',
    title: 'Route two apps through one Gateway',
    intro: "Play both teams: install the Gateway API, Traefik and a Gateway, then route /app1 and /app2 to two apps; gateway.yaml and app1-route.yaml are in your home folder.",
    files: {
      'gateway.yaml': [
        '# The entry point. Owned by the platform team.',
        'apiVersion: gateway.networking.k8s.io/v1',
        'kind: Gateway',
        'metadata:',
        '  name: demo-gateway',
        'spec:',
        '  gatewayClassName: traefik     # handled by the Traefik controller',
        '  listeners:',
        '  - name: web',
        '    protocol: HTTP',
        '    port: 8000                  # Traefik\'s "web" entry point inside its Pod',
        '    allowedRoutes:',
        '      namespaces:',
        '        from: Same              # only routes in this namespace may attach',
        '',
      ].join('\n'),
      'app1-route.yaml': [
        '# Owned by the app1 team.',
        'apiVersion: gateway.networking.k8s.io/v1',
        'kind: HTTPRoute',
        'metadata:',
        '  name: app1-route',
        'spec:',
        '  parentRefs:',
        '  - name: demo-gateway          # attach to this Gateway',
        '  rules:',
        '  - matches:',
        '    - path:',
        '        type: PathPrefix',
        '        value: /app1            # paths that start with /app1 ...',
        '    backendRefs:',
        '    - name: app1                # ... go to the app1 Service',
        '      port: 5678',
        '',
      ].join('\n'),
    },
    tasks: [
      {
        id: 'crds',
        title: "Install the Gateway API CRDs",
        body: "<p>Apply the Gateway API v1.7.0 standard channel from <code>https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.7.0/standard-install.yaml</code> and list the new CRDs.</p>",
        hint: "<code>kubectl apply -f</code> accepts a URL; <code>kubectl get crd | grep gateway</code> shortens the list.",
        learn: "<p>The apply creates ten CRDs, among them <code>gatewayclasses</code>, <code>gateways</code> and <code>httproutes</code>, all in the group <code>gateway.networking.k8s.io</code>. The API server now accepts these new kinds of object. Nothing routes traffic yet, because no controller reads them.</p>",
        solution: [
          'kubectl apply -f ' + CRDS_URL,
          'kubectl get crd | grep gateway.networking.k8s.io',
        ],
        check: function (env) {
          return ['gatewayclasses', 'gateways', 'httproutes'].every(function (p) {
            return !!env.get('CustomResourceDefinition', p + '.gateway.networking.k8s.io');
          });
        },
      },
      {
        id: 'traefik',
        title: "Install Traefik as the controller",
        body: "<p>Add the Helm repository <code>https://traefik.github.io/charts</code> as <code>traefik</code>, then install chart <code>traefik/traefik</code> version <code>43.1.0</code> as release <code>traefik</code> in a new namespace <code>traefik</code> with <code>providers.kubernetesGateway.enabled=true</code>.</p>",
        hint: "Run <code>helm repo add</code>, then <code>helm install</code> with <code>--namespace</code>, <code>--create-namespace</code>, <code>--version</code> and <code>--set</code>.",
        learn: "<p>Helm creates a Traefik Deployment and a <code>traefik</code> Service in the <code>traefik</code> namespace. Because the Gateway provider is switched on, Traefik also creates a GatewayClass named <code>traefik</code>. <code>kubectl get gatewayclass</code> shows its controller, <code>traefik.io/gateway-controller</code>, and <code>ACCEPTED True</code> once the Pod is ready.</p>",
        solution: [
          'helm repo add traefik https://traefik.github.io/charts',
          'helm install traefik traefik/traefik --namespace traefik --create-namespace --version 43.1.0 --set providers.kubernetesGateway.enabled=true',
          'kubectl get pods -n traefik',
          'kubectl get gatewayclass',
        ],
        check: function (env) {
          var ready = env.list('Pod', 'traefik').some(function (p) { return env.podReady(p.metadata.name, 'traefik'); });
          return ready && !!env.get('GatewayClass', 'traefik');
        },
      },
      {
        id: 'backends',
        title: "Deploy two backend apps",
        body: "<p>Create Deployments <code>app1</code> and <code>app2</code> from <code>hashicorp/http-echo:1.0</code> with the command <code>/http-echo -text=app1</code> (and <code>-text=app2</code>), and expose each with a Service of the same name on port <code>5678</code>.</p>",
        hint: "Everything after <code>--</code> in <code>kubectl create deployment</code> becomes the command; then run <code>kubectl expose deployment NAME --port=5678</code>.",
        learn: "<p>Each Pod runs a tiny web server that answers every request with its own name. The two ClusterIP Services give the proxy a stable target for each app. These are ordinary Services from Lesson 06.</p>",
        solution: [
          'kubectl create deployment app1 --image=hashicorp/http-echo:1.0 -- /http-echo -text=app1',
          'kubectl create deployment app2 --image=hashicorp/http-echo:1.0 -- /http-echo -text=app2',
          'kubectl expose deployment app1 --port=5678',
          'kubectl expose deployment app2 --port=5678',
        ],
        check: function (env) {
          return ['app1', 'app2'].every(function (n) {
            var svc = env.get('Service', n, 'default');
            var port = svc && (at(svc, 'spec.ports') || []).some(function (p) { return Number(p.port) === 5678; });
            return port && env.ready('Deployment', n, 'default');
          });
        },
      },
      {
        id: 'gateway',
        title: "Open the entry point",
        body: "<p>Read and apply <code>gateway.yaml</code>, then wait until <code>kubectl get gateway demo-gateway</code> shows <code>PROGRAMMED</code> as <code>True</code>.</p>",
        hint: "Use <code>cat gateway.yaml</code> and <code>kubectl apply -f gateway.yaml</code>; if PROGRAMMED stays empty, run the get again after a few seconds.",
        learn: "<p>The Gateway names the class <code>traefik</code> and one HTTP listener on port 8000. Traefik picks it up and sets <code>PROGRAMMED</code> to <code>True</code> once it listens. Its <code>allowedRoutes</code> lets only routes from the same namespace attach.</p>",
        solution: [
          'cat gateway.yaml',
          'kubectl apply -f gateway.yaml',
          'kubectl get gateway demo-gateway',
        ],
        check: function (env) {
          var gw = env.get('Gateway', 'demo-gateway', 'default');
          return !!gw && condTrue(at(gw, 'status.conditions'), 'Programmed');
        },
      },
      {
        id: 'routes',
        title: "Route /app1 and /app2",
        body: "<p>Create <code>app2-route.yaml</code> that sends <code>/app2</code> to the <code>app2</code> Service, apply it together with <code>app1-route.yaml</code>, and check that both routes are accepted.</p>",
        hint: "<code>sed 's/app1/app2/g' app1-route.yaml &gt; app2-route.yaml</code> makes the copy; <code>kubectl describe httproute</code> shows the conditions.",
        learn: "<p>Each route attaches to <code>demo-gateway</code> through <code>parentRefs</code>. After a moment, describe shows <code>Accepted True</code> with the message <code>Route successfully attached to Gateway</code>, and <code>ResolvedRefs True</code>. Traefik adds both paths to its routing table.</p>",
        solution: [
          "sed 's/app1/app2/g' app1-route.yaml > app2-route.yaml",
          'kubectl apply -f app1-route.yaml',
          'kubectl apply -f app2-route.yaml',
          'kubectl describe httproute app2-route',
        ],
        check: function (env) {
          return accepted(routeFor(env, '/app1', 'app1')) && accepted(routeFor(env, '/app2', 'app2'));
        },
      },
      {
        id: 'curl',
        title: "Send traffic through the Gateway",
        body: "<p>Forward local port <code>8080</code> to port <code>80</code> of the Service <code>traefik</code> in namespace <code>traefik</code> in the background, then curl <code>http://localhost:8080/app1</code> and <code>http://localhost:8080/app2</code>.</p>",
        hint: "End <code>kubectl port-forward -n traefik svc/traefik 8080:80</code> with <code>&amp;</code> so it keeps running while <code>curl</code> runs.",
        learn: "<p>The port-forward prints <code>Forwarding from 127.0.0.1:8080 -&gt; 8000</code>, the port Traefik listens on. Traefik reads each request's path, finds the matching route and forwards it to that Service. The answers are <code>app1</code> and <code>app2</code>.</p>",
        solution: [
          'kubectl port-forward -n traefik svc/traefik 8080:80 &',
          'sleep 1',
          'curl http://localhost:8080/app1',
          'curl http://localhost:8080/app2',
        ],
        check: function (env) {
          return ['app1', 'app2'].every(function (n) {
            return saw(env, [CURL, LOCAL, new RegExp('/' + n + '\\b')], function (out) {
              return new RegExp('\\b' + n + '\\b').test(out) && !/\b404\b/.test(out);
            });
          });
        },
      },
      {
        id: 'not-found',
        title: "Request an unclaimed path",
        body: "<p>Request <code>http://localhost:8080/admin</code> with <code>curl -i</code>.</p>",
        hint: "The port-forward is still running in the background; <code>jobs</code> shows it.",
        learn: "<p>No route claims <code>/admin</code>, so Traefik answers by itself with <code>HTTP/1.1 404 Not Found</code> and the body <code>404 page not found</code>. Neither app sees the request.</p>",
        solution: ['curl -i http://localhost:8080/admin'],
        check: function (env) {
          return saw(env, [CURL, LOCAL], function (out) { return /\b404\b/.test(out); });
        },
      },
    ],
    done: "<p>Done. One Gateway now sends <code>/app1</code> and <code>/app2</code> to two apps, and the proxy answers any other path with a 404.</p>",
  });
})();
