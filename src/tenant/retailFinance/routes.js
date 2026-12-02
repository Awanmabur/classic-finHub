'use strict';
const express=require('express');
const crypto=require('node:crypto');
const {flash}=require('../../utils/view');
const requireModule=require('../../middleware/requireModule');
const requirePermission=require('../../middleware/requirePermission');
const {hasPermission}=require('../services/moduleAccess.service');
const {customerModel}=require('../customerAccounts/models');
const loans=require('./loans.service');
const airtime=require('./airtime.service');
const {fundsChoices}=require('./security');
const branchCurrency=require('../services/branchCurrency.service');
const {followRecord}=require('../services/branchView.service');
const throttle=require('../../platform/services/actionThrottle.service').financial;
const reportTimeZone=require('../services/reportTimeZone.service');
const reports=require('../services/operationsReports.service');
const reportAdapters={loans:require('../reporting/adapters/loans'),airtime:require('../reporting/adapters/airtime')};
const csvCell=require('../services/mobileMoney.service').csvCell;
function fundsFor(req,key,currencies){
 if(!req.operationBranch||!hasPermission(req.user,'treasury.view')||!hasPermission(req.user,'treasury.observe'))return Promise.resolve([]);
 return fundsChoices(req.tenantDb,req.tenant,req.user,key,req.operationBranch._id,currencies);
}
function localDate(req,value){
 if(!value)return '—';
 return require('../../utils/businessTime').localDay(value,require('../../utils/businessTime').forBranch(req.viewBranch||req.operationBranch));
}
function shortFormat(value,currency){
 return require('../services/mobileMoney.service').formatMoneyMinor(value,currency);
}
module.exports=function retailRoutes({renderTenant}){
 const router=express.Router();
 router.use('/loans',requireModule('loans'),requirePermission('loans.view'));
 router.use('/airtime',requireModule('airtime'),requirePermission('airtime.view'));
 async function loanPage(req,res,next){
  try{
   const canCreate=hasPermission(req.user,'loans.create');
   const [result,customers]=await Promise.all([
    loans.list(req.tenantDb,req.tenant,req.user,{operatingBranchId:canCreate?req.operationBranch?._id:null}),
    canCreate&&req.operationBranch?customerModel(req.tenantDb).find({branchId:req.operationBranch._id,status:'active'})
      .select('_id reference name').sort({name:1}).limit(250).lean():Promise.resolve([])
   ]);
   renderTenant(req,res,'loans/index','Loan Management','Borrower applications, funded disbursement and repayments.',{
    ...result,customers,canManage:hasPermission(req.user,'loans.manage'),
    canCreate,format:shortFormat,uuid:crypto.randomUUID(),borrowerUuid:crypto.randomUUID(),
    branch:req.operationBranch,activeCurrency:req.operationBranch?branchCurrency.resolve(req.operationBranch):null,
    currencyChoices:req.operationBranch?branchCurrency.supported(req.operationBranch):[],
    formatDate:value=>localDate(req,value)
   });
  }catch(error){next(error);}
 }
 async function moduleReport(req,res,next,key,exportCsv=false){
  try{
   const timeZone=await reportTimeZone.forRequest(req),filters=reports.parseFilters(req.query,[{key}],timeZone);
   const scope=reports.scopeFor(req.user);
   if(!['Tenant Owner','Auditor','Branch Manager','Reconciliation Officer','Reports Analyst','Analytics Analyst'].includes(req.user.role))
    scope.operatorId=String(req.user.id);
   const rows=await reportAdapters[key].rows({conn:req.tenantDb,tenant:req.tenant,user:req.user,filters,dateRange:filters.dateRange,scope});
   if(exportCsv){
    const content='\uFEFF'+[['Activity','Status','Currency','Records','Amount','Fees or profit'],
      ...rows.map(row=>[row.activity,row.status,row.currency,row.count,row.volume,row.fees])]
      .map(row=>row.map(csvCell).join(',')).join('\r\n')+'\r\n';
    res.set({'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow'});
    return res.attachment('classicfin-'+key+'-summary-'+filters.from+'-'+filters.to+'.csv').type('text/csv').send(content);
   }
   renderTenant(req,res,'retailFinance/module-report',key==='loans'?'Loan Management summary report':'Airtime summary report',
    'Module activity grouped by currency, status and operation; corrections stay visible.',{
     moduleKey:key,rows,filters,timeZone,label:key==='loans'?'Loan Management':'Airtime',home:'/tenant/'+key,canExport:true
    });
  }catch(error){next(error);}
 }
 router.get('/loans/report',(req,res,next)=>moduleReport(req,res,next,'loans'));
 router.get('/loans/report/export.csv',(req,res,next)=>moduleReport(req,res,next,'loans',true));
 router.get('/airtime/report',(req,res,next)=>moduleReport(req,res,next,'airtime'));
 router.get('/airtime/report/export.csv',(req,res,next)=>moduleReport(req,res,next,'airtime',true));
 router.get('/loans',loanPage);
 router.post('/loans/borrowers',requirePermission('loans.create'),throttle,async(req,res,next)=>{try{
  const result=await loans.registerBorrower(req.tenantDb,req.tenant,req.user,req.body);
  flash(req,'good',result.duplicate?'Borrower already registered; no duplicate created.':'Borrower registered. Select this customer when submitting a loan application.');
  res.redirect(303,'/tenant/loans');
 }catch(e){next(e);}});
 router.post('/loans/products',requirePermission('loans.manage'),throttle,async(req,res,next)=>{try{
  await loans.createProduct(req.tenantDb,req.tenant,req.user,req.body);
  flash(req,'good','Loan product saved with immutable terms and an audit record.');
  res.redirect(303,'/tenant/loans');
 }catch(e){next(e);}});
 router.post('/loans/applications',requirePermission('loans.create'),throttle,async(req,res,next)=>{try{
  const {loan,duplicate}=await loans.apply(req.tenantDb,req.tenant,req.user,req.body);
  flash(req,'good',duplicate?'Loan application already recorded.':'Loan application saved. Record the disbursement when funds are handed over.');
  followRecord(req,loan);
  res.redirect(303,'/tenant/loans/'+loan._id);
 }catch(e){next(e);}});
 router.get('/loans/:id',async(req,res,next)=>{try{
  const result=await loans.detail(req.tenantDb,req.tenant,req.user,req.params.id);
  const atIssuingBranch=String(req.operationBranch?._id)===String(result.loan.branchId);
  const canDisburse=atIssuingBranch&&hasPermission(req.user,'loans.disburse')&&['requested','approved'].includes(result.loan.status);
  const canRepay=atIssuingBranch&&hasPermission(req.user,'loans.repay')&&result.loan.status==='active';
  const accountChoices=canDisburse||canRepay?await fundsFor(req,'loans',[result.loan.currency]):[];
  renderTenant(req,res,'loans/detail','Loan '+result.loan.applicationRef,'Disbursed funds, outstanding balance and repayment evidence.',{
   ...result,accountChoices,uuid:crypto.randomUUID(),format:shortFormat,
   canDecline:hasPermission(req.user,'loans.review')&&['Tenant Owner','Branch Manager'].includes(req.user.role)&&result.loan.status==='requested',
   canDisburse,canRepay,
   canCorrect:hasPermission(req.user,'loans.review')&&['Tenant Owner','Branch Manager'].includes(req.user.role),
   formatDate:value=>localDate(req,value)
  });
 }catch(e){next(e);}});
 router.post('/loans/:id/review',requirePermission('loans.review'),throttle,async(req,res,next)=>{try{
  const record=await loans.review(req.tenantDb,req.tenant,req.user,req.params.id,req.body);
  flash(req,'good',record.status==='approved'?'Loan approved. No money is deducted until its documented disbursement.':'Loan application declined and retained for audit.');
  followRecord(req,record);
  res.redirect(303,'/tenant/loans/'+req.params.id);
 }catch(e){next(e);}});
 router.post('/loans/:id/disburse',requirePermission('loans.disburse'),throttle,async(req,res,next)=>{try{
  const record=await loans.disburse(req.tenantDb,req.tenant,req.user,req.params.id,req.body);
  flash(req,'good','Loan disbursement recorded in the account for the loan currency.');
  followRecord(req,record);
  res.redirect(303,'/tenant/loans/'+req.params.id);
 }catch(e){next(e);}});
 const retailReceipt=require('./receipts.service');
 function showReceipt(req,res,next,reader){
  Promise.resolve().then(()=>reader(req.tenantDb,req.tenant,req.user)).then(receipt=>{
   res.set({'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow','X-Content-Type-Options':'nosniff'});
   res.render('tenant/retailFinance/acknowledgement',{receipt,identity:req.workspaceIdentity||{},autoPrint:!receipt.reversed&&req.query.autoPrint==='1'});
  }).catch(next);
 }
 router.get('/loans/:id/repayments/:paymentId/receipt',requirePermission('loans.view'),(req,res,next)=>
  showReceipt(req,res,next,(conn,tenant,user)=>retailReceipt.loanPayment(conn,tenant,user,req.params.id,req.params.paymentId)));
 router.get('/airtime/:id/receipt',requirePermission('airtime.view'),(req,res,next)=>
  showReceipt(req,res,next,(conn,tenant,user)=>retailReceipt.airtimeSale(conn,tenant,user,req.params.id)));
 router.post('/loans/:id/repayments/:paymentId/reverse',requirePermission('loans.review'),throttle,async(req,res,next)=>{try{
  const correction=await loans.reverseRepayment(req.tenantDb,req.tenant,req.user,req.params.id,req.params.paymentId,req.body);
  flash(req,'good','Repayment correction saved. The original receipt remains in history; the Treasury reversal and loan balance are updated together.');
  followRecord(req,correction);
  res.redirect(303,'/tenant/loans/'+req.params.id);
 }catch(e){next(e);}});
 router.post('/loans/:id/repay',requirePermission('loans.repay'),throttle,async(req,res,next)=>{try{
  const result=await loans.repay(req.tenantDb,req.tenant,req.user,req.params.id,req.body);
  flash(req,'good',result.duplicate?'Repayment already recorded; no duplicate balance change.':'Loan repayment recorded. Cash and receivables updated, with interest recognized only on collection.');
  followRecord(req,result.payment);
  res.redirect(303,require('../services/receiptPrint.service').loan(result)||'/tenant/loans/'+req.params.id);
 }catch(e){next(e);}});
 async function airtimePage(req,res,next){try{
  const canSell=hasPermission(req.user,'airtime.sell');
  const canManage=hasPermission(req.user,'airtime.manage');
  const currencyChoices=req.operationBranch?branchCurrency.supported(req.operationBranch):[];
  const [result,accountChoices]=await Promise.all([
   airtime.list(req.tenantDb,req.tenant,req.user,{operatingBranchId:canSell?req.operationBranch?._id:null}),
   canSell||canManage?fundsFor(req,'airtime',currencyChoices):[]
  ]);
  renderTenant(req,res,'airtime/index','Airtime','Manual prepaid airtime stock, verified customer sales and exact profit.',{
   ...result,accountChoices,canManage,canSell,
   canCorrect:hasPermission(req.user,'airtime.review')&&['Tenant Owner','Branch Manager','Reconciliation Officer'].includes(req.user.role),
   format:shortFormat,uuid:crypto.randomUUID(),branch:req.operationBranch,
   activeCurrency:req.operationBranch?branchCurrency.resolve(req.operationBranch):null,
   currencyChoices,
   saleUuid:crypto.randomUUID(),purchaseUuid:crypto.randomUUID()
  });
 }catch(e){next(e);}}
 router.get('/airtime',airtimePage);
 router.post('/airtime/products',requirePermission('airtime.manage'),throttle,async(req,res,next)=>{try{
  await airtime.createProduct(req.tenantDb,req.tenant,req.user,req.body);
  flash(req,'good','Airtime product and fixed cost/retail prices saved. Historical prices will not change.');
  res.redirect(303,'/tenant/airtime');
 }catch(e){next(e);}});
 router.post('/airtime/stock',requirePermission('airtime.manage'),throttle,async(req,res,next)=>{try{
  const result=await airtime.purchase(req.tenantDb,req.tenant,req.user,req.body);
  flash(req,'good',result.duplicate?'Stock purchase already recorded.':'Stock purchase recorded in the account for the purchase currency.');
  followRecord(req,result.record);
  res.redirect(303,'/tenant/airtime');
 }catch(e){next(e);}});
 router.post('/airtime/:id/reverse',requirePermission('airtime.review'),throttle,async(req,res,next)=>{try{
  const correction=await airtime.reverseRecorded(req.tenantDb,req.tenant,req.user,req.params.id,req.body);
  flash(req,'good','Airtime reversal recorded. Inventory and funds books were adjusted from the confirmed refund.');
  followRecord(req,correction);
  res.redirect(303,'/tenant/airtime');
 }catch(e){next(e);}});
 router.post('/airtime/sales',requirePermission('airtime.sell'),throttle,async(req,res,next)=>{try{
  const result=await airtime.sell(req.tenantDb,req.tenant,req.user,req.body);
  flash(req,'good',result.duplicate?'Sale already recorded.':'Airtime sale recorded. Payment, stock cost and gross profit are up to date.');
  followRecord(req,result.record);
  res.redirect(303,require('../services/receiptPrint.service').airtime(result)||'/tenant/airtime');
 }catch(e){next(e);}});
 return router;
};
