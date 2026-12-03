'use strict';
const routerFactory=require('express').Router;
const requirePermission=require('../../middleware/requirePermission');
const workspace=require('../services/operationWorkspace.service');
const reportTimeZone=require('../services/reportTimeZone.service');
const specs=Object.freeze({
 money_transfer:{recordTitle:'Money transfer record',reportTitle:'Transfer report summary',forms:[['/send','Send money / Generate PIN','']]},
 banking:{recordTitle:'Account movements',reportTitle:'Banking report summary',forms:[['/deposit','Deposit','deposit_request'],['/withdraw','Withdraw','withdrawal_request'],['/transfer','Account transfer','transfer_request']]},
 forex:{recordTitle:'Forex operation records',reportTitle:'Forex report summary',forms:[['/buy','Buy forex from customer','buy'],['/sell','Sell forex to customer','sell']]}
});
module.exports=function operationWorkspaceRoutes({renderTenant,moduleKey}){
 const router=routerFactory(),definition=workspace.definition(moduleKey),spec=specs[moduleKey];
 router.use(requirePermission(`${moduleKey}.view`));
 const render=async(req,res,next,view,title,options={})=>{
  try{
   const timeZone=await reportTimeZone.forRequest(req);
   const data=await workspace.report(req.tenantDb,req.tenant,req.user,moduleKey,req.query,timeZone);
   Object.assign(data,{basePath:`/tenant/${definition.path}`,title,...options});
   if(options.records)data.records=await workspace.records(req.tenantDb,req.tenant,req.user,moduleKey,req.query,timeZone);
   // Module summary pages have their own rendering route. Supply the same
   // real ledger-backed statistics as the module entry page, scoped to the
   // report period rather than a misleading unfiltered "today".
   try{
    data.financeOverview=await require('../services/financeOverview.service').moduleOverview(
     req.tenantDb,req.tenant,req.user,req.operationBranch,
     {moduleKey,from:data.filters.from,to:data.filters.to,timeZone,viewBranchId:req.viewBranchId,viewBranch:req.viewBranch}
    );
   }catch(overviewError){
    console.error('MODULE_REPORT_OVERVIEW_UNAVAILABLE',{moduleKey,requestId:req.id||null,error:overviewError.message});
    data.financeOverview={available:false,reason:'Financial overview temporarily unavailable; detailed report remains available'};
   }
   renderTenant(req,res,`${definition.path}/${view}`,title,'Filter and review records in your authorized workspace.',data);
  }catch(error){next(error);}
 };
 for(const [path,title,operation] of spec.forms){
  router.get(path,async(req,res,next)=>{
   try{
    const data=await workspace.formContext(req.tenantDb,req.tenant,req.user,moduleKey,req.operationBranch,req.query);
    if(moduleKey==='forex'){
     const finance=require('../services/financeOverview.service');
     data.forexToday=await finance.forexToday(req);
     data.canViewForexResult=req.user.role==='Tenant Owner';
     data.forexSaleResult=finance.forexSaleResult;
     data.rateDisplay=require('../services/forexRateUnits.service').display;
     if(data.canQuote&&req.operationBranch){
      const actor=require('../services/branchView.service').withoutReadView(req.user);
      const funds=require('../services/fundedOperations.service');
      const accounts=await funds.forexAccounts(req.tenantDb,req.tenant,actor,req.operationBranch);
      data.forexCurrencyAccounts=funds.forexCurrencyAccounts(accounts,actor,require('../services/branchCurrency.service').supported(req.operationBranch));
     }
    }else{
     data.financeOverview=await require('../services/financeOverview.service').moduleOverview(
      req.tenantDb,req.tenant,req.user,req.operationBranch,{moduleKey,viewBranchId:req.viewBranchId,viewBranch:req.viewBranch});
    }
    data.canFx=require('../services/moduleAccess.service').hasModuleForUser(req.tenant,req.user,'forex')&&
     require('../services/moduleAccess.service').hasPermission(req.user,'forex.quotes.create');
    Object.assign(data,{workspaceTitle:title,workspaceOperation:operation,
     originModule:'forex',originRecordId:''});
    renderTenant(req,res,`${definition.path}/index`,title,moduleKey==='forex'?'Choose the currencies and record the completed exchange.':'Record instructions and review their status.',data);
   }catch(error){next(error);}
  });
 }
 router.get('/records',(req,res,next)=>render(req,res,next,'workspace',spec.recordTitle,{records:true,mode:'records'}));
 router.get('/report',(req,res,next)=>render(req,res,next,'workspace',spec.reportTitle,{mode:'report'}));
 router.get('/report/export.csv',async(req,res,next)=>{
  try{
   const timeZone=await reportTimeZone.forRequest(req);
   const report=await workspace.report(req.tenantDb,req.tenant,req.user,moduleKey,req.query,timeZone);
   if(!report.canExport)throw workspace.fail('Report export permission required',403);
   res.setHeader('Cache-Control','private, no-store');
   res.attachment(`${definition.path}-report-${report.filters.from}-${report.filters.to}.csv`).type('text/csv').send(workspace.csv(report));
  }catch(error){next(error);}
 });
 if(moduleKey==='money_transfer'){
  router.get('/fees',(req,res,next)=>render(req,res,next,'workspace','Transfer fee summary',{mode:'fees'}));
  router.get('/pending-payouts',async(req,res,next)=>{
   // Only independently reviewed collections are eligible for manual PIN payout.
   try{
    const filters={...req.query,status:'collected_manual'};
    const timeZone=await reportTimeZone.forRequest(req);
    const data=await workspace.report(req.tenantDb,req.tenant,req.user,moduleKey,filters,timeZone);
    data.records=await workspace.records(req.tenantDb,req.tenant,req.user,moduleKey,filters,timeZone);
    data.financeOverview=await require('../services/financeOverview.service').moduleOverview(
     req.tenantDb,req.tenant,req.user,req.operationBranch,
     {moduleKey,from:data.filters.from,to:data.filters.to,timeZone,viewBranchId:req.viewBranchId,viewBranch:req.viewBranch}
    );
    Object.assign(data,{basePath:'/tenant/money-transfer',title:'Pending payout queue',mode:'pending'});
    renderTenant(req,res,'money-transfer/workspace',data.title,'Independently reviewed manual collections awaiting receiver verification and payout.',data);
   }catch(error){next(error);}
  });
  router.get('/payout',requirePermission('money_transfer.payout'),(req,res)=>res.redirect(303,'/tenant/funded/payout'));
 }
 if(moduleKey==='banking')router.get('/movements',(req,res,next)=>render(req,res,next,'workspace','Banking request movements',{mode:'records',records:true}));
 if(moduleKey==='forex'){
  router.get('/cash-impact',(req,res,next)=>render(req,res,next,'workspace','Forex cash impact',{mode:'cash'}));
  router.get('/cash-stock',(req,res,next)=>res.redirect(303,'/tenant/forex/cash-impact'));
  router.get('/rates',async(req,res,next)=>{
   try{
    const fx=require('../services/forex.service');
    const showRetiredRates=req.query.rates==='retired';
    const canRateReview=fx.reviewer(req.user)&&require('../services/moduleAccess.service').hasPermission(req.user,'forex.rate_review');
    const [rates,retiredRates,rateQueue]=await Promise.all([
     fx.rateBoard(req.tenantDb,req.tenant,req.user),
     showRetiredRates?fx.listRates(req.tenantDb,req.tenant,req.user,{status:'retired'}):[],
     canRateReview?fx.rateReviewQueue(req.tenantDb,req.tenant,req.user):[]
    ]);
    renderTenant(req,res,'forex/rates','Forex rates','Set and view your branch exchange rates.',{
     rates,retiredRates,rateQueue,showRetiredRates,canRateReview,canPropose:fx.canSetRate(req.user),
     currencyChoices:req.operationBranch?require('../services/branchCurrency.service').options(req.operationBranch):[],
     rateDisplay:require('../services/forexRateUnits.service').display
    });
   }catch(error){next(error);}
  });
 }
 return router;
};
