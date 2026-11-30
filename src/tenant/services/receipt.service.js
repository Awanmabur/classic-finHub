'use strict';
// Mobile Money receipts are based on the original record and its posted journals.
// Access control belongs to the scoped record lookup in the tenant route.
const mobile=require('./mobileMoney.service');
const {postedMobile}=require('./receiptPrint.service');
const {currencyCodes}=require('../../config/currencies');
function acknowledgement(record){
 if(!record||!record._id||!['cash_in','cash_out'].includes(record.operation)||!currencyCodes.includes(record.currency)){
   const error=new Error('Invalid operational acknowledgement source');error.status=400;throw error;
 }
 return {record,posted:postedMobile(record),reference:`CFH-ACK-${String(record._id).toUpperCase()}`,
   amount:mobile.formatMoneyMinor(record.amountMinor,record.currency),
   cashAmount:record.fxSettlementId&&currencyCodes.includes(record.cashCurrency)&&record.cashAmountMinor!=null?
    mobile.formatMoneyMinor(record.cashAmountMinor,record.cashCurrency):null,
   fee:mobile.formatMoneyMinor(record.feeMinor,record.currency)};
}
module.exports={acknowledgement};
