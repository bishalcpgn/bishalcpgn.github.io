/*
 * Course manifest: the single source of truth for tracks, lesson order and navigation.
 * Paths are relative to the site root. Loaded by every page (and by the headless test runner).
 */
(function () {
  'use strict';


  var lessons = [
    // Get started
    { id: 'why-kubernetes', track: 'start', title: 'Why Kubernetes?', minutes: 12, level: 'Beginner',
      summary: 'What servers, containers and clusters are, which problems appear when many containers run on many machines, and how Kubernetes repairs applications by itself.' },
    { id: 'setup', track: 'start', title: 'Your lab: kubectl and Minikube', minutes: 10, level: 'Beginner',
      summary: 'kubectl, Minikube and the kubeconfig file: how kubectl finds a cluster, what happens when Minikube starts, and how a cluster\'s health is checked.' },

    // Core concepts
    { id: 'architecture', track: 'core', title: 'How a cluster works', minutes: 14, level: 'Beginner',
      summary: 'The control plane and worker nodes: what the API server, etcd, scheduler, controllers and kubelet each do, and how a command becomes a running container.' },
    { id: 'pods', track: 'core', title: 'Pods: your first workload', minutes: 15, level: 'Beginner',
      summary: 'What a Pod is, what its containers share, how its phase and Ready condition describe its health, how a manifest is built and how a Pod is inspected.' },
    { id: 'deployments', track: 'core', title: 'Deployments: self-healing and scaling', minutes: 12, level: 'Beginner',
      summary: 'How a Deployment keeps identical Pods running through a ReplicaSet, replaces lost Pods, and scales up or down by changing a single number.' },
    { id: 'services', track: 'core', title: 'Services: stable networking', minutes: 13, level: 'Beginner',
      summary: 'How a Service gives changing Pods one stable address and DNS name, finds them by label through EndpointSlices, and which Service types expose them.' },
    { id: 'declarative-yaml', track: 'core', title: 'Declarative YAML', minutes: 16, level: 'Beginner',
      summary: 'How imperative commands differ from declarative manifests, the four fields every manifest has, and how kubectl apply, diff and explain work with files.' },
    { id: 'namespaces-labels', track: 'core', title: 'Namespaces, labels and selectors', minutes: 17, level: 'Beginner',
      summary: 'How namespaces divide a shared cluster, how labels and selectors find objects, and how relabelling takes a Pod out of service without deleting it.' },

    // Running real apps
    { id: 'rolling-updates', track: 'apps', title: 'Rolling updates and rollbacks', minutes: 18, level: 'Intermediate',
      summary: 'How Deployments replace Pods during a rollout, how maxSurge and maxUnavailable set the pace, why a broken release stalls safely, and how rollbacks work.' },
    { id: 'config-secrets', track: 'apps', title: 'ConfigMaps and Secrets', minutes: 18, level: 'Intermediate',
      summary: 'How ConfigMaps and Secrets keep settings and passwords out of images, how values reach a container as variables or files, and why base64 protects nothing.' },
    { id: 'storage', track: 'apps', title: 'Persistent storage', minutes: 16, level: 'Intermediate',
      summary: 'How PersistentVolumeClaims, PersistentVolumes and StorageClasses keep data safe when Pods are replaced, and when emptyDir scratch space is enough.' },
    { id: 'probes-autoscaling', track: 'apps', title: 'Health probes and autoscaling', minutes: 18, level: 'Intermediate',
      summary: 'How liveness, readiness and startup probes report a container\'s health, and how the HorizontalPodAutoscaler adds Pods as CPU load rises.' },
    { id: 'resources-quotas', track: 'apps', title: 'Resources, QoS and quotas', minutes: 16, level: 'Intermediate',
      summary: 'How CPU and memory requests and limits work, which QoS class decides eviction order, and how ResourceQuotas and LimitRanges share a namespace.' },
    { id: 'scheduling', track: 'apps', title: 'Scheduling: taints and affinity', minutes: 18, level: 'Intermediate',
      summary: 'How the scheduler picks a node, how labels and affinity attract Pods, how taints repel them, and how cordon and drain empty a node safely.' },
    { id: 'workload-types', track: 'apps', title: 'StatefulSets, DaemonSets and Jobs', minutes: 20, level: 'Intermediate',
      summary: 'How StatefulSets give Pods fixed names and disks, DaemonSets run one Pod per node, and Jobs and CronJobs run work that finishes, plus init containers and sidecars.' },
    { id: 'debugging', track: 'apps', title: 'Debugging broken apps', minutes: 20, level: 'Intermediate',
      summary: 'A repeatable triage order of get, describe and logs, what common failure states and exit codes mean, and why a Service can end up with no endpoints.' },

    // Production operations
    { id: 'gateway-api', track: 'production', title: 'HTTP routing with the Gateway API', minutes: 20, level: 'Intermediate',
      summary: 'Why routing by URL path needs an HTTP proxy, how GatewayClass, Gateway and HTTPRoute split the work between teams, and how Traefik turns them into live routes.' },
    { id: 'helm', track: 'production', title: 'Packaging with Helm', minutes: 20, level: 'Intermediate',
      summary: 'How Helm packages an application as a chart with values, and how a release is installed, upgraded and rolled back, with each change kept as a numbered revision.' },
    { id: 'observability', track: 'production', title: 'Observability with Prometheus', minutes: 20, level: 'Intermediate',
      summary: 'How metrics, logs and traces differ, how Prometheus scrapes and stores metrics, how PromQL queries them, and how a ServiceMonitor adds a new app.' },
    { id: 'gitops-argocd', track: 'production', title: 'GitOps with Argo CD', minutes: 20, level: 'Advanced',
      summary: 'How GitOps makes Git the source of truth, how Argo CD syncs a cluster with a repository, why pull delivery is safer, and how self-heal undoes drift.' },

    // DevSecOps
    { id: 'security-fundamentals', track: 'security', title: 'Security fundamentals', minutes: 15, level: 'Intermediate',
      summary: 'What DevSecOps, shift left and defence in depth mean, how a request passes the API server\'s checks, and how open a fresh Kubernetes cluster really is.' },
    { id: 'image-scanning', track: 'security', title: 'Shift-left scanning with Trivy', minutes: 18, level: 'Intermediate',
      summary: 'How Trivy finds vulnerable packages, risky manifest settings and leaked secrets, how CVE severity is read, and how a scan becomes a gate that fails a build.' },
    { id: 'pod-security', track: 'security', title: 'Pod Security Standards', minutes: 18, level: 'Intermediate',
      summary: 'The three Pod Security profiles and three modes, the securityContext settings the restricted profile requires, and a safe rollout from warn to enforce.' },
    { id: 'rbac', track: 'security', title: 'Least-privilege RBAC', minutes: 16, level: 'Intermediate',
      summary: 'How RBAC decides who may do what, how ServiceAccounts, Roles and RoleBindings fit together, and how kubectl auth can-i tests a boundary.' },
    { id: 'network-policies', track: 'security', title: 'Network policies', minutes: 16, level: 'Advanced',
      summary: 'Why the Pod network is open by default, how NetworkPolicies close it per Pod, and why default-deny plus allow-lists and DNS rules work together.' },
    { id: 'kyverno', track: 'security', title: 'Policy as code with Kyverno', minutes: 18, level: 'Advanced',
      summary: 'Policy as code with Kyverno 1.20: where admission control sits, how Validating and Mutating policies work, and why Audit comes before Deny.' },
    { id: 'supply-chain', track: 'security', title: 'Signing images and SBOMs', minutes: 18, level: 'Advanced',
      summary: 'How keyless Cosign signatures and SBOM attestations show who built an image and what is inside it, and how admission refuses unsigned images.' },
    { id: 'runtime-falco', track: 'security', title: 'Runtime security with Falco', minutes: 17, level: 'Advanced',
      summary: 'How Falco watches system calls through eBPF to spot shells, password-file reads and API calls in running containers, and how alerts lead to a response.' },
  ];

  lessons.forEach(function (lesson, i) {
    var nn = String(i + 1).padStart(2, '0');
    lesson.n = i + 1;
    lesson.file = 'lessons/' + nn + '-' + lesson.id + '.html';
    lesson.lab = 'assets/labs/' + nn + '-' + lesson.id + '.js';
  });

  /* Header and footer markup, shared by dev/build-static.mjs (static pages) and site.js (fallback).
     link(path) turns a course-relative path into a link from the current page. They match the
     main site's header and footer: the author's photo and name, Home, Blog, Learn and the theme
     switch, so the course looks like part of the site. Course navigation lives in the sidebar.
     Site links are root-relative: the course is served inside the main site. */
  var MENU_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" class="icon"><path d="M4 6h16M4 12h16M4 18h16"/></svg>';
  var SUN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" class="icon"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';

  function headerHtml(link) {
    var c = globalThis.COURSE;
    return '<header class="site-header"><div class="site-header-inner">' +
      '<button type="button" class="icon-btn menu-btn" aria-label="Open course menu" aria-expanded="false" aria-controls="course-nav">' + MENU_ICON + '</button>' +
      '<a class="brand" href="/">' +
      '<img class="brand-photo" src="' + link('assets/img/author.webp') + '" alt="" width="40" height="40" decoding="async">' +
      '<span class="brand-name">' + c.owner + '</span></a>' +
      '<nav class="top-nav" aria-label="Site"><ul>' +
      '<li><a href="/">Home</a></li>' +
      '<li><a href="/blog/">Blog</a></li>' +
      '<li><a href="/learn/" aria-current="true">Learn</a></li>' +
      '</ul></nav>' +
      '<div class="header-tools">' +
      '<button type="button" class="icon-btn theme-toggle" aria-label="Switch to dark theme">' + SUN_ICON + '</button>' +
      '</div></div></header>';
  }

  function footerHtml() {
    var c = globalThis.COURSE;
    return '<footer class="site-footer"><div class="site-footer-inner">' +
      '<p>\u00a9 <span data-year>2026</span> ' + c.owner + '</p>' +
      '<nav class="footer-links" aria-label="Footer"><ul>' +
      '<li><a href="/blog/">Blog</a></li>' +
      '<li><a href="/learn/">Learn</a></li>' +
      '<li><a href="/blog/feed.xml">RSS</a></li>' +
      '<li><a href="' + c.profiles.linkedin + '" rel="me">LinkedIn</a></li>' +
      '<li><a href="' + c.profiles.github + '" rel="me">GitHub</a></li>' +
      '</ul></nav></div></footer>';
  }

  globalThis.COURSE = {
    brand: 'Kubernetes Labs',
    owner: 'Bishal Chapagain',
    site: 'https://bishalchapagain123.com.np',
    tagline: 'Learn Kubernetes by doing, right in your browser.',
    // The course home's search description (120-160 characters); the main site's /learn/ card reuses it.
    description: 'A free beginner Kubernetes course, from your first Pod to supply-chain security. Every lesson ends with a hands-on lab in a simulated cluster in your browser.',
    // Same as content/site.yml (profiles) on the main site.
    profiles: { linkedin: 'https://www.linkedin.com/in/bishal123/', github: 'https://github.com/bishalcpgn' },
    versions: 'Up to date with Kubernetes v1.37',
    tracks: [
      { id: 'start', title: 'Get started', blurb: 'What Kubernetes is for, and a cluster of your own.' },
      { id: 'core', title: 'Core concepts', blurb: 'The objects and kubectl habits you will use every day.' },
      { id: 'apps', title: 'Running real apps', blurb: 'Updates, configuration, storage, health, scheduling and debugging.' },
      { id: 'production', title: 'Production operations', blurb: 'Routing, packaging, monitoring and GitOps.' },
      { id: 'security', title: 'DevSecOps', blurb: 'Secure workloads and the supply chain, from build to runtime.' },
    ],
    /* Section 6 of the course: listed after the five lesson tracks in the sidebar and on the
       home page's learning path, numbered 6.1, 6.2, … */
    referenceTrack: { id: 'reference', title: 'Reference', blurb: 'Quick answers while you work, and where to go after the course.' },
    lessons: lessons,
    headerHtml: headerHtml,
    footerHtml: footerHtml,
    reference: [
      { id: 'cheatsheet', title: 'kubectl cheat sheet', file: 'reference/cheatsheet.html',
        summary: 'Every kubectl, Helm, Trivy, Cosign and Argo CD command used in the course, grouped by topic with a one-line explanation, and searchable from any page.' },
      { id: 'glossary', title: 'Glossary', file: 'reference/glossary.html',
        summary: 'Plain-language definitions of Kubernetes and DevSecOps terms, from Pod and Service to SBOM and admission control, each linked to the lesson that explains it.' },
      { id: 'next-steps', title: 'Next steps', file: 'reference/next-steps.html',
        summary: 'What to learn after this course: the topics it leaves out, the tools you will meet next, ways to keep practising, and a capstone project to build.' },
    ],
  };
})();
