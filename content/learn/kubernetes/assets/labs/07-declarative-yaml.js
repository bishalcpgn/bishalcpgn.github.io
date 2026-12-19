/* Lab for lesson 07, "Declarative YAML": generate, read, apply, diff, re-apply and delete a manifest. */
(function () {
  'use strict';

  // A kubectl (or k) command line that contains every pattern, in any order.
  function kubectl() {
    var parts = Array.prototype.slice.call(arguments);
    return new RegExp('^(?:kubectl|k)\\s' + parts.map(function (p) { return '(?=.*' + p.source + ')'; }).join(''));
  }

  function replicas(env) {
    var d = env.get('deployment', 'web');
    return d ? d.spec.replicas : null;
  }

  KubeSim.defineLab({
    id: 'declarative-yaml',
    title: 'One file, many applies',
    intro: 'A ready Minikube cluster and an empty home folder: manage one app entirely through the file web.yaml.',
    tasks: [
      {
        id: 'generate',
        title: 'Generate a manifest',
        body: '<p>Write a Deployment manifest to <code>web.yaml</code> with the name <code>web</code>, the image <code>nginx:1.30</code> and <strong>2</strong> replicas, without creating anything in the cluster.</p>',
        hint: 'Add <code>--dry-run=client -o yaml</code> to <code>kubectl create deployment</code> and save the output with <code>&gt; web.yaml</code>.',
        learn: '<p>With <code>--dry-run=client</code>, kubectl builds the Deployment on your computer and never sends it to the cluster. <code>-o yaml</code> prints it as YAML, and <code>&gt;</code> writes that text into <code>web.yaml</code> instead of the screen. The cluster has no <code>web</code> Deployment yet.</p>',
        solution: ['kubectl create deployment web --image=nginx:1.30 --replicas=2 --dry-run=client -o yaml > web.yaml'],
        check: function (env) {
          var f = env.file('web.yaml');
          return !!f && /kind:\s*Deployment\b/.test(f) && /replicas:\s*2\b/.test(f) && /image:\s*nginx:1\.30\b/.test(f);
        },
      },
      {
        id: 'read',
        title: 'Read it and look up a field',
        body: '<p>Print <code>web.yaml</code>, then look up the field <code>deployment.spec.replicas</code> with <code>kubectl explain</code>.</p>',
        hint: '<code>cat web.yaml</code> prints the file; the explain path starts with the kind and follows the YAML.',
        learn: '<p>The file starts with <code>apiVersion: apps/v1</code>, <code>kind: Deployment</code>, <code>metadata</code> and <code>spec</code>, plus empty placeholders such as <code>status: {}</code>. <code>kubectl explain</code> reads the field description from the cluster: <code>replicas</code> is an integer, the number of desired Pods, and defaults to 1.</p>',
        solution: ['cat web.yaml', 'kubectl explain deployment.spec.replicas'],
        check: function (env) {
          return env.ran(/^(cat|less|more|head|nano|vi|vim)\b.*web\.yaml/) && env.ran(kubectl(/\bexplain\b/, /replicas\b/));
        },
      },
      {
        id: 'apply',
        title: 'Apply it',
        body: '<p>Create the Deployment from <code>web.yaml</code> with <code>kubectl apply</code>, then check that READY shows <code>2/2</code>.</p>',
        hint: 'Pass the file with <code>-f</code>, then run <code>kubectl get deployment web</code>.',
        learn: '<p>No <code>web</code> Deployment existed, so apply created it and printed <code>deployment.apps/web created</code>. It also stored a copy of the file on the object, which later applies compare against. The Deployment then created two Pods, and READY moved to <code>2/2</code>.</p>',
        solution: ['kubectl apply -f web.yaml', 'kubectl get deployment web'],
        check: function (env) {
          return replicas(env) === 2 && env.ready('deployment', 'web') && env.ranOk(kubectl(/\bapply\b/, /web\.yaml\b/));
        },
      },
      {
        id: 'diff',
        title: 'Change the file and preview it',
        body: '<p>Change <code>web.yaml</code> to <strong>4</strong> replicas, then preview the change with <code>kubectl diff</code>.</p>',
        hint: 'Edit with <code>nano web.yaml</code> or <code>sed -i \'s/replicas: 2/replicas: 4/\' web.yaml</code>, then run <code>kubectl diff -f web.yaml</code>.',
        learn: '<p>The diff shows <code>-  replicas: 2</code> and <code>+  replicas: 4</code>, along with the stored copy of the file and the <code>generation</code> counter that would change too. Nothing was changed in the cluster. kubectl diff exits with code 1 whenever it finds a difference.</p>',
        solution: ["sed -i 's/replicas: 2/replicas: 4/' web.yaml", 'kubectl diff -f web.yaml'],
        check: function (env) {
          var f = env.file('web.yaml');
          return !!f && /replicas:\s*4\b/.test(f) && env.ran(kubectl(/\bdiff\b/, /web\.yaml\b/));
        },
      },
      {
        id: 'reapply',
        title: 'Apply the change, then apply again',
        body: '<p>Apply <code>web.yaml</code> twice in a row, so the first apply scales <code>web</code> to 4 replicas and the second finds nothing to change.</p>',
        hint: 'Run <code>kubectl apply -f web.yaml</code> two times and compare the last word of each output.',
        learn: '<p>The first apply found a difference, updated the Deployment and printed <code>configured</code>; two more Pods started. The second found the cluster already matching the file and printed <code>unchanged</code>. That repeatable result is what idempotent means.</p>',
        solution: ['kubectl apply -f web.yaml', 'kubectl apply -f web.yaml'],
        check: function (env) {
          return replicas(env) === 4 && env.ready('deployment', 'web') && env.output(/deployment\.apps\/web unchanged/);
        },
      },
      {
        id: 'delete',
        title: 'Delete what the file declares',
        body: '<p>Delete the <code>web</code> Deployment by passing <code>web.yaml</code> to <code>kubectl delete</code>.</p>',
        hint: '<code>kubectl delete</code> accepts <code>-f</code>, the same as <code>apply</code>.',
        learn: '<p>kubectl read the kind and name from the file and deleted that object, printing <code>deployment.apps "web" deleted</code>. Its four Pods were removed with it. The file stays in the home folder, ready to recreate the app with one apply.</p>',
        solution: ['kubectl delete -f web.yaml'],
        check: function (env) {
          return env.get('deployment', 'web') === null && env.ran(kubectl(/\bdelete\b/, /(-f|--filename)[=\s]*\S*web\.yaml\b/));
        },
      },
    ],
    done: '<p>Done. You created, changed and deleted an app through one file, the record that GitOps keeps in Git.</p>',
  });
})();
