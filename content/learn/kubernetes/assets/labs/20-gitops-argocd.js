/* Lab for lesson 20: GitOps with Argo CD. See docs/authoring.md §4. */
(function () {
  'use strict';

  var INSTALL_URL = 'https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.4/manifests/install.yaml';
  var DEMO_REPO = 'https://github.com/student/gitops-demo.git';

  function at(obj, path) {
    return String(path).split('.').reduce(function (o, k) { return o == null ? undefined : o[k]; }, obj);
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

  // The Argo CD Application is Synced and Healthy.
  function appInSync(env, name) {
    var app = env.get('Application', name, 'argocd');
    return !!app && at(app, 'status.sync.status') === 'Synced' && at(app, 'status.health.status') === 'Healthy';
  }

  function replicas(env, name) {
    var d = env.get('Deployment', name, 'default');
    return d && d.spec ? d.spec.replicas : null;
  }

  KubeSim.defineLab({
    id: 'gitops-argocd',
    title: 'Let Argo CD run your deployments',
    intro: "A Minikube cluster without Argo CD, with guestbook-app.yaml and gitops-demo-app.yaml in the home folder.",
    files: {
      'guestbook-app.yaml': [
        'apiVersion: argoproj.io/v1alpha1',
        'kind: Application',
        'metadata:',
        '  name: guestbook',
        '  namespace: argocd              # Applications live in Argo CD\'s namespace',
        'spec:',
        '  project: default',
        '  source:                        # what to deploy',
        '    repoURL: https://github.com/argoproj/argocd-example-apps.git',
        '    targetRevision: HEAD         # the latest commit on the default branch',
        '    path: guestbook              # the folder that holds the manifests',
        '  destination:                   # where to deploy it',
        '    server: https://kubernetes.default.svc',
        '    namespace: default',
        '',
      ].join('\n'),
      'gitops-demo-app.yaml': [
        'apiVersion: argoproj.io/v1alpha1',
        'kind: Application',
        'metadata:',
        '  name: gitops-demo',
        '  namespace: argocd',
        'spec:',
        '  project: default',
        '  source:',
        '    repoURL: ' + DEMO_REPO + '   # your own repository',
        '    targetRevision: HEAD',
        '    path: .                      # manifests sit at the top of the repo',
        '  destination:',
        '    server: https://kubernetes.default.svc',
        '    namespace: default',
        '  syncPolicy:',
        '    automated:',
        '      prune: true',
        '      selfHeal: true',
        '',
      ].join('\n'),
    },
    tasks: [
      {
        id: 'install',
        title: "Install Argo CD",
        body: "<p>Create the namespace <code>argocd</code> and apply <code>https://raw.githubusercontent.com/argoproj/argo-cd/v3.6.4/manifests/install.yaml</code> into it with <code>--server-side --force-conflicts</code>.</p>",
        hint: "One <code>kubectl apply</code> takes <code>-n argocd</code>, both server-side flags and <code>-f</code> with the URL.",
        learn: "<p>The manifest creates Argo CD's own object types, such as <code>applications.argoproj.io</code>, and its parts as Deployments in <code>argocd</code>: <code>argocd-server</code> for the web page and API, <code>argocd-repo-server</code> to read Git, and <code>argocd-application-controller</code>, which runs the loop. Each line of output ends in <code>serverside-applied</code>.</p>",
        solution: [
          'kubectl create namespace argocd',
          'kubectl apply -n argocd --server-side --force-conflicts -f ' + INSTALL_URL,
        ],
        check: function (env) {
          return !!env.get('CustomResourceDefinition', 'applications.argoproj.io') && !!env.get('Deployment', 'argocd-server', 'argocd');
        },
      },
      {
        id: 'password',
        title: "Read the admin password",
        body: "<p>Wait until the Deployment <code>argocd-server</code> is <code>Available</code>, then print the <code>password</code> key of the Secret <code>argocd-initial-admin-secret</code>, decoded from base64.</p>",
        hint: "<code>kubectl wait --for=condition=Available deployment/argocd-server -n argocd</code> waits; then use <code>-o jsonpath='{.data.password}'</code> and pipe it into <code>base64 -d</code>.",
        learn: "<p><code>kubectl wait</code> prints <code>condition met</code> once the server is ready. During installation Argo CD generated a random password for the <code>admin</code> user and stored it in this Secret, and <code>base64 -d</code> prints it as plain text. It is meant for the first login only.</p>",
        solution: [
          'kubectl wait --for=condition=Available deployment/argocd-server -n argocd --timeout=300s',
          'sleep 3',
          "kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d; echo",
        ],
        check: function (env) {
          return env.ready('Deployment', 'argocd-server', 'argocd') &&
            saw(env, [/argocd-initial-admin-secret|initial-password/], function (out) {
              return out.trim() !== '' && !/not found|NotFound|FATA|error/i.test(out);
            });
        },
      },
      {
        id: 'guestbook',
        title: "Deploy the guestbook from Git",
        body: "<p>Append a <code>syncPolicy</code> with <code>automated</code>, <code>prune: true</code> and <code>selfHeal: true</code> to <code>guestbook-app.yaml</code>, apply it, and wait until the Application shows <code>Synced</code> and <code>Healthy</code>.</p>",
        hint: "Append with <code>cat &lt;&lt;'EOF' &gt;&gt; guestbook-app.yaml</code>, indenting <code>syncPolicy</code> two spaces under <code>spec</code>, then check <code>kubectl get applications -n argocd</code>.",
        learn: "<p>Argo CD reads the <code>guestbook</code> folder of the example repository and applies a Deployment and a Service called <code>guestbook-ui</code>. At first both status columns are empty; within about 20 seconds they read <code>Synced</code> and <code>Healthy</code>. Nobody ran <code>kubectl apply</code> on the app itself.</p>",
        solution: [
          [
            "cat <<'EOF' >> guestbook-app.yaml",
            '  syncPolicy:',
            '    automated:',
            '      prune: true',
            '      selfHeal: true',
            'EOF',
          ].join('\n'),
          'kubectl apply -f guestbook-app.yaml',
          'kubectl get applications -n argocd',
        ],
        check: function (env) {
          var app = env.get('Application', 'guestbook', 'argocd');
          return appInSync(env, 'guestbook') && at(app, 'spec.syncPolicy.automated.selfHeal') === true &&
            env.ready('Deployment', 'guestbook-ui', 'default');
        },
      },
      {
        id: 'drift',
        title: "Cause drift and watch it heal",
        body: "<p>Scale the Deployment <code>guestbook-ui</code> to <code>0</code> replicas with kubectl, then check it again until it is back to 1.</p>",
        hint: "Use <code>kubectl scale deployment guestbook-ui --replicas=0</code>, then repeat <code>kubectl get deployment guestbook-ui</code>.",
        learn: "<p>Right after the scale, READY shows <code>1/0</code>: one Pod still runs, but zero are wanted. Within about five seconds Argo CD sees the difference from Git and restores one replica, and READY reads <code>1/1</code> again. Self-heal makes changes made by hand temporary.</p>",
        solution: [
          'kubectl scale deployment guestbook-ui --replicas=0',
          'kubectl get deployment guestbook-ui',
        ],
        check: function (env) {
          return env.ran(/^(kubectl|k)\b.*\bscale\b.*guestbook-ui/) && replicas(env, 'guestbook-ui') === 1 &&
            env.ready('Deployment', 'guestbook-ui', 'default') && appInSync(env, 'guestbook');
        },
      },
      {
        id: 'own-repo',
        title: "Connect a second repository",
        body: "<p>Read and apply <code>gitops-demo-app.yaml</code>, which points to <code>https://github.com/student/gitops-demo.git</code>, and wait until the Deployment <code>web</code> runs 2 replicas.</p>",
        hint: "Use <code>cat</code>, then <code>kubectl apply -f</code>, then <code>kubectl get applications -n argocd</code> and <code>kubectl get deployment web</code>.",
        learn: "<p>This Application already has automated sync, prune and self-heal. Argo CD reads <code>deployment.yaml</code> and <code>service.yaml</code> from the top folder of the repository and creates <code>web</code>, which soon shows <code>2/2</code>. One Argo CD can manage many applications from many repositories.</p>",
        solution: [
          'cat gitops-demo-app.yaml',
          'kubectl apply -f gitops-demo-app.yaml',
          'kubectl get applications -n argocd',
        ],
        check: function (env) {
          return appInSync(env, 'gitops-demo') && env.ready('Deployment', 'web', 'default');
        },
      },
      {
        id: 'push',
        title: "Ship a change with git push",
        body: "<p>Clone <code>https://github.com/student/gitops-demo.git</code>, change <code>replicas</code> in <code>deployment.yaml</code> from 2 to 3, commit and push, then check <code>web</code> until it runs 3 replicas.</p>",
        hint: "After <code>cd gitops-demo</code>, <code>sed -i 's/replicas: 2/replicas: 3/' deployment.yaml</code> edits the file; then <code>git add</code>, <code>git commit -m \"…\"</code> and <code>git push</code>.",
        learn: "<p><code>git diff</code> shows <code>-  replicas: 2</code> and <code>+  replicas: 3</code>, and <code>git push</code> sends the commit to the repository. This lab's Argo CD checks Git every few seconds, so READY soon moves from <code>2/3</code> to <code>3/3</code>. A real installation checks every three minutes unless a webhook reports the push sooner.</p>",
        solution: [
          'git clone ' + DEMO_REPO,
          'cd gitops-demo',
          "sed -i 's/replicas: 2/replicas: 3/' deployment.yaml",
          'git diff',
          'git add deployment.yaml',
          'git commit -m "Scale web to 3 replicas"',
          'git push',
          'kubectl get deployment web',
        ],
        check: function (env) {
          return env.ranOk(/^git\s+push\b/) && replicas(env, 'web') === 3 && env.ready('Deployment', 'web', 'default') &&
            appInSync(env, 'gitops-demo');
        },
      },
    ],
    done: "<p>Done. You deployed two apps from Git, watched self-heal undo a manual change and shipped a change with <code>git push</code> alone.</p>",
  });
})();
