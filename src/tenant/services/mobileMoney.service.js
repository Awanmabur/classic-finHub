const { forexQuoteModel, mobileTransactionModel, auditEventModel, branchModel, ensureTenantIndexes } = require('../models');
const {currencies}=require('../../config/currencies');
const {networks}=require('../../config/mobileNetworks');
const businessTime=require('../../utils/businessTime');
const MAX_MINOR = 10000000000;
function toMinor(value, currency, allowZero = false) {
  if(typeof currency!=='string'||!Object.hasOwn(currencies,currency))throw bad('Enter a supported currency');
  if(value!==undefined&&value!==null&&!['string','number'].includes(typeof value))throw bad('Enter a valid amount');
  const s = String(value ?? '').trim();
  const decimals = currencies[currency];
  if (decimals === undefined || !/^\d{1,11}(?:\.\d{1,2})?$/.test(s)) throw bad('Enter a valid amount and supported currency');
  const parts = s.split('.');
  if ((parts[1] || '').length > decimals) throw bad('Too many decimal places for currency');
  const minor = Number(parts[0]) * 10**decimals + Number((parts[1] || '').padEnd(decimals,'0'));
  if (!Number.isSafeInteger(minor) || minor > MAX_MINOR || (!allowZero && minor < 1)) throw bad('Amount is outside permitted limits');
  return minor;
}
function fromMinor(value, currency) { return Number(String(value)) / 10 ** currencies[currency]; }
function formatMoneyMinor(value, currency) {
  const decimalPlaces = currencies[currency];
  if (decimalPlaces === undefined) throw bad('Unsupported currency');
  const int = BigInt(String(value));
  const absolute = int < 0n ? -int : int;
  const base = 10n ** BigInt(decimalPlaces);
  const whole = absolute / base;
  const cents = decimalPlaces ? '.' + (absolute % base).toString().padStart(decimalPlaces,'0') : '';
  return `${currency} ${int < 0n ? '-' : ''}${whole.toLocaleString('en-US')}${cents}`;
}
function bad(message, status=400) { const e = new Error(message); e.status = status; return e; }
// The server owns manual transaction IDs; only SMS imports preserve genuine
// provider references. A repeat with the same request key has the same ID.
function manualReference(idempotencyKey){
 const value=String(idempotencyKey||'');
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
  throw bad('Expired form reference. Reload the page and retry.');
 return 'TX-'+value.toLowerCase();
}
function validate(input, operation) {
  if (!['cash_in','cash_out'].includes(operation)) throw bad('Unsupported operation');
  if(input.customer!==undefined&&typeof input.customer!=='string')throw bad('Enter a valid customer name');
  const customer = (input.customer||'').trim()||String(input.customerPhone||'').trim().replace(/[ ()-]/g,'');
  if(typeof input.network!=='string')throw bad('Choose a valid network');
  const network = input.network;
  if(typeof input.currency!=='string')throw bad('Enter a supported currency');
  const currency = require('../pricing/networkTariffs').NETWORKS[network]?.currency || input.currency;
  if(require('../pricing/networkTariffs').NETWORKS[network]?.currency && input.currency !== undefined && input.currency !== currency)
    throw bad('The selected network determines the currency. Reload the transaction and try again.',409);
  const networkReference = String(input.networkReference || '').trim();
  const idempotencyKey = String(input.idempotencyKey || '');
  if (customer.length < 2 || customer.length > 120 || !networks.includes(network)) throw bad('Customer and network are required');
  if(input.customerPhone!==undefined&&typeof input.customerPhone!=='string')throw bad('Enter a valid customer phone');
  const phone=String(input.customerPhone||'').trim();
  if(phone&&!/^\+?[0-9 ()-]{7,24}$/.test(phone))throw bad('Enter a valid customer phone');
  const customerPhone=phone.replace(/[ ()-]/g,'');
  if(customerPhone&&!/^\+?\d{7,15}$/.test(customerPhone))throw bad('Enter a valid customer phone');
  if(input.customerNote!==undefined&&typeof input.customerNote!=='string')throw bad('Enter a valid customer ID or note');
  const customerNote=String(input.customerNote||'').trim();
  if(customerNote.length>400||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(customerNote))throw bad('Customer ID or note must be at most 400 characters');
  const paymentMethod=input.paymentMethod===undefined?'Cash':input.paymentMethod;
  if(!['Cash','Wallet Balance','Bank'].includes(paymentMethod))throw bad('Choose Cash, Wallet Balance or Bank');
  if (!/^[A-Za-z0-9._:/-]{5,100}$/.test(networkReference)) throw bad('Provide the valid network transaction reference (5–100 characters)');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) throw bad('Expired form reference. Reload the page and retry.');
  const amountMinor = toMinor(input.amount, currency);
  const feeMinor = require('../pricing/apply').mode(input)?0n:toMinor(input.fee ?? '0', currency, true);
  if (feeMinor > amountMinor) throw bad('Fee cannot exceed amount');
  const selected={};
  for(const key of ['walletAccountId','paymentAccountId','customerAccountId']){
    const value=input[key];if(value!==undefined&&value!==''&&value!==null&&(typeof value!=='string'||!/^[a-f0-9]{24}$/i.test(value)))throw bad('Choose a valid funds account');
    selected[key]=value||null;
  }
  const feeTreatment=input.feeTreatment||'record_only';if(!['record_only','payment_collected','wallet_commission'].includes(feeTreatment))throw bad('Choose a valid fee treatment');
  const observedWalletBalance=input.observedWalletBalance||'',observationEvidenceReference=input.observationEvidenceReference||'';
  if(typeof observedWalletBalance!=='string'||observedWalletBalance.length>32||typeof observationEvidenceReference!=='string'||observationEvidenceReference.length>120||/[\u0000-\u001f\u007f]/.test(observationEvidenceReference))throw bad('Enter a valid actual balance and evidence reference');
  return { operation, customer, customerPhone, customerNote, paymentMethod, network, networkReference, currency, amountMinor, feeMinor, idempotencyKey,...selected,feeTreatment,observedWalletBalance:observedWalletBalance.trim(),observationEvidenceReference:observationEvidenceReference.trim() };
}
function sameDetails(record,values,{feeTreatmentSpecified=true}={}){
  return ['amountMinor','feeMinor','currency','customer','network','networkReference','customerPhone','customerNote','paymentMethod']
    .every(key=>String(record[key]??(key==='paymentMethod'?'Cash':key==='customerPhone'||key==='customerNote'?'':undefined))===String(values[key])) &&
    (!feeTreatmentSpecified||String(record.feeTreatment||'record_only')===String(values.feeTreatment||'record_only')) &&
    ['walletAccountId','paymentAccountId','customerAccountId'].every(key=>!values[key]||String(record[key]||'')===String(values[key])) &&
    (!values.observedWalletBalance||String(record.observedWalletBalance||'')===values.observedWalletBalance);
}
async function recordMobileMoney(conn, operator, input, operation, tenant, sourceContext = null, options = {}) {
  if(!operator?.id || !['Tenant Owner','Branch Manager','Mobile Money Operator'].includes(operator.role))throw bad('This role cannot record Mobile Money operations',403);
  // The SMS inbox retains the provider-reported fee as evidence. Never treat
  // it as an additional cashier fee or credit it to operator revenue.
  const values = validate(sourceContext?{...input,fee:'0'}:
   {...input,networkReference:manualReference(input?.idempotencyKey)}, operation);
  const feeTreatmentSpecified=typeof input.feeTreatment==='string'&&input.feeTreatment!=='';
  const expectedFeeTreatment=input.walletFeePolicy===''?undefined:input.walletFeePolicy;
  if(expectedFeeTreatment!==undefined&&!['record_only','payment_collected','wallet_commission'].includes(expectedFeeTreatment))throw bad('Reload the transaction to use the current wallet settings');
  if(sourceContext !== null && (!sourceContext || typeof sourceContext !== 'object' || Array.isArray(sourceContext) ||
    Object.keys(sourceContext).length !== 1 || !/^[a-f0-9]{24}$/i.test(String(sourceContext.smsInboxId || ''))))
    throw bad('Invalid trusted SMS source context',400);
  const source = sourceContext ? {entrySource:'sms',smsInboxId:String(sourceContext.smsInboxId)} : {entrySource:'manual'};
  if(!require('./moduleAccess.service').hasModule(tenant,'mobile_money'))throw bad('An active Mobile Money module subscription is required',403);
  const operatingBranch=await require('./transactionBranch.service').resolveTransactionBranch(conn,operator,input);
  const requestedBranchId=String(operatingBranch._id);
  await ensureTenantIndexes(conn);
  const Model = mobileTransactionModel(conn);
  // A retry for a committed operation is idempotent even when the monthly
  // allowance was subsequently exhausted. It must never consume another unit.
  const prior=await Model.findOne({idempotencyKey:values.idempotencyKey}).lean();
  if(prior){
    // Historic manually-entered references remain immutable on exact retries.
    if(!sourceContext&&prior.entrySource==='manual')values.networkReference=prior.networkReference;
    if(sourceContext&&prior.entrySource==='sms'&&String(prior.smsInboxId)===String(sourceContext.smsInboxId))
     values.feeMinor=BigInt(String(prior.feeMinor)); // historical exact replay, never a new fee
    const pricing=await require('../pricing/apply').resolve(conn,tenant,operatingBranch,input,{operation:'mobile_money.'+operation,currency:values.currency,amountMinor:values.amountMinor,network:values.network,existing:prior,providedMinor:values.feeMinor,source:sourceContext?'sms':'manual'});
    if(pricing)values.feeMinor=BigInt(pricing.feeMinor);
    if((sourceContext && String(prior.smsInboxId)!==source.smsInboxId) || String(prior.operatorId)!==String(operator.id)||prior.operation!==operation||
      String(prior.branchId)!==requestedBranchId||
      !sameDetails(prior,values,{feeTreatmentSpecified}))throw bad('This operation reference was already used for different details.',409);
    return {created:prior,duplicate:true};
  }
  // Only NEW funded posts must meet the current no-extra-fee, physical cash
  // policy. A byte-for-byte retry of an existing historic operation remains
  // idempotent and does not repost or alter original journal evidence.
  // New agent cash-in/out is physical cash exchanged against provider float.
  // Keep historical Bank/Wallet Balance records readable; do not create new ones.
  if(options.requireFunds===true && values.paymentMethod!=='Cash')
    throw bad('Agent deposits and withdrawals require physical Cash against the selected provider float. Bank and customer-wallet operations belong to their dedicated modules.',400);
  // Current agent operations do not levy an extra customer fee. Approved
  // provider sheets are snapshotted separately as expected commission/network
  // charges, not booked as fee income. Preserve historical records unchanged.
  if(options.requireFunds===true){
   // Current manual amounts use Number; legacy configured-price mode uses
   // BigInt zero. Compare by value so neither path can reject a valid zero.
   if(BigInt(String(values.feeMinor))!==0n)throw bad('Mobile Money does not charge an additional agent fee; only the approved provider sheet applies',400);
   values.feeMinor=0;
  }
  const Audit = auditEventModel(conn);
  const session = await conn.startSession();
  let created;
  try {
    await session.withTransaction(async () => {
      const smsAuthorization=sourceContext?await require('./smsAuthorization.service').authorizeRecording(conn,session,operator,tenant,sourceContext,requestedBranchId,values):null;
      const authorization=smsAuthorization||await require('./financialAuthorization.service').authorizeMobileRecording(conn,session,operator,tenant,requestedBranchId,operation);
      const branch=await branchModel(conn).findOneAndUpdate({_id:requestedBranchId,status:'active'},{$inc:{revision:1}},{session,new:true});
      if(!branch)throw bad('Assigned branch is inactive or unavailable',409);
      require('./branchCurrency.service').resolve(branch,values.currency);
      if(smsAuthorization?.receivedAt)
        await require('./cashDrawer.service').assertSmsWithinShift(conn,session,authorization.actor,branch._id,values.currency,smsAuthorization.receivedAt);
      const pricing=options.requireFunds===true?null:await require('../pricing/apply').resolve(conn,authorization.tenant,branch,input,{operation:'mobile_money.'+operation,currency:values.currency,amountMinor:values.amountMinor,network:values.network,providedMinor:values.feeMinor,session,source:sourceContext?'sms':'manual'});
      if(pricing){values.pricing=pricing;values.feeMinor=BigInt(pricing.feeMinor);if(values.feeMinor>values.amountMinor)throw bad('Configured fee cannot exceed the amount',409);}
      // Immutable informational reference only. Approved network tariff quotes
      // never change principal cash/float, customer fee, provider settlement
      // or recognized income. Missing or out-of-band rates remain unknown.
      const quoteAt=smsAuthorization?.receivedAt||new Date();
      const tariffEstimates=await require('../pricing/networkTariffService').transactionEstimates(
        conn,authorization.tenant,branch,{network:values.network,currency:values.currency,
          operation,amountMinor:values.amountMinor,at:quoteAt,session});
      const publicReferences=require('../pricing/publishedReference.service').quote({
        network:values.network,currency:values.currency,operation,
        amountMinor:values.amountMinor,at:quoteAt
      });
      // Persist one preferred quote per category: approved tenant sheet first,
      // public or historical provider reference only when no approved sheet applies.
      if(tariffEstimates.agentCommissionEstimate)publicReferences.agentCommissionPublishedReference=null;
      if(tariffEstimates.customerNetworkFeeEstimate)publicReferences.customerNetworkChargePublishedReference=null;
      await require('../../platform/services/commercial.service').reserveUsage(authorization.tenant,'mobile_money_records',session);
      // Wallet and bank are declared receipt methods, not verified integrations.
      // Only physical Cash records may change a verified drawer or join a shift.
      const funds=require('./mobileMoneyFunds.service');
      const tracking=await funds.shouldTrack(conn,authorization.tenant,values,options.requireFunds===true);
      if(['mGURUSH','Digi Cash'].includes(values.network)&&!tracking)
       throw bad('Configure an independently approved provider float wallet before recording transactions on this new network.',409);
      // Daily transactions use the configured funds book. Actual balance checks
      // belong on the wallets page; an SMS can still attach its dated balance.
      const funding=tracking?await funds.apply(conn,session,authorization,{...values,branchId:branch._id},{receivedAt:smsAuthorization?.receivedAt,feeTreatmentSpecified,expectedFeeTreatment,useConfiguredPolicy:options.requireFunds===true}):{};
      const cashSessionId=values.paymentMethod==='Cash'?await require('./cashDrawer.service').attachRecord(conn,session,authorization.actor,branch._id,values.currency,operation,BigInt(values.amountMinor),{...(smsAuthorization?{receivedAt:smsAuthorization.receivedAt}:{}),bookManaged:tracking}):null;
      const risk=require('./mobileMoneyRisk.service');
      const riskSignals=await risk.assess(conn,session,Model,values,branch._id,funding);
      [created] = await Model.create([{ ...values, ...source,...tariffEstimates,...publicReferences,...funding, cashSessionId, branchId:branch._id, amountMinor: String(values.amountMinor), feeMinor: String(values.feeMinor), operatorId: operator.id, status: 'recorded', reviewState: 'not_required',riskSignals }], { session });
      await Audit.create([{
        action: `mobile_money.${operation}.recorded`, actorId: operator.id, targetId: created._id,
        metadata: { currency: values.currency, amountMinor: values.amountMinor, network: values.network, paymentMethod:values.paymentMethod, branchId: String(created.branchId),riskSignals }
      }], { session });
      // Owner alerts are dispatched by the independent worker after commit.
    });
    return { created, duplicate: false };
  } catch (e) {
    if (e.code === 11000) {
      const existing = await Model.findOne({ idempotencyKey: values.idempotencyKey }).lean();
      if (existing) {
        if ((sourceContext && String(existing.smsInboxId)!==source.smsInboxId) || String(existing.operatorId) !== operator.id || existing.operation !== operation ||
          String(existing.branchId)!==requestedBranchId ||
          !sameDetails(existing,values,{feeTreatmentSpecified})) {
          throw bad('This operation reference was already used for different details.', 409);
        }
        return { created: existing, duplicate: true };
      }
      // Unique provider references must never result in a generic server error.
      throw bad('This network transaction reference is already recorded.', 409);
    }
    throw e;
  } finally { await session.endSession(); }
}
// Internal evidence review ONLY: these decisions do not update provider settlement status,
// cash balances or ledger accounts. The reviewer must be a second person.
async function reviewMobileMoney(conn, reviewer, recordId, decision, note) {
  if (!['Tenant Owner','Branch Manager','Reconciliation Officer'].includes(reviewer?.role)) throw bad('Not permitted to review operations', 403);
  if (!/^[a-f0-9]{24}$/i.test(String(recordId || ''))) throw bad('Invalid record ID');
  if (!['accepted','disputed'].includes(decision)) throw bad('Invalid review decision');
  if (typeof note !== 'string' || note.trim().length < 12 || note.trim().length > 400) throw bad('Explain the evidence or reason in 12–400 characters');
  await ensureTenantIndexes(conn);
  const Model = mobileTransactionModel(conn);
  const Audit = auditEventModel(conn);
  const session = await conn.startSession();
  let created;
  try {
    await session.withTransaction(async () => {
      // Conditional update is the concurrency guard: only the first reviewer wins.
      created = await Model.findOneAndUpdate({
        _id: recordId, reviewState: { $in: ['awaiting_review', null] }, operatorId: { $ne: reviewer.id },
        status: 'pending_verification', correctionState: {$nin:['requested','voided']},
        ...(reviewer.role==='Tenant Owner' || reviewer.role==='Auditor' ? {} : {branchId:reviewer.branchId || null})
      }, { $set: {
        reviewState: decision, reviewedBy: reviewer.id, reviewedAt: new Date(), reviewNote: note.trim()
      } }, { new: true, session }).lean();
      if (!created) throw bad('Record unavailable, already reviewed, or created by this reviewer.', 409);
      await require('./cashDrawer.service').fenceRecordChange(conn,session,created);
      if(created.walletObservationId){
        const observation=await require('../treasury/models').models(conn).observation.findOne({_id:created.walletObservationId,status:'pending_review'}).session(session).lean();
        if(observation){
          const tenant=await require('../../platform/models/Tenant').findOne({dbName:conn.name,status:{$in:['active','trial']}}).session(session).lean();
          if(!tenant)throw bad('The funded workspace is unavailable',403);
          const authorization=await require('./financialAuthorization.service').fenceAction(conn,session,reviewer,tenant,'mobile_money','mobile_money.review');
          await require('../treasury/service').reviewObservationInSession(conn,session,authorization,observation._id,{decision:decision==='accepted'?'approve':'reject',note:note.trim()});
        }
      }
      await Audit.create([{
        action: `mobile_money.review.${decision}`, actorId: reviewer.id, targetId: created._id,
        metadata: { network: created.network, operation: created.operation, recordId: String(created._id), branchId: String(created.branchId||'') }
      }], { session });
    });
    return created;
  } finally { await session.endSession(); }
}
async function getReviewQueue(conn, reviewerId, max = 25, branchId = null) {
  const take = Number.isSafeInteger(max) && max >= 1 && max <= 100 ? max : 25;
  return mobileTransactionModel(conn).find({ reviewState: { $in: ['awaiting_review',null] },
    status: 'pending_verification', correctionState: {$nin:['requested','voided']}, operatorId: { $ne: reviewerId }, ...(branchId ? {branchId} : {}) })
    .sort({ createdAt: 1 }).limit(take).lean();
}
// Void requests preserve the original network reference, amount and review.
// Voiding a booked record posts its inverse to the internal funds book.
function validateNote(note,minimum=12){
  if(typeof note!=='string'||note.trim().length<minimum||note.trim().length>400)
    throw bad(`Document the reason in ${minimum}–400 characters`);
  return note.trim();
}
async function reverseBookedRecord(conn,session,authorization,record,reason,options={}){
  const funds=require('../treasury/service'),input={
    sourceRef:record.fundsSourceRef,reversalSourceRef:`MM-VOID:${record._id}`,
    description:reason,evidenceReference:options.evidenceReference
  };
  const internal=options.owner?{ownerMobileCorrectionId:record._id}:{};
  if(!record.fxSettlementId){
    await funds.reverseMovements(conn,session,authorization,{...input,sourceType:'mobile_money'},internal);
    return;
  }
  const proof=await require('../schemas/MomoFxSettlement').records(conn).findOne({
    _id:record.fxSettlementId,mobileMoneyRecordId:record._id,
    tenantId:authorization.tenant._id,branchId:record.branchId
  }).session(session).lean();
  if(!proof?.forexQuoteId)throw bad('Linked Forex evidence is unavailable. Correct both sides together.',409);
  await funds.reverseMovements(conn,session,authorization,{...input,sourceType:'forex'},{...internal,momoFx:true});
  const reversed=await forexQuoteModel(conn).findOneAndUpdate({
    _id:proof.forexQuoteId,originModule:'mobile_money',originRecordId:record._id,status:'posted_manual'
  },{$set:{status:'reversed_manual'},$inc:{revision:1}},{session,new:true}).lean();
  if(!reversed)throw bad('Linked Forex record changed during correction. All changes were rolled back.',409);
}
function voidCashOffset(record){
  return -BigInt(String(record.physicalCashMovementMinor??record.amountMinor))*
    (record.physicalCashMovementMinor==null&&record.operation==='cash_out'?-1n:1n);
}
async function requestVoid(conn,actor,recordId,note){
  if(!actor?.id||!['Tenant Owner','Mobile Money Operator'].includes(actor.role))throw bad('Only the originating operator can request a correction',403);
  if(!/^[a-f0-9]{24}$/i.test(String(recordId||'')))throw bad('Invalid record ID');
  const reason=validateNote(note);
  await ensureTenantIndexes(conn);
  const Model=mobileTransactionModel(conn),Audit=auditEventModel(conn),session=await conn.startSession();
  try{
    let record;
    await session.withTransaction(async()=>{
      record=await Model.findOneAndUpdate({_id:recordId,operatorId:actor.id,status:{$in:['recorded','pending_verification']},
        correctionState:{$in:['none','denied',null]},
        $or:[{correctionAttempts:{$lt:5}},{correctionAttempts:{$exists:false}}],...(actor.role==='Tenant Owner'?{}:{branchId:actor.branchId||null})},
        {$set:{correctionState:'requested',correctionReason:reason,correctionRequestedAt:new Date(),correctionRequestedBy:actor.id,
          correctionReviewedBy:null,correctionReviewedAt:null,correctionReviewNote:null},
          $inc:{correctionAttempts:1},
          $push:{correctionHistory:{action:'requested',actorId:actor.id,note:reason,at:new Date()}}}, {new:true,session}).lean();
      if(!record)throw bad('Only an originating operator can request correction of an unsettled record that is not already under review',409);
      await require('./cashDrawer.service').fenceRecordChange(conn,session,record);
      await Audit.create([{action:'mobile_money.void.requested',actorId:actor.id,targetId:record._id,
        metadata:{branchId:String(record.branchId),reasonDigest:require('node:crypto').createHash('sha256').update(reason).digest('hex')}}],{session});
    });
    return record;
  }finally{await session.endSession();}
}
async function decideVoid(conn,reviewer,recordId,decision,note){
  if(!reviewer?.id||!['Tenant Owner','Branch Manager','Reconciliation Officer'].includes(reviewer.role))throw bad('Only independent reconciliation staff can decide a correction',403);
  if(!/^[a-f0-9]{24}$/i.test(String(recordId||'')))throw bad('Invalid record ID');
  if(!['approve','deny'].includes(decision))throw bad('Invalid correction decision');
  const reason=validateNote(note);
  await ensureTenantIndexes(conn);
  const Model=mobileTransactionModel(conn),Audit=auditEventModel(conn),session=await conn.startSession();
  try{
    let record;
    await session.withTransaction(async()=>{
      record=await Model.findOneAndUpdate({_id:recordId,status:{$in:['recorded','pending_verification']},correctionState:'requested',
        operatorId:{$ne:reviewer.id},correctionRequestedBy:{$ne:reviewer.id},
        ...(reviewer.role==='Tenant Owner'?{}:{branchId:reviewer.branchId||null})},
        {$set:{correctionState:decision==='approve'?'voided':'denied',
          ...(decision==='approve'?{status:'voided_internal'}:{}),correctionReviewedBy:reviewer.id,
          correctionReviewedAt:new Date(),correctionReviewNote:reason},
          $push:{correctionHistory:{action:decision==='approve'?'approved':'denied',actorId:reviewer.id,note:reason,at:new Date()}}}, {new:true,session}).lean();
      if(!record)throw bad('Correction already decided, outside your branch, or submitted by you',409);
      if(record.fundingState==='book_recorded'&&decision==='approve'){
        const tenant=await require('../../platform/models/Tenant').findOne({dbName:conn.name,status:{$in:['active','trial']}}).session(session).lean();
        if(!tenant)throw bad('The funded workspace is unavailable',403);
        const authorization=await require('./financialAuthorization.service').fenceAction(conn,session,reviewer,tenant,'mobile_money','mobile_money.review');
        await reverseBookedRecord(conn,session,authorization,record,reason);
      }else if(record.cashSessionId){
        await require('./cashDrawer.service').fenceRecordChange(conn,session,record,decision==='approve'?voidCashOffset(record):0n);
      }
      await Audit.create([{action:`mobile_money.void.${decision==='approve'?'approved':'denied'}`,
        actorId:reviewer.id,targetId:record._id,metadata:{branchId:String(record.branchId),decision}}],{session});
    });
    return record;
  }finally{await session.endSession();}
}
function correctionState(record) {
  const state=record.correctionState||'none';
  const requestedAt=state==='requested'&&record.correctionRequestedAt?new Date(record.correctionRequestedAt).toISOString():'';
  return {state,requestedAt};
}
function ownerCorrectionAvailable(record) {
  return ['recorded','pending_verification'].includes(record.status)&&
    ['none','requested','denied'].includes(record.correctionState||'none')&&
    !(record.fundingState==='book_recorded'&&record.customerAccountId);
}
async function resolveOwnerCorrection(conn,tenant,actor,recordId,input={},viewBranchId=null){
  if(actor?.role!=='Tenant Owner')throw bad('Only the tenant owner can reconcile transactions directly',403);
  if(!/^[a-f0-9]{24}$/i.test(String(recordId||'')))throw bad('Invalid record ID');
  if(!['approve','deny'].includes(input.decision))throw bad('Choose an available correction decision');
  if(input.evidenceChecked!=='on')throw bad('Confirm that you checked the transaction evidence');
  const reason=validateNote(input.note),evidenceReference=validateNote(input.evidenceReference,4);
  if(evidenceReference.length>120||/[<>\u0000-\u001f\u007f]/.test(evidenceReference))
    throw bad('Enter a receipt, statement or cash-count reference up to 120 characters');
  const ownerRequestKey=typeof input.idempotencyKey==='string'?input.idempotencyKey.toLowerCase():'';
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ownerRequestKey))
    throw bad('Reload the form to get a new submission reference');
  const approved=input.decision==='approve',action=approved?'approved':'denied';
  const funds=require('../treasury/service'),cash=require('./cashDrawer.service');
  await ensureTenantIndexes(conn);
  const Model=mobileTransactionModel(conn),session=await conn.startSession();
  try{
    return await session.withTransaction(async()=>{
      const authorization=await funds.access(conn,tenant,actor,{
        permission:'mobile_money.review',sourceType:'mobile_money',session,fence:true
      });
      if(authorization.actor.role!=='Tenant Owner')throw bad('Only the active tenant owner can reconcile transactions directly',403);
      const record=await Model.findOne({_id:recordId,...(viewBranchId?{branchId:viewBranchId}:{})}).session(session).lean();
      if(!record)throw bad('Transaction not found in the selected branch',404);
      const prior=(record.correctionHistory||[]).find(entry=>entry.ownerRequestKey===ownerRequestKey);
      if(prior){
        if(String(prior.actorId)!==authorization.actor.id||prior.action!==action||prior.note!==reason||
           prior.evidenceReference!==evidenceReference)throw bad('This correction reference was used for different details',409);
        return {record,duplicate:true};
      }
      if(!ownerCorrectionAvailable(record))throw bad('This transaction requires separate review or has already been corrected',409);
      const {state,requestedAt}=correctionState(record);
      if(state!==input.correctionState||requestedAt!==(input.requestedAt||''))
        throw bad('The correction request changed. Reload the page before deciding',409);
      if(!approved&&state!=='requested')throw bad('Only a pending correction request can be kept as recorded',409);
      const branch=record.branchId&&await branchModel(conn).findOneAndUpdate(
        {_id:record.branchId,status:'active'},{$inc:{revision:1}},{session,new:true}
      ).lean();
      if(!branch)
        throw bad('The original transaction needs an active branch to correct its books',409);
      const at=new Date(),ownerId=authorization.actor.id;
      const corrected=await Model.findOneAndUpdate({_id:record._id,status:record.status,correctionState:record.correctionState??null},{
        $set:{
          correctionState:approved?'voided':'denied',...(approved?{status:'voided_internal'}:{}),
          correctionReviewedBy:ownerId,correctionReviewedAt:at,correctionReviewNote:reason
        },
        $push:{correctionHistory:{action,actorId:ownerId,note:reason,evidenceReference,ownerRequestKey,at}}
      },{new:true,session}).lean();
      if(!corrected)throw bad('The correction changed concurrently. Reload the page',409);
      if(approved&&record.fundingState==='book_recorded'){
        await reverseBookedRecord(conn,session,authorization,corrected,reason,{owner:true,evidenceReference});
      }else if(record.cashSessionId){
        await cash.fenceRecordChange(conn,session,record,approved?voidCashOffset(record):0n);
      }
      await auditEventModel(conn).create([{
        action:`mobile_money.void.${action}`,actorId:ownerId,targetId:record._id,
        metadata:{branchId:String(record.branchId),decision:input.decision,ownerResolution:true,evidenceReference}
      }],{session});
      return {record:corrected,duplicate:false};
    });
  }finally{await session.endSession();}
}
async function getVoidQueue(conn,reviewerId,max=25,branchId=null){
  const take=Number.isSafeInteger(max)&&max>=1&&max<=100?max:25;
  return mobileTransactionModel(conn).find({status:{$in:['recorded','pending_verification']},correctionState:'requested',
    operatorId:{$ne:reviewerId},correctionRequestedBy:{$ne:reviewerId},...(branchId?{branchId}:{})})
    .sort({correctionRequestedAt:1}).limit(take).lean();
}
function dateBounds({from,to}={},timeZone='UTC'){
 try{
  const { $gte,$lt }=businessTime.dayBounds({from,to},timeZone,90);
  return {$gte,$lt};
 }catch(error){throw bad(error.message==='Report date range is invalid or too long'?'Report dates must be valid and within 90 days':error.message);}
}

async function getTransactions(conn, { from, to, limit = 60, operatorId, branchId, timeZone } = {}) {
  const bounds = dateBounds({ from, to },timeZone);
  const Model = mobileTransactionModel(conn);
  const scope = { ...(operatorId ? {operatorId} : {}), ...(branchId ? {branchId} : {}) };
  const requested = Number(limit);
  const take = Number.isSafeInteger(requested) ? Math.min(Math.max(requested, 1), 5000) : 60;
  // The export must never silently truncate, but ordinary dashboard lists remain usable
  // even when a mature tenant has more than 5,000 historical records.
  if (take === 5000) {
    const total = await Model.countDocuments({ createdAt: bounds, ...scope });
    if (total > 5000) throw bad('Export contains more than 5,000 records. Narrow the date range to avoid truncation.', 422);
  }
  return Model.find({ createdAt: bounds, ...scope }).sort({ createdAt:-1 }).limit(take).lean();
}
// Stable keyset pagination avoids unbounded skip() scans in growing tenants.
// Cursor is deliberately just an ordering position; scope is always reapplied.
function encodeCursor(row){
  return Buffer.from(JSON.stringify([new Date(row.createdAt).toISOString(),String(row._id)])).toString('base64url');
}
function decodeCursor(raw){
  if(raw===undefined||raw===null||raw==='')return null;
  if(typeof raw!=='string'||raw.length>160||!/^[a-zA-Z0-9_-]{20,160}$/.test(raw))throw bad('Invalid history cursor');
  try{
    const values=JSON.parse(Buffer.from(raw,'base64url').toString('utf8'));
    if(!Array.isArray(values)||values.length!==2||typeof values[0]!=='string'||typeof values[1]!=='string'||
      !/^[a-f0-9]{24}$/i.test(values[1])||!Number.isFinite(Date.parse(values[0]))||
      new Date(values[0]).toISOString()!==values[0])throw Error('Invalid cursor');
    return {at:new Date(values[0]),id:values[1]};
  }catch{throw bad('Invalid history cursor');}
}
async function getTransactionPage(conn,{from,to,cursor,operatorId,branchId,timeZone,limit=40}={}){
  const dateRange=dateBounds({from,to},timeZone),position=decodeCursor(cursor);
  const n=Number(limit),take=Number.isSafeInteger(n)&&n>0&&n<=100?n:40;
  const {Types}=require('mongoose');
  const scope={...(operatorId?{operatorId:new Types.ObjectId(operatorId)}:{}),
    ...(branchId?{branchId:new Types.ObjectId(branchId)}:{})};
  const query={...scope,createdAt:dateRange};
  if(position)query.$or=[{createdAt:{$lt:position.at}},
    {createdAt:position.at,_id:{$lt:new Types.ObjectId(position.id)}}];
  const results=await mobileTransactionModel(conn).find(query).sort({createdAt:-1,_id:-1}).limit(take+1).lean();
  const hasMore=results.length>take,items=results.slice(0,take);
  return {items,nextCursor:hasMore?encodeCursor(items.at(-1)):null,
  from:from||businessTime.localDay(new Date(),timeZone||'UTC'),
  to:to||businessTime.localDay(new Date(),timeZone||businessTime.DEFAULT_TIME_ZONE)};
}
function visibleRecordForRole(record,role){
  if(role!=='Viewer')return record;
  const visible={...record};
  for(const key of ['walletAccountId','paymentAccountId','customerAccountId','walletBalanceBeforeMinor','walletBalanceAfterMinor','walletObservationId','fundsSourceRef','fundJournalIds','observedWalletBalance','observationEvidenceReference'])delete visible[key];
  return {...visible,correctionHistory:(record.correctionHistory||[]).map(({evidenceReference,ownerRequestKey,...entry})=>({
    ...entry,note:'Restricted to operational staff'
  }))};
}
async function getRecordDetails(conn,recordId,scope={}){
  if(!/^[a-f0-9]{24}$/i.test(String(recordId||'')))throw bad('Invalid record ID');
  const {Types}=require('mongoose');
  const filter={_id:new Types.ObjectId(recordId),
    ...(scope.branchId?{branchId:new Types.ObjectId(scope.branchId)}:{}),
    ...(scope.operatorId?{operatorId:new Types.ObjectId(scope.operatorId)}:{})};
  const record=await mobileTransactionModel(conn).findOne(filter).lean();
  if(!record)throw bad('Record not found within your access scope',404);
  return record;
}
async function getSummary(conn, { from, to, operatorId, branchId, timeZone } = {}) {
  const bounds = dateBounds({ from, to },timeZone);
  const Model = mobileTransactionModel(conn);
  const {Types}=require('mongoose');
  const scope = { ...(operatorId ? {operatorId:new Types.ObjectId(operatorId)} : {}), ...(branchId ? {branchId:new Types.ObjectId(branchId)} : {}) };
  const query = { createdAt:bounds, ...scope };
  const [total, pending, awaitingReview, summaries, recent] = await Promise.all([
    Model.countDocuments(query),
    Model.countDocuments({ ...query, status: 'pending_verification' }),
    Model.countDocuments({ ...query, status:'pending_verification',correctionState:{$nin:['requested','voided']}, reviewState: { $in: ['awaiting_review',null] } }),
    Model.aggregate([{ $match: query }, { $group: {
      _id: { currency:'$currency', operation:'$operation', network:'$network', status:'$status', reviewState: { $ifNull: ['$reviewState','awaiting_review'] }, correctionState:{$ifNull:['$correctionState','none']} },
      count: { $sum:1 }, volumeMinor: { $sum:'$amountMinor' }, feesMinor: { $sum:'$feeMinor' }
    } }, { $sort: { '_id.currency': 1, '_id.network':1 } }]),
    Model.find(query).sort({ createdAt:-1 }).limit(15).lean()
  ]);
  return { total, pending, awaitingReview, summaries: summaries.map(s=>({ ...s, volumeFormatted: formatMoneyMinor(s.volumeMinor,s._id.currency), feesFormatted: formatMoneyMinor(s.feesMinor,s._id.currency) })), recent };
}
async function recent(conn,{operatorId,branchId}={}){
 const {Types}=require('mongoose'),scope={...(operatorId?{operatorId:new Types.ObjectId(operatorId)}:{}),...(branchId?{branchId:new Types.ObjectId(branchId)}:{})};
 return mobileTransactionModel(conn).find({createdAt:dateBounds(),...scope}).select('operation customer networkReference customerPhone network amountMinor currency createdAt status fundingState correctionState fundJournalIds').sort({createdAt:-1,_id:-1}).limit(14).lean();
}
// CSV content is escaped so spreadsheet apps cannot evaluate attacker-supplied formulae.
function csvCell(value) {
  let s = String(value ?? '');
  // Strict signed decimal values are not spreadsheet formulas; leave them numeric.
  // All other leading =,+,@,- and control characters remain neutralized.
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s) && /^[\s\u0000-\u001f]*[=+@\-\t\r]/.test(s)) s = "'"+s;
  return '"'+s.replace(/"/g,'""')+'"';
}
function toCsv(items) {
  const rows = [['Date (UTC)','Operation','Customer','Network','TX ID / Provider reference','Currency','Amount','Fee','Operational Record Status','Internal Review','Correction State','Risk Signals','Reviewed At (UTC)','Review Note']];
  for (const r of items) rows.push([
    new Date(r.createdAt).toISOString(), r.operation, r.customer, r.network, r.networkReference,
    r.currency, fromMinor(r.amountMinor,r.currency).toFixed(currencies[r.currency]),
    fromMinor(r.feeMinor,r.currency).toFixed(currencies[r.currency]),r.status, r.reviewState || 'not_required',r.correctionState||'none',(r.riskSignals||[]).join(' | '), r.reviewedAt ? new Date(r.reviewedAt).toISOString() : '', r.reviewNote || ''
  ]);
  return rows.map(row=>row.map(csvCell).join(',')).join('\r\n')+'\r\n';
}
module.exports = { manualReference, currencies, toMinor, fromMinor, formatMoneyMinor, validate, dateBounds, recordMobileMoney, reviewMobileMoney, getReviewQueue, requestVoid, decideVoid, resolveOwnerCorrection, correctionState, ownerCorrectionAvailable, getVoidQueue, getTransactions, getTransactionPage, getRecordDetails, visibleRecordForRole, encodeCursor, decodeCursor, getSummary, recent, toCsv, csvCell };
