/* Lab for lesson 04, "Pods: your first workload": run, inspect, enter and delete a Pod. */
(function () {
  'use strict';

  // A kubectl (or k) command line that contains every pattern, in any order.
  function kubectl() {
    var parts = Array.prototype.slice.call(arguments);
    return new RegExp('^(?:kubectl|k)\\s' + parts.map(function (p) { return '(?=.*' + p.source + ')'; }).join(''));
  }

  KubeSim.defineLab({
    id: 'pods',
    title: 'Your first Pod',
    intro: 'A fresh Minikube cluster with no Pods of your own yet.',
    tasks: [
      {
        id: 'run',
        title: 'Run an nginx Pod',
        body: '<p>Create a Pod named <code>web</code> from the image <code>nginx:1.30</code> and wait until it is <code>Running</code>.</p>',
        hint: 'Use <code>kubectl run</code> with <code>--image</code>, then check with <code>kubectl get pods</code>.',
        learn: "<p>The API server stored the Pod, the scheduler placed it on <code>minikube</code> and the kubelet downloaded the image and started the container. Right after creation <code>kubectl get pods</code> shows <code>Pending</code> and <code>0/1</code>; a few seconds later it shows <code>Running</code> and <code>1/1</code>.</p>",
        solution: ['kubectl run web --image=nginx:1.30', 'kubectl get pods'],
        check: function (env) {
          return env.podReady('web');
        },
      },
      {
        id: 'wide',
        title: 'Find its IP address and node',
        body: '<p>List <code>web</code> with the wide output format.</p>',
        hint: 'Add <code>-o wide</code> to <code>kubectl get pod</code>.',
        learn: "<p>The wide format adds the <code>IP</code> and <code>NODE</code> columns. The IP, such as <code>10.244.0.5</code>, belongs to the Pod and is shared by all its containers. A replacement Pod would get a different IP.</p>",
        solution: ['kubectl get pod web -o wide'],
        check: function (env) {
          return env.ran(kubectl(/\bget\s+(po|pods?)\b/, /(-o|--output)[=\s]*wide\b/));
        },
      },
      {
        id: 'describe',
        title: 'Read its events',
        body: '<p>Describe <code>web</code> and read the Events at the bottom.</p>',
        hint: 'Run <code>kubectl describe pod web</code>; the <code>From</code> column names each component.',
        learn: "<p>The Events table is the Pod's timeline, oldest first. <code>default-scheduler</code> recorded <code>Scheduled</code>, then the <code>kubelet</code> recorded <code>Pulling</code>, <code>Pulled</code>, <code>Created</code> and <code>Started</code>. For a stuck Pod, the last events usually name the problem.</p>",
        solution: ['kubectl describe pod web'],
        check: function (env) {
          return env.ran(kubectl(/\bdescribe\s+(po|pods?)(\s+|\/)web\b/));
        },
      },
      {
        id: 'exec',
        title: 'Look inside the container',
        body: '<p>Open a shell in <code>web</code>, print <code>/usr/share/nginx/html/index.html</code>, run <code>curl localhost</code>, then <code>exit</code>.</p>',
        hint: '<code>kubectl exec -it web -- sh</code> opens the shell; everything after <code>--</code> runs in the container.',
        learn: "<p>The shell runs inside the nginx container, so the prompt changes to <code>#</code>. The file and the <code>curl</code> answer are the same \"Welcome to nginx!\" page, because <code>localhost</code> inside the Pod reaches the web server directly.</p>",
        solution: ['kubectl exec -it web -- sh', 'cat /usr/share/nginx/html/index.html', 'curl -s localhost', 'exit'],
        check: function (env) {
          return env.ran(kubectl(/\bexec\b/, /\bweb\b/)) && env.output(/Welcome to nginx!/);
        },
      },
      {
        id: 'logs',
        title: 'Find your request in the logs',
        body: '<p>Print the logs of <code>web</code>.</p>',
        hint: 'The command is <code>kubectl logs</code> followed by the Pod name.',
        learn: "<p>Containers write their logs to standard output, and the runtime keeps them. nginx prints its startup messages first. The last line is the access log entry for the <code>curl</code> request: <code>\"GET / HTTP/1.1\" 200</code> from <code>127.0.0.1</code>, the Pod itself.</p>",
        solution: ['kubectl logs web'],
        check: function (env) {
          return env.ran(kubectl(/\blogs\b/, /\bweb\b/));
        },
      },
      {
        id: 'delete',
        title: 'Delete the Pod',
        body: '<p>Delete <code>web</code>, then list the Pods again.</p>',
        hint: 'Use <code>kubectl delete pod</code> with the name.',
        learn: "<p>The kubelet stopped the container and the Pod was removed. The next list prints <code>No resources found in default namespace.</code>: <code>web</code> was a bare Pod, so no controller created a replacement.</p>",
        solution: ['kubectl delete pod web', 'kubectl get pods'],
        check: function (env) {
          return env.get('pod', 'web') === null;
        },
      },
    ],
    done: '<p>Done. You inspected a Pod from the outside in and saw that a deleted bare Pod stays deleted.</p>',
  });
})();
