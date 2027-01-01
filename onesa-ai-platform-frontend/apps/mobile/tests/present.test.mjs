import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { germanMessages, prefersGerman, serviceMessage } from '../src/locale.ts';
import { blocks, inline } from '../src/markdown.ts';
import { amount, answerFailure, days, fileType, refreshFirst, runStatus, runStep, searchMethod, toolName } from '../src/present.ts';

const en = value => value, de = (_, value) => value;

test('the app speaks German only where the device does', () => {
  for (const locale of ['de', 'de-DE', 'de_AT', 'DE-ch']) assert.equal(prefersGerman(locale), true, locale);
  for (const locale of ['en-GB', 'fr-FR', 'den', '']) assert.equal(prefersGerman(locale), false, locale);
});

test('every translated service message still exists in the client source', async () => {
  const source = (await Promise.all(['client', 'protocol', 'auth'].map(name => readFile(new URL(`../src/${name}.ts`, import.meta.url), 'utf8')))).join('\n');
  for (const message of Object.keys(germanMessages)) assert.ok(source.includes(`'${message}'`), message);
  for (const [, message] of source.matchAll(/new Error\('([^']+)'\)/g)) {
    assert.ok(germanMessages[message] || message === 'Unsupported native API route.', message);
  }
  assert.equal(serviceMessage('Sign in to continue.', en), 'Sign in to continue.');
  assert.equal(serviceMessage('Sign in to continue.', de), 'Bitte melden Sie sich an, um fortzufahren.');
  assert.equal(serviceMessage('Something new', de), 'Something new');
});

test('a failed Continue never speaks of a message that could be sent again', () => {
  for (const code of ['model_capacity', 'inference_timeout', 'generation_failed']) {
    assert.equal(answerFailure(code, true, en), 'The answer could not be continued.');
    assert.equal(answerFailure(code, true, de), 'Die Antwort konnte nicht fortgesetzt werden.');
  }
  assert.equal(refreshFirst(true, en), 'Refresh the conversation before pressing Continue again; the answer may already be saved.');
  assert.equal(refreshFirst(true, de), 'Aktualisieren Sie das Gespräch, bevor Sie erneut auf Fortsetzen tippen. Die Antwort ist möglicherweise schon gespeichert.');
  // A question of one's own keeps its wording, and a used-up allowance reads the same either way.
  assert.match(answerFailure('model_capacity', false, en), /Wait a few seconds, then send again\.$/);
  assert.match(answerFailure('generation_failed', false, de), /^Die Antwort konnte nicht abgeschlossen werden\./);
  assert.match(refreshFirst(false, en), /before sending again; your message may already be saved\.$/);
  for (const continuing of [true, false]) assert.match(answerFailure('model_budget', continuing, de), /^Das kostenlose KI-Kontingent für heute ist aufgebraucht\./);
});

test('saved run steps read as plain lines and keep unknown values visible', () => {
  assert.deepEqual(runStep({ tool: 'text_stats', status: 'completed', result: { words: 12, characters: 80 } }, en), { title: 'Text stats', lines: ['Words: 12', 'Characters: 80'] });
  assert.deepEqual(runStep({ tool: 'arithmetic', status: 'completed', result: { result: 0 } }, de), { title: 'Rechnen', lines: ['Ergebnis: 0'] });
  assert.deepEqual(runStep({ status: 'failed', error: 'Tool validation or execution failed' }, en), { title: 'Failed', lines: ['Tool validation or execution failed'] });
  assert.deepEqual(runStep({ tool: 'work_report', status: 'completed', result: { text: 'Report', model_based: true } }, en), { title: 'AI work report', lines: ['Report'] });
  assert.deepEqual(runStep({ tool: 'new_tool', status: 'completed', result: { items: [1, 2] } }, en), { title: 'New tool', lines: ['Items: [1,2]'] });
  assert.deepEqual(runStep({ tool: 'new_tool', status: 'completed' }, en).lines, []);
});

test('labels stay plain in both languages', () => {
  assert.equal(toolName('knowledge_search', de), 'Wissenssuche');
  assert.equal(runStatus('cancelled', en), 'Cancelled'); assert.equal(runStatus('something', en), 'something');
  assert.equal(searchMethod('lexical', en), 'Keyword search'); assert.equal(searchMethod('lexical:v1', de), 'Stichwortsuche');
  assert.equal(searchMethod('cloudflare', en), 'Configured embedding model');
  assert.equal(fileType('application/pdf'), 'PDF'); assert.equal(fileType('application/x'), 'application/x');
  assert.equal(days(1, en), '1 day'); assert.equal(days(3, de), '3 Tage');
});

test('a budget accepts the decimal comma without guessing at thousands', () => {
  assert.equal(amount('900,50'), 900.5); assert.equal(amount('900.5'), 900.5); assert.equal(amount(' 900 '), 900);
  for (const value of ['', '1,000', '1.000,50', 'abc']) assert.ok(Number.isNaN(amount(value)), value);
});

test('answers keep all their words while Markdown marks become formatting', () => {
  assert.deepEqual(inline('Use **bold** and `code` now'), [{ text: 'Use ' }, { text: 'bold', bold: true }, { text: ' and ' }, { text: 'code', code: true }, { text: ' now' }]);
  assert.deepEqual(inline('2 * 3 * 4 and **open'), [{ text: '2 * 3 * 4 and **open' }]);
  assert.deepEqual(inline('[Guide](https://example.invalid/a)'), [{ text: 'Guide (https://example.invalid/a)' }]);
  const parsed = blocks('# Plan\n\nFirst line\nsecond line\n\n1. **Welcome** (15 min)\n   - detail\n\n| Part | Lead |\n| --- | :-: |\n| Goals | You |\n\n```js\nconst a = "**";\n```\nEnd');
  assert.deepEqual(parsed.map(block => block.kind), ['heading', 'paragraph', 'item', 'item', 'table', 'code', 'paragraph']);
  assert.equal(parsed[1].text[0].text, 'First line\nsecond line');
  assert.equal(parsed[2].marker, '1.'); assert.equal(parsed[3].depth, 1);
  assert.deepEqual(parsed[4].rows, [[[{ text: 'Part' }], [{ text: 'Lead' }]], [[{ text: 'Goals' }], [{ text: 'You' }]]]);
  assert.equal(parsed[5].code, 'const a = "**";');
});

test('an unfinished stream still shows its text', () => {
  assert.deepEqual(blocks('```\nconst a'), [{ kind: 'code', code: 'const a' }]);
  assert.deepEqual(blocks('| Part | Lead |'), [{ kind: 'paragraph', text: [{ text: '| Part | Lead |' }] }]);
  const long = '**a'.repeat(20000);
  assert.equal(inline(long).map(part => part.text).join('').replaceAll('*', ''), 'a'.repeat(20000));
});
