'use strict';
// Server-only module authorization. Never trust a session's module/branch snapshot
// for writes: refetch and fence persisted actor + tenant inside transactions.
const mongoose=require('mongoose');
const Tenant=require('../../platform/models/Tenant');
const core=require('../models');
const {tenantDbNameFromSlug}=require('../../config/tenantDatabaseName');
const {permissionsFor,requiresTenantMfa}=require('../../config/roles');
const {hasModuleForUser,hasPermission}=require('../services/moduleAccess.service');
const {resolveTransactionBranch}=require('../services/transactionBranch.service');
const branchView=require('../services/branchView.service');
const treasury=require('../treasury/service');
const {currencyLabel}=require('../../config/currencies');
const {selectCurrencyAccount,withOpenCashDrawers}=require('../services/currencyFundsSelection.service');
const crypto=require('node:crypto');
const OID=/^[a-f0-9]{24}$/i;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function fail(message,status=400){return Object.assign(new Error(message),{status});}
function oid(value,label='record'){if(!OID.test(String(value||'')))throw fail('Invalid '+label,400);return new mongoose.Types.ObjectId(String(value));}
function clean(value,label='field',min=0,max=120){if(typeof value!=='string'||value.trim().length<min||value.trim().length>max||/[<>\u0000-\u001f\u007f]/.test(value))throw fail('Invalid '+label);return value.trim();}
function uuid(value){if(!UUID.test(String(value||'')))throw fail('Reload the form to obtain a fresh transaction reference',409);return value.toLowerCase();}
function amount(value,currency){const n=treasury.major(String(value||''),currency);if(n<=0n||n>999999999999999n)throw fail('Choose an amount greater than zero and within the supported range');return n;}
const d=value=>mongoose.Types.Decimal128.fromString(String(value));
function hash(value){return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');}
async function access(conn,tenant,actor,moduleKey,permission,session=null){
 if(!tenant?.slug||conn?.name!==tenantDbNameFromSlug(tenant.slug)||tenant.dbName!==conn.name)throw fail('Tenant database context mismatch',403);
 const tf={_id:oid(tenant._id,'workspace'),dbName:conn.name,slug:tenant.slug,status:{$in:['active','trial']}};
 const current=session?await Tenant.findOneAndUpdate(tf,{$inc:{__v:1}},{session,new:true}).lean():await Tenant.findOne(tf).lean();
 if(!current)throw fail('Workspace is unavailable',403);
 const uf={_id:oid(actor?.id,'operator'),status:'active'};
 if(session){
   if(actor.authVersion!==undefined&&Number.isSafeInteger(actor.authVersion))uf.authVersion=actor.authVersion===0?{$in:[0,null]}:actor.authVersion;
   if(actor.role)uf.role=actor.role;
 }
 const person=session?await core.tenantUserModel(conn).findOneAndUpdate(uf,{$inc:{__v:1}},{session,new:true}).lean():await core.tenantUserModel(conn).findOne(uf).lean();
 if(!person)throw fail('Staff access changed. Sign in and retry.',403);
 const trusted={id:String(person._id),role:person.role,name:person.name,authVersion:person.authVersion||0,
  branchId:person.branchId||null,transactionBranchId:actor.transactionBranchId||null,
  permissions:permissionsFor(person.role),allowedModules:Array.isArray(person.allowedModules)?person.allowedModules:[]};
 if(!hasModuleForUser(current,trusted,moduleKey)||!hasPermission(trusted,permission))throw fail('Module access or role permission required',403);
 if(require('../../config/mfaPolicy').enabled()&&requiresTenantMfa(person.role)&&!person.mfaEnabledAt)throw fail('Authenticator enrollment required for financial operations',403);
 if(person.role!=='Tenant Owner'&&person.role!=='Auditor'){
   if(!OID.test(String(person.branchId||'')))throw fail('Assigned operating branch required',403);
   const active=await core.branchModel(conn).exists({_id:oid(person.branchId),status:'active'}).session(session);
   if(!active)throw fail('Assigned branch is inactive',403);
 }
 const reading=!session&&permission===moduleKey+'.view';
 return {actor:reading?branchView.withReadView(trusted,actor):trusted,tenant:current};
}
function scope(actor){return branchView.canViewBranches(actor)?branchView.readScope(actor):{branchId:oid(actor.branchId,'branch')};}
function productScope(actor,operatingBranchId){
 return actor.role==='Tenant Owner'&&operatingBranchId?{branchId:oid(operatingBranchId,'branch')}:scope(actor);
}
async function operatingBranch(conn,actor,input={},session=null){
 const branch=await resolveTransactionBranch(conn,actor,input);
 if(session){
  const current=await core.branchModel(conn).findOneAndUpdate({_id:branch._id,status:'active'},{$inc:{revision:1}},{session,new:true}).lean();
  if(!current)throw fail('Operating branch changed',409);
  return current;
 }
 return branch;
}
const fundKinds=['cash','wallet','bank'];
function fundInput(input,label){
 const requested=input.accountId?oid(input.accountId,label):null;
 const expected=input.expectedCurrencyAccountId?oid(input.expectedCurrencyAccountId,label):null;
 if(requested&&expected&&!requested.equals(expected))throw fail('The funds account changed. Reload before recording.',409);
 return {requested,expected,confirmed:Object.hasOwn(input,'expectedCurrencyAccountId')};
}
function replayAccount(selection,record){
 return selection.requested||selection.expected||(selection.confirmed?null:record.accountId);
}
async function fundsChoices(conn,tenant,actor,moduleKey,branchId,currencies,session=null){
 if(!currencies.length)return [];
 const options={session,currency:currencies.length===1?currencies[0]:null};
 const candidates=await require('../services/fundedOperations.service').availableAccounts(conn,tenant,actor,branchId,moduleKey,options);
 const ready=await withOpenCashDrawers(conn,actor,branchId,candidates,session);
 return currencies.map(currency=>{
  const {status,account}=selectCurrencyAccount(ready,{currency,actorId:actor.id,kinds:fundKinds});
  const label=currencyLabel(currency);
  const message=status==='ambiguous'?`Set a default ${label} account in Money accounts.`:
   `No ready ${label} account. Check Money accounts or open Cash Day for that currency.`;
  return {currency,accountId:account?String(account._id):'',name:account?.name||'',message};
 });
}
async function funds(conn,authorization,moduleKey,selection,branchId,currency,session){
 let accountId=selection.requested;
 if(!accountId){
  const [choice]=await fundsChoices(conn,authorization.tenant,authorization.actor,moduleKey,branchId,[currency],session);
  if(!choice.accountId)throw fail(choice.message,409);
  if(selection.confirmed&&String(selection.expected||'')!==choice.accountId)
   throw fail('The funds account changed. Reload before recording.',409);
  accountId=choice.accountId;
 }
 const a=await treasury.loadAccount(conn,authorization,accountId,{session,fence:true,paymentSource:moduleKey});
 if(String(a.branchId)!==String(branchId)||a.currency!==currency||!fundKinds.includes(a.kind))
  throw fail('Select a real cash, bank or provider wallet in the correct branch and currency',409);
 if(a.status!=='active'||!a.openingApprovedAt||a.openingBalanceMinor===null||a.reconciliationState!=='matched')
  throw fail('The selected funding account requires an approved, matched opening balance',409);
 return a;
}
async function audit(conn,session,actor,targetId,action,metadata={}){
 await core.auditEventModel(conn).create([{action,actorId:oid(actor.id),targetId:oid(targetId),metadata}],{session});
}
async function transact(conn,fn){
 const session=await conn.startSession();
 try{let value;await session.withTransaction(async()=>{value=await fn(session);},{readConcern:{level:'snapshot'}});return value;}
 finally{await session.endSession();}
}
module.exports={fail,oid,clean,uuid,amount,d,hash,access,scope,productScope,operatingBranch,fundInput,replayAccount,fundsChoices,funds,audit,transact};
