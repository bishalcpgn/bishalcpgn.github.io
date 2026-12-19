# Authoring guide: lessons, labs and quizzes

This course teaches Kubernetes to **absolute beginners** with short lessons and hands-on labs that
run in the browser, and grows them into DevSecOps practitioners by the end. Lessons, the glossary and the cheatsheet together
hold everything; there is no separate handbook.

**Reference lesson:** `lessons/01-why-kubernetes.html` and `assets/labs/01-why-kubernetes.js`.
When in doubt, match it.

---

## 1. Principles

1. **Right-sized.** About 1,100–1,500 words per page, counting tables, quiz and takeaways
   (SVG text not counted). Four to six concept sections before "Before the lab". A lesson takes
   10–20 minutes including the lab.
2. **Beginner first.** Every term is defined in plain words the first time it appears, or it does
   not appear. A reader who finished the previous lessons, and nothing else, can follow every
   sentence. Internals (kernel namespaces, Raft, CRI, admission chains…) go in a
   `<details class="deep-dive">` or go to a reference page.
3. **Explanatory, never instructional.** Theory describes what things are, what happens and why.
   It does not give orders: no "Run…", "Use…", "Always…", "Never…", "Remember…", "Note that…",
   and no "you should". Lab task text is the one place for instructions.
4. **Short sentences.** Aim for an average of 12–18 words and at most four sentences per
   paragraph. One idea per paragraph. Active voice.
5. **One example, one comparison.** At most one `.example` box (the running online shop:
   storefront, checkout, payments) and at most one everyday comparison per lesson. No stacks of
   callouts.
6. **No filler sections.** No "Why it matters" boxes that repeat the section above, no history
   beyond one sentence, no lists of caveats. If a callout does not teach something new, cut it.
7. **One security note** (`callout security`) where it fits naturally, two sentences at most.
   It states a fact and its consequence, it does not lecture.
8. **Accurate.** Commands and output must be correct for Kubernetes v1.37 and the versions in
   `docs/engine.md` §2. Check every command against the simulator
   (`gjs dev/gjs/run.js sh '<cmd>' …`). Do not invent version facts; leave existing ones alone
   unless they are clearly wrong.

Voice: calm, precise, friendly. No hype, no filler ("simply", "just", "easy", "powerful"),
no emoji, no exclamation marks.

---

## 2. Lesson page skeleton

Files: `lessons/NN-slug.html` (NN = two-digit lesson number) and `assets/labs/NN-slug.js`.
The `data-lesson` id must match the id in `assets/js/course.js`. `site.js` reads the manifest and
adds the header, sidebar, breadcrumb, lesson meta line (lesson number, minutes, level, task count),
prev/next navigation and the "mark complete" control, so **do not
write any of those yourself**.

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pods: your first workload · Kubernetes Labs</title>
  <meta name="description" content="Run, inspect, debug and delete your first Pod.">
  <link rel="icon" href="../assets/img/favicon.svg" type="image/svg+xml">
  <link rel="preload" href="../assets/fonts/recursive.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="../assets/css/fonts.css">   <!-- Recursive, shared with the main site -->
  <link rel="stylesheet" href="../assets/css/tokens.css">
  <link rel="stylesheet" href="../assets/css/base.css">
  <link rel="stylesheet" href="../assets/css/lab.css">
  <script src="../assets/js/theme-init.js"></script>
</head>
<body data-lesson="pods">
  <main id="main" class="lesson">
    <header class="lesson-head">
      <h1>Pods: your first workload</h1>
      <!-- no lede paragraph: the goals list is the introduction -->
      <ul class="goals goals--learn">          <!-- label reads "In this lesson you will learn" -->
        <li>What a Pod is and why Kubernetes uses Pods</li>   <!-- topics, not verbs -->
        <li>How to read a Pod's status</li>
        <li>How a running Pod is inspected, seen live in the lab</li>
      </ul>
    </header>

    <section id="what-is-a-pod">            <!-- first section: the idea in plain words -->
      <h2>What a Pod is</h2>
      <p>…</p>
      <div class="example">…</div>           <!-- optional, at most one per lesson -->
      <dl class="key-terms">…</dl>           <!-- 3–6 terms new in this lesson -->
    </section>

    <!-- 3–5 more concept sections -->

    <section id="before-the-lab">
      <h2>Before the lab</h2>
      <p>The commands the lab uses, what each one does and how to read its output.</p>
    </section>

    <section id="lab" class="lab-card" data-lab="pods">
      <h2>Lab: run and inspect a Pod</h2>
      <p>One or two sentences: what the lab covers. Each task is checked automatically.</p>
    </section>

    <section id="quiz" class="quiz" data-quiz>
      <h2>Check your understanding</h2>
      <p class="quiz-intro">Five questions on the ideas in this lesson. Each answer comes with a short explanation.</p>
      <!-- 5 questions, see §3.7 -->
    </section>

    <section id="takeaways" class="takeaways">
      <h2>Key takeaways</h2>
      <ul><li>…</li></ul>                     <!-- 3–4 statements, not instructions -->
    </section>
  </main>
```

Rules: no inline `style="…"`, no inline `<script>` blocks, every `<h2>` section has a unique `id`,
a heading is never immediately followed by a code block (write one intro sentence first).

### Reference pages

`reference/*.html` use the same `<head>`, `<body data-page="reference" data-ref="cheatsheet">`
(the id from `COURSE.reference`), `<main id="main" class="reference">`, and only `course.js` and
`site.js` at the end (no lab).

They share the lesson layout. `dev/build-static.mjs` wraps them in `.page-layout` with the course
sidebar and adds `has-sidebar` to `<body>`, so the sidebar is visible on desktop and a drawer on
mobile. Reference is section 6 of the course: the sidebar lists `COURSE.reference` after the five
lesson tracks as `side-lesson` entries numbered 6.1, 6.2, … (title from `COURSE.referenceTrack`),
with the current page highlighted and its section links nested under it, and the home page's
learning path shows the same entries as track 6 (`#track-reference`). Every
`<section>` whose first child is an `<h2 id="…">` becomes an entry in the "On this page" list
(nested in the sidebar, and the right-hand rail above 1280px). `site.js` adds the breadcrumb
(Lessons / Reference) at the top of `.page-head`. A search box filters items:

```html
<header class="page-head">
  <h1>kubectl cheat sheet</h1>
  <p class="lede">…</p>
  <input type="search" class="filter" data-filter="#cheats" placeholder="Filter commands…" aria-label="Filter commands">
</header>
<div id="cheats">
  <section data-filter-group>
    <h2 id="pods">Pods</h2>
    <div class="table-wrap"><table class="cheats"><tbody>
      <tr data-filter-item><td><code>kubectl get pods -o wide</code></td><td>List Pods with their node and IP</td></tr>
    </tbody></table></div>
  </section>
</div>
<!-- glossary:        <dl class="glossary"><div data-filter-item id="pod"><dt>Pod</dt><dd>…</dd></div></dl> -->
<!-- troubleshooting: <article class="trouble" data-filter-item id="crashloopbackoff"><h2>CrashLoopBackOff</h2>
                        <p class="symptom">…</p><h3>Why it happens</h3>…<h3>How to fix it</h3>…</article> -->
```

`site.js` hides non-matching `[data-filter-item]` elements and any `[data-filter-group]` left
empty, and shows "No matches" when nothing matches.

---

## 3. Components

All components are plain HTML; `site.js` adds behaviour and `base.css` styles them.

### 3.1 Code

```html
<pre class="cmd"><code>kubectl get pods -o wide</code></pre>          <!-- something to type; shows a $ prompt and a copy button -->
<pre><code class="lang-yaml">apiVersion: v1
kind: Pod
…</code></pre>                                              <!-- file content; copy button -->
<pre class="output"><code>NAME   READY   STATUS    RESTARTS   AGE
web    1/1     Running   0          12s</code></pre>      <!-- sample output; no copy button -->
```

Keep commands ≤ 12 lines and YAML ≤ 25 lines. Escape `<`, `>` and `&` in code.

### 3.2 Callouts

```html
<aside class="callout tip"><p><strong>Tip.</strong> …</p></aside>
<aside class="callout note"><p><strong>Note.</strong> …</p></aside>
<aside class="callout warn"><p><strong>Watch out.</strong> …</p></aside>
<aside class="callout security"><p><strong>Security tip.</strong> …</p></aside>
```

At most three callouts per lesson.

### 3.3 Tabs (for example, per operating system)

```html
<div class="tabs" data-tabs="os">
  <section data-tab="macOS">…</section>
  <section data-tab="Linux">…</section>
  <section data-tab="Windows">…</section>
</div>
```

The `data-tabs` value is a memory key: pages that share it remember the learner's choice.

### 3.4 Stepper (a sequence, one step at a time)

```html
<div class="stepper" data-stepper>
  <section data-step="kubectl sends the request"><p>…</p></section>
  <section data-step="The API server stores it in etcd"><p>…</p></section>
</div>
```

### 3.5 Interactive diagram (click a part to learn about it)

```html
<figure class="diagram" data-hotspots>
  <svg viewBox="0 0 640 320" role="img" aria-labelledby="arch-title">
    <title id="arch-title">Control plane and worker nodes</title>
    <g class="hotspot" data-hotspot="api-server" tabindex="0" role="button" aria-label="API server">
      <rect x="20" y="20" width="160" height="56" rx="10"/>
      <text x="100" y="54">API server</text>
    </g>
    …
  </svg>
  <div class="hotspot-info" data-for="api-server" hidden>
    <h3>API server</h3><p>…</p>
  </div>
  <figcaption>Click a component to see what it does.</figcaption>
</figure>
```

SVG rules (they must work in light and dark themes): no hard-coded colours; shapes get their
look from `base.css` (`.diagram rect`, `.diagram .hotspot`, `.diagram text`, `.diagram line`,
`.diagram .muted`, `.diagram .accent`), or use `currentColor`. Keep text ≥ 13px at 640px width.

A static figure is the same without `data-hotspots` and hotspot groups.

### 3.6 Deep dive and tables

```html
<details class="deep-dive">
  <summary>Deeper: how the scheduler scores nodes</summary>
  <p>…</p>
</details>

<div class="table-wrap"><table>…</table></div>
```

### 3.7 Quiz

Five questions per lesson, three options each, exactly one correct, in this order of difficulty:
the core idea, a comparison, a scenario ("A Deployment wants 3 Pods. One is deleted…"), reading
real output (a `READY` or `STATUS` value), and one DevSecOps or troubleshooting question.
Options are short phrases without full stops, similar in length, with plausible wrong answers.
Each explanation is one or two sentences that teach why, shown once the right answer is found.

```html
<section id="quiz" class="quiz" data-quiz>
  <h2>Check your understanding</h2>
  <div class="q" data-answer="b">
    <p class="q-text">A Pod that belongs to a Deployment is deleted. What happens?</p>
    <ol class="q-options">
      <li data-option="a">The Pod is gone for good</li>
      <li data-option="b">A new Pod replaces it within seconds</li>
      <li data-option="c">The Deployment is deleted too</li>
    </ol>
    <p class="q-explain">The ReplicaSet sees 2 Pods where 3 are desired and creates a replacement.</p>
  </div>
  …
</section>
```

---

## 4. Labs

A lab is a JavaScript file in `assets/labs/NN-slug.js` that calls `KubeSim.defineLab`. It runs
in a simulated cluster (Minikube-like, already started unless you say otherwise).

```js
KubeSim.defineLab({
  id: 'pods',                       // = lesson id
  title: 'Your first Pod',
  intro: 'You are on a fresh Minikube cluster. Run a web server Pod and look inside it.',
  cluster: { nodes: 1, addons: [], cni: 'bridge', started: true },   // all optional
  files: {                          // optional, relative to /home/student
    'web-pod.yaml': 'apiVersion: v1\nkind: Pod\n…',
  },
  setup(env) {                      // optional: prepare state before the learner starts
    env.kubectl('create namespace shop');
    env.apply(`apiVersion: apps/v1
kind: Deployment
…`);
  },
  tasks: [
    {
      id: 'run',
      title: 'Run an nginx Pod',
      body: '<p>Create a Pod named <code>web</code> from the image <code>nginx:1.30</code>.</p>',
      hint: 'The command is <code>kubectl run</code>; pass the image with <code>--image</code>.',
      learn: '<p>The scheduler picks a node, and the kubelet there downloads the image and starts the container.</p>',
      solution: ['kubectl run web --image=nginx:1.30'],
      check: (env) => env.podReady('web'),
    },
    {
      id: 'logs',
      title: 'Read its logs',
      body: '<p>Print the logs of <code>web</code>.</p>',
      hint: '…',
      solution: ['kubectl logs web'],
      check: (env) => env.ran(/^kubectl\s+logs\s+(pod\/)?web\b/),
    },
  ],
  done: '<p>You ran, inspected and opened a shell in your first Pod.</p>',
});
```

Guidelines:

- **Clean, short tasks.** Title: 2–6 words. `body`: one sentence with the exact names, images and
  numbers. `hint`: one sentence, may name the command. `learn` ("What happens"): two or three
  plain sentences on what the command did inside the cluster, no jargon that the lesson has not
  defined. `intro`: one sentence. `done`: one sentence.
- **4–7 tasks** that tell a small story and build on each other. Start with an easy orientation
  task. Each title is an action (≤ 50 characters). Each body states the exact goal (names, images,
  numbers) in 1–3 sentences of HTML. Hints nudge without giving the answer away.
- **Prefer state checks** (`env.get`, `env.podReady`, …) over command checks. Use `env.ran()` only
  for tasks that are about observing (logs, describe, get). Make regexes tolerant: allow `po`,
  `pod/`, extra flags, `-n` in any position, and the `k` alias where reasonable.
- `solution` is an array of exact commands that, run in order on a fresh lab, pass the check.
  Every lab is auto-tested by running its solutions (`gjs dev/gjs/run.js labs`). For multi-line
  files use a heredoc: `"cat <<'EOF' > web.yaml\n…\nEOF"` as one array item.
- Use only the commands in §5 and the images in §6. Pick realistic names (`web`, `api`, `db`,
  `shop` namespace). Do not depend on exact random suffixes.
- Long waits are bad: no task should need more than ~60 s of simulated time.
- Commands typed inside sub-shells (`kubectl exec -it … -- sh`, `minikube ssh`) are recorded in the
  history too, so `env.ran()` and `env.output()` see them.
- `autotest` keeps going when a solution command exits non-zero, so a solution may include a command
  that is meant to fail (for example, showing that kubectl cannot reach a stopped cluster).

The `env` passed to `check` and `setup`:

| Call | Returns |
|---|---|
| `env.get(kind, name, ns = 'default')` | object or `null` (kind accepts `pod`, `pods`, `po`, `Deployment`, …) |
| `env.list(kind, ns = 'default', labelSelector?)` | array (`ns = '*'` for all namespaces) |
| `env.podReady(name, ns)` | the Pod exists, is Running and Ready |
| `env.ready(kind, name, ns)` | Deployment/StatefulSet/DaemonSet fully available, Job complete, Pod ready |
| `env.pods(labelSelector, ns)` | Pods matching a selector (non-terminating) |
| `env.ran(regexOrString)` | any command in the history matches (trimmed input) |
| `env.ranOk(regexOrString)` | …and exited with code 0 |
| `env.output(regexOrString)` | any command output contains it |
| `env.file(path)` | content of a learner file (`~/` relative) or `null` |
| `env.containerFile(pod, path, ns, container?)` | file content inside a running container, or `null` |
| `env.events(ns)` | Event objects |
| `env.world.commandLog` | every command run in any terminal or sub-shell (each part of a pipeline or `&&` list on its own), in the order they finished: `{ text, argv, argvText, code, where, host, terminal, at }`; `code` is its exit code, `where` is `host`, `container` or `node` |
| `env.cluster`, `env.world` | escape hatches (see `docs/engine.md`) |
| setup only: `env.kubectl(cmd)`, `env.sh(cmd)` | runs silently, returns `{ code, out }` |
| setup only: `env.apply(yaml)` | applies manifests (objects become ready before the learner starts) |
| setup only: `env.writeFile(path, text)` | writes a learner file |

---

## 5. Supported commands

**kubectl**: get, describe, create (deployment, namespace, configmap, secret generic|tls|docker-registry,
service clusterip|nodeport|loadbalancer, serviceaccount, role, clusterrole, rolebinding,
clusterrolebinding, job, cronjob, quota, ingress, token, `-f`), apply (`-f` file|dir|URL|`-`,
`--server-side --force-conflicts`), diff, replace, edit, patch, delete, run (`--rm -it`, `--restart`,
`--env`, `--labels`, `--port`, `--expose`, `--command --`, `--dry-run=client -o yaml`), expose, scale,
autoscale, set (image|env|resources|serviceaccount), rollout (status|history|undo|restart|pause|resume),
label, annotate, taint, cordon, uncordon, drain, logs, exec, cp, port-forward, top, auth (can-i, whoami),
config (view, get-contexts, current-context, use-context, set-context), explain, api-resources,
api-versions, version, cluster-info, events, wait, get --raw. Global flags `-n`, `-A`, `-l`, `-o`,
`--context`, `--as`, `--as-group`.

**Shell built-ins**: ls, cd, pwd, cat, echo, printf, touch, mkdir, rm, cp, mv, head, tail, wc, grep
(also `-A`/`-B`/`-C` context), sort, uniq, cut, tr, sed (s///, -i, -n), awk (`{print $N}`), xargs,
tee, tree, base64, jq (basic paths, `-r`, `.items[]`, `length`, `keys`, `select`), date, sleep, seq,
which, whoami, id, hostname, uname, env, export, unset, alias, history, clear, help, exit, true,
false, watch, nano/vi/vim (simple editor), curl (also `-s`, `-i`, `-G --data-urlencode`), wget, nc,
nslookup, dig, ping. Inside containers (depending on the image): sh/bash, ls, cat, echo, env, id,
whoami, hostname, ps, touch, rm, mkdir, df, mount, wget/curl, nc, nslookup, redis-cli (redis images),
apt/apk (prints realistic output), exit.

**Tools**: minikube, docker, helm, trivy, cosign, kyverno, argocd, git, plus falco (as a Helm chart,
read its alerts with `kubectl logs`). git: clone, status, add, commit (`-m`, `-am`), push,
log `--oneline`, diff, remote `-v`; `https://github.com/student/gitops-demo.git` is the learner's
own repo and accepts pushes. `docker push` to `ghcr.io/student/…` needs `docker login ghcr.io`
first; `ttl.sh` and `localhost:5000` take pushes without a login. Keyless cosign signatures carry
the identity `student@example.com` and the issuer `https://github.com/login/oauth`. Remote URLs
that work: the Gateway API v1.7.0 `standard-install.yaml`, the Argo CD v3.6.4 `install.yaml`, the
metrics-server `components.yaml`, the Helm repos in `docs/engine.md` §6, and
`https://github.com/argoproj/argocd-example-apps.git`.

If a lab needs something that is not listed, design the task differently, or note it in your
report so it can be added. Do not edit engine files.

---

## 6. Images available in labs

nginx (1.16–1.31, 1.16.0, 1.29.8, 1.30.8, 1.31.10, latest = mainline 1.31, stable = 1.30, alpine,
1.29-alpine to 1.31-alpine; old branches keep their end-of-life Debian or Alpine base), nginx/nginx-unprivileged
(1.27 to 1.31, -alpine variants, stable, mainline, latest; the archived nginxinc/ name still resolves),
busybox (1.36, 1.37, 1.38, latest), alpine (3.20–3.25, latest), ubuntu (22.04, 24.04, latest),
curlimages/curl (8.23.0, 8.17.0, latest), nicolaka/netshoot (latest), redis (7, 7.4, 8, -alpine, latest),
postgres (15 to 19, -alpine, latest), mysql (8.4, 9), httpd (2.4), hashicorp/http-echo (1.0, latest),
registry.k8s.io/hpa-example (latest), gcr.io/google-samples/hello-app (1.0, 2.0),
ghcr.io/stefanprodan/podinfo (6.15.0, 6.9.2, latest), python (3.12 to 3.15, -slim), fluent/fluent-bit (5.1),
registry.k8s.io/kubectl (v1.37.3; kubectl only, no shell), bitnami/kubectl (latest). The authoritative list
is the `register(...)` calls in `assets/js/sim/images.js`. Anything else fails
to pull, exactly like a typo would (useful for debugging tasks: `nginx:1.277`, `ngnix`).

---

## 7. Site behaviour (`site.js`) and progress

- `globalThis.COURSE` (`assets/js/course.js`) is the single source of truth for tracks, lessons,
  order, minutes, level and summary (the page description), and for the reference pages
  (`reference`, shown as section 6 using `referenceTrack`).
- Progress is stored in `localStorage` under `k8s-course:v1` and exposed as
  `KubeCourse.progress = { get(lessonId), all(), markVisited(id), taskDone(id, taskId),
  labDone(id), quizAnswered(id, qIndex, correct), markComplete(id, done = true), reset() }`.
  A lesson counts as complete when its lab is done or the learner marks it complete.
- Theme: `data-theme="light" | "dark"` on `<html>`, default from `prefers-color-scheme`, toggle in
  the header, stored in `localStorage` under `theme`, the same key the main site uses. `theme-init.js` applies it before paint.

---

## 8. Checklist before you finish a lesson

- [ ] About 1,100–1,500 words; no lede; goals are topics with `goals--learn`; every section has an `id`.
- [ ] No instructions in the theory; every term defined; at most one example and one comparison.
- [ ] A "Before the lab" section explains the lab's commands and their output.
- [ ] Every lab task has a short body, hint and `learn` note; every `solution` passes
      `gjs dev/gjs/run.js labs NN-slug`.
- [ ] Five quiz questions with explanations; three or four key takeaways.
- [ ] Commands and output are correct for Kubernetes v1.37.
- [ ] The page uses only the skeleton and components above.
