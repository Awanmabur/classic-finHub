'use strict';
// Read-only financial overview. This deliberately distinguishes recorded cash/
// float/assets from paid-in capital, and posted net income from FX trading P&L.
// No foreign currencies are summed or translated without a cost basis.
const {Types}=require('mongoose');
const models=require('../models');
const {models:fundsModels}=require('../treasury/models');
const {currencyCodes}=require('../../config/currencies');
const {hasPermission,hasModuleForUser}=require('./moduleAccess.service');
const businessTime=require('../../utils/businessTime');
const format=require('./mobileMoney.service').formatMoneyMinor;
const OID=/^[a-f0-9]{24}$/i;
const ASSET_KINDS=['cash','wallet','bank','forex_stock'];
const MODULES=['mobile_money','forex','banking','money_transfer','expenses'];
function groupMoney(rows,key,sign=1n){
 const groups=new Map();
 for(const row of rows){
  const currency=String(row.currency||'');
  if(!currencyCodes.includes(currency))continue;
  const amount=BigInt(String(row[key]??'0'))*sign;
  groups.set(currency,(groups.get(currency)||0n)+amount);
 }
 return groups;
}
function rowsOf(map){
 return [...map].sort(([a],[b])=>a.localeCompare(b))
  .map(([currency,amount])=>({currency,amountMinor:String(amount),formatted:format(amount,currency)}));
}
function branchScope(user,options={}){
 const view=options.viewBranchId;
 if(['Tenant Owner','Auditor'].includes(user.role)&&view==='all')return {};
 const branch=options.viewBranch?._id||options.operationBranch?._id||user.branchId;
 if(!OID.test(String(branch||'')))return null;
 if(!['Tenant Owner','Auditor'].includes(user.role)&&String(branch)!==String(user.branchId))return null;
 return {branchId:new Types.ObjectId(String(branch))};
}
function canViewFinancialOverview(user){
 // Confidential capital and earnings cannot leak through dashboards to staff
 // lacking Treasury/financial permissions.
 return hasPermission(user,'treasury.view')&&['Tenant Owner','Branch Manager','Reconciliation Officer','Auditor'].includes(user.role);
}
async function overview(conn,tenant,user,options={}){
 if(!canViewFinancialOverview(user))
  return {available:false,reason:'Financial totals are available to authorized financial supervisors'};
 const scope=branchScope(user,options);
 if(scope===null)return {available:false,reason:'Choose an operating branch'};
 const assignedOnly=options.scopeToAssignedModules&&user.role!=='Tenant Owner';
 const hasSource=key=>hasModuleForUser(tenant,user,key)&&hasPermission(user,key+'.view');
 const assignedAssets=assignedOnly?[...MODULES,'loans','airtime'].filter(hasSource):[];
 if(assignedOnly&&!assignedAssets.length)return {available:false};
 const Account=fundsModels(conn).account;
 const includeModuleDetails=options.includeModuleDetails!==false;
 const includeEarnings=options.includeEarnings!==false;
 const fields='currency kind moduleKey bookBalanceMinor'+(options.includeAccounts?' name branchId network status':'');
 const [assets,recognized,moduleEarnings]=await Promise.all([
  Account.find({tenantId:tenant._id,...scope,kind:{$in:ASSET_KINDS},
   ...(assignedOnly?{moduleKey:{$in:['shared',...assignedAssets]}}:{}),
   status:{$in:['active','held']},openingBalanceMinor:{$ne:null}})
   .select(fields).limit(1001).lean(),
  includeEarnings&&!assignedOnly?postedEarnings(conn,scope,options):null,
  includeEarnings&&(includeModuleDetails||assignedOnly)?
   postedEarningsByModule(conn,tenant,scope,assignedOnly?{...options,sourceModules:MODULES.filter(hasSource)}:options):[]
 ]);
 if(assets.length>1000)return {available:false,reason:'Too many capital accounts for one overview. Select a branch.'};
 const visibleAssets=assets.filter(account=>account.moduleKey==='shared'||['Tenant Owner','Auditor'].includes(user.role)||hasModuleForUser(tenant,user,account.moduleKey));
 const assetMap=groupMoney(visibleAssets,'bookBalanceMinor');
 const byModule=new Map();
 for(const account of includeModuleDetails?visibleAssets:[]){
  const key=account.moduleKey||'shared',currency=account.currency;
  if(!byModule.has(key))byModule.set(key,new Map());
  const m=byModule.get(key);
  m.set(currency,(m.get(currency)||0n)+BigInt(String(account.bookBalanceMinor)));
 }
 const earnings=recognized||Object.fromEntries(['income','expenses','net'].map(key=>[
  key,rowsOf(groupMoney(moduleEarnings.flatMap(module=>module[key]),'amountMinor'))
 ]));
 return {available:true,periodLabel:options.from&&options.to?`${options.from} to ${options.to}`:'today',
  bookAssets:rowsOf(assetMap),
  byModule:[...byModule].sort(([a],[b])=>a.localeCompare(b))
    .map(([moduleKey,totals])=>({moduleKey,totals:rowsOf(totals)})),
  ...(options.includeAccounts?{
   bookCash:rowsOf(groupMoney(visibleAssets.filter(account=>account.kind==='cash'),'bookBalanceMinor')),
   bookFloat:rowsOf(groupMoney(visibleAssets.filter(account=>account.kind==='wallet'),'bookBalanceMinor')),
   accounts:visibleAssets.map(account=>({
    name:account.name,branchId:String(account.branchId),kind:account.kind,network:account.network,status:account.status,
    moduleKey:account.moduleKey||'shared',currency:account.currency,formatted:format(account.bookBalanceMinor,account.currency)
   })).sort((a,b)=>a.name.localeCompare(b.name)||a.currency.localeCompare(b.currency))
  }:{}),
  postedIncome:earnings.income,postedExpenses:earnings.expenses,postedNet:earnings.net,
  moduleEarnings:moduleEarnings.filter(entry=>['Tenant Owner','Auditor'].includes(user.role)||hasModuleForUser(tenant,user,entry.moduleKey)),
  // Never present spread or operating assets as realized profit/capital funding.
  forexProfit:{available:false,reason:'Cannot calculate realized Forex profit until purchase cost basis and disposal lots are recorded'},
  capitalDefinition:'Operating cash, float, bank and Forex stock book assets; not invested owner equity or verified provider balances',
  profitDefinition:'Posted net income (recognized income less posted expenses), excluding unmeasured Forex trading spread',
  mixedRegion:Boolean(options.suppressTodayVolumes)};
}
async function postedEarnings(conn,scope,options={}){
 const result={income:[],expenses:[],net:[]};
 if(options.suppressTodayVolumes)return result;
 const {$gte,$lt}=businessTime.dayBounds({from:options.from,to:options.to},options.timeZone||'UTC',366,options.now||new Date());
 const startEnd={$gte,$lt};
 const accountModel=models.ledgerAccountModel(conn);
 const postings=models.ledgerPostingModel(conn);
 const groups=await postings.aggregate([
  {$match:{...scope,createdAt:startEnd}},
  {$lookup:{from:accountModel.collection.name,localField:'accountId',foreignField:'_id',as:'bookAccount'}},
  {$unwind:'$bookAccount'},
  {$match:{'bookAccount.category':{$in:['income','expense']},
   $expr:{$and:[{$eq:['$bookAccount.branchId','$branchId']},{$eq:['$bookAccount.currency','$currency']}]}}},
  {$group:{_id:{currency:'$currency',category:'$bookAccount.category',side:'$side'},amount:{$sum:'$amountMinor'}}}
 ]).option({maxTimeMS:3500});
 const income=new Map(),expenses=new Map();
 for(const row of groups){
  if(!currencyCodes.includes(row._id.currency))continue;
  const map=row._id.category==='income'?income:expenses;
  const positive=row._id.category==='income'?(row._id.side==='credit'):(row._id.side==='debit');
  const delta=BigInt(String(row.amount))*(positive?1n:-1n);
  map.set(row._id.currency,(map.get(row._id.currency)||0n)+delta);
 }
 const net=new Map(income);
 for(const [currency,value] of expenses)net.set(currency,(net.get(currency)||0n)-value);
 result.income=rowsOf(income);result.expenses=rowsOf(expenses);result.net=rowsOf(net);
 return result;
}
// Journal-to-batch linkage attributes fee/expense postings to the underlying
// module. This is posted LEDGER contribution, not FX dealing profit or margin.
async function postedEarningsByModule(conn,tenant,scope,options={}){
 const sourceModules=options.sourceModules||MODULES;
 if(options.suppressTodayVolumes||!sourceModules.length)return [];
 const {$gte,$lt}=businessTime.dayBounds({from:options.from,to:options.to},options.timeZone||'UTC',366,options.now||new Date());
 const batches=await fundsModels(conn).batch.find({
  tenantId:tenant._id,...scope,sourceType:{$in:sourceModules},createdAt:{$gte,$lt}
 }).select('sourceType journalIds').limit(2001).maxTimeMS(2500).lean();
 if(batches.length>2000)throw new Error('TOO_MANY_FINANCIAL_BATCHES');
 const journalModules=new Map(),journalIds=[];
 for(const batch of batches){
  for(const journalId of batch.journalIds||[]){
   const key=String(journalId);
   if(journalModules.has(key)&&journalModules.get(key)!==batch.sourceType)
    throw new Error('UNEXPECTED_JOURNAL_REUSE');
   if(!journalModules.has(key))journalIds.push(journalId);
   journalModules.set(key,batch.sourceType);
  }
 }
 if(!journalIds.length)return [];
 const accounts=models.ledgerAccountModel(conn),Posting=models.ledgerPostingModel(conn);
 const postings=await Posting.aggregate([
  {$match:{journalId:{$in:journalIds},...scope}},
  {$lookup:{from:accounts.collection.name,localField:'accountId',foreignField:'_id',as:'ledgerAccount'}},
  {$unwind:'$ledgerAccount'},
  {$match:{'ledgerAccount.category':{$in:['income','expense']},
    $expr:{$and:[{$eq:['$ledgerAccount.branchId','$branchId']},{$eq:['$ledgerAccount.currency','$currency']}]}}},
  {$group:{_id:{journalId:'$journalId',currency:'$currency',category:'$ledgerAccount.category',side:'$side'},amount:{$sum:'$amountMinor'}}}
 ]).option({maxTimeMS:3500});
 const result=new Map();
 for(const row of postings){
  const moduleKey=journalModules.get(String(row._id.journalId)),currency=row._id.currency;
  if(!MODULES.includes(moduleKey)||!currencyCodes.includes(currency))continue;
  if(!result.has(moduleKey))result.set(moduleKey,{income:new Map(),expenses:new Map()});
  const category=row._id.category,map=result.get(moduleKey)[category==='income'?'income':'expenses'];
  const positive=category==='income'?row._id.side==='credit':row._id.side==='debit';
  const delta=BigInt(String(row.amount))*(positive?1n:-1n);
  map.set(currency,(map.get(currency)||0n)+delta);
 }
 return [...result].sort(([a],[b])=>a.localeCompare(b)).map(([moduleKey,row])=>{
  const net=new Map(row.income);
  for(const [currency,amount] of row.expenses)net.set(currency,(net.get(currency)||0n)-amount);
  return {moduleKey,income:rowsOf(row.income),expenses:rowsOf(row.expenses),net:rowsOf(net)};
 });
}
// Module pages always report their operating branch, not a silent tenant-wide
// mixture of branches or currencies. A failed optional summary must not block
// record entry or successful customer transactions.
function forexSaleResult(record){
 if(record.operation!=='sell'||(record.originModule||'forex')!=='forex'||record.originRecordId||
  !currencyCodes.includes(record.toCurrency))return null;
 const proceeds=String(record.targetMinor??''),cost=String(record.acquisitionCost?.amountMinor??'');
 if(!/^\d+$/.test(proceeds)||!/^\d+$/.test(cost))return null;
 const costMinor=BigInt(cost);
 if(costMinor===0n&&record.acquisitionCost.method!=='fifo')return null;
 const result=BigInt(proceeds)-costMinor;
 return {currency:record.toCurrency,amountMinor:String(result),formatted:format(result,record.toCurrency)};
}

async function postedForexActivity(conn,tenant,user,branch,period={}){
 const timeZone=period.timeZone||businessTime.forBranch(branch);
 const scope=branchScope(user,{operationBranch:branch,viewBranchId:period.viewBranchId,viewBranch:period.viewBranch});
 if(scope===null)return null;
 const canViewResult=canViewFinancialOverview(user);
 if(!canViewResult){
  if(!OID.test(String(user.id||'')))return null;
  scope.createdBy=new Types.ObjectId(String(user.id));
 }
 const {$gte,$lt}=businessTime.dayBounds({from:period.from,to:period.to},timeZone,366,period.now||new Date());
 // A corrected exchange keeps its original execution for audit. The linked
 // quote carries the current posting state and excludes reversed exchanges.
 const fields='operation fromCurrency toCurrency sourceMinor originModule originRecordId'+(canViewResult?' targetMinor acquisitionCost':'');
 const exchanges=await models.forexQuoteModel(conn).find({
  ...scope,status:'posted_manual',originModule:{$in:['forex',null]},originRecordId:null,
  manualExecutionId:{$type:'objectId'},manualPostedAt:{$gte,$lt}
 }).select(fields).limit(1001).maxTimeMS(3500).lean();
 if(exchanges.length>1000)return {limited:true,count:null,bought:[],sold:[],canViewResult};
 const bought=new Map(),sold=new Map(),profit=new Map();let count=0,unmeasuredSales=0;
 for(const snap of exchanges){
  if(!['buy','sell'].includes(snap.operation)||!currencyCodes.includes(snap.fromCurrency)||
   !currencyCodes.includes(snap.toCurrency))continue;
  const amount=String(snap.sourceMinor||'');
  if(!/^\d+$/.test(amount))continue;
  const target=snap.operation==='buy'?bought:sold;
  target.set(snap.fromCurrency,(target.get(snap.fromCurrency)||0n)+BigInt(amount));
  count++;
  if(canViewResult&&snap.operation==='sell'&&(snap.originModule||'forex')==='forex'&&!snap.originRecordId){
   const result=forexSaleResult(snap);
   if(result)profit.set(result.currency,(profit.get(result.currency)||0n)+BigInt(result.amountMinor));
   else unmeasuredSales++;
  }
 }
 return {limited:false,count,bought:rowsOf(bought),sold:rowsOf(sold),canViewResult,
  ...(canViewResult?{profit:rowsOf(profit),unmeasuredSales}:{})};
}
async function forexToday(req){
 try{
  return await postedForexActivity(req.tenantDb,req.tenant,req.user,req.operationBranch,{
   timeZone:await require('./reportTimeZone.service').forRequest(req),
   viewBranchId:req.viewBranchId,viewBranch:req.viewBranch
  });
 }catch(error){
  if(error.status===409)return {reason:'Select one branch to see today’s Forex activity in its local timezone.'};
  console.warn(JSON.stringify({event:'finance.forex_today_unavailable',code:String(error.code||error.name||'UNKNOWN').slice(0,80)}));
  return {reason:'Forex totals are temporarily unavailable.'};
 }
}
async function postedOriginFxActivity(conn,tenant,user,branch,period={}){
 if(!['banking','money_transfer'].includes(period.moduleKey))return null;
 if(!hasModuleForUser(tenant,user,'forex'))return null;
 const scope=branchScope(user,{operationBranch:branch,viewBranchId:period.viewBranchId,viewBranch:period.viewBranch});
 if(scope===null)return null;
 const {$gte,$lt}=businessTime.dayBounds({from:period.from,to:period.to},
  period.timeZone||businessTime.forBranch(branch),366,period.now||new Date());
 const rows=await models.forexQuoteModel(conn).find({...scope,originModule:period.moduleKey,
  originRecordId:{$type:'objectId'},status:'posted_manual',manualPostedAt:{$gte,$lt}}).select('operation fromCurrency sourceMinor')
  .limit(1001).maxTimeMS(3000).lean();
 if(rows.length>1000)return {limited:true,count:null,bought:[],sold:[]};
 const bought=new Map(),sold=new Map();
 for(const x of rows){
  if(!['buy','sell'].includes(x.operation)||!currencyCodes.includes(x.fromCurrency))continue;
  const amount=String(x.sourceMinor||'');
  if(!/^\d+$/.test(amount))continue;
  const map=x.operation==='buy'?bought:sold;
  map.set(x.fromCurrency,(map.get(x.fromCurrency)||0n)+BigInt(amount));
 }
 return {limited:false,count:rows.length,bought:rowsOf(bought),sold:rowsOf(sold)};
}
async function postedBankingInternalFxActivity(conn,tenant,user,branch,period={}){
 if(period.moduleKey!=='banking'||!hasModuleForUser(tenant,user,'accounts')||!hasModuleForUser(tenant,user,'forex'))return null;
 const scope=branchScope(user,{operationBranch:branch,viewBranchId:period.viewBranchId,viewBranch:period.viewBranch});
 if(scope===null)return null;
 const {$gte,$lt}=businessTime.dayBounds({from:period.from,to:period.to},
  period.timeZone||businessTime.forBranch(branch),366,period.now||new Date());
 const Model=require('../schemas/BankingInternalFx.schema').model(conn);
 const rows=await Model.find({...scope,tenantId:tenant._id,
  postedAt:{$gte,$lt}}).select('sourceCurrency destinationCurrency sourceAmountMinor destinationAmountMinor')
  .sort({postedAt:-1,_id:-1}).limit(1001).maxTimeMS(3000).lean();
 if(rows.length>1000)return {limited:true,count:null,source:[],destination:[]};
 const from=new Map(),to=new Map();
 for(const row of rows){
  const a=String(row.sourceAmountMinor),b=String(row.destinationAmountMinor);
  if(!currencyCodes.includes(row.sourceCurrency)||!currencyCodes.includes(row.destinationCurrency)||
   !/^\d+$/.test(a)||!/^\d+$/.test(b))continue;
  from.set(row.sourceCurrency,(from.get(row.sourceCurrency)||0n)+BigInt(a));
  to.set(row.destinationCurrency,(to.get(row.destinationCurrency)||0n)+BigInt(b));
 }
 return {limited:false,count:rows.length,source:rowsOf(from),destination:rowsOf(to)};
}
async function postedTransferPayoutFxActivity(conn,tenant,user,branch,period={}){
 if(period.moduleKey!=='money_transfer'||!hasModuleForUser(tenant,user,'forex'))return null;
 const scope=branchScope(user,{operationBranch:branch,viewBranchId:period.viewBranchId,viewBranch:period.viewBranch});
 if(scope===null)return null;
 const {$gte,$lt}=businessTime.dayBounds({from:period.from,to:period.to},period.timeZone||businessTime.forBranch(branch),366,period.now||new Date());
 const rows=await require('../funded/models').models(conn).execution.find({...scope,
  sourceType:'money_transfer',action:'transfer_payout',status:'posted_manual',
  payoutFx:{$ne:null},reviewedAt:{$gte,$lt}})
  .select('sourceSnapshot payoutFx').sort({reviewedAt:-1,_id:-1}).limit(1001).maxTimeMS(3000).lean();
 if(rows.length>1000)return {limited:true,count:null,sent:[],received:[]};
 const sent=new Map(),received=new Map();let count=0;
 for(const row of rows){
  const a=String(row.sourceSnapshot?.amountMinor||''),b=String(row.payoutFx?.payoutMinor||'');
  const sourceCurrency=row.sourceSnapshot?.currency,destination=row.payoutFx?.targetCurrency;
  if(!currencyCodes.includes(sourceCurrency)||!currencyCodes.includes(destination)||
    !/^\d+$/.test(a)||!/^\d+$/.test(b))continue;
  sent.set(sourceCurrency,(sent.get(sourceCurrency)||0n)+BigInt(a));
  received.set(destination,(received.get(destination)||0n)+BigInt(b));count++;
 }
 return {limited:false,count,sent:rowsOf(sent),received:rowsOf(received)};
}
async function moduleOverview(conn,tenant,user,branch,period={}){
 try{
  const result=await overview(conn,tenant,user,{
   operationBranch:branch,timeZone:period.timeZone||businessTime.forBranch(branch),
   from:period.from,to:period.to,
   viewBranchId:period.viewBranchId,viewBranch:period.viewBranch
  });
  if(result.available&&period.moduleKey==='forex')
   result.forexActivity=await postedForexActivity(conn,tenant,user,branch,period);
  if(result.available&&['banking','money_transfer'].includes(period.moduleKey))
   result.crossModuleFxActivity=await postedOriginFxActivity(conn,tenant,user,branch,period);
  if(result.available&&period.moduleKey==='banking')
   result.bankingInternalFxActivity=await postedBankingInternalFxActivity(conn,tenant,user,branch,period);
  if(result.available&&period.moduleKey==='money_transfer')
   result.transferPayoutFxActivity=await postedTransferPayoutFxActivity(conn,tenant,user,branch,period);
  return result;
 }catch(error){
  console.warn(JSON.stringify({event:'finance.module_overview_unavailable',code:String(error.code||error.name||'UNKNOWN').slice(0,80)}));
  return {available:false,reason:'Financial overview temporarily unavailable; core transactions remain available'};
 }
}
module.exports={ASSET_KINDS,MODULES,groupMoney,rowsOf,branchScope,canViewFinancialOverview,postedEarnings,postedEarningsByModule,forexSaleResult,postedForexActivity,forexToday,postedOriginFxActivity,postedBankingInternalFxActivity,postedTransferPayoutFxActivity,overview,moduleOverview};
