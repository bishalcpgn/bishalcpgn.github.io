/* tools/gitops.js: owner tools (platform). A minimal git over fake GitHub remotes, the Argo CD install
 * manifest and images, the Application controller (sync, automated, selfHeal, prune, health, history), the Argo CD
 * API server (reached through kubectl port-forward), the argocd CLI, and the argo/argo-cd chart.
 */
(function () {
  'use strict';

  var KS = globalThis.KubeSim = globalThis.KubeSim || {};
  var P = KS.platform;
  var U = function () { return KS.util; };
  var ARGO = KS.versions.argocd;
  var ARGO_COMMIT = '79451a971995f2e3d61cb6dd222755f78c172afd'; // git tag v3.6.4
  /* Build facts of the argocd v3.6 binary: Go from the Dockerfile builder stage, Helm/Kustomize from hack/tool-versions.sh,
   * Kubectl (k8s.io/kubectl library) and Jsonnet (go-jsonnet) from go.mod. */
  var ARGO_BUILD = { date: '2026-12-02T15:01:11Z', go: 'go1.27.4', kustomize: 'v5.8.3 2026-10-08T15:37:14Z', helm: 'v' + KS.versions.helm.replace(/^v/, '') + '+g8346aaa', kubectl: 'v0.37.0', jsonnet: 'v0.22.0' };
  var GROUP = 'argoproj.io';
  var FINALIZER = 'resources-finalizer.argocd.argoproj.io';
  var IN_CLUSTER = 'https://kubernetes.default.svc';
  var HOME = '/home/student';
  var T0 = Date.UTC(2026, 9, 20, 14, 0, 0);

  /* =====================================================================
   * Fake GitHub
   * ===================================================================== */

  var GUESTBOOK_DEPLOY = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: guestbook-ui\nspec:\n  replicas: 1\n  revisionHistoryLimit: 3\n  selector:\n    matchLabels:\n      app: guestbook-ui\n  template:\n    metadata:\n      labels:\n        app: guestbook-ui\n    spec:\n      containers:\n      - image: gcr.io/heptio-images/ks-guestbook-demo:0.2\n        name: guestbook-ui\n        ports:\n        - containerPort: 80\n';
  var GUESTBOOK_SVC = 'apiVersion: v1\nkind: Service\nmetadata:\n  name: guestbook-ui\nspec:\n  ports:\n  - port: 80\n    targetPort: 80\n  selector:\n    app: guestbook-ui\n';
  var HELM_GB_CHART = 'apiVersion: v2\nname: helm-guestbook\ndescription: A Helm chart for Kubernetes\ntype: application\nversion: 0.1.0\nappVersion: "1.0"\n';
  var HELM_GB_VALUES = '# Default values for helm-guestbook.\n# This is a YAML-formatted file.\n# Declare variables to be passed into your templates.\n\nreplicaCount: 1\n\nimage:\n  repository: gcr.io/heptio-images/ks-guestbook-demo\n  tag: 0.1\n  pullPolicy: IfNotPresent\n\ncontainerPort: 80\n\nservice:\n  type: ClusterIP\n  port: 80\n\ningress:\n  enabled: false\n\nresources: {}\n\nnodeSelector: {}\n\ntolerations: []\n\naffinity: {}\n';
  var HELM_GB_HELPERS = '{{/* vim: set filetype=mustache: */}}\n{{/*\nExpand the name of the chart.\n*/}}\n{{- define "helm-guestbook.name" -}}\n{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}\n{{- end -}}\n\n{{/*\nCreate a default fully qualified app name.\n*/}}\n{{- define "helm-guestbook.fullname" -}}\n{{- if .Values.fullnameOverride -}}\n{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}\n{{- else -}}\n{{- $name := default .Chart.Name .Values.nameOverride -}}\n{{- if contains $name .Release.Name -}}\n{{- .Release.Name | trunc 63 | trimSuffix "-" -}}\n{{- else -}}\n{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}\n{{- end -}}\n{{- end -}}\n{{- end -}}\n\n{{- define "helm-guestbook.chart" -}}\n{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}\n{{- end -}}\n';
  var HELM_GB_DEPLOY = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ template "helm-guestbook.fullname" . }}\n  labels:\n    app: {{ template "helm-guestbook.name" . }}\n    chart: {{ template "helm-guestbook.chart" . }}\n    release: {{ .Release.Name }}\n    heritage: {{ .Release.Service }}\nspec:\n  replicas: {{ .Values.replicaCount }}\n  revisionHistoryLimit: 3\n  selector:\n    matchLabels:\n      app: {{ template "helm-guestbook.name" . }}\n      release: {{ .Release.Name }}\n  template:\n    metadata:\n      labels:\n        app: {{ template "helm-guestbook.name" . }}\n        release: {{ .Release.Name }}\n    spec:\n      containers:\n        - name: {{ .Chart.Name }}\n          image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"\n          imagePullPolicy: {{ .Values.image.pullPolicy }}\n          ports:\n            - name: http\n              containerPort: {{ .Values.containerPort }}\n              protocol: TCP\n          livenessProbe:\n            httpGet:\n              path: /\n              port: http\n          readinessProbe:\n            httpGet:\n              path: /\n              port: http\n          resources:\n{{ toYaml .Values.resources | indent 12 }}\n';
  var HELM_GB_SVC = 'apiVersion: v1\nkind: Service\nmetadata:\n  name: {{ template "helm-guestbook.fullname" . }}\n  labels:\n    app: {{ template "helm-guestbook.name" . }}\n    chart: {{ template "helm-guestbook.chart" . }}\n    release: {{ .Release.Name }}\n    heritage: {{ .Release.Service }}\nspec:\n  type: {{ .Values.service.type }}\n  ports:\n    - port: {{ .Values.service.port }}\n      targetPort: http\n      protocol: TCP\n      name: http\n  selector:\n    app: {{ template "helm-guestbook.name" . }}\n    release: {{ .Release.Name }}\n';
  var KUSTOMIZE_GB = 'namePrefix: kustomize-\n\nresources:\n- guestbook-ui-deployment.yaml\n- guestbook-ui-svc.yaml\n';
  var DEMO_DEPLOY = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n  labels:\n    app: web\nspec:\n  replicas: 2\n  selector:\n    matchLabels:\n      app: web\n  template:\n    metadata:\n      labels:\n        app: web\n    spec:\n      containers:\n      - name: web\n        image: nginx:1.27\n        ports:\n        - containerPort: 80\n';
  var DEMO_SVC = 'apiVersion: v1\nkind: Service\nmetadata:\n  name: web\n  labels:\n    app: web\nspec:\n  selector:\n    app: web\n  ports:\n  - port: 80\n    targetPort: 80\n';

  var BASE_REPOS = {
    'https://github.com/argoproj/argocd-example-apps.git': {
      owner: 'argoproj', name: 'argocd-example-apps', branch: 'master', writable: false, objects: 2085,
      history: [
        { message: 'Initial commit', author: 'Jesse Suen', email: 'jesse_suen@intuit.com', at: T0 - 300 * 864e5, files: { 'README.md': '# Argo CD Example Apps\n\nThis repository contains example applications for demoing Argo CD functionality. Feel free\nto register this repository to your Argo CD instance, or fork this repo and push your own commits\nto explore Argo CD and GitOps!\n\n| Application | Description |\n|-------------|-------------|\n| [guestbook](guestbook/) | A hello word guestbook app as plain YAML |\n| [kustomize-guestbook](kustomize-guestbook/) | The guestbook app as a Kustomize app |\n| [helm-guestbook](helm-guestbook/) | The guestbook app as a Helm chart |\n', 'guestbook/guestbook-ui-deployment.yaml': GUESTBOOK_DEPLOY, 'guestbook/guestbook-ui-svc.yaml': GUESTBOOK_SVC } },
        { message: 'Add helm and kustomize guestbook variants (#209)', author: 'Alexander Matyushentsev', email: 'amatyushentsev@gmail.com', at: T0 - 40 * 864e5, files: {
          'helm-guestbook/Chart.yaml': HELM_GB_CHART, 'helm-guestbook/values.yaml': HELM_GB_VALUES, 'helm-guestbook/values-production.yaml': 'replicaCount: 3\n', 'helm-guestbook/templates/_helpers.tpl': HELM_GB_HELPERS,
          'helm-guestbook/templates/deployment.yaml': HELM_GB_DEPLOY, 'helm-guestbook/templates/service.yaml': HELM_GB_SVC, 'helm-guestbook/templates/NOTES.txt': '1. Get the application URL by running these commands:\n  kubectl port-forward svc/{{ template "helm-guestbook.fullname" . }} 8080:80\n',
          'kustomize-guestbook/kustomization.yaml': KUSTOMIZE_GB, 'kustomize-guestbook/guestbook-ui-deployment.yaml': GUESTBOOK_DEPLOY, 'kustomize-guestbook/guestbook-ui-svc.yaml': GUESTBOOK_SVC } },
        { message: 'chore: bump guestbook resources and docs (#287)', author: 'Blake Pettersson', email: 'blake.pettersson@gmail.com', at: T0 - 6 * 864e5, files: {} },
      ],
    },
    'https://github.com/student/gitops-demo.git': {
      owner: 'student', name: 'gitops-demo', branch: 'main', writable: true, objects: 6,
      history: [
        { message: 'Initial commit', author: 'Student', email: 'student@kubelab.local', at: T0 - 2 * 864e5, files: { 'README.md': '# gitops-demo\n\nA tiny web app deployed by Argo CD. Change `deployment.yaml`, commit, push,\nand watch Argo CD roll it out.\n', 'deployment.yaml': DEMO_DEPLOY, 'service.yaml': DEMO_SVC } },
      ],
    },
  };

  var remotes = new WeakMap();
  function sha(seed) { return P.digest('git:' + seed, 40); }
  function normRepo(url) {
    var u = String(url || '').trim().replace(/\/+$/, '');
    if (/^git@github\.com:/.test(u)) u = 'https://github.com/' + u.slice(15);
    if (!/\.git$/.test(u) && /^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(u)) u += '.git';
    return u;
  }
  function buildRepo(url, base) {
    var repo = { url: url, owner: base.owner, name: base.name, branch: base.branch, writable: base.writable, objects: base.objects, commits: {}, refs: {}, tags: {} };
    var parent = null, tree = {};
    base.history.forEach(function (h, i) {
      tree = Object.assign({}, tree, h.files);
      var id = sha(url + ':' + i + ':' + h.message);
      repo.commits[id] = { sha: id, parent: parent, tree: tree, message: h.message, author: h.author, email: h.email, at: h.at };
      parent = id;
    });
    repo.refs[base.branch] = parent;
    return repo;
  }
  function remoteStore(cluster) {
    var s = remotes.get(cluster);
    if (!s) { s = {}; remotes.set(cluster, s); }
    return s;
  }
  function getRemote(cluster, url) {
    var u = normRepo(url), s = remoteStore(cluster);
    if (!s[u] && BASE_REPOS[u]) s[u] = buildRepo(u, BASE_REPOS[u]);
    return s[u] || null;
  }
  /* revision -> commit sha ('HEAD', branch, tag, full or short sha) */
  function resolveRev(repo, rev) {
    rev = rev || 'HEAD';
    if (rev === 'HEAD') return repo.refs[repo.branch];
    if (repo.refs[rev]) return repo.refs[rev];
    if (repo.tags[rev]) return repo.tags[rev];
    var hit = Object.keys(repo.commits).filter(function (k) { return k.indexOf(rev) === 0 && rev.length >= 4; });
    return hit.length === 1 ? hit[0] : null;
  }

  /* =====================================================================
   * git CLI
   * ===================================================================== */

  var GIT_DIR_FILE = '.git/kubesim.json';
  function findRepoRoot(fs, cwd) {
    var dir = cwd;
    while (true) {
      if (fs.exists(dir + '/' + GIT_DIR_FILE)) return dir;
      if (dir === '/' || !dir) return null;
      dir = dir.replace(/\/[^/]*$/, '') || '/';
    }
  }
  function loadLocal(fs, root) { try { return JSON.parse(fs.read(root + '/' + GIT_DIR_FILE)); } catch (e) { return null; } }
  function saveLocal(fs, root, st) {
    fs.write(root + '/' + GIT_DIR_FILE, JSON.stringify(st));
    fs.write(root + '/.git/HEAD', 'ref: refs/heads/' + st.branch + '\n');
    fs.write(root + '/.git/config', '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n' + (st.remote ? '[remote "origin"]\n\turl = ' + st.remote + '\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "' + st.branch + '"]\n\tremote = origin\n\tmerge = refs/heads/' + st.branch + '\n' : ''));
  }
  function workTree(fs, root) {
    var files = {};
    (function walk(rel) {
      (fs.list(rel ? root + '/' + rel : root) || []).forEach(function (n) {
        if (!rel && n === '.git') return;
        var r = rel ? rel + '/' + n : n;
        if (fs.isDir(root + '/' + r)) walk(r);
        else { var t = fs.read(root + '/' + r); if (t !== null) files[r] = t; }
      });
    })('');
    return files;
  }
  function headTree(st) { return st.head ? (st.commits[st.head] || {}).tree || {} : {}; }
  function identity(fs, st) {
    var cfg = parseGitConfig(fs.read(HOME + '/.gitconfig') || '');
    var local = st && st.config ? st.config : {};
    return { name: local['user.name'] || cfg['user.name'] || 'Student', email: local['user.email'] || cfg['user.email'] || 'student@kubelab.local' };
  }
  function parseGitConfig(text) {
    var out = {}, section = '';
    String(text).split('\n').forEach(function (l) {
      var s = /^\s*\[([^\]\s]+)(?:\s+"([^"]*)")?\]\s*$/.exec(l);
      if (s) { section = s[1] + (s[2] ? '.' + s[2] : ''); return; }
      var kv = /^\s*([A-Za-z0-9-]+)\s*=\s*(.*)$/.exec(l);
      if (kv && section) out[section + '.' + kv[1].toLowerCase()] = kv[2];
    });
    return out;
  }
  function writeGitConfig(fs, map) {
    var sections = {};
    Object.keys(map).forEach(function (k) { var i = k.lastIndexOf('.'); (sections[k.slice(0, i)] = sections[k.slice(0, i)] || []).push('\t' + k.slice(i + 1) + ' = ' + map[k]); });
    fs.write(HOME + '/.gitconfig', Object.keys(sections).map(function (s) { var p = s.split('.'); return '[' + p[0] + (p.length > 1 ? ' "' + p.slice(1).join('.') + '"' : '') + ']\n' + sections[s].join('\n') + '\n'; }).join(''));
  }

  /* Line diff (LCS) -> unified hunks with 3 lines of context. */
  function diffLines(a, b) {
    var A = a === '' ? [] : a.replace(/\n$/, '').split('\n'), B = b === '' ? [] : b.replace(/\n$/, '').split('\n');
    var n = A.length, m = B.length, dp = [];
    for (var i = 0; i <= n; i++) { dp[i] = new Array(m + 1); dp[i][m] = 0; }
    for (var j = 0; j <= m; j++) dp[n][j] = 0;
    for (i = n - 1; i >= 0; i--) for (j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    var ops = [];
    i = 0; j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && A[i] === B[j]) { ops.push({ t: ' ', s: A[i], a: i, b: j }); i++; j++; }
      else if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) { ops.push({ t: '-', s: A[i], a: i, b: j }); i++; }
      else { ops.push({ t: '+', s: B[j], a: i, b: j }); j++; }
    }
    return { ops: ops, A: A, B: B };
  }
  function unifiedHunks(a, b) {
    var d = diffLines(a, b), ops = d.ops, hunks = [];
    var changes = ops.map(function (o, i) { return o.t !== ' ' ? i : -1; }).filter(function (i) { return i >= 0; });
    if (!changes.length) return [];
    var start = Math.max(0, changes[0] - 3), end = Math.min(ops.length, changes[0] + 4);
    for (var k = 1; k < changes.length; k++) {
      if (changes[k] - 3 <= end) end = Math.min(ops.length, changes[k] + 4);
      else { hunks.push([start, end]); start = Math.max(0, changes[k] - 3); end = Math.min(ops.length, changes[k] + 4); }
    }
    hunks.push([start, end]);
    return hunks.map(function (h) {
      var lines = ops.slice(h[0], h[1]);
      var aStart = lines[0].a, bStart = lines[0].b;
      var aLen = lines.filter(function (o) { return o.t !== '+'; }).length, bLen = lines.filter(function (o) { return o.t !== '-'; }).length;
      var ctxLine = '';
      for (var q = aStart - 1; q >= 0; q--) if (/^[A-Za-z_$]/.test(d.A[q])) { ctxLine = d.A[q]; break; }
      return { header: '@@ -' + (aLen ? aStart + 1 : aStart) + (aLen === 1 ? '' : ',' + aLen) + ' +' + (bLen ? bStart + 1 : bStart) + (bLen === 1 ? '' : ',' + bLen) + ' @@' + (ctxLine ? ' ' + ctxLine : ''), lines: lines.map(function (o) { return o.t + o.s; }) };
    });
  }
  function countChanges(a, b) {
    var ops = diffLines(a || '', b || '').ops;
    return { add: ops.filter(function (o) { return o.t === '+'; }).length, del: ops.filter(function (o) { return o.t === '-'; }).length };
  }
  function blobId(text) { return P.digest('blob:' + text, 7); }

  function printFileDiff(ctx, path, before, after, color) {
    var c = color ? KS.fmt : null;
    var out = function (seg, plain) { ctx.out(c ? seg : plain); };
    out([c && c.bold('diff --git a/' + path + ' b/' + path)], 'diff --git a/' + path + ' b/' + path);
    if (before === null) out([c && c.bold('new file mode 100644')], 'new file mode 100644');
    if (after === null) out([c && c.bold('deleted file mode 100644')], 'deleted file mode 100644');
    var idx = 'index ' + (before === null ? '0000000' : blobId(before)) + '..' + (after === null ? '0000000' : blobId(after)) + (before !== null && after !== null ? ' 100644' : '');
    out([c && c.bold(idx)], idx);
    out([c && c.bold('--- ' + (before === null ? '/dev/null' : 'a/' + path))], '--- ' + (before === null ? '/dev/null' : 'a/' + path));
    out([c && c.bold('+++ ' + (after === null ? '/dev/null' : 'b/' + path))], '+++ ' + (after === null ? '/dev/null' : 'b/' + path));
    unifiedHunks(before || '', after || '').forEach(function (h) {
      var m = /^(@@ [^@]+ @@)(.*)$/.exec(h.header);
      out([c && c.cyan(m[1]), m[2]], h.header);
      h.lines.forEach(function (l) {
        if (l[0] === '+') out([c && c.green(l)], l);
        else if (l[0] === '-') out([c && c.red(l)], l);
        else out(l, l);
      });
    });
  }

  function statusOf(fs, root, st) {
    var head = headTree(st), index = st.index, work = workTree(fs, root);
    var staged = [], unstaged = [], untracked = [];
    Object.keys(Object.assign({}, head, index)).sort().forEach(function (p) {
      if (head[p] === undefined && index[p] !== undefined) staged.push(['new file', p]);
      else if (head[p] !== undefined && index[p] === undefined) staged.push(['deleted', p]);
      else if (head[p] !== index[p]) staged.push(['modified', p]);
    });
    Object.keys(index).sort().forEach(function (p) {
      if (work[p] === undefined) unstaged.push(['deleted', p]);
      else if (work[p] !== index[p]) unstaged.push(['modified', p]);
    });
    Object.keys(work).sort().forEach(function (p) { if (index[p] === undefined) untracked.push(p); });
    return { staged: staged, unstaged: unstaged, untracked: untracked, work: work };
  }

  function aheadBehind(st) {
    var ahead = 0, h = st.head;
    while (h && h !== st.remoteHead) { ahead++; h = (st.commits[h] || {}).parent; if (ahead > 500) break; }
    return { ahead: h === st.remoteHead ? ahead : 0 };
  }
  function trackingLine(st) {
    if (!st.remote) return null;
    var ab = aheadBehind(st);
    if (ab.ahead) return ['Your branch is ahead of \'origin/' + st.branch + '\' by ' + ab.ahead + ' commit' + (ab.ahead > 1 ? 's' : '') + '.', '  (use "git push" to publish your local commits)'];
    return ['Your branch is up to date with \'origin/' + st.branch + '\'.'];
  }

  function fatal(ctx, msg, code) { ctx.err('fatal: ' + msg); return code === undefined ? 128 : code; }
  function notRepo(ctx) { return fatal(ctx, 'not a git repository (or any of the parent directories): .git'); }

  function relPath(root, cwd, p) {
    var abs = p[0] === '/' ? p : (cwd + '/' + p);
    abs = KS.shell && KS.shell.normalizePath ? KS.shell.normalizePath(abs) : abs;
    if (abs === root) return '';
    return abs.indexOf(root + '/') === 0 ? abs.slice(root.length + 1) : null;
  }

  async function gitClone(ctx, args) {
    var f = P.parseFlags(args, { bool: ['quiet', 'verbose', 'bare', 'mirror', 'single-branch', 'no-checkout', 'recurse-submodules'], value: ['branch', 'depth', 'origin'], short: { q: 'quiet', v: 'verbose', b: 'branch', n: 'no-checkout' } });
    if (f.error) { ctx.err('error: ' + f.error); return 129; }
    var url = f.pos[0];
    if (!url) { ctx.err('fatal: You must specify a repository to clone.'); return 129; }
    var u = normRepo(url);
    var dir = f.pos[1] || u.replace(/\.git$/, '').split('/').pop();
    var abs = ctx.fs.resolve(dir);
    if (ctx.fs.exists(abs) && (ctx.fs.list(abs) || []).length) return fatal(ctx, 'destination path \'' + dir + '\' already exists and is not an empty directory.');
    if (!f.opts.quiet) ctx.err('Cloning into \'' + dir + '\'...');
    await ctx.sleep(400);
    var repo = /^https?:\/\//.test(u) || /^git@/.test(url) ? getRemote(ctx.cluster, u) : null;
    if (!repo) {
      if (!/^https?:\/\//.test(u)) return fatal(ctx, 'repository \'' + url + '\' does not exist');
      if (!/github\.com/.test(u)) { ctx.err('fatal: unable to access \'' + u + '/\': Could not resolve host: ' + u.replace(/^https?:\/\//, '').split('/')[0]); return 128; }
      ctx.err('remote: Repository not found.');
      return fatal(ctx, 'repository \'' + u.replace(/\.git$/, '') + '/\' not found');
    }
    var branch = f.opts.branch || repo.branch;
    var head = repo.refs[branch];
    if (!head) { ctx.err('warning: Could not find remote branch ' + branch + ' to clone.'); return fatal(ctx, 'Remote branch ' + branch + ' not found in upstream origin'); }
    if (!f.opts.quiet) {
      var n = repo.objects + Object.keys(repo.commits).length;
      ctx.err('remote: Enumerating objects: ' + n + ', done.');
      ctx.err('remote: Counting objects: 100% (' + Math.min(n, 41) + '/' + Math.min(n, 41) + '), done.');
      ctx.err('remote: Compressing objects: 100% (' + Math.min(n, 27) + '/' + Math.min(n, 27) + '), done.');
      ctx.err('remote: Total ' + n + ' (delta ' + Math.floor(n / 3) + '), reused ' + Math.max(0, n - 41) + ' (delta ' + Math.floor(n / 4) + '), pack-reused ' + Math.max(0, n - 41) + ' (from 1)');
      await ctx.sleep(500);
      ctx.err('Receiving objects: 100% (' + n + '/' + n + '), ' + (n > 100 ? '7.57 MiB | 9.30 MiB/s' : '1.48 KiB | 1.48 MiB/s') + ', done.');
      ctx.err('Resolving deltas: 100% (' + Math.floor(n / 3) + '/' + Math.floor(n / 3) + '), done.');
    }
    var commits = {};
    var walk = head;
    while (walk) { commits[walk] = U().clone(repo.commits[walk]); walk = repo.commits[walk].parent; }
    var tree = repo.commits[head].tree;
    ctx.fs.mkdir(abs + '/.git', { parents: true });
    Object.keys(tree).forEach(function (p) { ctx.fs.mkdir((abs + '/' + p).replace(/\/[^/]+$/, ''), { parents: true }); ctx.fs.write(abs + '/' + p, tree[p]); });
    saveLocal(ctx.fs, abs, { remote: repo.url, branch: branch, head: head, remoteHead: head, commits: commits, index: U().clone(tree), branches: (function () { var b = {}; b[branch] = head; return b; })() });
    return 0;
  }

  function gitStatus(ctx, root, st, args) {
    var s = statusOf(ctx.fs, root, st);
    if (args.indexOf('--short') >= 0 || args.indexOf('-s') >= 0 || args.indexOf('--porcelain') >= 0) {
      var codes = {};
      s.staged.forEach(function (x) { codes[x[1]] = (x[0] === 'new file' ? 'A' : x[0] === 'deleted' ? 'D' : 'M') + ' '; });
      s.unstaged.forEach(function (x) { codes[x[1]] = (codes[x[1]] || ' ').charAt(0) + (x[0] === 'deleted' ? 'D' : 'M'); });
      Object.keys(codes).sort().forEach(function (p) { ctx.out(codes[p] + ' ' + p); });
      s.untracked.forEach(function (p) { ctx.out('?? ' + p); });
      return 0;
    }
    var color = ctx.isTTY;
    ctx.out('On branch ' + st.branch);
    (trackingLine(st) || []).forEach(function (l) { ctx.out(l); });
    if (!st.head) { ctx.out(''); ctx.out('No commits yet'); }
    var clean = !s.staged.length && !s.unstaged.length && !s.untracked.length;
    if (s.staged.length) {
      ctx.out('');
      ctx.out('Changes to be committed:');
      ctx.out('  (use "git restore --staged <file>..." to unstage)');
      s.staged.forEach(function (x) { var t = '\t' + (x[0] + ':').padEnd(12) + x[1]; ctx.out(color ? [KS.fmt.green(t)] : t); });
    }
    if (s.unstaged.length) {
      ctx.out('');
      ctx.out('Changes not staged for commit:');
      ctx.out('  (use "git add' + (s.unstaged.some(function (x) { return x[0] === 'deleted'; }) ? '/rm' : '') + ' <file>..." to update what will be committed)');
      ctx.out('  (use "git restore <file>..." to discard changes in working directory)');
      s.unstaged.forEach(function (x) { var t = '\t' + (x[0] + ':').padEnd(12) + x[1]; ctx.out(color ? [KS.fmt.red(t)] : t); });
    }
    if (s.untracked.length) {
      ctx.out('');
      ctx.out('Untracked files:');
      ctx.out('  (use "git add <file>..." to include in what will be committed)');
      var dirs = {};
      s.untracked.forEach(function (p) { var top = p.indexOf('/') > 0 && Object.keys(st.index).every(function (q) { return q.indexOf(p.split('/')[0] + '/') !== 0; }) ? p.split('/')[0] + '/' : p; dirs[top] = 1; });
      Object.keys(dirs).sort().forEach(function (p) { ctx.out(color ? [KS.fmt.red('\t' + p)] : '\t' + p); });
    }
    ctx.out('');
    if (clean) ctx.out('nothing to commit, working tree clean');
    else if (!s.staged.length) ctx.out(s.unstaged.length ? 'no changes added to commit (use "git add" and/or "git commit -a")' : 'nothing added to commit but untracked files present (use "git add" to track)');
    return 0;
  }

  function gitAdd(ctx, root, st, args) {
    var all = args.indexOf('-A') >= 0 || args.indexOf('--all') >= 0;
    var paths = args.filter(function (a) { return a[0] !== '-'; });
    if (!paths.length && !all) { ctx.err('Nothing specified, nothing added.'); ctx.err('hint: Maybe you wanted to say \'git add .\'?'); return 0; }
    var work = workTree(ctx.fs, root);
    var specs = all ? [''] : paths.map(function (p) { return relPath(root, ctx.cwd, p); });
    for (var i = 0; i < specs.length; i++) {
      var sp = specs[i];
      if (sp === null) return fatal(ctx, paths[i] + ': \'' + paths[i] + '\' is outside repository at \'' + root + '\'');
      var hit = false;
      Object.keys(work).forEach(function (p) { if (sp === '' || p === sp || p.indexOf(sp + '/') === 0) { st.index[p] = work[p]; hit = true; } });
      Object.keys(st.index).forEach(function (p) { if ((sp === '' || p === sp || p.indexOf(sp + '/') === 0) && work[p] === undefined) { delete st.index[p]; hit = true; } });
      if (!hit && sp !== '' && !ctx.fs.exists(root + '/' + sp)) return fatal(ctx, 'pathspec \'' + paths[i] + '\' did not match any files');
    }
    saveLocal(ctx.fs, root, st);
    return 0;
  }

  function newCommit(ctx, st, tree, message) {
    var who = identity(ctx.fs, st);
    var at = ctx.cluster.now();
    var id = sha(st.head + ':' + JSON.stringify(tree) + ':' + message + ':' + at);
    st.commits[id] = { sha: id, parent: st.head || null, tree: U().clone(tree), message: message, author: who.name, email: who.email, at: at };
    st.head = id;
    st.branches = st.branches || {};
    st.branches[st.branch] = id;
    return st.commits[id];
  }
  function summaryLines(before, after) {
    var files = Object.keys(Object.assign({}, before, after)).filter(function (p) { return before[p] !== after[p]; }).sort();
    var ins = 0, del = 0, extra = [];
    files.forEach(function (p) {
      var cc = countChanges(before[p] || '', after[p] || '');
      ins += cc.add; del += cc.del;
      if (before[p] === undefined) extra.push(' create mode 100644 ' + p);
      if (after[p] === undefined) extra.push(' delete mode 100644 ' + p);
    });
    var parts = [' ' + files.length + ' file' + (files.length === 1 ? '' : 's') + ' changed'];
    if (ins) parts.push(ins + ' insertion' + (ins === 1 ? '' : 's') + '(+)');
    if (del) parts.push(del + ' deletion' + (del === 1 ? '' : 's') + '(-)');
    if (!ins && !del) parts.push('0 insertions(+)', '0 deletions(-)');
    return [parts.join(', ')].concat(extra);
  }

  function gitCommit(ctx, root, st, args) {
    var msg = null, all = false, amend = false, allowEmpty = false;
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '-m' || a === '--message') { msg = (msg ? msg + '\n\n' : '') + (args[++i] || ''); continue; }
      if (/^--message=/.test(a)) { msg = a.slice(10); continue; }
      if (/^-[a-zA-Z]+$/.test(a)) {
        for (var k = 1; k < a.length; k++) {
          if (a[k] === 'a') all = true;
          else if (a[k] === 'm') { msg = (msg ? msg + '\n\n' : '') + (a.slice(k + 1) || args[++i] || ''); break; }
          else if (a[k] === 'q' || a[k] === 'v' || a[k] === 's') continue;
          else { ctx.err('error: unknown switch `' + a[k] + '\''); return 129; }
        }
        continue;
      }
      if (a === '--all') all = true;
      else if (a === '--amend') amend = true;
      else if (a === '--allow-empty') allowEmpty = true;
      else if (a === '--no-edit' || a === '--quiet') continue;
    }
    if (all) {
      var work = workTree(ctx.fs, root);
      Object.keys(st.index).forEach(function (p) { if (work[p] === undefined) delete st.index[p]; else st.index[p] = work[p]; });
    }
    var head = headTree(st);
    var same = JSON.stringify(sortObj(head)) === JSON.stringify(sortObj(st.index));
    if (same && !allowEmpty && !amend) {
      var s = statusOf(ctx.fs, root, st);
      ctx.out('On branch ' + st.branch);
      (trackingLine(st) || []).forEach(function (l) { ctx.out(l); });
      if (s.unstaged.length) {
        ctx.out('');
        ctx.out('Changes not staged for commit:');
        ctx.out('  (use "git add <file>..." to update what will be committed)');
        ctx.out('  (use "git restore <file>..." to discard changes in working directory)');
        s.unstaged.forEach(function (x) { ctx.out('\t' + (x[0] + ':').padEnd(12) + x[1]); });
        ctx.out('');
        ctx.out('no changes added to commit (use "git add" and/or "git commit -a")');
      } else if (s.untracked.length) {
        ctx.out('');
        ctx.out('Untracked files:');
        ctx.out('  (use "git add <file>..." to include in what will be committed)');
        s.untracked.forEach(function (p) { ctx.out('\t' + p); });
        ctx.out('');
        ctx.out('nothing added to commit but untracked files present (use "git add" to track)');
      } else { ctx.out(''); ctx.out('nothing to commit, working tree clean'); }
      return 1;
    }
    if (msg === null) {
      if (amend) msg = st.commits[st.head].message;
      else { ctx.err('Aborting commit due to empty commit message.'); return 1; }
    }
    if (!msg.trim()) { ctx.err('Aborting commit due to empty commit message.'); return 1; }
    var before = amend && st.head ? headTree({ head: st.commits[st.head].parent, commits: st.commits }) : head;
    if (amend && st.head) st.head = st.commits[st.head].parent;
    var cm = newCommit(ctx, st, st.index, msg);
    saveLocal(ctx.fs, root, st);
    ctx.out('[' + st.branch + (cm.parent ? '' : ' (root-commit)') + ' ' + cm.sha.slice(0, 7) + '] ' + msg.split('\n')[0]);
    summaryLines(before, cm.tree).forEach(function (l) { ctx.out(l); });
    return 0;
  }
  function sortObj(o) { var r = {}; Object.keys(o || {}).sort().forEach(function (k) { r[k] = o[k]; }); return r; }

  async function gitPush(ctx, root, st, args) {
    var pos = args.filter(function (a) { return a[0] !== '-'; });
    if (!st.remote) {
      ctx.err('fatal: No configured push destination.');
      ctx.err('Either specify the URL from the command-line or configure a remote repository using');
      ctx.err('');
      ctx.err('    git remote add <name> <url>');
      ctx.err('');
      ctx.err('and then push using the remote name');
      ctx.err('');
      ctx.err('    git push <name>');
      ctx.err('');
      return 128;
    }
    if (pos[0] && pos[0] !== 'origin') return fatal(ctx, '\'' + pos[0] + '\' does not appear to be a git repository\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.');
    var branch = pos[1] ? pos[1].replace(/^.*:/, '') : st.branch;
    var repo = getRemote(ctx.cluster, st.remote);
    await ctx.sleep(500);
    if (!repo) { ctx.err('remote: Repository not found.'); return fatal(ctx, 'repository \'' + st.remote.replace(/\.git$/, '') + '/\' not found'); }
    var remoteHead = repo.refs[branch];
    if (remoteHead === st.head) { ctx.err('Everything up-to-date'); return 0; }
    if (!repo.writable) {
      ctx.err('remote: Permission to ' + repo.owner + '/' + repo.name + '.git denied to student.');
      return fatal(ctx, 'unable to access \'' + st.remote + '/\': The requested URL returned error: 403');
    }
    var h = st.head, newOnes = [];
    while (h && h !== remoteHead) { newOnes.push(h); h = (st.commits[h] || {}).parent; }
    if (remoteHead && h !== remoteHead) {
      ctx.err('To ' + st.remote);
      ctx.err(' ! [rejected]        ' + st.branch + ' -> ' + branch + ' (fetch first)');
      ctx.err('error: failed to push some refs to \'' + st.remote + '\'');
      ctx.err('hint: Updates were rejected because the remote contains work that you do not');
      ctx.err('hint: have locally. This is usually caused by another repository pushing to');
      ctx.err('hint: the same ref. If you want to integrate the remote changes, use');
      ctx.err('hint: \'git pull\' before pushing again.');
      ctx.err('hint: See the \'Note about fast-forwards\' in \'git push --help\' for details.');
      return 1;
    }
    newOnes.forEach(function (id) { repo.commits[id] = U().clone(st.commits[id]); });
    var objs = newOnes.length * 3;
    ctx.err('Enumerating objects: ' + (objs + 2) + ', done.');
    ctx.err('Counting objects: 100% (' + (objs + 2) + '/' + (objs + 2) + '), done.');
    ctx.err('Delta compression using up to 4 threads');
    ctx.err('Compressing objects: 100% (' + objs + '/' + objs + '), done.');
    ctx.err('Writing objects: 100% (' + objs + '/' + objs + '), ' + (280 + objs * 25) + ' bytes | ' + (280 + objs * 25) + '.00 KiB/s, done.');
    ctx.err('Total ' + objs + ' (delta ' + newOnes.length + '), reused 0 (delta 0), pack-reused 0');
    ctx.err('remote: Resolving deltas: 100% (' + newOnes.length + '/' + newOnes.length + '), completed with ' + newOnes.length + ' local object' + (newOnes.length > 1 ? 's' : '') + '.');
    ctx.err('To ' + st.remote);
    ctx.err(remoteHead ? '   ' + remoteHead.slice(0, 7) + '..' + st.head.slice(0, 7) + '  ' + st.branch + ' -> ' + branch : ' * [new branch]      ' + st.branch + ' -> ' + branch);
    repo.refs[branch] = st.head;
    if (branch === st.branch) st.remoteHead = st.head;
    saveLocal(ctx.fs, root, st);
    return 0;
  }

  async function gitPull(ctx, root, st) {
    if (!st.remote) { ctx.err('There is no tracking information for the current branch.'); return 1; }
    var repo = getRemote(ctx.cluster, st.remote);
    await ctx.sleep(400);
    var rh = repo && repo.refs[st.branch];
    if (!rh || rh === st.head) { ctx.out('Already up to date.'); return 0; }
    var h = rh, chain = [];
    while (h && h !== st.head) { chain.push(h); h = (repo.commits[h] || {}).parent; }
    if (h !== st.head) { ctx.err('hint: You have divergent branches and need to specify how to reconcile them.'); return fatal(ctx, 'Need to specify how to reconcile divergent branches.'); }
    var before = headTree(st);
    chain.forEach(function (id) { st.commits[id] = U().clone(repo.commits[id]); });
    var after = repo.commits[rh].tree;
    ctx.err('From ' + st.remote.replace(/\.git$/, ''));
    ctx.err('   ' + st.head.slice(0, 7) + '..' + rh.slice(0, 7) + '  ' + st.branch + '     -> origin/' + st.branch);
    ctx.out('Updating ' + st.head.slice(0, 7) + '..' + rh.slice(0, 7));
    ctx.out('Fast-forward');
    Object.keys(Object.assign({}, before, after)).forEach(function (p) {
      if (before[p] === after[p]) return;
      if (after[p] === undefined) ctx.fs.remove(root + '/' + p);
      else { ctx.fs.mkdir((root + '/' + p).replace(/\/[^/]+$/, ''), { parents: true }); ctx.fs.write(root + '/' + p, after[p]); }
      var cc = countChanges(before[p] || '', after[p] || '');
      ctx.out(' ' + p + ' | ' + (cc.add + cc.del) + ' ' + new Array(cc.add + 1).join('+') + new Array(cc.del + 1).join('-'));
    });
    summaryLines(before, after).forEach(function (l) { ctx.out(l); });
    st.head = st.remoteHead = rh;
    st.index = U().clone(after);
    saveLocal(ctx.fs, root, st);
    return 0;
  }

  function gitLog(ctx, root, st, args) {
    var oneline = args.indexOf('--oneline') >= 0, max = Infinity;
    args.forEach(function (a, i) {
      var m = /^-(\d+)$/.exec(a) || /^--max-count=(\d+)$/.exec(a);
      if (m) max = parseInt(m[1], 10);
      if ((a === '-n' || a === '--max-count') && args[i + 1]) max = parseInt(args[i + 1], 10);
    });
    if (!st.head) return fatal(ctx, 'your current branch \'' + st.branch + '\' does not have any commits yet');
    var h = st.head, n = 0, color = ctx.isTTY;
    while (h && n < max) {
      var cm = st.commits[h];
      if (!cm) break;
      var deco = [];
      if (h === st.head) deco.push('HEAD -> ' + st.branch);
      if (st.remote && h === st.remoteHead) deco.push('origin/' + st.branch, 'origin/HEAD');
      var decoStr = deco.length ? ' (' + deco.join(', ') + ')' : '';
      if (oneline) ctx.out(color ? [KS.fmt.yellow(h.slice(0, 7)), KS.fmt.yellow(decoStr), ' ' + cm.message.split('\n')[0]] : h.slice(0, 7) + decoStr + ' ' + cm.message.split('\n')[0]);
      else {
        if (n) ctx.out('');
        ctx.out(color ? [KS.fmt.yellow('commit ' + h + decoStr)] : 'commit ' + h + decoStr);
        ctx.out('Author: ' + cm.author + ' <' + cm.email + '>');
        ctx.out('Date:   ' + P.ansic(cm.at).replace(/ (\d{4})$/, ' $1 +0000'));
        ctx.out('');
        cm.message.split('\n').forEach(function (l) { ctx.out('    ' + l); });
      }
      h = cm.parent;
      n++;
    }
    return 0;
  }

  function gitDiff(ctx, root, st, args) {
    var staged = args.indexOf('--staged') >= 0 || args.indexOf('--cached') >= 0;
    var stat = args.indexOf('--stat') >= 0;
    var paths = args.filter(function (a) { return a[0] !== '-'; }).map(function (p) { return relPath(root, ctx.cwd, p); });
    var a = staged ? headTree(st) : st.index;
    var b = staged ? st.index : workTree(ctx.fs, root);
    var names = Object.keys(Object.assign({}, a, staged ? b : {})).filter(function (p) { return staged || a[p] !== undefined; }).sort();
    names.forEach(function (p) {
      if (paths.length && !paths.some(function (s) { return s === '' || p === s || p.indexOf(s + '/') === 0; })) return;
      var before = a[p] === undefined ? null : a[p], after = b[p] === undefined ? null : b[p];
      if (before === after) return;
      if (stat) { var cc = countChanges(before || '', after || ''); ctx.out(' ' + p + ' | ' + (cc.add + cc.del) + ' ' + new Array(cc.add + 1).join('+') + new Array(cc.del + 1).join('-')); return; }
      printFileDiff(ctx, p, before, after, ctx.isTTY);
    });
    return 0;
  }

  function gitShow(ctx, root, st, args) {
    var ref = args.filter(function (a) { return a[0] !== '-'; })[0] || 'HEAD';
    var id = ref === 'HEAD' ? st.head : /^HEAD~(\d+)$/.test(ref) ? (function () { var h = st.head; for (var i = 0; i < +ref.slice(5); i++) h = h && st.commits[h].parent; return h; })() : Object.keys(st.commits).filter(function (k) { return k.indexOf(ref) === 0; })[0];
    if (!id || !st.commits[id]) return fatal(ctx, 'ambiguous argument \'' + ref + '\': unknown revision or path not in the working tree.\nUse \'--\' to separate paths from revisions, like this:\n\'git <command> [<revision>...] -- [<file>...]\'');
    var cm = st.commits[id];
    ctx.out('commit ' + id + (id === st.head ? ' (HEAD -> ' + st.branch + ')' : ''));
    ctx.out('Author: ' + cm.author + ' <' + cm.email + '>');
    ctx.out('Date:   ' + P.ansic(cm.at) + ' +0000');
    ctx.out('');
    cm.message.split('\n').forEach(function (l) { ctx.out('    ' + l); });
    ctx.out('');
    var before = cm.parent ? st.commits[cm.parent].tree : {};
    Object.keys(Object.assign({}, before, cm.tree)).sort().forEach(function (p) {
      if (before[p] !== cm.tree[p]) printFileDiff(ctx, p, before[p] === undefined ? null : before[p], cm.tree[p] === undefined ? null : cm.tree[p], ctx.isTTY);
    });
    return 0;
  }

  function gitRevert(ctx, root, st, args) {
    var ref = args.filter(function (a) { return a[0] !== '-'; })[0];
    if (!ref) { ctx.err('usage: git revert [--[no-]edit] [-n] [-m <parent-number>] [-s] [-S[<keyid>]] <commit>...'); return 129; }
    var id = ref === 'HEAD' ? st.head : /^HEAD~1$/.test(ref) ? st.commits[st.head].parent : Object.keys(st.commits).filter(function (k) { return k.indexOf(ref) === 0; })[0];
    if (!id || !st.commits[id]) return fatal(ctx, 'bad revision \'' + ref + '\'');
    var s = statusOf(ctx.fs, root, st);
    if (s.staged.length || s.unstaged.length) { ctx.err('error: your local changes would be overwritten by revert.'); ctx.err('hint: commit your changes or stash them to proceed.'); return fatal(ctx, 'revert failed'); }
    var cm = st.commits[id], parentTree = cm.parent ? st.commits[cm.parent].tree : {};
    var tree = U().clone(headTree(st));
    Object.keys(Object.assign({}, parentTree, cm.tree)).forEach(function (p) {
      if (parentTree[p] === cm.tree[p]) return;
      if (parentTree[p] === undefined) delete tree[p]; else tree[p] = parentTree[p];
    });
    var before = headTree(st);
    var msg = 'Revert "' + cm.message.split('\n')[0] + '"\n\nThis reverts commit ' + id + '.';
    var nc = newCommit(ctx, st, tree, msg);
    st.index = U().clone(tree);
    Object.keys(Object.assign({}, before, tree)).forEach(function (p) {
      if (before[p] === tree[p]) return;
      if (tree[p] === undefined) ctx.fs.remove(root + '/' + p);
      else ctx.fs.write(root + '/' + p, tree[p]);
    });
    saveLocal(ctx.fs, root, st);
    ctx.out('[' + st.branch + ' ' + nc.sha.slice(0, 7) + '] ' + msg.split('\n')[0]);
    summaryLines(before, tree).forEach(function (l) { ctx.out(l); });
    return 0;
  }

  function gitRestore(ctx, root, st, args) {
    var staged = args.indexOf('--staged') >= 0 || args.indexOf('-S') >= 0;
    var paths = args.filter(function (a) { return a[0] !== '-'; });
    if (!paths.length) return fatal(ctx, 'you must specify path(s) to restore');
    var head = headTree(st);
    for (var i = 0; i < paths.length; i++) {
      var rp = relPath(root, ctx.cwd, paths[i]);
      var keys = Object.keys(Object.assign({}, head, st.index)).filter(function (p) { return rp === '' || rp === '.' || p === rp || p.indexOf(rp + '/') === 0; });
      if (!keys.length) { ctx.err('error: pathspec \'' + paths[i] + '\' did not match any file(s) known to git'); return 1; }
      keys.forEach(function (p) {
        if (staged) { if (head[p] === undefined) delete st.index[p]; else st.index[p] = head[p]; }
        else if (st.index[p] !== undefined) ctx.fs.write(root + '/' + p, st.index[p]);
      });
    }
    saveLocal(ctx.fs, root, st);
    return 0;
  }

  async function git(ctx) {
    var args = ctx.args.slice();
    while (args[0] === '-C' && args[1]) { ctx = Object.create(ctx, { cwd: { value: ctx.fs.resolve(args[1]) } }); args = args.slice(2); }
    var sub = args.shift();
    if (!sub || sub === '--help' || sub === 'help') {
      ['usage: git [-v | --version] [-h | --help] [-C <path>] [-c <name>=<value>]', '           [--exec-path[=<path>]] [--html-path] [--man-path] [--info-path]', '           [-p | --paginate | -P | --no-pager] [--no-replace-objects] [--no-lazy-fetch]', '           <command> [<args>]', '',
        'These are common Git commands used in various situations:', '', 'start a working area (see also: git help tutorial)', '   clone     Clone a repository into a new directory', '   init      Create an empty Git repository or reinitialize an existing one', '',
        'work on the current change (see also: git help everyday)', '   add       Add file contents to the index', '   restore   Restore working tree files', '', 'examine the history and state (see also: git help revisions)', '   diff      Show changes between commits, commit and working tree, etc', '   log       Show commit logs', '   show      Show various types of objects', '   status    Show the working tree status', '',
        'grow, mark and tweak your common history', '   branch    List, create, or delete branches', '   commit    Record changes to the repository', '   revert    Revert some existing commits', '', 'collaborate (see also: git help workflows)', '   pull      Fetch from and integrate with another repository or a local branch', '   push      Update remote refs along with associated objects'].forEach(function (l) { ctx.out(l); });
      return sub ? 0 : 1;
    }
    if (sub === '--version' || sub === 'version') { ctx.out('git version 2.43.0'); return 0; }
    if (sub === 'clone') return gitClone(ctx, args);
    if (sub === 'config') return gitConfig(ctx, args);
    if (sub === 'init') {
      var dir = ctx.fs.resolve(args.filter(function (a) { return a[0] !== '-'; })[0] || '.');
      ctx.fs.mkdir(dir + '/.git', { parents: true });
      var existed = ctx.fs.exists(dir + '/' + GIT_DIR_FILE);
      if (!existed) saveLocal(ctx.fs, dir, { remote: null, branch: 'main', head: null, remoteHead: null, commits: {}, index: {}, branches: {} });
      ctx.out((existed ? 'Reinitialized existing' : 'Initialized empty') + ' Git repository in ' + dir + '/.git/');
      return 0;
    }
    var root = findRepoRoot(ctx.fs, ctx.cwd);
    if (!root) return notRepo(ctx);
    var st = loadLocal(ctx.fs, root);
    if (!st) return notRepo(ctx);
    switch (sub) {
      case 'status': return gitStatus(ctx, root, st, args);
      case 'add': return gitAdd(ctx, root, st, args);
      case 'commit': return gitCommit(ctx, root, st, args);
      case 'push': return gitPush(ctx, root, st, args);
      case 'pull': return gitPull(ctx, root, st);
      case 'fetch': await ctx.sleep(300); return 0;
      case 'log': return gitLog(ctx, root, st, args);
      case 'diff': return gitDiff(ctx, root, st, args);
      case 'show': return gitShow(ctx, root, st, args);
      case 'revert': return gitRevert(ctx, root, st, args);
      case 'restore': return gitRestore(ctx, root, st, args);
      case 'checkout': {
        if (args[0] === '--') return gitRestore(ctx, root, st, args.slice(1));
        if (args[0] === '-b' && args[1]) { st.branch = args[1]; st.branches = st.branches || {}; st.branches[args[1]] = st.head; st.remoteHead = null; saveLocal(ctx.fs, root, st); ctx.err('Switched to a new branch \'' + args[1] + '\''); return 0; }
        if (args[0] && (st.branches || {})[args[0]] !== undefined) { if (args[0] === st.branch) { ctx.err('Already on \'' + args[0] + '\''); return 0; } st.branch = args[0]; saveLocal(ctx.fs, root, st); ctx.err('Switched to branch \'' + args[0] + '\''); return 0; }
        if (args[0] && ctx.fs.exists(ctx.fs.resolve(args[0]))) return gitRestore(ctx, root, st, args);
        ctx.err('error: pathspec \'' + (args[0] || '') + '\' did not match any file(s) known to git');
        return 1;
      }
      case 'switch': {
        var create = args[0] === '-c' || args[0] === '--create';
        var name = create ? args[1] : args[0];
        if (!name) return fatal(ctx, 'missing branch or commit argument');
        if (create) { st.branches = st.branches || {}; st.branches[name] = st.head; st.branch = name; st.remoteHead = null; saveLocal(ctx.fs, root, st); ctx.err('Switched to a new branch \'' + name + '\''); return 0; }
        if ((st.branches || {})[name] === undefined) return fatal(ctx, 'invalid reference: ' + name);
        st.branch = name; saveLocal(ctx.fs, root, st); ctx.err('Switched to branch \'' + name + '\''); return 0;
      }
      case 'branch': {
        var bs = Object.keys(st.branches || {}).concat(st.branches && st.branches[st.branch] !== undefined ? [] : [st.branch]).filter(function (v, i, a) { return a.indexOf(v) === i; }).sort();
        if (args.indexOf('-a') >= 0 && st.remote) bs = bs.concat(['remotes/origin/HEAD -> origin/' + st.branch, 'remotes/origin/' + st.branch]);
        bs.forEach(function (b) { ctx.out((b === st.branch ? '* ' : '  ') + b); });
        return 0;
      }
      case 'remote': {
        if (args[0] === 'add' && args[1] && args[2]) { if (st.remote) return fatal(ctx, 'remote ' + args[1] + ' already exists.', 3); st.remote = normRepo(args[2]); saveLocal(ctx.fs, root, st); return 0; }
        if (args[0] === 'set-url' && args[2]) { st.remote = normRepo(args[2]); saveLocal(ctx.fs, root, st); return 0; }
        if (!st.remote) return 0;
        if (args.indexOf('-v') >= 0 || args.indexOf('--verbose') >= 0) { ctx.out('origin\t' + st.remote + ' (fetch)'); ctx.out('origin\t' + st.remote + ' (push)'); }
        else if (args[0] === 'get-url') ctx.out(st.remote);
        else ctx.out('origin');
        return 0;
      }
      case 'rev-parse': {
        if (args.indexOf('--show-toplevel') >= 0) { ctx.out(root); return 0; }
        if (args.indexOf('--abbrev-ref') >= 0) { ctx.out(st.branch); return 0; }
        if (!st.head) { ctx.out('HEAD'); return fatal(ctx, 'ambiguous argument \'HEAD\': unknown revision or path not in the working tree.'); }
        ctx.out(args.indexOf('--short') >= 0 ? st.head.slice(0, 7) : st.head);
        return 0;
      }
      case 'stash': ctx.out('No local changes to save'); return 0;
    }
    var known = ['add', 'branch', 'checkout', 'clone', 'commit', 'config', 'diff', 'fetch', 'init', 'log', 'pull', 'push', 'remote', 'restore', 'revert', 'show', 'status', 'switch'];
    var sug = P.suggest(sub, known);
    ctx.err('git: \'' + sub + '\' is not a git command. See \'git --help\'.');
    if (sug.length) { ctx.err(''); ctx.err('The most similar command is'); ctx.err('\t' + sug[0]); }
    return 1;
  }

  function gitConfig(ctx, args) {
    var global = args.indexOf('--global') >= 0;
    var list = args.indexOf('--list') >= 0 || args.indexOf('-l') >= 0;
    var rest = args.filter(function (a) { return a[0] !== '-'; });
    var cfg = parseGitConfig(ctx.fs.read(HOME + '/.gitconfig') || '');
    var root = findRepoRoot(ctx.fs, ctx.cwd);
    var st = root ? loadLocal(ctx.fs, root) : null;
    if (list) {
      Object.keys(cfg).forEach(function (k) { ctx.out(k + '=' + cfg[k]); });
      if (st && !global) { ctx.out('core.repositoryformatversion=0'); if (st.remote) ctx.out('remote.origin.url=' + st.remote); Object.keys(st.config || {}).forEach(function (k) { ctx.out(k + '=' + st.config[k]); }); }
      return 0;
    }
    if (!rest.length) { ctx.err('usage: git config [<options>]'); return 129; }
    var key = rest[0].toLowerCase();
    if (rest.length === 1) {
      var v = st && st.config && st.config[key] !== undefined && !global ? st.config[key] : cfg[key];
      if (key === 'remote.origin.url' && st) v = st.remote;
      if (v === undefined) return 1;
      ctx.out(v);
      return 0;
    }
    var val = rest.slice(1).join(' ');
    if (global || !st) { cfg[key] = val; writeGitConfig(ctx.fs, cfg); return 0; }
    st.config = st.config || {};
    st.config[key] = val;
    saveLocal(ctx.fs, root, st);
    return 0;
  }

  KS.commands.register('git', git, { summary: 'the stupid content tracker', hostOnly: true, complete: function (ctx, words) { return words.length <= 2 ? ['add', 'branch', 'checkout', 'clone', 'commit', 'config', 'diff', 'log', 'pull', 'push', 'remote', 'restore', 'revert', 'show', 'status'] : []; } });

  /* =====================================================================
   * Argo CD install manifests
   * ===================================================================== */

  /* Images of manifests/install.yaml per release (dex and redis read from the release's install.yaml). */
  var ARGO_IMAGES = {
    'v3.6.4': { argocd: 'quay.io/argoproj/argocd:v3.6.4', dex: 'ghcr.io/dexidp/dex:v2.46.0', redis: 'public.ecr.aws/docker/library/redis:8.10.1-alpine' },
    'v3.5.9': { argocd: 'quay.io/argoproj/argocd:v3.5.9', dex: 'ghcr.io/dexidp/dex:v2.45.1', redis: 'public.ecr.aws/docker/library/redis:8.2.3-alpine' },
    'v3.4.5': { argocd: 'quay.io/argoproj/argocd:v3.4.5', dex: 'ghcr.io/dexidp/dex:v2.44.0', redis: 'public.ecr.aws/docker/library/redis:8.2.2-alpine' },
    'v3.1.9': { argocd: 'quay.io/argoproj/argocd:v3.1.9', dex: 'ghcr.io/dexidp/dex:v2.43.1', redis: 'public.ecr.aws/docker/library/redis:7.2.7-alpine' },
    'v2.11.5': { argocd: 'quay.io/argoproj/argocd:v2.11.5', dex: 'ghcr.io/dexidp/dex:v2.38.0', redis: 'public.ecr.aws/docker/library/redis:7.0.15-alpine' },
  };

  function argoVer(v) { var m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(String(v)); return m ? { major: +m[1], minor: +m[2], patch: +m[3] } : null; }
  /* A release without its own row uses the images of the nearest older row and its own argocd tag. */
  function argoImages(v) {
    if (ARGO_IMAGES[v]) return ARGO_IMAGES[v];
    var p = argoVer(v) || argoVer(ARGO), best = ARGO_IMAGES[ARGO], bestKey = null;
    Object.keys(ARGO_IMAGES).forEach(function (k) {
      var q = argoVer(k);
      if (q.major < p.major || (q.major === p.major && q.minor <= p.minor)) { if (!bestKey || q.major > argoVer(bestKey).major || (q.major === argoVer(bestKey).major && q.minor > argoVer(bestKey).minor)) { bestKey = k; } }
    });
    if (bestKey) best = ARGO_IMAGES[bestKey];
    return Object.assign({}, best, { argocd: 'quay.io/argoproj/argocd:v' + p.major + '.' + p.minor + '.' + p.patch });
  }

  function argoCrds() {
    var open = { type: 'object', 'x-kubernetes-preserve-unknown-fields': true };
    function crd(kind, plural, short, cols, required) {
      var ver = { name: 'v1alpha1', schema: { openAPIV3Schema: { description: kind + ' is a definition of ' + kind + ' resource.', type: 'object', properties: { apiVersion: { type: 'string' }, kind: { type: 'string' }, metadata: { type: 'object' }, spec: open, status: open, operation: open }, required: required } }, served: true, storage: true };
      if (cols) ver.additionalPrinterColumns = cols;
      if (kind !== 'Application') ver.subresources = kind === 'ApplicationSet' ? { status: {} } : {};
      if (kind !== 'Application') delete ver.schema.openAPIV3Schema.properties.operation;
      return { apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition', metadata: { labels: { 'app.kubernetes.io/name': plural + '.' + GROUP, 'app.kubernetes.io/part-of': 'argocd' }, name: plural + '.' + GROUP },
        spec: { group: GROUP, names: { kind: kind, listKind: kind + 'List', plural: plural, shortNames: short, singular: kind.toLowerCase() }, scope: 'Namespaced', versions: [ver] } };
    }
    return [
      crd('Application', 'applications', ['app', 'apps'], [{ jsonPath: '.status.sync.status', name: 'Sync Status', type: 'string' }, { jsonPath: '.status.health.status', name: 'Health Status', type: 'string' }, { jsonPath: '.status.sync.revision', name: 'Revision', priority: 10, type: 'string' }, { jsonPath: '.spec.project', name: 'Project', priority: 10, type: 'string' }], ['metadata', 'spec']),
      crd('ApplicationSet', 'applicationsets', ['appset', 'appsets'], null, ['metadata', 'spec']),
      crd('AppProject', 'appprojects', ['appproj', 'appprojs'], null, ['metadata', 'spec']),
    ];
  }

  /* Objects of manifests/install.yaml (opts.prefix names components; opts.ns used by bindings). */
  function argoObjects(opts) {
    opts = opts || {};
    var ns = opts.ns || 'argocd';
    var img = argoImages(opts.version || ARGO);
    var pre = opts.prefix || 'argocd';
    var extraL = opts.labels || {};
    function N(c) { return pre + '-' + c; }
    function L(name, comp) { return Object.assign({ 'app.kubernetes.io/name': name, 'app.kubernetes.io/part-of': 'argocd', 'app.kubernetes.io/component': comp }, extraL); }
    function meta(name, comp, extra) { return Object.assign({ name: name, labels: L(name, comp) }, extra || {}); }
    var objs = argoCrds();
    var comps = [['application-controller', 'application-controller'], ['applicationset-controller', 'applicationset-controller'], ['dex-server', 'dex-server'], ['notifications-controller', 'notifications-controller'], ['redis', 'redis'], ['repo-server', 'repo-server'], ['server', 'server']];
    comps.forEach(function (c) { objs.push({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta(N(c[0]), c[1]) }); });
    var nsRoles = { 'application-controller': [{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }], 'applicationset-controller': [{ apiGroups: [GROUP], resources: ['applications', 'applicationsets', 'applicationsets/finalizers'], verbs: ['create', 'delete', 'get', 'list', 'patch', 'update', 'watch'] }],
      'dex-server': [{ apiGroups: [''], resources: ['secrets', 'configmaps'], verbs: ['get', 'list', 'watch'] }], 'notifications-controller': [{ apiGroups: [GROUP], resources: ['applications', 'appprojects'], verbs: ['get', 'list', 'watch', 'update', 'patch'] }],
      redis: [{ apiGroups: [''], resources: ['secrets'], verbs: ['get'] }], server: [{ apiGroups: [''], resources: ['secrets', 'configmaps'], verbs: ['create', 'get', 'list', 'watch', 'update', 'patch', 'delete'] }, { apiGroups: [GROUP], resources: ['applications', 'appprojects', 'applicationsets'], verbs: ['create', 'get', 'list', 'watch', 'update', 'delete', 'patch'] }] };
    Object.keys(nsRoles).forEach(function (c) {
      objs.push({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: meta(N(c), c), rules: nsRoles[c] });
      objs.push({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: meta(N(c), c), roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: N(c) }, subjects: [{ kind: 'ServiceAccount', name: N(c) }] });
    });
    ['application-controller', 'applicationset-controller', 'server'].forEach(function (c) {
      objs.push({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: meta(N(c), c), rules: c === 'application-controller' ? [{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }, { nonResourceURLs: ['*'], verbs: ['*'] }] : [{ apiGroups: ['*'], resources: ['*'], verbs: ['delete', 'get', 'patch', 'list', 'watch'] }] });
      objs.push({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: meta(N(c), c), roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: N(c) }, subjects: [{ kind: 'ServiceAccount', name: N(c), namespace: ns }] });
    });
    [['cm', { 'admin.enabled': 'true', 'application.instanceLabelKey': 'argocd.argoproj.io/instance', 'application.resourceTrackingMethod': 'annotation', 'exec.enabled': 'false', 'server.rbac.log.enforce.enable': 'false', 'statusbadge.enabled': 'false', 'timeout.reconciliation': '180s', 'url': 'https://argocd.example.com' }],
      ['cmd-params-cm', {}], ['gpg-keys-cm', {}], ['notifications-cm', {}], ['rbac-cm', {}], ['ssh-known-hosts-cm', { ssh_known_hosts: 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n' }], ['tls-certs-cm', {}]].forEach(function (cm) {
      objs.push({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: N(cm[0]), labels: Object.assign({ 'app.kubernetes.io/name': N(cm[0]), 'app.kubernetes.io/part-of': 'argocd' }, extraL) }, data: Object.keys(cm[1]).length ? cm[1] : undefined });
    });
    objs.push({ apiVersion: 'v1', kind: 'Secret', metadata: { name: N('notifications-secret'), labels: L(N('notifications-controller'), 'notifications-controller') }, type: 'Opaque' });
    objs.push({ apiVersion: 'v1', kind: 'Secret', metadata: { name: N('secret'), labels: Object.assign({ 'app.kubernetes.io/name': N('secret'), 'app.kubernetes.io/part-of': 'argocd' }, extraL) }, type: 'Opaque' });
    var svcs = [['applicationset-controller', [['webhook', 7000, 'webhook'], ['metrics', 8080, 'metrics']]], ['dex-server', [['http', 5556, 5556], ['grpc', 5557, 5557], ['metrics', 5558, 5558]]], ['metrics', [['metrics', 8082, 8082]], 'application-controller'],
      ['notifications-controller-metrics', [['metrics', 9001, 9001]], 'notifications-controller'], ['redis', [['tcp-redis', 6379, 6379]]], ['repo-server', [['server', 8081, 8081], ['metrics', 8084, 8084]]], ['server', [['http', 80, 8080], ['https', 443, 8080]]], ['server-metrics', [['metrics', 8083, 8083]], 'server']];
    var verP = argoVer(opts.version || ARGO) || argoVer(ARGO);
    if (verP.major > 3 || (verP.major === 3 && verP.minor >= 6)) {
      // v3.6.0 added the headless Service the application-controller StatefulSet uses as serviceName
      objs.push({ apiVersion: 'v1', kind: 'Service', metadata: meta(N('application-controller'), 'application-controller'), spec: { clusterIP: 'None', selector: { 'app.kubernetes.io/name': N('application-controller') } } });
    }
    svcs.forEach(function (s) {
      var target = s[2] || s[0];
      objs.push({ apiVersion: 'v1', kind: 'Service', metadata: meta(N(s[0]), target), spec: { ports: s[1].map(function (p) { return { name: p[0], port: p[1], protocol: 'TCP', targetPort: p[2] }; }), selector: { 'app.kubernetes.io/name': N(target) } } });
    });
    function dep(name, comp, containers, extra) {
      return Object.assign({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: meta(N(name), comp), spec: { selector: { matchLabels: { 'app.kubernetes.io/name': N(name) } }, template: { metadata: { labels: { 'app.kubernetes.io/name': N(name) } }, spec: Object.assign({ serviceAccountName: N(name), containers: containers, nodeSelector: { 'kubernetes.io/os': 'linux' } }, extra || {}) } } });
    }
    var sec = { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true, runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } };
    var probe = function (path, port, delay) { return { httpGet: { path: path, port: port }, initialDelaySeconds: delay || 3, periodSeconds: 30, timeoutSeconds: 5 }; };
    objs.push(dep('applicationset-controller', 'applicationset-controller', [{ name: 'argocd-applicationset-controller', image: img.argocd, imagePullPolicy: 'Always', args: ['/usr/local/bin/argocd-applicationset-controller'], ports: [{ containerPort: 7000, name: 'webhook' }, { containerPort: 8080, name: 'metrics' }], securityContext: sec }]));
    objs.push(dep('dex-server', 'dex-server', [{ name: 'dex', image: img.dex, imagePullPolicy: 'Always', command: ['/shared/argocd-dex', 'rundex'], ports: [{ containerPort: 5556 }, { containerPort: 5557 }, { containerPort: 5558 }], readinessProbe: probe('/healthz/ready', 5558, 5), securityContext: sec, volumeMounts: [{ mountPath: '/shared', name: 'static-files' }] }],
      { initContainers: [{ name: 'copyutil', image: img.argocd, imagePullPolicy: 'Always', command: ['/bin/cp', '-n', '/usr/local/bin/argocd', '/shared/argocd-dex'], securityContext: sec, volumeMounts: [{ mountPath: '/shared', name: 'static-files' }] }], volumes: [{ emptyDir: {}, name: 'static-files' }] }));
    objs.push(dep('notifications-controller', 'notifications-controller', [{ name: 'argocd-notifications-controller', image: img.argocd, imagePullPolicy: 'Always', args: ['/usr/local/bin/argocd-notifications'], ports: [{ containerPort: 9001, name: 'metrics' }], securityContext: sec, workingDir: '/app' }], { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } } }));
    objs.push(dep('redis', 'redis', [{ name: 'redis', image: img.redis, imagePullPolicy: 'Always', args: ['--save', '', '--appendonly', 'no', '--requirepass', '$(REDIS_PASSWORD)'], env: [{ name: 'REDIS_PASSWORD', valueFrom: { secretKeyRef: { key: 'auth', name: N('redis') } } }], ports: [{ containerPort: 6379 }], securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true } }],
      { initContainers: [{ name: 'secret-init', image: img.argocd, imagePullPolicy: 'IfNotPresent', command: ['argocd', 'admin', 'redis-initial-password'], securityContext: sec }], securityContext: { runAsNonRoot: true, runAsUser: 999, seccompProfile: { type: 'RuntimeDefault' } } }));
    objs.push(dep('repo-server', 'repo-server', [{ name: 'argocd-repo-server', image: img.argocd, imagePullPolicy: 'Always', args: ['/usr/local/bin/argocd-repo-server'], ports: [{ containerPort: 8081 }, { containerPort: 8084 }], readinessProbe: probe('/healthz', 8084, 5), livenessProbe: probe('/healthz?full=true', 8084, 30), securityContext: sec, volumeMounts: [{ mountPath: '/tmp', name: 'tmp' }, { mountPath: '/var/run/argocd', name: 'var-files' }] }],
      { initContainers: [{ name: 'copyutil', image: img.argocd, imagePullPolicy: 'Always', command: ['/bin/cp', '-n', '/usr/local/bin/argocd', '/var/run/argocd/argocd-cmp-server'], securityContext: sec, volumeMounts: [{ mountPath: '/var/run/argocd', name: 'var-files' }] }], automountServiceAccountToken: false, volumes: [{ emptyDir: {}, name: 'tmp' }, { emptyDir: {}, name: 'var-files' }] }));
    objs.push(dep('server', 'server', [{ name: 'argocd-server', image: img.argocd, imagePullPolicy: 'Always', args: ['/usr/local/bin/argocd-server'], ports: [{ containerPort: 8080 }, { containerPort: 8083 }], readinessProbe: probe('/healthz', 8080, 3), livenessProbe: probe('/healthz?full=true', 8080, 3), securityContext: sec, volumeMounts: [{ mountPath: '/tmp', name: 'tmp' }] }], { volumes: [{ emptyDir: {}, name: 'tmp' }] }));
    objs.push({ apiVersion: 'apps/v1', kind: 'StatefulSet', metadata: meta(N('application-controller'), 'application-controller'),
      spec: { replicas: 1, serviceName: N('application-controller'), selector: { matchLabels: { 'app.kubernetes.io/name': N('application-controller') } },
        template: { metadata: { labels: { 'app.kubernetes.io/name': N('application-controller') } }, spec: { serviceAccountName: N('application-controller'), nodeSelector: { 'kubernetes.io/os': 'linux' },
          containers: [{ name: 'argocd-application-controller', image: img.argocd, imagePullPolicy: 'Always', args: ['/usr/local/bin/argocd-application-controller'], env: [{ name: 'ARGOCD_CONTROLLER_REPLICAS', value: '1' }], ports: [{ containerPort: 8082 }], readinessProbe: probe('/healthz', 8082, 5), securityContext: sec, workingDir: '/home/argocd' }] } } } });
    ['application-controller', 'applicationset-controller', 'dex-server', 'notifications-controller', 'redis', 'repo-server', 'server'].forEach(function (c) {
      objs.push({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: N(c) + '-network-policy', labels: extraL }, spec: { ingress: c === 'server' || c === 'applicationset-controller' ? [{}] : [{ from: [{ podSelector: { matchLabels: { 'app.kubernetes.io/name': N(c === 'redis' ? 'server' : 'application-controller') } } }] }], podSelector: { matchLabels: { 'app.kubernetes.io/name': N(c) } }, policyTypes: ['Ingress'] } });
    });
    return JSON.parse(JSON.stringify(objs));
  }

  function installYaml(version) {
    return argoObjects({ version: version }).map(function (o) { return '---\n' + KS.yaml.stringify(o).replace(/\n$/, ''); }).join('\n').replace(/^---\n/, '# This is an auto-generated file. DO NOT EDIT\n') + '\n';
  }
  function coreYaml(version) {
    return argoObjects({ version: version }).filter(function (o) { return !/server|dex/.test(o.metadata.name) || /repo-server/.test(o.metadata.name); }).map(function (o) { return '---\n' + KS.yaml.stringify(o).replace(/\n$/, ''); }).join('\n').replace(/^---\n/, '# This is an auto-generated file. DO NOT EDIT\n') + '\n';
  }
  /* Any released vX.Y.Z (v2.x and v3.x up to the simulated release) resolves, like raw.githubusercontent.com does. */
  function argoKnown(v) {
    var p = argoVer(v), cur = argoVer(ARGO);
    if (!p || p.major < 2 || p.major > cur.major || p.patch > 25) return false;
    return p.major < cur.major || p.minor < cur.minor || (p.minor === cur.minor && p.patch <= Math.max(cur.patch, 9));
  }
  (function () {
    var re = /^https:\/\/raw\.githubusercontent\.com\/argoproj\/argo-cd\/(v\d+\.\d+\.\d+)\/manifests\/(install|core-install|ha\/install)\.yaml$/;
    var r = KS.remote;
    if (r.__patterns === undefined) {
      var fetch0 = r.fetch, has0 = r.has;
      r.__patterns = [];
      r.fetch = function (url) { for (var i = 0; i < r.__patterns.length; i++) { var m = r.__patterns[i].re.exec(url); if (m) { var out = r.__patterns[i].fn(url, m); if (out != null) return out; } } return fetch0.call(r, url); };
      r.has = function (url) { for (var i = 0; i < r.__patterns.length; i++) { var m = r.__patterns[i].re.exec(url); if (m && r.__patterns[i].fn(url, m, true)) return true; } return has0.call(r, url); };
    }
    r.__patterns.push({ re: re, fn: function (url, m, probe) {
      if (m[2] === 'ha/install' || !argoKnown(m[1])) return null;
      return probe ? true : (m[2] === 'install' ? installYaml(m[1]) : coreYaml(m[1]));
    } });
  })();
  KS.remote.register('https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml', function () { return installYaml(ARGO); });

  /* =====================================================================
   * Images
   * ===================================================================== */

  function argocdVersion(rt) { return 'v' + String((rt.imageInfo && rt.imageInfo.version) || ARGO).replace(/^v/, ''); }
  function argocdLog(rt2, msg, extra) { return 'time="' + U().isoTime(rt2.now()) + '" level=info msg="' + msg + '"' + (extra ? ' ' + extra : ''); }

  KS.images.register('quay.io/argoproj/argocd', {
    tags: [ARGO, 'v3.5.9', 'v3.4.5', 'v3.1.9', 'v2.11.5', 'latest', 'stable'], tagInfo: function (t) { return t === 'latest' || t === 'stable' ? { version: ARGO, variant: '' } : (argoKnown(t) ? { version: t, variant: '' } : null); },
    sizeBytes: 196000000, user: { uid: 999, gid: 999, name: 'argocd' }, shells: ['sh', 'bash'], shellFlavor: 'bash', tools: ['argocd', 'git', 'helm', 'kustomize', 'ssh', 'gpg'], entrypoint: [], cmd: ['argocd'], behavior: 'server', memoryMi: 60,
    program: function (argv, rt) {
      var joined = argv.join(' ');
      var v = argocdVersion(rt);
      if (/\/bin\/cp\b/.test(joined)) return KS.images.exitProgram(0, [], 200);
      if (/argocd admin redis-initial-password/.test(joined)) return KS.images.exitProgram(0, [argocdLog(rt, 'Checking for initial Redis password in secret argocd/argocd-redis at key auth.'), argocdLog(rt, 'Password secret is configured properly.')], 400);
      var comp = /argocd-application-controller/.test(joined) ? 'controller' : /argocd-repo-server/.test(joined) ? 'repo' : /argocd-applicationset-controller/.test(joined) ? 'appset' : /argocd-notifications/.test(joined) ? 'notifications' : /argocd-server/.test(joined) ? 'server' : null;
      if (!comp) return null;
      var ports = { controller: [8082], repo: [8081, 8084], appset: [7000, 8080], notifications: [9001], server: [8080, 8083] }[comp];
      var logs = {
        controller: ['Processing all cluster shards', 'appResyncPeriod=3m0s appHardResyncPeriod=0s appResyncJitter=0s', 'Starting configmap/secret informers', 'Configmap/secret informer synced', 'Starting Application Controller', 'Ignore status for all objects'],
        repo: ['ArgoCD Repository Server is starting', 'Generating self-signed gRPC TLS certificate for this session', 'argocd-repo-server is listening on [::]:8081'],
        appset: ['ApplicationSet controller ' + v + ' using namespace \'argocd\' ', 'Starting EventSource', 'Starting Controller'],
        notifications: ['serving metrics on port 9001', 'loading configuration 9001', 'Starting notifications controller'],
        server: ['ArgoCD API Server is starting', 'Starting configmap/secret informers', 'Configmap/secret informer synced', 'Initializing GnuPG keyring at /app/config/gpg/source', 'argocd ' + v + '+' + ARGO_COMMIT.slice(0, 7) + ' serving on port 8080 (url: , tls: true, namespace: argocd, sso: false)', 'Enabled application namespace patterns: argocd', '0xc000f2e000 subscribed to settings updates'],
      }[comp];
      return KS.images.makeServer({
        ports: ports, readyAfterMs: comp === 'server' ? 1500 : 800, memoryMi: comp === 'controller' ? 120 : 60, cpuMilli: comp === 'controller' ? 8 : 2,
        startLogs: function (rt2) { return logs.map(function (m) { return argocdLog(rt2, m, comp === 'server' && /serving on/.test(m) ? 'commit=' + ARGO_COMMIT + ' version=' + v : ''); }); },
        http: function (req, rt2) {
          if (comp === 'server' && req.port === 8080) return serverHttp(req, rt2);
          var path = P.parseUrl(req.path).path;
          if (/^\/healthz/.test(path)) return P.text(200, 'ok');
          if (path === '/metrics') return P.text(200, '# HELP argocd_info ArgoCD version information\n# TYPE argocd_info gauge\nargocd_info{version="' + v + '"} 1\n');
          return P.text(404, '404 page not found\n');
        },
        processes: function () { return [{ pid: 1, user: 'argocd', command: argv.join(' ') }]; },
      });
    },
  });
  P.serverImage('ghcr.io/dexidp/dex', { tags: ['v2.46.0', 'v2.45.1', 'v2.44.0', 'v2.43.1', 'v2.38.0'], sizeBytes: 31500000, user: { uid: 1001, gid: 1001, name: 'dex' }, entrypoint: ['/usr/local/bin/docker-entrypoint'], cmd: ['dex', 'serve', '/etc/dex/config.docker.yaml'], memoryMi: 20 },
    function () { return { ports: [5556, 5557, 5558], readyAfterMs: 300, memoryMi: 20, cpuMilli: 1, startLogs: function (rt2) { return ['time="' + U().isoTime(rt2.now()) + '" level=info msg="Starting configmap/secret informers"', 'time="' + U().isoTime(rt2.now()) + '" level=info msg="dex config unmodified"', 'time="' + U().isoTime(rt2.now()) + '" level=info msg="dex is not configured"']; }, http: function (req) { return /healthz/.test(req.path) ? P.text(200, 'ok') : P.text(404, '404 page not found\n'); } }; });
  P.serverImage('public.ecr.aws/docker/library/redis', { tags: ['8.10.1-alpine', '8.2.3-alpine', '8.2.2-alpine', '7.2.7-alpine', '7.0.15-alpine'], sizeBytes: 17200000, user: { uid: 999, gid: 1000, name: 'redis' }, shells: ['sh'], shellFlavor: 'ash', tools: ['redis-cli'], entrypoint: ['docker-entrypoint.sh'], cmd: ['redis-server'], memoryMi: 8 },
    function (argv, rt) {
      var v = String((rt.imageInfo && rt.imageInfo.version) || '8.2.2').replace(/-alpine$/, '');
      return { ports: [6379], readyAfterMs: 100, memoryMi: 8, cpuMilli: 1, http: function () { return { reset: true }; },
        startLogs: function (rt2) { var d = new Date(rt2.now()); var ts = String(d.getUTCDate()).padStart(2, '0') + ' ' + P.MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear() + ' ' + U().isoTime(rt2.now()).slice(11, 19) + '.123'; return ['1:C ' + ts + ' * oO0OoO0OoO0Oo Redis is starting oO0OoO0OoO0Oo', '1:C ' + ts + ' * Redis version=' + v + ', bits=64, commit=00000000, modified=0, pid=1, just started', '1:M ' + ts + ' * Running mode=standalone, port=6379.', '1:M ' + ts + ' * Server initialized', '1:M ' + ts + ' * Ready to accept connections tcp']; } };
    });
  P.serverImage('gcr.io/heptio-images/ks-guestbook-demo', { tags: ['0.1', '0.2', '0.3'], sizeBytes: 81300000, user: { uid: 0, gid: 0, name: 'root' }, shells: ['sh', 'bash'], shellFlavor: 'dash', tools: ['curl'], entrypoint: ['python'], cmd: ['guestbook.py'], memoryMi: 18 },
    function (argv, rt) {
      var v = String((rt.imageInfo && rt.imageInfo.version) || '0.2');
      return { ports: [80], readyAfterMs: 300, memoryMi: 18, cpuMilli: 1,
        startLogs: function () { return [' * Serving Flask app "guestbook" (lazy loading)', ' * Environment: production', '   WARNING: This is a development server. Do not use it in a production deployment.', '   Use a production WSGI server instead.', ' * Debug mode: off', ' * Running on http://0.0.0.0:80/ (Press CTRL+C to quit)']; },
        http: function (req) {
          var path = P.parseUrl(req.path).path;
          if (path === '/healthz' || path === '/env') return P.text(200, 'ok');
          return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: '<!doctype html>\n<html>\n  <head>\n    <meta charset="utf-8">\n    <title>Guestbook</title>\n  </head>\n  <body>\n    <div id="header">\n      <h1>Guestbook</h1>\n    </div>\n    <div id="guestbook-entries">\n      <p>Waiting for database connection...</p>\n    </div>\n    <p class="version">ks-guestbook-demo ' + v + '</p>\n  </body>\n</html>\n' };
        },
        accessLog: function (req, res, rt2) { return (req.clientIP || '10.244.0.1') + ' - - [' + KS.images.util.clfTime(rt2.now()) + '] "' + req.method + ' ' + req.path + ' HTTP/1.1" ' + res.status + ' -'; },
      };
    });

  /* =====================================================================
   * Application controller
   * ===================================================================== */

  function argoPods(c) {
    var out = { controller: null, server: null, ns: null };
    P.podRunning(c, null).forEach(function (p) {
      var ct = (p.spec.containers || [])[0] || {};
      if (!/argoproj\/argocd:/.test(ct.image)) return;
      var args = (ct.args || []).concat(ct.command || []).join(' ');
      if (/argocd-application-controller/.test(args) && !out.controller) { out.controller = p; out.ns = p.metadata.namespace; }
      if (/argocd-server/.test(args) && !out.server) out.server = p;
    });
    if (!out.ns && out.server) out.ns = out.server.metadata.namespace;
    return out;
  }
  function astate(c) { var st = P.state(c); st.argo = st.argo || { apps: {}, cache: {}, sessions: {}, lastRun: 0 }; return st.argo; }

  function groupOf(apiVersion) { return String(apiVersion || '').indexOf('/') > 0 ? apiVersion.split('/')[0] : ''; }
  function versionOf(apiVersion) { return String(apiVersion || '').split('/').pop(); }
  function trackingId(app, obj) { return app.metadata.name + ':' + groupOf(obj.apiVersion) + '/' + obj.kind + ':' + (obj.metadata.namespace || '') + '/' + obj.metadata.name; }
  function refName(c, obj) {
    var def = P.kindDef(c, obj);
    return obj.kind.toLowerCase() + (def && def.group ? '.' + def.group : groupOf(obj.apiVersion) ? '.' + groupOf(obj.apiVersion) : '') + '/' + obj.metadata.name;
  }

  /* Generate target manifests for an application source. Returns { objects, revision, sourceType } or { error }. */
  function generate(c, app) {
    var src = app.spec.source || (app.spec.sources || [])[0];
    if (!src) return { error: 'spec.source or spec.sources must be specified' };
    var dest = app.spec.destination || {};
    var st = astate(c);
    if (src.chart && !src.path) return generateHelmRepo(c, app, src);
    var repo = getRemote(c, src.repoURL);
    if (!repo) return { error: 'Failed to load target state: failed to generate manifest for source 1 of 1: rpc error: code = Unknown desc = failed to list refs: authentication required: Repository not found.', type: 'ComparisonError' };
    var rev = resolveRev(repo, src.targetRevision || 'HEAD');
    if (!rev) return { error: 'Failed to load target state: failed to generate manifest for source 1 of 1: rpc error: code = Unknown desc = unable to resolve \'' + (src.targetRevision || 'HEAD') + '\' to a commit SHA', type: 'ComparisonError' };
    var key = normRepo(src.repoURL) + '@' + rev + ':' + (src.path || '.') + ':' + JSON.stringify(src.helm || {}) + JSON.stringify(src.kustomize || {}) + JSON.stringify(src.directory || {}) + ':' + app.metadata.name + ':' + (dest.namespace || '');
    if (st.cache[key]) return st.cache[key];
    var tree = repo.commits[rev].tree;
    var base = String(src.path || '.').replace(/^\.\/?/, '').replace(/\/+$/, '');
    var files = {};
    Object.keys(tree).forEach(function (p) { if (!base || p.indexOf(base + '/') === 0) files[base ? p.slice(base.length + 1) : p] = tree[p]; });
    if (!Object.keys(files).length) {
      return (st.cache[key] = { error: 'Failed to load target state: failed to generate manifest for source 1 of 1: rpc error: code = Unknown desc = ' + (src.path || '.') + ': app path does not exist', type: 'ComparisonError', revision: rev });
    }
    var res;
    try {
      if (files['Chart.yaml'] !== undefined) res = helmSource(c, app, src, files);
      else if (files['kustomization.yaml'] !== undefined || files['kustomization.yml'] !== undefined || files['Kustomization'] !== undefined) res = kustomizeSource(files, files['kustomization.yaml'] || files['kustomization.yml'] || files.Kustomization, '');
      else res = directorySource(files, src.directory || {});
    } catch (e) {
      res = { error: 'Failed to load target state: failed to generate manifest for source 1 of 1: rpc error: code = Unknown desc = Manifest generation error (cached): ' + (e.message || e) };
    }
    if (res.error) { res.type = 'ComparisonError'; res.revision = rev; return (st.cache[key] = res); }
    res.revision = rev;
    return (st.cache[key] = res);
  }
  function parseDocs(name, text) {
    try { return (KS.yaml.parse(text) || []).filter(function (o) { return o && typeof o === 'object' && o.kind; }); }
    catch (e) { throw new Error('failed to unmarshal "' + name + '": ' + (e.message || e)); }
  }
  function directorySource(files, dir) {
    var objs = [];
    Object.keys(files).sort().forEach(function (p) {
      if (!dir.recurse && p.indexOf('/') >= 0) return;
      if (!/\.(ya?ml|json)$/.test(p)) return;
      if (dir.include && !new RegExp('^' + String(dir.include).replace(/[{}]/g, '').replace(/\./g, '\\.').replace(/\*/g, '.*').replace(/,/g, '|') + '$').test(p)) return;
      if (dir.exclude && new RegExp('^' + String(dir.exclude).replace(/[{}]/g, '').replace(/\./g, '\\.').replace(/\*/g, '.*').replace(/,/g, '|') + '$').test(p)) return;
      if (/\.json$/.test(p)) { try { var j = JSON.parse(files[p]); (Array.isArray(j) ? j : [j]).forEach(function (o) { if (o.kind) objs.push(o); }); } catch (e) { throw new Error('failed to unmarshal "' + p + '": invalid character'); } return; }
      parseDocs(p, files[p]).forEach(function (o) { objs.push(o); });
    });
    return { objects: objs, sourceType: 'Directory' };
  }
  function kustomizeSource(files, ktext, prefixDir) {
    var k = (KS.yaml.parse(ktext) || [])[0] || {};
    var objs = [];
    (k.resources || []).concat(k.bases || []).forEach(function (r) {
      var p = (prefixDir ? prefixDir + '/' : '') + String(r).replace(/^\.\//, '');
      if (files[p] !== undefined) parseDocs(p, files[p]).forEach(function (o) { objs.push(o); });
      else if (files[p + '/kustomization.yaml'] !== undefined) kustomizeSource(files, files[p + '/kustomization.yaml'], p).objects.forEach(function (o) { objs.push(o); });
      else throw new Error('kustomize build failed: accumulating resources: accumulation err=\'accumulating resources from \'' + r + '\': open ' + r + ': no such file or directory\'');
    });
    objs.forEach(function (o) {
      o.metadata = o.metadata || {};
      if (k.namePrefix) o.metadata.name = k.namePrefix + o.metadata.name;
      if (k.nameSuffix) o.metadata.name = o.metadata.name + k.nameSuffix;
      if (k.namespace) o.metadata.namespace = k.namespace;
      var labels = Object.assign({}, k.commonLabels || {}, (k.labels || []).reduce(function (a, l) { return Object.assign(a, l.pairs || {}); }, {}));
      if (Object.keys(labels).length) {
        o.metadata.labels = Object.assign({}, o.metadata.labels || {}, labels);
        if (k.commonLabels && o.spec && o.spec.selector) {
          if (o.spec.selector.matchLabels) o.spec.selector.matchLabels = Object.assign({}, o.spec.selector.matchLabels, k.commonLabels);
          else if (o.kind === 'Service') o.spec.selector = Object.assign({}, o.spec.selector, k.commonLabels);
          if (o.spec.template && o.spec.template.metadata) o.spec.template.metadata.labels = Object.assign({}, o.spec.template.metadata.labels || {}, k.commonLabels);
        }
      }
      (k.images || []).forEach(function (im) {
        var tpl = o.spec && o.spec.template && o.spec.template.spec;
        ((tpl && tpl.containers) || []).forEach(function (ct) {
          var base = ct.image.replace(/[:@].*$/, '');
          if (base === im.name || base.split('/').pop() === im.name) ct.image = (im.newName || base) + (im.digest ? '@' + im.digest : ':' + (im.newTag || (ct.image.split(':')[1] || 'latest')));
        });
      });
      (k.replicas || []).forEach(function (r) { if (o.metadata.name === (k.namePrefix || '') + r.name + (k.nameSuffix || '') || o.metadata.name === r.name) o.spec.replicas = r.count; });
    });
    return { objects: objs, sourceType: 'Kustomize' };
  }
  function helmSource(c, app, src, files) {
    var helm = src.helm || {};
    var chart = KS.helm.localChart(files, src.path);
    if (chart.error) throw new Error(chart.error);
    var vals = chart.defaults;
    (helm.valueFiles || []).forEach(function (vf) {
      if (files[vf] === undefined) { if (!helm.ignoreMissingValueFiles) throw new Error('Error: open ' + vf + ': no such file or directory'); return; }
      vals = KS.helm.coalesce(vals, (KS.yaml.parse(files[vf]) || [])[0] || {});
    });
    if (helm.values) vals = KS.helm.coalesce(vals, (KS.yaml.parse(helm.values) || [])[0] || {});
    if (helm.valuesObject) vals = KS.helm.coalesce(vals, helm.valuesObject);
    (helm.parameters || []).forEach(function (p) { KS.helm.parseSet(p.name + '=' + p.value, vals, p.forceString ? 'string' : 'set'); });
    var r = KS.helm.renderChart(chart, vals, { name: helm.releaseName || app.metadata.name, namespace: (app.spec.destination || {}).namespace || 'default', revision: 1, isUpgrade: false }, c, { offline: false });
    if (r.error) throw new Error(r.error);
    return { objects: r.docs.filter(function (d) { return !d.hook || d.hook.indexOf('test') < 0; }).map(function (d) { return d.obj; }), sourceType: 'Helm' };
  }
  function generateHelmRepo(c, app, src) {
    var key = KS.charts.list().filter(function (k) { var d = KS.charts.get(k); return d.name === src.chart && String(d.repoUrl || '').replace(/\/+$/, '') === String(src.repoURL || '').replace(/^oci:\/\//, '').replace(/\/+$/, ''); })[0];
    if (!key) return { error: 'Failed to load target state: failed to generate manifest for source 1 of 1: rpc error: code = Unknown desc = chart "' + src.chart + '" not found in repo ' + src.repoURL, type: 'ComparisonError' };
    var def = KS.charts.get(key);
    var vals = (KS.yaml.parse(def.values || '') || [])[0] || {};
    if (src.helm && src.helm.values) vals = KS.helm.coalesce(vals, (KS.yaml.parse(src.helm.values) || [])[0] || {});
    if (src.helm && src.helm.valuesObject) vals = KS.helm.coalesce(vals, src.helm.valuesObject);
    ((src.helm || {}).parameters || []).forEach(function (p) { KS.helm.parseSet(p.name + '=' + p.value, vals, 'set'); });
    var version = src.targetRevision || (def.versions || [])[0];
    var chart = { kind: 'builtin', key: key, def: def, name: def.name, version: version, appVersion: (def.appVersions && def.appVersions[version]) || def.appVersion, metadata: {} };
    var r = KS.helm.renderChart(chart, vals, { name: (src.helm && src.helm.releaseName) || app.metadata.name, namespace: (app.spec.destination || {}).namespace || 'default', revision: 1 }, c, {});
    if (r.error) return { error: r.error, type: 'ComparisonError' };
    return { objects: r.crds.concat(r.docs.map(function (d) { return d.obj; })), revision: version, sourceType: 'Helm' };
  }

  function placeTarget(c, app, obj) {
    var o = U().clone(obj);
    o.metadata = o.metadata || {};
    var def = P.kindDef(c, o);
    if (def && def.namespaced === false) delete o.metadata.namespace;
    else if (!o.metadata.namespace) o.metadata.namespace = (app.spec.destination || {}).namespace || app.metadata.namespace;
    return o;
  }
  function stripLive(live) {
    var o = U().clone(live);
    delete o.status;
    if (o.metadata) {
      ['uid', 'resourceVersion', 'generation', 'creationTimestamp', 'managedFields', 'selfLink'].forEach(function (k) { delete o.metadata[k]; });
      if (o.metadata.annotations) {
        delete o.metadata.annotations['kubectl.kubernetes.io/last-applied-configuration'];
        delete o.metadata.annotations['argocd.argoproj.io/tracking-id'];
        delete o.metadata.annotations['deployment.kubernetes.io/revision'];
        if (!Object.keys(o.metadata.annotations).length) delete o.metadata.annotations;
      }
    }
    return o;
  }

  /* Compare desired objects with the cluster. */
  function compare(c, app, gen) {
    var desired = (gen.objects || []).map(function (o) { return placeTarget(c, app, o); });
    var byKey = {};
    var resources = desired.map(function (o) {
      var def = P.kindDef(c, o);
      var ns = def && def.namespaced === false ? null : o.metadata.namespace;
      var live = def ? P.find(c, o.kind, ns, o.metadata.name) : null;
      var synced = !!live && P.isSubset(stripLive(o), live);
      byKey[o.kind + '/' + (ns || '') + '/' + o.metadata.name] = true;
      var h = live ? P.health(c, live) : { status: 'Missing' };
      var r = { group: groupOf(o.apiVersion) || undefined, version: versionOf(o.apiVersion), kind: o.kind, namespace: ns || undefined, name: o.metadata.name, status: synced ? 'Synced' : 'OutOfSync', health: { status: h.status } };
      if (h.message && h.status !== 'Healthy' && h.status !== 'Missing') r.health.message = h.message;
      if (o.kind === 'Service' || o.kind === 'ConfigMap' || o.kind === 'Secret' || o.kind === 'ServiceAccount' || /Role/.test(o.kind) || o.kind === 'Namespace') { if (live) r.health = { status: o.kind === 'Service' ? h.status : 'Healthy' }; if (!/Service$/.test(o.kind) && live) delete r.health; }
      return { res: r, obj: o, live: live };
    });
    var extras = [];
    trackedLive(c, app).forEach(function (live) {
      var k = live.kind + '/' + (live.metadata.namespace || '') + '/' + live.metadata.name;
      if (byKey[k]) return;
      extras.push({ res: { group: groupOf(live.apiVersion) || undefined, version: versionOf(live.apiVersion), kind: live.kind, namespace: live.metadata.namespace, name: live.metadata.name, status: 'OutOfSync', requiresPruning: true, health: { status: P.health(c, live).status } }, obj: null, live: live });
    });
    var all = resources.concat(extras);
    var status = all.every(function (r) { return r.res.status === 'Synced'; }) ? 'Synced' : 'OutOfSync';
    var health = 'Healthy';
    resources.forEach(function (r) { if (r.res.health) health = P.worseHealth(health, r.res.health.status); });
    return { items: all, status: status, health: health, desired: desired };
  }
  var TRACKED_KINDS = ['Deployment', 'Service', 'ConfigMap', 'Secret', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Ingress', 'ServiceAccount', 'Role', 'RoleBinding', 'ClusterRole', 'ClusterRoleBinding', 'PersistentVolumeClaim', 'HorizontalPodAutoscaler', 'NetworkPolicy', 'Namespace'];
  function trackedLive(c, app) {
    var out = [];
    var prefix = app.metadata.name + ':';
    TRACKED_KINDS.forEach(function (k) {
      P.all(c, k, null).forEach(function (o) {
        var t = (o.metadata.annotations || {})['argocd.argoproj.io/tracking-id'];
        if (t && t.indexOf(prefix) === 0) out.push(o);
      });
    });
    return out;
  }

  function resourceSort(a, b) {
    var ka = [a.group || '', a.kind, a.namespace || '', a.name].join('/'), kb = [b.group || '', b.kind, b.namespace || '', b.name].join('/');
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  }

  /* Run a sync now. initiatedBy: { username } | { automated: true }. Returns operationState. */
  function runSync(c, app, gen, opts) {
    opts = opts || {};
    var now = c.now();
    var syncOptions = ((app.spec.syncPolicy || {}).syncOptions || []).concat(opts.syncOptions || []);
    var dest = app.spec.destination || {};
    var results = [];
    var phase = 'Succeeded', message = 'successfully synced (all tasks run)';
    var cmp = compare(c, app, gen);
    var nsName = dest.namespace;
    if (nsName && !P.find(c, 'Namespace', null, nsName)) {
      if (syncOptions.indexOf('CreateNamespace=true') >= 0) {
        c.create({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: nsName } });
        results.push({ group: '', kind: 'Namespace', name: nsName, namespace: '', status: 'Synced', message: 'namespace/' + nsName + ' created', hookPhase: 'Running', syncPhase: 'PreSync', version: 'v1' });
      } else {
        phase = 'Failed';
        message = 'one or more objects failed to apply, reason: namespaces "' + nsName + '" not found';
      }
    }
    var order = P.sortForInstall(cmp.desired.slice());
    if (phase !== 'Failed') {
      order.forEach(function (o) {
        var obj = U().clone(o);
        if (opts.resources && !opts.resources.some(function (r) { return r.kind === o.kind && r.name === o.metadata.name; })) return;
        obj.metadata.annotations = Object.assign({}, obj.metadata.annotations || {}, { 'argocd.argoproj.io/tracking-id': trackingId(app, obj) });
        var r = opts.dryRun ? { ok: true, action: 'configured' } : (typeof c.apply === 'function' ? c.apply(obj, { fieldManager: 'argocd-controller' }) : P.upsert(c, obj, {}));
        var entry = { group: groupOf(obj.apiVersion), kind: obj.kind, name: obj.metadata.name, namespace: obj.metadata.namespace || '', version: versionOf(obj.apiVersion), hookPhase: 'Running', syncPhase: 'Sync' };
        if (r && r.ok) { entry.status = 'Synced'; entry.message = refName(c, obj) + ' ' + (r.action || 'configured') + (opts.dryRun ? ' (dry run)' : ''); }
        else {
          entry.status = 'SyncFailed';
          entry.message = (r && r.status ? r.status.message : 'unknown error');
          phase = 'Failed';
          message = 'one or more objects failed to apply, reason: ' + entry.message;
        }
        results.push(entry);
      });
      var prune = opts.prune !== undefined ? opts.prune : !!(((app.spec.syncPolicy || {}).automated || {}).prune);
      cmp.items.filter(function (i) { return i.res.requiresPruning; }).forEach(function (i) {
        var entry = { group: i.res.group || '', kind: i.res.kind, name: i.res.name, namespace: i.res.namespace || '', version: i.res.version, hookPhase: 'Running', syncPhase: 'Sync' };
        if (prune) { if (!opts.dryRun) P.remove(c, i.live); entry.status = 'Pruned'; entry.message = 'pruned'; }
        else { entry.status = 'PruneSkipped'; entry.message = 'ignored (requires pruning)'; }
        results.push(entry);
      });
    }
    var src = U().clone(app.spec.source || {});
    return {
      operation: { initiatedBy: opts.initiatedBy || { automated: true }, retry: opts.initiatedBy && opts.initiatedBy.automated ? { limit: 5 } : {}, sync: { prune: opts.prune || !!(((app.spec.syncPolicy || {}).automated || {}).prune) || undefined, revision: gen.revision, syncOptions: syncOptions.length ? syncOptions : undefined } },
      phase: phase, message: message, startedAt: P.rfc3339(now), finishedAt: P.rfc3339(c.now() + 300),
      syncResult: { resources: results, revision: gen.revision, source: src },
    };
  }

  function appEvent(c, app, reason, msg) {
    try { c.recordEvent(app, 'Normal', reason, msg, 'argocd-application-controller'); } catch (e) { /* events are best effort */ }
  }

  function setAppStatus(c, app, status, extra) {
    var patch = { status: status };
    if (extra) Object.assign(patch, extra);
    var r = c.patch('applications.' + GROUP, app.metadata.namespace, app.metadata.name, patch, 'merge');
    return r && r.ok ? r.object : null;
  }

  function reconcileApp(c, ns, app, force) {
    var st = astate(c);
    var key = ns + '/' + app.metadata.name;
    var as = st.apps[key] = st.apps[key] || { seenRev: null, driftAt: null, lastPoll: 0, lastHealth: null, lastSync: null };
    var now = c.now();
    if (app.metadata.deletionTimestamp) return finalizeApp(c, app);
    var conditions = [];
    var proj = P.find(c, 'appprojects.' + GROUP, ns, app.spec.project || 'default');
    var dest = app.spec.destination || {};
    if (!proj) conditions.push({ type: 'InvalidSpecError', message: 'Application referencing project ' + (app.spec.project || 'default') + ' which does not exist' });
    if (dest.server && dest.server !== IN_CLUSTER && dest.name !== 'in-cluster') conditions.push({ type: 'InvalidSpecError', message: 'Unable to find destination server: there are no clusters with this URL: ' + dest.server });
    if (dest.name && dest.name !== 'in-cluster') conditions.push({ type: 'InvalidSpecError', message: 'Unable to find destination server: there are no clusters with this name: ' + dest.name });
    var refresh = (app.metadata.annotations || {})['argocd.argoproj.io/refresh'];
    if (refresh === 'hard') st.cache = {};
    var gitDue = force || refresh || now - as.lastPoll >= 10000 || !as.lastPoll;
    var gen;
    if (gitDue) { as.lastPoll = now; as.gen = null; }
    if (!as.gen || refresh) {
      var src = app.spec.source || {};
      var repo = src.repoURL && !src.chart ? getRemote(c, src.repoURL) : null;
      var rev = repo ? resolveRev(repo, src.targetRevision || 'HEAD') : null;
      if (!gitDue && as.gen && as.genRev === rev) gen = as.gen;
      else { gen = generate(c, app); as.gen = gen; as.genRev = rev; }
    }
    gen = as.gen;
    var prevStatus = app.status || {};
    var status = U().clone(prevStatus);
    status.controllerNamespace = ns;
    status.sourceType = gen.sourceType || prevStatus.sourceType || 'Directory';
    var cmpRes = null;
    if (gen.error || conditions.length) {
      if (gen.error) conditions.push({ type: gen.type || 'ComparisonError', message: gen.error });
      status.sync = { status: 'Unknown', comparedTo: { destination: dest, source: app.spec.source || {} } };
      if (gen.revision) status.sync.revision = gen.revision;
      status.health = { status: prevStatus.health && prevStatus.health.status && prevStatus.health.status !== 'Missing' ? prevStatus.health.status : 'Healthy', lastTransitionTime: (prevStatus.health || {}).lastTransitionTime || P.rfc3339(now) };
    } else {
      cmpRes = compare(c, app, gen);
      status.sync = { status: cmpRes.status, revision: gen.revision, comparedTo: { destination: dest, source: app.spec.source || {} } };
      status.resources = cmpRes.items.map(function (i) { return i.res; }).sort(resourceSort);
      var images = {};
      cmpRes.desired.forEach(function (o) { var t = o.spec && o.spec.template && o.spec.template.spec; ((t && t.containers) || []).forEach(function (ct) { images[ct.image] = 1; }); });
      status.summary = Object.keys(images).length ? { images: Object.keys(images).sort() } : {};
      var ht = prevStatus.health && prevStatus.health.status === cmpRes.health ? prevStatus.health.lastTransitionTime : P.rfc3339(now);
      status.health = { status: cmpRes.health, lastTransitionTime: ht };
    }
    status.conditions = conditions.length ? conditions.map(function (cd) {
      var old = (prevStatus.conditions || []).filter(function (x) { return x.type === cd.type && x.message === cd.message; })[0];
      return { lastTransitionTime: old ? old.lastTransitionTime : P.rfc3339(now), message: cd.message, type: cd.type };
    }) : undefined;
    status.resourceHealthSource = 'appTree';

    /* operations: explicit (argocd app sync / kubectl patch operation) or automated */
    var op = app.operation && app.operation.sync ? app.operation : null;
    var automated = (app.spec.syncPolicy || {}).automated;
    var doSync = null;
    if (op && !gen.error && !conditions.length) doSync = { initiatedBy: op.initiatedBy || { username: 'admin' }, prune: !!op.sync.prune, dryRun: !!op.sync.dryRun, resources: op.sync.resources, syncOptions: op.sync.syncOptions, revision: op.sync.revision, manual: true };
    else if (op) { setAppStatus(c, app, Object.assign(status, { operationState: { operation: op, phase: 'Error', message: (conditions[0] || {}).message || gen.error, startedAt: P.rfc3339(now), finishedAt: P.rfc3339(now) } }), { operation: null }); return; }
    else if (automated && cmpRes && cmpRes.status === 'OutOfSync') {
      var lastSyncedRev = ((prevStatus.operationState || {}).syncResult || {}).revision;
      if (lastSyncedRev !== gen.revision) doSync = { initiatedBy: { automated: true } };
      else if (automated.selfHeal) {
        if (!as.driftAt) as.driftAt = now;
        if (now - as.driftAt >= 5000) doSync = { initiatedBy: { automated: true } };
      }
    }
    if (!cmpRes || cmpRes.status === 'Synced') as.driftAt = null;
    if (doSync) {
      if (doSync.revision && doSync.revision !== gen.revision && !doSync.manual) doSync.revision = null;
      var genUse = gen;
      if (doSync.revision && doSync.revision !== 'HEAD') {
        var alt = U().clone(app);
        alt.spec.source = Object.assign({}, alt.spec.source, { targetRevision: doSync.revision });
        genUse = generate(c, alt);
        if (genUse.error) genUse = gen;
      }
      var short = (genUse.revision || '').slice(0, 40);
      appEvent(c, app, 'OperationStarted', doSync.initiatedBy.automated ? 'Initiated automated sync to \'' + short + '\'' : 'Initiated sync to ' + short);
      var opState = runSync(c, app, genUse, doSync);
      as.driftAt = null;
      status.operationState = opState;
      if (opState.phase === 'Succeeded' && !doSync.dryRun) {
        var hist = (status.history || []).slice();
        hist.push({ deployStartedAt: opState.startedAt, deployedAt: opState.finishedAt, id: hist.length ? hist[hist.length - 1].id + 1 : 0, initiatedBy: doSync.initiatedBy, revision: genUse.revision, source: U().clone(app.spec.source || {}) });
        status.history = hist.slice(-(app.spec.revisionHistoryLimit || 10));
        appEvent(c, app, 'OperationCompleted', 'Sync operation to ' + short + ' succeeded');
      } else if (opState.phase !== 'Succeeded') appEvent(c, app, 'OperationCompleted', 'Sync operation to ' + short + ' failed: ' + opState.message);
      var cmp2 = compare(c, app, genUse);
      status.sync = { status: cmp2.status, revision: genUse.revision, comparedTo: { destination: dest, source: app.spec.source || {} } };
      status.resources = cmp2.items.map(function (i) { return i.res; }).sort(resourceSort);
      status.health = { status: cmp2.health, lastTransitionTime: P.rfc3339(now) };
    }
    if ((prevStatus.sync || {}).status !== status.sync.status) appEvent(c, app, 'ResourceUpdated', 'Updated sync status: ' + ((prevStatus.sync || {}).status || '') + ' -> ' + status.sync.status);
    if ((prevStatus.health || {}).status !== status.health.status) appEvent(c, app, 'ResourceUpdated', 'Updated health status: ' + ((prevStatus.health || {}).status || '') + ' -> ' + status.health.status);
    var strip = function (s) { var x = U().clone(s || {}); delete x.reconciledAt; return JSON.stringify(x); };
    var changed = strip(prevStatus) !== strip(status);
    if (changed || !prevStatus.reconciledAt || now - (U().parseTime(prevStatus.reconciledAt) || 0) >= 180000) status.reconciledAt = P.rfc3339(now);
    var extra = {};
    if (op) extra.operation = null;
    if (refresh) extra.metadata = { annotations: { 'argocd.argoproj.io/refresh': null } };
    if (changed || extra.operation === null || extra.metadata || status.reconciledAt !== prevStatus.reconciledAt) setAppStatus(c, app, status, Object.keys(extra).length ? extra : null);
  }

  function finalizeApp(c, app) {
    var fin = app.metadata.finalizers || [];
    if (fin.indexOf(FINALIZER) < 0 && fin.indexOf('resources-finalizer.argocd.argoproj.io/background') < 0 && fin.indexOf('resources-finalizer.argocd.argoproj.io/foreground') < 0) return;
    trackedLive(c, app).forEach(function (o) { P.remove(c, o); });
    var rest = fin.filter(function (f) { return f.indexOf('resources-finalizer.argocd.argoproj.io') !== 0; });
    c.patch('applications.' + GROUP, app.metadata.namespace, app.metadata.name, { metadata: { finalizers: rest.length ? rest : null } }, 'merge');
  }

  function ensureArgoBasics(c, ns, pods) {
    if (!P.find(c, 'appprojects.' + GROUP, ns, 'default')) {
      c.create({ apiVersion: GROUP + '/v1alpha1', kind: 'AppProject', metadata: { name: 'default', namespace: ns }, spec: { clusterResourceWhitelist: [{ group: '*', kind: '*' }], destinations: [{ namespace: '*', server: '*' }], sourceRepos: ['*'] }, status: {} });
    }
    if (pods.server) {
      var sec = P.find(c, 'Secret', ns, 'argocd-secret');
      if (sec && !(sec.data && sec.data['admin.password'])) {
        var pw = initialPassword(c, ns);
        c.patch('Secret', ns, 'argocd-secret', { data: { 'admin.password': U().b64encode(bcryptish(pw)), 'admin.passwordMtime': U().b64encode(P.rfc3339(c.now())), 'server.secretkey': U().b64encode(P.digest('srvkey' + ns, 44)) } }, 'merge');
        if (!P.find(c, 'Secret', ns, 'argocd-initial-admin-secret')) c.create({ apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: { name: 'argocd-initial-admin-secret', namespace: ns }, data: { password: U().b64encode(pw) } });
      }
    }
  }
  function initialPassword(c, ns) {
    var r = U().rng('argocd-initial:' + ns + ':' + ((c.options && c.options.seed) || 1));
    var alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-';
    var s = '';
    for (var i = 0; i < 16; i++) s += alphabet[r.int(alphabet.length - (i === 0 || i === 15 ? 1 : 0))];
    return s;
  }
  function bcryptish(pw) { return '$2a$10$' + U().b64encode(P.digest('bcrypt:' + pw, 40)).replace(/[^A-Za-z0-9./]/g, '').slice(0, 53); }
  function adminPassword(c, ns) {
    var sec = P.find(c, 'Secret', ns, 'argocd-secret');
    var stored = sec && sec.data && sec.data['admin.password'] ? U().b64decode(sec.data['admin.password']) : null;
    return stored;
  }

  function redisSecret(c) {
    P.all(c, 'Deployment', null).forEach(function (d) {
      if (!/-redis$/.test(d.metadata.name) || (d.metadata.labels || {})['app.kubernetes.io/part-of'] !== 'argocd') return;
      var name = d.metadata.name;
      if (!P.find(c, 'Secret', d.metadata.namespace, name)) c.create({ apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: { name: name, namespace: d.metadata.namespace, labels: { 'app.kubernetes.io/part-of': 'argocd' } }, data: { auth: U().b64encode(P.digest('redis' + d.metadata.namespace, 16)) } });
    });
  }

  P.onCluster('argocd', function (c) {
    c.addController('argocd-application-controller', function (cl) {
      if (cl.started === false) return;
      var st = astate(cl);
      if (cl.now() - st.lastRun < 1000) return;
      st.lastRun = cl.now();
      redisSecret(cl);
      if (!P.kindDef(cl, { apiVersion: GROUP + '/v1alpha1', kind: 'Application' })) return;
      var pods = argoPods(cl);
      if (!pods.ns) return;
      ensureArgoBasics(cl, pods.ns, pods);
      if (!pods.controller) return;
      P.all(cl, 'applications.' + GROUP, pods.ns).forEach(function (app) {
        var key = pods.ns + '/' + app.metadata.name;
        var fresh = !st.apps[key];
        try { reconcileApp(cl, pods.ns, app, fresh); } catch (e) { cl.argoError = e; }
      });
    });
  });

  /* =====================================================================
   * Argo CD API server
   * ===================================================================== */

  function grpcErr(httpCode, code, msg) { return P.json(httpCode, { error: msg, code: code, message: msg }); }
  function tokenFor(c, user) {
    var now = Math.floor(c.now() / 1000);
    var payload = { iss: 'argocd', sub: user + ':login', exp: now + 86400, nbf: now, iat: now, jti: U().uid(U().rng('jti' + now + user)) };
    var b64u = function (s) { return U().b64encode(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'); };
    var tok = b64u('{"alg":"HS256","typ":"JWT"}') + '.' + b64u(JSON.stringify(payload)) + '.' + b64u(P.digest('sig' + payload.jti, 43));
    astate(c).sessions[tok] = { user: user, at: c.now() };
    return tok;
  }
  function sessionOf(c, req) {
    var auth = P.header(req, 'Authorization') || '';
    var m = /^Bearer\s+(\S+)/.exec(auth) || /argocd\.token=([^;\s]+)/.exec(P.header(req, 'Cookie') || '');
    return m ? astate(c).sessions[m[1]] || null : null;
  }
  function appJson(app) { var a = U().clone(app); return a; }

  function apiHandle(c, ns, method, path, query, body, sess) {
    if (path === '/healthz') return P.text(200, 'ok');
    if (path === '/api/version') return P.json(200, { Version: ARGO + '+' + ARGO_COMMIT.slice(0, 7), BuildDate: ARGO_BUILD.date, GitCommit: ARGO_COMMIT, GitTreeState: 'clean', GoVersion: ARGO_BUILD.go, Compiler: 'gc', Platform: 'linux/amd64', KustomizeVersion: ARGO_BUILD.kustomize, HelmVersion: ARGO_BUILD.helm, KubectlVersion: ARGO_BUILD.kubectl, JsonnetVersion: ARGO_BUILD.jsonnet });
    if (path === '/api/v1/session' && method === 'POST') {
      var creds = {};
      try { creds = JSON.parse(body || '{}'); } catch (e) { return grpcErr(400, 3, 'invalid request body'); }
      var stored = adminPassword(c, ns);
      if (creds.username === 'admin' && stored && stored === bcryptish(creds.password || '')) return P.json(200, { token: tokenFor(c, 'admin') });
      return grpcErr(401, 16, 'Invalid username or password');
    }
    if (path === '/' || path === '/applications' || path.indexOf('/applications/') === 0 && path.indexOf('/api') !== 0) return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: '<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>Argo CD</title><base href="/"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" href="assets/favicon/favicon-32x32.png" sizes="32x32"/></head><body><noscript><p>Your browser does not support JavaScript. Please enable JavaScript to view the site. Alternatively, Argo CD can be used with the <a href="https://argo-cd.readthedocs.io/en/stable/user-guide/commands/argocd/">Argo CD CLI</a>.</p></noscript><div id="app"></div></body><script defer="defer" src="main.js"></script></html>' };
    if (path.indexOf('/api/v1/') !== 0) return P.text(404, 'Not Found');
    if (!sess) return grpcErr(401, 16, 'no session information');
    var A = 'applications.' + GROUP;
    if (path === '/api/v1/session/userinfo') return P.json(200, { loggedIn: true, username: sess.user, iss: 'argocd' });
    if (path === '/api/v1/account/password' && method === 'PUT') {
      var pb = JSON.parse(body || '{}');
      if (bcryptish(pb.currentPassword || '') !== adminPassword(c, ns)) return grpcErr(401, 16, 'current password does not match');
      if (String(pb.newPassword || '').length < 8) return grpcErr(400, 3, 'New password does not match the following expression: ^.{8,32}$.');
      c.patch('Secret', ns, 'argocd-secret', { data: { 'admin.password': U().b64encode(bcryptish(pb.newPassword)), 'admin.passwordMtime': U().b64encode(P.rfc3339(c.now())) } }, 'merge');
      return P.json(200, {});
    }
    if (path === '/api/v1/clusters') return P.json(200, { metadata: {}, items: [{ server: IN_CLUSTER, name: 'in-cluster', connectionState: { status: 'Successful', message: '', attemptedAt: P.rfc3339(c.now()) }, serverVersion: '1.36', info: { connectionState: { status: 'Successful' }, serverVersion: '1.36', applicationsCount: P.all(c, A, ns).length } }] });
    if (path === '/api/v1/projects') return P.json(200, { metadata: {}, items: P.all(c, 'appprojects.' + GROUP, ns) });
    if (path === '/api/v1/repositories' && method === 'GET') return P.json(200, { metadata: {}, items: astate(c).repos || [] });
    if (path === '/api/v1/repositories' && method === 'POST') { var rb = JSON.parse(body || '{}'); astate(c).repos = (astate(c).repos || []).concat([{ repo: rb.repo, type: 'git', connectionState: { status: 'Successful' } }]); return P.json(200, rb); }
    if (path === '/api/v1/applications' && method === 'GET') return P.json(200, { metadata: { resourceVersion: '1' }, items: P.all(c, A, ns).sort(function (a, b) { return a.metadata.name < b.metadata.name ? -1 : 1; }) });
    if (path === '/api/v1/applications' && method === 'POST') {
      var app;
      try { app = JSON.parse(body || '{}'); } catch (e2) { return grpcErr(400, 3, 'invalid application'); }
      app.apiVersion = GROUP + '/v1alpha1'; app.kind = 'Application';
      app.metadata = app.metadata || {}; app.metadata.namespace = ns;
      var ex = P.find(c, A, ns, app.metadata.name);
      if (ex) {
        if (U().deepEqual(ex.spec, app.spec)) return P.json(200, appJson(ex));
        if (query.upsert !== 'true') return grpcErr(400, 3, 'existing application spec is different, use upsert flag to force update');
        var ur = c.patch(A, ns, app.metadata.name, { spec: app.spec }, 'merge');
        return ur.ok ? P.json(200, appJson(ur.object)) : grpcErr(400, 3, ur.status.message);
      }
      if (!P.find(c, 'appprojects.' + GROUP, ns, app.spec.project || 'default')) return grpcErr(403, 7, 'permission denied: applications, create, ' + (app.spec.project || 'default') + '/' + app.metadata.name + ', sub: admin, iat: ' + P.rfc3339(c.now()));
      var cr = c.create(app);
      if (!cr.ok) return grpcErr(400, 3, cr.status.message);
      if (argoPods(c).controller) { try { reconcileApp(c, ns, cr.object, true); } catch (e3) { c.argoError = e3; } }
      return P.json(200, appJson(P.find(c, A, ns, app.metadata.name) || cr.object));
    }
    var m = /^\/api\/v1\/applications\/([^/]+)(\/[a-z-]+)?$/.exec(path);
    if (m) {
      var name = decodeURIComponent(m[1]), sub = m[2] || '';
      var live = P.find(c, A, ns, name);
      if (!live) return grpcErr(404, 5, 'applications.argoproj.io "' + name + '" not found');
      if (!sub && method === 'GET') {
        if (query.refresh) { c.patch(A, ns, name, { metadata: { annotations: { 'argocd.argoproj.io/refresh': query.refresh } } }, 'merge'); live = P.find(c, A, ns, name); }
        return P.json(200, appJson(live));
      }
      if (!sub && method === 'DELETE') {
        if (query.cascade !== 'false' && (live.metadata.finalizers || []).indexOf(FINALIZER) < 0) c.patch(A, ns, name, { metadata: { finalizers: (live.metadata.finalizers || []).concat([FINALIZER]) } }, 'merge');
        if (query.cascade === 'false' && (live.metadata.finalizers || []).indexOf(FINALIZER) >= 0) c.patch(A, ns, name, { metadata: { finalizers: (live.metadata.finalizers || []).filter(function (f) { return f !== FINALIZER; }) } }, 'merge');
        c.delete(A, ns, name, {});
        return P.json(200, {});
      }
      if (sub === '/spec' && method === 'PUT') {
        var spec = JSON.parse(body || '{}');
        var r2 = c.patch(A, ns, name, { spec: spec }, 'merge');
        return r2.ok ? P.json(200, r2.object.spec) : grpcErr(400, 3, r2.status.message);
      }
      if (sub === '/sync' && method === 'POST') {
        var sb = JSON.parse(body || '{}');
        if (live.operation && live.operation.sync) return grpcErr(400, 9, 'another operation is already in progress');
        var opr = { initiatedBy: { username: sess.user }, sync: { revision: sb.revision || (live.spec.source || {}).targetRevision || 'HEAD', prune: !!sb.prune, dryRun: !!sb.dryRun, syncOptions: sb.syncOptions ? sb.syncOptions.items : undefined, resources: sb.resources } };
        var r3 = c.patch(A, ns, name, { operation: opr }, 'merge');
        return r3.ok ? P.json(200, appJson(r3.object)) : grpcErr(400, 3, r3.status.message);
      }
      if (sub === '/rollback' && method === 'POST') {
        var rbb = JSON.parse(body || '{}');
        if ((live.spec.syncPolicy || {}).automated) return grpcErr(400, 9, 'rollback cannot be initiated when auto-sync is enabled');
        var h = ((live.status || {}).history || []).filter(function (x) { return x.id === rbb.id; })[0];
        if (!h) return grpcErr(404, 5, 'application ' + name + ' does not have deployment with id ' + rbb.id);
        var r4 = c.patch(A, ns, name, { operation: { initiatedBy: { username: sess.user }, sync: { revision: h.revision, prune: !!rbb.prune } } }, 'merge');
        return r4.ok ? P.json(200, appJson(r4.object)) : grpcErr(400, 3, r4.status.message);
      }
      if (sub === '/managed-resources') {
        var gen = generate(c, live);
        var cmp = gen.error ? { items: [] } : compare(c, live, gen);
        return P.json(200, { items: cmp.items.map(function (i) {
          return { group: i.res.group || '', kind: i.res.kind, namespace: i.res.namespace || '', name: i.res.name, targetState: i.obj ? JSON.stringify(i.obj) : 'null', liveState: i.live ? JSON.stringify(i.live) : 'null', normalizedLiveState: i.live ? JSON.stringify(stripLive(i.live)) : 'null', predictedLiveState: i.obj ? JSON.stringify(i.obj) : 'null', hook: false, modified: i.res.status !== 'Synced' };
        }) });
      }
      if (sub === '/manifests') { var g2 = generate(c, live); return g2.error ? grpcErr(400, 2, g2.error) : P.json(200, { manifests: (g2.objects || []).map(function (o) { return JSON.stringify(placeTarget(c, live, o)); }), revision: g2.revision, sourceType: g2.sourceType }); }
      if (sub === '/resource-tree') return P.json(200, { nodes: ((live.status || {}).resources || []).map(function (r) { return { group: r.group || '', kind: r.kind, namespace: r.namespace || '', name: r.name, version: r.version, health: r.health }; }) });
    }
    return grpcErr(404, 12, 'method ' + method + ' for path ' + path + ' not implemented');
  }

  function serverHttp(req, rt) {
    var c = P.clusterOfRt(rt);
    if (!c) return P.text(503, 'unavailable');
    var u = P.parseUrl(req.path);
    var ns = (rt.source && rt.source.namespace) || 'argocd';
    return apiHandle(c, ns, String(req.method || 'GET').toUpperCase(), u.path, u.query, req.body, sessionOf(c, req));
  }

  /* =====================================================================
   * argocd CLI
   * ===================================================================== */

  var CONFIG = HOME + '/.config/argocd/config';
  function readConfig(fs) {
    var t = fs.read(CONFIG);
    if (!t) return { contexts: [], servers: [], users: [], 'current-context': '' };
    try { return (KS.yaml.parse(t) || [])[0] || { contexts: [], servers: [], users: [] }; } catch (e) { return { contexts: [], servers: [], users: [] }; }
  }
  function writeConfig(fs, cfg) { fs.mkdir(HOME + '/.config/argocd', { parents: true }); fs.write(CONFIG, KS.yaml.stringify(cfg)); }
  function currentServer(cfg, override) {
    var name = override || cfg['current-context'];
    var ctxE = (cfg.contexts || []).filter(function (x) { return x.name === name; })[0];
    var server = ctxE ? ctxE.server : override;
    if (!server) return null;
    var srv = (cfg.servers || []).filter(function (x) { return x.server === server; })[0] || { server: server };
    var user = (cfg.users || []).filter(function (x) { return x.name === (ctxE ? ctxE.user : server); })[0] || {};
    return { server: server, insecure: !!srv.insecure, plaintext: !!srv['plain-text'], token: user['auth-token'] };
  }

  function fatalLog(ctx, msg) { ctx.err('{"level":"fatal","msg":' + JSON.stringify(String(msg)) + ',"time":"' + P.rfc3339(ctx.cluster.now()) + '"}'); return 20; }
  function fatalTTY(ctx, msg) {
    if (!ctx.isTTY) return fatalLog(ctx, msg);
    ctx.err([KS.fmt.red('FATA'), '[0000] ' + msg]);
    return 20;
  }

  /* One HTTP call to the Argo CD API through the simulated network (needs a port-forward or reachable address). */
  function call(ctx, conn, method, path, body) {
    var net = ctx.cluster && ctx.cluster.network;
    if (conn.core) {
      var cns = conn.ns || 'argocd';
      var u = P.parseUrl(path);
      var r0 = apiHandle(ctx.cluster, cns, method, u.path, u.query, body ? JSON.stringify(body) : null, { user: 'admin' });
      return parseResp(r0);
    }
    if (!net) return { error: 'dial tcp: network unavailable' };
    var hostport = conn.server.replace(/^https?:\/\//, '');
    var headers = { 'Content-Type': 'application/json', 'User-Agent': 'argocd-client/' + ARGO };
    if (conn.token) headers.Authorization = 'Bearer ' + conn.token;
    var r = net.http({ source: ctx.source || { kind: 'host' }, method: method, url: (conn.plaintext ? 'http://' : 'https://') + hostport + path, headers: headers, body: body ? JSON.stringify(body) : undefined, timeoutMs: 10000 });
    if (r && !r.ok && (r.tls || /ssl|tls/i.test(r.message || ''))) r = net.http({ source: ctx.source || { kind: 'host' }, method: method, url: 'http://' + hostport + path, headers: headers, body: body ? JSON.stringify(body) : undefined, timeoutMs: 10000 });
    if (!r || !r.ok) {
      var hp = hostport.replace(/^localhost/, '127.0.0.1');
      if (r && r.error === 'timeout') return { error: 'dial tcp ' + hp + ': i/o timeout' };
      if (r && r.error === 'resolve') return { error: 'dial tcp: lookup ' + hostport.split(':')[0] + ': no such host' };
      return { error: 'dial tcp ' + hp + ': connect: connection refused' };
    }
    return parseResp(r);
  }
  function parseResp(r) {
    var j = null;
    try { j = JSON.parse(r.body || 'null'); } catch (e) { j = null; }
    if (r.status >= 400) {
      var codes = { 3: 'InvalidArgument', 5: 'NotFound', 7: 'PermissionDenied', 9: 'FailedPrecondition', 12: 'Unimplemented', 16: 'Unauthenticated', 2: 'Unknown' };
      if (j && j.message) return { error: 'rpc error: code = ' + (codes[j.code] || 'Unknown') + ' desc = ' + j.message, status: r.status };
      return { error: 'rpc error: code = Unknown desc = unexpected HTTP status code received from server: ' + r.status + ' (' + (r.status === 404 ? 'Not Found' : 'Error') + '); malformed header: missing HTTP content-type', status: r.status };
    }
    if (j === null && r.body && !/^\s*[{[]/.test(r.body)) return { error: 'rpc error: code = Unknown desc = unexpected content-type "text/html"' };
    return { data: j };
  }

  var GLOBAL_FLAGS = { bool: ['insecure', 'plaintext', 'grpc-web', 'core', 'port-forward', 'http-retry-max', 'loglevel-debug', 'help'], value: ['server', 'auth-token', 'config', 'grpc-web-root-path', 'port-forward-namespace', 'kube-context', 'logformat', 'loglevel', 'header', 'redis-haproxy-name', 'server-name', 'repo-server-name', 'redis-name', 'client-crt', 'client-crt-key', 'server-crt'], short: { h: 'help' } };

  function connection(ctx, g) {
    var cfg = readConfig(ctx.fs);
    var conn;
    if (g.core) return { core: true, ns: P.namespace(ctx.world) };
    if (g['port-forward']) {
      var ns = g['port-forward-namespace'] || P.namespace(ctx.world);
      var pod = P.podRunning(ctx.cluster, ns).filter(function (p) { return (p.metadata.labels || {})['app.kubernetes.io/name'] === 'argocd-server'; })[0];
      if (!pod) return { error: 'cannot find argocd-server pod in namespace ' + ns + ': pods with label "app.kubernetes.io/name=argocd-server" not found' };
      var port = 40000 + (U().hashString(ns) % 9000);
      var st = astate(ctx.cluster);
      st.pf = st.pf || {};
      if (!st.pf[ns]) st.pf[ns] = ctx.cluster.network.addPortForward({ localPort: port, namespace: ns, target: pod.metadata.name, remotePort: 8080 });
      return { server: 'localhost:' + port, token: (currentServer(cfg) || {}).token, plaintext: false, insecure: true };
    }
    if (g.server) { conn = currentServer(cfg, g.server) || { server: g.server }; conn.server = g.server; }
    else conn = currentServer(cfg);
    if (!conn) return { error: 'Argo CD server address unspecified' };
    if (g['auth-token']) conn.token = g['auth-token'];
    if (g.plaintext) conn.plaintext = true;
    return conn;
  }

  function shortRev(r) { return r ? String(r).slice(0, 7) : ''; }
  function syncPolicyName(app) {
    var a = (app.spec.syncPolicy || {}).automated;
    if (!a) return 'Manual';
    return 'Auto' + (a.prune ? '-Prune' : '');
  }
  function appUrl(conn, app) { return 'https://' + (conn.server || 'localhost:8080').replace(/^https?:\/\//, '') + '/applications/' + app.metadata.name; }

  function printAppSummary(ctx, conn, app, opts) {
    opts = opts || {};
    var s = app.spec || {}, st = app.status || {}, src = s.source || {}, dest = s.destination || {};
    var row = function (k, v) { ctx.out((k + ':').padEnd(20) + (v === undefined ? '' : v)); };
    row('Name', app.metadata.namespace + '/' + app.metadata.name);
    row('Project', s.project || 'default');
    row('Server', dest.server || dest.name || '');
    row('Namespace', dest.namespace || '');
    row('URL', appUrl(conn, app));
    ctx.out('Source:');
    ctx.out('- Repo:             ' + (src.repoURL || ''));
    ctx.out('  Target:           ' + (src.targetRevision || ''));
    if (src.path) ctx.out('  Path:             ' + src.path);
    if (src.chart) ctx.out('  Chart:            ' + src.chart);
    if (src.helm && src.helm.valueFiles) ctx.out('  Helm Values:      ' + src.helm.valueFiles.join(','));
    row('SyncWindow', 'Sync Allowed');
    var auto = (s.syncPolicy || {}).automated;
    row('Sync Policy', auto ? 'Automated' + (auto.prune ? ' (Prune)' : '') : 'Manual');
    var sync = st.sync || {};
    row('Sync Status', (sync.status || 'Unknown') + (sync.status === 'Synced' ? ' to ' : ' from ') + (src.targetRevision || '') + (sync.revision ? ' (' + shortRev(sync.revision) + ')' : ''));
    row('Health Status', (st.health || {}).status || 'Unknown');
    if ((st.conditions || []).length) {
      ctx.out('');
      P.tabwriter([['CONDITION', 'MESSAGE', 'LAST TRANSITION']].concat(st.conditions.map(function (cd) { return [cd.type, cd.message, cd.lastTransitionTime ? P.goTimeSec(U().parseTime(cd.lastTransitionTime)) : '']; })), 2).forEach(function (l) { ctx.out(l); });
    }
    if (opts.operation && st.operationState) {
      var os = st.operationState;
      ctx.out('');
      row('Operation', 'Sync');
      row('Sync Revision', (os.syncResult || {}).revision || (os.operation.sync || {}).revision || '');
      row('Phase', os.phase);
      row('Start', P.goTimeSec(U().parseTime(os.startedAt)));
      row('Finished', os.finishedAt ? P.goTimeSec(U().parseTime(os.finishedAt)) : '');
      row('Duration', os.finishedAt ? Math.max(0, Math.round((U().parseTime(os.finishedAt) - U().parseTime(os.startedAt)) / 1000)) + 's' : '');
      row('Message', os.message || '');
    }
    var msgs = {};
    (((st.operationState || {}).syncResult || {}).resources || []).forEach(function (r) { msgs[r.kind + '/' + (r.namespace || '') + '/' + r.name] = r.message; });
    var res = (st.resources || []).slice().sort(resourceSort);
    if (res.length) {
      ctx.out('');
      P.tabwriter([['GROUP', 'KIND', 'NAMESPACE', 'NAME', 'STATUS', 'HEALTH', 'HOOK', 'MESSAGE']].concat(res.map(function (r) {
        return [r.group || '', r.kind, r.namespace || '', r.name, r.status, r.health ? r.health.status : '', '', msgs[r.kind + '/' + (r.namespace || '') + '/' + r.name] || ''];
      })), 2).forEach(function (l) { ctx.out(l); });
    }
  }

  function parseAppFlags(args) {
    return P.parseFlags(args, {
      bool: GLOBAL_FLAGS.bool.concat(['upsert', 'auto-prune', 'self-heal', 'allow-empty', 'directory-recurse', 'prune', 'dry-run', 'async', 'force', 'yes', 'cascade', 'refresh', 'hard-refresh', 'show-operation', 'show-params', 'health', 'sync', 'operation', 'suspended', 'degraded', 'local-repo-root', 'exit-code', 'output-json', 'validate', 'apply-out-of-sync-only', 'server-side']),
      value: GLOBAL_FLAGS.value.concat(['repo', 'path', 'dest-server', 'dest-namespace', 'dest-name', 'project', 'revision', 'sync-policy', 'output', 'timeout', 'release-name', 'values', 'helm-chart', 'nameprefix', 'namesuffix', 'kustomize-image', 'selector', 'app-namespace', 'propagation-policy', 'label', 'local', 'file', 'directory-include', 'directory-exclude', 'retry-limit', 'sync-option', 'parameter', 'helm-set', 'helm-set-string', 'values-literal-file', 'resource']),
      multi: ['sync-option', 'helm-set', 'helm-set-string', 'values', 'parameter', 'label', 'kustomize-image', 'resource', 'helm-set-file'],
      short: { o: 'output', y: 'yes', l: 'selector', f: 'file', p: 'parameter', h: 'help', N: 'app-namespace' },
      alias: { 'cascade=false': 'cascade' },
    });
  }

  function appFromFlags(name, f, ns) {
    var o = f.opts;
    var src = { repoURL: o.repo, targetRevision: o.revision || 'HEAD' };
    if (o['helm-chart']) src.chart = o['helm-chart']; else src.path = o.path;
    if (o['directory-recurse']) src.directory = { recurse: true };
    if (o['release-name'] || o.values || o['helm-set'] || o['helm-set-string']) {
      src.helm = {};
      if (o['release-name']) src.helm.releaseName = o['release-name'];
      if (o.values) src.helm.valueFiles = o.values;
      var params = (o['helm-set'] || []).map(function (s) { var i = s.indexOf('='); return { name: s.slice(0, i), value: s.slice(i + 1) }; }).concat((o['helm-set-string'] || []).map(function (s) { var i = s.indexOf('='); return { name: s.slice(0, i), value: s.slice(i + 1), forceString: true }; }));
      if (params.length) src.helm.parameters = params;
    }
    if (o.nameprefix || o.namesuffix || o['kustomize-image']) {
      src.kustomize = {};
      if (o.nameprefix) src.kustomize.namePrefix = o.nameprefix;
      if (o.namesuffix) src.kustomize.nameSuffix = o.namesuffix;
      if (o['kustomize-image']) src.kustomize.images = o['kustomize-image'];
    }
    var dest = {};
    if (o['dest-server']) dest.server = o['dest-server'];
    if (o['dest-name']) dest.name = o['dest-name'];
    if (o['dest-namespace']) dest.namespace = o['dest-namespace'];
    var spec = { destination: dest, project: o.project || 'default', source: src };
    var policy = {};
    if (o['sync-policy'] && /^(automated|auto|automatic)$/.test(o['sync-policy'])) { policy.automated = {}; if (o['auto-prune']) policy.automated.prune = true; if (o['self-heal']) policy.automated.selfHeal = true; }
    if (o['sync-option']) policy.syncOptions = o['sync-option'];
    if (Object.keys(policy).length) spec.syncPolicy = policy;
    return { apiVersion: GROUP + '/v1alpha1', kind: 'Application', metadata: { name: name, namespace: ns }, spec: spec };
  }

  async function waitOperation(ctx, conn, name, timeoutMs, wantHealth) {
    var start = ctx.cluster.now();
    while (true) {
      var r = call(ctx, conn, 'GET', '/api/v1/applications/' + encodeURIComponent(name));
      if (r.error) return r;
      var app = r.data;
      var opDone = !app.operation && app.status && app.status.operationState && app.status.operationState.phase !== 'Running';
      var healthy = !wantHealth || (app.status && app.status.health && app.status.health.status === 'Healthy');
      if (opDone && healthy) return { data: app };
      if (ctx.cluster.now() - start > timeoutMs) return { data: app, timeout: true };
      if (!(await ctx.sleep(500))) return { data: app, interrupted: true };
    }
  }

  async function cmdApp(ctx, conn, args, g) {
    var sub = args[0];
    var f = parseAppFlags(args.slice(1));
    if (f.error) { ctx.err('Error: ' + f.error); return 1; }
    var name = f.pos[0];
    var ns = conn.ns || 'argocd';
    var A = function (n, s) { return '/api/v1/applications/' + encodeURIComponent(n) + (s || ''); };
    var res;
    switch (sub) {
      case 'list': case 'ls': {
        res = call(ctx, conn, 'GET', '/api/v1/applications');
        if (res.error) return fatalTTY(ctx, res.error);
        var apps = res.data.items || [];
        if (f.opts.selector) apps = apps.filter(function (a) { return P.labelsMatch(f.opts.selector, a.metadata.labels || {}); });
        if (f.opts.output === 'name') { apps.forEach(function (a) { ctx.out(a.metadata.namespace + '/' + a.metadata.name); }); return 0; }
        if (f.opts.output === 'json' || f.opts.output === 'yaml') { ctx.out(f.opts.output === 'json' ? JSON.stringify(apps, null, 2) : KS.yaml.stringify(apps).replace(/\n$/, '')); return 0; }
        var rows = [['NAME', 'CLUSTER', 'NAMESPACE', 'PROJECT', 'STATUS', 'HEALTH', 'SYNCPOLICY', 'CONDITIONS', 'REPO', 'PATH', 'TARGET']];
        apps.forEach(function (a) {
          var st = a.status || {}, s = a.spec || {}, src = s.source || {};
          rows.push([a.metadata.namespace + '/' + a.metadata.name, (s.destination || {}).server || (s.destination || {}).name || '', (s.destination || {}).namespace || '', s.project || 'default', (st.sync || {}).status || 'Unknown', (st.health || {}).status || 'Unknown', syncPolicyName(a), (st.conditions || []).length ? (st.conditions || []).map(function (c2) { return c2.type; }).join(',') : '<none>', src.repoURL || '', src.path || src.chart || '', src.targetRevision || '']);
        });
        P.tabwriter(rows, 2).forEach(function (l) { ctx.out(l); });
        return 0;
      }
      case 'create': {
        if (!name && !f.opts.file) { ctx.err('Error: app name or file must be specified'); return 1; }
        var app;
        if (f.opts.file) {
          var text = /^https?:/.test(f.opts.file) ? KS.remote.fetch(f.opts.file) : ctx.fs.read(f.opts.file);
          if (text === null) return fatalTTY(ctx, 'open ' + f.opts.file + ': no such file or directory');
          app = (KS.yaml.parse(text) || [])[0];
          app.metadata.namespace = ns;
        } else {
          if (!f.opts.repo) return fatalTTY(ctx, 'Error: --repo is required');
          if (!f.opts['dest-server'] && !f.opts['dest-name']) return fatalTTY(ctx, 'Destination server or name is required');
          app = appFromFlags(name, f, ns);
        }
        res = call(ctx, conn, 'POST', '/api/v1/applications' + (f.opts.upsert ? '?upsert=true' : ''), app);
        if (res.error) return fatalTTY(ctx, res.error);
        ctx.out('application \'' + app.metadata.name + '\' created');
        return 0;
      }
      case 'get': {
        if (!name) { ctx.err('Error: app name is required'); return 1; }
        var q = f.opts['hard-refresh'] ? '?refresh=hard' : f.opts.refresh ? '?refresh=normal' : '';
        res = call(ctx, conn, 'GET', A(name) + q);
        if (res.error) return fatalTTY(ctx, res.error);
        if (q) { await ctx.sleep(1500); res = call(ctx, conn, 'GET', A(name)); if (res.error) return fatalTTY(ctx, res.error); }
        if (f.opts.output === 'json' || f.opts.output === 'yaml') { ctx.out(f.opts.output === 'json' ? JSON.stringify(res.data, null, 2) : KS.yaml.stringify(res.data).replace(/\n$/, '')); return 0; }
        if (f.opts.output === 'tree') { ((res.data.status || {}).resources || []).forEach(function (r) { ctx.out(r.kind + '/' + r.name + ' ' + r.status + ' ' + (r.health ? r.health.status : '')); }); return 0; }
        printAppSummary(ctx, conn, res.data, { operation: f.opts['show-operation'] });
        return 0;
      }
      case 'sync': {
        if (!name) { ctx.err('Error: app name is required'); return 1; }
        var body = { revision: f.opts.revision, prune: !!f.opts.prune, dryRun: !!f.opts['dry-run'] };
        if (f.opts['sync-option']) body.syncOptions = { items: f.opts['sync-option'] };
        if (f.opts.resource) body.resources = f.opts.resource.map(function (r) { var p = r.split(':'); return { group: p[0], kind: p[1], name: p[2] }; });
        var before = call(ctx, conn, 'GET', A(name));
        if (before.error) return fatalTTY(ctx, before.error);
        res = call(ctx, conn, 'POST', A(name, '/sync'), body);
        if (res.error) return fatalTTY(ctx, res.error);
        if (f.opts.async) return 0;
        var w = await waitOperation(ctx, conn, name, U().parseDuration((f.opts.timeout || '300') + (/\D$/.test(f.opts.timeout || '') ? '' : 's')) || 300000, false);
        if (w.error) return fatalTTY(ctx, w.error);
        var appAfter = w.data;
        var t0 = P.rfc3339(ctx.cluster.now()).replace('Z', '+00:00');
        var rows2 = [['TIMESTAMP', 'GROUP', 'KIND', 'NAMESPACE', 'NAME', 'STATUS', 'HEALTH', 'HOOK', 'MESSAGE']];
        ((before.data.status || {}).resources || []).slice().sort(resourceSort).forEach(function (r) { rows2.push([t0, r.group || '', r.kind, r.namespace || '', r.name, r.status, r.health ? r.health.status : '', '', '']); });
        (((appAfter.status || {}).operationState || {}).syncResult || { resources: [] }).resources.forEach(function (r) {
          var cur = ((appAfter.status || {}).resources || []).filter(function (x) { return x.kind === r.kind && x.name === r.name; })[0] || {};
          rows2.push([t0, r.group || '', r.kind, r.namespace || '', r.name, cur.status || r.status, cur.health ? cur.health.status : '', '', r.message || '']);
        });
        P.tabwriter(rows2, 2).forEach(function (l) { ctx.out(l); });
        ctx.out('');
        printAppSummary(ctx, conn, appAfter, { operation: true });
        var phase = ((appAfter.status || {}).operationState || {}).phase;
        if (w.timeout) return fatalTTY(ctx, 'application \'' + name + '\' sync timed out');
        if (phase !== 'Succeeded') return fatalTTY(ctx, 'Operation has completed with phase: ' + phase);
        return 0;
      }
      case 'wait': {
        if (!name) { ctx.err('Error: app name is required'); return 1; }
        var w2 = await waitOperation(ctx, conn, name, (parseInt(f.opts.timeout || '0', 10) || 300) * 1000, f.opts.health || !f.opts.sync);
        if (w2.error) return fatalTTY(ctx, w2.error);
        if (w2.timeout) return fatalTTY(ctx, 'timed out (' + (parseInt(f.opts.timeout || '0', 10) || 300) + 's) waiting for app "' + name + '" match desired state');
        printAppSummary(ctx, conn, w2.data, {});
        return 0;
      }
      case 'diff': {
        if (!name) { ctx.err('Error: app name is required'); return 1; }
        res = call(ctx, conn, 'GET', A(name, '/managed-resources'));
        if (res.error) return fatalTTY(ctx, res.error);
        var diffFound = false;
        (res.data.items || []).forEach(function (it) {
          var target = JSON.parse(it.targetState || 'null'), live = JSON.parse(it.normalizedLiveState || 'null');
          if (!it.modified) return;
          diffFound = true;
          var merged = target && live ? deepMergeTarget(live, target) : target;
          var a = live ? KS.yaml.stringify(live) : '', b = merged ? KS.yaml.stringify(merged) : '';
          ctx.out('');
          ctx.out('===== ' + (it.group ? it.group + '/' : '/') + it.kind + ' ' + (it.namespace || '') + '/' + it.name + ' ======');
          normalDiff(a, b).forEach(function (l) { ctx.out(l); });
        });
        return diffFound ? 1 : 0;
      }
      case 'history': {
        if (!name) { ctx.err('Error: app name is required'); return 1; }
        res = call(ctx, conn, 'GET', A(name));
        if (res.error) return fatalTTY(ctx, res.error);
        var h = (res.data.status || {}).history || [];
        var bySrc = {};
        h.forEach(function (e) { var k = (e.source || {}).repoURL || ''; (bySrc[k] = bySrc[k] || []).push(e); });
        var first = true;
        Object.keys(bySrc).forEach(function (src) {
          if (!first) ctx.out('');
          first = false;
          ctx.out('SOURCE  ' + src);
          P.tabwriter([['ID', 'DATE', 'REVISION']].concat(bySrc[src].map(function (e) { return [String(e.id), P.goTimeSec(U().parseTime(e.deployedAt)), ((e.source || {}).targetRevision || '') + ' (' + shortRev(e.revision) + ')']; })), 2).forEach(function (l) { ctx.out(l); });
        });
        return 0;
      }
      case 'rollback': {
        if (!name) { ctx.err('Error: app name is required'); return 1; }
        var cur = call(ctx, conn, 'GET', A(name));
        if (cur.error) return fatalTTY(ctx, cur.error);
        var hist = (cur.data.status || {}).history || [];
        var id = f.pos[1] !== undefined ? parseInt(f.pos[1], 10) : (hist.length > 1 ? hist[hist.length - 2].id : -1);
        res = call(ctx, conn, 'POST', A(name, '/rollback'), { id: id, prune: !!f.opts.prune });
        if (res.error) return fatalTTY(ctx, res.error);
        var w3 = await waitOperation(ctx, conn, name, 300000, false);
        if (w3.error) return fatalTTY(ctx, w3.error);
        printAppSummary(ctx, conn, w3.data, { operation: true });
        return 0;
      }
      case 'delete': case 'rm': {
        if (!name) { ctx.err('Error: app name is required'); return 1; }
        var cascade = args.indexOf('--cascade=false') < 0;
        var exists = call(ctx, conn, 'GET', A(name));
        if (exists.error) return fatalTTY(ctx, exists.error);
        if (!f.opts.yes) {
          var ans = await ctx.read('Are you sure you want to delete \'' + name + '\' and all its resources? [y/n] ');
          if (!/^y(es)?$/i.test(String(ans || '').trim())) return 0;
        }
        res = call(ctx, conn, 'DELETE', A(name) + (cascade ? '?cascade=true' : '?cascade=false'));
        if (res.error) return fatalTTY(ctx, res.error);
        ctx.out('application \'' + name + '\' deleted');
        return 0;
      }
      case 'set': case 'unset': {
        if (!name) { ctx.err('Error: app name is required'); return 1; }
        var cur2 = call(ctx, conn, 'GET', A(name));
        if (cur2.error) return fatalTTY(ctx, cur2.error);
        var spec = U().clone(cur2.data.spec);
        var o = f.opts;
        if (o.repo) spec.source.repoURL = o.repo;
        if (o.path) spec.source.path = o.path;
        if (o.revision) spec.source.targetRevision = o.revision;
        if (o['dest-namespace']) spec.destination.namespace = o['dest-namespace'];
        if (o['dest-server']) spec.destination.server = o['dest-server'];
        if (o.project) spec.project = o.project;
        if (o['sync-policy']) {
          if (/^(none|manual)$/.test(o['sync-policy'])) { if (spec.syncPolicy) delete spec.syncPolicy.automated; }
          else { spec.syncPolicy = spec.syncPolicy || {}; spec.syncPolicy.automated = spec.syncPolicy.automated || {}; }
        }
        if (o['self-heal'] !== undefined && spec.syncPolicy && spec.syncPolicy.automated) spec.syncPolicy.automated.selfHeal = sub === 'set';
        if (o['auto-prune'] !== undefined && spec.syncPolicy && spec.syncPolicy.automated) spec.syncPolicy.automated.prune = sub === 'set';
        if (o['sync-option']) { spec.syncPolicy = spec.syncPolicy || {}; spec.syncPolicy.syncOptions = o['sync-option']; }
        if (o['helm-set']) { spec.source.helm = spec.source.helm || {}; spec.source.helm.parameters = (spec.source.helm.parameters || []).concat(o['helm-set'].map(function (s) { var i = s.indexOf('='); return { name: s.slice(0, i), value: s.slice(i + 1) }; })); }
        if (o['kustomize-image']) { spec.source.kustomize = spec.source.kustomize || {}; spec.source.kustomize.images = o['kustomize-image']; }
        res = call(ctx, conn, 'PUT', A(name, '/spec'), spec);
        if (res.error) return fatalTTY(ctx, res.error);
        return 0;
      }
      case 'manifests': {
        if (!name) { ctx.err('Error: app name is required'); return 1; }
        res = call(ctx, conn, 'GET', A(name, '/manifests'));
        if (res.error) return fatalTTY(ctx, res.error);
        (res.data.manifests || []).forEach(function (m) { ctx.out('---'); ctx.out(KS.yaml.stringify(JSON.parse(m)).replace(/\n$/, '')); });
        return 0;
      }
      case 'resources': {
        if (!name) { ctx.err('Error: app name is required'); return 1; }
        res = call(ctx, conn, 'GET', A(name));
        if (res.error) return fatalTTY(ctx, res.error);
        P.tabwriter([['GROUP', 'KIND', 'NAMESPACE', 'NAME', 'ORPHANED']].concat(((res.data.status || {}).resources || []).slice().sort(resourceSort).map(function (r) { return [r.group || '', r.kind, r.namespace || '', r.name, 'No']; })), 2).forEach(function (l) { ctx.out(l); });
        return 0;
      }
      case 'terminate-op': { ctx.out('Application \'' + name + '\' operation terminating'); return 0; }
    }
    ctx.out('Manage applications\n\nUsage:\n  argocd app [flags]\n  argocd app [command]\n\nAvailable Commands:\n  create          Create an application\n  delete          Delete an application\n  diff            Perform a diff against the target and live state.\n  get             Get application details\n  history         Show application deployment history\n  list            List applications\n  manifests       Print manifests of an application\n  resources       List resource of application\n  rollback        Rollback application to a previous deployed version by History ID, omitted will Rollback to the previous version\n  set             Set application parameters\n  sync            Sync an application to its target state\n  terminate-op    Terminate running operation of an application\n  unset           Unset application parameters\n  wait            Wait for an application to reach a synced and healthy state');
    return sub ? 1 : 0;
  }
  function deepMergeTarget(live, target) {
    var out = U().clone(live);
    (function merge(o, t) {
      Object.keys(t).forEach(function (k) {
        if (t[k] && typeof t[k] === 'object' && !Array.isArray(t[k]) && o[k] && typeof o[k] === 'object' && !Array.isArray(o[k])) merge(o[k], t[k]);
        else if (Array.isArray(t[k]) && Array.isArray(o[k])) o[k] = t[k].map(function (x, i) { return x && typeof x === 'object' && o[k][i] && typeof o[k][i] === 'object' ? (function () { var c = U().clone(o[k][i]); merge(c, x); return c; })() : x; });
        else o[k] = U().clone(t[k]);
      });
    })(out, stripLive(target));
    return out;
  }
  /* "normal" diff output (like diff(1) without -u): 21c21, < old, ---, > new */
  function normalDiff(a, b) {
    var d = diffLines(a, b), ops = d.ops, out = [], i = 0;
    while (i < ops.length) {
      if (ops[i].t === ' ') { i++; continue; }
      var j = i;
      while (j < ops.length && ops[j].t !== ' ') j++;
      var block = ops.slice(i, j);
      var dels = block.filter(function (o) { return o.t === '-'; }), adds = block.filter(function (o) { return o.t === '+'; });
      var aFrom = (dels.length ? dels[0].a : block[0].a) + (dels.length ? 1 : 0), aTo = dels.length ? dels[dels.length - 1].a + 1 : block[0].a;
      var bFrom = (adds.length ? adds[0].b : block[0].b) + (adds.length ? 1 : 0), bTo = adds.length ? adds[adds.length - 1].b + 1 : block[0].b;
      var range = function (x, y) { return x === y || y < x ? String(Math.max(x, y)) : x + ',' + y; };
      out.push((dels.length ? range(aFrom, aTo) : String(aTo)) + (dels.length && adds.length ? 'c' : dels.length ? 'd' : 'a') + (adds.length ? range(bFrom, bTo) : String(bTo)));
      dels.forEach(function (o) { out.push('< ' + o.s); });
      if (dels.length && adds.length) out.push('---');
      adds.forEach(function (o) { out.push('> ' + o.s); });
      i = j;
    }
    return out;
  }

  async function cmdLogin(ctx, args) {
    var f = P.parseFlags(args, { bool: GLOBAL_FLAGS.bool.concat(['sso', 'skip-test-tls']), value: GLOBAL_FLAGS.value.concat(['username', 'password', 'name', 'sso-port']), short: { h: 'help' } });
    if (f.error) { ctx.err('Error: ' + f.error); return 1; }
    var server = f.pos[0];
    if (!server) { ctx.err('Error: accepts 1 arg(s), received 0'); return 1; }
    if (f.opts.core) {
      var cfg0 = readConfig(ctx.fs);
      cfg0.contexts = [{ name: 'kubernetes', server: 'kubernetes', user: 'kubernetes' }]; cfg0['current-context'] = 'kubernetes'; cfg0.servers = [{ server: 'kubernetes', core: true }]; cfg0.users = [{ name: 'kubernetes' }];
      writeConfig(ctx.fs, cfg0);
      ctx.out('Context \'kubernetes\' updated');
      return 0;
    }
    var conn = { server: server, plaintext: !!f.opts.plaintext, insecure: !!f.opts.insecure };
    var probe = call(ctx, conn, 'GET', '/api/version');
    if (probe.error && /connection refused|no such host|timeout/.test(probe.error)) return fatalTTY(ctx, probe.error);
    if (!conn.plaintext && !conn.insecure) {
      var a = await ctx.read('WARNING: server certificate had error: tls: failed to verify certificate: x509: certificate signed by unknown authority. Proceed insecurely (y/n)? ');
      if (!/^y/i.test(String(a || '').trim())) return fatalTTY(ctx, 'tls: failed to verify certificate: x509: certificate signed by unknown authority');
      conn.insecure = true;
    }
    var user = f.opts.username, pass = f.opts.password;
    if (!user) user = String(await ctx.read('Username: ') || '').trim();
    if (pass === undefined) pass = String(await ctx.read('Password: ', { secret: true }) || '');
    var res = call(ctx, conn, 'POST', '/api/v1/session', { username: user, password: pass });
    if (res.error) return fatalTTY(ctx, res.error);
    var cfg = readConfig(ctx.fs);
    var ctxName = f.opts.name || server;
    cfg.contexts = (cfg.contexts || []).filter(function (x) { return x.name !== ctxName; }).concat([{ name: ctxName, server: server, user: server }]);
    cfg.servers = (cfg.servers || []).filter(function (x) { return x.server !== server; }).concat([Object.assign({ 'grpc-web-root-path': '', server: server }, conn.insecure ? { insecure: true } : {}, conn.plaintext ? { 'plain-text': true } : {})]);
    cfg.users = (cfg.users || []).filter(function (x) { return x.name !== server; }).concat([{ 'auth-token': res.data.token, name: server }]);
    cfg['current-context'] = ctxName;
    cfg['prompts-enabled'] = false;
    writeConfig(ctx.fs, cfg);
    ctx.out('\'' + user + ':login\' logged in successfully');
    ctx.out('Context \'' + ctxName + '\' updated');
    return 0;
  }

  function versionBlock(prefix, serverInfo) {
    var lines = [prefix + ': ' + ARGO + '+' + ARGO_COMMIT.slice(0, 7), '  BuildDate: ' + ARGO_BUILD.date, '  GitCommit: ' + ARGO_COMMIT, '  GitTreeState: clean', '  GoVersion: ' + ARGO_BUILD.go, '  Compiler: gc', '  Platform: linux/amd64'];
    if (serverInfo) lines.push('  Kustomize Version: ' + serverInfo.KustomizeVersion, '  Helm Version: ' + serverInfo.HelmVersion, '  Kubectl Version: ' + serverInfo.KubectlVersion, '  Jsonnet Version: ' + serverInfo.JsonnetVersion);
    return lines;
  }

  async function argocd(ctx) {
    var args = ctx.args.slice();
    var g = {};
    var rest = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      var m = /^--(server|auth-token|port-forward-namespace|grpc-web-root-path|config|kube-context|logformat|loglevel)(?:=(.*))?$/.exec(a);
      if (m) { g[m[1]] = m[2] !== undefined ? m[2] : args[++i]; continue; }
      if (/^--(insecure|plaintext|grpc-web|core|port-forward)$/.test(a)) { g[a.slice(2)] = true; continue; }
      rest.push(a);
    }
    var sub = rest.shift();
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      ['argocd controls a Argo CD server', '', 'Usage:', '  argocd [flags]', '  argocd [command]', '', 'Available Commands:', '  account     Manage account settings', '  admin       Contains a set of commands useful for Argo CD administrators and requires direct Kubernetes access', '  app         Manage applications', '  appset      Manage ApplicationSets', '  cert        Manage repository certificates and SSH known hosts entries', '  cluster     Manage cluster credentials', '  completion  output shell completion code for the specified shell (bash, zsh or fish)', '  context     Switch between contexts', '  gpg         Manage GPG keys used for signature verification', '  help        Help about any command', '  login       Log in to Argo CD', '  logout      Log out from Argo CD', '  proj        Manage projects', '  relogin     Refresh an expired authenticate token', '  repo        Manage repository connection parameters', '  repocreds   Manage credential templates for repositories', '  version     Print version information', '', 'Flags:', '      --core                            If set to true then CLI talks directly to Kubernetes instead of talking to Argo CD API server', '      --grpc-web                        Enables gRPC-web protocol. Useful if Argo CD server is behind proxy which does not support HTTP2.', '  -h, --help                            help for argocd', '      --insecure                        Skip server certificate and domain verification', '      --plaintext                       Disable TLS', '      --port-forward                    Connect to a random argocd-server port using port forwarding', '      --port-forward-namespace string   Namespace name which should be used for port forwarding', '      --server string                   Argo CD server address', '', 'Use "argocd [command] --help" for more information about a command.'].forEach(function (l) { ctx.out(l); });
      return 0;
    }
    if (sub === 'version') {
      var client = rest.indexOf('--client') >= 0;
      if (rest.indexOf('--short') >= 0) { ctx.out('argocd: ' + ARGO + '+' + ARGO_COMMIT.slice(0, 7)); if (client) return 0; }
      else versionBlock('argocd').forEach(function (l) { ctx.out(l); });
      if (client) return 0;
      var conn0 = connection(ctx, g);
      if (conn0.error) return fatalTTY(ctx, conn0.error);
      var rv = call(ctx, conn0, 'GET', '/api/version');
      if (rv.error) return fatalTTY(ctx, rv.error);
      if (rest.indexOf('--short') >= 0) ctx.out('argocd-server: ' + rv.data.Version);
      else versionBlock('argocd-server', rv.data).forEach(function (l) { ctx.out(l); });
      return 0;
    }
    if (sub === 'login') return cmdLogin(ctx, rest.concat(Object.keys(g).filter(function (k) { return g[k] === true; }).map(function (k) { return '--' + k; })));
    if (sub === 'logout') {
      var cfgL = readConfig(ctx.fs);
      var target = rest[0] || cfgL['current-context'];
      if (!target) { ctx.err('Error: accepts 1 arg(s), received 0'); return 1; }
      cfgL.users = (cfgL.users || []).map(function (u) { if (u.name === target) { var c2 = Object.assign({}, u); delete c2['auth-token']; return c2; } return u; });
      writeConfig(ctx.fs, cfgL);
      ctx.out('Logged out from \'' + target + '\'');
      return 0;
    }
    if (sub === 'context' || sub === 'ctx') {
      var cfgC = readConfig(ctx.fs);
      if (rest[0]) {
        if (!(cfgC.contexts || []).some(function (x) { return x.name === rest[0]; })) return fatalTTY(ctx, 'Context ' + rest[0] + ' does not exist');
        cfgC['current-context'] = rest[0]; writeConfig(ctx.fs, cfgC); ctx.out('Switched to context \'' + rest[0] + '\''); return 0;
      }
      P.tabwriter([['CURRENT', 'NAME', 'SERVER']].concat((cfgC.contexts || []).map(function (x) { return [x.name === cfgC['current-context'] ? '*' : '', x.name, x.server]; })), 2).forEach(function (l) { ctx.out(l); });
      return 0;
    }
    if (sub === 'admin') {
      if (rest[0] === 'initial-password') {
        var ff = P.parseFlags(rest.slice(1), { value: ['namespace'], short: { n: 'namespace' } });
        var ue = P.unreachable(ctx.world);
        if (ue) return fatalTTY(ctx, ue);
        var ins = ff.opts.namespace || P.namespace(ctx.world);
        var sec = P.find(ctx.cluster, 'Secret', ins, 'argocd-initial-admin-secret');
        if (!sec) return fatalTTY(ctx, 'secrets "argocd-initial-admin-secret" not found');
        ctx.out(U().b64decode(sec.data.password));
        ctx.out('');
        ctx.out(' This password must be only used for first time login. We strongly recommend you update the password using `argocd account update-password`.');
        return 0;
      }
      ctx.out('Contains a set of commands useful for Argo CD administrators and requires direct Kubernetes access\n\nUsage:\n  argocd admin [flags]\n  argocd admin [command]\n\nAvailable Commands:\n  app                         Manage applications configuration\n  cluster                     Manage clusters configuration\n  dashboard                   Starts Argo CD Web UI locally\n  export                      Export all Argo CD data to stdout (default) or a file\n  initial-password            Prints initial password to log in to Argo CD for the first time\n  settings                    Provides set of commands for settings validation and troubleshooting');
      return rest[0] ? 1 : 0;
    }
    var conn = connection(ctx, g);
    if (conn.error) return fatalTTY(ctx, conn.error);
    if (!conn.core && !conn.token && sub !== 'cluster') {
      var probe = call(ctx, conn, 'GET', '/api/version');
      if (probe.error) return fatalTTY(ctx, probe.error);
    }
    if (sub === 'app' || sub === 'apps' || sub === 'application') return cmdApp(ctx, conn, rest, g);
    if (sub === 'account') {
      if (rest[0] === 'get-user-info') {
        var ui = call(ctx, conn, 'GET', '/api/v1/session/userinfo');
        if (ui.error) return fatalTTY(ctx, ui.error);
        ['Logged In: ' + ui.data.loggedIn, 'Username: ' + ui.data.username, 'Issuer: ' + ui.data.iss, 'Groups: '].forEach(function (l) { ctx.out(l); });
        return 0;
      }
      if (rest[0] === 'update-password') {
        var pf = P.parseFlags(rest.slice(1), { value: ['current-password', 'new-password', 'account'] });
        var curP = pf.opts['current-password'] !== undefined ? pf.opts['current-password'] : String(await ctx.read('*** Enter password of currently logged in user (admin): ', { secret: true }) || '');
        var newP = pf.opts['new-password'];
        if (newP === undefined) {
          newP = String(await ctx.read('*** Enter new password for user admin: ', { secret: true }) || '');
          var again = String(await ctx.read('*** Confirm new password for user admin: ', { secret: true }) || '');
          if (again !== newP) return fatalTTY(ctx, 'Passwords do not match');
        }
        var up = call(ctx, conn, 'PUT', '/api/v1/account/password', { currentPassword: curP, newPassword: newP, name: 'admin' });
        if (up.error) return fatalTTY(ctx, up.error);
        ctx.out('Password updated');
        var relog = call(ctx, conn, 'POST', '/api/v1/session', { username: 'admin', password: newP });
        if (!relog.error) {
          var cfgU = readConfig(ctx.fs);
          cfgU.users = (cfgU.users || []).map(function (u) { return u.name === conn.server ? Object.assign({}, u, { 'auth-token': relog.data.token }) : u; });
          writeConfig(ctx.fs, cfgU);
          ctx.out('Context \'' + conn.server + '\' updated');
        }
        return 0;
      }
      ctx.out('Manage account settings\n\nUsage:\n  argocd account [flags]\n  argocd account [command]\n\nAvailable Commands:\n  get-user-info     Get user info\n  update-password   Update an account\'s password');
      return rest[0] ? 1 : 0;
    }
    if (sub === 'cluster' && (rest[0] === 'list' || rest[0] === 'ls')) {
      var cl = call(ctx, conn, 'GET', '/api/v1/clusters');
      if (cl.error) return fatalTTY(ctx, cl.error);
      P.tabwriter([['SERVER', 'NAME', 'VERSION', 'STATUS', 'MESSAGE', 'PROJECT']].concat(cl.data.items.map(function (x) { return [x.server, x.name, x.serverVersion, x.connectionState.status, x.connectionState.message || '', '']; })), 2).forEach(function (l) { ctx.out(l); });
      return 0;
    }
    if (sub === 'proj' && (rest[0] === 'list' || rest[0] === 'ls')) {
      var pl = call(ctx, conn, 'GET', '/api/v1/projects');
      if (pl.error) return fatalTTY(ctx, pl.error);
      P.tabwriter([['NAME', 'DESCRIPTION', 'DESTINATIONS', 'SOURCES', 'CLUSTER-RESOURCE-WHITELIST', 'NAMESPACE-RESOURCE-BLACKLIST', 'SIGNATURE-KEYS', 'ORPHANED-RESOURCES', 'DESTINATION-SERVICE-ACCOUNTS']].concat(pl.data.items.map(function (p) {
        var s = p.spec || {};
        return [p.metadata.name, s.description || '', (s.destinations || []).map(function (d) { return d.server + ',' + d.namespace; }).join(';') || '<none>', (s.sourceRepos || []).join(',') || '<none>', (s.clusterResourceWhitelist || []).map(function (w) { return w.group + '/' + w.kind; }).join(',') || '<none>', '<none>', '<none>', 'disabled', '<none>'];
      })), 2).forEach(function (l) { ctx.out(l); });
      return 0;
    }
    if (sub === 'repo') {
      if (rest[0] === 'list' || rest[0] === 'ls') {
        var rl = call(ctx, conn, 'GET', '/api/v1/repositories');
        if (rl.error) return fatalTTY(ctx, rl.error);
        P.tabwriter([['TYPE', 'NAME', 'REPO', 'INSECURE', 'OCI', 'LFS', 'CREDS', 'STATUS', 'MESSAGE', 'PROJECT']].concat((rl.data.items || []).map(function (r) { return ['git', '', r.repo, 'false', 'false', 'false', 'false', r.connectionState.status, '', '']; })), 2).forEach(function (l) { ctx.out(l); });
        return 0;
      }
      if (rest[0] === 'add' && rest[1]) {
        var repo = getRemote(ctx.cluster, rest[1]);
        if (!repo) return fatalTTY(ctx, 'rpc error: code = Unknown desc = error testing repository connectivity: authentication required: Repository not found.');
        var ra = call(ctx, conn, 'POST', '/api/v1/repositories', { repo: rest[1], type: 'git' });
        if (ra.error) return fatalTTY(ctx, ra.error);
        ctx.out('Repository \'' + rest[1] + '\' added');
        return 0;
      }
    }
    var known = ['account', 'admin', 'app', 'appset', 'cert', 'cluster', 'completion', 'context', 'gpg', 'login', 'logout', 'proj', 'relogin', 'repo', 'repocreds', 'version'];
    if (known.indexOf(sub) >= 0) { ctx.out('Usage:\n  argocd ' + sub + ' [flags]\n  argocd ' + sub + ' [command]'); return 0; }
    var sug = P.suggest(sub, known);
    ctx.err('Error: unknown command "' + sub + '" for "argocd"');
    if (sug.length) { ctx.err(''); ctx.err('Did you mean this?'); sug.forEach(function (s) { ctx.err('\t' + s); }); ctx.err(''); }
    ctx.err('Run \'argocd --help\' for usage.');
    return 1;
  }

  KS.commands.register('argocd', argocd, { summary: 'Argo CD command line client', hostOnly: true, complete: function (ctx, words) {
    if (words.length <= 2) return ['account', 'admin', 'app', 'cluster', 'context', 'login', 'logout', 'proj', 'repo', 'version'];
    if (words[1] === 'app' && words.length === 3) return ['create', 'delete', 'diff', 'get', 'history', 'list', 'manifests', 'resources', 'rollback', 'set', 'sync', 'wait'];
    if (words[1] === 'app' && ctx.cluster) return P.all(ctx.cluster, 'applications.' + GROUP, null).map(function (a) { return a.metadata.name; });
    return [];
  } });

  /* =====================================================================
   * argo/argo-cd chart
   * ===================================================================== */

  var ARGO_CHART_APP = { '10.20.4': 'v3.6.4', '9.1.4': 'v3.4.5', '8.6.4': 'v3.1.9', '7.3.11': 'v2.11.5' };
  KS.charts.register('argo/argo-cd', {
    repo: 'argo', repoUrl: 'https://argoproj.github.io/argo-helm', name: 'argo-cd', oci: 'oci://ghcr.io/argoproj/argo-helm/argo-cd',
    versions: Object.keys(ARGO_CHART_APP), appVersion: ARGO, appVersions: ARGO_CHART_APP,
    description: 'A Helm chart for Argo CD, a declarative, GitOps continuous delivery tool for Kubernetes.', home: 'https://github.com/argoproj/argo-helm',
    icon: 'https://argo-cd.readthedocs.io/en/stable/assets/logo.png', keywords: ['argoproj', 'argocd', 'gitops'], kubeVersion: '>=1.25.0-0', sources: ['https://github.com/argoproj/argo-helm/tree/main/charts/argo-cd', 'https://github.com/argoproj/argo-cd'],
    values: '## Argo CD configuration\n## Ref: https://github.com/argoproj/argo-cd\n##\n\n# -- Provide a name in place of `argocd`\nnameOverride: argocd\n# -- String to fully override `"argo-cd.fullname"`\nfullnameOverride: ""\n# -- Override the namespace\n# @default -- `.Release.Namespace`\nnamespaceOverride: ""\n\n## Custom resource configuration\ncrds:\n  # -- Install and upgrade CRDs\n  install: true\n  # -- Keep CRDs on chart uninstall\n  keep: true\n\n## Globally shared configuration\nglobal:\n  # -- Default domain used by all components\n  ## Used for ingresses, certificates, SSO, notifications, etc.\n  domain: argocd.example.com\n  image:\n    # -- If defined, a repository applied to all Argo CD deployments\n    repository: quay.io/argoproj/argocd\n    # -- Overrides the global Argo CD image tag whose default is the chart appVersion\n    tag: ""\n    # -- If defined, a imagePullPolicy applied to all Argo CD deployments\n    imagePullPolicy: IfNotPresent\n\n## Argo Configs\nconfigs:\n  # Argo CD configuration parameters\n  ## Ref: https://github.com/argoproj/argo-cd/blob/master/docs/operator-manual/argocd-cmd-params-cm.yaml\n  params:\n    # -- Run server without TLS\n    server.insecure: false\n  # Argo CD sensitive data\n  secret:\n    # -- Create the argocd-secret\n    createSecret: true\n\n## Server\nserver:\n  # -- The number of server pods to run\n  replicas: 1\n  service:\n    # -- Server service type\n    type: ClusterIP\n\n## Repo Server\nrepoServer:\n  # -- The number of repo server pods to run\n  replicas: 1\n\n## Dex\ndex:\n  # -- Enable dex\n  enabled: true\n\n## Notifications controller\nnotifications:\n  # -- Enable notifications controller\n  enabled: true\n',
    crds: function (values) { return values.crds && values.crds.install === false ? [] : argoCrds(); },
    render: function (values, release) {
      var name = values.nameOverride || 'argocd';
      var full = values.fullnameOverride || (release.name.indexOf(name) >= 0 ? release.name : release.name + '-' + name);
      var objs = argoObjects({ prefix: full, ns: release.namespace, version: release.appVersion || ARGO, labels: { 'app.kubernetes.io/instance': release.name, 'app.kubernetes.io/managed-by': 'Helm', 'helm.sh/chart': 'argo-cd-' + release.chartVersion } })
        .filter(function (o) { return o.kind !== 'CustomResourceDefinition' && o.kind !== 'NetworkPolicy'; });
      objs.forEach(function (o) {
        if (o.kind === 'Service' && /-server$/.test(o.metadata.name) && values.server && values.server.service) o.spec.type = values.server.service.type || 'ClusterIP';
        if (o.kind === 'Deployment' && values.global && values.global.image && values.global.image.tag) o.spec.template.spec.containers.forEach(function (ct) { if (/argoproj\/argocd:/.test(ct.image)) ct.image = values.global.image.repository + ':' + values.global.image.tag; });
        if (o.kind === 'Deployment' && /-dex-server$/.test(o.metadata.name) && values.dex && values.dex.enabled === false) o.__drop = true;
      });
      return objs.filter(function (o) { return !o.__drop; });
    },
    notes: function (values, release) {
      return 'In order to access the server UI you have the following options:\n\n1. kubectl port-forward service/' + (release.name.indexOf('argocd') >= 0 ? release.name : release.name + '-argocd') + '-server -n ' + release.namespace + ' 8080:443\n\n    and then open the browser on http://localhost:8080 and accept the certificate\n\n2. enable ingress in the values file `server.ingress.enabled` and either\n      - Add the annotation for ssl passthrough: https://argo-cd.readthedocs.io/en/stable/operator-manual/ingress/#option-1-ssl-passthrough\n      - Set the `configs.params."server.insecure"` in the values file and terminate SSL at your ingress: https://argo-cd.readthedocs.io/en/stable/operator-manual/ingress/#option-2-multiple-ingress-objects-and-hosts\n\n\nAfter reaching the UI the first time you can login with username: admin and the random password generated during the installation. You can find the password by running:\n\nkubectl -n ' + release.namespace + ' get secret argocd-initial-admin-secret -o jsonpath="{.data.password}" | base64 -d\n\n(You should delete the initial secret afterwards as suggested by the Getting Started Guide: https://argo-cd.readthedocs.io/en/stable/getting_started/#4-login-using-the-cli)\n';
    },
    waitMs: 15000,
  });

  KS.gitops = { getRemote: getRemote, resolveRev: resolveRev, generate: generate, compare: compare, argoObjects: argoObjects, installYaml: installYaml, unifiedHunks: unifiedHunks, normalDiff: normalDiff, apiHandle: apiHandle };
})();
