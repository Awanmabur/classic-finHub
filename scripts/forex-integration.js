#!/usr/bin/env node
'use strict';
// DESTRUCTIVE SCRATCH TEST. Use only an isolated loopback MongoDB replica set;
// scratch tenant databases and their platform metadata are deleted on exit.
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const mongoose=require('mongoose');
const env=require('../src/config/env');
const {connectPlatformMongo,getTenantConnection}=require('../src/config/mongo');
const {verifyReplicaPrimary}=require('../src/config/mongoTopology');
const Tenant=require('../src/platform/models/Tenant');
const UsageCounter=require('../src/platform/models/UsageCounter');
const {permissionsFor}=require('../src/config/roles');
const {plans}=require('../src/data/store');
const {ensureTenantIndexes,branchModel,forexRateModel,forexQuoteModel,auditEventModel}=require('../src/tenant/models');
const forex=require('../src/tenant/services/forex.service');
function localOnly(){
 if(env.nodeEnv==='production')throw Error('Forex integration cannot run in production');
 const u=new URL(env.mongoPlatformUri);
 if(u.protocol!=='mongodb:'||!['localhost','127.0.0.1','[::1]'].includes(u.hostname)||u.host.includes(','))
  throw Error('Isolated loopback MongoDB replica set required');
}
async function checkMeasuredSales({conn,tenant,branch},User,maker,reviewer){
 const funds=require('../src/tenant/treasury/service');
 const cash=require('../src/tenant/services/cashDrawer.service');
 const funded=require('../src/tenant/services/fundedOperations.service');
 const earnings=require('../src/tenant/services/ownerReportEarnings.service');
 const {batch:Batch,account:Account}=funds.models(conn);
 await User.updateOne({_id:maker.id},{$set:{role:'Tenant Owner',mfaEnabledAt:new Date()}});
 await User.updateOne({_id:reviewer.id},{$set:{mfaEnabledAt:new Date()}});
 const owner={...maker,role:'Tenant Owner',permissions:['*']};
 // The earlier assertions already checked the original more restrictive quota.
 const activeTenant=await Tenant.findByIdAndUpdate(tenant._id,{$set:{'moduleGrants.0.limits.recordsPerMonth':20}},{new:true});
 const price=(side,rateDecimal,fromCurrency='USD',toCurrency='UGX')=>forex.proposeRate(conn,activeTenant,owner,{
  fromCurrency,toCurrency,side,rateDecimal,validHours:24,note:'Recorded scratch cash exchange rate'
 },{activate:true});
 const open=async(currency,name,actualBalance)=>{
  const account=await funds.createAccount(conn,activeTenant,owner,{kind:'cash',currency,name,operatorId:owner.id});
  await funds.confirmOwnerOpening(conn,activeTenant,owner,account._id,{actualBalance,idempotencyKey:crypto.randomUUID()});
  await cash.open(conn,activeTenant,owner,{currency,openingCash:actualBalance},{ownerDirect:true});
  return account;
 };
 const foreign=await open('USD','Foreign cash for measured Forex sales','1.00');
 const settlement=await open('UGX','Settlement cash for measured Forex sales','100000');
 const input=(operation,rateId,amount)=>({
  operation,rateId:String(rateId),amount,customerLabel:'Recorded scratch Forex customer',
  fromCurrency:'USD',toCurrency:'UGX',expectedForeignAccountId:String(foreign._id),
  expectedSettlementAccountId:String(settlement._id),idempotencyKey:crypto.randomUUID()
 });
 const record=trade=>funded.recordForex(conn,activeTenant,owner,trade);
 const book=async account=>String((await Account.findById(account._id)).bookBalanceMinor);
 const firstSell=await price('sell','4000');
 const firstBuy=await price('buy','3700');
 const bought=await record(input('buy',firstBuy._id,'10'));
 assert.equal(bought.execution.sourceSnapshot.acquisitionCost,undefined);
 assert.equal(await book(foreign),'1100');
 assert.equal(await book(settlement),'63000');
 // Cash already in the drawer has no purchase record. It remains unmeasured
 // and is consumed before the newer, documented purchases.
 const unknown=await record(input('sell',firstSell._id,'1'));
 assert.equal(unknown.execution.sourceSnapshot.acquisitionCost,undefined);
 const higherSell=await price('sell','4500');
 const higherBuy=await price('buy','4200');
 await record(input('buy',higherBuy._id,'5'));
 const equalBuy=await price('buy','4000');
 await record(input('buy',equalBuy._id,'2'));
 await price('buy','3800');
 const reverseRate=await price('buy','0.00025','UGX','USD');
 await forex.retireRate(conn,activeTenant,owner,higherSell._id,{note:'Superseded by an equivalent-direction rate on the cash board'});
 const sale=amount=>input('sell',`${reverseRate._id}:reverse`,amount);
 const gainInput=sale('10');
 const gain=await record(gainInput);
 assert.equal(gain.execution.status,'posted_manual');
 assert.equal(gain.execution.sourceSnapshot.rateDecimal,'4000');
 assert.equal(gain.execution.sourceSnapshot.acquisitionCost.method,'fifo');
 assert.equal(gain.execution.sourceSnapshot.acquisitionCost.amountMinor,'37000');
 assert.match(gain.execution.sourceSnapshot.acquisitionCost.reference,/^CASH-FIFO:/);
 const receipt=await require('../src/tenant/funded/receipt.service').fromDetail(conn,activeTenant,gain);
 assert(!JSON.stringify(receipt).includes('CASH-FIFO:'));
 const loss=await record(sale('5'));
 const equal=await record({...sale('2'),acquisitionCost:'1',acquisitionCostEvidence:'UNTRUSTED-COST'});
 const replay=await record(gainInput);
 assert.equal(replay.duplicate,true,'retry after consuming the remaining lots keeps the original posting');
 assert.deepEqual(replay.execution.sourceSnapshot.acquisitionCost,gain.execution.sourceSnapshot.acquisitionCost);
 await assert.rejects(record({...gainInput,amount:'11'}),{status:409});
 assert.equal(loss.execution.sourceSnapshot.acquisitionCost.amountMinor,'21000');
 assert.equal(equal.execution.sourceSnapshot.acquisitionCost.amountMinor,'8000','submitted costs from an old client cannot replace recorded purchase costs');
 assert.equal(await book(foreign),'0');
 assert.equal(await book(settlement),'106000');
 const range={$gte:new Date(Date.now()-60000),$lt:new Date(Date.now()+60000)};
 const result=async()=>{
  const report=await earnings.earnings(conn,activeTenant,{branchId:String(branch._id)},range);
  return report.byModule.find(row=>row.moduleKey==='forex'&&row.currency==='UGX');
 };
 const before=await result();
 assert.equal(before.incomeMinor,'3000');
 assert.equal(before.expenseMinor,'1000');
 assert.equal(before.netMinor,'2000');
 assert.equal(before.unmeasuredFxCount,1);
 const sourceRef=`FUNDED:${gain.execution._id}`;
 assert(await Batch.exists({sourceType:'forex',sourceRef}));
 const session=await conn.startSession();
 try{
  await session.withTransaction(()=>funds.reverseMovements(conn,session,{tenant:activeTenant,actor:reviewer},{
   sourceType:'forex',sourceRef,reversalSourceRef:`FX-TEST-REVERSE:${gain.execution._id}`,
   description:'Audited reversal of the measured Forex test sale'
  }));
 }finally{await session.endSession();}
 const after=await result();
 assert.equal(after.incomeMinor,'0');
 assert.equal(after.expenseMinor,'1000');
 assert.equal(after.netMinor,'-1000');
 assert.equal(await book(foreign),'1000');
 assert.equal(await book(settlement),'66000');
 const ledger=require('../src/tenant/services/ledger.service');
 assert((await ledger.trialBalance(conn,{branchId:branch._id,currency:'UGX'})).balanced);
 assert((await ledger.trialBalance(conn,{branchId:branch._id,currency:'USD'})).balanced);
 console.log('PASS: Direct cash Forex uses original FIFO costs to post gain, loss and break-even sales, leaves unknown opening cost unmeasured, and preserves Treasury replay and reversal.');
}
async function main(){
 localOnly();await connectPlatformMongo();verifyReplicaPrimary(await mongoose.connection.db.admin().command({hello:1}));
 await Promise.all([Tenant.createIndexes(),UsageCounter.createIndexes()]);
 const nonce=crypto.randomBytes(8).toString('hex'),slugs=[`probe-fx-a-${nonce}`,`probe-fx-b-${nonce}`];
 const ownerId=String(new mongoose.Types.ObjectId()),reviewerId=String(new mongoose.Types.ObjectId());
 const scratch=[],snapshot=plans.find(p=>p.code==='modular'),now=new Date(),past=new Date(now.getTime()-86400000),future=new Date(now.getTime()+7*86400000);
 try{
  for(let i=0;i<2;i++){
   const slug=slugs[i],conn=getTenantConnection(slug);await ensureTenantIndexes(conn);
   const branch=await branchModel(conn).create({name:'Forex scratch branch',code:'fxtest',currency:'UGX',createdBy:ownerId,updatedBy:ownerId});
   const tenant=await Tenant.create({name:`Forex scratch ${i}`,slug,dbName:`classicfin_tenant_${slug.replace(/-/g,'_')}_db`,
    email:`fx-${i}-${nonce}@example.invalid`,owner:'Scratch User',plan:'modular',status:'active',setupStatus:'complete',
    seatsReserved:1,branchCount:1,enabledModules:[],subscription:{planCode:'modular',planVersion:1,planName:snapshot.name,
    currency:'USD',priceMonthlyMinor:0,priceYearlyMinor:0,modules:[],limits:snapshot.limits,generation:1,status:'granted',
    periodStart:past,periodEnd:future,source:'manual_admin_grant'},
    moduleGrants:[{moduleKey:'forex',status:'granted',generation:1,periodStart:past,periodEnd:future,
      currency:'USD',priceMonthlyMinor:11900,limits:{users:5,branches:1,recordsPerMonth:4}}]});
   scratch.push({conn,tenant,branch});
  }
  const [a,b]=scratch;
  const maker={id:ownerId,role:'Forex Operator',branchId:String(a.branch._id),allowedModules:['forex'],permissions:permissionsFor('Forex Operator')};
  const reviewer={id:reviewerId,role:'Reconciliation Officer',branchId:String(a.branch._id),allowedModules:['forex'],permissions:permissionsFor('Reconciliation Officer')};
  const User=require('../src/tenant/models').tenantUserModel(a.conn);
  await User.create([{_id:maker.id,name:'Persisted financial operator',email:`operator-${nonce}@example.invalid`,passwordHash:'unused-integration-password',role:maker.role,branchId:maker.branchId,allowedModules:['forex'],authVersion:0},{_id:reviewer.id,name:'Persisted financial reviewer',email:`reviewer-${nonce}@example.invalid`,passwordHash:'unused-integration-password',role:reviewer.role,branchId:reviewer.branchId,allowedModules:['forex'],authVersion:0}]);
  const rateInput={branchId:String(a.branch._id),fromCurrency:'UGX',toCurrency:'USD',side:'buy',rateDecimal:'0.000275',validHours:24,
   note:'Authorized indicative rate proposed from an external observation'};
  const first=await forex.proposeRate(a.conn,a.tenant,maker,rateInput);
  assert.equal(first.status,'pending_review');
  await assert.rejects(forex.decideRate(a.conn,a.tenant,{...maker,role:'Tenant Owner',permissions:['*']},String(first._id),
   {decision:'approve',note:'Only persisted owners may directly activate rates'}),e=>e.status===403);
  await User.updateOne({_id:maker.id},{$set:{role:'Tenant Owner'}});
  const active=await forex.decideRate(a.conn,a.tenant,{...maker,role:'Tenant Owner',permissions:['*']},String(first._id),
   {decision:'approve',note:'Owner directly activated the recorded customer buying rate'});
  await User.updateOne({_id:maker.id},{$set:{role:maker.role}});
  assert.equal(active.status,'active');assert.equal(String(active.reviewedBy),maker.id,'owner activation is attributable and audited');
  const sellProposed=await forex.proposeRate(a.conn,a.tenant,maker,{...rateInput,side:'sell',rateDecimal:'0.000300'});
  const sellRate=await forex.decideRate(a.conn,a.tenant,reviewer,String(sellProposed._id),
   {decision:'approve',note:'Independent selling price approved for this currency pair'});
  assert.equal(sellRate.status,'active');
  assert.equal((await forexRateModel(a.conn).findById(first._id)).status,'active','Sell approval must not supersede Buy');
  const directOptions={activate:true};
  await assert.rejects(forex.proposeRate(a.conn,a.tenant,maker,rateInput,directOptions),e=>e.status===403);
  const manager={...reviewer,role:'Branch Manager',permissions:permissionsFor('Branch Manager')};
  await User.updateOne({_id:manager.id},{$set:{role:manager.role}});
  const beforeDirect=await forexRateModel(a.conn).countDocuments();
  await assert.rejects(forex.proposeRate(a.conn,a.tenant,manager,{...rateInput,side:'sell',rateDecimal:'0.000200'},directOptions),e=>e.status===409);
  assert.equal(await forexRateModel(a.conn).countDocuments(),beforeDirect,'Invalid active rate leaves no pending proposal');
  const directSell=await forex.proposeRate(a.conn,a.tenant,manager,{...rateInput,side:'sell',rateDecimal:'0.000310'},directOptions);
  assert.equal(directSell.status,'active');
  assert.equal(String(directSell.reviewedBy),manager.id);
  assert.equal((await forexRateModel(a.conn).findById(sellRate._id)).status,'superseded');
  const reverseRateInput={...rateInput,side:'sell',fromCurrency:'USD',toCurrency:'UGX'};
  await assert.rejects(forex.proposeRate(a.conn,a.tenant,manager,{...reverseRateInput,rateDecimal:'3200'},directOptions),
   error=>error.status===409&&/Buying rate must be lower/.test(error.message));
  const directReverseSell=await forex.proposeRate(a.conn,a.tenant,manager,{...reverseRateInput,rateDecimal:'3700'},directOptions);
  await User.updateOne({_id:manager.id},{$set:{role:reviewer.role}});
  const inverted=await forex.proposeRate(a.conn,a.tenant,maker,{...rateInput,side:'sell',rateDecimal:'0.000200'});
  await assert.rejects(forex.decideRate(a.conn,a.tenant,reviewer,String(inverted._id),
   {decision:'approve',note:'Inverted Forex spread must not be approved'}),e=>e.status===409);
  await assert.rejects(forex.decideRate(a.conn,a.tenant,reviewer,String(first._id),
   {decision:'approve',note:'Repeat approval must fail'}),e=>e.status===409);
  const quoteInput=()=>({branchId:String(a.branch._id),rateId:String(active._id),customerLabel:'Scratch customer',
   customerPhone:'+256700123456',identityDocument:'FX-DOC',commission:'0',settlementMethod:'Bank settlement',rateSource:'Internal rate board',externalReference:'FX-SLIP',amount:'20000',validMinutes:15,note:'Indicative quote with no currency execution',operation:'buy',idempotencyKey:crypto.randomUUID()});
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,{...quoteInput(),rateId:String(new mongoose.Types.ObjectId())}),
   error=>error.status===409&&error.code==='FX_RATE_MISSING');
  const rates=forexRateModel(a.conn);
  const reverseInput={...quoteInput(),rateId:`${active._id}:reverse`,operation:'sell',amount:'5.50'};
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,reverseInput),
   error=>error.status===409&&error.code==='FX_RATE_CHANGED'&&/USD → UGX/.test(error.message));
  await rates.collection.updateOne({_id:directReverseSell._id},{$set:{expiresAt:past}});
  await rates.collection.updateOne({_id:active._id},{$set:{expiresAt:past}});
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,quoteInput()),
   error=>error.status===409&&error.code==='FX_RATE_EXPIRED'&&/UGX → USD/.test(error.message));
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,reverseInput),
   error=>error.status===409&&error.code==='FX_RATE_EXPIRED'&&/USD → UGX/.test(error.message));
  const rateChoices=await forex.entryRateChoices(a.conn,a.tenant,maker,a.branch);
  assert(rateChoices.expiredPairs.some(pair=>pair.fromCurrency==='USD'&&pair.toCurrency==='UGX'&&pair.side==='sell'));
  assert(rateChoices.expiredPairs.some(pair=>pair.fromCurrency==='UGX'&&pair.toCurrency==='USD'&&pair.side==='buy'));
  assert(rateChoices.rates.some(rate=>rate.fromCurrency==='USD'&&rate.toCurrency==='UGX'&&rate.side==='sell'&&rate.sourceRateDecimal==='0.000275'&&String(rate._id)===String(active._id)));
  await rates.collection.updateOne({_id:active._id},{$set:{expiresAt:new Date(Date.now()+120000)}});
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,quoteInput()),
   error=>error.status===409&&error.code==='FX_RATE_EXPIRING'&&/UGX → USD/.test(error.message));
  await rates.collection.updateOne({_id:active._id},{$set:{expiresAt:active.expiresAt}});
  const reversed=await forex.createQuote(a.conn,a.tenant,maker,reverseInput);
  assert.equal(reversed.quote.fromCurrency,'USD');assert.equal(reversed.quote.toCurrency,'UGX');
  assert.equal(reversed.quote.targetMinor.toString(),'20000');
  assert.equal(reversed.quote.sourceRateDecimal,'0.000275');
  assert.equal(String(reversed.quote.rateId),String(active._id));
  assert.equal((await forex.createQuote(a.conn,a.tenant,maker,reverseInput)).duplicate,true);
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,{...reverseInput,rateId:String(active._id)}),error=>error.status===409);
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,{...quoteInput(),operation:'sell'}),e=>e.status===409,
   'Sell must not accept an approved Buy rate');
  const input=quoteInput(),created=await forex.createQuote(a.conn,a.tenant,maker,input);
  const usedRate=await rates.findById(active._id).lean();
  assert.equal(usedRate.revision,active.revision,'forward and reverse quotes keep the approved price version stable');
  assert.equal(usedRate.usageSequence,2,'two committed uses still fence the active rate');
  assert.equal(created.quote.status,'quoted');assert.equal(created.quote.targetMinor.toString(),'550');
  assert.equal(created.quote.operation,'buy');assert.equal(created.quote.capture.commission,'0');assert.equal(created.quote.capture.externalReference,'FX-SLIP');
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,{...input,commission:'0.2'}),e=>e.status===409,
   'changing the fee on a previously used quote key is an idempotency conflict');
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,{...input,
   idempotencyKey:crypto.randomUUID(),commission:'0.2'}),e=>e.status===400&&/additional fee/.test(e.message),
   'new Forex exchanges cannot collect extra customer fees');
  // Emulate an immutable historical quote recorded under the old commission
  // policy: exact repeat must be readable/replayable, without creating money.
  await forexQuoteModel(a.conn).collection.updateOne({_id:created.quote._id},{$set:{'capture.commission':'0.1'}});
  const historical=await forex.createQuote(a.conn,a.tenant,maker,{...input,commission:'0.1'});
  assert.equal(historical.duplicate,true,'historical fee evidence must remain idempotent');
  assert.equal(historical.quote.capture.commission,'0.1');
  await forexQuoteModel(a.conn).collection.updateOne({_id:created.quote._id},{$set:{'capture.commission':'0'}});
  const replay=await forex.createQuote(a.conn,a.tenant,maker,input);
  assert.equal(replay.duplicate,true);assert.equal(String(replay.quote._id),String(created.quote._id));
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,{...input,amount:'30000'}),e=>e.status===409);
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,{...input,operation:'sell'}),e=>e.status===409);
  await assert.rejects(forex.createQuote(b.conn,b.tenant,maker,quoteInput()),e=>e.status===403);
  await assert.rejects(forex.detail(b.conn,b.tenant,{...maker,branchId:String(b.branch._id)},String(created.quote._id)),e=>e.status===404);
  await assert.rejects(forex.decideQuote(a.conn,a.tenant,{...maker,role:'Tenant Owner',permissions:['*']},String(created.quote._id),
   {decision:'approve',note:'Attempt to self-approve a customer quote'}),e=>e.status===403);
  await User.updateOne({_id:maker.id},{$set:{role:'Tenant Owner'}});
  const approved=await forex.decideQuote(a.conn,a.tenant,{...maker,role:'Tenant Owner',permissions:['*']},String(created.quote._id),
   {decision:'approve',note:'Persisted owner approves internal quote without external execution'});
  assert.equal(approved.status,'approved_pending_execution');
  await User.updateOne({_id:maker.id},{$set:{role:maker.role}});
  await assert.rejects(forex.decideQuote(a.conn,a.tenant,reviewer,String(created.quote._id),
   {decision:'approve',note:'Already approved quote cannot be approved twice'}),e=>e.status===409);
  const nextRate=await forex.proposeRate(a.conn,a.tenant,maker,{...rateInput,rateDecimal:'0.000280'});
  await forex.decideRate(a.conn,a.tenant,reviewer,String(nextRate._id),
   {decision:'approve',note:'Later rate supersedes earlier rate for new quotations'});
  assert.equal((await forex.detail(a.conn,a.tenant,maker,String(created.quote._id))).rateDecimal,'0.000275');
  assert.equal((await forexRateModel(a.conn).findById(first._id)).status,'superseded');
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,{...quoteInput(),operation:'sell',rateId:String(sellRate._id)}),
   error=>error.status===409&&error.code==='FX_RATE_CHANGED');
  const second=await forex.createQuote(a.conn,a.tenant,maker,{...quoteInput(),operation:'sell',rateId:String(directSell._id)});
  assert.equal(second.quote.rateDecimal,'0.000310');
  const cancelled=await forex.cancelQuote(a.conn,a.tenant,maker,String(second.quote._id),
   {note:'Customer declined the internal quote before execution'});
  assert.equal(cancelled.status,'cancelled');
  const third=await forex.createQuote(a.conn,a.tenant,maker,{...quoteInput(),rateId:String(nextRate._id)});
  await forexQuoteModel(a.conn).collection.updateOne({_id:third.quote._id},{$set:{expiresAt:past}});
  await assert.rejects(forex.decideQuote(a.conn,a.tenant,reviewer,String(third.quote._id),
   {decision:'approve',note:'Expired quote may never be approved'}),e=>e.status===409);
  const sweep=await forex.expireDue(a.conn);assert(sweep.expiredQuotes>=1);
  assert.equal((await forex.detail(a.conn,a.tenant,maker,String(third.quote._id))).status,'expired');
  await assert.rejects(forex.createQuote(a.conn,a.tenant,maker,{...quoteInput(),rateId:String(nextRate._id)}),e=>e.status===429);
  assert.equal(await forexQuoteModel(b.conn).countDocuments(),0);
  assert.equal(await auditEventModel(a.conn).countDocuments({action:'forex.quote.created'}),4);
  const reports=await forex.reportRows({conn:a.conn,filters:{},scope:{branchId:String(a.branch._id)}});
  assert(reports.some(r=>r.status==='approved_pending_execution'&&r.count===1));
  assert(reports.some(r=>r.status==='cancelled'&&r.count===1));
  // Retiring a rate must not delete it or rewrite completed historical quotes.
  const beforeSnapshot=(await forexQuoteModel(a.conn).findById(created.quote._id)).rateDecimal;
  await assert.rejects(forex.retireRate(a.conn,a.tenant,{...maker,role:'Tenant Owner',permissions:['*']},String(nextRate._id),{
   note:'A forged owner must never retire an active Forex board price'
  }),e=>e.status===403);
  await User.updateOne({_id:maker.id},{$set:{role:'Tenant Owner'}});
  const retired=await forex.retireRate(a.conn,a.tenant,{...maker,role:'Tenant Owner',permissions:['*']},String(nextRate._id),{
   note:'Updated customer board price after a new documented market review'
  });
  assert.equal(retired.status,'retired');
  assert.equal((await forexQuoteModel(a.conn).findById(created.quote._id)).rateDecimal,beforeSnapshot);
  assert(!(await forex.listRates(a.conn,a.tenant,{...maker,role:'Tenant Owner',permissions:['*']},{status:'active'})).some(rate=>String(rate._id)===String(nextRate._id)));
  assert((await forex.listRates(a.conn,a.tenant,{...maker,role:'Tenant Owner',permissions:['*']},{status:'retired'})).some(rate=>String(rate._id)===String(nextRate._id)));
  await assert.rejects(forex.retireRate(a.conn,a.tenant,{...maker,role:'Tenant Owner',permissions:['*']},String(nextRate._id),{
   note:'A retired rate cannot be retired a second time'
  }),e=>e.status===409);
  assert.equal(await auditEventModel(a.conn).countDocuments({action:'forex.rate.retired',targetId:retired._id}),1);
  await User.updateOne({_id:maker.id},{$set:{role:maker.role}});
  await checkMeasuredSales(a,User,maker,reviewer);
  console.log('PASS: Forex rates retire non-destructively, reject forged roles and repeats, and preserve historical pricing');
  console.log('PASS: Reverse Forex uses the exact inverse, enforces expiry and spread rules, and defers to an active direct rate.');
  console.log('PASS: Forex rate approvals, rate supersession, exact quote snapshots, idempotency, quota, review, expiry, reports and tenant isolation');
 }finally{
  for(const slug of slugs){if(!/^probe-fx-[ab]-[a-f0-9]{16}$/.test(slug))throw Error('Unsafe scratch slug');
   try{await getTenantConnection(slug).db.dropDatabase();}catch(e){console.error('Scratch cleanup:',e.message);process.exitCode=1;}}
  for(const row of scratch){await UsageCounter.deleteMany({tenantId:row.tenant._id});await Tenant.deleteOne({_id:row.tenant._id,slug:row.tenant.slug});}
  await mongoose.disconnect();
 }
}
main().catch(e=>{console.error('FOREX INTEGRATION FAILED:',e.stack||e.message);process.exitCode=1;mongoose.disconnect().catch(()=>{});});
