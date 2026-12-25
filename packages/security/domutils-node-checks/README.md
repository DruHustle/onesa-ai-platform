# domutils with its former node checks

This private adapter re-exports the exact upstream `domutils@4.1.2` package and
adds the six node checks (`isTag`, `isText`, `isCDATA`, `isComment`, `isDocument`
and `hasChildren`) that domutils 4 stopped forwarding from `domhandler`. The checks
come from upstream `domhandler@6.0.1`. It contains no traversal code of its own and
does not claim to be an upstream release.

domutils 4.1.0 is the first release that fixes
<https://github.com/advisories/GHSA-42h4-gpjh-8xhf>,
<https://github.com/advisories/GHSA-67qx-9g9r-35qr>,
<https://github.com/advisories/GHSA-qx47-vpjg-465w>,
<https://github.com/advisories/GHSA-f3vc-4w2g-4762> and
<https://github.com/advisories/GHSA-5pwf-qwq7-cwxj>; no 2.x or 3.x fix exists.
The documentation build still installs css-select 4 (renderkid) and 5 (svgo 3 and
cheerio-select), which call `isTag` on the domutils module. cheerio-select has no
release that accepts domutils 4 or css-select 7, so upgrading each consumer is not
possible.

The dependency alias keeps the real package name and version in the lockfile, so
npm audit continues to evaluate `domutils@4.1.2` against future advisories.
`UPSTREAM.json` records its provenance and `UPSTREAM_LICENSE.md` preserves the
upstream BSD-2-Clause license; this adapter grants no new license to other Onesa
source. Installed-artifact regressions cover deep and wide hostile documents, blog
feed processing, build-error rendering and SVG optimization. Audit thresholds remain
unchanged. Remove the adapter when cheerio-select, renderkid and svgo support
domutils 4 directly.
