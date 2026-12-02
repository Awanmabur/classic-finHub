'use strict';
const {Types}=require('mongoose');
const treasury=require('../treasury/service');
const fundsModels=require('../treasury/models');
const core=require('../models');
const directory=require('../customerAccounts/models');
const {hasModuleForUser,hasPermission}=require('./moduleAccess.service');
const {selectCurrencyAccount}=require('./currencyFundsSelection.service');
function fail(message,status=409){return Object.assign(new Error(message),{status});}
function oid(value){if(!/^[a-f0-9]{24}$/i.test(String(value||'')))throw fail('Choose a valid funds account',400);return new Types.ObjectId(String(value));}
function money(value,currency){return require('./mobileMoney.service').formatMoneyMinor(value,currency);}
function summary(account){return {id:String(account._id),name:account.name,kind:account.kind,network:account.network,currency:account.currency,
 expected:account.openingBalanceMinor===null?null:money(account.bookBalanceMinor,account.currency),observed:account.lastObservedMinor===null?null:money(account.lastObservedMinor,account.currency),
 observedAt:account.lastObservationAt,variance:account.lastVarianceMinor===null?null:money(account.lastVarianceMinor,account.currency),state:account.status,reconciliation:account.reconciliationState,
 expectedMinor:account.openingBalanceMinor===null?null:String(account.bookBalanceMinor),lastFour:String(account.accountReference||'').slice(-4),isDefault:Boolean(account.selectionKey),cashDrawerAccountId:account.cashDrawerAccountId?String(account.cashDrawerAccountId):null,feeTreatment:account.feeTreatment||'record_only'};}
// A reconciled Treasury cash account is not necessarily available for
// posting: the operator must also have a verified, matching cash shift.
function cashPostingStatus(account,shift){
 if(account.kind!=='cash')return {postingReady:false,postingReason:'Not a physical cash drawer'};
 if(!shift)return {postingReady:false,postingReason:'Open the Cash Day for this currency'};
 if(shift.status==='pending_open'||!shift.openingVerifiedAt)
  return {postingReady:false,postingReason:'Finish opening the Cash Day'};
 if(shift.status!=='open')
  return {postingReady:false,postingReason:'Reconcile the Cash Day before recording a transaction'};
 if(shift.treasuryAccountId&&String(shift.treasuryAccountId)!==String(account._id))
  return {postingReady:false,postingReason:'The open cash shift belongs to a different cash account'};
 try{
  const expected=BigInt(String(shift.openingMinor))+BigInt(String(shift.provisionalMovementMinor));
  if(expected!==BigInt(String(account.bookBalanceMinor)))
   return {postingReady:false,postingReason:'Physical cash shift and confirmed cash book differ; reconcile the opening or intervening movements'};
 }catch(error){
  return {postingReady:false,postingReason:'Cash shift balance is unavailable; review its opening and transactions'};
 }
 return {postingReady:true,postingReason:''};
}
async function context(conn,tenant,actor,branch,{booksOnly=false,entryOnly=false}={}){
 const trusted=await treasury.access(conn,tenant,actor,{permission:'mobile_money.view',sourceType:'mobile_money'});
 if(!['Tenant Owner','Mobile Money Operator','Branch Manager','Reconciliation Officer','Auditor'].includes(trusted.actor.role)&&
     !hasPermission(trusted.actor,'treasury.view'))
  return {wallets:[],paymentAccounts:[],customerAccounts:[],setupHref:'/tenant/treasury',visibilityRestricted:true};
 const currencies=require('./branchCurrency.service').supported(branch);
 // Operators may see only their own/shared funds. An authorized owner or
 // branch supervisor must see all assigned drawers and wallets *within this
 // resolved branch*; otherwise the dashboard falsely reports no accounts.
 const allBranchAccounts=!entryOnly&&['Tenant Owner','Branch Manager','Reconciliation Officer','Auditor'].includes(trusted.actor.role);
 const query={tenantId:trusted.tenant._id,branchId:branch._id,currency:{$in:currencies},status:{$ne:'archived'},
  ...(allBranchAccounts?{}:{$or:[{operatorId:trusted.actor.id},{operatorId:null}]})};
 const funds=fundsModels.models(conn).account.find(booksOnly?{...query,kind:{$in:['cash','wallet']}}:query);
 if(booksOnly)funds.select('kind currency network status reconciliationState openingBalanceMinor bookBalanceMinor');
 const accounts=await funds.sort({name:1}).limit(200).lean();
 if(booksOnly){
  const book=row=>({network:row.network,currency:row.currency,state:row.status,reconciliation:row.reconciliationState,
   expectedMinor:row.openingBalanceMinor==null?null:String(row.bookBalanceMinor)});
  return {wallets:accounts.filter(row=>row.kind==='wallet').map(book),paymentAccounts:accounts.filter(row=>row.kind==='cash').map(book)};
 }
 const personalCash=accounts.filter(row=>row.kind==='cash'&&String(row.operatorId||'')===String(trusted.actor.id));
 const shiftCurrencies=[...new Set(personalCash.map(row=>row.currency))];
 const shifts=shiftCurrencies.length?await core.cashSessionModel(conn).find({
  branchId:branch._id,operatorId:trusted.actor.id,
  currency:{$in:shiftCurrencies},status:{$in:['open','pending_open','disputed','submitted']}
 }).select('_id currency status openingMinor provisionalMovementMinor openingVerifiedAt treasuryAccountId createdAt')
  .sort({createdAt:-1}).limit(80).lean():[];
 const byCurrency=new Map();
 for(const shift of shifts){if(!byCurrency.has(shift.currency))byCurrency.set(shift.currency,shift);}

 let customerAccounts=[];
 if(!entryOnly&&hasModuleForUser(trusted.tenant,trusted.actor,'accounts')&&hasPermission(trusted.actor,'accounts.view')){
  const rows=await directory.accountModel(conn).aggregate([{$match:{branchId:branch._id,currency:{$in:currencies},status:'active'}},
   {$lookup:{from:directory.customerModel(conn).collection.name,localField:'customerId',foreignField:'_id',as:'customer'}},{$unwind:'$customer'},{$match:{'customer.status':'active'}},{$sort:{accountNumber:1}},{$limit:100}]);
  const postings=rows.length?await core.ledgerPostingModel(conn).aggregate([{$match:{accountId:{$in:rows.map(row=>row.ledgerAccountId)},branchId:branch._id,currency:{$in:currencies}}},{$group:{_id:'$accountId',amount:{$sum:{$cond:[{$eq:['$side','credit']},'$amountMinor',{$multiply:['$amountMinor',-1]}]}}}}]):[];
  const balances=new Map(postings.map(row=>[String(row._id),String(row.amount)]));
  customerAccounts=rows.map(row=>({id:String(row._id),name:row.customer.name,last4:row.accountNumber.slice(-4),currency:row.currency,balance:money(balances.get(String(row.ledgerAccountId))||'0',row.currency)}));
 }
 const result={wallets:accounts.filter(account=>account.kind==='wallet').map(account=>({...summary(account),assignedToOperator:String(account.operatorId||'')===String(actor.id),shared:!account.operatorId})),paymentAccounts:accounts.filter(account=>['cash','bank'].includes(account.kind)).map(account=>{
  const assigned=String(account.operatorId||'')===String(trusted.actor.id);
  const availability=account.kind==='cash'&&assigned?cashPostingStatus(account,byCurrency.get(account.currency)):{postingReady:false,postingReason:''};
  return {...summary(account),assignedToOperator:assigned,...availability};
 }),customerAccounts,setupHref:'/tenant/treasury'};
 return entryOnly?result:{...result,entryPairs:entryPairs(result,branch,trusted.actor.id)};
}
function selectEntryPair(funds,{network,currency,cashCurrency,actorId}){
 const ready=account=>account.state==='active'&&account.reconciliation==='matched'&&account.expectedMinor!=null;
 const asOperated=account=>({...account,operatorId:account.assignedToOperator?actorId:null});
 const wallets=funds.wallets.filter(wallet=>wallet.network===network&&
  (wallet.assignedToOperator||wallet.shared)&&ready(wallet)).map(asOperated);
 const walletChoice=selectCurrencyAccount(wallets,{currency,actorId,kinds:['wallet']});
 if(walletChoice.status!=='ready')return {wallet:null,cash:null,issue:walletChoice.status==='ambiguous'?
  `Set a default for your ${network} ${currency} wallet in Money accounts.`:
  `Set up and reconcile a ${network} ${currency} wallet for this login.`};
 const wallet=walletChoice.account;
 const cashAccounts=funds.paymentAccounts.filter(account=>account.kind==='cash'&&account.currency===cashCurrency&&account.assignedToOperator);
 const eligible=cashAccounts.filter(account=>ready(account)&&account.postingReady).map(asOperated);
 const cashChoice=selectCurrencyAccount(eligible,{currency:cashCurrency,actorId,kinds:['cash']});
 if(cashChoice.status!=='ready'){
  const status=cashAccounts.find(account=>ready(account))?.postingReason;
  return {wallet,cash:null,issue:cashChoice.status==='ambiguous'?
   `Set a default for your ${cashCurrency} cash drawer in Money accounts.`:
   status?`${cashCurrency} cash drawer: ${status}.`:
   cashAccounts.length?`Reconcile your ${cashCurrency} cash drawer in Money accounts.`:
   `Set up your ${cashCurrency} cash drawer in Money accounts and open its Cash Day.`};
 }
 return {wallet,cash:cashChoice.account,issue:''};
}
function entryPairs(funds,branch,actorId){
 const markets=new Map(funds.wallets.map(wallet=>[`${wallet.network}:${wallet.currency}`,wallet]));
 const currencies=require('./branchCurrency.service').supported(branch);
 return [...markets.values()].flatMap(({network,currency})=>currencies.map(cashCurrency=>({
  network,currency,cashCurrency,...selectEntryPair(funds,{network,currency,cashCurrency,actorId})
 })));
}
async function automaticEntryAccounts(conn,tenant,actor,branch,input){
 if(!branch?.id&&!branch?._id)throw fail('Select an active operating branch',400);
 const branchCurrency=require('./branchCurrency.service');
 const network=input.network;
 if(!require('../../config/mobileNetworks').networks.includes(network))throw fail('Choose a provider network',400);
 if(typeof input.currency!=='string'||!input.currency||typeof input.cashCurrency!=='string'||!input.cashCurrency)
  throw fail('Choose the provider and cash currencies',400);
 const currency=branchCurrency.resolve(branch,input.currency),cashCurrency=branchCurrency.resolve(branch,input.cashCurrency);
 const marketCurrency=require('../pricing/networkTariffs').NETWORKS[network]?.currency;
 if(marketCurrency&&marketCurrency!==currency)throw fail('The provider network requires '+marketCurrency,409);
 const funds=await context(conn,tenant,actor,branch,{entryOnly:true});
 const {wallet,cash,issue}=selectEntryPair(funds,{network,currency,cashCurrency,actorId:actor.id});
 if(issue)throw fail(issue);
 if((input.walletAccountId&&input.walletAccountId!==wallet.id)||(input.paymentAccountId&&input.paymentAccountId!==cash.id))
  throw fail('The mapped wallet or cash drawer changed. Reload before recording.',409);
 return {wallet,cash};
}
async function shouldTrack(conn,tenant,values,required){
 if(required||values.walletAccountId)return true;
 return !!await fundsModels.models(conn).account.exists({tenantId:tenant._id,kind:'wallet',network:values.network,currency:values.currency,status:{$ne:'archived'}});
}
async function selectFund(conn,session,authorization,values,kind,explicitId){
 let account;
 if(explicitId)account=await fundsModels.models(conn).account.findOne({_id:oid(explicitId),tenantId:authorization.tenant._id,branchId:values.branchId,kind,currency:values.currency,...(kind==='wallet'?{network:values.network}:{})}).session(session).lean();
 else account=await treasury.findAccount(conn,session,{branchId:values.branchId,kind,network:kind==='wallet'?values.network:'',currency:values.currency,operatorId:authorization.actor.id});
 if(!account)throw fail(`Set up and independently confirm the ${kind==='wallet'?values.network+' wallet':kind+' account'} opening balance before processing.`);
 if(account.operatorId&&String(account.operatorId)!==String(authorization.actor.id))throw fail('Use the funds account assigned to your own operating drawer',403);
 if(account.status!=='active'||account.openingBalanceMinor===null)throw fail('This funds account needs opening approval or reconciliation before use.');
 return account;
}
async function customerCounter(conn,session,authorization,values,delta){
 if(!hasModuleForUser(authorization.tenant,authorization.actor,'accounts')||!hasPermission(authorization.actor,'accounts.view'))throw fail('Customer Accounts access is required for Wallet Balance payments',403);
 const row=await directory.accountModel(conn).findOneAndUpdate({_id:oid(values.customerAccountId),branchId:values.branchId,currency:values.currency,status:'active'},{$inc:{revision:1}},{new:true,session}).lean();
 if(!row)throw fail('Choose an active customer account in the operating branch and currency.');
 const customer=await directory.customerModel(conn).findOneAndUpdate({_id:row.customerId,branchId:values.branchId,status:'active'},{$inc:{revision:1}},{new:true,session}).lean();
 if(!customer)throw fail('The selected customer profile is unavailable.');
 const phone=value=>String(value||'').replace(/\D/g,'');
 if(!phone(values.customerPhone)||phone(values.customerPhone)!==phone(customer.phone))throw fail('The customer wallet must belong to the phone number on this transaction.',400);
 const mapping=await core.ledgerAccountModel(conn).findOne({_id:row.ledgerAccountId,branchId:values.branchId,currency:values.currency,category:'liability'}).session(session).lean();
 if(!mapping)throw fail('The customer account ledger mapping is unavailable.');
 const totals=await core.ledgerPostingModel(conn).aggregate([{$match:{accountId:row.ledgerAccountId,branchId:oid(values.branchId),currency:values.currency}},{$group:{_id:null,amount:{$sum:{$cond:[{$eq:['$side','credit']},'$amountMinor',{$multiply:['$amountMinor',-1]}]}}}}]).session(session);
 if(BigInt(String(totals[0]?.amount||'0'))+delta<0n)throw fail('The customer wallet balance is insufficient.');
 return {account:row,line:{currency:values.currency,accountId:row.ledgerAccountId,side:delta<0n?'debit':'credit',amountMinor:String(delta<0n?-delta:delta)}};
}
async function apply(conn,session,authorization,values,{requireObservation=false,receivedAt=null,feeTreatmentSpecified=true,expectedFeeTreatment=null,useConfiguredPolicy=false}={}){
 await fundsModels.ensure(conn);
 const amount=BigInt(values.amountMinor),fee=BigInt(values.feeMinor),sign=values.operation==='cash_in'?-1n:1n;
 const wallet=await selectFund(conn,session,authorization,values,'wallet',values.walletAccountId);
 if(expectedFeeTreatment!==null&&expectedFeeTreatment!==undefined){
  if(!['record_only','payment_collected','wallet_commission'].includes(expectedFeeTreatment))throw fail('Reload the transaction form to obtain valid wallet settings.',400);
  if(expectedFeeTreatment!==(wallet.feeTreatment||'record_only'))throw fail('Wallet settings changed. Reload this page before posting.',409);
 }
 // Legacy wallet_commission treated estimates as received float/income.
 // Preserve historic entries but stop creating new artificial commission funds.
 if(useConfiguredPolicy&&wallet.feeTreatment==='wallet_commission')
  throw fail('Legacy wallet commission is disabled for new agent transactions. Set wallet treatment to Record only and independently reconcile actual provider payouts.',409);
 const configuredPolicy=wallet.feeTreatment||'record_only';
 if(useConfiguredPolicy&&feeTreatmentSpecified&&values.feeTreatment!==configuredPolicy)throw fail('Use the fee policy configured on the Wallets page.',409);
 const feeTreatment=useConfiguredPolicy||!feeTreatmentSpecified?configuredPolicy:values.feeTreatment;
 let walletDelta=sign*amount,paymentDelta=-sign*amount;
 if(feeTreatment==='wallet_commission')walletDelta+=fee;
 if(feeTreatment==='payment_collected')paymentDelta+=fee;
 const legs=[{accountId:wallet._id,deltaMinor:String(walletDelta)}],ledgerLines=[];
 let payment=null,customer=null;
 if(values.paymentMethod==='Wallet Balance'){
  const counter=await customerCounter(conn,session,authorization,values,-paymentDelta);customer=counter.account;if(counter.line.amountMinor!=='0')ledgerLines.push(counter.line);
 }else{
  if(useConfiguredPolicy&&values.paymentMethod==='Cash'){
   // A cashier cannot override network-to-drawer custody with a posted ID.
   // Match this provider wallet to the assigned, independently approved drawer.
   const cashQuery={tenantId:authorization.tenant._id,branchId:values.branchId,
    kind:'cash',currency:values.currency,operatorId:authorization.actor.id,
    status:'active',reconciliationState:'matched',openingApprovedAt:{$ne:null}};
   let drawer;
   if(values.paymentAccountId){
    // A teller may select between their own independently opened, reconciled
    // drawers. Never infer a different branch, owner, or currency.
    drawer=await fundsModels.models(conn).account.findOne({...cashQuery,
     _id:oid(values.paymentAccountId)}).session(session).lean();
    if(!drawer)throw fail('Selected physical cash drawer is unavailable or outside your assigned shift',409);
   }else if(wallet.cashDrawerAccountId){
    drawer=await fundsModels.models(conn).account.findOne({...cashQuery,_id:wallet.cashDrawerAccountId}).session(session).lean();
    if(!drawer)throw fail('This provider wallet is linked to an unavailable cash drawer',409);
   }else{
    const eligible=await fundsModels.models(conn).account.find(cashQuery).limit(2).session(session).lean();
    if(eligible.length!==1)throw fail(eligible.length?
     'Select your actual physical cash drawer before finalizing.':
     'There is no approved cash drawer assigned to this login; do not create a duplicate cash drawer.',409);
    drawer=eligible[0];
   }
   if(values.paymentAccountId&&String(values.paymentAccountId)!==String(drawer._id))
    throw fail('The supplied cash drawer does not match this network wallet. Reload; the drawer is assigned automatically.',409);
   payment=await selectFund(conn,session,authorization,values,'cash',drawer._id);
  }else payment=await selectFund(conn,session,authorization,values,values.paymentMethod==='Cash'?'cash':'bank',values.paymentAccountId);
  legs.push({accountId:payment._id,deltaMinor:String(paymentDelta)});
 }
 if(fee>0n&&feeTreatment!=='record_only'){
  const counter=await treasury.ensureCounterAccount(conn,session,{tenantId:authorization.tenant._id,branchId:values.branchId,currency:values.currency,purpose:'fee_income',actorId:authorization.actor.id});
  ledgerLines.push({currency:values.currency,accountId:counter.ledgerAccountId,side:'credit',amountMinor:String(fee)});
 }
 const occurredAt=receivedAt?new Date(receivedAt):new Date();
 if(requireObservation&&(typeof values.observedWalletBalance!=='string'||!values.observedWalletBalance.trim()))throw fail('Enter the actual wallet balance shown after this transaction.',400);
 const applied=await treasury.applyMovements(conn,session,authorization,{sourceType:'mobile_money',sourceRef:`MM:${values.idempotencyKey}`,branchId:values.branchId,legs:legs.filter(leg=>BigInt(leg.deltaMinor)!==0n),ledgerLines,
  description:`${values.network} ${values.operation==='cash_in'?'Cash-in':'Cash-out'} ${values.networkReference}`,evidenceReference:values.networkReference,occurredAt});
 let observation=null;
 if(values.observedWalletBalance){
  const response=await treasury.requestObservationInSession(conn,session,authorization,wallet._id,{kind:'checkpoint',actualBalance:values.observedWalletBalance,observedAt:occurredAt.toISOString(),evidenceType:receivedAt?'provider_sms':'provider_app',
   evidenceReference:values.observationEvidenceReference||values.networkReference,note:'Actual wallet balance reported after the recorded network transaction; independent verification required.',idempotencyKey:require('node:crypto').createHash('sha256').update('wallet-observation:'+values.idempotencyKey).digest('hex').slice(0,8)+'-'+values.idempotencyKey.slice(9)});
  observation=response.observation;
 }
 return {walletAccountId:wallet._id,paymentAccountId:payment?._id||null,customerAccountId:customer?._id||null,feeTreatment,fundingState:'book_recorded',fundsSourceRef:`MM:${values.idempotencyKey}`,
  walletBalanceBeforeMinor:String(wallet.bookBalanceMinor),walletBalanceAfterMinor:String(BigInt(String(wallet.bookBalanceMinor))+walletDelta),walletObservationId:observation?._id||null,
  physicalCashMovementMinor:values.paymentMethod==='Cash'?String(paymentDelta):'0',fundJournalIds:applied.journalIds||[]};
}
module.exports={cashPostingStatus,context,summary,entryPairs,automaticEntryAccounts,shouldTrack,apply,selectFund};
