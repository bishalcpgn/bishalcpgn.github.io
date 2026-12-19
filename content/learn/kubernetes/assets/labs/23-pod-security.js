/* Lab 23: Pod Security Standards. See docs/authoring.md §4. */
(function () {
  'use strict';

  var NS = 'secure-apps';

  var HARDENED_POD = [
    "cat <<'EOF' > hardened.yaml",
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: hardened',
    '  namespace: secure-apps',
    'spec:',
    '  securityContext:',
    '    runAsNonRoot: true',
    '    seccompProfile:',
    '      type: RuntimeDefault',
    '  containers:',
    '  - name: web',
    '    image: nginx/nginx-unprivileged:1.30-alpine',
    '    securityContext:',
    '      allowPrivilegeEscalation: false',
    '      readOnlyRootFilesystem: true',
    '      capabilities:',
    '        drop: ["ALL"]',
    '    volumeMounts:',
    '    - name: tmp',
    '      mountPath: /tmp',
    '  volumes:',
    '  - name: tmp',
    '    emptyDir: {}',
    'EOF',
  ].join('\n');

  function psaLabel(env, mode) {
    var ns = env.get('namespace', NS);
    var labels = (ns && ns.metadata && ns.metadata.labels) || {};
    return labels['pod-security.kubernetes.io/' + mode];
  }

  function hardenedPodOk(env) {
    if (!env.podReady('hardened', NS)) return false;
    var pod = env.get('pod', 'hardened', NS);
    var c = (pod.spec.containers || [])[0] || {};
    var volumes = pod.spec.volumes || [];
    var tmpIsEmptyDir = (c.volumeMounts || []).some(function (m) {
      return m.mountPath === '/tmp' && volumes.some(function (v) { return v.name === m.name && !!v.emptyDir; });
    });
    return !!(c.securityContext && c.securityContext.readOnlyRootFilesystem === true) && tmpIsEmptyDir;
  }

  KubeSim.defineLab({
    id: 'pod-security',
    title: 'Lock a namespace to restricted',
    intro: "A Minikube cluster whose namespaces have no Pod Security labels yet.",
    tasks: [
      {
        id: 'warn-mode',
        title: "Label a namespace in warn mode",
        body: "<p>Create the namespace <code>secure-apps</code> and label it <code>pod-security.kubernetes.io/warn=restricted</code>.</p>",
        hint: "Use <code>kubectl create namespace</code>, then <code>kubectl label namespace secure-apps key=value</code>.",
        learn: "<p>kubectl answers <code>namespace/secure-apps labeled</code>. From now on the API server checks every new Pod in this namespace against <code>restricted</code>, but in warn mode it only reports problems and still creates the Pod.</p>",
        solution: [
          'kubectl create namespace secure-apps',
          'kubectl label namespace secure-apps pod-security.kubernetes.io/warn=restricted',
        ],
        check: function (env) { return psaLabel(env, 'warn') === 'restricted'; },
      },
      {
        id: 'warn-pod',
        title: "Run a root Pod and read the warning",
        body: "<p>Run a Pod named <code>test-warn</code> from <code>nginx:1.30</code> in <code>secure-apps</code> and read the <code>Warning:</code> line.</p>",
        hint: "Use <code>kubectl run</code> with <code>-n secure-apps</code>.",
        learn: "<p>The answer starts with <code>Warning: would violate PodSecurity \"restricted:latest\"</code> and names four missing settings: <code>allowPrivilegeEscalation</code>, dropped capabilities, <code>runAsNonRoot</code> and <code>seccompProfile</code>. The next line, <code>pod/test-warn created</code>, shows that warn mode let it through.</p>",
        solution: ['kubectl run test-warn --image=nginx:1.30 -n secure-apps'],
        check: function (env) { return !!env.get('pod', 'test-warn', NS); },
      },
      {
        id: 'enforce',
        title: "Switch to enforce",
        body: "<p>Add the label <code>pod-security.kubernetes.io/enforce=restricted</code> to <code>secure-apps</code>, then try to run another <code>nginx:1.30</code> Pod named <code>bad</code>.</p>",
        hint: "Label the namespace again with the <code>enforce</code> key, then repeat the <code>kubectl run</code> with the new name.",
        learn: "<p>When the label is added, kubectl warns that the existing Pod <code>test-warn</code> violates the new level, yet leaves it running. The new Pod gets <code>Error from server (Forbidden): pods \"bad\" is forbidden</code> and is never saved.</p>",
        solution: [
          'kubectl label namespace secure-apps pod-security.kubernetes.io/enforce=restricted',
          'kubectl run bad --image=nginx:1.30 -n secure-apps',
        ],
        check: function (env) {
          return psaLabel(env, 'enforce') === 'restricted' && !env.get('pod', 'bad', NS) &&
            (env.output(/forbidden: violates PodSecurity/) || env.ran(/\bkubectl\s+run\s+bad\b/));
        },
      },
      {
        id: 'hardened',
        title: "Deploy a Pod that passes",
        body: "<p>Create a Pod named <code>hardened</code> in <code>secure-apps</code> from <code>nginx/nginx-unprivileged:1.30-alpine</code> with <code>runAsNonRoot: true</code>, a <code>RuntimeDefault</code> seccomp profile, <code>allowPrivilegeEscalation: false</code>, all capabilities dropped, <code>readOnlyRootFilesystem: true</code> and an <code>emptyDir</code> at <code>/tmp</code>, and wait until it is Running.</p>",
        hint: "Start from the YAML in the lesson, add the name and namespace, write it with a heredoc and <code>kubectl apply -f</code> it.",
        learn: "<p>kubectl answers <code>pod/hardened created</code> with no warning, because every check of <code>restricted</code> passes. Within seconds <code>kubectl get pods -n secure-apps</code> shows it <code>1/1 Running</code>, next to the older <code>test-warn</code>.</p>",
        solution: [HARDENED_POD, 'kubectl apply -f hardened.yaml'],
        check: hardenedPodOk,
      },
      {
        id: 'non-root',
        title: "Prove it runs as non-root",
        body: "<p>Run <code>id</code> inside <code>hardened</code> and check that the UID is not 0.</p>",
        hint: "<code>kubectl exec hardened -n secure-apps -- COMMAND</code> runs one command in the container.",
        learn: "<p>The answer is <code>uid=101(nginx) gid=101(nginx)</code>. The process runs as an ordinary user, so even an attacker who takes it over has no root rights inside the container.</p>",
        solution: ['kubectl exec hardened -n secure-apps -- id'],
        check: function (env) {
          return env.ran(/\bexec\b(?=.*\bhardened\b)(?=.*\s--\s+(id|whoami)\b)/) || env.output(/\buid=101\b/);
        },
      },
      {
        id: 'read-only',
        title: "Prove the filesystem is read-only",
        body: "<p>Inside <code>hardened</code>, run <code>touch /test-file</code>, then <code>touch /tmp/test-file</code>.</p>",
        hint: "Use <code>kubectl exec … -- touch PATH</code> twice, or open a shell with <code>kubectl exec -it hardened -n secure-apps -- sh</code>.",
        learn: "<p>The first command fails with <code>touch: /test-file: Read-only file system</code>. The second succeeds without output, because <code>/tmp</code> is the mounted <code>emptyDir</code>. Only that one folder is writable, so there is little room to plant tools.</p>",
        solution: [
          'kubectl exec hardened -n secure-apps -- touch /test-file',
          'kubectl exec hardened -n secure-apps -- touch /tmp/test-file',
        ],
        check: function (env) {
          return env.ran(/\btouch\s+\/(?!tmp\/)\S+/) && env.containerFile('hardened', '/tmp/test-file', NS) !== null;
        },
      },
    ],
    done: "<p>Done. You rolled out restricted with warn, then enforce, and proved a hardened Pod runs as non-root on a read-only filesystem.</p>",
  });
})();
