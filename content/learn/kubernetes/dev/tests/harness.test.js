test('loader creates the shared registries', async (t) => {
  t.ok(KubeSim.commands && typeof KubeSim.commands.register === 'function', 'commands registry');
  t.ok(KubeSim.remote && typeof KubeSim.remote.fetch === 'function', 'remote registry');
  t.ok(Array.isArray(KubeSim.clusterHooks), 'cluster hooks');
  t.equal(globalThis.COURSE.lessons.length, 28, 'course has 28 lessons');
  t.equal(globalThis.COURSE.lessons[3].file, 'lessons/04-pods.html', 'lesson file names');
  KubeSim.remote.register('https://example.test/a.yaml', () => 'kind: X');
  t.equal(KubeSim.remote.fetch('https://example.test/a.yaml'), 'kind: X', 'remote fetch');
});
