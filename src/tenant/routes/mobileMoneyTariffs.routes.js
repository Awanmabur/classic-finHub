'use strict';
const {Router}=require('express');
const requireModule=require('../../middleware/requireModule');
const requirePermission=require('../../middleware/requirePermission');
const branchService=require('../services/branch.service');
const {flash}=require('../../utils/view');
const throttle=require('../../platform/services/actionThrottle.service').financial;
const service=require('../pricing/networkTariffService');
const payouts=require('../pricing/commissionPayoutService');
const {NETWORKS}=require('../pricing/networkTariffs');
module.exports=function factory({renderTenant}){
 const router=Router();
 router.use(requireModule('mobile_money'),requirePermission('mobile_money.view'));
 router.use((_req,res,next)=>{res.setHeader('Cache-Control','private, no-store');next();});
 router.get('/',async(req,res,next)=>{
  try{
   const [schedules,branches,commissions,funds]=await Promise.all([
    service.read(req.tenantDb,req.tenant,req.user),branchService.list(req.tenant),
    payouts.list(req.tenantDb,req.tenant,req.user),
    req.operationBranch&&(['Tenant Owner','Mobile Money Operator','Reconciliation Officer','Branch Manager'].includes(req.user.role))?
      require('../services/mobileMoneyFunds.service').context(req.tenantDb,req.tenant,req.user,req.operationBranch):Promise.resolve(null)
   ]);
   renderTenant(req,res,'mobile-money/tariffs','Network commission sheets',
    'Deposit and withdrawal rates and provider statement credits.',
    {schedules,commissions,funds,allProviders:Object.entries(NETWORKS).map(([key,meta])=>({key,...meta,configured:!!meta.currency||commissions.wallets.some(w=>w.network===key)})),customerTariffReferences:require('../pricing/customerNetworkFees').TABLES,branches:branches.filter(b=>b.status==='active'&&(req.user.role==='Tenant Owner'||String(b._id)===String(req.user.branchId))),
     actorId:String(req.user.id),actorRole:req.user.role,
     providerChoices:Object.entries(NETWORKS).filter(([key,meta])=>Boolean(meta.currency)||commissions.wallets.some(w=>w.network===key)).map(([key,meta])=>({key,...meta})),
     canActivatePublished:req.user.role==='Tenant Owner'&&Boolean(req.operationBranch?._id),
     publishedRateBranch:req.operationBranch?.name||null,
     providerSheets:require('../pricing/networkRateSheetPresentation').group(schedules,branches),
     canPropose:['Tenant Owner','Mobile Money Operator'].includes(req.user.role),
     canReview:['Tenant Owner','Reconciliation Officer'].includes(req.user.role),
     canSubmitPayout:['Tenant Owner','Mobile Money Operator'].includes(req.user.role),
     canReviewPayout:['Tenant Owner','Reconciliation Officer'].includes(req.user.role),
     postingEnabled:process.env.ENABLE_MOMO_COMMISSION_POSTING==='true',
     serializeLines:service.serializeLines,
     formatMinor:require('../services/mobileMoney.service').formatMoneyMinor});
  }catch(e){next(e);}
 });
 router.post('/published/activate',requirePermission('treasury.review'),throttle,async(req,res,next)=>{
  try{
   const result=await service.activatePublished(req.tenantDb,req.tenant,req.user,req.operationBranch,req.body);
   flash(req,'good',result.activated
    ?'Existing provider table activated for '+result.activated+' operations in your branch. Rates are estimates only; no money was posted.'
    :'The existing provider rate sheets are already active for this branch. No duplicate was created.');
   res.redirect(303,'/tenant/mobile-money/tariffs#configured-network-sheets');
  }catch(error){next(error);}
 });
 router.post('/',throttle,async(req,res,next)=>{
  try{
   const sheet=await service.propose(req.tenantDb,req.tenant,req.user,req.body,{ownerDirect:req.user.role==='Tenant Owner'});
   flash(req,'good',sheet.status==='approved'?'Rate sheet saved and activated.':'Rate sheet saved for the owner to activate.');
   res.redirect(303,'/tenant/mobile-money/tariffs');
  }catch(e){next(e);}
 });
 router.post('/payouts',requirePermission('treasury.observe'),throttle,async(req,res,next)=>{
  try{
   const result=await payouts.propose(req.tenantDb,req.tenant,req.user,req.body,{
    ownerDirect:req.user.role==='Tenant Owner'&&process.env.ENABLE_MOMO_COMMISSION_POSTING==='true'
   });
   flash(req,'good',result.status==='posted'?'Commission credit recorded in the wallet and income ledger.':'Provider statement evidence saved.');
   res.redirect(303,'/tenant/mobile-money/tariffs');
  }catch(e){next(e);}
 });
 router.post('/payouts/:id/review',requirePermission('treasury.review'),throttle,async(req,res,next)=>{
  try{
   const result=await payouts.review(req.tenantDb,req.tenant,req.user,req.params.id,req.body,{ownerDirect:req.user.role==='Tenant Owner'});
   flash(req,'good',result.status==='posted'?'Commission credit recorded in the wallet and income ledger.':'Commission evidence discarded.');
   res.redirect(303,'/tenant/mobile-money/tariffs');
  }catch(e){next(e);}
 });
 router.post('/:id/revise',throttle,async(req,res,next)=>{
  try{
   const sheet=await service.proposeRevision(req.tenantDb,req.tenant,req.user,req.params.id,req.body,{ownerDirect:req.user.role==='Tenant Owner'});
   flash(req,'good',sheet.status==='approved'?'Updated rate sheet activated.':'Updated rate sheet saved for the owner to activate.');
   res.redirect(303,'/tenant/mobile-money/tariffs');
  }catch(e){next(e);}
 });
 router.post('/:id/edit',throttle,async(req,res,next)=>{
  try{
   const sheet=await service.revise(req.tenantDb,req.tenant,req.user,req.params.id,req.body,{ownerDirect:req.user.role==='Tenant Owner'});
   flash(req,'good',sheet.status==='approved'?'Rate sheet updated and activated.':'Draft rate sheet updated.');
   res.redirect(303,'/tenant/mobile-money/tariffs');
  }catch(e){next(e);}
 });
 router.get('/:id/quote',async(req,res,next)=>{
  try{
   const rows=await service.read(req.tenantDb,req.tenant,req.user);
   const schedule=rows.find(r=>String(r._id)===req.params.id);
   if(!schedule)return res.status(404).type('text/plain').send('Schedule not found');
   const amountMinor=require('../treasury/service').major(String(req.query.amount||''),schedule.currency);
   if(amountMinor<=0n)throw Object.assign(new Error('Enter a positive transaction amount'),{status:400});
   const result=service.preview(schedule,String(amountMinor));
   renderTenant(req,res,'mobile-money/tariff-quote','Commission estimate',
     'Reference-only agent rate quote. No cash, float or income was posted.',
     {schedule,result,formatMinor:require('../services/mobileMoney.service').formatMoneyMinor});
  }catch(e){next(e);}
 });
 router.post('/:id/:action',throttle,async(req,res,next)=>{
  try{
   const sheet=await service.decide(req.tenantDb,req.tenant,req.user,req.params.id,req.params.action,{ownerDirect:req.user.role==='Tenant Owner'});
   flash(req,'good',sheet.status==='approved'?'Rate sheet activated.':'Rate sheet retired.');
   res.redirect(303,'/tenant/mobile-money/tariffs');
  }catch(e){next(e);}
 });

 return router;
};
