/* controllers.js: scheduler, kubelet and controllers (owner: cluster). See docs/engine.md §3.4.
 * Split into IIFEs: 1. scheduler + kubelet, 2. workload controllers, 3. services/storage/namespaces/GC,
 * 4. jobs, cronjobs, autoscaling, metrics, policies. */

/* ---------- 1. scheduler and kubelet ---------- */
(function () {
  'use strict';

  var KS = globalThis.KubeSim;
  var U = KS.util;
  var C = KS._c;

  var KUBELET = 'kubelet';
  var SCHEDULER = 'default-scheduler';

  function iso(cluster, t) { return U.isoTime(t === undefined ? cluster.time : t); }
  function podKey(pod) { return pod.metadata.namespace + '/' + pod.metadata.name; }
  C.iso = iso;

  /* ---- scheduling helpers ---- */

  function tolerates(tols, taint) {
    return (tols || []).some(function (t) {
      if (t.effect && t.effect !== taint.effect) return false;
      if (t.operator === 'Exists') return !t.key || t.key === taint.key;
      return t.key === taint.key && (t.value || '') === (taint.value || '');
    });
  }
  C.tolerates = tolerates;

  function matchExpr(expr, labels, node) {
    var val = expr.key === 'metadata.name' && node ? node.metadata.name : labels[expr.key];
    var has = val !== undefined;
    switch (expr.operator) {
      case 'In': return has && (expr.values || []).indexOf(val) >= 0;
      case 'NotIn': return !has || (expr.values || []).indexOf(val) < 0;
      case 'Exists': return has;
      case 'DoesNotExist': return !has;
      case 'Gt': return has && parseInt(val, 10) > parseInt((expr.values || [])[0], 10);
      case 'Lt': return has && parseInt(val, 10) < parseInt((expr.values || [])[0], 10);
      default: return false;
    }
  }

  function nodeAffinityOk(pod, node) {
    var labels = node.metadata.labels || {};
    var sel = pod.spec.nodeSelector || {};
    for (var k in sel) if (labels[k] !== sel[k]) return false;
    var na = pod.spec.affinity && pod.spec.affinity.nodeAffinity;
    var req = na && na.requiredDuringSchedulingIgnoredDuringExecution;
    if (req && req.nodeSelectorTerms && req.nodeSelectorTerms.length) {
      return req.nodeSelectorTerms.some(function (term) {
        var exprs = (term.matchExpressions || []);
        var fields = (term.matchFields || []);
        if (!exprs.length && !fields.length) return false;
        return exprs.every(function (e) { return matchExpr(e, labels, null); }) && fields.every(function (e) { return matchExpr(e, {}, node); });
      });
    }
    return true;
  }
  C.nodeAffinityOk = nodeAffinityOk;

  function activePodsOnNode(cluster, nodeName) {
    return cluster._list('pods', null).filter(function (p) {
      return p.spec.nodeName === nodeName && p.status.phase !== 'Succeeded' && p.status.phase !== 'Failed';
    });
  }

  function termNamespaces(term, pod) { return term.namespaces && term.namespaces.length ? term.namespaces : [pod.metadata.namespace]; }

  function podAffinityViolation(cluster, pod, node, nodes) {
    var aff = pod.spec.affinity || {};
    var anti = aff.podAntiAffinity && aff.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution || [];
    var pro = aff.podAffinity && aff.podAffinity.requiredDuringSchedulingIgnoredDuringExecution || [];
    if (!anti.length && !pro.length) return null;
    var all = cluster._list('pods', null).filter(function (p) { return p.spec.nodeName && p !== pod && !p.metadata.deletionTimestamp && p.status.phase !== 'Succeeded' && p.status.phase !== 'Failed'; });
    function domainOf(n, key) { return (n.metadata.labels || {})[key]; }
    function nodeOf(name) { return nodes.filter(function (n) { return n.metadata.name === name; })[0]; }
    for (var i = 0; i < anti.length; i++) {
      var t = anti[i];
      var dom = domainOf(node, t.topologyKey);
      if (dom === undefined) continue;
      var nss = termNamespaces(t, pod);
      var clash = all.some(function (p) {
        var pn = nodeOf(p.spec.nodeName);
        return pn && nss.indexOf(p.metadata.namespace) >= 0 && domainOf(pn, t.topologyKey) === dom && U.matchLabels(t.labelSelector || {}, p.metadata.labels || {});
      });
      if (clash) return "node(s) didn't match pod anti-affinity rules";
    }
    for (var j = 0; j < pro.length; j++) {
      var a = pro[j];
      var d = domainOf(node, a.topologyKey);
      var nss2 = termNamespaces(a, pod);
      var matching = all.filter(function (p) { return nss2.indexOf(p.metadata.namespace) >= 0 && U.matchLabels(a.labelSelector || {}, p.metadata.labels || {}); });
      if (!matching.length && U.matchLabels(a.labelSelector || {}, pod.metadata.labels || {})) continue;
      if (d === undefined || !matching.some(function (p) { var pn = nodeOf(p.spec.nodeName); return pn && domainOf(pn, a.topologyKey) === d; })) return "node(s) didn't match pod affinity rules";
    }
    return null;
  }

  function topologySpreadViolation(cluster, pod, node, nodes) {
    var cons = (pod.spec.topologySpreadConstraints || []).filter(function (c) { return c.whenUnsatisfiable === 'DoNotSchedule'; });
    for (var i = 0; i < cons.length; i++) {
      var c = cons[i];
      var key = c.topologyKey;
      var counts = {};
      nodes.forEach(function (n) { var d = (n.metadata.labels || {})[key]; if (d !== undefined && counts[d] === undefined) counts[d] = 0; });
      cluster._list('pods', pod.metadata.namespace).forEach(function (p) {
        if (!p.spec.nodeName || p === pod || p.metadata.deletionTimestamp) return;
        if (!U.matchLabels(c.labelSelector || {}, p.metadata.labels || {})) return;
        var pn = nodes.filter(function (n) { return n.metadata.name === p.spec.nodeName; })[0];
        var d = pn && (pn.metadata.labels || {})[key];
        if (d !== undefined) counts[d] = (counts[d] || 0) + 1;
      });
      var dom = (node.metadata.labels || {})[key];
      if (dom === undefined) return "node(s) didn't match pod topology spread constraints (missing required label)";
      var min = Math.min.apply(null, Object.keys(counts).map(function (k) { return counts[k]; }));
      if ((counts[dom] || 0) + 1 - min > (c.maxSkew || 1)) return "node(s) didn't match pod topology spread constraints";
    }
    return null;
  }

  function podRequests(pod) {
    return { cpu: Math.round(C.podResource(pod, 'requests', 'cpu') * 1000), memory: C.podResource(pod, 'requests', 'memory') };
  }

  function filterNode(cluster, pod, node, nodes) {
    var spec = node.spec || {};
    var tols = pod.spec.tolerations || [];
    var ready = (node.status.conditions || []).some(function (c) { return c.type === 'Ready' && c.status === 'True'; });
    if (spec.unschedulable && !tolerates(tols, { key: 'node.kubernetes.io/unschedulable', effect: 'NoSchedule' })) return { reasons: ['node(s) were unschedulable'], fixable: false };
    var taints = (spec.taints || []).slice();
    if (!ready) taints.push({ key: 'node.kubernetes.io/not-ready', effect: 'NoSchedule' });
    for (var i = 0; i < taints.length; i++) {
      var t = taints[i];
      if ((t.effect === 'NoSchedule' || t.effect === 'NoExecute') && !tolerates(tols, t)) {
        return { reasons: ['node(s) had untolerated taint {' + t.key + ': ' + (t.value || '') + '}'], fixable: false };
      }
    }
    if (!nodeAffinityOk(pod, node)) return { reasons: ["node(s) didn't match Pod's node affinity/selector"], fixable: false };
    var pods = activePodsOnNode(cluster, node.metadata.name).filter(function (p) { return p !== pod; });
    var hostPorts = {};
    pods.forEach(function (p) { (p.spec.containers || []).forEach(function (c) { (c.ports || []).forEach(function (cp) { if (cp.hostPort) hostPorts[cp.hostPort + '/' + (cp.protocol || 'TCP')] = true; }); }); });
    var portClash = (pod.spec.containers || []).some(function (c) { return (c.ports || []).some(function (cp) { return cp.hostPort && hostPorts[cp.hostPort + '/' + (cp.protocol || 'TCP')]; }); });
    if (portClash) return { reasons: ["node(s) didn't have free ports for the requested pod ports"], fixable: false };
    var alloc = node.status.allocatable || {};
    var usedCpu = 0, usedMem = 0;
    pods.forEach(function (p) { var r = podRequests(p); usedCpu += r.cpu; usedMem += r.memory; });
    var want = podRequests(pod);
    var reasons = [];
    if (pods.length + 1 > parseInt(alloc.pods || '110', 10)) reasons.push('Too many pods');
    if (want.cpu > 0 && usedCpu + want.cpu > U.cpuMilli(alloc.cpu)) reasons.push('Insufficient cpu');
    if (want.memory > 0 && usedMem + want.memory > U.parseQuantity(alloc.memory)) reasons.push('Insufficient memory');
    if (reasons.length) return { reasons: reasons, fixable: true };
    var aff = podAffinityViolation(cluster, pod, node, nodes);
    if (aff) return { reasons: [aff], fixable: false };
    var tsc = topologySpreadViolation(cluster, pod, node, nodes);
    if (tsc) return { reasons: [tsc], fixable: false };
    return null;
  }

  function scoreNode(cluster, pod, node) {
    var score = 0;
    var pods = activePodsOnNode(cluster, node.metadata.name);
    var owner = (pod.metadata.ownerReferences || []).filter(function (r) { return r.controller; })[0];
    if (owner) score -= 100 * pods.filter(function (p) { return (p.metadata.ownerReferences || []).some(function (r) { return r.uid === owner.uid; }); }).length;
    var alloc = node.status.allocatable || {};
    var usedCpu = 0;
    pods.forEach(function (p) { usedCpu += podRequests(p).cpu; });
    score -= 10 * usedCpu / Math.max(1, U.cpuMilli(alloc.cpu));
    (node.spec.taints || []).forEach(function (t) { if (t.effect === 'PreferNoSchedule' && !tolerates(pod.spec.tolerations, t)) score -= 50; });
    var na = pod.spec.affinity && pod.spec.affinity.nodeAffinity;
    ((na && na.preferredDuringSchedulingIgnoredDuringExecution) || []).forEach(function (p) {
      var term = p.preference || {};
      if ((term.matchExpressions || []).every(function (e) { return matchExpr(e, node.metadata.labels || {}, null); })) score += (p.weight || 1);
    });
    var anti = pod.spec.affinity && pod.spec.affinity.podAntiAffinity;
    ((anti && anti.preferredDuringSchedulingIgnoredDuringExecution) || []).forEach(function (p) {
      var t = p.podAffinityTerm || {};
      if (pods.some(function (x) { return U.matchLabels(t.labelSelector || {}, x.metadata.labels || {}); })) score -= (p.weight || 1);
    });
    return score;
  }

  function setPodCondition(cluster, pod, type, status, reason, message) {
    pod.status.conditions = pod.status.conditions || [];
    var c = pod.status.conditions.filter(function (x) { return x.type === type; })[0];
    if (!c) {
      c = { type: type };
      pod.status.conditions.push(c);
    } else if (c.status === status && c.reason === reason && c.message === message) return false;
    var changedStatus = c.status !== status;
    c.lastProbeTime = null;
    if (changedStatus || !c.lastTransitionTime) c.lastTransitionTime = iso(cluster);
    c.observedGeneration = pod.metadata.generation || 1;
    c.status = status;
    if (reason) c.reason = reason; else delete c.reason;
    if (message) c.message = message; else delete c.message;
    return true;
  }
  C.setPodCondition = setPodCondition;

  var sched = { tried: Object.create(null) };

  function schedulePod(cluster, pod, nodes) {
    var claims = (pod.spec.volumes || []).filter(function (v) { return v.persistentVolumeClaim; });
    var pre = null;
    for (var i = 0; i < claims.length; i++) {
      var pvc = cluster._get('persistentvolumeclaims', pod.metadata.namespace, claims[i].persistentVolumeClaim.claimName);
      if (!pvc) { pre = 'persistentvolumeclaim "' + claims[i].persistentVolumeClaim.claimName + '" not found'; break; }
      if (pvc.metadata.deletionTimestamp) { pre = 'persistentvolumeclaim "' + pvc.metadata.name + '" is being deleted'; break; }
      if (pvc.status.phase !== 'Bound') {
        var sc = pvc.spec.storageClassName && cluster._get('storageclasses.storage.k8s.io', null, pvc.spec.storageClassName);
        if (sc && sc.volumeBindingMode === 'WaitForFirstConsumer') continue;
        pre = 'pod has unbound immediate PersistentVolumeClaims';
        break;
      }
    }
    var total = nodes.length;
    if (pre) return { error: '0/' + total + ' nodes are available: ' + pre + '. preemption: 0/' + total + ' nodes are available: ' + total + ' Preemption is not helpful for scheduling.' };
    if (pod.spec.schedulingGates && pod.spec.schedulingGates.length) return { gated: true };
    var feasible = [];
    var hist = {};
    var preempt = { notHelpful: 0, noVictims: 0 };
    nodes.forEach(function (n) {
      var r = filterNode(cluster, pod, n, nodes);
      if (!r) { feasible.push(n); return; }
      r.reasons.forEach(function (reason) { hist[reason] = (hist[reason] || 0) + 1; });
      if (r.fixable) preempt.noVictims++; else preempt.notHelpful++;
    });
    if (!feasible.length) {
      var parts = Object.keys(hist).map(function (k) { return hist[k] + ' ' + k; }).sort();
      var pparts = [];
      if (preempt.notHelpful) pparts.push(preempt.notHelpful + ' Preemption is not helpful for scheduling');
      if (preempt.noVictims) pparts.push(preempt.noVictims + ' No preemption victims found for incoming pod');
      return { error: '0/' + total + ' nodes are available: ' + parts.join(', ') + '. preemption: 0/' + total + ' nodes are available: ' + pparts.sort().join(', ') + '.' };
    }
    var best = null, bestScore = -Infinity;
    feasible.forEach(function (n) {
      var s = scoreNode(cluster, pod, n) + cluster.rng.next() * 0.01;
      if (s > bestScore) { bestScore = s; best = n; }
    });
    return { node: best };
  }

  function schedulerController(cluster) {
    var nodes = null;
    cluster._list('pods', null).forEach(function (pod) {
      if (pod.spec.nodeName || pod.metadata.deletionTimestamp) return;
      if (pod.spec.schedulerName && pod.spec.schedulerName !== SCHEDULER) return;
      var uid = pod.metadata.uid;
      var st = sched.tried[uid] || (sched.tried[uid] = { next: Date.parse(pod.metadata.creationTimestamp) + 300, lastMsg: null, lastEventAt: 0 });
      if (cluster.time < st.next) return;
      nodes = nodes || cluster._list('nodes', null);
      var r = schedulePod(cluster, pod, nodes);
      if (r.gated) {
        if (setPodCondition(cluster, pod, 'PodScheduled', 'False', 'SchedulingGated', 'Scheduling is blocked due to non-empty scheduling gates')) cluster._modified(pod);
        st.next = cluster.time + 1000;
        return;
      }
      if (r.error) {
        st.next = cluster.time + 1000;
        var changed = setPodCondition(cluster, pod, 'PodScheduled', 'False', 'Unschedulable', r.error);
        if (changed) cluster._modified(pod);
        if (r.error !== st.lastMsg || cluster.time - st.lastEventAt >= 30000) {
          cluster.recordEvent(pod, 'Warning', 'FailedScheduling', r.error, SCHEDULER);
          st.lastMsg = r.error;
          st.lastEventAt = cluster.time;
        }
        return;
      }
      delete sched.tried[uid];
      bindPod(cluster, pod, r.node.metadata.name);
    });
  }

  function bindPod(cluster, pod, nodeName) {
    pod.spec.nodeName = nodeName;
    setPodCondition(cluster, pod, 'PodScheduled', 'True');
    cluster._modified(pod);
    cluster.recordEvent(pod, 'Normal', 'Scheduled', 'Successfully assigned ' + pod.metadata.namespace + '/' + pod.metadata.name + ' to ' + nodeName, SCHEDULER);
    (pod.spec.volumes || []).forEach(function (v) {
      if (!v.persistentVolumeClaim) return;
      var pvc = cluster._get('persistentvolumeclaims', pod.metadata.namespace, v.persistentVolumeClaim.claimName);
      if (pvc && pvc.status.phase !== 'Bound') {
        pvc.metadata.annotations = pvc.metadata.annotations || {};
        if (!pvc.metadata.annotations['volume.kubernetes.io/selected-node']) {
          pvc.metadata.annotations['volume.kubernetes.io/selected-node'] = nodeName;
          cluster._modified(pvc);
        }
      }
    });
  }
  C.bindPod = bindPod;

  /* ---- kubelet ---- */

  function podRuntime(cluster, pod) {
    var uid = pod.metadata.uid;
    var rt = cluster.runtime.pods[uid];
    if (!rt) {
      rt = cluster.runtime.pods[uid] = {
        uid: uid, ns: pod.metadata.namespace, name: pod.metadata.name, node: pod.spec.nodeName,
        stage: 'new', containers: Object.create(null), emptyDirs: {}, logListeners: [], nextSync: 0, mountWarned: {}, firstSeen: cluster.time,
      };
    }
    return rt;
  }
  C.podRuntime = podRuntime;

  function containerSpecs(pod) {
    var list = [];
    (pod.spec.initContainers || []).forEach(function (c) { list.push({ spec: c, init: true, sidecar: c.restartPolicy === 'Always' }); });
    (pod.spec.containers || []).forEach(function (c) { list.push({ spec: c, init: false, sidecar: false }); });
    return list;
  }

  function newContainer(cluster, pod, rt, entry) {
    var c = {
      name: entry.spec.name, spec: entry.spec, init: entry.init, sidecar: entry.sidecar,
      state: 'waiting', reason: 'ContainerCreating', message: undefined, stage: 'pull', restartCount: 0, backoffMs: 0, lastRestart: 0,
      logs: [], prevLogs: null, partial: { stdout: '', stderr: '' }, ready: false, started: false, everStarted: false,
      probes: {}, cpuEvents: [], lastTerminated: null, nextAction: 0, imageRef: entry.spec.image,
    };
    rt.containers[c.name] = c;
    return c;
  }

  function fieldPathOf(c) { return (c.init ? 'spec.initContainers{' : 'spec.containers{') + c.name + '}'; }

  function ev(cluster, pod, c, type, reason, message) {
    return cluster.recordEvent(pod, type, reason, message, KUBELET, { fieldPath: c ? fieldPathOf(c) : undefined, host: pod.spec.nodeName });
  }
  C.kubeletEvent = ev;

  function nodeRuntime(cluster, name) {
    var n = cluster.runtime.nodes[name];
    if (!n) n = cluster.runtime.nodes[name] = { name: name, images: {}, fs: new C.MemFS(cluster.time), pulls: {} };
    n.pulls = n.pulls || {};
    return n;
  }

  function allocatePodIP(cluster, pod) {
    if (pod.spec.hostNetwork) {
      var node = cluster._get('nodes', null, pod.spec.nodeName);
      return node ? node.status.addresses[0].address : '192.168.49.2';
    }
    var n = nodeRuntime(cluster, pod.spec.nodeName);
    var nodeObj = cluster._get('nodes', null, pod.spec.nodeName);
    var cidr = nodeObj && nodeObj.spec.podCIDR ? nodeObj.spec.podCIDR.replace(/0\/24$/, '') : '10.244.0.';
    n.nextIP = n.nextIP || 2;
    var used = {};
    cluster._list('pods', null).forEach(function (p) { if (p.status && p.status.podIP) used[p.status.podIP] = true; });
    for (var i = 0; i < 250; i++) {
      var ip = cidr + n.nextIP;
      n.nextIP = n.nextIP >= 254 ? 2 : n.nextIP + 1;
      if (!used[ip]) return ip;
    }
    return cidr + '250';
  }

  var PULL_ERR_EVENT = { 'not-found': 1, 'unknown-tag': 1 };

  function shortSize(bytes) { return bytes; }

  function stepPull(cluster, pod, rt, c) {
    var node = nodeRuntime(cluster, pod.spec.nodeName);
    var image = c.spec.image;
    var resolved = KS.images.resolve(image);
    if (resolved.error === 'invalid-name') {
      if (c.reason !== 'InvalidImageName') {
        c.reason = 'InvalidImageName';
        c.message = 'Failed to apply default image tag "' + image + '": couldn\'t parse image name "' + image + '": ' + resolved.message;
        ev(cluster, pod, c, 'Warning', 'InspectFailed', c.message);
        ev(cluster, pod, c, 'Warning', 'Failed', 'Error: InvalidImageName');
        return true;
      }
      return false;
    }
    var policy = c.spec.imagePullPolicy || 'IfNotPresent';
    var present = !resolved.error && node.images[resolved.ref];
    if (c.pullUntil) {
      if (cluster.time < c.pullUntil) return false;
      c.pullUntil = 0;
      if (c.pullError) {
        var msg = c.pullError;
        c.pullError = null;
        c.reason = 'ErrImagePull';
        c.message = msg;
        ev(cluster, pod, c, 'Warning', 'Failed', 'Failed to pull image "' + image + '": ' + msg);
        ev(cluster, pod, c, 'Warning', 'Failed', 'Error: ErrImagePull');
        c.pullBackoffMs = c.pullBackoffMs ? Math.min(c.pullBackoffMs * 2, 300000) : 10000;
        c.nextAction = cluster.time + Math.min(1500, c.pullBackoffMs);
        c.inPullBackoff = true;
        return true;
      }
      var took = c.pullTook;
      node.images[resolved.ref] = { ref: resolved.ref, repo: resolved.repo, tag: resolved.tag, digest: resolved.digest, size: resolved.sizeBytes, pulledAt: cluster.time };
      ev(cluster, pod, c, 'Normal', 'Pulled', 'Successfully pulled image "' + image + '" in ' + (took / 1000).toFixed(3).replace(/0+$/, '').replace(/\.$/, '') + 's (' + (c.pullWaited / 1000).toFixed(3).replace(/0+$/, '').replace(/\.$/, '') + 's including waiting). Image size: ' + shortSize(resolved.sizeBytes) + ' bytes.');
      c.pullBackoffMs = 0;
      c.resolved = resolved;
      c.stage = 'create';
      return true;
    }
    if (c.inPullBackoff) {
      if (cluster.time < c.nextAction) return false;
      if (c.reason === 'ErrImagePull') {
        c.reason = 'ImagePullBackOff';
        c.message = 'Back-off pulling image "' + image + '": ErrImagePull: ' + c.message;
        ev(cluster, pod, c, 'Normal', 'BackOff', 'Back-off pulling image "' + image + '"');
        ev(cluster, pod, c, 'Warning', 'Failed', 'Error: ImagePullBackOff');
        c.nextAction = cluster.time + c.pullBackoffMs;
        return true;
      }
      c.inPullBackoff = false;
    }
    if (policy === 'Never' && !present) {
      if (c.reason !== 'ErrImageNeverPull') {
        c.reason = 'ErrImageNeverPull';
        c.message = 'Container image "' + image + '" is not present with pull policy of Never';
        ev(cluster, pod, c, 'Warning', 'ErrImageNeverPull', c.message);
        ev(cluster, pod, c, 'Warning', 'Failed', 'Error: ErrImageNeverPull');
        return true;
      }
      return false;
    }
    if (present && policy !== 'Always') {
      ev(cluster, pod, c, 'Normal', 'Pulled', 'Container image "' + image + '" already present on machine');
      c.resolved = resolved;
      c.stage = 'create';
      return true;
    }
    ev(cluster, pod, c, 'Normal', 'Pulling', 'Pulling image "' + image + '"');
    var dur;
    if (resolved.error) {
      dur = 600 + cluster.rng.int(900);
      c.pullError = resolved.message;
    } else if (present) {
      dur = 500 + cluster.rng.int(500);
    } else {
      var inflight = node.pulls[resolved.ref];
      dur = Math.min(6000, 1600 + resolved.sizeBytes / 1e6 * 9 + cluster.rng.int(800));
      if (inflight && inflight > cluster.time) dur = inflight - cluster.time + 50;
      node.pulls[resolved.ref] = cluster.time + dur;
    }
    c.pullUntil = cluster.time + dur;
    c.pullTook = dur;
    c.pullWaited = dur + cluster.rng.int(40);
    c.reason = c.reason === 'ImagePullBackOff' || c.reason === 'ErrImagePull' ? c.reason : 'ContainerCreating';
    return true;
  }

  /* environment */

  function expandRefs(s, env) {
    return String(s).replace(/\$\$\(|\$\(([A-Za-z_][A-Za-z0-9_.-]*)\)/g, function (m, name) {
      if (m === '$$(') return '$(';
      return env[name] !== undefined ? env[name] : m;
    });
  }

  function serviceEnv(cluster, ns) {
    var env = {};
    var add = function (svc) {
      if (!svc.spec.clusterIP || svc.spec.clusterIP === 'None' || svc.spec.type === 'ExternalName') return;
      var n = svc.metadata.name.toUpperCase().replace(/-/g, '_');
      var ip = svc.spec.clusterIP;
      var ports = svc.spec.ports || [];
      if (!ports.length) return;
      env[n + '_SERVICE_HOST'] = ip;
      env[n + '_SERVICE_PORT'] = String(ports[0].port);
      ports.forEach(function (p) { if (p.name) env[n + '_SERVICE_PORT_' + p.name.toUpperCase().replace(/-/g, '_')] = String(p.port); });
      var proto = (ports[0].protocol || 'TCP').toLowerCase();
      env[n + '_PORT'] = proto + '://' + ip + ':' + ports[0].port;
      ports.forEach(function (p) {
        var pr = (p.protocol || 'TCP');
        var k = n + '_PORT_' + p.port + '_' + pr;
        env[k] = pr.toLowerCase() + '://' + ip + ':' + p.port;
        env[k + '_PROTO'] = pr.toLowerCase();
        env[k + '_PORT'] = String(p.port);
        env[k + '_ADDR'] = ip;
      });
    };
    cluster._list('services', ns).forEach(add);
    return env;
  }

  // Returns { env } or { error: message } (CreateContainerConfigError).
  function buildEnv(cluster, pod, c, resolved) {
    var ns = pod.metadata.namespace;
    var env = {};
    var imageEnv = KS.images.env(resolved);
    Object.keys(imageEnv).forEach(function (k) { env[k] = imageEnv[k]; });
    env.HOSTNAME = pod.spec.hostname || pod.metadata.name;
    var user = c.user || { uid: 0, name: 'root' };
    env.HOME = user.uid === 0 ? '/root' : (resolved.def.user && resolved.def.user.uid === user.uid ? '/home/' + resolved.def.user.name : '/');
    if (pod.spec.enableServiceLinks !== false) Object.assign(env, serviceEnv(cluster, ns));
    var kube = cluster._get('services', 'default', 'kubernetes');
    if (kube) {
      env.KUBERNETES_SERVICE_HOST = kube.spec.clusterIP;
      env.KUBERNETES_SERVICE_PORT = '443';
      env.KUBERNETES_SERVICE_PORT_HTTPS = '443';
      env.KUBERNETES_PORT = 'tcp://' + kube.spec.clusterIP + ':443';
      env.KUBERNETES_PORT_443_TCP = 'tcp://' + kube.spec.clusterIP + ':443';
      env.KUBERNETES_PORT_443_TCP_PROTO = 'tcp';
      env.KUBERNETES_PORT_443_TCP_PORT = '443';
      env.KUBERNETES_PORT_443_TCP_ADDR = kube.spec.clusterIP;
    }
    var spec = c.spec;
    var froms = spec.envFrom || [];
    for (var i = 0; i < froms.length; i++) {
      var f = froms[i];
      var ref = f.configMapRef || f.secretRef;
      if (!ref) continue;
      var isSecret = !!f.secretRef;
      var obj = cluster._get(isSecret ? 'secrets' : 'configmaps', ns, ref.name);
      if (!obj) {
        if (ref.optional) continue;
        return { error: (isSecret ? 'secret' : 'configmap') + ' "' + ref.name + '" not found' };
      }
      var data = obj.data || {};
      Object.keys(data).forEach(function (k) { env[(f.prefix || '') + k] = isSecret ? U.b64decode(data[k]) : data[k]; });
    }
    var list = spec.env || [];
    for (var j = 0; j < list.length; j++) {
      var e = list[j];
      if (e.valueFrom) {
        var vf = e.valueFrom;
        if (vf.configMapKeyRef || vf.secretKeyRef) {
          var kr = vf.configMapKeyRef || vf.secretKeyRef;
          var sec = !!vf.secretKeyRef;
          var o = cluster._get(sec ? 'secrets' : 'configmaps', ns, kr.name);
          if (!o) { if (kr.optional) continue; return { error: (sec ? 'secret' : 'configmap') + ' "' + kr.name + '" not found' }; }
          var d = o.data || {};
          if (d[kr.key] === undefined) { if (kr.optional) continue; return { error: "couldn't find key " + kr.key + ' in ' + (sec ? 'Secret' : 'ConfigMap') + ' ' + ns + '/' + kr.name }; }
          env[e.name] = sec ? U.b64decode(d[kr.key]) : d[kr.key];
        } else if (vf.fieldRef) {
          env[e.name] = C.fieldValue(pod, vf.fieldRef.fieldPath);
        } else if (vf.resourceFieldRef) {
          env[e.name] = C.resourceValue(pod, vf.resourceFieldRef, c.name);
        }
      } else {
        env[e.name] = expandRefs(e.value === undefined || e.value === null ? '' : e.value, env);
      }
    }
    return { env: env };
  }

  function containerUser(pod, c, resolved) {
    var sc = c.spec.securityContext || {};
    var psc = pod.spec.securityContext || {};
    var imgUser = resolved.def.user || { uid: 0, gid: 0, name: 'root' };
    var uid = sc.runAsUser !== undefined ? sc.runAsUser : psc.runAsUser !== undefined ? psc.runAsUser : imgUser.uid;
    var gid = sc.runAsGroup !== undefined ? sc.runAsGroup : psc.runAsGroup !== undefined ? psc.runAsGroup : (uid === imgUser.uid ? imgUser.gid || 0 : 0);
    var name = uid === 0 ? 'root' : uid === imgUser.uid ? imgUser.name : (uid === 101 && /nginx/.test(resolved.repo) ? 'nginx' : String(uid));
    var runAsNonRoot = sc.runAsNonRoot !== undefined ? sc.runAsNonRoot : psc.runAsNonRoot;
    return { uid: uid, gid: gid, name: name, group: imgUser.group, runAsNonRoot: !!runAsNonRoot };
  }

  function makeRt(cluster, pod, rtPod, c) {
    var program = null;
    var def = c.resolved.def;
    var rt = {
      cluster: cluster, fs: c.fs, env: c.env, hostname: c.hostname, user: c.user, argv: c.argv, workingDir: c.workingDir,
      imageInfo: c.resolved.info, podIP: rtPod.ip || (pod.status && pod.status.podIP), network: cluster.network,
      source: { kind: 'pod', namespace: pod.metadata.namespace, pod: pod.metadata.name, container: c.name },
      runtimeState: c.runtimeState, pod: pod, containerName: c.name,
      capNetBind: !!(c.spec.securityContext && c.spec.securityContext.capabilities && (c.spec.securityContext.capabilities.add || []).indexOf('NET_BIND_SERVICE') >= 0),
      now: function () { return cluster.time; },
      random: function () { return cluster.rng.next(); },
      log: function (line, stream) { C.pushLog(cluster, rtPod, c, line, stream || 'stdout', cluster.time); },
      write: function (text, stream, at) { C.writeLog(cluster, rtPod, c, text, stream, at === undefined ? cluster.time : Math.min(at, cluster.time)); c.partialAt = cluster.time; },
      exit: function (code) { c.exitRequest = { code: code === undefined ? 0 : code }; },
      cpu: function (ms) { c.cpuEvents.push({ t: cluster.time, ms: ms }); },
      listening: function (port) { return !!(c.program && c.program.listening && c.program.listening(port, rt)); },
      has: function (name) { return KS.images.hasCommand(def, name) || (def.shells || []).indexOf(name) >= 0; },
      bin: function (name) {
        if ((def.shells || []).indexOf(name) >= 0) return shellBin;
        return def.bins && def.bins[name] || null;
      },
      serverFor: function (argv) {
        var base = String(argv[0] || '').replace(/^.*\//, '');
        var fn = def.servers && def.servers[base];
        if (!fn) return null;
        var spec = fn(argv.slice(1), rt);
        if (!spec) return null;
        return spec.kind ? spec : KS.images.makeServer(spec);
      },
      clock: function () { return cluster.time; },
      memory: function () {},
      cpuDemand: function () {},
      trap: function () {},
      spawn: function () {},
    };
    void program;
    return rt;
  }

  function* shellBin(args) {
    var ci = args.indexOf('-c');
    if (ci >= 0) {
      yield* this.execList(KS.images.shell.parse(args[ci + 1] || ''));
      return { code: this.status };
    }
    return { code: 0 };
  }

  function stepCreate(cluster, pod, rtPod, c) {
    if (cluster.time < c.nextAction) return false;
    var resolved = c.resolved;
    c.user = containerUser(pod, c, resolved);
    if (c.user.runAsNonRoot && c.user.uid === 0) {
      var sc = c.spec.securityContext || {}, psc = pod.spec.securityContext || {};
      var explicit = sc.runAsUser !== undefined || psc.runAsUser !== undefined;
      return configError(cluster, pod, c, explicit ? "container's runAsUser breaks non-root policy (pod: \"" + pod.metadata.name + '_' + pod.metadata.namespace + '(' + pod.metadata.uid + ')", container: ' + c.name + ')'
        : 'container has runAsNonRoot and image will run as root (pod: "' + pod.metadata.name + '_' + pod.metadata.namespace + '(' + pod.metadata.uid + ')", container: ' + c.name + ')');
    }
    var envRes = buildEnv(cluster, pod, c, resolved);
    if (envRes.error) return configError(cluster, pod, c, envRes.error);
    c.env = envRes.env;
    c.hostname = pod.spec.hostname || pod.metadata.name;
    c.workingDir = c.spec.workingDir || resolved.def.workingDir || '/';
    var fsRes = C.buildContainerFs(cluster, pod, rtPod, c);
    if (fsRes.error) return configError(cluster, pod, c, fsRes.error, 'CreateContainerError');
    c.fs = fsRes.fs;
    var argv = KS.images.effectiveArgv(resolved.def, c.spec).map(function (a) { return expandRefs(a, c.env); });
    c.argv = argv;
    c.runtimeState = {};
    c.instanceId = U.hexDigest(pod.metadata.uid + c.name + c.restartCount + cluster.time, 64);
    c.containerID = C.runtimeInfo(cluster).scheme + c.instanceId;
    c.rt = makeRt(cluster, pod, rtPod, c);
    var program;
    try {
      program = KS.images.createProgram(resolved, argv, c.rt);
    } catch (e) {
      program = { kind: 'error', reason: 'ContainerCannotRun', message: String(e && e.message || e), exitCode: 128 };
    }
    if (c.configErrorShown) c.configErrorShown = false;
    ev(cluster, pod, c, 'Normal', 'Created', 'Created container: ' + c.name);
    if (program.kind === 'error') {
      ev(cluster, pod, c, 'Warning', 'Failed', 'Error: failed to start container "' + c.name + '": Error response from daemon: ' + program.message);
      c.everStarted = true;
      terminate(cluster, pod, rtPod, c, program.exitCode, program.reason, program.message, true);
      c.reason = 'RunContainerError';
      c.message = 'failed to start container "' + c.instanceId + '": Error response from daemon: ' + program.message;
      return true;
    }
    c.program = program;
    c.state = 'running';
    c.reason = undefined;
    c.message = undefined;
    c.startedAt = cluster.time;
    c.everStarted = true;
    c.exitRequest = null;
    c.ready = false;
    c.started = !c.spec.startupProbe;
    c.probes = {};
    c.stage = 'running';
    c.cpuEvents = [];
    try { program.start(c.rt); } catch (e2) { C.pushLog(cluster, rtPod, c, String(e2 && e2.message || e2), 'stderr'); c.exitRequest = { code: 1 }; }
    ev(cluster, pod, c, 'Normal', 'Started', 'Started container ' + c.name);
    var limit = c.spec.resources && c.spec.resources.limits && c.spec.resources.limits.memory;
    if (limit && U.parseQuantity(limit) < 6 * 1048576) {
      c.exitRequest = { code: 137, reason: 'OOMKilled' };
    }
    return true;
  }

  function configError(cluster, pod, c, message, reason) {
    reason = reason || 'CreateContainerConfigError';
    var first = c.reason !== reason || c.message !== message;
    c.reason = reason;
    c.message = message;
    if (first || cluster.time - (c.configEventAt || 0) >= 10000) {
      ev(cluster, pod, c, 'Warning', 'Failed', 'Error: ' + message);
      c.configEventAt = cluster.time;
    }
    c.nextAction = cluster.time + 2000;
    return first;
  }

  function terminate(cluster, pod, rtPod, c, code, reason, message, cannotRun) {
    ['stdout', 'stderr'].forEach(function (s) {
      if (c.partial[s]) { C.pushLog(cluster, rtPod, c, c.partial[s], s, cluster.time); c.partial[s] = ''; }
    });
    c.state = 'terminated';
    c.exitCode = code;
    c.finishedAt = cluster.time;
    c.termReason = reason || (code === 0 ? 'Completed' : 'Error');
    c.termMessage = message;
    if (cannotRun) c.startedAt = cluster.time;
    c.lastTerminated = {
      containerID: c.containerID, exitCode: code, finishedAt: iso(cluster), reason: c.termReason, startedAt: iso(cluster, c.startedAt || cluster.time),
    };
    if (message) c.lastTerminated.message = message;
    c.ready = false;
    c.program = c.program && c.program.kind !== 'error' ? c.program : null;
    c.stage = 'exited';
    c.exitedAt = cluster.time;
  }

  function shouldRestart(pod, c) {
    if (c.sidecar) return true;
    var policy = pod.spec.restartPolicy || 'Always';
    if (c.init) return policy !== 'Never' && c.exitCode !== 0;
    if (policy === 'Always') return true;
    if (policy === 'OnFailure') return c.exitCode !== 0;
    return false;
  }

  function stepExited(cluster, pod, rtPod, c) {
    if (pod.metadata.deletionTimestamp) return false;
    if (!shouldRestart(pod, c)) return false;
    var ranFor = (c.exitedAt || cluster.time) - (c.startedAt || 0);
    if (ranFor > 600000) c.backoffMs = 0;
    if (!c.restartAt) {
      if (c.backoffMs === 0) {
        c.restartAt = cluster.time;
        c.backoffMs = 10000;
      } else {
        c.restartAt = Math.max(cluster.time, c.lastRestart + c.backoffMs);
        if (c.restartAt > cluster.time) {
          c.reason = 'CrashLoopBackOff';
          c.message = 'back-off ' + U.age(c.backoffMs) + ' restarting failed container=' + c.name + ' pod=' + pod.metadata.name + '_' + pod.metadata.namespace + '(' + pod.metadata.uid + ')';
          c.crashWaiting = true;
          ev(cluster, pod, c, 'Warning', 'BackOff', 'Back-off restarting failed container ' + c.name + ' in pod ' + pod.metadata.name + '_' + pod.metadata.namespace + '(' + pod.metadata.uid + ')');
          c.nextBackoffEvent = cluster.time + 10000;
          return true;
        }
      }
    }
    if (cluster.time < c.restartAt) {
      if (c.crashWaiting && cluster.time >= c.nextBackoffEvent) {
        ev(cluster, pod, c, 'Warning', 'BackOff', 'Back-off restarting failed container ' + c.name + ' in pod ' + pod.metadata.name + '_' + pod.metadata.namespace + '(' + pod.metadata.uid + ')');
        c.nextBackoffEvent = cluster.time + 10000;
      }
      return false;
    }
    if (c.lastRestart && c.restartAt !== c.lastRestart + 0 && c.crashWaiting) c.backoffMs = Math.min(c.backoffMs * 2, 300000);
    c.lastRestart = cluster.time;
    c.restartAt = 0;
    c.crashWaiting = false;
    c.restartCount += 1;
    c.prevLogs = c.logs;
    c.logs = [];
    c.partial = { stdout: '', stderr: '' };
    c.state = 'waiting';
    c.reason = c.reason === 'RunContainerError' ? 'RunContainerError' : 'ContainerCreating';
    c.stage = 'create';
    c.nextAction = 0;
    var policy = c.spec.imagePullPolicy || 'IfNotPresent';
    if (policy === 'Always') c.stage = 'pull';
    else ev(cluster, pod, c, 'Normal', 'Pulled', 'Container image "' + c.spec.image + '" already present on machine');
    return true;
  }

  /* probes */

  function resolvePort(c, port) {
    if (typeof port === 'number') return port;
    if (/^\d+$/.test(String(port))) return parseInt(port, 10);
    var hit = (c.spec.ports || []).filter(function (p) { return p.name === port; })[0];
    return hit ? hit.containerPort : NaN;
  }

  function runProbe(cluster, pod, rtPod, c, probe) {
    var ip = pod.status.podIP;
    if (probe.httpGet) {
      var hg = probe.httpGet;
      var port = resolvePort(c, hg.port);
      var scheme = (hg.scheme || 'HTTP').toLowerCase();
      var url = scheme + '://' + (hg.host || ip) + ':' + port + (hg.path || '/');
      var target = probeTarget(rtPod, port);
      if (!target) return { ok: false, msg: 'Get "' + url + '": dial tcp ' + ip + ':' + port + ': connect: connection refused' };
      var headers = { 'User-Agent': 'kube-probe/' + KS.versions.kubernetes.replace(/^v(\d+\.\d+).*$/, '$1'), Accept: '*/*' };
      (hg.httpHeaders || []).forEach(function (h) { headers[h.name] = h.value; });
      var res;
      try { res = target.program.http({ method: 'GET', path: hg.path || '/', port: port, host: ip + ':' + port, headers: headers, clientIP: pod.status.hostIP || '192.168.49.2', probe: true }, target.rt); } catch (e) { res = { status: 500 }; }
      if (!res || res.reset) return { ok: false, msg: 'Get "' + url + '": EOF' };
      if (res.ms && res.ms > (probe.timeoutSeconds || 1) * 1000) return { ok: false, msg: 'Get "' + url + '": context deadline exceeded (Client.Timeout exceeded while awaiting headers)' };
      if (res.status >= 200 && res.status < 400) return { ok: true };
      return { ok: false, msg: 'HTTP probe failed with statuscode: ' + res.status };
    }
    if (probe.tcpSocket) {
      var p2 = resolvePort(c, probe.tcpSocket.port);
      if (probeTarget(rtPod, p2)) return { ok: true };
      return { ok: false, msg: 'dial tcp ' + ip + ':' + p2 + ': connect: connection refused' };
    }
    if (probe.grpc) {
      if (probeTarget(rtPod, probe.grpc.port)) return { ok: true };
      return { ok: false, msg: 'timeout: failed to connect service ":' + probe.grpc.port + '" within 1s: context deadline exceeded' };
    }
    if (probe.exec) return execInContainer(cluster, pod, rtPod, c, probe.exec.command || []);
    return { ok: true };
  }

  function probeTarget(rtPod, port) {
    var names = Object.keys(rtPod.containers);
    for (var i = 0; i < names.length; i++) {
      var x = rtPod.containers[names[i]];
      if (x.state === 'running' && x.program && x.program.listening && x.program.listening(port, x.rt)) return x;
    }
    return null;
  }

  // Runs a command to completion inside a running container (exec probes, preStop hooks).
  function execInContainer(cluster, pod, rtPod, c, argv) {
    if (!argv.length) return { ok: false, msg: '' };
    var out = '';
    var rt = Object.create(c.rt);
    rt.stdout = function (t) { out += t; };
    rt.stderr = function (t) { out += t; };
    rt.serverFor = function () { return null; };
    var base = String(argv[0]).replace(/^.*\//, '');
    if (!c.rt.has(base) && (c.resolved.def.shells || []).indexOf(base) < 0) {
      return { ok: false, msg: 'OCI runtime exec failed: exec failed: unable to start container process: exec: "' + argv[0] + '": executable file not found in $PATH: unknown', code: 126 };
    }
    var interp = new KS.images.shell.Interp(rt, { flavor: c.resolved.def.shellFlavor || 'ash', shellName: 'sh' });
    interp.write = function (t) { out += t; };
    interp.writeErr = function (t) { out += t; };
    var script;
    if ((c.resolved.def.shells || []).indexOf(base) >= 0 && argv[1] === '-c') script = argv[2] || '';
    else script = argv.map(function (a) { return /^[A-Za-z0-9_\-./=:,@%+]+$/.test(a) ? a : "'" + String(a).replace(/'/g, "'\\''") + "'"; }).join(' ');
    try {
      var gen = interp.run(KS.images.shell.parse(script));
      var steps = 0, r;
      do { r = gen.next(); steps++; } while (!r.done && steps < 5000 && !(r.value && r.value.forever));
    } catch (e) {
      out += String(e && e.message || e);
      interp.status = 1;
    }
    return { ok: interp.status === 0, msg: out.replace(/\n+$/, ''), code: interp.status, output: out };
  }
  C.execInContainer = execInContainer;

  function probeState(c, kind, probe) {
    var st = c.probes[kind];
    if (!st) st = c.probes[kind] = { next: c.startedAt + (probe.initialDelaySeconds || 0) * 1000, ok: 0, fail: 0, result: null };
    return st;
  }

  function stepProbes(cluster, pod, rtPod, c) {
    var changed = false;
    var spec = c.spec;
    var kinds = [];
    if (spec.startupProbe && !c.started) kinds.push('startup');
    else {
      if (spec.livenessProbe) kinds.push('liveness');
      if (spec.readinessProbe) kinds.push('readiness');
    }
    if (!spec.readinessProbe && c.started && !c.ready && !c.init) { c.ready = true; c.readySince = cluster.time; changed = true; }
    if (!spec.readinessProbe && c.started && !c.ready && c.sidecar) { c.ready = true; changed = true; }
    for (var i = 0; i < kinds.length; i++) {
      var kind = kinds[i];
      var probe = spec[kind + 'Probe'];
      var st = probeState(c, kind, probe);
      if (cluster.time < st.next) continue;
      st.next = cluster.time + (probe.periodSeconds || 10) * 1000;
      var r = runProbe(cluster, pod, rtPod, c, probe);
      var label = kind === 'startup' ? 'Startup' : kind === 'liveness' ? 'Liveness' : 'Readiness';
      if (r.ok) {
        st.ok++; st.fail = 0;
        if (kind === 'readiness' && !c.ready && st.ok >= (probe.successThreshold || 1)) { c.ready = true; c.readySince = cluster.time; c.readinessFailures = 0; changed = true; }
        if (kind === 'startup' && !c.started) { c.started = true; changed = true; }
      } else {
        st.fail++; st.ok = 0;
        ev(cluster, pod, c, 'Warning', 'Unhealthy', label + ' probe failed: ' + r.msg);
        if (kind === 'readiness') {
          c.readinessFailures = st.fail;
          if (c.ready && st.fail >= (probe.failureThreshold || 3)) { c.ready = false; changed = true; }
        } else if (st.fail >= (probe.failureThreshold || 3)) {
          ev(cluster, pod, c, 'Normal', 'Killing', 'Container ' + c.name + ' failed ' + kind + ' probe, will be restarted');
          stopContainer(cluster, pod, rtPod, c, Math.min((pod.spec.terminationGracePeriodSeconds || 30) * 1000, c.program && c.program.stopMs !== undefined ? c.program.stopMs : 1000));
          return true;
        }
      }
    }
    return changed;
  }

  function stopContainer(cluster, pod, rtPod, c, delayMs) {
    if (c.stopping) return;
    c.stopping = true;
    c.ready = false;
    if (c.program && c.program.onStop) { try { c.program.onStop(c.rt); } catch (e) { /* ignore */ } }
    var pre = c.spec.lifecycle && c.spec.lifecycle.preStop;
    var extra = 0;
    if (pre && pre.sleep) extra = (pre.sleep.seconds || 0) * 1000;
    if (pre && pre.exec) {
      var m = /sleep\s+(\d+)/.exec((pre.exec.command || []).join(' '));
      if (m) extra = parseInt(m[1], 10) * 1000;
      else execInContainer(cluster, pod, rtPod, c, pre.exec.command || []);
    }
    var grace = (pod.metadata.deletionGracePeriodSeconds !== undefined ? pod.metadata.deletionGracePeriodSeconds : (pod.spec.terminationGracePeriodSeconds === undefined ? 30 : pod.spec.terminationGracePeriodSeconds)) * 1000;
    var wait = Math.min(grace, (delayMs || 0) + extra);
    var forced = (delayMs || 0) + extra >= grace;
    c.stopAt = cluster.time + wait;
    c.stopCode = forced ? 137 : (c.program && c.program.stopCode !== undefined ? c.program.stopCode : 0);
  }

  function finishStop(cluster, pod, rtPod, c) {
    c.stopping = false;
    var code = c.stopCode;
    terminate(cluster, pod, rtPod, c, code, code === 0 ? 'Completed' : 'Error');
  }

  /* container metrics */

  function containerUsage(cluster, c) {
    if (c.state !== 'running' || !c.program) return { cpuMilli: 0, memoryBytes: 0 };
    var cutoff = cluster.time - 10000;
    var cost = 0;
    var keep = [];
    for (var i = 0; i < c.cpuEvents.length; i++) {
      var e = c.cpuEvents[i];
      if (e.t >= cutoff) { keep.push(e); cost += e.ms; }
    }
    c.cpuEvents = keep;
    var cpu = (c.program.cpuMilli || 0) + cost / 10;
    var lim = c.spec.resources && c.spec.resources.limits;
    if (lim && lim.cpu !== undefined) cpu = Math.min(cpu, U.cpuMilli(lim.cpu));
    cpu = Math.min(cpu, 4000);
    var jitter = 1 + (U.hashString(c.containerID + Math.floor(cluster.time / 15000)) % 7) / 100;
    var mem = (c.program.memoryBytes || 1048576) * jitter;
    return { cpuMilli: Math.max(cpu > 0 ? 1 : 0, Math.round(cpu)), memoryBytes: Math.round(mem) };
  }
  C.containerUsage = containerUsage;

  /* pod status */

  function containerStatus(cluster, pod, c) {
    var s = {};
    if (c.containerID && c.everStarted) s.containerID = c.containerID;
    s.image = c.resolved && !c.resolved.error ? c.resolved.ref.replace(/^([^:@]+)$/, '$1:latest') : c.spec.image;
    if (c.resolved && c.resolved.def && c.spec.image && c.spec.image.indexOf(':') < 0 && c.spec.image.indexOf('@') < 0) s.image = c.spec.image + ':latest';
    s.imageID = c.everStarted && c.resolved && c.resolved.imageID ? c.resolved.imageID : '';
    s.lastState = c.restartCount > 0 && c.prevTerminated ? { terminated: c.prevTerminated } : {};
    s.name = c.name;
    s.ready = !!c.ready;
    s.restartCount = c.restartCount;
    s.started = c.state === 'running' ? !!c.started : false;
    if (c.state === 'running') s.state = { running: { startedAt: iso(cluster, c.startedAt) } };
    else if (c.state === 'terminated' && !(c.restartAt && c.restartAt > 0 && c.crashWaiting)) s.state = { terminated: c.lastTerminated };
    else s.state = { waiting: c.message ? { message: c.message, reason: c.reason } : { reason: c.reason || 'ContainerCreating' } };
    if (c.state === 'terminated' && c.crashWaiting) {
      s.state = { waiting: { message: c.message, reason: 'CrashLoopBackOff' } };
      s.lastState = { terminated: c.lastTerminated };
    } else if (c.state !== 'terminated' && c.restartCount > 0 && c.prevTerminated) {
      s.lastState = { terminated: c.prevTerminated };
    }
    if (c.reason === 'RunContainerError' && c.state === 'terminated') s.state = { waiting: { message: c.message, reason: 'RunContainerError' } };
    s.volumeMounts = (c.spec.volumeMounts || []).map(function (m) {
      var o = { mountPath: m.mountPath, name: m.name };
      if (m.readOnly) { o.readOnly = true; o.recursiveReadOnly = 'Disabled'; }
      return o;
    });
    if (!s.volumeMounts.length) delete s.volumeMounts;
    return s;
  }

  function computePhase(pod, rtPod) {
    var waiting = 0, running = 0, stopped = 0, succeeded = 0, failed = 0;
    var mains = (pod.spec.containers || []).map(function (c) { return rtPod.containers[c.name]; });
    if (rtPod.stage === 'new' || rtPod.stage === 'sandbox' || rtPod.stage === 'init') return 'Pending';
    mains.forEach(function (c) {
      if (!c) { waiting++; return; }
      if (c.state === 'running') running++;
      else if (c.state === 'terminated') {
        stopped++;
        if (c.exitCode === 0) succeeded++; else failed++;
      } else if (c.restartCount > 0 || c.prevTerminated) stopped++;
      else waiting++;
    });
    if (waiting > 0) return 'Pending';
    if (running > 0) return 'Running';
    var policy = pod.spec.restartPolicy || 'Always';
    if (stopped > 0) {
      if (policy === 'Always') return 'Running';
      if (stopped === succeeded) return 'Succeeded';
      if (policy === 'OnFailure') return 'Running';
      return 'Failed';
    }
    return 'Pending';
  }

  function updatePodStatus(cluster, pod, rtPod) {
    var old = pod.status || {};
    var status = { conditions: U.clone(old.conditions || []) };
    var holder = { status: status, metadata: pod.metadata };
    if (rtPod.sandboxReady) setPodCondition(cluster, holder, 'PodReadyToStartContainers', 'True');
    else setPodCondition(cluster, holder, 'PodReadyToStartContainers', 'False');
    var inits = (pod.spec.initContainers || []).map(function (c) { return rtPod.containers[c.name]; });
    var initDone = inits.every(function (c) { return c && ((c.state === 'terminated' && c.exitCode === 0) || (c.sidecar && c.started && c.state === 'running')); }) || rtPod.initDone;
    var phase = computePhase(pod, rtPod);
    var completed = phase === 'Succeeded' || phase === 'Failed';
    if (initDone) setPodCondition(cluster, holder, 'Initialized', 'True', completed && inits.length ? 'PodCompleted' : undefined);
    else setPodCondition(cluster, holder, 'Initialized', 'False', 'ContainersNotInitialized', 'containers with incomplete status: [' + inits.filter(function (c) { return !c || !(c.state === 'terminated' && c.exitCode === 0); }).map(function (c, i) { return c ? c.name : pod.spec.initContainers[i].name; }).join(' ') + ']');
    var mains = pod.spec.containers.map(function (c) { return rtPod.containers[c.name]; });
    var unready = pod.spec.containers.filter(function (c, i) { return !mains[i] || !mains[i].ready; }).map(function (c) { return c.name; });
    var gates = pod.spec.readinessGates || [];
    var gatesOk = gates.every(function (g) { return (old.conditions || []).some(function (x) { return x.type === g.conditionType && x.status === 'True'; }); });
    if (completed) {
      setPodCondition(cluster, holder, 'Ready', 'False', 'PodCompleted');
      setPodCondition(cluster, holder, 'ContainersReady', 'False', 'PodCompleted');
    } else if (unready.length) {
      var msg = 'containers with unready status: [' + unready.join(' ') + ']';
      setPodCondition(cluster, holder, 'Ready', 'False', 'ContainersNotReady', msg);
      setPodCondition(cluster, holder, 'ContainersReady', 'False', 'ContainersNotReady', msg);
    } else {
      if (gatesOk) setPodCondition(cluster, holder, 'Ready', 'True');
      else setPodCondition(cluster, holder, 'Ready', 'False', 'ReadinessGatesNotReady', 'corresponding condition of pod readiness gate "' + gates[0].conditionType + '" does not exist.');
      setPodCondition(cluster, holder, 'ContainersReady', 'True');
    }
    setPodCondition(cluster, holder, 'PodScheduled', 'True');
    var order = ['PodReadyToStartContainers', 'Initialized', 'Ready', 'ContainersReady', 'PodScheduled'];
    status.conditions.sort(function (a, b) { return (order.indexOf(a.type) + 100) % 100 - (order.indexOf(b.type) + 100) % 100; });
    if (pod.spec.initContainers && pod.spec.initContainers.length) {
      status.initContainerStatuses = pod.spec.initContainers.map(function (cs) {
        var c = rtPod.containers[cs.name];
        return c ? containerStatus(cluster, pod, c) : { image: cs.image, imageID: '', lastState: {}, name: cs.name, ready: false, restartCount: 0, started: false, state: { waiting: { reason: 'PodInitializing' } } };
      });
    }
    status.containerStatuses = pod.spec.containers.map(function (cs) {
      var c = rtPod.containers[cs.name];
      if (c) return containerStatus(cluster, pod, c);
      return { image: cs.image, imageID: '', lastState: {}, name: cs.name, ready: false, restartCount: 0, started: false, state: { waiting: { reason: rtPod.initDone || !(pod.spec.initContainers || []).length ? 'ContainerCreating' : 'PodInitializing' } } };
    });
    if (rtPod.hostIP) { status.hostIP = rtPod.hostIP; status.hostIPs = [{ ip: rtPod.hostIP }]; }
    status.observedGeneration = pod.metadata.generation || 1;
    status.phase = phase;
    if (rtPod.ip) { status.podIP = rtPod.ip; status.podIPs = [{ ip: rtPod.ip }]; }
    status.qosClass = old.qosClass || C.qosClass(pod);
    if (rtPod.startTime) status.startTime = iso(cluster, rtPod.startTime);
    if (old.nominatedNodeName) status.nominatedNodeName = old.nominatedNodeName;
    if (old.reason && phase === 'Failed') { status.reason = old.reason; status.message = old.message; }
    var finalStatus = {};
    ['conditions', 'containerStatuses', 'hostIP', 'hostIPs', 'initContainerStatuses', 'message', 'nominatedNodeName', 'observedGeneration', 'phase', 'podIP', 'podIPs', 'qosClass', 'reason', 'startTime'].forEach(function (k) {
      if (status[k] !== undefined) finalStatus[k] = status[k];
    });
    return cluster._setStatus(pod, finalStatus);
  }
  C.updatePodStatus = updatePodStatus;

  function syncPod(cluster, pod, rtPod) {
    var changed = false;
    if (rtPod.stage === 'gone') return;
    if (pod.metadata.deletionTimestamp) {
      terminatePod(cluster, pod, rtPod);
      return;
    }
    if (rtPod.stage === 'new') {
      rtPod.stage = 'sandbox';
      rtPod.startTime = cluster.time;
      var node = cluster._get('nodes', null, pod.spec.nodeName);
      rtPod.hostIP = node && node.status.addresses ? node.status.addresses[0].address : '192.168.49.2';
      rtPod.sandboxAt = cluster.time + 150;
      changed = true;
    }
    if (rtPod.stage === 'sandbox') {
      if (cluster.time < rtPod.sandboxAt) { if (changed) updatePodStatus(cluster, pod, rtPod); return; }
      var missing = mountProblem(cluster, pod, rtPod);
      if (missing) {
        if (!rtPod.mountWarned[missing] || cluster.time - rtPod.mountWarned[missing] > 30000) {
          cluster.recordEvent(pod, 'Warning', 'FailedMount', missing, KUBELET, { host: pod.spec.nodeName });
          rtPod.mountWarned[missing] = cluster.time;
        }
        rtPod.sandboxAt = cluster.time + 1000;
        if (changed) updatePodStatus(cluster, pod, rtPod);
        return;
      }
      rtPod.ip = allocatePodIP(cluster, pod);
      rtPod.sandboxReady = true;
      rtPod.stage = (pod.spec.initContainers || []).length ? 'init' : 'main';
      if (rtPod.stage === 'main') rtPod.initDone = true;
      changed = true;
    }
    if (rtPod.stage === 'init') {
      var inits = pod.spec.initContainers || [];
      var allDone = true;
      for (var i = 0; i < inits.length; i++) {
        var ic = rtPod.containers[inits[i].name] || newContainer(cluster, pod, rtPod, { spec: inits[i], init: true, sidecar: inits[i].restartPolicy === 'Always' });
        changed = stepContainer(cluster, pod, rtPod, ic) || changed;
        var done = (ic.state === 'terminated' && ic.exitCode === 0) || (ic.sidecar && ic.state === 'running' && ic.started);
        if (!done) {
          allDone = false;
          if (ic.state === 'terminated' && ic.exitCode !== 0 && (pod.spec.restartPolicy === 'Never')) rtPod.initFailed = true;
          break;
        }
      }
      if (allDone) { rtPod.stage = 'main'; rtPod.initDone = true; changed = true; }
      inits.forEach(function (spec) {
        var sc = rtPod.containers[spec.name];
        if (sc && sc.sidecar && sc.state !== 'waiting') changed = stepContainer(cluster, pod, rtPod, sc) || changed;
      });
    }
    if (rtPod.stage === 'main') {
      (pod.spec.initContainers || []).forEach(function (spec) {
        var sc = rtPod.containers[spec.name];
        if (sc && sc.sidecar) changed = stepContainer(cluster, pod, rtPod, sc) || changed;
      });
      pod.spec.containers.forEach(function (spec) {
        var c = rtPod.containers[spec.name] || newContainer(cluster, pod, rtPod, { spec: spec, init: false, sidecar: false });
        if (c.spec.image !== spec.image) {
          c.spec = spec;
          if (c.state === 'running') {
            ev(cluster, pod, c, 'Normal', 'Killing', 'Container ' + c.name + ' definition changed, will be restarted');
            stopContainer(cluster, pod, rtPod, c, 300);
          }
          c.imageChanged = true;
        }
        changed = stepContainer(cluster, pod, rtPod, c) || changed;
      });
    }
    if (rtPod.initFailed) changed = true;
    if (changed || cluster.time - (rtPod.lastStatusAt || 0) >= 1000) {
      rtPod.lastStatusAt = cluster.time;
      updatePodStatus(cluster, pod, rtPod);
    }
  }

  function mountProblem(cluster, pod, rtPod) {
    var vols = pod.spec.volumes || [];
    for (var i = 0; i < vols.length; i++) {
      var v = vols[i];
      if (v.projected || v.emptyDir || v.downwardAPI) continue;
      var r = C.volumeProvider(cluster, pod, v, rtPod);
      if (r.error) return 'MountVolume.SetUp failed for volume "' + v.name + '" : ' + r.error;
    }
    return null;
  }

  function stepContainer(cluster, pod, rtPod, c) {
    var changed = false;
    if (c.stage === 'pull') {
      if (c.imageChanged) { c.imageChanged = false; c.resolved = null; }
      if (cluster.time >= c.nextAction || c.pullUntil) changed = stepPull(cluster, pod, rtPod, c) || changed;
    }
    if (c.stage === 'create') changed = stepCreate(cluster, pod, rtPod, c) || changed;
    if (c.stage === 'running') {
      if (c.stopping) {
        if (cluster.time >= c.stopAt) { finishStop(cluster, pod, rtPod, c); changed = true; }
      } else {
        try { c.program.tick(c.rt); } catch (e) { C.pushLog(cluster, rtPod, c, String(e && e.message || e), 'stderr'); c.exitRequest = { code: 1 }; }
        var limit = c.spec.resources && c.spec.resources.limits && c.spec.resources.limits.memory;
        if (limit && c.program && c.program.memoryBytes > U.parseQuantity(limit)) c.exitRequest = { code: 137, reason: 'OOMKilled' };
        if (c.exitRequest) {
          var er = c.exitRequest;
          c.exitRequest = null;
          terminate(cluster, pod, rtPod, c, er.code, er.reason);
          changed = true;
        } else {
          changed = stepProbes(cluster, pod, rtPod, c) || changed;
        }
      }
    }
    if (c.stage === 'exited') {
      if (c.imageChanged) { c.imageChanged = false; c.stage = 'pull'; c.prevTerminated = c.lastTerminated; c.restartCount += 1; c.prevLogs = c.logs; c.logs = []; c.state = 'waiting'; c.reason = 'ContainerCreating'; c.backoffMs = 0; return true; }
      var before = c.restartCount;
      changed = stepExited(cluster, pod, rtPod, c) || changed;
      if (c.restartCount !== before) c.prevTerminated = c.lastTerminated;
    }
    if (c.imageChanged && c.stage !== 'running') { c.imageChanged = false; c.stage = 'pull'; c.nextAction = 0; c.inPullBackoff = false; c.pullBackoffMs = 0; changed = true; }
    if (c.stage === 'pull' && c.reason === 'ContainerCreating' && c.imageChanged === false && false) changed = true;
    return changed;
  }

  function terminatePod(cluster, pod, rtPod) {
    var names = Object.keys(rtPod.containers);
    if (!rtPod.terminating) {
      rtPod.terminating = true;
      names.forEach(function (n) {
        var c = rtPod.containers[n];
        if (c.state === 'running') {
          ev(cluster, pod, c, 'Normal', 'Killing', 'Stopping container ' + c.name);
          var ms = c.program && c.program.stopMs !== undefined ? c.program.stopMs : 1000;
          stopContainer(cluster, pod, rtPod, c, Math.max(ms, 300) + 700);
        }
      });
    }
    var alive = false;
    names.forEach(function (n) {
      var c = rtPod.containers[n];
      if (c.state === 'running') {
        if (c.stopping && cluster.time >= c.stopAt) finishStop(cluster, pod, rtPod, c);
        else alive = true;
      }
    });
    var deadline = Date.parse(pod.metadata.deletionTimestamp);
    if (!alive || cluster.time >= deadline) {
      rtPod.stage = 'gone';
      var def = cluster.kinds.byKey.pods;
      cluster._remove(def, pod);
    }
  }

  C.podRemoved = function (cluster, pod) {
    var rt = cluster.runtime.pods[pod.metadata.uid];
    if (rt) {
      rt.stage = 'gone';
      Object.keys(rt.containers).forEach(function (n) { rt.containers[n].state = 'terminated'; });
    }
    delete cluster.runtime.pods[pod.metadata.uid];
    delete sched.tried[pod.metadata.uid];
  };

  function kubeletController(cluster) {
    var pods = cluster._list('pods', null);
    for (var i = 0; i < pods.length; i++) {
      var pod = pods[i];
      if (!pod.spec.nodeName) continue;
      var rtPod = cluster.runtime.pods[pod.metadata.uid];
      if (!rtPod) {
        if (!cluster._get('nodes', null, pod.spec.nodeName)) continue;
        if (pod.status && (pod.status.phase === 'Succeeded' || pod.status.phase === 'Failed') && !pod.metadata.deletionTimestamp) continue;
        rtPod = podRuntime(cluster, pod);
      }
      if (rtPod.stage === 'gone') continue;
      var phase = pod.status && pod.status.phase;
      if ((phase === 'Succeeded' || phase === 'Failed') && !pod.metadata.deletionTimestamp) continue;
      syncPod(cluster, pod, rtPod);
    }
  }

  /* boot helpers: system pods are already running when the lab starts */

  C.bootPod = function (cluster, pod, ageMs, opts) {
    opts = opts || {};
    ageMs = Math.max(0, ageMs);
    var rtPod = podRuntime(cluster, pod);
    var start = cluster.time - ageMs;
    var created = Date.parse(pod.metadata.creationTimestamp);
    if (start < created) start = Math.min(cluster.time, created);
    ageMs = cluster.time - start;
    pod.status = pod.status || { phase: 'Pending', qosClass: C.qosClass(pod) };
    var node = cluster._get('nodes', null, pod.spec.nodeName);
    rtPod.hostIP = node ? node.status.addresses[0].address : '192.168.49.2';
    rtPod.startTime = start;
    rtPod.ip = allocatePodIP(cluster, pod);
    rtPod.sandboxReady = true;
    rtPod.stage = 'main';
    rtPod.initDone = true;
    var nrt = nodeRuntime(cluster, pod.spec.nodeName);
    var saved = cluster.time;
    pod.spec.containers.forEach(function (spec) {
      var c = newContainer(cluster, pod, rtPod, { spec: spec, init: false, sidecar: false });
      var resolved = KS.images.resolve(spec.image);
      if (resolved.error) return;
      nrt.images[resolved.ref] = { ref: resolved.ref, repo: resolved.repo, tag: resolved.tag, digest: resolved.digest, size: resolved.sizeBytes, pulledAt: start };
      c.resolved = resolved;
      cluster.time = start + Math.min(1500, ageMs);
      stepCreate(cluster, pod, rtPod, c);
      c.ready = true;
      c.started = true;
      c.readySince = start + Math.min(2000, ageMs);
      Object.keys(c.probes).forEach(function (k) { c.probes[k].next = saved + 3000; });
      if (opts.restarts && ageMs > 60000) {
        c.restartCount = opts.restarts;
        c.prevTerminated = { containerID: C.runtimeInfo(cluster).scheme + U.hexDigest('prev' + c.name, 64), exitCode: 1, finishedAt: iso(cluster, start + 30000), reason: 'Error', startedAt: iso(cluster, start + 1500) };
        c.startedAt = start + 31000;
      }
    });
    cluster.time = saved;
    (cluster.eventsFor(pod) || []).forEach(function (e) { var live = cluster._get('events', e.metadata.namespace, e.metadata.name); if (live) cluster._remove(cluster.kinds.byKey.events, live); });
    pod.status = pod.status || {};
    pod.status.qosClass = C.qosClass(pod);
    var holder = { status: { conditions: [] }, metadata: pod.metadata };
    cluster.time = start + Math.min(2000, ageMs);
    updatePodStatus(cluster, pod, rtPod);
    (pod.status.conditions || []).forEach(function (cnd) { cnd.lastTransitionTime = iso(cluster, start + (cnd.type === 'PodScheduled' ? 0 : Math.min(2000, ageMs))); });
    cluster.time = saved;
    void holder;
    rtPod.lastStatusAt = saved;
    return pod;
  };

  C.restartNodes = function (cluster) {
    Object.keys(cluster.runtime.pods).forEach(function (uid) {
      var rt = cluster.runtime.pods[uid];
      Object.keys(rt.containers).forEach(function (n) {
        var c = rt.containers[n];
        if (c.state === 'running' || c.stoppedByNode) {
          c.stoppedByNode = false;
          c.prevTerminated = { containerID: c.containerID, exitCode: 255, finishedAt: iso(cluster), reason: 'Error', startedAt: iso(cluster, c.startedAt) };
          c.restartCount += 1;
          c.prevLogs = c.logs;
          c.logs = [];
          c.state = 'waiting';
          c.reason = 'ContainerCreating';
          c.stage = 'create';
          c.nextAction = cluster.time + 1500;
        }
      });
    });
  };

  C.stopNodes = function (cluster) {
    Object.keys(cluster.runtime.pods).forEach(function (uid) {
      var rt = cluster.runtime.pods[uid];
      Object.keys(rt.containers).forEach(function (n) {
        var c = rt.containers[n];
        if (c.state === 'running') { c.stoppedByNode = true; c.ready = false; }
      });
    });
  };

  C.schedulePod = schedulePod;
  C.kubeletControllers = [
    { name: 'scheduler', fn: schedulerController },
    { name: 'kubelet', fn: kubeletController },
  ];
})();

/* ---------- 2. ReplicaSets, Deployments, Services, storage, namespaces, GC ---------- */
(function () {
  'use strict';

  var KS = globalThis.KubeSim;
  var U = KS.util;
  var C = KS._c;
  var CTRL = C.CONTROLLER;

  function iso(cluster, t) { return U.isoTime(t === undefined ? cluster.time : t); }
  function state(cluster, kind, uid) {
    var bag = cluster.runtime[kind] || (cluster.runtime[kind] = Object.create(null));
    return bag[uid] || (bag[uid] = {});
  }
  C.ctrlState = state;

  function controllerRef(o) { return (o.metadata.ownerReferences || []).filter(function (r) { return r.controller; })[0] || null; }
  C.controllerRef = controllerRef;

  function ownerRef(owner, apiVersion, kind) {
    return { apiVersion: apiVersion, blockOwnerDeletion: true, controller: true, kind: kind, name: owner.metadata.name, uid: owner.metadata.uid };
  }
  C.ownerRef = ownerRef;

  function owned(cluster, owner, key) {
    return cluster.dependents(owner.metadata.uid).filter(function (o) {
      var ref = controllerRef(o);
      return ref && ref.uid === owner.metadata.uid && (!key || cluster._defFor(o).key === key);
    });
  }
  C.owned = owned;

  function isActive(p) { return !p.metadata.deletionTimestamp && p.status.phase !== 'Succeeded' && p.status.phase !== 'Failed'; }
  function isReady(p) { return (p.status.conditions || []).some(function (c) { return c.type === 'Ready' && c.status === 'True'; }); }
  function readySince(p) {
    var c = (p.status.conditions || []).filter(function (x) { return x.type === 'Ready' && x.status === 'True'; })[0];
    return c ? Date.parse(c.lastTransitionTime) : NaN;
  }
  function isAvailable(cluster, p, minReady) {
    if (!isReady(p) || p.metadata.deletionTimestamp) return false;
    if (!minReady) return true;
    return cluster.time - readySince(p) >= minReady * 1000;
  }
  C.isActive = isActive;
  C.isReady = isReady;
  C.isAvailable = isAvailable;

  function restartsOf(p) { return (p.status.containerStatuses || []).reduce(function (a, c) { return a + (c.restartCount || 0); }, 0); }

  C.createPodFromTemplate = function (cluster, owner, template, ref, opts) {
    opts = opts || {};
    var tpl = U.clone(template || {});
    var meta = tpl.metadata || {};
    var pod = { apiVersion: 'v1', kind: 'Pod', metadata: { labels: meta.labels ? U.clone(meta.labels) : undefined, annotations: meta.annotations ? U.clone(meta.annotations) : undefined }, spec: tpl.spec || {} };
    if (opts.name) pod.metadata.name = opts.name; else pod.metadata.generateName = (opts.generateName || owner.metadata.name + '-');
    pod.metadata.namespace = owner.metadata.namespace;
    if (opts.labels) pod.metadata.labels = Object.assign({}, pod.metadata.labels || {}, opts.labels);
    if (opts.annotations) pod.metadata.annotations = Object.assign({}, pod.metadata.annotations || {}, opts.annotations);
    if (!pod.metadata.labels) delete pod.metadata.labels;
    if (!pod.metadata.annotations) delete pod.metadata.annotations;
    pod.metadata.ownerReferences = [ref];
    if (opts.hostname) pod.spec.hostname = opts.hostname;
    if (opts.subdomain) pod.spec.subdomain = opts.subdomain;
    if (opts.mutate) opts.mutate(pod);
    return cluster.create(pod, { user: CTRL, internal: true });
  };

  function podDeleteRank(cluster, p) {
    var r = 0;
    if (!p.spec.nodeName) r -= 1e9;
    if (p.status.phase === 'Pending') r -= 1e8;
    if (!isReady(p)) r -= 1e7;
    r -= restartsOf(p) * 1e4;
    r -= Date.parse(p.metadata.creationTimestamp) / 1e6;
    return r;
  }

  function setCondition(conds, cond, now) {
    var existing = conds.filter(function (c) { return c.type === cond.type; })[0];
    if (existing && existing.status === cond.status && existing.reason === cond.reason) {
      if (existing.message !== cond.message || cond.lastUpdateTime) {
        existing.message = cond.message;
        if (cond.lastUpdateTime) existing.lastUpdateTime = cond.lastUpdateTime;
      }
      return conds;
    }
    var out = conds.filter(function (c) { return c.type !== cond.type; });
    var c = { lastTransitionTime: existing && existing.status === cond.status ? existing.lastTransitionTime : now };
    if (cond.lastUpdateTime) c.lastUpdateTime = cond.lastUpdateTime;
    c.message = cond.message;
    c.reason = cond.reason;
    c.status = cond.status;
    c.type = cond.type;
    out.push(c);
    return out;
  }
  C.setCondition = setCondition;

  function compact(status) {
    var out = {};
    Object.keys(status).forEach(function (k) {
      var v = status[k];
      if (v === undefined || v === 0 || v === null) return;
      if (Array.isArray(v) && !v.length) return;
      out[k] = v;
    });
    return out;
  }
  C.compactStatus = compact;

  /* ---- ReplicaSet ---- */

  function syncReplicaSet(cluster, rs) {
    if (rs.metadata.deletionTimestamp) return;
    var ns = rs.metadata.namespace;
    var st = state(cluster, 'rs', rs.metadata.uid);
    var pods = owned(cluster, rs, 'pods');
    if (!st.adoptChecked || cluster.time - st.adoptChecked > 2000) {
      st.adoptChecked = cluster.time;
      cluster._list('pods', ns).forEach(function (p) {
        if (controllerRef(p) || !isActive(p) || !U.matchLabels(rs.spec.selector, p.metadata.labels || {})) return;
        p.metadata.ownerReferences = (p.metadata.ownerReferences || []).concat([ownerRef(rs, 'apps/v1', 'ReplicaSet')]);
        cluster._indexOwners(p, true);
        cluster._modified(p);
        pods.push(p);
      });
    }
    var active = pods.filter(isActive);
    var want = rs.spec.replicas === undefined ? 1 : rs.spec.replicas;
    var failure = null;
    if (active.length < want) {
      if (cluster.time >= (st.backoffUntil || 0)) {
        var toCreate = Math.min(want - active.length, 50);
        for (var i = 0; i < toCreate; i++) {
          var res = C.createPodFromTemplate(cluster, rs, rs.spec.template, ownerRef(rs, 'apps/v1', 'ReplicaSet'));
          if (!res.ok) {
            failure = res.status.message;
            cluster.recordEvent(rs, 'Warning', 'FailedCreate', 'Error creating: ' + res.status.message, 'replicaset-controller');
            st.backoff = Math.min((st.backoff || 500) * 2, 30000);
            st.backoffUntil = cluster.time + st.backoff;
            st.failure = failure;
            break;
          }
          st.backoff = 0;
          st.failure = null;
          active.push(res.live);
          cluster.recordEvent(rs, 'Normal', 'SuccessfulCreate', 'Created pod: ' + res.object.metadata.name, 'replicaset-controller');
        }
      } else failure = st.failure;
    } else if (active.length > want) {
      var victims = active.slice().sort(function (a, b) { return podDeleteRank(cluster, a) - podDeleteRank(cluster, b); }).slice(0, active.length - want);
      victims.forEach(function (p) {
        var r = cluster.delete('pods', ns, p.metadata.name, { user: CTRL });
        if (r.ok) cluster.recordEvent(rs, 'Normal', 'SuccessfulDelete', 'Deleted pod: ' + p.metadata.name, 'replicaset-controller');
      });
      active = active.filter(function (p) { return victims.indexOf(p) < 0; });
      st.failure = null;
    } else st.failure = null;
    var minReady = rs.spec.minReadySeconds || 0;
    var status = {
      availableReplicas: active.filter(function (p) { return isAvailable(cluster, p, minReady); }).length,
      fullyLabeledReplicas: active.filter(function (p) { return U.matchLabels(rs.spec.template && rs.spec.template.metadata && rs.spec.template.metadata.labels || {}, p.metadata.labels || {}); }).length,
      observedGeneration: rs.metadata.generation,
      readyReplicas: active.filter(isReady).length,
      replicas: active.length,
    };
    var conds = (rs.status && rs.status.conditions) || [];
    if (failure) conds = setCondition(conds, { type: 'ReplicaFailure', status: 'True', reason: 'FailedCreate', message: failure }, iso(cluster));
    else conds = conds.filter(function (c) { return c.type !== 'ReplicaFailure'; });
    var out = compact(status);
    out.replicas = status.replicas;
    if (conds.length) out.conditions = conds;
    var order = {};
    ['availableReplicas', 'conditions', 'fullyLabeledReplicas', 'observedGeneration', 'readyReplicas', 'replicas'].forEach(function (k) { if (out[k] !== undefined) order[k] = out[k]; });
    cluster._setStatus(rs, order);
  }

  /* ---- Deployment ---- */

  function intOrPercent(v, total, roundUp) {
    if (v === undefined || v === null) return 0;
    if (typeof v === 'number') return v;
    var m = /^(\d+)%$/.exec(String(v));
    if (!m) return parseInt(v, 10) || 0;
    var x = parseInt(m[1], 10) * total / 100;
    return roundUp ? Math.ceil(x) : Math.floor(x);
  }
  C.intOrPercent = intOrPercent;

  function stripHash(tpl) {
    var t = U.clone(tpl || {});
    if (t.metadata && t.metadata.labels) delete t.metadata.labels['pod-template-hash'];
    if (t.metadata && t.metadata.labels && !Object.keys(t.metadata.labels).length) delete t.metadata.labels;
    return t;
  }

  function templateKey(cluster, o) {
    var st = state(cluster, 'tplkey', o.metadata.uid);
    var gen = o.metadata.generation + ':' + o.metadata.resourceVersion;
    if (st.gen !== gen) { st.gen = gen; st.key = U.stableStringify(stripHash(o.spec.template)); }
    return st.key;
  }

  function revisionOf(rs) { return parseInt((rs.metadata.annotations || {})['deployment.kubernetes.io/revision'] || '0', 10); }
  C.revisionOf = revisionOf;

  var SKIP_ANN = { 'kubectl.kubernetes.io/last-applied-configuration': 1, 'deployment.kubernetes.io/revision': 1, 'deployment.kubernetes.io/revision-history': 1, 'deployment.kubernetes.io/desired-replicas': 1, 'deployment.kubernetes.io/max-replicas': 1 };

  function scaleRS(cluster, dep, rs, replicas) {
    var from = rs.spec.replicas;
    if (from === replicas) return false;
    rs.spec.replicas = replicas;
    rs.metadata.annotations = rs.metadata.annotations || {};
    rs.metadata.annotations['deployment.kubernetes.io/desired-replicas'] = String(dep.spec.replicas);
    rs.metadata.annotations['deployment.kubernetes.io/max-replicas'] = String(dep.spec.replicas + maxSurgeOf(dep));
    cluster._modified(rs);
    cluster.recordEvent(dep, 'Normal', 'ScalingReplicaSet', 'Scaled ' + (replicas > from ? 'up' : 'down') + ' replica set ' + rs.metadata.name + ' from ' + from + ' to ' + replicas, 'deployment-controller');
    return true;
  }

  function maxSurgeOf(dep) {
    var s = dep.spec.strategy || {};
    if (s.type !== 'RollingUpdate') return 0;
    var ru = s.rollingUpdate || {};
    var surge = intOrPercent(ru.maxSurge, dep.spec.replicas, true);
    var unav = intOrPercent(ru.maxUnavailable, dep.spec.replicas, false);
    if (surge === 0 && unav === 0) return 0;
    return surge;
  }
  function maxUnavailableOf(dep) {
    var s = dep.spec.strategy || {};
    if (s.type !== 'RollingUpdate') return 0;
    var ru = s.rollingUpdate || {};
    var surge = intOrPercent(ru.maxSurge, dep.spec.replicas, true);
    var unav = intOrPercent(ru.maxUnavailable, dep.spec.replicas, false);
    if (surge === 0 && unav === 0) unav = 1;
    return Math.min(unav, dep.spec.replicas);
  }

  function rsAvailable(rs) { return (rs.status && rs.status.availableReplicas) || 0; }
  function rsStatusReplicas(rs) { return (rs.status && rs.status.replicas) || 0; }

  function syncDeployment(cluster, dep) {
    if (dep.metadata.deletionTimestamp) return;
    var ns = dep.metadata.namespace;
    var st = state(cluster, 'deploy', dep.metadata.uid);
    var all = owned(cluster, dep, 'replicasets.apps');
    var tplKey = templateKey(cluster, dep);
    var newRS = all.filter(function (rs) { return templateKey(cluster, rs) === tplKey; })
      .sort(function (a, b) { return revisionOf(b) - revisionOf(a); })[0] || null;
    var olds = all.filter(function (rs) { return rs !== newRS; });
    var maxRev = all.reduce(function (m, rs) { return Math.max(m, revisionOf(rs)); }, 0);
    var desired = dep.spec.replicas;
    var paused = !!dep.spec.paused;
    var created = false;
    if (!newRS && !paused) {
      var collision = (dep.status && dep.status.collisionCount) || 0;
      var hash = U.podTemplateHash(dep.spec.template, collision);
      var name = dep.metadata.name + '-' + hash;
      var existing = cluster._get('replicasets.apps', ns, name);
      if (existing) {
        dep.status = Object.assign({}, dep.status, { collisionCount: collision + 1 });
        cluster._modified(dep);
        return;
      }
      var tpl = U.clone(dep.spec.template);
      tpl.metadata = tpl.metadata || {};
      tpl.metadata.labels = Object.assign({}, tpl.metadata.labels || {}, { 'pod-template-hash': hash });
      var ann = {};
      Object.keys(dep.metadata.annotations || {}).forEach(function (k) { if (!SKIP_ANN[k]) ann[k] = dep.metadata.annotations[k]; });
      ann['deployment.kubernetes.io/desired-replicas'] = String(desired);
      ann['deployment.kubernetes.io/max-replicas'] = String(desired + maxSurgeOf(dep));
      ann['deployment.kubernetes.io/revision'] = String(maxRev + 1);
      var oldPods = olds.reduce(function (a, rs) { return a + rs.spec.replicas; }, 0);
      var initial = 0;
      if ((dep.spec.strategy || {}).type !== 'Recreate') {
        initial = oldPods === 0 ? desired : Math.max(0, Math.min(desired, desired + maxSurgeOf(dep) - oldPods));
      }
      var sel = U.clone(dep.spec.selector);
      sel.matchLabels = Object.assign({}, sel.matchLabels || {}, { 'pod-template-hash': hash });
      var res = cluster.create({
        apiVersion: 'apps/v1', kind: 'ReplicaSet',
        metadata: { name: name, namespace: ns, labels: U.clone(tpl.metadata.labels), annotations: ann, ownerReferences: [ownerRef(dep, 'apps/v1', 'Deployment')] },
        spec: { replicas: 0, minReadySeconds: dep.spec.minReadySeconds || undefined, selector: sel, template: tpl },
      }, { user: CTRL, internal: true });
      if (!res.ok) return;
      newRS = res.live;
      all.push(newRS);
      created = true;
      st.progressAt = cluster.time;
      st.progressReason = 'NewReplicaSetCreated';
      if (initial > 0) scaleRS(cluster, dep, newRS, initial);
      maxRev += 1;
    }
    var rsChanged = false;
    if (newRS && revisionOf(newRS) < maxRev && !created) {
      var oldRev = revisionOf(newRS);
      newRS.metadata.annotations = newRS.metadata.annotations || {};
      var hist = newRS.metadata.annotations['deployment.kubernetes.io/revision-history'];
      newRS.metadata.annotations['deployment.kubernetes.io/revision-history'] = hist ? hist + ',' + oldRev : String(oldRev);
      newRS.metadata.annotations['deployment.kubernetes.io/revision'] = String(maxRev + 1);
      rsChanged = true;
      maxRev += 1;
      st.progressAt = cluster.time;
      st.progressReason = 'ReplicaSetUpdated';
    }
    if (newRS && !created) {
      // SetNewReplicaSetAnnotations: every sync copies the Deployment's annotations (e.g. kubernetes.io/change-cause) onto the new ReplicaSet
      var depAnn = dep.metadata.annotations || {};
      Object.keys(depAnn).forEach(function (k) {
        if (SKIP_ANN[k] || (newRS.metadata.annotations || {})[k] === depAnn[k]) return;
        newRS.metadata.annotations = newRS.metadata.annotations || {};
        newRS.metadata.annotations[k] = depAnn[k];
        rsChanged = true;
      });
      if (rsChanged) cluster._modified(newRS);
    }
    if (newRS && (dep.metadata.annotations || {})['deployment.kubernetes.io/revision'] !== String(revisionOf(newRS))) {
      dep.metadata.annotations = dep.metadata.annotations || {};
      dep.metadata.annotations['deployment.kubernetes.io/revision'] = String(revisionOf(newRS));
      cluster._modified(dep);
    }
    if (paused) {
      var target = newRS || all.sort(function (a, b) { return revisionOf(b) - revisionOf(a); })[0];
      if (target && target.spec.replicas !== desired && olds.every(function (o) { return o === target || o.spec.replicas === 0; })) scaleRS(cluster, dep, target, desired);
    } else if ((dep.spec.strategy || {}).type === 'Recreate') {
      var oldActive = 0;
      olds.forEach(function (rs) {
        if (rs.spec.replicas > 0) scaleRS(cluster, dep, rs, 0);
        oldActive += owned(cluster, rs, 'pods').length;
      });
      if (oldActive === 0 && newRS.spec.replicas !== desired) scaleRS(cluster, dep, newRS, desired);
    } else if (newRS) {
      var surge = maxSurgeOf(dep);
      var unav = maxUnavailableOf(dep);
      var total = all.reduce(function (a, rs) { return a + rs.spec.replicas; }, 0);
      if (newRS.spec.replicas > desired) scaleRS(cluster, dep, newRS, desired);
      else if (newRS.spec.replicas < desired) {
        var room = desired + surge - total;
        if (room > 0) scaleRS(cluster, dep, newRS, newRS.spec.replicas + Math.min(room, desired - newRS.spec.replicas));
      }
      var minAvailable = desired - unav;
      var allPods = all.reduce(function (a, rs) { return a + rs.spec.replicas; }, 0);
      var newUnavailable = newRS.spec.replicas - rsAvailable(newRS);
      var maxScaledDown = allPods - minAvailable - newUnavailable;
      if (maxScaledDown > 0) {
        var oldSorted = olds.slice().sort(function (a, b) { return Date.parse(a.metadata.creationTimestamp) - Date.parse(b.metadata.creationTimestamp) || revisionOf(a) - revisionOf(b); });
        var cleaned = 0;
        oldSorted.forEach(function (rs) {
          if (cleaned >= maxScaledDown || rs.spec.replicas === 0) return;
          var unhealthy = rs.spec.replicas - rsAvailable(rs);
          if (unhealthy <= 0) return;
          var n = Math.min(maxScaledDown - cleaned, unhealthy);
          scaleRS(cluster, dep, rs, rs.spec.replicas - n);
          cleaned += n;
        });
        var availableTotal = all.reduce(function (a, rs) { return a + rsAvailable(rs); }, 0);
        if (availableTotal > minAvailable) {
          var budget = availableTotal - minAvailable;
          var done = 0;
          oldSorted.forEach(function (rs) {
            if (done >= budget || rs.spec.replicas === 0) return;
            var n2 = Math.min(rs.spec.replicas, budget - done);
            scaleRS(cluster, dep, rs, rs.spec.replicas - n2);
            done += n2;
          });
        }
      }
    }
    var limit = dep.spec.revisionHistoryLimit === undefined ? 10 : dep.spec.revisionHistoryLimit;
    var cleanable = olds.filter(function (rs) { return rs.spec.replicas === 0 && rsStatusReplicas(rs) === 0 && owned(cluster, rs, 'pods').length === 0; })
      .sort(function (a, b) { return revisionOf(a) - revisionOf(b); });
    while (cleanable.length > limit) {
      var victim = cleanable.shift();
      cluster.delete('replicasets.apps', ns, victim.metadata.name, { user: CTRL });
    }
    deploymentStatus(cluster, dep, newRS, owned(cluster, dep, 'replicasets.apps'), st);
  }

  function deploymentStatus(cluster, dep, newRS, all, st) {
    var desired = dep.spec.replicas;
    var sum = function (f) { return all.reduce(function (a, rs) { return a + ((rs.status && rs.status[f]) || 0); }, 0); };
    var specTotal = all.reduce(function (a, rs) { return a + rs.spec.replicas; }, 0);
    var replicas = sum('replicas');
    var available = sum('availableReplicas');
    var ready = sum('readyReplicas');
    var updated = newRS ? rsStatusReplicas(newRS) : 0;
    var unavailable = Math.max(0, Math.max(specTotal, desired) - available);
    var now = iso(cluster);
    var old = dep.status || {};
    var conds = U.clone(old.conditions || []);
    var minAvail = desired - maxUnavailableOf(dep);
    conds = setCondition(conds, available >= minAvail
      ? { type: 'Available', status: 'True', reason: 'MinimumReplicasAvailable', message: 'Deployment has minimum availability.', lastUpdateTime: now }
      : { type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable', message: 'Deployment does not have minimum availability.', lastUpdateTime: now }, now);
    var sig = [replicas, updated, ready, available, newRS ? newRS.metadata.name : ''].join('/');
    if (sig !== st.sig) { st.sig = sig; st.progressAt = cluster.time; }
    var rsName = newRS ? newRS.metadata.name : '';
    var complete = newRS && updated === desired && replicas === desired && available >= desired && (newRS.spec.replicas === desired);
    var prog;
    if (dep.spec.paused) prog = { type: 'Progressing', status: 'Unknown', reason: 'DeploymentPaused', message: 'Deployment is paused', lastUpdateTime: now };
    else if (complete) prog = { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable', message: 'ReplicaSet "' + rsName + '" has successfully progressed.', lastUpdateTime: now };
    else if (st.progressAt !== undefined && cluster.time - st.progressAt > (dep.spec.progressDeadlineSeconds || 600) * 1000) prog = { type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded', message: 'ReplicaSet "' + rsName + '" has timed out progressing.', lastUpdateTime: now };
    else {
      var existingProg = conds.filter(function (c) { return c.type === 'Progressing'; })[0];
      var reason = st.progressReason === 'NewReplicaSetCreated' && existingProg === undefined ? 'NewReplicaSetCreated' : 'ReplicaSetUpdated';
      if (existingProg && existingProg.reason === 'DeploymentPaused') reason = 'DeploymentResumed';
      prog = reason === 'NewReplicaSetCreated'
        ? { type: 'Progressing', status: 'True', reason: reason, message: 'Created new replica set "' + rsName + '"', lastUpdateTime: now }
        : reason === 'DeploymentResumed' ? { type: 'Progressing', status: 'Unknown', reason: reason, message: 'Deployment is resumed', lastUpdateTime: now }
          : { type: 'Progressing', status: 'True', reason: reason, message: 'ReplicaSet "' + rsName + '" is progressing.', lastUpdateTime: now };
    }
    var prevProg = conds.filter(function (c) { return c.type === 'Progressing'; })[0];
    if (prevProg && prevProg.reason === prog.reason && prevProg.status === prog.status && prevProg.message === prog.message && sig === st.lastProgSig) prog.lastUpdateTime = prevProg.lastUpdateTime;
    st.lastProgSig = sig;
    var avail = conds.filter(function (c) { return c.type === 'Available'; })[0];
    if (avail && old.conditions) {
      var prevAvail = old.conditions.filter(function (c) { return c.type === 'Available'; })[0];
      if (prevAvail && prevAvail.status === avail.status) avail.lastUpdateTime = prevAvail.lastUpdateTime;
    }
    conds = setCondition(conds, prog, now);
    var status = { availableReplicas: available, collisionCount: old.collisionCount, conditions: conds, observedGeneration: dep.metadata.generation, readyReplicas: ready, replicas: replicas, unavailableReplicas: unavailable, updatedReplicas: updated };
    var out = compact(status);
    if (out.conditions === undefined) out.conditions = conds;
    var ordered = {};
    ['availableReplicas', 'collisionCount', 'conditions', 'observedGeneration', 'readyReplicas', 'replicas', 'unavailableReplicas', 'updatedReplicas'].forEach(function (k) { if (out[k] !== undefined) ordered[k] = out[k]; });
    cluster._setStatus(dep, ordered);
  }

  C.bootDeployment = function (cluster, d, ageMs) {
    var dep = C.seed(cluster, {
      apiVersion: 'apps/v1', kind: 'Deployment',
      metadata: { name: d.name, namespace: d.namespace, labels: d.labels, annotations: { 'deployment.kubernetes.io/revision': '1' } },
      spec: { replicas: d.replicas, selector: { matchLabels: U.clone(d.labels) }, strategy: d.strategy || { type: 'RollingUpdate', rollingUpdate: { maxSurge: d.maxSurge || '25%', maxUnavailable: d.maxUnavailable === undefined ? '25%' : d.maxUnavailable } }, template: U.clone(d.template) },
    }, ageMs);
    return C.bootDeploymentPods(cluster, dep, ageMs);
  };

  // A Deployment as it looks ageMs after its first rollout: revision 1, one ReplicaSet, every Pod running and available.
  C.bootDeploymentPods = function (cluster, dep, ageMs) {
    var replicas = dep.spec.replicas, ns = dep.metadata.namespace;
    var hash = U.podTemplateHash(dep.spec.template);
    var tpl = U.clone(dep.spec.template);
    tpl.metadata = tpl.metadata || {};
    tpl.metadata.labels = Object.assign({}, tpl.metadata.labels, { 'pod-template-hash': hash });
    var sel = U.clone(dep.spec.selector);
    sel.matchLabels = Object.assign({}, sel.matchLabels || {}, { 'pod-template-hash': hash });
    dep.metadata.annotations = Object.assign({}, dep.metadata.annotations, { 'deployment.kubernetes.io/revision': '1' });
    var ann = {};
    Object.keys(dep.metadata.annotations).forEach(function (k) { if (!SKIP_ANN[k]) ann[k] = dep.metadata.annotations[k]; });
    ann['deployment.kubernetes.io/desired-replicas'] = String(replicas);
    ann['deployment.kubernetes.io/max-replicas'] = String(replicas + maxSurgeOf(dep));
    ann['deployment.kubernetes.io/revision'] = '1';
    var rs = C.seed(cluster, {
      apiVersion: 'apps/v1', kind: 'ReplicaSet',
      metadata: { name: dep.metadata.name + '-' + hash, namespace: ns, labels: U.clone(tpl.metadata.labels), annotations: ann, ownerReferences: [ownerRef(dep, 'apps/v1', 'Deployment')] },
      spec: { replicas: replicas, selector: sel, template: tpl },
    }, ageMs - 100);
    for (var i = 0; i < replicas; i++) {
      var pod = U.clone(tpl);
      var p = C.seed(cluster, { apiVersion: 'v1', kind: 'Pod', metadata: { name: rs.metadata.name + '-' + U.randomSuffix(cluster.rng, 5), namespace: ns, labels: pod.metadata.labels, ownerReferences: [ownerRef(rs, 'apps/v1', 'ReplicaSet')] }, spec: pod.spec }, ageMs - 200);
      bootPodSpec(cluster, p);
      C.bindPodQuiet(cluster, p, 'minikube');
      C.bootPod(cluster, p, ageMs - 2000);
    }
    var t = iso(cluster, cluster.time - Math.max(0, ageMs - 15000));
    rs.status = { availableReplicas: replicas, fullyLabeledReplicas: replicas, observedGeneration: 1, readyReplicas: replicas, replicas: replicas };
    dep.status = { availableReplicas: replicas, conditions: [
      { lastTransitionTime: t, lastUpdateTime: t, message: 'Deployment has minimum availability.', reason: 'MinimumReplicasAvailable', status: 'True', type: 'Available' },
      { lastTransitionTime: iso(cluster, cluster.time - Math.max(0, ageMs)), lastUpdateTime: t, message: 'ReplicaSet "' + rs.metadata.name + '" has successfully progressed.', reason: 'NewReplicaSetAvailable', status: 'True', type: 'Progressing' },
    ], observedGeneration: 1, readyReplicas: replicas, replicas: replicas, updatedReplicas: replicas };
    return dep;
  };

  // System pods skip admission at boot; give them what admission would have added.
  function bootPodSpec(cluster, pod) {
    var spec = pod.spec;
    spec.serviceAccountName = spec.serviceAccountName || 'default';
    spec.serviceAccount = spec.serviceAccountName;
    spec.priority = spec.priorityClassName === 'system-node-critical' ? 2000001000 : spec.priorityClassName === 'system-cluster-critical' ? 2000000000 : 0;
    spec.preemptionPolicy = 'PreemptLowerPriority';
    spec.enableServiceLinks = true;
    var tol = spec.tolerations || [];
    ['node.kubernetes.io/not-ready', 'node.kubernetes.io/unreachable'].forEach(function (k) {
      if (!tol.some(function (t) { return t.key === k || (!t.key && t.operator === 'Exists'); })) tol.push({ effect: 'NoExecute', key: k, operator: 'Exists', tolerationSeconds: 300 });
    });
    spec.tolerations = tol;
    pod.status = { phase: 'Pending', qosClass: C.qosClass(pod) };
  }
  C.bootPodSpec = bootPodSpec;

  C.bindPodQuiet = function (cluster, pod, node) {
    pod.spec.nodeName = node;
    pod.status = pod.status || {};
    pod.status.conditions = [{ lastProbeTime: null, lastTransitionTime: pod.metadata.creationTimestamp, observedGeneration: 1, status: 'True', type: 'PodScheduled' }];
  };

  /* ---- Endpoints and EndpointSlices ---- */

  function resolveTargetPort(pod, sp) {
    var tp = sp.targetPort === undefined ? sp.port : sp.targetPort;
    if (typeof tp === 'number') return tp;
    if (/^\d+$/.test(String(tp))) return parseInt(tp, 10);
    var hit = null;
    (pod.spec.containers || []).forEach(function (c) { (c.ports || []).forEach(function (p) { if (p.name === tp && (p.protocol || 'TCP') === (sp.protocol || 'TCP')) hit = p.containerPort; }); });
    return hit;
  }
  C.resolveTargetPort = resolveTargetPort;

  function endpointsFor(cluster, svc, pods) {
    var ready = [], notReady = [];
    var ports = null;
    pods.forEach(function (p) {
      if (!p.status.podIP || !U.matchLabels(svc.spec.selector, p.metadata.labels || {})) return;
      if (p.status.phase === 'Succeeded' || p.status.phase === 'Failed') return;
      var pp = (svc.spec.ports || []).map(function (sp) { return { name: sp.name, port: resolveTargetPort(p, sp), protocol: sp.protocol || 'TCP', appProtocol: sp.appProtocol }; });
      if (pp.some(function (x) { return x.port === null; })) return;
      ports = ports || pp;
      var addr = { ip: p.status.podIP, nodeName: p.spec.nodeName, targetRef: { kind: 'Pod', name: p.metadata.name, namespace: p.metadata.namespace, uid: p.metadata.uid } };
      var ok = isReady(p) && !p.metadata.deletionTimestamp;
      if (ok || svc.spec.publishNotReadyAddresses) ready.push({ addr: addr, pod: p, ready: ok }); else notReady.push({ addr: addr, pod: p, ready: false });
    });
    var byIp = function (a, b) { return ipNum(a.addr.ip) - ipNum(b.addr.ip); };
    ready.sort(byIp);
    notReady.sort(byIp);
    return { ready: ready, notReady: notReady, ports: ports };
  }

  function ipNum(ip) { return ip.split('.').reduce(function (a, b) { return a * 256 + parseInt(b, 10); }, 0); }

  function epPorts(ports) {
    return (ports || []).map(function (p) { var o = {}; if (p.appProtocol) o.appProtocol = p.appProtocol; if (p.name) o.name = p.name; o.port = p.port; o.protocol = p.protocol; return o; });
  }

  function upsert(cluster, key, ns, name, build, existingFilter) {
    var existing = existingFilter ? existingFilter() : cluster._get(key, ns, name);
    var desired = build(existing);
    if (!existing) {
      C.seed(cluster, desired, 0);
      return;
    }
    var cur = {};
    var next = {};
    Object.keys(desired).forEach(function (k) { if (k !== 'metadata') { cur[k] = existing[k]; next[k] = desired[k]; } });
    var labelsSame = U.deepEqual(existing.metadata.labels || {}, desired.metadata.labels || {});
    if (U.deepEqual(cur, next) && labelsSame) return;
    Object.keys(existing).forEach(function (k) { if (k !== 'metadata' && k !== 'apiVersion' && k !== 'kind' && desired[k] === undefined) delete existing[k]; });
    Object.keys(desired).forEach(function (k) { if (k !== 'metadata') existing[k] = desired[k]; });
    existing.metadata.labels = desired.metadata.labels;
    if (desired.metadata.annotations) existing.metadata.annotations = Object.assign({}, existing.metadata.annotations || {}, desired.metadata.annotations);
    cluster._modified(existing);
  }

  function syncEndpoints(cluster, svc, podsByNs) {
    var ns = svc.metadata.namespace;
    var name = svc.metadata.name;
    if (svc.spec.type === 'ExternalName') return;
    var isKube = ns === 'default' && name === 'kubernetes';
    if (!svc.spec.selector && !isKube) return;
    var eps;
    if (isKube) {
      eps = { ready: [{ addr: { ip: '192.168.49.2' }, ready: true }], notReady: [], ports: [{ name: 'https', port: 8443, protocol: 'TCP' }] };
    } else {
      eps = endpointsFor(cluster, svc, podsByNs[ns] || (podsByNs[ns] = cluster._list('pods', ns)));
    }
    var now = iso(cluster);
    var svcLabels = Object.assign({}, svc.metadata.labels || {});
    upsert(cluster, 'endpoints', ns, name, function (existing) {
      var labels = Object.assign({}, svcLabels);
      if (!isKube) labels['endpoints.kubernetes.io/managed-by'] = 'endpoint-controller';
      var obj = { apiVersion: 'v1', kind: 'Endpoints', metadata: { name: name, namespace: ns, labels: labels } };
      if (!isKube) obj.metadata.annotations = { 'endpoints.kubernetes.io/last-change-trigger-time': existing && existing.metadata.annotations ? existing.metadata.annotations['endpoints.kubernetes.io/last-change-trigger-time'] || now : now };
      if (eps.ready.length || eps.notReady.length) {
        var subset = {};
        if (eps.ready.length) subset.addresses = eps.ready.map(function (e) { return e.addr; });
        if (eps.notReady.length) subset.notReadyAddresses = eps.notReady.map(function (e) { return e.addr; });
        subset.ports = epPorts(eps.ports);
        obj.subsets = [subset];
      }
      return obj;
    });
    var sliceState = state(cluster, 'slices', svc.metadata.uid);
    if (!sliceState.name) sliceState.name = isKube ? 'kubernetes' : name + '-' + U.randomSuffix(cluster.rng, 5);
    upsert(cluster, 'endpointslices.discovery.k8s.io', ns, sliceState.name, function () {
      var labels = Object.assign({}, svcLabels, { 'kubernetes.io/service-name': name });
      if (!isKube) labels['endpointslice.kubernetes.io/managed-by'] = 'endpointslice-controller.k8s.io';
      var obj = {
        apiVersion: 'discovery.k8s.io/v1', kind: 'EndpointSlice',
        metadata: { name: sliceState.name, namespace: ns, labels: labels },
        addressType: 'IPv4',
        endpoints: eps.ready.concat(eps.notReady).map(function (e) {
          var o = { addresses: [e.addr.ip], conditions: { ready: e.ready, serving: e.ready || !!(e.pod && isReady(e.pod)), terminating: !!(e.pod && e.pod.metadata.deletionTimestamp) } };
          if (e.addr.nodeName) o.nodeName = e.addr.nodeName;
          if (e.addr.targetRef) o.targetRef = e.addr.targetRef;
          return o;
        }),
        ports: eps.ports ? eps.ports.map(function (p) { var o = { name: p.name || '', port: p.port, protocol: p.protocol }; if (p.appProtocol) o.appProtocol = p.appProtocol; return o; }) : null,
      };
      if (!isKube) {
        obj.metadata.generateName = name + '-';
        obj.metadata.ownerReferences = [ownerRef(svc, 'v1', 'Service')];
        obj.metadata.annotations = { 'endpoints.kubernetes.io/last-change-trigger-time': now };
      }
      if (!obj.endpoints.length) obj.endpoints = null;
      return obj;
    });
  }

  function endpointsController(cluster) {
    var podsByNs = {};
    cluster._list('services', null).forEach(function (svc) { syncEndpoints(cluster, svc, podsByNs); });
  }

  function serviceStatusController(cluster) {
    cluster._list('services', null).forEach(function (svc) {
      if (svc.spec.type !== 'LoadBalancer') return;
      var want = cluster.tunnel ? { loadBalancer: { ingress: [{ ip: svc.spec.clusterIP, ipMode: 'VIP' }] } } : { loadBalancer: {} };
      cluster._setStatus(svc, want);
    });
  }

  KS.Cluster.prototype.setTunnel = function (on) {
    this.tunnel = !!on;
    serviceStatusController(this);
  };

  /* ---- PersistentVolumes ---- */

  function storageOf(o) { return U.parseQuantity((o.spec.resources && o.spec.resources.requests && o.spec.resources.requests.storage) || (o.spec.capacity && o.spec.capacity.storage) || '0'); }

  function bindClaim(cluster, pvc, pv, provisioned) {
    pv.spec.claimRef = { apiVersion: 'v1', kind: 'PersistentVolumeClaim', name: pvc.metadata.name, namespace: pvc.metadata.namespace, resourceVersion: pvc.metadata.resourceVersion, uid: pvc.metadata.uid };
    pv.status = { lastPhaseTransitionTime: iso(cluster), phase: 'Bound' };
    if (!provisioned) {
      pv.metadata.annotations = Object.assign({}, pv.metadata.annotations || {}, { 'pv.kubernetes.io/bound-by-controller': 'yes' });
    }
    cluster._modified(pv);
    pvc.spec.volumeName = pv.metadata.name;
    pvc.metadata.annotations = Object.assign({}, pvc.metadata.annotations || {}, { 'pv.kubernetes.io/bind-completed': 'yes', 'pv.kubernetes.io/bound-by-controller': 'yes' });
    pvc.status = { accessModes: U.clone(pv.spec.accessModes), capacity: { storage: pv.spec.capacity.storage }, phase: 'Bound' };
    cluster._modified(pvc);
  }

  function syncClaim(cluster, pvc) {
    if (pvc.metadata.deletionTimestamp || pvc.status.phase === 'Bound') return;
    var st = state(cluster, 'pvc', pvc.metadata.uid);
    var ns = pvc.metadata.namespace;
    var pvs = cluster._list('persistentvolumes', null);
    if (pvc.spec.volumeName) {
      var pv0 = cluster._get('persistentvolumes', null, pvc.spec.volumeName);
      if (pv0 && (!pv0.spec.claimRef || pv0.spec.claimRef.uid === pvc.metadata.uid)) bindClaim(cluster, pvc, pv0, false);
      return;
    }
    var cls = pvc.spec.storageClassName || '';
    var want = storageOf(pvc);
    var modes = pvc.spec.accessModes || [];
    var candidates = pvs.filter(function (pv) {
      if (pv.status.phase !== 'Available' || pv.spec.claimRef) return false;
      if ((pv.spec.storageClassName || '') !== cls) return false;
      if (!modes.every(function (m) { return (pv.spec.accessModes || []).indexOf(m) >= 0; })) return false;
      if (storageOf(pv) < want) return false;
      if (pvc.spec.selector && !U.matchLabels(pvc.spec.selector, pv.metadata.labels || {})) return false;
      return true;
    }).sort(function (a, b) { return storageOf(a) - storageOf(b); });
    if (candidates.length) { bindClaim(cluster, pvc, candidates[0], false); return; }
    var sc = cls ? cluster._get('storageclasses.storage.k8s.io', null, cls) : null;
    if (!sc) {
      if (!st.warned || cluster.time - st.warned > 15000) {
        cluster.recordEvent(pvc, 'Normal', 'FailedBinding', cls ? 'storageclass.storage.k8s.io "' + cls + '" not found' : 'no persistent volumes available for this claim and no storage class is set', 'persistentvolume-controller');
        st.warned = cluster.time;
      }
      return;
    }
    var selected = pvc.metadata.annotations && pvc.metadata.annotations['volume.kubernetes.io/selected-node'];
    if (sc.volumeBindingMode === 'WaitForFirstConsumer' && !selected) {
      if (!st.warned || cluster.time - st.warned > 15000) {
        cluster.recordEvent(pvc, 'Normal', 'WaitForFirstConsumer', 'waiting for first consumer to be created before binding', 'persistentvolume-controller');
        st.warned = cluster.time;
      }
      return;
    }
    var hostpath = /hostpath/.test(sc.provisioner || '');
    if (!st.provisionAt) {
      st.provisionAt = cluster.time + 700;
      pvc.metadata.annotations = Object.assign({}, pvc.metadata.annotations || {}, { 'volume.beta.kubernetes.io/storage-provisioner': sc.provisioner, 'volume.kubernetes.io/storage-provisioner': sc.provisioner });
      cluster._modified(pvc);
      cluster.recordEvent(pvc, 'Normal', 'ExternalProvisioning', "Waiting for a volume to be created either by the external provisioner '" + sc.provisioner + "' or manually by the system administrator. If volume creation is delayed, please verify that your external provisioner is running and correctly registered.", 'persistentvolume-controller');
      if (hostpath) cluster.recordEvent(pvc, 'Normal', 'Provisioning', 'External provisioner is provisioning volume for claim "' + ns + '/' + pvc.metadata.name + '"', sc.provisioner + '_minikube_' + U.hexDigest('prov', 8) + '-' + U.hexDigest('prov2', 4));
      return;
    }
    if (!hostpath || cluster.time < st.provisionAt) return;
    var pvName = 'pvc-' + pvc.metadata.uid;
    if (cluster._get('persistentvolumes', null, pvName)) return;
    var pv = C.seed(cluster, {
      apiVersion: 'v1', kind: 'PersistentVolume',
      metadata: { name: pvName, annotations: { hostPathProvisionerIdentity: U.uid(U.rng('hp' + pvName)), 'pv.kubernetes.io/provisioned-by': sc.provisioner }, finalizers: ['kubernetes.io/pv-protection'] },
      spec: { accessModes: U.clone(modes), capacity: { storage: pvc.spec.resources.requests.storage }, hostPath: { path: '/tmp/hostpath-provisioner/' + ns + '/' + pvc.metadata.name, type: '' }, persistentVolumeReclaimPolicy: sc.reclaimPolicy || 'Delete', storageClassName: cls, volumeMode: pvc.spec.volumeMode || 'Filesystem' },
      status: { phase: 'Pending' },
    }, 0);
    bindClaim(cluster, pvc, pv, true);
    cluster.recordEvent(pvc, 'Normal', 'ProvisioningSucceeded', 'Successfully provisioned volume ' + pvName, sc.provisioner + '_minikube_' + U.hexDigest('prov', 8) + '-' + U.hexDigest('prov2', 4));
  }

  function syncVolume(cluster, pv) {
    var phase = pv.status && pv.status.phase;
    if (pv.metadata.deletionTimestamp) return;
    if (!pv.spec.claimRef) {
      if (phase !== 'Available') cluster._setStatus(pv, { lastPhaseTransitionTime: iso(cluster), phase: 'Available' });
      return;
    }
    var ref = pv.spec.claimRef;
    var pvc = cluster._get('persistentvolumeclaims', ref.namespace, ref.name);
    if (pvc && (!ref.uid || pvc.metadata.uid === ref.uid)) {
      if (!ref.uid && pvc.status.phase !== 'Bound') bindClaim(cluster, pvc, pv, false);
      return;
    }
    if (phase === 'Bound' || phase === 'Pending') {
      var policy = pv.spec.persistentVolumeReclaimPolicy || 'Retain';
      if (policy === 'Delete') {
        cluster.delete('persistentvolumes', null, pv.metadata.name, { user: CTRL });
        if (pv.spec.hostPath) {
          var nfs = C.nodeFs(cluster, 'minikube');
          nfs.remove(pv.spec.hostPath.path, { recursive: true });
        }
      } else {
        cluster._setStatus(pv, { lastPhaseTransitionTime: iso(cluster), phase: 'Released' });
      }
    }
  }

  function storageController(cluster) {
    cluster._list('persistentvolumeclaims', null).forEach(function (pvc) { syncClaim(cluster, pvc); });
    cluster._list('persistentvolumes', null).forEach(function (pv) { syncVolume(cluster, pv); });
  }

  /* ---- finalizers, namespaces, garbage collection ---- */

  function removeFinalizer(cluster, obj, name) {
    var f = obj.metadata.finalizers || [];
    if (f.indexOf(name) < 0) return;
    obj.metadata.finalizers = f.filter(function (x) { return x !== name; });
    if (!obj.metadata.finalizers.length) delete obj.metadata.finalizers;
    cluster._modified(obj);
  }
  C.removeFinalizer = removeFinalizer;

  function finalizerController(cluster) {
    Object.keys(cluster.db).forEach(function (key) {
      var def = cluster.kinds.byKey[key];
      if (!def || def.kind === 'Pod' || def.kind === 'Namespace') return;
      cluster.db[key].forEach(function (o) {
        if (!o.metadata.deletionTimestamp) return;
        var fin = o.metadata.finalizers || [];
        if (fin.indexOf('kubernetes.io/pvc-protection') >= 0) {
          var inUse = cluster._list('pods', o.metadata.namespace).some(function (p) {
            return p.status.phase !== 'Succeeded' && p.status.phase !== 'Failed' && (p.spec.volumes || []).some(function (v) { return v.persistentVolumeClaim && v.persistentVolumeClaim.claimName === o.metadata.name; });
          });
          if (!inUse) removeFinalizer(cluster, o, 'kubernetes.io/pvc-protection');
        }
        if (fin.indexOf('kubernetes.io/pv-protection') >= 0) {
          var ref = o.spec.claimRef;
          if (!ref || !cluster._get('persistentvolumeclaims', ref.namespace, ref.name) || (o.status && o.status.phase !== 'Bound')) removeFinalizer(cluster, o, 'kubernetes.io/pv-protection');
        }
        if (fin.indexOf('foregroundDeletion') >= 0) {
          var deps = cluster.dependents(o.metadata.uid);
          deps.forEach(function (d) { if (!d.metadata.deletionTimestamp) cluster.delete(cluster._defFor(d), d.metadata.namespace, d.metadata.name, { user: CTRL, propagationPolicy: 'Foreground' }); });
          if (!deps.length) removeFinalizer(cluster, o, 'foregroundDeletion');
        }
        if (!(o.metadata.finalizers || []).length && cluster._get(def, o.metadata.namespace, o.metadata.name) === o) cluster._remove(def, o);
      });
    });
  }

  function gcController(cluster) {
    var q = cluster._gcQueue;
    if (!q || !q.length) return;
    cluster._gcQueue = [];
    var later = [];
    q.forEach(function (item) {
      if (cluster.time < item.at) { later.push(item); return; }
      cluster.dependents(item.uid).forEach(function (d) {
        var refs = d.metadata.ownerReferences || [];
        var alive = refs.some(function (r) { return r.uid !== item.uid && ownerExists(cluster, r, d.metadata.namespace); });
        if (alive) {
          d.metadata.ownerReferences = refs.filter(function (r) { return r.uid !== item.uid; });
          cluster._indexOwners(d, true);
          cluster._modified(d);
          return;
        }
        if (d.metadata.deletionTimestamp) return;
        cluster.delete(cluster._defFor(d), d.metadata.namespace, d.metadata.name, { user: CTRL });
      });
    });
    cluster._gcQueue = later.concat(cluster._gcQueue);
  }

  function ownerExists(cluster, ref, ns) {
    var def = cluster.kinds.forObject(ref.apiVersion, ref.kind);
    if (!def) return false;
    var o = cluster._get(def, def.namespaced ? ns : null, ref.name);
    return !!o && o.metadata.uid === ref.uid;
  }

  function namespaceController(cluster) {
    cluster._list('namespaces', null).forEach(function (ns) {
      if (!ns.metadata.deletionTimestamp) return;
      var name = ns.metadata.name;
      var remaining = 0;
      var kinds = {};
      cluster.kinds.all().forEach(function (def) {
        if (!def.namespaced) return;
        var items = cluster._list(def, name);
        if (!items.length) return;
        if (def.kind === 'Event') { items.forEach(function (e) { cluster._remove(def, e); }); return; }
        remaining += items.length;
        kinds[def.plural + (def.group ? '.' + def.group : '')] = items.length;
        items.forEach(function (o) {
          if (!o.metadata.deletionTimestamp) cluster.delete(def, name, o.metadata.name, { user: CTRL });
          else if (def.kind !== 'Pod' && !(o.metadata.finalizers || []).length) cluster._remove(def, o);
        });
      });
      var t = iso(cluster);
      var conds = [
        { lastTransitionTime: t, message: 'All resources successfully discovered', reason: 'ResourcesDiscovered', status: 'False', type: 'NamespaceDeletionDiscoveryFailure' },
        { lastTransitionTime: t, message: 'All legacy kube types successfully parsed', reason: 'ParsedGroupVersions', status: 'False', type: 'NamespaceDeletionGroupVersionParsingFailure' },
        { lastTransitionTime: t, message: 'All content successfully deleted, may be waiting on finalization', reason: 'ContentDeleted', status: 'False', type: 'NamespaceDeletionContentFailure' },
        remaining ? { lastTransitionTime: t, message: 'Some resources are remaining: ' + Object.keys(kinds).map(function (k) { return k + ' has ' + kinds[k] + ' resource instances'; }).join(', '), reason: 'SomeResourcesRemain', status: 'True', type: 'NamespaceContentRemaining' }
          : { lastTransitionTime: t, message: 'All content successfully removed', reason: 'ContentRemoved', status: 'False', type: 'NamespaceContentRemaining' },
        { lastTransitionTime: t, message: 'All content-preserving finalizers finished', reason: 'ContentHasNoFinalizers', status: 'False', type: 'NamespaceFinalizersRemaining' },
      ];
      var prev = ns.status && ns.status.conditions;
      if (!prev || prev.map(function (c) { return c.status + c.message; }).join() !== conds.map(function (c) { return c.status + c.message; }).join()) {
        ns.status = { conditions: conds, phase: 'Terminating' };
        cluster._modified(ns);
      }
      if (!remaining) cluster._remove(cluster.kinds.byKey.namespaces, ns);
    });
  }

  /* ---- nodes: cordon taint, NoExecute eviction ---- */

  function nodeController(cluster) {
    cluster._list('nodes', null).forEach(function (node) {
      var taints = node.spec.taints || [];
      var has = taints.some(function (t) { return t.key === 'node.kubernetes.io/unschedulable'; });
      if (node.spec.unschedulable && !has) {
        node.spec.taints = taints.concat([{ effect: 'NoSchedule', key: 'node.kubernetes.io/unschedulable', timeAdded: iso(cluster) }]);
        cluster._modified(node);
        cluster.recordEvent(node, 'Normal', 'NodeNotSchedulable', 'Node ' + node.metadata.name + ' status is now: NodeNotSchedulable', 'kubelet', { host: node.metadata.name });
      } else if (!node.spec.unschedulable && has) {
        node.spec.taints = taints.filter(function (t) { return t.key !== 'node.kubernetes.io/unschedulable'; });
        if (!node.spec.taints.length) delete node.spec.taints;
        cluster._modified(node);
        cluster.recordEvent(node, 'Normal', 'NodeSchedulable', 'Node ' + node.metadata.name + ' status is now: NodeSchedulable', 'kubelet', { host: node.metadata.name });
      }
      var noExec = (node.spec.taints || []).filter(function (t) { return t.effect === 'NoExecute'; });
      if (!noExec.length) return;
      cluster._list('pods', null).forEach(function (p) {
        if (p.spec.nodeName !== node.metadata.name || p.metadata.deletionTimestamp) return;
        var untolerated = noExec.filter(function (t) { return !C.tolerates(p.spec.tolerations, t); });
        var limited = noExec.map(function (t) {
          var tol = (p.spec.tolerations || []).filter(function (x) { return C.tolerates([x], t) && x.tolerationSeconds !== undefined; })[0];
          return tol ? { taint: t, secs: tol.tolerationSeconds } : null;
        }).filter(Boolean);
        var st = state(cluster, 'taintEvict', p.metadata.uid);
        var due = untolerated.length ? cluster.time : null;
        limited.forEach(function (l) {
          var added = l.taint.timeAdded ? Date.parse(l.taint.timeAdded) : cluster.time;
          var at = added + l.secs * 1000;
          if (due === null || at < due) due = at;
        });
        if (due === null || cluster.time < due) return;
        if (st.done) return;
        st.done = true;
        cluster.recordEvent(p, 'Normal', 'TaintManagerEviction', 'Marking for deletion Pod ' + p.metadata.namespace + '/' + p.metadata.name, 'taint-eviction-controller');
        cluster.delete('pods', p.metadata.namespace, p.metadata.name, { user: CTRL });
      });
    });
  }

  function rsController(cluster) { cluster._list('replicasets.apps', null).forEach(function (rs) { syncReplicaSet(cluster, rs); }); }
  function deploymentController(cluster) { cluster._list('deployments.apps', null).forEach(function (d) { syncDeployment(cluster, d); }); }

  // Runs fn at most every `ms` of simulated time, but always on the zero-time pass after an API write.
  function throttle(fn, ms, name) {
    return function (cluster, dt) {
      var st = state(cluster, 'throttle', name);
      if (dt > 0 && st.at !== undefined && cluster.time - st.at < ms) return;
      st.at = cluster.time;
      fn(cluster, dt);
    };
  }

  C.installControllers = function (cluster) {
    var list = (C.kubeletControllers || []).concat([
      { name: 'deployment', fn: deploymentController },
      { name: 'replicaset', fn: rsController },
    ]).concat(C.workloadControllers || []).concat([
      { name: 'endpoints', fn: endpointsController },
      { name: 'service-lb', fn: serviceStatusController },
      { name: 'storage', fn: storageController },
      { name: 'finalizers', fn: finalizerController },
      { name: 'garbage-collector', fn: gcController },
      { name: 'namespace', fn: namespaceController },
      { name: 'node-lifecycle', fn: nodeController },
    ]).concat(C.lateControllers || []);
    var every = { deployment: 200, replicaset: 200, endpoints: 300, 'service-lb': 500, storage: 300, finalizers: 500, 'garbage-collector': 200, namespace: 500, 'node-lifecycle': 500, statefulset: 300, daemonset: 300, cronjob: 500, job: 300 };
    list.forEach(function (c) { cluster.addController(c.name, every[c.name] ? throttle(c.fn, every[c.name], c.name) : c.fn); });
  };

  C.syncDeployment = syncDeployment;
  C.syncReplicaSet = syncReplicaSet;
  C.endpointsController = endpointsController;
})();

/* ---------- 3. StatefulSets, DaemonSets, Jobs, CronJobs, HPA, metrics, quotas, PDBs ---------- */
(function () {
  'use strict';

  var KS = globalThis.KubeSim;
  var U = KS.util;
  var C = KS._c;
  var CTRL = C.CONTROLLER;

  function iso(cluster, t) { return U.isoTime(t === undefined ? cluster.time : t); }
  var state = C.ctrlState, owned = C.owned, ownerRef = C.ownerRef, isActive = C.isActive, isReady = C.isReady, isAvailable = C.isAvailable, setCondition = C.setCondition;

  function every(cluster, key, ms) {
    var s = state(cluster, 'timers', key);
    if (s.at !== undefined && cluster.time - s.at < ms) return false;
    s.at = cluster.time;
    return true;
  }

  function order(obj, keys) {
    var o = {};
    keys.forEach(function (k) { if (obj[k] !== undefined && obj[k] !== null && !(obj[k] === 0 && keys.zeroOk && keys.zeroOk.indexOf(k) < 0)) o[k] = obj[k]; });
    return o;
  }

  /* ---- ControllerRevisions (shared by StatefulSets and DaemonSets) ---- */

  function revisionFor(cluster, owner, kind, template) {
    var hash = U.podTemplateHash(template).slice(0, 10);
    var name = owner.metadata.name + '-' + hash;
    var ns = owner.metadata.namespace;
    var existing = cluster._get('controllerrevisions.apps', ns, name);
    if (!existing) {
      var revs = owned(cluster, owner, 'controllerrevisions.apps');
      var max = revs.reduce(function (m, r) { return Math.max(m, r.revision || 0); }, 0);
      C.seed(cluster, {
        apiVersion: 'apps/v1', kind: 'ControllerRevision',
        metadata: { name: name, namespace: ns, labels: Object.assign({}, (template.metadata && template.metadata.labels) || {}, { 'controller-revision-hash': hash }), ownerReferences: [ownerRef(owner, 'apps/v1', kind)] },
        data: { spec: { template: { $patch: 'replace', metadata: template.metadata, spec: template.spec } } },
        revision: max + 1,
      }, 0);
    }
    return { name: name, hash: hash };
  }

  /* ---- StatefulSet ---- */

  function ordinalOf(sts, pod) {
    var m = new RegExp('^' + sts.metadata.name.replace(/[.]/g, '\\.') + '-(\\d+)$').exec(pod.metadata.name);
    return m ? parseInt(m[1], 10) : -1;
  }

  function stsPodRunningReady(cluster, p) { return p && p.status.phase === 'Running' && isReady(p) && !p.metadata.deletionTimestamp; }

  function createStsPod(cluster, sts, ordinal, rev) {
    var ns = sts.metadata.namespace;
    var name = sts.metadata.name + '-' + ordinal;
    var claims = sts.spec.volumeClaimTemplates || [];
    for (var i = 0; i < claims.length; i++) {
      var t = claims[i];
      var claimName = t.metadata.name + '-' + name;
      if (cluster._get('persistentvolumeclaims', ns, claimName)) continue;
      var pvc = { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: claimName, namespace: ns, labels: Object.assign({}, (sts.spec.selector && sts.spec.selector.matchLabels) || {}, (t.metadata && t.metadata.labels) || {}) }, spec: U.clone(t.spec) };
      var pr = cluster.create(pvc, { user: CTRL });
      if (!pr.ok) {
        cluster.recordEvent(sts, 'Warning', 'FailedCreate', 'create Claim ' + claimName + ' for Pod ' + name + ' in StatefulSet ' + sts.metadata.name + ' failed error: ' + pr.status.message, 'statefulset-controller');
        return false;
      }
      cluster.recordEvent(sts, 'Normal', 'SuccessfulCreate', 'create Claim ' + claimName + ' Pod ' + name + ' in StatefulSet ' + sts.metadata.name + ' success', 'statefulset-controller');
    }
    var res = C.createPodFromTemplate(cluster, sts, sts.spec.template, ownerRef(sts, 'apps/v1', 'StatefulSet'), {
      name: name, hostname: name, subdomain: sts.spec.serviceName || undefined,
      labels: { 'apps.kubernetes.io/pod-index': String(ordinal), 'controller-revision-hash': rev.name, 'statefulset.kubernetes.io/pod-name': name },
      mutate: function (pod) {
        claims.forEach(function (t) {
          var vols = pod.spec.volumes || [];
          var claimName = t.metadata.name + '-' + name;
          vols = vols.filter(function (v) { return v.name !== t.metadata.name; });
          vols.unshift({ name: t.metadata.name, persistentVolumeClaim: { claimName: claimName } });
          pod.spec.volumes = vols;
        });
      },
    });
    if (!res.ok) {
      cluster.recordEvent(sts, 'Warning', 'FailedCreate', 'create Pod ' + name + ' in StatefulSet ' + sts.metadata.name + ' failed error: ' + res.status.message, 'statefulset-controller');
      return false;
    }
    cluster.recordEvent(sts, 'Normal', 'SuccessfulCreate', 'create Pod ' + name + ' in StatefulSet ' + sts.metadata.name + ' successful', 'statefulset-controller');
    return true;
  }

  function syncStatefulSet(cluster, sts) {
    if (sts.metadata.deletionTimestamp) return;
    var ns = sts.metadata.namespace;
    var rev = revisionFor(cluster, sts, 'StatefulSet', sts.spec.template);
    var pods = owned(cluster, sts, 'pods');
    var byOrd = {};
    pods.forEach(function (p) { var o = ordinalOf(sts, p); if (o >= 0) byOrd[o] = p; });
    var want = sts.spec.replicas === undefined ? 1 : sts.spec.replicas;
    var parallel = sts.spec.podManagementPolicy === 'Parallel';
    var i, p;
    for (i = 0; i < want; i++) {
      p = byOrd[i];
      if (p && (p.status.phase === 'Failed' || p.status.phase === 'Succeeded') && !p.metadata.deletionTimestamp) {
        cluster.delete('pods', ns, p.metadata.name, { user: CTRL, gracePeriodSeconds: 0, force: true });
        cluster.recordEvent(sts, 'Normal', 'SuccessfulDelete', 'delete Pod ' + p.metadata.name + ' in StatefulSet ' + sts.metadata.name + ' successful', 'statefulset-controller');
        if (!parallel) return statefulSetStatus(cluster, sts, rev);
        continue;
      }
      if (!p) {
        if (!createStsPod(cluster, sts, i, rev)) break;
        if (!parallel) return statefulSetStatus(cluster, sts, rev);
        continue;
      }
      if (!parallel && !stsPodRunningReady(cluster, p)) return statefulSetStatus(cluster, sts, rev);
    }
    var extra = Object.keys(byOrd).map(Number).filter(function (o) { return o >= want; }).sort(function (a, b) { return b - a; });
    if (extra.length) {
      var victims = parallel ? extra : [extra[0]];
      if (!parallel && byOrd[extra[0]].metadata.deletionTimestamp) return statefulSetStatus(cluster, sts, rev);
      victims.forEach(function (o) {
        var vp = byOrd[o];
        if (vp.metadata.deletionTimestamp) return;
        cluster.delete('pods', ns, vp.metadata.name, { user: CTRL });
        cluster.recordEvent(sts, 'Normal', 'SuccessfulDelete', 'delete Pod ' + vp.metadata.name + ' in StatefulSet ' + sts.metadata.name + ' successful', 'statefulset-controller');
      });
      return statefulSetStatus(cluster, sts, rev);
    }
    var strategy = sts.spec.updateStrategy || { type: 'RollingUpdate' };
    if (strategy.type === 'RollingUpdate') {
      var partition = (strategy.rollingUpdate && strategy.rollingUpdate.partition) || 0;
      var all = Object.keys(byOrd).map(Number).filter(function (o) { return o < want; }).sort(function (a, b) { return b - a; });
      if (all.every(function (o) { return stsPodRunningReady(cluster, byOrd[o]) || (byOrd[o].metadata.labels || {})['controller-revision-hash'] === rev.name; })) {
        for (var k = 0; k < all.length; k++) {
          var op = byOrd[all[k]];
          if (all[k] < partition) break;
          if ((op.metadata.labels || {})['controller-revision-hash'] !== rev.name) {
            if (op.metadata.deletionTimestamp) break;
            if (all.some(function (o) { return !stsPodRunningReady(cluster, byOrd[o]); })) break;
            cluster.delete('pods', ns, op.metadata.name, { user: CTRL });
            cluster.recordEvent(sts, 'Normal', 'SuccessfulDelete', 'delete Pod ' + op.metadata.name + ' in StatefulSet ' + sts.metadata.name + ' successful', 'statefulset-controller');
            break;
          }
        }
      }
    }
    statefulSetStatus(cluster, sts, rev);
  }

  function statefulSetStatus(cluster, sts, rev) {
    var pods = owned(cluster, sts, 'pods').filter(function (p) { return !p.metadata.deletionTimestamp || true; });
    var active = pods.filter(function (p) { return p.status.phase !== 'Succeeded' && p.status.phase !== 'Failed'; });
    var old = sts.status || {};
    var updated = active.filter(function (p) { return (p.metadata.labels || {})['controller-revision-hash'] === rev.name; }).length;
    var currentRevision = old.currentRevision || rev.name;
    if (updated === active.length && active.length === sts.spec.replicas) currentRevision = rev.name;
    var current = active.filter(function (p) { return (p.metadata.labels || {})['controller-revision-hash'] === currentRevision; }).length;
    var status = {
      availableReplicas: active.filter(function (p) { return isAvailable(cluster, p, sts.spec.minReadySeconds || 0); }).length,
      collisionCount: 0,
      currentReplicas: current,
      currentRevision: currentRevision,
      observedGeneration: sts.metadata.generation,
      readyReplicas: active.filter(isReady).length,
      replicas: active.length,
      updateRevision: rev.name,
      updatedReplicas: updated,
    };
    var out = {};
    Object.keys(status).forEach(function (k) { if (status[k] !== 0 || k === 'replicas' || k === 'collisionCount' || k === 'availableReplicas') out[k] = status[k]; });
    cluster._setStatus(sts, out);
  }

  /* ---- DaemonSet ---- */

  var DS_TOLERATIONS = [
    { effect: 'NoExecute', key: 'node.kubernetes.io/not-ready', operator: 'Exists' },
    { effect: 'NoExecute', key: 'node.kubernetes.io/unreachable', operator: 'Exists' },
    { effect: 'NoSchedule', key: 'node.kubernetes.io/disk-pressure', operator: 'Exists' },
    { effect: 'NoSchedule', key: 'node.kubernetes.io/memory-pressure', operator: 'Exists' },
    { effect: 'NoSchedule', key: 'node.kubernetes.io/pid-pressure', operator: 'Exists' },
    { effect: 'NoSchedule', key: 'node.kubernetes.io/unschedulable', operator: 'Exists' },
  ];

  function dsTolerations(spec) {
    var tol = (spec.tolerations || []).slice();
    var extra = DS_TOLERATIONS.slice();
    if (spec.hostNetwork) extra.push({ effect: 'NoSchedule', key: 'node.kubernetes.io/network-unavailable', operator: 'Exists' });
    extra.forEach(function (t) { if (!tol.some(function (x) { return x.key === t.key && x.effect === t.effect; })) tol.push(t); });
    return tol;
  }

  function dsEligible(ds, node) {
    var probe = { spec: { nodeSelector: ds.spec.template.spec.nodeSelector, affinity: ds.spec.template.spec.affinity, tolerations: dsTolerations(ds.spec.template.spec) }, metadata: { labels: {} } };
    if (!C.nodeAffinityOk(probe, node)) return false;
    return (node.spec.taints || []).every(function (t) { return (t.effect !== 'NoSchedule' && t.effect !== 'NoExecute') || C.tolerates(probe.spec.tolerations, t); });
  }

  function dsPodFor(cluster, ds, node, rev) {
    var gen = String(ds.metadata.generation || 1);
    return C.createPodFromTemplate(cluster, ds, ds.spec.template, ownerRef(ds, 'apps/v1', 'DaemonSet'), {
      labels: { 'controller-revision-hash': rev.hash, 'pod-template-generation': gen },
      mutate: function (pod) {
        pod.spec.tolerations = dsTolerations(pod.spec);
        pod.spec.affinity = Object.assign({}, pod.spec.affinity || {}, { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchFields: [{ key: 'metadata.name', operator: 'In', values: [node.metadata.name] }] }] } } });
      },
    });
  }

  function nodeOfPod(p) {
    var na = p.spec.affinity && p.spec.affinity.nodeAffinity && p.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution;
    var term = na && na.nodeSelectorTerms && na.nodeSelectorTerms[0];
    var f = term && (term.matchFields || [])[0];
    return p.spec.nodeName || (f && f.values && f.values[0]) || null;
  }

  function syncDaemonSet(cluster, ds) {
    if (ds.metadata.deletionTimestamp) return;
    var ns = ds.metadata.namespace;
    var rev = revisionFor(cluster, ds, 'DaemonSet', ds.spec.template);
    var nodes = cluster._list('nodes', null);
    var pods = owned(cluster, ds, 'pods').filter(isActive);
    var byNode = {};
    pods.forEach(function (p) { var n = nodeOfPod(p); (byNode[n] = byNode[n] || []).push(p); });
    var eligible = nodes.filter(function (n) { return dsEligible(ds, n); });
    var eligibleNames = eligible.map(function (n) { return n.metadata.name; });
    eligible.forEach(function (n) {
      if (byNode[n.metadata.name] && byNode[n.metadata.name].length) return;
      var r = dsPodFor(cluster, ds, n, rev);
      if (r.ok) cluster.recordEvent(ds, 'Normal', 'SuccessfulCreate', 'Created pod: ' + r.object.metadata.name, 'daemonset-controller');
      else cluster.recordEvent(ds, 'Warning', 'FailedCreate', 'Error creating: ' + r.status.message, 'daemonset-controller');
    });
    Object.keys(byNode).forEach(function (n) {
      if (eligibleNames.indexOf(n) < 0) byNode[n].forEach(function (p) {
        cluster.delete('pods', ns, p.metadata.name, { user: CTRL });
        cluster.recordEvent(ds, 'Normal', 'SuccessfulDelete', 'Deleted pod: ' + p.metadata.name, 'daemonset-controller');
      });
    });
    var strategy = ds.spec.updateStrategy || { type: 'RollingUpdate' };
    if (strategy.type === 'RollingUpdate') {
      var outdated = pods.filter(function (p) { return (p.metadata.labels || {})['controller-revision-hash'] !== rev.hash; });
      var unavailable = pods.filter(function (p) { return !isReady(p); }).length;
      var maxUnav = C.intOrPercent((strategy.rollingUpdate || {}).maxUnavailable === undefined ? 1 : strategy.rollingUpdate.maxUnavailable, eligible.length, true) || 1;
      if (outdated.length && unavailable < maxUnav) {
        var v = outdated.filter(function (p) { return !p.metadata.deletionTimestamp; })[0];
        if (v) {
          cluster.delete('pods', ns, v.metadata.name, { user: CTRL });
          cluster.recordEvent(ds, 'Normal', 'SuccessfulDelete', 'Deleted pod: ' + v.metadata.name, 'daemonset-controller');
        }
      }
    }
    var all = owned(cluster, ds, 'pods').filter(isActive);
    var scheduled = all.filter(function (p) { return eligibleNames.indexOf(nodeOfPod(p)) >= 0; });
    var ready = scheduled.filter(isReady).length;
    var available = scheduled.filter(function (p) { return isAvailable(cluster, p, ds.spec.minReadySeconds || 0); }).length;
    var status = {
      currentNumberScheduled: scheduled.length, desiredNumberScheduled: eligible.length, numberAvailable: available,
      numberMisscheduled: all.length - scheduled.length, numberReady: ready, numberUnavailable: Math.max(0, eligible.length - available),
      observedGeneration: ds.metadata.generation, updatedNumberScheduled: scheduled.filter(function (p) { return (p.metadata.labels || {})['controller-revision-hash'] === rev.hash; }).length,
    };
    var out = {};
    Object.keys(status).forEach(function (k) { if (status[k] !== 0 || /^(currentNumberScheduled|desiredNumberScheduled|numberMisscheduled|numberReady)$/.test(k)) out[k] = status[k]; });
    cluster._setStatus(ds, out);
  }

  C.bootDaemonSet = function (cluster, d, ageMs) {
    var ds = C.seed(cluster, {
      apiVersion: 'apps/v1', kind: 'DaemonSet',
      metadata: { name: d.name, namespace: d.namespace, labels: d.labels, annotations: { 'deprecated.daemonset.template.generation': '1' } },
      spec: { selector: { matchLabels: U.clone(d.labels) }, template: U.clone(d.template) },
    }, ageMs);
    return C.bootDaemonSetPods(cluster, ds, ageMs);
  };

  // A DaemonSet as it looks ageMs after it was created: one running Pod per node.
  C.bootDaemonSetPods = function (cluster, ds, ageMs) {
    var rev = revisionFor(cluster, ds, 'DaemonSet', ds.spec.template);
    var nodes = cluster._list('nodes', null);
    nodes.forEach(function (n, i) {
      var tpl = U.clone(ds.spec.template);
      var p = C.seed(cluster, {
        apiVersion: 'v1', kind: 'Pod',
        metadata: { name: ds.metadata.name + '-' + U.randomSuffix(cluster.rng, 5), namespace: ds.metadata.namespace, labels: Object.assign({}, tpl.metadata.labels, { 'controller-revision-hash': rev.hash, 'pod-template-generation': '1' }), ownerReferences: [ownerRef(ds, 'apps/v1', 'DaemonSet')] },
        spec: tpl.spec,
      }, ageMs - 200 - i * 20000);
      p.spec.tolerations = dsTolerations(p.spec);
      p.spec.affinity = { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchFields: [{ key: 'metadata.name', operator: 'In', values: [n.metadata.name] }] }] } } };
      C.bootPodSpec(cluster, p);
      C.bindPodQuiet(cluster, p, n.metadata.name);
      C.bootPod(cluster, p, ageMs - 2000 - i * 20000);
    });
    var count = nodes.length;
    ds.status = { currentNumberScheduled: count, desiredNumberScheduled: count, numberAvailable: count, numberMisscheduled: 0, numberReady: count, observedGeneration: 1, updatedNumberScheduled: count };
    return ds;
  };

  /* ---- Job ---- */

  function jobFinished(job) {
    return (job.status.conditions || []).some(function (c) { return (c.type === 'Complete' || c.type === 'Failed') && c.status === 'True'; });
  }
  C.jobFinished = jobFinished;

  function finishJob(cluster, job, ok, reason, message) {
    var now = iso(cluster);
    var st = U.clone(job.status || {});
    var conds = st.conditions || [];
    if (ok) {
      conds.push({ lastProbeTime: now, lastTransitionTime: now, message: 'Reached expected number of succeeded pods', reason: 'CompletionsReached', status: 'True', type: 'SuccessCriteriaMet' });
      conds.push({ lastProbeTime: now, lastTransitionTime: now, message: 'Reached expected number of succeeded pods', reason: 'CompletionsReached', status: 'True', type: 'Complete' });
      st.completionTime = now;
      cluster.recordEvent(job, 'Normal', 'Completed', 'Job completed', 'job-controller');
    } else {
      conds.push({ lastProbeTime: now, lastTransitionTime: now, message: message, reason: reason, status: 'True', type: 'FailureTarget' });
      conds.push({ lastProbeTime: now, lastTransitionTime: now, message: message, reason: reason, status: 'True', type: 'Failed' });
      cluster.recordEvent(job, 'Warning', reason, message, 'job-controller');
    }
    st.conditions = conds;
    delete st.active;
    st.ready = 0;
    st.terminating = 0;
    job.status = st;
    cluster._modified(job);
  }

  function syncJob(cluster, job) {
    if (job.metadata.deletionTimestamp) return;
    var spec = job.spec;
    var ns = job.metadata.namespace;
    var jst = state(cluster, 'job', job.metadata.uid);
    var pods = owned(cluster, job, 'pods');
    var status = job.status || {};
    if (jobFinished(job)) {
      if (spec.ttlSecondsAfterFinished !== undefined) {
        var fin = (status.conditions || []).filter(function (c) { return (c.type === 'Complete' || c.type === 'Failed') && c.status === 'True'; })[0];
        if (fin && cluster.time >= Date.parse(fin.lastTransitionTime) + spec.ttlSecondsAfterFinished * 1000) {
          cluster.delete('jobs.batch', ns, job.metadata.name, { user: CTRL, propagationPolicy: 'Background' });
        }
      }
      pods.filter(isActive).forEach(function (p) { cluster.delete('pods', ns, p.metadata.name, { user: CTRL }); });
      return;
    }
    var completions = spec.completions === undefined || spec.completions === null ? null : spec.completions;
    var parallelism = spec.parallelism === undefined ? 1 : spec.parallelism;
    var active = pods.filter(isActive);
    var succeeded = pods.filter(function (p) { return p.status.phase === 'Succeeded'; });
    var failedPods = pods.filter(function (p) { return p.status.phase === 'Failed'; });
    var restarts = spec.template.spec.restartPolicy === 'OnFailure' ? pods.reduce(function (a, p) { return a + (p.status.containerStatuses || []).reduce(function (x, c) { return x + (c.restartCount || 0); }, 0); }, 0) : 0;
    var failed = failedPods.length + restarts;
    var startTime = status.startTime || iso(cluster);
    var changed = !status.startTime && !spec.suspend;
    if (!spec.suspend && spec.activeDeadlineSeconds && cluster.time - Date.parse(startTime) >= spec.activeDeadlineSeconds * 1000) {
      active.forEach(function (p) { cluster.delete('pods', ns, p.metadata.name, { user: CTRL }); });
      job.status = Object.assign({}, status, { startTime: startTime, failed: failedPods.length + active.length });
      finishJob(cluster, job, false, 'DeadlineExceeded', 'Job was active longer than specified deadline');
      return;
    }
    if (failed > (spec.backoffLimit === undefined ? 6 : spec.backoffLimit)) {
      active.forEach(function (p) { cluster.delete('pods', ns, p.metadata.name, { user: CTRL }); });
      job.status = Object.assign({}, status, { startTime: startTime, failed: failedPods.length });
      finishJob(cluster, job, false, 'BackoffLimitExceeded', 'Job has reached the specified backoff limit');
      return;
    }
    var indexed = spec.completionMode === 'Indexed';
    var doneIdx = {};
    succeeded.forEach(function (p) { var ix = (p.metadata.annotations || {})['batch.kubernetes.io/job-completion-index']; if (ix !== undefined) doneIdx[ix] = true; });
    var succeededCount = indexed ? Object.keys(doneIdx).length : succeeded.length;
    var target = completions === null ? (succeededCount > 0 ? succeededCount : null) : completions;
    if (target !== null && succeededCount >= target && (completions !== null || active.length === 0)) {
      active.forEach(function (p) { cluster.delete('pods', ns, p.metadata.name, { user: CTRL }); });
      job.status = Object.assign({}, status, { startTime: startTime, succeeded: succeededCount, failed: failedPods.length || undefined, ready: 0, uncountedTerminatedPods: {} });
      if (indexed) job.status.completedIndexes = compressIndexes(Object.keys(doneIdx).map(Number));
      finishJob(cluster, job, true);
      return;
    }
    if (spec.suspend) {
      active.forEach(function (p) { cluster.delete('pods', ns, p.metadata.name, { user: CTRL }); });
      if (!(status.conditions || []).some(function (c) { return c.type === 'Suspended' && c.status === 'True'; })) {
        job.status = Object.assign({}, status, { conditions: (status.conditions || []).concat([{ lastProbeTime: iso(cluster), lastTransitionTime: iso(cluster), message: 'Job suspended', reason: 'JobSuspended', status: 'True', type: 'Suspended' }]) });
        cluster._modified(job);
        cluster.recordEvent(job, 'Normal', 'Suspended', 'Job suspended', 'job-controller');
      }
      return;
    }
    var remaining = target === null ? parallelism : Math.max(0, target - succeededCount);
    var wantActive = Math.min(parallelism, remaining);
    if (failedPods.length && failedPods.length > (jst.seenFailed || 0)) {
      jst.seenFailed = failedPods.length;
      jst.backoffUntil = cluster.time + Math.min(10000 * Math.pow(2, failedPods.length - 1), 360000);
    }
    if (active.length < wantActive && cluster.time >= (jst.backoffUntil || 0)) {
      var used = {};
      active.concat(succeeded).forEach(function (p) { var ix = (p.metadata.annotations || {})['batch.kubernetes.io/job-completion-index']; if (ix !== undefined) used[ix] = true; });
      for (var n = active.length; n < wantActive; n++) {
        var opts = {};
        if (indexed) {
          var idx = 0;
          while (used[idx] && idx < (completions || 0)) idx++;
          if (completions !== null && idx >= completions) break;
          used[idx] = true;
          opts.generateName = job.metadata.name + '-' + idx + '-';
          opts.annotations = { 'batch.kubernetes.io/job-completion-index': String(idx) };
          opts.labels = { 'batch.kubernetes.io/job-completion-index': String(idx) };
          opts.hostname = job.metadata.name + '-' + idx;
          (function (ix) {
            opts.mutate = function (pod) {
              (pod.spec.containers || []).forEach(function (c) { c.env = (c.env || []).concat([{ name: 'JOB_COMPLETION_INDEX', valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: "metadata.annotations['batch.kubernetes.io/job-completion-index']" } } }]); });
              void ix;
            };
          })(idx);
        }
        var res = C.createPodFromTemplate(cluster, job, spec.template, ownerRef(job, 'batch/v1', 'Job'), opts);
        if (!res.ok) { cluster.recordEvent(job, 'Warning', 'FailedCreate', 'Error creating: ' + res.status.message, 'job-controller'); jst.backoffUntil = cluster.time + 5000; break; }
        cluster.recordEvent(job, 'Normal', 'SuccessfulCreate', 'Created pod: ' + res.object.metadata.name, 'job-controller');
        active.push(res.live);
        changed = true;
      }
    } else if (active.length > wantActive) {
      active.slice(wantActive).forEach(function (p) { cluster.delete('pods', ns, p.metadata.name, { user: CTRL }); });
    }
    var st = { active: active.filter(isActive).length, failed: failedPods.length, ready: active.filter(isReady).length, startTime: startTime, succeeded: succeededCount, terminating: pods.filter(function (p) { return p.metadata.deletionTimestamp; }).length, uncountedTerminatedPods: {} };
    var out = {};
    ['active', 'completedIndexes', 'conditions', 'failed', 'ready', 'startTime', 'succeeded', 'terminating', 'uncountedTerminatedPods'].forEach(function (k) {
      if (k === 'conditions') { if (status.conditions && status.conditions.length) out.conditions = status.conditions.filter(function (c) { return c.type !== 'Suspended'; }); if (out.conditions && !out.conditions.length) delete out.conditions; return; }
      if (k === 'completedIndexes') { if (indexed && Object.keys(doneIdx).length) out.completedIndexes = compressIndexes(Object.keys(doneIdx).map(Number)); return; }
      if (k === 'ready' || k === 'terminating') { out[k] = st[k]; return; }
      if (st[k] !== undefined && st[k] !== 0) out[k] = st[k];
    });
    cluster._setStatus(job, out);
    void changed;
  }

  function compressIndexes(list) {
    list.sort(function (a, b) { return a - b; });
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var start = list[i];
      while (i + 1 < list.length && list[i + 1] === list[i] + 1) i++;
      out.push(start === list[i] ? String(start) : start + '-' + list[i]);
    }
    return out.join(',');
  }

  /* ---- CronJob ---- */

  var NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12, sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  var MACROS = { '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *' };
  var RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

  function parseCron(expr) {
    var s = String(expr || '').trim();
    var every = /^@every\s+(\S+)$/.exec(s);
    if (every) return { every: U.parseDuration(every[1]) };
    s = MACROS[s] || s;
    var f = s.split(/\s+/);
    if (f.length !== 5) return null;
    var sets = f.map(function (field, i) {
      var set = {};
      var lo = RANGES[i][0], hi = RANGES[i][1];
      field.split(',').forEach(function (part) {
        var m = /^(\*|\?|[0-9a-z]+)(?:-([0-9a-z]+))?(?:\/(\d+))?$/i.exec(part);
        if (!m) return;
        var a, b;
        var val = function (x) { return /^\d+$/.test(x) ? parseInt(x, 10) : NAMES[x.toLowerCase()]; };
        if (m[1] === '*' || m[1] === '?') { a = lo; b = hi; } else { a = val(m[1]); b = m[2] !== undefined ? val(m[2]) : (m[3] ? hi : a); }
        var step = m[3] ? parseInt(m[3], 10) : 1;
        for (var v = a; v <= b; v += step) set[i === 4 && v === 7 ? 0 : v] = true;
      });
      return { set: set, star: field === '*' || field === '?' };
    });
    return { sets: sets };
  }
  C.parseCron = parseCron;

  function cronMatches(c, ms) {
    var d = new Date(ms);
    var s = c.sets;
    if (!s[0].set[d.getUTCMinutes()] || !s[1].set[d.getUTCHours()] || !s[3].set[d.getUTCMonth() + 1]) return false;
    var dom = s[2].set[d.getUTCDate()], dow = s[4].set[d.getUTCDay()];
    if (s[2].star || s[4].star) return (s[2].star || dom) && (s[4].star || dow);
    return dom || dow;
  }

  function latestSchedule(c, fromMs, toMs) {
    if (c.every) {
      if (!c.every) return null;
      var n = Math.floor((toMs - fromMs) / c.every);
      return n >= 1 ? fromMs + n * c.every : null;
    }
    var start = Math.floor(fromMs / 60000) * 60000 + 60000;
    var latest = null;
    for (var t = start; t <= toMs; t += 60000) if (cronMatches(c, t)) latest = t;
    return latest;
  }

  function syncCronJob(cluster, cj) {
    if (cj.metadata.deletionTimestamp) return;
    var ns = cj.metadata.namespace;
    var st = state(cluster, 'cron', cj.metadata.uid);
    var jobs = owned(cluster, cj, 'jobs.batch');
    var status = U.clone(cj.status || {});
    var active = jobs.filter(function (j) { return !jobFinished(j); });
    jobs.forEach(function (j) {
      if (jobFinished(j) && !st['seen-' + j.metadata.uid]) {
        st['seen-' + j.metadata.uid] = true;
        var cond = (j.status.conditions || []).filter(function (c) { return (c.type === 'Complete' || c.type === 'Failed') && c.status === 'True'; }).pop();
        cluster.recordEvent(cj, 'Normal', 'SawCompletedJob', 'Saw completed job: ' + j.metadata.name + ', condition: ' + cond.type, 'cronjob-controller');
        if (cond.type === 'Complete') status.lastSuccessfulTime = j.status.completionTime;
      }
    });
    var since = status.lastScheduleTime ? Date.parse(status.lastScheduleTime) : Date.parse(cj.metadata.creationTimestamp);
    var parsed = parseCron(cj.spec.schedule);
    if (parsed && !cj.spec.suspend && (st.checkedTo || 0) < cluster.time) {
      var due = latestSchedule(parsed, Math.max(since, st.checkedTo || since), cluster.time);
      st.checkedTo = cluster.time;
      var deadline = cj.spec.startingDeadlineSeconds;
      if (due !== null && (deadline === undefined || deadline === null || cluster.time - due <= deadline * 1000)) {
        var policy = cj.spec.concurrencyPolicy || 'Allow';
        var go = true;
        if (active.length && policy === 'Forbid') {
          go = false;
          cluster.recordEvent(cj, 'Normal', 'JobAlreadyActive', 'Not starting job because prior execution is running and concurrency policy is Forbid', 'cronjob-controller');
          status.lastScheduleTime = iso(cluster, due);
        }
        if (go && active.length && policy === 'Replace') {
          active.forEach(function (j) {
            cluster.delete('jobs.batch', ns, j.metadata.name, { user: CTRL, propagationPolicy: 'Background' });
            cluster.recordEvent(cj, 'Normal', 'SuccessfulDelete', 'Deleted job ' + j.metadata.name, 'cronjob-controller');
          });
          active = [];
        }
        if (go) {
          var jt = cj.spec.jobTemplate || {};
          var name = cj.metadata.name + '-' + Math.floor(due / 60000);
          if (!cluster._get('jobs.batch', ns, name)) {
            var job = {
              apiVersion: 'batch/v1', kind: 'Job',
              metadata: { name: name, namespace: ns, labels: U.clone((jt.metadata && jt.metadata.labels) || undefined), annotations: Object.assign({ 'batch.kubernetes.io/cronjob-scheduled-timestamp': U.isoTime(due) }, (jt.metadata && jt.metadata.annotations) || {}), ownerReferences: [ownerRef(cj, 'batch/v1', 'CronJob')] },
              spec: U.clone(jt.spec || {}),
            };
            if (!job.metadata.labels) delete job.metadata.labels;
            var r = cluster.create(job, { user: CTRL, internal: true });
            if (r.ok) {
              cluster.recordEvent(cj, 'Normal', 'SuccessfulCreate', 'Created job ' + name, 'cronjob-controller');
              active.push(r.live);
            } else cluster.recordEvent(cj, 'Warning', 'FailedCreate', 'Error creating job: ' + r.status.message, 'cronjob-controller');
          }
          status.lastScheduleTime = iso(cluster, due);
        }
      }
    }
    var finished = jobs.filter(jobFinished);
    var ok = finished.filter(function (j) { return (j.status.conditions || []).some(function (c) { return c.type === 'Complete' && c.status === 'True'; }); });
    var bad = finished.filter(function (j) { return ok.indexOf(j) < 0; });
    [[ok, cj.spec.successfulJobsHistoryLimit === undefined ? 3 : cj.spec.successfulJobsHistoryLimit], [bad, cj.spec.failedJobsHistoryLimit === undefined ? 1 : cj.spec.failedJobsHistoryLimit]].forEach(function (pair) {
      var list = pair[0].slice().sort(function (a, b) { return Date.parse(a.metadata.creationTimestamp) - Date.parse(b.metadata.creationTimestamp); });
      while (list.length > pair[1]) {
        var j = list.shift();
        cluster.delete('jobs.batch', ns, j.metadata.name, { user: CTRL, propagationPolicy: 'Background' });
        cluster.recordEvent(cj, 'Normal', 'SuccessfulDelete', 'Deleted job ' + j.metadata.name, 'cronjob-controller');
      }
    });
    active = owned(cluster, cj, 'jobs.batch').filter(function (j) { return !jobFinished(j) && !j.metadata.deletionTimestamp; });
    if (active.length) status.active = active.map(function (j) { return { apiVersion: 'batch/v1', kind: 'Job', name: j.metadata.name, namespace: ns, resourceVersion: j.metadata.resourceVersion, uid: j.metadata.uid }; });
    else delete status.active;
    var out = {};
    ['active', 'lastScheduleTime', 'lastSuccessfulTime'].forEach(function (k) { if (status[k] !== undefined) out[k] = status[k]; });
    if (!U.deepEqual(out.active && out.active.map(function (a) { return a.uid; }), cj.status && cj.status.active && cj.status.active.map(function (a) { return a.uid; })) || out.lastScheduleTime !== (cj.status || {}).lastScheduleTime || out.lastSuccessfulTime !== (cj.status || {}).lastSuccessfulTime) {
      cluster._setStatus(cj, out);
    }
  }

  /* ---- metrics API ---- */

  // The Metrics API answers once the metrics-server Deployment is Available; its first scrape lands a few seconds later
  // (until then kubectl top says "metrics not available yet").
  var METRICS_FIRST_SCRAPE_MS = 5000;

  function metricsServerSince(cluster) {
    var d = cluster._get('deployments.apps', 'kube-system', 'metrics-server');
    if (!d || !((d.status && d.status.availableReplicas) >= 1)) return NaN;
    var cond = ((d.status && d.status.conditions) || []).filter(function (c) { return c.type === 'Available' && c.status === 'True'; })[0];
    var since = cond ? Date.parse(cond.lastTransitionTime) : NaN;
    if (isNaN(since)) {
      var times = cluster._list('pods', d.metadata.namespace).filter(function (p) { return isReady(p) && U.matchLabels(d.spec.selector, p.metadata.labels || {}); })
        .map(function (p) { return Date.parse((p.status.conditions || []).filter(function (c) { return c.type === 'Ready'; })[0].lastTransitionTime); });
      if (!times.length) return NaN;
      since = Math.min.apply(null, times);
    }
    return since;
  }
  function metricsServerReady(cluster) { return !isNaN(metricsServerSince(cluster)); }
  function metricsScraped(cluster) { return cluster.time - metricsServerSince(cluster) >= METRICS_FIRST_SCRAPE_MS; }

  function podMetrics(cluster, pod) {
    var rt = cluster.runtime.pods[pod.metadata.uid];
    if (!rt || pod.status.phase !== 'Running') return null;
    var containers = [];
    var oldest = Infinity;
    pod.spec.containers.forEach(function (cs) {
      var c = rt.containers[cs.name];
      if (!c || c.state !== 'running') return;
      oldest = Math.min(oldest, c.startedAt);
      var u = C.containerUsage(cluster, c);
      containers.push({ name: cs.name, cpuMilli: u.cpuMilli, memoryBytes: u.memoryBytes });
    });
    if (!containers.length || cluster.time - oldest < 5000) return null;
    return { containers: containers, timestamp: iso(cluster, cluster.time - (cluster.time % 15000)), window: '15s' };
  }

  function makeMetrics(cluster) {
    return {
      available: function () { return metricsServerReady(cluster); },
      pod: function (ns, name) {
        if (!metricsScraped(cluster)) return null;
        var pod = cluster._get('pods', ns || 'default', name);
        return pod ? podMetrics(cluster, pod) : null;
      },
      node: function (name) {
        if (!metricsScraped(cluster)) return null;
        var node = cluster._get('nodes', null, name);
        if (!node) return null;
        var cpu = 95, mem = 560 * 1048576;
        cluster._list('pods', null).forEach(function (p) {
          if (p.spec.nodeName !== name) return;
          var rt = cluster.runtime.pods[p.metadata.uid];
          if (!rt) return;
          Object.keys(rt.containers).forEach(function (n) { var u = C.containerUsage(cluster, rt.containers[n]); cpu += u.cpuMilli; mem += u.memoryBytes; });
        });
        var capCpu = U.cpuMilli(node.status.allocatable.cpu), capMem = U.parseQuantity(node.status.allocatable.memory);
        return { cpuMilli: Math.round(cpu), memoryBytes: Math.round(mem), cpuPercent: Math.round(cpu / capCpu * 100), memoryPercent: Math.round(mem / capMem * 100), timestamp: iso(cluster, cluster.time - (cluster.time % 15000)), window: '15s' };
      },
    };
  }

  Object.defineProperty(KS.Cluster.prototype, 'metrics', {
    configurable: true,
    get: function () { return this._metricsApi || (this._metricsApi = makeMetrics(this)); },
  });

  /* ---- HorizontalPodAutoscaler ---- */

  var TARGET_KEYS = { Deployment: 'deployments.apps', StatefulSet: 'statefulsets.apps', ReplicaSet: 'replicasets.apps', ReplicationController: 'replicationcontrollers' };

  function syncHPA(cluster, hpa) {
    var st = state(cluster, 'hpa', hpa.metadata.uid);
    if (st.next !== undefined && cluster.time < st.next) return;
    st.next = cluster.time + 5000;
    var ns = hpa.metadata.namespace;
    var spec = hpa.spec;
    var ref = spec.scaleTargetRef || {};
    var now = iso(cluster);
    var status = U.clone(hpa.status || {});
    var conds = status.conditions || [];
    var key = TARGET_KEYS[ref.kind] || (cluster.kinds.resolve(ref.kind) || {}).key;
    var target = key ? cluster._get(key, ns, ref.name) : null;
    if (!target) {
      var what = (key ? key.split('.')[0] : String(ref.kind).toLowerCase() + 's') + '/scale' + (key && key.indexOf('.') > 0 ? '.' + key.split('.').slice(1).join('.') : '');
      var msg = 'the HPA controller was unable to get the target\'s current scale: ' + what + ' "' + ref.name + '" not found';
      conds = setCondition(conds, { type: 'AbleToScale', status: 'False', reason: 'FailedGetScale', message: msg }, now);
      cluster.recordEvent(hpa, 'Warning', 'FailedGetScale', what + ' "' + ref.name + '" not found', 'horizontal-pod-autoscaler');
      cluster._setStatus(hpa, { conditions: conds, currentReplicas: status.currentReplicas || 0, desiredReplicas: status.desiredReplicas || 0 });
      return;
    }
    var current = target.spec.replicas === undefined ? 1 : target.spec.replicas;
    var pods = cluster._list('pods', ns).filter(function (p) { return isActive(p) && U.matchLabels(target.spec.selector, p.metadata.labels || {}); });
    var metrics = spec.metrics && spec.metrics.length ? spec.metrics : [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 80 } } }];
    var proposals = [];
    var currentMetrics = [];
    var error = null;
    metrics.forEach(function (m) {
      if (error || m.type !== 'Resource' || !m.resource) return;
      var rname = m.resource.name;
      var t = m.resource.target || {};
      if (!cluster.metrics.available()) { error = { reason: 'FailedGetResourceMetric', message: 'failed to get ' + rname + ' utilization: unable to get metrics for resource ' + rname + ': unable to fetch metrics from resource metrics API: the server could not find the requested resource (get pods.metrics.k8s.io)' }; return; }
      var usage = 0, requests = 0, counted = 0;
      for (var i = 0; i < pods.length; i++) {
        var p = pods[i];
        var pm = metricsScraped(cluster) ? podMetrics(cluster, p) : null;
        if (!pm || !isReady(p)) continue;
        var podReq = 0;
        for (var j = 0; j < p.spec.containers.length; j++) {
          var c = p.spec.containers[j];
          var r = c.resources && c.resources.requests && c.resources.requests[rname];
          if (r === undefined && t.type === 'Utilization') { error = { reason: 'FailedGetResourceMetric', message: 'failed to get ' + rname + ' utilization: missing request for ' + rname + ' in container ' + c.name + ' of Pod ' + p.metadata.name }; return; }
          podReq += rname === 'cpu' ? U.cpuMilli(r || 0) : U.parseQuantity(r || 0);
        }
        pm.containers.forEach(function (cm) { usage += rname === 'cpu' ? cm.cpuMilli : cm.memoryBytes; });
        requests += podReq;
        counted++;
      }
      if (!counted) { error = { reason: 'FailedGetResourceMetric', message: 'failed to get ' + rname + ' utilization: unable to get metrics for resource ' + rname + ': no metrics returned from resource metrics API' }; return; }
      var avgValue = usage / counted;
      if (t.type === 'Utilization') {
        var util = Math.round(usage / requests * 100);
        var ratio = util / t.averageUtilization;
        proposals.push({ replicas: Math.abs(ratio - 1) <= 0.1 ? current : Math.ceil(ratio * counted), name: rname });
        currentMetrics.push({ type: 'Resource', resource: { current: { averageUtilization: util, averageValue: rname === 'cpu' ? U.formatCpu(Math.round(avgValue)) : String(Math.round(avgValue)) }, name: rname } });
      } else {
        var targetVal = rname === 'cpu' ? U.cpuMilli(t.averageValue) : U.parseQuantity(t.averageValue);
        var r2 = avgValue / targetVal;
        proposals.push({ replicas: Math.abs(r2 - 1) <= 0.1 ? current : Math.ceil(r2 * counted), name: rname });
        currentMetrics.push({ type: 'Resource', resource: { current: { averageValue: rname === 'cpu' ? U.formatCpu(Math.round(avgValue)) : U.canonicalQuantity(String(Math.round(avgValue))) }, name: rname } });
      }
    });
    if (error) {
      conds = setCondition(conds, { type: 'AbleToScale', status: 'True', reason: 'SucceededGetScale', message: 'the HPA controller was able to get the target\'s current scale' }, now);
      conds = setCondition(conds, { type: 'ScalingActive', status: 'False', reason: error.reason, message: 'the HPA was unable to compute the replica count: ' + error.message }, now);
      cluster.recordEvent(hpa, 'Warning', error.reason, error.message, 'horizontal-pod-autoscaler');
      cluster.recordEvent(hpa, 'Warning', 'FailedComputeMetricsReplicas', 'invalid metrics (1 invalid out of ' + metrics.length + '), first error is: failed to get ' + metrics[0].resource.name + ' resource metric value: ' + error.message, 'horizontal-pod-autoscaler');
      var o = { conditions: conds, currentReplicas: current, desiredReplicas: status.desiredReplicas || current };
      if (status.lastScaleTime) o.lastScaleTime = status.lastScaleTime;
      cluster._setStatus(hpa, order(o, ['conditions', 'currentMetrics', 'currentReplicas', 'desiredReplicas', 'lastScaleTime']));
      return;
    }
    var best = proposals.reduce(function (a, p) { return p.replicas > a.replicas ? p : a; }, { replicas: 0 });
    var desired = best.replicas;
    var minR = spec.minReplicas || 1, maxR = spec.maxReplicas;
    var limited = null;
    if (desired > maxR) { desired = maxR; limited = { status: 'True', reason: 'TooManyReplicas', message: 'the desired replica count is more than the maximum replica count' }; }
    else if (desired < minR) { desired = minR; limited = { status: 'True', reason: 'TooFewReplicas', message: 'the desired replica count is less than the minimum replica count' }; }
    var behavior = spec.behavior || {};
    st.recs = (st.recs || []).filter(function (r) { return cluster.time - r.t <= Math.max(((behavior.scaleDown || {}).stabilizationWindowSeconds === undefined ? 300 : behavior.scaleDown.stabilizationWindowSeconds), ((behavior.scaleUp || {}).stabilizationWindowSeconds || 0)) * 1000; });
    st.recs.push({ t: cluster.time, r: desired });
    var downWin = ((behavior.scaleDown || {}).stabilizationWindowSeconds === undefined ? 300 : behavior.scaleDown.stabilizationWindowSeconds) * 1000;
    var stabilized = desired;
    var stabilizedDown = false;
    if (desired < current) {
      var maxRec = st.recs.filter(function (r) { return cluster.time - r.t <= downWin; }).reduce(function (a, r) { return Math.max(a, r.r); }, desired);
      if (maxRec > desired) { stabilized = Math.min(current, maxRec); stabilizedDown = true; }
    }
    if (stabilized > current) {
      var upLimit = Math.max(current * 2, current + 4);
      stabilized = Math.min(stabilized, upLimit);
    }
    stabilized = Math.max(minR, Math.min(maxR, stabilized));
    if (stabilized !== current) {
      var pr = cluster.patch(key, ns, ref.name, { spec: { replicas: stabilized } }, 'merge', { user: CTRL });
      if (pr.ok) {
        var reason = stabilized > current ? best.name + ' resource utilization (percentage of request) above target' : 'All metrics below target';
        cluster.recordEvent(hpa, 'Normal', 'SuccessfulRescale', 'New size: ' + stabilized + '; reason: ' + reason, 'horizontal-pod-autoscaler');
        status.lastScaleTime = now;
        conds = setCondition(conds, { type: 'AbleToScale', status: 'True', reason: 'SucceededRescale', message: 'the HPA controller was able to update the target scale to ' + stabilized }, now);
      }
    } else if (stabilizedDown) {
      conds = setCondition(conds, { type: 'AbleToScale', status: 'True', reason: 'ScaleDownStabilized', message: 'recent recommendations were higher than current one, applying the highest recent recommendation' }, now);
    } else {
      conds = setCondition(conds, { type: 'AbleToScale', status: 'True', reason: 'ReadyForNewScale', message: 'recommended size matches current size' }, now);
    }
    conds = setCondition(conds, { type: 'ScalingActive', status: 'True', reason: 'ValidMetricFound', message: 'the HPA was able to successfully calculate a replica count from ' + best.name + ' resource utilization (percentage of request)' }, now);
    conds = setCondition(conds, limited || { type: 'ScalingLimited', status: 'False', reason: 'DesiredWithinRange', message: 'the desired count is within the acceptable range' }, now);
    if (limited) conds = setCondition(conds, Object.assign({ type: 'ScalingLimited' }, limited), now);
    var out = { conditions: conds, currentMetrics: currentMetrics, currentReplicas: current, desiredReplicas: stabilized };
    if (status.lastScaleTime) out.lastScaleTime = status.lastScaleTime;
    cluster._setStatus(hpa, out);
  }

  /* ---- ResourceQuota and PodDisruptionBudget status ---- */

  function quotaController(cluster) {
    if (!every(cluster, 'quota', 1000)) return;
    cluster._list('resourcequotas', null).forEach(function (q) {
      var used = cluster.quotaUsed(q);
      var hard = {};
      Object.keys(q.spec.hard || {}).forEach(function (k) { hard[k] = q.spec.hard[k]; });
      var u = {};
      Object.keys(used).forEach(function (k) { u[k] = C.formatQuota(k, used[k]); });
      cluster._setStatus(q, { hard: hard, used: u });
    });
  }

  function pdbController(cluster) {
    if (!every(cluster, 'pdb', 500)) return;
    cluster._list('poddisruptionbudgets.policy', null).forEach(function (pdb) {
      var pods = cluster._list('pods', pdb.metadata.namespace).filter(function (p) { return isActive(p) && U.matchLabels(pdb.spec.selector || {}, p.metadata.labels || {}); });
      var expected = pods.length;
      var owners = {};
      pods.forEach(function (p) {
        var r = C.controllerRef(p);
        if (r && !owners[r.uid]) {
          owners[r.uid] = true;
          var def = cluster.kinds.forObject(r.apiVersion, r.kind);
          var o = def && cluster._get(def, p.metadata.namespace, r.name);
          if (o && o.spec && typeof o.spec.replicas === 'number') {
            var dep = C.controllerRef(o);
            var top = dep && cluster._get('deployments.apps', p.metadata.namespace, dep.name);
            expected = Math.max(expected, top ? top.spec.replicas : o.spec.replicas);
          }
        }
      });
      var healthy = pods.filter(isReady).length;
      var desired;
      if (pdb.spec.minAvailable !== undefined) desired = C.intOrPercent(pdb.spec.minAvailable, expected, true);
      else if (pdb.spec.maxUnavailable !== undefined) desired = Math.max(0, expected - C.intOrPercent(pdb.spec.maxUnavailable, expected, true));
      else desired = expected;
      var allowed = Math.max(0, healthy - desired);
      var now = iso(cluster);
      var conds = setCondition((pdb.status && pdb.status.conditions) || [], allowed > 0
        ? { type: 'DisruptionAllowed', status: 'True', reason: 'SufficientPods', message: '' }
        : { type: 'DisruptionAllowed', status: 'False', reason: 'InsufficientPods', message: '' }, now);
      conds.forEach(function (c) { c.observedGeneration = pdb.metadata.generation; if (!c.message) c.message = ''; });
      cluster._setStatus(pdb, { conditions: conds, currentHealthy: healthy, desiredHealthy: desired, disruptionsAllowed: allowed, expectedPods: expected, observedGeneration: pdb.metadata.generation });
    });
  }

  C.workloadControllers = [
    { name: 'statefulset', fn: function (cluster) { cluster._list('statefulsets.apps', null).forEach(function (s) { syncStatefulSet(cluster, s); }); } },
    { name: 'daemonset', fn: function (cluster) { cluster._list('daemonsets.apps', null).forEach(function (d) { syncDaemonSet(cluster, d); }); } },
    { name: 'cronjob', fn: function (cluster) { cluster._list('cronjobs.batch', null).forEach(function (c) { syncCronJob(cluster, c); }); } },
    { name: 'job', fn: function (cluster) { cluster._list('jobs.batch', null).forEach(function (j) { syncJob(cluster, j); }); } },
  ];
  C.lateControllers = [
    { name: 'horizontal-pod-autoscaler', fn: function (cluster) { cluster._list('horizontalpodautoscalers.autoscaling', null).forEach(function (h) { syncHPA(cluster, h); }); } },
    { name: 'resourcequota', fn: quotaController },
    { name: 'disruption', fn: pdbController },
  ];
})();
