'use strict';

// Build-only source overlay. Original npm archive integrity is checked by
// prepare_npm.cjs first; these pins also refuse a different extracted source.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const expectedPaths = ['lib/utils/tar.js', 'lib/commands/stage/download.js'];

module.exports = function applyNpmTar8(directory) {
  const metadata = JSON.parse(fs.readFileSync(path.join(__dirname, 'UPSTREAM.json')));
  const packageFile = path.join(directory, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(packageFile));
  if (pkg.name !== 'npm' || pkg.version !== '12.2.1' ||
      metadata.upstream_name !== 'npm' || metadata.upstream_version !== '12.2.1' ||
      metadata.revision !== 'onesa.tar8.1' || !Array.isArray(metadata.files) ||
      JSON.stringify(metadata.files.map(file => file.path)) !== JSON.stringify(expectedPaths)) {
    throw Error('npm tar consumer source profile');
  }
  const replacements = metadata.files.map(file => {
    if (!/^[a-f0-9]{64}$/.test(file.upstream_sha256) || !/^[a-f0-9]{64}$/.test(file.patched_sha256)) throw Error('npm tar consumer pins');
    const target = path.join(directory, file.path);
    const original = fs.readFileSync(target);
    const patched = fs.readFileSync(path.join(__dirname, file.path));
    if (sha(original) !== file.upstream_sha256 || sha(patched) !== file.patched_sha256) throw Error('npm tar consumer source identity');
    return {target, patched};
  });
  // Validate both files before changing either one; build failures never produce
  // a deployable tool image. No upstream dependency or license is rewritten.
  for (const {target, patched} of replacements) fs.writeFileSync(target, patched);
  fs.writeFileSync(path.join(directory, 'onesa-tar8-source.json'), JSON.stringify(metadata, null, 2) + '\n');
};
