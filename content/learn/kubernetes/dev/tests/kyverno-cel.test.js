/* Tests for the CEL evaluator (assets/js/sim/cel.js) that backs Kyverno's policies.kyverno.io/v1 types. */

function celv(src, b, o) { var C = KubeSim.cel; return C.toJS(C.evaluate(src, b || {}, o)); }
function celerr(src, b) { try { KubeSim.cel.evaluate(src, b || {}); } catch (e) { return e.message; } return null; }

var POD = {
  kind: 'Pod',
  metadata: { name: 'web', labels: { app: 'web', env: 'prod' } },
  spec: { containers: [
    { name: 'a', image: 'nginx:1.27', resources: { limits: { cpu: '250m', memory: '128Mi' } }, ports: [{ containerPort: 80 }] },
    { name: 'b', image: 'ghcr.io/x/y:latest' },
  ] },
};

test('cel: literals, lists, maps and conversions', async (t) => {
  t.equal(celv('1 + 2 * 3'), 7, 'precedence');
  t.equal(celv('(1 + 2) * 3'), 9, 'parens');
  t.equal(celv('7 / 2'), 3, 'int division');
  t.equal(celv('-7 % 3'), -1, 'modulus');
  t.equal(celv('1.5 + 2.0'), 3.5, 'double');
  t.equal(celv('3u + 4u'), 7, 'uint');
  t.equal(celv('0x10'), 16, 'hex');
  t.equal(celv('"a" + \'b\''), 'ab', 'string concat, both quotes');
  t.equal(celv('"""multi\nline"""'), 'multi\nline', 'triple quotes');
  t.equal(celv('r"\\d+"'), '\\d+', 'raw string');
  t.equal(celv('"tab\\there"'), 'tab\there', 'escape');
  t.equal(celv('[1, 2] + [3]'), [1, 2, 3], 'list concat');
  t.equal(celv('{"a": 1, "b": [true, null]}'), { a: 1, b: [true, null] }, 'map literal');
  t.equal(celv('[1, 2, 3][1]'), 2, 'index');
  t.equal(celv('{"k": "v"}.k'), 'v', 'member access');
  t.equal(celv('{"k": "v"}["k"]'), 'v', 'map index');
  t.equal(celv('int("42") + int(3.9)'), 45, 'int conversions');
  t.equal(celv('double(1) / 4.0'), 0.25, 'double conversion');
  t.equal(celv('string(12) + string(true) + string(1.5)'), '12true1.5', 'string conversions');
  t.equal(celv('bool("true") && !bool("F")'), true, 'bool conversions');
  t.equal(celv('type(1) == int && type("") == string && type([]) == list'), true, 'type()');
  t.equal(celv('size("héllo") + size([1, 2]) + size({"a": 1})'), 8, 'size');
  t.equal(celv('[1, 2, 3].size()'), 3, 'size as method');
});

test('cel: operators, in, ternary and short-circuit logic', async (t) => {
  t.equal(celv('1 < 2 && 2 <= 2 && 3 > 2 && 3 >= 3 && 1 != 2 && 1 == 1'), true, 'comparisons');
  t.equal(celv('1 == 1.0 && 1 < 1.5'), true, 'int and double compare');
  t.equal(celv('"a" < "b"'), true, 'string compare');
  t.equal(celv('[1, [2]] == [1, [2]] && {"a": 1} == {"a": 1}'), true, 'deep equality');
  t.equal(celv('1 == "1"'), false, 'different types are not equal');
  t.equal(celv('2 in [1, 2, 3] && !(4 in [1, 2, 3])'), true, 'in list');
  t.equal(celv('"app" in object.metadata.labels', { object: POD }), true, 'in map keys');
  t.equal(celv('"x" in []'), false, 'in empty list');
  t.equal(celv('true ? "y" : "n"'), 'y', 'ternary');
  t.equal(celv('1 > 2 ? "y" : 1 > 0 ? "m" : "n"'), 'm', 'nested ternary');
  t.equal(celv('false && (1 / 0 == 1)'), false, '&& absorbs the error when the left is false');
  t.equal(celv('(1 / 0 == 1) && false'), false, '&& absorbs the error when the right is false');
  t.equal(celv('true || (1 / 0 == 1)'), true, '|| absorbs when the left is true');
  t.equal(celv('(1 / 0 == 1) || true'), true, '|| absorbs when the right is true');
  t.equal(celerr('(1 / 0 == 1) && true'), 'division by zero', '&& keeps the error otherwise');
  t.equal(celerr('(1 / 0 == 1) || false'), 'division by zero', '|| keeps the error otherwise');
  t.equal(celv('!false'), true, 'not');
  t.equal(celv('-(2 + 3)'), -5, 'unary minus');
});

test('cel: field access, has() and optional values', async (t) => {
  var b = { object: POD };
  t.equal(celv('object.metadata.name', b), 'web', 'select');
  t.equal(celv('object.spec.containers[0].image', b), 'nginx:1.27', 'select and index');
  t.equal(celv('has(object.metadata.labels)', b), true, 'has present');
  t.equal(celv('has(object.metadata.annotations)', b), false, 'has absent');
  t.equal(celv('has(object.spec.containers[1].resources)', b), false, 'has on an element');
  t.equal(celerr('has(object.status.phase)', b), 'no such key: status', 'has on a missing parent is an error');
  t.equal(celv('object.metadata.?annotations.orValue({})', b), {}, 'optional absent, orValue');
  t.equal(celv('object.metadata.?labels.app.orValue("none")', b), 'web', 'optional chain present');
  t.equal(celv('object.metadata.?labels.missing.orValue("none")', b), 'none', 'optional chain absent');
  t.equal(celv('object.metadata.?labels["env"].orValue("")', b), 'prod', 'optional index');
  t.equal(celv('object.metadata.?labels[?"zzz"].hasValue()', b), false, 'index optional hasValue false');
  t.equal(celv('object.spec.?initContainers.orValue([]).size()', b), 0, 'initContainers default');
  t.equal(celv('object.spec.containers + object.spec.?initContainers.orValue([])', b).length, 2, 'concat with optional list');
  t.equal(celv('object.metadata.?name.hasValue()', b), true, 'hasValue');
  t.equal(celv('object.metadata.?name.value()', b), 'web', 'value');
  t.equal(celerr('object.metadata.?nothing.value()', b), 'optional.none() dereference', 'value on none');
  t.equal(celv('optional.of(3).orValue(0) + optional.none().orValue(4)'), 7, 'optional.of / none');
  t.equal(celv('[1, ?optional.none(), ?optional.of(2)]'), [1, 2], 'optional list elements');
  t.equal(celv('{"a": 1, ?"b": optional.none()}'), { a: 1 }, 'optional map entries');
});

test('cel: macros all, exists, exists_one, map, filter', async (t) => {
  var b = { object: POD };
  t.equal(celv('object.spec.containers.all(c, c.image.contains(":"))', b), true, 'all true');
  t.equal(celv('object.spec.containers.all(c, !c.image.endsWith(":latest"))', b), false, 'all false');
  t.equal(celv('object.spec.containers.exists(c, c.image.endsWith(":latest"))', b), true, 'exists');
  t.equal(celv('object.spec.containers.exists_one(c, c.name == "a")', b), true, 'exists_one');
  t.equal(celv('object.spec.containers.exists_one(c, c.image.contains(":"))', b), false, 'exists_one with two matches');
  t.equal(celv('object.spec.containers.map(c, c.name)', b), ['a', 'b'], 'map');
  t.equal(celv('object.spec.containers.map(c, c.image.endsWith(":latest"), c.name)', b), ['b'], 'map with filter');
  t.equal(celv('object.spec.containers.filter(c, has(c.resources)).map(c, c.name)', b), ['a'], 'filter');
  t.equal(celv('object.metadata.labels.all(k, k.size() > 2)', b), true, 'all over map keys');
  t.equal(celv('[1, 2, 3].all(x, x > 0 && [1, 2].all(y, y < 3))'), true, 'nested macros');
  t.equal(celv('[0, 1].all(x, 10 / x > 100)'), false, 'all is absorbed by a false element even after an error');
  t.equal(celv('[0, 1].exists(x, 10 / x == 10)'), true, 'exists is absorbed by a true element after an error');
  t.equal(celerr('[0].all(x, 10 / x > 1)'), 'division by zero', 'all keeps the error with no false');
});

test('cel: string functions', async (t) => {
  t.equal(celv('"nginx:1.27".startsWith("nginx")'), true, 'startsWith');
  t.equal(celv('"nginx:1.27".endsWith(":1.27")'), true, 'endsWith');
  t.equal(celv('"nginx:1.27".contains(":")'), true, 'contains');
  t.equal(celv('"web-01".matches("^[a-z]+-[0-9]+$")'), true, 'matches method');
  t.equal(celv('matches("web", "^w")'), true, 'matches function');
  t.equal(celv('"WEB".matches("(?i)web")'), true, 'matches with flag');
  t.equal(celv('"MiXed".lowerAscii() + "MiXed".upperAscii()'), 'mixedMIXED', 'case');
  t.equal(celv('"a,b,c".split(",")'), ['a', 'b', 'c'], 'split');
  t.equal(celv('"a,b,c".split(",", 2)'), ['a', 'b,c'], 'split with limit');
  t.equal(celv('"aaa".replace("a", "b")'), 'bbb', 'replace');
  t.equal(celv('"aaa".replace("a", "b", 2)'), 'bba', 'replace with limit');
  t.equal(celv('["a", "b"].join("-")'), 'a-b', 'join');
  t.equal(celv('["a", "b"].join()'), 'ab', 'join without separator');
  t.equal(celv('"ghcr.io/x/y:1".substring("ghcr.io/x/y:1".lastIndexOf("/") + 1)'), 'y:1', 'substring and lastIndexOf');
  t.equal(celv('"abc".indexOf("c")'), 2, 'indexOf');
  t.equal(celv('image("ghcr.io/x/y:1.0").registry() + "|" + image("ghcr.io/x/y:1.0").tag()'), 'ghcr.io|1.0', 'image()');
  t.equal(celv('quantity("1Gi").isGreaterThan(quantity("512Mi"))'), true, 'quantity');
});

test('cel: object construction for ApplyConfiguration and JSONPatch', async (t) => {
  var v = celv('Object{ metadata: Object.metadata{ labels: Object.metadata.labels{ owner: "platform-team" } } }');
  t.equal(v, { metadata: { labels: { owner: 'platform-team' } } }, 'nested Object construction');
  var v2 = celv('Object{ spec: Object.spec{ containers: [Object.spec.containers{ name: "side", image: "busybox:1.37" }] } }');
  t.equal(v2, { spec: { containers: [{ name: 'side', image: 'busybox:1.37' }] } }, 'Object.spec.containers');
  var v3 = celv('Object{ metadata: Object.metadata{ annotations: Object.metadata.annotations{ n: string(size(object.spec.containers)) } } }', { object: POD });
  t.equal(v3.metadata.annotations.n, '2', 'fields hold expressions');
  var patch = celv('has(object.metadata.labels) ? [JSONPatch{op: "add", path: "/metadata/labels/managed", value: "true"}] : [JSONPatch{op: "add", path: "/metadata/labels", value: {"managed": "true"}}]', { object: POD });
  t.equal(patch, [{ op: 'add', path: '/metadata/labels/managed', value: 'true' }], 'JSONPatch list');
  t.equal(celv('jsonpatch.escapeKey("a/b~c")'), 'a~1b~0c', 'jsonpatch.escapeKey');
});

test('cel: lazy variables and custom functions', async (t) => {
  var C = KubeSim.cel, calls = 0;
  var vars = new C.LazyMap(function (name) { calls++; return name === 'n' ? 2 : C.evaluate('variables.n * 10', { variables: vars }); }, ['n', 'ten']);
  t.equal(celv('variables.ten + variables.ten', { variables: vars }), 40, 'lazy variables refer to each other');
  t.equal(calls, 2, 'each variable is computed once');
  t.equal(celv('shout("a") + "x".twice()', {}, { functions: { shout: function (a) { return a[0].toUpperCase(); } }, methods: { twice: function (t0) { return t0 + t0; } } }), 'Axx', 'custom function and method');
});

test('cel: errors use the CEL wording', async (t) => {
  var b = { object: POD };
  t.equal(celerr('object.metadata.x', b), 'no such key: x', 'missing key');
  t.equal(celerr('object.spec.containers[5]', b), 'index out of bounds: 5', 'list bounds');
  t.equal(celerr('1 + "a"'), 'found no matching overload for \'_+_\' applied to \'(int, string)\'', 'int + string');
  t.equal(celerr('1 + 1.5'), 'found no matching overload for \'_+_\' applied to \'(int, double)\'', 'int + double');
  t.equal(celerr('"a" < 1'), 'found no matching overload for \'_<_\' applied to \'(string, int)\'', 'compare');
  t.equal(celerr('(5).startsWith("a")'), 'found no matching overload for \'startsWith\' applied to \'int.(string)\'', 'method on wrong type');
  t.equal(celerr('!1'), 'found no matching overload for \'!_\' applied to \'(int)\'', 'not on int');
  t.equal(celerr('1 / 0'), 'division by zero', 'division by zero');
  t.equal(celerr('1 % 0'), 'modulus by zero', 'modulus by zero');
  t.equal(celerr('int("x")'), 'invalid syntax for int: "x"', 'int conversion');
  t.equal(celerr('nope(1)'), 'undeclared reference to \'nope\' (in container \'\')', 'unknown function');
  t.equal(celerr('missing + 1'), 'no such attribute(s): missing', 'unbound variable at run time');
  t.equal(celerr('1 ? 2 : 3'), 'found no matching overload for \'_?_:_\' applied to \'(int, int, int)\'', 'ternary condition');
  t.equal(celerr('2 in 5'), 'found no matching overload for \'@in\' applied to \'(int, int)\'', 'in on an int');
  t.equal(celerr('"abc".substring(9)'), 'index out of range: 9', 'substring range');
  var syn = KubeSim.cel.check('object.spec.containers.all(c, c.image.endsWith(', ['object']);
  t.match(syn.message, /^Syntax error: mismatched input '<EOF>' expecting/, 'syntax error');
  t.match(syn.compileMessage('object.spec.containers.all(c, c.image.endsWith('), /^ERROR: <input>:1:\d+: Syntax error/, 'compiler style message');
  var und = KubeSim.cel.check('object.spec.containers.all(c, c.image.endsWith(foo))', ['object']);
  t.equal(und.message, 'undeclared reference to \'foo\' (in container \'\')', 'undeclared reference');
  t.equal(KubeSim.cel.check('object.spec.containers.all(c, c.image.endsWith("a"))', ['object']), null, 'macro variable is in scope');
});
