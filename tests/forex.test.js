'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const crypto=require('node:crypto');const ejs=require('ejs');const path=require('node:path');
const mongoose=require('mongoose');
const fx=require('../src/tenant/services/forex.service');
const {entitledTenant}=require('./helpers/entitlement');
const {hasModuleForUser,assignableModules}=require('../src/tenant/services/moduleAccess.service');
const {permissionsFor}=require('../src/config/roles');
const {tenantMenu}=require('../src/services/menu.service');
const {sourcesFor}=require('../src/tenant/services/operationsReports.service');
const base=entitledTenant({plan:'modular',enabledModules:[],moduleGrants:[
 {moduleKey:'forex',status:'granted',generation:1,periodStart:new Date('2026-01-01'),periodEnd:new Date('2030-01-01'),limits:{users:5,branches:1,recordsPerMonth:10}},
 {moduleKey:'reports',status:'granted',generation:1,periodStart:new Date('2026-01-01'),periodEnd:new Date('2030-01-01'),limits:{users:5,branches:1,recordsPerMonth:0}}
]});
const branch='507f1f77bcf86cd799439011';const actorId='507f1f77bcf86cd799439012';
function actor(role,modules=['forex']){return {id:actorId,role,branchId:branch,permissions:permissionsFor(role),allowedModules:modules};}
function fail(fn,status){assert.throws(fn,e=>e.status===status);}
test('Forex can be subscribed independently; reports remain independently subscribable',()=>{
 const op=actor('Forex Operator');assert(hasModuleForUser(base,op,'forex'));
 assert(!hasModuleForUser(base,op,'reports'));
 assert(tenantMenu(base,op).some(group=>group.items.some(item=>item.href==='/tenant/forex/buy')));
 assert(!tenantMenu(base,op).some(group=>group.items.some(item=>item.href==='/tenant/reports')));
 assert(assignableModules(base,'Forex Operator').includes('forex'));
 const analyst=actor('Reports Analyst',['forex','reports']);
 assert(sourcesFor(base,analyst).some(s=>s.key==='forex'));
 assert(!analyst.permissions.includes('forex.quotes.create'));
 assert(!sourcesFor({...base,moduleGrants:base.moduleGrants.filter(g=>g.moduleKey!=='forex')},analyst).some(s=>s.key==='forex'));
 assert(!sourcesFor({...base,moduleGrants:base.moduleGrants.filter(g=>g.moduleKey!=='reports')},analyst).length);
});
test('Banking and Transfer staff may trade only with assigned Forex entitlement and not manage rates',()=>{
 const bank=actor('Banking Operator',['banking','forex']);
 const transfer=actor('Money Transfer Operator',['money_transfer','forex']);
 assert.equal(fx.operator(bank),true);
 assert.equal(fx.operator(transfer),true);
 assert.equal(bank.permissions.includes('forex.quotes.create'),true);
 assert.equal(transfer.permissions.includes('forex.quotes.create'),true);
 assert.equal(bank.permissions.includes('forex.rate_manage'),false);
 assert.equal(transfer.permissions.includes('forex.rate_manage'),false);
});
test('FX rates are exact fixed-point decimals and conversion does not use floating point',()=>{
 assert.equal(fx.rateScaled('0.00027500'),27500n);
 assert.equal(fx.rateScaled('1.23456789'),123456789n);
 assert.equal(fx.minor('20000','UGX'),20000n);
 assert.equal(fx.minor('123.45','USD'),12345n);
 assert.equal(fx.minor('0.50','USD'),50n);
 fail(()=>fx.minor('0.00','USD'),400);
 assert.equal(fx.converted(20000n,'UGX','USD',fx.rateScaled('0.000275')),550n);
 assert.equal(fx.converted(10001n,'KES','UGX',fx.rateScaled('29.40')),2940n);
 const quoteRate=require('../src/tenant/services/forexRateUnits.service');
 const inverse=quoteRate.orient({fromCurrency:'USD',toCurrency:'UGX',side:'buy',rateDecimal:'1200'},'UGX','USD');
 assert.equal(fx.convertedWithRate(6n,inverse),1n,'the exact inverse rounds a half-cent once, at settlement precision');
 assert.equal(fx.amountLabel('550','USD'),'USD 5.50');
 assert.equal(fx.amountLabel('20000','UGX'),'UGX 20,000');
 for(const x of ['0','0.000000001','1e4','-1','1,234','1.234567891','Infinity'])fail(()=>fx.rateScaled(x),400);
 for(const x of ['10.00','0','-10','1e4','1000000000'])fail(()=>fx.minor(x,'UGX'),400);
 fail(()=>fx.converted(1n,'UGX','USD',1n),400);
});
test('Input validation requires valid pair, expiry, idempotency and explanations',()=>{
 const rate={fromCurrency:'UGX',toCurrency:'USD',rateDecimal:'0.000275',note:'Market reference documented by an operator',validHours:'24'};
 assert.equal(fx.rateInput(rate).toCurrency,'USD');
 assert.equal(fx.rateInput(rate).side,'quote');
 assert.equal(fx.rateInput({...rate,side:'buy'}).side,'buy');
 assert.equal(fx.rateInput({...rate,side:'sell'}).side,'sell');
 fail(()=>fx.rateInput({...rate,side:'arbitrage'}),400);
 fail(()=>fx.rateInput({...rate,side:'buy',fromCurrency:'EUR'}),400);
 fail(()=>fx.rateInput({...rate,toCurrency:'UGX'}),400);
 fail(()=>fx.rateInput({...rate,validHours:0}),400);
 fail(()=>fx.rateInput({...rate,note:'tiny'}),400);
 const quote={rateId:branch,customerLabel:'Client label',amount:'1000',note:'Customer requested an indicative quote',validMinutes:'10',idempotencyKey:crypto.randomUUID()};
 assert.equal(fx.quoteInput(quote).validMinutes,10);
 assert.equal(fx.quoteInput(quote).reverse,false);
 assert.equal(fx.quoteInput({...quote,rateId:branch+':reverse'}).reverse,true);
 assert.equal(fx.quoteInput({...quote,rateId:branch+':reverse'}).rateId,branch);
 fail(()=>fx.quoteInput({...quote,rateId:branch+':reverse:override'}),400);
 fail(()=>fx.quoteInput({...quote,originModule:'banking',originRecordId:branch}),409);
 fail(()=>fx.quoteInput({...quote,originModule:'money_transfer',originRecordId:branch}),409);
 fail(()=>fx.quoteInput({...quote,originModule:'arbitrary_external_provider'}),409);
 fail(()=>fx.quoteInput({...quote,originModule:'banking'}),409);
 fail(()=>fx.quoteInput({...quote,validMinutes:61}),400);
 fail(()=>fx.quoteInput({...quote,idempotencyKey:'bad'}),400);
 fail(()=>fx.quoteInput({...quote,customerLabel:'x'}),400);
});
test('executable forex quotations use supported funds currencies and preserve a positive buy settlement',()=>{
 const input={operation:'buy',amount:'10.00',capture:{commission:'0'}};
 const rate={fromCurrency:'USD',toCurrency:'SSP',rateDecimal:'1'};
 assert.deepEqual(fx.quoteEconomics(input,rate),{sourceMinor:1000n,targetMinor:1000n});
 assert.deepEqual(fx.quoteEconomics({...input,capture:{commission:'9.99'}},rate),{sourceMinor:1000n,targetMinor:1000n});
 assert.throws(()=>fx.quoteEconomics({...input,capture:{commission:'10.00'}},rate),{status:400});
 assert.throws(()=>fx.quoteEconomics({...input,capture:{commission:'10.01'}},rate),{status:400});
 assert.deepEqual(fx.quoteEconomics({...input,operation:'sell',capture:{commission:'10.00'}},rate),{sourceMinor:1000n,targetMinor:1000n});
 for(const operation of ['buy','sell'])for(const pair of [{...rate,fromCurrency:'EUR'},{...rate,toCurrency:'EUR'}])assert.throws(()=>fx.quoteEconomics({...input,operation},pair),{status:409});
 assert.deepEqual(fx.quoteEconomics({...input,operation:'quote'},{...rate,fromCurrency:'EUR'}),{sourceMinor:1000n,targetMinor:1000n},'indicative EUR arithmetic and historical quotations remain supported');
});
test('posted forex history remains branch and originator scoped when filtering',async()=>{
 let query;const conn={models:{ForexQuoteV1:{find(value){query=value;return{sort(){return this;},limit(){return this;},lean:async()=>[]};}}}};
 await fx.listQuotes(conn,base,actor('Forex Operator'),{status:'posted_manual'});
 assert.deepEqual(query,{branchId:branch,createdBy:actorId,status:'posted_manual'});
 await assert.rejects(fx.listQuotes(null,base,actor('Forex Operator'),{status:'not_a_state'}),{status:400});
});
test('direct Forex forms show matched cash drawers and post with no extra evidence or cost fields',async()=>{
 const rates=[{_id:'507f1f77bcf86cd799439021',branchId:branch,status:'active',side:'quote',fromCurrency:'EUR',toCurrency:'USD',rateDecimal:'1.10',expiresAt:new Date(Date.now()+3600000)},
  {_id:'507f1f77bcf86cd799439022',branchId:branch,status:'active',side:'buy',fromCurrency:'USD',toCurrency:'SSP',rateDecimal:'100',expiresAt:new Date(Date.now()+10*60000)},
  {_id:'507f1f77bcf86cd799439023',branchId:branch,status:'active',side:'buy',fromCurrency:'KES',toCurrency:'USD',rateDecimal:'0.01',expiresAt:new Date(Date.now()+3600000)}];
 const template=path.join(__dirname,'../src/views/tenant/forex/_entry-form.ejs');
 const locals={currentBranchId:branch,user:actor('Forex Operator'),data:{rates,workspaceOperation:'buy',currencyChoices:[{code:'USD'},{code:'SSP'}],idempotencyKey:crypto.randomUUID(),
  forexCurrencyAccounts:{USD:{status:'ready',account:{id:'foreign-drawer',name:'Dollar Cash Drawer'}},
   SSP:{status:'ready',account:{id:'settlement-drawer',name:'SSP Cash Drawer'}}}}};
 const html=await ejs.renderFile(template,locals);
 assert.doesNotMatch(html,/value="(?:EUR|KES)"/);
 assert.doesNotMatch(html,new RegExp(rates[0]._id+'|'+rates[2]._id));
 const sellOnly={_id:'507f1f77bcf86cd799439024',branchId:branch,status:'active',side:'sell',fromCurrency:'USD',toCurrency:'SSP',rateDecimal:'105',expiresAt:new Date(Date.now()+3600000)};
 const buyHtml=await ejs.renderFile(template,{...locals,data:{...locals.data,rates:[...rates,sellOnly]}});
 assert.doesNotMatch(buyHtml,new RegExp(sellOnly._id));
 const sellHtml=await ejs.renderFile(template,{...locals,data:{...locals.data,rates:[...rates,sellOnly],workspaceOperation:'sell'}});
 assert.match(sellHtml,new RegExp(sellOnly._id));
 assert.doesNotMatch(sellHtml,new RegExp(rates[1]._id));
 assert.match(sellHtml,/data-side="sell"/);
 assert.match(html,/data-expires-at="[^"]+"/);
 assert.match(html,/name="expectedForeignAccountId" value="foreign-drawer"/);
 assert.match(html,/name="expectedSettlementAccountId" value="settlement-drawer"/);
 assert.match(html,/Receive into Dollar Cash Drawer · Pay from SSP Cash Drawer/);
 assert.doesNotMatch(html,/name="(?:foreignAccountId|settlementAccountId)"/);
 assert.doesNotMatch(html,/name="(?:evidenceReference|confirmFundsExchanged|acquisitionCost|acquisitionCostEvidence)"/);
 assert.doesNotMatch(html,/name="validMinutes"/,'instant exchanges only need a currently active rate');
 const indicative=await ejs.renderFile(template,{...locals,data:{...locals.data,workspaceOperation:'quote'}});
 assert.match(indicative,/value="EUR"/);
 assert.match(indicative,/Save exchange quote/);
 assert.match(indicative,/<input type="hidden" name="validMinutes" value="\d+"/);
});
test('Forex forms use a reverse rate when the same-side direct rate is unavailable',async()=>{
 const {orient}=require('../src/tenant/services/forexRateUnits.service');
 const active={branchId:branch,status:'active',expiresAt:new Date(Date.now()+3600000)};
 const stored={...active,_id:'507f1f77bcf86cd799439021',fromCurrency:'USD',toCurrency:'UGX',side:'buy',rateDecimal:'1200'};
 const reverse=orient(stored,'UGX','USD');
 const direct={...active,_id:'507f1f77bcf86cd799439022',fromCurrency:'UGX',toCurrency:'USD',side:'sell',rateDecimal:'0.0009'};
 const locals={currentBranchId:branch,data:{workspaceOperation:'sell',currencyChoices:[{code:'UGX'},{code:'USD'}],idempotencyKey:crypto.randomUUID()}};
 const template=path.join(__dirname,'../src/views/tenant/forex/_entry-form.ejs');
 const render=(rates)=>ejs.renderFile(template,{...locals,data:{...locals.data,rates}});
 const paired=await render([direct,reverse]);
 assert.match(paired,new RegExp('value="'+direct._id+'"[^>]+selected'));
 assert.match(paired,new RegExp('value="'+stored._id+':reverse"[^>]+data-rate="1200"[^>]+data-reverse="true"[^>]+disabled'));
 const validForTwoMinutes=await render([{...direct,expiresAt:new Date(Date.now()+120000)},reverse]);
 assert.match(validForTwoMinutes,new RegExp('value="'+direct._id+'"[^>]+selected'));
 const fallback=await render([{...direct,expiresAt:new Date(Date.now()-1000)},reverse]);
 assert.match(fallback,new RegExp('value="'+stored._id+':reverse"[^>]+data-from="UGX"[^>]+data-to="USD"[^>]+selected'));
 assert.match(fallback,/Reverse rate/);
 assert.doesNotMatch(fallback,new RegExp('value="'+stored._id+'"'));
});
test('Tenant and branch access fail closed for unrelated roles and assignments',async()=>{
 const viewer=actor('Viewer'),op=actor('Forex Operator');
 await assert.rejects(fx.proposeRate(null,base,viewer,{}),{status:403});
 await assert.rejects(fx.decideRate(null,base,op,branch,{}),{status:403});
 await assert.rejects(fx.createQuote(null,base,actor('Forex Operator',[]),{}),{status:403});
 fail(()=>fx.branchFor(op,{branchId:'507f1f77bcf86cd799439015'}),403);
 assert.equal(fx.branchFor(op,{}),branch,'branch is resolved from the account');
 fail(()=>fx.branchScope({role:'Forex Operator',branchId:null}),403);
 assert.deepEqual(fx.branchScope(actor('Tenant Owner')),{});
 assert.deepEqual(fx.quoteScope(op),{branchId:branch,createdBy:actorId});
});
test('Forex schemas prevent mutable rate and quote snapshots and enforce unique keys',()=>{
 const rate=require('../src/tenant/schemas/ForexRate.schema');
 const quote=require('../src/tenant/schemas/ForexQuote.schema');
 for(const name of ['fromCurrency','toCurrency','side','rateDecimal','expiresAt'])assert(rate.path(name).options.immutable);
 for(const name of ['fromCurrency','toCurrency','rateDecimal','sourceRateDecimal','sourceMinor','targetMinor','rateId','expiresAt'])assert(quote.path(name).options.immutable);
 assert.equal(quote.path('originModule').options.immutable,true);
 assert.equal(quote.path('originRecordId').options.immutable,true);
 assert(quote.indexes().some(([keys,options])=>keys.originRecordId===1&&options.unique&&options.partialFilterExpression?.status==='posted_manual'));
 const origin=require('../src/tenant/services/forexOrigin.service');
 assert.equal(origin.originId(null,'forex'),null);
 assert.equal(origin.originId(branch,'banking'),branch);
 assert.throws(()=>origin.originId('', 'money_transfer'),{status:400});
 assert.throws(()=>origin.originId(branch,'forex'),{status:400});
 assert(rate.indexes().some(([fields,options])=>fields.branchId===1&&fields.side===1&&options.unique&&options.name==='one_active_forex_rate_per_pair_side'&&options.partialFilterExpression?.status==='active'));
 assert(quote.indexes().some(([fields,options])=>fields.idempotencyKey===1&&options.unique));
});
test('Standalone Forex reporting excludes customer details and uses branch-scoped aggregates',async()=>{
 let pipeline;const conn={models:{ForexQuoteV1:{aggregate:async p=>{pipeline=p;return [{_id:{from:'UGX',to:'USD',status:'quoted'},count:2,amount:{toString:()=> '20000'}}];}}}};
 const rows=await fx.reportRows({conn,filters:{},scope:{branchId:branch}});
 assert.equal(String(pipeline[0].$match.branchId),branch);
 assert.equal(rows[0].module,'Forex');assert.equal(rows[0].volume,'UGX 20,000');
 assert(!('customerLabel' in rows[0]));assert(!('rateDecimal' in rows[0]));
});
test('Forex workspace puts trading results and completed activity ahead of the optional quote form',async()=>{
 const finance=require('../src/tenant/services/financeOverview.service');
 const html=await ejs.renderFile(path.join(__dirname,'../src/views/tenant/forex/index.ejs'),{
  user:{role:'Tenant Owner'},csrfToken:'test-csrf',data:{canPropose:true,canQuote:true,canViewForexResult:true,forexSaleResult:finance.forexSaleResult,
   selectedBranchId:branch,branches:[{_id:branch,name:'Test',currency:'UGX'}],
   currencyChoices:[{code:'UGX'},{code:'USD'},{code:'SSP'},{code:'KES'}],
   forexToday:{count:2,bought:[],sold:[],canViewResult:true,profit:[{currency:'UGX',formatted:'UGX 500'}],unmeasuredSales:1},
   records:{items:[
    {_id:branch,reference:'FX-POSTED',operation:'sell',status:'posted_manual',fromCurrency:'USD',toCurrency:'UGX',sourceMinor:'100',targetMinor:'3500',acquisitionCost:{amountMinor:'3000'}},
    {_id:branch,reference:'FX-QUOTE-ONLY',operation:'quote',status:'quoted'}
   ]},idempotencyKey:crypto.randomUUID(),amountLabel:fx.amountLabel}
 });
 assert.match(html,/href="\/tenant\/forex\/(buy|sell)"/);assert.match(html,/href="\/tenant\/forex\/rates"/);
 assert.match(html,/action="\/tenant\/forex\/quotes"/);assert.match(html,/name="_csrf" value="test-csrf"/);
 assert.match(html,/Forex profit \/ loss/);assert.match(html,/1 sale without acquisition cost/);
 assert.match(html,/FX-POSTED/);assert.match(html,/USD 1\.00 \/ UGX 3,500/);assert.match(html,/Profit \/ loss · UGX 500/);
 assert.doesNotMatch(html,/FX-QUOTE-ONLY|name="side"|name="decision"/);
 assert(html.indexOf('Forex profit / loss')<html.indexOf('Recent exchanges'));
 assert(html.indexOf('Recent exchanges')<html.indexOf('Customer quote'));
});
test('Forex detail escapes captured customer labels',async()=>{
 const detail=await ejs.renderFile(path.join(__dirname,'../src/views/tenant/forex/detail.ejs'),{
  csrfToken:'x',data:{quote:{_id:branch,reference:'FX-test',status:'quoted',customerLabel:'<script>alert(1)<\/script>',
   fromCurrency:'UGX',toCurrency:'USD',sourceMinor:'20000',targetMinor:'550',rateDecimal:'0.000275',note:'Customer asked',expiresAt:new Date(),reviewNote:null},
   amountLabel:fx.amountLabel,canReview:false,canCancel:false}
 });
 assert.match(detail,/&lt;script&gt;/);assert.doesNotMatch(detail,/<script>/);
 assert.doesNotMatch(detail,/name="decision"/);
});
test('Expiry worker cannot enumerate tenants without an authorized cursor',async()=>{
 const run=require('../src/jobs/forexRateExpiry.job').run;
 await assert.rejects(run(),/cursor/);
 await assert.rejects(run({tenants:[],connectionForTenant:()=>({})}),/cursor/);
 await assert.rejects(fx.expireDue({},'not-a-date'),{status:400});
});

test('Forex forms keep branch pairs selectable and explain missing or expired rates',async()=>{
 const template=path.join(__dirname,'../src/views/tenant/forex/_entry-form.ejs');
 const locals={
  currentBranchId:branch,user:actor('Forex Operator'),
  data:{formRates:[],rates:[],workspaceOperation:'buy',currencyChoices:[{code:'UGX'},{code:'USD'},{code:'KES'}],idempotencyKey:crypto.randomUUID()}
 };
 const html=await ejs.renderFile(template,locals);
 assert.match(html,/No Buy rate is set for UGX → USD/);
 assert.match(html,/Ask the owner to update the rate/);
 assert.match(html,/value="KES"[^>]*>KSH<\/option>/);
 assert.match(html,/data-forex-save disabled/);
 assert.doesNotMatch(html,/Set exchange rate<\/a>/);
 const expired=await ejs.renderFile(template,{...locals,data:{...locals.data,canPropose:true,
  expiredPairs:[{fromCurrency:'USD',toCurrency:'KES',side:'buy'}]}});
 assert.match(expired,/Buy rate for USD → KSH has expired/);
 assert.match(expired,/href="\/tenant\/forex\/rates#forexRateProposalForm"/);
 assert.match(expired,/data-forex-save disabled/);
});

test('Forex rates pairs the editor with active rates and keeps reciprocal rows read-only',async()=>{
 const rateUnits=require('../src/tenant/services/forexRateUnits.service');
 const rate={_id:'507f1f77bcf86cd799439041',branchId:branch,fromCurrency:'UGX',toCurrency:'USD',side:'buy',
  rateDecimal:'0.000275',expiresAt:new Date(Date.now()+3600000)};
 const data={rates:[rate,rateUnits.orient(rate,'USD','UGX')],rateQueue:[],retiredRates:[],canPropose:true,canRateReview:true,
  currencyChoices:[{code:'UGX'},{code:'USD'},{code:'KES'}],rateDisplay:rateUnits.display};
 const template=path.join(__dirname,'../src/views/tenant/forex/rates.ejs');
 const locals={user:actor('Tenant Owner'),operationBranch:{_id:branch,name:'Main'},csrfToken:'csrf',data};
 const html=await ejs.renderFile(template,locals);
 assert.match(html,/forexRatesLayoutEditing[\s\S]*?id="forexRateProposalForm"[\s\S]*?aria-labelledby="forexRateBoardTitle"/);
 assert.match(html,/name="_csrf" value="csrf"/);
 assert.match(html,/name="toCurrency"[\s\S]*?value="USD" selected/);
 assert.match(html,/1,000 UGX = 0.275 USD/);
 assert.match(html,/Sell · Reverse rate/);
 assert.equal((html.match(/data-replace-forex-rate/g)||[]).length,1);
 assert.match(html,/data-units="1000" data-amount="0.275"/);
 assert.match(html,/href="\/tenant\/forex\/rates\?rates=retired#retired-rates"/);
 assert.doesNotMatch(html,/\/tenant\/forex\/exchanges|Recent quotations/);
 const readOnly=await ejs.renderFile(template,{...locals,data:{...data,canPropose:false,canRateReview:false}});
 assert.match(readOnly,/id="forexRateBoardTitle"/);
 assert.doesNotMatch(readOnly,/forexRatesLayoutEditing|forexRateProposalForm|data-replace-forex-rate/);
});
