# Scoped minimatch callable adapter

This private adapter exports the callable `minimatch` function from the exact
upstream `minimatch@11.0.33` package. It contains no legacy matcher implementation
and does not claim to be an upstream release or a complete minimatch 3 API shim.
Only `serve-handler@6.1.7`, `@ts-morph/common@0.11.1` and
`@redocly/openapi-core@1.34.25`, whose installed code calls
`require('minimatch')(path, pattern)`, receive this override. Modern consumers
receive upstream minimatch directly.

The upstream release addresses
<https://github.com/isaacs/minimatch/security/advisories/GHSA-g3hv-75wg-m249>,
<https://github.com/advisories/GHSA-cf2h-pxjq-68xw>,
<https://github.com/advisories/GHSA-c859-jr93-m5j4>,
<https://github.com/advisories/GHSA-hqmv-qgp3-jx75>,
<https://github.com/advisories/GHSA-3924-r96c-gp9w>,
<https://github.com/advisories/GHSA-2mvf-44v5-7m6v>,
<https://github.com/advisories/GHSA-49wm-jrhm-7jr8>,
<https://github.com/advisories/GHSA-x3pc-7mcg-p4r2>,
<https://github.com/advisories/GHSA-69rp-mmxg-f33g>,
<https://github.com/advisories/GHSA-p9q2-3w37-w9wr>,
<https://github.com/isaacs/minimatch/security/advisories/GHSA-j45f-28x4-x885> and
<https://github.com/isaacs/minimatch/security/advisories/GHSA-58cg-cf7x-xrp8>.
Its nonrecursive matcher and bounded pattern preprocessing are retained unchanged.
The dependency alias avoids self-resolution when this adapter is installed under
the legacy `minimatch` dependency name. All three lockfiles record the real upstream
archive and integrity. `UPSTREAM.json` records its provenance and
`UPSTREAM_LICENSE.md` preserves the upstream Blue Oak license; this adapter grants
no new license to other Onesa source.

The repository's package provenance records every source file, shipped file and
archive hash, including the identical copy in the isolated owner tool image.
Required installed-artifact regressions exercise documentation serving, Swagger
file allowlists, TypeScript project glob selection, owner file tracing, ordinary
glob syntax and adversarial pattern growth. Audit thresholds remain unchanged.
Remove the adapter when these consumers support a fixed upstream callable
or named-export release directly.
