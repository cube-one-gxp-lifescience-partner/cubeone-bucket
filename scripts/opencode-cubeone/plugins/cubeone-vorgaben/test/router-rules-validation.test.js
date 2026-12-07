import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRouterRules } from '../router-rules.js';

const plain = { name: 'general', title: 'General', paths: [], content: null, optional: true,
  path: '/v1/rules/general.md', markdown: '# General\n\nBody' };
const filtered = { name: 'python', title: 'Python', paths: ['*.py'], content: '\\d+', optional: false,
  path: '/v1/rules/python.md', markdown: '---\ntitel: "Python"\npfade:\n  - "*.py"\ninhalt: "\\\\d+"\noptional: false\n---\nBody' };

test('validates complete cache data and returns independent copies', () => {
  const input = [plain, filtered];
  const before = structuredClone(input);
  const output = validateRouterRules(input);
  assert.deepEqual(output, input);
  assert.notEqual(output, input);
  assert.notEqual(output[0], input[0]);
  assert.notEqual(output[1].paths, input[1].paths);
  output[1].paths.push('*.js');
  output[0].title = 'Changed';
  assert.deepEqual(input, before);
  assert.deepEqual(validateRouterRules([]), []);
});

test('rejects incomplete, ambiguous and malformed cache data with one sanitized error', () => {
  const cases = [
    null, {}, [null], Array(1), [plain, plain],
    [{ ...plain, extra: true }], [{ ...plain, markdown: undefined }],
    [{ ...plain, name: '../bad' }], [{ ...plain, path: 'https://evil.invalid/rule' }],
    [{ ...plain, optional: 'true' }], [{ ...plain, markdown: '#   \n\nBody' }],
    [{ ...plain, markdown: '# invalid\u0000heading\n\nBody' }], [{ ...plain, title: '  ' }],
    [{ ...plain, markdown: '# General\n\n' }], [{ ...plain, markdown: '# General\n\n\ud800' }],
    [{ ...plain, markdown: `# General\n\n${'ä'.repeat(131072)}` }],
    [{ ...filtered, paths: ['*.js'] }], [{ ...filtered, content: '[' }],
    [{ ...filtered, markdown: filtered.markdown.replace('optional: false', 'optional: true') }],
    [{ ...filtered, markdown: filtered.markdown.replace('"Python"', '"Other"') }],
    [{ ...filtered, paths: Array(33).fill('*.py') }],
    [{ ...filtered, paths: ['x'.repeat(201)] }], [{ ...filtered, content: 'x'.repeat(1001) }],
    Array(257).fill(plain),
  ];
  for (const input of cases) {
    assert.throws(() => validateRouterRules(input), /^Error: Router rules unavailable$/);
  }
  const canary = 'Specific secret';
  assert.throws(() => validateRouterRules([{ ...filtered,
    markdown: filtered.markdown.replace('"Python"', JSON.stringify(canary)) }]),
  (error) => error.message === 'Router rules unavailable' && !error.stack.includes(canary));
});

test('accepts independent plain headings but still requires an exact frontmatter title', () => {
  const input = [{ ...plain, markdown: '# Another valid heading\n\nBody' }];
  assert.deepEqual(validateRouterRules(input), input);
  const frontmatter = '---\ntitel: "Another title"\noptional: true\n---\nBody';
  assert.throws(() => validateRouterRules([{ ...plain, markdown: frontmatter }]),
    /^Error: Router rules unavailable$/);
});

test('bounds reconstructed listing by UTF-8 JSON bytes, excluding markdown', () => {
  const { markdown, ...metadata } = plain;
  const empty = { ...metadata, title: '' };
  const overhead = Buffer.byteLength(JSON.stringify({ rules: [empty] }), 'utf8');
  const limit = 16 * 1024 * 1024;
  const fill = limit - overhead;
  const title = 'ä'.repeat(Math.floor(fill / 2)) + 'a'.repeat(fill % 2);
  const candidate = { ...metadata, title, markdown };
  assert.equal(Buffer.byteLength(JSON.stringify({ rules: [{ ...metadata, title }] }), 'utf8'), limit);
  assert.deepEqual(validateRouterRules([candidate]), [candidate]);
  assert.throws(() => validateRouterRules([{ ...candidate, title: `${title}a` }]),
    /^Error: Router rules unavailable$/);
});

test('accepts valid filterless frontmatter while retaining its original text', () => {
  const markdown = '---\ntitel: "General"\noptional: true\n---\nBody';
  const input = [{ ...plain, markdown }];
  assert.deepEqual(validateRouterRules(input), input);
});
