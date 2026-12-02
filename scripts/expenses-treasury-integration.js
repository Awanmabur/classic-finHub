#!/usr/bin/env node
'use strict';
// Every balance and identity below belongs to a disposable loopback database.
const assert=require('node:assert/strict'),crypto=require('node:crypto');
require('dotenv').config();
const configured=new URL(process.env.MONGO_PLATFORM_URI||'mongodb://127.0.0.1:27018/classicfin_platform_db?replicaSet=rs0&directConnection=true');
if(process.env.NODE_ENV==='production'||configured.protocol!=='mongodb:'||!['127.0.0.1','localhost','[::1]'].includes(configured.hostname)||configured.host.includes(',')||configured.username||configured.password)throw Error('Expense funds verification requires an unauthenticated loopback replica set');
const nonce=crypto.randomBytes(8).toString('hex'),scratch=`cfh_expense_funds_${nonce}`,slug=`expense-funds-${nonce}`;
configured.pathname='/'+scratch;process.env.MONGO_PLATFORM_URI=configured.toString();process.env.NODE_ENV='test';
const mongoose=require('mongoose'),Tenant=require('../src/platform/models/Tenant');
const core=require('../src/tenant/models'),expenses=require('../src/tenant/services/expenses.service'),cash=require('../src/tenant/services/cashDrawer.service');
const treasury=require('../src/tenant/treasury/service'),{models,ensure}=require('../src/tenant/treasury/models');
const {expenseModel}=require('../src/tenant/models/expenses'),{permissionsFor}=require('../src/config/roles');
const {connectPlatformMongo,getTenantConnection}=require('../src/config/mongo'),commerce=require('../src/platform/services/commercial.service');
let conn,tenant;
const note='Independent physical or statement evidence reviewed against the original voucher';
async function main(){
 await connectPlatformMongo();require('../src/config/mongoTopology').verifyReplicaPrimary(await mongoose.connection.db.admin().command({hello:1}));
 conn=getTenantConnection(slug);await Promise.all([core.ensureTenantIndexes(conn),ensure(conn),Tenant.createIndexes()]);
 const modules=['mobile_money','expenses'],terms={code:'expense_funds',name:'Expense funds test',description:'Disposable verified expense funds test',currency:'USD',priceMonthly:1,priceYearly:10,trialMonths:0,modules,
  limits:{users:10,branches:3,transactionsPerMonth:1000,smsPerMonth:0,storageMb:1000}};
 const snapshot=commerce.planSnapshot({...commerce.asPlanVersion(terms),status:'published'});
 tenant=await Tenant.create({name:'Expense funds test',slug,dbName:conn.name,owner:'Owner',email:`${nonce}@example.invalid`,plan:terms.code,status:'active',setupStatus:'complete',enabledModules:modules,
  seatsReserved:4,branchCount:1,subscription:{...snapshot,generation:1,status:'granted',source:'manual_admin_grant',periodStart:new Date(Date.now()-60000),periodEnd:new Date(Date.now()+86400000)}});
 const branch=await core.branchModel(conn).create({name:'Verified expense branch',code:'verified-expense',currency:'UGX',createdBy:new mongoose.Types.ObjectId(),updatedBy:new mongoose.Types.ObjectId()});
 const person=async(role)=>{
  const row=await core.tenantUserModel(conn).create({name:role,email:`${crypto.randomBytes(8).toString('hex')}@example.invalid`,passwordHash:'Scratch-only-unused-login',role,branchId:String(branch._id),allowedModules:modules,status:'active',mfaEnabledAt:new Date()});
  return {id:String(row._id),name:role,role,branchId:String(branch._id),allowedModules:modules,authVersion:0,permissions:permissionsFor(role)};
 };
 const owner=await person('Tenant Owner'),maker=await person('Mobile Money Operator'),reviewer=await person('Reconciliation Officer'),other=await person('Mobile Money Operator');
 const shift=await cash.open(conn,tenant,maker,{currency:'KES',openingCash:'1000.00'});await cash.decideOpening(conn,tenant,reviewer,shift._id,{decision:'approve',note});
 await assert.rejects(expenses.create(conn,tenant,maker,{expenseType:'Unconfigured bank expense',currency:'KES',amount:'5.00',paymentMethod:'Bank',reference:'PENDING-SOURCE',
  idempotencyKey:crypto.randomUUID(),sourcePolicy:'legacy_untracked',requireFunds:false},{requireFunds:true}),{status:409},
  'Real web expenses require a ready account for the expense currency and payment method');
 assert.equal(await expenseModel(conn).countDocuments(),0,'Missing debit source creates no pending record or journal');
 const readShift=async()=>core.cashSessionModel(conn).findById(shift._id).lean();
 async function openFund(kind,name,amount,network=''){
  const account=await treasury.createAccount(conn,tenant,owner,{code:name.toUpperCase(),name:`Verified ${name}`,kind,currency:'KES',network,operatorId:kind==='cash'||kind==='wallet'?maker.id:'',isDefault:true});
  const observation=await treasury.requestObservation(conn,tenant,maker,account._id,{kind:'opening',actualBalance:amount,observedAt:new Date(Date.now()-5000).toISOString(),
   evidenceType:kind==='cash'?'cash_count':kind==='bank'?'bank_statement':'provider_app',evidenceReference:`OPEN-${name}-${nonce}`,note,idempotencyKey:crypto.randomUUID()});
  await treasury.reviewObservation(conn,tenant,reviewer,observation.observation._id,{decision:'approve',note});return account;
 }
 const cashFund=await openFund('cash','cash_fund','1000.00'),bankFund=await openFund('bank','bank_fund','500.00'),walletFund=await openFund('wallet','wallet_fund','200.00','M-Pesa');
 const balance=async account=>String((await models(conn).account.findById(account._id)).bookBalanceMinor);
 const body=(extra={})=>({expenseType:'Office transport',currency:'KES',amount:'100.00',paymentMethod:'Cash',vendor:'Reviewed vendor',reference:`VOUCHER-${nonce}`,description:'Actual operating expense with source evidence',idempotencyKey:crypto.randomUUID(),...extra});
 const cashInput=body({expectedCurrencyAccountId:String(cashFund._id)}),record=(await expenses.create(conn,tenant,maker,cashInput,{requireFunds:true})).record;

 assert.equal(record.sourcePolicy,'funded_required');assert.equal(record.status,'approved');
 assert(record.treasuryBatchId);assert.equal(await balance(cashFund),'90000');
 assert.equal(String((await readShift()).provisionalMovementMinor),'-10000');
 assert.equal((await expenses.create(conn,tenant,maker,cashInput,{requireFunds:true})).duplicate,true);
 assert.equal(await balance(cashFund),'90000');
 assert.equal(await models(conn).batch.countDocuments({sourceType:'expenses'}),1);
 await assert.rejects(expenses.create(conn,tenant,maker,{...cashInput,treasuryAccountId:String(bankFund._id)},{requireFunds:true}),{status:409});
 await assert.rejects(expenses.create(conn,tenant,maker,body({expectedCurrencyAccountId:String(bankFund._id)}),{requireFunds:true}),{status:409});
 await assert.rejects(expenses.create(conn,tenant,other,body({treasuryAccountId:String(cashFund._id)}),{requireFunds:true}),{status:403});
 await assert.rejects(expenses.review(conn,tenant,reviewer,record._id,{decision:'approve',note}),{status:409});
 let posted=await expenseModel(conn).findById(record._id).lean();assert(posted.treasuryBatchId);
 assert.equal(String(posted.postedTreasuryAccountId),String(cashFund._id));
 const accountSnapshots=require('../src/tenant/services/recordBalances.service');
 const sourceAfter=await accountSnapshots.forRecord(conn,tenant,owner,'expenses',posted);
 assert(sourceAfter.some(item=>item.kind==='cash'&&item.currency==='KES'&&item.balanceAfter==='KES 900.00'),
  'Final expense shows the actual original cash drawer balance after its automatic deduction');
 const batch=await models(conn).batch.findById(posted.treasuryBatchId).lean(),lines=await core.ledgerPostingModel(conn).find({journalId:{$in:batch.journalIds}}).lean();
 assert.equal(lines.length,2);assert.equal(lines.reduce((sum,line)=>sum+BigInt(String(line.amountMinor))*(line.side==='debit'?1n:-1n),0n),0n);
 await expenses.requestChange(conn,tenant,maker,record._id,{...cashInput,amount:'120.00',note:'Original receipt confirms the corrected operating expense amount'});
 posted=await expenses.decideChange(conn,tenant,reviewer,record._id,{decision:'approve',note});
 assert.equal(String(posted.amountMinor),'12000');assert.equal(String(posted.original.amountMinor),'10000');assert.equal(await balance(cashFund),'88000');assert.equal(String((await readShift()).provisionalMovementMinor),'-12000');
 assert(posted.lastReversalBatchId);assert.equal(await models(conn).batch.countDocuments({sourceType:'expenses'}),3);
 await expenses.requestChange(conn,tenant,reviewer,record._id,{note:'Independent voucher inspection shows this expense should be voided'},'void');
 await assert.rejects(expenses.decideChange(conn,tenant,reviewer,record._id,{decision:'approve',note}),{status:403});
 posted=await expenses.decideChange(conn,tenant,owner,record._id,{decision:'approve',note});assert.equal(posted.status,'voided');assert.equal(await balance(cashFund),'100000');assert.equal(String((await readShift()).provisionalMovementMinor),'0');

 const batchesBefore=await models(conn).batch.countDocuments({}),recordsBefore=await expenseModel(conn).countDocuments();
 await assert.rejects(expenses.create(conn,tenant,maker,body({amount:'2000.00',treasuryAccountId:String(cashFund._id)}),{requireFunds:true}),{status:409});
 assert.equal(await expenseModel(conn).countDocuments(),recordsBefore);
 assert.equal(await balance(cashFund),'100000');assert.equal(await models(conn).batch.countDocuments({}),batchesBefore);
 const bank=(await expenses.create(conn,tenant,maker,body({paymentMethod:'Bank',amount:'25.45'}),{requireFunds:true})).record;
 assert.equal(bank.status,'approved');assert.equal(await balance(bankFund),'47455');assert.equal(String((await readShift()).provisionalMovementMinor),'0');
 await core.tenantUserModel(conn).updateOne({_id:maker.id},{$set:{allowedModules:['expenses']},$inc:{authVersion:1}});maker.authVersion=1;
 const scoped=await treasury.access(conn,tenant,maker);
 await assert.rejects(treasury.loadAccount(conn,scoped,walletFund._id),{status:404},
  'Expense permission must not grant ordinary Mobile Money wallet access');
 const choices=await expenses.automaticFundChoices(conn,tenant,maker,branch);
 assert.equal(choices.find(choice=>choice.currency==='KES'&&choice.method==='Mobile Money').accountId,String(walletFund._id));
 const walletInput=body({paymentMethod:'Mobile Money',amount:'50.00',expectedCurrencyAccountId:String(walletFund._id)});
 const wallet=(await expenses.create(conn,tenant,maker,walletInput,{requireFunds:true})).record;
 assert.equal(wallet.status,'approved');assert.equal(await balance(walletFund),'15000');assert.equal(String((await readShift()).provisionalMovementMinor),'0');

 const beforeRevoked=await models(conn).batch.countDocuments({});
 await core.tenantUserModel(conn).updateOne({_id:maker.id},{$set:{allowedModules:[]},$inc:{authVersion:1}});
 await assert.rejects(expenses.create(conn,tenant,maker,body({paymentMethod:'Mobile Money',amount:'10.00',treasuryAccountId:String(walletFund._id)}),{requireFunds:true}),{status:403});
 assert.equal(await balance(walletFund),'15000');assert.equal(await models(conn).batch.countDocuments({}),beforeRevoked);
 await core.tenantUserModel(conn).updateOne({_id:maker.id},{$set:{allowedModules:modules},$inc:{authVersion:1}});maker.authVersion=3;
 const checkpoint=await treasury.requestObservation(conn,tenant,maker,walletFund._id,{kind:'checkpoint',actualBalance:'100.00',observedAt:new Date().toISOString(),evidenceType:'provider_app',
  evidenceReference:`PROVIDER-CHECK-${nonce}`,note,idempotencyKey:crypto.randomUUID()});await treasury.reviewObservation(conn,tenant,owner,checkpoint.observation._id,{decision:'approve',note});

 await assert.rejects(expenses.create(conn,tenant,maker,body({paymentMethod:'Mobile Money',amount:'10.00',treasuryAccountId:String(walletFund._id)}),{requireFunds:true}),{status:409});
 assert.equal(await balance(walletFund),'15000');assert.equal((await models(conn).account.findById(walletFund._id)).status,'held');
 const sourceChoices=await expenses.fundChoices(conn,tenant,maker);assert(sourceChoices.some(row=>row._id===String(cashFund._id)));assert(!sourceChoices.some(row=>row._id===String(walletFund._id)));
 const wrongConn=getTenantConnection(`foreign-expense-${nonce}`);await assert.rejects(expenses.create(wrongConn,tenant,maker,body({paymentMethod:'Bank',amount:'1.00',treasuryAccountId:String(bankFund._id)}),{requireFunds:true}),{status:403});
 await assert.rejects(models(conn).batch.updateOne({_id:batch._id},{$set:{description:'tampered'}}),/append-only/);
 // A second currency in the same branch/operator has its own real cash book.
 const usdFund=await treasury.createAccount(conn,tenant,owner,{code:'USD_CASH',name:'Verified USD cash',kind:'cash',currency:'USD',operatorId:maker.id,isDefault:true});
 const usdOpening=await treasury.requestObservation(conn,tenant,maker,usdFund._id,{kind:'opening',actualBalance:'100.00',observedAt:new Date(Date.now()-1000).toISOString(),evidenceType:'cash_count',evidenceReference:'USD-COUNT-'+nonce,note,idempotencyKey:crypto.randomUUID()});
 await treasury.reviewObservation(conn,tenant,reviewer,usdOpening.observation._id,{decision:'approve',note});
 const usdShift=await cash.open(conn,tenant,maker,{currency:'USD',openingCash:'100.00'});await cash.decideOpening(conn,tenant,reviewer,usdShift._id,{decision:'approve',note});
 const usdInput=body({currency:'USD',amount:'12.34',treasuryAccountId:String(usdFund._id)}),usdExpense=(await expenses.create(conn,tenant,maker,usdInput,{requireFunds:true})).record;
 await assert.rejects(expenses.create(conn,tenant,maker,{...usdInput,currency:'SSP'},{requireFunds:true}),{status:409},'a form retry cannot change currency even when minor amounts coincide');
 await assert.rejects(expenses.create(conn,tenant,maker,body({currency:'USD',amount:'1.00',treasuryAccountId:String(cashFund._id)}),{requireFunds:true}),{status:403},'a KES fund cannot pay a USD expense');
 assert.equal(usdExpense.status,'approved');
 assert.equal(await balance(usdFund),'8766');assert.equal(await balance(cashFund),'100000');
 assert.equal(String((await core.cashSessionModel(conn).findById(usdShift._id)).provisionalMovementMinor),'-1234');assert.equal(String((await readShift()).provisionalMovementMinor),'0');

 const ownerInput=body({paymentMethod:'Bank',amount:'13.20',treasuryAccountId:String(bankFund._id)});
 const ownerExpense=(await expenses.create(conn,tenant,owner,ownerInput,{requireFunds:true})).record;
 const ownerCorrection={...ownerInput,operation:'correct',revision:ownerExpense.revision,amount:'16.20',note};
 const selected=await expenses.ownerReconciliation(conn,tenant,owner,{reference:ownerExpense.recordReference.toLowerCase(),currency:'KES'});
 assert.equal(String(selected.selected._id),String(ownerExpense._id));
 assert.equal((await expenses.ownerReconciliation(conn,tenant,{...owner,viewBranchId:String(new mongoose.Types.ObjectId())},
  {reference:ownerExpense.recordReference})).selected,null);
 assert.equal(await expenses.ownerReconciliation(conn,tenant,maker),null);
 await assert.rejects(expenses.ownerResolve(conn,tenant,{...reviewer,role:'Tenant Owner'},ownerExpense._id,ownerCorrection),{status:403});
 await assert.rejects(expenses.ownerResolve(conn,tenant,{...owner,authVersion:99},ownerExpense._id,ownerCorrection),{status:403});
 const ownerFixed=await expenses.ownerResolve(conn,tenant,owner,ownerExpense._id,ownerCorrection);
 assert.equal(String(ownerFixed.amountMinor),'1620');assert.equal(String(ownerFixed.original.amountMinor),'1320');
 assert.equal(ownerFixed.pendingChange,null);assert.equal(ownerFixed.history.at(-1).action,'owner_applied_correct');
 assert.equal(ownerFixed.history.at(-1).selfReviewed,true);assert(ownerFixed.lastReversalBatchId);
 assert.equal(await balance(bankFund),'45835');
 await assert.rejects(expenses.ownerResolve(conn,tenant,owner,ownerExpense._id,ownerCorrection),{status:409});
 const booksAfterCorrection=await models(conn).batch.countDocuments({});
 await assert.rejects(expenses.ownerResolve(conn,tenant,owner,ownerExpense._id,{...ownerCorrection,revision:ownerFixed.revision,amount:'9000.00'}),{status:409});
 assert.equal(await models(conn).batch.countDocuments({}),booksAfterCorrection,'A failed repost also rolls back its preceding reversal');
 assert.equal(await balance(bankFund),'45835');

 await expenses.requestChange(conn,tenant,reviewer,bank._id,{note},'void');
 const pendingBank=(await expenses.ownerReconciliation(conn,tenant,owner,{currency:'KES'})).pending.find(expense=>String(expense._id)===String(bank._id));
 assert(pendingBank);
 const ownerVoided=await expenses.ownerResolve(conn,tenant,owner,bank._id,{operation:'apply',revision:pendingBank.revision,note});
 assert.equal(ownerVoided.status,'voided');assert.equal(ownerVoided.pendingChange,null);assert.equal(await balance(bankFund),'48380');

 const unpostedInput=body({paymentMethod:'Bank',amount:'1.30',treasuryAccountId:String(bankFund._id)});
 const unposted=(await expenses.create(conn,tenant,owner,unpostedInput)).record;
 assert.equal(unposted.status,'pending_review');
 const finalized=await expenses.ownerResolve(conn,tenant,owner,unposted._id,{...unpostedInput,operation:'correct',revision:unposted.revision,amount:'2.30',note});
 assert.equal(finalized.status,'approved');assert(finalized.treasuryBatchId);assert.equal(await balance(bankFund),'48150');

 const closedCashInput=body({amount:'2.00',treasuryAccountId:String(cashFund._id)});
 const closedCashExpense=(await expenses.create(conn,tenant,maker,closedCashInput,{requireFunds:true})).record;
 await cash.submit(conn,tenant,maker,shift._id,{countedCash:'998.00',note});
 await cash.decide(conn,tenant,reviewer,shift._id,{decision:'approve',note});
 const closingBalance=await balance(cashFund),closedJournals=await models(conn).batch.countDocuments({});
 const closedCashFixed=await expenses.ownerResolve(conn,tenant,owner,closedCashExpense._id,
  {...closedCashInput,operation:'correct',revision:closedCashExpense.revision,vendor:'Corrected vendor name',note});
 assert.equal(closedCashFixed.vendor,'Corrected vendor name');assert.equal(closedCashFixed.original.vendor,closedCashExpense.vendor);
 assert.equal(String(closedCashFixed.treasuryBatchId),String(closedCashExpense.treasuryBatchId));
 assert.equal(await models(conn).batch.countDocuments({}),closedJournals,'A typo correction must preserve the original ledger and closed cash day');
 assert.equal(await balance(cashFund),closingBalance);assert.equal((await readShift()).status,'approved');
 console.log('PASS: exact expense posting, direct owner corrections and pending resolutions, immutable history, closed-day typo correction, and tenant and operator fences.');
}
async function cleanup(){if(mongoose.connection.readyState===1&&mongoose.connection.name===scratch&&/^cfh_expense_funds_[a-f0-9]{16}$/.test(scratch)){if(conn)await conn.db.dropDatabase();await mongoose.connection.db.dropDatabase();}await mongoose.disconnect();}
main().catch(error=>{console.error('Expense treasury integration FAILED:',error.stack||error.message);process.exitCode=1;}).finally(()=>cleanup().catch(error=>{console.error(error.message);process.exitCode=1;}));
