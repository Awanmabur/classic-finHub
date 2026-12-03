'use strict';
// Tenant-authorized cashier postings and recoverable manual financial books.
// Neither posting nor a receipt asserts external provider execution.
const crypto=require('node:crypto');
const mongoose=require('mongoose');
const models=require('../models');
const {models:fundedModels,ensureIndexes}=require('../funded/models');
const pin=require('../funded/pin');
const transferSms=()=>require('../transferSms/service');
const Tenant=require('../../platform/models/Tenant');
const {tenantDbNameFromSlug}=require('../../config/tenantDatabaseName');
const {permissionsFor}=require('../../config/roles');
const {hasModuleForUser,hasPermission}=require('./moduleAccess.service');
const auth=require('./financialAuthorization.service');
const {resolveTransactionBranch}=require('./transactionBranch.service');
const directory=require('../customerAccounts/models');
const {currencyCodes,currencyLabel}=require('../../config/currencies');
const branchCurrency=require('./branchCurrency.service');
const exchangeRates=require('./exchangeRateAvailability.service');
const {forexAccountKinds,selectCurrencyAccount,withOpenCashDrawers}=require('./currencyFundsSelection.service');
const payoutRateWindowMs=60_000;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const OID=/^[a-f0-9]{24}$/i;
const definitions=Object.freeze({
 banking:{model:models.bankingRequestModel,create:'banking.requests.create',review:'banking.review',statuses:['requested','approved_pending_bank'],action:'banking',label:'Banking'},
 forex:{model:models.forexQuoteModel,create:'forex.quotes.create',review:'forex.quotes.review',statuses:['quoted','approved_pending_execution'],action:'forex',label:'Forex'},
 money_transfer:{model:models.transferOrderModel,create:'money_transfer.create',review:'money_transfer.review',statuses:['requested','approved_pending_provider'],action:'transfer_collect',label:'Money Transfer'}
});
const treasury=()=>require('../treasury/service');
function fail(message,status=400){return Object.assign(new Error(message),{status});}
function id(value){if(!OID.test(String(value||'')))throw fail('Invalid financial record identifier');return String(value).toLowerCase();}
function text(value,label,min=0,max=120){if(typeof value!=='string'||value.trim().length<min||value.trim().length>max||/[<>\u0000-\u001f\u007f]/.test(value))throw fail(`Invalid ${label}`);return value.trim();}
function hash(value){return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');}
function minor(value,allowZero=false){const s=String(value??'');if(!/^(?:0|[1-9]\d{0,17})$/.test(s)||(!allowZero&&BigInt(s)===0n))throw fail('Stored financial amount is invalid',409);return s;}
function definition(type){if(!Object.hasOwn(definitions,type))throw fail('Unsupported manual financial module');return definitions[type];}
function assertBranchCurrencies(branch,snapshot){for(const currency of snapshot.sourceType==='forex'?[snapshot.fromCurrency,snapshot.toCurrency]:[snapshot.currency])branchCurrency.resolve(branch,currency);}
function permission(type,review=false,action=null){if(action==='transfer_payout')return review?'money_transfer.review':'money_transfer.payout';return definition(type)[review?'review':'create'];}
function sourceSnapshot(type,source){
 const base={sourceType:type,sourceId:id(source._id),reference:String(source.reference),branchId:id(source.branchId),createdBy:id(source.createdBy)};
 if(type==='forex'){
  if(!['buy','sell'].includes(source.operation))throw fail('Choose an explicit Buy or Sell quote before recording a manual exchange',409);
  if(!currencyCodes.includes(source.fromCurrency)||!currencyCodes.includes(source.toCurrency)||source.fromCurrency===source.toCurrency)throw fail('Manual books require supported, different currencies',409);
  const fee=require('./operationCapture.service').commissionMinor(source.capture||{},source.toCurrency);
  return {...base,operation:source.operation,originModule:source.originModule||'forex',
   originRecordId:source.originRecordId?String(source.originRecordId):null,
   fromCurrency:source.fromCurrency,toCurrency:source.toCurrency,sourceMinor:minor(source.sourceMinor),targetMinor:minor(source.targetMinor),feeMinor:String(fee),settlementMethod:source.capture?.settlementMethod||'Cash',rateId:id(source.rateId),rateDecimal:String(source.rateDecimal),
   ...(source.cashTrade?{cashTrade:true}:{}),
   ...(source.acquisitionCost?{acquisitionCost:{
    amountMinor:minor(source.acquisitionCost.amountMinor,source.acquisitionCost.method==='fifo'),
    reference:text(source.acquisitionCost.reference,'acquisition cost evidence',5,120),
    ...(source.acquisitionCost.method==='fifo'?{method:'fifo'}:{})
   }}:{})};
 }
 if(!currencyCodes.includes(source.currency))throw fail('Unsupported manual financial currency',409);
 if(type==='banking'){
  if(source.source?.referenceType!=='customer_account'||(source.kind==='transfer_request'&&source.destination?.referenceType!=='customer_account'))throw fail('Manual banking posting requires real internal customer accounts. External bank references remain instructions until independently verified.',409);
  return {...base,kind:source.kind,currency:source.currency,amountMinor:minor(source.amountMinor),feeMinor:minor(source.feeMinor||'0',true),customerAccountId:id(source.source.referenceId),destinationAccountId:source.destination?id(source.destination.referenceId):null,paymentChannel:source.capture?.paymentChannel||'Cash',...(source.directDeposit?{directDeposit:true}:{})};
 }
 return {...base,destinationBranchId:id(source.destinationBranchId||source.branchId),currency:source.currency,amountMinor:minor(source.amountMinor),feeMinor:minor(source.feeMinor,true),method:source.capture?.method||'Cash',receiverPhone:pin.normalPhone(source.beneficiary.phone),receiverName:String(source.beneficiary.name),senderPhone:pin.normalPhone(source.sender.phone),senderName:String(source.sender.name)};
}
// Old pending and collected executions retain the snapshot fingerprint they
// were created with. Never rewrite those immutable snapshots during an upgrade.
function sourceMatches(execution,source){
 const candidate=sourceSnapshot(execution.sourceType,source);
 if(execution.sourceType==='banking'&&!Object.hasOwn(execution.sourceSnapshot||{},'feeMinor')&&candidate.feeMinor==='0')delete candidate.feeMinor;
 if(execution.sourceType==='money_transfer'&&!Object.hasOwn(execution.sourceSnapshot||{},'senderPhone')){delete candidate.senderPhone;delete candidate.senderName;}
 if(execution.sourceType==='money_transfer'&&!Object.hasOwn(execution.sourceSnapshot||{},'destinationBranchId'))delete candidate.destinationBranchId;
 if(execution.sourceType==='forex'&&!Object.hasOwn(execution.sourceSnapshot||{},'originModule'))delete candidate.originModule;
 if(execution.sourceType==='forex'&&!Object.hasOwn(execution.sourceSnapshot||{},'originRecordId'))delete candidate.originRecordId;
 return hash(candidate)===execution.sourceFingerprint;
}
function payoutLookup(input={}){
 const sender=input.senderPhone,legacy=input.legacyReceiverPhone??input.receiverPhone;
 if(sender&&legacy)throw fail('Use the sender phone, or the receiver phone for an older transfer; do not combine both');
 return {phone:pin.normalPhone(sender||legacy),version:sender?'sender_v2':'receiver_v1'};
}
function transferMessage(source,branch,payoutPin){
 const amount=require('./mobileMoney.service').formatMoneyMinor(source.amountMinor,source.currency);
 // This immutable message is encrypted in its own outbox, never audit metadata.
 return `ClassicFin Hub transfer ${source.reference}. Amount ${amount}. Sender ${source.sender.name}, ${source.sender.phone}. Payout PIN ${payoutPin}. Collect at ${source.destinationBranchName||branch.name} with this PIN, sender phone and your ID. Keep the PIN private.`;
}
async function context(conn,tenant,actor,type,requiredPermission=null,session=null){
 definition(type);
 if(!tenant?.slug||conn.name!==tenantDbNameFromSlug(tenant.slug))throw fail('Manual financial workspace is invalid',403);
 const tq=Tenant.findOne({_id:id(tenant._id),slug:tenant.slug,dbName:conn.name,status:{$in:['active','trial']}}),uq=models.tenantUserModel(conn).findOne({_id:id(actor?.id),status:'active'});
 if(session){tq.session(session);uq.session(session);}
 const currentTenant=await tq.lean(),person=await uq.lean();
 if(!currentTenant||!person||person.role!==actor.role||(person.authVersion||0)!==(actor.authVersion||0))throw fail('Financial account access changed. Sign in again.',403);
 const trusted=auth.trustedActor(person);
 if(!hasModuleForUser(currentTenant,trusted,type)||!hasPermission(trusted,requiredPermission||`${type}.view`))throw fail('This financial module or operation is unavailable',403);
 if(!['Tenant Owner','Auditor'].includes(trusted.role)&&(!OID.test(String(trusted.branchId||''))||String(trusted.branchId)!==String(actor.branchId||'')))throw fail('Your operating branch changed. Reload before continuing.',403);
 return {tenant:currentTenant,actor:session?trusted:require('./branchView.service').withReadView(trusted,actor)};
}
function scope(actor){return ['Tenant Owner','Auditor'].includes(actor.role)?require('./branchView.service').readScope(actor):{branchId:id(actor.branchId)};}
function readScope(actor){return {...scope(actor),...(['Banking Operator','Forex Operator','Money Transfer Operator'].includes(actor.role)?{createdBy:id(actor.id)}:{})};}
async function audit(conn,session,actor,execution,action,extra={}){await models.auditEventModel(conn).create([{action:`funded.${action}`,actorId:actor.id,targetId:execution._id,metadata:{branchId:String(execution.branchId),sourceType:execution.sourceType,sourceId:String(execution.sourceId),executionAction:execution.action,...extra}}],{session});}
async function prepareIndexes(conn){await Promise.all([models.ensureTenantIndexes(conn),ensureIndexes(conn),directory.ensureIndexes(conn),transferSms().ensureIndexes(conn)]);}
async function transaction(conn,work){const session=await conn.startSession();try{let result;await session.withTransaction(async()=>{result=await work(session);});return result;}finally{await session.endSession();}}
function formInput(input={}){if(!UUID.test(String(input.idempotencyKey||'')))throw fail('Reload the form to obtain a new request reference');return {idempotencyKey:input.idempotencyKey,evidenceReference:text(input.evidenceReference,'counted cash / statement reference',5,120),note:text(input.note,'manual movement explanation',12,400)};}
function paymentKind(method){return ['Cash','Cash payment'].includes(method)?'cash':['Mobile Money','Mobile money','Wallet Balance','Wallet balance'].includes(method)?'wallet':'bank';}
function arrayAccounts(result){return Array.isArray(result)?result:(result?.accounts||result?.items||[]);}
function selectableAccount(account,actorId){return account.status==='active'&&account.openingBalanceMinor!=null&&Boolean(account.openingApprovedAt)&&account.reconciliationState==='matched'&&
 (!account.operatorId||String(account.operatorId)===String(actorId))&&(account.kind!=='cash'||String(account.operatorId||'')===String(actorId));}
async function availableAccounts(conn,tenant,actor,branchId,type,{currency=null,session=null}={}){
 const operatingActor=require('./branchView.service').withoutReadView(actor);
 return arrayAccounts(await treasury().findOperatingAccounts(conn,tenant,operatingActor,{branchId:String(branchId),moduleKey:type,currency},session)).filter(account=>selectableAccount(account,actor.id));
}
async function forexAccounts(conn,tenant,actor,branch,{session=null}={}){
 if(!branch||!hasPermission(actor,'treasury.view')||!hasPermission(actor,'treasury.observe'))return [];
 const accounts=(await availableAccounts(conn,tenant,actor,branch._id,'forex',{session})).filter(account=>
  account.kind==='cash'&&branchCurrency.supports(branch,account.currency));
 return withOpenCashDrawers(conn,actor,branch._id,accounts,session);
}
function forexCurrencyAccounts(accounts,actor,currencies){
 return Object.fromEntries(currencies.map(currency=>{
  const {status,account}=selectCurrencyAccount(accounts,{currency,actorId:actor.id,kinds:['cash']});
  return [currency,{status,account:account?{id:String(account._id),name:account.name}:null}];
 }));
}
function requireForexAccount(accounts,actorId,currency,kinds=['cash']){
 const {status,account}=selectCurrencyAccount(accounts,{currency,actorId,kinds});
 if(status==='ambiguous')throw fail('Set a default '+currencyLabel(currency)+' cash drawer in Money Accounts.',409);
 if(!account)throw fail('Open Cash Day for your '+currencyLabel(currency)+' cash drawer before exchanging.',409);
 return account;
}
function savedForexSelection(accounts,snapshot,actorId){
 const settlementKind=snapshot.settlementMethod==='Currency stock'?'forex_stock':paymentKind(snapshot.settlementMethod);
 const foreign=selectCurrencyAccount(accounts,{currency:snapshot.fromCurrency,actorId,kinds:forexAccountKinds});
 const settlement=selectCurrencyAccount(accounts,{currency:snapshot.toCurrency,actorId,kinds:[settlementKind]});
 if(!foreign.account||!settlement.account){
  const result=!foreign.account?foreign:settlement;
  const currency=currencyLabel(!foreign.account?snapshot.fromCurrency:snapshot.toCurrency);
  return {issue:result.status==='ambiguous'?'Set a default '+currency+' account in Money accounts.':
   'No ready '+currency+' account for this exchange. Check Money accounts or Cash Day.'};
 }
 const ids={foreignAccountId:String(foreign.account._id),settlementAccountId:String(settlement.account._id)};
 return {foreign:foreign.account,settlement:settlement.account,ids,selection:hash(ids)};
}
function choose(accounts,submitted,{kind,currency,actorId,label}){
 const candidates=accounts.filter(account=>account.kind===kind&&account.currency===currency&&selectableAccount(account,actorId));
 let selected;
 if(submitted)selected=candidates.find(account=>String(account._id)===id(submitted));
 else{
  // An assigned balance takes precedence over shared balances. Each network
  // can have a default, so a truthy selectionKey alone cannot identify one
  // unambiguous payment wallet across all networks.
  const assigned=candidates.filter(account=>String(account.operatorId||'')===String(actorId));
  const choices=assigned.length?assigned:candidates;
  const defaults=choices.filter(account=>account.isDefault||account.selectionKey);
  if(defaults.length>1||(!defaults.length&&choices.length>1))throw fail(`Choose the precise ${label||kind} account before posting this movement`,409);
  selected=defaults[0]||(choices.length===1?choices[0]:null);
 }
 if(!selected)throw fail(`Configure and reconcile ${label||kind} in your operating branch before posting this movement`,409);
 return id(selected._id);
}
function movementAccounts(cashAccountId=null){return {cashAccountId,foreignAccountId:null,settlementAccountId:null,collectionAccountId:null,clearingAccountId:null,payoutAccountId:null};}
function bankingPaymentChoice(ready,snapshot,actorId){
 const currency=snapshot.currency,label=currencyLabel(currency),kind=paymentKind(snapshot.paymentChannel);
 const {status,account}=selectCurrencyAccount(ready,{currency,actorId,kinds:[kind]});
 if(account)return {account};
 if(status==='ambiguous')return {issue:`Set a default ${label} account for this payment method in Money Accounts.`};
 return {issue:kind==='cash'?`Open Cash Day for a ready ${label} drawer.`:`Set up or reconcile a ${label} account for this payment method in Money Accounts.`};
}
function collectionResolution(accounts,ready,snapshot,actorId){
 const currency=snapshot.currency,label=currencyLabel(currency);
 const kinds=snapshot.method==='Automatic'?['cash','wallet','bank']:[paymentKind(snapshot.method)];
 const collection=selectCurrencyAccount(ready,{currency,actorId,kinds});
 const liability=selectCurrencyAccount(ready,{currency,actorId,kinds:['transfer_clearing']});
 if(collection.status==='ambiguous')return {issue:`Set one default collection account for ${label} in Money Accounts.`};
 if(collection.status!=='ready'){
  const closedCash=kinds.includes('cash')&&accounts.some(account=>account.kind==='cash'&&account.currency===currency);
  return {issue:closedCash?`Open Cash Day for the ${label} collection drawer.`:`Set up a ready collection account for ${label} in Money Accounts.`};
 }
 if(liability.status==='ambiguous')return {issue:`Choose a default ${label} transfer payable in Money Accounts.`};
 if(!liability.account)return {issue:`Set up, open or reconcile the ${label} transfer payable in Money Accounts.`};
 return {account:collection.account,accounts:{...movementAccounts(),collectionAccountId:id(collection.account._id),clearingAccountId:id(liability.account._id)}};
}
function collectionSelection(accounts){
 return hash({collectionAccountId:String(accounts.collectionAccountId),clearingAccountId:String(accounts.clearingAccountId)});
}
function checkCollectionSelection(input,accounts){
 if(input.collectionSelection!==undefined&&input.collectionSelection!==collectionSelection(accounts))
  throw fail('The default accounts for this currency changed. Refresh the transfer before recording the collection.',409);
}
async function selectedAccounts(conn,authorization,snapshot,input,action,session){
 const accounts=await availableAccounts(conn,authorization.tenant,authorization.actor,snapshot.branchId,snapshot.sourceType,{session});
 const chooseAccount=(submitted,kind,currency,label)=>choose(accounts,submitted,{kind,currency,actorId:authorization.actor.id,label});
 const result=movementAccounts();
 if(action==='forex'){
  if(input.forexSelection!==undefined){
   const ready=await withOpenCashDrawers(conn,authorization.actor,snapshot.branchId,accounts,session);
   const selected=savedForexSelection(ready,snapshot,authorization.actor.id);
   if(selected.issue)throw fail(selected.issue,409);
   if(selected.selection!==input.forexSelection)throw fail('The accounts for this exchange changed. Reload and confirm the correct accounts.',409);
   return {...result,...selected.ids};
  }
  if(input.foreignAccountId){
   const selected=id(input.foreignAccountId);
   if(!accounts.some(account=>String(account._id)===selected&&account.currency===snapshot.fromCurrency&&forexAccountKinds.includes(account.kind)))
    throw fail(`Choose an opened ${snapshot.fromCurrency} foreign currency account in your operating branch`,409);
   result.foreignAccountId=selected;
  }else{
   const ready=await withOpenCashDrawers(conn,authorization.actor,snapshot.branchId,accounts,session);
   result.foreignAccountId=String(requireForexAccount(ready,authorization.actor.id,snapshot.fromCurrency,forexAccountKinds)._id);
  }
  const settlementKind=snapshot.settlementMethod==='Currency stock'?'forex_stock':paymentKind(snapshot.settlementMethod);
  result.settlementAccountId=chooseAccount(input.settlementAccountId,settlementKind,snapshot.toCurrency,`${snapshot.toCurrency} settlement balance`);
 }else if(action==='banking'&&snapshot.kind!=='transfer_request'){
  if(input.cashAccountId&&input.expectedCurrencyAccountId===undefined){
   result.cashAccountId=chooseAccount(input.cashAccountId,paymentKind(snapshot.paymentChannel),snapshot.currency,'the counted cash or settlement balance');
  }else{
   const ready=await withOpenCashDrawers(conn,authorization.actor,snapshot.branchId,accounts,session);
   const payment=bankingPaymentChoice(ready,snapshot,authorization.actor.id);
   if(payment.issue)throw fail(payment.issue,409);
   result.cashAccountId=id(payment.account._id);
   if((input.expectedCurrencyAccountId!==undefined&&id(input.expectedCurrencyAccountId)!==result.cashAccountId)||
      (input.cashAccountId&&id(input.cashAccountId)!==result.cashAccountId))
    throw fail('The account for this currency changed. Refresh the banking transaction before posting.',409);
  }
 }
 else if(action==='transfer_collect'){
  if(snapshot.method!=='Automatic'&&input.collectionSelection===undefined&&(input.collectionAccountId||input.clearingAccountId)){
   result.collectionAccountId=chooseAccount(input.collectionAccountId,paymentKind(snapshot.method),snapshot.currency,'the collected funds account');
   result.clearingAccountId=chooseAccount(input.clearingAccountId,'transfer_clearing',snapshot.currency,'the transfer funds payable account');
  }else{
   const ready=await withOpenCashDrawers(conn,authorization.actor,snapshot.branchId,accounts,session);
   const resolved=collectionResolution(accounts,ready,snapshot,authorization.actor.id);
   if(resolved.issue)throw fail(resolved.issue,409);
   checkCollectionSelection(input,resolved.accounts);
   return resolved.accounts;
  }
 }
 return result;
}
function assertSourceAvailable(source,type,action){
 if(!source)throw fail('The original instruction is unavailable',404);
 if(action==='transfer_payout'){if(source.status!=='collected_manual')throw fail('Only collected manual transfer funds can enter payout',409);return;}
 if(!definition(type).statuses.includes(source.status))throw fail('This instruction is already posted, cancelled, rejected or unavailable',409);
 // These funds have already been received. Their review stays open until
 // someone decides it, so an expiry worker cannot strand the cash day.
 if(type==='banking'&&source.directDeposit)return;
 if(!(source.expiresAt instanceof Date)||source.expiresAt<=new Date())throw fail('The instruction or quote expired. Create a fresh instruction before accepting funds.',409);
}
async function prepare(conn,tenant,actor,type,sourceId){
 const current=await context(conn,tenant,actor,type,permission(type));await prepareIndexes(conn);
 const source=await definition(type).model(conn).findOne({_id:id(sourceId),...scope(current.actor)}).lean();
 if(!source)throw fail('Financial instruction not found',404);
 if(type==='banking'&&source.directDeposit)throw fail('Open the deposit review from the customer account',409);
 if(current.actor.role!=='Tenant Owner'&&String(source.createdBy)!==current.actor.id)throw fail('Only the originator may request this manual posting',403);
 assertSourceAvailable(source,type,definition(type).action);
 const branch=await resolveTransactionBranch(conn,current.actor);if(String(branch._id)!==String(source.branchId))throw fail('The instruction belongs to a different operating branch',403);
 const snapshot=sourceSnapshot(type,source);assertBranchCurrencies(branch,snapshot);
 const accounts=await availableAccounts(conn,current.tenant,current.actor,source.branchId,type);
 let collection,forexPreparation,bankingPayment;
 if(type==='money_transfer'){
  const ready=await withOpenCashDrawers(conn,current.actor,snapshot.branchId,accounts);
  const resolved=collectionResolution(accounts,ready,snapshot,current.actor.id);
  collection=resolved.issue?{issue:resolved.issue}:{account:resolved.account,selection:collectionSelection(resolved.accounts)};
 }
 if(type==='forex'){
  const ready=await withOpenCashDrawers(conn,current.actor,snapshot.branchId,accounts);
  forexPreparation=savedForexSelection(ready,snapshot,current.actor.id);
 }
 if(type==='banking'&&snapshot.kind!=='transfer_request'){
  const ready=await withOpenCashDrawers(conn,current.actor,snapshot.branchId,accounts);
  bankingPayment=bankingPaymentChoice(ready,snapshot,current.actor.id);
 }
 return {source,snapshot,accounts,collection,forexPreparation,bankingPayment,type,
  actor:current.actor,action:definition(type).action,idempotencyKey:crypto.randomUUID()};
}
async function request(conn,tenant,actor,type,sourceId,input={}, {session=null}={}){
 const v=formInput(input),current=await context(conn,tenant,actor,type,permission(type),session);
 if(!session)await prepareIndexes(conn);
 const Branch=session?{
  findOne:query=>models.branchModel(conn).findOne(query).session(session),
  find:query=>models.branchModel(conn).find(query).session(session)
 }:undefined;
 const branch=await resolveTransactionBranch(conn,current.actor,input,{Branch}),action=definition(type).action;
 const source=await definition(type).model(conn).findOne({_id:id(sourceId),branchId:branch._id}).session(session).lean();
 if(!source)throw fail('Financial instruction not found in your operating branch',404);
 if(type==='banking'&&source.directDeposit&&!session)throw fail('Open the deposit review from the customer account',409);
 if(current.actor.role!=='Tenant Owner'&&String(source.createdBy)!==current.actor.id)throw fail('Only the originator may request this manual posting',403);
 const snapshot=sourceSnapshot(type,source);assertBranchCurrencies(branch,snapshot);
 const Execution=fundedModels(conn).execution;
 const prior=await Execution.findOne({idempotencyKey:v.idempotencyKey}).session(session).lean();
 let priorForexAccounts;
 if(prior&&type==='forex'&&input.forexSelection!==undefined){
  const ids={foreignAccountId:id(prior.accounts?.foreignAccountId),settlementAccountId:id(prior.accounts?.settlementAccountId)};
  if(input.forexSelection!==hash(ids))throw fail('Request reference reused with different financial details',409);
  priorForexAccounts={...movementAccounts(),...ids};
 }
 // An exact banking replay remains identifiable after an account changes or Cash Day closes.
 const bankingReplayId=prior&&type==='banking'&&snapshot.kind!=='transfer_request'&&
  (input.expectedCurrencyAccountId??input.cashAccountId??prior.accounts?.cashAccountId);
 if(bankingReplayId&&input.cashAccountId&&id(input.cashAccountId)!==id(bankingReplayId))
  throw fail('Request reference reused with different financial details',409);
 const accounts=bankingReplayId
  ?movementAccounts(id(bankingReplayId))
  :session&&prior&&type==='forex'&&input.foreignAccountId&&input.settlementAccountId
   ?{...movementAccounts(),foreignAccountId:id(input.foreignAccountId),settlementAccountId:id(input.settlementAccountId)}
   :prior&&type==='money_transfer'&&input.collectionSelection!==undefined
    ?{...movementAccounts(),collectionAccountId:id(prior.accounts.collectionAccountId),clearingAccountId:id(prior.accounts.clearingAccountId)}
   :priorForexAccounts||await selectedAccounts(conn,current,snapshot,input,action,session);
 if(type==='money_transfer')checkCollectionSelection(input,accounts);
 const canonical={sourceType:type,sourceId:id(sourceId),action,branchId:String(branch._id),createdBy:current.actor.id,accounts,...v};
 const fingerprint=hash(canonical);
 if(prior){if(prior.fingerprint!==fingerprint)throw fail('Request reference reused with different financial details',409);return {execution:prior,duplicate:true};}
 async function save(session){
  const authorization=await auth.fenceAction(conn,session,actor,current.tenant,type,permission(type),{branchId:String(branch._id)});
  const activeBranch=await models.branchModel(conn).findOneAndUpdate({_id:branch._id,status:'active'},{$inc:{revision:1}},{new:true,session}).lean();
  if(!activeBranch)throw fail('The operating branch is unavailable',409);assertBranchCurrencies(activeBranch,snapshot);
  const fresh=await definition(type).model(conn).findOne({_id:source._id,branchId:branch._id}).session(session).lean();
  assertSourceAvailable(fresh,type,action);if(hash(sourceSnapshot(type,fresh))!==hash(snapshot))throw fail('Instruction economics changed. Reload before recording.',409);
  const [execution]=await Execution.create([{...canonical,sourceReference:fresh.reference,fingerprint,sourceFingerprint:hash(snapshot),sourceSnapshot:snapshot,
   activeKey:`${type}:${fresh._id}:${action}`}],{session});
  await audit(conn,session,authorization.actor,execution,'manual.requested');return {execution,duplicate:false};
 }
 if(session)return save(session);
 try{return await transaction(conn,save);}catch(error){if(error.code===11000)throw fail('This instruction already has a pending or posted manual movement',409);throw error;}
}
async function lockCustomerAccount(conn,session,authorization,accountId,branchId,currency){
 if(!hasModuleForUser(authorization.tenant,authorization.actor,'accounts')||!hasPermission(authorization.actor,'accounts.view'))throw fail('Customer Accounts access is required for internal banking',403);
 const account=await directory.accountModel(conn).findOneAndUpdate({_id:id(accountId),branchId,currency,status:'active'},{$inc:{revision:1}},{new:true,session}).lean();
 if(!account)throw fail('The internal customer account is not active in this branch and currency',409);
 const customer=await directory.customerModel(conn).findOneAndUpdate({_id:account.customerId,branchId,status:'active'},{$inc:{revision:1}},{new:true,session}).lean();
 if(!customer)throw fail('The customer is no longer active',409);
 const ledger=await models.ledgerAccountModel(conn).findOne({_id:account.ledgerAccountId,branchId,currency,category:'liability'}).session(session).lean();
 if(!ledger)throw fail('Customer liability account mapping is unavailable',409);
 return {account,ledger};
}
async function customerBalance(conn,session,ledgerId,branchId,currency){
 const rows=await models.ledgerPostingModel(conn).aggregate([{$match:{accountId:new mongoose.Types.ObjectId(ledgerId),branchId:new mongoose.Types.ObjectId(branchId),currency}},{$group:{_id:'$side',amount:{$sum:'$amountMinor'}}}]).session(session);
 return rows.reduce((total,row)=>total+(row._id==='credit'?1n:-1n)*BigInt(String(row.amount)),0n);
}
function economicPlan(snapshot,accounts,{sourceLiabilityId=null,destinationLiabilityId=null,feeIncomeId=null}={}){
 const legs=[],ledgerLines=[],amount=BigInt(snapshot.amountMinor||'0'),fee=BigInt(snapshot.feeMinor||'0');
 const leg=(accountId,delta)=>{if(delta!==0n)legs.push({accountId,deltaMinor:String(delta)});};
 const line=(currency,accountId,side,value)=>{if(value!==0n)ledgerLines.push({currency,accountId,side,amountMinor:String(value)});};
 if(snapshot.sourceType==='forex'){
  const foreign=BigInt(snapshot.sourceMinor),settlement=BigInt(snapshot.targetMinor);
  if(fee>=settlement&&snapshot.operation==='buy')throw fail('Commission must be less than the customer settlement amount',409);
  if(snapshot.operation==='buy'){leg(accounts.foreignAccountId,foreign);leg(accounts.settlementAccountId,-(settlement-fee));}
  else{leg(accounts.foreignAccountId,-foreign);leg(accounts.settlementAccountId,settlement+fee);}
  if(fee>0n)line(snapshot.toCurrency,feeIncomeId,'credit',fee);
 }else if(snapshot.sourceType==='banking'){
  if(snapshot.kind==='deposit_request'){leg(accounts.cashAccountId,amount+fee);line(snapshot.currency,sourceLiabilityId,'credit',amount);}
  else if(snapshot.kind==='withdrawal_request'){leg(accounts.cashAccountId,-amount);line(snapshot.currency,sourceLiabilityId,'debit',amount+fee);}
  else{line(snapshot.currency,sourceLiabilityId,'debit',amount+fee);line(snapshot.currency,destinationLiabilityId,'credit',amount);}
  if(fee>0n)line(snapshot.currency,feeIncomeId,'credit',fee);
 }else{
  leg(accounts.collectionAccountId,amount+fee);leg(accounts.clearingAccountId,amount);if(fee>0n)line(snapshot.currency,feeIncomeId,'credit',fee);
 }
 return {legs,ledgerLines};
}
async function feeAccount(conn,session,authorization,snapshot,execution){
 if(BigInt(snapshot.feeMinor||'0')===0n)return null;
 const result=await treasury().ensureCounterAccount(conn,session,{tenantId:String(authorization.tenant._id),branchId:String(execution.branchId),currency:snapshot.sourceType==='forex'?snapshot.toCurrency:snapshot.currency,purpose:'fee_income',actorId:authorization.actor.id});
 return String(result.ledgerAccountId||result._id);
}
async function review(conn,tenant,actor,executionId,input={},options={}){
 // Internal-only path for a cashier-confirmed Forex trade. External HTTP
 // callers cannot select this mode; ordinary banking and transfer reviews
 // retain independent approval.
 const session=options.session||null;
 const cashTrade=options.mode==='forex_cash_trade'&&session?.inTransaction();
 const directForex=options.mode==='forex_cashier_confirmed'||cashTrade;
 const directPayout=options.mode==='pin_verified_payout';
 const directCashier=options.mode==='cashier_confirmed_collection_or_banking';
 const directFinal=directForex||directPayout||directCashier;
 const ownerResolution=options.mode==='tenant_owner_reconciliation';
 const customerDeposit=directCashier&&options.customerDeposit===true&&session?.inTransaction();
 if(!tenant?.slug||conn.name!==tenantDbNameFromSlug(tenant.slug))throw fail('Manual financial workspace is invalid',403);
 if(!['approve','reject'].includes(input.decision))throw fail('Choose approve or reject');const note=text(input.note,'review evidence',12,400);
 if(!session)await prepareIndexes(conn);
 const Execution=fundedModels(conn).execution,initial=await Execution.findById(id(executionId)).session(session).lean();if(!initial)throw fail('Manual movement not found',404);
 const reviewPermission=permission(initial.sourceType,!directFinal,initial.action);
 const current=await context(conn,tenant,actor,initial.sourceType,reviewPermission,session);
 if(ownerResolution){
  if(current.actor.role!=='Tenant Owner'||initial.sourceType!=='banking'||initial.action!=='banking')throw fail('A tenant owner must resolve this banking movement',403);
  if(input.decision==='approve'&&input.confirmActualMoney!=='yes')throw fail('Confirm that the actual money and supporting evidence have been checked');
 }else if(directForex){
  if(initial.sourceType!=='forex'||initial.action!=='forex'||!['Tenant Owner','Branch Manager','Forex Operator','Banking Operator','Money Transfer Operator'].includes(current.actor.role)||
    String(initial.createdBy)!==String(current.actor.id)||
    (cashTrade?initial.sourceSnapshot.cashTrade!==true:input.confirmFundsExchanged!=='yes'||input.confirmEvidenceChecked!=='yes'))
   throw fail('The originating Forex cashier must confirm actual receipt, payout and evidence before final posting',403);
 }else if(directPayout){
  if(initial.sourceType!=='money_transfer'||initial.action!=='transfer_payout'||
    !['Tenant Owner','Branch Manager','Money Transfer Operator'].includes(current.actor.role)||
    String(initial.createdBy)!==String(current.actor.id)||
    !confirmedPayout(initial.payoutAccountKind,input)||
    !initial.verificationInfo?.receiverNameCheck||!initial.verificationInfo?.identityDocument)
   throw fail('A PIN-verified cashier must confirm the actual payout and recipient identity before final posting',403);
 }else if(directCashier){
  const isBanking=initial.sourceType==='banking'&&initial.action==='banking';
  const isCollection=initial.sourceType==='money_transfer'&&initial.action==='transfer_collect';
  if((!isBanking&&!isCollection)||
    !['Tenant Owner','Branch Manager',isBanking?'Banking Operator':'Money Transfer Operator'].includes(current.actor.role)||
    String(initial.createdBy)!==String(current.actor.id)||input.confirmFinalMovement!=='yes'||input.decision!=='approve')
   throw fail('The original cashier must attest that the documented funds or account movement occurred',403);
 }else{
  if(!['Tenant Owner','Branch Manager','Reconciliation Officer'].includes(current.actor.role))throw fail('Independent financial reviewer required',403);
  if(String(initial.createdBy)===current.actor.id)throw fail('The originator cannot review their own manual movement',403);
 }
 async function save(session){
  const authorization=await auth.fenceAction(conn,session,actor,current.tenant,initial.sourceType,reviewPermission);
  if((ownerResolution||customerDeposit)&&(!hasModuleForUser(authorization.tenant,authorization.actor,'accounts')||
    !hasPermission(authorization.actor,'accounts.view')))throw fail('Customer Accounts access is required for internal banking',403);
  const requiresMfa=require('../../config/mfaPolicy').enabled()&&(!directForex||require('../../config/roles').requiresTenantMfa(authorization.actor.role));
  if(!await models.tenantUserModel(conn).exists({_id:actor.id,status:'active',...(requiresMfa?{mfaEnabledAt:{$ne:null}}:{})}).session(session))throw fail('Authenticator enrollment is required for manual financial review',403);
  const execution=await Execution.findOneAndUpdate({_id:initial._id,status:'pending_review',
   ...(ownerResolution?{}:directFinal?{createdBy:actor.id}:{createdBy:{$ne:actor.id}}),...scope(authorization.actor)},{$inc:{revision:1}},{new:true,session}).lean();
  if(!execution){
   if(ownerResolution){
    const decided=await Execution.findOne({_id:initial._id,status:input.decision==='approve'?'posted_manual':'rejected',reviewedBy:actor.id,reviewNote:note}).session(session).lean();
    if(decided)return {execution:decided,duplicate:true};
   }
   throw fail('Manual movement already reviewed or outside your branch',409);
  }
  const sourceModel=definition(execution.sourceType).model(conn),source=await sourceModel.findById(execution.sourceId).session(session).lean();
  if(!source||!sourceMatches(execution,source))throw fail('Original instruction is missing or its economics changed',409);
  const directDeposit=execution.sourceType==='banking'&&source.directDeposit;
  if(directDeposit&&directFinal&&!customerDeposit)throw fail('Use the customer account to post this deposit',403);
  const decision={reviewedBy:actor.id,reviewedAt:new Date(),reviewNote:note};
  if(input.decision==='reject'){
   if(directDeposit||(ownerResolution&&definition('banking').statuses.includes(source.status))){
    const returned=await sourceModel.updateOne({_id:source._id,status:directDeposit?'requested':source.status},{$set:{status:'rejected',...decision},$inc:{revision:1}},{session,runValidators:true});
    if(!returned.modifiedCount)throw fail('The banking instruction has already changed',409);
   }
   const rejected=await Execution.findOneAndUpdate({_id:execution._id,status:'pending_review'},{$set:{status:'rejected',...decision},$unset:{activeKey:''}},{new:true,session}).lean();
   await audit(conn,session,authorization.actor,rejected,'manual.rejected',ownerResolution?{evidenceMode:'tenant_owner_reconciliation'}:{});return {execution:rejected,duplicate:false};
  }
  assertSourceAvailable(source,execution.sourceType,execution.action);
  // This branch write serializes customer balance checks with all existing
  // ledger posting paths before reading the spendable liability balance.
  const branch=await models.branchModel(conn).findOneAndUpdate({_id:execution.branchId,status:'active'},{$inc:{revision:1}},{new:true,session}).lean();
  if(!branch)throw fail('The operating branch is unavailable',409);
  const snapshot=execution.sourceSnapshot;let plan,collectionForFx=null;
  if(execution.sourceType==='forex'&&snapshot.originRecordId)
   throw fail('Legacy linked Forex instructions cannot settle Banking/Transfer payables twice. Use the module-native currency conversion workflow.',409);
  if(execution.action==='transfer_payout'){
   const collection=await Execution.findOne({_id:execution.collectionExecutionId,action:'transfer_collect',status:'posted_manual',sourceId:execution.sourceId}).session(session).lean();
   if(!collection||String(source.manualCollectionExecutionId)!==String(collection._id))throw fail('Collected transfer funds are unavailable or already paid out',409);
   collectionForFx=collection;
   const receivingAccount=await treasury().models(conn).account.findById(execution.accounts.payoutAccountId).session(session).lean();
   if(!receivingAccount||receivingAccount.kind!==(execution.payoutAccountKind||'cash'))
    throw fail('The payout account no longer matches the recorded method',409);
   if(execution.payoutFx){
    if(!hasModuleForUser(authorization.tenant,authorization.actor,'forex')||
      !hasPermission(authorization.actor,'forex.view'))
     throw fail('Payout reviewer needs authorized Forex module access',403);
    const payoutActor=await models.tenantUserModel(conn).findOne({_id:execution.createdBy,status:'active'}).session(session).lean();
    if(!payoutActor||!hasModuleForUser(authorization.tenant,payoutActor,'forex'))
     throw fail('The payout cashier no longer has Forex entitlement',403);
    branchCurrency.resolve(branch,execution.payoutFx.targetCurrency);
   }else if(receivingAccount.currency!==snapshot.currency)
    throw fail('Payout currency differs from the collected transfer but has no locked Forex rate',409);
   plan={legs:[{accountId:execution.accounts.clearingAccountId,deltaMinor:'-'+snapshot.amountMinor},
    {accountId:execution.accounts.payoutAccountId,deltaMinor:'-'+(execution.payoutFx?String(execution.payoutFx.payoutMinor):snapshot.amountMinor)}],ledgerLines:[]};
  }else if(execution.sourceType==='banking'){
   const original=await lockCustomerAccount(conn,session,authorization,snapshot.customerAccountId,execution.branchId,snapshot.currency);
   const destination=snapshot.destinationAccountId?await lockCustomerAccount(conn,session,authorization,snapshot.destinationAccountId,execution.branchId,snapshot.currency):null;
   if(snapshot.kind!=='deposit_request'&&await customerBalance(conn,session,original.ledger._id,execution.branchId,snapshot.currency)<BigInt(snapshot.amountMinor)+BigInt(snapshot.feeMinor||'0'))throw fail('Insufficient posted customer account balance including charges',409);
   plan=economicPlan(snapshot,execution.accounts,{sourceLiabilityId:String(original.ledger._id),destinationLiabilityId:destination?String(destination.ledger._id):null,feeIncomeId:await feeAccount(conn,session,authorization,snapshot,execution)});
  }else plan=economicPlan(snapshot,execution.accounts,{feeIncomeId:await feeAccount(conn,session,authorization,snapshot,execution)});
  if(execution.sourceType==='forex'&&snapshot.acquisitionCost)
   plan.ledgerLines.push(...await require('./forexAcquisitionCost.service').ledgerLines(conn,session,authorization,snapshot));
  const posting=execution.action==='transfer_payout'&&execution.payoutFx?
   await treasury().postCrossCurrencyTransferPayout(conn,session,authorization,execution,source,collectionForFx,{cashierFinal:directPayout}):
   execution.action==='transfer_payout'&&String(source.destinationBranchId||source.branchId)!==String(source.branchId)?
   await treasury().postBranchTransferPayout(conn,session,authorization,execution._id,{cashierFinal:directPayout}):
   await treasury().applyMovements(conn,session,authorization,{
    sourceType:execution.sourceType,sourceRef:`FUNDED:${execution._id}`,
    branchId:String(execution.branchId),operatingActorId:String(execution.createdBy),
    ...plan,evidenceRef:execution.evidenceReference,description:execution.note
   });
  const changes={status:'posted_manual',reviewedBy:directFinal?null:actor.id,reviewedAt:new Date(),
   reviewNote:cashTrade?note:directForex?'Cashier attested actual custody and checked evidence; independent review not claimed':
    directPayout?'PIN-verified cashier confirmed actual beneficiary identity and payout':
    directCashier?'Cashier attested completed funds or internal account movement; independent review not claimed':note,
   journalIds:posting.journalIds||[]};
  if(execution.action==='transfer_collect'){
   let generated;
   for(let attempt=0;attempt<8;attempt++){
    generated=pin.generate();changes.pinHash=pin.hash(generated,{tenantId:String(authorization.tenant._id),branchId:String(source.destinationBranchId||execution.branchId),phone:source.sender.phone,version:source.destinationBranchId?'sender_destination_v3':'sender_v2'});
    if(!await Execution.exists({pinHash:changes.pinHash}).session(session))break;
    if(attempt===7)throw fail('Unable to allocate a payout PIN. Retry the independent review.',409);
   }
   changes.pinLookupVersion=source.destinationBranchId?'sender_destination_v3':'sender_v2';
   changes.pinEncrypted=pin.encrypt(generated,`${conn.name}:${execution._id}:${execution.sourceId}`);
   await transferSms().enqueue(conn,{tenantId:authorization.tenant._id,branchId:execution.branchId,executionId:execution._id,sourceId:execution.sourceId,to:source.beneficiary.phone,body:transferMessage(source,{name:source.destinationBranchName||branch.name},generated)},session);
  }
  const posted=await Execution.findOneAndUpdate({_id:execution._id,status:'pending_review'},{$set:changes},{new:true,session}).lean();
  const sourceChanges=execution.action==='transfer_collect'?{status:'collected_manual',manualCollectionExecutionId:execution._id,manualPostedAt:new Date()}:
   execution.action==='transfer_payout'?{status:'paid_out_manual',manualPayoutExecutionId:execution._id,manualPostedAt:new Date()}:{status:'posted_manual',manualExecutionId:execution._id,manualPostedAt:new Date()};
  if(directDeposit||ownerResolution)Object.assign(sourceChanges,decision);
  const changed=await sourceModel.findOneAndUpdate({_id:source._id,status:source.status},{$set:sourceChanges,$inc:{revision:1}},{new:true,session,runValidators:true}).lean();
  if(!changed)throw fail('The instruction changed during manual posting',409);
  if(execution.action==='transfer_payout'){
   await transferSms().closeAfterPayout(conn,execution.collectionExecutionId,session);
   await Execution.updateOne({_id:execution.collectionExecutionId,action:'transfer_collect'},{$unset:{pinEncrypted:''},$inc:{revision:1}},{session});
  }
  await audit(conn,session,authorization.actor,posted,'manual.posted',{journalIds:(posting.journalIds||[]).map(String),
   evidenceMode:ownerResolution?'tenant_owner_reconciliation':cashTrade?'cash_drawer_exchange':directForex?'cashier_attested_forex':directPayout?'cashier_confirmed_pin_payout':directCashier?'cashier_final_posting':'independently_reviewed_manual'});
  return {execution:posted,source:changed,duplicate:false};
 }
 return session?save(session):transaction(conn,save);
}
async function resolveByOwner(conn,tenant,actor,executionId,input,{session=null}={}){
 if(actor?.role!=='Tenant Owner')throw fail('A tenant owner must resolve this banking movement',403);
 return review(conn,tenant,actor,executionId,input,{mode:'tenant_owner_reconciliation',session});
}
async function list(conn,tenant,actor,input={}){
 await prepareIndexes(conn);let live=null;const allowed=[];
 for(const type of Object.keys(definitions)){try{const check=await context(conn,tenant,actor,type);live=check;allowed.push(type);}catch(error){if(error.status!==403)throw error;}}
 if(!live||!allowed.length)throw fail('No financial module is assigned to this account',403);
 const filter={sourceType:{$in:allowed},...readScope(live.actor)};
 if(input.status){if(!['pending_review','posted_manual','rejected'].includes(input.status))throw fail('Invalid manual movement status');filter.status=input.status;}
 const rows=await fundedModels(conn).execution.find(filter).sort({createdAt:-1,_id:-1}).limit(100).lean();
 return {items:rows,canReview:allowed.some(type=>hasPermission(live.actor,permission(type,true))),actor:live.actor};
}
async function detail(conn,tenant,actor,executionId){
 if(!tenant?.slug||conn.name!==tenantDbNameFromSlug(tenant.slug))throw fail('Manual financial workspace is invalid',403);
 await prepareIndexes(conn);const execution=await fundedModels(conn).execution.findById(id(executionId)).lean();if(!execution)throw fail('Manual movement not found',404);
 const current=await context(conn,tenant,actor,execution.sourceType),view=scope(current.actor);if(view.branchId&&String(view.branchId)!==String(execution.branchId))throw fail('Manual movement not found in the selected branch',404);
 if(['Banking Operator','Forex Operator','Money Transfer Operator'].includes(current.actor.role)&&String(execution.createdBy)!==current.actor.id)throw fail('Manual movement not found in your scope',404);
 const source=await definition(execution.sourceType).model(conn).findById(execution.sourceId).lean();
 let receivingAccountName=null;
 if(execution.sourceType==='banking'&&source?.directDeposit&&execution.accounts.cashAccountId&&hasPermission(current.actor,'treasury.view')){
  try{
   const authorization=await treasury().access(conn,current.tenant,current.actor,{sourceType:'banking'});
   const account=await treasury().loadAccount(conn,authorization,execution.accounts.cashAccountId,{paymentSource:'banking'});
   if(String(account.branchId)===String(execution.branchId)&&account.currency===execution.sourceSnapshot.currency)receivingAccountName=account.name;
  }catch(error){if(![403,404].includes(error.status))throw error;}
 }
 const sms=execution.action==='transfer_collect'?await transferSms().summary(conn,execution._id):null;
 const smsRetryAt=sms?.lastRequeuedAt?new Date(new Date(sms.lastRequeuedAt).getTime()+60000):null;
 const smsRetryConfigured=require('../transferSms/config').validateConfig().enabled;
 const smsRetryLimited=(sms?.redrives||0)>=3;
 const smsRetryCooling=!!smsRetryAt&&smsRetryAt>new Date();
 const ownerBanking=execution.sourceType==='banking'&&execution.status==='pending_review'&&source&&current.actor.role==='Tenant Owner'&&
  hasModuleForUser(current.tenant,current.actor,'accounts')&&hasPermission(current.actor,'accounts.view');
 const ownerPendingMovements=ownerBanking?[{...execution,customerName:source.source.customerName,last4:source.source.last4,destination:source.destination,
  canPost:definition('banking').statuses.includes(source.status)&&(source.directDeposit||source.expiresAt>new Date())}]:[];
 return {execution,source,receivingAccountName,ownerPendingMovements,sms,smsRetryAt,smsRetryLimited,smsRetryCooling,canRetrySms:execution.action==='transfer_collect'&&execution.status==='posted_manual'&&source?.status==='collected_manual'&&current.actor.role==='Tenant Owner'&&['dead','not_configured'].includes(sms?.state)&&smsRetryConfigured&&!smsRetryLimited&&!smsRetryCooling,
  canFinalizeCashier:!ownerBanking&&!source?.directDeposit&&['money_transfer','banking'].includes(execution.sourceType)&&['transfer_collect','banking'].includes(execution.action)&&
   execution.status==='pending_review'&&String(execution.createdBy)===current.actor.id&&
   ['Tenant Owner','Branch Manager',execution.sourceType==='banking'?'Banking Operator':'Money Transfer Operator'].includes(current.actor.role)&&
   hasPermission(current.actor,permission(execution.sourceType)),
  canFinalizeForex:execution.sourceType==='forex'&&execution.status==='pending_review'&&
  String(execution.createdBy)===current.actor.id&&['Tenant Owner','Branch Manager','Forex Operator','Banking Operator','Money Transfer Operator'].includes(current.actor.role)&&
  hasPermission(current.actor,'forex.quotes.create'),
  canFinalizePayout:execution.action==='transfer_payout'&&execution.sourceType==='money_transfer'&&
   execution.status==='pending_review'&&String(execution.createdBy)===current.actor.id&&
   ['Tenant Owner','Branch Manager','Money Transfer Operator'].includes(current.actor.role)&&
   hasPermission(current.actor,'money_transfer.payout')&&
   Boolean(execution.verificationInfo?.identityDocument)&&Boolean(execution.verificationInfo?.receiverNameCheck),
  canReview:!ownerBanking&&execution.status==='pending_review'&&String(execution.createdBy)!==current.actor.id&&hasPermission(current.actor,permission(execution.sourceType,true,execution.action)),canRevealPin:execution.action==='transfer_collect'&&execution.status==='posted_manual'&&source?.status==='collected_manual'&&!execution.pinShownAt&&(current.actor.role==='Tenant Owner'||String(execution.createdBy)===current.actor.id)};
}
async function revealPin(conn,tenant,actor,executionId){
 await prepareIndexes(conn);const current=await context(conn,tenant,actor,'money_transfer','money_transfer.create');
 return transaction(conn,async session=>{
  const authorization=await auth.fenceAction(conn,session,actor,current.tenant,'money_transfer','money_transfer.create');
  const execution=await fundedModels(conn).execution.findOneAndUpdate({_id:id(executionId),action:'transfer_collect',status:'posted_manual',pinShownAt:null,
   ...(authorization.actor.role==='Tenant Owner'?{}:{createdBy:actor.id}),...scope(authorization.actor)},{$set:{pinShownAt:new Date()},$inc:{revision:1}},{session,new:true}).select('+pinEncrypted').lean();
  if(!execution||!execution.pinEncrypted)throw fail('This PIN has already been displayed or is unavailable',409);
  const source=await models.transferOrderModel(conn).findOne({_id:execution.sourceId,status:'collected_manual',manualCollectionExecutionId:execution._id}).session(session).lean();
  if(!source)throw fail('This transfer was paid out or is no longer available',409);
  const value=pin.decrypt(execution.pinEncrypted,`${conn.name}:${execution._id}:${execution.sourceId}`);
  await audit(conn,session,authorization.actor,execution,'transfer.pin_revealed');
  await fundedModels(conn).execution.updateOne({_id:execution._id},{$unset:{pinEncrypted:''}},{session});
  return {pin:value,execution,source};
 });
}
async function retrySms(conn,tenant,actor,executionId,input={}){
 const note=text(input.note,'SMS retry reason',20,400);
 const current=await context(conn,tenant,actor,'money_transfer','money_transfer.create');
 if(current.actor.role!=='Tenant Owner')throw fail('Only the tenant owner may retry receiver SMS',403);
 await prepareIndexes(conn);
 return transaction(conn,async session=>{
  const authorization=await auth.fenceAction(conn,session,actor,current.tenant,'money_transfer','money_transfer.create');
  if(!await models.tenantUserModel(conn).exists({_id:actor.id,status:'active',...(require('../../config/mfaPolicy').enabled()?{mfaEnabledAt:{$ne:null}}:{})}).session(session))throw fail('Authenticator enrollment is required for SMS retry',403);
  const execution=await fundedModels(conn).execution.findOneAndUpdate({_id:id(executionId),action:'transfer_collect',status:'posted_manual',...scope(authorization.actor)},{$inc:{revision:1}},{session,new:true}).select('+pinEncrypted').lean();
  const source=execution?await models.transferOrderModel(conn).findOne({_id:execution.sourceId,status:'collected_manual',manualCollectionExecutionId:execution._id}).session(session).lean():null;
  if(!source)throw fail('Only an unclaimed collected transfer may retry receiver SMS',409);
  const row=await transferSms().record(conn,execution._id,session);
  if(!row||!['dead','not_configured'].includes(row.state))throw fail('This SMS cannot be retried. Inspect uncertain delivery with the provider before sending again.',409);
  let message=null;
  if(!row.payloadEncrypted){
   if(!execution.pinEncrypted)throw fail('The one-time PIN was already handed over and no encrypted SMS is available. Use that private handoff.',409);
   const branch=await models.branchModel(conn).findOne({_id:execution.branchId,status:'active'}).session(session).lean();
   if(!branch)throw fail('The operating branch is unavailable',409);
   message={to:source.beneficiary.phone,body:transferMessage(source,branch,pin.decrypt(execution.pinEncrypted,`${conn.name}:${execution._id}:${execution.sourceId}`))};
  }
  const updated=await transferSms().requeue(conn,row._id,message,session);
  await audit(conn,session,authorization.actor,execution,'transfer.sms_requeued',{reason:note});
  return updated;
 });
}
async function reservePinCheck(current,branch,rawPhone){
 const throttle=require('../../platform/services/actionThrottle.service'),now=Date.now(),windowMs=15*60000;
 const phone=typeof rawPhone==='string'?rawPhone.trim().slice(0,24):'invalid';
 const scopes=[['manual-payout-fail-user',`${current.tenant._id}:${current.actor.id}`,30],['manual-payout-fail-phone',`${current.tenant._id}:${branch._id}:${phone}`,10],['manual-payout-fail-branch',`${current.tenant._id}:${branch._id}`,200]];
 const keys=[];
 for(const [category,scope,limit] of scopes){await throttle.consume({category,scope,limit,windowMs,now});keys.push(throttle.throttleKey(category,scope,windowMs,now));}
 return keys;
}
async function refundPinCheck(keys){
 // The budget reserves an attempt before lookup and refunds only a committed
 // successful verification. Wrong guesses remain counted across replicas.
 const Throttle=require('../../platform/models/LoginThrottle');
 await Promise.allSettled(keys.map(_id=>Throttle.updateOne({_id,count:{$gt:0}},{$inc:{count:-1}})));
}
function normalizedName(value){return value.normalize('NFKC').trim().replace(/\s+/g,' ').toLocaleLowerCase('en');}
async function checkPayout(conn,tenant,actor,input={}){
 const current=await context(conn,tenant,actor,'money_transfer','money_transfer.payout');await prepareIndexes(conn);
 const branch=await resolveTransactionBranch(conn,current.actor,input);
 const lookup=payoutLookup(input),phone=lookup.phone;
 const failureBudget=await reservePinCheck(current,branch,phone);
 const value=text(input.pin,'six-digit payout PIN',6,6),binding={tenantId:String(current.tenant._id),branchId:String(branch._id),phone};
 const matches=lookup.version==='sender_v2'?[{pinLookupVersion:'sender_destination_v3',pinHash:pin.hash(value,{...binding,version:'sender_destination_v3'})},{branchId:branch._id,pinLookupVersion:'sender_v2',pinHash:pin.hash(value,{...binding,version:'sender_v2'})}]:[{branchId:branch._id,pinHash:pin.hash(value,{...binding,version:'receiver_v1'}),$or:[{pinLookupVersion:'receiver_v1'},{pinLookupVersion:{$exists:false}}]}];
 const collection=await fundedModels(conn).execution.findOne({action:'transfer_collect',status:'posted_manual',$or:matches}).lean();
 const source=collection?await models.transferOrderModel(conn).findOne({_id:collection.sourceId,status:'collected_manual',manualCollectionExecutionId:collection._id}).lean():null;
 if(source&&String(source.destinationBranchId||source.branchId)!==String(branch._id))throw fail('PIN and receiver details could not be matched',404);
 const nameCheck=text(input.receiverNameCheck||'','receiver name check',0,120),identityDocument=text(input.identityDocument||'','ID / Passport presented',0,80);
 if(!collection||!source||(nameCheck&&normalizedName(nameCheck)!==normalizedName(source.beneficiary.name)))throw fail('PIN and receiver details could not be matched',404);
 const token=crypto.randomBytes(32).toString('hex');
 const verification=await transaction(conn,async session=>{
  const authorization=await auth.fenceAction(conn,session,actor,current.tenant,'money_transfer','money_transfer.payout',{branchId:String(branch._id)});
  const fresh=await models.transferOrderModel(conn).findOne({_id:source._id,status:'collected_manual',manualCollectionExecutionId:collection._id}).session(session).lean();if(!fresh)throw fail('PIN and receiver details could not be matched',404);
  const [verified]=await fundedModels(conn).verification.create([{collectionExecutionId:collection._id,branchId:branch._id,createdBy:actor.id,tokenHash:pin.tokenHash(token),expiresAt:new Date(Date.now()+5*60000),lookupVersion:collection.pinLookupVersion||'receiver_v1',lookupPhone:phone,receiverName:source.beneficiary.name,receiverPhone:source.beneficiary.phone,receiverNameCheck:nameCheck,identityDocument}],{session});
  await audit(conn,session,authorization.actor,collection,'transfer.pin_checked');return verified;
 });
 await refundPinCheck(failureBudget);
 return {id:String(verification._id),token};
}
async function payoutContext(conn,tenant,actor,state){
 const current=await context(conn,tenant,actor,'money_transfer','money_transfer.payout');await prepareIndexes(conn);
 if(!state?.token||!state?.id)return {verification:null,idempotencyKey:crypto.randomUUID()};
 const verification=await fundedModels(conn).verification.findOne({_id:id(state.id),tokenHash:pin.tokenHash(state.token),createdBy:actor.id,consumedAt:null,expiresAt:{$gt:new Date()}}).lean();
 const branch=verification&&await resolveTransactionBranch(conn,current.actor);
 if(!verification||String(verification.branchId)!==String(branch._id))return {verification:null,idempotencyKey:crypto.randomUUID()};
 const collection=await fundedModels(conn).execution.findOne({_id:verification.collectionExecutionId,status:'posted_manual'}).lean();
 const source=collection?await models.transferOrderModel(conn).findOne({_id:collection.sourceId,status:'collected_manual'}).lean():null;
 if(!source)return {verification:null,idempotencyKey:crypto.randomUUID()};
 const candidates=(await availableAccounts(conn,current.tenant,current.actor,verification.branchId,'money_transfer'))
  .filter(account=>['cash','wallet'].includes(account.kind)&&branchCurrency.supports(branch,account.currency));
 const available=await withOpenCashDrawers(conn,current.actor,branch._id,candidates);
 const canFx=hasModuleForUser(current.tenant,current.actor,'forex')&&hasPermission(current.actor,'forex.quotes.create');
 const foreignCurrencies=[...new Set(available.map(account=>account.currency))].filter(currency=>currency!==source.currency);
 const fxRates=[],rateIssues=[];
 if(canFx){
  const rates=await Promise.all(foreignCurrencies.map(async toCurrency=>{
   const direction=payoutRateDirection(verification.branchId,source.currency,toCurrency);
   return {...await exchangeRates.findConversion(conn,direction),direction};
  }));
  for(const {status,rate,direction} of rates){
   if(status==='active')fxRates.push(rate);
   else rateIssues.push(exchangeRates.problem(status,{...direction,side:rate?.side}).message);
  }
 }else if(foreignCurrencies.length){
  rateIssues.push('Use a '+currencyLabel(source.currency)+' payout account or ask the owner for Forex access before paying in a different currency.');
 }
 const format=require('./mobileMoney.service').formatMoneyMinor;
 const amount=BigInt(String(source.amountMinor));
 const amountIssues=new Set();
 const payoutAccounts=[source.currency,...foreignCurrencies].flatMap(currency=>{
  const rate=fxRates.find(candidate=>candidate.toCurrency===currency);
  if(currency!==source.currency&&!rate)return [];
  let payoutMinor;
  try{payoutMinor=rate?require('./forex.service').convertedWithRate(amount,rate):amount;}
  catch(error){
   if(error.status!==400)throw error;
   amountIssues.add('The converted payout in '+currencyLabel(currency)+' is outside the supported amount range.');
   return [];
  }
  const resolved=payoutAccount(available,currency,current.actor.id,payoutMinor);
  if(!resolved.account){if(resolved.issue)amountIssues.add(resolved.issue);return [];}
  const account=resolved.account;
  return [{...account,payoutAmount:format(payoutMinor,currency).replace(/^KES /,'KSH '),
   payoutSelection:payoutSelection(currency,account._id),
   ...(rate?{rateChoice:payoutRateChoice(rate),rateExpiresAt:new Date(rate.expiresAt).getTime(),
    ratePair:currencyLabel(source.currency)+' → '+currencyLabel(currency),rateSide:rate.side}:{})}];
 });
 if(!payoutAccounts.length&&candidates.length>available.length)amountIssues.add('Open Cash Day to use your cash drawer.');
 return {verification,collection,source,payoutAccounts,fxRates,rateIssues:[...rateIssues,...amountIssues],payoutRateWindowMs,
  verificationToken:state.token,idempotencyKey:crypto.randomUUID()};
}
function payoutRateDirection(branchId,fromCurrency,toCurrency){
 return {branchId,fromCurrency,toCurrency,minRemainingMs:payoutRateWindowMs};
}
function payoutRateChoice(rate){return `${rate._id}:${rate.revision}:${rate.rateDecimal}`;}
function payoutAccount(accounts,currency,actorId,amount){
 const candidates=accounts.filter(account=>account.currency===currency&&['cash','wallet'].includes(account.kind));
 const funded=candidates.filter(account=>BigInt(String(account.bookBalanceMinor))>=amount);
 const result=selectCurrencyAccount(funded,{currency,actorId,kinds:['cash','wallet']});
 if(result.status==='ready')return {account:result.account};
 if(result.status==='ambiguous')return {issue:`Set one default payout account for ${currencyLabel(currency)} in Money Accounts.`};
 return {issue:candidates.length?`Insufficient ${currencyLabel(currency)} funds for this payout.`:null};
}
function payoutSelection(currency,accountId){return hash({currency,accountId:String(accountId)});}
function confirmedPayout(kind,input){
 return input.confirmRecipientVerified==='yes'&&
  (input.confirmPayoutCompleted==='yes'||kind!=='wallet'&&input.confirmCashPaid==='yes');
}
async function requestPayout(conn,tenant,actor,input={}, {cashierConfirmed=false}={}){
 const v=formInput(input),current=await context(conn,tenant,actor,'money_transfer','money_transfer.payout');await prepareIndexes(conn);
 const automatic=input.payoutCurrency!==undefined;
 if(automatic&&(typeof input.payoutCurrency!=='string'||!currencyCodes.includes(input.payoutCurrency)))throw fail('Choose a payout currency');
 const Execution=fundedModels(conn).execution,tokenHash=pin.tokenHash(input.verificationToken);
 const prior=await Execution.findOne({idempotencyKey:v.idempotencyKey,createdBy:actor.id,action:'transfer_payout',...scope(current.actor)}).select('+verificationDigest').lean();
 if(prior){if(cashierConfirmed&&!confirmedPayout(prior.payoutAccountKind,input))throw fail('Confirm the verified payout before recording it',403);
  const currency=prior.payoutFx?.targetCurrency||prior.sourceSnapshot.currency;
  if(prior.evidenceReference!==v.evidenceReference||prior.note!==v.note||prior.verificationDigest!==tokenHash||
  (automatic&&(currency!==input.payoutCurrency||input.payoutSelection!==payoutSelection(currency,prior.accounts.payoutAccountId)))||
  (input.payoutAccountId&&String(prior.accounts.payoutAccountId)!==id(input.payoutAccountId))||
  (prior.payoutFx?`${prior.payoutFx.rateId}:${prior.payoutFx.rateVersion}:${prior.payoutFx.rateDecimal}`:'')!==String(input.rateChoice||''))
  throw fail('Payout request reference was reused with changed details',409);return {execution:prior,duplicate:true,sameBranch:String(prior.sourceSnapshot?.branchId)===String(prior.branchId)};}
 try{return await transaction(conn,async session=>{
  const authorization=await auth.fenceAction(conn,session,actor,current.tenant,'money_transfer','money_transfer.payout');
  const verification=await fundedModels(conn).verification.findOneAndUpdate({tokenHash,createdBy:actor.id,consumedAt:null,expiresAt:{$gt:new Date()}},{$set:{consumedAt:new Date()}},{session,new:true}).lean();
  if(!verification)throw fail('Payout verification expired or was already used. Check the PIN again.',409);
  const branch=await resolveTransactionBranch(conn,authorization.actor,input);if(String(branch._id)!==String(verification.branchId))throw fail('Payout belongs to a different operating branch',403);
  const collection=await Execution.findOne({_id:verification.collectionExecutionId,action:'transfer_collect',status:'posted_manual'}).session(session).lean();
  const source=collection?await models.transferOrderModel(conn).findOne({_id:collection.sourceId,status:'collected_manual',manualCollectionExecutionId:collection._id}).session(session).lean():null;
  if(!source||String(source.destinationBranchId||source.branchId)!==String(branch._id))throw fail('This transfer was paid, changed or belongs to another receiving branch',409);
  assertBranchCurrencies(branch,sourceSnapshot('money_transfer',source));
  if(!verification.receiverNameCheck||!verification.identityDocument)
   throw fail('Verify the recipient full name and identity reference before initiating payout',403);
  const snapshot=sourceSnapshot('money_transfer',source),accountsInBranch=await availableAccounts(conn,authorization.tenant,authorization.actor,branch._id,'money_transfer',{session});
  const candidates=accountsInBranch.filter(account=>['cash','wallet'].includes(account.kind));
  const explicit=automatic?null:candidates.find(account=>String(account._id)===id(input.payoutAccountId));
  if(!automatic&&!explicit)throw fail('Select the actual reconciled cash drawer or wallet used for the payout',409);
  const currency=branchCurrency.resolve(branch,automatic?input.payoutCurrency:explicit.currency);
  const available=await withOpenCashDrawers(conn,authorization.actor,branch._id,candidates.filter(account=>account.currency===currency),session);
  let payoutFx=null;
  if(currency!==snapshot.currency){
   if(!hasModuleForUser(authorization.tenant,authorization.actor,'forex')||
     !hasPermission(authorization.actor,'forex.quotes.create'))
    throw fail('Cross-currency remittance payout requires Forex entitlement',403);
   const direction=payoutRateDirection(branch._id,snapshot.currency,currency);
   const {status,rate}=await exchangeRates.findConversion(conn,{...direction,session});
   const quotedDirection={...direction,side:rate?.side};
   if(status!=='active')throw exchangeRates.problem(status,quotedDirection);
   if(input.rateChoice!==payoutRateChoice(rate))throw exchangeRates.problem('changed',quotedDirection);
   const payoutMinor=require('./forex.service').convertedWithRate(BigInt(snapshot.amountMinor),rate);
   payoutFx={targetCurrency:currency,payoutMinor:String(payoutMinor),rateId:rate._id,
    rateDecimal:rate.rateDecimal,rateSide:rate.side,rateVersion:rate.revision,rateExpiresAt:rate.expiresAt,
    ...(rate.reciprocal?{rateSourceDecimal:rate.sourceRateDecimal}:{})};
  }else if(input.rateChoice)throw fail('A same-currency payout does not require a Forex conversion',400);
  const amount=BigInt(payoutFx?.payoutMinor||snapshot.amountMinor);
  const resolved=automatic?payoutAccount(available,currency,authorization.actor.id,amount):{account:available.find(account=>String(account._id)===String(explicit._id))};
  const selected=resolved.account;
  if(!selected){
   if(resolved.issue)throw fail(resolved.issue,409);
   if(candidates.some(account=>account.currency===currency&&account.kind==='cash'))throw fail('Open Cash Day to use your cash drawer for this payout',409);
   throw fail(`Set up a ready ${currencyLabel(currency)} payout account in Money Accounts.`,409);
  }
  const selectedId=id(selected._id);
  if(automatic&&(input.payoutSelection!==payoutSelection(currency,selectedId)||
    (input.payoutAccountId&&id(input.payoutAccountId)!==selectedId)))
   throw fail('The default payout account changed. Refresh the payout before recording it.',409);
  if((cashierConfirmed||selected.kind==='wallet')&&!confirmedPayout(selected.kind,input))
   throw fail('Confirm the actual payout from the selected account and verify the recipient',403);
  if(BigInt(String(selected.bookBalanceMinor))<amount)
   throw fail('Insufficient funds in the selected payout account',409);
  const accounts={clearingAccountId:String(collection.accounts.clearingAccountId),payoutAccountId:selectedId};
  const canonical={sourceType:'money_transfer',sourceId:String(source._id),sourceReference:source.reference,
   action:'transfer_payout',branchId:String(branch._id),createdBy:actor.id,accounts,payoutAccountKind:selected.kind,
   collectionExecutionId:String(collection._id),payoutFx,...v};
  const [execution]=await Execution.create([{...canonical,fingerprint:hash(canonical),sourceFingerprint:hash(snapshot),sourceSnapshot:snapshot,
   verificationDigest:tokenHash,verificationInfo:{receiverNameCheck:verification.receiverNameCheck,identityDocument:verification.identityDocument},
   activeKey:`money_transfer:${source._id}:transfer_payout`}],{session});
  await audit(conn,session,authorization.actor,execution,'payout.requested');
  return {execution,duplicate:false,sameBranch:String(source.branchId)===String(branch._id)};
 });}catch(error){
  if(error.code===11000&&error.keyPattern?.evidenceReference)throw fail('That payout reference is already recorded for this wallet',409);
  if(error.code===11000)throw fail('A payout is already pending or posted for this transfer',409);
  throw error;
 }
}
async function finalizePayout(conn,tenant,actor,executionId,confirmation={}){
 const execution=await fundedModels(conn).execution.findById(id(executionId)).lean();
 if(!execution||execution.sourceType!=='money_transfer'||execution.action!=='transfer_payout')
  throw fail('PIN payout request not found',404);
 if(String(execution.createdBy)!==String(actor.id))throw fail('Payout is outside your originating-cashier scope',403);
 if(execution.status==='posted_manual')return {execution,duplicate:true};
 return review(conn,tenant,actor,executionId,{
  decision:'approve',note:'Verified beneficiary PIN, identity and completed payout from the selected account',
  confirmCashPaid:confirmation.confirmCashPaid,confirmPayoutCompleted:confirmation.confirmPayoutCompleted,
  confirmRecipientVerified:confirmation.confirmRecipientVerified
 },{mode:'pin_verified_payout'});
}
async function finalizeCashier(conn,tenant,actor,executionId,confirmation={}, {session=null,customerDeposit=false}={}){
 const execution=await fundedModels(conn).execution.findById(id(executionId)).session(session).lean();
 if(!execution||!(['banking','money_transfer'].includes(execution.sourceType))||
  !['banking','transfer_collect'].includes(execution.action))throw fail('Cashier posting not found',404);
 const current=await context(conn,tenant,actor,execution.sourceType,permission(execution.sourceType),session);
 if(String(execution.createdBy)!==String(current.actor.id))throw fail('Posting is outside your originating-cashier scope',403);
 if(execution.status==='posted_manual')return {execution,duplicate:true};
 if(execution.status!=='pending_review')throw fail('This posting is not available for finalization',409);
 return review(conn,tenant,actor,executionId,{
  decision:'approve',note:'Original cashier confirmed the documented cash or internal account movement was completed',
  confirmFinalMovement:confirmation.confirmFinalMovement
 },{mode:'cashier_confirmed_collection_or_banking',session,customerDeposit});
}
async function finalizeForex(conn,tenant,actor,executionId,confirmation={}, {session=null}={}){
 const execution=await fundedModels(conn).execution.findById(id(executionId)).session(session).lean();
 if(!execution||execution.sourceType!=='forex')throw fail('Forex movement not found',404);
 if(execution.status==='posted_manual'){
  if(String(execution.createdBy)!==String(actor.id))throw fail('Forex movement outside your scope',403);
  return {execution,duplicate:true};
 }
 return review(conn,tenant,actor,executionId,{
  decision:'approve',note:'Cashier verified both currency movements against the recorded evidence',
  confirmFundsExchanged:confirmation.confirmFundsExchanged,
  confirmEvidenceChecked:confirmation.confirmEvidenceChecked
 },{mode:'forex_cashier_confirmed',session});
}
async function recordForex(conn,tenant,actor,input={}){
 if(!['buy','sell'].includes(input.operation))throw fail('Choose whether to buy or sell the foreign currency');
 const {idempotencyKey}=input;
 if(!UUID.test(String(idempotencyKey||'')))throw fail('Reload the form to obtain a new request reference');
 const automatic=input.fromCurrency!==undefined||input.toCurrency!==undefined;
 if(automatic&&(!currencyCodes.includes(input.fromCurrency)||!currencyCodes.includes(input.toCurrency)||input.fromCurrency===input.toCurrency))
  throw fail('Choose two different currencies for the exchange');
 const expectedForeign=input.expectedForeignAccountId?id(input.expectedForeignAccountId):null;
 const expectedSettlement=input.expectedSettlementAccountId?id(input.expectedSettlementAccountId):null;
 if(automatic&&(!expectedForeign||!expectedSettlement))throw fail('Open Cash Day for the selected currency drawers, then reload the exchange form.',409);
 await prepareIndexes(conn);
 const post=()=>transaction(conn,async session=>{
  const current=await context(conn,tenant,actor,'forex','forex.quotes.create',session);
  const Branch={findOne:query=>models.branchModel(conn).findOne(query).session(session),find:query=>models.branchModel(conn).find(query).session(session)};
  const branch=await resolveTransactionBranch(conn,current.actor,{}, {Branch});
  const prior=await fundedModels(conn).execution.findOne({idempotencyKey}).session(session).lean();
  let foreignAccountId=automatic?expectedForeign:id(input.foreignAccountId);
  let settlementAccountId=automatic?expectedSettlement:id(input.settlementAccountId);
  if(foreignAccountId===settlementAccountId)throw fail('Choose different currencies for the exchange');
  let settlementMethod='Cash';
  if(prior){
   if(prior.sourceType!=='forex'||String(prior.createdBy)!==current.actor.id||String(prior.branchId)!==String(branch._id)||
    String(prior.accounts.foreignAccountId)!==foreignAccountId||String(prior.accounts.settlementAccountId)!==settlementAccountId)
    throw fail('Request reference reused with different financial details',409);
   settlementMethod=prior.sourceSnapshot.settlementMethod;
  }else{
   const accounts=await forexAccounts(conn,current.tenant,current.actor,branch,{session});
   if(automatic){
    const foreign=requireForexAccount(accounts,current.actor.id,input.fromCurrency);
    const settlement=requireForexAccount(accounts,current.actor.id,input.toCurrency);
    foreignAccountId=String(foreign._id);
    settlementAccountId=String(settlement._id);
    if(foreignAccountId!==expectedForeign||settlementAccountId!==expectedSettlement)
     throw fail('A cash drawer for the selected currency changed. Reload before recording.',409);
   }
   if(![foreignAccountId,settlementAccountId].every(accountId=>accounts.some(account=>String(account._id)===accountId)))
    throw fail('Both currencies need reconciled cash drawers and an open Cash Day in your operating branch.',409);
  }
  const cashTrade=!prior||prior.sourceSnapshot.cashTrade===true;
  const {quote}=await require('./forex.service').createQuote(conn,current.tenant,current.actor,{
   ...input,idempotencyKey,settlementMethod
  },{session,directTrade:true,cashDrawerId:cashTrade?foreignAccountId:null});
  if(automatic&&(quote.fromCurrency!==input.fromCurrency||quote.toCurrency!==input.toCurrency))
   throw exchangeRates.problem('changed',{fromCurrency:input.fromCurrency,toCurrency:input.toCurrency,side:input.operation});
  const note='Cash exchange recorded by the cashier';
  const postingInput=cashTrade?{idempotencyKey,evidenceReference:quote.reference,note}:
   {idempotencyKey,evidenceReference:input.evidenceReference??prior.evidenceReference,note:prior.note};
  const result=await request(conn,current.tenant,current.actor,'forex',quote._id,{...postingInput,foreignAccountId,settlementAccountId},{session});
  if(result.execution.status==='posted_manual')return {...result,source:quote};
  if(cashTrade)return review(conn,current.tenant,current.actor,result.execution._id,{decision:'approve',note},{session,mode:'forex_cash_trade'});
  return finalizeForex(conn,current.tenant,current.actor,result.execution._id,{confirmFundsExchanged:input.confirmFundsExchanged,confirmEvidenceChecked:'yes'},{session});
 });
 try{return await post();}catch(error){
  if(error.code!==11000)throw error;
  try{return await post();}catch(retryError){
   if(retryError.code===11000)throw fail('Request reference already used',409);
   throw retryError;
  }
 }
}
module.exports={finalizePayout,finalizeForex,recordForex,forexAccounts,forexCurrencyAccounts,finalizeCashier,sourceMatches,payoutLookup,transferMessage,retrySms,definitions,definition,sourceSnapshot,economicPlan,context,prepare,request,review,resolveByOwner,list,detail,revealPin,checkPayout,payoutContext,requestPayout,prepareIndexes,availableAccounts,fail,minor,paymentKind,choose};
