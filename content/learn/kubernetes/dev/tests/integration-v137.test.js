/* integration-v137.test.js (owner: lead). Cross-area checks added while integrating the
   Kubernetes v1.37 edition: the simulated clock, the nginx binary inside nginx images,
   image bases that follow the nginx branch, Trivy package versions that match the image,
   and minikube docker-env on containerd. */

async function integRun(t, w, cmds) {
  const out = [];
  for (const c of cmds) {
    if (typeof c === 'number') { t.tick(w, c); continue; }
    out.push(await t.sh(w, c));
  }
  return out;
}

test('integration: the simulated clock is not older than the tool releases it prints', async (t) => {
  const w = t.world();
  const [d] = await integRun(t, w, ['date -u +%Y-%m-%d']);
  // Docker 29.10.1 (2026-11-24), Kubernetes v1.37.3 (2026-11-25) and Traefik chart 43.1.0 (2026-12-04)
  // are all released before "today" in the simulator.
  t.ok(d.out.trim() >= '2026-12-04', 'simulated date ' + d.out.trim() + ' is after the newest release used');
});

test('integration: nginx images ship the nginx binary; other images do not', async (t) => {
  const w = t.world();
  const [, , , v, tt, va, vb] = await integRun(t, w, [
    'kubectl run web --image=nginx:1.30',
    'kubectl run alp --image=nginx:1.30-alpine',
    'kubectl run box --image=busybox:1.37 -- sleep 3600',
    15000,
    'kubectl exec web -- nginx -v',
    'kubectl exec web -- nginx -t',
    'kubectl exec alp -- nginx -V',
    'kubectl exec box -- nginx -v',
  ]);
  t.match(v.out, /nginx version: nginx\/1\.30\.\d+/);
  t.match(tt.out, /syntax is ok/);
  t.match(tt.out, /test is successful/);
  t.match(va.out, /built by gcc 15\.2\.0 \(Alpine/);
  t.match(vb.out, /executable file not found in \$PATH/);
});

test('integration: old nginx tags keep their end-of-life base, new tags use trixie and Alpine 3.24', async (t) => {
  const w = t.world();
  const [, , , o21, o30, a30] = await integRun(t, w, [
    'kubectl run old --image=nginx:1.21',
    'kubectl run new --image=nginx:1.30',
    'kubectl run alp --image=nginx:1.30-alpine',
    15000,
  ].concat(['kubectl exec old -- cat /etc/os-release', 'kubectl exec new -- cat /etc/os-release', 'kubectl exec alp -- cat /etc/alpine-release']));
  t.match(o21.out, /Debian GNU\/Linux 11 \(bullseye\)/);
  t.match(o30.out, /Debian GNU\/Linux 13 \(trixie\)/);
  t.match(a30.out, /^3\.24\.\d+/m);
});

test('integration: Trivy SBOM lists the nginx package version of the scanned image', async (t) => {
  const w = t.world();
  const [, a, , b] = await integRun(t, w, [
    'trivy image -q --format cyclonedx -o new.json nginx:1.30',
    'grep -A1 \'"name": "nginx",\' new.json',
    'trivy image -q --format cyclonedx -o old.json nginx:1.21',
    'grep -A1 \'"name": "nginx",\' old.json',
  ]);
  t.match(a.out, /"version": "1\.30\.\d+-1~trixie"/);
  t.match(b.out, /"version": "1\.21\.6-1~bullseye"/);
});

test('integration: minikube docker-env on containerd warns that it is experimental', async (t) => {
  const w = t.world();
  const [e] = await integRun(t, w, ['minikube docker-env']);
  t.match(e.out, /Using the docker-env command with the containerd runtime is a highly experimental feature/);
  t.match(e.out, /export DOCKER_HOST="ssh:\/\/docker@127\.0\.0\.1:\d+"/);
});
