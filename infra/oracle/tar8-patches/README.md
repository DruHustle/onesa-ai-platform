# Owner tool archive consumers

The isolated Vercel and npm tools use the genuine upstream `tar@8.2.4` package.
Their six existing tar consumers need API changes because tar 8 replaces the
old Node writable/Minipass APIs with promise, Web Stream, and explicit synchronous
operations. Replacing the dependency version alone does not provide compatibility.

`UPSTREAM.json` binds each original npm tarball's URL, SHA-512 integrity, SHA-256,
license files, explicit source patch, and reproducible replacement archive. All
original package files and licenses are retained. The `+onesa.tar8.2` build
metadata distinguishes these local modifications while preserving upstream
version precedence for semver and advisory ranges. The archives are local to the
owner tools; no package is published to npm.

## Changes

- Vercel container downloads keep their pinned checksum, synchronous extraction
  before temporary-file cleanup, and existing OCI layer path filter.
- Vercel Node and Python installers pass the actual response stream to the tar 8
  extraction promise. Windows ZIP handling and Python symlink repair remain.
- `node-pre-gyp` local, HTTP, and authenticated extraction callbacks settle after
  filesystem writes finish. Package creation bridges the promise to one callback.
- `pacote` adapts Web Streams to its existing Minipass API, awaits extraction, and
  retains link rejection, traversal protection, ignore-file precedence and modes.
  It strips the top-level manifest's `patchedDependencies` using a separate
  in-memory entry; inode sharing cannot redirect another file to that content.
  Executable bits are applied to the final write entry using the package prefix.
- `node-gyp` retains the checksum transform and validates the complete download
  before copying headers from its temporary directory.
- `libnpmdiff` consumes Web Streams and awaits entry contents from both archives.
  Invalid archives are rejected, and file selection and diff modes remain.
- The separately downloaded npm 12.2.1 source has two additional callers for
  tarball contents and staged-package inspection. A build-only, hash-bound
  overlay in `npm-runtime/vendor/onesa-npm-tar8-12.2.1` converts both to awaited
  listing. The complete official archive integrity is checked first, and both
  original file hashes must match before either replacement is written. npm's
  original license and source-patch provenance accompany the overlay.

Revision `tar8.2` changes only the declared tar version, from 8.0.5 to 8.2.4. That is
the first release outside every tar advisory published up to 1 January 2027. The source
changes are the same as in `tar8.1`, which the npm overlay keeps as its revision.

The pinned Vercel/npm tool versions, credential custody, provider protocols,
deployment authority and existing security thresholds are unchanged. The
`npm-packlist` version is pinned, and `ignore-walk` is installed from `../security-patches`.
All owner Docker recipes copy the local vendor inputs before `npm ci`.

## Reproduce and verify

Place the exact original registry archives listed in `UPSTREAM.json`, here and in
`../security-patches`, in a private temporary directory as `<slug>.tgz`. No credentials or application data are used.

```sh
python3 scripts/ci/build-tar8-vendors.py --upstream-dir /path/to/original-archives
npm ci --ignore-scripts --prefix infra/oracle/vercel-tools
npm ci --ignore-scripts --prefix infra/oracle/npm-runtime
node --test scripts/release/oracle_dependency_security.test.cjs scripts/release/oracle_tar_consumers.test.cjs
node scripts/ci/audit-patched-picomatch.mjs
```

The reproducer verifies each input and patch before applying it in a temporary
directory. It does not install dependencies or run package lifecycle scripts.
`--write` is an explicit regeneration step for source review. It does not grant
release or production authority.

Consumer tests run the installed source and real archive/filesystem operations
with synthetic bytes and loopback or stubbed transport. They cover completion,
source failures, checksum rejection, package selection, executable permissions,
hardlinked manifests, malformed archives, path containment, and callback count.
The existing full owner CLI protocol and image checks remain required in CI.
