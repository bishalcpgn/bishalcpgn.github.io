/* Lab 28: Runtime security with Falco. See docs/authoring.md §4. */
(function () {
  'use strict';

  var LOGS_CMD = 'kubectl logs -n falco -l app.kubernetes.io/name=falco -c falco';

  var CUSTOM_RULES = [
    '# Helm values: the chart writes each customRules entry to /etc/falco/rules.d/',
    'customRules:',
    '  download-tools.yaml: |-',
    '    - rule: Download Tool in Container',
    '      desc: curl or wget ran inside a container, often the first step to fetch attack tools',
    '      condition: spawned_process and container and proc.name in (curl, wget)',
    '      output: Download tool run in container (user=%user.name command=%proc.cmdline pod=%k8s.pod.name ns=%k8s.ns.name image=%container.image.repository)',
    '      priority: WARNING',
    '      tags: [container, network, mitre_command_and_control]',
    '',
  ].join('\n');

  var FALCO_LOGS = /\b(kubectl|k)\s+logs\b(?=.*\bfalco\b)/;
  var TTY_EXEC = /\bexec\b(?=.*\s(-it|-ti|-t|--tty)\b)(?=.*\bvictim\b)/;
  var SHADOW_READ = /^(?!.*\blogs\b).*\/etc\/shadow\b/;
  var API_CALL = /^(?!.*\blogs\b).*\b(curl|wget)\b.*\bkubernetes\.default/;
  var UPGRADE = /\bhelm\s+upgrade\b(?=.*\bfalco\b)(?=.*(\s-f\s*|--values[= ]?\s*)\S*custom-rules\.yaml)/;
  var DOWNLOAD = /^(?!.*\blogs\b)(?!.*kubernetes\.default).*\b(curl|wget)\b/;

  // True when commands matching each regex ran in this order (one line may hold several).
  function ranInOrder(env, regexes) {
    var log = (env.world && env.world.commandLog) || [];
    var at = 0;
    for (var i = 0; i < regexes.length; i++) {
      var found = -1;
      for (var j = at; j < log.length; j++) {
        if (regexes[i].test(log[j].text) || regexes[i].test(log[j].argvText)) { found = j; break; }
      }
      if (found < 0) return false;
      at = found + 1;
    }
    return true;
  }

  function falcoReady(env) {
    var sets = env.list('daemonset', 'falco');
    return sets.length > 0 && sets.every(function (ds) { return env.ready('daemonset', ds.metadata.name, 'falco'); });
  }

  KubeSim.defineLab({
    id: 'runtime-falco',
    title: 'Catch an intruder with Falco',
    intro: "Falco is not installed yet; install it, then play the attacker against an ordinary nginx Pod and find each step in Falco's logs.",
    files: { 'custom-rules.yaml': CUSTOM_RULES },
    tasks: [
      {
        id: 'install',
        title: "Install Falco with Helm",
        body: "<p>Add the repository <code>https://falcosecurity.github.io/charts</code> as <code>falcosecurity</code>, then install <code>falcosecurity/falco</code> as release <code>falco</code> in a new <code>falco</code> namespace with <code>driver.kind=modern_ebpf</code> and <code>tty=true</code>, and wait until its DaemonSet is ready.</p>",
        hint: "Give each value its own <code>--set</code>, and add <code>--wait</code> so Helm waits for the Pods.",
        learn: "<p>Helm creates a DaemonSet, so one Falco Pod runs on each node. Its eBPF probe starts watching system calls from every container. <code>kubectl get daemonset -n falco</code> shows <code>READY 1</code> on this one-node cluster.</p>",
        solution: [
          'helm repo add falcosecurity https://falcosecurity.github.io/charts',
          'helm install falco falcosecurity/falco -n falco --create-namespace --set driver.kind=modern_ebpf --set tty=true --wait',
        ],
        check: falcoReady,
      },
      {
        id: 'victim',
        title: "Start a victim Pod",
        body: "<p>Run a Pod named <code>victim</code> from <code>nginx:1.30</code>.</p>",
        hint: "One <code>kubectl run</code> command is enough.",
        learn: "<p>This is an ordinary web server with nothing installed for Falco. Falco watches it anyway, because the container's system calls pass through the node's kernel.</p>",
        solution: ['kubectl run victim --image=nginx:1.30'],
        check: function (env) { return env.podReady('victim'); },
      },
      {
        id: 'shell',
        title: "Open a shell, find the alert",
        body: "<p>Run <code>kubectl exec -it victim -- sh -c \"id; hostname\"</code>, then search Falco's logs for the shell alert.</p>",
        hint: "Read the <code>falco</code> container with <code>kubectl logs -n falco -l app.kubernetes.io/name=falco -c falco</code> and pipe it through <code>grep -i shell</code>.",
        learn: "<p>The shell prints <code>uid=0(root)</code> and the hostname <code>victim</code>. Falco saw a shell start with a terminal attached and logged <code>Notice A shell was spawned in a container with an attached terminal</code>, with <code>container_name=victim</code>.</p>",
        solution: ['kubectl exec -it victim -- sh -c "id; hostname"', LOGS_CMD + ' | grep -i shell'],
        check: function (env) { return ranInOrder(env, [TTY_EXEC, FALCO_LOGS]); },
      },
      {
        id: 'shadow',
        title: "Read a sensitive file",
        body: "<p>Read <code>/etc/shadow</code> inside <code>victim</code>, then search Falco's logs for <code>shadow</code>.</p>",
        hint: "Run <code>cat</code> through <code>kubectl exec victim --</code>, then pipe the Falco logs through <code>grep -i shadow</code>.",
        learn: "<p><code>/etc/shadow</code> holds password hashes. Opening it is an <code>openat</code> system call, so Falco logged <code>Warning Sensitive file opened for reading by non-trusted program</code> with <code>file=/etc/shadow</code> and <code>process=cat</code>.</p>",
        solution: ['kubectl exec victim -- cat /etc/shadow', LOGS_CMD + ' | grep -i shadow'],
        check: function (env) { return ranInOrder(env, [SHADOW_READ, FALCO_LOGS]); },
      },
      {
        id: 'api',
        title: "Call the API from the Pod",
        body: "<p>From <code>victim</code>, run <code>curl -sk https://kubernetes.default.svc/version</code>, then search Falco's logs for <code>k8s api</code>.</p>",
        hint: "Run curl through <code>kubectl exec victim --</code>, then pipe the Falco logs through <code>grep -i \"k8s api\"</code>.",
        learn: "<p>The API server answers with its version, <code>v1.37</code>. Falco saw a <code>connect</code> call to the API server's address on port 443 and logged <code>Unexpected connection to K8s API Server from container</code>.</p>",
        solution: ['kubectl exec victim -- curl -sk https://kubernetes.default.svc/version', LOGS_CMD + ' | grep -i "k8s api"'],
        check: function (env) { return ranInOrder(env, [API_CALL, FALCO_LOGS]); },
      },
      {
        id: 'custom-rule',
        title: "Load and trigger a custom rule",
        body: "<p>Load the Helm values file <code>custom-rules.yaml</code> with <code>helm upgrade</code> while keeping the earlier values, then run <code>curl -s http://example.com</code> in <code>victim</code> and search Falco's logs for <code>download</code>.</p>",
        hint: "<code>helm upgrade falco falcosecurity/falco -n falco</code> takes <code>--reuse-values</code>, <code>-f &lt;file&gt;</code> and <code>--wait</code>.",
        learn: "<p>The chart writes the rule to <code>/etc/falco/rules.d/download-tools.yaml</code> and restarts Falco, which reports <code>schema validation: ok</code>. The curl command then matches the new rule, and Falco logs <code>Warning Download tool run in container</code> with the command, Pod and namespace.</p>",
        solution: [
          'cat custom-rules.yaml',
          'helm upgrade falco falcosecurity/falco -n falco --reuse-values -f custom-rules.yaml --wait',
          'kubectl exec victim -- curl -s http://example.com',
          LOGS_CMD + ' | grep -i download',
        ],
        check: function (env) { return env.ranOk(UPGRADE) && ranInOrder(env, [UPGRADE, DOWNLOAD, FALCO_LOGS]); },
      },
    ],
    done: "<p>You installed Falco, caught a shell, a password-file read and an API call from inside a container, and added a rule of your own.</p>",
  });
})();
