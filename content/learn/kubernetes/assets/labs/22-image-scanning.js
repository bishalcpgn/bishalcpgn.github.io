/* Lab 22: Shift-left scanning with Trivy. See docs/authoring.md §4. */
(function () {
  'use strict';

  var INSECURE_POD = [
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: web',
    'spec:',
    '  hostNetwork: true',
    '  containers:',
    '  - name: web',
    '    image: nginx:latest',
    '    securityContext:',
    '      privileged: true',
    '',
  ].join('\n');

  var FIXED_POD = [
    "cat <<'EOF' > web-pod.yaml",
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: web',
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
    '    resources:',
    '      limits:',
    '        cpu: 250m',
    '        memory: 128Mi',
    '    volumeMounts:',
    '    - name: tmp',
    '      mountPath: /tmp',
    '  volumes:',
    '  - name: tmp',
    '    emptyDir: {}',
    'EOF',
  ].join('\n');

  var APP_PY = [
    'from flask import Flask',
    '',
    'from settings import AWS_REGION, S3_BUCKET',
    '',
    'app = Flask(__name__)',
    '',
    '',
    '@app.route("/healthz")',
    'def healthz():',
    '    return {"status": "ok", "bucket": S3_BUCKET, "region": AWS_REGION}',
    '',
  ].join('\n');

  var SETTINGS_PY = [
    '# Settings for the orders service',
    'DEBUG = False',
    'S3_BUCKET = "shop-orders"',
    'AWS_REGION = "eu-west-1"',
    '# TODO: move these to the secret store before release',
    'AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE"',
    'AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"',
    '',
  ].join('\n');

  // Every field the task asks for, and none of the dangerous ones.
  function hardened(text) {
    if (!text) return false;
    return /runAsNonRoot:\s*true/.test(text) &&
      /allowPrivilegeEscalation:\s*false/.test(text) &&
      /readOnlyRootFilesystem:\s*true/.test(text) &&
      /drop:\s*(\[\s*["']?ALL["']?\s*\]|\n\s*-\s*["']?ALL["']?)/.test(text) &&
      /type:\s*["']?RuntimeDefault/.test(text) &&
      !/(^|\s)privileged:\s*true/.test(text) &&
      !/host(Network|PID|IPC):\s*true/.test(text);
  }

  // True when the commands matching each regex ran in this order (one line may hold several).
  function ranInOrder(env, regexes) {
    var log = (env.world && env.world.commandLog) || [];
    var at = 0;
    for (var i = 0; i < regexes.length; i++) {
      var found = -1;
      for (var j = at; j < log.length; j++) {
        if (regexes[i].test(log[j].text) || regexes[i].test(log[j].argvText)) { found = j; break; }
      }
      if (found < 0) return false;
      at = found + 1;
    }
    return true;
  }

  var IMAGE_GATE = /\btrivy\s+(image|i)\b(?=.*--exit-code[= ]1\b)(?=.*\bnginx:1\.21\b)/;

  KubeSim.defineLab({
    id: 'image-scanning',
    title: 'Scan before you ship',
    intro: "Trivy is installed, and the home folder holds a teammate's web-pod.yaml and the shop-api source folder.",
    files: {
      'web-pod.yaml': INSECURE_POD,
      'shop-api/app.py': APP_PY,
      'shop-api/settings.py': SETTINGS_PY,
      'shop-api/requirements.txt': 'flask==3.1.1\nboto3==1.38.0\n',
    },
    tasks: [
      {
        id: 'scan-image',
        title: "Scan an old image",
        body: "<p>Scan <code>nginx:1.21</code> with <code>trivy image</code> and find the <code>Total:</code> line.</p>",
        hint: "The output is long, so pipe it through <code>head -n 30</code>, or through <code>grep Total</code>.",
        learn: "<p>Trivy first downloads its vulnerability database, then detects Debian 11.3 and warns that this version no longer gets security updates. The summary reads <code>Total: 42 (UNKNOWN: 0, LOW: 10, MEDIUM: 18, HIGH: 11, CRITICAL: 3)</code>. Every one of those is a known flaw in a package inside the image.</p>",
        solution: ['trivy image nginx:1.21 | head -n 30'],
        check: function (env) { return env.ran(/\btrivy\s+(image|i)\b.*\bnginx:1\.21\b/); },
      },
      {
        id: 'filter',
        title: "Show only HIGH and CRITICAL",
        body: "<p>Scan <code>nginx:1.21</code> again, listing only HIGH and CRITICAL findings, and look at the <em>Fixed Version</em> column.</p>",
        hint: "The <code>--severity</code> flag takes a comma-separated list.",
        learn: "<p>The count drops to 14, the findings that matter most. Where Fixed Version holds a value, a newer package already closes the flaw, so rebuilding on a current base image would remove it.</p>",
        solution: ['trivy image --severity HIGH,CRITICAL nginx:1.21'],
        check: function (env) {
          return env.ran(/\btrivy\s+(image|i)\b(?=.*(--severity|-s)[= ](HIGH,CRITICAL|CRITICAL,HIGH)\b)(?=.*\bnginx:1\.21\b)/);
        },
      },
      {
        id: 'compare',
        title: "Compare a current, smaller image",
        body: "<p>Run the same filtered scan against <code>nginx:1.30-alpine</code>.</p>",
        hint: "Same command, different image.",
        learn: "<p>Trivy detects Alpine 3.24 with 62 packages, against 102 in the Debian image, and reports <code>0</code> HIGH or CRITICAL vulnerabilities. Part of the gap comes from the newer release and part from the smaller base.</p>",
        solution: ['trivy image --severity HIGH,CRITICAL nginx:1.30-alpine'],
        check: function (env) { return env.ran(/\btrivy\s+(image|i)\b.*\bnginx:1\.30-alpine\b/); },
      },
      {
        id: 'config-scan',
        title: "Scan a manifest",
        body: "<p>Read <code>web-pod.yaml</code>, then scan it with <code>trivy config</code>.</p>",
        hint: "<code>trivy config</code> takes a file or a folder; <code>--severity HIGH,CRITICAL</code> keeps only the most serious findings.",
        learn: "<p>The file asks for <code>hostNetwork: true</code> and <code>privileged: true</code>. Among the findings are four HIGH ones: <code>KSV-0009</code> (host network), <code>KSV-0014</code> (writable root filesystem), <code>KSV-0017</code> (privileged) and <code>KSV-0118</code> (default security context, which allows root). Each message names the exact field to change.</p>",
        solution: ['cat web-pod.yaml', 'trivy config web-pod.yaml'],
        check: function (env) { return env.ran(/\btrivy\s+(config|conf)\b/); },
      },
      {
        id: 'fix-manifest',
        title: "Fix the manifest",
        body: "<p>Rewrite <code>web-pod.yaml</code> with image <code>nginx/nginx-unprivileged:1.30-alpine</code>, <code>runAsNonRoot: true</code>, a <code>RuntimeDefault</code> seccomp profile, <code>allowPrivilegeEscalation: false</code>, all capabilities dropped, <code>readOnlyRootFilesystem: true</code> and an <code>emptyDir</code> at <code>/tmp</code>, then run <code>trivy config --severity HIGH,CRITICAL --exit-code 1 web-pod.yaml</code> until it exits with 0.</p>",
        hint: "<code>runAsNonRoot</code> and <code>seccompProfile</code> go in the Pod-level <code>securityContext</code>, the rest in the container's, and <code>echo $?</code> shows the exit code.",
        learn: "<p>With the dangerous fields removed and the safe ones set, the scan finds no HIGH or CRITICAL problems and exits with 0. The <code>emptyDir</code> gives nginx one writable folder, because the rest of its filesystem is now read-only. Lesson 23 explains each of these settings.</p>",
        solution: [FIXED_POD, 'trivy config --severity HIGH,CRITICAL --exit-code 1 web-pod.yaml'],
        check: function (env) {
          return hardened(env.file('web-pod.yaml')) && env.ranOk(/\btrivy\s+(config|conf)\b(?=.*--exit-code[= ]1\b)/);
        },
      },
      {
        id: 'secrets',
        title: "Find a leaked cloud key",
        body: "<p>Scan the <code>shop-api</code> folder with <code>trivy fs</code> and find the file that holds an AWS access key.</p>",
        hint: "Point <code>trivy fs</code> at the folder; <code>--scanners secret</code> skips the library check.",
        learn: "<p>Trivy reports <code>settings.py</code> with a CRITICAL <code>AWS Access Key ID</code> finding and the line number. It hides the value itself behind asterisks. The comment above the key says it was meant to move to a secret store before release.</p>",
        solution: ['trivy fs --scanners secret shop-api'],
        check: function (env) { return env.ran(/\btrivy\s+(fs|filesystem)\b/); },
      },
      {
        id: 'gate',
        title: "Fail a build on purpose",
        body: "<p>Run <code>trivy image --severity HIGH,CRITICAL --exit-code 1 nginx:1.21</code>, then print its exit code with <code>echo $?</code>.</p>",
        hint: "<code>$?</code> holds the exit code of the previous command, so run <code>echo $?</code> straight after the scan.",
        learn: "<p>The scan finds HIGH and CRITICAL vulnerabilities, so Trivy exits with <code>1</code> and <code>echo $?</code> prints <code>1</code>. A build pipeline treats any non-zero exit code as a failed step and stops, so this image would never be published.</p>",
        solution: ['trivy image --severity HIGH,CRITICAL --exit-code 1 nginx:1.21', 'echo $?'],
        check: function (env) { return ranInOrder(env, [IMAGE_GATE, /\becho\b.*\$\?/]); },
      },
    ],
    done: "<p>Done. You scanned two images, fixed a risky manifest, caught a leaked key and built a gate that fails a build.</p>",
  });
})();
