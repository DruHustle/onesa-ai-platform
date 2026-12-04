'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const {execFile} = require('node:child_process');
const {createRequire} = require('node:module');

const source = process.env.ONESA_NPM_CODE || '/opt/onesa-npm-code';
const cli = path.join(source, 'bin/npm-cli.js');
const requireFrom = createRequire(path.join(source, 'package.json'));

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'onesa-real-npm-'));
  fs.writeFileSync(path.join(directory, 'user.npmrc'), '', {mode: 0o600});
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  return directory;
}

function run(args, cwd, directory) {
  return new Promise((resolve, reject) => execFile(process.execPath, [cli, ...args], {
    cwd, timeout: 20000, maxBuffer: 1024 * 1024,
    env: {PATH: process.env.PATH, HOME: directory, NPM_CONFIG_USERCONFIG: path.join(directory, 'user.npmrc'),
      NPM_CONFIG_CACHE: path.join(directory, 'cache'), NPM_CONFIG_AUDIT: 'false', NPM_CONFIG_FUND: 'false',
      NPM_CONFIG_IGNORE_SCRIPTS: 'true', NPM_CONFIG_UPDATE_NOTIFIER: 'false'},
  }, (error, stdout, stderr) => error ? reject(Object.assign(Error(stderr || error.message), {code: error.code})) : resolve(stdout)));
}

test('complete owner npm CLI packs and installs local archives with exact patched source', {timeout: 30000}, async t => {
  assert.equal(requireFrom('./package.json').version, '12.2.1');
  assert.equal(requireFrom('tar/package.json').version, '8.0.5');
  const provenance = requireFrom('./onesa-tar8-source.json');
  for (const file of provenance.files) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(source, file.path))).digest('hex'), file.patched_sha256);
  }
  const directory = fixture(t);
  const packageDir = path.join(directory, 'package');fs.mkdirSync(packageDir);
  fs.mkdirSync(path.join(packageDir, 'bin'));
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({name: 'onesa-npm-fixture', version: '1.0.0',
    bin: {fixture: 'bin/run.js'}, patchedDependencies: {'example@1.0.0': 'patches/example.patch'}}));
  fs.writeFileSync(path.join(packageDir, 'bin/run.js'), 'synthetic-only\n', {mode: 0o644});
  const report = JSON.parse(await run(['pack', '--json', '--offline', '--pack-destination', directory], packageDir, directory));
  assert.deepEqual(Object.keys(report), ['onesa-npm-fixture']);
  const packed = report['onesa-npm-fixture'];
  assert.equal(packed.name, 'onesa-npm-fixture');
  assert.ok(packed.files.some(file => file.path === 'bin/run.js' && (file.mode & 0o111)));
  const filename = path.join(directory, packed.filename);
  const consumer = path.join(directory, 'consumer');fs.mkdirSync(consumer);
  fs.writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({name: 'onesa-consumer-fixture', version: '1.0.0',
    dependencies: {'onesa-npm-fixture': 'file:' + filename}}));
  await run(['install', '--package-lock-only', '--offline'], consumer, directory);
  await run(['ci', '--offline'], consumer, directory);
  const installed = path.join(consumer, 'node_modules/onesa-npm-fixture');
  assert.equal(JSON.parse(fs.readFileSync(path.join(installed, 'package.json'))).patchedDependencies, undefined);
  assert.equal(fs.readFileSync(path.join(installed, 'bin/run.js'), 'utf8'), 'synthetic-only\n');
  assert.ok(fs.statSync(path.join(installed, 'bin/run.js')).mode & 0o111);
});

test('complete npm staged-download command awaits manifest contents and rejects malformed archives', {timeout: 30000}, async t => {
  const directory = fixture(t);
  const tar = requireFrom('tar');
  const {buffer} = require('node:stream/consumers');
  const name = 'onesa-staged-fixture';
  const valid = await buffer(tar.create({gzip: true}, [new tar.WriteEntry({path: 'package/package.json', mode: 0o644},
    JSON.stringify({name, version: '1.0.0'}))]));
  let response = valid;
  const stageId = '00000000-0000-4000-8000-000000000001';
  let requests = 0;
  const server = http.createServer((request, reply) => {
    assert.equal(request.method, 'GET');
    assert.equal(request.url, `/-/stage/${stageId}/tarball`);
    assert.equal(request.headers.authorization, undefined);
    requests++;reply.setHeader('content-type', 'application/octet-stream');reply.end(response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {server.closeAllConnections();await new Promise(resolve => server.close(resolve));});
  const registry = `http://127.0.0.1:${server.address().port}/`;
  const args = ['stage', 'download', stageId, '--registry', registry, '--json', '--fetch-retries=0'];
  const report = JSON.parse(await run(args, directory, directory));
  assert.equal(report[name].name, name);
  const downloaded = path.join(directory, `${name}-1.0.0-${stageId}.tgz`);
  assert.deepEqual(fs.readFileSync(downloaded), valid);
  fs.unlinkSync(downloaded);
  response = Buffer.from('synthetic invalid archive');
  await assert.rejects(run(args, directory, directory));
  assert.equal(fs.existsSync(downloaded), false);
  assert.equal(requests, 2);
});
