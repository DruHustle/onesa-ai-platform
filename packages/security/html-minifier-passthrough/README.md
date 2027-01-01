# HTML minifier replacement without minification

This private package takes the place of `html-minifier-terser` in the documentation
build. Its `minify` function returns the HTML unchanged. It contains no code from
html-minifier-terser and does not claim to be a release of it.

Every html-minifier-terser release up to and including 8.0.0 is affected by
<https://github.com/advisories/GHSA-fqqw-8w82-9whr>,
<https://github.com/advisories/GHSA-8hjf-fpv2-qp3w>,
<https://github.com/advisories/GHSA-xj2w-hgmw-33h3>,
<https://github.com/advisories/GHSA-xwg2-h89f-j6f4>,
<https://github.com/advisories/GHSA-8qm5-hj8f-2jcg>,
<https://github.com/advisories/GHSA-rhj3-8v7v-9x9v>,
<https://github.com/advisories/GHSA-64vc-xmc6-68xc> and
<https://github.com/advisories/GHSA-w94h-pxwq-2r67>. No fixed release exists, and
html-minifier-next, up to its
newest release 9.1.4, is affected by all of them too.

`@docusaurus/bundler@3.10.2` calls `minify` while it writes the static pages, and
`html-webpack-plugin@5.6.8` can call it for the development server. Docusaurus offers
the same behavior through `SKIP_HTML_MINIFICATION=true`, but the package would still
be installed. Bundled script and style files are minified separately and are not
affected. Inline scripts in the pages are no longer minified. Pages become slightly
larger; their content and React hydration do not change.

This package removes the vulnerable code, so npm audit no longer reports it. Remove
the replacement when Docusaurus and html-webpack-plugin accept a fixed release.
