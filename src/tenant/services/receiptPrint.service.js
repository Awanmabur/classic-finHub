'use strict';
// Only NEW, committed and funded receipts may request the print sheet.
const oid=x=>/^[a-f0-9]{24}$/i.test(String(x||''));
const postedMobileStatuses=['recorded','pending_verification','verified'];
const transferPostingFields={collected_manual:'manualCollectionExecutionId',paid_out_manual:'manualPayoutExecutionId'};
function postedMobile(record){
 return oid(record?._id)&&postedMobileStatuses.includes(record.status)&&record.fundingState==='book_recorded'&&
  record.correctionState!=='voided'&&Array.isArray(record.fundJournalIds)&&oid(record.fundJournalIds[0]);
}
function transferStage(order){
 if(!oid(order?._id))return null;
 const field=transferPostingFields[order.status];
 return field&&oid(order[field])?order.status:null;
}
function mobileReceiptFilter(){
 return {status:{$in:postedMobileStatuses},fundingState:'book_recorded',correctionState:{$ne:'voided'},'fundJournalIds.0':{$type:'objectId'}};
}
function transferReceiptFilter(){
 return {$or:Object.entries(transferPostingFields).map(([status,field])=>({status,[field]:{$type:'objectId'}}))};
}
function mobile(result){
 const v=result?.created||result?.mobile;
 return !result?.duplicate&&v?.status==='recorded'&&postedMobile(v)?
 '/tenant/mobile-money/'+v._id+'/acknowledgement?autoPrint=1':null;
}
function loan(result){
 const v=result?.payment;
 return !result?.duplicate&&oid(v?._id)&&oid(v?.loanId)&&v?.batchId?
 '/tenant/loans/'+v.loanId+'/repayments/'+v._id+'/receipt?autoPrint=1':null;
}
function airtime(result){
 const v=result?.record;
 return !result?.duplicate&&oid(v?._id)&&v?.type==='sale'&&v.batchId?
 '/tenant/airtime/'+v._id+'/receipt?autoPrint=1':null;
}
function funded(result){
 const v=result?.execution;
 return !result?.duplicate&&oid(v?._id)&&v?.status==='posted_manual'&&
 Array.isArray(v.journalIds)&&v.journalIds.length?
 '/tenant/funded/'+v._id+'/receipt?autoPrint=1':null;
}
module.exports={mobile,loan,airtime,funded,postedMobile,transferStage,mobileReceiptFilter,transferReceiptFilter};
