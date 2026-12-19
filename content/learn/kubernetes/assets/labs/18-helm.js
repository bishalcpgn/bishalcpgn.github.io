/* Lab for lesson 18: packaging with Helm. See docs/authoring.md §4. */
(function () {
  'use strict';

  // Highest revision of a Helm release, read from its sh.helm.release.v1.NAME.vN Secrets (0 = not installed).
  function revision(env, release, ns) {
    var re = new RegExp('^sh\\.helm\\.release\\.v1\\.' + release.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.v(\\d+)$');
    return env.list('Secret', ns || 'default').reduce(function (max, s) {
      var m = re.exec((s.metadata && s.metadata.name) || '');
      return m ? Math.max(max, Number(m[1])) : max;
    }, 0);
  }

  // Deployments that belong to a release, by name prefix or instance label.
  function deploymentsOf(env, release, ns) {
    ns = ns || 'default';
    return env.list('Deployment', ns).filter(function (d) {
      var md = d.metadata || {};
      var inst = (md.labels || {})['app.kubernetes.io/instance'];
      return inst === release || inst === release + '-' + ns || md.name === release || md.name.indexOf(release + '-') === 0;
    });
  }

  // Every Deployment of the release is fully available, with `replicas` replicas when given.
  function releaseReady(env, release, replicas) {
    var deps = deploymentsOf(env, release);
    return deps.length > 0 && deps.every(function (d) {
      var want = d.spec && d.spec.replicas != null ? d.spec.replicas : 1;
      return (replicas == null || want === replicas) && env.ready('Deployment', d.metadata.name, 'default');
    });
  }

  function imageTag(env, release, tag) {
    return deploymentsOf(env, release).every(function (d) {
      var containers = (d.spec && d.spec.template && d.spec.template.spec && d.spec.template.spec.containers) || [];
      return containers.some(function (c) { return String(c.image).slice(-(tag.length + 1)) === ':' + tag; });
    });
  }

  KubeSim.defineLab({
    id: 'helm',
    title: 'Ship apps as Helm releases',
    intro: "Helm is installed and the cluster is empty; install, upgrade and roll back Traefik, then create and install a chart of your own.",
    tasks: [
      {
        id: 'repo',
        title: "Add and search a repository",
        body: "<p>Add <code>https://traefik.github.io/charts</code> as the repository <code>traefik</code>, then list every version of the chart <code>traefik/traefik</code>.</p>",
        hint: "Run <code>helm repo add NAME URL</code>, then <code>helm search repo traefik/traefik --versions</code>.",
        learn: "<p>Helm downloads the repository's index and keeps it locally under the name <code>traefik</code>. The search lists one line per chart version, with the CHART VERSION and the APP VERSION of Traefik inside it, such as <code>43.1.0</code> and <code>v3.8.0</code>. Nothing in the cluster changes yet.</p>",
        solution: [
          'helm repo add traefik https://traefik.github.io/charts',
          'helm search repo traefik/traefik --versions',
        ],
        check: function (env) {
          return env.ranOk(/^helm\s+repo\s+add\s+traefik\s+https:\/\/traefik\.github\.io\/charts\/?(\s|$)/) &&
            env.ran(/^helm\s+search\s+repo\b/);
        },
      },
      {
        id: 'install',
        title: "Install a pinned release",
        body: "<p>Install chart <code>traefik/traefik</code> version <code>43.1.0</code> as the release <code>my-proxy</code> in the <code>default</code> namespace, then list the releases.</p>",
        hint: "Run <code>helm install my-proxy traefik/traefik --version 43.1.0</code>, then <code>helm list</code>.",
        learn: "<p>Helm renders the chart with its default values and sends the objects to the API server. The output shows <code>STATUS: deployed</code> and <code>REVISION: 1</code>. Revision 1 is saved in the Secret <code>sh.helm.release.v1.my-proxy.v1</code>.</p>",
        solution: [
          'helm install my-proxy traefik/traefik --version 43.1.0',
          'helm list',
        ],
        check: function (env) {
          return revision(env, 'my-proxy') >= 1 && releaseReady(env, 'my-proxy') && env.ran(/^helm\s+(list|ls)\b/);
        },
      },
      {
        id: 'upgrade',
        title: "Upgrade and read the history",
        body: "<p>Upgrade <code>my-proxy</code> with the same chart and version and <code>deployment.replicas=2</code>, then show its history.</p>",
        hint: "Use <code>helm upgrade</code> with the release, chart, <code>--version</code> and <code>--set</code>, then <code>helm history my-proxy</code>.",
        learn: "<p>Helm renders the chart again with the new value and applies the difference, so the Deployment grows to two Pods. The history shows revision 2 as <code>deployed</code> (<code>Upgrade complete</code>) and revision 1 as <code>superseded</code>.</p>",
        solution: [
          'helm upgrade my-proxy traefik/traefik --version 43.1.0 --set deployment.replicas=2',
          'helm history my-proxy',
        ],
        check: function (env) {
          return revision(env, 'my-proxy') >= 2 && releaseReady(env, 'my-proxy', 2) && env.ran(/^helm\s+(history|hist)\s+my-proxy\b/);
        },
      },
      {
        id: 'rollback',
        title: "Roll back to revision 1",
        body: "<p>Roll <code>my-proxy</code> back to revision 1, then show its history again.</p>",
        hint: "Run <code>helm rollback my-proxy 1</code>.",
        learn: "<p>Helm reads revision 1 from its Secret and applies it again, so Traefik returns to one Pod. The history gains revision 3, described as <code>Rollback to 1</code>; revisions 1 and 2 stay as <code>superseded</code>.</p>",
        solution: [
          'helm rollback my-proxy 1',
          'helm history my-proxy',
        ],
        check: function (env) {
          return env.ranOk(/^helm\s+rollback\s+my-proxy\b/) && revision(env, 'my-proxy') >= 3 && releaseReady(env, 'my-proxy', 1);
        },
      },
      {
        id: 'create',
        title: "Create and render a chart",
        body: "<p>Create a chart named <code>my-app</code>, look at its files, and render it as release <code>demo</code> without installing it.</p>",
        hint: "Run <code>helm create my-app</code>, <code>tree my-app</code>, then <code>helm template demo ./my-app</code>.",
        learn: "<p><code>helm create</code> writes <code>Chart.yaml</code>, <code>values.yaml</code> and a <code>templates/</code> folder with a Deployment, Service, ServiceAccount and more. <code>helm template</code> prints the finished YAML, with names such as <code>demo-my-app</code>, and never contacts the cluster.</p>",
        solution: [
          'helm create my-app',
          'tree my-app',
          'helm template demo ./my-app',
        ],
        check: function (env) {
          return env.file('my-app/Chart.yaml') != null && env.ran(/^helm\s+template\b.*my-app/);
        },
      },
      {
        id: 'install-own',
        title: "Install your chart",
        body: "<p>Install <code>./my-app</code> as release <code>demo</code> with <code>image.tag=1.30</code> and wait until its Pod is ready.</p>",
        hint: "Run <code>helm install demo ./my-app --set image.tag=1.30</code>, then <code>kubectl get pods</code>.",
        learn: "<p>The starter chart would run nginx 1.16.0, its appVersion, an old release with many known flaws. The <code>--set</code> value replaces the tag, so the Deployment <code>demo-my-app</code> runs <code>nginx:1.30</code>.</p>",
        solution: [
          'helm install demo ./my-app --set image.tag=1.30',
          'kubectl get pods',
        ],
        check: function (env) {
          return revision(env, 'demo') >= 1 && releaseReady(env, 'demo') && imageTag(env, 'demo', '1.30');
        },
      },
      {
        id: 'scale-own',
        title: "Scale it with an upgrade",
        body: "<p>Upgrade <code>demo</code> to <code>replicaCount=3</code> while keeping <code>image.tag=1.30</code>.</p>",
        hint: "Add <code>--reuse-values</code> to <code>helm upgrade demo ./my-app --set replicaCount=3</code>, then check with <code>helm get values demo</code>.",
        learn: "<p><code>--reuse-values</code> starts from the values of the last revision, then adds the new one. <code>helm get values demo</code> lists both <code>image.tag</code> and <code>replicaCount: 3</code>. Without the flag, the tag would fall back to 1.16.0.</p>",
        solution: [
          'helm upgrade demo ./my-app --reuse-values --set replicaCount=3',
          'helm get values demo',
        ],
        check: function (env) {
          return revision(env, 'demo') >= 2 && releaseReady(env, 'demo', 3) && imageTag(env, 'demo', '1.30');
        },
      },
    ],
    done: "<p>Done. A release went through install, upgrade and rollback, and a chart of your own was rendered, installed and scaled.</p>",
  });
})();
