'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {selectCurrencyAccount}=require('../src/tenant/services/currencyFundsSelection.service');

const options={currency:'SSP',actorId:'operator',kinds:['cash','wallet','bank']};
const wallet={kind:'wallet',currency:'SSP'};
const drawer={kind:'cash',currency:'SSP',operatorId:'operator'};

test('currency selection uses the ready drawer before a wallet and ignores other operators and currencies',()=>{
 const funds=[wallet,{...drawer,currency:'USD'},{...drawer,operatorId:'another-person'},drawer];
 assert.equal(selectCurrencyAccount(funds,options).account,drawer);
 assert.equal(selectCurrencyAccount(funds.slice(0,3),options).account,wallet);
});

test('the assigned default resolves a currency, while competing defaults block automatic movement',()=>{
 const defaultDrawer={...drawer,selectionKey:'configured'};
 assert.equal(selectCurrencyAccount([drawer,defaultDrawer,wallet],options).account,defaultDrawer);
 assert.deepEqual(selectCurrencyAccount([defaultDrawer,{...drawer,isDefault:true},wallet],options),{
  status:'ambiguous',account:null
 });
 assert.deepEqual(selectCurrencyAccount([{...drawer,operatorId:'someone-else'}],options),{status:'missing',account:null});
});
