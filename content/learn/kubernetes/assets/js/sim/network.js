/* network.js: cluster networking (owner: cluster). See docs/engine.md §3.7.
 * cluster.network: resolve(host, source), http(req), connect(req), addPortForward(), addHttpHandler(), addPolicy(). */
(function () {
  'use strict';

  var KS = globalThis.KubeSim;
  var U = KS.util;
  var C = KS._c;

  var EXTERNAL = {
    'example.com': '23.192.228.80', 'www.example.com': '23.192.228.80', 'google.com': '142.250.74.110', 'www.google.com': '142.250.74.100',
    'github.com': '140.82.121.4', 'raw.githubusercontent.com': '185.199.108.133', 'kubernetes.io': '15.197.167.90', 'registry.k8s.io': '34.96.108.209',
    'dl-cdn.alpinelinux.org': '151.101.2.132', 'deb.debian.org': '151.101.130.132', 'archive.ubuntu.com': '91.189.91.83', 'pypi.org': '151.101.0.223',
    'ifconfig.me': '34.160.111.145', 'httpbin.org': '54.205.120.80', 'api.github.com': '140.82.121.6', 'docker.io': '54.236.113.205',
    'registry-1.docker.io': '54.236.113.205', 'ghcr.io': '140.82.121.33', 'quay.io': '3.209.85.37', 'checkip.amazonaws.com': '3.226.235.73',
    'one.one.one.one': '1.1.1.1', 'dns.google': '8.8.8.8',
  };
  var RESOLVERS = { '1.1.1.1': 1, '1.0.0.1': 1, '8.8.8.8': 1, '8.8.4.4': 1 };

  function inClusterRange(ip) {
    return /^10\.24[4-9]\./.test(ip) || /^10\.(9[6-9]|10\d|11[01])\./.test(ip) || /^192\.168\.49\./.test(ip) || /^127\./.test(ip);
  }

  var EXAMPLE_HTML = '<!doctype html>\n<html>\n<head>\n    <title>Example Domain</title>\n\n    <meta charset="utf-8" />\n    <meta http-equiv="Content-type" content="text/html; charset=utf-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1" />\n</head>\n\n<body>\n<div>\n    <h1>Example Domain</h1>\n    <p>This domain is for use in illustrative examples in documents. You may use this\n    domain in literature without prior coordination or asking for permission.</p>\n    <p><a href="https://www.iana.org/domains/example">More information...</a></p>\n</div>\n</body>\n</html>\n';

  function Network(cluster) {
    this.cluster = cluster;
    this.handlers = [];
    this.policies = [];
    this.forwards = Object.create(null);
    this.nextId = 1;
    this.rr = Object.create(null);
  }

  Network.prototype.reset = function () { this.forwards = Object.create(null); this.rr = Object.create(null); };

  Network.prototype.addHttpHandler = function (fn) {
    this.handlers.push(fn);
    var self = this;
    return function () { self.handlers = self.handlers.filter(function (h) { return h !== fn; }); };
  };

  Network.prototype.addPolicy = function (fn) {
    this.policies.push(fn);
    var self = this;
    return function () { self.policies = self.policies.filter(function (p) { return p !== fn; }); };
  };

  /* ---- port-forwards ---- */

  Network.prototype.addPortForward = function (opts) {
    var cluster = this.cluster;
    var ns = opts.namespace || 'default';
    var target = String(opts.target || opts.pod || '');
    var podName = target;
    var remotePort = opts.remotePort;
    var m = /^(pods?|po|svc|services?|deploy|deployments?|deployment\.apps|rs|replicasets?|sts|statefulsets?)\/(.+)$/.exec(target);
    if (m) {
      var kind = m[1], name = m[2];
      if (/^(pods?|po)$/.test(kind)) podName = name;
      else {
        var picked = this.podForTarget(ns, kind, name, remotePort);
        if (picked.error) return { error: picked.error };
        podName = picked.pod;
        remotePort = picked.port;
      }
    }
    var id = String(this.nextId++);
    this.forwards[id] = { id: id, localPort: opts.localPort, namespace: ns, pod: podName, remotePort: remotePort, address: opts.address || '127.0.0.1' };
    return id;
  };

  Network.prototype.removePortForward = function (id) { delete this.forwards[id]; };
  Network.prototype.listPortForwards = function () { var f = this.forwards; return Object.keys(f).map(function (k) { return f[k]; }); };

  Network.prototype.podForTarget = function (ns, kind, name, port) {
    var cluster = this.cluster;
    var selector, svc;
    if (/^svc|^service/.test(kind)) {
      svc = cluster._get('services', ns, name);
      if (!svc) return { error: 'services "' + name + '" not found' };
      selector = svc.spec.selector;
    } else {
      var def = cluster.kinds.resolve(kind);
      var o = def && cluster._get(def, ns, name);
      if (!o) return { error: (def ? C.resourceName(def) : kind) + ' "' + name + '" not found' };
      selector = o.spec.selector;
    }
    var pods = cluster._list('pods', ns).filter(function (p) { return p.status.phase === 'Running' && !p.metadata.deletionTimestamp && U.matchLabels(selector, p.metadata.labels || {}); });
    if (!pods.length) return { error: 'unable to forward port because pod is not running. Current status=Pending' };
    pods.sort(function (a, b) { return a.metadata.name < b.metadata.name ? -1 : 1; });
    var pod = pods[0];
    var remote = port;
    if (svc) {
      var sp = (svc.spec.ports || []).filter(function (p) { return p.port === port || p.name === port; })[0];
      if (sp) remote = C.resolveTargetPort(pod, sp);
    }
    return { pod: pod.metadata.name, port: remote };
  };

  /* ---- addressing ---- */

  Network.prototype.classify = function (ip) {
    var cluster = this.cluster;
    if (ip === '127.0.0.1' || ip === '::1') return { kind: 'loopback' };
    var nodes = cluster._list('nodes', null);
    for (var i = 0; i < nodes.length; i++) {
      if ((nodes[i].status.addresses || []).some(function (a) { return a.address === ip; })) return { kind: 'node', node: nodes[i].metadata.name };
    }
    var svcs = cluster._list('services', null);
    for (var j = 0; j < svcs.length; j++) {
      var s = svcs[j];
      if (s.spec.clusterIP === ip) return { kind: 'service', namespace: s.metadata.namespace, service: s.metadata.name };
      var lb = s.status && s.status.loadBalancer && s.status.loadBalancer.ingress;
      if (lb && lb.some(function (x) { return x.ip === ip; })) return { kind: 'loadbalancer', namespace: s.metadata.namespace, service: s.metadata.name };
      if ((s.spec.externalIPs || []).indexOf(ip) >= 0) return { kind: 'loadbalancer', namespace: s.metadata.namespace, service: s.metadata.name };
    }
    var pods = cluster._list('pods', null);
    for (var k = 0; k < pods.length; k++) {
      var p = pods[k];
      if (p.status && p.status.podIP === ip && !p.spec.hostNetwork && p.status.phase !== 'Succeeded' && p.status.phase !== 'Failed') return { kind: 'pod', namespace: p.metadata.namespace, pod: p.metadata.name };
    }
    if (ip === '192.168.49.1') return { kind: 'gateway' };
    var ext = Object.keys(EXTERNAL).filter(function (h) { return EXTERNAL[h] === ip; })[0];
    if (ext) return { kind: 'external', host: ext };
    if (isIP(ip) && !inClusterRange(ip)) return { kind: 'external', host: ip };
    return { kind: 'unknown' };
  };

  function isIP(h) { return /^\d{1,3}(\.\d{1,3}){3}$/.test(h); }

  function sourcePod(cluster, source) {
    if (!source || source.kind !== 'pod') return null;
    return cluster._get('pods', source.namespace || 'default', source.pod);
  }

  Network.prototype.resolve = function (host, source) {
    var cluster = this.cluster;
    source = source || { kind: 'host' };
    var h = String(host || '').toLowerCase().replace(/\.$/, '');
    if (!h) return { ok: false, error: 'NXDOMAIN' };
    if (isIP(h)) return { ok: true, ip: h, ips: [h], target: this.classify(h), fqdn: h };
    if (h === 'localhost' || h === 'ip6-localhost') return { ok: true, ip: '127.0.0.1', ips: ['127.0.0.1'], target: { kind: 'loopback' }, fqdn: 'localhost' };
    var pod = sourcePod(cluster, source);
    if (pod) {
      var ownHost = (pod.spec.hostname || pod.metadata.name).toLowerCase();
      if (h === ownHost && pod.status.podIP) return { ok: true, ip: pod.status.podIP, ips: [pod.status.podIP], target: this.classify(pod.status.podIP), fqdn: h };
      var clusterDns = pod.spec.dnsPolicy !== 'Default' && !(pod.spec.hostNetwork && pod.spec.dnsPolicy !== 'ClusterFirstWithHostNet');
      if (clusterDns) {
        if (this.policies.length && ['bridge', 'kindnet'].indexOf(this.cluster.options.cni) < 0 && !this.dnsAllowed(pod)) return { ok: false, error: 'timeout' };
        var ns = pod.metadata.namespace;
        var dots = (h.match(/\./g) || []).length;
        var candidates = [];
        var search = [ns + '.svc.cluster.local', 'svc.cluster.local', 'cluster.local'];
        if (dots >= 5) candidates.push(h);
        search.forEach(function (s) { candidates.push(h + '.' + s); });
        if (dots < 5) candidates.push(h);
        for (var i = 0; i < candidates.length; i++) {
          var r = this.lookupCluster(candidates[i]);
          if (r) return r;
        }
      }
    } else if (source.kind === 'node') {
      if (h === 'control-plane.minikube.internal') return { ok: true, ip: '192.168.49.2', ips: ['192.168.49.2'], target: this.classify('192.168.49.2'), fqdn: h };
      var nodeObj = cluster._get('nodes', null, h);
      if (nodeObj) { var nip = nodeObj.status.addresses[0].address; return { ok: true, ip: nip, ips: [nip], target: { kind: 'node', node: h }, fqdn: h }; }
    }
    if (h === 'host.minikube.internal') return { ok: true, ip: '192.168.49.1', ips: ['192.168.49.1'], target: { kind: 'gateway' }, fqdn: h };
    if (EXTERNAL[h]) return { ok: true, ip: EXTERNAL[h], ips: [EXTERNAL[h]], target: { kind: 'external', host: h }, fqdn: h };
    if (/\.(com|org|io|net|dev|sh|app|cloud)$/.test(h) && !/\.local$|\.internal$/.test(h)) {
      var fake = '104.' + (16 + U.hashString(h) % 16) + '.' + (U.hashString(h + 'a') % 250) + '.' + (1 + U.hashString(h + 'b') % 250);
      return { ok: true, ip: fake, ips: [fake], target: { kind: 'external', host: h }, fqdn: h };
    }
    return { ok: false, error: 'NXDOMAIN' };
  };

  Network.prototype.dnsAllowed = function (pod) {
    var cluster = this.cluster;
    var dns = cluster._list('pods', 'kube-system').filter(function (p) { return (p.metadata.labels || {})['k8s-app'] === 'kube-dns'; })[0];
    if (!dns) return true;
    return this.policyAllows(pod, dns, 53, 'UDP') || this.policyAllows(pod, dns, 53, 'TCP');
  };

  Network.prototype.lookupCluster = function (name) {
    var cluster = this.cluster;
    var m = /^([a-z0-9]([-a-z0-9]*[a-z0-9])?)\.([a-z0-9]([-a-z0-9]*[a-z0-9])?)\.svc\.cluster\.local$/.exec(name);
    if (m) {
      var svc = cluster._get('services', m[3], m[1]);
      if (!svc) return null;
      if (svc.spec.type === 'ExternalName') {
        var ext = this.resolve(svc.spec.externalName, { kind: 'host' });
        return ext.ok ? Object.assign({}, ext, { cname: svc.spec.externalName, fqdn: name }) : null;
      }
      if (svc.spec.clusterIP === 'None') {
        var ips = this.readyEndpoints(svc).map(function (e) { return e.ip; });
        if (!ips.length) return null;
        return { ok: true, ip: ips[0], ips: ips, target: this.classify(ips[0]), fqdn: name };
      }
      return { ok: true, ip: svc.spec.clusterIP, ips: [svc.spec.clusterIP], target: { kind: 'service', namespace: m[3], service: m[1] }, fqdn: name };
    }
    var pm = /^([a-z0-9-]+)\.([a-z0-9-]+)\.([a-z0-9-]+)\.svc\.cluster\.local$/.exec(name);
    if (pm) {
      var host = pm[1], sub = pm[2], ns = pm[3];
      var hit = cluster._list('pods', ns).filter(function (p) { return (p.spec.hostname || p.metadata.name) === host && p.spec.subdomain === sub && p.status.podIP; })[0];
      if (hit && cluster._get('services', ns, sub)) return { ok: true, ip: hit.status.podIP, ips: [hit.status.podIP], target: this.classify(hit.status.podIP), fqdn: name };
      return null;
    }
    var ipm = /^(\d+)-(\d+)-(\d+)-(\d+)\.([a-z0-9-]+)\.pod\.cluster\.local$/.exec(name);
    if (ipm) {
      var ip = ipm.slice(1, 5).join('.');
      return { ok: true, ip: ip, ips: [ip], target: this.classify(ip), fqdn: name };
    }
    return null;
  };

  Network.prototype.readyEndpoints = function (svc) {
    var cluster = this.cluster;
    var ep = cluster._get('endpoints', svc.metadata.namespace, svc.metadata.name);
    var out = [];
    ((ep && ep.subsets) || []).forEach(function (s) {
      (s.addresses || []).forEach(function (a) { out.push({ ip: a.ip, pod: a.targetRef && a.targetRef.name, namespace: a.targetRef && a.targetRef.namespace, ports: s.ports || [] }); });
    });
    return out;
  };

  /* ---- policy hooks ---- */

  // dest is a Pod, or (dstPod null) `external`: { kind: 'external', ip, host } for traffic leaving the cluster.
  Network.prototype.policyAllows = function (srcPod, dstPod, port, protocol, external) {
    if (!this.policies.length || ['bridge', 'kindnet'].indexOf(this.cluster.options.cni) >= 0) return true;
    var conn = {
      source: srcPod ? { kind: 'pod', namespace: srcPod.metadata.namespace, pod: srcPod.metadata.name, labels: U.clone(srcPod.metadata.labels || {}), ip: srcPod.status.podIP, object: srcPod } : { kind: 'host' },
      dest: dstPod ? { kind: 'pod', namespace: dstPod.metadata.namespace, pod: dstPod.metadata.name, labels: U.clone(dstPod.metadata.labels || {}), ip: dstPod.status.podIP, port: port, protocol: protocol || 'TCP', object: dstPod }
        : external ? { kind: 'external', ip: external.ip, host: external.host, port: port, protocol: protocol || 'TCP' } : null,
      port: port, protocol: protocol || 'TCP', cluster: this.cluster,
    };
    for (var i = 0; i < this.policies.length; i++) {
      var r;
      try { r = this.policies[i](conn); } catch (e) { r = undefined; }
      if (r === 'deny') return false;
    }
    return true;
  };

  /* ---- routing ---- */

  function containerFor(cluster, pod, port) {
    var rt = cluster.runtime.pods[pod.metadata.uid];
    if (!rt) return null;
    var names = Object.keys(rt.containers);
    for (var i = 0; i < names.length; i++) {
      var c = rt.containers[names[i]];
      if (c.state === 'running' && c.program && c.program.listening && c.program.listening(port, c.rt)) return c;
    }
    return null;
  }

  Network.prototype.pickEndpoint = function (svc, sp, clientIP) {
    var cluster = this.cluster;
    var eps = this.readyEndpoints(svc).filter(function (e) {
      return e.ports.some(function (p) { return (p.name || '') === (sp.name || '') || e.ports.length === 1; });
    });
    if (!eps.length) return null;
    var idx;
    if (svc.spec.sessionAffinity === 'ClientIP' && clientIP) idx = U.hashString(clientIP + svc.metadata.uid) % eps.length;
    else {
      var key = svc.metadata.uid + ':' + sp.port;
      idx = this.rr[key] === undefined ? cluster.rng.int(eps.length) : (this.rr[key] + 1) % eps.length;
      if (eps.length > 1 && cluster.rng.next() < 0.35) idx = cluster.rng.int(eps.length);
      this.rr[key] = idx;
    }
    var e = eps[idx];
    var port = (e.ports.filter(function (p) { return (p.name || '') === (sp.name || ''); })[0] || e.ports[0] || {}).port;
    var pod = cluster._get('pods', e.namespace || svc.metadata.namespace, e.pod);
    return pod ? { pod: pod, port: port, ip: e.ip } : null;
  };

  // Decides where a connection from `source` to ip:port ends up.
  Network.prototype.route = function (source, ip, port, target, protocol) {
    var cluster = this.cluster;
    target = target || this.classify(ip);
    var fromPod = sourcePod(cluster, source);
    var fromHost = !source || source.kind === 'host';
    var clientIP = fromPod ? fromPod.status.podIP : fromHost ? '10.244.0.1' : '192.168.49.2';
    switch (target.kind) {
      case 'loopback':
        if (fromHost) {
          var fwd = this.listPortForwards().filter(function (f) { return f.localPort === port; })[0];
          if (!fwd) return { error: 'refused' };
          var fpod = cluster._get('pods', fwd.namespace, fwd.pod);
          if (!fpod) return { error: 'reset', message: 'error: lost connection to pod', forward: fwd };
          var fc = containerFor(cluster, fpod, fwd.remotePort);
          if (!fc) return { error: 'reset', forward: fwd, message: 'an error occurred forwarding ' + port + ' -> ' + fwd.remotePort + ': error forwarding port ' + fwd.remotePort + ' to pod ' + U.hexDigest(fpod.metadata.uid, 64) + ', uid : failed to execute portforward in network namespace "/var/run/netns/cni-' + U.uid(U.rng(fpod.metadata.uid)) + '": failed to connect to localhost:' + fwd.remotePort + ' inside namespace "' + U.hexDigest(fpod.metadata.uid + 'ns', 64) + '", IPv4: dial tcp4 127.0.0.1:' + fwd.remotePort + ': connect: connection refused IPv6 dial tcp6 [::1]:' + fwd.remotePort + ': connect: connection refused ' };
          return { pod: fpod, container: fc, port: fwd.remotePort, clientIP: '127.0.0.1', via: 'port-forward' };
        }
        if (fromPod) {
          var lc = containerFor(cluster, fromPod, port);
          return lc ? { pod: fromPod, container: lc, port: port, clientIP: '127.0.0.1' } : { error: 'refused' };
        }
        return { error: 'refused' };
      case 'pod':
        if (fromHost) return { error: 'timeout' };
        var pod = cluster._get('pods', target.namespace, target.pod);
        if (!pod) return { error: 'timeout' };
        if (fromPod && !this.policyAllows(fromPod, pod, port, 'TCP')) return { error: 'timeout' };
        var c = containerFor(cluster, pod, port);
        return c ? { pod: pod, container: c, port: port, clientIP: clientIP } : { error: 'refused' };
      case 'service':
      case 'loadbalancer':
        var svc = cluster._get('services', target.namespace, target.service);
        if (!svc) return { error: 'timeout' };
        if (target.kind === 'service' && fromHost) return { error: 'timeout' };
        if (target.kind === 'loadbalancer' && fromHost && !cluster.tunnel && (svc.spec.externalIPs || []).indexOf(ip) < 0) return { error: 'timeout' };
        if (svc.metadata.namespace === 'default' && svc.metadata.name === 'kubernetes') return { apiserver: true, clientIP: clientIP };
        var sp = (svc.spec.ports || []).filter(function (p) { return p.port === port; })[0];
        if (!sp) return { error: 'timeout' };
        return this.toService(svc, sp, fromPod, clientIP);
      case 'node':
        if (port === 8443 && target.node === 'minikube') return { apiserver: true, clientIP: clientIP };
        if (port === 10250) return { kubelet: true, clientIP: clientIP };
        var npSvc = cluster._list('services', null).filter(function (s) { return (s.spec.ports || []).some(function (p) { return p.nodePort === port; }); })[0];
        if (npSvc) {
          var nsp = npSvc.spec.ports.filter(function (p) { return p.nodePort === port; })[0];
          return this.toService(npSvc, nsp, fromPod, fromHost ? '10.244.0.1' : clientIP);
        }
        var hostPod = cluster._list('pods', null).filter(function (p) {
          return p.spec.nodeName === target.node && (p.spec.hostNetwork || (p.spec.containers || []).some(function (cc) { return (cc.ports || []).some(function (cp) { return cp.hostPort === port; }); }));
        }).map(function (p) {
          var hp = null;
          (p.spec.containers || []).forEach(function (cc) { (cc.ports || []).forEach(function (cp) { if (cp.hostPort === port) hp = cp.containerPort; }); });
          return { pod: p, port: p.spec.hostNetwork ? port : hp };
        }).filter(function (x) { return x.port && containerFor(cluster, x.pod, x.port); })[0];
        if (hostPod) return { pod: hostPod.pod, container: containerFor(cluster, hostPod.pod, hostPod.port), port: hostPod.port, clientIP: clientIP };
        return { error: 'refused' };
      case 'external':
        if (fromPod && !this.policyAllows(fromPod, null, port, protocol || 'TCP', { ip: ip, host: target.host })) return { error: 'timeout' };
        if (port !== 80 && port !== 443 && !(port === 53 && RESOLVERS[ip])) return { error: 'timeout' };
        return { external: target.host };
      case 'gateway':
        return { error: 'refused' };
      default:
        return { error: 'timeout' };
    }
  };

  Network.prototype.toService = function (svc, sp, fromPod, clientIP) {
    var ep = this.pickEndpoint(svc, sp, clientIP);
    if (!ep) return { error: 'refused', service: svc };
    if (fromPod && !this.policyAllows(fromPod, ep.pod, ep.port, sp.protocol)) return { error: 'timeout', service: svc };
    var c = containerFor(this.cluster, ep.pod, ep.port);
    if (!c) return { error: 'refused', service: svc };
    return { pod: ep.pod, container: c, port: ep.port, clientIP: clientIP, service: svc, servicePort: sp };
  };

  /* ---- connect ---- */

  Network.prototype.connect = function (opts) {
    opts = opts || {};
    var source = opts.source || { kind: 'host' };
    var r = this.resolve(opts.host, source);
    if (!r.ok) return { ok: false, error: r.error === 'timeout' ? 'timeout' : 'resolve', message: 'bad address \'' + opts.host + '\'', ms: r.error === 'timeout' ? 5000 : 3 };
    var port = parseInt(opts.port, 10);
    if (r.target.kind === 'service' && (opts.protocol || 'TCP').toUpperCase() === 'UDP' && r.target.service === 'kube-dns' && port === 53) return { ok: true, ip: r.ip, ms: 1 };
    if (r.target.kind === 'service' && r.target.service === 'kube-dns' && port === 53) return { ok: true, ip: r.ip, ms: 1 };
    var route = this.route(source, r.ip, port, r.target, (opts.protocol || 'TCP').toUpperCase());
    if (route.error) {
      var tmo = opts.timeoutMs || 10000;
      return { ok: false, ip: r.ip, error: route.error, message: route.error === 'timeout' ? 'Connection timed out' : route.error === 'reset' ? 'Connection reset by peer' : 'Connection refused', ms: route.error === 'timeout' ? tmo : 1 };
    }
    return { ok: true, ip: r.ip, ms: route.external ? 40 : 1, target: describe(route) };
  };

  function describe(route) {
    if (route.pod) return { kind: 'pod', namespace: route.pod.metadata.namespace, pod: route.pod.metadata.name, container: route.container && route.container.name, port: route.port, service: route.service && route.service.metadata.name };
    if (route.apiserver) return { kind: 'apiserver' };
    if (route.external) return { kind: 'external', host: route.external };
    return { kind: 'unknown' };
  }

  /* ---- http ---- */

  function parseUrl(url) {
    var m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(?:[^@/]*@)?(\[[^\]]+\]|[^/:?#]+)(?::(\d+))?([^#]*)/i.exec(String(url || '').trim());
    if (!m) return null;
    var scheme = (m[1] || 'http').toLowerCase();
    return { scheme: scheme, host: m[2].replace(/^\[|\]$/g, ''), port: m[3] ? parseInt(m[3], 10) : (scheme === 'https' ? 443 : 80), path: m[4] || '/', explicitPort: !!m[3] };
  }
  Network.prototype.parseUrl = parseUrl;

  function withDefaults(res, cluster, req) {
    var headers = Object.assign({}, res.headers || {});
    var body = res.body === undefined || res.body === null ? '' : String(res.body);
    var lower = {};
    Object.keys(headers).forEach(function (k) { lower[k.toLowerCase()] = true; });
    if (!lower.date) headers.Date = KS.images.util.httpDate(cluster.time);
    if (!lower['content-type'] && body) headers['Content-Type'] = 'text/plain; charset=utf-8';
    if (!lower['content-length']) headers['Content-Length'] = String(U.utf8Bytes(body).length);
    if (!lower.connection && req.method !== 'HEAD') headers.Connection = 'keep-alive';
    return { status: res.status || 200, statusText: res.statusText || KS.images.util.statusText(res.status || 200), headers: headers, body: req.method === 'HEAD' ? '' : body };
  }

  Network.prototype.http = function (opts) {
    opts = opts || {};
    var cluster = this.cluster;
    var source = opts.source || { kind: 'host' };
    var u = parseUrl(opts.url);
    if (!u) return { ok: false, error: 'resolve', message: 'URL rejected: Malformed input to a URL function', ms: 0 };
    var method = (opts.method || 'GET').toUpperCase();
    var headers = Object.assign({}, opts.headers || {});
    var hostHeader = u.host + (u.explicitPort && !((u.scheme === 'http' && u.port === 80) || (u.scheme === 'https' && u.port === 443)) ? ':' + u.port : '');
    if (!headers.Host && !headers.host) headers.Host = hostHeader;
    var r = this.resolve(u.host, source);
    if (!r.ok) {
      var slow = r.error === 'timeout';
      return { ok: false, error: 'resolve', message: 'Could not resolve host: ' + u.host, ms: slow ? 5000 : 2 };
    }
    var req = {
      method: method, url: opts.url, scheme: u.scheme, host: headers.Host || headers.host, hostname: u.host, port: u.port, path: u.path || '/',
      headers: headers, body: opts.body, ip: r.ip, source: source, cluster: cluster,
    };
    var route = this.route(source, r.ip, u.port, r.target);
    req.target = describe(route);
    req.route = route;
    if (route.pod) req.clientIP = route.clientIP;
    for (var i = 0; i < this.handlers.length; i++) {
      var hr;
      try { hr = this.handlers[i](req); } catch (e) { hr = undefined; }
      if (hr) {
        if (hr.error) return { ok: false, error: hr.error, message: hr.message || '', ip: r.ip, ms: hr.ms || 2 };
        var out = withDefaults(hr, cluster, req);
        return Object.assign({ ok: true, ip: r.ip, ms: hr.ms || 3 }, out);
      }
    }
    if (route.error) {
      var tmo = opts.timeoutMs || 10000;
      return { ok: false, error: route.error, message: route.message || (route.error === 'timeout' ? 'Connection timed out' : route.error === 'reset' ? 'Empty reply from server' : 'Connection refused'), ip: r.ip, ms: route.error === 'timeout' ? tmo : 1, portForwardError: route.forward ? route.message : undefined };
    }
    if (route.external) return Object.assign({ ok: true, ip: r.ip, ms: 45 + cluster.rng.int(40) }, withDefaults(externalResponse(route.external, req), cluster, req));
    if (route.apiserver) return Object.assign({ ok: true, ip: r.ip, ms: 3 }, withDefaults(this.apiserver(req), cluster, req));
    if (route.kubelet) return Object.assign({ ok: true, ip: r.ip, ms: 2 }, withDefaults({ status: 401, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Unauthorized' }, cluster, req));
    var c = route.container;
    var servesTls = servesTLS(c, route.port);
    var tlsPort = servesTls || /https|tls/.test(String(route.servicePort && route.servicePort.name || '')) || [443, 4443, 6443, 8443, 9443, 10250].indexOf(route.port) >= 0;
    if (u.scheme === 'https' && !tlsPort) {
      return { ok: false, error: 'reset', message: 'OpenSSL SSL_connect: SSL_ERROR_SYSCALL in connection to ' + u.host + ':' + u.port, ip: r.ip, ms: 2, tls: true };
    }
    if (u.scheme === 'http' && servesTls === true && !(c.program.acceptsHttp)) {
      return Object.assign({ ok: true, ip: r.ip, ms: 1 }, withDefaults({ status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Client sent an HTTP request to an HTTPS server.\n' }, cluster, req));
    }
    var preq = { method: method, path: req.path, port: route.port, host: req.host, headers: headers, body: opts.body, clientIP: route.clientIP, source: source };
    var res;
    try { res = c.program.http(preq, c.rt); } catch (e) { res = { status: 500, body: 'Internal Server Error\n' }; }
    if (!res || res.reset) return { ok: false, error: 'reset', message: 'Empty reply from server', ip: r.ip, ms: 2 };
    var ms = res.ms || (1 + cluster.rng.int(3));
    if (opts.timeoutMs && ms > opts.timeoutMs) return { ok: false, error: 'timeout', message: 'Operation timed out after ' + opts.timeoutMs + ' milliseconds with 0 bytes received', ip: r.ip, ms: opts.timeoutMs };
    return Object.assign({ ok: true, ip: r.ip, ms: ms, target: req.target }, withDefaults(res, cluster, req));
  };

  function externalResponse(host, req) {
    if (host === 'example.com' || host === 'www.example.com') return { status: 200, headers: { 'Content-Type': 'text/html', 'Cache-Control': 'max-age=1386' }, body: EXAMPLE_HTML };
    if (host === 'google.com') return { status: 301, headers: { Location: 'http://www.google.com/', 'Content-Type': 'text/html; charset=UTF-8', Server: 'gws' }, body: '<HTML><HEAD><meta http-equiv="content-type" content="text/html;charset=utf-8">\n<TITLE>301 Moved</TITLE></HEAD><BODY>\n<H1>301 Moved</H1>\nThe document has moved\n<A HREF="http://www.google.com/">here</A>.\r\n</BODY></HTML>\r\n' };
    if (host === 'ifconfig.me' || host === 'checkip.amazonaws.com') return { status: 200, headers: { 'Content-Type': 'text/plain' }, body: '203.0.113.42\n' };
    if (host === 'httpbin.org' && /^\/(get|ip|headers)/.test(req.path)) return { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args: {}, headers: req.headers, origin: '203.0.113.42', url: req.url }, null, 2) + '\n' };
    return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: '<!DOCTYPE html>\n<html><head><title>' + host + '</title></head><body><h1>' + host + '</h1></body></html>\n' };
  }

  /* ---- a small API server for in-cluster clients (ServiceAccount tokens, RBAC demos) ---- */

  function b64urlDecode(s) {
    s = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return U.b64decode(s);
  }

  function status(code, reason, message, details) {
    return { status: code, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message: message, reason: reason, details: details || {}, code: code }, null, 2) + '\n' };
  }

  Network.prototype.apiserver = function (req) {
    var cluster = this.cluster;
    var auth = req.headers.Authorization || req.headers.authorization || '';
    var user = null;
    var m = /^Bearer\s+(\S+)$/.exec(auth);
    if (m) {
      try {
        var payload = JSON.parse(b64urlDecode(m[1].split('.')[1]));
        var sub = /^system:serviceaccount:([^:]+):([^:]+)$/.exec(payload.sub || '');
        if (sub && cluster._get('serviceaccounts', sub[1], sub[2])) user = cluster.serviceAccountUser(sub[1], sub[2]);
      } catch (e) { user = null; }
      if (!user) return status(401, 'Unauthorized', 'Unauthorized');
    }
    var path = req.path.replace(/\?.*$/, '');
    var anonymous = !user;
    if (/^\/(healthz|livez|readyz)$/.test(path)) return { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' }, body: 'ok' };
    if (path === '/version') {
      var v = KS.versions.kubernetes;
      return { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ major: '1', minor: v.split('.')[1], emulationMajor: '1', emulationMinor: v.split('.')[1], minCompatibilityMajor: '1', minCompatibilityMinor: String(parseInt(v.split('.')[1], 10) - 1), gitVersion: v, gitCommit: U.hexDigest('k8s' + v, 40), gitTreeState: 'clean', buildDate: '2026-05-13T09:12:41Z', goVersion: KS.versions.go, compiler: 'gc', platform: 'linux/amd64' }, null, 2) + '\n' };
    }
    var who = anonymous ? 'system:anonymous' : user.name;
    if (path === '/api' || path === '/apis' || path === '/') {
      if (anonymous) return status(403, 'Forbidden', 'forbidden: User "system:anonymous" cannot get path "' + path + '"');
      if (path === '/api') return { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'APIVersions', versions: ['v1'], serverAddressByClientCIDRs: [{ clientCIDR: '0.0.0.0/0', serverAddress: '192.168.49.2:8443' }] }, null, 2) + '\n' };
    }
    var core = /^\/api\/v1\/(?:namespaces\/([^/]+)\/)?([^/]+)(?:\/([^/]+))?(?:\/(log|status))?$/.exec(path);
    var grp = /^\/apis\/([^/]+)\/([^/]+)\/(?:namespaces\/([^/]+)\/)?([^/]+)(?:\/([^/]+))?$/.exec(path);
    var ns, resource, name, group = '';
    if (core) { ns = core[1]; resource = core[2]; name = core[3]; }
    else if (grp) { group = grp[1]; ns = grp[3]; resource = grp[4]; name = grp[5]; }
    else return status(404, 'NotFound', 'the server could not find the requested resource');
    if (core && !core[1] && resource === 'namespaces' && name && core[4] === undefined && false) ns = undefined;
    var def = cluster.kinds.resolve(group ? resource + '.' + group : resource);
    if (!def) return status(404, 'NotFound', 'the server could not find the requested resource');
    var opts = { user: user || { name: 'system:anonymous', groups: ['system:unauthenticated'] } };
    var res;
    if (req.method === 'GET' || req.method === 'HEAD') res = name ? cluster.get(def, ns, name, opts) : cluster.list(def, { namespace: ns || null, user: opts.user });
    else if (req.method === 'DELETE' && name) res = cluster.delete(def, ns, name, opts);
    else if (req.method === 'POST') {
      var obj;
      try { obj = JSON.parse(req.body || '{}'); } catch (e) { return status(400, 'BadRequest', 'error decoding request body'); }
      if (ns && obj.metadata) obj.metadata.namespace = ns;
      res = cluster.create(obj, opts);
    } else return status(405, 'MethodNotAllowed', 'the server does not allow this method on the requested resource');
    if (!res.ok) {
      var st = res.status;
      var msg = st.message;
      if (st.code === 403 && anonymous) msg = msg.replace(/User "[^"]+"/, 'User "' + who + '"');
      return status(st.code, st.reason, msg, st.details);
    }
    var body = res.object || { kind: def.kind + 'List', apiVersion: def.apiVersion, metadata: { resourceVersion: String(cluster.rv) }, items: res.items };
    return { status: 200, headers: { 'Content-Type': 'application/json', 'Audit-Id': U.uid(cluster.rng) }, body: JSON.stringify(body, null, 2) + '\n' };
  };

  // A container serves TLS on `port` when its program says so (tls: true | [ports]) or its image lists tlsPorts.
  function servesTLS(c, port) {
    var p = c && c.program;
    var tls = p && p.tls;
    if (tls === true) return true;
    if (Array.isArray(tls) && tls.indexOf(port) >= 0) return true;
    var def = c && c.resolved && c.resolved.def;
    return !!(def && Array.isArray(def.tlsPorts) && def.tlsPorts.indexOf(port) >= 0);
  }
  Network.prototype.servesTLS = servesTLS;

  KS.Network = Network;
})();
