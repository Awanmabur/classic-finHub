'use strict';
const mongoose=require('mongoose');
const {model,ensure}=require('./networkTariffModels');
const {validateTariff,quote,NETWORKS,SCHEDULE_KINDS}=require('./networkTariffs');
const treasury=require('../treasury/service');
const businessTime=require('../../utils/businessTime');
const {branchModel,auditEventModel}=require('../models');
const {hasPermission}=require('../services/moduleAccess.service');
const OID=/^[a-f0-9]{24}$/i;
function fail(message,status=400){return Object.assign(new Error(message),{status});}
function objectId(value){if(typeof value!=='string'||!OID.test(value))throw fail('Invalid tariff record');return new mongoose.Types.ObjectId(value);}
function parseLines(lines){
 if(typeof lines!=='string'||lines.length>30000)throw fail('Enter no more than 30 KB of tariff bands');
 const rows=lines.trim().split(/\r?\n/).filter(Boolean);
 if(rows.length<1||rows.length>250)throw fail('Enter 1–250 tariff bands');
 return rows.map((line,n)=>{
   const bits=line.split(',').map(s=>s.trim());
   if(bits.length!==4||bits.some(s=>!s))throw fail('Line '+(n+1)+': enter minimum, maximum, flat or basis_points, rate');
   const [minMinor,maxMinor,kind,value]=bits;
   return {minMinor,maxMinor,rate:{kind,value}};
 });
}
function serializeLines(tiers){return tiers.map(t=>[t.minMinor,t.maxMinor,t.rate.kind,t.rate.value].join(', ')).join('\n');}
function validateInput(input){
 const allowed=['network','operation','scheduleKind','currency','walletAccountId','branchId','effectiveFrom','expiresAt','evidenceReference','bands','_csrf'];
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!allowed.includes(k)))throw fail('Unknown tariff input');
 const network=String(input.network||''),operation=String(input.operation||''),currency=NETWORKS[String(input.network||'')]?.currency||String(input.currency||''),scheduleKind=String(input.scheduleKind||'');
 if(NETWORKS[network]?.currency&&input.currency&&input.currency!==currency)throw fail('Currency cannot be changed independently of the selected provider market',409);
 const walletAccountId=NETWORKS[network]&&!NETWORKS[network].currency?objectId(input.walletAccountId):null;
 if(!SCHEDULE_KINDS.includes(scheduleKind))throw fail('Choose whether this is a customer network fee or agent commission.');
 if(!input.branchId)throw fail('Choose the branch whose agent accounts use this commission schedule');
 const branchId=objectId(input.branchId);
 const evidenceReference=input.evidenceReference;
 if(typeof evidenceReference!=='string'||evidenceReference.trim().length<12||evidenceReference.trim().length>350||/[\u0000-\u001f\u007f]/.test(evidenceReference))throw fail('Provide a tariff provider document, agreement or statement reference (12–350 characters)');
 const date=(value,label)=>{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))throw fail('Enter a valid '+label+' (YYYY-MM-DD)');
  const parsed=new Date(value+'T00:00:00.000Z');
  if(!Number.isFinite(parsed.valueOf())||parsed.toISOString().slice(0,10)!==value)throw fail('Invalid '+label);
  return parsed;
 };
 const effectiveFrom=date(input.effectiveFrom,'effective date');
 const expiresAt=input.expiresAt?date(input.expiresAt,'expiry date'):null;
 if(expiresAt&&expiresAt<=effectiveFrom)throw fail('Expiry must follow the effective date');
 const tiers=parseLines(input.bands);
 validateTariff({network,operation,currency,status:'draft',tiers});
 // Reject impossible cross-network currency before persisting.
 if(!NETWORKS[network]||(NETWORKS[network].currency&&NETWORKS[network].currency!==currency))throw fail('Choose the correct provider market and currency');
 return {network,operation,scheduleKind,currency,branchId,...(walletAccountId?{walletAccountId}:{}),effectiveFrom,expiresAt,evidenceReference:evidenceReference.trim(),tiers};
}
async function read(conn,tenant,actor){
 const auth=await treasury.access(conn,tenant,actor,{permission:'treasury.view',sourceType:'mobile_money'});
 const filter={tenantId:auth.tenant._id};
 if(!['Tenant Owner','Auditor'].includes(auth.actor.role))filter.branchId=objectId(String(auth.actor.branchId));
 const rows=await model(conn).find(filter).sort({createdAt:-1}).limit(300).lean();
 return rows;
}
async function propose(conn,tenant,actor,input,{ownerDirect=false,previousId=null}={}){
 const details=validateInput(input);
 await ensure(conn);
 const session=await conn.startSession();
 try{
  let output;
  await session.withTransaction(async()=>{
   const auth=await treasury.access(conn,tenant,actor,{permission:'treasury.observe',sourceType:'mobile_money',session,fence:true});
   if(!['Tenant Owner','Mobile Money Operator'].includes(auth.actor.role))throw fail('Only authorized agent operators may propose rate sheets',403);
   if(ownerDirect)requireOwnerActivation(auth);
   if(auth.actor.role==='Mobile Money Operator'&&String(details.branchId)!==String(auth.actor.branchId))throw fail('Rate sheets must belong to your assigned branch',403);
   if(details.branchId){
    const branch=await branchModel(conn).findOne({_id:details.branchId,status:'active'}).session(session).lean();
    if(!branch||!require('../services/branchCurrency.service').supports(branch,details.currency))throw fail('Choose an active branch that supports this currency',409);
   }
   if(details.walletAccountId){
    // An ambiguous provider name is not a market. The existing, reviewed branch
    // wallet supplies the allowed currency; no operator-entered currency is trusted.
    const wallet=await require('../treasury/models').models(conn).account.findOne({
      _id:details.walletAccountId,tenantId:auth.tenant._id,branchId:details.branchId,
      network:details.network,currency:details.currency,kind:'wallet',status:'active',
      openingApprovedAt:{$ne:null},reconciliationState:'matched'
    }).session(session).lean();
    if(!wallet)throw fail('Choose an active, independently reconciled wallet for this provider market and currency',409);
   }
   const scope={tenantId:auth.tenant._id,branchId:details.branchId,network:details.network,currency:details.currency,operation:details.operation,scheduleKind:details.scheduleKind};
   if(previousId&&!await model(conn).exists({_id:previousId,...scope,status:'approved'}).session(session))
    throw fail('The active sheet changed. Reload before saving its next version.',409);
   // A duplicate draft must be reviewed or retired, never silently overwritten.
   const pending=await model(conn).findOne({...scope,status:'draft'}).session(session).lean();
   if(pending)throw fail('A draft schedule exists for this network and branch. Review it before submitting another.',409);
   const last=await model(conn).findOne(scope).sort({version:-1}).session(session).lean();
   const {walletAccountId:marketWalletId,...storedDetails}=details;
   [output]=await model(conn).create([{...scope,...storedDetails,version:(last?.version||0)+1,status:'draft',createdBy:auth.actor.id}],{session});
   await auditEventModel(conn).create([{actorId:auth.actor.id,action:'mobile_money.tariff.proposed',targetId:output._id,metadata:{network:details.network,operation:details.operation,currency:details.currency,scheduleKind:details.scheduleKind,version:output.version,evidenceReference:details.evidenceReference,branchId:String(details.branchId||'')}}],{session});
   if(ownerDirect)output=await activate(conn,session,auth,output,{ownerDirect:true});
  });
  return output;
 }catch(e){if(e.code===11000)throw fail('The schedule changed concurrently. Reload and try again.',409);throw e;}finally{await session.endSession();}
}
async function revise(conn,tenant,actor,id,input,{ownerDirect=false}={}){
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['bands','evidenceReference','revision','_csrf'].includes(k)))throw fail('Unrecognized tariff edit');
 const expected=Number(input.revision);
 if(!/^(?:0|[1-9][0-9]{0,8})$/.test(String(input.revision))||!Number.isSafeInteger(expected))throw fail('Invalid tariff revision. Reload the sheet.',409);
 const tiers=parseLines(input.bands);
 const evidenceReference=input.evidenceReference;
 if(typeof evidenceReference!=='string'||evidenceReference.trim().length<12||evidenceReference.trim().length>350||/[\u0000-\u001f\u007f]/.test(evidenceReference))throw fail('Provide a valid provider document reference');
 const session=await conn.startSession();
 try{
  let output;
  await session.withTransaction(async()=>{
   const auth=await treasury.access(conn,tenant,actor,{permission:'treasury.observe',sourceType:'mobile_money',session,fence:true});
   if(!['Tenant Owner','Mobile Money Operator'].includes(auth.actor.role))throw fail('Only authorized agent operators may revise rate sheets',403);
   if(ownerDirect)requireOwnerActivation(auth);
   const prior=await model(conn).findOne({_id:objectId(id),tenantId:auth.tenant._id,status:'draft',revision:expected}).session(session).lean();
   if(!prior)throw fail('Draft changed or was already approved. Reload the page.',409);
   if(auth.actor.role==='Mobile Money Operator'&&
     (String(prior.branchId)!==String(auth.actor.branchId)||String(prior.createdBy)!==auth.actor.id))
     throw fail('Only the original agent may edit their branch draft',403);
   validateTariff({network:prior.network,currency:prior.currency,operation:prior.operation,status:'draft',tiers});
   output=await model(conn).findOneAndUpdate({_id:prior._id,tenantId:auth.tenant._id,status:'draft',revision:expected},
    {$set:{tiers,evidenceReference:evidenceReference.trim()},$inc:{revision:1}},{session,new:true,runValidators:true}).lean();
   if(!output)throw fail('Draft changed while saving. Reload.',409);
   await auditEventModel(conn).create([{actorId:auth.actor.id,action:'mobile_money.tariff.revised',targetId:prior._id,
    metadata:{network:prior.network,operation:prior.operation,currency:prior.currency,scheduleKind:prior.scheduleKind,version:prior.version,revision:output.revision}}],{session});
   if(ownerDirect)output=await activate(conn,session,auth,output,{ownerDirect:true});
  });
  return output;
 }finally{await session.endSession();}
}
// A revision always creates a new version, preserving existing snapshots.
async function proposeRevision(conn,tenant,actor,id,input,{ownerDirect=false}={}){
 if(!input||typeof input!=='object'||Array.isArray(input)||
   Object.keys(input).some(key=>!['bands','evidenceReference','effectiveFrom','expiresAt','walletAccountId','_csrf'].includes(key)))
  throw fail('Unrecognized tariff revision');
 const auth=await treasury.access(conn,tenant,actor,{permission:'treasury.observe',sourceType:'mobile_money'});
 if(!['Tenant Owner','Mobile Money Operator'].includes(auth.actor.role))throw fail('Only authorized agents may revise sheets',403);
 const previous=await model(conn).findOne({_id:objectId(id),tenantId:auth.tenant._id,status:'approved'}).lean();
 if(!previous)throw fail('Active approved sheet not found',404);
 if(auth.actor.role==='Mobile Money Operator'&&String(previous.branchId)!==String(auth.actor.branchId))
  throw fail('Rate sheets belong to your assigned branch',403);
 return propose(conn,tenant,actor,{
  network:previous.network,operation:previous.operation,scheduleKind:previous.scheduleKind,
  currency:previous.currency,branchId:String(previous.branchId),
  ...(input.walletAccountId?{walletAccountId:input.walletAccountId}:{}),
  effectiveFrom:input.effectiveFrom,expiresAt:input.expiresAt||'',
  bands:input.bands,evidenceReference:input.evidenceReference
 },{ownerDirect,previousId:previous._id});
}
function requireOwnerActivation(auth){
 if(auth.actor.role!=='Tenant Owner'||!hasPermission(auth.actor,'treasury.review'))
  throw fail('Only the tenant owner can activate a rate sheet directly',403);
}
async function activate(conn,session,auth,prior,{ownerDirect=false}={}){
 const Model=model(conn),now=new Date();
 validateTariff({network:prior.network,operation:prior.operation,currency:prior.currency,status:'draft',tiers:prior.tiers});
 const branch=await branchModel(conn).findOne({_id:prior.branchId,status:'active'}).session(session).lean();
 if(!branch||!require('../services/branchCurrency.service').supports(branch,prior.currency))
  throw fail('An active branch that supports this currency is required for tariff activation',409);
 const scope={tenantId:auth.tenant._id,branchId:prior.branchId,network:prior.network,operation:prior.operation,
  currency:prior.currency,scheduleKind:prior.scheduleKind,status:'approved'};
 const other=await Model.findOne({...scope,_id:{$ne:prior._id}}).session(session).lean();
 if(other){
  const currentDay=businessTime.localDay(now,businessTime.forBranch(branch));
  if(prior.effectiveFrom.toISOString().slice(0,10)>currentDay)
   throw fail('A replacement cannot take effect before its stated local effective date. Activate it on that date.',409);
  const replaced=await Model.updateOne({_id:other._id,tenantId:auth.tenant._id,status:'approved',revision:other.revision},
   {$set:{status:'retired',retiredAt:now,retiredBy:auth.actor.id},$inc:{revision:1}},{session});
  if(replaced.modifiedCount!==1)throw fail('The existing rate sheet changed. Reload before activating.',409);
  await auditEventModel(conn).create([{actorId:auth.actor.id,action:'mobile_money.tariff.superseded',targetId:other._id,
   metadata:{replacedBy:String(prior._id),version:other.version,newVersion:prior.version}}],{session});
 }
 const activated=await Model.findOneAndUpdate({_id:prior._id,tenantId:auth.tenant._id,status:'draft',revision:prior.revision},
  {$set:{status:'approved',approvedAt:now,approvedBy:auth.actor.id},$inc:{revision:1}},{session,new:true,runValidators:true}).lean();
 if(!activated)throw fail('The tariff changed. Reload before activating.',409);
 await auditEventModel(conn).create([{actorId:auth.actor.id,action:'mobile_money.tariff.approved',targetId:prior._id,
  metadata:{network:prior.network,currency:prior.currency,operation:prior.operation,version:prior.version,
   ...(ownerDirect?{ownerAuthorization:true}:{})}}],{session});
 return activated;
}
async function decide(conn,tenant,actor,id,decision,{ownerDirect=false}={}){
 if(!['approve','retire'].includes(decision))throw fail('Choose a valid tariff decision');
 await ensure(conn);
 const session=await conn.startSession();
 try{
  let output;
  await session.withTransaction(async()=>{
   const auth=await treasury.access(conn,tenant,actor,{permission:'treasury.review',sourceType:'mobile_money',session,fence:true});
   if(!['Tenant Owner','Reconciliation Officer'].includes(auth.actor.role))throw fail('Independent tariff reviewer required',403);
   if(ownerDirect)requireOwnerActivation(auth);
   const prior=await model(conn).findOne({_id:objectId(id),tenantId:auth.tenant._id}).session(session).lean();
   if(!prior)throw fail('Tariff not found',404);
   if(auth.actor.role!=='Tenant Owner'&&String(prior.branchId||'')!==String(auth.actor.branchId||''))throw fail('Reviewer belongs to a different branch',403);
   if(String(prior.createdBy)===auth.actor.id&&!ownerDirect&&!(decision==='retire'&&prior.sourceKind==='published_reference'&&auth.actor.role==='Tenant Owner'))
    throw fail('The proposer cannot approve their own custom rates or retire their own reviewed sheet',403);
   if(decision==='approve'&&prior.status!=='draft'||decision==='retire'&&prior.status!=='approved')throw fail('Tariff already processed or wrong status',409);
   if(decision==='approve'){
    output=await activate(conn,session,auth,prior,{ownerDirect});
    return;
   }
   const updates={status:'retired',retiredAt:new Date(),retiredBy:auth.actor.id};
   output=await model(conn).findOneAndUpdate({_id:prior._id,tenantId:auth.tenant._id,status:prior.status,revision:prior.revision},{$set:updates,$inc:{revision:1}},{session,new:true,runValidators:true}).lean();
   if(!output)throw fail('The tariff changed. Reload it before reviewing.',409);
   await auditEventModel(conn).create([{actorId:auth.actor.id,action:'mobile_money.tariff.retired',targetId:prior._id,metadata:{network:prior.network,currency:prior.currency,operation:prior.operation,version:prior.version}}],{session});
  });
  return output;
 }finally{await session.endSession();}
}
// Owner authorization of checked-in provider tables is NOT a provider payout or
// a customer fee collection. No teller retypes rates; two operations activate atomically.
async function activatePublished(conn,tenant,actor,branch,input){
 if(!input||typeof input!=='object'||Array.isArray(input)||
   Object.keys(input).some(key=>!['network','scheduleKind','_csrf'].includes(key)))
  throw fail('Only the provider and the sheet type may be selected');
 if(!branch?._id)throw fail('Assign an active operating branch before using provider rates',409);
 const {templates}=require('./publishedRateActivation');
 const rateSheets=templates(String(input.network||''),String(input.scheduleKind||''));
 await ensure(conn);
 const session=await conn.startSession();
 try{
  let activated=0,alreadyActive=0;
  await session.withTransaction(async()=>{
   const auth=await treasury.access(conn,tenant,actor,{permission:'treasury.review',sourceType:'mobile_money',session,fence:true});
   if(auth.actor.role!=='Tenant Owner')throw fail('Only the tenant owner can authorize published provider reference rates',403);
   const activeBranch=await branchModel(conn).findOne({_id:branch._id,status:'active'}).session(session).lean();
   if(!activeBranch||!require('../services/branchCurrency.service').supports(activeBranch,'UGX'))
    throw fail('An active Uganda-shilling operating branch is required',409);
   const now=new Date(),effectiveDay=businessTime.localDay(now,businessTime.forBranch(activeBranch));
   for(const tpl of rateSheets){
    const scope={tenantId:auth.tenant._id,branchId:activeBranch._id,
     network:tpl.network,currency:tpl.currency,operation:tpl.operation,scheduleKind:tpl.scheduleKind};
    const prior=await model(conn).findOne({...scope,status:{$in:['draft','approved']}}).session(session).lean();
    if(prior?.status==='approved'){alreadyActive++;continue;}
    if(prior?.status==='draft')
     throw fail('An existing draft already covers '+tpl.network+' '+tpl.operation+'. Review the draft; do not create a duplicate.',409);
    const last=await model(conn).findOne(scope).sort({version:-1}).session(session).lean();
    const [created]=await model(conn).create([{
     ...scope,version:(last?.version||0)+1,status:'approved',
     tiers:tpl.tiers,evidenceReference:tpl.sourceUrl+' (checked '+tpl.checkedOn+')',
     sourceKind:'published_reference',sourceUrl:tpl.sourceUrl,sourceCheckedOn:tpl.checkedOn,
     providerConfirmed:false,effectiveFrom:new Date(effectiveDay+'T00:00:00.000Z'),
     createdBy:auth.actor.id,approvedBy:auth.actor.id,approvedAt:now,revision:1
    }],{session});
    await auditEventModel(conn).create([{
     actorId:auth.actor.id,action:'mobile_money.tariff.published_reference_activated',
     targetId:created._id,metadata:{tenantId:String(auth.tenant._id),branchId:String(activeBranch._id),
      network:tpl.network,currency:tpl.currency,scheduleKind:tpl.scheduleKind,operation:tpl.operation,
      sourceUrl:tpl.sourceUrl,sourceCheckedOn:tpl.checkedOn,providerConfirmed:false,
      nonPostingEstimate:true,ownerAuthorization:true}
    }],{session});
    activated++;
   }
  });
  return {activated,alreadyActive,network:rateSheets[0].network,scheduleKind:rateSheets[0].scheduleKind};
 }catch(e){
  if(e.code===11000)throw fail('A rate sheet was activated concurrently. Reload the page.',409);
  throw e;
 }finally{await session.endSession();}
}
async function transactionEstimates(conn,tenant,branch,{network,currency,operation,amountMinor,at=new Date(),session=null}){
 const timestamp=new Date(at);
 if(!Number.isFinite(timestamp.getTime()))throw fail('Invalid operation date');
 const result={agentCommissionEstimate:null,customerNetworkFeeEstimate:null};
 for(const scheduleKind of ['agent_commission','customer_network_fee']){
  const query=model(conn).findOne({
   tenantId:tenant._id,branchId:branch._id,network,currency,operation,scheduleKind,
   status:'approved',approvedAt:{$ne:null,$lte:timestamp}
  }).sort({version:-1});
  if(session)query.session(session);
  const rule=await query.lean();
  if(!rule)continue;
  // The sheet's YYYY-MM-DD fields describe local business dates, not UTC
  // instants. Compare their date keys against the branch's local transaction
  // date; otherwise early local-morning transactions miss an effective sheet.
  const localDate=businessTime.localDay(timestamp,businessTime.forBranch(branch));
  if(rule.effectiveFrom?.toISOString().slice(0,10)>localDate||
    (rule.expiresAt&&rule.expiresAt.toISOString().slice(0,10)<=localDate))continue;
  const quoted=preview(rule,String(amountMinor));
  if(quoted.status==='no_matching_band')continue;
  const amount=scheduleKind==='agent_commission'?quoted.grossCommissionEstimateMinor:quoted.customerNetworkChargeEstimateMinor;
  if(amount===undefined||amount===null)continue;
  const snapshot={scheduleId:rule._id,version:rule.version,scheduleKind,network,operation,currency,
   amountMinor:String(amount),quotedAt:timestamp,status:'estimated_not_received'};
  result[scheduleKind==='agent_commission'?'agentCommissionEstimate':'customerNetworkFeeEstimate']=snapshot;
 }
 return result;
}
function preview(schedule,amountMinor){
 const calculated=quote({network:schedule.network,currency:schedule.currency,operation:schedule.operation,status:'draft',
   providerEvidence:schedule.evidenceReference,effectiveFrom:schedule.effectiveFrom,tiers:schedule.tiers},amountMinor);
 if(schedule.scheduleKind==='customer_network_fee'){
  const {grossCommissionEstimateMinor,...safe}=calculated;
  return {...safe,customerNetworkChargeEstimateMinor:grossCommissionEstimateMinor??null};
 }
 return calculated;
}
module.exports={parseLines,serializeLines,validateInput,read,propose,proposeRevision,revise,decide,activatePublished,preview,transactionEstimates};
