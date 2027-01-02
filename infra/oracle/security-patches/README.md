# Owner tool security patches

These packages carry a source fix that has no upstream release yet.
`UPSTREAM.json` binds the original npm tarball's URL, SHA-512 integrity, SHA-256 and
license, the explicit source patch, and the reproducible replacement archive. All
original package files and the license are retained. The archives are local to the
owner tools; no package is published to npm, and none is an official upstream release.

## promzard 4.0.1-onesa.1

Advisory: [GHSA-fc4x-77cm-c82f](https://github.com/advisories/GHSA-fc4x-77cm-c82f)
(CVE-2026-127109), which affects every upstream release up to and including 4.0.0.

promzard writes its context keys into the parameter list of a function that it
generates and runs. A crafted key could therefore contain code. `npm init` reaches
this path through `init-package-json`.

The patch reads the keys once and accepts a key only if it matches the ECMAScript
identifier grammar and is not a reserved word. Any other key raises a `TypeError`
with the code `EINVALIDCONTEXTKEY` before any source is generated. Words that are
reserved only in strict mode, such as the `package` key that `init-package-json`
passes, remain valid. Templates, prompts and results are otherwise unchanged. A
template file is still trusted code, as upstream documents.

The version is above the affected range because the archive contains the fix. The
package keeps its real name in the lock, so npm audit evaluates it against later
advisories. No advisory is excluded and no audit threshold changes. An audit result
does not prove the patch: the regression tests do, and they run in the same CI step
as the audit. They execute the hostile keys, compare ordinary templates and a real
`init-package-json` run, and compare the installed files with this archive.

Remove the patch when upstream publishes a fixed release.

## ignore-walk 9.0.1+onesa.1

ignore-walk 9.0.1 itself has no advisory. It needs this patch to work with a fixed
minimatch. [GHSA-58cg-cf7x-xrp8](https://github.com/isaacs/minimatch/security/advisories/GHSA-58cg-cf7x-xrp8)
affects minimatch up to and including 11.0.31.

From 11.0.29 on, minimatch lets a pattern without slashes match every folder in a
partial match when `matchBase` is set. ignore-walk uses that call to decide whether to
enter an excluded folder. Without the patch, `npm pack` includes an excluded folder
such as `secrets/` when a later line re-includes a file name, for example
`!.env.example`.

The patch runs only those partial matches with a second copy of the rule that does not
set `matchBase`. In about 7,900 comparisons (about 660 random folder trees with
12 random ignore files each) the file lists were identical to unpatched ignore-walk with
minimatch 11.0.28. The packlist tests cover the known cases.

Remove the patch when upstream ignore-walk handles this itself.

## Reproduce and verify

Follow `../tar8-patches/README.md`; the same script rebuilds and verifies both sets.
