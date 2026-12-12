'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const {Worker} = require('node:worker_threads');

const root = path.resolve(__dirname, '..');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function callableConsumer(requireFrom, parent) {
  const consumer = createRequire(requireFrom.resolve(`${parent}/package.json`));
  const entry = consumer.resolve('minimatch');
  const directory = path.dirname(consumer.resolve('minimatch/package.json'));
  const metadata = consumer('minimatch/package.json');
  assert.equal(metadata.name, '@onesa/minimatch-callable');
  const record = require('../packages/security/provenance.json')['minimatch-callable'];
  for (const [file, expected] of Object.entries(record.shipped_files)) {
    assert.equal(digest(fs.readFileSync(path.join(directory, file))), expected, `${parent}: ${file}`);
  }
  for (const archive of [record.archive, ...(record.additional_archives || [])]) {
    assert.equal(digest(fs.readFileSync(path.join(root, archive))), record.archive_sha256);
  }
  const adapter = createRequire(entry);
  // The adapter's minimatch-fixed alias selects the patched upstream release (GHSA-3924-r96c-gp9w).
  assert.equal(adapter('minimatch-fixed/package.json').version, '11.0.10');
  assert.equal(consumer('minimatch'), adapter('minimatch-fixed').minimatch);
  return entry;
}

function compatiblePatterns(entry) {
  const exported = require(entry);
  const match = typeof exported === 'function' ? exported : exported.minimatch;
  for (const [file, pattern, options, expected] of [
    ['docs/api/guide.md', 'docs/**/*.{md,mdx}', {}, true],
    ['docs/api/guide.txt', 'docs/**/*.{md,mdx}', {}, false],
    ['src/a.ts', 'src/!(*.test).ts', {}, true],
    ['src/a.test.ts', 'src/!(*.test).ts', {}, false],
    ['docs/.private', 'docs/*', {}, false],
    ['docs/.private', 'docs/*', {dot: true}, true],
    ['docs/guide.md', '*.md', {matchBase: true}, true],
    ['docs/guide[1].md', 'docs/guide\\[1\\].md', {}, true],
    ['docs/guide.md', '!**/*.txt', {}, true],
  ]) assert.equal(match(file, pattern, options), expected, `${file}: ${pattern}`);
  // Escaped user text must retain literal selection instead of becoming a
  // negation, comment, or wildcard after brace expansion (GHSA-c859-jr93-m5j4).
  for (const literal of ['!secret.txt', '#notes.md']) {
    const pattern = exported.escape(literal);
    assert.equal(match(literal, pattern), true, literal);
    assert.equal(match('unrelated.txt', pattern), false, literal);
  }
  const suffixPattern = exported.escape('x\\*') + '.{js,ts}';
  assert.equal(match('x\\*.js', suffixPattern), true);
  assert.equal(match('xyz.js', suffixPattern), false);
  const windows = {windowsPathsNoEscape: true, magicalBraces: true};
  const braceLiteral = exported.escape('x{a,b}', windows);
  assert.equal(match('x{a,b}', braceLiteral, windows), true);
  assert.equal(match('xa', braceLiteral, windows), false);
}

async function boundedPattern(entry, {allowExpansionLimit = false} = {}) {
  // Run the adversarial pattern in a bounded worker so a regression cannot hang
  // the test runner or consume unbounded memory before reporting the failure.
  const worker = new Worker(`
    const assert = require('node:assert/strict');
    const {parentPort, workerData} = require('node:worker_threads');
    const exported = require(workerData);
    const pattern = Array.from({length: 18}, (_, i) => '**/../segment' + i + '/leaf' + i).join('/');
    // Upstream 11.0.8 and later explicitly refuse amplification over this ceiling;
    // silently dropping branches would change which paths a pattern selects.
    assert.throws(() => new exported.Minimatch(pattern, {optimizationLevel: 2, braceExpandMax: 64}),
      error => error instanceof RangeError && error.message === "optimizationLevel 2: too many patterns from '**/..'");
    // The prior mergeRows algorithm repeatedly copied a long wildcard row.
    // The same worker deadline/memory ceiling also covers GHSA-cf2h-pxjq-68xw.
    const wide = new exported.Minimatch(Array(16000).fill('*').join('/'));
    parentPort.postMessage({amplificationRefused: true, wideParts: wide.globParts.length});
  `, {eval: true, workerData: entry, resourceLimits: {maxOldGenerationSizeMb: 64}});
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Matcher exceeded its bounded worker deadline')), 3000);
      worker.once('error', error => {
        clearTimeout(timer);
        if (allowExpansionLimit && error.name === 'RangeError' &&
            error.message === "optimizationLevel 2: too many patterns from '**/..'") {
          resolve();
          return;
        }
        reject(error);
      });
      worker.once('message', result => {
        clearTimeout(timer);
        try {
          assert.equal(result.amplificationRefused, true);
          assert.equal(result.wideParts, 1);
          resolve();
        } catch (error) { reject(error); }
      });
    });
  } finally { await worker.terminate(); }
}

module.exports = {callableConsumer, compatiblePatterns, boundedPattern};
