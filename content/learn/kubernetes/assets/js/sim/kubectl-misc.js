/* kubectl-misc.js (owner: kubectl). logs, exec, attach, cp, port-forward, top, auth, config,
 * explain, api-resources, api-versions, version, cluster-info, events, wait, completion, options,
 * proxy, debug, plugin, kustomize, certificate. */
(function () {
  'use strict';

  const KS = globalThis.KubeSim;
  const K = KS.kubectl;
  const { F, FL } = K;
  const meta = (o) => (o && o.metadata) || {};

  /* ------------------------------------------------------------- pod lookup */

  // ActivePods ordering (reversed): assigned, running, ready, older first.
  function mostActive(pods) {
    const rank = (p) => {
      const st = p.status || {};
      const ready = (st.conditions || []).some((c) => c.type === 'Ready' && c.status === 'True');
      return [(p.spec || {}).nodeName ? 1 : 0, { Running: 2, Unknown: 1, Pending: 0 }[st.phase] || 0, ready ? 1 : 0];
    };
    return pods.slice().sort((a, b) => {
      const ra = rank(a), rb = rank(b);
      for (let i = 0; i < ra.length; i += 1) if (ra[i] !== rb[i]) return rb[i] - ra[i];
      return (K.toMs(meta(a).creationTimestamp) || 0) - (K.toMs(meta(b).creationTimestamp) || 0);
    });
  }

  function selectorOf(obj) {
    if (obj.kind === 'Service' || obj.kind === 'ReplicationController') return obj.spec && obj.spec.selector ? { matchLabels: obj.spec.selector } : null;
    return obj.spec && obj.spec.selector;
  }

  // "web", "pod/web", "deploy/web" -> { pod, pods }
  function resolvePods(k, arg) {
    if (!arg.includes('/')) {
      const def = k.kind('pods');
      return { pod: k.getObj(def, arg), pods: null };
    }
    const [type, name] = arg.split('/');
    const def = k.kind(type);
    const obj = k.getObj(def, name);
    if (def.kind === 'Pod') return { pod: obj, pods: null };
    const sel = selectorOf(obj);
    if (!sel) throw K.fail(`cannot attach to ${def.kind}: selector for ${def.kind} not implemented`);
    const pods = mostActive((k.rawCluster.all('Pod', k.namespace) || []).filter((p) => K.matchSelector(sel, meta(p).labels) && !meta(p).deletionTimestamp));
    if (!pods.length) throw K.fail(`timed out waiting for the condition`);
    return { pod: pods[0], pods };
  }

  function containerNames(pod) {
    const s = pod.spec || {};
    return {
      init: (s.initContainers || []).map((c) => c.name),
      main: (s.containers || []).map((c) => c.name),
      ephem: (s.ephemeralContainers || []).map((c) => c.name),
    };
  }
  function defaultContainer(k, pod, quiet) {
    const n = containerNames(pod);
    const ann = (meta(pod).annotations || {})['kubectl.kubernetes.io/default-container'];
    const chosen = ann && n.main.includes(ann) ? ann : n.main[0];
    const total = n.init.length + n.main.length + n.ephem.length;
    if (!quiet && total > 1 && !ann) {
      const all = n.main.concat(n.init.map((x) => x + ' (init)'), n.ephem.map((x) => x + ' (ephem)'));
      k.err(`Defaulted container "${chosen}" out of: ${all.join(', ')}`);
    }
    return chosen;
  }
  function validContainer(pod, name) {
    const n = containerNames(pod);
    return n.init.includes(name) || n.main.includes(name) || n.ephem.includes(name);
  }

  /* ------------------------------------------------------------------ logs */

  async function runLogs(k) {
    const f = k.flags;
    const c = k.cluster;
    let pods;
    let containerArg = f.container;
    if (f.selector) {
      if (k.args.length) throw K.fail('only a selector (-l) or a POD name is allowed');
      pods = K.sortItems(k.list(k.kind('pods'), { labelSelector: f.selector, allNamespaces: f['all-namespaces'] }));
      if (!pods.length) { k.err(`No resources found in ${k.namespace} namespace.`); return 0; }
    } else {
      if (!k.args.length) {
        throw K.raw("error: expected 'logs [-f] [-p] (POD | TYPE/NAME) [-c CONTAINER]'.\nPOD or TYPE/NAME is a required argument for the logs command\nSee 'kubectl logs -h' for help and examples");
      }
      if (k.args.length > 2) throw K.usageError(k, "expected 'logs [-f] [-p] (POD | TYPE/NAME) [-c CONTAINER]'.\nPOD or TYPE/NAME is a required argument for the logs command");
      if (k.args[1]) containerArg = k.args[1];
      const r = resolvePods(k, k.args[0]);
      if (r.pods && r.pods.length > 1) k.err(`Found ${r.pods.length} pods, using pod/${meta(r.pod).name}`);
      pods = [r.pod];
    }
    if (f.follow && pods.length > f['max-log-requests']) {
      throw K.fail(`you are attempting to follow ${pods.length} log streams, but maximum allowed concurrency is ${f['max-log-requests']}, use --max-log-requests to increase the limit`);
    }
    const multi = !!f.selector;
    const tail = f.tail >= 0 ? f.tail : (multi ? 10 : -1);
    const since = f.since ? Math.round(K.parseGoDuration(f.since) / 1000) : (f['since-time'] ? Math.max(0, Math.round((k.now() - K.toMs(f['since-time'])) / 1000)) : undefined);
    const streams = [];
    pods.forEach((pod) => {
      let names;
      if (f['all-containers']) { const n = containerNames(pod); names = n.init.concat(n.main, n.ephem); }
      else if (containerArg) names = [containerArg];
      else names = [defaultContainer(k, pod, multi)];
      names.forEach((cn) => streams.push({ pod, container: cn }));
    });
    let failed = 0;
    const prefix = (s) => (f.prefix ? `[pod/${meta(s.pod).name}/${s.container}] ` : '');
    for (const s of streams) {
      if (!validContainer(s.pod, s.container)) {
        k.printErr(`Error from server (BadRequest): container ${s.container} is not valid for pod ${meta(s.pod).name}`);
        failed += 1;
        continue;
      }
      const opts = { container: s.container, previous: !!f.previous, timestamps: !!f.timestamps };
      if (tail >= 0) opts.tailLines = tail;
      if (since != null) opts.sinceSeconds = since;
      const res = c.logs(meta(s.pod).namespace, meta(s.pod).name, opts);
      if (!res || res.ok === false) {
        k.printErr(K.formatApiError((res && res.status) || { reason: 'BadRequest', message: 'unable to retrieve container logs' }));
        failed += 1;
        s.dead = true;
        continue;
      }
      (res.lines || []).forEach((l) => k.out(prefix(s) + l));
    }
    if (!f.follow || failed === streams.length) return failed ? 1 : 0;
    return followLogs(k, streams.filter((s) => !s.dead), prefix);
  }

  async function followLogs(k, streams, prefix) {
    const c = k.rawCluster;
    const unsubs = [];
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const live = new Set(streams);
    const finished = (s) => { live.delete(s); if (!live.size) resolveDone(); };
    streams.forEach((s) => {
      const ns = meta(s.pod).namespace, pn = meta(s.pod).name;
      if (typeof c.onLog === 'function') unsubs.push(c.onLog(ns, pn, s.container, (line) => k.out(prefix(s) + line)));
      if (typeof c.watch === 'function') {
        unsubs.push(c.watch({ kind: 'Pod', namespace: ns, name: pn }, (ev) => {
          if (!ev || ev.type === 'DELETED') { finished(s); return; }
          const cs = ((ev.object.status || {}).containerStatuses || []).concat((ev.object.status || {}).initContainerStatuses || []).find((x) => x.name === s.container);
          if (cs && cs.state && cs.state.terminated && (((ev.object.spec || {}).restartPolicy) === 'Never' || ['Succeeded', 'Failed'].includes((ev.object.status || {}).phase))) finished(s);
        }));
      }
    });
    await Promise.race([k.waitForInterrupt(), done]);
    unsubs.forEach((u) => { try { if (typeof u === 'function') u(); } catch (e) { /* ignore */ } });
    return k.interrupted ? 130 : 0;
  }

  K.define('logs', {
    short: 'Print the logs for a container in a pod',
    long: 'Print the logs for a container in a pod or specified resource. If the pod has only one container, the container name is optional.',
    example: `  # Return snapshot logs from pod nginx with only one container
  kubectl logs nginx

  # Return snapshot logs from pod nginx, prefixing each line with the source pod and container name
  kubectl logs nginx --prefix

  # Return snapshot logs from pod nginx, limiting output to 500 bytes
  kubectl logs nginx --limit-bytes=500

  # Return snapshot logs from pod nginx, waiting up to 20 seconds for it to start running.
  kubectl logs nginx --pod-running-timeout=20s

  # Return snapshot logs from pod nginx with multi containers
  kubectl logs nginx --all-containers=true

  # Return snapshot logs from all pods in the deployment nginx
  kubectl logs deployment/nginx --all-pods=true

  # Return snapshot logs from all containers in pods defined by label app=nginx
  kubectl logs -l app=nginx --all-containers=true

  # Return snapshot of previous terminated ruby container logs from pod web-1
  kubectl logs -p -c ruby web-1

  # Begin streaming the logs from pod nginx, continuing even if errors occur
  kubectl logs nginx -f --ignore-errors=true

  # Begin streaming the logs of the ruby container in pod web-1
  kubectl logs -f -c ruby web-1

  # Begin streaming the logs from all containers in pods defined by label app=nginx
  kubectl logs -f -l app=nginx --all-containers=true

  # Display only the most recent 20 lines of output in pod nginx
  kubectl logs --tail=20 nginx

  # Show all logs from pod nginx written in the last hour
  kubectl logs --since=1h nginx

  # Return snapshot logs from first container of a job named hello
  kubectl logs job/hello

  # Return snapshot logs from container nginx-1 of a deployment named nginx
  kubectl logs deployment/nginx -c nginx-1`,
    use: 'logs [-f] [-p] (POD | TYPE/NAME) [-c CONTAINER]',
    flags: [F('all-containers', 'bool', false, 'Get all containers\' logs in the pod(s).'), FL.allNamespaces,
      F('all-pods', 'bool', false, 'Get logs from all pod(s). Sets prefix to true.'),
      FL.container('Print the logs of this container'),
      F('follow', 'bool', false, 'Specify if the logs should be streamed.', { short: 'f' }),
      F('ignore-errors', 'bool', false, 'If watching / following pod logs, allow for any errors that occur to be non-fatal'),
      F('insecure-skip-tls-verify-backend', 'bool', false, 'Skip verifying the identity of the kubelet that logs are requested from.'),
      F('limit-bytes', 'int', 0, 'Maximum bytes of logs to return. Defaults to no limit.'),
      F('max-log-requests', 'int', 5, 'Specify maximum number of concurrent logs to follow when using by a selector. Defaults to 5.'),
      F('pod-running-timeout', 'duration', '20s', 'The length of time (like 5s, 2m, or 3h, higher than zero) to wait until at least one pod is running'),
      F('prefix', 'bool', false, 'Prefix each log line with the log source (pod name and container name)'),
      F('previous', 'bool', false, 'If true, print the logs for the previous instance of the container in a pod if it exists.', { short: 'p' }),
      FL.selector, F('since', 'duration', '0s', 'Only return logs newer than a relative duration like 5s, 2m, or 3h. Defaults to all logs. Only one of since-time / since may be used.'),
      F('since-time', 'string', '', 'Only return logs after a specific date (RFC3339). Defaults to all logs. Only one of since-time / since may be used.'),
      F('tail', 'int', -1, 'Lines of recent log file to display. Defaults to -1 with no selector, showing all log lines otherwise 10, if a selector is provided.'),
      F('timestamps', 'bool', false, 'Include timestamps on each line in the log output')],
    run: (k) => {
      if (k.flags.since === '0s') k.flags.since = '';
      if (k.flags['all-pods'] && k.args[0] && k.args[0].includes('/')) {
        const r = resolvePods(k, k.args[0]);
        k.flags.prefix = true;
        const sel = r.pods ? r.pods : [r.pod];
        return (async () => {
          let code = 0;
          for (const p of sel) {
            const sub = Object.create(k);
            sub.args = [meta(p).name];
            sub.flags = Object.assign({}, k.flags, { 'all-pods': false });
            code = (await runLogs(sub)) || code;
          }
          return code;
        })();
      }
      return runLogs(k);
    },
  });

  /* ------------------------------------------------------- exec and attach */

  async function execIn(k, pod, container, argv, opts) {
    const session = k.ctx.session;
    if (!session || typeof session.execInContainer !== 'function') throw K.fail('unable to upgrade connection: no terminal session available');
    const code = await session.execInContainer({ namespace: meta(pod).namespace, pod: meta(pod).name, container }, argv, opts);
    if (code && code !== 130 && !(opts.tty && code === 0)) k.err(`command terminated with exit code ${code}`);
    return code;
  }

  K.define('exec', {
    short: 'Execute a command in a container',
    long: 'Execute a command in a container.',
    example: `  # Get output from running the 'date' command from pod mypod, using the first container by default
  kubectl exec mypod -- date

  # Get output from running the 'date' command in ruby-container from pod mypod
  kubectl exec mypod -c ruby-container -- date

  # Switch to raw terminal mode; sends stdin to 'bash' in ruby-container from pod mypod
  # and sends stdout/stderr from 'bash' back to the client
  kubectl exec mypod -c ruby-container -i -t -- bash -il

  # List contents of /usr from the first container of pod mypod and sort by modification time
  # If the command you want to execute in the pod has any flags in common (e.g. -i),
  # you must use two dashes (--) to separate your command's flags/arguments
  # Also note, do not surround your command and its flags/arguments with quotes
  # unless that is how you would execute it normally (i.e., do ls -t /usr, not "ls -t /usr")
  kubectl exec mypod -i -t -- ls -t /usr

  # Get output from running 'date' command from the first pod of the deployment mydeployment, using the first container by default
  kubectl exec deploy/mydeployment -- date

  # Get output from running 'date' command from the first pod of the service myservice, using the first container by default
  kubectl exec svc/myservice -- date`,
    use: 'exec (POD | TYPE/NAME) [-c CONTAINER] [flags] -- COMMAND [args...]',
    flags: [FL.container('Container name. If omitted, use the kubectl.kubernetes.io/default-container annotation for selecting the container to be attached or the first container in the pod will be chosen'),
      FL.filename('to use to exec into the resource'),
      F('pod-running-timeout', 'duration', '1m0s', 'The length of time (like 5s, 2m, or 3h, higher than zero) to wait until at least one pod is running'),
      F('quiet', 'bool', false, 'Only print output from the remote session', { short: 'q' }),
      F('stdin', 'bool', false, 'Pass stdin to the container', { short: 'i' }),
      F('tty', 'bool', false, 'Stdin is a TTY', { short: 't' })],
    async run(k) {
      if (!k.args.length) throw K.usageError(k, 'pod, type/name or --filename must be specified');
      if (k.args.length > 1) throw K.usageError(k, 'exec [POD] [COMMAND] is not supported anymore. Use exec [POD] -- [COMMAND] instead');
      const argv = k.dash || [];
      if (!argv.length) throw K.usageError(k, 'you must specify at least one command for the container');
      const { pod } = resolvePods(k, k.args[0]);
      const phase = (pod.status || {}).phase;
      if (phase === 'Succeeded' || phase === 'Failed') throw K.fail(`cannot exec into a container in a completed pod; current phase is ${phase}`);
      const container = k.flags.container || defaultContainer(k, pod, k.flags.quiet);
      if (!validContainer(pod, container)) throw K.fail(`container ${container} not found in pod ${meta(pod).name}`);
      const cs = ((pod.status || {}).containerStatuses || []).concat((pod.status || {}).initContainerStatuses || [], (pod.status || {}).ephemeralContainerStatuses || []).find((x) => x.name === container);
      if (!cs || !cs.state || !cs.state.running) throw K.fail(`unable to upgrade connection: container not found ("${container}")`);
      if (k.flags.tty && !k.flags.stdin && !k.flags.quiet) k.err('Unable to use a TTY - input is not a terminal or the right kind of file');
      return execIn(k, pod, container, argv, { interactive: !!k.flags.stdin, tty: !!(k.flags.tty && k.flags.stdin) });
    },
  });

  K.define('attach', {
    short: 'Attach to a running container',
    long: 'Attach to a process that is already running inside an existing container.',
    example: `  # Get output from running pod mypod; use the 'kubectl.kubernetes.io/default-container' annotation
  # for selecting the container to be attached or the first container in the pod will be chosen
  kubectl attach mypod

  # Get output from ruby-container from pod mypod
  kubectl attach mypod -c ruby-container

  # Switch to raw terminal mode; sends stdin to 'bash' in ruby-container from pod mypod
  # and sends stdout/stderr from 'bash' back to the client
  kubectl attach mypod -c ruby-container -i -t`,
    use: 'attach (POD | TYPE/NAME) -c CONTAINER',
    flags: [FL.container('Container name. If omitted, use the kubectl.kubernetes.io/default-container annotation for selecting the container to be attached or the first container in the pod will be chosen'),
      F('pod-running-timeout', 'duration', '1m0s', 'The length of time (like 5s, 2m, or 3h, higher than zero) to wait until at least one pod is running'),
      F('quiet', 'bool', false, 'Only print output from the remote session', { short: 'q' }),
      F('stdin', 'bool', false, 'Pass stdin to the container', { short: 'i' }), F('tty', 'bool', false, 'Stdin is a TTY', { short: 't' })],
    async run(k) {
      if (k.args.length !== 1) throw K.usageError(k, 'expected POD, TYPE/NAME, or TYPE NAME, (at most 2 arguments) saw 0: []');
      const { pod } = resolvePods(k, k.args[0]);
      const container = k.flags.container || defaultContainer(k, pod, k.flags.quiet);
      const cs = ((pod.status || {}).containerStatuses || []).find((x) => x.name === container);
      if (!cs || !cs.state || !cs.state.running) throw K.fail(`cannot attach a container in a completed pod; current phase is ${(pod.status || {}).phase}`);
      if (k.flags.stdin && k.flags.tty) {
        if (!k.flags.quiet) k.err("If you don't see a command prompt, try pressing enter.");
        return execIn(k, pod, container, null, { interactive: true, tty: true });
      }
      return followLogs(k, [{ pod, container }], () => '');
    },
  });

  /* -------------------------------------------------------------------- cp */

  function parseCpSpec(k, spec) {
    const m = /^(?:([a-z0-9][-a-z0-9.]*)\/)?([a-z0-9][-a-z0-9.]*):(.*)$/.exec(spec);
    if (!m || spec.startsWith('/') || spec.startsWith('.')) return { local: spec };
    return { namespace: m[1] || k.namespace, pod: m[2], path: m[3] };
  }
  K.define('cp', {
    short: 'Copy files and directories to and from containers',
    long: 'Copy files and directories to and from containers.',
    example: `  # !!!Important Note!!!
  # Requires that the 'tar' binary is present in your container
  # image.  If 'tar' is not present, 'kubectl cp' will fail.
  #
  # For advanced use cases, such as symlinks, wildcard expansion or
  # file mode preservation, consider using 'kubectl exec'.

  # Copy /tmp/foo local file to /tmp/bar in a remote pod in namespace <some-namespace>
  tar cf - /tmp/foo | kubectl exec -i -n <some-namespace> <some-pod> -- tar xf - -C /tmp/bar

  # Copy /tmp/foo from a remote pod to /tmp/bar locally
  kubectl exec -n <some-namespace> <some-pod> -- tar cf - /tmp/foo | tar xf - -C /tmp/bar

  # Copy /tmp/foo_dir local directory to /tmp/bar_dir in a remote pod in the default namespace
  kubectl cp /tmp/foo_dir <some-pod>:/tmp/bar_dir

  # Copy /tmp/foo local file to /tmp/bar in a remote pod in a specific container
  kubectl cp /tmp/foo <some-pod>:/tmp/bar -c <specific-container>

  # Copy /tmp/foo local file to /tmp/bar in a remote pod in namespace <some-namespace>
  kubectl cp /tmp/foo <some-namespace>/<some-pod>:/tmp/bar

  # Copy /tmp/foo from a remote pod to /tmp/bar locally
  kubectl cp <some-namespace>/<some-pod>:/tmp/foo /tmp/bar`,
    use: 'cp <file-spec-src> <file-spec-dest>',
    flags: [FL.container('Container name. If omitted, use the kubectl.kubernetes.io/default-container annotation for selecting the container to be attached or the first container in the pod will be chosen'),
      F('no-preserve', 'bool', false, 'The copied file/directory\'s ownership and permissions will not be preserved in the container'),
      F('retries', 'int', 0, 'Set number of retries to complete a copy operation from a container. Specify 0 to disable or any negative value for infinite retrying. The default is 0 (no retry).')],
    run(k) {
      if (k.args.length !== 2) throw K.usageError(k, 'source and destination are required');
      const src = parseCpSpec(k, k.args[0]), dst = parseCpSpec(k, k.args[1]);
      if (src.local != null && dst.local != null) throw K.fail('one of src or dest must be a remote file specification');
      if (src.local == null && dst.local == null) throw K.fail('one of src or dest must be a local file specification');
      const remote = src.local == null ? src : dst;
      const pod = k.getObj(k.kind('pods'), remote.pod, remote.namespace);
      const container = k.flags.container || defaultContainer(k, pod, true);
      const res = k.cluster.containerView(remote.namespace, remote.pod, container);
      if (!res || res.ok === false) throw K.apiError((res && res.status) || { reason: 'BadRequest', message: 'container not found' });
      const view = res.view;
      const busybox = /busybox|alpine/.test(String((view.image && view.image.repo) || ''));
      const exists = (fs, p) => { try { const st = fs.stat(p); return !!st && typeof st === 'object'; } catch (e) { return false; } };
      const isDir = (fs, p) => { try { const st = fs.stat(p); return !!st && (st.type === 'dir' || st.type === 'directory' || st.isDirectory === true); } catch (e) { return false; } };
      const names = (fs, p) => { try { return (fs.list(p) || []).map((e) => (typeof e === 'string' ? e : e.name)); } catch (e) { return []; } };
      const host = k.fs;
      if (src.local == null) {
        if (!exists(view.fs, src.path)) {
          k.err(`tar: ${src.path.replace(/^\//, '')}: Cannot stat: No such file or directory`);
          k.err('tar: Exiting with failure status due to previous errors');
          throw K.fail(`${src.path} no such file or directory`);
        }
        if (src.path.startsWith('/')) k.err(busybox ? "tar: removing leading '/' from member names" : "tar: Removing leading `/' from member names");
        let dest = k.resolvePath(dst.local);
        const copy = (from, to) => {
          if (isDir(view.fs, from)) {
            if (typeof host.mkdir === 'function') host.mkdir(to, { parents: true });
            names(view.fs, from).forEach((n) => copy(from.replace(/\/$/, '') + '/' + n, to + '/' + n));
            return;
          }
          const content = view.fs.read(from);
          host.write(to, typeof content === 'string' ? content : '');
        };
        if (K.isDir(k, dest) && !isDir(view.fs, src.path)) dest = dest + '/' + src.path.split('/').pop();
        copy(src.path, dest);
        return 0;
      }
      const from = k.resolvePath(src.local);
      if (!K.exists(k, from)) throw K.fail(`${src.local} doesn't exist in local filesystem`);
      let to = dst.path;
      if (isDir(view.fs, to) && !K.isDir(k, from)) to = to.replace(/\/$/, '') + '/' + from.split('/').pop();
      const put = (a, b) => {
        if (K.isDir(k, a)) {
          if (typeof view.fs.mkdir === 'function') view.fs.mkdir(b, { parents: true });
          K.listDir(k, a).forEach((n) => put(a + '/' + n, b + '/' + n));
          return;
        }
        const err = view.fs.write(b, k.readFile(a) || '');
        if (typeof err === 'string' && err) {
          k.err(`tar: ${b.replace(/^\//, '')}: Cannot open: ${err.replace(/^.*: /, '')}`);
          throw K.raw('tar: Exiting with failure status due to previous errors\ncommand terminated with exit code 2', 2);
        }
      };
      put(from, to);
      return 0;
    },
  });

  /* ---------------------------------------------------------- port-forward */

  function parsePorts(specs) {
    return specs.map((s) => {
      const parts = String(s).split(':');
      if (parts.length > 2) throw K.fail(`invalid port format '${s}'`);
      const local = parts.length === 2 ? parts[0] : parts[0];
      const remote = parts.length === 2 ? parts[1] : parts[0];
      if (remote === '' || !/^\d+$/.test(remote) && !/^[a-z][-a-z0-9]*$/.test(remote)) throw K.fail(`invalid port format '${s}'`);
      return { local: local === '' ? null : parseInt(local, 10), remote };
    });
  }
  K.define('port-forward', {
    short: 'Forward one or more local ports to a pod',
    long: `Forward one or more local ports to a pod.

 Use resource type/name such as deployment/mydeployment to select a pod. Resource type defaults to 'pod' if omitted.

 If there are multiple pods matching the criteria, a pod will be selected automatically. The forwarding session ends
when the selected pod terminates, and a rerun of the command is needed to resume forwarding.`,
    example: `  # Listen on ports 5000 and 6000 locally, forwarding data to/from ports 5000 and 6000 in the pod
  kubectl port-forward pod/mypod 5000 6000

  # Listen on ports 5000 and 6000 locally, forwarding data to/from ports 5000 and 6000 in a pod selected by the deployment
  kubectl port-forward deployment/mydeployment 5000 6000

  # Listen on port 8443 locally, forwarding to the targetPort of the service's port named "https" in a pod selected by the service
  kubectl port-forward service/myservice 8443:https

  # Listen on port 8888 locally, forwarding to 5000 in the pod
  kubectl port-forward pod/mypod 8888:5000

  # Listen on port 8888 on all addresses, forwarding to 5000 in the pod
  kubectl port-forward --address 0.0.0.0 pod/mypod 8888:5000

  # Listen on port 8888 on localhost and selected IP, forwarding to 5000 in the pod
  kubectl port-forward --address localhost,10.19.21.23 pod/mypod 8888:5000

  # Listen on a random port locally, forwarding to 5000 in the pod
  kubectl port-forward pod/mypod :5000`,
    use: 'port-forward TYPE/NAME [options] [LOCAL_PORT:]REMOTE_PORT [...[LOCAL_PORT_N:]REMOTE_PORT_N]',
    flags: [F('address', 'slice', ['localhost'], 'Addresses to listen on (comma separated). Only accepts IP addresses or localhost as a value. When localhost is supplied, kubectl will try to bind on both 127.0.0.1 and ::1 and will fail if neither of these addresses are available to bind.'),
      F('pod-running-timeout', 'duration', '1m0s', 'The length of time (like 5s, 2m, or 3h, higher than zero) to wait until at least one pod is running')],
    async run(k) {
      if (k.args.length < 2) throw K.usageError(k, 'TYPE/NAME and list of ports are required for port-forward');
      const target = k.args[0];
      const ports = parsePorts(k.args.slice(1));
      let svc = null;
      if (target.includes('/')) {
        const [type, name] = target.split('/');
        const def = k.kind(type);
        if (def.kind === 'Service') svc = k.getObj(def, name);
      }
      const { pod } = resolvePods(k, target);
      const phase = (pod.status || {}).phase;
      if (phase !== 'Running') throw K.fail(`unable to forward port because pod is not running. Current status=${phase || 'Pending'}`);
      const containers = (pod.spec.containers || []);
      const namedPort = (name) => {
        for (const c of containers) for (const p of (c.ports || [])) if (p.name === name) return p.containerPort;
        return null;
      };
      const forwards = ports.map((p) => {
        let remote = p.remote;
        if (svc) {
          const sp = (svc.spec.ports || []).find((x) => String(x.port) === String(remote) || x.name === remote);
          if (!sp) throw K.fail(`Service ${meta(svc).name} does not have a service port ${remote}`);
          const tp = sp.targetPort == null ? sp.port : sp.targetPort;
          remote = /^\d+$/.test(String(tp)) ? parseInt(tp, 10) : namedPort(tp);
          if (remote == null) throw K.fail(`Pod '${meta(pod).name}' does not have a named port '${tp}'`);
          if (p.local == null && /^\d+$/.test(p.remote)) p.local = parseInt(p.remote, 10);
        } else if (!/^\d+$/.test(String(remote))) {
          const n = namedPort(remote);
          if (n == null) throw K.fail(`Pod '${meta(pod).name}' does not have a named port '${remote}'`);
          remote = n;
        } else remote = parseInt(remote, 10);
        const local = p.local != null ? p.local : (p.remote && /^\d+$/.test(p.remote) && k.args.slice(1).some((s) => !s.includes(':')) ? remote : 30000 + ((k.pid * 7 + remote) % 30000));
        return { local, remote };
      });
      const net = k.cluster.network;
      if (!net || typeof net.addPortForward !== 'function') throw K.fail('unable to forward ports: port forwarding is not supported by this cluster');
      const addrs = (k.flags.address || ['localhost']);
      const ids = [];
      for (const fw of forwards) {
        let id;
        try {
          id = net.addPortForward({ localPort: fw.local, namespace: meta(pod).namespace, target: meta(pod).name, remotePort: fw.remote, address: addrs.join(','),
            onConnection: () => k.out(`Handling connection for ${fw.local}`) });
        } catch (e) { id = { ok: false, error: (e && e.message) || String(e) }; }
        if (id == null || id === false || (typeof id === 'object' && id.ok === false)) {
          ids.forEach((x) => net.removePortForward(x));
          const bind = (h) => `unable to create listener: Error listen ${h === '[::1]' ? 'tcp6' : 'tcp4'} ${h}:${fw.local}: bind: address already in use`;
          k.err(`Unable to listen on port ${fw.local}: Listeners failed to create with the following errors: [${bind('127.0.0.1')} ${bind('[::1]')}]`);
          throw K.fail(`unable to listen on any of the requested ports: [{${fw.local} ${fw.remote}}]`);
        }
        ids.push(id);
        addrs.forEach((a) => {
          if (a === 'localhost') { k.out(`Forwarding from 127.0.0.1:${fw.local} -> ${fw.remote}`); k.out(`Forwarding from [::1]:${fw.local} -> ${fw.remote}`); }
          else k.out(`Forwarding from ${a}:${fw.local} -> ${fw.remote}`);
        });
      }
      await k.waitForInterrupt();
      ids.forEach((id) => { try { net.removePortForward(id); } catch (e) { /* ignore */ } });
      return 0;
    },
  });

  /* ------------------------------------------------------------------- top */

  const topTable = (rows) => K.tabwrite(rows.map((r) => r.join('\t') + '\t'), { minwidth: 6, padding: 3 });
  const mib = (bytes) => `${Math.floor((bytes || 0) / (1024 * 1024))}Mi`;
  const milli = (m) => `${Math.round(m || 0)}m`;

  K.define('top', {
    short: 'Display resource (CPU/memory) usage',
    long: `Display resource (CPU/memory) usage.

 This command provides a view of recent resource usage of nodes and pods. It fetches metrics from the Metrics Server,
which aggregates this data from the kubelet on each node. The Metrics Server must be installed and running in the
cluster for this command to work.

 The metrics shown are specifically optimized for Kubernetes autoscaling decisions, such as those made by the Horizontal
Pod Autoscaler (HPA) and Vertical Pod Autoscaler (VPA). Because of this, the values may not match those from standard OS
tools like 'top', as the metrics are designed to provide a stable signal for autoscalers rather than for pinpoint
accuracy.

 When to use this command:

  *  For on-the-fly spot-checks of resource usage (e.g. identify which pods are consuming the most resources at a
glance).
  *  To get a quick, high-level overview of resource consumption across your cluster.

 When to use other tools:

  *  For debugging performance issues or for analysis of historical metrics, use a monitoring solution like Prometheus.
  *  For precise, OS-level usage data, use tools like 'top' or 'htop' inside the container.`,
    flags: [],
  });

  function requireMetrics(k) {
    const c = k.cluster;
    if (!c.metrics || typeof c.metrics.available !== 'function' || !c.metrics.available()) throw K.fail('Metrics API not available');
    return c;
  }
  K.define('top pod', {
    aliases: ['pods', 'po'],
    short: 'Display resource (CPU/memory) usage of pods',
    long: `Display resource (CPU/memory) usage of pods.

 The 'top pod' command allows you to see the resource consumption of pods.

 Due to the metrics pipeline delay, they may be unavailable for a few minutes since pod creation.`,
    example: `  # Show metrics for all pods in the default namespace
  kubectl top pod

  # Show metrics for all pods in the given namespace
  kubectl top pod --namespace=NAMESPACE

  # Show metrics for a given pod and its containers
  kubectl top pod POD_NAME --containers

  # Show metrics for the pods defined by label name=myLabel
  kubectl top pod -l name=myLabel`,
    use: 'pod [NAME | -l label]',
    flags: [FL.allNamespaces, F('containers', 'bool', false, 'If present, print usage of containers within a pod.'), FL.fieldSelector,
      F('no-headers', 'bool', false, 'If present, print output without headers.'), FL.selector,
      F('sort-by', 'string', '', 'If non-empty, sort pods list using specified field. The field can be either \'cpu\' or \'memory\'.'),
      F('sum', 'bool', false, 'Print the sum of the resource usage'), F('use-protocol-buffers', 'bool', true, 'Enables using protocol-buffers to access Metrics API.')],
    run(k) {
      const c = requireMetrics(k);
      const f = k.flags;
      const def = k.kind('pods');
      const pods = k.args[0] ? [k.getObj(def, k.args[0])] : k.list(def, { allNamespaces: f['all-namespaces'], labelSelector: f.selector, fieldSelector: f['field-selector'] });
      if (!pods.length) { k.err(f['all-namespaces'] ? 'No resources found' : `No resources found in ${k.namespace} namespace.`); return 0; }
      let entries = pods.map((p) => ({ p, m: c.metrics.pod(meta(p).namespace, meta(p).name) })).filter((x) => x.m);
      if (!entries.length) throw K.fail('metrics not available yet');
      const total = (m, key) => (m.containers || []).reduce((n, x) => n + (x[key] || 0), 0);
      if (f['sort-by'] === 'cpu') entries.sort((a, b) => total(b.m, 'cpuMilli') - total(a.m, 'cpuMilli'));
      else if (f['sort-by'] === 'memory') entries.sort((a, b) => total(b.m, 'memoryBytes') - total(a.m, 'memoryBytes'));
      else if (f['sort-by']) throw K.fail(`--sort-by accepts only cpu or memory`);
      const ns = f['all-namespaces'];
      const rows = [];
      if (!f['no-headers']) rows.push((ns ? ['NAMESPACE'] : []).concat(f.containers ? ['POD', 'NAME'] : ['NAME'], ['CPU(cores)', 'MEMORY(bytes)']));
      let sumCpu = 0, sumMem = 0;
      entries.forEach(({ p, m }) => {
        const pre = ns ? [meta(p).namespace] : [];
        if (f.containers) (m.containers || []).forEach((x) => rows.push(pre.concat([meta(p).name, x.name, milli(x.cpuMilli), mib(x.memoryBytes)])));
        else rows.push(pre.concat([meta(p).name, milli(total(m, 'cpuMilli')), mib(total(m, 'memoryBytes'))]));
        sumCpu += total(m, 'cpuMilli'); sumMem += total(m, 'memoryBytes');
      });
      if (f.sum) {
        const blanks = rows[0].length - 2;
        rows.push(new Array(blanks).fill('').concat(['________', '________']));
        rows.push(new Array(blanks).fill('').concat([milli(sumCpu), mib(sumMem)]));
      }
      topTable(rows).forEach((l) => k.out(l));
      return 0;
    },
  });
  K.define('top node', {
    aliases: ['nodes', 'no'],
    short: 'Display resource (CPU/memory) usage of nodes',
    long: `Display resource (CPU/memory) usage of nodes.

 The top-node command allows you to see the resource consumption of nodes.`,
    example: '  # Show metrics for all nodes\n  kubectl top node\n  \n  # Show metrics for a given node\n  kubectl top node NODE_NAME',
    use: 'node [NAME | -l label]',
    flags: [F('no-headers', 'bool', false, 'If present, print output without headers'), FL.selector,
      F('show-capacity', 'bool', false, 'Print node resources based on Capacity instead of Allocatable(default) of the nodes.'),
      F('sort-by', 'string', '', 'If non-empty, sort nodes list using specified field. The field can be either \'cpu\' or \'memory\'.'),
      F('use-protocol-buffers', 'bool', true, 'Enables using protocol-buffers to access Metrics API.')],
    run(k) {
      const c = requireMetrics(k);
      const def = k.kind('nodes');
      const nodes = k.args[0] ? [k.getObj(def, k.args[0])] : k.list(def, { labelSelector: k.flags.selector });
      let entries = nodes.map((n) => ({ n, m: c.metrics.node(meta(n).name) }));
      if (!entries.some((x) => x.m)) throw K.fail('metrics not available yet');
      if (k.flags['sort-by'] === 'cpu') entries.sort((a, b) => ((b.m || {}).cpuMilli || 0) - ((a.m || {}).cpuMilli || 0));
      else if (k.flags['sort-by'] === 'memory') entries.sort((a, b) => ((b.m || {}).memoryBytes || 0) - ((a.m || {}).memoryBytes || 0));
      const rows = k.flags['no-headers'] ? [] : [['NAME', 'CPU(cores)', 'CPU(%)', 'MEMORY(bytes)', 'MEMORY(%)']];
      entries.forEach(({ n, m }) => {
        if (!m) { rows.push([meta(n).name, '<unknown>', '<unknown>', '<unknown>', '<unknown>']); return; }
        rows.push([meta(n).name, milli(m.cpuMilli), `${Math.round(m.cpuPercent || 0)}%`, mib(m.memoryBytes), `${Math.round(m.memoryPercent || 0)}%`]);
      });
      topTable(rows).forEach((l) => k.out(l));
      return 0;
    },
  });

  /* ------------------------------------------------------------------ auth */

  const KNOWN_VERBS = ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete', 'deletecollection', 'use', 'bind', 'impersonate', 'escalate', 'approve', 'sign', 'proxy', '*'];
  const NON_RESOURCE_VERBS = ['get', 'put', 'post', 'head', 'options', 'delete', 'patch', '*'];

  K.define('auth', {
    short: 'Inspect authorization',
    long: 'Inspect authorization.',
    flags: [],
  });

  K.define('auth can-i', {
    short: 'Check whether an action is allowed',
    long: `Check whether an action is allowed.

 VERB is a logical Kubernetes API verb like 'get', 'list', 'watch', 'delete', etc. TYPE is a Kubernetes resource.
Shortcuts and groups will be resolved. NONRESOURCEURL is a partial URL that starts with "/". NAME is the name of a
particular Kubernetes resource. This command pairs nicely with impersonation. See --as global flag.`,
    example: `  # Check to see if I can create pods in any namespace
  kubectl auth can-i create pods --all-namespaces

  # Check to see if I can list deployments in my current namespace
  kubectl auth can-i list deployments.apps

  # Check to see if service account "foo" of namespace "dev" can list pods in the namespace "prod"
  # You must be allowed to use impersonation for the global option "--as"
  kubectl auth can-i list pods --as=system:serviceaccount:dev:foo -n prod

  # Check to see if I can do everything in my current namespace ("*" means all)
  kubectl auth can-i '*' '*'

  # Check to see if I can get the job named "bar" in namespace "foo"
  kubectl auth can-i list jobs.batch/bar -n foo

  # Check to see if I can read pod logs
  kubectl auth can-i get pods --subresource=log

  # Check to see if I can access the URL /logs/
  kubectl auth can-i get /logs/

  # Check to see if I can approve certificates.k8s.io
  kubectl auth can-i approve certificates.k8s.io

  # List all allowed actions in namespace "foo"
  kubectl auth can-i --list --namespace=foo`,
    use: 'can-i VERB [TYPE | TYPE/NAME | NONRESOURCEURL]',
    flags: [FL.allNamespaces, F('list', 'bool', false, 'If true, prints all allowed actions.'),
      F('no-headers', 'bool', false, 'If true, prints allowed actions without headers'),
      F('quiet', 'bool', false, 'If true, suppress output and just return the exit code.', { short: 'q' }),
      F('subresource', 'string', '', 'SubResource such as pod/log or deployment/scale')],
    run(k) {
      const c = k.cluster;
      const user = k.user || K.ADMIN_USER;
      const ns = k.flags['all-namespaces'] ? '' : k.namespace;
      if (k.flags.list) {
        const rules = typeof c.rulesFor === 'function' ? c.rulesFor(user, ns) : [];
        const rows = K.ruleRows(rules);
        const lines = (k.flags['no-headers'] ? [] : ['Resources\tNon-Resource URLs\tResource Names\tVerbs'])
          .concat(rows.map((r) => `${r.res}\t${K.goList(r.urls)}\t${K.goList(r.names)}\t${K.goList(r.verbs)}`));
        K.tabwrite(lines, { minwidth: 6, padding: 3 }).forEach((l) => k.out(l));
        return 0;
      }
      if (k.args.length < 2) throw K.usageError(k, 'you must specify two arguments: verb resource or verb resource/resourceName.');
      const verb = k.args[0], target = k.args[1];
      const attrs = { verb, namespace: ns };
      if (target.startsWith('/')) {
        if (!NON_RESOURCE_VERBS.includes(verb)) k.warn(`verb '${verb}' is not a known verb`);
        attrs.nonResourceURL = target;
        attrs.path = target;
      } else {
        if (!KNOWN_VERBS.includes(verb)) k.warn(`verb '${verb}' is not a known verb`);
        const [type, name] = target.split('/');
        if (type === '*') { attrs.resource = '*'; attrs.group = '*'; }
        else {
          const def = K.resolveKind(c, type);
          if (def) {
            attrs.resource = def.plural; attrs.group = def.group || '';
            if (def.namespaced === false) attrs.namespace = '';
          } else {
            k.warn(`the server doesn't have a resource type '${type}'`);
            const dot = type.indexOf('.');
            attrs.resource = dot > 0 ? type.slice(0, dot) : type;
            attrs.group = dot > 0 ? type.slice(dot + 1) : '';
          }
        }
        if (name) attrs.name = name;
        if (k.flags.subresource) attrs.subresource = k.flags.subresource;
      }
      const r = c.authorize(user, attrs) || {};
      if (!k.flags.quiet) k.out(r.allowed ? 'yes' : 'no');
      return r.allowed ? 0 : 1;
    },
  });

  K.define('auth whoami', {
    short: 'Experimental: Check self subject attributes',
    long: `Experimental: Check who you are and your attributes (groups, extra).

        This command is helpful to get yourself aware of the current user attributes,
        especially when dynamic authentication, e.g., token webhook, auth proxy, or OIDC provider,
        is enabled in the Kubernetes cluster.`,
    example: '  # Get your subject attributes\n  kubectl auth whoami\n  \n  # Get your subject attributes in JSON format\n  kubectl auth whoami -o json',
    use: 'whoami',
    flags: FL.output(),
    run(k) {
      k.cluster;
      const u = k.user || K.ADMIN_USER;
      if (k.flags.output) {
        const ui = { username: u.name };
        if (u.uid) ui.uid = u.uid;
        if ((u.groups || []).length) ui.groups = u.groups.slice();
        if (u.extra) ui.extra = u.extra;
        return K.printObjects(k, [{ apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview', metadata: { creationTimestamp: K.rfc3339(k.now()) }, status: { userInfo: ui } }], { single: true });
      }
      const lines = ['ATTRIBUTE\tVALUE', `Username\t${u.name}`];
      if (u.uid) lines.push(`UID\t${u.uid}`);
      if ((u.groups || []).length) lines.push(`Groups\t${K.goList(u.groups)}`);
      Object.keys(u.extra || {}).sort().forEach((key) => lines.push(`Extra: ${key}\t${K.goList([].concat(u.extra[key]))}`));
      K.tabwrite(lines, { minwidth: 6, padding: 3 }).forEach((l) => k.out(l));
      return 0;
    },
  });

  K.define('auth reconcile', {
    short: 'Reconciles rules for RBAC role, role binding, cluster role, and cluster role binding objects',
    long: 'Reconciles rules for RBAC role, role binding, cluster role, and cluster role binding objects.',
    use: 'reconcile -f FILENAME',
    flags: [FL.filename('identifying the resource to reconcile.'), FL.dryRun, F('remove-extra-permissions', 'bool', false, 'If true, removes extra permissions added to roles'), F('remove-extra-subjects', 'bool', false, 'If true, removes extra subjects added to rolebindings')].concat(FL.output()),
    run(k) {
      const items = K.readManifests(k, k.flags.filename || [], k.flags.recursive);
      items.forEach(({ obj, source }) => {
        const def = K.mapObject(k, obj, source);
        K.placeObject(k, def, obj);
        const res = k.api(k.cluster.apply(obj, k.opts()));
        k.out(`${K.ref(def, meta(obj).name)} ${res.action === 'created' ? 'reconciled' : 'reconciled'}`);
      });
      return 0;
    },
  });

  /* ---------------------------------------------------------------- config */

  const KC_PATH = '/home/student/.kube/config';
  function kcPath(k) { return k.flags.kubeconfig || (k.ctx.env && k.ctx.env.KUBECONFIG) || KC_PATH; }
  function saveKc(k, kc) {
    const path = kcPath(k);
    if (k.resolvePath(path) === KC_PATH || !k.fs || typeof k.fs.write !== 'function') { k.world.kubeconfig = kc; return; }
    k.fs.write(k.resolvePath(path), K.toYAML(kc));
  }
  function list(kc, field) { if (!Array.isArray(kc[field])) kc[field] = []; return kc[field]; }
  function redact(kc) {
    (kc.clusters || []).forEach((c) => { if (c.cluster && c.cluster['certificate-authority-data']) c.cluster['certificate-authority-data'] = 'DATA+OMITTED'; });
    (kc.users || []).forEach((u) => {
      const x = u.user || {};
      ['client-certificate-data', 'client-key-data'].forEach((f) => { if (x[f]) x[f] = 'DATA+OMITTED'; });
      ['token', 'password'].forEach((f) => { if (x[f]) x[f] = 'REDACTED'; });
    });
    return kc;
  }

  K.define('config', {
    short: 'Modify kubeconfig files',
    long: `Modify kubeconfig files using subcommands like "kubectl config set current-context my-context".

 The loading order follows these rules:

  1.  If the --kubeconfig flag is set, then only that file is loaded. The flag may only be set once and no merging takes
place.
  2.  If $KUBECONFIG environment variable is set, then it is used as a list of paths (normal path delimiting rules for
your system). These paths are merged. When a value is modified, it is modified in the file that defines the stanza. When
a value is created, it is created in the first file that exists. If no files in the chain exist, then it creates the
last file in the list.
  3.  Otherwise, \${HOME}/.kube/config is used and no merging takes place.`,
    flags: [],
  });

  K.define('config view', {
    short: 'Display merged kubeconfig settings or a specified kubeconfig file',
    long: `Display merged kubeconfig settings or a specified kubeconfig file.

 You can use --output jsonpath={...} to extract specific values using a jsonpath expression.`,
    example: `  # Show merged kubeconfig settings
  kubectl config view

  # Show merged kubeconfig settings, raw certificate data, and exposed secrets
  kubectl config view --raw

  # Get the password for the e2e user
  kubectl config view -o jsonpath='{.users[?(@.name == "e2e")].user.password}'`,
    use: 'view',
    flags: [F('flatten', 'bool', false, 'Flatten the resulting kubeconfig file into self-contained output (useful for creating portable kubeconfig files)'),
      F('merge', 'bool', true, 'Merge the full hierarchy of kubeconfig files'),
      F('minify', 'bool', false, 'Remove all information not used by current-context from the output'),
      F('raw', 'bool', false, 'Display raw byte data and sensitive data')].concat([
      F('output', 'string', 'yaml', 'Output format. One of: (json, yaml, name, go-template, go-template-file, template, templatefile, jsonpath, jsonpath-as-json, jsonpath-file).', { short: 'o' }),
      F('template', 'string', '', 'Template string or path to template file to use when -o=go-template, -o=go-template-file.'),
      F('allow-missing-template-keys', 'bool', true, 'If true, ignore any errors in templates when a field or map key is missing in the template.')]),
    run(k) {
      let kc = K.clone(k.kubeconfig());
      if (k.flags.minify) {
        const cur = k.flags.context || kc['current-context'];
        if (!cur) throw K.fail('current-context must exist in order to minify');
        const ctx = K.named(kc.contexts, cur);
        if (!ctx) throw K.fail(`cannot locate context ${cur}`);
        kc.contexts = [ctx];
        kc['current-context'] = cur;
        kc.clusters = (kc.clusters || []).filter((c) => c.name === ctx.context.cluster);
        kc.users = (kc.users || []).filter((u) => u.name === ctx.context.user);
      }
      if (!k.flags.raw) kc = redact(kc);
      ['clusters', 'contexts', 'users'].forEach((f) => { if (Array.isArray(kc[f]) && !kc[f].length) kc[f] = null; });
      if (kc.preferences == null) kc.preferences = {};
      if (kc['current-context'] == null) kc['current-context'] = '';
      return K.printObjects(k, [kc], { single: true });
    },
  });

  K.define('config current-context', {
    short: 'Display the current-context',
    long: 'Display the current-context.',
    example: '  # Display the current-context\n  kubectl config current-context',
    use: 'current-context',
    flags: [],
    run(k) {
      const cur = k.kubeconfig()['current-context'];
      if (!cur) throw K.fail('current-context is not set');
      k.out(cur);
      return 0;
    },
  });

  K.define('config get-contexts', {
    short: 'Describe one or many contexts',
    long: 'Display one or many contexts from the kubeconfig file.',
    example: '  # List all the contexts in your kubeconfig file\n  kubectl config get-contexts\n  \n  # Describe one context in your kubeconfig file\n  kubectl config get-contexts my-context',
    use: 'get-contexts [(-o|--output=)name)]',
    flags: [F('no-headers', 'bool', false, 'When using the default or custom-column output format, don\'t print headers (default print headers).'),
      F('output', 'string', '', 'Output format. One of: (name).', { short: 'o' })],
    run(k) {
      const kc = k.kubeconfig();
      if (k.flags.output && k.flags.output !== 'name') throw K.fail(`output must be one of '' or 'name': ${k.flags.output}`);
      let ctxs = (kc.contexts || []).slice().sort((a, b) => (a.name < b.name ? -1 : 1));
      if (k.args.length) {
        const missing = k.args.find((n) => !K.named(ctxs, n));
        if (missing) throw K.fail(`context ${missing} not found`);
        ctxs = ctxs.filter((c) => k.args.includes(c.name));
      }
      if (k.flags.output === 'name') { ctxs.forEach((c) => k.out(c.name)); return 0; }
      const rows = k.flags['no-headers'] ? [] : [['CURRENT', 'NAME', 'CLUSTER', 'AUTHINFO', 'NAMESPACE']];
      ctxs.forEach((c) => rows.push([c.name === kc['current-context'] ? '*' : '', c.name, (c.context || {}).cluster || '', (c.context || {}).user || '', (c.context || {}).namespace || '']));
      K.table(rows).forEach((l) => k.out(l));
      return 0;
    },
  });

  [['get-clusters', 'clusters', 'Display clusters defined in the kubeconfig', '  # List the clusters that kubectl knows about\n  kubectl config get-clusters'],
    ['get-users', 'users', 'Display users defined in the kubeconfig', '  # List the users that kubectl knows about\n  kubectl config get-users']].forEach(([cmd, field, short, example]) => {
    K.define('config ' + cmd, {
      short, long: short + '.', example, use: cmd, flags: [],
      run(k) {
        k.out('NAME');
        (k.kubeconfig()[field] || []).map((e) => e.name).sort().forEach((n) => k.out(n));
        return 0;
      },
    });
  });

  K.define('config use-context', {
    aliases: ['use'],
    short: 'Set the current-context in a kubeconfig file',
    long: 'Set the current-context in a kubeconfig file.',
    example: '  # Use the context for the minikube cluster\n  kubectl config use-context minikube',
    use: 'use-context CONTEXT_NAME',
    flags: [],
    run(k) {
      if (k.args.length !== 1) throw K.usageError(k, 'Unexpected args: [' + k.args.join(' ') + ']');
      const kc = k.kubeconfig();
      const name = k.args[0];
      if (!K.named(kc.contexts, name)) throw K.fail(`no context exists with the name: "${name}"`);
      kc['current-context'] = name;
      saveKc(k, kc);
      k.out(`Switched to context "${name}".`);
      return 0;
    },
  });

  K.define('config set-context', {
    short: 'Set a context entry in kubeconfig',
    long: `Set a context entry in kubeconfig.

 Specifying a name that already exists will merge new fields on top of existing values for those fields.`,
    example: '  # Set the user field on the gce context entry without touching other values\n  kubectl config set-context gce --user=cluster-admin',
    use: 'set-context [NAME | --current] [--cluster=cluster_nickname] [--user=user_nickname] [--namespace=namespace]',
    flags: [F('current', 'bool', false, 'Modify the current context')],
    run(k) {
      const kc = k.kubeconfig();
      let name = k.args[0];
      if (k.flags.current) {
        if (k.args.length) throw K.fail('you cannot specify both a context name and --current');
        name = kc['current-context'];
        if (!name) throw K.fail('no current context is set');
      }
      if (!name) throw K.usageError(k, 'you must specify a non-empty context name or --current');
      const contexts = list(kc, 'contexts');
      let entry = K.named(contexts, name);
      const created = !entry;
      if (!entry) { entry = { context: {}, name }; contexts.push(entry); }
      entry.context = entry.context || {};
      if (k.set.cluster) entry.context.cluster = k.flags.cluster;
      if (k.set.user) entry.context.user = k.flags.user;
      if (k.set.namespace) entry.context.namespace = k.flags.namespace;
      Object.keys(entry.context).forEach((key) => { if (entry.context[key] === '') delete entry.context[key]; });
      saveKc(k, kc);
      k.out(`Context "${name}" ${created ? 'created' : 'modified'}.`);
      return 0;
    },
  });

  K.define('config set-cluster', {
    short: 'Set a cluster entry in kubeconfig',
    long: `Set a cluster entry in kubeconfig.

 Specifying a name that already exists will merge new fields on top of existing values for those fields.`,
    example: '  # Set only the server field on the e2e cluster entry without touching other values\n  kubectl config set-cluster e2e --server=https://1.2.3.4',
    use: 'set-cluster NAME [--server=server] [--certificate-authority=path/to/certificate/authority] [--insecure-skip-tls-verify=true] [--tls-server-name=example.com]',
    flags: [F('embed-certs', 'bool', false, 'embed-certs for the cluster entry in kubeconfig'), F('proxy-url', 'string', '', 'proxy-url for the cluster entry in kubeconfig')],
    run(k) {
      const name = k.args[0];
      if (!name) throw K.usageError(k, 'Unexpected args: []');
      const kc = k.kubeconfig();
      const clusters = list(kc, 'clusters');
      let entry = K.named(clusters, name);
      if (!entry) { entry = { cluster: {}, name }; clusters.push(entry); }
      if (k.set.server) entry.cluster.server = k.flags.server;
      if (k.set['certificate-authority']) entry.cluster['certificate-authority'] = k.flags['certificate-authority'];
      if (k.set['insecure-skip-tls-verify']) entry.cluster['insecure-skip-tls-verify'] = k.flags['insecure-skip-tls-verify'];
      if (k.set['tls-server-name']) entry.cluster['tls-server-name'] = k.flags['tls-server-name'];
      saveKc(k, kc);
      k.out(`Cluster "${name}" set.`);
      return 0;
    },
  });

  K.define('config set-credentials', {
    short: 'Set a user entry in kubeconfig',
    long: `Set a user entry in kubeconfig.

 Specifying a name that already exists will merge new fields on top of existing values.

        Client-certificate flags:
        --client-certificate=certfile --client-key=keyfile

        Bearer token flags:
        --token=bearer_token

        Basic auth flags:
        --username=basic_user --password=basic_password

 Bearer token and basic auth are mutually exclusive.`,
    example: '  # Set only the "client-key" field on the "cluster-admin"\n  # entry, without touching other values\n  kubectl config set-credentials cluster-admin --client-key=~/.kube/admin.key\n  \n  # Set bearer token auth for the "cluster-admin" entry\n  kubectl config set-credentials cluster-admin --token=bearer_token',
    use: 'set-credentials NAME [--client-certificate=path/to/certfile] [--client-key=path/to/keyfile] [--token=bearer_token] [--username=basic_user] [--password=basic_password]',
    flags: [F('embed-certs', 'bool', false, 'Embed client cert/key for the user entry in kubeconfig')],
    run(k) {
      const name = k.args[0];
      if (!name) throw K.usageError(k, 'Unexpected args: []');
      const kc = k.kubeconfig();
      const users = list(kc, 'users');
      let entry = K.named(users, name);
      if (!entry) { entry = { name, user: {} }; users.push(entry); }
      entry.user = entry.user || {};
      ['client-certificate', 'client-key', 'token', 'username', 'password'].forEach((f) => { if (k.set[f]) entry.user[f] = k.flags[f]; });
      saveKc(k, kc);
      k.out(`User "${name}" set.`);
      return 0;
    },
  });

  K.define('config rename-context', {
    short: 'Rename a context from the kubeconfig file',
    long: `Renames a context from the kubeconfig file.

 CONTEXT_NAME is the context name that you want to change.

 NEW_NAME is the new name you want to set.

 Note: If the context being renamed is the 'current-context', this field will also be updated.`,
    example: "  # Rename the context 'old-name' to 'new-name' in your kubeconfig file\n  kubectl config rename-context old-name new-name",
    use: 'rename-context CONTEXT_NAME NEW_NAME',
    flags: [],
    run(k) {
      if (k.args.length !== 2) throw K.usageError(k, 'Unexpected args: [' + k.args.join(' ') + ']');
      const [from, to] = k.args;
      const kc = k.kubeconfig();
      const entry = K.named(kc.contexts, from);
      if (!entry) throw K.fail(`cannot rename the context "${from}", it's not in ${kcPath(k)}`);
      if (K.named(kc.contexts, to)) throw K.fail(`cannot rename the context "${from}", the context "${to}" already exists in ${kcPath(k)}`);
      entry.name = to;
      if (kc['current-context'] === from) kc['current-context'] = to;
      saveKc(k, kc);
      k.out(`Context "${from}" renamed to "${to}".`);
      return 0;
    },
  });

  [['delete-context', 'contexts', 'context', 'Delete the specified context from the kubeconfig'],
    ['delete-cluster', 'clusters', 'cluster', 'Delete the specified cluster from the kubeconfig'],
    ['delete-user', 'users', 'user', 'Delete the specified user from the kubeconfig']].forEach(([cmd, field, noun, short]) => {
    K.define('config ' + cmd, {
      short, long: short + '.', example: `  # Delete the ${noun} for the minikube cluster\n  kubectl config ${cmd} minikube`, use: `${cmd} NAME`, flags: [],
      run(k) {
        if (k.args.length !== 1) throw K.usageError(k, 'Unexpected args: [' + k.args.join(' ') + ']');
        const name = k.args[0];
        const kc = k.kubeconfig();
        const idx = (kc[field] || []).findIndex((e) => e.name === name);
        if (idx < 0) throw K.fail(`cannot delete ${noun} ${name}, not in ${kcPath(k)}`);
        kc[field].splice(idx, 1);
        if (field === 'contexts' && kc['current-context'] === name) k.err('warning: this removed your active context, use "kubectl config use-context" to select a different one');
        saveKc(k, kc);
        k.out(`deleted ${noun} ${name} from ${kcPath(k)}`);
        return 0;
      },
    });
  });

  function setProperty(kc, path, value) {
    const parts = path.split('.');
    if (parts[0] === 'current-context' && parts.length === 1) { kc['current-context'] = value; return; }
    const listName = parts[0];
    if (['clusters', 'contexts', 'users'].includes(listName) && parts.length === 2 && value === undefined) {
      const idx = (kc[listName] || []).findIndex((e) => e.name === parts[1]);
      if (idx < 0) throw K.fail(`current map key "${parts[1]}" is invalid`);
      kc[listName].splice(idx, 1);
      return;
    }
    if (!['clusters', 'contexts', 'users'].includes(listName) || parts.length < 3) throw K.fail(`unable to locate path ${path}`);
    const inner = listName === 'clusters' ? 'cluster' : listName === 'contexts' ? 'context' : 'user';
    const arr = list(kc, listName);
    let entry = K.named(arr, parts[1]);
    if (!entry) { entry = { name: parts[1], [inner]: {} }; arr.push(entry); }
    entry[inner] = entry[inner] || {};
    let obj = entry[inner];
    parts.slice(2, -1).forEach((p) => { obj[p] = obj[p] || {}; obj = obj[p]; });
    if (value === undefined) delete obj[parts[parts.length - 1]]; else obj[parts[parts.length - 1]] = value === 'true' ? true : value === 'false' ? false : value;
  }
  K.define('config set', {
    short: 'Set an individual value in a kubeconfig file',
    long: `Set an individual value in a kubeconfig file.

 PROPERTY_NAME is a dot delimited name where each token represents either an attribute name or a map key.  Map keys may
not contain dots.

 PROPERTY_VALUE is the new value you want to set. Binary fields such as 'certificate-authority-data' expect a base64
encoded string unless the --set-raw-bytes flag is used.

 Specifying an attribute name that already exists will merge new fields on top of existing values.`,
    example: '  # Set the server field on the my-cluster cluster to https://1.2.3.4\n  kubectl config set clusters.my-cluster.server https://1.2.3.4\n  \n  # Set the namespace field on the my-context context to dev\n  kubectl config set contexts.my-context.namespace dev',
    use: 'set PROPERTY_NAME PROPERTY_VALUE',
    flags: [F('set-raw-bytes', 'bool', false, 'When writing a []byte PROPERTY_VALUE, write the given string directly without base64 decoding.')],
    run(k) {
      if (k.args.length !== 2) throw K.usageError(k, 'Unexpected args: [' + k.args.join(' ') + ']');
      const kc = k.kubeconfig();
      setProperty(kc, k.args[0], k.args[1]);
      saveKc(k, kc);
      k.out(`Property "${k.args[0]}" set.`);
      return 0;
    },
  });
  K.define('config unset', {
    short: 'Unset an individual value in a kubeconfig file',
    long: 'Unset an individual value in a kubeconfig file.',
    example: '  # Unset the current-context\n  kubectl config unset current-context\n  \n  # Unset namespace in foo context\n  kubectl config unset contexts.foo.namespace',
    use: 'unset PROPERTY_NAME',
    flags: [],
    run(k) {
      if (k.args.length !== 1) throw K.usageError(k, 'Unexpected args: [' + k.args.join(' ') + ']');
      const kc = k.kubeconfig();
      if (k.args[0] === 'current-context') kc['current-context'] = '';
      else setProperty(kc, k.args[0], undefined);
      saveKc(k, kc);
      k.out(`Property "${k.args[0]}" unset.`);
      return 0;
    },
  });

  /* --------------------------------------------------------------- explain */

  const URL_API = 'https://git.k8s.io/community/contributors/devel/sig-architecture/api-conventions.md';
  const D_API = `APIVersion defines the versioned schema of this representation of an object. Servers should convert recognized schemas to the latest internal value, and may reject unrecognized values. More info: ${URL_API}#resources`;
  const D_KIND = `Kind is a string value representing the REST resource this object represents. Servers may infer this from the endpoint the client submits requests to. Cannot be updated. In CamelCase. More info: ${URL_API}#types-kinds`;
  const D_META = `Standard object's metadata. More info: ${URL_API}#metadata`;
  const top = (spec, specDesc, status, statusDesc) => Object.assign({
    apiVersion: ['string', D_API], kind: ['string', D_KIND], metadata: ['ObjectMeta', D_META],
  }, spec ? { spec: [spec, `${specDesc} More info: ${URL_API}#spec-and-status`] } : {}, status ? { status: [status, `${statusDesc} More info: ${URL_API}#spec-and-status`] } : {});

  // type -> [description, { field: [type, description, required?, enum?] }]
  const T = {
    ObjectMeta: ['ObjectMeta is metadata that all persisted resources must have, which includes all objects users must create.', {
      annotations: ['map[string]string', 'Annotations is an unstructured key value map stored with a resource that may be set by external tools to store and retrieve arbitrary metadata. They are not queryable and should be preserved when modifying objects. More info: https://kubernetes.io/docs/concepts/overview/working-with-objects/annotations'],
      creationTimestamp: ['string', 'CreationTimestamp is a timestamp representing the server time when this object was created. It is not guaranteed to be set in happens-before order across separate operations. Clients may not set this value. It is represented in RFC3339 form and is in UTC.'],
      deletionGracePeriodSeconds: ['integer', 'Number of seconds allowed for this object to gracefully terminate before it will be removed from the system. Only set when deletionTimestamp is also set. May only be shortened. Read-only.'],
      deletionTimestamp: ['string', 'DeletionTimestamp is RFC 3339 date and time at which this resource will be deleted. This field is set by the server when a graceful deletion is requested by the user, and is not directly settable by a client.'],
      finalizers: ['[]string', 'Must be empty before the object is deleted from the registry. Each entry is an identifier for the responsible component that will remove the entry from the list.'],
      generateName: ['string', 'GenerateName is an optional prefix, used by the server, to generate a unique name ONLY IF the Name field has not been provided.'],
      generation: ['integer', 'A sequence number representing a specific generation of the desired state. Populated by the system. Read-only.'],
      labels: ['map[string]string', 'Map of string keys and values that can be used to organize and categorize (scope and select) objects. May match selectors of replication controllers and services. More info: https://kubernetes.io/docs/concepts/overview/working-with-objects/labels'],
      managedFields: ['[]ManagedFieldsEntry', 'ManagedFields maps workflow-id and version to the set of fields that are managed by that workflow. This is mostly for internal housekeeping, and users typically shouldn\'t need to set or understand this field.'],
      name: ['string', 'Name must be unique within a namespace. Is required when creating resources, although some resources may allow a client to request the generation of an appropriate name automatically. Name is primarily intended for creation idempotence and configuration definition. Cannot be updated. More info: https://kubernetes.io/docs/concepts/overview/working-with-objects/names#names'],
      namespace: ['string', 'Namespace defines the space within which each name must be unique. An empty namespace is equivalent to the "default" namespace, but "default" is the canonical representation. Not all objects are required to be scoped to a namespace - the value of this field for those objects will be empty. Must be a DNS_LABEL. Cannot be updated. More info: https://kubernetes.io/docs/concepts/overview/working-with-objects/namespaces'],
      ownerReferences: ['[]OwnerReference', 'List of objects depended by this object. If ALL objects in the list have been deleted, this object will be garbage collected. If this object is managed by a controller, then an entry in this list will point to this controller, with the controller field set to true. There cannot be more than one managing controller.'],
      resourceVersion: ['string', 'An opaque value that represents the internal version of this object that can be used by clients to determine when objects have changed. May be used for optimistic concurrency, change detection, and the watch operation on a resource or set of resources.'],
      selfLink: ['string', 'Deprecated: selfLink is a legacy read-only field that is no longer populated by the system.'],
      uid: ['string', 'UID is the unique in time and space value for this object. It is typically generated by the server on successful creation of a resource and is not allowed to change on PUT operations. Populated by the system. Read-only. More info: https://kubernetes.io/docs/concepts/overview/working-with-objects/names#uids'],
    }],
    Pod: ['Pod is a collection of containers that can run on a host. This resource is created by clients and scheduled onto hosts.',
      top('PodSpec', 'Specification of the desired behavior of the pod.', 'PodStatus', 'Most recently observed status of the pod. This data may not be up to date. Populated by the system. Read-only.')],
    PodSpec: ['PodSpec is a description of a pod.', {
      activeDeadlineSeconds: ['integer', 'Optional duration in seconds the pod may be active on the node relative to StartTime before the system will actively try to mark it failed and kill associated containers. Value must be a positive integer.'],
      affinity: ['Affinity', "If specified, the pod's scheduling constraints"],
      automountServiceAccountToken: ['boolean', 'AutomountServiceAccountToken indicates whether a service account token should be automatically mounted.'],
      containers: ['[]Container', 'List of containers belonging to the pod. Containers cannot currently be added or removed. There must be at least one container in a Pod. Cannot be updated.', true],
      dnsPolicy: ['string', 'Set DNS policy for the pod. Defaults to "ClusterFirst". Valid values are \'ClusterFirstWithHostNet\', \'ClusterFirst\', \'Default\' or \'None\'. DNS parameters given in DNSConfig will be merged with the policy selected with DNSPolicy. To have DNS options set along with hostNetwork, you have to specify DNS policy explicitly to \'ClusterFirstWithHostNet\'.', false, ['ClusterFirst', 'ClusterFirstWithHostNet', 'Default', 'None']],
      enableServiceLinks: ['boolean', "EnableServiceLinks indicates whether information about services should be injected into pod's environment variables, matching the syntax of Docker links. Optional: Defaults to true."],
      ephemeralContainers: ['[]EphemeralContainer', 'List of ephemeral containers run in this pod. Ephemeral containers may be run in an existing pod to perform user-initiated actions such as debugging. This list cannot be specified when creating a pod, and it cannot be modified by updating the pod spec.'],
      hostIPC: ['boolean', "Use the host's ipc namespace. Optional: Default to false."],
      hostNetwork: ['boolean', "Host networking requested for this pod. Use the host's network namespace. When using HostNetwork you should specify ports so the scheduler is aware. Default to false."],
      hostPID: ['boolean', "Use the host's pid namespace. Optional: Default to false."],
      hostname: ['string', "Specifies the hostname of the Pod If not specified, the pod's hostname will be set to a system-defined value."],
      imagePullSecrets: ['[]LocalObjectReference', 'ImagePullSecrets is an optional list of references to secrets in the same namespace to use for pulling any of the images used by this PodSpec. More info: https://kubernetes.io/docs/concepts/containers/images#specifying-imagepullsecrets-on-a-pod'],
      initContainers: ['[]Container', 'List of initialization containers belonging to the pod. Init containers are executed in order prior to containers being started. If any init container fails, the pod is considered to have failed and is handled according to its restartPolicy. More info: https://kubernetes.io/docs/concepts/workloads/pods/init-containers/'],
      nodeName: ['string', 'NodeName indicates in which node this pod is scheduled. If empty, this pod is a candidate for scheduling by the scheduler defined in schedulerName. Once this field is set, the kubelet for this node becomes responsible for the lifecycle of this pod.'],
      nodeSelector: ['map[string]string', "NodeSelector is a selector which must be true for the pod to fit on a node. Selector which must match a node's labels for the pod to be scheduled on that node. More info: https://kubernetes.io/docs/concepts/configuration/assign-pod-node/"],
      priority: ['integer', 'The priority value. Various system components use this field to find the priority of the pod. When Priority Admission Controller is enabled, it prevents users from setting this field. The admission controller populates this field from PriorityClassName.'],
      priorityClassName: ['string', 'If specified, indicates the pod\'s priority. "system-node-critical" and "system-cluster-critical" are two special keywords which indicate the highest priorities with the former being the highest priority.'],
      readinessGates: ['[]PodReadinessGate', 'If specified, all readiness gates will be evaluated for pod readiness. A pod is ready when all its containers are ready AND all conditions specified in the readiness gates have status equal to "True" More info: https://git.k8s.io/enhancements/keps/sig-network/580-pod-readiness-gates'],
      restartPolicy: ['string', 'Restart policy for all containers within the pod. One of Always, OnFailure, Never. In some contexts, only a subset of those values may be permitted. Default to Always. More info: https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#restart-policy', false, ['Always', 'Never', 'OnFailure']],
      runtimeClassName: ['string', 'RuntimeClassName refers to a RuntimeClass object in the node.k8s.io group, which should be used to run this pod.'],
      schedulerName: ['string', 'If specified, the pod will be dispatched by specified scheduler. If not specified, the pod will be dispatched by default scheduler.'],
      securityContext: ['PodSecurityContext', 'SecurityContext holds pod-level security attributes and common container settings. Optional: Defaults to empty.  See type description for default values of each field.'],
      serviceAccountName: ['string', 'ServiceAccountName is the name of the ServiceAccount to use to run this pod. More info: https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/'],
      terminationGracePeriodSeconds: ['integer', 'Optional duration in seconds the pod needs to terminate gracefully. May be decreased in delete request. Value must be non-negative integer. The value zero indicates stop immediately via the kill signal (no opportunity to shut down). If this value is nil, the default grace period will be used instead. Defaults to 30 seconds.'],
      tolerations: ['[]Toleration', "If specified, the pod's tolerations."],
      topologySpreadConstraints: ['[]TopologySpreadConstraint', 'TopologySpreadConstraints describes how a group of pods ought to spread across topology domains. Scheduler will schedule pods in a way which abides by the constraints. All topologySpreadConstraints are ANDed.'],
      volumes: ['[]Volume', 'List of volumes that can be mounted by containers belonging to the pod. More info: https://kubernetes.io/docs/concepts/storage/volumes'],
    }],
    PodStatus: ['PodStatus represents information about the status of a pod. Status may trail the actual state of a system, especially if the node that hosts the pod cannot contact the control plane.', {
      conditions: ['[]PodCondition', 'Current service state of pod. More info: https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle#pod-conditions'],
      containerStatuses: ['[]ContainerStatus', 'Statuses of containers in this pod. Each container in the pod should have at most one status in this list, and all statuses should be for containers in the pod.'],
      hostIP: ['string', 'hostIP holds the IP address of the host to which the pod is assigned. Empty if the pod has not started yet.'],
      message: ['string', 'A human readable message indicating details about why the pod is in this condition.'],
      phase: ['string', 'The phase of a Pod is a simple, high-level summary of where the Pod is in its lifecycle. The conditions array, the reason and message fields, and the individual container status arrays contain more detail about the pod\'s status.', false, ['Failed', 'Pending', 'Running', 'Succeeded', 'Unknown']],
      podIP: ['string', 'podIP address allocated to the pod. Routable at least within the cluster. Empty if not yet allocated.'],
      podIPs: ['[]PodIP', 'podIPs holds the IP addresses allocated to the pod.'],
      qosClass: ['string', 'The Quality of Service (QOS) classification assigned to the pod based on resource requirements See PodQOSClass type for available QOS classes More info: https://kubernetes.io/docs/concepts/workloads/pods/pod-qos/#quality-of-service-classes', false, ['BestEffort', 'Burstable', 'Guaranteed']],
      reason: ['string', "A brief CamelCase message indicating details about why the pod is in this state. e.g. 'Evicted'"],
      startTime: ['string', 'RFC 3339 date and time at which the object was acknowledged by the Kubelet. This is before the Kubelet pulled the container image(s) for the pod.'],
    }],
    Container: ['A single application container that you want to run within a pod.', {
      args: ['[]string', 'Arguments to the entrypoint. The container image\'s CMD is used if this is not provided. Variable references $(VAR_NAME) are expanded using the container\'s environment. Cannot be updated. More info: https://kubernetes.io/docs/tasks/inject-data-application/define-command-argument-container/#running-a-command-in-a-shell'],
      command: ['[]string', 'Entrypoint array. Not executed within a shell. The container image\'s ENTRYPOINT is used if this is not provided. Variable references $(VAR_NAME) are expanded using the container\'s environment. Cannot be updated. More info: https://kubernetes.io/docs/tasks/inject-data-application/define-command-argument-container/#running-a-command-in-a-shell'],
      env: ['[]EnvVar', 'List of environment variables to set in the container. Cannot be updated.'],
      envFrom: ['[]EnvFromSource', 'List of sources to populate environment variables in the container. The keys defined within a source may consist of any printable ASCII characters except \'=\'. When a key exists in multiple sources, the value associated with the last source will take precedence. Values defined by an Env with a duplicate key will take precedence. Cannot be updated.'],
      image: ['string', 'Container image name. More info: https://kubernetes.io/docs/concepts/containers/images This field is optional to allow higher level config management to default or override container images in workload controllers like Deployments and StatefulSets.'],
      imagePullPolicy: ['string', 'Image pull policy. One of Always, Never, IfNotPresent. Defaults to Always if :latest tag is specified, or IfNotPresent otherwise. Cannot be updated. More info: https://kubernetes.io/docs/concepts/containers/images#updating-images', false, ['Always', 'IfNotPresent', 'Never']],
      lifecycle: ['Lifecycle', 'Actions that the management system should take in response to container lifecycle events. Cannot be updated.'],
      livenessProbe: ['Probe', 'Periodic probe of container liveness. Container will be restarted if the probe fails. Cannot be updated. More info: https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle#container-probes'],
      name: ['string', 'Name of the container specified as a DNS_LABEL. Each container in a pod must have a unique name (DNS_LABEL). Cannot be updated.', true],
      ports: ['[]ContainerPort', 'List of ports to expose from the container. Not specifying a port here DOES NOT prevent that port from being exposed. Any port which is listening on the default "0.0.0.0" address inside a container will be accessible from the network. Modifying this array with strategic merge patch may corrupt the data. Cannot be updated.'],
      readinessProbe: ['Probe', 'Periodic probe of container service readiness. Container will be removed from service endpoints if the probe fails. Cannot be updated. More info: https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle#container-probes'],
      resources: ['ResourceRequirements', 'Compute Resources required by this container. Cannot be updated. More info: https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/'],
      restartPolicy: ['string', 'RestartPolicy defines the restart behavior of individual containers in a pod. This overrides the pod-level restart policy. When this field is not specified, the restart behavior is defined by the Pod\'s restart policy and the container type. Additionally, setting the RestartPolicy as "Always" for the init container will have the following effect: this init container will be continually restarted on exit until all regular containers have terminated.'],
      securityContext: ['SecurityContext', 'SecurityContext defines the security options the container should be run with. If set, the fields of SecurityContext override the equivalent fields of PodSecurityContext. More info: https://kubernetes.io/docs/tasks/configure-pod-container/security-context/'],
      startupProbe: ['Probe', 'StartupProbe indicates that the Pod has successfully initialized. If specified, no other probes are executed until this completes successfully. If this probe fails, the Pod will be restarted, just as if the livenessProbe failed. More info: https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle#container-probes'],
      stdin: ['boolean', 'Whether this container should allocate a buffer for stdin in the container runtime. If this is not set, reads from stdin in the container will always result in EOF. Default is false.'],
      stdinOnce: ['boolean', 'Whether the container runtime should close the stdin channel after it has been opened by a single attach. When stdin is true the stdin stream will remain open across multiple attach sessions. Default is false'],
      terminationMessagePath: ['string', "Optional: Path at which the file to which the container's termination message will be written is mounted into the container's filesystem. Defaults to /dev/termination-log. Cannot be updated."],
      terminationMessagePolicy: ['string', 'Indicate how the termination message should be populated. File will use the contents of terminationMessagePath to populate the container status message on both success and failure. Defaults to File. Cannot be updated.', false, ['FallbackToLogsOnError', 'File']],
      tty: ['boolean', "Whether this container should allocate a TTY for itself, also requires 'stdin' to be true. Default is false."],
      volumeMounts: ['[]VolumeMount', "Pod volumes to mount into the container's filesystem. Cannot be updated."],
      workingDir: ['string', "Container's working directory. If not specified, the container runtime's default will be used, which might be configured in the container image. Cannot be updated."],
    }],
    ContainerPort: ['ContainerPort represents a network port in a single container.', {
      containerPort: ['integer', "Number of port to expose on the pod's IP address. This must be a valid port number, 0 < x < 65536.", true],
      hostIP: ['string', 'What host IP to bind the external port to.'],
      hostPort: ['integer', 'Number of port to expose on the host. If specified, this must be a valid port number, 0 < x < 65536. If HostNetwork is specified, this must match ContainerPort. Most containers do not need this.'],
      name: ['string', 'If specified, this must be an IANA_SVC_NAME and unique within the pod. Each named port in a pod must have a unique name. Name for the port that can be referred to by services.'],
      protocol: ['string', 'Protocol for port. Must be UDP, TCP, or SCTP. Defaults to "TCP".', false, ['SCTP', 'TCP', 'UDP']],
    }],
    EnvVar: ['EnvVar represents an environment variable present in a Container.', {
      name: ['string', 'Name of the environment variable. May consist of any printable ASCII characters except \'=\'.', true],
      value: ['string', 'Variable references $(VAR_NAME) are expanded using the previously defined environment variables in the container and any service environment variables. If a variable cannot be resolved, the reference in the input string will be unchanged. Defaults to "".'],
      valueFrom: ['EnvVarSource', "Source for the environment variable's value. Cannot be used if value is not empty."],
    }],
    EnvVarSource: ['EnvVarSource represents a source for the value of an EnvVar.', {
      configMapKeyRef: ['ConfigMapKeySelector', 'Selects a key of a ConfigMap.'],
      fieldRef: ['ObjectFieldSelector', "Selects a field of the pod: supports metadata.name, metadata.namespace, `metadata.labels['<KEY>']`, `metadata.annotations['<KEY>']`, spec.nodeName, spec.serviceAccountName, status.hostIP, status.podIP, status.podIPs."],
      resourceFieldRef: ['ResourceFieldSelector', 'Selects a resource of the container: only resources limits and requests (limits.cpu, limits.memory, limits.ephemeral-storage, requests.cpu, requests.memory and requests.ephemeral-storage) are currently supported.'],
      secretKeyRef: ['SecretKeySelector', "Selects a key of a secret in the pod's namespace"],
    }],
    ResourceRequirements: ['ResourceRequirements describes the compute resource requirements.', {
      claims: ['[]ResourceClaim', 'Claims lists the names of resources, defined in spec.resourceClaims, that are used by this container.'],
      limits: ['map[string]Quantity', 'Limits describes the maximum amount of compute resources allowed. More info: https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/'],
      requests: ['map[string]Quantity', 'Requests describes the minimum amount of compute resources required. If Requests is omitted for a container, it defaults to Limits if that is explicitly specified, otherwise to an implementation-defined value. Requests cannot exceed Limits. More info: https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/'],
    }],
    Probe: ['Probe describes a health check to be performed against a container to determine whether it is alive or ready to receive traffic.', {
      exec: ['ExecAction', 'Exec specifies a command to execute in the container.'],
      failureThreshold: ['integer', 'Minimum consecutive failures for the probe to be considered failed after having succeeded. Defaults to 3. Minimum value is 1.'],
      grpc: ['GRPCAction', 'GRPC specifies a GRPC HealthCheckRequest.'],
      httpGet: ['HTTPGetAction', 'HTTPGet specifies an HTTP GET request to perform.'],
      initialDelaySeconds: ['integer', 'Number of seconds after the container has started before liveness probes are initiated. More info: https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle#container-probes'],
      periodSeconds: ['integer', 'How often (in seconds) to perform the probe. Default to 10 seconds. Minimum value is 1.'],
      successThreshold: ['integer', 'Minimum consecutive successes for the probe to be considered successful after having failed. Defaults to 1. Must be 1 for liveness and startup. Minimum value is 1.'],
      tcpSocket: ['TCPSocketAction', 'TCPSocket specifies a connection to a TCP port.'],
      terminationGracePeriodSeconds: ['integer', 'Optional duration in seconds the pod needs to terminate gracefully upon probe failure.'],
      timeoutSeconds: ['integer', 'Number of seconds after which the probe times out. Defaults to 1 second. Minimum value is 1. More info: https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle#container-probes'],
    }],
    HTTPGetAction: ['HTTPGetAction describes an action based on HTTP Get requests.', {
      host: ['string', 'Host name to connect to, defaults to the pod IP. You probably want to set "Host" in httpHeaders instead.'],
      httpHeaders: ['[]HTTPHeader', 'Custom headers to set in the request. HTTP allows repeated headers.'],
      path: ['string', 'Path to access on the HTTP server.'],
      port: ['IntOrString', 'Name or number of the port to access on the container. Number must be in the range 1 to 65535. Name must be an IANA_SVC_NAME.', true],
      scheme: ['string', 'Scheme to use for connecting to the host. Defaults to HTTP.', false, ['HTTP', 'HTTPS']],
    }],
    ExecAction: ['ExecAction describes a "run in container" action.', {
      command: ['[]string', "Command is the command line to execute inside the container, the working directory for the command  is root ('/') in the container's filesystem. The command is simply exec'd, it is not run inside a shell, so traditional shell instructions ('|', etc) won't work. To use a shell, you need to explicitly call out to that shell. Exit status of 0 is treated as live/healthy and non-zero is unhealthy."],
    }],
    TCPSocketAction: ['TCPSocketAction describes an action based on opening a socket', {
      host: ['string', 'Optional: Host name to connect to, defaults to the pod IP.'],
      port: ['IntOrString', 'Number or name of the port to access on the container. Number must be in the range 1 to 65535. Name must be an IANA_SVC_NAME.', true],
    }],
    SecurityContext: ['SecurityContext holds security configuration that will be applied to a container. Some fields are present in both SecurityContext and PodSecurityContext.  When both are set, the values in SecurityContext take precedence.', {
      allowPrivilegeEscalation: ['boolean', 'AllowPrivilegeEscalation controls whether a process can gain more privileges than its parent process. This bool directly controls if the no_new_privs flag will be set on the container process.'],
      capabilities: ['Capabilities', 'The capabilities to add/drop when running containers. Defaults to the default set of capabilities granted by the container runtime.'],
      privileged: ['boolean', 'Run container in privileged mode. Processes in privileged containers are essentially equivalent to root on the host. Defaults to false.'],
      readOnlyRootFilesystem: ['boolean', 'Whether this container has a read-only root filesystem. Default is false.'],
      runAsGroup: ['integer', 'The GID to run the entrypoint of the container process. Uses runtime default if unset.'],
      runAsNonRoot: ['boolean', 'Indicates that the container must run as a non-root user. If true, the Kubelet will validate the image at runtime to ensure that it does not run as UID 0 (root) and fail to start the container if it does.'],
      runAsUser: ['integer', 'The UID to run the entrypoint of the container process. Defaults to user specified in image metadata if unspecified.'],
      seccompProfile: ['SeccompProfile', 'The seccomp options to use by this container. If seccomp options are provided at both the pod & container level, the container options override the pod options.'],
    }],
    Capabilities: ['Adds and removes POSIX capabilities from running containers.', {
      add: ['[]string', 'Added capabilities'], drop: ['[]string', 'Removed capabilities'],
    }],
    PodSecurityContext: ['PodSecurityContext holds pod-level security attributes and common container settings. Some fields are also present in container.securityContext.  Field values of container.securityContext take precedence over field values of PodSecurityContext.', {
      fsGroup: ['integer', 'A special supplemental group that applies to all containers in a pod. Some volume types allow the Kubelet to change the ownership of that volume to be owned by the pod.'],
      runAsGroup: ['integer', 'The GID to run the entrypoint of the container process. Uses runtime default if unset.'],
      runAsNonRoot: ['boolean', 'Indicates that the container must run as a non-root user. If true, the Kubelet will validate the image at runtime to ensure that it does not run as UID 0 (root) and fail to start the container if it does.'],
      runAsUser: ['integer', 'The UID to run the entrypoint of the container process. Defaults to user specified in image metadata if unspecified.'],
      seccompProfile: ['SeccompProfile', 'The seccomp options to use by the containers in this pod.'],
      supplementalGroups: ['[]integer', 'A list of groups applied to the first process run in each container, in addition to the container\'s primary GID and fsGroup (if specified).'],
      sysctls: ['[]Sysctl', 'Sysctls hold a list of namespaced sysctls used for the pod. Pods with unsupported sysctls (by the container runtime) might fail to launch.'],
    }],
    SeccompProfile: ['SeccompProfile defines a pod/container\'s seccomp profile settings. Only one profile source may be set.', {
      localhostProfile: ['string', "localhostProfile indicates a profile defined in a file on the node should be used. The profile must be preconfigured on the node to work."],
      type: ['string', 'type indicates which kind of seccomp profile will be applied. Valid options are: Localhost, RuntimeDefault, Unconfined.', true, ['Localhost', 'RuntimeDefault', 'Unconfined']],
    }],
    Volume: ['Volume represents a named volume in a pod that may be accessed by any container in the pod.', {
      configMap: ['ConfigMapVolumeSource', 'configMap represents a configMap that should populate this volume'],
      emptyDir: ['EmptyDirVolumeSource', "emptyDir represents a temporary directory that shares a pod's lifetime. More info: https://kubernetes.io/docs/concepts/storage/volumes#emptydir"],
      hostPath: ['HostPathVolumeSource', 'hostPath represents a pre-existing file or directory on the host machine that is directly exposed to the container. This is generally used for system agents or other privileged things that are allowed to see the host machine. More info: https://kubernetes.io/docs/concepts/storage/volumes#hostpath'],
      name: ['string', 'name of the volume. Must be a DNS_LABEL and unique within the pod. More info: https://kubernetes.io/docs/concepts/overview/working-with-objects/names#names', true],
      persistentVolumeClaim: ['PersistentVolumeClaimVolumeSource', 'persistentVolumeClaimVolumeSource represents a reference to a PersistentVolumeClaim in the same namespace. More info: https://kubernetes.io/docs/concepts/storage/persistent-volumes#persistentvolumeclaims'],
      projected: ['ProjectedVolumeSource', 'projected items for all in one resources secrets, configmaps, and downward API'],
      secret: ['SecretVolumeSource', 'secret represents a secret that should populate this volume. More info: https://kubernetes.io/docs/concepts/storage/volumes#secret'],
    }],
    VolumeMount: ['VolumeMount describes a mounting of a Volume within a container.', {
      mountPath: ['string', "Path within the container at which the volume should be mounted.  Must not contain ':'.", true],
      name: ['string', 'This must match the Name of a Volume.', true],
      readOnly: ['boolean', 'Mounted read-only if true, read-write otherwise (false or unspecified). Defaults to false.'],
      subPath: ['string', 'Path within the volume from which the container\'s volume should be mounted. Defaults to "" (volume\'s root).'],
    }],
    Toleration: ['The pod this Toleration is attached to tolerates any taint that matches the triple <key,value,effect> using the matching operator <operator>.', {
      effect: ['string', 'Effect indicates the taint effect to match. Empty means match all taint effects. When specified, allowed values are NoSchedule, PreferNoSchedule and NoExecute.', false, ['NoExecute', 'NoSchedule', 'PreferNoSchedule']],
      key: ['string', 'Key is the taint key that the toleration applies to. Empty means match all taint keys. If the key is empty, operator must be Exists; this combination means to match all values and all keys.'],
      operator: ['string', "Operator represents a key's relationship to the value. Valid operators are Exists and Equal. Defaults to Equal. Exists is equivalent to wildcard for value, so that a pod can tolerate all taints of a particular category.", false, ['Equal', 'Exists']],
      tolerationSeconds: ['integer', 'TolerationSeconds represents the period of time the toleration (which must be of effect NoExecute, otherwise this field is ignored) tolerates the taint. By default, it is not set, which means tolerate the taint forever (do not evict).'],
      value: ['string', 'Value is the taint value the toleration matches to. If the operator is Exists, the value should be empty, otherwise just a regular string.'],
    }],
    Affinity: ['Affinity is a group of affinity scheduling rules.', {
      nodeAffinity: ['NodeAffinity', 'Describes node affinity scheduling rules for the pod.'],
      podAffinity: ['PodAffinity', 'Describes pod affinity scheduling rules (e.g. co-locate this pod in the same node, zone, etc. as some other pod(s)).'],
      podAntiAffinity: ['PodAntiAffinity', 'Describes pod anti-affinity scheduling rules (e.g. avoid putting this pod in the same node, zone, etc. as some other pod(s)).'],
    }],
    PodTemplateSpec: ['PodTemplateSpec describes the data a pod should have when created from a template', {
      metadata: ['ObjectMeta', D_META],
      spec: ['PodSpec', `Specification of the desired behavior of the pod. More info: ${URL_API}#spec-and-status`],
    }],
    LabelSelector: ['A label selector is a label query over a set of resources. The result of matchLabels and matchExpressions are ANDed. An empty label selector matches all objects. A null label selector matches no objects.', {
      matchExpressions: ['[]LabelSelectorRequirement', 'matchExpressions is a list of label selector requirements. The requirements are ANDed.'],
      matchLabels: ['map[string]string', 'matchLabels is a map of {key,value} pairs. A single {key,value} in the matchLabels map is equivalent to an element of matchExpressions, whose key field is "key", the operator is "In", and the values array contains only "value". The requirements are ANDed.'],
    }],
    Deployment: ['Deployment enables declarative updates for Pods and ReplicaSets.', top('DeploymentSpec', 'Specification of the desired behavior of the Deployment.', 'DeploymentStatus', 'Most recently observed status of the Deployment.')],
    DeploymentSpec: ['DeploymentSpec is the specification of the desired behavior of the Deployment.', {
      minReadySeconds: ['integer', 'Minimum number of seconds for which a newly created pod should be ready without any of its container crashing, for it to be considered available. Defaults to 0 (pod will be considered available as soon as it is ready)'],
      paused: ['boolean', 'Indicates that the deployment is paused.'],
      progressDeadlineSeconds: ['integer', 'The maximum time in seconds for a deployment to make progress before it is considered to be failed. The deployment controller will continue to process failed deployments and a condition with a ProgressDeadlineExceeded reason will be surfaced in the deployment status. Note that progress will not be estimated during the time a deployment is paused. Defaults to 600s.'],
      replicas: ['integer', 'Number of desired pods. This is a pointer to distinguish between explicit zero and not specified. Defaults to 1.'],
      revisionHistoryLimit: ['integer', 'The number of old ReplicaSets to retain to allow rollback. This is a pointer to distinguish between explicit zero and not specified. Defaults to 10.'],
      selector: ['LabelSelector', "Label selector for pods. Existing ReplicaSets whose pods are selected by this will be the ones affected by this deployment. It must match the pod template's labels.", true],
      strategy: ['DeploymentStrategy', 'The deployment strategy to use to replace existing pods with new ones.'],
      template: ['PodTemplateSpec', 'Template describes the pods that will be created. The only allowed template.spec.restartPolicy value is "Always".', true],
    }],
    DeploymentStrategy: ['DeploymentStrategy describes how to replace existing pods with new ones.', {
      rollingUpdate: ['RollingUpdateDeployment', 'Rolling update config params. Present only if DeploymentStrategyType = RollingUpdate.'],
      type: ['string', 'Type of deployment. Can be "Recreate" or "RollingUpdate". Default is RollingUpdate.', false, ['Recreate', 'RollingUpdate']],
    }],
    RollingUpdateDeployment: ['Spec to control the desired behavior of rolling update.', {
      maxSurge: ['IntOrString', 'The maximum number of pods that can be scheduled above the desired number of pods. Value can be an absolute number (ex: 5) or a percentage of desired pods (ex: 10%). This can not be 0 if MaxUnavailable is 0. Absolute number is calculated from percentage by rounding up. Defaults to 25%.'],
      maxUnavailable: ['IntOrString', 'The maximum number of pods that can be unavailable during the update. Value can be an absolute number (ex: 5) or a percentage of desired pods (ex: 10%). Absolute number is calculated from percentage by rounding down. This can not be 0 if MaxSurge is 0. Defaults to 25%.'],
    }],
    DeploymentStatus: ['DeploymentStatus is the most recently observed status of the Deployment.', {
      availableReplicas: ['integer', 'Total number of available non-terminating pods (ready for at least minReadySeconds) targeted by this deployment.'],
      conditions: ['[]DeploymentCondition', "Represents the latest available observations of a deployment's current state."],
      observedGeneration: ['integer', 'The generation observed by the deployment controller.'],
      readyReplicas: ['integer', 'Total number of non-terminating pods targeted by this Deployment with a Ready Condition.'],
      replicas: ['integer', 'Total number of non-terminating pods targeted by this deployment (their labels match the selector).'],
      unavailableReplicas: ['integer', 'Total number of unavailable pods targeted by this deployment. This is the total number of pods that are still required for the deployment to have 100% available capacity.'],
      updatedReplicas: ['integer', 'Total number of non-terminating pods targeted by this deployment that have the desired template spec.'],
    }],
    ReplicaSet: ['ReplicaSet ensures that a specified number of pod replicas are running at any given time.', top('ReplicaSetSpec', 'Spec defines the specification of the desired behavior of the ReplicaSet.', 'ReplicaSetStatus', 'Status is the most recently observed status of the ReplicaSet.')],
    ReplicaSetSpec: ['ReplicaSetSpec is the specification of a ReplicaSet.', {
      minReadySeconds: ['integer', 'Minimum number of seconds for which a newly created pod should be ready without any of its container crashing, for it to be considered available. Defaults to 0'],
      replicas: ['integer', 'Replicas is the number of desired pods. This is a pointer to distinguish between explicit zero and unspecified. Defaults to 1.'],
      selector: ['LabelSelector', 'Selector is a label query over pods that should match the replica count. Label keys and values that must match in order to be controlled by this replica set. It must match the pod template\'s labels.', true],
      template: ['PodTemplateSpec', 'Template is the object that describes the pod that will be created if insufficient replicas are detected.'],
    }],
    StatefulSet: ['StatefulSet represents a set of pods with consistent identities. Identities are defined as:\n  - Network: A single stable DNS and hostname.\n  - Storage: As many VolumeClaims as requested.\n\nThe StatefulSet guarantees that a given network identity will always map to the same storage identity.', top('StatefulSetSpec', 'Spec defines the desired identities of pods in this set.', 'StatefulSetStatus', 'Status is the current status of Pods in this StatefulSet. This data may be out of date by some window of time.')],
    StatefulSetSpec: ['A StatefulSetSpec is the specification of a StatefulSet.', {
      minReadySeconds: ['integer', 'Minimum number of seconds for which a newly created pod should be ready without any of its container crashing for it to be considered available. Defaults to 0'],
      persistentVolumeClaimRetentionPolicy: ['StatefulSetPersistentVolumeClaimRetentionPolicy', 'persistentVolumeClaimRetentionPolicy describes the lifecycle of persistent volume claims created from volumeClaimTemplates. By default, all persistent volume claims are created as needed and retained until manually deleted.'],
      podManagementPolicy: ['string', 'podManagementPolicy controls how pods are created during initial scale up, when replacing pods on nodes, or when scaling down. The default policy is `OrderedReady`, where pods are created in increasing order (pod-0, then pod-1, etc) and the controller will wait until each pod is ready before continuing.', false, ['OrderedReady', 'Parallel']],
      replicas: ['integer', 'replicas is the desired number of replicas of the given Template. These are replicas in the sense that they are instantiations of the same Template, but individual replicas also have a consistent identity. If unspecified, defaults to 1.'],
      revisionHistoryLimit: ['integer', "revisionHistoryLimit is the maximum number of revisions that will be maintained in the StatefulSet's revision history. The revision history consists of all revisions not represented by a currently applied StatefulSetSpec version. The default value is 10."],
      selector: ['LabelSelector', "selector is a label query over pods that should match the replica count. It must match the pod template's labels.", true],
      serviceName: ['string', 'serviceName is the name of the service that governs this StatefulSet. This service must exist before the StatefulSet, and is responsible for the network identity of the set. Pods get DNS/hostnames that follow the pattern: pod-specific-string.serviceName.default.svc.cluster.local where "pod-specific-string" is managed by the StatefulSet controller.'],
      template: ['PodTemplateSpec', 'template is the object that describes the pod that will be created if insufficient replicas are detected. Each pod stamped out by the StatefulSet will fulfill this Template, but have a unique identity from the rest of the StatefulSet.', true],
      updateStrategy: ['StatefulSetUpdateStrategy', 'updateStrategy indicates the StatefulSetUpdateStrategy that will be employed to update Pods in the StatefulSet when a revision is made to Template.'],
      volumeClaimTemplates: ['[]PersistentVolumeClaim', 'volumeClaimTemplates is a list of claims that pods are allowed to reference. The StatefulSet controller is responsible for mapping network identities to claims in a way that maintains the identity of a pod. Every claim in this list must have at least one matching (by name) volumeMount in one container in the template.'],
    }],
    DaemonSet: ['DaemonSet represents the configuration of a daemon set.', top('DaemonSetSpec', 'The desired behavior of this daemon set.', 'DaemonSetStatus', 'The current status of this daemon set. This data may be out of date by some window of time. Populated by the system. Read-only.')],
    DaemonSetSpec: ['DaemonSetSpec is the specification of a daemon set.', {
      minReadySeconds: ['integer', 'The minimum number of seconds for which a newly created DaemonSet pod should be ready without any of its container crashing, for it to be considered available. Defaults to 0 (pod will be considered available as soon as it is ready).'],
      revisionHistoryLimit: ['integer', 'The number of old history to retain to allow rollback. This is a pointer to distinguish between explicit zero and not specified. Defaults to 10.'],
      selector: ['LabelSelector', "A label query over pods that are managed by the daemon set. Must match in order to be controlled. It must match the pod template's labels.", true],
      template: ['PodTemplateSpec', "An object that describes the pod that will be created. The DaemonSet will create exactly one copy of this pod on every node that matches the template's node selector (or on every node if no node selector is specified).", true],
      updateStrategy: ['DaemonSetUpdateStrategy', 'An update strategy to replace existing DaemonSet pods with new pods.'],
    }],
    Service: ['Service is a named abstraction of software service (for example, mysql) consisting of local port (for example 3306) that the proxy listens on, and the selector that determines which pods will answer requests sent through the proxy.',
      top('ServiceSpec', 'Spec defines the behavior of a service.', 'ServiceStatus', 'Most recently observed status of the service. Populated by the system. Read-only.')],
    ServiceSpec: ['ServiceSpec describes the attributes that a user creates on a service.', {
      clusterIP: ['string', 'clusterIP is the IP address of the service and is usually assigned randomly. If an address is specified manually, is in-range (as per system configuration), and is not in use, it will be allocated to the service; otherwise creation of the service will fail. This field may not be changed through updates unless the type field is also being changed to ExternalName. Valid values are "None", empty string (""), or a valid IP address. Setting this to "None" makes a "headless service" (no virtual IP), which is useful when direct endpoint connections are preferred and proxying is not required.'],
      clusterIPs: ['[]string', 'ClusterIPs is a list of IP addresses assigned to this service, and are usually assigned randomly.'],
      externalIPs: ['[]string', 'externalIPs is a list of IP addresses for which nodes in the cluster will also accept traffic for this service.  These IPs are not managed by Kubernetes.'],
      externalName: ['string', 'externalName is the external reference that discovery mechanisms will return as an alias for this service (e.g. a DNS CNAME record). No proxying will be involved.  Must be a lowercase RFC-1123 hostname (https://tools.ietf.org/html/rfc1123) and requires `type` to be "ExternalName".'],
      externalTrafficPolicy: ['string', 'externalTrafficPolicy describes how nodes distribute service traffic they receive on one of the Service\'s "externally-facing" addresses (NodePorts, ExternalIPs, and LoadBalancer IPs).', false, ['Cluster', 'Local']],
      internalTrafficPolicy: ['string', 'InternalTrafficPolicy describes how nodes distribute service traffic they receive on the ClusterIP.', false, ['Cluster', 'Local']],
      ipFamilies: ['[]string', 'IPFamilies is a list of IP families (e.g. IPv4, IPv6) assigned to this service. This field is usually assigned automatically based on cluster configuration and the ipFamilyPolicy field.'],
      ipFamilyPolicy: ['string', 'IPFamilyPolicy represents the dual-stack-ness requested or required by this Service. If there is no value provided, then this field will be set to SingleStack.', false, ['PreferDualStack', 'RequireDualStack', 'SingleStack']],
      loadBalancerClass: ['string', 'loadBalancerClass is the class of the load balancer implementation this Service belongs to.'],
      ports: ['[]ServicePort', 'The list of ports that are exposed by this service. More info: https://kubernetes.io/docs/concepts/services-networking/service/#virtual-ips-and-service-proxies'],
      selector: ['map[string]string', 'Route service traffic to pods with label keys and values matching this selector. If empty or not present, the service is assumed to have an external process managing its endpoints, which Kubernetes will not modify. Only applies to types ClusterIP, NodePort, and LoadBalancer. Ignored if type is ExternalName. More info: https://kubernetes.io/docs/concepts/services-networking/service/'],
      sessionAffinity: ['string', 'Supports "ClientIP" and "None". Used to maintain session affinity. Enable client IP based session affinity. Must be ClientIP or None. Defaults to None. More info: https://kubernetes.io/docs/concepts/services-networking/service/#virtual-ips-and-service-proxies', false, ['ClientIP', 'None']],
      type: ['string', 'type determines how the Service is exposed. Defaults to ClusterIP. Valid options are ExternalName, ClusterIP, NodePort, and LoadBalancer. "ClusterIP" allocates a cluster-internal IP address for load-balancing to endpoints. "NodePort" builds on ClusterIP and allocates a port on every node which routes to the same endpoints as the clusterIP. "LoadBalancer" builds on NodePort and creates an external load-balancer (if supported in the current cloud) which routes to the same endpoints as the clusterIP. "ExternalName" aliases this service to the specified externalName. More info: https://kubernetes.io/docs/concepts/services-networking/service/#publishing-services-service-types', false, ['ClusterIP', 'ExternalName', 'LoadBalancer', 'NodePort']],
    }],
    ServicePort: ["ServicePort contains information on service's port.", {
      appProtocol: ['string', 'The application protocol for this port. This is used as a hint for implementations to offer richer behavior for protocols that they understand.'],
      name: ['string', "The name of this port within the service. This must be a DNS_LABEL. All ports within a ServiceSpec must have unique names. When considering the endpoints for a Service, this must match the 'name' field in the EndpointPort. Optional if only one ServicePort is defined on this service."],
      nodePort: ['integer', 'The port on each node on which this service is exposed when type is NodePort or LoadBalancer.  Usually assigned by the system. If a value is specified, in-range, and not in use it will be used, otherwise the operation will fail.  If not specified, a port will be allocated if this Service requires one. More info: https://kubernetes.io/docs/concepts/services-networking/service/#type-nodeport'],
      port: ['integer', 'The port that will be exposed by this service.', true],
      protocol: ['string', 'The IP protocol for this port. Supports "TCP", "UDP", and "SCTP". Default is TCP.', false, ['SCTP', 'TCP', 'UDP']],
      targetPort: ['IntOrString', "Number or name of the port to access on the pods targeted by the service. Number must be in the range 1 to 65535. Name must be an IANA_SVC_NAME. If this is a string, it will be looked up as a named port in the target Pod's container ports. If this is not specified, the value of the 'port' field is used (an identity map). More info: https://kubernetes.io/docs/concepts/services-networking/service/#defining-a-service"],
    }],
    ConfigMap: ['ConfigMap holds configuration data for pods to consume.', Object.assign(top(), {
      binaryData: ['map[string]string', "BinaryData contains the binary data. Each key must consist of alphanumeric characters, '-', '_' or '.'. BinaryData can contain byte sequences that are not in the UTF-8 range. The keys stored in BinaryData must not overlap with the ones in the Data field, this is enforced during validation process."],
      data: ['map[string]string', "Data contains the configuration data. Each key must consist of alphanumeric characters, '-', '_' or '.'. Values with non-UTF-8 byte sequences must use the BinaryData field. The keys stored in Data must not overlap with the keys in the BinaryData field, this is enforced during validation process."],
      immutable: ['boolean', 'Immutable, if set to true, ensures that data stored in the ConfigMap cannot be updated (only object metadata can be modified). If not set to true, the field can be modified at any time. Defaulted to nil.'],
    })],
    Secret: ['Secret holds secret data of a certain type. The total bytes of the values in the Data field must be less than MaxSecretSize bytes.', Object.assign(top(), {
      data: ['map[string]string', "Data contains the secret data. Each key must consist of alphanumeric characters, '-', '_' or '.'. The serialized form of the secret data is a base64 encoded string, representing the arbitrary (possibly non-string) data value here. Described in https://tools.ietf.org/html/rfc4648#section-4"],
      immutable: ['boolean', 'Immutable, if set to true, ensures that data stored in the Secret cannot be updated (only object metadata can be modified). If not set to true, the field can be modified at any time. Defaulted to nil.'],
      stringData: ['map[string]string', 'stringData allows specifying non-binary secret data in string form. It is provided as a write-only input field for convenience. All keys and values are merged into the data field on write, overwriting any existing values. The stringData field is never output when reading from the API.'],
      type: ['string', 'Used to facilitate programmatic handling of secret data. More info: https://kubernetes.io/docs/concepts/configuration/secret/#secret-types'],
    })],
    Namespace: ['Namespace provides a scope for Names. Use of multiple namespaces is optional.', top('NamespaceSpec', 'Spec defines the behavior of the Namespace.', 'NamespaceStatus', 'Status describes the current status of a Namespace.')],
    ServiceAccount: ['ServiceAccount binds together: * a name, understood by users, and perhaps by peripheral systems, for an identity * a principal that can be authenticated and authorized * a set of secrets', Object.assign(top(), {
      automountServiceAccountToken: ['boolean', 'AutomountServiceAccountToken indicates whether pods running as this service account should have an API token automatically mounted. Can be overridden at the pod level.'],
      imagePullSecrets: ['[]LocalObjectReference', 'ImagePullSecrets is a list of references to secrets in the same namespace to use for pulling any images in pods that reference this ServiceAccount.'],
      secrets: ['[]ObjectReference', 'Secrets is a list of the secrets in the same namespace that pods running using this ServiceAccount are allowed to use. Pods are only limited to this list if this service account has a "kubernetes.io/enforce-mountable-secrets" annotation set to "true". The "kubernetes.io/enforce-mountable-secrets" annotation is deprecated since v1.32.'],
    })],
    PersistentVolumeClaim: ["PersistentVolumeClaim is a user's request for and claim to a persistent volume", top('PersistentVolumeClaimSpec', 'spec defines the desired characteristics of a volume requested by a pod author.', 'PersistentVolumeClaimStatus', 'status represents the current information/status of a persistent volume claim. Read-only.')],
    PersistentVolumeClaimSpec: ['PersistentVolumeClaimSpec describes the common attributes of storage devices and allows a Source for provider-specific attributes', {
      accessModes: ['[]string', 'accessModes contains the desired access modes the volume should have. More info: https://kubernetes.io/docs/concepts/storage/persistent-volumes#access-modes-1'],
      dataSource: ['TypedLocalObjectReference', 'dataSource field can be used to specify either: * An existing VolumeSnapshot object (snapshot.storage.k8s.io/VolumeSnapshot) * An existing PVC (PersistentVolumeClaim)'],
      resources: ['VolumeResourceRequirements', 'resources represents the minimum resources the volume should have. More info: https://kubernetes.io/docs/concepts/storage/persistent-volumes#resources'],
      selector: ['LabelSelector', 'selector is a label query over volumes to consider for binding.'],
      storageClassName: ['string', 'storageClassName is the name of the StorageClass required by the claim. More info: https://kubernetes.io/docs/concepts/storage/persistent-volumes#class-1'],
      volumeMode: ['string', 'volumeMode defines what type of volume is required by the claim. Value of Filesystem is implied when not included in claim spec.', false, ['Block', 'Filesystem']],
      volumeName: ['string', 'volumeName is the binding reference to the PersistentVolume backing this claim.'],
    }],
    VolumeResourceRequirements: ['VolumeResourceRequirements describes the storage resource requirements for a volume.', {
      limits: ['map[string]Quantity', 'Limits describes the maximum amount of compute resources allowed. More info: https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/'],
      requests: ['map[string]Quantity', 'Requests describes the minimum amount of compute resources required. More info: https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/'],
    }],
    PersistentVolume: ['PersistentVolume (PV) is a storage resource provisioned by an administrator. It is analogous to a node. More info: https://kubernetes.io/docs/concepts/storage/persistent-volumes', top('PersistentVolumeSpec', 'spec defines a specification of a persistent volume owned by the cluster. Provisioned by an administrator.', 'PersistentVolumeStatus', 'status represents the current information/status for the persistent volume. Populated by the system. Read-only.')],
    PersistentVolumeSpec: ['PersistentVolumeSpec is the specification of a persistent volume.', {
      accessModes: ['[]string', 'accessModes contains all ways the volume can be mounted. More info: https://kubernetes.io/docs/concepts/storage/persistent-volumes#access-modes'],
      capacity: ['map[string]Quantity', "capacity is the description of the persistent volume's resources and capacity. More info: https://kubernetes.io/docs/concepts/storage/persistent-volumes#capacity"],
      claimRef: ['ObjectReference', 'claimRef is part of a bi-directional binding between PersistentVolume and PersistentVolumeClaim. Expected to be non-nil when bound. claim.VolumeName is the authoritative bind between PV and PVC. More info: https://kubernetes.io/docs/concepts/storage/persistent-volumes#binding'],
      hostPath: ['HostPathVolumeSource', 'hostPath represents a directory on the host. Provisioned by a developer or tester. This is useful for single-node development and testing only! On-host storage is not supported in any way and WILL NOT WORK in a multi-node cluster. More info: https://kubernetes.io/docs/concepts/storage/volumes#hostpath'],
      persistentVolumeReclaimPolicy: ['string', 'persistentVolumeReclaimPolicy defines what happens to a persistent volume when released from its claim. Valid options are Retain (default for manually created PersistentVolumes), Delete (default for dynamically provisioned PersistentVolumes), and Recycle (deprecated). Recycle must be supported by the volume plugin underlying this PersistentVolume. More info: https://kubernetes.io/docs/concepts/storage/persistent-volumes#reclaiming', false, ['Delete', 'Recycle', 'Retain']],
      storageClassName: ['string', 'storageClassName is the name of StorageClass to which this persistent volume belongs. Empty value means that this volume does not belong to any StorageClass.'],
      volumeMode: ['string', 'volumeMode defines if a volume is intended to be used with a formatted filesystem or to remain in raw block state. Value of Filesystem is implied when not included in spec.', false, ['Block', 'Filesystem']],
    }],
    Ingress: ['Ingress is a collection of rules that allow inbound connections to reach the endpoints defined by a backend. An Ingress can be configured to give services externally-reachable urls, load balance traffic, terminate SSL, offer name based virtual hosting etc.', top('IngressSpec', 'spec is the desired state of the Ingress.', 'IngressStatus', 'status is the current state of the Ingress.')],
    IngressSpec: ['IngressSpec describes the Ingress the user wishes to exist.', {
      defaultBackend: ['IngressBackend', 'defaultBackend is the backend that should handle requests that don\'t match any rule. If Rules are not specified, DefaultBackend must be specified. If DefaultBackend is not set, the handling of requests that do not match any of the rules will be up to the Ingress controller.'],
      ingressClassName: ['string', 'ingressClassName is the name of an IngressClass cluster resource. Ingress controller implementations use this field to know whether they should be serving this Ingress resource, by a transitive connection (controller -> IngressClass -> Ingress resource).'],
      rules: ['[]IngressRule', 'rules is a list of host rules used to configure the Ingress. If unspecified, or no rule matches, all traffic is sent to the default backend.'],
      tls: ['[]IngressTLS', 'tls represents the TLS configuration. Currently the Ingress only supports a single TLS port, 443. If multiple members of this list specify different hosts, they will be multiplexed on the same port according to the hostname specified through the SNI TLS extension, if the ingress controller fulfilling the ingress supports SNI.'],
    }],
    Job: ['Job represents the configuration of a single job.', top('JobSpec', 'Specification of the desired behavior of a job.', 'JobStatus', 'Current status of a job.')],
    JobSpec: ['JobSpec describes how the job execution will look like.', {
      activeDeadlineSeconds: ['integer', 'Specifies the duration in seconds relative to the startTime that the job may be continuously active before the system tries to terminate it; value must be positive integer. If a Job is suspended (at creation or through an update), this timer will effectively be stopped and reset when the Job is resumed again.'],
      backoffLimit: ['integer', 'Specifies the number of retries before marking this job failed. Defaults to 6, unless backoffLimitPerIndex (only Indexed Job) is specified. When backoffLimitPerIndex is specified, backoffLimit defaults to 2147483647.'],
      completionMode: ['string', 'completionMode specifies how Pod completions are tracked. It can be `NonIndexed` (default) or `Indexed`.'],
      completions: ['integer', 'Specifies the desired number of successfully finished pods the job should be run with.  Setting to null means that the success of any pod signals the success of all pods, and allows parallelism to have any positive value.  Setting to 1 means that parallelism is limited to 1 and the success of that pod signals the success of the job. More info: https://kubernetes.io/docs/concepts/workloads/controllers/jobs-run-to-completion/'],
      parallelism: ['integer', 'Specifies the maximum desired number of pods the job should run at any given time. The actual number of pods running in steady state will be less than this number when ((.spec.completions - .status.successful) < .spec.parallelism), i.e. when the work left to do is less than max parallelism. More info: https://kubernetes.io/docs/concepts/workloads/controllers/jobs-run-to-completion/'],
      selector: ['LabelSelector', 'A label query over pods that should match the pod count. Normally, the system sets this field for you. More info: https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/#label-selectors'],
      suspend: ['boolean', 'suspend specifies whether the Job controller should create Pods or not. If a Job is created with suspend set to true, no Pods are created by the Job controller. Defaults to false.'],
      template: ['PodTemplateSpec', 'Describes the pod that will be created when executing a job. The only allowed template.spec.restartPolicy values are "Never" or "OnFailure". More info: https://kubernetes.io/docs/concepts/workloads/controllers/jobs-run-to-completion/', true],
      ttlSecondsAfterFinished: ['integer', 'ttlSecondsAfterFinished limits the lifetime of a Job that has finished execution (either Complete or Failed). If this field is set, ttlSecondsAfterFinished after the Job finishes, it is eligible to be automatically deleted.'],
    }],
    CronJob: ['CronJob represents the configuration of a single cron job.', top('CronJobSpec', 'Specification of the desired behavior of a cron job, including the schedule.', 'CronJobStatus', 'Current status of a cron job.')],
    CronJobSpec: ['CronJobSpec describes how the job execution will look like and when it will actually run.', {
      concurrencyPolicy: ['string', 'Specifies how to treat concurrent executions of a Job. Valid values are:\n\n- "Allow" (default): allows CronJobs to run concurrently; - "Forbid": forbids concurrent runs, skipping next run if previous run hasn\'t finished yet; - "Replace": cancels currently running job and replaces it with a new one', false, ['Allow', 'Forbid', 'Replace']],
      failedJobsHistoryLimit: ['integer', 'The number of failed finished jobs to retain. Value must be non-negative integer. Defaults to 1.'],
      jobTemplate: ['JobTemplateSpec', 'Specifies the job that will be created when executing a CronJob.', true],
      schedule: ['string', 'The schedule in Cron format, see https://en.wikipedia.org/wiki/Cron.', true],
      startingDeadlineSeconds: ['integer', 'Optional deadline in seconds for starting the job if it misses scheduled time for any reason.  Missed jobs executions will be counted as failed ones.'],
      successfulJobsHistoryLimit: ['integer', 'The number of successful finished jobs to retain. Value must be non-negative integer. Defaults to 3.'],
      suspend: ['boolean', 'This flag tells the controller to suspend subsequent executions, it does not apply to already started executions.  Defaults to false.'],
      timeZone: ['string', 'The time zone name for the given schedule, see https://en.wikipedia.org/wiki/List_of_tz_database_time_zones. If not specified, this will default to the time zone of the kube-controller-manager process.'],
    }],
    JobTemplateSpec: ['JobTemplateSpec describes the data a Job should have when created from a template', {
      metadata: ['ObjectMeta', `Standard object's metadata of the jobs created from this template. More info: ${URL_API}#metadata`],
      spec: ['JobSpec', `Specification of the desired behavior of the job. More info: ${URL_API}#spec-and-status`],
    }],
    HorizontalPodAutoscaler: ['HorizontalPodAutoscaler is the configuration for a horizontal pod autoscaler, which automatically manages the replica count of any resource implementing the scale subresource based on the metrics specified.', top('HorizontalPodAutoscalerSpec', 'spec is the specification for the behaviour of the autoscaler.', 'HorizontalPodAutoscalerStatus', 'status is the current information about the autoscaler.')],
    HorizontalPodAutoscalerSpec: ['HorizontalPodAutoscalerSpec describes the desired functionality of the HorizontalPodAutoscaler.', {
      behavior: ['HorizontalPodAutoscalerBehavior', 'behavior configures the scaling behavior of the target in both Up and Down directions (scaleUp and scaleDown fields respectively). If not set, the default HPAScalingRules for scale up and scale down are used.'],
      maxReplicas: ['integer', 'maxReplicas is the upper limit for the number of replicas to which the autoscaler can scale up. It cannot be less that minReplicas.', true],
      metrics: ['[]MetricSpec', 'metrics contains the specifications for which to use to calculate the desired replica count (the maximum replica count across all metrics will be used). If not set, the default metric will be set to 80% average CPU utilization.'],
      minReplicas: ['integer', 'minReplicas is the lower limit for the number of replicas to which the autoscaler can scale down.  It defaults to 1 pod.'],
      scaleTargetRef: ['CrossVersionObjectReference', 'scaleTargetRef points to the target resource to scale, and is used to the pods for which metrics should be collected, as well as to actually change the replica count.', true],
    }],
    NetworkPolicy: ['NetworkPolicy describes what network traffic is allowed for a set of Pods', top('NetworkPolicySpec', 'spec represents the specification of the desired behavior for this NetworkPolicy.')],
    NetworkPolicySpec: ['NetworkPolicySpec provides the specification of a NetworkPolicy', {
      egress: ['[]NetworkPolicyEgressRule', 'egress is a list of egress rules to be applied to the selected pods. Outgoing traffic is allowed if there are no NetworkPolicies selecting the pod (and cluster policy otherwise allows the traffic), OR if the traffic matches at least one egress rule across all of the NetworkPolicy objects whose podSelector matches the pod.'],
      ingress: ['[]NetworkPolicyIngressRule', "ingress is a list of ingress rules to be applied to the selected pods. Traffic is allowed to a pod if there are no NetworkPolicies selecting the pod (and cluster policy otherwise allows the traffic), OR if the traffic source is the pod's local node, OR if the traffic matches at least one ingress rule across all of the NetworkPolicy objects whose podSelector matches the pod."],
      podSelector: ['LabelSelector', 'podSelector selects the pods to which this NetworkPolicy object applies. The array of rules is applied to any pods selected by this field. An empty selector matches all pods in the policy\'s namespace.'],
      policyTypes: ['[]string', 'policyTypes is a list of rule types that the NetworkPolicy relates to. Valid options are ["Ingress"], ["Egress"], or ["Ingress", "Egress"]. If this field is not specified, it will default based on the existence of ingress or egress rules.'],
    }],
    Role: ['Role is a namespaced, logical grouping of PolicyRules that can be referenced as a unit by a RoleBinding.', Object.assign(top(), { rules: ['[]PolicyRule', 'Rules holds all the PolicyRules for this Role'] })],
    ClusterRole: ['ClusterRole is a cluster level, logical grouping of PolicyRules that can be referenced as a unit by a RoleBinding or ClusterRoleBinding.', Object.assign(top(), {
      aggregationRule: ['AggregationRule', 'AggregationRule is an optional field that describes how to build the Rules for this ClusterRole. If AggregationRule is set, then the Rules are controller managed and direct changes to Rules will be stomped by the controller.'],
      rules: ['[]PolicyRule', 'Rules holds all the PolicyRules for this ClusterRole'],
    })],
    PolicyRule: ['PolicyRule holds information that describes a policy rule, but does not contain information about who the rule applies to or which namespace the rule applies to.', {
      apiGroups: ['[]string', 'APIGroups is the name of the APIGroup that contains the resources.  If multiple API groups are specified, any action requested against one of the enumerated resources in any API group will be allowed. "" represents the core API group and "*" represents all API groups.'],
      nonResourceURLs: ['[]string', 'NonResourceURLs is a set of partial urls that a user should have access to.  *s are allowed, but only as the full, final step in the path. Since non-resource URLs are not namespaced, this field is only applicable for ClusterRoles referenced from a ClusterRoleBinding.'],
      resourceNames: ['[]string', 'ResourceNames is an optional white list of names that the rule applies to.  An empty set means that everything is allowed.'],
      resources: ['[]string', "Resources is a list of resources this rule applies to. '*' represents all resources."],
      verbs: ['[]string', "Verbs is a list of Verbs that apply to ALL the ResourceKinds contained in this rule. '*' represents all verbs.", true],
    }],
    RoleBinding: ['RoleBinding references a role, but does not contain it.  It can reference a Role in the same namespace or a ClusterRole in the global namespace. It adds who information via Subjects and namespace information by which namespace it exists in.  RoleBindings in a given namespace only have effect in that namespace.', Object.assign(top(), {
      roleRef: ['RoleRef', 'RoleRef can reference a Role in the current namespace or a ClusterRole in the global namespace. If the RoleRef cannot be resolved, the Authorizer must return an error. This field is immutable.', true],
      subjects: ['[]Subject', 'Subjects holds references to the objects the role applies to.'],
    })],
    ClusterRoleBinding: ['ClusterRoleBinding references a ClusterRole, but not contain it.  It can reference a ClusterRole in the global namespace, and adds who information via Subject.', Object.assign(top(), {
      roleRef: ['RoleRef', 'RoleRef can only reference a ClusterRole in the global namespace. If the RoleRef cannot be resolved, the Authorizer must return an error. This field is immutable.', true],
      subjects: ['[]Subject', 'Subjects holds references to the objects the role applies to.'],
    })],
    RoleRef: ['RoleRef contains information that points to the role being used', {
      apiGroup: ['string', 'APIGroup is the group for the resource being referenced', true],
      kind: ['string', 'Kind is the type of resource being referenced', true],
      name: ['string', 'Name is the name of resource being referenced', true],
    }],
    Subject: ['Subject contains a reference to the object or user identities a role binding applies to.  This can either hold a direct API object reference, or a value for non-objects such as user and group names.', {
      apiGroup: ['string', 'APIGroup holds the API group of the referenced subject. Defaults to "" for ServiceAccount subjects. Defaults to "rbac.authorization.k8s.io" for User and Group subjects.'],
      kind: ['string', 'Kind of object being referenced. Values defined by this API group are "User", "Group", and "ServiceAccount". If the Authorizer does not recognized the kind value, the Authorizer should report an error.', true],
      name: ['string', 'Name of the object being referenced.', true],
      namespace: ['string', 'Namespace of the referenced object.  If the object kind is non-namespace, such as "User" or "Group", and this value is not empty the Authorizer should report an error.'],
    }],
    Node: ['Node is a worker node in Kubernetes. Each node will have a unique identifier in the cache (i.e. in etcd).', top('NodeSpec', 'Spec defines the behavior of a node.', 'NodeStatus', 'Most recently observed status of the node. Populated by the system. Read-only.')],
    NodeSpec: ['NodeSpec describes the attributes that a node is created with.', {
      podCIDR: ['string', 'PodCIDR represents the pod IP range assigned to the node.'],
      podCIDRs: ['[]string', 'podCIDRs represents the IP ranges assigned to the node for usage by Pods on that node. If this field is specified, the 0th entry must match the podCIDR field. It may contain at most 1 value for each of IPv4 and IPv6.'],
      providerID: ['string', 'ID of the node assigned by the cloud provider in the format: <ProviderName>://<ProviderSpecificNodeID>'],
      taints: ['[]Taint', "If specified, the node's taints."],
      unschedulable: ['boolean', 'Unschedulable controls node schedulability of new pods. By default, node is schedulable. More info: https://kubernetes.io/docs/concepts/nodes/node/#manual-node-administration'],
    }],
    Taint: ['The node this Taint is attached to has the "effect" on any pod that does not tolerate the Taint.', {
      effect: ['string', 'Required. The effect of the taint on pods that do not tolerate the taint. Valid effects are NoSchedule, PreferNoSchedule and NoExecute.', true, ['NoExecute', 'NoSchedule', 'PreferNoSchedule']],
      key: ['string', 'Required. The taint key to be applied to a node.', true],
      timeAdded: ['string', 'TimeAdded represents the time at which the taint was added.'],
      value: ['string', 'The taint value corresponding to the taint key.'],
    }],
    ResourceQuota: ['ResourceQuota sets aggregate quota restrictions enforced per namespace', top('ResourceQuotaSpec', 'Spec defines the desired quota.', 'ResourceQuotaStatus', 'Status defines the actual enforced quota and its current usage.')],
    ResourceQuotaSpec: ['ResourceQuotaSpec defines the desired hard limits to enforce for Quota.', {
      hard: ['map[string]Quantity', 'hard is the set of desired hard limits for each named resource. More info: https://kubernetes.io/docs/concepts/policy/resource-quotas/'],
      scopeSelector: ['ScopeSelector', 'scopeSelector is also a collection of filters like scopes that must match each object tracked by a quota but expressed using ScopeSelectorOperator in combination with possible values.'],
      scopes: ['[]string', 'A collection of filters that must match each object tracked by a quota. If not specified, the quota matches all objects.'],
    }],
    LimitRange: ['LimitRange sets resource usage limits for each kind of resource in a Namespace.', top('LimitRangeSpec', 'Spec defines the limits enforced.')],
    LimitRangeSpec: ['LimitRangeSpec defines a min/max usage limit for resources that match on kind.', {
      limits: ['[]LimitRangeItem', 'Limits is the list of LimitRangeItem objects that are enforced.', true],
    }],
    LimitRangeItem: ['LimitRangeItem defines a min/max usage limit for any resource that matches on kind.', {
      default: ['map[string]Quantity', 'Default resource requirement limit value by resource name if resource limit is omitted.'],
      defaultRequest: ['map[string]Quantity', 'DefaultRequest is the default resource requirement request value by resource name if resource request is omitted.'],
      max: ['map[string]Quantity', 'Max usage constraints on this kind by resource name.'],
      maxLimitRequestRatio: ['map[string]Quantity', 'MaxLimitRequestRatio if specified, the named resource must have a request and limit that are both non-zero where limit divided by request is less than or equal to the enumerated value; this represents the max burst for the named resource.'],
      min: ['map[string]Quantity', 'Min usage constraints on this kind by resource name.'],
      type: ['string', 'Type of resource that this limit applies to.', true],
    }],
    StorageClass: ['StorageClass describes the parameters for a class of storage for which PersistentVolumes can be dynamically provisioned.\n\nStorageClasses are non-namespaced; the name of the storage class according to etcd is in ObjectMeta.Name.', Object.assign(top(), {
      allowVolumeExpansion: ['boolean', 'allowVolumeExpansion shows whether the storage class allow volume expand.'],
      mountOptions: ['[]string', 'mountOptions controls the mountOptions for dynamically provisioned PersistentVolumes of this storage class. e.g. ["ro", "soft"]. Not validated - mount of the PVs will simply fail if one is invalid.'],
      parameters: ['map[string]string', 'parameters holds the parameters for the provisioner that should create volumes of this storage class.'],
      provisioner: ['string', 'provisioner indicates the type of the provisioner.', true],
      reclaimPolicy: ['string', 'reclaimPolicy controls the reclaimPolicy for dynamically provisioned PersistentVolumes of this storage class. Defaults to Delete.', false, ['Delete', 'Recycle', 'Retain']],
      volumeBindingMode: ['string', 'volumeBindingMode indicates how PersistentVolumeClaims should be provisioned and bound.  When unset, VolumeBindingImmediate is used. This field is only honored by servers that enable the VolumeScheduling feature.', false, ['Immediate', 'WaitForFirstConsumer']],
    })],
  };
  const KIND_TYPES = {
    Pod: 'Pod', Deployment: 'Deployment', ReplicaSet: 'ReplicaSet', StatefulSet: 'StatefulSet', DaemonSet: 'DaemonSet', Service: 'Service',
    ConfigMap: 'ConfigMap', Secret: 'Secret', Namespace: 'Namespace', ServiceAccount: 'ServiceAccount', PersistentVolumeClaim: 'PersistentVolumeClaim',
    PersistentVolume: 'PersistentVolume', Ingress: 'Ingress', Job: 'Job', CronJob: 'CronJob', HorizontalPodAutoscaler: 'HorizontalPodAutoscaler',
    NetworkPolicy: 'NetworkPolicy', Role: 'Role', ClusterRole: 'ClusterRole', RoleBinding: 'RoleBinding', ClusterRoleBinding: 'ClusterRoleBinding',
    Node: 'Node', ResourceQuota: 'ResourceQuota', LimitRange: 'LimitRange', StorageClass: 'StorageClass',
  };
  const baseType = (t) => String(t).replace(/^\[\]/, '');
  const typeLabel = (t) => String(t);
  function wrap76(text, indent) {
    return K.wrapWords(text, 76).map((l) => indent + l).join('\n');
  }
  function explainFields(fields, depth, recursive, lines, seen) {
    Object.keys(fields).sort().forEach((name) => {
      const [type, desc, required] = fields[name];
      lines.push(K.expandTabs(`${'  '.repeat(depth)}${name}\t<${typeLabel(type)}>${required ? ' -required-' : ''}`));
      if (recursive) {
        const sub = T[baseType(type)];
        if (sub && !seen.includes(baseType(type)) && depth < 8) explainFields(sub[1], depth + 1, true, lines, seen.concat([baseType(type)]));
      } else {
        lines.push(wrap76(desc, '    '));
        lines.push('');
      }
    });
  }

  K.define('explain', {
    short: 'Get documentation for a resource',
    long: `Describe fields and structure of various resources.

 This command describes the fields associated with each supported API resource. Fields are identified via a simple
JSONPath identifier:

        <type>.<fieldName>[.<fieldName>]

 Information about each field is retrieved from the server in OpenAPI format.

Use "kubectl api-resources" for a complete list of supported resources.`,
    example: `  # Get the documentation of the resource and its fields
  kubectl explain pods

  # Get all the fields in the resource
  kubectl explain pods --recursive

  # Get the explanation for deployment in supported api versions
  kubectl explain deployments --api-version=apps/v1

  # Get the documentation of a specific field of a resource
  kubectl explain pods.spec.containers

  # Get the documentation of resources in different format
  kubectl explain deployment --output=plaintext-openapiv2`,
    use: 'explain TYPE [--recursive=FALSE|TRUE] [--api-version=api-version-group] [-o|--output=plaintext|plaintext-openapiv2]',
    flags: [F('api-version', 'string', '', 'Use given api-version (group/version) of the resource.'),
      F('output', 'string', 'plaintext', 'Format in which to render the schema. Valid values are: (plaintext, plaintext-openapiv2).', { short: 'o' }),
      F('recursive', 'bool', false, 'When true, print the name of all the fields recursively. Otherwise, print the available fields with their description.')],
    run(k) {
      if (!k.args.length) throw K.raw('error: You must specify the type of resource to explain. Use "kubectl api-resources" for a complete list of supported resources.');
      if (k.args.length > 1) throw K.fail(`We accept only this format: explain RESOURCE`);
      const parts = k.args[0].split('.');
      let def = k.kind(parts[0]);
      let path = parts.slice(1);
      if (!def) throw K.fail(`the server doesn't have a resource type "${parts[0]}"`);
      if (path.length && K.resolveKind(k.cluster, parts.slice(0, 2).join('.')) === def && !(T[KIND_TYPES[def.kind]] || [null, {}])[1][path[0]]) path = path.slice(1);
      const lines = [];
      if (def.group) lines.push(`GROUP:      ${def.group}`);
      lines.push(`KIND:       ${def.kind}`, `VERSION:    ${def.version}`, '');
      let typeName = KIND_TYPES[def.kind];
      let schema = typeName ? T[typeName] : null;
      if (!schema) schema = [`${def.kind} is a ${def.group ? 'custom ' : ''}resource served by the API server.`, top('Object', 'Specification of the desired state.', 'Object', 'Most recently observed status.')];
      let fieldDesc = null, fieldType = null, fieldEnum = null;
      for (const p of path) {
        const field = (schema[1] || {})[p];
        if (!field) throw K.fail(`field "${p}" does not exist`);
        [fieldType, fieldDesc] = field;
        fieldEnum = field[3] || null;
        typeName = baseType(fieldType);
        schema = T[typeName] || [null, null];
      }
      if (path.length) {
        lines.push(`FIELD: ${path[path.length - 1]} <${typeLabel(fieldType)}>`);
        if (fieldEnum) { lines.push('ENUM:'); fieldEnum.forEach((v) => lines.push(`    ${v}`)); }
        lines.push('', '');
      }
      lines.push('DESCRIPTION:');
      if (fieldDesc) lines.push(wrap76(fieldDesc, '    '));
      if (schema[0]) lines.push(wrap76(schema[0], '    '));
      if (!fieldDesc && !schema[0]) lines.push('    <empty>');
      lines.push('    ');
      if (schema[1] && Object.keys(schema[1]).length) {
        lines.push('FIELDS:');
        explainFields(schema[1], 1, k.flags.recursive, lines, [typeName]);
        if (k.flags.recursive) lines.push('');
      }
      lines.push('');
      lines.join('\n').split('\n').forEach((l) => k.out(l));
      return 0;
    },
  });

  /* --------------------------------------------------- api-resources, versions */

  const VERBS = '[create delete deletecollection get list patch update watch]';
  K.define('api-resources', {
    short: 'Print the supported API resources on the server',
    long: 'Print the supported API resources on the server.',
    example: `  # Print the supported API resources
  kubectl api-resources

  # Print the supported API resources with more information
  kubectl api-resources -o wide

  # Print the supported API resources sorted by a column
  kubectl api-resources --sort-by=name

  # Print the supported namespaced resources
  kubectl api-resources --namespaced=true

  # Print the supported non-namespaced resources
  kubectl api-resources --namespaced=false

  # Print the supported API resources with a specific APIGroup
  kubectl api-resources --api-group=rbac.authorization.k8s.io`,
    use: 'api-resources',
    flags: [F('api-group', 'string', '', 'Limit to resources in the specified API group.'), F('cached', 'bool', false, 'Use the cached list of resources if available.'),
      F('categories', 'slice', [], 'Limit to resources that belong to the specified categories.'),
      F('namespaced', 'bool', true, 'If false, non-namespaced resources will be returned, otherwise returning namespaced resources by default.'),
      F('no-headers', 'bool', false, "When using the default or custom-column output format, don't print headers (default print headers)."),
      F('output', 'string', '', 'Output format. One of: (wide, name).', { short: 'o' }),
      F('sort-by', 'string', '', "If non-empty, sort list of resources using specified field. The field can be either 'name' or 'kind'."),
      F('verbs', 'slice', [], 'Limit to resources that support the specified verbs.')],
    run(k) {
      const f = k.flags;
      let defs = k.cluster.kinds.all().slice();
      if (k.set.namespaced) defs = defs.filter((d) => (d.namespaced !== false) === f.namespaced);
      if (k.set['api-group']) defs = defs.filter((d) => (d.group || '') === f['api-group']);
      if ((f.categories || []).length) defs = defs.filter((d) => f.categories.every((c) => (d.categories || []).includes(c)));
      const byGroup = (a, b) => ((a.group || '') < (b.group || '') ? -1 : (a.group || '') > (b.group || '') ? 1 : (a.plural < b.plural ? -1 : 1));
      defs.sort(f['sort-by'] === 'name' ? (a, b) => (a.plural < b.plural ? -1 : 1) : f['sort-by'] === 'kind' ? (a, b) => (a.kind < b.kind ? -1 : 1) : byGroup);
      if (f.output === 'name') { defs.forEach((d) => k.out(K.resourceRef(d))); return 0; }
      const wide = f.output === 'wide';
      const rows = f['no-headers'] ? [] : [['NAME', 'SHORTNAMES', 'APIVERSION', 'NAMESPACED', 'KIND'].concat(wide ? ['VERBS', 'CATEGORIES'] : [])];
      defs.forEach((d) => rows.push([d.plural, (d.shortNames || []).join(','), d.apiVersion || (d.group ? `${d.group}/${d.version}` : d.version), String(d.namespaced !== false), d.kind]
        .concat(wide ? [VERBS, (d.categories || []).join(',')] : [])));
      K.table(rows).forEach((l) => k.out(l));
      return 0;
    },
  });

  const STANDARD_VERSIONS = ['admissionregistration.k8s.io/v1', 'apiextensions.k8s.io/v1', 'apiregistration.k8s.io/v1', 'apps/v1', 'authentication.k8s.io/v1',
    'authorization.k8s.io/v1', 'autoscaling/v1', 'autoscaling/v2', 'batch/v1', 'certificates.k8s.io/v1', 'coordination.k8s.io/v1', 'discovery.k8s.io/v1',
    'events.k8s.io/v1', 'flowcontrol.apiserver.k8s.io/v1', 'networking.k8s.io/v1', 'node.k8s.io/v1', 'policy/v1', 'rbac.authorization.k8s.io/v1',
    'resource.k8s.io/v1', 'scheduling.k8s.io/v1', 'storage.k8s.io/v1', 'v1'];
  K.define('api-versions', {
    short: 'Print the supported API versions on the server, in the form of "group/version"',
    long: 'Print the supported API versions on the server, in the form of "group/version".',
    example: '  # Print the supported API versions\n  kubectl api-versions',
    use: 'api-versions',
    flags: [],
    run(k) {
      const c = k.cluster;
      const set = new Set(STANDARD_VERSIONS);
      c.kinds.all().forEach((d) => set.add(d.apiVersion || (d.group ? `${d.group}/${d.version}` : d.version)));
      if (c.metrics && typeof c.metrics.available === 'function' && c.metrics.available()) set.add('metrics.k8s.io/v1beta1');
      Array.from(set).sort().forEach((v) => k.out(v));
      return 0;
    },
  });

  /* ---------------------------------------------------------------- version */

  K.define('version', {
    short: 'Print the client and server version information',
    long: 'Print the client and server version information for the current context.',
    example: '  # Print the client and server versions for the current context\n  kubectl version',
    use: 'version',
    flags: [F('client', 'bool', false, 'If true, shows client version only (no server required).'),
      F('output', 'string', '', "One of 'yaml' or 'json'.", { short: 'o' })],
    run(k) {
      const v = K.versions();
      const [maj, min] = v.kubectl.replace(/^v/, '').split('.');
      const client = { major: maj, minor: min, gitVersion: v.kubectl, gitCommit: 'f81a9c5f95912fd97b7c8aa4966301aeae84a253', gitTreeState: 'clean',
        buildDate: '2026-11-25T08:42:17Z', goVersion: v.go, compiler: 'gc', platform: 'linux/amd64' };
      const fmt = k.flags.output;
      if (fmt && fmt !== 'yaml' && fmt !== 'json') throw K.fail(`--output must be 'yaml' or 'json'`);
      let server = null, serverErr = null;
      if (!k.flags.client) {
        k.quietConnection = true;
        try { server = K.versionInfo(k.cluster); } catch (e) { if (e && e.kubectl) serverErr = e; else throw e; }
      }
      if (fmt) {
        const doc = { clientVersion: client, kustomizeVersion: v.kustomize };
        if (server) doc.serverVersion = server;
        k.print(fmt === 'json' ? JSON.stringify(doc, null, 2) : K.toYAML(doc));
      } else {
        k.out(`Client Version: ${v.kubectl}`);
        k.out(`Kustomize Version: ${v.kustomize}`);
        if (server) {
          k.out(`Server Version: ${server.gitVersion}`);
          const skew = Math.abs(parseInt(server.minor, 10) - parseInt(min, 10));
          if (skew > 1) k.err(`WARNING: version difference between client (${maj}.${min}) and server (${server.major}.${server.minor}) exceeds the supported minor version skew of +/-1`);
        }
      }
      if (serverErr) throw serverErr;
      return 0;
    },
  });

  /* ------------------------------------------------------------ cluster-info */

  async function clusterDump(k) {
    const c = k.cluster;
    const out = (o) => k.print(JSON.stringify(o, null, 4));
    out({ kind: 'NodeList', apiVersion: 'v1', metadata: { resourceVersion: String(k.now() % 100000) }, items: c.all('Node', null) });
    const namespaces = k.flags['all-namespaces'] ? c.all('Namespace', null).map((n) => meta(n).name) : (k.flags.namespaces ? k.flags.namespaces.split(',') : ['kube-system', 'default']);
    for (const ns of namespaces) {
      [['Event', 'EventList'], ['ReplicationController', 'ReplicationControllerList'], ['Service', 'ServiceList'], ['DaemonSet', 'DaemonSetList'],
        ['Deployment', 'DeploymentList'], ['ReplicaSet', 'ReplicaSetList'], ['Pod', 'PodList']].forEach(([kind, list]) => {
        let items = [];
        try { items = c.all(kind, ns) || []; } catch (e) { items = []; }
        out({ kind: list, apiVersion: ['DaemonSet', 'Deployment', 'ReplicaSet'].includes(kind) ? 'apps/v1' : 'v1', metadata: { resourceVersion: String(k.now() % 100000) }, items });
      });
      (c.all('Pod', ns) || []).forEach((p) => ((p.spec || {}).containers || []).forEach((ct) => {
        k.out(`==== START logs for container ${ct.name} of pod ${ns}/${meta(p).name} ====`);
        const res = c.logs(ns, meta(p).name, { container: ct.name });
        if (res && res.ok) res.lines.forEach((l) => k.out(l));
        else k.out(`Request log error: ${(res && res.status && res.status.message) || 'unknown'}`);
        k.out(`==== END logs for container ${ct.name} of pod ${ns}/${meta(p).name} ====`);
      }));
    }
    return 0;
  }
  K.define('cluster-info', {
    short: 'Display cluster information',
    long: `Display addresses of the control plane and services with label kubernetes.io/cluster-service=true. To further debug and diagnose cluster problems, use 'kubectl cluster-info dump'.`,
    example: '  # Print the address of the control plane and cluster services\n  kubectl cluster-info',
    use: 'cluster-info',
    flags: [],
    run(k) {
      let c;
      try { c = k.cluster; } catch (e) {
        if (!e || !e.kubectl) throw e;
        const lines = String(e.text).split('\n');
        const last = lines.pop();
        lines.forEach((l) => k.err(l));
        k.out('');
        k.out("To further debug and diagnose cluster problems, use 'kubectl cluster-info dump'.");
        throw K.raw(last);
      }
      const server = k.serverURL();
      k.out([{ t: 'Kubernetes control plane', c: 'green' }, { t: ' is running at ' }, { t: server, c: 'yellow' }]);
      const svcs = K.sortItems(c.all('Service', 'kube-system') || []).filter((s) => (meta(s).labels || {})['kubernetes.io/cluster-service'] === 'true');
      svcs.forEach((s) => {
        const port = ((s.spec || {}).ports || [])[0];
        const name = meta(s).name + (port && port.name ? ':' + port.name : '');
        const display = (meta(s).labels || {})['kubernetes.io/name'] || meta(s).name;
        k.out([{ t: display, c: 'green' }, { t: ' is running at ' }, { t: `${server}/api/v1/namespaces/kube-system/services/${name}/proxy`, c: 'yellow' }]);
      });
      k.out('');
      k.out("To further debug and diagnose cluster problems, use 'kubectl cluster-info dump'.");
      return 0;
    },
  });
  K.define('cluster-info dump', {
    short: 'Dump relevant information for debugging and diagnosis',
    long: `Dump cluster information out suitable for debugging and diagnosing cluster problems.  By default, dumps everything to
stdout. You can optionally specify a directory with --output-directory.  If you specify a directory, Kubernetes will
build a set of files in that directory.  By default, only dumps things in the current namespace and 'kube-system'
namespace, but you can switch to a different namespace with the --namespaces flag, or specify --all-namespaces to dump
all namespaces.`,
    use: 'dump',
    flags: [FL.allNamespaces, F('namespaces', 'slice', [], 'A comma separated list of namespaces to dump.'), F('output-directory', 'string', '', 'Where to output the files.  If empty or \'-\' uses stdout, otherwise creates a directory hierarchy in that directory')].concat(FL.output()),
    run: (k) => { if (Array.isArray(k.flags.namespaces)) k.flags.namespaces = k.flags.namespaces.join(','); return clusterDump(k); },
  });

  /* ---------------------------------------------------------------- events */

  function eventRow(k, ev, allNs) {
    const e = { age: (ts) => k.age(ts) };
    const first = ev.eventTime && !ev.firstTimestamp ? e.age(ev.eventTime) : e.age(ev.firstTimestamp || ev.eventTime);
    let interval = first;
    if (ev.series) interval = `${e.age(ev.series.lastObservedTime)} (x${ev.series.count} over ${first})`;
    else if ((ev.count || 0) > 1) interval = `${e.age(ev.lastTimestamp)} (x${ev.count} over ${first})`;
    const io = ev.involvedObject || {};
    return (allNs ? [meta(ev).namespace] : []).concat([interval, ev.type || '', ev.reason || '', `${io.kind}/${io.name}`, String(ev.message || '').trim()]);
  }
  K.define('events', {
    short: 'List events',
    long: 'Display events.\n\n Prints a table of the most important information about events. You can request events for a namespace, for all namespace, or filtered to only those pertaining to a specified resource.',
    example: `  # List recent events in the default namespace
  kubectl events

  # List recent events in all namespaces
  kubectl events --all-namespaces

  # List recent events for the specified pod, then wait for more events and list them as they arrive
  kubectl events --for pod/web-pod-13je7 --watch

  # List recent events in YAML format
  kubectl events -oyaml

  # List recent only events of type 'Warning' or 'Normal'
  kubectl events --types=Warning,Normal`,
    use: 'events [(-o|--output=)json|yaml|name|go-template|go-template-file|template|templatefile|jsonpath|jsonpath-as-json|jsonpath-file] [--for TYPE/NAME] [--watch] [--types=Normal,Warning]',
    flags: [FL.allNamespaces, F('chunk-size', 'int', 500, 'Return large lists in chunks rather than all at once. Pass 0 to disable.'),
      F('for', 'string', '', 'Filter events to only those pertaining to the specified resource.'),
      F('no-headers', 'bool', false, "When using the default output format, don't print headers."),
      F('types', 'slice', [], 'Output only events of given types.'),
      F('watch', 'bool', false, 'After listing the requested events, watch for more events.', { short: 'w' })].concat(FL.output()),
    async run(k) {
      const f = k.flags;
      const c = k.cluster;
      const allNs = f['all-namespaces'];
      let forKind = null, forName = null;
      if (f.for) {
        const [type, name] = f.for.includes('/') ? f.for.split('/') : ['pod', f.for];
        forKind = k.kind(type).kind;
        forName = name;
      }
      const types = (f.types || []).map((t) => t.toLowerCase());
      (f.types || []).forEach((t) => { if (!['normal', 'warning'].includes(t.toLowerCase())) throw K.fail(`valid --types are Normal or Warning`); });
      const match = (ev) => {
        const io = ev.involvedObject || {};
        if (forKind && (io.kind !== forKind || io.name !== forName)) return false;
        if (types.length && !types.includes(String(ev.type || '').toLowerCase())) return false;
        return true;
      };
      const evs = k.list(k.kind('events'), { allNamespaces: allNs }).filter(match)
        .sort((a, b) => (K.toMs(a.lastTimestamp || a.eventTime) || 0) - (K.toMs(b.lastTimestamp || b.eventTime) || 0));
      if (f.output) {
        K.printObjects(k, evs, {});
      } else if (!evs.length) {
        if (!f.watch) k.err(allNs ? 'No events found.' : `No events found in ${k.namespace} namespace.`);
      } else {
        const rows = (f['no-headers'] ? [] : [(allNs ? ['NAMESPACE'] : []).concat(['LAST SEEN', 'TYPE', 'REASON', 'OBJECT', 'MESSAGE'])]).concat(evs.map((ev) => eventRow(k, ev, allNs)));
        K.table(rows).forEach((l) => k.out(l));
      }
      if (!f.watch || typeof c.watch !== 'function') return 0;
      const unsub = c.watch({ kind: 'Event', namespace: allNs ? null : k.namespace }, (ev) => {
        if (!ev || !ev.object || ev.type === 'DELETED' || !match(ev.object)) return;
        if (f.output) K.printObjects(k, [ev.object], { single: true });
        else k.out(K.table([eventRow(k, ev.object, allNs)]).join(''));
      });
      await k.waitForInterrupt();
      if (typeof unsub === 'function') unsub();
      return k.interrupted ? 130 : 0;
    },
  });

  /* ------------------------------------------------------------------ wait */

  function parseFor(spec) {
    if (spec === 'delete') return { type: 'delete' };
    if (spec === 'create') return { type: 'create' };
    let m = /^condition=([^=]+)(?:=(.*))?$/i.exec(spec);
    if (m) return { type: 'condition', cond: m[1], value: m[2] == null ? 'True' : m[2] };
    m = /^jsonpath=(.*)$/.exec(spec);
    if (m) {
      let expr = m[1], value;
      if (expr.startsWith('{')) {
        let depth = 0, i = 0;
        for (; i < expr.length; i += 1) { if (expr[i] === '{') depth += 1; else if (expr[i] === '}' && (depth -= 1) === 0) break; }
        value = expr.slice(i + 1).startsWith('=') ? expr.slice(i + 2) : undefined;
        expr = expr.slice(0, i + 1);
      } else {
        const eq = expr.lastIndexOf('=');
        if (eq > 0) { value = expr.slice(eq + 1); expr = '{' + expr.slice(0, eq) + '}'; } else expr = '{' + expr + '}';
      }
      return { type: 'jsonpath', expr, value };
    }
    throw K.fail(`unrecognized condition: "${spec}"`);
  }
  function conditionMet(obj, f) {
    const conds = (obj.status && obj.status.conditions) || [];
    return conds.some((c) => String(c.type).toLowerCase() === f.cond.toLowerCase() && String(c.status).toLowerCase() === String(f.value).toLowerCase());
  }
  function jsonpathMet(obj, f) {
    let text;
    try { text = KS.util && KS.util.jsonPath ? KS.util.jsonPath(obj, f.expr) : K.jsonPathValues(obj, f.expr).map(K.goValue).join(' '); } catch (e) { return false; }
    if (f.value === undefined) return text !== '' && text != null;
    return String(text) === f.value;
  }
  K.define('wait', {
    short: 'Experimental: Wait for a specific condition on one or many resources',
    long: `Experimental: Wait for a specific condition on one or many resources.

 The command takes multiple resources and waits until the specified condition is seen in the Status field of every given
resource.

 Alternatively, the command can wait for the given set of resources to be created or deleted by providing the "create"
or "delete" keyword as the value to the --for flag.

 A successful message will be printed to stdout indicating when the specified condition has been met. You can use -o
option to change to output destination.`,
    example: `  # Wait for the pod "busybox1" to contain the status condition of type "Ready"
  kubectl wait --for=condition=Ready pod/busybox1

  # The default value of status condition is true; you can wait for other targets after an equal delimiter (compared after Unicode simple case folding, which is a more general form of case-insensitivity)
  kubectl wait --for=condition=Ready=false pod/busybox1

  # Wait for the pod "busybox1" to contain the status phase to be "Running"
  kubectl wait --for=jsonpath='{.status.phase}'=Running pod/busybox1

  # Wait for pod "busybox1" to be Ready
  kubectl wait --for='jsonpath={.status.conditions[?(@.type=="Ready")].status}=True' pod/busybox1

  # Wait for the service "loadbalancer" to have ingress
  kubectl wait --for=jsonpath='{.status.loadBalancer.ingress}' service/loadbalancer

  # Wait for the secret "busybox1" to be created, with a timeout of 30s
  kubectl create secret generic busybox1
  kubectl wait --for=create secret/busybox1 --timeout=30s

  # Wait for the pod "busybox1" to be deleted, with a timeout of 60s, after having issued the "delete" command
  kubectl delete pod/busybox1
  kubectl wait --for=delete pod/busybox1 --timeout=60s`,
    use: 'wait ([-f FILENAME] | resource.group/resource.name | resource.group [(-l label | --all)]) [--for=create|--for=delete|--for condition=available|--for=jsonpath=\'{}\'[=value]]',
    flags: [FL.all('Select all resources in the namespace of the specified resource types'), FL.allNamespaces, FL.fieldSelector,
      FL.filename('identifying the resource.'),
      F('for', 'string', '', 'The condition to wait on: [create|delete|condition=condition-name[=condition-value]|jsonpath=\'{JSONPath expression}\'=[JSONPath value]]. The default condition-value is true.  Condition values are compared after Unicode simple case folding, which is a more general form of case-insensitivity.'),
      F('local', 'bool', false, 'If true, annotation will NOT contact api-server but run locally.'), FL.selector,
      F('timeout', 'duration', '30s', 'The length of time to wait before giving up.  Zero means check once and don\'t wait, negative means wait for a week.')].concat(FL.output()),
    async run(k) {
      if (!k.flags.for) throw K.fail('--for must be specified');
      const cond = parseFor(k.flags.for);
      if (!k.args.length && !(k.flags.filename || []).length) throw K.usageError(k, 'resource(s) were provided, but no name was specified');
      let ms = K.parseGoDuration(k.flags.timeout);
      if (ms < 0) ms = 7 * 24 * 3600e3;
      const c = k.cluster;
      let targets;
      if (cond.type === 'create') {
        targets = K.parseTargets(k, k.args).flatMap(({ def, names }) => names.map((name) => ({ def, ns: def.namespaced === false ? null : k.namespace, name })));
      } else {
        try { targets = K.targetList(k, k.args); } catch (e) {
          if (cond.type === 'delete' && e && /not found/.test(e.text || '')) return 0;
          throw e;
        }
        if (!targets.length) throw K.fail('no matching resources found');
        const missing = [];
        targets = targets.filter((t) => {
          const res = c.get(t.def.kind, t.ns, t.name, k.opts());
          if (res.ok) { t.uid = meta(res.object).uid; return true; }
          if (cond.type !== 'delete') missing.push(K.formatApiError(res.status));
          return false;
        });
        if (missing.length) throw K.raw(missing.join('\n'));
      }
      for (const t of targets) {
        const check = () => {
          const obj = c.find(t.def.kind, t.ns, t.name);
          switch (cond.type) {
            case 'delete': return !obj || (t.uid && meta(obj).uid !== t.uid);
            case 'create': return !!obj;
            case 'condition': return !!obj && conditionMet(obj, cond);
            default: return !!obj && jsonpathMet(obj, cond);
          }
        };
        const r = ms === 0 ? (check() || null) : await k.waitFor(check, { timeoutMs: ms, stepMs: 200 });
        if (r === 'interrupted') return 130;
        if (!r) throw K.fail(`timed out waiting for the condition on ${K.resourceRef(t.def)}/${t.name}`);
        if (k.flags.output === 'name') k.out(K.ref(t.def, t.name));
        else if (k.flags.output) K.printObjects(k, [c.find(t.def.kind, t.ns, t.name) || {}], { single: true });
        else k.out(`${K.ref(t.def, t.name)} condition met`);
      }
      return 0;
    },
  });

  /* ---------------------------------------------- completion, options, misc */

  const COMPLETION_HEADER = {
    bash: ['# bash completion V2 for kubectl                             -*- shell-script -*-', '', '__kubectl_debug()', '{', '    if [[ -n ${BASH_COMP_DEBUG_FILE-} ]]; then', '        echo "$*" >> "${BASH_COMP_DEBUG_FILE}"', '    fi', '}', ''],
    zsh: ['#compdef kubectl', 'compdef _kubectl kubectl', '', '# zsh completion for kubectl                               -*- shell-script -*-', ''],
    fish: ['# fish completion for kubectl                              -*- shell-script -*-', ''],
    powershell: ['# powershell completion for kubectl                        -*- shell-script -*-', ''],
  };
  K.define('completion', {
    short: 'Output shell completion code for the specified shell (bash, zsh, fish, or powershell)',
    long: `Output shell completion code for the specified shell (bash, zsh, fish, or powershell). The shell code must be evaluated to provide interactive completion of kubectl commands.  This can be done by sourcing it from the .bash_profile.

 Note for zsh users: [1] zsh completions are only supported in versions of zsh >= 5.2.`,
    example: `  # Installing bash completion on Linux
  ## If bash-completion is not installed on Linux, install the 'bash-completion' package
  ## via your distribution's package manager.
  ## Load the kubectl completion code for bash into the current shell
  source <(kubectl completion bash)
  ## Write bash completion code to a file and source it from .bash_profile
  kubectl completion bash > ~/.kube/completion.bash.inc
  printf "
  # kubectl shell completion
  source '$HOME/.kube/completion.bash.inc'
  " >> $HOME/.bash_profile
  source $HOME/.bash_profile`,
    use: 'completion SHELL',
    flags: [],
    run(k) {
      if (!k.args.length) throw K.usageError(k, 'Shell not specified.');
      if (k.args.length > 1) throw K.usageError(k, 'Too many arguments. Expected only the shell type.');
      const lines = COMPLETION_HEADER[k.args[0]];
      if (!lines) throw K.fail(`Unsupported shell type "${k.args[0]}".`);
      lines.forEach((l) => k.out(l));
      k.out('# (completion code continues: in this lab environment Tab completion is already enabled)');
      return 0;
    },
  });

  K.define('options', {
    short: 'Print the list of flags inherited by all commands',
    long: 'Print the list of flags inherited by all commands',
    example: '  # Print flags inherited by all commands\n  kubectl options',
    use: 'options',
    hidden: true,
    flags: [],
    run(k) { K.optionsHelp().forEach((l) => k.out(l)); return 0; },
  });

  K.define('proxy', {
    short: 'Run a proxy to the Kubernetes API server',
    long: 'Creates a proxy server or application-level gateway between localhost and the Kubernetes API server. It also allows serving static content over specified HTTP path. All incoming data enters through one port and gets forwarded to the remote Kubernetes API server port, except for the path matching the static content path.',
    example: '  # To proxy all of the Kubernetes API and nothing else\n  kubectl proxy --api-prefix=/\n  \n  # Run a proxy to the Kubernetes API server on port 8011, serving static content from ./local/www/\n  kubectl proxy --port=8011 --www=./local/www/',
    use: 'proxy [--port=PORT] [--www=static-dir] [--www-prefix=prefix] [--api-prefix=prefix]',
    flags: [F('address', 'string', '127.0.0.1', 'The IP address on which to serve on.'), F('port', 'int', 8001, 'The port on which to run the proxy. Set to 0 to pick a random port.', { short: 'p' }),
      F('api-prefix', 'string', '/', 'Prefix to serve the proxied API under.'), F('www', 'string', '', 'Also serve static files from the given directory under the specified prefix.', { short: 'w' })],
    async run(k) {
      k.cluster;
      k.out(`Starting to serve on ${k.flags.address}:${k.flags.port}`);
      await k.waitForInterrupt();
      return 0;
    },
  });

  K.define('debug', {
    short: 'Create debugging sessions for troubleshooting workloads and nodes',
    long: `Debug cluster resources using interactive debugging containers.

 'debug' provides automation for common debugging tasks for cluster objects identified by resource and name. Pods will
be used by default if no resource is specified.

 The action taken by 'debug' varies depending on what resource is specified. Supported actions include:

  *  Workload: Create a copy of an existing pod with certain attributes changed, for example changing the image tag to a
new version.
  *  Workload: Add an ephemeral container to an already running pod, for example to add debugging utilities without
restarting the pod.
  *  Node: Create a new pod that runs in the node's host namespaces and can access the node's filesystem.`,
    example: `  # Create an interactive debugging session in pod mypod and immediately attach to it.
  kubectl debug mypod -it --image=busybox

  # Create a debug container named debugger using a custom automated debugging image.
  kubectl debug --image=myproj/debug-tools -c debugger mypod

  # Create a copy of mypod adding a debug container and attach to it
  kubectl debug mypod -it --image=busybox --copy-to=my-debugger`,
    use: 'debug (POD | TYPE[[.VERSION].GROUP]/NAME) [ -- COMMAND [args...] ]',
    flags: [F('attach', 'bool', false, 'If true, wait for the container to start running, and then attach as if \'kubectl attach ...\' were called.  Default false, unless \'-i/--stdin\' is set, in which case the default is true.'),
      FL.container('Container name to use for debug container.'), F('copy-to', 'string', '', 'Create a copy of the target Pod with this name.'),
      F('image', 'string', '', 'Container image to use for debug container.'), F('profile', 'string', 'general', 'Options are "legacy", "general", "baseline", "netadmin", "restricted" or "sysadmin".'),
      F('quiet', 'bool', false, 'If true, suppress informational messages.', { short: 'q' }),
      F('share-processes', 'bool', true, 'When used with \'--copy-to\', enable process namespace sharing in the copy.'),
      F('stdin', 'bool', false, 'Keep stdin open on the container(s) in the pod, even if nothing is attached.', { short: 'i' }),
      F('target', 'string', '', 'When using an ephemeral container, target processes in this container name.'),
      F('tty', 'bool', false, 'Allocate a TTY for the debugging container.', { short: 't' })],
    async run(k) {
      if (!k.args.length) throw K.usageError(k, 'at least 1 argument is required for debug');
      if (!k.flags.image && !k.flags['copy-to']) throw K.fail('--image is required when not using --copy-to');
      const c = k.cluster;
      const { pod } = resolvePods(k, k.args[0].replace(/^node\//, 'node/'));
      const rng = KS.util.rng(k.pid);
      const cname = k.flags.container || `debugger-${KS.util.randomSuffix(rng, 5)}`;
      if (!k.flags.container && !k.flags.quiet) k.err(`Defaulting debug container name to ${cname}.`);
      const container = { image: k.flags.image, name: cname, resources: {}, stdin: !!k.flags.stdin, tty: !!k.flags.tty, terminationMessagePolicy: 'File' };
      if ((k.dash || []).length) container.command = k.dash.slice();
      if (k.flags['copy-to']) {
        const copy = K.clone(pod);
        copy.metadata = { name: k.flags['copy-to'], namespace: meta(pod).namespace, labels: meta(pod).labels };
        delete copy.status;
        delete copy.spec.nodeName;
        copy.spec.shareProcessNamespace = !!k.flags['share-processes'];
        if (k.flags.image) copy.spec.containers.push(container);
        k.api(c.create(copy, k.opts()));
        if (k.flags.stdin && k.flags.image) {
          const ok = await k.waitFor(() => { const p = c.find('Pod', meta(pod).namespace, k.flags['copy-to']); return p && (p.status || {}).phase === 'Running'; }, { timeoutMs: 60e3 });
          if (ok === true) {
            if (k.flags.tty) k.err("If you don't see a command prompt, try pressing enter.");
            return execIn(k, c.find('Pod', meta(pod).namespace, k.flags['copy-to']), cname, (k.dash || []).length ? k.dash : null, { interactive: true, tty: !!k.flags.tty });
          }
        }
        return 0;
      }
      const updated = K.clone(pod);
      if (k.flags.target) container.targetContainerName = k.flags.target;
      updated.spec.ephemeralContainers = (updated.spec.ephemeralContainers || []).concat([container]);
      const res = c.update(updated, k.opts({ subresource: 'ephemeralcontainers' }));
      if (!res.ok) throw K.fail('ephemeral containers are disabled for this cluster (error from server: "the server could not find the requested resource").');
      if (!k.flags.stdin) return 0;
      const ok = await k.waitFor(() => {
        const p = c.find('Pod', meta(pod).namespace, meta(pod).name);
        const st = ((p && p.status && p.status.ephemeralContainerStatuses) || []).find((x) => x.name === cname);
        return !!(st && st.state && st.state.running);
      }, { timeoutMs: 30e3 });
      if (ok !== true) throw K.fail(`timed out waiting for the condition`);
      if (k.flags.tty) k.err("If you don't see a command prompt, try pressing enter.");
      return execIn(k, pod, cname, (k.dash || []).length ? k.dash : null, { interactive: true, tty: !!k.flags.tty });
    },
  });

  K.define('plugin', {
    short: 'Provides utilities for interacting with plugins',
    long: `Provides utilities for interacting with plugins.

 Plugins provide extended functionality that is not part of the major command-line distribution. Please refer to the
documentation and examples for more information about how write your own plugins.

 The easiest way to discover and install plugins is via the kubernetes sub-project krew: [krew.sigs.k8s.io]. To install
krew, visit https://krew.sigs.k8s.io/docs/user-guide/setup/install`,
    flags: [],
  });
  K.define('plugin list', {
    short: 'List all visible plugin executables on a user\'s PATH',
    long: 'List all available plugin files on a user\'s PATH.',
    use: 'list',
    flags: [F('name-only', 'bool', false, 'If true, display only the binary name of each plugin, rather than its full path')],
    run() { throw K.fail('unable to find any kubectl plugins in your PATH'); },
  });

  K.define('kustomize', {
    short: 'Build a kustomization target from a directory or URL',
    long: `Build a set of KRM resources using a 'kustomization.yaml' file. The DIR argument must be a path to a directory containing
'kustomization.yaml', or a git repository URL with a path suffix specifying same with respect to the repository root. If
DIR is omitted, '.' is assumed.`,
    example: '  # Build the current working directory\n  kubectl kustomize\n  \n  # Build some shared configuration directory\n  kubectl kustomize /home/config/production',
    use: 'kustomize DIR',
    flags: [],
    run(k) {
      const items = K.kustomizeItems(k, k.args[0] || '.');
      k.print(items.map((it) => K.toYAML(it.obj)).join('---\n'));
      return 0;
    },
  });

  K.define('certificate', {
    short: 'Modify certificate resources',
    long: 'Modify certificate resources.',
    flags: [],
  });
  [['approve', 'Approved', 'Approve a certificate signing request'], ['deny', 'Denied', 'Deny a certificate signing request']].forEach(([verb, type, short]) => {
    K.define('certificate ' + verb, {
      short, long: short + '.', use: `${verb} (-f FILENAME | NAME)`,
      flags: [F('force', 'bool', false, 'Update the CSR even if it is already approved.')].concat(FL.output()),
      run(k) {
        const def = k.kind('certificatesigningrequests');
        k.args.forEach((name) => {
          K.mutate(k, { def, ns: null, name }, (csr) => {
            csr.status = csr.status || {};
            csr.status.conditions = (csr.status.conditions || []).concat([{ type, status: 'True', reason: `KubectlApprove`, message: `This CSR was ${type.toLowerCase()} by kubectl certificate ${verb}.`, lastUpdateTime: K.rfc3339(k.now()) }]);
          });
          k.out(`certificatesigningrequest.certificates.k8s.io/${name} ${type.toLowerCase()}`);
        });
        return 0;
      },
    });
  });
})();
