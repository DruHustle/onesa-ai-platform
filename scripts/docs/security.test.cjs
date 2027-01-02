'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const {createRequire}=require('node:module');
const http=require('node:http');
const {callableConsumer,compatiblePatterns,boundedPattern}=require('../glob_security.cjs');
const root=path.resolve(__dirname,'../..');
const docsRequire=createRequire(path.join(root,'onesa-ai-platform-frontend/apps/docs/package.json'));
const braces=docsRequire('braces');
const {sprintf,vsprintf}=docsRequire('sprintf-js');
const manifest=JSON.parse(fs.readFileSync(path.join(root,'packages/security/provenance.json'),'utf8'));
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');

test('the Docs development server no longer installs the SockJS/Faye WebSocket chain',()=>{
 // webpack-dev-server 6 dropped SockJS and faye-websocket, so the scoped websocket-driver
 // 0.8.3 override from 2 December has nothing to fix. Reintroducing the chain must fail here
 // until a fixed driver and an actual echo test come back with it.
 assert.equal(docsRequire('webpack-dev-server/package.json').version,'6.1.0');
 for(const name of ['sockjs','faye-websocket','websocket-driver']){
  assert.throws(()=>docsRequire.resolve(name+'/package.json'),{code:'MODULE_NOT_FOUND'},name);
 }
 const lock=JSON.parse(fs.readFileSync(path.join(root,'onesa-ai-platform-frontend/apps/docs/package-lock.json'),'utf8'));
 const chain=Object.keys(lock.packages).filter(key=>/(^|\/)node_modules\/(sockjs|faye-websocket|websocket-driver)$/.test(key));
 assert.deepEqual(chain,[]);
});

test('Terser omits original source content unless explicitly requested',async()=>{
 const terser=docsRequire('terser');
 const code='const ownedValue = 7; console.log(ownedValue);';
 const original='/* synthetic source marker */\n'+code;
 const input={version:3,file:'intermediate.js',sources:['synthetic.js'],
  sourcesContent:[original],names:[],mappings:'AAAA'};
 for(const includeSources of [false,true]){
  const output=await terser.minify({'intermediate.js':code},{compress:false,mangle:false,
   sourceMap:{content:JSON.stringify(input),includeSources,asObject:true}});
  assert.ok(output.code.includes('ownedValue'));
  if(includeSources)assert.deepEqual(output.map.sourcesContent,[original]);
  else assert.equal(output.map.sourcesContent,undefined);
 }
});

test('GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff: CSS selectors are bounded and never re-emit structure',()=>{
 // css-what 8 is ESM-only; Node 24 loads it for the CommonJS css-select 4 (renderkid) and
 // 5 (cheerio-select, svgo 3). One deduplicated copy must remain at the patched release.
 assert.equal(docsRequire('css-what/package.json').version,'8.1.0');
 const lock=JSON.parse(fs.readFileSync(path.join(root,'onesa-ai-platform-frontend/apps/docs/package-lock.json'),'utf8'));
 const copies=Object.entries(lock.packages).filter(([key])=>/(^|\/)node_modules\/css-what$/.test(key)).map(([,entry])=>entry.version);
 assert.deepEqual(copies,['8.1.0']);
 const {parse,stringify}=docsRequire('css-what');
 const cssSelect=docsRequire('css-select');
 const {parseDocument}=docsRequire('htmlparser2');
 const doc=parseDocument('<main class="owned"><p data-k="1">one</p><p>two</p></main>');
 assert.equal(cssSelect.selectAll('main.owned > p[data-k="1"], p:nth-child(2)',doc).length,2);
 // 6.2.2 re-emitted ".scope{} body" for the escaped form and accepted the raw rule boundary.
 assert.equal(stringify(parse('.scope\\{\\} body')),'.scope\\{\\} body');
 assert.throws(()=>parse('.scope }body{color:red}x'),/Unmatched selector/);
 // 6.2.2 overflowed the call stack on this depth in both parse and stringify.
 const depth=5000;
 const nested=':not('.repeat(depth)+'p'+')'.repeat(depth);
 const ast=parse(nested);
 assert.equal(stringify(ast).length,nested.length);
 assert.equal(docsRequire('cheerio').load('<ul><li class="a">1</li><li>2</li></ul>')('li:not(.a)').length,1);
 const RenderKid=docsRequire('renderkid');
 const kid=new RenderKid();
 kid.style({'.owned':{marginLeft:'2'}});
 const plain=html=>kid.render(html).replace(/\u001b\[[0-9;]*m/g,'');
 // The two-column margin appears only when css-select matches the class selector.
 assert.equal(plain('<div class="owned">synthetic</div>'),'  synthetic');
 assert.equal(plain('<div class="other">synthetic</div>'),'synthetic');
 // svgo inlines a class rule only into the element css-select matches.
 const svg='<svg xmlns="http://www.w3.org/2000/svg"><style>.owned{fill:red}</style>'+
  '<rect class="owned" width="10" height="10"/><rect class="other" width="5" height="5"/></svg>';
 assert.equal(docsRequire('svgo').optimize(svg).data,
  '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h10v10H0z" style="fill:red"/><path d="M0 0h5v5H0z" class="other"/></svg>');
});

test('GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr, GHSA-qx47-vpjg-465w, GHSA-f3vc-4w2g-4762, GHSA-5pwf-qwq7-cwxj: every DOM consumer uses the fixed domutils',()=>{
 const lock=JSON.parse(fs.readFileSync(path.join(root,'onesa-ai-platform-frontend/apps/docs/package-lock.json'),'utf8'));
 const copies=Object.entries(lock.packages).filter(([key])=>/(^|\/)node_modules\/domutils(-fixed)?$/.test(key)).map(([key,entry])=>[key,entry.name,entry.version]);
 assert.deepEqual(copies,[['node_modules/domutils','@onesa/domutils-node-checks','1.0.0'],['node_modules/domutils-fixed','domutils','4.1.2']]);
 const entry=docsRequire.resolve('domutils');
 for(const [file,digest] of Object.entries(manifest['domutils-node-checks'].shipped_files))assert.equal(hash(fs.readFileSync(path.join(path.dirname(entry),file))),digest);
 const renderkid=createRequire(docsRequire.resolve('renderkid'));
 for(const [parent,resolver] of [['css-select',docsRequire],['htmlparser2',docsRequire],['cheerio',docsRequire],['cheerio-select',docsRequire],['css-select',renderkid],['htmlparser2',renderkid]]){
  assert.equal(createRequire(resolver.resolve(parent)).resolve('domutils'),entry,parent);
 }
 const DomUtils=docsRequire('domutils');
 const {parseDocument}=docsRequire('htmlparser2');
 // 3.2.2 needed quadratic or worse time on this chain, or overflowed the call stack.
 const depth=20_000;
 const deep=parseDocument('<i>'.repeat(depth)+'end');
 const nodes=DomUtils.findAll(()=>true,[deep]);
 assert.equal(nodes.length,depth);
 const started=performance.now();
 assert.deepEqual(DomUtils.removeSubsets([...nodes]),[nodes[0]]);
 assert.equal(DomUtils.textContent(deep),'end');
 assert.equal(DomUtils.getText(nodes[0]),'end');
 assert.equal(DomUtils.findOne(node=>node===nodes.at(-1),[deep]),nodes.at(-1));
 assert.equal(DomUtils.existsOne(node=>node.name==='b',[deep]),false);
 assert.ok(performance.now()-started<5_000);
 // Items nested in items no longer multiply the media they share.
 const items='<item>'.repeat(200)+'<media:content url="https://synthetic.invalid/a.png"/>'+'</item>'.repeat(200);
 const feed=DomUtils.getFeed(parseDocument('<rss><channel>'+items+'</channel></rss>',{xmlMode:true}).children);
 assert.equal(feed.items.reduce((count,item)=>count+item.media.length,0),1);
});

test('the fixed domutils preserves blog feeds, selectors, build errors and SVG structure',()=>{
 const {load}=docsRequire('cheerio');
 // The same reads and rewrites as the Docusaurus blog feed.
 const $=load('<html><body><div id="post"><h1>Über &amp; mehr</h1><p><a href="/a">a</a><a>b</a></p><img src="/i.png"></div><a href="/c">c</a></body></html>');
 $('div#post a, div#post img').each((_,element)=>{
  if(element.attribs.href)element.attribs.href='https://synthetic.invalid'+element.attribs.href;
  if(element.attribs.src)element.attribs.src='https://synthetic.invalid'+element.attribs.src;
 });
 assert.equal($('#post').html(),'<h1>Über &amp; mehr</h1><p><a href="https://synthetic.invalid/a">a</a><a>b</a></p><img src="https://synthetic.invalid/i.png">');
 const list=load('<ul><li class="a">1</li><li>2</li><li><b>3</b></li><li>4</li></ul>');
 const text=selector=>list(selector).map((_,element)=>list(element).text()).get();
 // Positional filters run in cheerio-select, which reads the node checks from domutils.
 assert.deepEqual(text('li:eq(1)'),['2']);
 assert.deepEqual(text('li:first, li:last'),['1','4']);
 assert.deepEqual(text('li:gt(0):not(:has(b))'),['2','4']);
 assert.deepEqual(text('li.a ~ li:even'),['2','4']);
 assert.deepEqual(text('li:contains("3") + li'),['4']);
 assert.equal(list('li').filter(':odd').length,2);
 list('li.a').remove();
 assert.equal(list('ul').html(),'<li>2</li><li><b>3</b></li><li>4</li>');
 const PrettyError=docsRequire('pretty-error');
 const rendered=new PrettyError().withoutColors().render(new Error('synthetic build failure'));
 assert.match(rendered,/Error: synthetic build failure/);
 const svg='<svg xmlns="http://www.w3.org/2000/svg"><style>g>.owned:first-child{fill:red}</style>'+
  '<g><circle class="owned" r="4"/><circle class="owned" r="2"/></g></svg>';
 const optimized=docsRequire('svgo').optimize(svg,{plugins:[{name:'inlineStyles',params:{onlyMatchedOnce:false,usePseudos:['first-child']}}]}).data;
 assert.equal((optimized.match(/fill:red/g)||[]).length,1);
});

test('GHSA-wp8c-jm64-5g84: parse5 8 accepts consecutive low surrogates and keeps embedded HTML',async()=>{
 const lock=JSON.parse(fs.readFileSync(path.join(root,'onesa-ai-platform-frontend/apps/docs/package-lock.json'),'utf8'));
 assert.deepEqual(Object.entries(lock.packages).filter(([key])=>/(^|\/)node_modules\/parse5$/.test(key)).map(([,entry])=>entry.version),['8.1.1']);
 const parse5=docsRequire('parse5');
 // 7.3.0 combined two low surrogates into a code point beyond Unicode and threw a RangeError.
 for(const unit of ['\udc00','\ud800','\ud83d\udc00']){
  assert.ok(parse5.serialize(parse5.parse('<p>'+unit.repeat(1_000))).length>=1_000);
  assert.doesNotThrow(()=>parse5.parseFragment('<p title="'+unit.repeat(3)+'">'+unit.repeat(3)));
 }
 // The real Markdown path: raw HTML inside a page, repaired by the parser.
 const {raw}=docsRequire('hast-util-raw');
 const tree=raw({type:'root',children:[{type:'raw',value:'<details><summary>Ü &amp; 🙂</summary><p>one<p>two</details>'}]});
 const details=tree.children[0];
 assert.equal(details.tagName,'details');
 assert.deepEqual(details.children.map(child=>child.tagName),['summary','p','p']);
 assert.equal(details.children[0].children[0].value,'Ü & 🙂');
 const {load}=docsRequire('cheerio');
 assert.equal(load('<table><tr><td>1</table><p>after')('body').html(),'<table><tbody><tr><td>1</td></tr></tbody></table><p>after</p>');
});

test('GHSA-6pq8-jhm2-2vcw: comma arrays tolerate non-callable own toString values',()=>{
 const qs=docsRequire('qs');
 for(const options of [{arrayFormat:'comma'},{arrayFormat:'comma',encodeValuesOnly:true}]){
  for(const value of ['x',null,42,{}]){
   let result;
   assert.doesNotThrow(()=>{result=qs.stringify({a:[{toString:value}]},options);});
   assert.equal(typeof result,'string');
  }
  assert.equal(qs.stringify({a:['first','second']},options),options.encodeValuesOnly?'a=first,second':'a=first%2Csecond');
 }
 assert.deepEqual(qs.parse('a%5B0%5D=first&a%5B1%5D=second'),{a:['first','second']});
});

function checkConsumer(parent,dependency,name){
 const consumer=createRequire(docsRequire.resolve(parent+'/package.json'));
 const directory=path.dirname(consumer.resolve(dependency+'/package.json'));
 const meta=JSON.parse(fs.readFileSync(path.join(directory,'package.json'),'utf8'));
 assert.equal(meta.name,'@onesa/'+name);
 for(const [file,digest] of Object.entries(manifest[name].shipped_files)){
  assert.equal(hash(fs.readFileSync(path.join(directory,file))),digest,`${parent}: installed ${file} matches reviewed backport`);
 }
}

test('every affected transitive consumer uses the reviewed local fixes',()=>{
 checkConsumer('micromatch','braces','braces');
 checkConsumer('chokidar','braces','braces');
 checkConsumer('@svgr/plugin-svgo','deepmerge','deepmerge');
 checkConsumer('swagger-client','deepmerge','deepmerge');
 const remarkable=createRequire(docsRequire.resolve('remarkable/package.json'));
 const argparse=createRequire(remarkable.resolve('argparse/package.json'));
 const directory=path.dirname(argparse.resolve('sprintf-js/package.json'));
 assert.equal(JSON.parse(fs.readFileSync(path.join(directory,'package.json'))).name,'@onesa/sprintf-js');
 for(const [file,digest] of Object.entries(manifest['sprintf-js'].shipped_files)) assert.equal(hash(fs.readFileSync(path.join(directory,file))),digest);
 for(const [name,record] of Object.entries(manifest)){
  for(const [file,digest] of Object.entries(record.source_files)) assert.equal(hash(fs.readFileSync(path.join(root,'packages/security',name,file))),digest);
  assert.equal(hash(fs.readFileSync(path.join(root,record.archive))),record.archive_sha256);
  for(const archive of record.additional_archives||[]) assert.equal(hash(fs.readFileSync(path.join(root,archive))),record.archive_sha256);
 }
});

test('GHSA-fqqw-8w82-9whr: both HTML writers keep documentation markup unchanged',async()=>{
 // html-minifier-terser has no fixed release. Neither consumer may reach a real copy of it.
 const lock=JSON.parse(fs.readFileSync(path.join(root,'onesa-ai-platform-frontend/apps/docs/package-lock.json'),'utf8'));
 const copies=Object.entries(lock.packages).filter(([key])=>/(^|\/)node_modules\/html-minifier-(terser|next)$/.test(key));
 const record=manifest['html-minifier-passthrough'];
 assert.deepEqual(copies.map(([key,entry])=>[key,entry.name,entry.integrity]),
  [['node_modules/html-minifier-terser','@onesa/html-minifier-passthrough',record.npm_integrity]]);
 const bundler=createRequire(docsRequire.resolve('@docusaurus/core/package.json')).resolve('@docusaurus/bundler');
 for(const consumer of [bundler,docsRequire.resolve('html-webpack-plugin')]){
  const directory=path.dirname(createRequire(consumer).resolve('html-minifier-terser'));
  for(const [file,digest] of Object.entries(record.shipped_files)) assert.equal(hash(fs.readFileSync(path.join(directory,file))),digest,file);
 }
 const {minify}=await createRequire(bundler)('./minifyHtml').getHtmlMinifier({type:'terser'});
 const pages=['<!DOCTYPE html><html><body><!-- --><p class="">a &lt;% b %&gt; c</p></body></html>',
  '<a href="java&#115;cript:0" title="&lt;script&gt;">x</a>','<noscript><p title="</noscript><img src=x>"></noscript>','<div>'.repeat(50000)];
 for(const html of pages) assert.deepEqual(await minify(html),{code:html,warnings:[]});
});

test('GHSA-g3hv-75wg-m249: installed Docs matchers bound amplification and preserve reviewed syntax',async()=>{
 const legacy=callableConsumer(docsRequire,'serve-handler');
 const swagger=createRequire(docsRequire.resolve('@swagger-api/apidom-reference'));
 assert.equal(swagger('minimatch/package.json').version,'11.0.33');
 for(const entry of [legacy,swagger.resolve('minimatch')]){
  compatiblePatterns(entry);
  await boundedPattern(entry, {allowExpansionLimit: true});
 }
});

test('actual serve-handler preserves glob headers, redirects, rewrites and missing-file refusal',async t=>{
 const folder=fs.mkdtempSync(path.join(os.tmpdir(),'onesa-serve-compat-'));
 fs.mkdirSync(path.join(folder,'public'));
 fs.writeFileSync(path.join(folder,'public','guide.txt'),'synthetic public guide');
 const handler=docsRequire('serve-handler');
 const server=http.createServer((request,response)=>handler(request,response,{
  public:path.join(folder,'public'),cleanUrls:false,directoryListing:false,
  headers:[{source:'**/*.txt',headers:[{key:'X-Onesa-Fixture',value:'matched'}]}],
  redirects:[{source:'/legacy',destination:'/guide.txt',type:302}],
  rewrites:[{source:'/help',destination:'/guide.txt'}],
 }));
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));fs.rmSync(folder,{recursive:true,force:true});});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${server.address().port}`;
 for(const route of ['/guide.txt','/help']){
  const response=await fetch(base+route);
  assert.equal(response.status,200);assert.equal(await response.text(),'synthetic public guide');
 }
 assert.equal((await fetch(base+'/guide.txt')).headers.get('x-onesa-fixture'),'matched');
 const redirected=await fetch(base+'/legacy',{redirect:'manual'});
 assert.equal(redirected.status,302);assert.equal(redirected.headers.get('location'),'/guide.txt');
 assert.equal((await fetch(base+'/missing.txt')).status,404);
});

test('actual Swagger file resolver preserves explicit allowlists and defaults to refusal',()=>{
 const FileResolver=docsRequire('@swagger-api/apidom-reference/resolve/resolvers/file').default;
 const resolver=new FileResolver({fileAllowList:['/owned/docs/**/*.yaml']});
 assert.equal(resolver.canRead({uri:'/owned/docs/api/schema.yaml'}),true);
 for(const uri of ['/owned/private/key.yaml','/owned/docs/schema.json','https://unowned.invalid/schema.yaml']) assert.equal(resolver.canRead({uri}),false);
 assert.equal(new FileResolver().canRead({uri:'/owned/docs/schema.yaml'}),false);
});

for(const entry of ['deepmerge','deepmerge/dist/umd.js']){
 const merge=docsRequire(entry);
 test(`GHSA-gcqx-w48m-w2h4: ${entry} preserves prototypes for hostile source and target shapes`,()=>{
  const payload=()=>JSON.parse('{"__proto__":{"onesaUnownedAdmin":true}}');
  const nullTarget=Object.assign(Object.create(null),{debug:false});
  const cases=[
   [nullTarget,payload(),value=>value],
   [payload(),{verbose:true},value=>value],
   [{list:[]},{list:[payload()]},value=>value.list[0]],
   ...[null,undefined,0,false,'placeholder'].map(session=>[{session},{session:payload()},value=>value.session]),
  ];
  for(const [target,source,select] of cases){
   const result=merge(target,source);const observed=select(result);
   assert.equal(Object.getPrototypeOf(observed),Object.prototype);
   assert.equal(Object.hasOwn(observed,'__proto__'),false);
   assert.equal(observed.onesaUnownedAdmin,undefined);
   assert.equal(({}).onesaUnownedAdmin,undefined);
  }
  assert.equal(nullTarget.debug,false);
  assert.equal(Object.getPrototypeOf(nullTarget),null);
  assert.equal(merge(nullTarget,payload()).debug,false);
 });
 test(`${entry} rejects dangerous keys before reading their getters`,()=>{
  let reads=0;const hostile={};
  Object.defineProperty(hostile,'__proto__',{enumerable:true,get(){reads++;throw new Error('must never read this key');}});
  assert.deepEqual(merge(hostile,{valid:true}),{valid:true});
  assert.deepEqual(merge(Object.create(null),hostile),{});
  assert.equal(reads,0);
 });
 test(`${entry} retains nested merges, symbols, arrays and custom merge compatibility`,()=>{
  const symbol=Symbol('metadata');const target={nested:{a:1},list:[{id:1}],[symbol]:{a:1}};
  const source={nested:{b:2},list:[{id:2}],[symbol]:{b:2}};const merged=merge(target,source);
  assert.deepEqual(merged.nested,{a:1,b:2});assert.deepEqual(merged.list,[{id:1},{id:2}]);
  assert.deepEqual(merged[symbol],{a:1,b:2});assert.notEqual(merged.list[0],target.list[0]);
  assert.deepEqual(merge.all([{a:1},{b:2}]),{a:1,b:2});
  assert.deepEqual(merge({list:[1]},{list:[2]},{arrayMerge:(_target,input)=>input}),{list:[2]});
  assert.deepEqual(merge({label:{value:'a'}},{label:{value:'b'}},{customMerge:key=>key==='label'?(_a,b)=>({value:b.value.toUpperCase()}):undefined}),{label:{value:'B'}});
  assert.deepEqual(target.nested,{a:1});
 });
}

test('real Swagger resolution/request generation and SVGR transformation retain compatibility',async()=>{
 const Swagger=docsRequire('swagger-client');
 const spec={openapi:'3.0.3',info:{title:'Synthetic',version:'1.0'},servers:[{url:'https://synthetic.invalid'}],paths:{'/widgets/{id}':{get:{operationId:'getWidget',parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],responses:{200:{description:'Owned fixture'}}}}}};
 const resolved=await Swagger.resolve({spec});assert.deepEqual(resolved.errors,[]);
 const request=Swagger.buildRequest({spec:resolved.spec,operationId:'getWidget',parameters:{id:'owned'}});
 assert.equal(request.url,'https://synthetic.invalid/widgets/owned');assert.equal(request.method,'GET');
 const transform=docsRequire('@svgr/plugin-svgo');
 const svg=transform('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg>',{svgo:true},{componentName:'SyntheticIcon'});
 assert.match(svg,/<svg/);assert.match(svg,/viewBox="0 0 10 10"/);
});

for(const method of ['parse','compile','expand','stringify']){
 test(`GHSA-vfj7-8cjw-p6xm: ${method} rejects deep braces and parentheses before recursion`,()=>{
  for(const [left,right] of [['{','}'],['(',')']]){
   const hostile=left.repeat(4000)+'x'+right.repeat(4000);
   assert.throws(()=>braces[method](hostile,{maxDepth:Infinity}),error=>error.code==='ERR_BRACES_MAX_DEPTH'&&!/call stack/i.test(error.message));
   assert.throws(()=>braces[method](left.repeat(4000)+'x'),error=>error.code==='ERR_BRACES_MAX_DEPTH');
  }
 });
}
for(const method of ['compile','expand','stringify']){
 test(`${method} rejects direct deep/cyclic AST input while allowing parent back-links`,()=>{
  let ast={type:'text',value:'x'};
  for(let i=0;i<10000;i++)ast={type:'root',nodes:[ast]};
  assert.throws(()=>braces[method](ast),error=>error.code==='ERR_BRACES_MAX_DEPTH');
  const cycle={type:'root',nodes:[]};cycle.nodes.push(cycle);
  assert.throws(()=>braces[method](cycle),error=>error.code==='ERR_BRACES_MAX_DEPTH');
  assert.doesNotThrow(()=>braces[method](braces.parse('docs/{api,guide}.md')));
 });
}

test('normal brace APIs, nesting, escapes, range bounds and real micromatch remain compatible',()=>{
 assert.deepEqual(braces.expand('docs/{api,guide}.{md,mdx}'),['docs/api.md','docs/api.mdx','docs/guide.md','docs/guide.mdx']);
 assert.deepEqual(braces.expand('v{1..3}'),['v1','v2','v3']);
 assert.deepEqual(braces.expand('v{03..01}'),['v03','v02','v01']);
 assert.deepEqual(braces.expand('{a,{b,c}}'),['a','b','c']);
 assert.deepEqual(braces.expand('a\\{b,c\\}'),['a{b,c}']);
 assert.equal(braces.compile('docs/{api,guide}.md'),'docs/(api|guide).md');
 assert.equal(braces.stringify(braces.parse('docs/{api,guide}.md')),'docs/{api,guide}.md');
 assert.doesNotThrow(()=>braces.compile('{'.repeat(64)+'a'+'}'.repeat(64)));
 assert.throws(()=>braces.expand('{1..1001}'),/range limit/);
 const mm=docsRequire('micromatch');
 assert.deepEqual(mm(['docs/a.md','docs/b.mdx','docs/c.txt','src/a.md'],'docs/**/*.{md,mdx}'),['docs/a.md','docs/b.mdx']);
 assert.deepEqual(braces(['{a,b}','{c,d}'],{expand:true}),['a','b','c','d']);
});

test('chokidar actually discovers and watches brace-glob documentation files',async t=>{
 const folder=fs.mkdtempSync(path.join(os.tmpdir(),'onesa-security-watch-'));
 fs.mkdirSync(path.join(folder,'docs'));fs.writeFileSync(path.join(folder,'docs/a.md'),'a');fs.writeFileSync(path.join(folder,'docs/ignored.txt'),'ignored');
 const watcher=docsRequire('chokidar').watch(path.join(folder,'docs/*.{md,mdx}'),{ignoreInitial:false});
 t.after(async()=>{await watcher.close();fs.rmSync(folder,{recursive:true,force:true});});
 const initial=[];watcher.on('add',p=>initial.push(path.basename(p)));
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('watch readiness timed out')),5000);watcher.once('error',reject);watcher.once('ready',()=>{clearTimeout(timer);resolve();});});
 assert.deepEqual(initial,['a.md']);
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('watch update timed out')),5000);watcher.on('add',p=>{if(path.basename(p)==='new.mdx'){clearTimeout(timer);resolve();}});fs.writeFileSync(path.join(folder,'docs/new.mdx'),'new');});
});

test('GHSA-hp3w-g68c-fv3c: hostile numeric precision and width produce bounded output without native failure',()=>{
 for(const type of ['e','f','g']){
  for(const digits of ['101','999999999','9'.repeat(300)]){
   const result=sprintf('%.'+digits+type,1.2345);
   assert.equal(typeof result,'string');assert.ok(result.length<120);
  }
 }
 assert.equal(sprintf('%.0f',1.7),'2');
 assert.equal(sprintf('%.0g',1.7),'2');
 assert.ok(sprintf('%999999999f',1.2).length<=10000);
 assert.equal(sprintf('%.2f',1.25),'1.25');
});

test('valid sprintf/vsprintf, named parameters, flags and real argparse/Remarkable remain compatible',()=>{
 assert.equal(sprintf('%s: %04d','port',42),'port: 0042');
 assert.equal(sprintf('%(user.name)s',{user:{name:'Onesa'}}),'Onesa');
 assert.equal(vsprintf('%s %.2f',['API',1.25]),'API 1.25');
 assert.equal(sprintf('%+08.2f',1.25),'+0001.25');
 assert.equal(sprintf('%.0e',1.25),'1e+0');
 assert.equal(sprintf('%.2s','Onesa'),'On');
 assert.equal(sprintf('%.2f %.2f',1.25,2.5),'1.25 2.50');
 const remarkable=createRequire(docsRequire.resolve('remarkable/package.json'));
 const {ArgumentParser}=remarkable('argparse');
 const parser=new ArgumentParser({prog:'onesa-docs',addHelp:false});
 parser.addArgument(['--port'],{type:'int',defaultValue:3200,help:'Port (default %(defaultValue)s)'});
 assert.equal(parser.parseArgs(['--port','3201']).port,3201);
 assert.match(parser.formatHelp(),/3200/);
 const {Remarkable}=docsRequire('remarkable');
 assert.match(new Remarkable().render('# Onesa\n\n**API** docs'),/<strong>API<\/strong>/);
});


test('documentation search refuses access-denied HTML before parsing JSON',async()=>{
 const source=fs.readFileSync(path.join(root,'onesa-ai-platform-frontend/apps/docs/src/lib/search-index.ts'),'utf8');
 const code=docsRequire('esbuild').transformSync(source,{loader:'ts',format:'cjs'}).code;
 const fixture={exports:{}};
 new Function('module','exports',code)(fixture,fixture.exports);
 const {readSearchIndex}=fixture.exports;
 for(const status of [401,403,503]) {
  let parsed=false;
  await assert.rejects(readSearchIndex({ok:false,headers:new Headers({'content-type':'text/html'}),json:async()=>{parsed=true;throw new Error('HTML is not JSON');}}),/search is unavailable/);
  assert.equal(parsed,false,`HTTP ${status} HTML must not be parsed`);
 }
 const entries=[{title:'Authentication',url:'/docs/public/authentication',text:'Sessions'}];
 assert.deepEqual(await readSearchIndex(Response.json(entries)),entries);
 await assert.rejects(readSearchIndex(Response.json({error:'denied'})),/search is unavailable/);
});
