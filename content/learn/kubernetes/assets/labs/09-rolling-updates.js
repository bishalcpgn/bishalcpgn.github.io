/* Lab for lesson 09: rolling updates and rollbacks. See docs/authoring.md §4. */
(function () {
  'use strict';

  var K = '^(kubectl|k)\\s+';

  var WEB_YAML = [
    'apiVersion: apps/v1',
    'kind: Deployment',
    'metadata:',
    '  name: web',
    '  annotations:',
    '    kubernetes.io/change-cause: "Initial release: nginx 1.29"',
    'spec:',
    '  replicas: 3',
    '  selector:',
    '    matchLabels:',
    '      app: web',
    '  strategy:',
    '    type: RollingUpdate',
    '    rollingUpdate:',
    '      maxSurge: 1          # at most 3 + 1 = 4 Pods during a rollout',
    '      maxUnavailable: 0    # never fewer than 3 Ready Pods',
    '  template:',
    '    metadata:',
    '      labels:',
    '        app: web',
    '    spec:',
    '      containers:',
    '      - name: web',
    '        image: nginx:1.29',
    '        ports:',
    '        - containerPort: 80',
    '        readinessProbe:     # a Pod counts as Ready only when GET / answers',
    '          httpGet:',
    '            path: /',
    '            port: 80',
    '          periodSeconds: 2',
    '',
  ].join('\n');

  function deployment(env) { return env.get('deployment', 'web'); }

  function imageOf(env) {
    var d = deployment(env);
    var containers = d && d.spec && d.spec.template && d.spec.template.spec && d.spec.template.spec.containers;
    return containers && containers[0] ? containers[0].image : null;
  }

  function changeCause(env) {
    var d = deployment(env);
    return (d && d.metadata && d.metadata.annotations && d.metadata.annotations['kubernetes.io/change-cause']) || '';
  }

  function availableReplicas(env) {
    var d = deployment(env);
    return (d && d.status && d.status.availableReplicas) || 0;
  }

  function podsWithImage(env, image) {
    return env.pods('app=web').filter(function (p) {
      var c = p.spec && p.spec.containers && p.spec.containers[0];
      return c && c.image === image;
    });
  }

  function failingToPull(pod) {
    return ((pod.status && pod.status.containerStatuses) || []).some(function (s) {
      var waiting = s.state && s.state.waiting;
      return !!waiting && /^(ErrImagePull|ImagePullBackOff)$/.test(waiting.reason || '');
    });
  }

  KubeSim.defineLab({
    id: 'rolling-updates',
    title: 'Upgrade, break and roll back',
    intro: 'A ready Minikube cluster with web.yaml in the home folder: three nginx 1.29 replicas to upgrade, break and roll back.',
    files: { 'web.yaml': WEB_YAML },
    tasks: [
      {
        id: 'deploy',
        title: 'Deploy version 1',
        body: '<p>Read <code>web.yaml</code>, apply it, and follow the rollout of the <code>web</code> Deployment until it finishes.</p>',
        hint: 'Run <code>cat web.yaml</code>, <code>kubectl apply -f web.yaml</code>, then <code>kubectl rollout status deployment/web</code>.',
        learn: '<p>The Deployment created its first ReplicaSet, revision 1, which created three <code>nginx:1.29</code> Pods. <code>rollout status</code> printed <code>0 of 3 updated replicas are available...</code> and returned once all three passed their readiness check: <code>deployment "web" successfully rolled out</code>.</p>',
        solution: [
          'cat web.yaml',
          'kubectl apply -f web.yaml',
          'kubectl rollout status deployment/web',
        ],
        check: function (env) {
          return imageOf(env) === 'nginx:1.29' && env.ready('deployment', 'web');
        },
      },
      {
        id: 'update',
        title: 'Roll out version 2',
        body: '<p>Change the image of the container <code>web</code> to <code>nginx:1.30</code>, then follow the rollout until it reports success.</p>',
        hint: 'Use <code>kubectl set image deployment/web web=nginx:1.30</code>, then <code>kubectl rollout status deployment/web</code>.',
        learn: '<p>The new image changed the Pod template, so the Deployment created a second ReplicaSet. Progress lines such as <code>1 out of 3 new replicas have been updated...</code> show Pods being swapped one at a time. With <code>maxUnavailable: 0</code>, each old Pod stopped only after a new one was Ready.</p>',
        solution: [
          'kubectl set image deployment/web web=nginx:1.30',
          'kubectl rollout status deployment/web',
        ],
        check: function (env) {
          return imageOf(env) === 'nginx:1.30' && env.ready('deployment', 'web') &&
            env.ran(new RegExp(K + 'rollout\\s+status\\b'));
        },
      },
      {
        id: 'replicasets',
        title: 'Find the two ReplicaSets',
        body: '<p>List the ReplicaSets labelled <code>app=web</code> with <code>-o wide</code>.</p>',
        hint: 'ReplicaSets have the short name <code>rs</code>: <code>kubectl get rs -l app=web -o wide</code>.',
        learn: '<p>Two ReplicaSets appear, one per revision. The <code>nginx:1.30</code> one has <code>DESIRED 3</code> and <code>READY 3</code>; the <code>nginx:1.29</code> one is scaled to 0 but kept for rollbacks. Each name ends in a <code>pod-template-hash</code>, a short code computed from its Pod template.</p>',
        solution: [
          'kubectl get rs -l app=web -o wide',
        ],
        check: function (env) {
          return env.ran(new RegExp(K + 'get\\s+(rs|replicasets?)(\\.apps)?\\b'));
        },
      },
      {
        id: 'history',
        title: 'Record why, then read history',
        body: '<p>Set the annotation <code>kubernetes.io/change-cause</code> on <code>web</code> to <code>Upgrade to nginx 1.30</code>, then show the rollout history.</p>',
        hint: 'Run <code>kubectl annotate deployment/web kubernetes.io/change-cause="Upgrade to nginx 1.30" --overwrite</code>, then <code>kubectl rollout history deployment/web</code>.',
        learn: '<p>The annotation is a note on the Deployment and does not start a rollout. The history lists <code>1  Initial release: nginx 1.29</code> and <code>2  Upgrade to nginx 1.30</code>. The first note came from <code>web.yaml</code>, which already carried the annotation.</p>',
        solution: [
          'kubectl annotate deployment/web kubernetes.io/change-cause="Upgrade to nginx 1.30" --overwrite',
          'kubectl rollout history deployment/web',
        ],
        check: function (env) {
          return /1\.30/.test(changeCause(env)) && env.ran(new RegExp(K + 'rollout\\s+history\\b'));
        },
      },
      {
        id: 'broken',
        title: 'Ship a broken release',
        body: '<p>Set the image to <code>nginx:1.999</code>, a tag that does not exist, run <code>kubectl rollout status deployment/web --timeout=20s</code>, then list the Pods labelled <code>app=web</code>.</p>',
        hint: 'Use the same <code>kubectl set image</code> command as before, then <code>kubectl get pods -l app=web</code>.',
        learn: '<p>A third ReplicaSet started one Pod, which cannot download the image and shows <code>0/1 ImagePullBackOff</code>. Because it never became Ready, no old Pod was removed: three <code>1.30</code> Pods are still <code>1/1 Running</code>. <code>rollout status</code> gave up with <code>error: timed out waiting for the condition</code>.</p>',
        solution: [
          'kubectl set image deployment/web web=nginx:1.999',
          'kubectl rollout status deployment/web --timeout=20s',
          'kubectl get pods -l app=web',
        ],
        check: function (env) {
          return podsWithImage(env, 'nginx:1.999').some(failingToPull) &&
            podsWithImage(env, 'nginx:1.30').length >= 3 && availableReplicas(env) >= 3 &&
            env.ran(new RegExp(K + '(get\\s+(pods?|po|deploy|deployments?|all)\\b|rollout\\s+status\\b|describe\\s+(pods?|po|deploy|deployments?)\\b)'));
        },
      },
      {
        id: 'rollback',
        title: 'Roll back and confirm',
        body: '<p>Undo the broken rollout, wait for it to finish, then print the image the <code>web</code> Deployment now runs.</p>',
        hint: 'Run <code>kubectl rollout undo deployment/web</code>, then print the image with <code>kubectl get deployment web -o jsonpath=\'{.spec.template.spec.containers[0].image}\'</code>.',
        learn: '<p>kubectl printed <code>deployment.apps/web rolled back</code>. The broken ReplicaSet scaled to 0 and its stuck Pod was removed, while the <code>1.30</code> Pods kept serving throughout. The <code>1.30</code> template is now the newest revision, so <code>rollout history</code> shows it under a new number.</p>',
        solution: [
          'kubectl rollout undo deployment/web',
          'kubectl rollout status deployment/web',
          "kubectl get deployment web -o jsonpath='{.spec.template.spec.containers[0].image}'",
        ],
        check: function (env) {
          return imageOf(env) === 'nginx:1.30' && env.ready('deployment', 'web') &&
            podsWithImage(env, 'nginx:1.999').length === 0 &&
            env.ran(new RegExp(K + 'rollout\\s+undo\\b')) &&
            env.ran(new RegExp(K + '(get\\s+(deploy|deployments?|rs|replicasets?)(\\.apps)?\\b.*-o\\s*=?\\s*[\'"]?(jsonpath|wide|yaml|json|custom-columns)|describe\\s+(deploy|deployments?)(\\.apps)?\\b|rollout\\s+history\\b.*--revision)'));
        },
      },
    ],
    done: '<p>Done. You upgraded without downtime, watched a broken release stall while the old Pods kept serving, and rolled it back.</p>',
  });
})();