/* Lab 27: Signing images and SBOMs. See docs/authoring.md §4. */
(function () {
  'use strict';

  var IMAGE = 'ghcr.io/student/demo-app:v1.0';
  var IDENTITY = '--certificate-identity=student@example.com --certificate-oidc-issuer=https://github.com/login/oauth';

  // An ImageValidatingPolicy (policies.kyverno.io/v1): pins the signer's identity (subject and issuer) and, by default,
  // rewrites the tag of an admitted image to the digest it verified (validationConfigurations.mutateDigest).
  var REQUIRE_SIGNED = [
    'apiVersion: policies.kyverno.io/v1',
    'kind: ImageValidatingPolicy',
    'metadata:',
    '  name: require-signed-images',
    'spec:',
    '  validationActions: [Deny]',
    '  evaluation:',
    '    background:',
    '      enabled: false',
    '  matchConstraints:',
    '    resourceRules:',
    "    - apiGroups: ['']",
    "      apiVersions: ['v1']",
    "      operations: ['CREATE', 'UPDATE']",
    "      resources: ['pods']",
    '  matchImageReferences:',
    "  - glob: 'ghcr.io/student/*'",
    '  attestors:',
    '  - name: cosign',
    '    cosign:',
    '      keyless:',
    '        identities:',
    "        - subject: 'student@example.com'",
    "          issuer: 'https://github.com/login/oauth'",
    '      ctlog:',
    "        url: 'https://rekor.sigstore.dev'",
    '  validations:',
    '  - expression: >-',
    '      images.containers.map(image, verifyImageSignatures(image, [attestors.cosign])).all(e, e > 0)',
    "    message: 'Failed image signature verification'",
    '',
  ].join('\n');

  var RIGHT_VERIFY = /\bcosign\s+verify\s(?=.*--certificate-identity[= ]["']?student@example\.com\b)(?=.*--certificate-oidc-issuer[= ]["']?https:\/\/github\.com\/login\/oauth\b)(?=.*\bdemo-app\b)/;
  var WRONG_VERIFY = /\bcosign\s+verify\s(?=.*--certificate-identity[= ]["']?(?!student@example\.com\b)[^\s"']+)(?=.*\bdemo-app\b)/;

  KubeSim.defineLab({
    id: 'supply-chain',
    title: 'Sign, attest and verify an image',
    intro: "You are logged in to ghcr.io as student, Cosign signs in to Sigstore as student@example.com through GitHub, and Kyverno is already installed.",
    files: {
      'Dockerfile': 'FROM nginx:1.30-alpine\nCOPY index.html /usr/share/nginx/html/index.html\n',
      'index.html': '<h1>demo-app v1.0</h1>\n',
      'require-signed.yaml': REQUIRE_SIGNED,
    },
    setup: function (env) {
      env.sh('echo lab-token | docker login ghcr.io -u student --password-stdin');
      env.sh('docker pull nginx:1.25');
      env.sh('docker tag nginx:1.25 ghcr.io/student/legacy-app:v0.9');
      env.sh('docker push ghcr.io/student/legacy-app:v0.9');
      env.sh('helm repo add kyverno https://kyverno.github.io/kyverno/');
      env.sh('helm install kyverno kyverno/kyverno -n kyverno --create-namespace --version 3.10.0');
    },
    tasks: [
      {
        id: 'build-push',
        title: "Build and push the image",
        body: "<p>Build the provided <code>Dockerfile</code> as <code>ghcr.io/student/demo-app:v1.0</code> and push it.</p>",
        hint: "<code>docker build -t &lt;name:tag&gt; .</code> builds from the current folder; <code>docker push</code> takes the same name.",
        learn: "<p>Docker uploads each layer, then prints <code>v1.0: digest: sha256:…</code>. That digest is calculated from the image's contents. The tag <code>v1.0</code> is only a label pointing at it.</p>",
        solution: ['cat Dockerfile', 'docker build -t ' + IMAGE + ' .', 'docker push ' + IMAGE],
        check: function (env) { return env.ranOk(/\bdocker\s+push\s+ghcr\.io\/student\/demo-app:v1\.0\b/); },
      },
      {
        id: 'sign',
        title: "Sign it without a key",
        body: "<p>Sign <code>ghcr.io/student/demo-app:v1.0</code> keylessly with <code>cosign sign --yes</code>.</p>",
        hint: "<code>cosign sign</code> without a <code>--key</code> flag signs with your login identity.",
        learn: "<p>Cosign warns that it got a tag, and signs the digest behind it. It creates throwaway keys, gets a short-lived certificate for <code>student@example.com</code> and prints <code>tlog entry created</code> when Rekor records the signature. Finally it pushes the signature to the registry.</p>",
        solution: ['cosign sign --yes ' + IMAGE],
        check: function (env) { return env.ranOk(/\bcosign\s+sign\s(?!.*--key\b).*\bghcr\.io\/student\/demo-app\b/); },
      },
      {
        id: 'verify',
        title: "Verify who signed it",
        body: "<p>Verify the image with <code>--certificate-oidc-issuer=https://github.com/login/oauth</code>, first with <code>--certificate-identity=attacker@example.com</code>, then with <code>student@example.com</code>.</p>",
        hint: "<code>cosign verify &lt;image&gt;</code> needs both <code>--certificate-identity</code> and <code>--certificate-oidc-issuer</code>.",
        learn: "<p>The first check fails with <code>no matching signatures</code> and reports <code>got subjects [student@example.com]</code>: a signature exists, but not from the expected identity. The second check lists the checks performed and prints JSON with the signed digest.</p>",
        solution: [
          'cosign verify --certificate-identity=attacker@example.com --certificate-oidc-issuer=https://github.com/login/oauth ' + IMAGE,
          'cosign verify ' + IDENTITY + ' ' + IMAGE,
        ],
        check: function (env) { return env.ran(WRONG_VERIFY) && env.ranOk(RIGHT_VERIFY); },
      },
      {
        id: 'sbom',
        title: "Generate a CycloneDX SBOM",
        body: "<p>Write a CycloneDX SBOM of <code>ghcr.io/student/demo-app:v1.0</code> to <code>sbom.json</code> with Trivy, then list its packages with <code>jq -r '.components[].name' sbom.json</code>.</p>",
        hint: "<code>trivy image</code> takes <code>--format cyclonedx</code> and <code>-o &lt;file&gt;</code>.",
        learn: "<p>Trivy reads the image layers, detects the Alpine operating system and records every installed package. The <code>jq</code> list shows names such as <code>alpine-baselayout</code>, <code>busybox</code>, <code>musl</code> and <code>nginx</code>.</p>",
        solution: ['trivy image --format cyclonedx -o sbom.json ' + IMAGE, "jq -r '.components[].name' sbom.json"],
        check: function (env) {
          var sbom = env.file('sbom.json');
          return !!sbom && /"bomFormat"\s*:\s*"CycloneDX"/.test(sbom);
        },
      },
      {
        id: 'attest',
        title: "Attach the SBOM",
        body: "<p>Attach <code>sbom.json</code> to the image as a signed attestation of type <code>cyclonedx</code>, then verify that attestation with the same identity and issuer.</p>",
        hint: "<code>cosign attest</code> takes <code>--yes</code>, <code>--predicate &lt;file&gt;</code> and <code>--type</code>; <code>cosign verify-attestation</code> takes <code>--type</code> plus the two certificate flags.",
        learn: "<p>Cosign wraps the SBOM in a signed in-toto statement, logs it in Rekor and stores it beside the image. The verification prints <code>Certificate subject: student@example.com</code> and the statement as encoded JSON.</p>",
        solution: [
          'cosign attest --yes --predicate sbom.json --type cyclonedx ' + IMAGE,
          'cosign verify-attestation --type cyclonedx ' + IDENTITY + ' ' + IMAGE,
        ],
        check: function (env) {
          return env.ranOk(/\bcosign\s+attest\s(?=.*--predicate)(?=.*\bdemo-app\b)/) &&
            env.ranOk(/\bcosign\s+verify-attestation\s(?=.*--certificate-identity[= ]["']?student@example\.com\b)(?=.*\bdemo-app\b)/);
        },
      },
      {
        id: 'admission',
        title: "Run only signed images",
        body: "<p>Apply <code>require-signed.yaml</code>, then run a Pod named <code>legacy</code> from <code>ghcr.io/student/legacy-app:v0.9</code> and a Pod named <code>demo</code> from <code>ghcr.io/student/demo-app:v1.0</code>.</p>",
        hint: "Read the policy's <code>attestors</code> and <code>verifyImageSignatures</code> expression first, then use <code>kubectl run &lt;name&gt; --image=&lt;image&gt;</code> twice.",
        learn: "<p>The ImageValidatingPolicy checks every <code>ghcr.io/student/*</code> image for a signature from <code>student@example.com</code>. <code>legacy</code> has none and is denied with <code>Failed image signature verification</code>. <code>demo</code> is admitted, and <code>kubectl get pod demo -o yaml</code> shows its image pinned to <code>@sha256:…</code>.</p>",
        solution: [
          'cat require-signed.yaml',
          'kubectl apply -f require-signed.yaml',
          'kubectl run legacy --image=ghcr.io/student/legacy-app:v0.9',
          'kubectl run demo --image=' + IMAGE,
        ],
        check: function (env) {
          var demo = env.get('pod', 'demo');
          var pinned = !!demo && /@sha256:[a-f0-9]{64}$/.test(demo.spec.containers[0].image);
          return !!env.get('imagevalidatingpolicy', 'require-signed-images') && env.podReady('demo') && pinned &&
            !env.get('pod', 'legacy') && env.ran(/\bkubectl\s+run\s+legacy\b/);
        },
      },
    ],
    done: "<p>You built, signed and verified an image, attached a signed SBOM and made the cluster refuse unsigned images.</p>",
  });
})();
