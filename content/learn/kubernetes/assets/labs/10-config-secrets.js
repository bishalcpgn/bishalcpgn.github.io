/* Lab for lesson 10: ConfigMaps and Secrets. See docs/authoring.md §4. */
(function () {
  'use strict';

  var K = '^(kubectl|k)\\s+';
  var PASSWORD = 's3cr3t-Pa55';

  var APP_PROPERTIES = 'feature.checkout=true\nfeature.reviews=false\ncurrency=EUR\n';

  var SHOP_YAML = [
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: shop',
    '  labels:',
    '    app: shop',
    'spec:',
    '  containers:',
    '  - name: shop',
    '    image: nginx:1.30',
    '    envFrom:                  # every key of app-config becomes a variable',
    '    - configMapRef:',
    '        name: app-config',
    '    env:                      # one key of the Secret, as DB_PASSWORD',
    '    - name: DB_PASSWORD',
    '      valueFrom:',
    '        secretKeyRef:',
    '          name: db-secret',
    '          key: DB_PASSWORD',
    '    volumeMounts:             # every key becomes a file',
    '    - name: config',
    '      mountPath: /etc/shop',
    '      readOnly: true',
    '    - name: secrets',
    '      mountPath: /etc/secrets',
    '      readOnly: true',
    '  volumes:',
    '  - name: config',
    '    configMap:',
    '      name: app-files',
    '  - name: secrets',
    '    secret:',
    '      secretName: db-secret',
    '',
  ].join('\n');

  function decode(value) {
    if (typeof value !== 'string') return null;
    try {
      return KubeSim.util && KubeSim.util.b64decode ? KubeSim.util.b64decode(value) : atob(value);
    } catch (e) {
      return null;
    }
  }

  function dataOf(env, kind, name) {
    var obj = env.get(kind, name);
    return obj ? obj.data || {} : null;
  }

  // A command that ran successfully, either through "kubectl exec shop -- ..." or typed in a shell inside the Pod.
  function readInPod(env, path) {
    return env.ranOk(new RegExp(K + 'exec\\b.*\\bshop\\b.*\\bcat\\s+' + path)) ||
      env.ranOk(new RegExp('^cat\\s+' + path));
  }

  KubeSim.defineLab({
    id: 'config-secrets',
    title: 'Configure the shop without rebuilding it',
    intro: 'A ready Minikube cluster with app.properties and shop.yaml in the home folder: configure the shop Pod without changing its image.',
    files: {
      'app.properties': APP_PROPERTIES,
      'shop.yaml': SHOP_YAML,
    },
    tasks: [
      {
        id: 'literals',
        title: 'Create a ConfigMap from literals',
        body: '<p>Create a ConfigMap named <code>app-config</code> with the keys <code>APP_ENV=production</code> and <code>LOG_LEVEL=info</code>.</p>',
        hint: 'Use <code>kubectl create configmap NAME</code> with one <code>--from-literal=KEY=VALUE</code> flag per key.',
        learn: '<p>kubectl sent a new ConfigMap to the API server, which stored both pairs under its <code>data</code> field and printed <code>configmap/app-config created</code>. No Pod uses it yet; it is only stored settings.</p>',
        solution: [
          'kubectl create configmap app-config --from-literal=APP_ENV=production --from-literal=LOG_LEVEL=info',
        ],
        check: function (env) {
          var data = dataOf(env, 'configmap', 'app-config');
          return !!data && data.APP_ENV === 'production' && data.LOG_LEVEL === 'info';
        },
      },
      {
        id: 'from-file',
        title: 'Create a ConfigMap from a file',
        body: '<p>Print <code>app.properties</code>, turn it into a ConfigMap named <code>app-files</code>, then show that ConfigMap with <code>-o yaml</code>.</p>',
        hint: 'Use <code>kubectl create configmap app-files --from-file=app.properties</code>, then <code>kubectl get configmap app-files -o yaml</code>.',
        learn: '<p>The file name became the key and the whole file became its value. In the YAML, <code>data</code> holds <code>app.properties: |</code> followed by the three lines of the file. The <code>|</code> marks a value that spans several lines.</p>',
        solution: [
          'cat app.properties',
          'kubectl create configmap app-files --from-file=app.properties',
          'kubectl get configmap app-files -o yaml',
        ],
        check: function (env) {
          var data = dataOf(env, 'configmap', 'app-files');
          return !!data && /feature\.checkout=true/.test(data['app.properties'] || '');
        },
      },
      {
        id: 'secret',
        title: 'Create a generic Secret',
        body: '<p>Create a Secret named <code>db-secret</code> with the keys <code>DB_USER=shop</code> and <code>DB_PASSWORD=s3cr3t-Pa55</code>.</p>',
        hint: '<code>kubectl create secret generic NAME</code> takes the same <code>--from-literal</code> flags as a ConfigMap.',
        learn: '<p>kubectl base64-encoded both values and created a Secret of type <code>Opaque</code>, printing <code>secret/db-secret created</code>. <code>kubectl describe secret db-secret</code> would show only <code>DB_PASSWORD: 11 bytes</code> and <code>DB_USER: 4 bytes</code>, not the values.</p>',
        solution: [
          'kubectl create secret generic db-secret --from-literal=DB_USER=shop --from-literal=DB_PASSWORD=' + PASSWORD,
        ],
        check: function (env) {
          var data = dataOf(env, 'secret', 'db-secret');
          return !!data && decode(data.DB_USER) === 'shop' && decode(data.DB_PASSWORD) === PASSWORD;
        },
      },
      {
        id: 'decode',
        title: 'Decode the Secret',
        body: '<p>Show <code>db-secret</code> as YAML, then print the plain <code>DB_PASSWORD</code> with a jsonpath query piped into <code>base64 -d</code>.</p>',
        hint: '<code>-o jsonpath=\'{.data.DB_PASSWORD}\'</code> prints one encoded value; pipe it into <code>base64 -d</code>.',
        learn: '<p>The YAML shows <code>DB_PASSWORD: czNjcjN0LVBhNTU=</code>, the encoded form. jsonpath printed only that value, and <code>base64 -d</code> turned it back into <code>s3cr3t-Pa55</code> without any key. Reading the Secret was all it took.</p>',
        solution: [
          'kubectl get secret db-secret -o yaml',
          "kubectl get secret db-secret -o jsonpath='{.data.DB_PASSWORD}' | base64 -d",
        ],
        check: function (env) {
          return env.ran(new RegExp(K + 'get\\s+secrets?(\\s+|/)db-secret\\b.*-o\\s*=?\\s*[\'"]?(jsonpath|yaml|json|go-template)')) &&
            env.ran(/\bbase64\s+(-d|-D|--decode)\b/) && env.output(PASSWORD);
        },
      },
      {
        id: 'pod',
        title: 'Run a Pod that uses them',
        body: '<p>Read <code>shop.yaml</code>, apply it, and wait until the Pod <code>shop</code> is Ready.</p>',
        hint: 'Run <code>kubectl apply -f shop.yaml</code>, then <code>kubectl wait --for=condition=Ready pod/shop --timeout=60s</code>.',
        learn: '<p>The file loads every key of <code>app-config</code> as variables, takes <code>DB_PASSWORD</code> from the Secret, and mounts <code>app-files</code> at <code>/etc/shop</code> and <code>db-secret</code> at <code>/etc/secrets</code>. The kubelet fetched all three objects before starting the container, and <code>kubectl wait</code> printed <code>pod/shop condition met</code>. A missing one would have shown <code>CreateContainerConfigError</code> or <code>ContainerCreating</code>.</p>',
        solution: [
          'cat shop.yaml',
          'kubectl apply -f shop.yaml',
          'kubectl wait --for=condition=Ready pod/shop --timeout=60s',
        ],
        check: function (env) {
          return env.podReady('shop');
        },
      },
      {
        id: 'env',
        title: 'Read the variables inside',
        body: '<p>Print the environment variables of the <code>shop</code> container and find <code>APP_ENV</code>, <code>LOG_LEVEL</code> and <code>DB_PASSWORD</code>.</p>',
        hint: '<code>kubectl exec shop -- env</code> runs <code>env</code> inside the container.',
        learn: '<p><code>kubectl exec</code> started the <code>env</code> program inside the running container. Next to variables from the image and Kubernetes, such as <code>KUBERNETES_SERVICE_HOST</code>, it lists <code>APP_ENV=production</code>, <code>LOG_LEVEL=info</code> and <code>DB_PASSWORD=s3cr3t-Pa55</code>. Anyone allowed to exec into this Pod can read the password this way.</p>',
        solution: [
          'kubectl exec shop -- env',
        ],
        check: function (env) {
          return env.ran(new RegExp(K + 'exec\\b.*\\bshop\\b')) &&
            env.output(/APP_ENV=production/) && env.output('DB_PASSWORD=' + PASSWORD);
        },
      },
      {
        id: 'files',
        title: 'Read the mounted files',
        body: '<p>List <code>/etc/shop</code> and <code>/etc/secrets</code> inside the Pod, then print <code>/etc/shop/app.properties</code> and <code>/etc/secrets/DB_PASSWORD</code>.</p>',
        hint: 'Run <code>ls</code> and <code>cat</code> through <code>kubectl exec shop -- …</code>, or open a shell with <code>kubectl exec -it shop -- sh</code>.',
        learn: '<p>Each key became one file: <code>/etc/shop</code> holds <code>app.properties</code>, and <code>/etc/secrets</code> holds <code>DB_PASSWORD</code> and <code>DB_USER</code>. The Secret files contain the decoded values, so <code>cat</code> prints <code>s3cr3t-Pa55</code>. If the ConfigMap changed, the kubelet would update these files after a short delay.</p>',
        solution: [
          'kubectl exec shop -- ls /etc/shop /etc/secrets',
          'kubectl exec shop -- cat /etc/shop/app.properties',
          'kubectl exec shop -- cat /etc/secrets/DB_PASSWORD',
        ],
        check: function (env) {
          return readInPod(env, '/etc/shop/app\\.properties') && readInPod(env, '/etc/secrets/DB_PASSWORD');
        },
      },
    ],
    done: '<p>Done. You kept settings and a password out of the image, saw that base64 hides nothing, and found every value inside the running Pod.</p>',
  });
})();
