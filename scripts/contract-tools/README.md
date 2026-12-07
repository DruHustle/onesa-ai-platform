# API contract generator dependencies

These locked development tools generate the versioned client from the repository's
`docs/api/openapi.json`. They are separate from the backend and Chat runtime images.
Use Node 24 and install with `npm ci --ignore-scripts --prefix scripts/contract-tools`.

The exact `@redocly/openapi-core@1.34.20` dependency of `openapi-typescript@7.13.0`
receives a scoped callable adapter for upstream `minimatch@11.0.8`, which addresses
[globparts amplification](https://github.com/advisories/GHSA-g3hv-75wg-m249),
[quadratic compilation](https://github.com/advisories/GHSA-cf2h-pxjq-68xw),
[literal escaping](https://github.com/advisories/GHSA-c859-jr93-m5j4) and
[cache memory retention](https://github.com/advisories/GHSA-hqmv-qgp3-jx75).
An npm override resolves the adapter's `minimatch-fixed` to `minimatch@11.0.10`
for [GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w).
Redocly's installed `lib/utils.js` calls `require('minimatch')(url, pattern)` when
selecting configured HTTP headers. The adapter preserves that call shape without
changing the upstream matcher or downgrading the generator.

The versioned archive is copied byte for byte to the Docs, owner-tool and contract
consumers and is included in `packages/security/provenance.json`. Its packaged README
records these three separately tested consumers. The adapter delegates to the exact
upstream implementation and retains its license and integrity. Remove this override when a reviewed
compatible upstream generator dependency supports the fixed matcher directly.

After installation, run:

```sh
node scripts/contract-tools/matcher-security.test.cjs
python3 scripts/ci/npm_audit.py --prefix scripts/contract-tools
make api-client contract-check
git diff --exit-code -- docs/api/openapi.json onesa-ai-platform-frontend/packages/api-client/
```

The matcher tests check installed provenance, ordinary glob syntax, actual Redocly
header selection with synthetic responses, literal escaping, and bounded adverse pattern growth in
an isolated worker. They make no HTTP requests. The generator checks require the
usual locked backend environment and must leave generated OpenAPI and client bytes
unchanged. These local checks do not establish hosted acceptance.
