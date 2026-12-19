/* Lab for lesson 11: persistent storage. See docs/authoring.md §4. */
(function () {
  'use strict';

  var K = '^(kubectl|k)\\s+';

  var PVC_YAML = [
    'apiVersion: v1',
    'kind: PersistentVolumeClaim',
    'metadata:',
    '  name: data',
    'spec:',
    '  accessModes:',
    '  - ReadWriteOnce          # read-write from one node at a time',
    '  resources:',
    '    requests:',
    '      storage: 1Gi',
    '  # no storageClassName: use the default class',
    '',
  ].join('\n');

  var APP_YAML = [
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: app',
    'spec:',
    '  containers:',
    '  - name: app',
    '    image: nginx:1.30-alpine',
    '    volumeMounts:',
    '    - name: data',
    '      mountPath: /data       # files written here land on the volume',
    '  volumes:',
    '  - name: data',
    '    persistentVolumeClaim:',
    '      claimName: data',
    '',
  ].join('\n');

  var SCRATCH_YAML = [
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: scratch',
    'spec:',
    '  containers:',
    '  - name: scratch',
    '    image: nginx:1.30-alpine',
    '    volumeMounts:',
    '    - name: cache',
    '      mountPath: /cache',
    '  volumes:',
    '  - name: cache',
    '    emptyDir: {}             # lives exactly as long as the Pod',
    '',
  ].join('\n');

  // Did a command matching thenFn(input, entry) run after a successful command matching `first`?
  // Uses the ordered command history (docs/engine.md §5.3); also handles "a && b" on one line.
  function ranAfter(env, first, thenFn) {
    var history = (env.world && env.world.history) || [];
    var seen = false;
    for (var i = 0; i < history.length; i++) {
      var entry = history[i];
      var input = String(entry.input || '').trim();
      if (!seen) {
        var m = first.exec(input);
        if (m && entry.code === 0) {
          seen = true;
          var rest = input.slice(m.index + m[0].length);
          if (thenFn(rest, entry)) return true;
        }
        continue;
      }
      if (thenFn(input, entry)) return true;
    }
    return false;
  }

  function deletedPod(name, file) {
    return new RegExp('(^|[;&|]\\s*)(kubectl|k)\\s+delete\\s+((pods?|po)(\\s+|/)' + name + '\\b|-f\\s+\\S*' + file + '\\b)');
  }

  function freshPodReady(env, name) {
    var pod = env.get('pod', name);
    return !!pod && !(pod.metadata && pod.metadata.deletionTimestamp) && env.podReady(name);
  }

  function fileIn(env, pod, path) {
    return env.containerFile(pod, path) || '';
  }

  KubeSim.defineLab({
    id: 'storage',
    title: 'Keep the orders on disk',
    intro: "Keep the shop's orders on a claimed volume, prove they survive a new Pod, then compare with an emptyDir.",
    files: {
      'data-pvc.yaml': PVC_YAML,
      'app.yaml': APP_YAML,
      'scratch.yaml': SCRATCH_YAML,
    },
    tasks: [
      {
        id: 'storageclass',
        title: "Find the default StorageClass",
        body: "<p>List the StorageClasses and find the one marked <code>(default)</code>.</p>",
        hint: "The resource is <code>storageclass</code>, short name <code>sc</code>.",
        learn: "<p>Minikube has one class, <code>standard (default)</code>. Its provisioner, <code>k8s.io/minikube-hostpath</code>, creates volumes as directories on the node. <code>RECLAIMPOLICY Delete</code> means a volume is erased when its claim is deleted.</p>",
        solution: [
          'kubectl get storageclass',
        ],
        check: function (env) {
          return env.ran(new RegExp(K + '(get|describe)\\s+(sc|storageclass(es)?)(\\.storage\\.k8s\\.io)?\\b'));
        },
      },
      {
        id: 'claim',
        title: "Claim 1Gi of storage",
        body: "<p>Apply <code>data-pvc.yaml</code>, wait until the claim <code>data</code> is <code>Bound</code>, then list the PersistentVolumes.</p>",
        hint: "Check the claim with <code>kubectl get pvc data</code> and the volumes with <code>kubectl get pv</code>.",
        learn: "<p>Right after <code>apply</code> the claim is <code>Pending</code>. A few seconds later the provisioner has created a 1Gi volume whose name starts with <code>pvc-</code>, and the claim turns <code>Bound</code>. In <code>kubectl get pv</code>, the <code>CLAIM</code> column shows <code>default/data</code>.</p>",
        solution: [
          'cat data-pvc.yaml',
          'kubectl apply -f data-pvc.yaml',
          'kubectl get pvc data',
          'kubectl get pv',
        ],
        check: function (env) {
          var pvc = env.get('pvc', 'data');
          return !!pvc && !!pvc.status && pvc.status.phase === 'Bound' &&
            env.ran(new RegExp(K + 'get\\s+(pv|persistentvolumes?)\\b'));
        },
      },
      {
        id: 'write',
        title: "Mount the claim and write an order",
        body: "<p>Apply <code>app.yaml</code>, wait until Pod <code>app</code> is Ready, then write <code>order 1001: 2 x coffee</code> into <code>/data/orders.txt</code> inside it.</p>",
        hint: "Write the file with <code>kubectl exec app -- sh -c 'echo \"...\" &gt; /data/orders.txt'</code>.",
        learn: "<p>Before starting the container, the kubelet mounts the claim's volume at <code>/data</code>. The <code>echo</code> runs inside the container, so the line lands on the volume and not in the container's own layer.</p>",
        solution: [
          'kubectl apply -f app.yaml',
          'kubectl wait --for=condition=Ready pod/app --timeout=60s',
          "kubectl exec app -- sh -c 'echo \"order 1001: 2 x coffee\" > /data/orders.txt'",
        ],
        check: function (env) {
          return env.podReady('app') && /1001/.test(fileIn(env, 'app', '/data/orders.txt'));
        },
      },
      {
        id: 'survive',
        title: "Replace the Pod and read the order",
        body: "<p>Delete Pod <code>app</code>, check that claim <code>data</code> is still <code>Bound</code>, create the Pod again from <code>app.yaml</code> and print <code>/data/orders.txt</code>.</p>",
        hint: "After the new Pod is Ready, run <code>kubectl exec app -- cat /data/orders.txt</code>.",
        learn: "<p>Deleting the Pod leaves the claim and its volume untouched. The new Pod mounts the same volume, so <code>cat</code> prints <code>order 1001: 2 x coffee</code>.</p>",
        solution: [
          'kubectl delete pod app',
          'kubectl get pvc data',
          'kubectl apply -f app.yaml',
          'kubectl wait --for=condition=Ready pod/app --timeout=60s',
          'kubectl exec app -- cat /data/orders.txt',
        ],
        check: function (env) {
          var readBack = ranAfter(env, deletedPod('app', 'app\\.yaml'), function (input, entry) {
            return entry.code === 0 && /1001/.test(entry.output || '') &&
              (/\bexec\b.*\bapp\b.*\bcat\s+\/data\/orders\.txt/.test(input) || /^cat\s+\/data\/orders\.txt/.test(input));
          });
          return readBack && freshPodReady(env, 'app') && /1001/.test(fileIn(env, 'app', '/data/orders.txt'));
        },
      },
      {
        id: 'emptydir',
        title: "Write to an emptyDir volume",
        body: "<p>Apply <code>scratch.yaml</code>, wait until Pod <code>scratch</code> is Ready, then write the same line into <code>/cache/orders.txt</code>.</p>",
        hint: "Repeat the previous steps with <code>scratch</code> and <code>/cache</code> instead of <code>app</code> and <code>/data</code>.",
        learn: "<p>The kubelet created an empty directory for this Pod on the node and mounted it at <code>/cache</code>. The file is there for as long as the Pod exists.</p>",
        solution: [
          'kubectl apply -f scratch.yaml',
          'kubectl wait --for=condition=Ready pod/scratch --timeout=60s',
          "kubectl exec scratch -- sh -c 'echo \"order 1001: 2 x coffee\" > /cache/orders.txt'",
        ],
        check: function (env) {
          return env.podReady('scratch') && /1001/.test(fileIn(env, 'scratch', '/cache/orders.txt'));
        },
      },
      {
        id: 'gone',
        title: "Recreate it and look again",
        body: "<p>Delete Pod <code>scratch</code>, create it again from <code>scratch.yaml</code>, and list <code>/cache</code> in the new Pod.</p>",
        hint: "Once the new Pod is Ready, run <code>kubectl exec scratch -- ls /cache</code>.",
        learn: "<p>Deleting the Pod also deleted its emptyDir. The new Pod got a fresh, empty directory, so <code>ls /cache</code> prints nothing.</p>",
        solution: [
          'kubectl delete pod scratch',
          'kubectl apply -f scratch.yaml',
          'kubectl wait --for=condition=Ready pod/scratch --timeout=60s',
          'kubectl exec scratch -- ls /cache',
        ],
        check: function (env) {
          var looked = ranAfter(env, deletedPod('scratch', 'scratch\\.yaml'), function (input, entry) {
            var listed = /\bexec\b.*\bscratch\b.*\bls\b.*\/cache/.test(input) || /^ls\b.*\/cache/.test(input);
            var catted = /\bexec\b.*\bscratch\b.*\bcat\s+\/cache\//.test(input) || /^cat\s+\/cache\//.test(input);
            return (listed && entry.code === 0) || (catted && /No such file/.test(entry.output || ''));
          });
          return looked && freshPodReady(env, 'scratch') && env.containerFile('scratch', '/cache/orders.txt') === null;
        },
      },
    ],
    done: "<p>Done. Data on a claim survived a replaced Pod, while the emptyDir started empty every time.</p>",
  });
})();
