'use strict';
const routerFactory=require('express').Router;
const crypto=require('node:crypto');
const requirePermission=require('../../middleware/requirePermission');
const financial=require('../../platform/services/actionThrottle.service').financial;
const fx=require('../services/forex.service');
const branches=require('../services/branch.service');
const {hasPermission}=require('../services/moduleAccess.service');
const {flash}=require('../../utils/view');
const finance=require('../services/financeOverview.service');
module.exports=function routes({renderTenant}){
 const router=routerFactory();
 router.use(require('./operationWorkspace.routes')({renderTenant,moduleKey:'forex'}));
 async function available(req){return (await branches.list(req.tenant)).filter(b=>b.status==='active'&&
  (require('../services/branchView.service').canViewBranches(req.user)||String(b._id)===String(req.user.branchId)));}
 router.get('/',requirePermission('forex.view'),async(req,res,next)=>{
  try{
   if(req.query.rates==='retired')return res.redirect(303,'/tenant/forex/rates?rates=retired');
   const branchList=await available(req);
   const selectedId=String(req.operationBranch?._id || '');
   const selected=branchList.find(b=>String(b._id)===selectedId);
   const actor=require('../services/branchView.service').withoutReadView(req.user);
   const canQuote=fx.operator(req.user)&&hasPermission(req.user,'forex.quotes.create');
   const [formChoices,records,forexToday,cashAccounts]=await Promise.all([
    selected&&canQuote?fx.entryRateChoices(req.tenantDb,req.tenant,actor,selected):{rates:[],expiredPairs:[]},
    fx.listQuotes(req.tenantDb,req.tenant,req.user,{status:'posted_manual'}),
    finance.forexToday(req),
    selected&&canQuote?require('../services/fundedOperations.service').forexAccounts(req.tenantDb,req.tenant,actor,selected):[]
   ]);
   renderTenant(req,res,'forex/index','Forex','Buy and sell currencies and see today’s trading results.',{
    forexToday,canViewForexResult:req.user.role==='Tenant Owner',forexSaleResult:finance.forexSaleResult,
    cashAccounts:cashAccounts.filter(account=>account.kind==='cash'),
    branches:branchList,formRates:formChoices.rates,expiredPairs:formChoices.expiredPairs,records,
    selectedBranchId:selected?selectedId:null,
    currencyChoices:selected?require('../services/branchCurrency.service').options(selected):[],
    canPropose:fx.canSetRate(req.user),canQuote,
    idempotencyKey:crypto.randomUUID(),amountLabel:fx.amountLabel,
    rateDisplay:require('../services/forexRateUnits.service').display
   });
  }catch(e){next(e);}
 });
 router.post('/rates',requirePermission('forex.rate_manage'),financial,async(req,res,next)=>{
  try{
   const rate=await fx.proposeRate(req.tenantDb,req.tenant,req.user,req.body,{activate:true});
   flash(req,'good','Exchange rate saved and active.');
   require('../services/branchView.service').followRecord(req,rate);
   res.redirect(303,'/tenant/forex/rates');
  }catch(e){next(e);}
 });
 router.post('/rates/:id/retire',requirePermission('forex.rate_manage'),financial,async(req,res,next)=>{
  try{
   await fx.retireRate(req.tenantDb,req.tenant,req.user,req.params.id,req.body);
   flash(req,'good','Exchange rate retired.');
   res.redirect(303,'/tenant/forex/rates');
  }catch(e){next(e);}
 });
 router.post('/rates/:id/review',requirePermission('forex.rate_review'),financial,async(req,res,next)=>{
  try{await fx.decideRate(req.tenantDb,req.tenant,req.user,req.params.id,req.body);
   flash(req,'good','Rate decision saved.');res.redirect(303,'/tenant/forex/rates');
  }catch(e){next(e);}
 });
 router.post('/quotes',requirePermission('forex.quotes.create'),financial,async(req,res,next)=>{
  try{const result=await fx.createQuote(req.tenantDb,req.tenant,req.user,req.body);
   flash(req,'good',result.duplicate?'Identical quote returned; no duplicate created.':'Indicative quote saved. No currency has been exchanged.');
   require('../services/branchView.service').followRecord(req,result.quote);
   res.redirect(303,`/tenant/forex/${result.quote._id}`);
  }catch(e){next(e);}
 });
 router.post('/exchanges',requirePermission('forex.quotes.create'),financial,async(req,res,next)=>{
  try{
   const result=await require('../services/fundedOperations.service').recordForex(req.tenantDb,req.tenant,req.user,req.body);
   const receipt=require('../services/receiptPrint.service').funded(result);
   if(!receipt)flash(req,'good',result.duplicate?'This exchange is already posted.':'Forex exchange recorded in both cash drawers.');
   require('../services/branchView.service').followRecord(req,result.source);
   res.redirect(303,receipt||`/tenant/forex/${result.source._id}`);
  }catch(e){next(e);}
 });
 router.get('/history',requirePermission('forex.view'),async(req,res,next)=>{
  try{const records=await fx.listQuotes(req.tenantDb,req.tenant,req.user,{status:req.query.status||null,cursor:req.query.cursor||null});
   renderTenant(req,res,'forex/history','Forex Quote History','Internal quotations and review decisions; not settled currency exchange.',{
    records,status:req.query.status||'',amountLabel:fx.amountLabel
   });
  }catch(e){next(e);}
 });
 router.get('/:id',requirePermission('forex.view'),async(req,res,next)=>{
  try{const quote=await fx.detail(req.tenantDb,req.tenant,req.user,req.params.id);
   const pendingMovement=await require('../funded/models').models(req.tenantDb).execution.findOne({sourceType:'forex',sourceId:quote._id,status:'pending_review'}).select('_id createdBy').lean();
   const afterBalances=await require('../services/recordBalances.service').forRecord(req.tenantDb,req.tenant,req.user,'forex',quote);
   renderTenant(req,res,'forex/detail','Forex Quote','Saved quotation and exchange details.',{
    quote,afterBalances,amountLabel:fx.amountLabel,
    pendingMovementId:pendingMovement&&(req.user.role!=='Forex Operator'||String(pendingMovement.createdBy)===String(req.user.id))?pendingMovement._id:null,
    canRecordManual:!pendingMovement&&fx.operator(req.user)&&hasPermission(req.user,'forex.quotes.create')&&hasPermission(req.user,'treasury.view')&&
     (req.user.role==='Tenant Owner'||String(quote.createdBy)===String(req.user.id))&&String(req.operationBranch?._id||'')===String(quote.branchId)&&
     ['quoted','approved_pending_execution'].includes(quote.status)&&['buy','sell'].includes(quote.operation)&&new Date(quote.expiresAt)>new Date(),
    canCancel:quote.status==='quoted'&&(req.user.role==='Tenant Owner'||String(quote.createdBy)===String(req.user.id))
   });
  }catch(e){next(e);}
 });
 router.post('/:id/review',requirePermission('forex.quotes.review'),financial,async(req,res,next)=>{
  try{await fx.decideQuote(req.tenantDb,req.tenant,req.user,req.params.id,req.body);
   flash(req,'good','Independent quote decision recorded; no foreign exchange executed.');res.redirect(303,`/tenant/forex/${req.params.id}`);
  }catch(e){next(e);}
 });
 router.post('/:id/cancel',requirePermission('forex.view'),financial,async(req,res,next)=>{
  try{await fx.cancelQuote(req.tenantDb,req.tenant,req.user,req.params.id,req.body);
   flash(req,'good','Pending quote cancelled and audited.');res.redirect(303,`/tenant/forex/${req.params.id}`);
  }catch(e){next(e);}
 });
 return router;
};
