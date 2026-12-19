/* Fixture lab for dev/tests/shell.test.js: exercises startLab/autotest with shell-only tasks
 * (files, setup, heredocs, background jobs that need simulated time). */
KubeSim.defineLab({
  id: 'fixture-shell',
  title: 'Shell fixture lab',
  intro: 'A lab that only needs the shell.',
  cluster: { nodes: 1 },
  files: { 'notes.txt': 'kubernetes\nlabs\n' },
  setup(env) {
    env.writeFile('app/config.yaml', 'replicas: 1\n');
    env.sh('mkdir -p logs && echo setup > logs/setup.txt');
  },
  tasks: [
    {
      id: 'read', title: 'Read the notes',
      body: '<p>Print <code>notes.txt</code>.</p>', hint: 'Use cat.',
      solution: ['cat notes.txt'],
      check: (env) => env.ran(/^cat\s+(\.\/)?notes\.txt\b/),
    },
    {
      id: 'edit', title: 'Set replicas to 3',
      body: '<p>Change <code>app/config.yaml</code>.</p>', hint: 'sed -i works.',
      solution: ["sed -i 's/replicas: 1/replicas: 3/' app/config.yaml"],
      check: (env) => /replicas: 3/.test(env.file('app/config.yaml') || ''),
    },
    {
      id: 'heredoc', title: 'Write a file with a heredoc',
      body: '<p>Create <code>logs/run.log</code>.</p>', hint: 'cat <<EOF',
      solution: ["cat <<'EOF' > logs/run.log\nstarted $HOME\nEOF"],
      check: (env) => env.file('logs/run.log') === 'started $HOME\n',
    },
    {
      id: 'later', title: 'Finish a background job',
      body: '<p>Run a job that writes <code>logs/done.txt</code> after 3 seconds.</p>', hint: 'Use &.',
      solution: ['(sleep 3; echo done > logs/done.txt) &'],
      check: (env) => env.file('logs/done.txt') === 'done\n',
    },
  ],
  done: '<p>Done.</p>',
});
