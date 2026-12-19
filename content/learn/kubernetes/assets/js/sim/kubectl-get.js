/* kubectl-get.js (owner: kubectl). Table printers with the current kubectl columns, the pod STATUS
 * logic of printPod, output formats (-o yaml|json|name|jsonpath|custom-columns|go-template),
 * `kubectl get` (incl. -w and --raw) and `kubectl describe`. */
(function () {
  'use strict';

  const KS = globalThis.KubeSim;
  const K = KS.kubectl;
  const { F, FL } = K;

  /* ------------------------------------------------------------- quantities */

  const SUFFIX = { n: 1e-9, u: 1e-6, m: 1e-3, '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6 };
  function qty(s) {
    if (s == null || s === '') return 0;
    if (typeof s === 'number') return s;
    const m = /^([+-]?\d+(?:\.\d+)?)(?:[eE]([+-]?\d+))?(n|u|m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/.exec(String(s).trim());
    if (!m) return NaN;
    return parseFloat(m[1]) * (m[2] ? Math.pow(10, +m[2]) : 1) * SUFFIX[m[3] || ''];
  }
  const isBinary = (s) => /i$/.test(String(s || ''));
  function fmtCpu(cores) {
    const milli = Math.round(cores * 1000);
    return milli % 1000 === 0 ? String(milli / 1000) : milli + 'm';
  }
  function fmtBytes(bytes, binary) {
    bytes = Math.round(bytes);
    if (!bytes) return '0';
    const units = binary
      ? [['Ei', 1024 ** 6], ['Pi', 1024 ** 5], ['Ti', 1024 ** 4], ['Gi', 1024 ** 3], ['Mi', 1024 ** 2], ['Ki', 1024]]
      : [['E', 1e18], ['P', 1e15], ['T', 1e12], ['G', 1e9], ['M', 1e6], ['k', 1e3]];
    for (const [u, f] of units) if (bytes % f === 0) return bytes / f + u;
    return String(bytes);
  }
  function fmtQty(name, value, binaryHint) {
    if (name === 'cpu' || /\.cpu$/.test(name)) return fmtCpu(value);
    if (/memory|storage|hugepages/.test(name)) return fmtBytes(value, binaryHint !== false);
    return Number.isInteger(value) ? String(value) : String(value);
  }
  K.qty = qty; K.fmtCpu = fmtCpu; K.fmtBytes = fmtBytes;

  /* --------------------------------------------------------- small helpers */

  const meta = (o) => (o && o.metadata) || {};
  const cond = (status, type) => ((status && status.conditions) || []).find((c) => c.type === type);
  const condTrue = (status, type) => { const c = cond(status, type); return !!c && c.status === 'True'; };
  const orNone = (s) => (s === undefined || s === null || s === '' ? '<none>' : String(s));
  const fmtSelector = (s) => K.selectorString(s) || '<none>';
  const join = (arr, sep = ',') => (arr || []).join(sep);
  const naturalLess = (a, b) => {
    const re = /(\d+)|(\D+)/g;
    const ax = String(a).match(re) || [], bx = String(b).match(re) || [];
    for (let i = 0; i < Math.min(ax.length, bx.length); i += 1) {
      const x = ax[i], y = bx[i];
      if (x === y) continue;
      if (/^\d/.test(x) && /^\d/.test(y)) return +x - +y || (x < y ? -1 : 1);
      return x < y ? -1 : 1;
    }
    return ax.length - bx.length;
  };
  const accessModes = (modes) => {
    const m = modes || [];
    return [['ReadWriteOnce', 'RWO'], ['ReadOnlyMany', 'ROX'], ['ReadWriteMany', 'RWX'], ['ReadWriteOncePod', 'RWOP']].filter(([full]) => m.includes(full)).map(([, s]) => s).join(',');
  };
  const pvcClass = (pvc) => (pvc.spec && pvc.spec.storageClassName) || (meta(pvc).annotations || {})['volume.beta.kubernetes.io/storage-class'] || '';
  const isDefaultClass = (sc) => {
    const a = meta(sc).annotations || {};
    return a['storageclass.kubernetes.io/is-default-class'] === 'true' || a['storageclass.beta.kubernetes.io/is-default-class'] === 'true';
  };
  const intOrString = (v) => (v === undefined || v === null ? '' : String(v));
  const controllerOf = (o) => (meta(o).ownerReferences || []).find((r) => r.controller) || null;
  function containersCells(spec) {
    const cs = (spec && spec.containers) || [];
    return [cs.map((c) => c.name).join(','), cs.map((c) => c.image).join(',')];
  }
  function lbIngress(status, wide) {
    const ing = (status && status.loadBalancer && status.loadBalancer.ingress) || [];
    const r = ing.map((i) => i.ip || i.hostname).filter(Boolean).join(',');
    return !wide && r.length > 16 ? r.slice(0, 13) + '...' : r;
  }

  /* ---------------------------------------------------------- pod status */

  function later(a, b) { return b && (!a || K.toMs(b) > K.toMs(a)) ? b : a; }

  // Port of printPod (pkg/printers/internalversion/printers.go)
  function podStatus(pod) {
    const spec = pod.spec || {}, st = pod.status || {};
    const inits = spec.initContainers || [];
    const restartable = (name) => { const c = inits.find((x) => x.name === name); return !!c && c.restartPolicy === 'Always'; };
    let restarts = 0, restartableRestarts = 0, ready = 0;
    const total = (spec.containers || []).length + inits.filter((c) => c.restartPolicy === 'Always').length;
    let lastRestart = null, lastRestartable = null;
    let reason = st.phase || 'Pending';
    if (st.reason) reason = st.reason;
    if ((st.conditions || []).some((c) => c.type === 'PodScheduled' && c.reason === 'SchedulingGated')) reason = 'SchedulingGated';

    let initializing = false;
    const ics = st.initContainerStatuses || [];
    for (let i = 0; i < ics.length; i += 1) {
      const c = ics[i], s = c.state || {};
      restarts += c.restartCount || 0;
      const lt = c.lastState && c.lastState.terminated;
      if (lt) lastRestart = later(lastRestart, lt.finishedAt);
      if (restartable(c.name)) {
        restartableRestarts += c.restartCount || 0;
        if (lt) lastRestartable = later(lastRestartable, lt.finishedAt);
      }
      if (s.terminated && s.terminated.exitCode === 0) continue;
      if (restartable(c.name) && c.started) { if (c.ready) ready += 1; continue; }
      if (s.terminated) {
        reason = s.terminated.reason ? 'Init:' + s.terminated.reason
          : s.terminated.signal ? 'Init:Signal:' + s.terminated.signal : 'Init:ExitCode:' + s.terminated.exitCode;
      } else if (s.waiting && s.waiting.reason && s.waiting.reason !== 'PodInitializing') {
        reason = 'Init:' + s.waiting.reason;
      } else {
        reason = `Init:${i}/${inits.length}`;
      }
      initializing = true;
      break;
    }

    if (!initializing || condTrue(st, 'Initialized')) {
      restarts = restartableRestarts;
      lastRestart = lastRestartable;
      let hasRunning = false;
      const cs = st.containerStatuses || [];
      for (let i = cs.length - 1; i >= 0; i -= 1) {
        const c = cs[i], s = c.state || {};
        restarts += c.restartCount || 0;
        const lt = c.lastState && c.lastState.terminated;
        if (lt) lastRestart = later(lastRestart, lt.finishedAt);
        if (s.waiting && s.waiting.reason) reason = s.waiting.reason;
        else if (s.terminated && s.terminated.reason) reason = s.terminated.reason;
        else if (s.terminated) reason = s.terminated.signal ? 'Signal:' + s.terminated.signal : 'ExitCode:' + s.terminated.exitCode;
        else if (c.ready && s.running) { hasRunning = true; ready += 1; }
      }
      if (reason === 'Completed' && hasRunning) reason = condTrue(st, 'Ready') ? 'Running' : 'NotReady';
    }

    const m = meta(pod);
    if (m.deletionTimestamp && st.reason === 'NodeLost') reason = 'Unknown';
    else if (m.deletionTimestamp && st.phase !== 'Succeeded' && st.phase !== 'Failed') reason = 'Terminating';
    return { ready: `${ready}/${total}`, readyCount: ready, total, reason, restarts, lastRestart };
  }
  K.podStatus = podStatus;

  /* -------------------------------------------------------------- printers */

  function svcExternalIP(svc) {
    const s = svc.spec || {};
    const ext = s.externalIPs || [];
    switch (s.type || 'ClusterIP') {
      case 'ClusterIP': case 'NodePort': return ext.length ? ext.join(',') : '<none>';
      case 'LoadBalancer': {
        const lb = lbIngress(svc.status, false);
        const all = (lb ? lb.split(',') : []).concat(ext);
        return all.length ? all.join(',') : '<pending>';
      }
      case 'ExternalName': return s.externalName || '';
      default: return '<unknown>';
    }
  }
  function svcPorts(svc) {
    const ports = (svc.spec && svc.spec.ports) || [];
    if (!ports.length) return '<none>';
    return ports.map((p) => (p.nodePort ? `${p.port}:${p.nodePort}/${p.protocol || 'TCP'}` : `${p.port}/${p.protocol || 'TCP'}`)).join(',');
  }
  function endpointsCell(ep) {
    const subsets = ep.subsets || [];
    if (!subsets.length) return '<none>';
    const list = [];
    let count = 0, more = false;
    subsets.forEach((ss) => {
      const addrs = ss.addresses || [];
      if (!(ss.ports || []).length) {
        count += addrs.length;
        addrs.forEach((a) => { if (list.length === 3) more = true; else list.push(a.ip); });
        return;
      }
      ss.ports.forEach((p) => {
        count += addrs.length;
        addrs.forEach((a) => { if (list.length === 3) more = true; else list.push(`${a.ip}:${p.port}`); });
      });
    });
    const ret = list.join(',');
    return more ? `${ret} + ${count - 3} more...` : ret;
  }
  function hpaTargets(hpa) {
    const specs = (hpa.spec && hpa.spec.metrics) || [];
    const statuses = (hpa.status && hpa.status.currentMetrics) || [];
    if (!specs.length) return '<none>';
    const list = specs.map((sp, i) => {
      const cur = statuses[i] || {};
      if (sp.type === 'Resource' && sp.resource) {
        const t = sp.resource.target || {};
        if (t.averageValue != null) {
          const c = cur.resource && cur.resource.current && cur.resource.current.averageValue;
          return `${sp.resource.name}: ${c != null ? c : '<unknown>'}/${t.averageValue}`;
        }
        const u = cur.resource && cur.resource.current && cur.resource.current.averageUtilization;
        return `${sp.resource.name}: ${u != null ? u + '%' : '<unknown>'}/${t.averageUtilization != null ? t.averageUtilization + '%' : '<auto>'}`;
      }
      if (sp.type === 'Pods' && sp.pods) {
        const c = cur.pods && cur.pods.current && cur.pods.current.averageValue;
        return `${sp.pods.metric.name}: ${c != null ? c : '<unknown>'}/${sp.pods.target.averageValue}`;
      }
      return `<unknown>/<unknown>`;
    });
    return list.length > 2 ? `${list.slice(0, 2).join(', ')} + ${list.length - 2} more...` : list.join(', ');
  }
  function jobCompletions(job) {
    const s = job.spec || {}, succeeded = (job.status && job.status.succeeded) || 0;
    if (s.completions != null) return `${succeeded}/${s.completions}`;
    return (s.parallelism || 0) > 1 ? `${succeeded}/1 of ${s.parallelism}` : `${succeeded}/1`;
  }
  function jobStatus(job) {
    const st = job.status || {};
    if (condTrue(st, 'Complete')) return 'Complete';
    if (condTrue(st, 'Failed')) return 'Failed';
    if (meta(job).deletionTimestamp) return 'Terminating';
    if (condTrue(st, 'Suspended')) return 'Suspended';
    if (condTrue(st, 'FailureTarget')) return 'FailureTarget';
    if (condTrue(st, 'SuccessCriteriaMet')) return 'SuccessCriteriaMet';
    return 'Running';
  }
  function jobDuration(job, e) {
    const st = job.status || {};
    if (!st.startTime) return '';
    const end = st.completionTime ? K.toMs(st.completionTime) : e.now;
    return K.duration(end - K.toMs(st.startTime));
  }
  function quotaColumns(q) {
    const hard = (q.spec && q.spec.hard) || {}, used = (q.status && q.status.used) || {};
    const req = [], lim = [];
    Object.keys(hard).sort().forEach((r) => {
      const cell = `${r}: ${used[r] != null ? used[r] : '0'}/${hard[r]}`;
      (r.split('.')[0] === 'limits' && r.includes('.') ? lim : req).push(cell);
    });
    return [req.join(', '), lim.join(', ')];
  }
  function nodeRoles(node) {
    const roles = [];
    Object.keys(meta(node).labels || {}).forEach((k) => {
      if (k.startsWith('node-role.kubernetes.io/')) roles.push(k.slice('node-role.kubernetes.io/'.length));
      else if (k === 'kubernetes.io/role') roles.push(meta(node).labels[k]);
    });
    return Array.from(new Set(roles.filter(Boolean))).sort();
  }
  function nodeStatus(node) {
    const ready = cond(node.status, 'Ready');
    const out = [ready ? (ready.status === 'True' ? 'Ready' : 'NotReady') : 'Unknown'];
    if (node.spec && node.spec.unschedulable) out.push('SchedulingDisabled');
    return out.join(',');
  }
  const nodeAddress = (node, type) => (((node.status && node.status.addresses) || []).find((a) => a.type === type) || {}).address || '<none>';
  function subjectsCells(subjects) {
    const users = [], groups = [], sas = [];
    (subjects || []).forEach((s) => {
      if (s.kind === 'User') users.push(s.name);
      else if (s.kind === 'Group') groups.push(s.name);
      else if (s.kind === 'ServiceAccount') sas.push(`${s.namespace || ''}/${s.name}`);
    });
    return [users.join(', '), groups.join(', '), sas.join(', ')];
  }
  function eventTimes(ev, e) {
    const first = ev.firstTimestamp ? e.age(ev.firstTimestamp) : e.age(ev.eventTime);
    let last = ev.lastTimestamp ? e.age(ev.lastTimestamp) : first;
    let count = ev.count || 0;
    if (ev.series) { last = e.age(ev.series.lastObservedTime); count = ev.series.count; } else if (!count) count = 1;
    return { first, last, count };
  }
  const eventTarget = (ev) => {
    const io = ev.involvedObject || ev.regarding || {};
    return io.name ? `${String(io.kind || '').toLowerCase()}/${io.name}` : String(io.kind || '').toLowerCase();
  };
  const createdAt = (o) => { const ms = K.toMs(meta(o).creationTimestamp); return ms == null ? '<unknown>' : K.rfc3339(ms); };
  const ageOf = (o, e) => e.age(meta(o).creationTimestamp);

  const PRINTERS = {
    Pod: {
      cols: ['NAME', 'READY', 'STATUS', 'RESTARTS', 'AGE'],
      wide: ['IP', 'NODE', 'NOMINATED NODE', 'READINESS GATES'],
      row(o, e) {
        const s = podStatus(o);
        const restarts = s.restarts && s.lastRestart ? `${s.restarts} (${e.age(s.lastRestart)} ago)` : String(s.restarts);
        return [meta(o).name, s.ready, s.reason, restarts, ageOf(o, e)];
      },
      wideRow(o) {
        const st = o.status || {}, spec = o.spec || {};
        const ip = (st.podIPs && st.podIPs[0] && st.podIPs[0].ip) || st.podIP || '<none>';
        let gates = '<none>';
        if ((spec.readinessGates || []).length) {
          const n = spec.readinessGates.filter((g) => condTrue(st, g.conditionType)).length;
          gates = `${n}/${spec.readinessGates.length}`;
        }
        return [ip, spec.nodeName || '<none>', st.nominatedNodeName || '<none>', gates];
      },
    },
    Service: {
      cols: ['NAME', 'TYPE', 'CLUSTER-IP', 'EXTERNAL-IP', 'PORT(S)', 'AGE'], wide: ['SELECTOR'],
      row: (o, e) => [meta(o).name, (o.spec && o.spec.type) || 'ClusterIP', (o.spec && o.spec.clusterIP) || '<none>', svcExternalIP(o), svcPorts(o), ageOf(o, e)],
      wideRow: (o) => [K.formatLabels(o.spec && o.spec.selector)],
    },
    Deployment: {
      cols: ['NAME', 'READY', 'UP-TO-DATE', 'AVAILABLE', 'AGE'], wide: ['CONTAINERS', 'IMAGES', 'SELECTOR'],
      row(o, e) {
        const st = o.status || {}, want = o.spec && o.spec.replicas != null ? o.spec.replicas : 1;
        return [meta(o).name, `${st.readyReplicas || 0}/${want}`, String(st.updatedReplicas || 0), String(st.availableReplicas || 0), ageOf(o, e)];
      },
      wideRow: (o) => containersCells(o.spec.template.spec).concat([K.selectorString(o.spec.selector)]),
    },
    ReplicaSet: {
      cols: ['NAME', 'DESIRED', 'CURRENT', 'READY', 'AGE'], wide: ['CONTAINERS', 'IMAGES', 'SELECTOR'],
      row: (o, e) => [meta(o).name, String(o.spec.replicas != null ? o.spec.replicas : 1), String((o.status || {}).replicas || 0), String((o.status || {}).readyReplicas || 0), ageOf(o, e)],
      wideRow: (o) => containersCells(o.spec.template.spec).concat([K.selectorString(o.spec.selector)]),
    },
    ReplicationController: {
      cols: ['NAME', 'DESIRED', 'CURRENT', 'READY', 'AGE'], wide: ['CONTAINERS', 'IMAGES', 'SELECTOR'],
      row: (o, e) => [meta(o).name, String(o.spec.replicas != null ? o.spec.replicas : 1), String((o.status || {}).replicas || 0), String((o.status || {}).readyReplicas || 0), ageOf(o, e)],
      wideRow: (o) => containersCells(o.spec.template.spec).concat([K.formatLabels(o.spec.selector)]),
    },
    StatefulSet: {
      cols: ['NAME', 'READY', 'AGE'], wide: ['CONTAINERS', 'IMAGES'],
      row: (o, e) => [meta(o).name, `${(o.status || {}).readyReplicas || 0}/${o.spec.replicas != null ? o.spec.replicas : 1}`, ageOf(o, e)],
      wideRow: (o) => containersCells(o.spec.template.spec),
    },
    DaemonSet: {
      cols: ['NAME', 'DESIRED', 'CURRENT', 'READY', 'UP-TO-DATE', 'AVAILABLE', 'NODE SELECTOR', 'AGE'], wide: ['CONTAINERS', 'IMAGES', 'SELECTOR'],
      row(o, e) {
        const st = o.status || {};
        return [meta(o).name, String(st.desiredNumberScheduled || 0), String(st.currentNumberScheduled || 0), String(st.numberReady || 0),
          String(st.updatedNumberScheduled || 0), String(st.numberAvailable || 0), K.formatLabels(o.spec.template.spec.nodeSelector), ageOf(o, e)];
      },
      wideRow: (o) => containersCells(o.spec.template.spec).concat([K.selectorString(o.spec.selector)]),
    },
    Job: {
      cols: ['NAME', 'STATUS', 'COMPLETIONS', 'DURATION', 'AGE'], wide: ['CONTAINERS', 'IMAGES', 'SELECTOR'],
      row: (o, e) => [meta(o).name, jobStatus(o), jobCompletions(o), jobDuration(o, e), ageOf(o, e)],
      wideRow: (o) => containersCells(o.spec.template.spec).concat([K.selectorString(o.spec.selector)]),
    },
    CronJob: {
      cols: ['NAME', 'SCHEDULE', 'TIMEZONE', 'SUSPEND', 'ACTIVE', 'LAST SCHEDULE', 'AGE'], wide: ['CONTAINERS', 'IMAGES', 'SELECTOR'],
      row(o, e) {
        const st = o.status || {}, s = o.spec || {};
        return [meta(o).name, s.schedule, s.timeZone || '<none>', s.suspend == null ? '<unset>' : s.suspend ? 'True' : 'False',
          String((st.active || []).length), st.lastScheduleTime ? e.age(st.lastScheduleTime) : '<none>', ageOf(o, e)];
      },
      wideRow(o) {
        const jt = (o.spec.jobTemplate && o.spec.jobTemplate.spec) || {};
        return containersCells(jt.template && jt.template.spec).concat([jt.selector ? K.selectorString(jt.selector) : '<none>']);
      },
    },
    HorizontalPodAutoscaler: {
      cols: ['NAME', 'REFERENCE', 'TARGETS', 'MINPODS', 'MAXPODS', 'REPLICAS', 'AGE'],
      row(o, e) {
        const s = o.spec || {}, ref = s.scaleTargetRef || {};
        return [meta(o).name, `${ref.kind}/${ref.name}`, hpaTargets(o), s.minReplicas != null ? String(s.minReplicas) : '<unset>',
          String(s.maxReplicas), String((o.status || {}).currentReplicas || 0), ageOf(o, e)];
      },
    },
    Namespace: { cols: ['NAME', 'STATUS', 'AGE'], row: (o, e) => [meta(o).name, (o.status && o.status.phase) || 'Active', ageOf(o, e)] },
    Node: {
      cols: ['NAME', 'STATUS', 'ROLES', 'AGE', 'VERSION'], wide: ['INTERNAL-IP', 'EXTERNAL-IP', 'OS-IMAGE', 'KERNEL-VERSION', 'CONTAINER-RUNTIME'],
      row: (o, e) => [meta(o).name, nodeStatus(o), nodeRoles(o).join(',') || '<none>', ageOf(o, e), ((o.status || {}).nodeInfo || {}).kubeletVersion || ''],
      wideRow(o) {
        const ni = (o.status || {}).nodeInfo || {};
        return [nodeAddress(o, 'InternalIP'), nodeAddress(o, 'ExternalIP'), ni.osImage || '<unknown>', ni.kernelVersion || '<unknown>', ni.containerRuntimeVersion || '<unknown>'];
      },
    },
    ConfigMap: { cols: ['NAME', 'DATA', 'AGE'], row: (o, e) => [meta(o).name, String(Object.keys(o.data || {}).length + Object.keys(o.binaryData || {}).length), ageOf(o, e)] },
    Secret: { cols: ['NAME', 'TYPE', 'DATA', 'AGE'], row: (o, e) => [meta(o).name, o.type || 'Opaque', String(Object.keys(o.data || {}).length), ageOf(o, e)] },
    ServiceAccount: { cols: ['NAME', 'SECRETS', 'AGE'], row: (o, e) => [meta(o).name, String((o.secrets || []).length), ageOf(o, e)] },
    Endpoints: { cols: ['NAME', 'ENDPOINTS', 'AGE'], row: (o, e) => [meta(o).name, endpointsCell(o), ageOf(o, e)] },
    EndpointSlice: {
      cols: ['NAME', 'ADDRESSTYPE', 'PORTS', 'ENDPOINTS', 'AGE'],
      row(o, e) {
        const ports = (o.ports || []).map((p) => p.port).filter((p) => p != null);
        const addrs = [];
        (o.endpoints || []).forEach((ep) => (ep.addresses || []).slice(0, 1).forEach((a) => addrs.push(a)));
        const epCell = !addrs.length ? '<unset>' : addrs.length > 3 ? `${addrs.slice(0, 3).join(',')} + ${addrs.length - 3} more...` : addrs.join(',');
        return [meta(o).name, o.addressType || 'IPv4', ports.length ? ports.join(',') : '<unset>', epCell, ageOf(o, e)];
      },
    },
    Event: {
      cols: ['LAST SEEN', 'TYPE', 'REASON', 'OBJECT', 'MESSAGE'],
      wideCols: ['LAST SEEN', 'TYPE', 'REASON', 'OBJECT', 'SUBOBJECT', 'SOURCE', 'MESSAGE', 'FIRST SEEN', 'COUNT', 'NAME'],
      row(o, e) { const t = eventTimes(o, e); return [t.last, o.type || '', o.reason || '', eventTarget(o), String(o.message || '').trim()]; },
      wideFull(o, e) {
        const t = eventTimes(o, e), src = o.source || {};
        const source = [src.component || o.reportingComponent || o.reportingController || '', src.host].filter(Boolean).join(', ');
        return [t.last, o.type || '', o.reason || '', eventTarget(o), ((o.involvedObject || {}).fieldPath) || '', source, String(o.message || '').trim(), t.first, String(t.count), meta(o).name];
      },
    },
    PersistentVolume: {
      cols: ['NAME', 'CAPACITY', 'ACCESS MODES', 'RECLAIM POLICY', 'STATUS', 'CLAIM', 'STORAGECLASS', 'VOLUMEATTRIBUTESCLASS', 'REASON', 'AGE'], wide: ['VOLUMEMODE'],
      row(o, e) {
        const s = o.spec || {}, cr = s.claimRef;
        return [meta(o).name, ((s.capacity || {}).storage) || '', accessModes(s.accessModes), s.persistentVolumeReclaimPolicy || '',
          meta(o).deletionTimestamp ? 'Terminating' : ((o.status || {}).phase || ''), cr ? `${cr.namespace}/${cr.name}` : '',
          s.storageClassName || '', s.volumeAttributesClassName || '<unset>', (o.status || {}).reason || '', ageOf(o, e)];
      },
      wideRow: (o) => [(o.spec && o.spec.volumeMode) || '<unset>'],
    },
    PersistentVolumeClaim: {
      cols: ['NAME', 'STATUS', 'VOLUME', 'CAPACITY', 'ACCESS MODES', 'STORAGECLASS', 'VOLUMEATTRIBUTESCLASS', 'AGE'], wide: ['VOLUMEMODE'],
      row(o, e) {
        const s = o.spec || {}, st = o.status || {};
        const bound = !!s.volumeName;
        return [meta(o).name, meta(o).deletionTimestamp ? 'Terminating' : (st.phase || 'Pending'), s.volumeName || '',
          bound ? ((st.capacity || {}).storage || '') : '', bound ? accessModes(st.accessModes) : '', pvcClass(o), s.volumeAttributesClassName || '<unset>', ageOf(o, e)];
      },
      wideRow: (o) => [(o.spec && o.spec.volumeMode) || '<unset>'],
    },
    StorageClass: {
      cols: ['NAME', 'PROVISIONER', 'RECLAIMPOLICY', 'VOLUMEBINDINGMODE', 'ALLOWVOLUMEEXPANSION', 'AGE'],
      row: (o, e) => [meta(o).name + (isDefaultClass(o) ? ' (default)' : ''), o.provisioner || '', o.reclaimPolicy || 'Delete',
        o.volumeBindingMode || 'Immediate', String(!!o.allowVolumeExpansion), ageOf(o, e)],
    },
    Ingress: {
      cols: ['NAME', 'CLASS', 'HOSTS', 'ADDRESS', 'PORTS', 'AGE'],
      row(o, e) {
        const s = o.spec || {};
        const hosts = (s.rules || []).map((r) => r.host).filter(Boolean);
        const hostCell = !hosts.length ? '*' : hosts.length > 3 ? `${hosts.slice(0, 3).join(',')} + ${(s.rules || []).length - 3} more...` : hosts.join(',');
        return [meta(o).name, s.ingressClassName || '<none>', hostCell, lbIngress(o.status, false), (s.tls || []).length ? '80, 443' : '80', ageOf(o, e)];
      },
    },
    IngressClass: {
      cols: ['NAME', 'CONTROLLER', 'PARAMETERS', 'AGE'],
      row(o, e) {
        const p = o.spec && o.spec.parameters;
        return [meta(o).name, (o.spec && o.spec.controller) || '', p ? `${p.kind}/${p.name}` : '<none>', ageOf(o, e)];
      },
    },
    NetworkPolicy: { cols: ['NAME', 'POD-SELECTOR', 'AGE'], row: (o, e) => [meta(o).name, fmtSelector(o.spec && o.spec.podSelector), ageOf(o, e)] },
    Role: { cols: ['NAME', 'CREATED AT'], row: (o) => [meta(o).name, createdAt(o)] },
    ClusterRole: { cols: ['NAME', 'CREATED AT'], row: (o) => [meta(o).name, createdAt(o)] },
    RoleBinding: {
      cols: ['NAME', 'ROLE', 'AGE'], wide: ['USERS', 'GROUPS', 'SERVICEACCOUNTS'],
      row: (o, e) => [meta(o).name, `${o.roleRef.kind}/${o.roleRef.name}`, ageOf(o, e)],
      wideRow: (o) => subjectsCells(o.subjects),
    },
    ClusterRoleBinding: {
      cols: ['NAME', 'ROLE', 'AGE'], wide: ['USERS', 'GROUPS', 'SERVICEACCOUNTS'],
      row: (o, e) => [meta(o).name, `${o.roleRef.kind}/${o.roleRef.name}`, ageOf(o, e)],
      wideRow: (o) => subjectsCells(o.subjects),
    },
    ResourceQuota: { cols: ['NAME', 'AGE', 'REQUEST', 'LIMIT'], row: (o, e) => [meta(o).name, ageOf(o, e)].concat(quotaColumns(o)) },
    LimitRange: { cols: ['NAME', 'CREATED AT'], row: (o) => [meta(o).name, createdAt(o)] },
    PodDisruptionBudget: {
      cols: ['NAME', 'MIN AVAILABLE', 'MAX UNAVAILABLE', 'ALLOWED DISRUPTIONS', 'AGE'],
      row(o, e) {
        const s = o.spec || {};
        return [meta(o).name, s.minAvailable != null ? intOrString(s.minAvailable) : 'N/A', s.maxUnavailable != null ? intOrString(s.maxUnavailable) : 'N/A',
          String((o.status || {}).disruptionsAllowed || 0), ageOf(o, e)];
      },
    },
    ControllerRevision: {
      cols: ['NAME', 'CONTROLLER', 'REVISION', 'AGE'],
      row(o, e) {
        const ref = controllerOf(o);
        const group = ref && ref.apiVersion && ref.apiVersion.includes('/') ? '.' + ref.apiVersion.split('/')[0] : '';
        return [meta(o).name, ref ? `${ref.kind.toLowerCase()}${group}/${ref.name}` : '<none>', String(o.revision || 0), ageOf(o, e)];
      },
    },
    CustomResourceDefinition: { cols: ['NAME', 'CREATED AT'], row: (o) => [meta(o).name, createdAt(o)] },
    ValidatingWebhookConfiguration: { cols: ['NAME', 'WEBHOOKS', 'AGE'], row: (o, e) => [meta(o).name, String((o.webhooks || []).length), ageOf(o, e)] },
    MutatingWebhookConfiguration: { cols: ['NAME', 'WEBHOOKS', 'AGE'], row: (o, e) => [meta(o).name, String((o.webhooks || []).length), ageOf(o, e)] },
    PriorityClass: {
      cols: ['NAME', 'VALUE', 'GLOBAL-DEFAULT', 'AGE', 'PREEMPTIONPOLICY'],
      row: (o, e) => [meta(o).name, String(o.value || 0), String(!!o.globalDefault), ageOf(o, e), o.preemptionPolicy || 'PreemptLowerPriority'],
    },
    Lease: { cols: ['NAME', 'HOLDER', 'AGE'], row: (o, e) => [meta(o).name, (o.spec && o.spec.holderIdentity) || '', ageOf(o, e)] },
  };
  K.PRINTERS = PRINTERS;

  /* ------------------------------------------------- minimal JSONPath values */

  // Supports .a.b, ..a, [n], [-n], [*], ['k'], [a:b], [?(@.k=="v")]; returns an array of values.
  function jsonPathValues(obj, expr) {
    let e = String(expr).trim();
    if (e.startsWith('{') && e.endsWith('}')) e = e.slice(1, -1).trim();
    if (e.startsWith('$')) e = e.slice(1);
    if (e && !e.startsWith('.') && !e.startsWith('[')) e = '.' + e;
    let vals = [obj];
    let i = 0;
    const descend = (v, out) => {
      out.push(v);
      if (v && typeof v === 'object') Object.keys(v).forEach((k) => descend(v[k], out));
    };
    while (i < e.length) {
      if (e.startsWith('..', i)) {
        const all = [];
        vals.forEach((v) => descend(v, all));
        vals = all;
        i += 1;
        continue;
      }
      if (e[i] === '.') {
        const m = /^\.([\w\-/]+|\*)?/.exec(e.slice(i));
        const name = m[1];
        i += m[0].length;
        if (!name) continue;
        vals = vals.flatMap((v) => {
          if (v == null || typeof v !== 'object') return [];
          if (name === '*') return Array.isArray(v) ? v : Object.keys(v).sort().map((k) => v[k]);
          return v[name] === undefined ? [] : [v[name]];
        });
        continue;
      }
      if (e[i] === '[') {
        let depth = 0, j = i;
        for (; j < e.length; j += 1) { if (e[j] === '[') depth += 1; else if (e[j] === ']' && (depth -= 1) === 0) break; }
        const inner = e.slice(i + 1, j).trim();
        i = j + 1;
        vals = vals.flatMap((v) => bracket(v, inner));
        continue;
      }
      throw new Error(`unrecognized character in action: ${e[i]}`);
    }
    return vals;
  }
  function bracket(v, inner) {
    if (v == null || typeof v !== 'object') return [];
    if (inner === '*') return Array.isArray(v) ? v : Object.keys(v).sort().map((k) => v[k]);
    const q = /^['"](.*)['"]$/.exec(inner);
    if (q) return v[q[1]] === undefined ? [] : [v[q[1]]];
    if (/^-?\d+$/.test(inner)) {
      if (!Array.isArray(v)) return [];
      const n = +inner, idx = n < 0 ? v.length + n : n;
      return idx >= 0 && idx < v.length ? [v[idx]] : [];
    }
    const sl = /^(-?\d*):(-?\d*)$/.exec(inner);
    if (sl && Array.isArray(v)) return v.slice(sl[1] === '' ? 0 : +sl[1], sl[2] === '' ? undefined : +sl[2]);
    const f = /^\?\(@\.([\w.\-/]+)\s*(==|!=|<=|>=|<|>)?\s*(.*?)\)$/.exec(inner);
    if (f && Array.isArray(v)) {
      const lit = f[3] === '' ? undefined : /^['"](.*)['"]$/.test(f[3]) ? f[3].slice(1, -1) : isNaN(+f[3]) ? f[3] : +f[3];
      return v.filter((item) => {
        const x = K.get(item, f[1]);
        if (!f[2]) return x !== undefined && x !== null && x !== false;
        switch (f[2]) {
          case '==': return x == lit; // eslint-disable-line eqeqeq
          case '!=': return x != lit; // eslint-disable-line eqeqeq
          case '<': return x < lit;
          case '>': return x > lit;
          case '<=': return x <= lit;
          default: return x >= lit;
        }
      });
    }
    return v[inner] === undefined ? [] : [v[inner]];
  }
  // Go's %v formatting of decoded JSON values
  function goValue(v) {
    if (v === null || v === undefined) return '<nil>';
    if (Array.isArray(v)) return '[' + v.map(goValue).join(' ') + ']';
    if (typeof v === 'object') return 'map[' + Object.keys(v).sort().map((k) => `${k}:${goValue(v[k])}`).join(' ') + ']';
    return String(v);
  }
  K.jsonPathValues = jsonPathValues;
  K.goValue = goValue;

  function jsonPath(obj, template) {
    if (KS.util && typeof KS.util.jsonPath === 'function') return KS.util.jsonPath(obj, template);
    return String(template).replace(/\{([^{}]*)\}/g, (_, inner) => {
      if (/^"(.*)"$/.test(inner.trim())) return JSON.parse(inner.trim());
      return jsonPathValues(obj, inner).map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ');
    });
  }

  /* ------------------------------------------------------- go-template */

  // A small text/template subset: fields, range/if/with/else/end, pipelines and the usual helpers.
  function goTemplate(tpl, data) {
    const tokens = [];
    const re = /\{\{-?\s*([\s\S]*?)\s*-?\}\}/g;
    let last = 0, m;
    while ((m = re.exec(tpl))) {
      let text = tpl.slice(last, m.index);
      if (m[0].startsWith('{{-')) text = text.replace(/\s+$/, '');
      if (text) tokens.push({ text });
      tokens.push({ action: m[1] });
      last = re.lastIndex;
      if (m[0].endsWith('-}}')) { const rest = /^\s*/.exec(tpl.slice(last)); last += rest[0].length; }
    }
    if (last < tpl.length) tokens.push({ text: tpl.slice(last) });
    let pos = 0;
    function parseList(stop) {
      const nodes = [];
      while (pos < tokens.length) {
        const t = tokens[pos];
        if (t.text != null) { nodes.push(t); pos += 1; continue; }
        const word = t.action.split(/\s+/)[0];
        if (stop.includes(word)) return nodes;
        pos += 1;
        if (word === 'range' || word === 'if' || word === 'with') {
          const node = { block: word, expr: t.action.slice(word.length).trim(), body: parseList(['else', 'end']), alt: [] };
          if (tokens[pos] && tokens[pos].action === 'else') { pos += 1; node.alt = parseList(['end']); }
          pos += 1;
          nodes.push(node);
        } else if (word.startsWith('/*')) {
          continue;
        } else nodes.push({ expr: t.action });
      }
      return nodes;
    }
    const tree = parseList([]);
    const truthy = (v) => !(v === undefined || v === null || v === false || v === 0 || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length));
    function field(dot, path) {
      return path.split('.').filter(Boolean).reduce((o, k) => {
        if (o == null) throw new Error(`map has no entry for key "${k}"`);
        return o[k];
      }, dot);
    }
    function arg(tok, dot, vars) {
      if (/^".*"$/.test(tok)) return JSON.parse(tok);
      if (/^`.*`$/.test(tok)) return tok.slice(1, -1);
      if (/^-?\d+(\.\d+)?$/.test(tok)) return +tok;
      if (tok === 'true' || tok === 'false') return tok === 'true';
      if (tok === '.') return dot;
      if (tok.startsWith('$')) { const [v, ...rest] = tok.split('.'); return rest.length ? field(vars[v], rest.join('.')) : vars[v]; }
      if (tok.startsWith('.')) return field(dot, tok);
      return tok;
    }
    const FUNCS = {
      index: (o, ...keys) => keys.reduce((x, k) => (x == null ? undefined : x[k]), o),
      base64decode: (s) => K.b64decode(String(s)),
      base64encode: (s) => K.b64encode(String(s)),
      len: (x) => (x == null ? 0 : Array.isArray(x) || typeof x === 'string' ? x.length : Object.keys(x).length),
      printf: (fmt, ...a) => { let i = 0; return String(fmt).replace(/%[sdvq%]/g, (s) => (s === '%%' ? '%' : s === '%q' ? JSON.stringify(String(a[i++])) : goValue(a[i++]))); },
      print: (...a) => a.map(goValue).join(''),
      println: (...a) => a.map(goValue).join(' ') + '\n',
      eq: (a, ...b) => b.some((x) => x === a),
      ne: (a, b) => a !== b,
      not: (a) => !truthy(a),
      and: (...a) => a.every(truthy),
      or: (...a) => a.find(truthy),
      upper: (s) => String(s).toUpperCase(),
      lower: (s) => String(s).toLowerCase(),
    };
    function splitWords(s) { return s.match(/"(?:[^"\\]|\\.)*"|`[^`]*`|\([^)]*\)|\S+/g) || []; }
    function evalPipe(expr, dot, vars) {
      let value;
      expr.split(/\s*\|\s*/).forEach((cmd, i) => {
        const w = splitWords(cmd);
        if (!w.length) return;
        const args = w.slice(1).map((t) => (t.startsWith('(') ? evalPipe(t.slice(1, -1), dot, vars) : arg(t, dot, vars)));
        if (i > 0) args.push(value);
        if (FUNCS[w[0]]) value = FUNCS[w[0]](...args);
        else if (w.length === 1 && i === 0) value = arg(w[0], dot, vars);
        else throw new Error(`function "${w[0]}" not defined`);
      });
      return value;
    }
    function run(nodes, dot, vars) {
      let out = '';
      nodes.forEach((n) => {
        if (n.text != null) { out += n.text; return; }
        if (n.block === 'range') {
          const mm = /^(\$\w+)(?:\s*,\s*(\$\w+))?\s*:=\s*(.*)$/.exec(n.expr);
          const v = evalPipe(mm ? mm[3] : n.expr, dot, vars);
          const items = Array.isArray(v) ? v.map((x, i) => [i, x]) : v && typeof v === 'object' ? Object.keys(v).sort().map((k) => [k, v[k]]) : [];
          if (!items.length) { out += run(n.alt, dot, vars); return; }
          items.forEach(([key, item]) => {
            const nv = Object.assign({}, vars);
            if (mm) { if (mm[2]) { nv[mm[1]] = key; nv[mm[2]] = item; } else nv[mm[1]] = item; }
            out += run(n.body, item, nv);
          });
          return;
        }
        if (n.block === 'if') { out += truthy(evalPipe(n.expr, dot, vars)) ? run(n.body, dot, vars) : run(n.alt, dot, vars); return; }
        if (n.block === 'with') { const v = evalPipe(n.expr, dot, vars); out += truthy(v) ? run(n.body, v, vars) : run(n.alt, dot, vars); return; }
        const asg = /^(\$\w+)\s*:=\s*(.*)$/.exec(n.expr);
        if (asg) { vars[asg[1]] = evalPipe(asg[2], dot, vars); return; }
        const v = evalPipe(n.expr, dot, vars);
        out += v === undefined ? '<no value>' : goValue(v);
      });
      return out;
    }
    return run(tree, data, { $: data });
  }
  K.goTemplate = goTemplate;

  /* ---------------------------------------------------------- output formats */

  const FORMATS = ['custom-columns', 'custom-columns-file', 'go-template', 'go-template-file', 'json', 'jsonpath', 'jsonpath-as-json', 'jsonpath-file', 'kyaml', 'name', 'template', 'templatefile', 'wide', 'yaml'];
  function parseOutput(k) {
    const o = k.flags.output || '';
    if (!o) return { kind: 'table' };
    if (o === 'wide') return { kind: 'table', wide: true };
    const eq = o.indexOf('=');
    const name = eq >= 0 ? o.slice(0, eq) : o, arg = eq >= 0 ? o.slice(eq + 1) : (k.flags.template || '');
    if (!FORMATS.includes(name)) {
      throw K.fail(`unable to match a printer suitable for the output format "${o}", allowed formats are: ${FORMATS.join(',')}`);
    }
    const fileArg = () => {
      const text = k.readFile(arg);
      if (text == null) throw K.fail(`error reading template ${arg}, open ${arg}: no such file or directory`);
      return text.replace(/\n$/, '');
    };
    switch (name) {
      case 'yaml': case 'kyaml': case 'json': case 'name': return { kind: name };
      case 'jsonpath': case 'jsonpath-as-json':
        if (!arg) throw K.fail('template format specified but no template given');
        return { kind: 'jsonpath', template: arg, asJson: name === 'jsonpath-as-json' };
      case 'jsonpath-file': return { kind: 'jsonpath', template: fileArg() };
      case 'go-template': case 'template':
        if (!arg) throw K.fail('template format specified but no template given');
        return { kind: 'gotemplate', template: arg };
      case 'go-template-file': case 'templatefile': return { kind: 'gotemplate', template: fileArg() };
      case 'custom-columns':
        if (!arg) throw K.fail('custom-columns format specified but no custom columns given');
        return { kind: 'columns', spec: arg };
      case 'custom-columns-file': return { kind: 'columns', spec: fileArg().split('\n').filter(Boolean) };
      default: return { kind: 'table' };
    }
  }
  K.parseOutput = parseOutput;

  function stripManaged(k, obj) {
    if (k.flags['show-managed-fields'] || !obj || !obj.metadata || !obj.metadata.managedFields) return obj;
    const c = K.clone(obj);
    delete c.metadata.managedFields;
    return c;
  }
  const asList = (items) => ({ apiVersion: 'v1', items, kind: 'List', metadata: { resourceVersion: '' } });
  function nameRef(obj) {
    const av = String(obj.apiVersion || '');
    const group = av.includes('/') ? av.split('/')[0] : '';
    return String(obj.kind || '').toLowerCase() + (group ? '.' + group : '') + '/' + meta(obj).name;
  }
  K.nameRef = nameRef;

  function parseColumns(spec) {
    const parts = Array.isArray(spec) ? spec.join(',').split(/,(?![^[\]{}()]*[\]})])/) : spec.split(/,(?![^[\]{}()]*[\]})])/);
    if (Array.isArray(spec) && spec.length === 2 && !spec[0].includes(':')) {
      const heads = spec[0].trim().split(/\s+/), paths = spec[1].trim().split(/\s+/);
      return heads.map((h, i) => ({ header: h, path: paths[i] || '' }));
    }
    return parts.map((p) => {
      const i = p.indexOf(':');
      if (i < 0) throw K.fail(`unexpected custom-columns spec: ${p}, expected <header>:<json-path-expr>`);
      return { header: p.slice(0, i), path: p.slice(i + 1) };
    });
  }
  function columnsTable(cols, objs, noHeaders) {
    const rows = noHeaders ? [] : [cols.map((c) => c.header)];
    objs.forEach((o) => rows.push(cols.map((c) => {
      let vals;
      try { vals = jsonPathValues(o, c.path); } catch (e) { vals = []; }
      return vals.length ? vals.map(goValue).join(',') : '<none>';
    })));
    return K.table(rows);
  }

  // Prints objects in a non-table format. opts.single: print the object itself, not a List.
  K.printObjects = function printObjects(k, objs, opts = {}) {
    const out = opts.format || parseOutput(k);
    const items = objs.map((o) => stripManaged(k, o));
    const subject = opts.single && items.length === 1 ? items[0] : asList(items);
    switch (out.kind) {
      case 'yaml': k.print(K.toYAML(subject)); return 0;
      case 'kyaml': k.print(K.toKYAML(subject)); return 0;
      case 'json': k.print(K.toJSON(subject)); return 0;
      case 'name': items.forEach((o) => k.out(nameRef(o))); return 0;
      case 'jsonpath': {
        let text;
        try { text = jsonPath(subject, out.template); } catch (e) {
          throw K.fail(`error parsing jsonpath ${out.template}, ${(e && e.message) || e}`);
        }
        if (text != null && text !== '') k.print(String(text) + (String(text).endsWith('\n') ? '\n' : ''));
        return 0;
      }
      case 'gotemplate': {
        let text;
        try { text = goTemplate(out.template, subject); } catch (e) {
          throw K.fail(`error executing template "${out.template}": template: output:1: executing "output" at <...>: ${e.message}`);
        }
        if (text) k.print(text + (text.endsWith('\n') ? '\n' : ''));
        return 0;
      }
      case 'columns':
        columnsTable(parseColumns(out.spec), items, k.flags['no-headers']).forEach((l) => k.out(l));
        return 0;
      default:
        return printTables(k, [{ def: opts.def || null, objs }], { wide: out.wide });
    }
  };

  /* ---------------------------------------------------------------- tables */

  function crdColumns(def) {
    const cols = (def && def.columns) || [];
    return cols;
  }
  function crdCell(o, col, e) {
    let vals;
    try { vals = jsonPathValues(o, col.jsonPath); } catch (err) { vals = []; }
    if (!vals.length) return '';
    if (col.type === 'date') return e.age(vals[0]);
    return vals.map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v))).join(',');
  }
  function printerFor(def, kind) {
    const k = (def && def.kind) || kind;
    if (PRINTERS[k] && (!def || !def.columns || !def.columns.length)) return PRINTERS[k];
    const cols = crdColumns(def);
    if (cols.length) {
      const visible = cols.filter((c) => !c.priority), wide = cols.filter((c) => c.priority);
      return {
        cols: ['NAME'].concat(visible.map((c) => c.name.toUpperCase())),
        wide: wide.map((c) => c.name.toUpperCase()),
        row: (o, e) => [meta(o).name].concat(visible.map((c) => crdCell(o, c, e))),
        wideRow: (o, e) => wide.map((c) => crdCell(o, c, e)),
      };
    }
    return { cols: ['NAME', 'AGE'], row: (o, e) => [meta(o).name, ageOf(o, e)] };
  }
  K.printerFor = printerFor;

  function tableRows(k, def, objs, o) {
    const e = { age: (ts) => k.age(ts), now: k.now(), cluster: k.rawCluster };
    const p = printerFor(def, objs[0] && objs[0].kind);
    const prefix = o.withKind && def ? K.kindPrefix(def) + '/' : '';
    const labelCols = o.labelCols || [];
    let header = (o.wide && p.wideCols) ? p.wideCols.slice() : p.cols.concat(o.wide && p.wide ? p.wide : []);
    header = header.concat(labelCols.map((l) => l.split('/').pop().toUpperCase()));
    if (o.showLabels) header.push('LABELS');
    if (o.withNs) header.unshift('NAMESPACE');
    const rows = objs.map((obj) => {
      let cells = (o.wide && p.wideFull) ? p.wideFull(obj, e) : p.row(obj, e).concat(o.wide && p.wideRow ? p.wideRow(obj, e) : []);
      if (prefix) cells[0] = prefix + cells[0];
      cells = cells.concat(labelCols.map((l) => (meta(obj).labels || {})[l] || ''));
      if (o.showLabels) cells.push(K.formatLabels(meta(obj).labels));
      if (o.withNs) cells.unshift(meta(obj).namespace || '');
      return cells;
    });
    return { header, rows };
  }

  function printTables(k, groups, o) {
    let first = true;
    groups.forEach((g) => {
      if (!g.objs.length) return;
      const { header, rows } = tableRows(k, g.def, g.objs, o);
      if (!first) k.out('');
      first = false;
      K.table(o.noHeaders ? rows : [header].concat(rows)).forEach((l) => k.out(l));
    });
    return 0;
  }
  K.printTables = printTables;

  /* -------------------------------------------------------------- kubectl get */

  const GET_LONG = `Display one or many resources.

 Prints a table of the most important information about the specified resources. You can filter the list using a label
selector and the --selector flag. If the desired resource type is namespaced you will only see results in the current
namespace if you don't specify any namespace.

 By specifying the output as 'template' and providing a Go template as the value of the --template flag, you can filter
the attributes of the fetched resources.

Use "kubectl api-resources" for a complete list of supported resources.`;
  const GET_EXAMPLE = `  # List all pods in ps output format
  kubectl get pods

  # List all pods in ps output format with more information (such as node name)
  kubectl get pods -o wide

  # List a single replication controller with specified NAME in ps output format
  kubectl get replicationcontroller web

  # List deployments in JSON output format, in the "v1" version of the "apps" API group
  kubectl get deployments.v1.apps -o json

  # List a single pod in JSON output format
  kubectl get -o json pod web-pod-13je7

  # List a pod identified by type and name specified in "pod.yaml" in JSON output format
  kubectl get -f pod.yaml -o json

  # Return only the phase value of the specified pod
  kubectl get -o template pod/web-pod-13je7 --template={{.status.phase}}

  # List resource information in custom columns
  kubectl get pod test-pod -o custom-columns=CONTAINER:.spec.containers[0].name,IMAGE:.spec.containers[0].image

  # List all replication controllers and services together in ps output format
  kubectl get rc,services

  # List one or more resources by their type and names
  kubectl get rc/web service/frontend pods/web-pod-13je7

  # List the 'status' subresource for a single pod
  kubectl get pod web-pod-13je7 --subresource status

  # List all deployments in namespace 'backend'
  kubectl get deployments.apps --namespace backend

  # List all pods existing in all namespaces
  kubectl get pods --all-namespaces`;

  const REQUIRED_RESOURCE = (verb) => `You must specify the type of resource to ${verb}. Use "kubectl api-resources" for a complete list of supported resources.

error: Required resource not specified.
Use "kubectl explain <resource>" for a detailed description of that resource (e.g. kubectl explain pods).
See 'kubectl ${verb} -h' for help and examples`;
  K.REQUIRED_RESOURCE = REQUIRED_RESOURCE;

  // Collect objects for get/describe-like commands. Returns { groups: [{ def, objs }], errors: [], single }
  K.collect = function collect(k, opts = {}) {
    const files = k.flags.filename || [];
    const selector = k.flags.selector || '';
    const fieldSel = k.flags['field-selector'] || '';
    const allNs = !!k.flags['all-namespaces'];
    const groups = [], errors = [];
    const groupFor = (def) => {
      let g = groups.find((x) => x.def === def);
      if (!g) { g = { def, objs: [] }; groups.push(g); }
      return g;
    };
    if (files.length) {
      const items = K.readManifests(k, files, k.flags.recursive);
      items.forEach(({ obj, source }) => {
        const def = K.mapObject(k, obj, source);
        const ns = def.namespaced === false ? null : (meta(obj).namespace || k.namespace);
        const res = k.cluster.get(def.kind, ns, meta(obj).name, k.opts());
        (res.warnings || []).forEach((w) => k.warn(w));
        if (res.ok) groupFor(def).objs.push(res.object);
        else if (!(opts.ignoreNotFound && res.status.reason === 'NotFound')) errors.push(K.formatApiError(res.status));
      });
      return { groups, errors, single: items.length === 1 };
    }
    const targets = K.parseTargets(k, k.args);
    const named = targets.some((t) => t.names.length);
    if (named && selector) throw K.fail('name cannot be provided when a selector is specified');
    targets.forEach(({ def, names }) => {
      const g = groupFor(def);
      if (names.length) {
        names.forEach((name) => {
          const ns = def.namespaced === false ? null : k.namespace;
          const res = k.cluster.get(def.kind, ns, name, k.opts());
          (res.warnings || []).forEach((w) => k.warn(w));
          if (res.ok) g.objs.push(res.object);
          else if (!(opts.ignoreNotFound && res.status.reason === 'NotFound')) errors.push(K.formatApiError(res.status));
        });
      } else {
        const res = k.cluster.list(def.kind, k.opts({ namespace: def.namespaced === false || allNs ? null : k.namespace, labelSelector: selector || undefined, fieldSelector: fieldSel || undefined }));
        (res.warnings || []).forEach((w) => k.warn(w));
        if (res.ok) g.objs.push(...K.sortItems(res.items || []));
        else errors.push(K.formatApiError(res.status));
      }
    });
    const single = targets.length === 1 && targets[0].names.length === 1;
    return { groups, errors, single, targets, allNs };
  };

  function sortObjects(objs, expr) {
    const keyed = objs.map((o, i) => {
      let v;
      try { v = jsonPathValues(o, expr)[0]; } catch (e) { throw K.fail(`couldn't parse sort-by expression ${expr}: ${e.message}`); }
      return { o, i, v };
    });
    keyed.sort((a, b) => {
      if (a.v === undefined && b.v === undefined) return a.i - b.i;
      if (a.v === undefined) return -1;
      if (b.v === undefined) return 1;
      if (typeof a.v === 'number' && typeof b.v === 'number') return a.v - b.v || a.i - b.i;
      return naturalLess(goValue(a.v), goValue(b.v)) || a.i - b.i;
    });
    return keyed.map((x) => x.o);
  }

  function noResources(k, groups, allNs) {
    const allNamespaced = groups.every((g) => g.def && g.def.namespaced !== false);
    k.err(allNamespaced && !allNs ? `No resources found in ${k.namespace} namespace.` : 'No resources found');
  }

  async function runGet(k) {
    if (k.flags.raw) return getRaw(k);
    const out = parseOutput(k);
    if (!k.args.length && !(k.flags.filename || []).length) throw K.raw(REQUIRED_RESOURCE('get'));
    const watch = k.flags.watch || k.flags['watch-only'];
    const { groups, errors, single, allNs, targets } = K.collect(k, { ignoreNotFound: k.flags['ignore-not-found'] });
    if (k.flags['sort-by']) groups.forEach((g) => { g.objs = sortObjects(g.objs, k.flags['sort-by']); });
    const total = groups.reduce((n, g) => n + g.objs.length, 0);
    const withKind = k.flags['show-kind'] || groups.length > 1;
    const tableOpts = {
      wide: out.wide, withKind, withNs: allNs, showLabels: k.flags['show-labels'],
      labelCols: k.flags['label-columns'] || [], noHeaders: k.flags['no-headers'],
    };
    if (!k.flags['watch-only']) {
      if (out.kind !== 'table') {
        const objs = groups.flatMap((g) => g.objs);
        if (objs.length || errors.length === 0) {
          if (!(out.kind === 'name' && !objs.length)) K.printObjects(k, objs, { single: single && objs.length === 1, format: out });
        }
      } else if (total) {
        printTables(k, groups, tableOpts);
      } else if (!errors.length && !watch && !k.flags['ignore-not-found']) {
        noResources(k, groups, allNs);
      } else if (!errors.length && !watch && k.flags['ignore-not-found'] && !groups.some((g) => targets && targets.find((t) => t.def === g.def && t.names.length))) {
        noResources(k, groups, allNs);
      }
    }
    errors.forEach((e) => k.printErr(e));
    if (errors.length && !watch) return 1;
    if (watch) return watchGet(k, groups, targets || [], tableOpts, out, total === 0 || k.flags['watch-only']);
    return 0;
  }

  async function watchGet(k, groups, targets, o, out, needHeader) {
    const cluster = k.cluster;
    if (typeof cluster.watch !== 'function') return 0;
    const widths = {};
    let headerPrinted = !needHeader;
    const unsubs = [];
    groups.forEach((g) => {
      const t = targets.find((x) => x.def === g.def) || { names: [] };
      const ns = g.def.namespaced === false || o.withNs ? null : k.namespace;
      const spec = { kind: g.def.kind, namespace: ns };
      if (k.flags.selector) spec.labelSelector = k.flags.selector;
      if (t.names.length === 1) spec.name = t.names[0];
      if (!widths[g.def.kind]) {
        const init = tableRows(k, g.def, g.objs, o);
        widths[g.def.kind] = [init.header].concat(init.rows).reduce((w, r) => r.map((c, i) => Math.max(w[i] || 0, c.length)), []);
      }
      unsubs.push(cluster.watch(spec, (ev) => {
        if (!ev || !ev.object) return;
        if (t.names.length > 1 && !t.names.includes(meta(ev.object).name)) return;
        if (out.kind !== 'table') { K.printObjects(k, [ev.object], { single: true, format: out }); return; }
        const { header, rows } = tableRows(k, g.def, [ev.object], o);
        let cells = rows[0];
        if (k.flags['output-watch-events']) cells = [ev.type].concat(cells);
        const hdr = k.flags['output-watch-events'] ? ['EVENT'].concat(header) : header;
        const w = widths[g.def.kind];
        if (!headerPrinted && !o.noHeaders) {
          hdr.forEach((c, i) => { w[i] = Math.max(w[i] || 0, c.length); });
        }
        cells.forEach((c, i) => { w[i] = Math.max(w[i] || 0, c.length); });
        const render = (r) => r.map((c, i) => (i === r.length - 1 ? c : K.padEnd(c, Math.max(6, w[i] + 3)))).join('');
        if (!headerPrinted && !o.noHeaders) { k.out(render(hdr)); }
        headerPrinted = true;
        k.out(render(cells));
      }));
    });
    await k.waitForInterrupt();
    unsubs.forEach((u) => { try { if (typeof u === 'function') u(); } catch (e) { /* ignore */ } });
    return k.interrupted ? 130 : 0;
  }

  /* ------------------------------------------------------------- get --raw */

  const HEALTH_CHECKS = ['ping', 'log', 'etcd', 'poststarthook/start-apiserver-admission-initializer', 'poststarthook/generic-apiserver-start-informers',
    'poststarthook/priority-and-fairness-config-consumer', 'poststarthook/priority-and-fairness-filter', 'poststarthook/storage-object-count-tracker-hook',
    'poststarthook/start-apiextensions-informers', 'poststarthook/start-apiextensions-controllers', 'poststarthook/crd-informer-synced',
    'poststarthook/start-system-namespaces-controller', 'poststarthook/start-cluster-authentication-info-controller',
    'poststarthook/start-kube-apiserver-identity-lease-controller', 'poststarthook/start-kube-apiserver-identity-lease-garbage-collector',
    'poststarthook/start-legacy-token-tracking-controller', 'poststarthook/start-service-ip-repair-controllers', 'poststarthook/rbac/bootstrap-roles',
    'poststarthook/scheduling/bootstrap-system-priority-classes', 'poststarthook/priority-and-fairness-config-producer',
    'poststarthook/bootstrap-controller', 'poststarthook/start-kubernetes-service-cidr-controller', 'poststarthook/aggregator-reload-proxy-client-cert',
    'poststarthook/start-kube-aggregator-informers', 'poststarthook/apiservice-status-local-available-controller',
    'poststarthook/apiservice-status-remote-available-controller', 'poststarthook/apiservice-registration-controller',
    'poststarthook/apiservice-discovery-controller', 'poststarthook/kube-apiserver-autoregistration', 'autoregister-completion',
    'poststarthook/apiservice-openapi-controller', 'poststarthook/apiservice-openapiv3-controller'];

  function rawNotFound() { return K.raw('Error from server (NotFound): the server could not find the requested resource'); }

  function getRaw(k) {
    const cluster = k.cluster;
    const [path, query] = String(k.flags.raw).split('?');
    const verbose = /(^|&)verbose/.test(query || '');
    const health = /^\/(healthz|livez|readyz)$/.exec(path);
    if (health) {
      if (!verbose) { k.out('ok'); return 0; }
      const checks = HEALTH_CHECKS.slice();
      if (health[1] === 'readyz') checks.splice(3, 0, 'etcd-readiness', 'informer-sync');
      checks.forEach((c) => k.out(`[+]${c} ok`));
      k.out(`${health[1]} check passed`);
      return 0;
    }
    if (path === '/version') { k.print(JSON.stringify(versionInfo(cluster), null, 2)); return 0; }
    if (path === '/api') {
      k.out(JSON.stringify({ kind: 'APIVersions', versions: ['v1'], serverAddressByClientCIDRs: [{ clientCIDR: '0.0.0.0/0', serverAddress: String(cluster.server || '').replace(/^https?:\/\//, '') }] }));
      return 0;
    }
    if (path === '/apis/metrics.k8s.io/v1beta1/nodes' || /^\/apis\/metrics\.k8s\.io\/v1beta1\/(namespaces\/[^/]+\/)?pods$/.test(path)) return rawMetrics(k, path);
    const m = /^\/(?:api\/(v1)|apis\/([^/]+)\/([^/]+))(?:\/namespaces\/([^/]+))?\/([^/]+)(?:\/([^/]+))?$/.exec(path);
    if (!m) throw rawNotFound();
    const group = m[2] || '', version = m[1] || m[3];
    const def = cluster.kinds.all().find((d) => d.plural === m[5] && (d.group || '') === group && d.version === version);
    if (!def) throw rawNotFound();
    if (m[6]) {
      const res = k.api(cluster.get(def.kind, m[4] || null, m[6], k.opts()));
      k.out(JSON.stringify(res.object));
      return 0;
    }
    const res = k.api(cluster.list(def.kind, k.opts({ namespace: m[4] || null })));
    k.out(JSON.stringify({ kind: def.kind + 'List', apiVersion: def.apiVersion, metadata: { resourceVersion: String(k.now() % 100000) }, items: res.items }));
    return 0;
  }

  function rawMetrics(k, path) {
    const c = k.cluster;
    if (!c.metrics || !c.metrics.available()) throw K.raw('Error from server (ServiceUnavailable): the server is currently unable to handle the request');
    const ts = K.rfc3339(k.now());
    if (path.endsWith('/nodes')) {
      const items = c.all('Node', null).map((n) => {
        const m = c.metrics.node(meta(n).name);
        if (!m) return null;
        return { metadata: { name: meta(n).name, creationTimestamp: ts, labels: meta(n).labels || {} }, timestamp: ts, window: '10.05s', usage: { cpu: Math.round((m.cpuMilli || 0) * 1e6) + 'n', memory: Math.round((m.memoryBytes || 0) / 1024) + 'Ki' } };
      }).filter(Boolean);
      k.out(JSON.stringify({ kind: 'NodeMetricsList', apiVersion: 'metrics.k8s.io/v1beta1', metadata: {}, items }));
      return 0;
    }
    const nsm = /namespaces\/([^/]+)\//.exec(path);
    const items = c.all('Pod', nsm ? nsm[1] : null).map((p) => {
      const m = c.metrics.pod(meta(p).namespace, meta(p).name);
      if (!m) return null;
      return { metadata: { name: meta(p).name, namespace: meta(p).namespace, creationTimestamp: ts, labels: meta(p).labels || {} }, timestamp: ts, window: '15.05s',
        containers: m.containers.map((x) => ({ name: x.name, usage: { cpu: Math.round(x.cpuMilli * 1e6) + 'n', memory: Math.round(x.memoryBytes / 1024) + 'Ki' } })) };
    }).filter(Boolean);
    k.out(JSON.stringify({ kind: 'PodMetricsList', apiVersion: 'metrics.k8s.io/v1beta1', metadata: {}, items }));
    return 0;
  }

  function versionInfo(cluster) {
    const v = K.versions();
    const gv = (cluster && cluster.options && cluster.options.kubernetesVersion) || (cluster && cluster.version) || v.kubernetes;
    const [maj, min] = gv.replace(/^v/, '').split('.');
    return {
      major: maj, minor: min, emulationMajor: maj, emulationMinor: min, minCompatibilityMajor: maj, minCompatibilityMinor: String(+min - 1),
      gitVersion: gv, gitCommit: 'f81a9c5f95912fd97b7c8aa4966301aeae84a253', gitTreeState: 'clean', buildDate: '2026-11-25T08:31:44Z',
      goVersion: v.go, compiler: 'gc', platform: 'linux/amd64',
    };
  }
  K.versionInfo = versionInfo;

  K.define('get', {
    short: 'Display one or many resources',
    long: GET_LONG,
    example: GET_EXAMPLE,
    use: 'get [(-o|--output=)json|yaml|name|go-template|go-template-file|template|templatefile|jsonpath|jsonpath-as-json|jsonpath-file|custom-columns|custom-columns-file|wide] (TYPE[.VERSION][.GROUP] [NAME | -l label] | TYPE[.VERSION][.GROUP]/NAME ...) [flags]',
    flags: [
      FL.allNamespaces,
      F('chunk-size', 'int', 500, 'Return large lists in chunks rather than all at once. Pass 0 to disable. This flag is beta and may change in the future.'),
      FL.fieldSelector,
      FL.filename('identifying the resource to get from a server.'),
      F('ignore-not-found', 'bool', false, 'If set to true, suppresses NotFound error for specific objects that do not exist. Using this flag with commands that query for collections of resources has no effect when no resources are found.'),
      F('label-columns', 'slice', [], 'Accepts a comma separated list of labels that are going to be presented as columns. Names are case-sensitive. You can also use multiple flag options like -L label1 -L label2...', { short: 'L' }),
      F('no-headers', 'bool', false, "When using the default or custom-column output format, don't print headers (default print headers)."),
      FL.output('json, yaml, kyaml, name, go-template, go-template-file, template, templatefile, jsonpath, jsonpath-as-json, jsonpath-file, custom-columns, custom-columns-file, wide'),
      F('output-watch-events', 'bool', false, 'Output watch event objects when --watch or --watch-only is used. Existing objects are output as initial ADDED events.'),
      F('raw', 'string', '', 'Raw URI to request from the server.  Uses the transport specified by the kubeconfig file.'),
      FL.selector,
      F('server-print', 'bool', true, 'If true, have the server return the appropriate table output. Supports extension APIs and CRDs.'),
      F('show-kind', 'bool', false, 'If present, list the resource type for the requested object(s).'),
      F('show-labels', 'bool', false, 'When printing, show all labels as the last column (default hide labels column)'),
      F('sort-by', 'string', '', "If non-empty, sort list types using this field specification.  The field specification is expressed as a JSONPath expression (e.g. '{.metadata.name}'). The field in the API resource specified by this JSONPath expression must be an integer or a string."),
      F('subresource', 'string', '', 'If specified, gets the subresource of the requested object. Must be one of [status scale]. This flag is beta and may change in the future.'),
      F('watch', 'bool', false, 'After listing/getting the requested object, watch for changes.', { short: 'w' }),
      F('watch-only', 'bool', false, 'Watch for changes to the requested object(s), without listing/getting first.'),
    ],
    run: runGet,
  });

  /* ============================================================ describe */

  // PrefixWriter + tabwriter(minwidth 0, padding 2), flushed like kubectl's tabbedString.
  class DW {
    constructor() { this.buf = ''; this.text = ''; }
    w(level, s) { this.buf += '  '.repeat(level) + s; }
    line(s) { this.buf += s + '\n'; }
    flush() {
      if (!this.buf) return;
      const nl = this.buf.endsWith('\n');
      const lines = (nl ? this.buf.slice(0, -1) : this.buf).split('\n');
      this.text += K.tabwrite(lines, { padding: 2 }).join('\n') + (nl ? '\n' : '');
      this.buf = '';
    }
    toString() { this.flush(); return this.text; }

    labels(title, labels, initialIndent = '', innerIndent = '\t') {
      this.w(0, `${initialIndent}${title}:${innerIndent}`);
      const keys = Object.keys(labels || {}).sort();
      if (!keys.length) { this.line('<none>'); return; }
      keys.forEach((key, i) => {
        if (i) this.w(0, initialIndent + innerIndent);
        this.w(0, `${key}=${labels[key]}\n`);
      });
    }
    annotations(title, ann) {
      this.w(0, `${title}:\t`);
      const keys = Object.keys(ann || {}).filter((k) => k !== 'kubectl.kubernetes.io/last-applied-configuration').sort();
      if (!keys.length) { this.line('<none>'); return; }
      keys.forEach((key, i) => {
        if (i) this.w(0, '\t');
        const value = String(ann[key]).replace(/\n$/, '');
        if (value.length + key.length + 2 > 140 || value.includes('\n')) {
          this.w(0, `${key}:\n`);
          value.split('\n').forEach((s) => this.w(0, `\t  ${s.length > 138 ? s.slice(0, 135) + '...' : s}\n`));
        } else this.w(0, `${key}: ${value}\n`);
      });
    }
    tolerations(title, tols, initialIndent = '') {
      this.w(0, `${initialIndent}${title}:\t`);
      const list = (tols || []).slice().sort((a, b) => ((a.key || '') < (b.key || '') ? -1 : (a.key || '') > (b.key || '') ? 1 : 0));
      if (!list.length) { this.line('<none>'); return; }
      list.forEach((t, i) => {
        if (i) this.w(0, initialIndent + '\t');
        let s = t.key || '';
        if (t.value) s += '=' + t.value;
        if (t.effect) s += ':' + t.effect;
        if (t.operator === 'Exists' && !t.value) s += t.key || t.effect ? ' op=Exists' : 'op=Exists';
        if (t.tolerationSeconds != null) s += ` for ${t.tolerationSeconds}s`;
        this.w(0, s + '\n');
      });
    }
    taints(title, taints) {
      this.w(0, `${title}:\t`);
      const list = taints || [];
      if (!list.length) { this.line('<none>'); return; }
      list.forEach((t, i) => {
        if (i) this.w(0, '\t');
        this.w(0, `${t.key}${t.value ? '=' + t.value : ''}:${t.effect}\n`);
      });
    }
    events(list, e) {
      if (!list || !list.length) { this.w(0, 'Events:\t<none>\n'); return; }
      this.flush();
      this.w(0, 'Events:\n  Type\tReason\tAge\tFrom\tMessage\n');
      this.w(1, '----\t------\t----\t----\t-------\n');
      list.forEach((ev) => {
        const first = ev.eventTime && !ev.firstTimestamp ? e.age(ev.eventTime) : e.age(ev.firstTimestamp || ev.eventTime);
        let interval = first;
        if (ev.series) interval = `${e.age(ev.series.lastObservedTime)} (x${ev.series.count} over ${first})`;
        else if ((ev.count || 0) > 1) interval = `${e.age(ev.lastTimestamp)} (x${ev.count} over ${first})`;
        const src = (ev.source && ev.source.component) || ev.reportingComponent || ev.reportingController || '';
        this.w(1, `${ev.type}\t${ev.reason}\t${interval}\t${src}\t${String(ev.message || '').trim()}\n`);
      });
    }
  }
  K.DW = DW;

  function eventsFor(k, obj) {
    if (k.flags['show-events'] === false) return null;
    const c = k.rawCluster;
    let list = [];
    try {
      if (typeof c.eventsFor === 'function') list = c.eventsFor(obj) || [];
      else list = c.all('Event', meta(obj).namespace || null).filter((ev) => (ev.involvedObject || {}).uid === meta(obj).uid);
    } catch (e) { list = []; }
    return list.slice().sort((a, b) => (K.toMs(a.lastTimestamp || a.eventTime) || 0) - (K.toMs(b.lastTimestamp || b.eventTime) || 0));
  }

  /* ---------------------------------------------------- containers & pods */

  function fieldRefValue(pod, path) {
    const lab = /^metadata\.(labels|annotations)\['(.+)'\]$/.exec(path);
    if (lab) return ((meta(pod)[lab[1]] || {})[lab[2]]) || '';
    const map = {
      'metadata.name': meta(pod).name, 'metadata.namespace': meta(pod).namespace, 'metadata.uid': meta(pod).uid,
      'spec.nodeName': pod.spec && pod.spec.nodeName, 'spec.serviceAccountName': pod.spec && pod.spec.serviceAccountName,
      'status.hostIP': pod.status && pod.status.hostIP, 'status.podIP': pod.status && pod.status.podIP,
      'status.podIPs': pod.status && pod.status.podIP,
    };
    return map[path] || '';
  }
  function resourceFieldValue(container, ref) {
    const [kind, res] = String(ref.resource || '').split('.');
    const v = ((container.resources || {})[kind] || {})[res];
    if (v == null) return (ref.resource === 'limits.cpu' || ref.resource === 'limits.memory') ? 'node allocatable' : '0';
    const divisor = qty(ref.divisor || (res === 'cpu' ? '1' : '1'));
    const n = Math.ceil(qty(v) / (divisor || 1));
    return String(n);
  }

  function describeContainers(w, label, containers, statuses, pod, space) {
    const byName = {};
    (statuses || []).forEach((s) => { byName[s.name] = s; });
    w.w(0, `${space}${label}:${containers.length ? '' : ' <none>'}\n`);
    containers.forEach((c) => {
      const st = byName[c.name];
      w.w(1, `${space ? ' ' : ''}${c.name}:\n`);
      if (st) w.w(2, `Container ID:\t${st.containerID || ''}\n`);
      w.w(2, `Image:\t${c.image}\n`);
      if (st) w.w(2, `Image ID:\t${st.imageID || ''}\n`);
      const ports = (c.ports || []).map((p) => `${p.containerPort}/${p.protocol || 'TCP'}`).join(', ');
      w.w(2, ports.includes(',') ? `Ports:\t${ports}\n` : `Port:\t${ports || '<none>'}\n`);
      const hports = (c.ports || []).map((p) => `${p.hostPort || 0}/${p.protocol || 'TCP'}`).join(', ');
      w.w(2, hports.includes(',') ? `Host Ports:\t${hports}\n` : `Host Port:\t${hports || '<none>'}\n`);
      if (c.securityContext && c.securityContext.seccompProfile) w.w(2, `SeccompProfile:\t${c.securityContext.seccompProfile.type}\n`);
      if ((c.command || []).length) { w.w(2, 'Command:\n'); c.command.forEach((x) => String(x).split('\n').forEach((s) => w.w(3, s + '\n'))); }
      if ((c.args || []).length) { w.w(2, 'Args:\n'); c.args.forEach((x) => String(x).split('\n').forEach((s) => w.w(3, s + '\n'))); }
      if (st) describeState(w, st);
      describeResources(w, c.resources);
      describeProbes(w, c);
      if ((c.envFrom || []).length) {
        w.w(2, 'Environment Variables from:\n');
        c.envFrom.forEach((ef) => {
          const from = ef.configMapRef ? 'ConfigMap' : 'Secret';
          const ref = ef.configMapRef || ef.secretRef || {};
          w.w(3, `${ref.name}\t${from}${ef.prefix ? ` with prefix '${ef.prefix}'` : ''}\tOptional: ${!!ref.optional}\n`);
        });
      }
      describeEnv(w, c, pod);
      w.w(2, `Mounts:${(c.volumeMounts || []).length ? '' : '\t<none>'}\n`);
      (c.volumeMounts || []).slice().sort((a, b) => (a.mountPath < b.mountPath ? -1 : 1)).forEach((m) => {
        const flags = [m.readOnly ? 'ro' : 'rw'];
        if (m.subPath) flags.push(`path="${m.subPath}"`);
        w.w(3, `${m.mountPath} from ${m.name} (${flags.join(',')})\n`);
      });
    });
  }
  function describeState(w, st) {
    describeStatus(w, 'State', st.state || {});
    if (st.lastState && st.lastState.terminated) describeStatus(w, 'Last State', st.lastState);
    w.w(2, `Ready:\t${st.ready ? 'True' : 'False'}\n`);
    w.w(2, `Restart Count:\t${st.restartCount || 0}\n`);
  }
  function describeStatus(w, name, s) {
    if (s.running) {
      w.w(2, `${name}:\tRunning\n`);
      w.w(3, `Started:\t${K.rfc1123z(s.running.startedAt)}\n`);
    } else if (s.terminated) {
      const t = s.terminated;
      w.w(2, `${name}:\tTerminated\n`);
      if (t.reason) w.w(3, `Reason:\t${t.reason}\n`);
      if (t.message) w.w(3, `Message:\t${t.message}\n`);
      w.w(3, `Exit Code:\t${t.exitCode || 0}\n`);
      if (t.signal) w.w(3, `Signal:\t${t.signal}\n`);
      w.w(3, `Started:\t${K.rfc1123z(t.startedAt)}\n`);
      w.w(3, `Finished:\t${K.rfc1123z(t.finishedAt)}\n`);
    } else {
      w.w(2, `${name}:\tWaiting\n`);
      if (s.waiting && s.waiting.reason) w.w(3, `Reason:\t${s.waiting.reason}\n`);
    }
  }
  function describeResources(w, r) {
    if (!r) return;
    const order = (o) => Object.keys(o || {}).sort();
    if (order(r.limits).length) { w.w(2, 'Limits:\n'); order(r.limits).forEach((n) => w.w(3, `${n}:\t${r.limits[n]}\n`)); }
    if (order(r.requests).length) { w.w(2, 'Requests:\n'); order(r.requests).forEach((n) => w.w(3, `${n}:\t${r.requests[n]}\n`)); }
  }
  function probeText(p) {
    const attrs = `delay=${p.initialDelaySeconds || 0}s timeout=${p.timeoutSeconds || 1}s period=${p.periodSeconds || 10}s #success=${p.successThreshold || 1} #failure=${p.failureThreshold || 3}`;
    if (p.exec) return `exec [${(p.exec.command || []).join(' ')}] ${attrs}`;
    if (p.httpGet) {
      const h = p.httpGet;
      return `http-get ${String(h.scheme || 'HTTP').toLowerCase()}://${h.host || ''}:${h.port}${h.path || ''} ${attrs}`;
    }
    if (p.tcpSocket) return `tcp-socket ${p.tcpSocket.host || ''}:${p.tcpSocket.port} ${attrs}`;
    if (p.grpc) return `grpc <pod>:${p.grpc.port} ${p.grpc.service || ''} ${attrs}`;
    return `unknown ${attrs}`;
  }
  function describeProbes(w, c) {
    if (c.livenessProbe) w.w(2, `Liveness:\t${probeText(c.livenessProbe)}\n`);
    if (c.readinessProbe) w.w(2, `Readiness:\t${probeText(c.readinessProbe)}\n`);
    if (c.startupProbe) w.w(2, `Startup:\t${probeText(c.startupProbe)}\n`);
  }
  function describeEnv(w, c, pod) {
    const env = c.env || [];
    w.w(2, `Environment:${env.length ? '' : '\t<none>'}\n`);
    env.forEach((e) => {
      const vf = e.valueFrom;
      if (!vf) {
        String(e.value == null ? '' : e.value).split('\n').forEach((s, i) => w.w(3, i ? `\t${s}\n` : `${e.name}:\t${s}\n`));
        return;
      }
      if (vf.fieldRef) w.w(3, `${e.name}:\t${pod ? fieldRefValue(pod, vf.fieldRef.fieldPath) : ''} (${vf.fieldRef.apiVersion || 'v1'}:${vf.fieldRef.fieldPath})\n`);
      else if (vf.resourceFieldRef) w.w(3, `${e.name}:\t${resourceFieldValue(c, vf.resourceFieldRef)} (${vf.resourceFieldRef.resource})\n`);
      else if (vf.secretKeyRef) w.w(3, `${e.name}:\t<set to the key '${vf.secretKeyRef.key}' in secret '${vf.secretKeyRef.name}'>\tOptional: ${!!vf.secretKeyRef.optional}\n`);
      else if (vf.configMapKeyRef) w.w(3, `${e.name}:\t<set to the key '${vf.configMapKeyRef.key}' of config map '${vf.configMapKeyRef.name}'>\tOptional: ${!!vf.configMapKeyRef.optional}\n`);
    });
  }
  function describeVolumes(w, volumes, space) {
    if (!(volumes || []).length) { w.w(0, `${space}Volumes:\t<none>\n`); return; }
    w.w(0, `${space}Volumes:\n`);
    volumes.forEach((v) => {
      w.w(1, `${space ? ' ' : ''}${v.name}:\n`);
      if (v.hostPath) {
        w.w(2, `Type:\tHostPath (bare host directory volume)\n    Path:\t${v.hostPath.path}\n    HostPathType:\t${v.hostPath.type || ''}\n`);
      } else if (v.emptyDir) {
        w.w(2, `Type:\tEmptyDir (a temporary directory that shares a pod's lifetime)\n    Medium:\t${v.emptyDir.medium || ''}\n    SizeLimit:\t${v.emptyDir.sizeLimit || '<unset>'}\n`);
      } else if (v.secret) {
        w.w(2, `Type:\tSecret (a volume populated by a Secret)\n    SecretName:\t${v.secret.secretName}\n    Optional:\t${!!v.secret.optional}\n`);
      } else if (v.configMap) {
        w.w(2, `Type:\tConfigMap (a volume populated by a ConfigMap)\n    Name:\t${v.configMap.name}\n    Optional:\t${!!v.configMap.optional}\n`);
      } else if (v.persistentVolumeClaim) {
        w.w(2, `Type:\tPersistentVolumeClaim (a reference to a PersistentVolumeClaim in the same namespace)\n    ClaimName:\t${v.persistentVolumeClaim.claimName}\n    ReadOnly:\t${!!v.persistentVolumeClaim.readOnly}\n`);
      } else if (v.projected) {
        w.w(2, 'Type:\tProjected (a volume that contains injected data from multiple sources)\n');
        (v.projected.sources || []).forEach((s) => {
          if (s.serviceAccountToken) w.w(2, `TokenExpirationSeconds:\t${s.serviceAccountToken.expirationSeconds || 3607}\n`);
          else if (s.configMap) w.w(2, `ConfigMapName:\t${s.configMap.name}\n    Optional:\t${!!s.configMap.optional}\n`);
          else if (s.secret) w.w(2, `SecretName:\t${s.secret.name}\n    Optional:\t${!!s.secret.optional}\n`);
          else if (s.downwardAPI) w.w(2, 'DownwardAPI:\ttrue\n');
        });
      } else if (v.downwardAPI) {
        w.w(2, 'Type:\tDownwardAPI (a volume populated by information about the pod)\n    Items:\n');
        (v.downwardAPI.items || []).forEach((it) => w.w(3, `${it.fieldRef ? it.fieldRef.fieldPath : (it.resourceFieldRef || {}).resource} -> ${it.path}\n`));
      } else if (v.nfs) {
        w.w(2, `Type:\tNFS (an NFS mount that lasts the lifetime of a pod)\n    Server:\t${v.nfs.server}\n    Path:\t${v.nfs.path}\n    ReadOnly:\t${!!v.nfs.readOnly}\n`);
      } else if (v.csi) {
        w.w(2, `Type:\tCSI (a Container Storage Interface (CSI) volume source)\n    Driver:\t${v.csi.driver}\n    FSType:\t${v.csi.fsType || ''}\n    ReadOnly:\t${!!v.csi.readOnly}\n`);
      } else w.w(1, '<unknown>\n');
    });
  }
  function podTemplate(w, tpl) {
    w.w(0, 'Pod Template:\n');
    if (!tpl) { w.w(1, '<unset>'); return; }
    const m = tpl.metadata || {}, s = tpl.spec || {};
    w.labels('  Labels', m.labels);
    if (Object.keys(m.annotations || {}).length) w.annotations('  Annotations', m.annotations);
    if (s.serviceAccountName) w.w(1, `Service Account:\t${s.serviceAccountName}\n`);
    if ((s.initContainers || []).length) describeContainers(w, 'Init Containers', s.initContainers, null, null, '  ');
    describeContainers(w, 'Containers', s.containers || [], null, null, '  ');
    describeVolumes(w, s.volumes, '  ');
    if (s.priorityClassName) w.w(1, `Priority Class Name:\t${s.priorityClassName}\n`);
    w.labels('  Node-Selectors', s.nodeSelector);
    w.tolerations('Tolerations', s.tolerations, '  ');
  }
  K.describePodTemplate = podTemplate;

  function controllerRef(o) {
    const r = controllerOf(o);
    return r ? `${r.kind}/${r.name}` : '';
  }

  const D = {};
  D.Pod = (k, pod, e) => {
    const w = new DW(), m = meta(pod), s = pod.spec || {}, st = pod.status || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    if (s.priority != null) w.w(0, `Priority:\t${s.priority}\n`);
    if (s.priorityClassName) w.w(0, `Priority Class Name:\t${s.priorityClassName}\n`);
    if (s.runtimeClassName) w.w(0, `Runtime Class Name:\t${s.runtimeClassName}\n`);
    if (s.serviceAccountName) w.w(0, `Service Account:\t${s.serviceAccountName}\n`);
    w.w(0, s.nodeName ? `Node:\t${s.nodeName}/${st.hostIP || ''}\n` : 'Node:\t<none>\n');
    if (st.startTime) w.w(0, `Start Time:\t${K.rfc1123z(st.startTime)}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    if (m.deletionTimestamp && st.phase !== 'Failed' && st.phase !== 'Succeeded') {
      w.w(0, `Status:\tTerminating (lasts ${K.duration(Math.max(0, k.now() - K.toMs(m.deletionTimestamp)))})\n`);
      w.w(0, `Termination Grace Period:\t${m.deletionGracePeriodSeconds != null ? m.deletionGracePeriodSeconds : 30}s\n`);
    } else w.w(0, `Status:\t${st.phase || 'Pending'}\n`);
    if (st.reason) w.w(0, `Reason:\t${st.reason}\n`);
    if (st.message) w.w(0, `Message:\t${st.message}\n`);
    if (s.securityContext && s.securityContext.seccompProfile) w.w(0, `SeccompProfile:\t${s.securityContext.seccompProfile.type}\n`);
    w.w(0, `IP:\t${st.podIP || ''}\n`);
    const ips = st.podIPs || (st.podIP ? [{ ip: st.podIP }] : []);
    if (!ips.length) w.w(0, 'IPs:\t<none>\n');
    else { w.w(0, 'IPs:\n'); ips.forEach((ip) => w.w(0, `  IP:\t${ip.ip}\n`)); }
    const ctl = controllerRef(pod);
    if (ctl) w.w(0, `Controlled By:\t${ctl}\n`);
    if (st.nominatedNodeName) w.w(0, `NominatedNodeName:\t${st.nominatedNodeName}\n`);
    if ((s.initContainers || []).length) describeContainers(w, 'Init Containers', s.initContainers, st.initContainerStatuses, pod, '');
    describeContainers(w, 'Containers', s.containers || [], st.containerStatuses, pod, '');
    if ((s.readinessGates || []).length) {
      w.w(0, 'Readiness Gates:\n  Type\tStatus\n');
      s.readinessGates.forEach((g) => { const c = cond(st, g.conditionType); w.w(1, `${g.conditionType} \t${c ? c.status : '<none>'} \n`); });
    }
    if ((st.conditions || []).length) {
      w.w(0, 'Conditions:\n  Type\tStatus\n');
      st.conditions.forEach((c) => w.w(1, `${c.type} \t${c.status} \n`));
    }
    describeVolumes(w, s.volumes, '');
    w.w(0, `QoS Class:\t${st.qosClass || qosClass(pod)}\n`);
    w.labels('Node-Selectors', s.nodeSelector);
    w.tolerations('Tolerations', s.tolerations);
    w.events(eventsFor(k, pod), e);
    return w.toString();
  };
  function qosClass(pod) {
    const cs = (pod.spec && pod.spec.containers) || [];
    let anySet = false, guaranteed = cs.length > 0;
    cs.forEach((c) => {
      const r = c.resources || {}, req = r.requests || {}, lim = r.limits || {};
      if (Object.keys(req).length || Object.keys(lim).length) anySet = true;
      ['cpu', 'memory'].forEach((n) => { if (lim[n] == null || (req[n] != null && qty(req[n]) !== qty(lim[n]))) guaranteed = false; });
    });
    if (!anySet) return 'BestEffort';
    return guaranteed ? 'Guaranteed' : 'Burstable';
  }

  function podsFor(k, ns, selector) {
    try { return k.rawCluster.all('Pod', ns, selector || undefined) || []; } catch (e) { return []; }
  }
  function matchSelector(sel, labels) {
    if (!sel) return false;
    if (KS.util && typeof KS.util.matchLabels === 'function') {
      try { return KS.util.matchLabels(sel, labels || {}); } catch (e) { /* fall through */ }
    }
    const ml = sel.matchLabels || {};
    const okLabels = Object.keys(ml).every((key) => (labels || {})[key] === ml[key]);
    const okExpr = (sel.matchExpressions || []).every((x) => {
      const v = (labels || {})[x.key];
      switch (x.operator) {
        case 'In': return (x.values || []).includes(v);
        case 'NotIn': return !(x.values || []).includes(v);
        case 'Exists': return v !== undefined;
        default: return v === undefined;
      }
    });
    return okLabels && okExpr;
  }
  K.matchSelector = matchSelector;
  function podCounts(pods) {
    const c = { Running: 0, Pending: 0, Succeeded: 0, Failed: 0 };
    pods.forEach((p) => { const ph = (p.status && p.status.phase) || 'Pending'; c[ph] = (c[ph] || 0) + 1; });
    return `${c.Running} Running / ${c.Pending} Waiting / ${c.Succeeded} Succeeded / ${c.Failed} Failed`;
  }
  const ownedBy = (o, owner) => (meta(o).ownerReferences || []).some((r) => r.uid === meta(owner).uid || (r.kind === owner.kind && r.name === meta(owner).name));

  D.Deployment = (k, d, e) => {
    const w = new DW(), m = meta(d), s = d.spec || {}, st = d.status || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.w(0, `CreationTimestamp:\t${K.rfc1123z(m.creationTimestamp)}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `Selector:\t${K.selectorString(s.selector)}\n`);
    const desired = s.replicas != null ? s.replicas : 1;
    w.w(0, `Replicas:\t${desired} desired | ${st.updatedReplicas || 0} updated | ${st.replicas || 0} total | ${st.availableReplicas || 0} available | ${st.unavailableReplicas || 0} unavailable\n`);
    const strat = s.strategy || {};
    w.w(0, `StrategyType:\t${strat.type || 'RollingUpdate'}\n`);
    w.w(0, `MinReadySeconds:\t${s.minReadySeconds || 0}\n`);
    if ((strat.type || 'RollingUpdate') === 'RollingUpdate') {
      const ru = strat.rollingUpdate || {};
      w.w(0, `RollingUpdateStrategy:\t${intOrString(ru.maxUnavailable != null ? ru.maxUnavailable : '25%')} max unavailable, ${intOrString(ru.maxSurge != null ? ru.maxSurge : '25%')} max surge\n`);
    }
    podTemplate(w, s.template);
    if ((st.conditions || []).length) {
      w.w(0, 'Conditions:\n  Type\tStatus\tReason\n');
      w.w(1, '----\t------\t------\n');
      st.conditions.forEach((c) => w.w(1, `${c.type} \t${c.status}\t${c.reason || ''}\n`));
    }
    const rss = (k.rawCluster.all('ReplicaSet', m.namespace) || []).filter((rs) => ownedBy(rs, d));
    const newRS = newReplicaSet(d, rss);
    const old = rss.filter((rs) => rs !== newRS && ((rs.spec && rs.spec.replicas) || 0) > 0);
    const rsText = (list) => (list.length ? list.map((rs) => `${meta(rs).name} (${(rs.status || {}).replicas || 0}/${rs.spec.replicas != null ? rs.spec.replicas : 1} replicas created)`).join(', ') : '<none>');
    w.w(0, `OldReplicaSets:\t${rsText(old)}\n`);
    w.w(0, `NewReplicaSet:\t${rsText(newRS ? [newRS] : [])}\n`);
    w.events(eventsFor(k, d), e);
    return w.toString();
  };
  function templateKey(tpl) {
    const t = K.clone(tpl || {});
    if (t.metadata && t.metadata.labels) delete t.metadata.labels['pod-template-hash'];
    if (t.metadata) delete t.metadata.creationTimestamp;
    return JSON.stringify(K.sortKeys(t));
  }
  function newReplicaSet(d, rss) {
    const key = templateKey(d.spec && d.spec.template);
    const matching = rss.filter((rs) => templateKey(rs.spec && rs.spec.template) === key);
    if (matching.length) return matching.sort((a, b) => (K.toMs(meta(a).creationTimestamp) || 0) - (K.toMs(meta(b).creationTimestamp) || 0))[0];
    const rev = (meta(d).annotations || {})['deployment.kubernetes.io/revision'];
    return rss.find((rs) => (meta(rs).annotations || {})['deployment.kubernetes.io/revision'] === rev) || null;
  }
  K.newReplicaSet = newReplicaSet;
  K.templateKey = templateKey;
  K.ownedBy = ownedBy;

  D.ReplicaSet = (k, rs, e) => {
    const w = new DW(), m = meta(rs), s = rs.spec || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.w(0, `Selector:\t${fmtSelector(s.selector)}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    const ctl = controllerRef(rs);
    if (ctl) w.w(0, `Controlled By:\t${ctl}\n`);
    w.w(0, `Replicas:\t${(rs.status || {}).replicas || 0} current / ${s.replicas != null ? s.replicas : 1} desired\n`);
    w.w(0, `Pods Status:\t${podCounts(podsFor(k, m.namespace).filter((p) => ownedBy(p, rs)))}\n`);
    podTemplate(w, s.template);
    w.events(eventsFor(k, rs), e);
    return w.toString();
  };

  D.StatefulSet = (k, ss, e) => {
    const w = new DW(), m = meta(ss), s = ss.spec || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.w(0, `CreationTimestamp:\t${K.rfc1123z(m.creationTimestamp)}\n`);
    w.w(0, `Selector:\t${K.selectorString(s.selector)}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `Replicas:\t${s.replicas != null ? s.replicas : 1} desired | ${(ss.status || {}).replicas || 0} total\n`);
    const us = s.updateStrategy || { type: 'RollingUpdate', rollingUpdate: { partition: 0 } };
    w.w(0, `Update Strategy:\t${us.type || 'RollingUpdate'}\n`);
    if (us.rollingUpdate && us.rollingUpdate.partition != null) w.w(1, `Partition:\t${us.rollingUpdate.partition}\n`);
    w.w(0, `Pods Status:\t${podCounts(podsFor(k, m.namespace).filter((p) => ownedBy(p, ss)))}\n`);
    podTemplate(w, s.template);
    const vcts = s.volumeClaimTemplates || [];
    if (!vcts.length) w.w(0, 'Volume Claims:\t<none>\n');
    else {
      w.w(0, 'Volume Claims:\n');
      vcts.forEach((pvc) => {
        w.w(1, `Name:\t${meta(pvc).name}\n`);
        w.w(1, `StorageClass:\t${pvcClass(pvc)}\n`);
        w.labels('Labels', meta(pvc).labels, '  ');
        w.labels('Annotations', meta(pvc).annotations, '  ');
        const cap = ((pvc.spec || {}).resources || {}).requests;
        w.w(1, `Capacity:\t${(cap && cap.storage) || '<default>'}\n`);
        w.w(1, `Access Modes:\t${K.goList((pvc.spec || {}).accessModes)}\n`);
      });
    }
    w.events(eventsFor(k, ss), e);
    return w.toString();
  };

  D.DaemonSet = (k, ds, e) => {
    const w = new DW(), m = meta(ds), s = ds.spec || {}, st = ds.status || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.w(0, `Selector:\t${K.selectorString(s.selector)}\n`);
    w.w(0, `Node-Selector:\t${K.formatLabels(((s.template || {}).spec || {}).nodeSelector)}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `Desired Number of Nodes Scheduled: ${st.desiredNumberScheduled || 0}\n`);
    w.w(0, `Current Number of Nodes Scheduled: ${st.currentNumberScheduled || 0}\n`);
    w.w(0, `Number of Nodes Scheduled with Up-to-date Pods: ${st.updatedNumberScheduled || 0}\n`);
    w.w(0, `Number of Nodes Scheduled with Available Pods: ${st.numberAvailable || 0}\n`);
    w.w(0, `Number of Nodes Misscheduled: ${st.numberMisscheduled || 0}\n`);
    w.w(0, `Pods Status:\t${podCounts(podsFor(k, m.namespace).filter((p) => ownedBy(p, ds)))}\n`);
    podTemplate(w, s.template);
    w.events(eventsFor(k, ds), e);
    return w.toString();
  };

  D.Job = (k, job, e) => {
    const w = new DW(), m = meta(job), s = job.spec || {}, st = job.status || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.w(0, `Selector:\t${K.selectorString(s.selector)}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    const ctl = controllerRef(job);
    if (ctl) w.w(0, `Controlled By:\t${ctl}\n`);
    w.w(0, `Parallelism:\t${s.parallelism != null ? s.parallelism : 1}\n`);
    w.w(0, `Completions:\t${s.completions != null ? s.completions : '<unset>'}\n`);
    w.w(0, `Completion Mode:\t${s.completionMode || 'NonIndexed'}\n`);
    w.w(0, `Suspend:\t${!!s.suspend}\n`);
    w.w(0, `Backoff Limit:\t${s.backoffLimit != null ? s.backoffLimit : 6}\n`);
    if (s.ttlSecondsAfterFinished != null) w.w(0, `TTL Seconds After Finished:\t${s.ttlSecondsAfterFinished}\n`);
    if (st.startTime) w.w(0, `Start Time:\t${K.rfc1123z(st.startTime)}\n`);
    if (st.completionTime) w.w(0, `Completed At:\t${K.rfc1123z(st.completionTime)}\n`);
    if (st.startTime && st.completionTime) w.w(0, `Duration:\t${K.duration(K.toMs(st.completionTime) - K.toMs(st.startTime))}\n`);
    if (s.activeDeadlineSeconds != null) w.w(0, `Active Deadline Seconds:\t${s.activeDeadlineSeconds}s\n`);
    w.w(0, `Pods Statuses:\t${st.active || 0} Active (${st.ready || 0} Ready) / ${st.succeeded || 0} Succeeded / ${st.failed || 0} Failed\n`);
    podTemplate(w, s.template);
    w.events(eventsFor(k, job), e);
    return w.toString();
  };

  D.CronJob = (k, cj, e) => {
    const w = new DW(), m = meta(cj), s = cj.spec || {}, st = cj.status || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `Schedule:\t${s.schedule}\n`);
    w.w(0, `Concurrency Policy:\t${s.concurrencyPolicy || 'Allow'}\n`);
    w.w(0, `Suspend:\t${s.suspend == null ? '<unset>' : s.suspend ? 'True' : 'False'}\n`);
    w.w(0, `Successful Job History Limit:\t${s.successfulJobsHistoryLimit != null ? s.successfulJobsHistoryLimit : '<unset>'}\n`);
    w.w(0, `Failed Job History Limit:\t${s.failedJobsHistoryLimit != null ? s.failedJobsHistoryLimit : '<unset>'}\n`);
    w.w(0, `Starting Deadline Seconds:\t${s.startingDeadlineSeconds != null ? s.startingDeadlineSeconds + 's' : '<unset>'}\n`);
    const jt = (s.jobTemplate && s.jobTemplate.spec) || {};
    w.w(0, `Selector:\t${jt.selector ? K.selectorString(jt.selector) : '<unset>'}\n`);
    w.w(0, `Parallelism:\t${jt.parallelism != null ? jt.parallelism : '<unset>'}\n`);
    w.w(0, `Completions:\t${jt.completions != null ? jt.completions : '<unset>'}\n`);
    if (jt.activeDeadlineSeconds != null) w.w(0, `Active Deadline Seconds:\t${jt.activeDeadlineSeconds}s\n`);
    podTemplate(w, jt.template);
    w.w(0, `Last Schedule Time:\t${st.lastScheduleTime ? K.rfc1123z(st.lastScheduleTime) : '<unset>'}\n`);
    const active = (st.active || []).map((r) => r.name);
    w.w(0, `Active Jobs:\t${active.length ? active.join(', ') : '<none>'}\n`);
    w.events(eventsFor(k, cj), e);
    return w.toString();
  };

  // Port of kubectl's formatEndpointSlices (pkg/describe/describe.go): ready endpoints only (a nil Ready counts as ready), at most 3 listed.
  function serviceEndpoints(k, svc, portName) {
    const c = k.rawCluster, m = meta(svc);
    let slices = [];
    try { slices = (c.all('EndpointSlice', m.namespace) || []).filter((sl) => (meta(sl).labels || {})['kubernetes.io/service-name'] === m.name); } catch (e) { slices = []; }
    if (!slices.length) return '<none>';
    const list = [], max = 3;
    let more = false, count = 0;
    const isReady = (ep) => !ep.conditions || ep.conditions.ready == null || ep.conditions.ready === true;
    slices.forEach((sl) => {
      if (!(sl.ports || []).length) {
        (sl.endpoints || []).forEach((ep) => {
          if (list.length === max) more = true;
          if (!isReady(ep)) return;
          if (!more) list.push(ep.addresses[0]);
          count += 1;
        });
      } else {
        sl.ports.forEach((port) => {
          if (portName === null || (port.name || '') === (portName || '')) {
            (sl.endpoints || []).forEach((ep) => {
              if (list.length === max) more = true;
              if (!isReady(ep)) return;
              if (!more) list.push(ep.addresses[0].indexOf(':') >= 0 ? `[${ep.addresses[0]}]:${port.port}` : `${ep.addresses[0]}:${port.port}`);
              count += 1;
            });
          }
        });
      }
    });
    const ret = list.join(',');
    return more ? `${ret} + ${count - max} more...` : ret;
  }

  // kubectl's EndpointSliceDescriber (describeEndpointSliceV1).
  D.EndpointSlice = (k, eps, e) => {
    const w = new DW(), m = meta(eps);
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `AddressType:\t${eps.addressType || ''}\n`);
    if (!(eps.ports || []).length) w.w(0, 'Ports: <unset>\n');
    else {
      w.w(0, 'Ports:\n');
      w.w(1, 'Name\tPort\tProtocol\n');
      w.w(1, '----\t----\t--------\n');
      eps.ports.forEach((p) => w.w(1, `${p.name ? p.name : '<unset>'}\t${p.port != null ? p.port : '<unset>'}\t${p.protocol || 'TCP'}\n`));
    }
    if (!(eps.endpoints || []).length) w.w(0, 'Endpoints: <none>\n');
    else {
      w.w(0, 'Endpoints:\n');
      eps.endpoints.forEach((ep) => {
        w.w(1, `- Addresses:\t${(ep.addresses || []).length ? ep.addresses.join(', ') : '<none>'}\n`);
        w.w(2, 'Conditions:\n');
        w.w(3, `Ready:\t${ep.conditions && ep.conditions.ready != null ? String(ep.conditions.ready) : '<unset>'}\n`);
        w.w(2, `Hostname:\t${ep.hostname != null ? ep.hostname : '<unset>'}\n`);
        if (ep.targetRef) w.w(2, `TargetRef:\t${ep.targetRef.kind}/${ep.targetRef.name}\n`);
        w.w(2, `NodeName:\t${ep.nodeName != null ? ep.nodeName : '<unset>'}\n`);
        w.w(2, `Zone:\t${ep.zone != null ? ep.zone : '<unset>'}\n`);
      });
    }
    w.events(eventsFor(k, eps), e);
    return w.toString();
  };

  D.Service = (k, svc, e) => {
    const w = new DW(), m = meta(svc), s = svc.spec || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `Selector:\t${Object.keys(s.selector || {}).length ? K.formatLabels(s.selector) : ''}\n`);
    w.w(0, `Type:\t${s.type || 'ClusterIP'}\n`);
    if (s.ipFamilyPolicy) w.w(0, `IP Family Policy:\t${s.ipFamilyPolicy}\n`);
    w.w(0, `IP Families:\t${(s.ipFamilies || []).length ? s.ipFamilies.join(',') : '<none>'}\n`);
    w.w(0, `IP:\t${s.clusterIP || ''}\n`);
    w.w(0, `IPs:\t${(s.clusterIPs || []).length ? s.clusterIPs.join(',') : '<none>'}\n`);
    if ((s.externalIPs || []).length) w.w(0, `External IPs:\t${s.externalIPs.join(',')}\n`);
    if (s.loadBalancerIP) w.w(0, `IP:\t${s.loadBalancerIP}\n`);
    if (s.externalName) w.w(0, `External Name:\t${s.externalName}\n`);
    const lb = lbIngress(svc.status, true);
    if (lb) w.w(0, `LoadBalancer Ingress:\t${lb}\n`);
    (s.ports || []).forEach((p) => {
      const name = p.name || '<unset>', proto = p.protocol || 'TCP';
      w.w(0, `Port:\t${name}\t${p.port}/${proto}\n`);
      w.w(0, `TargetPort:\t${p.targetPort != null ? p.targetPort : p.port}/${proto}\n`);
      if (p.nodePort) w.w(0, `NodePort:\t${name}\t${p.nodePort}/${proto}\n`);
      w.w(0, `Endpoints:\t${serviceEndpoints(k, svc, p.name || '')}\n`);
    });
    if (!(s.ports || []).length) w.w(0, `Endpoints:\t${serviceEndpoints(k, svc, null)}\n`);
    w.w(0, `Session Affinity:\t${s.sessionAffinity || 'None'}\n`);
    if (s.externalTrafficPolicy) w.w(0, `External Traffic Policy:\t${s.externalTrafficPolicy}\n`);
    if (s.internalTrafficPolicy) w.w(0, `Internal Traffic Policy:\t${s.internalTrafficPolicy}\n`);
    if (s.healthCheckNodePort) w.w(0, `HealthCheck NodePort:\t${s.healthCheckNodePort}\n`);
    w.events(eventsFor(k, svc), e);
    return w.toString();
  };

  D.Endpoints = (k, ep, e) => {
    const w = new DW(), m = meta(ep);
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, 'Subsets:\n');
    (ep.subsets || []).forEach((ss) => {
      w.w(1, `Addresses:\t${(ss.addresses || []).map((a) => a.ip).join(',') || '<none>'}\n`);
      w.w(1, `NotReadyAddresses:\t${(ss.notReadyAddresses || []).map((a) => a.ip).join(',') || '<none>'}\n`);
      if ((ss.ports || []).length) {
        w.w(1, 'Ports:\n');
        w.w(2, 'Name\tPort\tProtocol\n');
        w.w(2, '----\t----\t--------\n');
        ss.ports.forEach((p) => w.w(2, `${p.name || '<unset>'}\t${p.port}\t${p.protocol || 'TCP'}\n`));
      }
      w.w(0, '\n');
    });
    w.events(eventsFor(k, ep), e);
    return w.toString();
  };

  function sumPodResources(pod) {
    const req = {}, lim = {}, binary = {};
    const add = (target, r) => Object.keys(r || {}).forEach((n) => { target[n] = (target[n] || 0) + qty(r[n]); if (isBinary(r[n])) binary[n] = true; });
    const s = pod.spec || {};
    (s.containers || []).forEach((c) => { add(req, (c.resources || {}).requests); add(lim, (c.resources || {}).limits); });
    (s.initContainers || []).forEach((c) => {
      ['requests', 'limits'].forEach((kind) => {
        const r = (c.resources || {})[kind] || {}, t = kind === 'requests' ? req : lim;
        Object.keys(r).forEach((n) => { t[n] = Math.max(t[n] || 0, qty(r[n])); if (isBinary(r[n])) binary[n] = true; });
      });
    });
    if (s.overhead) add(req, s.overhead);
    return { req, lim, binary };
  }

  D.Node = (k, node, e) => {
    const w = new DW(), m = meta(node), s = node.spec || {}, st = node.status || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Roles:\t${nodeRoles(node).join(',') || '<none>'}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `CreationTimestamp:\t${K.rfc1123z(m.creationTimestamp)}\n`);
    w.taints('Taints', s.taints);
    w.w(0, `Unschedulable:\t${!!s.unschedulable}\n`);
    const lease = k.rawCluster.find('Lease', 'kube-node-lease', m.name);
    const renew = lease && lease.spec && lease.spec.renewTime ? lease.spec.renewTime : K.rfc3339(Math.floor(k.now() / 10000) * 10000);
    w.w(0, 'Lease:\n');
    w.w(1, `HolderIdentity:\t${(lease && lease.spec && lease.spec.holderIdentity) || m.name}\n`);
    w.w(1, 'AcquireTime:\t<unset>\n');
    w.w(1, `RenewTime:\t${K.rfc1123z(renew)}\n`);
    if ((st.conditions || []).length) {
      w.w(0, 'Conditions:\n  Type\tStatus\tLastHeartbeatTime\tLastTransitionTime\tReason\tMessage\n');
      w.w(1, '----\t------\t-----------------\t------------------\t------\t-------\n');
      st.conditions.forEach((c) => w.w(1, `${c.type} \t${c.status} \t${K.rfc1123z(c.lastHeartbeatTime)} \t${K.rfc1123z(c.lastTransitionTime)} \t${c.reason || ''} \t${c.message || ''}\n`));
    }
    w.w(0, 'Addresses:\n');
    (st.addresses || []).forEach((a) => w.w(1, `${a.type}:\t${a.address}\n`));
    const resList = (title, list) => {
      if (!Object.keys(list || {}).length) return;
      w.w(0, `${title}:\n`);
      Object.keys(list).sort().forEach((r) => w.w(0, `  ${r}:\t${list[r]}\n`));
    };
    resList('Capacity', st.capacity);
    resList('Allocatable', st.allocatable);
    const ni = st.nodeInfo || {};
    w.w(0, 'System Info:\n');
    [['Machine ID', ni.machineID], ['System UUID', ni.systemUUID], ['Boot ID', ni.bootID], ['Kernel Version', ni.kernelVersion],
      ['OS Image', ni.osImage], ['Operating System', ni.operatingSystem], ['Architecture', ni.architecture],
      ['Container Runtime Version', ni.containerRuntimeVersion], ['Kubelet Version', ni.kubeletVersion]].forEach(([n, v]) => w.w(0, `  ${n}:\t${v || ''}\n`));
    if (s.podCIDR) w.w(0, `PodCIDR:\t${s.podCIDR}\n`);
    if ((s.podCIDRs || []).length) w.w(0, `PodCIDRs:\t${s.podCIDRs.join(',')}\n`);
    if (s.providerID) w.w(0, `ProviderID:\t${s.providerID}\n`);
    const pods = podsFor(k, null).filter((p) => (p.spec || {}).nodeName === m.name && !['Succeeded', 'Failed'].includes((p.status || {}).phase));
    const alloc = Object.keys(st.allocatable || {}).length ? st.allocatable : (st.capacity || {});
    const cpuA = qty(alloc.cpu) || 1, memA = qty(alloc.memory) || 1;
    const pct = (v, total) => Math.trunc((v / total) * 100);
    w.w(0, `Non-terminated Pods:\t(${pods.length} in total)\n`);
    w.w(1, 'Namespace\tName\t\tCPU Requests\tCPU Limits\tMemory Requests\tMemory Limits\tAge\n');
    w.w(1, '---------\t----\t\t------------\t----------\t---------------\t-------------\t---\n');
    const totals = { req: {}, lim: {}, binary: {} };
    pods.forEach((p) => {
      const r = sumPodResources(p);
      ['cpu', 'memory', 'ephemeral-storage'].forEach((n) => {
        totals.req[n] = (totals.req[n] || 0) + (r.req[n] || 0);
        totals.lim[n] = (totals.lim[n] || 0) + (r.lim[n] || 0);
        if (r.binary[n]) totals.binary[n] = true;
      });
      const cr = r.req.cpu || 0, cl = r.lim.cpu || 0, mr = r.req.memory || 0, ml = r.lim.memory || 0;
      w.w(1, `${meta(p).namespace}\t${meta(p).name}\t\t${fmtCpu(cr)} (${pct(cr, cpuA)}%)\t${fmtCpu(cl)} (${pct(cl, cpuA)}%)\t${fmtBytes(mr, r.binary.memory !== false)} (${pct(mr, memA)}%)\t${fmtBytes(ml, true)} (${pct(ml, memA)}%)\t${ageOf(p, e)}\n`);
    });
    w.w(0, 'Allocated resources:\n  (Total limits may be over 100 percent, i.e., overcommitted.)\n');
    w.w(1, 'Resource\tRequests\tLimits\n');
    w.w(1, '--------\t--------\t------\n');
    const t = totals;
    w.w(1, `cpu\t${fmtCpu(t.req.cpu || 0)} (${pct(t.req.cpu || 0, cpuA)}%)\t${fmtCpu(t.lim.cpu || 0)} (${pct(t.lim.cpu || 0, cpuA)}%)\n`);
    w.w(1, `memory\t${fmtBytes(t.req.memory || 0, true)} (${pct(t.req.memory || 0, memA)}%)\t${fmtBytes(t.lim.memory || 0, true)} (${pct(t.lim.memory || 0, memA)}%)\n`);
    w.w(1, `ephemeral-storage\t${fmtBytes(t.req['ephemeral-storage'] || 0, true)} (0%)\t${fmtBytes(t.lim['ephemeral-storage'] || 0, true)} (0%)\n`);
    Object.keys(alloc).filter((r) => r.startsWith('hugepages-')).sort().forEach((r) => w.w(1, `${r}\t0 (0%)\t0 (0%)\n`));
    w.events(eventsFor(k, node), e);
    return w.toString();
  };

  D.Namespace = (k, ns, e) => {
    const w = new DW(), m = meta(ns);
    w.w(0, `Name:\t${m.name}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `Status:\t${(ns.status && ns.status.phase) || 'Active'}\n`);
    const quotas = (k.rawCluster.all('ResourceQuota', m.name) || []).sort((a, b) => (meta(a).name < meta(b).name ? -1 : 1));
    w.w(0, '\n');
    if (!quotas.length) w.w(0, 'No resource quota.\n');
    else {
      w.w(0, 'Resource Quotas\n');
      quotas.forEach((q) => {
        w.w(1, `Name:\t${meta(q).name}\n`);
        if ((q.spec.scopes || []).length) w.w(1, `Scopes:\t${q.spec.scopes.slice().sort().join(', ')}\n`);
        w.w(1, 'Resource\tUsed\tHard\n');
        w.w(1, '--------\t---\t---\n');
        const used = (q.status && q.status.used) || {};
        Object.keys(q.spec.hard || {}).sort().forEach((r) => w.w(1, `${r}\t${used[r] != null ? used[r] : '0'}\t${q.spec.hard[r]}\n`));
      });
    }
    const lrs = k.rawCluster.all('LimitRange', m.name) || [];
    w.w(0, '\n');
    if (!lrs.length) w.w(0, 'No LimitRange resource.\n');
    else {
      w.w(0, 'Resource Limits\n Type\tResource\tMin\tMax\tDefault Request\tDefault Limit\tMax Limit/Request Ratio\n');
      w.w(0, ' ----\t--------\t---\t---\t---------------\t-------------\t-----------------------\n');
      lrs.forEach((lr) => limitRangeRows(w, lr, ' '));
    }
    return w.toString();
  };
  function limitRangeRows(w, lr, prefix) {
    ((lr.spec && lr.spec.limits) || []).forEach((item) => {
      const names = new Set();
      ['max', 'min', 'default', 'defaultRequest', 'maxLimitRequestRatio'].forEach((f) => Object.keys(item[f] || {}).forEach((n) => names.add(n)));
      Array.from(names).sort().forEach((n) => {
        const v = (f) => ((item[f] || {})[n] != null ? String(item[f][n]) : '-');
        w.w(0, `${prefix}${item.type}\t${n}\t${v('min')}\t${v('max')}\t${v('defaultRequest')}\t${v('default')}\t${v('maxLimitRequestRatio')}\n`);
      });
    });
  }

  D.ResourceQuota = (k, q) => {
    const w = new DW(), m = meta(q), s = q.spec || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    if ((s.scopes || []).length) w.w(0, `Scopes:\t${s.scopes.slice().sort().join(', ')}\n`);
    w.w(0, 'Resource\tUsed\tHard\n');
    w.w(0, '--------\t----\t----\n');
    const used = (q.status && q.status.used) || {};
    Object.keys(s.hard || {}).sort().forEach((r) => w.w(0, `${r}\t${used[r] != null ? used[r] : '0'}\t${s.hard[r]}\n`));
    return w.toString();
  };

  D.LimitRange = (k, lr) => {
    const w = new DW(), m = meta(lr);
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.w(0, 'Type\tResource\tMin\tMax\tDefault Request\tDefault Limit\tMax Limit/Request Ratio\n');
    w.w(0, '----\t--------\t---\t---\t---------------\t-------------\t-----------------------\n');
    limitRangeRows(w, lr, '');
    return w.toString();
  };

  D.ConfigMap = (k, cm, e) => {
    const w = new DW(), m = meta(cm);
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, '\nData\n====\n');
    Object.keys(cm.data || {}).sort().forEach((key) => {
      w.w(0, `${key}:\n----\n`);
      w.w(0, `${cm.data[key]}\n`);
      w.w(0, '\n');
    });
    w.w(0, '\nBinaryData\n====\n');
    Object.keys(cm.binaryData || {}).sort().forEach((key) => w.w(0, `${key}: ${binaryLength(cm.binaryData[key])} bytes\n`));
    w.w(0, '\n');
    w.events(eventsFor(k, cm), e);
    return w.toString();
  };
  function binaryLength(b64) {
    try { return K.b64decode(String(b64)).length; } catch (e) { return Math.floor(String(b64).length * 3 / 4); }
  }
  function utf8Length(s) {
    let n = 0;
    for (const ch of String(s)) { const c = ch.codePointAt(0); n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4; }
    return n;
  }

  D.Secret = (k, sec) => {
    const w = new DW(), m = meta(sec);
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `\nType:\t${sec.type || 'Opaque'}\n`);
    w.w(0, '\nData\n====\n');
    Object.keys(sec.data || {}).sort().forEach((key) => {
      let decoded = '';
      try { decoded = K.b64decode(String(sec.data[key])); } catch (e) { decoded = ''; }
      if (key === 'token' && sec.type === 'kubernetes.io/service-account-token') w.w(0, `${key}:\t${decoded}\n`);
      else w.w(0, `${key}:\t${utf8Length(decoded)} bytes\n`);
    });
    return w.toString();
  };

  D.ServiceAccount = (k, sa, e) => {
    const w = new DW(), m = meta(sa);
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    const rows = [['Image pull secrets:', (sa.imagePullSecrets || []).map((s) => s.name)], ['Mountable secrets: ', (sa.secrets || []).map((s) => s.name)], ['Tokens:            ', []]];
    rows.forEach(([header, names]) => {
      if (!names.length) { w.w(0, `${header}\t<none>\n`); return; }
      names.forEach((n, i) => w.w(0, `${i ? ' '.repeat(19) : header}\t${n}\n`));
    });
    w.events(eventsFor(k, sa), e);
    return w.toString();
  };

  D.PersistentVolumeClaim = (k, pvc, e) => {
    const w = new DW(), m = meta(pvc), s = pvc.spec || {}, st = pvc.status || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.w(0, `StorageClass:\t${pvcClass(pvc)}\n`);
    w.w(0, m.deletionTimestamp ? `Status:\tTerminating (lasts ${k.age(m.deletionTimestamp)})\n` : `Status:\t${st.phase || 'Pending'}\n`);
    w.w(0, `Volume:\t${s.volumeName || ''}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `Finalizers:\t${K.goList(m.finalizers)}\n`);
    const bound = !!s.volumeName;
    w.w(0, `Capacity:\t${bound ? ((st.capacity || {}).storage || '') : ''}\n`);
    w.w(0, `Access Modes:\t${bound ? accessModes(st.accessModes) : ''}\n`);
    w.w(0, `VolumeMode:\t${s.volumeMode || 'Filesystem'}\n`);
    const users = podsFor(k, m.namespace).filter((p) => ((p.spec || {}).volumes || []).some((v) => v.persistentVolumeClaim && v.persistentVolumeClaim.claimName === m.name)).map((p) => meta(p).name);
    w.w(0, `Used By:\t${users.length ? users[0] : '<none>'}\n`);
    users.slice(1).forEach((u) => w.w(0, `\t${u}\n`));
    w.events(eventsFor(k, pvc), e);
    return w.toString();
  };

  D.PersistentVolume = (k, pv, e) => {
    const w = new DW(), m = meta(pv), s = pv.spec || {}, st = pv.status || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `Finalizers:\t${K.goList(m.finalizers)}\n`);
    w.w(0, `StorageClass:\t${s.storageClassName || ''}\n`);
    w.w(0, m.deletionTimestamp ? `Status:\tTerminating (lasts ${k.age(m.deletionTimestamp)})\n` : `Status:\t${st.phase || ''}\n`);
    w.w(0, `Claim:\t${s.claimRef ? s.claimRef.namespace + '/' + s.claimRef.name : ''}\n`);
    w.w(0, `Reclaim Policy:\t${s.persistentVolumeReclaimPolicy || ''}\n`);
    w.w(0, `Access Modes:\t${accessModes(s.accessModes)}\n`);
    w.w(0, `VolumeMode:\t${s.volumeMode || 'Filesystem'}\n`);
    w.w(0, `Capacity:\t${(s.capacity || {}).storage || ''}\n`);
    w.w(0, `Node Affinity:\t${s.nodeAffinity ? '' : '<none>'}\n`);
    if (s.nodeAffinity && s.nodeAffinity.required) {
      w.w(1, 'Required Terms:\n');
      (s.nodeAffinity.required.nodeSelectorTerms || []).forEach((t) => (t.matchExpressions || []).forEach((x) => w.w(2, `Term 0:\t${x.key} ${x.operator.toLowerCase()} [${(x.values || []).join(', ')}]\n`)));
    }
    w.w(0, `Message:\t${st.message || ''}\n`);
    w.w(0, 'Source:\n');
    if (s.hostPath) w.w(2, `Type:\tHostPath (bare host directory volume)\n    Path:\t${s.hostPath.path}\n    HostPathType:\t${s.hostPath.type || ''}\n`);
    else if (s.local) w.w(2, `Type:\tLocalVolume (a persistent volume backed by local storage on a node)\n    Path:\t${s.local.path}\n`);
    else if (s.nfs) w.w(2, `Type:\tNFS (an NFS mount that lasts the lifetime of a pod)\n    Server:\t${s.nfs.server}\n    Path:\t${s.nfs.path}\n    ReadOnly:\t${!!s.nfs.readOnly}\n`);
    else if (s.csi) w.w(2, `Type:\tCSI (a Container Storage Interface (CSI) volume source)\n    Driver:\t${s.csi.driver}\n    VolumeHandle:\t${s.csi.volumeHandle}\n    ReadOnly:\t${!!s.csi.readOnly}\n`);
    w.events(eventsFor(k, pv), e);
    return w.toString();
  };

  D.StorageClass = (k, sc, e) => {
    const w = new DW(), m = meta(sc);
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `IsDefaultClass:\t${isDefaultClass(sc) ? 'Yes' : 'No'}\n`);
    w.w(0, `Annotations:\t${K.formatLabels(m.annotations)}\n`);
    w.w(0, `Provisioner:\t${sc.provisioner}\n`);
    w.w(0, `Parameters:\t${K.formatLabels(sc.parameters)}\n`);
    w.w(0, `AllowVolumeExpansion:\t${sc.allowVolumeExpansion == null ? '<unset>' : sc.allowVolumeExpansion ? 'True' : 'False'}\n`);
    w.w(0, `MountOptions:\t${(sc.mountOptions || []).length ? '' : '<none>'}\n`);
    (sc.mountOptions || []).forEach((o) => w.w(1, `${o}\n`));
    w.w(0, `ReclaimPolicy:\t${sc.reclaimPolicy || 'Delete'}\n`);
    w.w(0, `VolumeBindingMode:\t${sc.volumeBindingMode || 'Immediate'}\n`);
    w.events(eventsFor(k, sc), e);
    return w.toString();
  };

  D.HorizontalPodAutoscaler = (k, hpa, e) => {
    const w = new DW(), m = meta(hpa), s = hpa.spec || {}, st = hpa.status || {};
    const ref = s.scaleTargetRef || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, `CreationTimestamp:\t${K.rfc1123z(m.creationTimestamp)}\n`);
    w.w(0, `Reference:\t${ref.kind}/${ref.name}\n`);
    w.w(0, 'Metrics:\t( current / target )\n');
    (s.metrics || []).forEach((mt, i) => {
      const cur = (st.currentMetrics || [])[i] || {};
      if (mt.type === 'Resource' && mt.resource) {
        w.w(1, `resource ${mt.resource.name} on pods`);
        const t = mt.resource.target || {}, c = (cur.resource && cur.resource.current) || {};
        if (t.averageValue != null) w.w(0, `:\t${c.averageValue != null ? c.averageValue : '<unknown>'} / ${t.averageValue}\n`);
        else {
          const current = c.averageUtilization != null ? `${c.averageUtilization}% (${c.averageValue != null ? c.averageValue : '0'})` : '<unknown>';
          w.w(1, `(as a percentage of request):\t${current} / ${t.averageUtilization != null ? t.averageUtilization + '%' : '<auto>'}\n`);
        }
      } else if (mt.type === 'Pods' && mt.pods) {
        const c = cur.pods && cur.pods.current;
        w.w(1, `"${mt.pods.metric.name}" on pods:\t${c && c.averageValue != null ? c.averageValue : '<unknown>'} / ${mt.pods.target.averageValue}\n`);
      }
    });
    w.w(0, `Min replicas:\t${s.minReplicas != null ? s.minReplicas : '<unset>'}\n`);
    w.w(0, `Max replicas:\t${s.maxReplicas}\n`);
    w.w(0, `${ref.kind} pods:\t${st.currentReplicas || 0} current / ${st.desiredReplicas || 0} desired\n`);
    if ((st.conditions || []).length) {
      w.w(0, 'Conditions:\n');
      w.w(1, 'Type\tStatus\tReason\tMessage\n');
      w.w(1, '----\t------\t------\t-------\n');
      st.conditions.forEach((c) => w.w(1, `${c.type}\t${c.status}\t${c.reason || ''}\t${c.message || ''}\n`));
    }
    w.events(eventsFor(k, hpa), e);
    return w.toString();
  };

  // kubectl's rbac.BreakdownRule + CompactRules + SortableRuleSlice: one row per group/resource/name with its verbs merged,
  // one row per non-resource URL and verb (never merged), sorted by the PolicyRule's String() (verbs first).
  function ruleRows(rules) {
    const simple = new Map(), rows = [];
    (rules || []).forEach((r) => {
      (r.apiGroups || ['']).forEach((g) => (r.resources || []).forEach((res) => {
        ((r.resourceNames || []).length ? r.resourceNames : [null]).forEach((n) => {
          const key = JSON.stringify([g, res, n]);
          if (!simple.has(key)) { simple.set(key, { groups: [g], resources: [res], names: n === null ? [] : [n], urls: [], verbs: [] }); rows.push(simple.get(key)); }
          (r.verbs || []).forEach((v) => { if (!simple.get(key).verbs.includes(v)) simple.get(key).verbs.push(v); });
        });
      }));
      (r.nonResourceURLs || []).forEach((u) => (r.verbs || []).forEach((v) => rows.push({ groups: [], resources: [], names: [], urls: [u], verbs: [v] })));
    });
    const str = (r) => `&PolicyRule{Verbs:${K.goList(r.verbs)},APIGroups:${K.goList(r.groups)},Resources:${K.goList(r.resources)},ResourceNames:${K.goList(r.names)},NonResourceURLs:${K.goList(r.urls)},}`;
    return rows.map((r) => ({ r, s: str(r) })).sort((a, b) => (a.s < b.s ? -1 : a.s > b.s ? 1 : 0)).map(({ r }) => {
      const [res, sub] = (r.resources[0] || '').split(/\/(.*)/);
      return { res: res ? res + (r.groups[0] ? '.' + r.groups[0] : '') + (sub ? '/' + sub : '') : '', urls: r.urls, names: r.names, verbs: r.verbs };
    });
  }
  K.ruleRows = ruleRows;
  function describeRole(k, role) {
    const w = new DW(), m = meta(role);
    w.w(0, `Name:\t${m.name}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, 'PolicyRule:\n');
    w.w(1, 'Resources\tNon-Resource URLs\tResource Names\tVerbs\n');
    w.w(1, '---------\t-----------------\t--------------\t-----\n');
    ruleRows(role.rules).forEach((r) => w.w(1, `${r.res}\t${K.goList(r.urls)}\t${K.goList(r.names)}\t${K.goList(r.verbs)}\n`));
    return w.toString();
  }
  D.Role = describeRole;
  D.ClusterRole = describeRole;
  function describeBinding(k, b) {
    const w = new DW(), m = meta(b);
    w.w(0, `Name:\t${m.name}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, 'Role:\n');
    w.w(1, `Kind:\t${b.roleRef.kind}\n`);
    w.w(1, `Name:\t${b.roleRef.name}\n`);
    w.w(0, 'Subjects:\n');
    w.w(1, 'Kind\tName\tNamespace\n');
    w.w(1, '----\t----\t---------\n');
    (b.subjects || []).forEach((s) => w.w(1, `${s.kind}\t${s.name}\t${s.namespace || ''}\n`));
    return w.toString();
  }
  D.RoleBinding = describeBinding;
  D.ClusterRoleBinding = describeBinding;

  function peerLines(w, peers, indent, dir) {
    const word = dir === 'ingress' ? 'From' : 'To';
    if (!(peers || []).length) {
      w.w(0, `${indent}${word}: <any> (traffic not restricted by ${dir === 'ingress' ? 'source' : 'destination'})\n`);
      return;
    }
    peers.forEach((p) => {
      w.w(0, `${indent}${word}:\n`);
      if (p.podSelector && p.namespaceSelector) {
        w.w(1, `${indent}NamespaceSelector: ${fmtSelector(p.namespaceSelector)}\n`);
        w.w(1, `${indent}PodSelector: ${fmtSelector(p.podSelector)}\n`);
      } else if (p.podSelector) w.w(1, `${indent}PodSelector: ${fmtSelector(p.podSelector)}\n`);
      else if (p.namespaceSelector) w.w(1, `${indent}NamespaceSelector: ${fmtSelector(p.namespaceSelector)}\n`);
      else if (p.ipBlock) {
        w.w(1, `${indent}IPBlock:\n`);
        w.w(2, `${indent}CIDR: ${p.ipBlock.cidr}\n`);
        w.w(2, `${indent}Except: ${(p.ipBlock.except || []).join(', ')}\n`);
      }
    });
  }
  function npRules(w, rules, dir) {
    const indent = '    ';
    if (!(rules || []).length) {
      w.w(0, `${indent}<none> (Selected pods are isolated for ${dir} connectivity)\n`);
      return;
    }
    rules.forEach((r, i) => {
      if (!(r.ports || []).length) w.w(0, `${indent}To Port: <any> (traffic allowed to all ports)\n`);
      else r.ports.forEach((p) => w.w(0, `${indent}To Port: ${p.port == null ? '<any>' : p.port}${p.endPort ? '-' + p.endPort : ''}/${p.protocol || 'TCP'}\n`));
      peerLines(w, dir === 'ingress' ? r.from : r.to, indent, dir);
      if (i !== rules.length - 1) w.w(0, `${indent}----------\n`);
    });
  }
  D.NetworkPolicy = (k, np) => {
    const w = new DW(), m = meta(np), s = np.spec || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.w(0, `Created on:\t${K.goTime(m.creationTimestamp)}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    w.w(0, 'Spec:\n');
    w.w(1, 'PodSelector: ');
    const ps = s.podSelector || {};
    w.w(2, !Object.keys(ps.matchLabels || {}).length && !(ps.matchExpressions || []).length
      ? '<none> (Allowing the specific traffic to all pods in this namespace)\n' : `${fmtSelector(ps)}\n`);
    const types = s.policyTypes && s.policyTypes.length ? s.policyTypes : (s.egress ? ['Ingress', 'Egress'] : ['Ingress']);
    if (types.includes('Ingress')) { w.w(1, 'Allowing ingress traffic:\n'); npRules(w, s.ingress, 'ingress'); } else w.w(1, 'Not affecting ingress traffic\n');
    if (types.includes('Egress')) { w.w(1, 'Allowing egress traffic:\n'); npRules(w, s.egress, 'egress'); } else w.w(1, 'Not affecting egress traffic\n');
    w.w(1, `Policy Types: ${types.join(', ')}\n`);
    return w.toString();
  };

  D.Ingress = (k, ing, e) => {
    const w = new DW(), m = meta(ing), s = ing.spec || {};
    const backend = (b) => {
      if (!b) return '<default>';
      if (b.resource) return `APIGroup: ${b.resource.apiGroup || ''}, Kind: ${b.resource.kind}, Name: ${b.resource.name}`;
      const sv = b.service || {}, port = sv.port || {};
      const p = port.number != null ? port.number : port.name;
      const svc = k.rawCluster.find('Service', m.namespace, sv.name);
      if (!svc) return `${sv.name}:${p} (<error: services "${sv.name}" not found>)`;
      const sp = ((svc.spec && svc.spec.ports) || []).find((x) => x.port === port.number || (port.name && x.name === port.name));
      return `${sv.name}:${p} (${sp ? serviceEndpoints(k, svc, sp.name || '') : '<none>'})`;
    };
    w.w(0, `Name:\t${m.name}\n`);
    w.labels('Labels', m.labels);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    w.w(0, `Address:\t${lbIngress(ing.status, true)}\n`);
    w.w(0, `Ingress Class:\t${s.ingressClassName || '<none>'}\n`);
    const def = s.defaultBackend ? backend(s.defaultBackend) : '<default>';
    w.w(0, `Default backend:\t${def}\n`);
    if ((s.tls || []).length) {
      w.w(0, 'TLS:\n');
      s.tls.forEach((t) => w.w(1, `${t.secretName || 'SNI'} ${t.secretName ? 'terminates ' : 'routes '}${(t.hosts || []).join(',')}\n`));
    }
    w.w(0, 'Rules:\n  Host\tPath\tBackends\n');
    w.w(1, '----\t----\t--------\n');
    let count = 0;
    (s.rules || []).forEach((r) => {
      if (!r.http) return;
      count += 1;
      w.w(1, `${r.host || '*'}\t\n`);
      r.http.paths.forEach((p) => w.w(2, `\t${p.path || ''} \t${backend(p.backend)}\n`));
    });
    if (!count) w.w(1, `*\t*\t${def}\n`);
    w.annotations('Annotations', m.annotations);
    w.events(eventsFor(k, ing), e);
    return w.toString();
  };

  D.PodDisruptionBudget = (k, pdb, e) => {
    const w = new DW(), m = meta(pdb), s = pdb.spec || {}, st = pdb.status || {};
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace}\n`);
    if (s.minAvailable != null) w.w(0, `Min available:\t${s.minAvailable}\n`);
    else if (s.maxUnavailable != null) w.w(0, `Max unavailable:\t${s.maxUnavailable}\n`);
    w.w(0, `Selector:\t${s.selector ? fmtSelector(s.selector) : '<unset>'}\n`);
    w.w(0, 'Status:\n');
    w.w(2, `Allowed disruptions:\t${st.disruptionsAllowed || 0}\n`);
    w.w(2, `Current:\t${st.currentHealthy || 0}\n`);
    w.w(2, `Desired:\t${st.desiredHealthy || 0}\n`);
    w.w(2, `Total:\t${st.expectedPods || 0}\n`);
    w.events(eventsFor(k, pdb), e);
    return w.toString();
  };

  // fatih/camelcase + kubectl smartLabelFor
  function smartLabel(field) {
    if (/[^A-Za-z-]/.test(field)) return field;
    const runs = field.match(/[a-z]+|[A-Z]+|[0-9]+|[^A-Za-z0-9]+/g) || [field];
    for (let i = 0; i < runs.length - 1; i += 1) {
      if (/^[A-Z]+$/.test(runs[i]) && /^[a-z]+$/.test(runs[i + 1]) && runs[i].length > 0) {
        runs[i + 1] = runs[i].slice(-1) + runs[i + 1];
        runs[i] = runs[i].slice(0, -1);
      }
    }
    return runs.filter((r) => r && r !== '_').map((p) => (['API', 'URL', 'UID', 'OSB', 'GUID'].includes(p.toUpperCase()) ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1))).join(' ');
  }
  function unstructured(w, level, content, prefix, skip) {
    Object.keys(content || {}).sort().forEach((field) => {
      const v = content[field];
      const path = `${prefix}.${field}`;
      if (skip.includes(path)) return;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        w.w(level, `${smartLabel(field)}:\n`);
        unstructured(w, level + 1, v, path, skip);
      } else if (Array.isArray(v)) {
        w.w(level, `${smartLabel(field)}:\n`);
        v.forEach((child) => {
          if (child && typeof child === 'object' && !Array.isArray(child)) unstructured(w, level + 1, child, path, skip);
          else w.w(level + 1, `${goValue(child)}\n`);
        });
      } else w.w(level, `${smartLabel(field)}:\t${goValue(v)}\n`);
    });
  }
  function describeGeneric(k, obj, e) {
    const w = new DW(), m = meta(obj);
    w.w(0, `Name:\t${m.name}\n`);
    w.w(0, `Namespace:\t${m.namespace || ''}\n`);
    w.labels('Labels', m.labels);
    w.annotations('Annotations', m.annotations);
    unstructured(w, 0, obj, '', ['.metadata.managedFields', '.metadata.name', '.metadata.namespace', '.metadata.labels', '.metadata.annotations']);
    w.events(eventsFor(k, obj), e);
    return w.toString();
  }
  K.describers = D;

  K.describeObject = function describeObject(k, obj) {
    const e = { age: (ts) => k.age(ts), now: k.now() };
    const fn = D[obj.kind];
    return fn ? fn(k, obj, e) : describeGeneric(k, obj, e);
  };

  async function runDescribe(k) {
    if (!k.args.length && !(k.flags.filename || []).length) throw K.raw(REQUIRED_RESOURCE('describe'));
    let objs = [], errors = [];
    if ((k.flags.filename || []).length) {
      const r = K.collect(k);
      objs = r.groups.flatMap((g) => g.objs);
      errors = r.errors;
    } else {
      const targets = K.parseTargets(k, k.args);
      const allNs = !!k.flags['all-namespaces'];
      targets.forEach(({ def, names }) => {
        if (!names.length) {
          objs.push(...k.list(def, { allNamespaces: allNs, labelSelector: k.flags.selector }));
          return;
        }
        names.forEach((name) => {
          const res = k.cluster.get(def.kind, def.namespaced === false ? null : k.namespace, name, k.opts());
          (res.warnings || []).forEach((w) => k.warn(w));
          if (res.ok) { objs.push(res.object); return; }
          if (res.status.reason === 'NotFound' && k.args.length === 2 && !k.args[0].includes('/') && !k.args[0].includes(',')) {
            const matches = k.list(def, {}).filter((o) => meta(o).name.startsWith(name));
            if (matches.length) { objs.push(...matches); return; }
          }
          errors.push(K.formatApiError(res.status));
        });
      });
      if (!objs.length && !errors.length) {
        const allNamespaced = targets.every((t) => t.def.namespaced !== false);
        k.err(allNamespaced && !allNs ? `No resources found in ${k.namespace} namespace.` : 'No resources found');
        return 0;
      }
    }
    const text = objs.map((o) => K.describeObject(k, o)).join('\n\n');
    if (text) k.print(text);
    errors.forEach((er) => k.printErr(er));
    return errors.length ? 1 : 0;
  }

  K.define('describe', {
    short: 'Show details of a specific resource or group of resources',
    long: `Show details of a specific resource or group of resources.

 Print a detailed description of the selected resources, including related resources such as events or controllers. You
may select a single object by name, all objects of that type, provide a name prefix, or label selector. For example:

        $ kubectl describe TYPE NAME_PREFIX

 will first check for an exact match on TYPE and NAME_PREFIX. If no such resource exists, it will output details for
every resource that has a name prefixed with NAME_PREFIX.

Use "kubectl api-resources" for a complete list of supported resources.`,
    example: `  # Describe a node
  kubectl describe nodes kubernetes-node-emt8.c.myproject.internal

  # Describe a pod
  kubectl describe pods/nginx

  # Describe a pod identified by type and name in "pod.json"
  kubectl describe -f pod.json

  # Describe all pods
  kubectl describe pods

  # Describe pods by label name=myLabel
  kubectl describe pods -l name=myLabel

  # Describe all pods managed by the 'frontend' replication controller
  # (rc-created pods get the name of the rc as a prefix in the pod name)
  kubectl describe pods frontend`,
    use: 'describe (-f FILENAME | TYPE [NAME_PREFIX | -l label] | TYPE/NAME)',
    flags: [
      FL.allNamespaces,
      F('chunk-size', 'int', 500, 'Return large lists in chunks rather than all at once. Pass 0 to disable. This flag is beta and may change in the future.'),
      FL.filename('containing the resource to describe'),
      FL.selector,
      F('show-events', 'bool', true, 'If true, display events related to the described object.'),
    ],
    run: runDescribe,
  });
})();
