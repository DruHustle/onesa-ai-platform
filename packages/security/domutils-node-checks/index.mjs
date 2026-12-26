// css-select 4 and 5 and cheerio-select read these node checks from domutils, which
// stopped re-exporting them in version 4. Every other function is the fixed upstream.
export * from 'domutils-fixed';
export {hasChildren, isCDATA, isComment, isDocument, isTag, isText} from 'domhandler';
