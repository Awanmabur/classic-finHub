'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const ejs=require('ejs');

const formPath=path.join(__dirname,'../src/views/tenant/mobile-money/_entry-form.ejs');
const wallet={id:'507f1f77bcf86cd799439012',name:'MTN Uganda float',kind:'wallet',
 currency:'UGX',network:'MTN',expectedMinor:'1000000',state:'active',
 reconciliation:'matched',assignedToOperator:true,isDefault:true,feeTreatment:'record_only'};
const cash={id:'507f1f77bcf86cd799439013',name:'SSP cash drawer',
 kind:'cash',currency:'SSP',expectedMinor:'50000000',state:'active',
 reconciliation:'matched',assignedToOperator:true,postingReady:true,isDefault:true};
const locals=operation=>({
 operation,csrfToken:'test-csrf',
 user:{permissions:['*']},
 currentBranch:{_id:'507f1f77bcf86cd799439014',currency:'SSP',currencies:['SSP','UGX']},
 data:{funds:{wallets:[wallet],paymentAccounts:[cash],entryPairs:[{network:'MTN',currency:'UGX',cashCurrency:'SSP',wallet,cash,issue:''}]},
  idempotencyKey:'00000000-0000-4000-8000-000000000001',
  entryCurrencies:[{code:'SSP',label:'SSP'},{code:'UGX',label:'UGX'}],
  entryCurrency:'UGX',networksAvailable:['MTN']},
 currencyLabel:code=>code
});

test('Deposit selects cash currency and submits the automatically mapped accounts',async()=>{
 const html=await ejs.renderFile(formPath,locals('cash_in'));
 assert.match(html,/<select[^>]+name="cashCurrency"[^>]*><option value="SSP" selected>/);
 assert.match(html,new RegExp(`<input type="hidden" name="walletAccountId" data-wallet-account value="${wallet.id}"`));
 assert.match(html,new RegExp(`<input type="hidden" name="paymentAccountId" data-payment-account value="${cash.id}"`));
 assert.doesNotMatch(html,/<select[^>]+name="(?:walletAccountId|paymentAccountId)"/);
 assert.match(html,/Customer cash received<\/span> \(<span data-mobile-currency-label>SSP<\/span>\)/);
 assert.match(html,/name="fxProviderAmountMinor"/);
});
test('Withdrawal amount remains in the provider currency when cash uses another currency',async()=>{
 const html=await ejs.renderFile(formPath,locals('cash_out'));
 assert.match(html,/Automatically selected network" value="MTN MoMo Uganda · UGX"/);
 assert.match(html,/<select[^>]+name="cashCurrency"[^>]*><option value="SSP" selected>/);
 assert.match(html,/Wallet withdrawal amount<\/span> \(<span data-mobile-currency-label>UGX<\/span>\)/);
});
