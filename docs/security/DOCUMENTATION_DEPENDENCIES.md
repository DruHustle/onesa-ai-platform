# Documentation dependency security and compatibility

## 1 January 2027 December advisories

Advisories published in December affected the site's packages, the
owner release tools, the contract generator and the native build tools. No threshold
changed and no finding is excluded. The locks now select:

| Package | Before | Now | Where |
| --- | --- | --- | --- |
| tar | 8.0.5 | 8.2.2 | owner Vercel and npm tools |
| glob | 14.0.7 | 15.0.14 | owner tools, native build tools |
| minimatch | 11.0.10 and 11.0.12 | 11.0.28 | all matcher consumers and the callable adapter 1.0.3 |
| @isaacs/nonrecursive-glob-match | 1.1.0 | 1.1.15 | dependency of minimatch |
| ws | 7.5.14 and 8.23.1 | 7.5.16 and 8.23.4 | Docs, owner tools, native build tools |
| js-yaml | 4.3.2 | 4.3.3 | Docs, owner tools, contract generator, native build tools |
| node-forge | 1.4.4 | 1.5.0 | native build tools |
| semver | 6.3.1 and 7.8.5 | 6.3.2 and 7.8.6 | Chat, twin authoring tools |
| @redocly/openapi-core | 1.34.20 | 1.34.25 | contract generator |
| transformers | 5.19.0 | 5.25.0 | training candidate list, not installed or tested |
| html-minifier-terser | 6.1.0 and 7.2.0 | removed | Docs |

Every html-minifier-terser release up to and including 8.0.0 is affected by
[GHSA-fqqw-8w82-9whr](https://github.com/advisories/GHSA-fqqw-8w82-9whr) and seven related
advisories, and no fixed release exists. The private package
`@onesa/html-minifier-passthrough` 1.0.0 takes its place and returns the HTML
unchanged, which Docusaurus also does with `SKIP_HTML_MINIFICATION=true`. Pages are
slightly larger. npm audit cannot evaluate a removed package, so a Docs security test
fails if a real copy of the minifier returns to the lock if either
consumer resolves another package, or if the Docusaurus minifier changes the markup.

swagger-ui-react 5.33.1 pins js-yaml 4.3.2 exactly, as does its newest release 5.36.0.
A scoped override selects 4.3.3. Remove it once Swagger UI accepts the fixed release.

glob 15 removed its streaming functions. No owner tool calls them, and the
cancellation test now covers the promise and the async iterator. In the native build
tools only an unused helper of `@expo/cli` refers to them.

Keep minimatch below 11.0.29 in the owner npm runtime. Later releases let a pattern
without slashes match every folder in a partial match. ignore-walk 9.0.1 relies on the
earlier behavior, so `npm pack` would include an excluded folder such as `secrets/`
when a later line re-includes a file, for example `!.env.example`. The packlist test
covers this case.

The maintainers have published four newer advisories that GitHub's database did not list
on 1 January 2027. GHSA-58cg-cf7x-xrp8 (medium) and GHSA-j45f-28x4-x885 (low) are fixed in
minimatch 11.0.33 and 11.0.31. GHSA-c239-qjhw-c3qg and GHSA-wrmj-w8jm-xw4g (both low) are
fixed in glob 15.0.20 and 15.0.21. The selected versions are affected. The patterns these
tools process come from this repository. Move every consumer except the owner npm runtime
to minimatch 11.0.33 and glob 15.0.21 next, before the audits start to report them.

The separate lock for the local macOS embedding service,
`embedding_service/requirements-macos.lock`, was not changed. It still selects
transformers 5.19.0, filelock 4.1.0, opentelemetry-api 1.45.1 and setuptools 84.0.0,
which have published advisories. The service listens only on 127.0.0.1 and does not use
`transformers serve`. Its README requires a new local qualification before the lock changes.

## 24 December 2026 DOM, parser and release-tool updates

The Docs audit reported new advisories in packages the site already used. No
threshold changed and no finding is excluded. The lock now selects:

| Package | Before | Now | Reason |
| --- | --- | --- | --- |
| domutils | 2.8.0 and 3.2.2 | 4.1.2 | [GHSA-42h4-gpjh-8xhf](https://github.com/advisories/GHSA-42h4-gpjh-8xhf) and four related advisories |
| parse5 | 7.3.0 | 8.1.1 | [GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84) |
| hast-util-raw | 9.1.0 | 9.2.2 | first line that accepts parse5 8 |
| axios | 1.20.0 | 1.22.0 | [GHSA-26pv-57r2-4g6r](https://github.com/advisories/GHSA-26pv-57r2-4g6r) and [GHSA-6746-99mh-37fc](https://github.com/advisories/GHSA-6746-99mh-37fc) |
| es-toolkit | 1.52.0 | 1.54.0 | [GHSA-mc5p-3gj7-h877](https://github.com/advisories/GHSA-mc5p-3gj7-h877) |
| postcss-selector-parser | 7.1.6 | 7.2.1 | [GHSA-67xj-gfww-g738](https://github.com/advisories/GHSA-67xj-gfww-g738) |
| semver | 6.3.1 and 7.8.5 | 6.3.2 and 7.8.6 | [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) |

css-select, cheerio, cheerio-select, svgo, htmlparser2, renderkid and the
Docusaurus packages were listed only because they depend on domutils. domutils has
no fixed 2.x or 3.x release, and cheerio-select has no release for domutils 4. The
installed consumers use functions that domutils 4 keeps unchanged, plus `isTag`,
which version 4 no longer forwards from domhandler. The private adapter
`@onesa/domutils-node-checks` 1.0.0 therefore exports the unmodified upstream
`domutils@4.1.2` together with six upstream domhandler checks. The real package name
and version stay in the lock, so npm audit still evaluates them.

parse5 8 is ESM-only. Node 24 loads it for cheerio and its tree adapter, as it
already does for css-what 8. The installed-package tests cover consecutive low
surrogates, deep and wide documents and nested feed items. They also compare blog
feed rewriting, positional selectors, build-error output, SVG optimization and raw
HTML in Markdown with results recorded on the previous packages.

## 7 December 2026 matcher update

[GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w) affects
upstream minimatch 11.0.6 through 11.0.9. The scoped pins and the callable
adapter's `minimatch-fixed` dependency now resolve upstream minimatch 11.0.10
through npm overrides for Chat, Docs, the contract generator and both owner CLI
runtimes. The release has the same dependencies, engines and BlueOak-1.0.0
licence as 11.0.8. The adapter's packed source, archives and provenance are unchanged.

## 12 December 2026 callable adapter 1.0.2

The callable adapter now declares upstream minimatch 11.0.10 itself. Version 1.0.1
still declared 11.0.8, so Dependabot reported
[GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w) against
its manifest, although the 7 December overrides already installed 11.0.10. Those
`minimatch-fixed` overrides are now redundant and are removed from Docs, the owner
CLI and the contract generator. The adapter code, upstream implementation and
BlueOak-1.0.0 licence are unchanged. The regenerated archive and provenance replace
1.0.1 in all three consumers. The other vendored backports repack byte-identically.

## 12 December 2026 selector parser pin

The Docs audit reported css-what 6.2.2 for
[re-emitted rule delimiters](https://github.com/advisories/GHSA-4x64-245j-54h4),
[parser stack exhaustion](https://github.com/advisories/GHSA-2xp8-p559-r942) and
[serializer stack exhaustion](https://github.com/advisories/GHSA-9j36-46c5-8qff).
It reaches Docs through css-select 4 in renderkid and css-select 5 in cheerio-select
and svgo 3. Only css-select 7 accepts the fix, and the current renderkid and
cheerio-select releases still require older versions. An override selects css-what
8.1.0, an ES module that Node 24 loads for those CommonJS callers. A Docs security
test checks the advisory proof of concept, a 5,000-level selector, real css-select,
cheerio and renderkid output, and a single locked copy. Remove the override once
those callers move to css-select 7 upstream.

## 4 December 2026 release pins

The 4 December security release moved Docs to webpack-dev-server 6.1.0, with
overrides for cross-spawn 7.1.2, Terser 5.51.4, ws 7.5.14 and ws 8.23.1. It reached
`dev` through the 9 December reconciliation of `main`. webpack-dev-server 6 no
longer installs SockJS or faye-websocket, so the 2 December websocket-driver 0.8.3
override and its echo tests are retired. A Docs security test now fails if that
chain returns to the lock. The owner release tools use glob 14.0.7. The callable
adapter keeps its 2 December archive and provenance.

## 2 December 2026 dependency refresh

The exact-source platform audits identified newly published advisories in the
existing build tools. Keep their audit thresholds unchanged. Scoped matcher pins
now select upstream minimatch 11.0.8 for
[quadratic compilation](https://github.com/advisories/GHSA-cf2h-pxjq-68xw),
[literal escaping](https://github.com/advisories/GHSA-c859-jr93-m5j4) and
[cache retention](https://github.com/advisories/GHSA-hqmv-qgp3-jx75). The callable
adapter increments to 1.0.1, with regenerated archives and provenance for Docs,
the owner CLI and the contract generator. Its upstream implementation and Blue
Oak license remain intact. Existing real-consumer tests also check literal
escaping and a long wildcard pattern inside the bounded worker.
The owner tools also use glob 14.0.6 for its
[ignore-pattern expansion limit](https://github.com/advisories/GHSA-qxr8-q827-836c).
Their real ignore-pattern calls must refuse excessive expansion in bounded child
processes, while the existing cancellation, workspace and packlist checks remain.

The affected locks select compatible fixed releases of
[cross-spawn](https://github.com/advisories/GHSA-ghv9-86vm-4v8m),
[http-proxy-middleware](https://github.com/advisories/GHSA-hvp5-3mrg-q5hg),
[Terser](https://github.com/advisories/GHSA-6jpm-p5cq-9q44) and
[ws](https://github.com/advisories/GHSA-37g9-w4hg-h9qr). The existing SockJS/Faye
chain needs a scoped websocket-driver 0.8.3 override because its 0.7 range cannot
select the upstream fixes for
[malformed messages](https://github.com/advisories/GHSA-v36f-rjg3-3v46),
[unsolicited pong](https://github.com/advisories/GHSA-9g4r-f5gq-qjrr),
[empty fragments](https://github.com/advisories/GHSA-7487-9gcw-9w8w) and
[input after close](https://github.com/advisories/GHSA-v674-7268-hvqh). Version 0.8.3
also retains the upstream follow-up fixes for buffered handshake data and closing
state. The tests exercise an actual local SockJS/Faye echo, server pong/close
handling and Terser source-map inclusion controls. No framework major is changed.

The frontend runtime independently requires Alpine libcrypto3/libssl3 3.5.10-r0
or later. The [Alpine 3.24 security database](https://secdb.alpinelinux.org/v3.24/main.json)
records the fixes for CVE-2026-107494 and CVE-2026-124709. This preserves the pinned
Node base and existing runtime hardening. The rebuilt image must still pass its
full advisory scan; package resolution or local tests do not establish that result.

## 28 October 2026 deepmerge backport

The mandatory all-severity Docs audit now reports
[GHSA-gcqx-w48m-w2h4](https://github.com/advisories/GHSA-gcqx-w48m-w2h4).
The official registry still supplies4.3.1 and no patched release. The reported
null-placeholder exploit was reproduced against that exact integrity-checked
package. A local, unpublished `@onesa/deepmerge`4.3.1-onesa.2 backport skips
`__proto__` in both object-copy loops before reading or assigning its value.
Source, CommonJS and UMD distributions carry the same focused change, derived
from the [reviewed upstream proposal](https://github.com/TehShrike/deepmerge/pull/274).
This is an Onesa patch, not an upstream-approved release. Original MIT attribution,
archive identity, exact diffs and portable package integrity are preserved.

Every SVGR and Swagger consumer must resolve the reviewed bytes. Regressions
exercise poisoned source/target objects, null-prototype targets, primitive nested
placeholders, arrays and getters, plus ordinary nested/symbol/custom merges in both
shipped distributions. Full Docusaurus builds and Swagger compatibility remain
required. The audit threshold and advisory checks are unchanged; a zero audit
report alone cannot establish the safety of a private fork. This source change
does not establish a hosted deployment or authorize publication.

Updated 2026-10-09 · internal engineering · documentation 0.2.0.

## Finding and remediation

The original docs lockfile audit reported 33 affected dependency entries (29 high, 4 moderate). These were propagated from two root packages, rather than 33 distinct root vulnerabilities. Current upstream releases still have no published remediation for [braces GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm) and [sprintf-js GHSA-hp3w-g68c-fv3c](https://github.com/advisories/GHSA-hp3w-g68c-fv3c).

Repository-local, private backports implement the fixes under packages/security. These are explicitly named @onesa/braces 3.0.3-onesa.2 and @onesa/sprintf-js 1.1.3-onesa.2; they are not claimed to be upstream releases. Original MIT and BSD-3-Clause notices remain. There is no new project-wide license and no registry publication. Exact source diffs, source/archive hashes and portable tarballs are reviewable. The lockfile resolves every affected transitive consumer to these implementations. npm audit has no registered upstream advisory against local forks, so the audit result alone is insufficient: behavioral security and installed-source integrity tests are mandatory.

## Backport boundaries

braces retains upstream parsing/compilation/expansion APIs. The parser rejects nesting above 64 before recursive cleanup; compile, expand and stringify validate direct AST inputs iteratively. The validation bounds node count, rejects child cycles and permits legitimate parent/previous links. Hard bounds cannot be disabled with options. Exceeding them produces controlled ERR_BRACES_MAX_DEPTH or ERR_BRACES_MAX_NODES errors, rather than native stack exhaustion. Normal globs, escaping, ranges and upstream range limits remain supported.

sprintf-js retains sprintf/vsprintf, named arguments, flags and ordinary numeric formatting. Numeric precision saturates at 0–100 for e/f and 1–100 for g before native formatting; padding width saturates at 10000. Excessive specifiers produce bounded output instead of native precision/allocation failure. Per-call placeholder copies leave the parsed cache intact. These deliberate limits are recorded in the package README and tests.

## Supported runtime and peers

Earlier documentation qualification used Node 24.21.0; new security candidates use Node 24.22.1. CI uses Node 24. A checksum-verified optional native runtime lives in ignored data/runtime/node24-24.22.1; install with `.venv/bin/python scripts/local/install_node24.py`. Make automatically prefers it when present, without modifying system executables. The official distribution and SHA-256 list come from nodejs.org; no system package installer is used.

The docs project uses React/React DOM 18.3.1, the supported intersection of Docusaurus and its Swagger dependencies, with matching TypeScript types. The separate Onesa Chat application retains its existing React version. Runtime and peer alignment remove the earlier unsupported engine/React dependency warnings.

## Reproduction and release checks

```bash
npm --prefix onesa-ai-platform-frontend/apps/docs ci
make docs-security-test
make docs-assets docs-public docs-internal
make docs-release-check
make docs-browser
```

Use Node 24 on PATH for direct npm commands, or the repository-local bin directory. The release gate runs the full adversarial/compatibility suite, validates installed source and tarball hashes, type-checks docs, verifies classified artifacts and runs an unsuppressed npm audit at all severities. CI enforces the same controls. Live browser verification exercises Swagger Try it out/Execute/response rendering in addition to search, PDFs, authorization, revocation, navigation and real assistant generation.

For a backport change, review the source/diff, increment its local version, regenerate exact patches, run `make docs-security-pack`, update direct tarball specs, reinstall and commit reviewed sources, archives, provenance and lockfile together. Changing a tarball under the same version risks cached installations; integrity tests intentionally reject stale files. Replace a backport with an official compatible fixed release only after these regressions and both scope builds pass. Never remove an advisory from the audit, spoof an upstream release, or mark a local fork safe based solely on a zero audit result.

The dependency blocker is resolved locally. Publication still requires an explicitly authorized target/workflow; this change publishes nothing. Semantic embedding, NVIDIA, provider and production qualification are separate outstanding milestones, not package-release failures.

## 24 October 2026 source patches

The Docs lock narrowly updates body-parser 1.20.9, Fast URI 3.1.9 and
serialize-javascript 7.1.3. The existing backports and unrelated locks are retained.
These dependencies participate in the build/dev toolchain; static hosting does not
run Express. A fixed lock does not establish a rebuilt or accepted hosted artifact.
Authoritative advisories: [body-parser](https://github.com/advisories/GHSA-27r3-jxmh-p828),
[Serialize JavaScript](https://github.com/advisories/GHSA-m5mm-p8h7-m29v).
Chat's development tooling resolves Zod 4.6.6 for
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).
Full locked installs, behavioral backport checks, all-severity audits and final
runtime/artifact qualification remain separate required evidence.

The Node 24.22.1 runtime patch follows the [official 21 October security release](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases), including the bundled Brotli decoder fix. OS Brotli in the separate file scanner is independently constrained to Alpine 1.2.1-r0 or later; a clean npm audit does not cover either native runtime.
