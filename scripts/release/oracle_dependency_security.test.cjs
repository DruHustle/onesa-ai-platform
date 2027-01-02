'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {createRequire} = require('node:module');
const {execFileSync} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {callableConsumer, compatiblePatterns, boundedPattern} = require('../glob_security.cjs');

const root = path.resolve(__dirname, '../..');
const cli = createRequire(path.join(root, 'infra/oracle/vercel-tools/package.json'));
const runtime = createRequire(path.join(root, 'infra/oracle/npm-runtime/package.json'));
const nft = createRequire(cli.resolve('@vercel/nft/package.json'));

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'onesa-owner-dependency-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  return directory;
}

function write(directory, file, content) {
  const target = path.join(directory, file);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, content);
}

test('scoped legacy and modern owner consumers execute the exact reviewed matcher', async () => {
  assert.equal(cli('vercel/package.json').version, '65.2.0');
  assert.equal(cli('@ts-morph/common/package.json').version, '0.11.1');
  const legacy = callableConsumer(cli, '@ts-morph/common');
  const python = createRequire(cli.resolve('@vercel/python-analysis'));
  const glob = createRequire(nft.resolve('glob'));
  for (const consumer of [python, glob, runtime]) {
    assert.equal(consumer('minimatch/package.json').name, 'minimatch');
    assert.equal(consumer('minimatch/package.json').version, '11.0.33');
  }
  for (const entry of [legacy, python.resolve('minimatch'), glob.resolve('minimatch'), runtime.resolve('minimatch')]) {
    compatiblePatterns(entry);
    await boundedPattern(entry, {allowExpansionLimit: true});
  }
});

test('actual ts-morph project selection retains exclusions and static Vercel config', () => {
  const {Project} = cli('ts-morph');
  const project = new Project({useInMemoryFileSystem: true});
  project.createSourceFile('/src/api.ts', 'export const config = {runtime: "nodejs", maxDuration: 12};');
  project.createSourceFile('/src/api.test.ts', 'export const testOnly = true;');
  project.createSourceFile('/other/ignored.ts', 'export const ignored = true;');
  assert.deepEqual(project.getSourceFiles(['/src/**/*.ts', '!/src/**/*.test.ts']).map(file => file.getFilePath()), ['/src/api.ts']);
  const {getConfig} = cli('@vercel/static-config');
  assert.deepEqual(getConfig(project, '/src/api.ts'), {runtime: 'nodejs', maxDuration: 12});
});

test('actual NFT traces dynamic file assets with fixed glob while excluding nested node_modules', async t => {
  const directory = fixture(t);
  write(directory, 'entry.cjs', 'const fs=require("fs"); const path=require("path"); module.exports=name=>fs.readFileSync(path.join(__dirname,"assets",name+".txt"),"utf8");');
  for (const file of ['assets/a.txt', 'assets/b.txt', 'assets/.hidden.txt', 'assets/node_modules/unowned.txt']) write(directory, file, 'synthetic');
  const {fileList} = await cli('@vercel/nft').nodeFileTrace([path.join(directory, 'entry.cjs')], {base: directory});
  for (const file of ['entry.cjs', 'assets/a.txt', 'assets/b.txt', 'assets/.hidden.txt']) assert.ok(fileList.has(file), `${file} must be traced`);
  assert.equal(fileList.has('assets/node_modules/unowned.txt'), false);
});

for (const [name, requireFrom] of [['Vercel NFT', nft], ['owner npm', runtime]]) {
  test(`GHSA-qxr8-q827-836c: ${name} bounds ignored patterns before filesystem traversal`, t => {
    const directory = fixture(t);
    write(directory, 'owned.txt', 'synthetic');
    const code = `
      const assert = require('node:assert/strict');
      const glob = require(process.argv[1]);
      const ignore = Array.from({length: 14}, (_, i) => '**/../segment' + i + '/leaf' + i).join('/');
      assert.throws(() => glob.sync('*', {cwd: process.argv[2], ignore: [ignore], platform: 'posix'}),
        error => error instanceof RangeError && error.message === "optimizationLevel 2: too many patterns from '**/..'");
      process.stdout.write('bounded ignore refused');
    `;
    const output = execFileSync(process.execPath,
      ['--max-old-space-size=64', '-e', code, requireFrom.resolve('glob'), directory],
      {encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024});
    assert.equal(output, 'bounded ignore refused');
  });
  for (const mode of ['promise', 'iterate']) {
    test(`GHSA-3g3m-2fjr-6pw4: ${name} ${mode} stops filesystem work after cancellation`, async t => {
      assert.equal(requireFrom('glob/package.json').version, '15.0.21');
      // Use the package's actual public entry, including any bundled matcher.
      const glob = requireFrom('glob');
      const directory = fixture(t);
      for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) write(directory, `${a}/${b}/file.txt`, 'synthetic');
      const abort = new AbortController();
      const reason = new Error('synthetic traversal cancellation');
      let reads = 0;
      const trackedFs = {...fs, readdir(...args) {
        const callback = args.pop();
        reads++;
        fs.readdir(...args, (...result) => {
          if (reads === 1) abort.abort(reason);
          callback(...result);
        });
      }};
      const options = {cwd: directory, signal: abort.signal, fs: trackedFs};
      // glob 15 removed its streams; the async iterator is the other incremental entry point.
      const result = mode === 'promise' ? glob.glob('**/*', options) : Array.fromAsync(glob.globIterate('**/*', options));
      await assert.rejects(result, error => error === reason);
      const rejectedAt = reads;
      await delay(50);
      assert.equal(rejectedAt, 1);
      assert.equal(reads, rejectedAt, 'no background readdir after rejection');
    });
  }
}

test('npm workspace discovery preserves positive, negative, and re-included patterns', async t => {
  const directory = fixture(t);
  for (const name of ['api', 'web', 'excluded']) write(directory, `packages/${name}/package.json`, JSON.stringify({name: `fixture-${name}`, version: '1.0.0'}));
  const mapWorkspaces = runtime('@npmcli/map-workspaces');
  const selected = await mapWorkspaces({cwd: directory, pkg: {workspaces: ['packages/*', '!packages/excluded']}});
  assert.deepEqual([...selected.keys()].sort(), ['fixture-api', 'fixture-web']);
  const included = await mapWorkspaces({cwd: directory, pkg: {workspaces: ['packages/*', '!packages/excluded', 'packages/excluded']}});
  assert.deepEqual([...included.keys()].sort(), ['fixture-api', 'fixture-excluded', 'fixture-web']);
});

test('npm packlist keeps private and ignored files out while retaining explicit reinclusions', async t => {
  const directory = fixture(t);
  write(directory, 'package.json', JSON.stringify({name: 'onesa-synthetic-pack', version: '1.0.0'}));
  write(directory, '.npmignore', 'private/**\n*.log\n!keep.log\n');
  for (const file of ['index.js', 'private/secret.txt', 'debug.log', 'keep.log', '.git/config']) write(directory, file, 'synthetic only');
  const Arborist = runtime('@npmcli/arborist');
  const tree = await new Arborist({path: directory}).loadActual();
  const packlist = createRequire(runtime.resolve('pacote/package.json'))('npm-packlist');
  const files = await packlist(tree);
  assert.ok(files.includes('package.json'));assert.ok(files.includes('index.js'));assert.ok(files.includes('keep.log'));
  for (const excluded of ['private/secret.txt', 'debug.log', '.git/config', '.npmignore']) assert.equal(files.includes(excluded), false, excluded);
});

test('npm packlist keeps an excluded folder out when a later line re-includes a file name', async t => {
  // ignore-walk probes folders with a partial match. minimatch 11.0.29 and later answer yes for
  // every folder there, which would pack the excluded ones without the reviewed patch.
  const Arborist = runtime('@npmcli/arborist');
  const packlist = createRequire(runtime.resolve('pacote/package.json'))('npm-packlist');
  for (const [rules, folder] of [['secrets/\n.env\n!.env.example\n', 'secrets'], ['private\n!keep.log\n', 'private'], ['drafts/\n!*.md\n', 'drafts']]) {
    const directory = fixture(t);
    write(directory, 'package.json', JSON.stringify({name: 'onesa-synthetic-pack', version: '1.0.0'}));
    write(directory, '.npmignore', rules);
    for (const file of ['index.js', '.env.example', 'keep.log', 'guide.md', `${folder}/key.pem`, `${folder}/keep.log`, `${folder}/note.md`]) write(directory, file, 'synthetic only');
    const files = await packlist(await new Arborist({path: directory}).loadActual());
    for (const included of ['index.js', '.env.example', 'keep.log', 'guide.md']) assert.ok(files.includes(included), included);
    assert.deepEqual(files.filter(file => file.startsWith(folder + '/')), [], rules);
  }
});

test('the npm runtime installs the reviewed ignore-walk source with the fixed matcher', async () => {
  const spec = JSON.parse(fs.readFileSync(path.join(root, 'infra/oracle/security-patches/UPSTREAM.json'))).packages.find(({name}) => name === 'ignore-walk');
  const sha = data => crypto.createHash('sha256').update(data).digest('hex');
  assert.equal(sha(fs.readFileSync(path.join(root, spec.output))), spec.output_sha256);
  assert.equal(sha(fs.readFileSync(path.join(root, spec.patch))), spec.patch_sha256);
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'infra/oracle/npm-runtime/package-lock.json')));
  const copies = Object.entries(lock.packages).filter(([name]) => /(^|\/)node_modules\/ignore-walk$/.test(name));
  assert.deepEqual(copies.map(([name, entry]) => [name, entry.version, entry.integrity]), [['node_modules/ignore-walk', spec.version_patched, spec.output_integrity]]);
  const consumer = createRequire(createRequire(runtime.resolve('pacote/package.json')).resolve('npm-packlist'));
  const installed = path.dirname(consumer.resolve('ignore-walk/package.json'));
  assert.equal(createRequire(path.join(installed, 'package.json'))('minimatch/package.json').version, '11.0.33');
  const packed = [];
  await runtime('tar').list({file: path.join(root, spec.output), onEntry: async entry => {
    const name = entry.path.replace(/^package\//, '');
    packed.push(name);
    assert.deepEqual(fs.readFileSync(path.join(installed, name)), Buffer.from(await entry.bytes()), name);
  }});
  assert.deepEqual(packed.sort(), ['LICENSE', 'README.md', 'lib/index.js', 'package.json']);
});

test('GHSA-fc4x-77cm-c82f: every npm runtime consumer installs the reviewed promzard source', async () => {
  const {packages: [spec]} = JSON.parse(fs.readFileSync(path.join(root, 'infra/oracle/security-patches/UPSTREAM.json')));
  const sha = data => crypto.createHash('sha256').update(data).digest('hex');
  const archive = fs.readFileSync(path.join(root, spec.output));
  assert.equal(sha(archive), spec.output_sha256);
  assert.equal(sha(fs.readFileSync(path.join(root, spec.patch))), spec.patch_sha256);
  // The real package name stays in the lock, so npm audit still evaluates later advisories.
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'infra/oracle/npm-runtime/package-lock.json')));
  const copies = Object.entries(lock.packages).filter(([name]) => /(^|\/)node_modules\/promzard$/.test(name));
  assert.deepEqual(copies.map(([name, entry]) => [name, entry.name, entry.version, entry.integrity]),
    [['node_modules/promzard', undefined, spec.version_patched, spec.output_integrity]]);
  const installed = path.dirname(runtime.resolve('promzard/package.json'));
  const consumer = createRequire(runtime.resolve('init-package-json'));
  assert.equal(path.dirname(consumer.resolve('promzard/package.json')), installed);
  const packed = [];
  await runtime('tar').list({file: path.join(root, spec.output), onEntry: async entry => {
    const name = entry.path.replace(/^package\//, '');
    packed.push(name);
    assert.deepEqual(fs.readFileSync(path.join(installed, name)), Buffer.from(await entry.bytes()), name);
  }});
  assert.deepEqual(packed.sort(), ['LICENSE', 'README.md', 'lib/index.js', 'package.json']);
  assert.equal(sha(fs.readFileSync(path.join(installed, 'LICENSE'))), spec.licenses[0].sha256);
});

test('GHSA-fc4x-77cm-c82f: promzard refuses context keys that could become code', async t => {
  const promzard = runtime('promzard');
  const directory = fixture(t);
  write(directory, 'template.js', 'module.exports = {ran: true}');
  globalThis.onesaInjected = 0;
  t.after(() => { delete globalThis.onesaInjected; });
  const hostile = [
    // Each of these runs its assignment in the unpatched release.
    'a){}); globalThis.onesaInjected++; (function(b',
    'a = globalThis.onesaInjected++',
    '{a = globalThis.onesaInjected++} = {}',
    '[a = globalThis.onesaInjected++] = []',
    // The rest changed the parameter list or produced an unrelated syntax error.
    '...a', 'a, b', 'a b', 'a/**/', 'a\n', ' a', '', '1a', 'a-b', 'a.b', '\\u0061', 'a\u2028', 'default', 'this', 'null',
  ];
  for (const key of hostile) {
    const refused = error => error instanceof TypeError && error.code === 'EINVALIDCONTEXTKEY' && error.message.includes(JSON.stringify(key));
    await assert.rejects(promzard(path.join(directory, 'template.js'), {ordinary: 1, [key]: undefined}), refused, key);
    await assert.rejects(promzard.fromBuffer('module.exports = {ran: true}', {[key]: undefined}), refused, key);
  }
  // The checked keys are the ones used, even if a context reports others on a second read.
  let reads = 0;
  const shifting = new Proxy({}, {
    set: (target, key, value) => Reflect.set(target, key, value),
    ownKeys: target => [...Reflect.ownKeys(target), ++reads === 1 ? 'ordinary' : hostile[1]],
    getOwnPropertyDescriptor: (target, key) => Reflect.getOwnPropertyDescriptor(target, key) ?? {value: undefined, writable: true, enumerable: true, configurable: true},
  });
  assert.deepEqual(await promzard.fromBuffer('module.exports = {ran: true}', shifting), {ran: true});
  assert.ok(reads > 1);
  assert.equal(globalThis.onesaInjected, 0);
});

test('promzard templates and init-package-json keep their results for ordinary keys', async t => {
  const promzard = runtime('promzard');
  const directory = fixture(t);
  // `package` and the other strict-mode words are valid parameters of this generated function.
  const context = {package: {name: 'given'}, $value: 1, _private: 2, größe: 3, let: 4, static: 5, yield: 6, await: 7, async: 8, basename: 'base'};
  const template = `module.exports = {
    name: package.name, sum: $value + _private + größe + let + static + yield + await + async,
    nested: {file: __basename, late: function () { return this.basename + '!'; }, callback: function (done) { done(null, 'called'); }},
    list: ['a', 'b'], resolved: typeof require.resolve('./neighbour.js'),
  }`;
  write(directory, 'neighbour.js', '');
  write(directory, 'template.js', template);
  const expected = {name: 'given', sum: 36, nested: {file: 'template.js', late: 'base!', callback: 'called'}, list: ['a', 'b'], resolved: 'string'};
  assert.deepEqual(await promzard(path.join(directory, 'template.js'), {...context}), expected);
  assert.deepEqual(await promzard(path.join(directory, 'missing.js'), {...context}, {backupFile: path.join(directory, 'template.js')}), expected);
  await assert.rejects(promzard(path.join(directory, 'missing.js'), {}), {code: 'ENOENT'});
  const prompted = execFileSync(process.execPath, ['-e', `
    require(process.argv[1]).fromBuffer('module.exports = {answer: prompt("question", "fallback", value => value.toUpperCase())}', {})
      .then(result => process.stdout.write(JSON.stringify(result)));
  `, runtime.resolve('promzard')], {input: 'typed\n', encoding: 'utf8', timeout: 10_000});
  assert.match(prompted, /question: \(fallback\) .*\{"answer":"TYPED"\}$/s);

  const project = path.join(directory, 'onesa-synthetic-init');
  write(project, 'index.js', '');
  write(project, 'test.js', '');
  const result = await runtime('init-package-json')(project, undefined, {yes: true, silent: true, 'init-license': 'ISC', 'init-version': '1.2.3', 'init-author-name': 'Synthetic Author'});
  const saved = JSON.parse(fs.readFileSync(path.join(project, 'package.json')));
  assert.deepEqual(saved, JSON.parse(JSON.stringify(result)));
  assert.deepEqual({name: saved.name, version: saved.version, main: saved.main, license: saved.license, author: saved.author},
    {name: 'onesa-synthetic-init', version: '1.2.3', main: 'index.js', license: 'ISC', author: 'Synthetic Author'});
});
