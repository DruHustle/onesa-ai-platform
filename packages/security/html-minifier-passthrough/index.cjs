'use strict';

// Docusaurus and html-webpack-plugin load html-minifier-terser by name. Every release
// of it rewrites some valid HTML into markup that browsers read differently, so the
// documentation keeps the HTML exactly as React rendered it.
exports.minify = async html => {
  if (typeof html !== 'string') throw new TypeError('HTML must be a string');
  return html;
};
