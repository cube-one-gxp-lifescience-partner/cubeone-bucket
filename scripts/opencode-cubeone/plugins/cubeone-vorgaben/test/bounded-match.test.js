import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { createBoundedMatcher } from '../bounded-match.js';
import { applicable, globToRegExp } from '../vorgaben.js';

const directory = path.resolve('project');
const rule = (id, patterns, content) => ({ id, patterns, matchers: patterns.map(globToRegExp), content });

function observedStart(children, inspect) {
  return (executable, args, options) => {
    if (inspect) inspect(executable, args, options);
    const child = spawn(executable, args, options);
    children.push({ child, exited: once(child, 'exit'), closed: once(child, 'close') });
    return child;
  };
}

async function waitForChildren(children) {
  await Promise.all(children.map(({ closed }) => closed));
}

async function matchSettled(rules, files, text, dir) {
  const children = [];
  const hits = await createBoundedMatcher(observedStart(children), 10000)(rules, files, text, dir);
  await waitForChildren(children);
  return hits;
}

function replaceScript(script, children = []) {
  return (executable, args, options) => {
    const child = spawn(executable, [...args.slice(0, -1), script], options);
    children.push({ child, exited: once(child, 'exit'), closed: once(child, 'close') });
    return child;
  };
}

test('matches existing path, folder, alternatives and content semantics', async () => {
  const rules = [
    rule('python', ['**/*.py'], /import\s+fastapi/i),
    rule('javascript', ['**/*.{js,jsx,ts,tsx}'], /(?:node|bun)\s*:/i),
    rule('auth', ['**/*auth*'], undefined),
    rule('literal', ['config/a.b'], undefined),
    rule('missing', ['**/*.sql'], /never/i),
  ];
  for (const [files, text] of [
    [['main.PY', 'src/auth/callback.ts', 'config/a.b', 'other.txt'], 'nothing'],
    [['readme.md', 'second.md'], 'IMPORT fastapi'],
    [['a.py', 'readme.md'], 'import fastapi'],
    [[], 'NODE:fs'],
    [['config/axb'], 'plain'],
    [['../outside.py'], 'plain'],
  ]) {
    assert.deepEqual(await matchSettled(rules, files, text, directory), applicable(rules, files, text, directory));
  }
});

test('accepts router-normalized string content with case-insensitive matching', async () => {
  const rules = [{ id: 'python', patterns: [], content: 'import\\s+fastapi' }];
  assert.deepEqual(await matchSettled(rules, ['app.txt'], 'IMPORT fastapi', directory), [
    { rule: rules[0], files: ['app.txt'] },
  ]);
  assert.deepEqual(await matchSettled(rules, ['app.txt'], 'unrelated', directory), []);
});

test('matches the complete allowed 200000-character prefix', async () => {
  const rules = [rule('end', [], /needle$/i), rule('miss', [], /missing/i)];
  const text = `${'x'.repeat(199994)}needle`;
  assert.equal(text.length, 200000);
  assert.deepEqual(await matchSettled(rules, ['readme.txt'], text, directory),
    applicable(rules, ['readme.txt'], text, directory));
});

test('a default matcher can return no match', async () => {
  const match = createBoundedMatcher();
  try {
    assert.deepEqual(await match([rule('python', ['*.py'])], ['readme.txt'], '', directory), []);
  } finally {
    match.dispose();
  }
});

test('malformed expressions and input bounds conservatively match every rule', async () => {
  const rules = [rule('valid', ['*.js']), { id: 'bad', patterns: ['{broken'], content: '[' }];
  assert.equal((await createBoundedMatcher()(rules, ['file'], 'x'.repeat(200_001), directory)).length, 2);
  for (const [files, text, dir] of [
    [['other.txt'], '', directory],
    [['other.txt'], 'x'.repeat(200_001), directory],
    [['x'.repeat(4097)], '', directory],
    [['other.txt'], '', 'd'.repeat(4097)],
    [Array(129).fill('other.txt'), '', directory],
    [[], 'x', directory],
  ]) {
    const hits = await matchSettled(rules, files, text, dir);
    assert.deepEqual(hits.map((hit) => hit.rule.id), ['valid', 'bad']);
    assert.ok(hits.every((hit) => hit.files.length > 0));
  }
});

test('fallback output is bounded for oversized file lists and paths', async () => {
  const rules = Array.from({ length: 256 }, (_, index) => ({ id: `r${index}`, patterns: ['*.js'] }));
  const match = createBoundedMatcher();
  const files = Array(5000).fill('some-file.js');
  const hits = await match(rules, files, '', directory);
  assert.equal(hits.length, 256);
  assert.ok(hits.every((hit) => hit.files.length === 1 && hit.files[0] === '(Dateiliste zu lang oder ungültig)'));
  const limit = Array.from({ length: 128 }, (_, index) => `f${index}`);
  assert.deepEqual((await match([rules[0]], limit, 'x'.repeat(200001), directory))[0].files, limit);
  assert.deepEqual((await match([rules[0]], [...limit, 'extra'], '', directory))[0].files,
    ['(Dateiliste zu lang oder ungültig)']);
  const short = 'x'.repeat(4094);
  const long = 'x'.repeat(4095);
  assert.deepEqual((await match([rules[0]], [short], 'x'.repeat(200001), directory))[0].files, [short]);
  assert.deepEqual((await match([rules[0]], [long], 'x'.repeat(200001), directory))[0].files,
    ['(Dateiliste zu lang oder ungültig)']);
  assert.deepEqual((await match([rules[0]], ['x'.repeat(4097)], '', directory))[0].files,
    ['(Dateiliste zu lang oder ungültig)']);
  match.dispose();
});

test('path matching uses raw names but displayed normal and fallback hits escape controls', async () => {
  const rules = [
    { id: 'raw', patterns: ['**/x?name.js'] },
    { id: 'escaped', patterns: ['**/x\\\\u000aname.js'] },
  ];
  const filename = 'src/x\nname.js';
  const normal = await matchSettled(rules, [filename], '', directory);
  assert.deepEqual(normal.map((hit) => hit.rule.id), ['raw']);
  assert.deepEqual(normal[0].files, ['src/x\\u000aname.js']);
  const controls = 'a\n\r\t\u0000\u001b\u007f\u0085\u2028\u2029\u202e\u{e0001}.js';
  const expected = 'a\\u000a\\u000d\\u0009\\u0000\\u001b\\u007f\\u0085\\u2028\\u2029\\u202e\\u{e0001}.js';
  const contentRule = { id: 'content', patterns: [], content: 'needle\\nnext' };
  const contentHit = await matchSettled([contentRule], [controls], 'needle\nnext', directory);
  assert.deepEqual(contentHit, [{ rule: contentRule, files: [expected] }]);
  const match = createBoundedMatcher();
  const fallback = await match(rules, [controls], 'x'.repeat(200001), directory);
  assert.equal(fallback.length, 2);
  assert.ok(fallback.every((hit) => hit.files[0] === expected));
  match.dispose();
});

test('spawn failures, child crashes, bad output and excessive streams fail closed', async () => {
  const rules = [rule('safe', ['*.py'])];
  const children = [];
  const starts = [
    () => { throw new Error('secret pattern and text'); },
    (executable, args, options) => spawn(`${executable}.missing`, args, options),
    replaceScript('process.exit(2)', children),
    replaceScript("process.stdout.write('not json')", children),
    replaceScript("process.stdout.write('x'.repeat(300000))", children),
    replaceScript("process.stderr.write('x'.repeat(5000))", children),
  ];
  for (const start of starts) {
    const hits = await createBoundedMatcher(start, 3000)(rules, ['x.txt'], '', directory);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, rules[0]);
    await waitForChildren(children);
  }
});

test('saturation has no queue and all child slots are released on exit', async () => {
  const children = [];
  const match = createBoundedMatcher(replaceScript('setInterval(() => {}, 1000)', children), 1000);
  const rules = [rule('path', ['*.py'])];
  const calls = Array.from({ length: 4 }, () => match(rules, ['x.txt'], '', directory));
  assert.equal(children.length, 4);
  assert.equal((await match(rules, ['x.txt'], '', directory)).length, 1);
  assert.equal(children.length, 4);
  assert.ok((await Promise.all(calls)).every((hits) => hits.length === 1));
  await waitForChildren(children);
  await match(rules, ['x.txt'], '', directory);
  await waitForChildren(children);
  assert.equal(children.length, 5);
});

test('each matcher has four independent slots and dispose kills only its own children', async () => {
  const firstChildren = [];
  const secondChildren = [];
  const script = 'setInterval(() => {}, 1000)';
  const first = createBoundedMatcher(replaceScript(script, firstChildren), 30000);
  const second = createBoundedMatcher(replaceScript(script, secondChildren), 30000);
  const rules = [rule('path', ['*.py'])];
  try {
    const firstCalls = Array.from({ length: 4 }, () => first(rules, ['x.txt'], '', directory));
    const secondCalls = Array.from({ length: 4 }, () => second(rules, ['x.txt'], '', directory));
    assert.equal(firstChildren.length, 4);
    assert.equal(secondChildren.length, 4);
    assert.equal((await first(rules, ['x.txt'], '', directory)).length, 1);
    assert.equal((await second(rules, ['x.txt'], '', directory)).length, 1);
    assert.equal(firstChildren.length, 4);
    assert.equal(secondChildren.length, 4);
    first.dispose();
    first.dispose();
    assert.ok((await Promise.all(firstCalls)).every((hits) => hits.length === 1));
    await waitForChildren(firstChildren);
    for (const { child } of firstChildren) assert.throws(() => process.kill(child.pid, 0));
    for (const { child } of secondChildren) assert.equal(child.killed, false);
    assert.equal((await first(rules, ['x.txt'], '', directory)).length, 1);
    assert.equal(firstChildren.length, 4);
    second.dispose();
    assert.ok((await Promise.all(secondCalls)).every((hits) => hits.length === 1));
    await waitForChildren(secondChildren);
    for (const { child } of secondChildren) assert.throws(() => process.kill(child.pid, 0));
  } finally {
    first.dispose();
    second.dispose();
    await waitForChildren([...firstChildren, ...secondChildren]);
  }
});

test('child receives no environment secrets, no rule body and no data in command arguments', async () => {
  const secretName = 'BOUNDED_MATCH_TEST_SECRET';
  process.env[secretName] = 'secret-value';
  const children = [];
  let options;
  let args;
  let input;
  const start = (executable, actualArgs, actualOptions) => {
    assert.equal(executable, process.execPath);
    args = actualArgs;
    options = actualOptions;
    const script = `let input = ''; process.stdin.setEncoding('utf8');
      process.stdin.on('data', x => input += x);
      process.stdin.on('end', () => {
        const d = JSON.parse(input);
        const leaked = process.env.BOUNDED_MATCH_TEST_SECRET || JSON.stringify(d).includes('private-rule-body');
        process.stdout.write(JSON.stringify([leaked ? [0] : []]));
      });`;
    const child = replaceScript(script, children)(executable, actualArgs, actualOptions);
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = (data) => { input = data; return end(data); };
    return child;
  };
  try {
    const rules = [{ id: 'x', patterns: ['*.py'], body: 'private-rule-body', content: undefined }];
    const hits = await createBoundedMatcher(start, 3000)(rules, ['file.txt'], 'test-unique-data', directory);
    await waitForChildren(children);
    assert.deepEqual(hits, []);
    assert.equal(options.shell, false);
    assert.deepEqual(options.env, process.versions.bun ? { BUN_BE_BUN: '1' } : {});
    assert.equal(JSON.stringify(args).includes('test-unique-data'), false);
    assert.equal(JSON.stringify(args).includes('*.py'), false);
    assert.equal(input.includes('private-rule-body'), false);
    assert.equal(input.includes('secret-value'), false);
    assert.equal(JSON.parse(input).text, 'test-unique-data');
    if (process.versions.bun) assert.ok(args.includes('--no-env-file'));
  } finally {
    delete process.env[secretName];
  }
});

test('pathological matches stay isolated; a real glob timeout kills the child and releases its PID', async () => {
  const cases = [
    { kind: 'content', deadline: 3000, rules: [rule('redos', [], /(a|aa)+$/i), rule('other', ['*.py'])],
      files: ['other.txt'], text: `${'a'.repeat(3000)}!` },
    { kind: 'glob', deadline: 5000, rules: [rule('redos', ['*a*a*a*a*a*a*a*a*a*a*a*b']), rule('other', ['*.py'])],
      files: Array(40).fill(`${'a'.repeat(1000)}!`), text: '' },
  ];
  let beats = 0;
  const timer = setInterval(() => { beats += 1; }, 10);
  try {
    for (const { kind, deadline, rules, files, text } of cases) {
      const children = [];
      let launch;
      await createBoundedMatcher((executable, args, options) => {
        launch = { executable, args, options };
        throw new Error('Capture process arguments');
      })(rules, files, text, directory);
      assert.ok(launch);
      const script = `require('node:fs').writeSync(2, 'BOOT');\n${launch.args.at(-1)}`.replace(
        'const { rules, relatives, text } = JSON.parse(data);',
        "const { rules, relatives, text } = JSON.parse(data); require('node:fs').writeSync(2, 'READY');",
      ).replace('process.stdout.write(JSON.stringify(hits));',
        "require('node:fs').writeSync(2, 'DONE'); process.stdout.write(JSON.stringify(hits));");
      const child = replaceScript(script, children)(launch.executable, launch.args, launch.options);
      let diagnostic = '';
      let killed = false;
      const kill = child.kill.bind(child);
      child.kill = (signal) => { killed = kill(signal); return killed; };
      child.stderr.on('data', (chunk) => { diagnostic += chunk.toString(); });
      let bootTimeout;
      try {
        await Promise.race([
          once(child.stderr, 'data'),
          new Promise((_, reject) => {
            bootTimeout = setTimeout(() => reject(new Error('child did not start')), 15000);
          }),
        ]);
        clearTimeout(bootTimeout);
        assert.ok(diagnostic.includes('BOOT'));
        const match = createBoundedMatcher(() => child, deadline);
        const start = Date.now();
        const hits = await match(rules, files, text, directory);
        assert.deepEqual(hits.map((hit) => hit.rule.id), ['redos', 'other']);
        assert.ok(Date.now() - start < deadline + 4000);
        assert.ok(beats > 1);
        let exitTimeout;
        try {
          await Promise.race([
            Promise.all([children[0].exited, children[0].closed]),
            new Promise((_, reject) => {
              exitTimeout = setTimeout(() => reject(new Error('child did not exit')), 3000);
            }),
          ]);
        } finally {
          clearTimeout(exitTimeout);
        }
        assert.ok(diagnostic.includes('READY'), `${kind} must have begun matching`);
        if (kind === 'glob' || !diagnostic.includes('DONE')) {
          assert.ok(Date.now() - start >= deadline - 50, `${kind} must reach the deadline`);
          assert.equal(killed, true, `${kind} kill must succeed`);
        }
        assert.throws(() => process.kill(child.pid, 0), `${kind} process must no longer exist`);
        match.dispose();
      } finally {
        clearTimeout(bootTimeout);
        if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
        await children[0].closed;
      }
    }
  } finally {
    clearInterval(timer);
  }
});
