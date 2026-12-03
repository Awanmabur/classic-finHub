'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const run=promisify(execFile);
const seo=require('../src/config/seo'),createApp=require('../src/app'),env=require('../src/config/env');
// The child only renders SEO/catalogue output; it must pass real production
// configuration validation without contacting or using live MongoDB.
const productionEnv=()=>({...process.env,NODE_ENV:'production',APP_URL:'https://fin.example',TRUST_PROXY:'1',SEO_INDEXING_ENABLED:'true',SESSION_SECRET:crypto.randomBytes(48).toString('hex'),MFA_ENCRYPTION_KEY:crypto.randomBytes(32).toString('hex'),MONGO_PLATFORM_URI:'mongodb://127.0.0.1:27017/classicfin_isolated_test',PLATFORM_DB_URI:'',MONGO_URI_BASE:''});
async function productionResult(script){
 const result=await run(process.execPath,['-e',script],{cwd:require('node:path').join(__dirname,'..'),env:productionEnv(),encoding:'utf8'});
 return JSON.parse(result.stdout);
}
let server,base;
test.before(async()=>{server=await new Promise(resolve=>{const value=createApp().listen(0,()=>resolve(value));});base='http://127.0.0.1:'+server.address().port;});
test.after(async()=>{await new Promise(resolve=>server.close(resolve));});
async function request(path,{redirect='follow'}={}){
 // Each assertion uses a fresh loopback connection, including after the subprocess probes.
 try{return await fetch(base+path,{redirect,headers:{Connection:'close'}});}
 catch(error){throw new Error(`Loopback SEO request failed for ${path}`,{cause:error.cause||error});}
}
test('published public crawler resources enumerate only indexable pages and apply to AI/search crawlers',async()=>{
 const {robots,sitemap,llms,paths}=await productionResult("const s=require('./src/config/seo');process.stdout.write(JSON.stringify({robots:s.robotsTxt(),sitemap:s.sitemapXml(['/t/public-example','/t/public-example','/t/ab','/t/private/review','/t/invalid-','/t/private?q=x','/tenant','/t/UPPERCASE']),llms:s.llmsTxt(),paths:s.INDEXABLE_PATHS}))");
 assert.match(robots,/User-agent: \*\nAllow: \//);
 const directives=robots.split('\n');
 for(const path of ['/platform','/tenant','/t/*/review','/t/*/reviews','/t/*/my-review','/integrations','/mfa','/accept-invite','/reset-password','/health'])assert(directives.includes('Disallow: '+path),path);
 assert(!directives.includes('Disallow: /t/'));
 assert(directives.includes('Sitemap: https://fin.example/sitemap.xml'));
 const locations=[...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match=>new URL(match[1]));
 assert.deepEqual(locations.map(location=>location.pathname),[...paths,'/t/public-example']);
 for(const location of locations){assert.equal(location.origin,'https://fin.example');assert(!location.search);}
 assert.match(llms,/Product guide.*product-guide/);assert.match(llms,/current published subscription terms/);assert.match(llms,/do not establish live provider balances/);
 for(const path of ['/businesses','/robots.txt','/sitemap.xml'])assert(llms.includes('https://fin.example'+path),path);
 assert.doesNotMatch(llms,/https:\/\/fin\.example\/(tenant|platform|t\/|integrations|mfa)/);
 assert.doesNotMatch(sitemap,/<lastmod>/,'do not invent content revision dates');
});
test('every advertised public URL returns canonical HTML with social metadata, crawlable content and valid nonce JSON-LD',async()=>{
 for(const path of seo.INDEXABLE_PATHS){
  // Business listings require real MongoDB; when disconnected, fail closed rather than show fake records.
  if(path==='/businesses'){
    const unavailable=await request(path);
    assert.equal(unavailable.status,503);
    assert.match(unavailable.headers.get('x-robots-tag')||'',/noindex/);
    continue;
  }
  const response=await request(path);assert.equal(response.status,200,path);const html=await response.text();
  assert(html.includes('rel="canonical" href="'+env.appUrl+path+'"'),path);assert.match(html,/<h1(?:\s|>)/,path);assert.match(html,/property="og:title"/);assert.match(html,/name="twitter:description"/);
  const match=html.match(/<script type="application\/ld\+json" nonce="([^"]+)">([\s\S]*?)<\/script>/);assert(match,path);const graph=JSON.parse(match[2]);assert.equal(graph['@context'],'https://schema.org');assert(response.headers.get('content-security-policy').includes("'nonce-"+match[1]+"'"));
  assert(!JSON.stringify(graph).includes('aggregateRating'),'no invented ratings');
 }
 const guide=await request('/product-guide?utm_source=sample');const html=await guide.text();assert(html.includes('href="'+env.appUrl+'/product-guide"'));assert.doesNotMatch(html,/rel="canonical"[^>]*utm_source/);
 assert.match(html,/SoftwareApplication/);assert.match(html,/configured wallet/);assert.match(html,/do not establish live provider balances/);
});
test('public aliases preserve query parameters and staging does not advertise indexing',async()=>{
 for(const [path,canonical]of [['/ABOUT?campaign=demo','/about?campaign=demo'],['/marketplace/','/marketplace'],['/PRODUCT-GUIDE/?utm_source=sample','/product-guide?utm_source=sample'],['/BUSINESSES/?q=sample','/businesses?q=sample'],['/T/PUBLIC-EXAMPLE/?ref=demo','/t/public-example?ref=demo'],['/T/PUBLIC-EXAMPLE/REVIEW/','/t/public-example/review']]){
  const response=await request(path,{redirect:'manual'});assert.equal(response.status,308,path);assert.equal(response.headers.get('location'),canonical);
 }
 if(!env.indexingEnabled){assert.equal(seo.robotsTxt(),'User-agent: *\nDisallow: /\n');assert.doesNotMatch(seo.sitemapXml(),/<loc>/);assert.match(seo.llmsTxt(),/indexing disabled/);}
});
test('production catalogue outage never substitutes seeded prices and public JSON-LD escapes script delimiters',async()=>{
 const result=await productionResult("require('./src/platform/services/publicPlans.service').publicPlans().then(value=>process.stdout.write(JSON.stringify(value)))");
 assert.equal(result.unavailable,true);assert.equal(result.persisted,true);assert.deepEqual(result.plans,[]);
 const original={name:'</script><script>alert(1)</script>&\u2028\u2029'},encoded=seo.jsonLd(original);assert.doesNotMatch(encoded,/<|>|&|\u2028|\u2029/);assert.deepEqual(JSON.parse(encoded),original);
});
test('homepage and guide describe actual workflows without fabricated testimonials or obsolete product promises',async()=>{
 const home=await(await request('/')).text(),faq=await(await request('/faq')).text();
 assert.doesNotMatch(home,/Our branch team|alt="Tenant admin"|alt="Operations manager"|alt="Finance officer"|Pricing starts from USD \$29/);
 assert.match(home,/data-plan-code=/);assert.match(home,/published plan catalogue/);assert.match(home,/href="\/product-guide"/);
 assert.doesNotMatch(faq,/PDF, CSV, Excel|scheduled email|create an invoice when paid/);assert.match(faq,/CSV exports and browser printing/);
 const guide=await(await request('/product-guide')).text();
 assert.match(guide,/records the actual starting money/);assert.match(guide,/Cash day for opening and closing counts/);
 assert.match(faq,/reconcile a difference using the actual counted balance/);assert.match(faq,/General reports show posted activity/);
});
