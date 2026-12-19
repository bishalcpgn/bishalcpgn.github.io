/* kubectl-write.js (owner: kubectl). Mutating commands: create (with its generators), apply, diff,
 * replace, edit, patch, delete, run, expose, scale, autoscale, set, rollout, label, annotate, taint,
 * cordon, uncordon, drain, plus KubeSim.kubectl.applyText. */
(function () {
  'use strict';

  const KS = globalThis.KubeSim;
  const K = KS.kubectl;
  const { F, FL } = K;
  const meta = (o) => (o && o.metadata) || {};
  const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

  /* --------------------------------------------------------------- helpers */

  function exactlyOneName(k) {
    const n = k.args.length;
    if (n !== 1) throw K.usageError(k, `exactly one NAME is required, got ${n}`);
    return k.args[0];
  }
  function baseMeta(k, name, extra) {
    const m = Object.assign({ creationTimestamp: null }, extra || {}, { name });
    if (k.nsExplicit) m.namespace = k.namespace;
    return m;
  }
  // Drop the client-side placeholders (creationTimestamp: null, empty status) before sending.
  function forServer(obj) {
    const o = K.clone(obj);
    (function scrub(v) {
      if (!v || typeof v !== 'object') return;
      if (Array.isArray(v)) { v.forEach(scrub); return; }
      Object.keys(v).forEach((key) => {
        if (key === 'creationTimestamp' && v[key] === null) delete v[key];
        else scrub(v[key]);
      });
    })(o);
    if (o.status && !Object.keys(o.status).some((x) => o.status[x] !== null && !(typeof o.status[x] === 'object' && !Object.keys(o.status[x] || {}).length))) delete o.status;
    return o;
  }
  function setLastApplied(obj) {
    const copy = K.clone(obj);
    if (copy.metadata && copy.metadata.annotations) delete copy.metadata.annotations[LAST_APPLIED];
    obj.metadata = obj.metadata || {};
    obj.metadata.annotations = Object.assign({}, obj.metadata.annotations, { [LAST_APPLIED]: JSON.stringify(K.sortKeys(copy)) + '\n' });
  }
  function podSpecOf(obj) {
    switch (obj.kind) {
      case 'Pod': return obj.spec;
      case 'CronJob': return obj.spec.jobTemplate.spec.template.spec;
      default: return obj.spec && obj.spec.template && obj.spec.template.spec;
    }
  }
  function nsOf(def, k, obj) { return def.namespaced === false ? null : ((obj && meta(obj).namespace) || k.namespace); }
  function parseKeyValues(text, what) {
    const out = {};
    String(text || '').split(',').filter(Boolean).forEach((pair) => {
      const i = pair.indexOf('=');
      if (i <= 0) throw K.fail(`invalid ${what} spec: ${pair}`);
      out[pair.slice(0, i)] = pair.slice(i + 1);
    });
    return out;
  }
  function intOrString(v) { return /^\d+$/.test(String(v)) ? parseInt(v, 10) : String(v); }

  async function createGenerated(k, obj) {
    const dry = k.dryRun();
    if (k.flags['save-config']) setLastApplied(obj);
    if (dry === 'client') {
      if (k.flags.output) return K.printObjects(k, [obj], { single: true });
      k.out(`${K.nameRef(obj)} created (dry run)`);
      return 0;
    }
    const def = K.mapObject(k, obj, '');
    const send = forServer(obj);
    K.placeObject(k, def, send);
    const res = k.api(k.cluster.create(send, k.opts({ dryRun: dry === 'server' })));
    return K.report(k, def, res.object, 'created', dry);
  }

  // Resolve mutable targets: [{ def, ns, name }]
  function targetList(k, args, opts = {}) {
    if ((k.flags.filename || []).length) {
      return K.readManifests(k, k.flags.filename, k.flags.recursive).map(({ obj, source }) => {
        const def = K.mapObject(k, obj, source);
        return { def, ns: nsOf(def, k, obj), name: meta(obj).name };
      });
    }
    if (!args.length) throw K.fail(opts.emptyMessage || 'You must provide one or more resources by argument or filename.');
    const out = [];
    K.parseTargets(k, args).forEach(({ def, names }) => {
      if (names.length) { names.forEach((name) => out.push({ def, ns: nsOf(def, k), name })); return; }
      if (k.flags.all || k.flags.selector || k.flags['field-selector']) {
        const res = k.api(k.cluster.list(def.kind, k.opts({
          namespace: def.namespaced === false || k.flags['all-namespaces'] ? null : k.namespace,
          labelSelector: k.flags.selector || undefined, fieldSelector: k.flags['field-selector'] || undefined,
        })));
        K.sortItems(res.items || []).forEach((o) => out.push({ def, ns: meta(o).namespace || null, name: meta(o).name }));
        return;
      }
      throw K.fail('resource(s) were provided, but no name was specified');
    });
    return out;
  }
  K.targetList = targetList;

  // Fetch, mutate with fn(obj), and update when something changed.
  function mutate(k, t, fn, dry) {
    const res = k.api(k.cluster.get(t.def.kind, t.ns, t.name, k.opts()));
    const obj = K.clone(res.object);
    const before = JSON.stringify(K.sortKeys(obj));
    const ret = fn(obj);
    const changed = JSON.stringify(K.sortKeys(obj)) !== before;
    if (!changed || dry === 'client') return { obj, changed, ret };
    const up = k.api(k.cluster.update(obj, k.opts({ dryRun: dry === 'server' })));
    return { obj: up.object, changed, ret };
  }
  K.mutate = mutate;

  const CREATE_COMMON = () => [FL.dryRun, FL.output(), FL.saveConfig, FL.validate, FL.fieldManager('kubectl-create')];

  /* ---------------------------------------------------------------- create */

  async function runCreateFiles(k) {
    const files = k.flags.filename || [];
    if (!files.length && !k.flags.kustomize) {
      k.err('Error: must specify one of -f and -k');
      k.err('');
      K.help(k.node).forEach((l) => k.err(l));
      return 1;
    }
    if (k.args.length) throw K.usageError(k, `Unexpected args: [${k.args.join(' ')}]`);
    const dry = k.dryRun();
    const items = K.readManifests(k, files, k.flags.recursive);
    if (!items.length) throw K.fail('no objects passed to create');
    let failed = 0;
    for (const { obj, source } of items) {
      try {
        const def = K.mapObject(k, obj, source);
        K.placeObject(k, def, obj);
        if (k.flags['save-config']) setLastApplied(obj);
        if (dry === 'client') { K.report(k, def, obj, 'created', dry); continue; }
        const res = k.api(k.cluster.create(obj, k.opts({ dryRun: dry === 'server' })), { verb: 'creating', file: source });
        K.report(k, def, res.object, 'created', dry);
      } catch (e) {
        if (!e || !e.kubectl) throw e;
        k.printErr(e.text);
        failed += 1;
      }
    }
    return failed ? 1 : 0;
  }

  K.define('create', {
    short: 'Create a resource from a file or from stdin',
    long: `Create a resource from a file or from stdin.

 JSON and YAML formats are accepted.`,
    example: `  # Create a pod using the data in pod.json
  kubectl create -f ./pod.json

  # Create a pod based on the JSON passed into stdin
  cat pod.json | kubectl create -f -

  # Edit the data in registry.yaml in JSON then create the resource using the edited data
  kubectl create -f registry.yaml --edit -o json`,
    use: 'create -f FILENAME',
    flags: [FL.filename('to use to create the resource'), F('edit', 'bool', false, 'Edit the API resource before creating'), F('raw', 'string', '', 'Raw URI to POST to the server.  Uses the transport specified by the kubeconfig file.'),
      F('selector', 'string', '', 'Selector (label query) to filter on, supports \'=\', \'==\', and \'!=\'.(e.g. -l key1=value1,key2=value2)', { short: 'l' }),
      F('windows-line-endings', 'bool', false, 'Only relevant if --edit=true. Defaults to the line ending native to your platform.')].concat(CREATE_COMMON()),
    run: runCreateFiles,
  });

  function containerNameFor(image) {
    let name = String(image).split('/').pop();
    name = name.split('@')[0].split(':')[0];
    return name.replace(/[_.]/g, '-');
  }

  function deploymentObject(k, name) {
    const labels = { app: name };
    const seen = {};
    const containers = k.flags.image.map((img) => {
      let cname = containerNameFor(img);
      if (seen[cname]) cname = cname + '-' + KS.util.randomSuffix(KS.util.rng(seen[cname] + 7), 5);
      seen[cname] = (seen[cname] || 0) + 1;
      const c = { image: img, name: cname, resources: {} };
      if ((k.dash || []).length) c.command = k.dash.slice();
      if (k.flags.port >= 0) c.ports = [{ containerPort: k.flags.port }];
      return c;
    });
    return {
      apiVersion: 'apps/v1', kind: 'Deployment',
      metadata: baseMeta(k, name, { labels: Object.assign({}, labels) }),
      spec: {
        replicas: k.flags.replicas,
        selector: { matchLabels: Object.assign({}, labels) },
        strategy: {},
        template: { metadata: { creationTimestamp: null, labels: Object.assign({}, labels) }, spec: { containers } },
      },
      status: {},
    };
  }

  K.define('create deployment', {
    aliases: ['deploy'],
    short: 'Create a deployment with the specified name',
    long: 'Create a deployment with the specified name.',
    example: `  # Create a deployment named my-dep that runs the busybox image
  kubectl create deployment my-dep --image=busybox

  # Create a deployment with a command
  kubectl create deployment my-dep --image=busybox -- date

  # Create a deployment named my-dep that runs the nginx image with 3 replicas
  kubectl create deployment my-dep --image=nginx --replicas=3

  # Create a deployment named my-dep that runs the busybox image and expose port 5701
  kubectl create deployment my-dep --image=busybox --port=5701

  # Create a deployment named my-dep that runs multiple containers
  kubectl create deployment my-dep --image=busybox:latest --image=ubuntu:latest --image=nginx`,
    use: 'deployment NAME --image=image -- [COMMAND] [args...]',
    flags: [F('image', 'slice', [], 'Image names to run. A deployment can have multiple images set for multi-container pod.'),
      F('port', 'int', -1, 'The containerPort that this deployment exposes.'),
      F('replicas', 'int', 1, 'Number of replicas to create. Default is 1.', { short: 'r' })].concat(CREATE_COMMON()),
    run(k) {
      if (!k.flags.image.length) throw K.fail('required flag(s) "image" not set');
      const name = exactlyOneName(k);
      return createGenerated(k, deploymentObject(k, name));
    },
  });

  K.define('create namespace', {
    aliases: ['ns'],
    short: 'Create a namespace with the specified name',
    long: 'Create a namespace with the specified name.',
    example: '  # Create a new namespace named my-namespace\n  kubectl create namespace my-namespace',
    use: 'namespace NAME [--dry-run=server|client|none]',
    flags: CREATE_COMMON(),
    run(k) {
      const name = exactlyOneName(k);
      return createGenerated(k, { apiVersion: 'v1', kind: 'Namespace', metadata: { creationTimestamp: null, name }, spec: {}, status: {} });
    },
  });

  K.define('create serviceaccount', {
    aliases: ['sa'],
    short: 'Create a service account with the specified name',
    long: 'Create a service account with the specified name.',
    example: '  # Create a new service account named my-service-account\n  kubectl create serviceaccount my-service-account',
    use: 'serviceaccount NAME [--dry-run=server|client|none]',
    flags: CREATE_COMMON(),
    run(k) {
      const name = exactlyOneName(k);
      return createGenerated(k, { apiVersion: 'v1', kind: 'ServiceAccount', metadata: baseMeta(k, name) });
    },
  });

  /* configmap / secret data sources */
  const KEY_RE = /^[-._a-zA-Z0-9]+$/;
  function addKey(data, key, value, kind, name) {
    if (!KEY_RE.test(key)) {
      throw K.fail(`"${key}" is not a valid key name for a ${kind}: a valid config key must consist of alphanumeric characters, '-', '_' or '.' (e.g. 'key.name',  or 'KEY_NAME',  or 'key-name', regex used for validation is '[-._a-zA-Z0-9]+')`);
    }
    if (key in data) throw K.fail(`cannot add key ${key}, another key by that name already exists in Data for ${kind} "${name}"`);
    data[key] = value;
  }
  function collectData(k, kind, name) {
    const data = {};
    (k.flags['from-literal'] || []).forEach((lit) => {
      const i = lit.indexOf('=');
      if (i <= 0) throw K.fail(`invalid literal source ${lit}, expected key=value`);
      let v = lit.slice(i + 1);
      if (/^".*"$|^'.*'$/.test(v) && v.length >= 2) v = v.slice(1, -1);
      addKey(data, lit.slice(0, i), v, kind, name);
    });
    (k.flags['from-file'] || []).forEach((src) => {
      const i = src.indexOf('=');
      const key = i > 0 ? src.slice(0, i) : null;
      const path = i > 0 ? src.slice(i + 1) : src;
      const abs = k.resolvePath(path);
      if (!K.exists(k, abs)) throw K.fail(`error reading ${path}: no such file or directory`);
      if (K.isDir(k, abs)) {
        if (key) throw K.fail('cannot give a key name for a directory path');
        K.listDir(k, abs).forEach((entry) => { if (!K.isDir(k, abs + '/' + entry)) addKey(data, entry, k.readFile(abs + '/' + entry) || '', kind, name); });
        return;
      }
      addKey(data, key || path.split('/').pop(), k.readFile(abs) || '', kind, name);
    });
    (k.flags['from-env-file'] || []).forEach((path) => {
      const text = k.readFile(path);
      if (text == null) throw K.fail(`error reading ${path}: no such file or directory`);
      text.split('\n').forEach((raw, idx) => {
        const line = raw.replace(/^\s+/, '');
        if (!line || line.startsWith('#')) return;
        const i = line.indexOf('=');
        if (i < 0) {
          const env = k.ctx.env || {};
          if (line in env) addKey(data, line, env[line], kind, name);
          return;
        }
        const key = line.slice(0, i);
        if (!/^[-._a-zA-Z][-._a-zA-Z0-9]*$/.test(key)) throw K.fail(`"${key}" is not a valid key name: a valid environment variable name must consist of alphabetic characters, digits, '_', '-', or '.', and must not start with a digit (line ${idx + 1})`);
        addKey(data, key, line.slice(i + 1), kind, name);
      });
    });
    return data;
  }
  const DATA_FLAGS = () => [
    F('append-hash', 'bool', false, 'Append a hash of the configmap to its name.'),
    F('from-env-file', 'slice', [], 'Specify the path to a file to read lines of key=val pairs to create a configmap.'),
    F('from-file', 'slice', [], 'Key file can be specified using its file path, in which case file basename will be used as configmap key, or optionally with a key and file path, in which case the given key will be used.  Specifying a directory will iterate each named file in the directory whose basename is a valid configmap key.'),
    F('from-literal', 'strings', [], 'Specify a key and literal value to insert in configmap (i.e. mykey=somevalue)'),
  ];
  function hashSuffix(obj) {
    const h = KS.util.hashString ? String(KS.util.hashString(JSON.stringify(K.sortKeys(obj)))) : String(JSON.stringify(obj).length);
    const alphabet = 'bcdfghjklmnpqrstvwxz2456789';
    let n = 0;
    for (const ch of h) n = (n * 31 + ch.charCodeAt(0)) % 1e9;
    let s = '';
    for (let i = 0; i < 10; i += 1) { s += alphabet[n % alphabet.length]; n = Math.floor(n / alphabet.length) + i * 7919; }
    return s;
  }

  K.define('create configmap', {
    aliases: ['cm'],
    short: 'Create a config map from a local file, directory or literal value',
    long: `Create a config map based on a file, directory, or specified literal value.

 A single config map may package one or more key/value pairs.

 When creating a config map based on a file, the key will default to the basename of the file, and the value will default
to the file content.  If the basename is an invalid key, you may specify an alternate key.

 When creating a config map based on a directory, each file whose basename is a valid key in the directory will be
packaged into the config map.  Any directory entries except regular files are ignored (e.g. subdirectories, symlinks,
devices, pipes, etc).`,
    example: `  # Create a new config map named my-config based on folder bar
  kubectl create configmap my-config --from-file=path/to/bar

  # Create a new config map named my-config with specified keys instead of file basenames on disk
  kubectl create configmap my-config --from-file=key1=/path/to/bar/file1.txt --from-file=key2=/path/to/bar/file2.txt

  # Create a new config map named my-config with key1=config1 and key2=config2
  kubectl create configmap my-config --from-literal=key1=config1 --from-literal=key2=config2

  # Create a new config map from the key=value pairs in the file
  kubectl create configmap my-config --from-file=path/to/bar

  # Create a new config map from an env file
  kubectl create configmap my-config --from-env-file=path/to/foo.env --from-env-file=path/to/bar.env`,
    use: 'configmap NAME [--from-file=[key=]source] [--from-literal=key1=value1] [--dry-run=server|client|none]',
    flags: DATA_FLAGS().concat(CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      const data = collectData(k, 'ConfigMap', name);
      const obj = { apiVersion: 'v1', kind: 'ConfigMap', metadata: baseMeta(k, name) };
      if (Object.keys(data).length) obj.data = data;
      if (k.flags['append-hash']) obj.metadata.name = name + '-' + hashSuffix(obj);
      return createGenerated(k, obj);
    },
  });

  function secretObject(k, name, type, data) {
    const obj = { apiVersion: 'v1', kind: 'Secret', metadata: baseMeta(k, name) };
    if (Object.keys(data).length) obj.data = data;
    if (type) obj.type = type;
    return obj;
  }
  const encodeAll = (data) => { const out = {}; Object.keys(data).forEach((key) => { out[key] = K.b64encode(data[key]); }); return out; };

  K.define('create secret generic', {
    short: 'Create a secret from a local file, directory, or literal value',
    long: `Create a secret based on a file, directory, or specified literal value.

 A single secret may package one or more key/value pairs.

 When creating a secret based on a file, the key will default to the basename of the file, and the value will default to
the file content. If the basename is an invalid key or you wish to chose your own, you may specify an alternate key.

 When creating a secret based on a directory, each file whose basename is a valid key in the directory will be packaged
into the secret. Any directory entries except regular files are ignored (e.g. subdirectories, symlinks, devices, pipes,
etc).`,
    example: `  # Create a new secret named my-secret with keys for each file in folder bar
  kubectl create secret generic my-secret --from-file=path/to/bar

  # Create a new secret named my-secret with specified keys instead of names on disk
  kubectl create secret generic my-secret --from-file=ssh-privatekey=path/to/id_rsa --from-file=ssh-publickey=path/to/id_rsa.pub

  # Create a new secret named my-secret with key1=supersecret and key2=topsecret
  kubectl create secret generic my-secret --from-literal=key1=supersecret --from-literal=key2=topsecret

  # Create a new secret named my-secret using a combination of a file and a literal
  kubectl create secret generic my-secret --from-file=ssh-privatekey=path/to/id_rsa --from-literal=passphrase=topsecret

  # Create a new secret named my-secret from env files
  kubectl create secret generic my-secret --from-env-file=path/to/foo.env --from-env-file=path/to/bar.env`,
    use: 'generic NAME [--type=string] [--from-file=[key=]source] [--from-literal=key1=value1] [--dry-run=server|client|none]',
    flags: DATA_FLAGS().concat([F('type', 'string', '', 'The type of secret to create')], CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      const obj = secretObject(k, name, k.flags.type, encodeAll(collectData(k, 'Secret', name)));
      if (k.flags['append-hash']) obj.metadata.name = name + '-' + hashSuffix(obj);
      return createGenerated(k, obj);
    },
  });

  K.define('create secret tls', {
    short: 'Create a TLS secret',
    long: `Create a TLS secret from the given public/private key pair.

 The public/private key pair must exist beforehand. The public key certificate must be .PEM encoded and match the given
private key.`,
    example: '  # Create a new TLS secret named tls-secret with the given key pair\n  kubectl create secret tls tls-secret --cert=path/to/tls.crt --key=path/to/tls.key',
    use: 'tls NAME --cert=path/to/cert/file --key=path/to/key/file [--dry-run=server|client|none]',
    flags: [F('append-hash', 'bool', false, 'Append a hash of the secret to its name.'), F('cert', 'string', '', 'Path to PEM encoded public key certificate.'), F('key', 'string', '', 'Path to private key associated with given certificate.')].concat(CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      if (!k.flags.cert || !k.flags.key) throw K.fail('key and cert must be specified');
      const cert = k.readFile(k.flags.cert), key = k.readFile(k.flags.key);
      if (cert == null) throw K.fail(`open ${k.flags.cert}: no such file or directory`);
      if (key == null) throw K.fail(`open ${k.flags.key}: no such file or directory`);
      if (!/-----BEGIN [A-Z ]*CERTIFICATE-----/.test(cert)) throw K.fail('tls: failed to find any PEM data in certificate input');
      if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) throw K.fail('tls: failed to find any PEM data in key input');
      return createGenerated(k, secretObject(k, name, 'kubernetes.io/tls', { 'tls.crt': K.b64encode(cert), 'tls.key': K.b64encode(key) }));
    },
  });

  K.define('create secret docker-registry', {
    short: 'Create a secret for use with a Docker registry',
    long: `Create a new secret for use with Docker registries.

        Dockercfg secrets are used to authenticate against Docker registries.

        When using the Docker command line to push images, you can authenticate to a given registry by running:
                '$ docker login DOCKER_REGISTRY_SERVER --username=DOCKER_USER --password=DOCKER_PASSWORD --email=DOCKER_EMAIL'.

    That produces a ~/.dockercfg file that is used by subsequent 'docker push' and 'docker pull' commands to
authenticate to the registry. The email address is optional.`,
    example: '  # If you do not already have a .dockercfg file, create a dockercfg secret directly\n  kubectl create secret docker-registry my-secret --docker-server=DOCKER_REGISTRY_SERVER --docker-username=DOCKER_USER --docker-password=DOCKER_PASSWORD --docker-email=DOCKER_EMAIL',
    use: 'docker-registry NAME --docker-username=user --docker-password=password --docker-email=email [--docker-server=string] [--from-file=[key=]source] [--dry-run=server|client|none]',
    flags: [F('append-hash', 'bool', false, 'Append a hash of the secret to its name.'),
      F('docker-email', 'string', '', 'Email for Docker registry'),
      F('docker-password', 'string', '', 'Password for Docker registry authentication'),
      F('docker-server', 'string', 'https://index.docker.io/v1/', 'Server location for Docker registry'),
      F('docker-username', 'string', '', 'Username for Docker registry authentication'),
      F('from-file', 'slice', [], 'Key files can be specified using their file path, in which case a default name of .dockerconfigjson will be given to them, or optionally with a name and file path, in which case the given name will be used.')].concat(CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      const f = k.flags;
      if (!(f['from-file'] || []).length && (!f['docker-username'] || !f['docker-password'])) {
        throw K.fail('either --from-file or the combination of --docker-username, --docker-password and --docker-server is required');
      }
      let data;
      if ((f['from-file'] || []).length) data = encodeAll(collectData(Object.assign(Object.create(k), { flags: Object.assign({}, f, { 'from-literal': [], 'from-env-file': [] }) }), 'Secret', name));
      else {
        const entry = { username: f['docker-username'], password: f['docker-password'] };
        if (f['docker-email']) entry.email = f['docker-email'];
        entry.auth = K.b64encode(`${f['docker-username']}:${f['docker-password']}`);
        data = { '.dockerconfigjson': K.b64encode(JSON.stringify({ auths: { [f['docker-server']]: entry } })) };
      }
      return createGenerated(k, secretObject(k, name, 'kubernetes.io/dockerconfigjson', data));
    },
  });

  K.define('create secret', {
    short: 'Create a secret using a specified subcommand',
    long: `Create a secret with specified type.

 A docker-registry type secret is for accessing a container registry.

 A generic type secret indicate an Opaque secret type.

 A tls type secret holds TLS certificate and its associated key.`,
    flags: [],
  });

  /* services */
  function serviceObject(k, name, type) {
    const tcp = k.flags.tcp || [];
    const headless = k.flags.clusterip === 'None';
    if (type !== 'ExternalName' && !tcp.length && !headless) throw K.fail('at least one tcp port specifier must be provided');
    const ports = tcp.map((spec) => {
      const [p, t] = spec.split(':');
      if (!/^\d+$/.test(p)) throw K.fail(`invalid port number: "${p}"`);
      const port = { name: spec.replace(/:/g, '-'), port: parseInt(p, 10), protocol: 'TCP', targetPort: t === undefined ? parseInt(p, 10) : intOrString(t) };
      if (k.flags['node-port'] > 0) port.nodePort = k.flags['node-port'];
      return port;
    });
    const spec = type === 'ExternalName' ? { externalName: k.flags['external-name'], type } : { ports, selector: { app: name }, type };
    if (k.flags.clusterip) spec.clusterIP = k.flags.clusterip;
    if (!ports.length && type !== 'ExternalName') delete spec.ports;
    return { apiVersion: 'v1', kind: 'Service', metadata: baseMeta(k, name, { labels: { app: name } }), spec, status: { loadBalancer: {} } };
  }
  const SVC_TYPES = {
    clusterip: { type: 'ClusterIP', short: 'Create a ClusterIP service', flags: [F('clusterip', 'string', '', 'Assign your own ClusterIP or set to \'None\' for a \'headless\' service (no loadbalancing).')] },
    nodeport: { type: 'NodePort', short: 'Create a NodePort service', flags: [F('node-port', 'int', 0, 'Port used to expose the service on each node in a cluster.')] },
    loadbalancer: { type: 'LoadBalancer', short: 'Create a LoadBalancer service', flags: [] },
    externalname: { type: 'ExternalName', short: 'Create an ExternalName service', flags: [F('external-name', 'string', '', 'External name of service')] },
  };
  Object.keys(SVC_TYPES).forEach((sub) => {
    const t = SVC_TYPES[sub];
    K.define('create service ' + sub, {
      short: t.short,
      long: `${t.short}.`,
      example: sub === 'externalname' ? '  # Create a new ExternalName service named my-ns\n  kubectl create service externalname my-ns --external-name bar.com'
        : `  # Create a new ${t.type} service named my-cs\n  kubectl create service ${sub} my-cs --tcp=5678:8080`,
      use: `${sub} NAME --tcp=<port>:<targetPort> [--dry-run=server|client|none]`,
      flags: t.flags.concat(sub === 'externalname' ? [] : [F('tcp', 'slice', [], 'Port pairs can be specified as \'<port>:<targetPort>\'.')], CREATE_COMMON()),
      run(k) {
        const name = exactlyOneName(k);
        if (sub === 'externalname' && !k.flags['external-name']) throw K.fail('external name must be specified');
        return createGenerated(k, serviceObject(k, name, t.type));
      },
    });
  });
  K.define('create service', { aliases: ['svc'], short: 'Create a service using a specified subcommand', long: 'Create a service using a specified subcommand.', flags: [] });

  /* RBAC */
  const VALID_VERBS = ['*', 'get', 'delete', 'list', 'create', 'update', 'patch', 'watch', 'proxy', 'deletecollection', 'use', 'bind', 'escalate', 'impersonate'];
  function roleRules(k) {
    const verbs = k.flags.verb || [];
    if (!verbs.length) throw K.fail('at least one verb must be specified');
    verbs.forEach((v) => { if (!VALID_VERBS.includes(v)) throw K.fail(`invalid verb: '${v}'`); });
    const resources = k.flags.resource || [];
    const nonRes = k.flags['non-resource-url'] || [];
    if (!resources.length && !nonRes.length) throw K.fail('at least one resource must be specified');
    const groups = {};
    resources.forEach((r) => {
      const [res, sub] = r.split('/');
      let group = '', plural = res;
      if (res !== '*') {
        const def = K.resolveKind(k.cluster, res);
        if (!def) throw K.fail(`the server doesn't have a resource type "${res}"`);
        group = def.group || '';
        plural = def.plural;
      } else if (res.includes('.')) group = res.split('.').slice(1).join('.');
      (groups[group] = groups[group] || []).push(plural + (sub ? '/' + sub : ''));
    });
    const rules = Object.keys(groups).sort().map((g) => {
      const rule = { apiGroups: [g], resources: groups[g], verbs: verbs.slice() };
      if ((k.flags['resource-name'] || []).length) rule.resourceNames = k.flags['resource-name'].slice();
      return rule;
    });
    if (nonRes.length) rules.push({ nonResourceURLs: nonRes.slice(), verbs: verbs.slice() });
    return rules;
  }
  const ROLE_FLAGS = () => [F('resource', 'slice', [], 'Resource that the rule applies to'),
    F('resource-name', 'strings', [], 'Resource in the white list that the rule applies to, repeat this flag for multiple items'),
    F('verb', 'slice', [], 'Verb that applies to the resources contained in the rule')];

  K.define('create role', {
    short: 'Create a role with single rule',
    long: 'Create a role with single rule.',
    example: `  # Create a role named "pod-reader" that allows user to perform "get", "watch" and "list" on pods
  kubectl create role pod-reader --verb=get --verb=list --verb=watch --resource=pods

  # Create a role named "pod-reader" with ResourceName specified
  kubectl create role pod-reader --verb=get --resource=pods --resource-name=readablepod --resource-name=anotherpod

  # Create a role named "foo" with API Group specified
  kubectl create role foo --verb=get,list,watch --resource=rs.apps

  # Create a role named "foo" with SubResource specified
  kubectl create role foo --verb=get,list,watch --resource=pods,pods/status`,
    use: 'role NAME --verb=verb --resource=resource.group/subresource [--resource-name=resourcename] [--dry-run=server|client|none]',
    flags: ROLE_FLAGS().concat(CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      return createGenerated(k, { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: baseMeta(k, name), rules: roleRules(k) });
    },
  });
  K.define('create clusterrole', {
    short: 'Create a cluster role',
    long: 'Create a cluster role.',
    example: `  # Create a cluster role named "pod-reader" that allows user to perform "get", "watch" and "list" on pods
  kubectl create clusterrole pod-reader --verb=get,list,watch --resource=pods

  # Create a cluster role named "foo" with NonResourceURL specified
  kubectl create clusterrole "foo" --verb=get --non-resource-url=/logs/*`,
    use: 'clusterrole NAME --verb=verb --resource=resource.group [--resource-name=resourcename] [--dry-run=server|client|none]',
    flags: ROLE_FLAGS().concat([F('aggregation-rule', 'string', '', 'An aggregation label selector for combining ClusterRoles.'), F('non-resource-url', 'slice', [], 'A partial url that user should have access to.')], CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      const obj = { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { creationTimestamp: null, name } };
      if (k.flags['aggregation-rule']) obj.aggregationRule = { clusterRoleSelectors: [{ matchLabels: parseKeyValues(k.flags['aggregation-rule'], 'aggregation rule') }] };
      else obj.rules = roleRules(k);
      return createGenerated(k, obj);
    },
  });

  function bindingSubjects(k) {
    const subjects = [];
    (k.flags.user || []).forEach((u) => subjects.push({ apiGroup: 'rbac.authorization.k8s.io', kind: 'User', name: u }));
    (k.flags.group || []).forEach((g) => subjects.push({ apiGroup: 'rbac.authorization.k8s.io', kind: 'Group', name: g }));
    (k.flags.serviceaccount || []).forEach((sa) => {
      const parts = sa.split(':');
      if (parts.length !== 2 || !parts[0] || !parts[1]) throw K.fail(`serviceaccount must be <namespace>:<name>`);
      subjects.push({ kind: 'ServiceAccount', name: parts[1], namespace: parts[0] });
    });
    return subjects;
  }
  const BINDING_FLAGS = () => [F('group', 'strings', [], 'Groups to bind to the role. The flag can be repeated to add multiple groups.'),
    F('serviceaccount', 'strings', [], 'Service accounts to bind to the role, in the format <namespace>:<name>. The flag can be repeated to add multiple service accounts.'),
    F('user', 'strings', [], 'Usernames to bind to the role. The flag can be repeated to add multiple users.')];

  K.define('create rolebinding', {
    short: 'Create a role binding for a particular role or cluster role',
    long: 'Create a role binding for a particular role or cluster role.',
    example: `  # Create a role binding for user1, user2, and group1 using the admin cluster role
  kubectl create rolebinding admin --clusterrole=admin --user=user1 --user=user2 --group=group1

  # Create a role binding for service account monitoring:sa-dev using the admin role
  kubectl create rolebinding admin-binding --role=admin --serviceaccount=monitoring:sa-dev`,
    use: 'rolebinding NAME --clusterrole=NAME|--role=NAME [--user=username] [--group=groupname] [--serviceaccount=namespace:serviceaccountname] [--dry-run=server|client|none]',
    flags: BINDING_FLAGS().concat([F('clusterrole', 'string', '', 'ClusterRole this RoleBinding should reference'), F('role', 'string', '', 'Role this RoleBinding should reference')], CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      if (!!k.flags.role === !!k.flags.clusterrole) throw K.fail('exactly one of clusterrole or role must be specified');
      const roleRef = { apiGroup: 'rbac.authorization.k8s.io', kind: k.flags.role ? 'Role' : 'ClusterRole', name: k.flags.role || k.flags.clusterrole };
      const obj = { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: baseMeta(k, name), roleRef };
      const subjects = bindingSubjects(k);
      if (subjects.length) obj.subjects = subjects;
      return createGenerated(k, obj);
    },
  });
  K.define('create clusterrolebinding', {
    short: 'Create a cluster role binding for a particular cluster role',
    long: 'Create a cluster role binding for a particular cluster role.',
    example: '  # Create a cluster role binding for user1, user2, and group1 using the cluster-admin cluster role\n  kubectl create clusterrolebinding cluster-admin --clusterrole=cluster-admin --user=user1 --user=user2 --group=group1',
    use: 'clusterrolebinding NAME --clusterrole=NAME [--user=username] [--group=groupname] [--serviceaccount=namespace:serviceaccountname] [--dry-run=server|client|none]',
    flags: BINDING_FLAGS().concat([F('clusterrole', 'string', '', 'ClusterRole this ClusterRoleBinding should reference')], CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      if (!k.flags.clusterrole) throw K.fail('required flag(s) "clusterrole" not set');
      const obj = { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { creationTimestamp: null, name },
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: k.flags.clusterrole } };
      const subjects = bindingSubjects(k);
      if (subjects.length) obj.subjects = subjects;
      return createGenerated(k, obj);
    },
  });

  /* job, cronjob */
  function containerFor(k, name) {
    const c = { image: k.flags.image, name, resources: {} };
    if ((k.dash || []).length) c.command = k.dash.slice();
    return c;
  }
  K.define('create job', {
    short: 'Create a job with the specified name',
    long: 'Create a job with the specified name.',
    example: `  # Create a job
  kubectl create job my-job --image=busybox

  # Create a job with a command
  kubectl create job my-job --image=busybox -- date

  # Create a job from a cron job named "a-cronjob"
  kubectl create job test-job --from=cronjob/a-cronjob`,
    use: 'job NAME --image=image [--from=cronjob/name] -- [COMMAND] [args...]',
    flags: [F('from', 'string', '', 'The name of the resource to create a Job from (only cronjob is supported).'), F('image', 'string', '', 'Image name to run.')].concat(CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      if (!k.flags.image && !k.flags.from) throw K.fail('either --image or --from must be specified');
      if (k.flags.image && k.flags.from) throw K.fail('--image and --from are mutually exclusive');
      if (k.flags.from) {
        const [type, cjName] = k.flags.from.split('/');
        const def = K.resolveKind(k.cluster, type);
        if (!def || def.kind !== 'CronJob' || !cjName) throw K.fail(`from must be an existing cronjob: no kind "${type}" is registered for version "batch/v1" in scheme`);
        const cj = k.getObj(def, cjName);
        const jt = cj.spec.jobTemplate || {};
        const annotations = Object.assign({ 'cronjob.kubernetes.io/instantiate': 'manual' }, (jt.metadata || {}).annotations || {});
        const job = {
          apiVersion: 'batch/v1', kind: 'Job',
          metadata: Object.assign(baseMeta(k, name, { annotations }), (jt.metadata || {}).labels ? { labels: jt.metadata.labels } : {}, {
            ownerReferences: [{ apiVersion: 'batch/v1', controller: true, kind: 'CronJob', name: cjName, uid: meta(cj).uid }],
          }),
          spec: K.clone(jt.spec || {}),
          status: {},
        };
        return createGenerated(k, job);
      }
      return createGenerated(k, {
        apiVersion: 'batch/v1', kind: 'Job', metadata: baseMeta(k, name),
        spec: { template: { metadata: { creationTimestamp: null }, spec: { containers: [containerFor(k, name)], restartPolicy: 'Never' } } },
        status: {},
      });
    },
  });
  K.define('create cronjob', {
    aliases: ['cj'],
    short: 'Create a cron job with the specified name',
    long: 'Create a cron job with the specified name.',
    example: `  # Create a cron job
  kubectl create cronjob my-job --image=busybox --schedule="*/1 * * * *"

  # Create a cron job with a command
  kubectl create cronjob my-job --image=busybox --schedule="*/1 * * * *" -- date`,
    use: 'cronjob NAME --image=image --schedule=\'0/5 * * * ?\' -- [COMMAND] [args...] [flags]',
    flags: [F('image', 'string', '', 'Image name to run.'), F('restart', 'string', '', 'job\'s restart policy. supported values: OnFailure, Never'), F('schedule', 'string', '', 'A schedule in the Cron format the job should be run with.')].concat(CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      if (!k.flags.image) throw K.fail('--image must be specified');
      if (!k.flags.schedule) throw K.fail('--schedule must be specified');
      const restart = k.flags.restart || 'OnFailure';
      if (!['OnFailure', 'Never'].includes(restart)) throw K.fail(`restart policy ${restart} is not supported, must be one of [OnFailure Never]`);
      return createGenerated(k, {
        apiVersion: 'batch/v1', kind: 'CronJob', metadata: baseMeta(k, name),
        spec: {
          jobTemplate: { metadata: { creationTimestamp: null, name }, spec: { template: { metadata: { creationTimestamp: null }, spec: { containers: [containerFor(k, name)], restartPolicy: restart } } } },
          schedule: k.flags.schedule,
        },
        status: {},
      });
    },
  });

  K.define('create quota', {
    aliases: ['resourcequota'],
    short: 'Create a quota with the specified name',
    long: 'Create a resource quota with the specified name, hard limits, and optional scopes.',
    example: `  # Create a new resource quota named my-quota
  kubectl create quota my-quota --hard=cpu=1,memory=1G,pods=2,services=3,replicationcontrollers=2,resourcequotas=1,secrets=5,persistentvolumeclaims=10

  # Create a new resource quota named best-effort
  kubectl create quota best-effort --hard=pods=100 --scopes=BestEffort`,
    use: 'quota NAME [--hard=key1=value1,key2=value2] [--scopes=Scope1,Scope2] [--dry-run=server|client|none]',
    flags: [F('hard', 'string', '', 'A comma-delimited set of resource=quantity pairs that define a hard limit.'), F('scopes', 'string', '', 'A comma-delimited set of quota scopes that must all match each object tracked by the quota.')].concat(CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      const spec = {};
      if (k.flags.hard) spec.hard = parseKeyValues(k.flags.hard, 'resource quota');
      if (k.flags.scopes) spec.scopes = k.flags.scopes.split(',');
      return createGenerated(k, { apiVersion: 'v1', kind: 'ResourceQuota', metadata: baseMeta(k, name), spec, status: {} });
    },
  });

  const RULE_RE = /^([\w*\-.]*)(\/[^=]*)=([\w-]+):([\w-]+)(,tls(?:=([\w-]*))?)?$/;
  K.define('create ingress', {
    aliases: ['ing'],
    short: 'Create an ingress with the specified name',
    long: 'Create an ingress with the specified name.',
    example: `  # Create a single ingress called 'simple' that directs requests to foo.com/bar to svc
  # svc1:8080 with a TLS secret "my-cert"
  kubectl create ingress simple --rule="foo.com/bar=svc1:8080,tls=my-cert"

  # Create a catch all ingress of "/path" pointing to service svc:port and Ingress Class as "otheringress"
  kubectl create ingress catch-all --class=otheringress --rule="/path=svc:port"

  # Create an ingress with two annotations: ingress.annotation1 and ingress.annotations2
  kubectl create ingress annotated --class=default --rule="foo.com/bar=svc:port" \\
  --annotation ingress.annotation1=foo \\
  --annotation ingress.annotation2=bla`,
    use: 'ingress NAME --rule=host/path=service:port[,tls[=secret]]',
    flags: [F('annotation', 'strings', [], 'Annotation to insert in the ingress object, in the format annotation=value'),
      F('class', 'string', '', 'Ingress Class to be used'),
      F('default-backend', 'string', '', 'Default service for backend, in format of svcname:port'),
      F('rule', 'strings', [], 'Rule in format host/path=service:port[,tls=secretname]. Paths containing the leading character \'*\' are considered pathType=Prefix. tls argument is optional.')].concat(CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      const spec = {};
      if (k.flags.class) spec.ingressClassName = k.flags.class;
      const backend = (svc, port) => ({ service: { name: svc, port: /^\d+$/.test(port) ? { number: parseInt(port, 10) } : { name: port } } });
      if (k.flags['default-backend']) {
        const [svc, port] = k.flags['default-backend'].split(':');
        if (!port) throw K.fail(`default-backend should be in format servicename:serviceport`);
        spec.defaultBackend = backend(svc, port);
      }
      const rules = [], tls = [];
      (k.flags.rule || []).forEach((r) => {
        const m = RULE_RE.exec(r);
        if (!m) throw K.fail(`rule ${r} is invalid and should be in format host/path=svcname:svcport[,tls[=secret]]`);
        let path = m[2], pathType = 'Exact';
        if (path.endsWith('*')) { path = path.slice(0, -1); pathType = 'Prefix'; }
        let rule = rules.find((x) => (x.host || '') === m[1]);
        if (!rule) { rule = m[1] ? { host: m[1], http: { paths: [] } } : { http: { paths: [] } }; rules.push(rule); }
        rule.http.paths.push({ backend: backend(m[3], m[4]), path, pathType });
        if (m[5]) {
          const t = { hosts: m[1] ? [m[1]] : [] };
          if (m[6]) t.secretName = m[6];
          if (!t.hosts.length) delete t.hosts;
          tls.push(t);
        }
      });
      if (rules.length) spec.rules = rules;
      if (tls.length) spec.tls = tls;
      if (!rules.length && !spec.defaultBackend) throw K.fail('not enough information provided: every ingress has to either specify a default-backend (which catches all traffic) or a list of rules (which catch specific paths)');
      const annotations = {};
      (k.flags.annotation || []).forEach((a) => { const i = a.indexOf('='); if (i > 0) annotations[a.slice(0, i)] = a.slice(i + 1); });
      const obj = { apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: baseMeta(k, name, Object.keys(annotations).length ? { annotations } : {}), spec, status: { loadBalancer: {} } };
      return createGenerated(k, obj);
    },
  });

  K.define('create poddisruptionbudget', {
    aliases: ['pdb'],
    short: 'Create a pod disruption budget with the specified name',
    long: 'Create a pod disruption budget with the specified name, selector, and desired minimum available pods.',
    example: '  # Create a pod disruption budget named my-pdb that will select all pods with the app=rails label\n  # and require at least one of them being available at any point in time\n  kubectl create poddisruptionbudget my-pdb --selector=app=rails --min-available=1',
    use: 'poddisruptionbudget NAME --selector=SELECTOR --min-available=N [--dry-run=server|client|none]',
    flags: [F('max-unavailable', 'string', '', 'The maximum number or percentage of unavailable pods this budget requires.'), F('min-available', 'string', '', 'The minimum number or percentage of available pods this budget requires.'), F('selector', 'string', '', 'A label selector to use for this budget. Only equality-based selector requirements are supported.')].concat(CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      if (!k.flags['min-available'] && !k.flags['max-unavailable']) throw K.fail('one of min-available or max-unavailable must be specified');
      if (!k.flags.selector) throw K.fail('a selector must be specified');
      const spec = { selector: { matchLabels: parseKeyValues(k.flags.selector, 'selector') } };
      if (k.flags['min-available']) spec.minAvailable = intOrString(k.flags['min-available']);
      if (k.flags['max-unavailable']) spec.maxUnavailable = intOrString(k.flags['max-unavailable']);
      return createGenerated(k, { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', metadata: baseMeta(k, name), spec,
        status: { currentHealthy: 0, desiredHealthy: 0, disruptionsAllowed: 0, expectedPods: 0 } });
    },
  });

  K.define('create priorityclass', {
    aliases: ['pc'],
    short: 'Create a priority class with the specified name',
    long: 'Create a priority class with the specified name, value, globalDefault and description.',
    example: '  # Create a priority class named high-priority\n  kubectl create priorityclass high-priority --value=1000 --description="high priority"',
    use: 'priorityclass NAME --value=VALUE --global-default=BOOL [--dry-run=server|client|none]',
    flags: [F('description', 'string', '', 'description is an arbitrary string that usually provides guidelines on when this priority class should be used.'), F('global-default', 'bool', false, 'global-default specifies whether this PriorityClass should be considered as the default priority.'),
      F('preemption-policy', 'string', 'PreemptLowerPriority', 'preemption-policy is the policy for preempting pods with lower priority.'), F('value', 'int', 0, 'the value of this priority class.')].concat(CREATE_COMMON()),
    run(k) {
      const name = exactlyOneName(k);
      return createGenerated(k, { apiVersion: 'scheduling.k8s.io/v1', description: k.flags.description, globalDefault: k.flags['global-default'], kind: 'PriorityClass',
        metadata: { creationTimestamp: null, name }, preemptionPolicy: k.flags['preemption-policy'], value: k.flags.value });
    },
  });

  // ServiceAccount tokens: a JWT whose "sub" claim kubectl.js maps back to the identity.
  function b64url(s) { return K.b64encode(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function makeToken(k, sa, ns, seconds, audiences) {
    const nowS = Math.floor(k.now() / 1000);
    const seed = `${ns}/${meta(sa).name}/${nowS}/${k.pid}`;
    const rng = KS.util.rng(seed.length * 7919 + nowS);
    const hex = (n) => (KS.util.hexDigest ? KS.util.hexDigest(seed + n).slice(0, 40) : rng.hex(40));
    const header = { alg: 'RS256', kid: b64url(hex('kid')).slice(0, 43) };
    const claims = {
      aud: audiences.length ? audiences : ['https://kubernetes.default.svc.cluster.local'],
      exp: nowS + seconds, iat: nowS, iss: 'https://kubernetes.default.svc.cluster.local',
      jti: KS.util.uid ? KS.util.uid(rng) : hex('jti'),
      'kubernetes.io': { namespace: ns, serviceaccount: { name: meta(sa).name, uid: meta(sa).uid } },
      nbf: nowS, sub: `system:serviceaccount:${ns}:${meta(sa).name}`,
    };
    let sig = '';
    for (let i = 0; i < 9; i += 1) sig += hex('sig' + i);
    return `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}.${b64url(sig).slice(0, 342)}`;
  }
  K.define('create token', {
    short: 'Request a service account token',
    long: 'Request a service account token.',
    example: `  # Request a token to authenticate to the kube-apiserver as the service account "myapp" in the current namespace
  kubectl create token myapp

  # Request a token for a service account in a custom namespace
  kubectl create token myapp --namespace myns

  # Request a token with a custom expiration
  kubectl create token myapp --duration 10m`,
    use: 'token SERVICE_ACCOUNT_NAME',
    flags: [F('audience', 'strings', [], 'Audience of the requested token. If unset, defaults to requesting a token for use with the Kubernetes API server. May be repeated to request a token valid for multiple audiences.'),
      F('bound-object-kind', 'string', '', 'Kind of an object to bind the token to.'), F('bound-object-name', 'string', '', 'Name of an object to bind the token to.'),
      F('duration', 'duration', '0s', 'Requested lifetime of the issued token. If not set or if set to 0, the lifetime will be determined by the server automatically. The server may return a token with a longer or shorter lifetime.')].concat(FL.output()),
    run(k) {
      const name = exactlyOneName(k);
      const def = k.kind('serviceaccounts');
      const sa = k.getObj(def, name);
      const ms = K.parseGoDuration(k.flags.duration) || 3600e3;
      const token = makeToken(k, sa, k.namespace, Math.round(ms / 1000), k.flags.audience || []);
      if (k.flags.output) {
        return K.printObjects(k, [{ apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest', metadata: { creationTimestamp: null, name, namespace: k.namespace },
          spec: { audiences: k.flags.audience.length ? k.flags.audience : ['https://kubernetes.default.svc.cluster.local'], boundObjectRef: null, expirationSeconds: Math.round(ms / 1000) },
          status: { expirationTimestamp: K.rfc3339(k.now() + ms), token } }], { single: true });
      }
      k.out(token);
      return 0;
    },
  });

  /* ----------------------------------------------------------------- apply */

  function gvString(def) { return `${def.group || ''}/${def.version}`; }
  function retrievalError(def, obj, source, status) {
    const st = Object.assign({}, status);
    if (st.reason === 'Invalid') return K.apiError(st);
    st.message = `error when retrieving current configuration of:\nResource: "${gvString(def)}, Resource=${def.plural}", GroupVersionKind: "${gvString(def)}, Kind=${def.kind}"\nName: "${meta(obj).name}", Namespace: "${meta(obj).namespace || ''}"\nfrom server for: "${source}": ${status.message}`;
    return K.raw(K.formatApiError(st));
  }
  function missingAnnotation(def, name) {
    return `resource ${def.plural}/${name} is missing the kubectl.kubernetes.io/last-applied-configuration annotation which is required by kubectl apply. kubectl apply should only be used on resources created declaratively by either kubectl create --save-config or kubectl apply. The missing annotation will be patched automatically.`;
  }
  function convertLegacy(obj) {
    if (obj.kind === 'HorizontalPodAutoscaler' && obj.apiVersion === 'autoscaling/v1') {
      const s = obj.spec || {};
      const v2 = K.clone(obj);
      v2.apiVersion = 'autoscaling/v2';
      v2.spec = { scaleTargetRef: s.scaleTargetRef, minReplicas: s.minReplicas, maxReplicas: s.maxReplicas };
      if (s.targetCPUUtilizationPercentage != null) {
        v2.spec.metrics = [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: s.targetCPUUtilizationPercentage } } }];
      }
      if (v2.spec.minReplicas == null) delete v2.spec.minReplicas;
      return v2;
    }
    return obj;
  }

  // One object, synchronous. Returns { def, object, action } or throws a KError.
  function applyOne(k, input, source, dry, serverSide) {
    let obj = K.clone(input);
    const def = K.mapObject(k, obj, source);
    obj = convertLegacy(obj);
    K.placeObject(k, def, obj);
    const cluster = k.cluster;
    const name = meta(obj).name;
    if (!name) throw K.fail(`error when retrieving current configuration of:\nResource: "${gvString(def)}, Resource=${def.plural}", GroupVersionKind: "${gvString(def)}, Kind=${def.kind}"\nName: "", Namespace: "${meta(obj).namespace || ''}"\nfrom server for: "${source}": resource name may not be empty`);
    const ns = def.namespaced === false ? null : meta(obj).namespace;
    const live = cluster.get(def.kind, ns, name, k.opts());
    if (!live.ok && live.status.reason !== 'NotFound') throw retrievalError(def, obj, source, live.status);
    const exists = live.ok;
    const hasAnnotation = exists && ((meta(live.object).annotations || {})[LAST_APPLIED] != null);
    if (exists && !hasAnnotation && !serverSide) k.warn(missingAnnotation(def, name));
    if (dry === 'client') {
      let action = 'created';
      if (exists) {
        const prev = (meta(live.object).annotations || {})[LAST_APPLIED];
        let same = false;
        try { same = prev && K.deepEqual(JSON.parse(prev), forServer(obj)); } catch (e) { same = false; }
        action = same ? 'unchanged' : 'configured';
      }
      return { def, object: obj, action };
    }
    const res = cluster.apply(obj, k.opts({ dryRun: dry === 'server', serverSide: !!serverSide }));
    (res.warnings || []).filter((w) => !/last-applied-configuration annotation which is required/.test(w)).forEach((w) => k.warn(w));
    if (!res.ok) throw K.apiError(res.status, { verb: exists ? 'patching' : 'creating', file: source });
    return { def, object: res.object, action: serverSide ? 'serverside-applied' : (res.action || (exists ? 'configured' : 'created')) };
  }

  async function runApply(k) {
    const files = k.flags.filename || [];
    if (!files.length && !k.flags.kustomize) throw K.fail('must specify one of -f and -k');
    if (k.args.length) throw K.usageError(k, `Unexpected args: [${k.args.join(' ')}]`);
    const dry = k.dryRun();
    const items = files.length ? K.readManifests(k, files, k.flags.recursive) : kustomizeItems(k, k.flags.kustomize);
    if (!items.length) throw K.fail('no objects passed to apply');
    let failed = 0;
    for (const { obj, source } of items) {
      try {
        const r = applyOne(k, obj, source, dry, k.flags['server-side']);
        if (k.flags.output) K.printObjects(k, [r.object], { single: true });
        else k.out(`${K.ref(r.def, meta(r.object).name)} ${r.action}${K.suffix(dry)}`);
      } catch (e) {
        if (!e || !e.kubectl) throw e;
        k.printErr(e.text);
        failed += 1;
      }
    }
    return failed ? 1 : 0;
  }

  // Minimal kustomize: resources, namespace, namePrefix, commonLabels/labels, images.
  function kustomizeItems(k, dir) {
    const base = dir.replace(/\/$/, '');
    const text = ['kustomization.yaml', 'kustomization.yml', 'Kustomization'].map((f) => k.readFile(base + '/' + f)).find((t) => t != null);
    if (text == null) throw K.fail(`unable to find one of 'kustomization.yaml', 'kustomization.yml' or 'Kustomization' in directory '${k.resolvePath(base)}'`);
    const kz = (KS.yaml.parse(text) || [])[0] || {};
    const items = [];
    (kz.resources || []).forEach((r) => K.readManifests(k, [/^https?:/.test(r) ? r : base + '/' + r], true).forEach((it) => items.push(it)));
    items.forEach(({ obj }) => {
      if (kz.namespace && obj.kind !== 'Namespace') obj.metadata.namespace = kz.namespace;
      if (kz.namePrefix) obj.metadata.name = kz.namePrefix + obj.metadata.name;
      const labels = Object.assign({}, kz.commonLabels || {}, ((kz.labels || [])[0] || {}).pairs || {});
      if (Object.keys(labels).length) obj.metadata.labels = Object.assign({}, obj.metadata.labels, labels);
      (kz.images || []).forEach((img) => {
        const spec = obj.kind ? podSpecOfSafe(obj) : null;
        ((spec && spec.containers) || []).forEach((c) => {
          if (c.image.split(':')[0] === img.name) c.image = (img.newName || img.name) + ':' + (img.newTag || c.image.split(':')[1] || 'latest');
        });
      });
    });
    return items;
  }
  function podSpecOfSafe(obj) { try { return podSpecOf(obj); } catch (e) { return null; } }
  K.kustomizeItems = kustomizeItems;
  K.podSpecOf = podSpecOf;

  K.define('apply', {
    short: 'Apply a configuration to a resource by file name or stdin',
    long: `Apply a configuration to a resource by file name or stdin. The resource name must be specified. This resource will be
created if it doesn't exist yet. To use 'apply', always create the resource initially with either 'apply' or 'create
--save-config'.

 JSON and YAML formats are accepted.

 Alpha Disclaimer: the --prune functionality is not yet complete. Do not use unless you are aware of what the current
state is. See https://issues.k8s.io/34274.`,
    example: `  # Apply the configuration in pod.json to a pod
  kubectl apply -f ./pod.json

  # Apply resources from a directory containing kustomization.yaml - e.g. dir/kustomization.yaml
  kubectl apply -k dir/

  # Apply the JSON passed into stdin to a pod
  cat pod.json | kubectl apply -f -

  # Apply the configuration from all files that end with '.json'
  kubectl apply -f '*.json'

  # Note: --prune is still in Alpha
  # Apply the configuration in manifest.yaml that matches label app=nginx and delete all other resources that are not in the file and match label app=nginx
  kubectl apply --prune -f manifest.yaml -l app=nginx`,
    use: 'apply (-f FILENAME | -k DIRECTORY)',
    flags: [FL.filename('that contains the configuration to apply'), FL.dryRun, FL.validate, FL.fieldManager('kubectl-client-side-apply'),
      F('cascade', 'string', 'background', 'Must be "background", "orphan", or "foreground". Selects the deletion cascading strategy for the dependents (e.g. Pods created by a ReplicationController). Defaults to background.', { noOpt: 'background' }),
      F('force', 'bool', false, 'If true, immediately remove resources from API and bypass graceful deletion. Note that immediate deletion of some resources may result in inconsistency or data loss and requires confirmation.'),
      F('force-conflicts', 'bool', false, 'If true, server-side apply will force the changes against conflicts.'),
      F('grace-period', 'int', -1, 'Period of time in seconds given to the resource to terminate gracefully. Ignored if negative. Set to 1 for immediate shutdown. Can only be set to 0 when --force is true (force deletion).'),
      F('overwrite', 'bool', true, 'Automatically resolve conflicts between the modified and live configuration by using values from the modified configuration'),
      F('prune', 'bool', false, 'Automatically delete resource objects, that do not appear in the configs and are created by either apply or create --save-config. Should be used with either -l or --all.'),
      FL.selector, FL.all('Select all resources in the namespace of the specified resource types.'), FL.record,
      F('server-side', 'bool', false, 'If true, apply runs in the server instead of the client.'),
      F('timeout', 'duration', '0s', 'The length of time to wait before giving up on a delete, zero means determine a timeout from the size of the object'),
      F('wait', 'bool', false, 'If true, wait for resources to be gone before returning. This waits for finalizers.')].concat(FL.output()),
    run: runApply,
  });

  K.define('apply view-last-applied', {
    short: 'View the latest last-applied-configuration annotations of a resource/object',
    long: 'View the latest last-applied-configuration annotations by type/name or file.',
    use: 'view-last-applied (TYPE [NAME | -l label] | TYPE/NAME | -f FILENAME)',
    flags: [FL.filename('that contains the last-applied-configuration annotations'), FL.selector, FL.all(),
      F('output', 'string', 'yaml', 'Output format. Must be one of (yaml, json)', { short: 'o' })],
    run(k) {
      const targets = targetList(k, k.args);
      targets.forEach((t) => {
        const obj = k.getObj(t.def, t.name, t.ns);
        const ann = (meta(obj).annotations || {})[LAST_APPLIED];
        if (ann == null) throw K.fail(`no last-applied-configuration annotation found on resource: ${t.name}`);
        const parsed = JSON.parse(ann);
        k.print(k.flags.output === 'json' ? K.toJSON(parsed) : K.toYAML(parsed));
      });
      return 0;
    },
  });

  // KubeSim.kubectl.applyText(world, yamlText, { namespace, dryRun, source }) -> string[] (+ .ok, .code, .errors, .warnings)
  K.applyText = function applyText(world, text, opts = {}) {
    const lines = [], errors = [], warnings = [];
    const ctx = {
      argv: ['kubectl', 'apply'], world, cluster: world.cluster, fs: world.fs, env: {}, cwd: '/home/student', isTTY: false,
      out: (x) => lines.push(typeof x === 'string' ? x : [].concat(x).map((s) => (s && s.t) || s).join('')),
      err: (x) => warnings.push(typeof x === 'string' ? x : [].concat(x).map((s) => (s && s.t) || s).join('')),
    };
    const k = new K.Invocation(ctx);
    k.flags = { namespace: opts.namespace || '' };
    k.set = { namespace: !!opts.namespace };
    k._user = opts.user || null;
    k.reachable = !!(world.cluster && world.cluster.started);
    k._ctxInfo = { name: '', context: {}, clusterName: '', userName: '', cluster: null, user: null, namespace: opts.namespace || '' };
    const source = opts.source || 'STDIN';
    let objs = [];
    try { objs = K.parseDocs(String(text), source); } catch (e) { errors.push(e.text || String(e)); }
    objs.forEach((obj) => {
      try {
        const r = applyOne(k, obj, source, opts.dryRun || null, false);
        lines.push(`${K.ref(r.def, meta(r.object).name)} ${r.action}${K.suffix(opts.dryRun)}`);
      } catch (e) {
        const msg = (e && e.text) || String((e && e.message) || e);
        errors.push(msg);
        lines.push(msg);
      }
    });
    if (errors.length && !lines.length) errors.forEach((e) => lines.push(e));
    const def = (name, value) => Object.defineProperty(lines, name, { value, enumerable: false });
    def('ok', errors.length === 0);
    def('code', errors.length ? 1 : 0);
    def('errors', errors);
    def('warnings', warnings.filter((w) => w));
    return lines;
  };

  /* ------------------------------------------------------------------ diff */

  function unifiedDiff(a, b, context = 3) {
    const n = a.length, m = b.length;
    const dp = [];
    for (let i = 0; i <= n; i += 1) dp.push(new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const ops = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { ops.push([' ', a[i], i, j]); i += 1; j += 1; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', a[i], i, j]); i += 1; }
      else { ops.push(['+', b[j], i, j]); j += 1; }
    }
    while (i < n) { ops.push(['-', a[i], i, j]); i += 1; }
    while (j < m) { ops.push(['+', b[j], i, j]); j += 1; }
    const changes = ops.map((o, idx) => (o[0] !== ' ' ? idx : -1)).filter((x) => x >= 0);
    if (!changes.length) return [];
    const hunks = [];
    let start = Math.max(0, changes[0] - context), end = Math.min(ops.length, changes[0] + context + 1);
    for (let c = 1; c < changes.length; c += 1) {
      if (changes[c] - context <= end) end = Math.min(ops.length, changes[c] + context + 1);
      else { hunks.push([start, end]); start = Math.max(0, changes[c] - context); end = Math.min(ops.length, changes[c] + context + 1); }
    }
    hunks.push([start, end]);
    const out = [];
    hunks.forEach(([s, e]) => {
      const slice = ops.slice(s, e);
      const aCount = slice.filter((o) => o[0] !== '+').length, bCount = slice.filter((o) => o[0] !== '-').length;
      const aStart = aCount ? slice.find((o) => o[0] !== '+')[2] + 1 : slice[0][2];
      const bStart = bCount ? slice.find((o) => o[0] !== '-')[3] + 1 : slice[0][3];
      const range = (st, cnt) => (cnt === 1 ? `${st}` : `${st},${cnt}`);
      out.push(`@@ -${range(aStart, aCount)} +${range(bStart, bCount)} @@`);
      slice.forEach((o) => out.push(o[0] + o[1]));
    });
    return out;
  }
  K.unifiedDiff = unifiedDiff;

  function diffClean(obj) {
    if (!obj) return null;
    const o = K.clone(obj);
    if (o.metadata) delete o.metadata.managedFields;
    return o;
  }
  function maskSecrets(live, merged) {
    if (!merged || merged.kind !== 'Secret') return;
    const a = (live && live.data) || {}, b = merged.data || {};
    Object.keys(Object.assign({}, a, b)).forEach((key) => {
      const same = a[key] === b[key];
      if (key in a) a[key] = same ? '***' : '*** (before)';
      if (key in b) b[key] = same ? '***' : '*** (after)';
    });
  }

  async function runDiff(k) {
    const files = k.flags.filename || [];
    if (!files.length && !k.flags.kustomize) throw K.fail('must specify one of -f and -k');
    const items = files.length ? K.readManifests(k, files, k.flags.recursive) : kustomizeItems(k, k.flags.kustomize);
    const stamp = new Date(k.now()).toISOString().replace('T', ' ').replace(/\.(\d{3})Z$/, '.$1' + String(k.pid).padStart(6, '0') + ' +0000');
    const liveDir = `/tmp/LIVE-${2000000000 + (k.pid * 7919) % 99999999}`;
    const mergedDir = `/tmp/MERGED-${3000000000 + (k.pid * 104729) % 99999999}`;
    let differences = 0;
    for (const { obj, source } of items) {
      const def = K.mapObject(k, obj, source);
      const o = convertLegacy(K.clone(obj));
      K.placeObject(k, def, o);
      const ns = def.namespaced === false ? null : meta(o).namespace;
      const liveRes = k.cluster.get(def.kind, ns, meta(o).name, k.opts());
      if (!liveRes.ok && liveRes.status.reason !== 'NotFound') throw retrievalError(def, o, source, liveRes.status);
      const merged = k.api(k.cluster.apply(o, k.opts({ dryRun: true })), { verb: liveRes.ok ? 'patching' : 'creating', file: source });
      const live = liveRes.ok ? diffClean(liveRes.object) : null;
      const after = diffClean(merged.object);
      maskSecrets(live, after);
      const a = live ? K.textLines(K.toYAML(live)) : [];
      const b = K.textLines(K.toYAML(after));
      const hunks = unifiedDiff(a, b);
      if (!hunks.length) continue;
      differences += 1;
      const file = `${def.group ? def.group + '.' : ''}${def.version}.${def.kind}.${ns || ''}.${meta(o).name}`;
      k.out(`diff -u -N ${liveDir}/${file} ${mergedDir}/${file}`);
      k.out(K.expandTabs(`--- ${liveDir}/${file}\t${live ? stamp : '1970-01-01 00:00:00.000000000 +0000'}`));
      k.out(K.expandTabs(`+++ ${mergedDir}/${file}\t${stamp}`));
      hunks.forEach((l) => k.out(l));
    }
    return differences ? 1 : 0;
  }

  K.define('diff', {
    short: 'Diff the live version against a would-be applied version',
    long: `Diff configurations specified by file name or stdin between the current online configuration, and the configuration as it
would be if applied.

 The output is always YAML.

 KUBECTL_EXTERNAL_DIFF environment variable can be used to select your own diff command. Users can use external commands
with params too, example: KUBECTL_EXTERNAL_DIFF="colordiff -N -u"

 By default, the "diff" command available in your path will be run with the "-u" (unified diff) and "-N" (treat absent
files as empty) options.

 Exit status: 0 No differences were found. 1 Differences were found. >1 Kubectl or diff failed with an error.

 Note: KUBECTL_EXTERNAL_DIFF, if used, is expected to follow that convention.`,
    example: '  # Diff resources included in pod.json\n  kubectl diff -f pod.json\n  \n  # Diff file read from stdin\n  cat service.yaml | kubectl diff -f -',
    use: 'diff -f FILENAME',
    flags: [FL.filename('contains the configuration to diff'), FL.fieldManager('kubectl-client-side-apply'), F('force-conflicts', 'bool', false, 'If true, server-side apply will force the changes against conflicts.'),
      F('concurrency', 'int', 1, 'Number of objects to process in parallel when diffing against the live version. Larger number = faster, but more memory, I/O and CPU over that shorter period of time.'),
      F('prune', 'bool', false, 'Include resources that would be deleted by pruning. Can be used with -l and default shows all resources would be pruned'),
      FL.selector, F('server-side', 'bool', false, 'If true, apply runs in the server instead of the client.'), F('show-managed-fields', 'bool', false, 'If true, include managed fields in the diff.')],
    async run(k) {
      try { return await runDiff(k); } catch (e) {
        if (e && e.kubectl && e.code === 1) e.code = 2;
        throw e;
      }
    },
  });

  /* --------------------------------------------------------------- replace */

  async function waitGone(k, list, timeoutMs) {
    const c = k.rawCluster;
    const r = await k.waitFor(() => list.every((t) => {
      const o = c.find(t.def.kind, t.ns, t.name);
      return !o || (t.uid && meta(o).uid !== t.uid);
    }), { timeoutMs, stepMs: 100 });
    return r;
  }
  K.waitGone = waitGone;

  async function runReplace(k) {
    const files = k.flags.filename || [];
    if (!files.length) throw K.fail('must specify --filename to replace');
    const dry = k.dryRun();
    const items = K.readManifests(k, files, k.flags.recursive);
    let failed = 0;
    for (const { obj, source } of items) {
      try {
        const def = K.mapObject(k, obj, source);
        K.placeObject(k, def, obj);
        const ns = def.namespaced === false ? null : meta(obj).namespace;
        if (k.flags.force) {
          const before = k.rawCluster.find(def.kind, ns, meta(obj).name);
          const del = k.cluster.delete(def.kind, ns, meta(obj).name, k.opts({ gracePeriodSeconds: k.flags['grace-period'] >= 0 ? k.flags['grace-period'] : undefined }));
          if (del.ok) {
            k.out(`${K.kindPrefix(def)} "${meta(obj).name}" deleted`);
            await waitGone(k, [{ def, ns, name: meta(obj).name, uid: before && meta(before).uid }], 60e3);
          } else if (del.status.reason !== 'NotFound') throw K.apiError(del.status);
          const res = k.api(k.cluster.create(obj, k.opts({ dryRun: dry === 'server' })), { verb: 'replacing', file: source });
          K.report(k, def, res.object, 'replaced', dry);
          continue;
        }
        if (dry === 'client') { K.report(k, def, obj, 'replaced', dry); continue; }
        const res = k.api(k.cluster.update(obj, k.opts({ dryRun: dry === 'server' })), { verb: 'replacing', file: source });
        K.report(k, def, res.object, 'replaced', dry);
      } catch (e) {
        if (!e || !e.kubectl) throw e;
        k.printErr(e.text);
        failed += 1;
      }
    }
    return failed ? 1 : 0;
  }
  K.define('replace', {
    short: 'Replace a resource by file name or stdin',
    long: `Replace a resource by file name or stdin.

 JSON and YAML formats are accepted. If replacing an existing resource, the complete resource spec must be provided. This
can be obtained by

        $ kubectl get TYPE NAME -o yaml`,
    example: `  # Replace a pod using the data in pod.json
  kubectl replace -f ./pod.json

  # Replace a pod based on the JSON passed into stdin
  cat pod.json | kubectl replace -f -

  # Force replace, delete and then re-create the resource
  kubectl replace --force -f ./pod.json`,
    use: 'replace -f FILENAME',
    flags: [FL.filename('to use to replace the resource.'), FL.dryRun, FL.validate, FL.fieldManager('kubectl-replace'), FL.saveConfig,
      F('cascade', 'string', 'background', 'Must be "background", "orphan", or "foreground".', { noOpt: 'background' }),
      F('force', 'bool', false, 'If true, immediately remove resources from API and bypass graceful deletion. Note that immediate deletion of some resources may result in inconsistency or data loss and requires confirmation.'),
      F('grace-period', 'int', -1, 'Period of time in seconds given to the resource to terminate gracefully. Ignored if negative. Set to 1 for immediate shutdown. Can only be set to 0 when --force is true (force deletion).'),
      F('timeout', 'duration', '0s', 'The length of time to wait before giving up on a delete, zero means determine a timeout from the size of the object'),
      F('wait', 'bool', false, 'If true, wait for resources to be gone before returning. This waits for finalizers.')].concat(FL.output()),
    run: runReplace,
  });

  /* ------------------------------------------------------------------ edit */

  const EDIT_HEADER = `# Please edit the object below. Lines beginning with a '#' will be ignored,
# and an empty file will abort the edit. If an error occurs while saving this file will be
# reopened with the relevant failures.
#
`;
  function mergePatch(from, to) {
    if (!from || typeof from !== 'object' || Array.isArray(from) || !to || typeof to !== 'object' || Array.isArray(to)) return K.clone(to);
    const patch = {};
    Object.keys(to).forEach((key) => {
      if (!(key in from)) patch[key] = K.clone(to[key]);
      else if (!K.deepEqual(from[key], to[key])) {
        patch[key] = from[key] && to[key] && typeof from[key] === 'object' && typeof to[key] === 'object' && !Array.isArray(from[key]) && !Array.isArray(to[key])
          ? mergePatch(from[key], to[key]) : K.clone(to[key]);
      }
    });
    Object.keys(from).forEach((key) => { if (!(key in to)) patch[key] = null; });
    return patch;
  }
  K.mergePatch = mergePatch;

  async function runEdit(k) {
    if (!k.args.length && !(k.flags.filename || []).length) throw K.fail('You must provide one or more resources by argument or filename.');
    const targets = targetList(k, k.args);
    for (const t of targets) {
      const live = k.getObj(t.def, t.name, t.ns);
      const original = K.clone(live);
      if (original.metadata) delete original.metadata.managedFields;
      const useJson = k.flags.output === 'json';
      const render = (o) => (useJson ? K.toJSON(o) + '\n' : K.toYAML(o));
      let content = EDIT_HEADER + render(original);
      const path = `/tmp/kubectl-edit-${1000000000 + (k.pid * 7919) % 899999999}.${useJson ? 'json' : 'yaml'}`;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const edited = typeof k.ctx.edit === 'function' ? await k.ctx.edit({ path, content, title: `${K.ref(t.def, t.name)}` }) : null;
        if (edited == null) { k.out('Edit cancelled, no changes made.'); break; }
        const body = String(edited).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
        if (!body.trim()) { k.out('Edit cancelled, saved file was empty.'); break; }
        let parsed;
        try { parsed = (/^\s*\{/.test(body) ? [JSON.parse(body)] : KS.yaml.parse(body))[0]; } catch (e) {
          content = `# ${String(e.message || e)}\n#\n` + body + '\n';
          continue;
        }
        if (K.deepEqual(parsed, original)) { k.out('Edit cancelled, no changes made.'); break; }
        const patch = mergePatch(original, parsed);
        delete patch.status;
        const res = k.cluster.patch(t.def.kind, t.ns, t.name, patch, 'merge', k.opts());
        (res.warnings || []).forEach((w) => k.warn(w));
        if (res.ok) { k.out(`${K.ref(t.def, t.name)} edited`); break; }
        const why = res.status.message || '';
        content = `# ${K.resourceRef(t.def)} "${t.name}" was not valid:\n# * ${why.replace(/^.*? is invalid: /, '')}\n#\n` + body + '\n';
        if (attempt === 9) throw K.apiError(res.status);
      }
    }
    return 0;
  }
  K.define('edit', {
    short: 'Edit a resource on the server',
    long: `Edit a resource from the default editor.

 The edit command allows you to directly edit any API resource you can retrieve via the command-line tools. It will open
the editor defined by your KUBE_EDITOR, or EDITOR environment variables, or fall back to 'vi' for Linux or 'notepad' for
Windows. When attempting to open the editor, it will first attempt to use the shell that has been defined in the 'SHELL'
environment variable. If this is not defined, the default shell will be used, which is '/bin/bash' for Linux or 'cmd' for
Windows.

 You can edit multiple objects, although changes are applied one at a time. The command accepts file names as well as
command-line arguments, although the files you point to must be previously saved versions of resources.

 Editing is done with the API version used to fetch the resource. To edit using a specific API version, fully-qualify the
resource, version, and group.

 The default format is YAML. To edit in JSON, specify "-o json".

 In the event an error occurs while updating, a temporary file will be created on disk that contains your unapplied
changes. The most common error when updating a resource is another editor changing the resource on the server. When this
occurs, you will have to apply your changes to the newer version of the resource, or update your temporary saved copy to
include the latest resource version.`,
    example: `  # Edit the service named 'registry'
  kubectl edit svc/registry

  # Use an alternative editor
  KUBE_EDITOR="nano" kubectl edit svc/registry

  # Edit the job 'myjob' in JSON using the v1 API format
  kubectl edit job.v1.batch/myjob -o json

  # Edit the deployment 'mydeployment' in YAML and save the modified config in its annotation
  kubectl edit deployment/mydeployment -o yaml --save-config`,
    use: 'edit (RESOURCE/NAME | -f FILENAME)',
    flags: [FL.filename('to use to edit the resource'), FL.saveConfig, FL.validate, FL.fieldManager('kubectl-edit'),
      F('output-patch', 'bool', false, 'Output the patch if the resource is edited.'),
      F('subresource', 'string', '', 'If specified, edit will operate on the subresource of the requested object. Must be one of [status]. This flag is beta and may change in the future.'),
      F('windows-line-endings', 'bool', false, 'Defaults to the line ending native to your platform.')].concat(FL.output()),
    run: runEdit,
  });

  /* ----------------------------------------------------------------- patch */

  async function runPatch(k) {
    const type = k.flags.type || 'strategic';
    if (!['json', 'merge', 'strategic'].includes(type)) throw K.fail(`--type must be one of [json merge strategic], not "${type}"`);
    let text = k.flags.patch;
    if (k.flags['patch-file']) {
      text = k.readFile(k.flags['patch-file']);
      if (text == null) throw K.fail(`unable to read patch file: open ${k.flags['patch-file']}: no such file or directory`);
    }
    if (!text) throw K.fail('must specify --patch or --patch-file containing the contents of the patch');
    let patch;
    try { patch = JSON.parse(text); } catch (e) {
      try { patch = KS.yaml.parse(text)[0]; } catch (e2) { throw K.fail(`unable to parse "${text}": ${String(e2.message || e2)}`); }
    }
    if (type === 'json' && !Array.isArray(patch)) throw K.fail(`unable to parse "${text}": json: cannot unmarshal object into Go value of type jsonpatch.Patch`);
    if (!k.args.length && !(k.flags.filename || []).length) throw K.usageError(k, 'You must provide one or more resources by argument or filename.');
    const dry = k.dryRun();
    for (const t of targetList(k, k.args)) {
      const before = k.getObj(t.def, t.name, t.ns);
      const res = k.api(k.cluster.patch(t.def.kind, t.ns, t.name, K.clone(patch), type, k.opts({ dryRun: !!dry })));
      const a = K.clone(before), b = K.clone(res.object);
      [a, b].forEach((o) => { if (o.metadata) { delete o.metadata.managedFields; delete o.metadata.resourceVersion; delete o.metadata.generation; } });
      const unchanged = K.deepEqual(a, b);
      if (k.flags.output) K.printObjects(k, [res.object], { single: true });
      else k.out(`${K.ref(t.def, t.name)} patched${unchanged ? ' (no change)' : ''}${K.suffix(dry)}`);
    }
    return 0;
  }
  K.define('patch', {
    short: 'Update fields of a resource',
    long: `Update fields of a resource using strategic merge patch, a JSON merge patch, or a JSON patch.

 JSON and YAML formats are accepted.

 Note: Strategic merge patch is not supported for custom resources.`,
    example: `  # Partially update a node using a strategic merge patch, specifying the patch as JSON
  kubectl patch node k8s-node-1 -p '{"spec":{"unschedulable":true}}'

  # Partially update a node using a strategic merge patch, specifying the patch as YAML
  kubectl patch node k8s-node-1 -p $'spec:\\n unschedulable: true'

  # Partially update a node identified by the type and name specified in "node.json" using strategic merge patch
  kubectl patch -f node.json -p '{"spec":{"unschedulable":true}}'

  # Update a container's image; spec.containers[*].name is required because it's a merge key
  kubectl patch pod valid-pod -p '{"spec":{"containers":[{"name":"kubernetes-serve-hostname","image":"new image"}]}}'

  # Update a container's image using a JSON patch with positional arrays
  kubectl patch pod valid-pod --type='json' -p='[{"op": "replace", "path": "/spec/containers/0/image", "value":"new image"}]'

  # Update a deployment's replicas through the 'scale' subresource using a merge patch
  kubectl patch deployment nginx-deployment --subresource='scale' --type='merge' -p '{"spec":{"replicas":2}}'`,
    use: 'patch (-f FILENAME | TYPE NAME) [-p PATCH|--patch-file FILE]',
    flags: [FL.filename('identifying the resource to update'), FL.dryRun, FL.fieldManager('kubectl-patch'),
      F('local', 'bool', false, 'If true, patch will operate on the content of the file, not the server-side resource.'),
      F('patch', 'string', '', 'The patch to be applied to the resource JSON file.', { short: 'p' }),
      F('patch-file', 'string', '', 'A file containing a patch to be applied to the resource.'),
      F('subresource', 'string', '', 'If specified, patch will operate on the subresource of the requested object. Must be one of [status scale]. This flag is beta and may change in the future.'),
      F('type', 'string', 'strategic', 'The type of patch being provided; one of [json merge strategic]'), FL.record].concat(FL.output()),
    run: runPatch,
  });

  /* ---------------------------------------------------------------- delete */

  const DELETE_NO_ARGS = `error: You must provide one or more resources by argument or filename.
Example resource specifications include:
   '-f rsrc.yaml'
   '--filename=rsrc.json'
   '<resource> <name>'
   '<resource>'`;

  async function runDelete(k) {
    const f = k.flags;
    if (!k.args.length && !(f.filename || []).length && !f.kustomize) throw K.raw(DELETE_NO_ARGS);
    if (f.all && f.selector) throw K.fail(`cannot set --all and --selector at the same time`);
    const dry = k.dryRun();
    let grace = f['grace-period'];
    if (f.now) { if (grace !== -1) throw K.fail('--now and --grace-period cannot be specified together'); grace = 1; }
    if (grace === 0 && !f.force) grace = 1;
    if (f.force && grace < 0) grace = 0;
    if (f.force && grace === 0) k.warn('Immediate deletion does not wait for confirmation that the running resource has been terminated. The resource may continue to run on the cluster indefinitely.');
    let targets;
    if ((f.filename || []).length || f.kustomize) {
      const items = (f.filename || []).length ? K.readManifests(k, f.filename, f.recursive) : kustomizeItems(k, f.kustomize);
      targets = items.map(({ obj, source }) => { const def = K.mapObject(k, obj, source); return { def, ns: nsOf(def, k, obj), name: meta(obj).name, source }; });
    } else {
      const parsed = K.parseTargets(k, k.args);
      targets = [];
      for (const { def, names } of parsed) {
        if (names.length) { names.forEach((name) => targets.push({ def, ns: nsOf(def, k), name })); continue; }
        if (!f.all && !f.selector && !f['field-selector']) throw K.fail('resource(s) were provided, but no name was specified');
        const res = k.api(k.cluster.list(def.kind, k.opts({ namespace: def.namespaced === false || f['all-namespaces'] ? null : k.namespace, labelSelector: f.selector || undefined, fieldSelector: f['field-selector'] || undefined })));
        K.sortItems(res.items || []).forEach((o) => targets.push({ def, ns: meta(o).namespace || null, name: meta(o).name }));
      }
      if (!targets.length) { k.out('No resources found'); return 0; }
    }
    const deleted = [];
    let failed = 0;
    const opts = k.opts({ dryRun: !!dry });
    if (grace >= 0) opts.gracePeriodSeconds = grace;
    if (f.cascade && f.cascade !== 'background') opts.propagationPolicy = f.cascade === 'orphan' ? 'Orphan' : 'Foreground';
    for (const t of targets) {
      const before = k.rawCluster.find(t.def.kind, t.ns, t.name);
      const res = dry === 'client' ? (before ? { ok: true } : { ok: false, status: { reason: 'NotFound', message: `${K.resourceRef(t.def)} "${t.name}" not found` } })
        : k.cluster.delete(t.def.kind, t.ns, t.name, opts);
      (res.warnings || []).forEach((w) => k.warn(w));
      if (!res.ok) {
        if (res.status.reason === 'NotFound' && f['ignore-not-found']) continue;
        k.printErr(K.formatApiError(res.status, t.source ? { verb: 'deleting', file: t.source } : null));
        failed += 1;
        continue;
      }
      if (f.output === 'name') k.out(`${K.ref(t.def, t.name)}`);
      else {
        const op = (grace === 0 ? 'force deleted' : 'deleted') + K.suffix(dry);
        k.out(t.def.namespaced === false ? `${K.kindPrefix(t.def)} "${t.name}" ${op}` : `${K.kindPrefix(t.def)} "${t.name}" ${op} from ${t.ns} namespace`);
      }
      deleted.push(Object.assign({ uid: before && meta(before).uid }, t));
    }
    if (deleted.length && f.wait && !dry) {
      const r = await waitGone(k, deleted, K.parseGoDuration(f.timeout) || 0);
      if (r === null) {
        const left = deleted.find((t) => k.rawCluster.find(t.def.kind, t.ns, t.name));
        throw K.fail(`timed out waiting for the condition on ${left ? K.resourceRef(left.def) + '/' + left.name : 'resources'}`);
      }
      if (r === 'interrupted') return 130;
    }
    return failed ? 1 : 0;
  }
  K.define('delete', {
    short: 'Delete resources by file names, stdin, resources and names, or by resources and label selector',
    long: `Delete resources by file names, stdin, resources and names, or by resources and label selector.

 JSON and YAML formats are accepted. Only one type of argument may be specified: file names, resources and names, or
resources and label selector.

 Some resources, such as pods, support graceful deletion. These resources define a default period before they are
forcibly terminated (the grace period) but you may override that value with the --grace-period flag, or pass --now to
set a grace-period of 1. Because these resources often represent entities in the cluster, deletion may not be
acknowledged immediately. If the node hosting a pod is down or cannot reach the API server, termination may take
significantly longer than the grace period. To force delete a resource, you must specify the --force flag. Note: only a
subset of resources support graceful deletion. In absence of the support, the --grace-period flag is ignored.

 IMPORTANT: Force deleting pods does not wait for confirmation that the pod's processes have been terminated, which can
leave those processes running until the node detects the deletion and completes graceful deletion. If your processes use
shared storage or talk to a remote API and depend on the name of the pod to identify themselves, force deleting those
pods may result in multiple processes running on different machines using the same identification which may lead to
data corruption or inconsistency. Only force delete pods when you are sure the pod is terminated, or if your application
can tolerate multiple copies of the same pod running at once. Also, if you force delete pods, the scheduler may place
new pods on those nodes before the node has released those resources and causing those pods to be evicted immediately.

 Note that the delete command does NOT do resource version checks, so if someone submits an update to a resource right
when you submit a delete, their update will be lost along with the rest of the resource.

 After a CustomResourceDefinition is deleted, invalidation of discovery cache may take up to 6 hours. If you don't want
to wait, you might want to run "kubectl api-resources" to refresh the discovery cache.`,
    example: `  # Delete a pod using the type and name specified in pod.json
  kubectl delete -f ./pod.json

  # Delete resources from a directory containing kustomization.yaml - e.g. dir/kustomization.yaml
  kubectl delete -k dir

  # Delete resources from all files that end with '.json'
  kubectl delete -f '*.json'

  # Delete a pod based on the type and name in the JSON passed into stdin
  cat pod.json | kubectl delete -f -

  # Delete pods and services with same names "baz" and "foo"
  kubectl delete pod,service baz foo

  # Delete pods and services with label name=myLabel
  kubectl delete pods,services -l name=myLabel

  # Delete a pod with minimal delay
  kubectl delete pod foo --now

  # Force delete a pod on a dead node
  kubectl delete pod foo --force

  # Delete all pods
  kubectl delete pods --all

  # Delete all pods only if the user confirms the deletion
  kubectl delete pods --all --interactive`,
    use: 'delete ([-f FILENAME] | [-k DIRECTORY] | TYPE [(NAME | -l label | --all)])',
    flags: [FL.all('Delete all resources, in the namespace of the specified resource types.'), FL.allNamespaces,
      F('cascade', 'string', 'background', 'Must be "background", "orphan", or "foreground". Selects the deletion cascading strategy for the dependents (e.g. Pods created by a ReplicationController). Defaults to background.', { noOpt: 'background' }),
      FL.dryRun, FL.fieldSelector, FL.filename('containing the resource to delete.'),
      F('force', 'bool', false, 'If true, immediately remove resources from API and bypass graceful deletion. Note that immediate deletion of some resources may result in inconsistency or data loss and requires confirmation.'),
      F('grace-period', 'int', -1, 'Period of time in seconds given to the resource to terminate gracefully. Ignored if negative. Set to 1 for immediate shutdown. Can only be set to 0 when --force is true (force deletion).'),
      F('ignore-not-found', 'bool', false, 'Treat "resource not found" as a successful delete. Defaults to "true" when --all is specified.'),
      F('interactive', 'bool', false, 'If true, delete resource only when user confirms.', { short: 'i' }),
      F('now', 'bool', false, 'If true, resources are signaled for immediate shutdown (same as --grace-period=1).'),
      F('output', 'string', '', 'Output mode. Use "-o name" for shorter output (resource/name).', { short: 'o' }),
      F('raw', 'string', '', 'Raw URI to DELETE to the server.  Uses the transport specified by the kubeconfig file.'), FL.selector,
      F('timeout', 'duration', '0s', 'The length of time to wait before giving up on a delete, zero means determine a timeout from the size of the object'),
      F('wait', 'bool', true, 'If true, wait for resources to be gone before returning. This waits for finalizers.')],
    run: runDelete,
  });

  /* ------------------------------------------------------------------- run */

  function podObject(k, name) {
    const f = k.flags;
    const labels = f.labels ? parseKeyValues(f.labels, 'label') : { run: name };
    const c = { image: f.image, name, resources: {} };
    if (f.port) c.ports = [{ containerPort: parseInt(f.port, 10) }];
    const env = (f.env || []).map((kv) => { const i = kv.indexOf('='); return i < 0 ? { name: kv } : { name: kv.slice(0, i), value: kv.slice(i + 1) }; });
    if (env.length) c.env = env;
    const cmd = (k.dash || []).length ? k.dash.slice() : k.args.slice(1);
    if (cmd.length) { if (f.command) c.command = cmd; else c.args = cmd; }
    if (f['image-pull-policy']) c.imagePullPolicy = f['image-pull-policy'];
    if (f.stdin) { c.stdin = true; c.stdinOnce = !f.leave; }
    if (f.tty) c.tty = true;
    const m = baseMeta(k, name, { labels });
    const ann = {};
    (f.annotations || []).forEach((a) => { const i = a.indexOf('='); if (i > 0) ann[a.slice(0, i)] = a.slice(i + 1); });
    if (Object.keys(ann).length) m.annotations = ann;
    let pod = { apiVersion: 'v1', kind: 'Pod', metadata: m, spec: { containers: [c], dnsPolicy: 'ClusterFirst', restartPolicy: f.restart }, status: {} };
    if (f.privileged) c.securityContext = { privileged: true };
    if (f.overrides) {
      let ov;
      try { ov = JSON.parse(f.overrides); } catch (e) { throw K.fail(`error unmarshaling JSON: ${e.message}`); }
      pod = KS.util.merge ? KS.util.merge(pod, ov) : Object.assign(pod, ov);
    }
    return pod;
  }

  function isShellArgv(argv) {
    if (!argv || !argv.length) return true;
    const base = String(argv[0]).split('/').pop();
    return ['sh', 'bash', 'ash', 'zsh', 'dash'].includes(base) && argv.slice(1).every((a) => /^-[il]+$/.test(a));
  }

  async function attachToPod(k, pod, opts) {
    const c = k.rawCluster, ns = meta(pod).namespace, name = meta(pod).name;
    const timeout = K.parseGoDuration(k.flags['pod-running-timeout']) || 60e3;
    const state = await k.waitFor(() => {
      const p = c.find('Pod', ns, name);
      if (!p) return 'gone';
      const cs = ((p.status || {}).containerStatuses || [])[0];
      if (cs && cs.state && cs.state.running) return 'running';
      if (['Succeeded', 'Failed'].includes((p.status || {}).phase) || (cs && cs.state && cs.state.terminated)) return 'done';
      return null;
    }, { timeoutMs: timeout, stepMs: 100 });
    if (state === null) throw K.fail('timed out waiting for the condition');
    if (state === 'interrupted') return 130;
    if (state === 'gone') throw K.raw(`Error from server (NotFound): pods "${name}" not found`);
    const argv = (k.dash || []).length ? k.dash.slice() : (k.args.slice(1).length ? k.args.slice(1) : null);
    let code = 0;
    if (state === 'running' && k.ctx.session && typeof k.ctx.session.execInContainer === 'function') {
      if (opts.tty && opts.stdin) k.err("If you don't see a command prompt, try pressing enter.");
      code = await k.ctx.session.execInContainer({ namespace: ns, pod: name, container: name }, argv, { interactive: !!opts.stdin, tty: !!opts.tty });
      if (isShellArgv(argv) && opts.tty && !opts.rm && k.flags.restart === 'Always') {
        k.out(`Session ended, resume using 'kubectl attach ${name} -c ${name} -i -t' command when the pod is running`);
      }
    } else {
      const logs = c.logs(ns, name, { container: name });
      if (logs && logs.ok) logs.lines.forEach((l) => k.out(l));
      const p = c.find('Pod', ns, name);
      const cs = p && ((p.status || {}).containerStatuses || [])[0];
      code = (cs && cs.state && cs.state.terminated && cs.state.terminated.exitCode) || 0;
    }
    if (opts.rm) {
      const del = c.delete('Pod', ns, name, k.opts({}));
      if (del.ok) k.out(`pod "${name}" deleted from ${ns} namespace`);
    }
    return code;
  }

  async function runRun(k) {
    const f = k.flags;
    if (!f.image) throw K.fail('required flag(s) "image" not set');
    const name = k.args[0];
    if (!name) throw K.usageError(k, 'NAME is required for run');
    if (!['Always', 'OnFailure', 'Never'].includes(f.restart)) throw K.fail(`invalid restart policy: ${f.restart}`);
    if (f.tty && !f.stdin) throw K.fail('-i/--stdin is required for containers with -t/--tty=true');
    const attach = f.attach || f.stdin;
    if (f.rm && !attach) throw K.fail('--rm should only be used for attached containers');
    if (f.expose && !f.port) throw K.fail('--port must be set when exposing a service');
    const dry = k.dryRun();
    if (attach && dry) throw K.fail("--dry-run=[server|client] can't be used with attached containers options (--attach, --stdin, or --tty)");
    const pod = podObject(k, name);
    let svc = null;
    if (f.expose) {
      svc = { apiVersion: 'v1', kind: 'Service', metadata: baseMeta(k, name), spec: { ports: [{ port: parseInt(f.port, 10), protocol: 'TCP', targetPort: parseInt(f.port, 10) }], selector: Object.assign({}, pod.metadata.labels) }, status: { loadBalancer: {} } };
    }
    if (dry === 'client') {
      if (f.output) return K.printObjects(k, svc ? [svc, pod] : [pod], { single: !svc });
      if (svc) k.out(`service/${name} created (dry run)`);
      k.out(`pod/${name} created (dry run)`);
      return 0;
    }
    const podDef = k.kind('pods');
    if (svc) {
      const sdef = k.kind('services');
      const s = forServer(svc);
      K.placeObject(k, sdef, s);
      const r = k.api(k.cluster.create(s, k.opts({ dryRun: dry === 'server' })));
      if (!attach) K.report(k, sdef, r.object, 'created', dry);
    }
    const p = forServer(pod);
    K.placeObject(k, podDef, p);
    const res = k.api(k.cluster.create(p, k.opts({ dryRun: dry === 'server' })));
    if (!attach) return K.report(k, podDef, res.object, 'created', dry);
    return attachToPod(k, res.object, { stdin: f.stdin, tty: f.tty, rm: f.rm });
  }

  K.define('run', {
    short: 'Run a particular image on the cluster',
    long: 'Create and run a particular image in a pod.',
    example: `  # Start a nginx pod
  kubectl run nginx --image=nginx

  # Start a hazelcast pod and let the container expose port 5701
  kubectl run hazelcast --image=hazelcast/hazelcast --port=5701

  # Start a hazelcast pod and set environment variables "DNS_DOMAIN=cluster" and "POD_NAMESPACE=default" in the container
  kubectl run hazelcast --image=hazelcast/hazelcast --env="DNS_DOMAIN=cluster" --env="POD_NAMESPACE=default"

  # Start a hazelcast pod and set labels "app=hazelcast" and "env=prod" in the container
  kubectl run hazelcast --image=hazelcast/hazelcast --labels="app=hazelcast,env=prod"

  # Dry run; print the corresponding API objects without creating them
  kubectl run nginx --image=nginx --dry-run=client

  # Start a nginx pod, but overload the spec with a partial set of values parsed from JSON
  kubectl run nginx --image=nginx --overrides='{ "apiVersion": "v1", "spec": { ... } }'

  # Start a busybox pod and keep it in the foreground, don't restart it if it exits
  kubectl run -i -t busybox --image=busybox --restart=Never

  # Start the nginx pod using the default command, but use custom arguments (arg1 .. argN) for that command
  kubectl run nginx --image=nginx -- <arg1> <arg2> ... <argN>

  # Start the nginx pod using a different command and custom arguments
  kubectl run nginx --image=nginx --command -- <cmd> <arg1> ... <argN>`,
    use: 'run NAME --image=image [--env="key=value"] [--port=port] [--dry-run=server|client] [--overrides=inline-json] [--command] -- [COMMAND] [args...]',
    flags: [F('annotations', 'strings', [], 'Annotations to apply to the pod.'),
      F('attach', 'bool', false, 'If true, wait for the Pod to start running, and then attach to the Pod as if \'kubectl attach ...\' were called.  Default false, unless \'-i/--stdin\' is set, in which case the default is true. With \'--restart=Never\' the exit code of the container process is returned.'),
      F('cascade', 'string', 'background', 'Must be "background", "orphan", or "foreground".', { noOpt: 'background' }),
      F('command', 'bool', false, 'If true and extra arguments are present, use them as the \'command\' field in the container, rather than the \'args\' field which is the default.'),
      FL.dryRun, F('env', 'strings', [], 'Environment variables to set in the container.'),
      F('expose', 'bool', false, 'If true, create a ClusterIP service associated with the pod.  Requires `--port`.'),
      FL.fieldManager('kubectl-run'), FL.filename('to use to replace the resource.'),
      F('force', 'bool', false, 'If true, immediately remove resources from API and bypass graceful deletion.'),
      F('grace-period', 'int', -1, 'Period of time in seconds given to the resource to terminate gracefully. Ignored if negative.'),
      F('image', 'string', '', 'The image for the container to run.'),
      F('image-pull-policy', 'string', '', 'The image pull policy for the container.  If left empty, this value will not be specified by the client and defaulted by the server.'),
      F('labels', 'string', '', 'Comma separated labels to apply to the pod. Will override previous values.', { short: 'l' }),
      F('leave-stdin-open', 'bool', false, 'If the pod is started in interactive mode or with stdin, leave stdin open after the first attach completes.', { short: 'leave' }),
      F('override-type', 'string', 'merge', 'The method used to override the generated object: json, merge, or strategic.'),
      F('overrides', 'string', '', 'An inline JSON override for the generated object. If this is non-empty, it is used to override the generated object. Requires that the object supply a valid apiVersion field.'),
      F('pod-running-timeout', 'duration', '1m0s', 'The length of time (like 5s, 2m, or 3h, higher than zero) to wait until at least one pod is running'),
      F('port', 'string', '', 'The port that this container exposes.'),
      F('privileged', 'bool', false, 'If true, run the container in privileged mode.'),
      F('quiet', 'bool', false, 'If true, suppress prompt messages.', { short: 'q' }),
      F('restart', 'string', 'Always', 'The restart policy for this Pod.  Legal values [Always, OnFailure, Never].'),
      F('rm', 'bool', false, 'If true, delete the pod after it exits.  Only valid when attaching to the container, e.g. with \'--attach\' or with \'-i/--stdin\'.'),
      FL.saveConfig, F('stdin', 'bool', false, 'Keep stdin open on the container in the pod, even if nothing is attached.', { short: 'i' }),
      F('timeout', 'duration', '0s', 'The length of time to wait before giving up on a delete, zero means determine a timeout from the size of the object'),
      F('tty', 'bool', false, 'Allocate a TTY for the container in the pod.', { short: 't' }),
      F('wait', 'bool', false, 'If true, wait for resources to be gone before returning. This waits for finalizers.')].concat(FL.output()),
    run: runRun,
  });

  /* ---------------------------------------------------------------- expose */

  function selectorFor(obj) {
    switch (obj.kind) {
      case 'Pod': return meta(obj).labels || {};
      case 'Service': return (obj.spec && obj.spec.selector) || {};
      case 'ReplicationController': return (obj.spec && obj.spec.selector) || {};
      case 'Deployment': case 'ReplicaSet': {
        const sel = obj.spec.selector || {};
        if ((sel.matchExpressions || []).length) throw K.fail(`couldn't convert expressions - "${K.selectorString(sel)}" to map-based selector format`);
        return sel.matchLabels || {};
      }
      default: throw K.fail(`cannot expose a ${obj.kind}.${(obj.apiVersion || '').includes('/') ? obj.apiVersion.split('/')[0] : ''}`.replace(/\.$/, ''));
    }
  }
  function portsFor(obj) {
    if (obj.kind === 'Service') return ((obj.spec && obj.spec.ports) || []).map((p) => ({ port: p.port, protocol: p.protocol || 'TCP' }));
    const spec = obj.kind === 'Pod' ? obj.spec : obj.spec && obj.spec.template && obj.spec.template.spec;
    const out = [];
    ((spec && spec.containers) || []).forEach((c) => (c.ports || []).forEach((p) => out.push({ port: p.containerPort, protocol: p.protocol || 'TCP' })));
    return out;
  }

  async function runExpose(k) {
    const f = k.flags;
    if (!k.args.length && !(f.filename || []).length) throw K.usageError(k, 'You must provide one or more resources by argument or filename.');
    const dry = k.dryRun();
    for (const t of targetList(k, k.args)) {
      const obj = k.getObj(t.def, t.name, t.ns);
      const selector = f.selector ? parseKeyValues(f.selector, 'selector') : selectorFor(obj);
      if (!Object.keys(selector).length) {
        throw K.fail(`couldn't retrieve selectors via --selector flag or introspection: the ${obj.kind.toLowerCase()} has no labels and cannot be exposed`);
      }
      let ports;
      if (f.port) ports = [{ port: parseInt(f.port, 10), protocol: f.protocol || 'TCP' }];
      else ports = portsFor(obj);
      if (!ports.length && f.type !== 'ExternalName') throw K.fail("couldn't find port via --port flag or introspection");
      const svcPorts = ports.map((p, i) => {
        const sp = { port: p.port, protocol: f.protocol || p.protocol, targetPort: f['target-port'] ? intOrString(f['target-port']) : p.port };
        if (ports.length > 1) sp.name = `port-${i + 1}`;
        return sp;
      });
      const name = f.name || t.name;
      const labels = f.labels ? parseKeyValues(f.labels, 'label') : (meta(obj).labels || null);
      const svc = { apiVersion: 'v1', kind: 'Service', metadata: baseMeta(k, name, labels && Object.keys(labels).length ? { labels: K.clone(labels) } : {}), spec: { ports: svcPorts, selector: K.clone(selector) }, status: { loadBalancer: {} } };
      if (f.type) svc.spec.type = f.type;
      if (f['cluster-ip']) svc.spec.clusterIP = f['cluster-ip'];
      if (f['external-ip']) svc.spec.externalIPs = [f['external-ip']];
      if (f['load-balancer-ip']) svc.spec.loadBalancerIP = f['load-balancer-ip'];
      if (f['session-affinity']) svc.spec.sessionAffinity = f['session-affinity'];
      if (dry === 'client') {
        if (f.output) K.printObjects(k, [svc], { single: true }); else k.out(`service/${name} exposed (dry run)`);
        continue;
      }
      const sdef = k.kind('services');
      const send = forServer(svc);
      K.placeObject(k, sdef, send);
      if (!send.metadata.namespace || k.nsExplicit === false) send.metadata.namespace = t.ns || k.namespace;
      const res = k.api(k.cluster.create(send, k.opts({ dryRun: dry === 'server' })));
      K.report(k, sdef, res.object, 'exposed', dry);
    }
    return 0;
  }
  K.define('expose', {
    short: 'Take a replication controller, service, deployment or pod and expose it as a new Kubernetes service',
    long: `Expose a resource as a new Kubernetes service.

 Looks up a deployment, service, replica set, replication controller or pod by name and uses the selector for that
resource as the selector for a new service on the specified port. A deployment or replica set will be exposed as a
service only if its selector is convertible to a selector that service supports, i.e. when the selector contains only
the matchLabels component. Note that if no port is specified via --port and the exposed resource has multiple ports, all
will be re-used by the new service. Also if no labels are specified, the new service will re-use the labels from the
resource it exposes.

 Possible resources include (case insensitive):

 pod (po), service (svc), replicationcontroller (rc), deployment (deploy), replicaset (rs)`,
    example: `  # Create a service for a replicated nginx, which serves on port 80 and connects to the containers on port 8000
  kubectl expose rc nginx --port=80 --target-port=8000

  # Create a service for a replication controller identified by type and name specified in "nginx-controller.yaml", which serves on port 80 and connects to the containers on port 8000
  kubectl expose -f nginx-controller.yaml --port=80 --target-port=8000

  # Create a service for a pod valid-pod, which serves on port 444 with the name "frontend"
  kubectl expose pod valid-pod --port=444 --name=frontend

  # Create a second service based on the above service, exposing the container port 8443 as port 443 with the name "nginx-https"
  kubectl expose service nginx --port=443 --target-port=8443 --name=nginx-https

  # Create a service for a replicated streaming application on port 4100 balancing UDP traffic and named 'video-stream'.
  kubectl expose rc streamer --port=4100 --protocol=UDP --name=video-stream

  # Create a service for a replicated nginx using replica set, which serves on port 80 and connects to the containers on port 8000
  kubectl expose rs nginx --port=80 --target-port=8000

  # Create a service for an nginx deployment, which serves on port 80 and connects to the containers on port 8000
  kubectl expose deployment nginx --port=80 --target-port=8000`,
    use: 'expose (-f FILENAME | TYPE NAME) [--port=port] [--protocol=TCP|UDP|SCTP] [--target-port=number-or-name] [--name=name] [--external-ip=external-ip-of-service] [--type=type]',
    flags: [F('cluster-ip', 'string', '', 'ClusterIP to be assigned to the service. Leave empty to auto-allocate, or set to \'None\' to create a headless service.'),
      FL.dryRun, F('external-ip', 'string', '', 'Additional external IP address (not managed by Kubernetes) to accept for the service. If this IP is routed to a node, the service can be accessed by this IP in addition to its generated service IP.'),
      FL.fieldManager('kubectl-expose'), FL.filename('identifying the resource to expose a service'),
      F('labels', 'string', '', 'Labels to apply to the service created by this call.', { short: 'l' }),
      F('load-balancer-ip', 'string', '', 'IP to assign to the LoadBalancer. If empty, an ephemeral IP will be created and used (cloud-provider specific).'),
      F('name', 'string', '', 'The name for the newly created object.'),
      F('override-type', 'string', 'merge', 'The method used to override the generated object: json, merge, or strategic.'),
      F('overrides', 'string', '', 'An inline JSON override for the generated object.'),
      F('port', 'string', '', 'The port that the service should serve on. Copied from the resource being exposed, if unspecified'),
      F('protocol', 'string', '', 'The network protocol for the service to be created. Default is \'TCP\'.'), FL.record, FL.saveConfig,
      F('selector', 'string', '', 'A label selector to use for this service. Only equality-based selector requirements are supported. If empty (the default) infer the selector from the replication controller or replica set.)'),
      F('session-affinity', 'string', '', 'If non-empty, set the session affinity for the service to this; legal values: \'None\', \'ClientIP\''),
      F('target-port', 'string', '', 'Name or number for the port on the container that the service should direct traffic to. Optional.'),
      F('type', 'string', '', 'Type for this service: ClusterIP, NodePort, LoadBalancer, or ExternalName. Default is \'ClusterIP\'.')].concat(FL.output()),
    run: runExpose,
  });

  /* ----------------------------------------------------------------- scale */

  const SCALABLE = ['Deployment', 'ReplicaSet', 'StatefulSet', 'ReplicationController'];
  async function runScale(k) {
    const f = k.flags;
    if (f.replicas < 0) throw K.fail('The --replicas=COUNT flag is required, and COUNT must be greater than or equal to 0');
    if (!k.args.length && !(f.filename || []).length) throw K.usageError(k, 'You must provide one or more resources by argument or filename.');
    const dry = k.dryRun();
    const targets = targetList(k, k.args);
    if (!targets.length) throw K.fail('no objects passed to scale');
    for (const t of targets) {
      if (!SCALABLE.includes(t.def.kind) && !(t.def.subresources && t.def.subresources.scale)) {
        throw K.raw('Error from server (NotFound): the server could not find the requested resource');
      }
      const r = mutate(k, t, (obj) => {
        if (f['current-replicas'] >= 0 && (obj.spec.replicas != null ? obj.spec.replicas : 1) !== f['current-replicas']) {
          throw K.fail(`Expected replicas to be ${f['current-replicas']}, was ${obj.spec.replicas}`);
        }
        obj.spec.replicas = f.replicas;
      }, dry);
      if (f.output) K.printObjects(k, [r.obj], { single: true });
      else k.out(`${K.ref(t.def, t.name)} scaled${K.suffix(dry)}`);
    }
    return 0;
  }
  K.define('scale', {
    short: 'Set a new size for a deployment, replica set, or replication controller',
    long: `Set a new size for a deployment, replica set, replication controller, or stateful set.

 Scale also allows users to specify one or more preconditions for the scale action.

 If --current-replicas or --resource-version is specified, it is validated before the scale is attempted, and it is
guaranteed that the precondition holds true when the scale is sent to the server.`,
    example: `  # Scale a replica set named 'foo' to 3
  kubectl scale --replicas=3 rs/foo

  # Scale a resource identified by type and name specified in "foo.yaml" to 3
  kubectl scale --replicas=3 -f foo.yaml

  # If the deployment named mysql's current size is 2, scale mysql to 3
  kubectl scale --current-replicas=2 --replicas=3 deployment/mysql

  # Scale multiple replication controllers
  kubectl scale --replicas=5 rc/example1 rc/example2 rc/example3

  # Scale stateful set named 'web' to 3
  kubectl scale --replicas=3 statefulset/web`,
    use: 'scale [--resource-version=version] [--current-replicas=count] --replicas=COUNT (-f FILENAME | TYPE NAME)',
    flags: [FL.all('Select all resources in the namespace of the specified resource types'), F('current-replicas', 'int', -1, 'Precondition for current size. Requires that the current size of the resource match this value in order to scale. -1 (default) for no condition.'),
      FL.dryRun, FL.filename('identifying the resource to set a new size'), F('replicas', 'int', -1, 'The new desired number of replicas. Required.'),
      F('resource-version', 'string', '', 'Precondition for resource version. Requires that the current resource version match this value in order to scale.'),
      FL.selector, F('timeout', 'duration', '0s', 'The length of time to wait before giving up on a scale operation, zero means don\'t wait. Any other values should contain a corresponding time unit (e.g. 1s, 2m, 3h).')].concat(FL.output()),
    run: runScale,
  });

  /* ------------------------------------------------------------- autoscale */

  K.define('autoscale', {
    short: 'Auto-scale a deployment, replica set, stateful set, or replication controller',
    long: `Creates an autoscaler that automatically chooses and sets the number of pods that run in a Kubernetes cluster. The command will attempt to use the autoscaling/v2 API first, in case of an error, it will fall back to autoscaling/v1 API.

 Looks up a deployment, replica set, stateful set, or replication controller by name and creates an autoscaler that uses
the given resource as a reference. An autoscaler can automatically increase or decrease number of pods deployed within
the system as needed.`,
    example: `  # Auto scale a deployment "foo", with the number of pods between 2 and 10, no target CPU utilization specified so a default autoscaling policy will be used
  kubectl autoscale deployment foo --min=2 --max=10

  # Auto scale a replication controller "foo", with the number of pods between 1 and 5, target CPU utilization at 80%
  kubectl autoscale rc foo --max=5 --cpu=80%

  # Auto scale a deployment "bar", with the number of pods between 3 and 6, target average CPU of 500m and memory of 200Mi
  kubectl autoscale deployment bar --min=3 --max=6 --cpu=500m --memory=200Mi`,
    use: 'autoscale (-f FILENAME | TYPE NAME | TYPE/NAME) [--min=MINPODS] --max=MAXPODS [--cpu=CPU] [--memory=MEMORY]',
    flags: [F('cpu', 'string', '', 'Target CPU utilization over all the pods. When specified as a percentage (e.g."70%" for 70% of requested CPU) it will target average utilization. When specified as quantity (e.g."500m" for 500 milliCPU) it will target average value. Value without units is treated as a quantity with miliCPU being the unit (e.g."500" is "500m").'),
      F('cpu-percent', 'int', -1, 'The target average CPU utilization (represented as a percent of requested CPU) over all the pods. If it\'s not specified or negative, a default autoscaling policy will be used.', { deprecated: 'Use --cpu with percentage or resource quantity format instead' }),
      FL.dryRun, FL.fieldManager('kubectl-autoscale'), FL.filename('identifying the resource to autoscale.'),
      F('max', 'int', -1, 'The upper limit for the number of pods that can be set by the autoscaler. Required.'),
      F('memory', 'string', '', 'Target memory utilization over all the pods. When specified as a percentage (e.g."60%" for 60% of requested memory) it will target average utilization. When specified as quantity (e.g."200Mi" for 200 MiB, "1Gi" for 1 GiB) it will target average value. Value without units is treated as a quantity with mebibytes being the unit (e.g."200" is "200Mi").'),
      F('min', 'int', -1, 'The lower limit for the number of pods that can be set by the autoscaler. If it\'s not specified or negative, the server will apply a default value.'),
      F('name', 'string', '', 'The name for the newly created object. If not specified, the name of the input resource will be used.'), FL.record, FL.saveConfig].concat(FL.output()),
    async run(k) {
      const f = k.flags;
      if (f.max < 1) throw K.fail(`--max=MAXPODS is required and must be at least 1, max: ${f.max}`);
      if (f.min > f.max) throw K.fail(`--max=MAXPODS must be larger or equal to --min=MINPODS, max: ${f.max}, min: ${f.min}`);
      if (!k.args.length && !(f.filename || []).length) throw K.usageError(k, 'You must provide one or more resources by argument or filename.');
      const dry = k.dryRun();
      for (const t of targetList(k, k.args)) {
        if (!SCALABLE.includes(t.def.kind)) throw K.fail(`cannot autoscale a ${t.def.kind}: ${K.resourceRef(t.def)} "${t.name}" is not a scalable resource`);
        const obj = k.getObj(t.def, t.name, t.ns);
        const metrics = [];
        const target = (res, val, unit) => {
          if (/%$/.test(val)) return { type: 'Resource', resource: { name: res, target: { averageUtilization: parseInt(val, 10), type: 'Utilization' } } };
          return { type: 'Resource', resource: { name: res, target: { averageValue: /^\d+$/.test(val) ? val + unit : val, type: 'AverageValue' } } };
        };
        if (f.cpu) metrics.push(target('cpu', f.cpu, 'm'));
        else if (f['cpu-percent'] >= 0) metrics.push(target('cpu', f['cpu-percent'] + '%', 'm'));
        if (f.memory) metrics.push(target('memory', f.memory, 'Mi'));
        const spec = { maxReplicas: f.max, scaleTargetRef: { apiVersion: obj.apiVersion, kind: obj.kind, name: t.name } };
        if (metrics.length) spec.metrics = metrics;
        if (f.min >= 0) spec.minReplicas = f.min;
        const hpa = { apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', metadata: baseMeta(k, f.name || t.name), spec, status: { currentMetrics: null, desiredReplicas: 0 } };
        if (dry === 'client') {
          if (f.output) K.printObjects(k, [hpa], { single: true }); else k.out(`horizontalpodautoscaler.autoscaling/${hpa.metadata.name} autoscaled (dry run)`);
          continue;
        }
        const def = k.kind('horizontalpodautoscalers.autoscaling');
        const send = forServer(hpa);
        delete send.status;
        K.placeObject(k, def, send);
        const res = k.api(k.cluster.create(send, k.opts({ dryRun: dry === 'server' })));
        K.report(k, def, res.object, 'autoscaled', dry);
      }
      return 0;
    },
  });

  /* ------------------------------------------------------------------- set */

  function containersOf(obj) {
    const spec = podSpecOf(obj);
    if (!spec) throw K.fail(`${obj.kind} "${meta(obj).name}" does not have a pod template`);
    return spec;
  }
  const RES_ARGS = (k) => k.args.filter((a) => !a.includes('=') && !/-$/.test(a));

  K.define('set', {
    short: 'Set specific features on objects',
    long: `Configure application resources.

 These commands help you make changes to existing application resources.`,
    flags: [],
  });

  K.define('set image', {
    short: 'Update the image of a pod template',
    long: `Update existing container image(s) of resources.

 Possible resources include (case insensitive):

        pod (po), replicationcontroller (rc), deployment (deploy), daemonset (ds), statefulset (sts), cronjob (cj), replicaset (rs)`,
    example: `  # Set a deployment's nginx container image to 'nginx:1.9.1', and its busybox container image to 'busybox'
  kubectl set image deployment/nginx busybox=busybox nginx=nginx:1.9.1

  # Update all deployments' and rc's nginx container's image to 'nginx:1.9.1'
  kubectl set image deployments,rc nginx=nginx:1.9.1 --all

  # Update image of all containers of daemonset abc to 'nginx:1.9.1'
  kubectl set image daemonset abc *=nginx:1.9.1

  # Print result (in yaml format) of updating nginx container image from local file, without hitting the server
  kubectl set image -f path/to/file.yaml nginx=nginx:1.9.1 --local -o yaml`,
    use: 'image (-f FILENAME | TYPE NAME) CONTAINER_NAME_1=CONTAINER_IMAGE_1 ... CONTAINER_NAME_N=CONTAINER_IMAGE_N',
    flags: [FL.all('Select all resources, in the namespace of the specified resource types'), FL.dryRun, FL.fieldManager('kubectl-set'),
      FL.filename('identifying the resource to get from a server.'), F('local', 'bool', false, 'If true, set image will NOT contact api-server but run locally.'), FL.record, FL.selector].concat(FL.output()),
    run(k) {
      const pairs = k.args.filter((a) => a.includes('='));
      if (!pairs.length) throw K.fail('at least one image update is required');
      const dry = k.dryRun();
      for (const t of targetList(k, RES_ARGS(k))) {
        const r = mutate(k, t, (obj) => {
          const spec = containersOf(obj);
          const all = (spec.initContainers || []).concat(spec.containers || []);
          pairs.forEach((p) => {
            const i = p.indexOf('=');
            const cname = p.slice(0, i), image = p.slice(i + 1);
            const matched = all.filter((c) => cname === '*' || c.name === cname);
            if (!matched.length) throw K.fail(`unable to find container named "${cname}"`);
            matched.forEach((c) => { c.image = image; });
          });
          if (k.flags.record) {
            obj.metadata.annotations = Object.assign({}, obj.metadata.annotations, { 'kubernetes.io/change-cause': 'kubectl ' + (k.ctx.argv || []).slice(1).join(' ') });
          }
        }, dry);
        if (!r.changed) continue;
        if (k.flags.output) K.printObjects(k, [r.obj], { single: true }); else k.out(`${K.ref(t.def, t.name)} image updated${K.suffix(dry)}`);
      }
      return 0;
    },
  });

  function envPairs(args) {
    const add = [], remove = [];
    args.forEach((a) => {
      if (a.includes('=')) { const i = a.indexOf('='); add.push({ name: a.slice(0, i), value: a.slice(i + 1) }); }
      else if (/-$/.test(a)) remove.push(a.slice(0, -1));
    });
    return { add, remove };
  }
  K.define('set env', {
    short: 'Update environment variables on a pod template',
    long: `Update environment variables on a pod template.

 List environment variable definitions in one or more pods, pod templates. Add, update, or remove container environment
variable definitions in one or more pod templates (within replication controllers or deployment configurations). View or
modify the environment variable definitions on all containers in the specified pods or pod templates, or just those that
match a wildcard.

 If "--env -" is passed, environment variables can be read from STDIN using the standard env syntax.

 Possible resources include (case insensitive):

        pod (po), replicationcontroller (rc), deployment (deploy), daemonset (ds), statefulset (sts), cronjob (cj), replicaset (rs)`,
    example: `  # Update deployment 'registry' with a new environment variable
  kubectl set env deployment/registry STORAGE_DIR=/local

  # List the environment variables defined on a deployments 'sample-build'
  kubectl set env deployment/sample-build --list

  # Import environment from a secret
  kubectl set env --from=secret/mysecret deployment/myapp

  # Import environment from a config map with a prefix
  kubectl set env --from=configmap/myconfigmap --prefix=MYSQL_ deployment/myapp

  # Remove the environment variable ENV from container 'c1' in all deployment configs
  kubectl set env deployments --all --containers="c1" ENV-`,
    use: 'env RESOURCE/NAME KEY_1=VAL_1 ... KEY_N=VAL_N',
    flags: [FL.all('If true, select all resources in the namespace of the specified resource types'),
      F('containers', 'string', '*', 'The names of containers in the selected pod templates to change - may use wildcards', { short: 'c' }),
      FL.dryRun, F('env', 'strings', [], 'Specify a key-value pair for an environment variable to set into each container.', { short: 'e' }),
      FL.fieldManager('kubectl-set'), FL.filename('the resource to update the env'),
      F('from', 'string', '', 'The name of a resource from which to inject environment variables'),
      F('keys', 'slice', [], 'Comma-separated list of keys to import from specified resource'),
      F('list', 'bool', false, 'If true, display the environment and any changes in the standard format. this flag will removed when we have kubectl view env.'),
      F('local', 'bool', false, 'If true, set env will NOT contact api-server but run locally.'),
      F('overwrite', 'bool', true, 'If true, allow environment to be overwritten, otherwise reject updates that overwrite existing environment.'),
      F('prefix', 'string', '', 'Prefix to append to variable names'),
      F('resolve', 'bool', false, 'If true, show secret or configmap references when listing variables'), FL.selector].concat(FL.output()),
    run(k) {
      const f = k.flags;
      const { add, remove } = envPairs(k.args.concat(f.env || []));
      const match = (name) => f.containers === '*' || new RegExp('^' + f.containers.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$').test(name);
      const dry = k.dryRun();
      let fromEnv = [];
      if (f.from) {
        const [type, nm] = f.from.split('/');
        const def = k.kind(type);
        const src = k.getObj(def, nm);
        const keys = Object.keys(def.kind === 'Secret' ? src.data || {} : src.data || {}).filter((key) => !(f.keys || []).length || f.keys.includes(key)).sort();
        fromEnv = keys.map((key) => ({
          name: (f.prefix || '') + key.toUpperCase().replace(/[^A-Z0-9_]/g, '_'),
          valueFrom: def.kind === 'Secret' ? { secretKeyRef: { key, name: nm } } : { configMapKeyRef: { key, name: nm } },
        }));
      }
      for (const t of targetList(k, RES_ARGS(k))) {
        if (f.list) {
          const obj = k.getObj(t.def, t.name, t.ns);
          (containersOf(obj).containers || []).filter((c) => match(c.name)).forEach((c) => {
            k.out(`# ${t.def.plural} ${t.name}, container ${c.name}`);
            (c.envFrom || []).forEach((ef) => k.out(`# envFrom ${ef.configMapRef ? 'configmap ' + ef.configMapRef.name : 'secret ' + ef.secretRef.name}`));
            (c.env || []).forEach((e) => {
              if (!e.valueFrom) { k.out(`${e.name}=${e.value == null ? '' : e.value}`); return; }
              const vf = e.valueFrom;
              if (vf.configMapKeyRef) k.out(`# ${e.name} from configmap ${vf.configMapKeyRef.name}, key ${vf.configMapKeyRef.key}`);
              else if (vf.secretKeyRef) k.out(`# ${e.name} from secret ${vf.secretKeyRef.name}, key ${vf.secretKeyRef.key}`);
              else if (vf.fieldRef) k.out(`# ${e.name} from field path ${vf.fieldRef.fieldPath}`);
              else if (vf.resourceFieldRef) k.out(`# ${e.name} from resource ${vf.resourceFieldRef.resource}`);
            });
          });
          continue;
        }
        if (!add.length && !remove.length && !fromEnv.length) throw K.fail('at least one environment variable must be provided');
        const r = mutate(k, t, (obj) => {
          (containersOf(obj).containers || []).filter((c) => match(c.name)).forEach((c) => {
            let env = (c.env || []).filter((e) => !remove.includes(e.name));
            add.concat(fromEnv).forEach((e) => {
              const existing = env.find((x) => x.name === e.name);
              if (existing && !f.overwrite) throw K.fail(`'${e.name}' already has a value (${existing.value}), and --overwrite is false`);
              if (existing) Object.keys(existing).forEach((key) => delete existing[key]);
              if (existing) Object.assign(existing, K.clone(e)); else env.push(K.clone(e));
            });
            if (env.length) c.env = env; else delete c.env;
          });
        }, dry);
        if (!r.changed) continue;
        if (f.output) K.printObjects(k, [r.obj], { single: true }); else k.out(`${K.ref(t.def, t.name)} env updated${K.suffix(dry)}`);
      }
      return 0;
    },
  });

  K.define('set resources', {
    short: 'Update resource requests/limits on objects with pod templates',
    long: `Specify compute resource requirements (CPU, memory) for any resource that defines a pod template.  If a pod is successfully scheduled, it is guaranteed the amount of resource requested, but may burst up to its specified limits.

 For each compute resource, if a limit is specified and a request is omitted, the request will default to the limit.

 Possible resources include (case insensitive): Use "kubectl api-resources" for a complete list of supported resources..`,
    example: `  # Set a deployments nginx container cpu limits to "200m" and memory to "512Mi"
  kubectl set resources deployment nginx -c=nginx --limits=cpu=200m,memory=512Mi

  # Set the resource request and limits for all containers in nginx
  kubectl set resources deployment nginx --limits=cpu=200m,memory=512Mi --requests=cpu=100m,memory=256Mi

  # Remove the resource requests for resources on containers in nginx
  kubectl set resources deployment nginx --limits=cpu=0,memory=0 --requests=cpu=0,memory=0`,
    use: 'resources (-f FILENAME | TYPE NAME)  ([--limits=LIMITS & --requests=REQUESTS]',
    flags: [FL.all('Select all resources, in the namespace of the specified resource types'),
      F('containers', 'string', '*', 'The names of containers in the selected pod templates to change, all containers are selected by default - may use wildcards', { short: 'c' }),
      FL.dryRun, FL.fieldManager('kubectl-set'), FL.filename('identifying the resource to get from a server.'),
      F('limits', 'string', '', 'The resource requirement requests for this container.  For example, \'cpu=100m,memory=256Mi\'.  Note that server side components may assign requests depending on the server configuration, such as limit ranges.'),
      F('local', 'bool', false, 'If true, set resources will NOT contact api-server but run locally.'), FL.record,
      F('requests', 'string', '', 'The resource requirement requests for this container.  For example, \'cpu=100m,memory=256Mi\'.  Note that server side components may assign requests depending on the server configuration, such as limit ranges.'), FL.selector].concat(FL.output()),
    run(k) {
      const f = k.flags;
      if (!f.limits && !f.requests) throw K.fail('you must specify an update to requests or limits (in the form of --requests/--limits)');
      const limits = parseKeyValues(f.limits, 'resource'), requests = parseKeyValues(f.requests, 'resource');
      const match = (name) => f.containers === '*' || f.containers.split(',').includes(name);
      const dry = k.dryRun();
      for (const t of targetList(k, k.args)) {
        const r = mutate(k, t, (obj) => {
          const spec = containersOf(obj);
          const cs = (spec.containers || []).filter((c) => match(c.name));
          if (!cs.length) throw K.fail(`unable to find container named ${f.containers}`);
          cs.forEach((c) => {
            c.resources = c.resources || {};
            const apply = (kind, vals) => {
              if (!Object.keys(vals).length) return;
              c.resources[kind] = Object.assign({}, c.resources[kind] || {});
              Object.keys(vals).forEach((n) => { if (vals[n] === '0') delete c.resources[kind][n]; else c.resources[kind][n] = vals[n]; });
              if (!Object.keys(c.resources[kind]).length) delete c.resources[kind];
            };
            apply('limits', limits);
            apply('requests', requests);
          });
        }, dry);
        if (!r.changed) continue;
        if (f.output) K.printObjects(k, [r.obj], { single: true }); else k.out(`${K.ref(t.def, t.name)} resource requirements updated${K.suffix(dry)}`);
      }
      return 0;
    },
  });

  K.define('set serviceaccount', {
    aliases: ['sa'],
    short: 'Update the service account of a resource',
    long: `Update the service account of pod template resources.

 Possible resources (case insensitive) can be:

 replicationcontroller (rc), deployment (deploy), daemonset (ds), job, replicaset (rs), statefulset`,
    example: `  # Set deployment nginx-deployment's service account to serviceaccount1
  kubectl set serviceaccount deployment nginx-deployment serviceaccount1

  # Print the result (in YAML format) of updated nginx deployment with the service account from local file, without hitting the API server
  kubectl set sa -f nginx-deployment.yaml serviceaccount1 --local --dry-run=client -o yaml`,
    use: 'serviceaccount (-f FILENAME | TYPE NAME) SERVICE_ACCOUNT',
    flags: [FL.all('Select all resources, in the namespace of the specified resource types'), FL.dryRun, FL.fieldManager('kubectl-set'),
      FL.filename('identifying the resource to get from a server.'), F('local', 'bool', false, 'If true, set serviceaccount will NOT contact api-server but run locally.'), FL.record].concat(FL.output()),
    run(k) {
      if (k.args.length < 2 && !(k.flags.filename || []).length) throw K.usageError(k, 'serviceaccount is required');
      const sa = k.args[k.args.length - 1];
      const dry = k.dryRun();
      for (const t of targetList(k, k.args.slice(0, -1))) {
        const r = mutate(k, t, (obj) => { const spec = containersOf(obj); spec.serviceAccountName = sa; delete spec.serviceAccount; }, dry);
        if (!r.changed) continue;
        if (k.flags.output) K.printObjects(k, [r.obj], { single: true }); else k.out(`${K.ref(t.def, t.name)} serviceaccount updated${K.suffix(dry)}`);
      }
      return 0;
    },
  });

  /* --------------------------------------------------------------- rollout */

  const STATUS = {
    Deployment(d) {
      const st = d.status || {}, name = meta(d).name, want = d.spec.replicas != null ? d.spec.replicas : 1;
      if ((meta(d).generation || 0) > (st.observedGeneration || 0)) return { msg: 'Waiting for deployment spec update to be observed...' };
      const prog = (st.conditions || []).find((c) => c.type === 'Progressing');
      if (prog && prog.reason === 'ProgressDeadlineExceeded') return { error: `deployment "${name}" exceeded its progress deadline` };
      const updated = st.updatedReplicas || 0, total = st.replicas || 0, avail = st.availableReplicas || 0;
      if (updated < want) return { msg: `Waiting for deployment "${name}" rollout to finish: ${updated} out of ${want} new replicas have been updated...` };
      if (total > updated) return { msg: `Waiting for deployment "${name}" rollout to finish: ${total - updated} old replicas are pending termination...` };
      if (avail < updated) return { msg: `Waiting for deployment "${name}" rollout to finish: ${avail} of ${updated} updated replicas are available...` };
      return { msg: `deployment "${name}" successfully rolled out`, done: true };
    },
    DaemonSet(ds) {
      const st = ds.status || {}, name = meta(ds).name;
      if (((ds.spec.updateStrategy || {}).type || 'RollingUpdate') !== 'RollingUpdate') return { error: 'rollout status is only available for RollingUpdate strategy type' };
      if ((meta(ds).generation || 0) > (st.observedGeneration || 0)) return { msg: 'Waiting for daemon set spec update to be observed...' };
      if ((st.updatedNumberScheduled || 0) < (st.desiredNumberScheduled || 0)) return { msg: `Waiting for daemon set "${name}" rollout to finish: ${st.updatedNumberScheduled || 0} out of ${st.desiredNumberScheduled || 0} new pods have been updated...` };
      if ((st.numberAvailable || 0) < (st.desiredNumberScheduled || 0)) return { msg: `Waiting for daemon set "${name}" rollout to finish: ${st.numberAvailable || 0} of ${st.desiredNumberScheduled || 0} updated pods are available...` };
      return { msg: `daemon set "${name}" successfully rolled out`, done: true };
    },
    StatefulSet(ss) {
      const st = ss.status || {}, s = ss.spec || {}, want = s.replicas != null ? s.replicas : 1;
      const us = s.updateStrategy || { type: 'RollingUpdate' };
      if ((us.type || 'RollingUpdate') !== 'RollingUpdate') return { error: 'rollout status is only available for RollingUpdate strategy type' };
      if (!st.observedGeneration || (meta(ss).generation || 0) > st.observedGeneration) return { msg: 'Waiting for statefulset spec update to be observed...' };
      if ((st.readyReplicas || 0) < want) return { msg: `Waiting for ${want - (st.readyReplicas || 0)} pods to be ready...` };
      const partition = us.rollingUpdate && us.rollingUpdate.partition;
      if (partition != null && partition > 0) {
        if ((st.updatedReplicas || 0) < want - partition) return { msg: `Waiting for partitioned roll out to finish: ${st.updatedReplicas || 0} out of ${want - partition} new pods have been updated...` };
        return { msg: `partitioned roll out complete: ${st.updatedReplicas || 0} new pods have been updated...`, done: true };
      }
      if (st.updateRevision && st.currentRevision && st.updateRevision !== st.currentRevision) {
        return { msg: `waiting for statefulset rolling update to complete ${st.updatedReplicas || 0} pods at revision ${st.updateRevision}...` };
      }
      return { msg: `statefulset rolling update complete ${st.currentReplicas != null ? st.currentReplicas : want} pods at revision ${st.currentRevision || st.updateRevision || ''}...`, done: true };
    },
  };

  function oneTarget(k, kinds) {
    if (!k.args.length && !(k.flags.filename || []).length) throw K.usageError(k, 'required resource not specified');
    const targets = targetList(k, k.args);
    targets.forEach((t) => {
      if (kinds && !kinds.includes(t.def.kind)) throw K.fail(`no ${k.node.name === 'status' ? 'status viewer' : k.node.name === 'history' ? 'history viewer' : k.node.name === 'undo' ? 'rollbacker' : 'restarter'} has been implemented for ${t.def.kind}`);
    });
    return targets;
  }
  const ROLLOUT_KINDS = ['Deployment', 'DaemonSet', 'StatefulSet'];
  const ROLLOUT_FLAGS = (what) => [FL.filename(what), FL.selector];

  K.define('rollout', {
    short: 'Manage the rollout of a resource',
    long: `Manage the rollout of one or many resources.

 Valid resource types include:

  *  deployments
  *  daemonsets
  *  statefulsets`,
    example: `  # Rollback to the previous deployment
  kubectl rollout undo deployment/abc

  # Check the rollout status of a daemonset
  kubectl rollout status daemonset/foo

  # Restart a deployment
  kubectl rollout restart deployment/abc

  # Restart deployments with the 'app=nginx' label
  kubectl rollout restart deployment --selector=app=nginx`,
    flags: [],
  });

  K.define('rollout status', {
    short: 'Show the status of the rollout',
    long: `Show the status of the rollout.

 By default 'rollout status' will watch the status of the latest rollout until it's done. If you don't want to wait for
the rollout to finish then you can use --watch=false. Note that if a new rollout starts in-between, then 'rollout
status' will continue watching the latest revision. If you want to pin to a specific revision and abort if it is rolled
over by another revision, use --revision=N where N is the revision you need to watch for.`,
    example: '  # Watch the rollout status of a deployment\n  kubectl rollout status deployment/nginx',
    use: 'status (TYPE NAME | TYPE/NAME) [flags]',
    flags: ROLLOUT_FLAGS('identifying the resource to get from a server.').concat([
      F('revision', 'int', 0, 'Pin to a specific revision for showing its status. Defaults to 0 (last revision).'),
      F('timeout', 'duration', '0s', 'The length of time to wait before ending watch, zero means never. Any other values should contain a corresponding time unit (e.g. 1s, 2m, 3h).'),
      F('watch', 'bool', true, 'Watch the status of the rollout until it\'s done.', { short: 'w' })]),
    async run(k) {
      const t = oneTarget(k, ROLLOUT_KINDS)[0];
      k.getObj(t.def, t.name, t.ns);
      const viewer = STATUS[t.def.kind];
      let last = null;
      const timeoutMs = K.parseGoDuration(k.flags.timeout) || 0;
      const r = await k.waitFor(() => {
        const obj = k.rawCluster.find(t.def.kind, t.ns, t.name);
        if (!obj) return { error: `${K.resourceRef(t.def)} "${t.name}" not found`, api: true };
        const s = viewer(obj);
        if (s.error) return s;
        if (s.msg !== last) { k.out(s.msg); last = s.msg; }
        return s.done || !k.flags.watch ? s : null;
      }, { timeoutMs, stepMs: 250, capMs: 30 * 60e3 });
      if (r === null) throw K.fail('timed out waiting for the condition');
      if (r === 'interrupted') return 130;
      if (r.error) throw r.api ? K.raw(`Error from server (NotFound): ${r.error}`) : K.fail(r.error);
      return 0;
    },
  });

  function revisionsOf(k, t, obj) {
    const c = k.rawCluster;
    if (t.def.kind === 'Deployment') {
      return (c.all('ReplicaSet', t.ns) || []).filter((rs) => K.ownedBy(rs, obj))
        .map((rs) => ({ rev: parseInt((meta(rs).annotations || {})['deployment.kubernetes.io/revision'] || '0', 10), template: rs.spec.template, annotations: meta(rs).annotations || {}, rs }))
        .filter((x) => x.rev > 0).sort((a, b) => a.rev - b.rev);
    }
    return (c.all('ControllerRevision', t.ns) || []).filter((cr) => K.ownedBy(cr, obj))
      .map((cr) => ({ rev: cr.revision || 0, template: (cr.data && cr.data.spec && cr.data.spec.template) || null, annotations: meta(cr).annotations || {}, cr }))
      .sort((a, b) => a.rev - b.rev);
  }
  function templateText(tpl) {
    const w = new K.DW();
    K.describePodTemplate(w, tpl);
    return w.buf.split('\n').map((l) => K.expandTabs(l)).join('\n');
  }

  K.define('rollout history', {
    short: 'View rollout history',
    long: 'View previous rollout revisions and configurations.',
    example: '  # View the rollout history of a deployment\n  kubectl rollout history deployment/abc\n  \n  # View the details of daemonset revision 3\n  kubectl rollout history daemonset/abc --revision=3',
    use: 'history (TYPE NAME | TYPE/NAME) [flags]',
    flags: ROLLOUT_FLAGS('identifying the resource to get from a server.').concat([F('revision', 'int', 0, 'See the details, including podTemplate of the revision specified')], FL.output()),
    run(k) {
      for (const t of oneTarget(k, ROLLOUT_KINDS)) {
        const obj = k.getObj(t.def, t.name, t.ns);
        const revs = revisionsOf(k, t, obj);
        if (k.flags.revision > 0) {
          const r = revs.find((x) => x.rev === k.flags.revision);
          if (!r) throw K.fail(`unable to find the specified revision`);
          if (k.flags.output) { K.printObjects(k, [r.rs || r.cr], { single: true }); continue; }
          const tpl = K.clone(r.template || {});
          if (t.def.kind === 'Deployment' && r.annotations['kubernetes.io/change-cause']) {
            tpl.metadata = tpl.metadata || {};
            tpl.metadata.annotations = Object.assign({}, tpl.metadata.annotations, { 'kubernetes.io/change-cause': r.annotations['kubernetes.io/change-cause'] });
          }
          k.out(`${K.ref(t.def, t.name)} with revision #${r.rev}`);
          k.print(templateText(tpl));
          k.out('');
          continue;
        }
        k.out(`${K.ref(t.def, t.name)} `);
        const rows = ['REVISION\tCHANGE-CAUSE'].concat(revs.map((r) => `${r.rev}\t${r.annotations['kubernetes.io/change-cause'] || ((r.template || {}).metadata || {}).annotations && r.template.metadata.annotations['kubernetes.io/change-cause'] || '<none>'}`));
        K.tabwrite(rows, { padding: 2 }).forEach((l) => k.out(l));
        k.out('');
      }
      return 0;
    },
  });

  K.define('rollout undo', {
    short: 'Undo a previous rollout',
    long: 'Roll back to a previous rollout.',
    example: `  # Roll back to the previous deployment
  kubectl rollout undo deployment/abc

  # Roll back to daemonset revision 3
  kubectl rollout undo daemonset/abc --to-revision=3

  # Roll back to the previous deployment with dry-run
  kubectl rollout undo --dry-run=server deployment/abc`,
    use: 'undo (TYPE NAME | TYPE/NAME) [flags]',
    flags: ROLLOUT_FLAGS('identifying the resource to get from a server.').concat([FL.dryRun, F('to-revision', 'int', 0, 'The revision to rollback to. Default to 0 (last revision).')], FL.output()),
    run(k) {
      const dry = k.dryRun();
      for (const t of oneTarget(k, ROLLOUT_KINDS)) {
        const obj = k.getObj(t.def, t.name, t.ns);
        const revs = revisionsOf(k, t, obj);
        const wanted = k.flags['to-revision'];
        let target;
        if (!wanted) {
          if (revs.length <= 1) throw K.fail(`no rollout history found for ${t.def.kind.toLowerCase().replace('daemonset', 'daemon set').replace('statefulset', 'statefulset')} "${t.name}"`);
          target = revs[revs.length - 2];
        } else {
          target = revs.find((r) => r.rev === wanted);
          if (!target) throw K.fail(`unable to find specified revision ${wanted} in history`);
        }
        if (t.def.kind === 'Deployment' && obj.spec.paused) throw K.fail(`you cannot rollback a paused deployment; resume it first with 'kubectl rollout resume' and try again`);
        if (K.templateKey(target.template) === K.templateKey(obj.spec.template)) {
          k.out(`${K.ref(t.def, t.name)} skipped rollback (current template already matches revision ${target.rev})`);
          continue;
        }
        mutate(k, t, (o) => {
          const tpl = K.clone(target.template);
          if (tpl.metadata && tpl.metadata.labels) delete tpl.metadata.labels['pod-template-hash'];
          o.spec.template = tpl;
          const cause = target.annotations['kubernetes.io/change-cause'];
          o.metadata.annotations = Object.assign({}, o.metadata.annotations);
          if (cause) o.metadata.annotations['kubernetes.io/change-cause'] = cause; else delete o.metadata.annotations['kubernetes.io/change-cause'];
        }, dry);
        k.out(`${K.ref(t.def, t.name)} rolled back${K.suffix(dry)}`);
      }
      return 0;
    },
  });

  K.define('rollout restart', {
    short: 'Restart a resource',
    long: `Restart a resource.

        Resource rollout will be restarted.`,
    example: `  # Restart all deployments in the test-namespace namespace
  kubectl rollout restart deployment -n test-namespace

  # Restart a deployment
  kubectl rollout restart deployment/nginx

  # Restart a daemon set
  kubectl rollout restart daemonset/abc

  # Restart deployments with the app=nginx label
  kubectl rollout restart deployment --selector=app=nginx`,
    use: 'restart RESOURCE',
    flags: ROLLOUT_FLAGS('identifying the resource to get from a server.').concat([FL.dryRun, FL.fieldManager('kubectl-rollout')], FL.output()),
    run(k) {
      const dry = k.dryRun();
      const targets = k.args.length === 1 && !k.args[0].includes('/') && !k.flags.selector
        ? k.list(k.kind(k.args[0])).map((o) => ({ def: k.kind(k.args[0]), ns: meta(o).namespace, name: meta(o).name }))
        : oneTarget(k, ROLLOUT_KINDS);
      for (const t of targets) {
        if (!ROLLOUT_KINDS.includes(t.def.kind)) throw K.fail(`restarting is not supported`);
        mutate(k, t, (o) => {
          if (o.spec.paused) throw K.fail(`${K.resourceRef(t.def)} "${t.name}" can't restart paused deployment (run rollout resume first)`);
          o.spec.template.metadata = o.spec.template.metadata || {};
          o.spec.template.metadata.annotations = Object.assign({}, o.spec.template.metadata.annotations, { 'kubectl.kubernetes.io/restartedAt': K.rfc3339(k.now()) });
        }, dry);
        k.out(`${K.ref(t.def, t.name)} restarted${K.suffix(dry)}`);
      }
      return 0;
    },
  });

  [['pause', true, 'paused', 'Mark the provided resource as paused'], ['resume', false, 'resumed', 'Resume a paused resource']].forEach(([verb, paused, done, short]) => {
    K.define('rollout ' + verb, {
      short,
      long: paused ? `Mark the provided resource as paused.

 Paused resources will not be reconciled by a controller. Use "kubectl rollout resume" to resume a paused resource.
Currently only deployments support being paused.` : `Resume a paused resource.

 Paused resources will not be reconciled by a controller. By resuming a resource, we allow it to be reconciled again.
Currently only deployments support being resumed.`,
      example: paused ? '  # Mark the nginx deployment as paused\n  # Any current state of the deployment will continue its function; new updates\n  # to the deployment will not have an effect as long as the deployment is paused\n  kubectl rollout pause deployment/nginx'
        : '  # Resume an already paused deployment\n  kubectl rollout resume deployment/nginx',
      use: verb + ' RESOURCE',
      flags: ROLLOUT_FLAGS('identifying the resource to get from a server.').concat([FL.fieldManager('kubectl-rollout')], FL.output()),
      run(k) {
        for (const t of oneTarget(k, null)) {
          if (t.def.kind !== 'Deployment') throw K.fail(`${verb === 'pause' ? 'pausing' : 'resuming'} is not supported`);
          mutate(k, t, (o) => {
            if (!!o.spec.paused === paused) throw K.fail(`${K.resourceRef(t.def)} "${t.name}" is ${paused ? 'already paused' : 'not paused'}`);
            if (paused) o.spec.paused = true; else delete o.spec.paused;
          });
          k.out(`${K.ref(t.def, t.name)} ${done}`);
        }
        return 0;
      },
    });
  });

  /* ------------------------------------------------------ label, annotate */

  const LABEL_KEY = /^([a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*\/)?[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/;
  const LABEL_VALUE = /^(([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9])?$/;
  function parseChanges(k, field) {
    const resources = [], add = {}, remove = [];
    k.args.forEach((a) => {
      if (a.includes('=')) {
        const i = a.indexOf('=');
        const key = a.slice(0, i), value = a.slice(i + 1);
        if (field === 'labels' && (!LABEL_KEY.test(key) || !LABEL_VALUE.test(value) || value.length > 63)) throw K.fail(`invalid label spec: ${a}`);
        add[key] = value;
      } else if (a.endsWith('-')) remove.push(a.slice(0, -1));
      else resources.push(a);
    });
    return { resources, add, remove };
  }

  function labelOrAnnotate(k, field) {
    const f = k.flags;
    const { resources, add, remove } = parseChanges(k, field);
    if (f.list) {
      targetList(k, resources).forEach((t) => {
        const obj = k.getObj(t.def, t.name, t.ns);
        const m = meta(obj)[field] || {};
        Object.keys(m).sort().forEach((key) => k.out(field === 'labels' ? `${key}=${m[key]}` : `${key}=${m[key]}`));
      });
      return 0;
    }
    if (!Object.keys(add).length && !remove.length) throw K.fail(`at least one ${field === 'labels' ? 'label' : 'annotation'} update is required`);
    const dry = k.dryRun();
    for (const t of targetList(k, resources, { emptyMessage: 'one or more resources must be specified as <resource> <name> or <resource>/<name>' })) {
      let notFound = [];
      const r = mutate(k, t, (obj) => {
        obj.metadata[field] = Object.assign({}, obj.metadata[field]);
        const cur = obj.metadata[field];
        if (!f.overwrite) {
          const clashes = Object.keys(add).filter((key) => key in cur && cur[key] !== add[key]);
          if (clashes.length) {
            if (field === 'labels') throw K.fail(`'${clashes[0]}' already has a value (${cur[clashes[0]]}), and --overwrite is false`);
            throw K.fail(`--overwrite is false but found the following declared annotation(s): ${clashes.map((key) => `'${key}' already has a value (${cur[key]})`).join('; ')}`);
          }
        }
        remove.forEach((key) => { if (key in cur) delete cur[key]; else notFound.push(key); });
        Object.assign(cur, add);
        if (!Object.keys(cur).length) delete obj.metadata[field];
      }, dry);
      notFound.forEach((key) => k.out(`${field === 'labels' ? 'label' : 'annotation'} "${key}" not found.`));
      if (f.output) { K.printObjects(k, [r.obj], { single: true }); continue; }
      const word = field === 'labels' ? 'labeled' : 'annotated';
      let msg = word;
      if (field === 'labels') {
        if (!r.changed) msg = 'not labeled';
        else if (!Object.keys(add).length) msg = 'unlabeled';
      }
      k.out(`${K.ref(t.def, t.name)} ${msg}${K.suffix(dry)}`);
    }
    return 0;
  }
  const LABEL_FLAGS = (what) => [FL.all(`Select all resources, in the namespace of the specified resource types`), FL.allNamespaces, FL.dryRun, FL.fieldManager(`kubectl-${what}`), FL.fieldSelector,
    FL.filename(`identifying the resource to update the ${what}`), F('list', 'bool', false, `If true, display the ${what === 'label' ? 'labels' : 'annotations'} for a given resource.`),
    F('local', 'bool', false, `If true, ${what} will NOT contact api-server but run locally.`),
    F('overwrite', 'bool', false, `If true, allow ${what === 'label' ? 'labels' : 'annotations'} to be overwritten, otherwise reject ${what} updates that overwrite existing ${what === 'label' ? 'labels' : 'annotations'}.`),
    FL.record, F('resource-version', 'string', '', 'If non-empty, the update will only succeed if this is the current resource-version for the object. Only valid when specifying a single resource.'), FL.selector].concat(FL.output());

  K.define('label', {
    short: 'Update the labels on a resource',
    long: `Update the labels on a resource.

  *  A label key and value must begin with a letter or number, and may contain letters, numbers, hyphens, dots, and underscores, up to 63 characters each.
  *  Optionally, the key can begin with a DNS subdomain prefix and a single '/', like example.com/my-app.
  *  If --overwrite is true, then existing labels can be overwritten, otherwise attempting to overwrite a label will result in an error.
  *  If --resource-version is specified, then updates will use this resource version, otherwise the existing resource-version will be used.`,
    example: `  # Update pod 'foo' with the label 'unhealthy' and the value 'true'
  kubectl label pods foo unhealthy=true

  # Update pod 'foo' with the label 'status' and the value 'unhealthy', overwriting any existing value
  kubectl label --overwrite pods foo status=unhealthy

  # Update all pods in the namespace
  kubectl label pods --all status=unhealthy

  # Update a pod identified by the type and name in "pod.json"
  kubectl label -f pod.json status=unhealthy

  # Update pod 'foo' only if the resource is unchanged from version 1
  kubectl label pods foo status=unhealthy --resource-version=1

  # Update pod 'foo' by removing a label named 'bar' if it exists
  # Does not require the --overwrite flag
  kubectl label pods foo bar-`,
    use: 'label [--overwrite] (-f FILENAME | TYPE NAME) KEY_1=VAL_1 ... KEY_N=VAL_N [--resource-version=version]',
    flags: LABEL_FLAGS('label'),
    run: (k) => labelOrAnnotate(k, 'labels'),
  });
  K.define('annotate', {
    short: 'Update the annotations on a resource',
    long: `Update the annotations on one or more resources.

 All Kubernetes objects support the ability to store additional data with the object as annotations. Annotations are
key/value pairs that can be larger than labels and include arbitrary string values such as structured JSON. Tools and
system extensions may use annotations to store their own data.

 Attempting to set an annotation that already exists will fail unless --overwrite is set. If --resource-version is
specified and does not match the current resource version on the server the command will fail.

Use "kubectl api-resources" for a complete list of supported resources.`,
    example: `  # Update pod 'foo' with the annotation 'description' and the value 'my frontend'
  # If the same annotation is set multiple times, only the last value will be applied
  kubectl annotate pods foo description='my frontend'

  # Update a pod identified by type and name in "pod.json"
  kubectl annotate -f pod.json description='my frontend'

  # Update pod 'foo' with the annotation 'description' and the value 'my frontend running nginx', overwriting any existing value
  kubectl annotate --overwrite pods foo description='my frontend running nginx'

  # Update all pods in the namespace
  kubectl annotate pods --all description='my frontend running nginx'

  # Update pod 'foo' only if the resource is unchanged from version 1
  kubectl annotate pods foo description='my frontend running nginx' --resource-version=1

  # Update pod 'foo' by removing an annotation named 'description' if it exists
  # Does not require the --overwrite flag
  kubectl annotate pods foo description-`,
    use: 'annotate [--overwrite] (-f FILENAME | TYPE NAME) KEY_1=VAL_1 ... KEY_N=VAL_N [--resource-version=version]',
    flags: LABEL_FLAGS('annotate'),
    run: (k) => labelOrAnnotate(k, 'annotations'),
  });

  /* ----------------------------------------------------- taint, cordon, drain */

  const EFFECTS = ['NoSchedule', 'PreferNoSchedule', 'NoExecute'];
  function parseTaints(specs) {
    const add = [], remove = [];
    specs.forEach((s) => {
      if (s.endsWith('-')) {
        const body = s.slice(0, -1);
        const [kv, effect] = body.split(':');
        const key = kv.split('=')[0];
        if (effect && !EFFECTS.includes(effect)) throw K.fail(`invalid taint effect: ${effect}, unsupported taint effect`);
        remove.push({ key, effect: effect || '' });
        return;
      }
      const i = s.lastIndexOf(':');
      if (i < 0) throw K.fail(`unknown taint spec: ${s}`);
      const kv = s.slice(0, i), effect = s.slice(i + 1);
      if (!EFFECTS.includes(effect)) throw K.fail(`invalid taint effect: ${effect}, unsupported taint effect`);
      const eq = kv.indexOf('=');
      const t = { key: eq < 0 ? kv : kv.slice(0, eq), effect };
      if (eq >= 0) t.value = kv.slice(eq + 1);
      if (!t.key || !LABEL_KEY.test(t.key)) throw K.fail(`invalid taint spec: ${s}, name part must consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character (e.g. 'MyName',  or 'my.name',  or '123-abc', regex used for validation is '([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]')`);
      add.push(t);
    });
    return { add, remove };
  }
  K.define('taint', {
    short: 'Update the taints on one or more nodes',
    long: `Update the taints on one or more nodes.

  *  A taint consists of a key, value, and effect. As an argument here, it is expressed as key=value:effect.
  *  The key must begin with a letter or number, and may contain letters, numbers, hyphens, dots, and underscores, up to 253 characters.
  *  Optionally, the key can begin with a DNS subdomain prefix and a single '/', like example.com/my-app.
  *  The value is optional. If given, it must begin with a letter or number, and may contain letters, numbers, hyphens, dots, and underscores, up to 63 characters.
  *  The effect must be NoSchedule, PreferNoSchedule or NoExecute.
  *  Currently taint can only apply to node.`,
    example: `  # Update node 'foo' with a taint with key 'dedicated' and value 'special-user' and effect 'NoSchedule'
  # If a taint with that key and effect already exists, its value is replaced as specified
  kubectl taint nodes foo dedicated=special-user:NoSchedule

  # Remove from node 'foo' the taint with key 'dedicated' and effect 'NoSchedule' if one exists
  kubectl taint nodes foo dedicated:NoSchedule-

  # Remove from node 'foo' all the taints with key 'dedicated'
  kubectl taint nodes foo dedicated-

  # Add a taint with key 'dedicated' on nodes having label myLabel=X
  kubectl taint node -l myLabel=X  dedicated=foo:PreferNoSchedule

  # Add to node 'foo' a taint with key 'bar' and no value
  kubectl taint nodes foo bar:NoSchedule`,
    use: 'taint NODE NAME KEY_1=VAL_1:TAINT_EFFECT_1 ... KEY_N=VAL_N:TAINT_EFFECT_N',
    flags: [FL.all('Select all nodes in the cluster'), FL.dryRun, FL.fieldManager('kubectl-taint'),
      F('overwrite', 'bool', false, 'If true, allow taints to be overwritten, otherwise reject taint updates that overwrite existing taints.'), FL.selector,
      F('validate', 'string', 'strict', 'Must be one of: strict (or true), warn, ignore (or false).', { noOpt: 'strict' })].concat(FL.output()),
    run(k) {
      const specs = k.args.filter((a, i) => i > 0 && (a.includes(':') || a.includes('=') || a.endsWith('-')));
      const resArgs = k.args.filter((a) => !specs.includes(a));
      if (!resArgs.length) throw K.usageError(k, 'at least one resource name must be specified since \'all\' parameter is not set');
      if (!specs.length) throw K.usageError(k, 'at least one taint update is required');
      const { add, remove } = parseTaints(specs);
      const dry = k.dryRun();
      for (const t of targetList(k, resArgs)) {
        if (t.def.kind !== 'Node') throw K.fail(`invalid resource type ${t.def.plural}, only node types are supported`);
        const r = mutate(k, t, (node) => {
          let taints = (node.spec.taints || []).slice();
          remove.forEach((rm) => {
            const before = taints.length;
            taints = taints.filter((x) => !(x.key === rm.key && (!rm.effect || x.effect === rm.effect)));
            if (taints.length === before) throw K.fail(`taint "${rm.key}${rm.effect ? ':' + rm.effect : ''}" not found`);
          });
          add.forEach((a) => {
            const same = taints.findIndex((x) => x.key === a.key && x.effect === a.effect);
            if (same >= 0) {
              if (!k.flags.overwrite) throw K.fail(`node ${t.name} already has ${a.key} taint(s) with same effect(s) and --overwrite is false`);
              taints[same] = a;
            } else taints.push(a);
          });
          if (taints.length) node.spec.taints = taints; else delete node.spec.taints;
        }, dry);
        if (k.flags.output) { K.printObjects(k, [r.obj], { single: true }); continue; }
        const op = add.length && remove.length ? 'modified' : add.length ? 'tainted' : 'untainted';
        k.out(`node/${t.name} ${op}${K.suffix(dry)}`);
      }
      return 0;
    },
  });

  function setUnschedulable(k, name, value, dry) {
    const def = k.kind('nodes');
    const node = k.getObj(def, name);
    if (!!(node.spec && node.spec.unschedulable) === value) {
      k.out(`node/${name} already ${value ? 'cordoned' : 'uncordoned'}${K.suffix(dry)}`);
      return;
    }
    mutate(k, { def, ns: null, name }, (n) => { if (value) n.spec.unschedulable = true; else delete n.spec.unschedulable; }, dry);
    k.out(`node/${name} ${value ? 'cordoned' : 'uncordoned'}${K.suffix(dry)}`);
  }
  [['cordon', true, 'Mark node as unschedulable'], ['uncordon', false, 'Mark node as schedulable']].forEach(([verb, value, short]) => {
    K.define(verb, {
      short,
      long: `${short}.`,
      example: `  # ${value ? 'Mark node "foo" as unschedulable' : 'Mark node "foo" as schedulable'}\n  kubectl ${verb} foo`,
      use: `${verb} NODE`,
      flags: [FL.dryRun, FL.selector],
      run(k) {
        if (!k.args.length && !k.flags.selector) throw K.usageError(k, `USAGE: ${verb} NODE [flags]`);
        const dry = k.dryRun();
        const names = k.args.length ? k.args : k.list(k.kind('nodes'), { labelSelector: k.flags.selector }).map((n) => meta(n).name);
        names.forEach((n) => setUnschedulable(k, n, value, dry));
        return 0;
      },
    });
  });

  function drainCategories(k, pod) {
    const m = meta(pod);
    if ((m.annotations || {})['kubernetes.io/config.mirror']) return { skip: true };
    const phase = (pod.status || {}).phase;
    if (phase === 'Succeeded' || phase === 'Failed') return {};
    const ctl = (m.ownerReferences || []).find((r) => r.controller);
    if (ctl && ctl.kind === 'DaemonSet') return k.flags['ignore-daemonsets'] ? { skip: true, warn: 'ignoring DaemonSet-managed Pods' } : { error: 'cannot delete DaemonSet-managed Pods (use --ignore-daemonsets to ignore)' };
    const out = {};
    if (((pod.spec || {}).volumes || []).some((v) => v.emptyDir)) {
      if (k.flags['delete-emptydir-data']) out.warn = 'deleting Pods with local storage';
      else return { error: 'cannot delete Pods with local storage (use --delete-emptydir-data to override)' };
    }
    if (!ctl) {
      if (k.flags.force) out.warn = 'deleting Pods that declare no controller';
      else return { error: 'cannot delete Pods that declare no controller (use --force to override)' };
    }
    return out;
  }
  K.define('drain', {
    short: 'Drain node in preparation for maintenance',
    long: `Drain node in preparation for maintenance.

 The given node will be marked unschedulable to prevent new pods from arriving. 'drain' evicts the pods if the API server
supports https://kubernetes.io/docs/concepts/workloads/pods/disruptions/ eviction
https://kubernetes.io/docs/concepts/workloads/pods/disruptions/ . Otherwise, it will use normal DELETE to delete the
pods. The 'drain' evicts or deletes all pods except mirror pods (which cannot be deleted through the API server).  If
there are daemon set-managed pods, drain will not proceed without --ignore-daemonsets, and regardless it will not delete
any daemon set-managed pods, because those pods would be immediately replaced by the daemon set controller, which
ignores unschedulable markings.  If there are any pods that are neither mirror pods nor managed by a replication
controller, replica set, daemon set, stateful set, or job, then drain will not delete any pods unless you use --force.
--force will also allow deletion to proceed if the managing resource of one or more pods is missing.

 'drain' waits for graceful termination. You should not operate on the machine until the command completes.

 When you are ready to put the node back into service, use kubectl uncordon, which will make the node schedulable again.`,
    example: `  # Drain node "foo", even if there are pods not managed by a replication controller, replica set, job, daemon set, or stateful set on it
  kubectl drain foo --force

  # As above, but abort if there are pods not managed by a replication controller, replica set, job, daemon set, or stateful set, and use a grace period of 15 minutes
  kubectl drain foo --grace-period=900`,
    use: 'drain NODE',
    flags: [F('chunk-size', 'int', 500, 'Return large lists in chunks rather than all at once. Pass 0 to disable.'),
      F('delete-emptydir-data', 'bool', false, 'Continue even if there are pods using emptyDir (local data that will be deleted when the node is drained).'),
      F('disable-eviction', 'bool', false, 'Force drain to use delete, even if eviction is supported. This will bypass checking PodDisruptionBudgets, use with caution.'),
      FL.dryRun, F('force', 'bool', false, 'Continue even if there are pods that do not declare a controller.'),
      F('grace-period', 'int', -1, 'Period of time in seconds given to each pod to terminate gracefully. If negative, the default value specified in the pod will be used.'),
      F('ignore-daemonsets', 'bool', false, 'Ignore DaemonSet-managed pods.'),
      F('pod-selector', 'string', '', 'Label selector to filter pods on the node'), FL.selector,
      F('skip-wait-for-delete-timeout', 'int', 0, 'If pod DeletionTimestamp older than N seconds, skip waiting for the pod.  Seconds must be greater than 0 to skip.'),
      F('timeout', 'duration', '0s', 'The length of time to wait before giving up, zero means infinite')],
    async run(k) {
      if (!k.args.length) throw K.usageError(k, 'USAGE: drain NODE [flags]');
      const dry = k.dryRun();
      const name = k.args[0];
      setUnschedulable(k, name, true, dry);
      const c = k.cluster;
      let pods = (c.all('Pod', null) || []).filter((p) => (p.spec || {}).nodeName === name && !meta(p).deletionTimestamp);
      if (k.flags['pod-selector']) pods = pods.filter((p) => K.matchSelector({ matchLabels: parseKeyValues(k.flags['pod-selector'], 'selector') }, meta(p).labels));
      const errors = {}, warnings = {}, evict = [];
      K.sortItems(pods).forEach((p) => {
        const cat = drainCategories(k, p);
        const id = `${meta(p).namespace}/${meta(p).name}`;
        if (cat.error) { (errors[cat.error] = errors[cat.error] || []).push(id); return; }
        if (cat.warn) (warnings[cat.warn] = warnings[cat.warn] || []).push(id);
        if (!cat.skip) evict.push(p);
      });
      const errList = Object.keys(errors).map((e) => `${e}: ${errors[e].join(', ')}`);
      if (errList.length) {
        const joined = errList.length === 1 ? errList[0] : `[${errList.join(', ')}]`;
        k.err(`error: unable to drain node "${name}" due to error: ${joined}, continuing command...`);
        k.err('There are pending nodes to be drained:');
        k.err(` ${name}`);
        errList.forEach((e) => k.err(e));
        return 1;
      }
      const warnList = Object.keys(warnings).map((w) => `${w}: ${warnings[w].join(', ')}`);
      if (warnList.length) k.err(`Warning: ${warnList.join('; ')}`);
      const pending = [];
      for (const p of evict) {
        const ns = meta(p).namespace, pn = meta(p).name;
        k.out(`evicting pod ${ns}/${pn}${K.suffix(dry)}`);
        if (dry) continue;
        for (;;) {
          const res = k.flags['disable-eviction'] ? c.delete('Pod', ns, pn, k.opts({ gracePeriodSeconds: k.flags['grace-period'] >= 0 ? k.flags['grace-period'] : undefined })) : c.evict(ns, pn, k.opts());
          if (res.ok || (res.status && res.status.reason === 'NotFound')) break;
          if (res.status && res.status.reason === 'TooManyRequests') {
            k.err(`error when evicting pods/"${pn}" -n "${ns}" (will retry after 5s): Cannot evict pod as it would violate the pod's disruption budget.`);
            const ok = await k.sleep(5000);
            if (ok === false || k.interrupted) return 130;
            continue;
          }
          throw K.apiError(res.status);
        }
        pending.push({ def: { kind: 'Pod' }, ns, name: pn, uid: meta(p).uid });
      }
      if (!dry) {
        for (const t of pending) {
          const r = await waitGone(k, [t], K.parseGoDuration(k.flags.timeout) || 0);
          if (r === 'interrupted') return 130;
          if (r === null) throw K.fail(`unable to drain node "${name}" due to error: drain did not complete within ${k.flags.timeout}, please check the pods`);
          k.out(`pod/${t.name} evicted`);
        }
      }
      k.out(`node/${name} drained${K.suffix(dry)}`);
      return 0;
    },
  });
})();
