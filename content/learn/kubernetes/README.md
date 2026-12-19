# Kubernetes Labs

A free, hands-on Kubernetes course with a **DevSecOps** focus. 28 short lessons take you from
"what is a container orchestrator?" to securing a production cluster, and every lesson has an
**in-browser lab**: press **Start lab**, get a realistic terminal connected to a simulated
Minikube cluster, and complete real tasks with `kubectl`, `helm`, `trivy`, `cosign`, `kyverno`,
`argocd` and more. Nothing to install while you learn; the same commands work on a real cluster.

🔗 **Live site:** https://bishalchapagain123.com.np/learn/kubernetes/

Static HTML, CSS and JavaScript, built and deployed with the main site.

## What is inside

| Track | Lessons |
|---|---|
| **Get started** | Why Kubernetes? · Set up your lab |
| **Core concepts** | How a cluster works · Pods · Deployments · Services · Declarative YAML · Namespaces and labels |
| **Running real apps** | Rolling updates · ConfigMaps and Secrets · Storage · Probes and autoscaling · Resources and quotas · Scheduling · StatefulSets, DaemonSets and Jobs · Debugging |
| **Production operations** | Gateway API · Helm · Prometheus · GitOps with Argo CD |
| **DevSecOps** | Security fundamentals · Trivy · Pod Security Standards · RBAC · Network policies · Kyverno · Signing and SBOMs · Falco |

Each lesson takes 10–20 minutes: beginner-friendly theory, a hands-on lab with automatic checks,
hints and solutions, a five-question quiz and key takeaways. Progress is saved in your browser.
Commands, errors and terms are collected in the reference pages in [`reference/`](reference/).

## Working on the course

Setup, preview, the folder layout, tests and publishing are in the [site guide](../../../docs/guide.md#5-courses-learn).
How to write lessons and labs: [`docs/authoring.md`](docs/authoring.md). How the simulator works:
[`docs/engine.md`](docs/engine.md).

Quick test run, from this folder:

```bash
node dev/run.cjs tests && node dev/run.cjs labs
```

## License

Released under the **Creative Commons Attribution 4.0 International** license
(see [LICENSE](LICENSE)). Copyright (c) 2026 Bishal Chapagain
