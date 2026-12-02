'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {Module, createRequire} = require('node:module');
const {Readable} = require('node:stream');
const {buffer} = require('node:stream/consumers');
const {setTimeout: delay} = require('node:timers/promises');

const root = path.resolve(__dirname, '../..');
const cli = createRequire(path.join(root, 'infra/oracle/vercel-tools/package.json'));
const runtime = createRequire(path.join(root, 'infra/oracle/npm-runtime/package.json'));
const tar = runtime('tar');
const pacote = runtime('pacote');
const sha = data => crypto.createHash('sha256').update(data).digest('hex');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'onesa-tar-consumer-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  return directory;
}

function write(directory, name, value, mode) {
  const file = path.join(directory, name);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, value, mode ? {mode} : undefined);
  return file;
}

async function archive(entries, options = {}) {
  if (!entries.length) return require('node:zlib').gzipSync(Buffer.alloc(1024));
  return buffer(tar.create({gzip: true, portable: true, ...options},
    entries.map(([name, body, metadata = {}]) => new tar.WriteEntry({path: name, mode: 0o644, ...metadata}, body))));
}

async function contents(input) {
  const result = new Map();
  await tar.list({input, onEntry: async entry => result.set(entry.path,
    {body: Buffer.from(await entry.bytes()), mode: entry.mode, type: entry.type, linkpath: entry.linkpath})});
  return result;
}

// Only transport or option calculation is substituted. Archive parsing, streams,
// filesystem writes and the installed consumer source execute unchanged.
function consumer(file, substitutes = {}, suffix = '', prefix = '') {
  const instance = new Module(file, module);
  instance.filename = file;
  instance.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = createRequire(file);
  instance.require = name => Object.hasOwn(substitutes, name) ? substitutes[name] : realRequire(name);
  instance._compile(prefix + fs.readFileSync(file, 'utf8') + '\n' + suffix, file);
  return instance.exports;
}

test('all six installed consumers resolve genuine tar 8 with preserved upstream version precedence', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'infra/oracle/tar8-patches/UPSTREAM.json')));
  for (const spec of manifest.packages) {
    const owner = spec.folder === 'vercel-tools' ? cli : runtime;
    const packageFile = owner.resolve(spec.name + '/package.json');
    const installed = JSON.parse(fs.readFileSync(packageFile));
    assert.equal(installed.version, spec.version + '+onesa.tar8.1');
    assert.equal(runtime('semver').compare(installed.version, spec.version), 0);
    const requireFrom = createRequire(packageFile);
    assert.equal(requireFrom('tar/package.json').version, '8.0.5');
    assert.equal(installed.dependencies.tar, '8.0.5');
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'infra/oracle', spec.folder, 'package-lock.json')));
    assert.equal(lock.packages['node_modules/' + spec.name].integrity, spec.output_integrity);
    const data = fs.readFileSync(path.join(root, spec.output));
    assert.equal(sha(data), spec.output_sha256);
    assert.equal(sha(fs.readFileSync(path.join(root, spec.patch))), spec.patch_sha256);
    const packed = await contents(data);
    for (const [name, entry] of packed) {
      assert.deepEqual(fs.readFileSync(path.join(path.dirname(packageFile), name.replace(/^package\//, ''))), entry.body);
    }
    for (const license of spec.licenses) {
      assert.equal(sha(fs.readFileSync(path.join(path.dirname(packageFile), license.path))), license.sha256);
    }
  }
  for (const folder of ['vercel-tools', 'npm-runtime']) {
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'infra/oracle', folder, 'package-lock.json')));
    const selected = Object.entries(lock.packages).filter(([name]) => /(^|\/)node_modules\/tar$/.test(name));
    assert.deepEqual(selected.map(([, value]) => value.version), ['8.0.5']);
  }
});

for (const patched of [false, true]) test(`pacote directory pack preserves filters, modes and manifest ${patched ? 'patch stripping' : 'bytes'}`, async t => {
  const directory = fixture(t);
  const source = path.join(directory, 'source');
  const manifest = {name: 'onesa-tar-fixture', version: '1.0.0', bin: {fixture: 'bin/run.js'},
    ...(patched ? {patchedDependencies: {'example@1.0.0': 'patches/example.patch'}} : {})};
  const original = JSON.stringify(manifest, null, '\t') + '\n';
  write(source, 'package.json', original);
  write(source, 'bin/run.js', 'synthetic executable\n', 0o644);
  write(source, '.npmignore', 'private/**\n*.log\n!keep.log\n');
  write(source, 'private/hidden.txt', 'synthetic excluded');
  write(source, 'keep.log', 'included');
  write(source, 'skip.log', 'excluded');
  // A hardlinked sibling must retain its own original bytes, not the rewritten
  // manifest or a link to it; this catches tar 8 hardlink planning differences.
  if (patched) fs.linkSync(path.join(source, 'package.json'), path.join(source, 'manifest-copy.json'));
  const data = await pacote.tarball(source, {Arborist: runtime('@npmcli/arborist'), ignoreScripts: true, cache: path.join(directory, 'cache')});
  const packed = await contents(data);
  const result = packed.get('package/package.json');
  assert.equal(JSON.parse(result.body).patchedDependencies, undefined);
  if (!patched) assert.equal(result.body.toString(), original);
  else assert.match(result.body.toString(), /^\{\n\t"name"/);
  assert.equal(fs.readFileSync(path.join(source, 'package.json'), 'utf8'), original);
  assert.ok(packed.get('package/bin/run.js').mode & 0o111);
  assert.ok(packed.has('package/keep.log'));
  for (const name of ['private/hidden.txt', 'skip.log', '.npmignore']) assert.equal(packed.has('package/' + name), false);
  if (patched) assert.equal(packed.get('package/manifest-copy.json').body.toString(), original);
  const output = path.join(directory, 'unpacked');
  const file = write(directory, 'package.tgz', data);
  const extracted = await pacote.extract(file, output, {cache: path.join(directory, 'cache')});
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'package.json'))).name, manifest.name);
  assert.equal(extracted.resolved, file);
  assert.ok(extracted.integrity.startsWith('sha512-'));
});

test('pacote extraction keeps link, traversal, ignore-file and permission policy', async t => {
  const directory = fixture(t);
  const data = await archive([
    ['package/package.json', JSON.stringify({name: 'onesa-extract-fixture', version: '1.0.0'})],
    ['package/.gitignore', 'git fallback'], ['package/.npmignore', 'npm wins'],
    ['package/readonly.txt', 'readable by owner', {mode: 0}],
    ['package/link', '', {type: 'SymbolicLink', linkpath: 'readonly.txt'}],
    ['package/hard', '', {type: 'Link', linkpath: 'package/readonly.txt'}],
    ['package/../../escaped.txt', 'must never escape'],
  ], {preservePaths: true});
  const file = write(directory, 'input.tgz', data);
  const output = path.join(directory, 'out');
  await pacote.extract(file, output, {cache: path.join(directory, 'cache'), umask: 0o022});
  assert.equal(fs.readFileSync(path.join(output, '.npmignore'), 'utf8'), 'npm wins');
  assert.equal(fs.statSync(path.join(output, 'readonly.txt')).mode & 0o600, 0o600);
  for (const name of ['link', 'hard', '.gitignore']) assert.equal(fs.existsSync(path.join(output, name)), false);
  assert.equal(fs.existsSync(path.join(directory, 'escaped.txt')), false);
  assert.equal(fs.existsSync(path.join(path.dirname(directory), 'escaped.txt')), false);
  await assert.rejects(pacote.extract(write(directory, 'bad.tgz', Buffer.from('not an archive')), output, {cache: path.join(directory, 'bad-cache')}));
});

test('libnpmdiff awaits both tarballs, filters files and supports installed-directory packing', async t => {
  const directory = fixture(t);
  for (const [where, version, text] of [['a', '1.0.0', 'old'], ['node_modules/b', '2.0.0', 'new']]) {
    write(directory, where + '/package.json', JSON.stringify({name: 'onesa-diff-fixture', version}));
    write(directory, where + '/lib/value.txt', text + '\n');
    write(directory, where + '/excluded.txt', text);
  }
  const specs = [path.join(directory, 'a'), path.join(directory, 'node_modules/b')];
  const result = await runtime('libnpmdiff')(specs, {where: directory, diffFiles: ['lib/'], ignoreScripts: true, cache: path.join(directory, 'cache')});
  assert.match(result, /-old\n\+new/);
  assert.doesNotMatch(result, /excluded.txt|package.json/);
  const names = await runtime('libnpmdiff')(specs, {where: directory, diffNameOnly: true, diffFiles: ['lib/'], ignoreScripts: true, cache: path.join(directory, 'cache')});
  assert.equal(names.trim(), 'lib/value.txt');
  const readTarballs = runtime('libnpmdiff/lib/untar.js');
  await assert.rejects(readTarballs([{prefix: 'a/', item: Buffer.from('invalid archive')}], {}));
});

test('pacote propagates a remote input failure and never reports a completed extraction', async t => {
  const directory = fixture(t);
  const data = await archive([['package/package.json', JSON.stringify({name: 'onesa-input-fixture', version: '1.0.0'})]]);
  const cache = path.join(directory, 'cache');
  // Initialize the actual npm cache before sending a deliberately broken response.
  // A no-store response exercises the remote extraction failure rather than a
  // separate HTTP-cache write that can outlive the rejected extraction.
  await runtime('cacache').put(cache, 'onesa-fixture-cache-init', Buffer.from('synthetic'));
  const server = http.createServer((_request, response) => {
    response.writeHead(200, {'content-length': data.length, 'cache-control': 'no-store'});
    response.write(data.subarray(0, 20));
    setImmediate(() => response.destroy());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {server.closeAllConnections();await new Promise(resolve => server.close(resolve));});
  await assert.rejects(pacote.extract(`http://127.0.0.1:${server.address().port}/broken.tgz`, path.join(directory, 'out'),
    {cache, fetchRetries: 0, fetchTimeout: 2000}));
  assert.equal(fs.existsSync(path.join(directory, 'out/package.json')), false);
});

test('Vercel runtime installers await extraction, preserve symlink repair and propagate source failure', async t => {
  const directory = fixture(t);
  const nodeData = await archive([['node-fixture/bin/node', 'synthetic node', {mode: 0o755}]]);
  const pythonData = await archive([
    ['python-fixture/bin/python3.6', 'synthetic python', {mode: 0o755}],
    ['python-fixture/bin/python3', '', {type: 'SymbolicLink', linkpath: 'python3.6'}],
  ]);
  for (const [kind, data, version, expected] of [['node', nodeData, '24.22.1', 'node'], ['python', pythonData, '3.6.0', 'python3.6']]) {
    const destination = path.join(directory, kind);fs.mkdirSync(destination);
    const file = path.join(path.dirname(cli.resolve('@vercel/fun/package.json')), 'dist/src/install-' + kind + '.js');
    const install = consumer(file, {'node-fetch': async url => {
      assert.ok(url.startsWith(kind === 'node' ? 'https://nodejs.org/' : 'https://python-binaries.zeit.sh/'));
      return {ok: true, body: Readable.from([data.subarray(0, 100), data.subarray(100)])};
    }});
    await install[kind === 'node' ? 'installNode' : 'installPython'](destination, version, 'linux', 'x64');
    assert.match(fs.readFileSync(path.join(destination, 'bin', expected), 'utf8'), /^synthetic /);
    if (kind === 'python') assert.equal(fs.readlinkSync(path.join(destination, 'bin/python')), 'python3');
    const broken = consumer(file, {'node-fetch': async () => ({ok: true, body: Readable.from((async function* () {
      yield data.subarray(0, 20);throw new Error('synthetic source failure');
    })())})});
    await assert.rejects(broken[kind === 'node' ? 'installNode' : 'installPython'](destination, version, 'linux', 'x64'), /synthetic source failure/);
    const refused = consumer(file, {'node-fetch': async () => ({ok: false, status: 503})});
    await assert.rejects(refused[kind === 'node' ? 'installNode' : 'installPython'](destination, version, 'linux', 'x64'), /503/);
  }
});

test('Vercel pinned archives retain checksum, sync completion, cleanup and OCI layer filtering', async t => {
  const directory = fixture(t);
  const file = cli.resolve('@vercel/container');
  const api = consumer(file, {}, 'module.exports.__tarFixture = {fetchPinnedArchive, fetchBuildpackage};').__tarFixture;
  const packed = await archive([['ready.txt', 'completed']]);
  const destination = path.join(directory, 'out');fs.mkdirSync(destination);
  let response = packed;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'https://synthetic.invalid/archive.tgz');
    return {ok: true, arrayBuffer: async () => response};
  });
  await api.fetchPinnedArchive({url: 'https://synthetic.invalid/archive.tgz', sha256: sha(packed)}, destination);
  assert.equal(fs.readFileSync(path.join(destination, 'ready.txt'), 'utf8'), 'completed');
  assert.equal(fs.readdirSync(destination).some(name => name.endsWith('.tgz')), false);
  await assert.rejects(api.fetchPinnedArchive({url: 'https://synthetic.invalid/archive.tgz', sha256: '0'.repeat(64)}, destination), /Checksum mismatch/);
  const layer = await archive([
    ['cnb/buildpacks/test/1/bin/build', 'build', {mode: 0o755}],
    ['outside.txt', 'excluded'], ['cnb/buildpacks/../../escape.txt', 'excluded'],
  ], {preservePaths: true});
  const layerSha = sha(layer);
  const manifest = Buffer.from(JSON.stringify({layers: [{digest: 'sha256:' + layerSha, mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip'}]}));
  const manifestSha = sha(manifest);
  response = await archive([
    ['index.json', JSON.stringify({manifests: [{digest: 'sha256:' + manifestSha}]})],
    ['blobs/sha256/' + manifestSha, manifest], ['blobs/sha256/' + layerSha, layer],
  ]);
  await api.fetchBuildpackage({url: 'https://synthetic.invalid/archive.tgz', sha256: sha(response)}, destination);
  assert.equal(fs.readFileSync(path.join(destination, 'buildpacks/test/1/bin/build'), 'utf8'), 'build');
  assert.equal(fs.existsSync(path.join(destination, 'outside.txt')), false);
  assert.equal(fs.existsSync(path.join(directory, 'escape.txt')), false);
});

const quiet = {info() {}, error() {}, log() {}, warn() {}};
const callbackResult = async operation => {
  let calls = 0;
  const result = await new Promise(resolve => operation(error => {calls++;resolve(error);}));
  await delay(15);
  assert.equal(calls, 1, 'completion callback must run exactly once');
  return result;
};

test('node-pre-gyp local and remote installers settle once after writes, including source errors', async t => {
  const directory = fixture(t);
  const packageRoot = path.dirname(cli.resolve('@mapbox/node-pre-gyp/package.json'));
  const data = await archive([['native/addon.node', 'synthetic binary']]);
  const local = write(directory, 'native.tgz', data);
  for (const mode of ['local', 'remote', 'broken', 'empty']) {
    const destination = path.join(directory, mode);
    const options = {module_path: destination, module_name: 'addon', hosted_tarball: mode === 'local' ? 'file://' + local : 'https://synthetic.invalid/native.tgz'};
    const input = mode === 'empty' ? await archive([]) : data;
    const install = consumer(path.join(packageRoot, 'lib/install.js'), {
      './util/versioning.js': {evaluate: () => options}, './util/log.js': quiet,
      'node-fetch': async () => ({ok: true, body: mode === 'broken' ? Readable.from((async function* () {
        yield data.subarray(0, 20);throw new Error('synthetic download failure');
      })()) : Readable.from([input])}),
    });
    const error = await callbackResult(done => install({package_json: {name: 'fixture', version: '1.0.0', binary: {}}, opts: {}}, [], error => {
      if (!error && mode !== 'empty') assert.equal(fs.readFileSync(path.join(destination, 'addon.node'), 'utf8'), 'synthetic binary');
      done(error);
    }));
    if (mode === 'broken') assert.match(error.message, /synthetic download failure/);
    else if (mode === 'empty') assert.equal(error.code, 'TAR_BAD_ARCHIVE');
    else assert.equal(error, undefined);
  }
  const empty = write(directory, 'empty.tgz', await archive([]));
  const localInstall = consumer(path.join(packageRoot, 'lib/install.js'), {
    './util/log.js': quiet,
    './util/versioning.js': {evaluate: () => ({module_path: path.join(directory, 'empty-local'), module_name: 'addon', hosted_tarball: 'file://' + empty})},
  });
  const emptyError = await callbackResult(done => localInstall({package_json: {name: 'fixture', binary: {}}, opts: {}}, [], done));
  assert.equal(emptyError.code, 'TAR_BAD_ARCHIVE');
});

test('node-pre-gyp authenticated extraction and package creation complete exactly once', async t => {
  const directory = fixture(t);
  const packageRoot = path.dirname(cli.resolve('@mapbox/node-pre-gyp/package.json'));
  const data = await archive([['native/addon.node', 'synthetic binary']]);
  const destination = path.join(directory, 'native');fs.mkdirSync(destination);
  const prefix = 'const process = {env: {AWS_ACCESS_KEY_ID: "synthetic", AWS_SECRET_ACCESS_KEY: "synthetic"}, versions: globalThis.process.versions, version: globalThis.process.version, nextTick: globalThis.process.nextTick};\n';
  const authenticated = consumer(path.join(packageRoot, 'lib/install.js'), {
    './util/log.js': quiet,
    './util/s3_setup.js': {detect: () => ({prefix: '', bucket: 'synthetic'}), get_s3: () => ({getObject: (_options, done) => done(null, {Body: data})})},
  }, 'module.exports.authenticatedFixture = place_binary_authenticated;', prefix).authenticatedFixture;
  const authError = await callbackResult(done => authenticated({package_name: 'native.tgz'}, destination, done));
  assert.equal(authError, undefined);
  assert.equal(fs.readFileSync(path.join(destination, 'addon.node'), 'utf8'), 'synthetic binary');
  write(destination, '.excluded', 'excluded');
  const output = path.join(directory, 'packed/native.tgz');
  const pack = consumer(path.join(packageRoot, 'lib/package.js'), {
    './util/log.js': quiet,
    './util/versioning.js': {evaluate: () => ({module_path: destination, module_name: 'addon', staged_tarball: output})},
  });
  const error = await callbackResult(done => pack({package_json: {name: 'fixture', binary: {}}, opts: {}}, [], done));
  assert.equal(error, undefined);
  const packed = await contents(fs.readFileSync(output));
  assert.equal(packed.get('native/addon.node').body.toString(), 'synthetic binary');
  assert.equal(packed.has('native/.excluded'), false);
  const validationDestination = path.join(directory, 'validated');
  let binaryChecks = 0;
  const validate = consumer(path.join(packageRoot, 'lib/testpackage.js'), {
    './util/log.js': quiet,
    './util/versioning.js': {evaluate: () => ({module_path: validationDestination, staged_tarball: output})},
    './testbinary.js': (_gyp, _argv, done) => {
      assert.equal(fs.readFileSync(path.join(validationDestination, 'addon.node'), 'utf8'), 'synthetic binary');
      binaryChecks++;done();
    },
  });
  assert.equal(await callbackResult(done => validate({package_json: {name: 'fixture', binary: {}}, opts: {}}, [], done)), undefined);
  assert.equal(binaryChecks, 1, 'the existing binary validator runs after extraction completes');
});

test('node-gyp network pipeline checks the complete archive checksum before publishing headers', async t => {
  const directory = fixture(t);
  const version = '24.22.1';
  const filename = `node-v${version}-headers.tar.gz`;
  const data = await archive([
    [`node-v${version}/include/node/node.h`, 'synthetic header'],
    [`node-v${version}/common.gypi`, 'synthetic gyp'],
    [`node-v${version}/ignored.txt`, 'excluded'],
  ]);
  let badChecksum = false;
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    if (request.url === `/v${version}/${filename}`) response.end(data);
    else if (request.url === `/v${version}/SHASUMS256.txt`) response.end(`${badChecksum ? '0'.repeat(64) : sha(data)}  ${filename}\n`);
    else {response.statusCode = 404;response.end();}
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {server.closeAllConnections();await new Promise(resolve => server.close(resolve));});
  const install = runtime('node-gyp/lib/install.js');
  for (const bad of [false, true]) {
    badChecksum = bad;
    const devDir = path.join(directory, bad ? 'bad' : 'good');
    let rollbacks = 0;
    const gyp = {devDir, opts: {'dist-url': `http://127.0.0.1:${server.address().port}`, target: version},
      package: {installVersion: 9}, commands: {remove: async () => {rollbacks++;await fsp.rm(path.join(devDir, version), {recursive: true, force: true});}}};
    if (bad) {
      await assert.rejects(install(gyp, []), /local checksum .* not match remote/);
      assert.equal(rollbacks, 1);
      assert.equal(fs.existsSync(path.join(devDir, version)), false);
    } else {
      await install(gyp, []);
      assert.equal(fs.readFileSync(path.join(devDir, version, 'include/node/node.h'), 'utf8'), 'synthetic header');
      assert.equal(fs.readFileSync(path.join(devDir, version, 'installVersion'), 'utf8'), '9\n');
      assert.equal(fs.existsSync(path.join(devDir, version, 'ignored.txt')), false);
      assert.equal(rollbacks, 0);
    }
  }
  assert.equal(requests.length, 4);
});
