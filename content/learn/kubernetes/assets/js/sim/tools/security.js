/* tools/security.js: owner tools (security). Pod Security Admission driven by namespace labels
 * (baseline/restricted checks with the upstream messages, enforce/warn/audit, workload warnings,
 * namespace-label warnings) and NetworkPolicy enforcement for the calico/cilium CNIs. */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var U = KS.util;

  /* =====================================================================
   * Pod Security Standards checks (k8s.io/pod-security-admission/policy)
   * ===================================================================== */

  var LEVELS = ['privileged', 'baseline', 'restricted'];
  var BASELINE_CAPS = ['AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD', 'NET_BIND_SERVICE', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT'];
  var SAFE_SYSCTLS = ['kernel.shm_rmid_forced', 'net.ipv4.ip_local_port_range', 'net.ipv4.ip_unprivileged_port_start', 'net.ipv4.tcp_syncookies', 'net.ipv4.ping_group_range',
    'net.ipv4.ip_local_reserved_ports', 'net.ipv4.tcp_keepalive_time', 'net.ipv4.tcp_fin_timeout', 'net.ipv4.tcp_keepalive_intvl', 'net.ipv4.tcp_keepalive_probes'];
  var ALLOWED_VOLUMES = ['configMap', 'csi', 'downwardAPI', 'emptyDir', 'ephemeral', 'persistentVolumeClaim', 'projected', 'secret', 'image'];

  function joinQuote(list) { return list.map(function (x) { return '"' + x + '"'; }).join(', '); }
  function plural(one, many, n) { return n === 1 ? one : many; }
  function containers(spec) {
    return [].concat(spec.initContainers || [], spec.containers || [], spec.ephemeralContainers || []).filter(Boolean);
  }
  function sc(c) { return (c && c.securityContext) || {}; }
  function podSc(spec) { return spec.securityContext || {}; }
  function uniq(list) { return list.filter(function (x, i) { return list.indexOf(x) === i; }); }
  function sorted(list) { return uniq(list).sort(); }

  function containerPhrase(names) { return plural('container', 'containers', names.length) + ' ' + joinQuote(names); }

  var CHECKS = [
    { id: 'appArmorProfile', level: 'baseline', check: function (meta, spec) {
      var bad = [];
      var ok = function (t) { return !t || t === 'RuntimeDefault' || t === 'Localhost'; };
      if (!ok((podSc(spec).appArmorProfile || {}).type)) bad.push('pod must not set securityContext.appArmorProfile.type to "' + podSc(spec).appArmorProfile.type + '"');
      containers(spec).forEach(function (c) { var t = (sc(c).appArmorProfile || {}).type; if (!ok(t)) bad.push('container "' + c.name + '" must not set securityContext.appArmorProfile.type to "' + t + '"'); });
      Object.keys((meta && meta.annotations) || {}).forEach(function (k) {
        var v = meta.annotations[k];
        if (/^container\.apparmor\.security\.beta\.kubernetes\.io\//.test(k) && v !== 'runtime/default' && !/^localhost\//.test(v)) bad.push('annotation "' + k + '"="' + v + '"');
      });
      return bad.length ? { reason: plural('forbidden AppArmor profile', 'forbidden AppArmor profiles', bad.length), detail: bad.join(', ') } : null;
    } },
    { id: 'capabilities_baseline', level: 'baseline', check: function (meta, spec) {
      var badC = [], caps = [];
      containers(spec).forEach(function (c) {
        var add = ((sc(c).capabilities || {}).add || []).filter(function (x) { return BASELINE_CAPS.indexOf(x) < 0; });
        if (add.length) { badC.push(c.name); caps = caps.concat(add); }
      });
      return badC.length ? { reason: 'non-default capabilities', detail: containerPhrase(badC) + ' must not include ' + joinQuote(sorted(caps)) + ' in securityContext.capabilities.add' } : null;
    } },
    { id: 'hostNamespaces', level: 'baseline', check: function (meta, spec) {
      var bad = [];
      if (spec.hostNetwork) bad.push('hostNetwork=true');
      if (spec.hostPID) bad.push('hostPID=true');
      if (spec.hostIPC) bad.push('hostIPC=true');
      return bad.length ? { reason: 'host namespaces', detail: bad.join(', ') } : null;
    } },
    { id: 'hostPathVolumes', level: 'baseline', overriddenBy: 'restrictedVolumes', check: function (meta, spec) {
      var bad = (spec.volumes || []).filter(function (v) { return v && v.hostPath; }).map(function (v) { return v.name; });
      return bad.length ? { reason: 'hostPath volumes', detail: plural('volume', 'volumes', bad.length) + ' ' + joinQuote(bad) } : null;
    } },
    { id: 'hostPorts', level: 'baseline', check: function (meta, spec) {
      var badC = [], ports = [];
      containers(spec).forEach(function (c) {
        var hp = (c.ports || []).filter(function (p) { return p && p.hostPort; }).map(function (p) { return String(p.hostPort); });
        if (hp.length) { badC.push(c.name); ports = ports.concat(hp); }
      });
      ports = uniq(ports);
      return badC.length ? { reason: 'hostPort', detail: containerPhrase(badC) + ' ' + plural('uses', 'use', badC.length) + ' ' + plural('hostPort', 'hostPorts', ports.length) + ' ' + ports.join(', ') } : null;
    } },
    { id: 'privileged', level: 'baseline', check: function (meta, spec) {
      var bad = containers(spec).filter(function (c) { return sc(c).privileged === true; }).map(function (c) { return c.name; });
      return bad.length ? { reason: 'privileged', detail: containerPhrase(bad) + ' must not set securityContext.privileged=true' } : null;
    } },
    { id: 'procMount', level: 'baseline', check: function (meta, spec) {
      var bad = containers(spec).filter(function (c) { return sc(c).procMount && sc(c).procMount !== 'Default'; }).map(function (c) { return c.name; });
      return bad.length ? { reason: 'procMount', detail: containerPhrase(bad) + ' must not set securityContext.procMount to "Unmasked"' } : null;
    } },
    { id: 'seLinuxOptions', level: 'baseline', check: function (meta, spec) {
      var okType = function (t) { return !t || ['container_t', 'container_init_t', 'container_kvm_t', 'container_engine_t'].indexOf(t) >= 0; };
      var bad = [];
      var test = function (who, o) {
        if (!o) return;
        if (!okType(o.type)) bad.push(who + ' must not set securityContext.seLinuxOptions.type to "' + o.type + '"');
        if (o.user) bad.push(who + ' must not set securityContext.seLinuxOptions.user');
        if (o.role) bad.push(who + ' must not set securityContext.seLinuxOptions.role');
      };
      test('pod', podSc(spec).seLinuxOptions);
      containers(spec).forEach(function (c) { test('container "' + c.name + '"', sc(c).seLinuxOptions); });
      return bad.length ? { reason: 'seLinuxOptions', detail: bad.join('; ') } : null;
    } },
    { id: 'seccompProfile_baseline', level: 'baseline', overriddenBy: 'seccompProfile_restricted', check: function (meta, spec) {
      var bad = [];
      if ((podSc(spec).seccompProfile || {}).type === 'Unconfined') bad.push('pod must not set securityContext.seccompProfile.type to "Unconfined"');
      var badC = containers(spec).filter(function (c) { return (sc(c).seccompProfile || {}).type === 'Unconfined'; }).map(function (c) { return c.name; });
      if (badC.length) bad.push(containerPhrase(badC) + ' must not set securityContext.seccompProfile.type to "Unconfined"');
      return bad.length ? { reason: 'seccompProfile', detail: bad.join('; ') } : null;
    } },
    { id: 'sysctls', level: 'baseline', check: function (meta, spec) {
      var bad = (podSc(spec).sysctls || []).map(function (s) { return s.name; }).filter(function (n) { return SAFE_SYSCTLS.indexOf(n) < 0; });
      return bad.length ? { reason: 'forbidden sysctls', detail: bad.join(', ') } : null;
    } },
    { id: 'allowPrivilegeEscalation', level: 'restricted', check: function (meta, spec) {
      var bad = containers(spec).filter(function (c) { return sc(c).allowPrivilegeEscalation !== false; }).map(function (c) { return c.name; });
      return bad.length ? { reason: 'allowPrivilegeEscalation != false', detail: containerPhrase(bad) + ' must set securityContext.allowPrivilegeEscalation=false' } : null;
    } },
    { id: 'capabilities_restricted', level: 'restricted', check: function (meta, spec) {
      var noDrop = [], badAdd = [], caps = [];
      containers(spec).forEach(function (c) {
        var cp = sc(c).capabilities || {};
        if ((cp.drop || []).indexOf('ALL') < 0) noDrop.push(c.name);
        var add = (cp.add || []).filter(function (x) { return x !== 'NET_BIND_SERVICE'; });
        if (add.length) { badAdd.push(c.name); caps = caps.concat(add); }
      });
      var parts = [];
      if (noDrop.length) parts.push(containerPhrase(noDrop) + ' must set securityContext.capabilities.drop=["ALL"]');
      if (badAdd.length) parts.push(containerPhrase(badAdd) + ' must not include ' + joinQuote(sorted(caps)) + ' in securityContext.capabilities.add');
      return parts.length ? { reason: 'unrestricted capabilities', detail: parts.join('; ') } : null;
    } },
    { id: 'restrictedVolumes', level: 'restricted', check: function (meta, spec) {
      var badV = [], types = [];
      (spec.volumes || []).forEach(function (v) {
        if (!v) return;
        var t = Object.keys(v).filter(function (k) { return k !== 'name'; })[0];
        if (t && ALLOWED_VOLUMES.indexOf(t) < 0) { badV.push(v.name); types.push(t); }
      });
      types = sorted(types);
      return badV.length ? { reason: 'restricted volume types', detail: plural('volume', 'volumes', badV.length) + ' ' + joinQuote(badV) + ' ' + plural('uses', 'use', badV.length) + ' ' + plural('restricted volume type', 'restricted volume types', types.length) + ' ' + joinQuote(types) } : null;
    } },
    { id: 'runAsNonRoot', level: 'restricted', check: function (meta, spec) {
      var parts = [];
      var podVal = podSc(spec).runAsNonRoot;
      if (podVal === false) parts.push('pod must not set securityContext.runAsNonRoot=false');
      var explicitBad = [], implicit = [];
      containers(spec).forEach(function (c) {
        var v = sc(c).runAsNonRoot;
        if (v === false) explicitBad.push(c.name);
        else if (v !== true && podVal !== true) implicit.push(c.name);
      });
      if (explicitBad.length) parts.push(containerPhrase(explicitBad) + ' must not set securityContext.runAsNonRoot=false');
      if (implicit.length && podVal !== false) parts.push('pod or ' + containerPhrase(implicit) + ' must set securityContext.runAsNonRoot=true');
      return parts.length ? { reason: 'runAsNonRoot != true', detail: parts.join('; ') } : null;
    } },
    { id: 'runAsUser', level: 'restricted', check: function (meta, spec) {
      var parts = [];
      if (podSc(spec).runAsUser === 0) parts.push('pod must not set runAsUser=0');
      var bad = containers(spec).filter(function (c) { return sc(c).runAsUser === 0; }).map(function (c) { return c.name; });
      if (bad.length) parts.push(containerPhrase(bad) + ' must not set runAsUser=0');
      return parts.length ? { reason: 'runAsUser=0', detail: parts.join('; ') } : null;
    } },
    { id: 'seccompProfile_restricted', level: 'restricted', check: function (meta, spec) {
      var valid = function (t) { return t === 'RuntimeDefault' || t === 'Localhost'; };
      var parts = [], podType = (podSc(spec).seccompProfile || {}).type;
      if (podType !== undefined && !valid(podType)) parts.push('pod must not set securityContext.seccompProfile.type to "' + podType + '"');
      var explicitBad = [], explicitTypes = [], implicit = [];
      containers(spec).forEach(function (c) {
        var t = (sc(c).seccompProfile || {}).type;
        if (t !== undefined && !valid(t)) { explicitBad.push(c.name); explicitTypes.push(t); }
        else if (t === undefined && !valid(podType)) implicit.push(c.name);
      });
      if (explicitBad.length) parts.push(containerPhrase(explicitBad) + ' must not set securityContext.seccompProfile.type to ' + joinQuote(sorted(explicitTypes)));
      if (implicit.length && podType === undefined) parts.push('pod or ' + containerPhrase(implicit) + ' must set securityContext.seccompProfile.type to "RuntimeDefault" or "Localhost"');
      return parts.length ? { reason: 'seccompProfile', detail: parts.join('; ') } : null;
    } },
  ];

  function evaluate(level, meta, spec) {
    if (level === 'privileged' || !spec) return [];
    var overridden = {};
    if (level === 'restricted') CHECKS.forEach(function (c) { if (c.overriddenBy) overridden[c.id] = true; });
    var out = [];
    CHECKS.forEach(function (c) {
      if (c.level === 'restricted' && level !== 'restricted') return;
      if (overridden[c.id]) return;
      var r = c.check(meta || {}, spec);
      if (r) out.push(r);
    });
    return out;
  }

  function formatViolations(list) {
    return list.map(function (v) { return v.detail ? v.reason + ' (' + v.detail + ')' : v.reason; }).join(', ');
  }

  /* ---------------- namespace policy ---------------- */

  var PREFIX = 'pod-security.kubernetes.io/';

  function nsPolicy(labels) {
    labels = labels || {};
    var errors = [];
    function mode(m) {
      var lv = labels[PREFIX + m], ver = labels[PREFIX + m + '-version'];
      var out = { level: 'privileged', version: 'latest', set: lv !== undefined };
      if (lv !== undefined) {
        if (LEVELS.indexOf(lv) < 0) { errors.push({ key: PREFIX + m, value: lv, msg: 'must be one of privileged, baseline, restricted' }); out.level = 'restricted'; } else out.level = lv;
      }
      if (ver !== undefined) {
        if (ver !== 'latest' && !/^v1\.(0|[1-9]\d*)$/.test(ver)) { errors.push({ key: PREFIX + m + '-version', value: ver, msg: 'must be "latest" or "v1.x"' }); } else out.version = ver;
      }
      return out;
    }
    var p = { enforce: mode('enforce'), warn: mode('warn'), audit: mode('audit'), errors: errors };
    if (!p.warn.set) p.warn = { level: p.enforce.level, version: p.enforce.version, set: false };
    if (!p.audit.set) p.audit = { level: p.enforce.level, version: p.enforce.version, set: false };
    return p;
  }

  function policyName(m) { return '"' + m.level + ':' + m.version + '"'; }

  var POD_PATHS = { Pod: [null], Deployment: ['spec', 'template'], ReplicaSet: ['spec', 'template'], StatefulSet: ['spec', 'template'], DaemonSet: ['spec', 'template'],
    Job: ['spec', 'template'], ReplicationController: ['spec', 'template'], PodTemplate: ['template'], CronJob: ['spec', 'jobTemplate', 'spec', 'template'] };

  function podParts(obj) {
    if (obj.kind === 'Pod') return { meta: obj.metadata, spec: obj.spec };
    var t = obj;
    POD_PATHS[obj.kind].forEach(function (k) { t = t ? t[k] : null; });
    return t ? { meta: t.metadata || {}, spec: t.spec } : null;
  }

  function imagesOf(spec) { return containers(spec || {}).map(function (c) { return c.name + '=' + c.image; }).join(','); }

  function psaAdmit(req) {
    var c = req.cluster;
    if (req.operation === 'DELETE' || req.subresource) return undefined;
    if (req.kind === 'Namespace') return namespaceAdmit(req);
    if (!POD_PATHS[req.kind] || !req.namespace) return undefined;
    var ns = c.find('Namespace', null, req.namespace);
    var pol = nsPolicy(ns && ns.metadata.labels);
    if (pol.enforce.level === 'privileged' && pol.warn.level === 'privileged' && pol.audit.level === 'privileged') return undefined;
    var parts = podParts(req.object);
    if (!parts || !parts.spec) return undefined;
    if (req.kind === 'Pod') {
      if (req.operation === 'UPDATE' && req.oldObject && imagesOf(req.oldObject.spec) === imagesOf(parts.spec)) return undefined;
      var v = evaluate(pol.enforce.level, parts.meta, parts.spec);
      if (v.length) {
        var name = req.name || (req.object.metadata || {}).name || '';
        return { allowed: false, status: { code: 403, reason: 'Forbidden',
          message: 'pods ' + (name ? '"' + name + '" ' : '') + 'is forbidden: violates PodSecurity ' + policyName(pol.enforce) + ': ' + formatViolations(v) } };
      }
      if (pol.warn.level !== pol.enforce.level || pol.warn.version !== pol.enforce.version) {
        var w = evaluate(pol.warn.level, parts.meta, parts.spec);
        if (w.length) return { allowed: true, warnings: ['would violate PodSecurity ' + policyName(pol.warn) + ': ' + formatViolations(w)] };
      }
      return undefined;
    }
    if (req.operation === 'UPDATE' && req.oldObject) {
      var oldParts = podParts(req.oldObject);
      if (oldParts && JSON.stringify(oldParts.spec) === JSON.stringify(parts.spec)) return undefined;
    }
    var ww = evaluate(pol.warn.level, parts.meta, parts.spec);
    if (ww.length) return { allowed: true, warnings: ['would violate PodSecurity ' + policyName(pol.warn) + ': ' + formatViolations(ww)] };
    return undefined;
  }

  function namespaceAdmit(req) {
    var c = req.cluster, name = req.name || (req.object.metadata || {}).name;
    var pol = nsPolicy(req.object.metadata.labels);
    if (pol.errors.length) {
      var e = pol.errors[0];
      return { allowed: false, status: { code: 422, reason: 'Invalid',
        message: 'namespaces "' + name + '" is invalid: metadata.labels[' + e.key + ']: Invalid value: "' + e.value + '": ' + e.msg } };
    }
    if (req.operation !== 'UPDATE' || !req.oldObject) return undefined;
    var oldPol = nsPolicy(req.oldObject.metadata.labels);
    if (oldPol.enforce.level === pol.enforce.level && oldPol.enforce.version === pol.enforce.version) return undefined;
    if (pol.enforce.level === 'privileged') return undefined;
    var pods = c.all('Pod', name).filter(function (p) { return !(p.status && (p.status.phase === 'Succeeded' || p.status.phase === 'Failed')); });
    pods.sort(function (a, b) { return a.metadata.name < b.metadata.name ? -1 : 1; });
    var groups = [], byKey = {};
    pods.forEach(function (p) {
      var v = evaluate(pol.enforce.level, p.metadata, p.spec);
      if (!v.length) return;
      var key = v.map(function (x) { return x.reason; }).join(', ');
      if (!byKey[key]) { byKey[key] = { first: p.metadata.name, count: 0, reasons: key }; groups.push(byKey[key]); }
      byKey[key].count += 1;
    });
    if (!groups.length) return undefined;
    var warnings = ['existing pods in namespace "' + name + '" violate the new PodSecurity enforce level ' + policyName(pol.enforce)];
    groups.forEach(function (g) {
      warnings.push(g.first + (g.count > 1 ? ' (and ' + (g.count - 1) + ' other ' + plural('pod', 'pods', g.count - 1) + ')' : '') + ': ' + g.reasons);
    });
    return { allowed: true, warnings: warnings };
  }

  // Pod Security is a built-in admission plugin: register it before tool webhooks (e.g. Kyverno).
  KS.clusterHooks.unshift(function (cluster) {
    cluster.addAdmission({ name: 'PodSecurity', phase: 'validating', fn: psaAdmit });
  });

  /* =====================================================================
   * NetworkPolicy enforcement (calico / cilium)
   * ===================================================================== */

  function ipToInt(ip) {
    var p = String(ip).split('.').map(Number);
    if (p.length !== 4 || p.some(isNaN)) return null;
    return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
  }

  function inCidr(ip, cidr) {
    var m = /^([\d.]+)\/(\d+)$/.exec(String(cidr || ''));
    var x = ipToInt(ip);
    if (!m || x === null) return false;
    var base = ipToInt(m[1]), bits = parseInt(m[2], 10);
    if (base === null) return false;
    var mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((x & mask) >>> 0) === ((base & mask) >>> 0);
  }

  function selectorMatches(sel, labels) {
    if (!sel) return true;
    return U.matchLabels(sel, labels || {});
  }

  function nsLabels(cluster, ns) {
    var o = cluster.find('Namespace', null, ns);
    return Object.assign({ 'kubernetes.io/metadata.name': ns }, (o && o.metadata.labels) || {});
  }

  function policyTypes(p) {
    var spec = p.spec || {};
    if (spec.policyTypes && spec.policyTypes.length) return spec.policyTypes;
    return spec.egress ? ['Ingress', 'Egress'] : ['Ingress'];
  }

  function peerMatches(cluster, peerSpec, policyNs, peer) {
    if (peerSpec.ipBlock) {
      if (!peer.ip || !inCidr(peer.ip, peerSpec.ipBlock.cidr)) return false;
      return !(peerSpec.ipBlock.except || []).some(function (ex) { return inCidr(peer.ip, ex); });
    }
    if (!peer.namespace) return false;
    if (peerSpec.namespaceSelector) {
      if (!selectorMatches(peerSpec.namespaceSelector, nsLabels(cluster, peer.namespace))) return false;
      return peerSpec.podSelector ? selectorMatches(peerSpec.podSelector, peer.labels) : true;
    }
    if (peerSpec.podSelector) return peer.namespace === policyNs && selectorMatches(peerSpec.podSelector, peer.labels);
    return false;
  }

  function namedPort(pod, name) {
    var found = null;
    containers((pod && pod.spec) || {}).forEach(function (c) { (c.ports || []).forEach(function (p) { if (p.name === name) found = p.containerPort; }); });
    return found;
  }

  function portMatches(ports, port, protocol, dstPod) {
    if (!ports || !ports.length) return true;
    return ports.some(function (p) {
      if ((p.protocol || 'TCP') !== (protocol || 'TCP')) return false;
      if (p.port === undefined || p.port === null) return true;
      var num = typeof p.port === 'number' || /^\d+$/.test(p.port) ? Number(p.port) : namedPort(dstPod, p.port);
      if (num === null) return false;
      if (p.endPort) return port >= num && port <= p.endPort;
      return Number(port) === num;
    });
  }

  function allowed(cluster, dir, pod, peer, port, protocol, dstPod) {
    var ns = pod.metadata.namespace;
    var pols = cluster.all('NetworkPolicy', ns).filter(function (p) {
      return policyTypes(p).indexOf(dir) >= 0 && selectorMatches((p.spec || {}).podSelector || {}, pod.metadata.labels);
    });
    if (!pols.length) return true;
    return pols.some(function (p) {
      var rules = (p.spec || {})[dir === 'Ingress' ? 'ingress' : 'egress'] || [];
      return rules.some(function (rule) {
        var peers = rule[dir === 'Ingress' ? 'from' : 'to'];
        var peerOk = !peers || !peers.length || peers.some(function (ps) { return peerMatches(cluster, ps, ns, peer); });
        return peerOk && portMatches(rule.ports, port, protocol, dstPod);
      });
    });
  }

  function endpoint(cluster, e) {
    if (!e) return null;
    var pod = e.object || (e.kind === 'pod' && e.pod ? cluster.find('Pod', e.namespace, e.pod) : null);
    return { pod: pod, namespace: pod ? pod.metadata.namespace : e.namespace, labels: pod ? pod.metadata.labels || {} : e.labels || {}, ip: e.ip || (pod && pod.status && pod.status.podIP) };
  }

  function networkPolicy(conn) {
    var cluster = conn && conn.cluster;
    if (!cluster || ['calico', 'cilium'].indexOf((cluster.options || {}).cni) < 0) return undefined;
    var src = endpoint(cluster, conn.source && conn.source.kind === 'pod' ? conn.source : null) || { ip: conn.source && conn.source.ip };
    var dst = endpoint(cluster, conn.dest && conn.dest.kind === 'pod' ? conn.dest : null) || { ip: (conn.dest && conn.dest.ip) || conn.ip };
    var port = conn.port || (conn.dest && conn.dest.port), protocol = conn.protocol || (conn.dest && conn.dest.protocol) || 'TCP';
    if (dst.pod && !allowed(cluster, 'Ingress', dst.pod, src, port, protocol, dst.pod)) return 'deny';
    if (src.pod && !allowed(cluster, 'Egress', src.pod, dst, port, protocol, dst.pod)) return 'deny';
    return undefined;
  }

  KS.clusterHooks.push(function (cluster) {
    var installed = false;
    function install() {
      if (installed || !cluster.network || typeof cluster.network.addPolicy !== 'function') return;
      cluster.network.addPolicy(networkPolicy);
      installed = true;
    }
    install();
    if (!installed && typeof cluster.addController === 'function') cluster.addController('networkpolicy-installer', install);
  });

  KS.security = { evaluate: evaluate, formatViolations: formatViolations, nsPolicy: nsPolicy, psaAdmit: psaAdmit, networkPolicy: networkPolicy, inCidr: inCidr };
})();
