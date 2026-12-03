'use strict';
// Ledger-sourced, authenticated manual posting receipt. No transfer PIN,
// decrypted secret, identity document or provider-settlement claim is printed.
const businessTime=require('../../utils/businessTime');
const format=require('../services/mobileMoney.service').formatMoneyMinor;
const {branchModel}=require('../models');
function fail(message,status=409){return Object.assign(new Error(message),{status});}
async function fromDetail(conn,tenant,detail){
 const row=detail?.execution,s=row?.sourceSnapshot;
 if(!row||row.status!=='posted_manual'||!Array.isArray(row.journalIds)||!row.journalIds.length||!s)
  throw fail('A receipt is available only after the financial movement is posted in the books');
 const branch=await branchModel(conn).findOne({_id:row.branchId,status:'active'}).select('name currency timeZone').lean();
 const zone=businessTime.forBranch(branch);
 const lines=[];
 const reversed=detail.source?.status==='reversed_manual';
 let partyLabel='Customer',party='Customer account or walk-in customer';
 const money=(value,currency)=>format(value,currency);
 if(row.sourceType==='forex'){
  lines.push(['Original currency',money(s.sourceMinor,s.fromCurrency)],
   ['Customer settlement',money(s.targetMinor,s.toCurrency)],
   ['Recorded exchange rate',String(s.rateDecimal)]);
  if(BigInt(String(s.feeMinor||'0'))!==0n)lines.push(['Recorded commission',money(s.feeMinor,s.toCurrency)]);
  party='Walk-in currency exchange';
 }else{
  lines.push(['Recorded amount',money(s.amountMinor,s.currency)]);
  if(BigInt(String(s.feeMinor||'0'))!==0n)lines.push(['Recorded fee',money(s.feeMinor,s.currency)]);
  if(row.sourceType==='money_transfer'){
   partyLabel='Receiver';party=String(s.receiverName||'Receiver details held with original transfer');
   if(row.action==='transfer_collect'){
    lines.push(['Payout status',detail.source?.status==='paid_out_manual'?'Paid out':'Outstanding']);
   }
   if(row.action==='transfer_payout'){
    lines.push(['Payout method',row.payoutAccountKind==='wallet'?'Mobile money':'Cash']);
    if(row.payoutFx)lines.push(['Amount paid',money(row.payoutFx.payoutMinor,row.payoutFx.targetCurrency)]);
   }
  }else if(row.sourceType==='banking'){
   partyLabel='Account operation';party=String(s.kind||'Banking instruction').replaceAll('_',' ');
  }
 }
 lines.unshift(['Source reference',String(row.sourceReference)]);
 if(!s.cashTrade)lines.push(['Checked evidence reference',String(row.evidenceReference)]);
 return {
  documentType:row.sourceType==='money_transfer'?
    (row.action==='transfer_collect'?'Transfer collection receipt':'Transfer payout receipt'):
    row.sourceType==='forex'?'Currency exchange receipt':'Banking transaction receipt',
  reference:'CFH-POST-'+String(row._id).toUpperCase(),
  branch:branch?.name||'Recorded operating branch',timeZone:zone,
  recordedAt:businessTime.format(row.reviewedAt||row.updatedAt||row.createdAt,zone),
  partyLabel,customer:party,status:reversed?'Reversed':'Posted to financial books',lines,reversed,
  returnUrl:s.cashTrade?'/tenant/forex':'/tenant/funded/'+String(row._id),
  ...(s.cashTrade?{returnLabel:'Back to Forex'}:{})
 };
}
module.exports={fromDetail};
