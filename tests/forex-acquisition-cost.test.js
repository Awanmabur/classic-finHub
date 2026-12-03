'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {drawerHistory,fifoCost}=require('../src/tenant/services/forexAcquisitionCost.service');

test('drawer history reads back to zero and validates the complete opening and sequences when present',()=>{
 const drawer={bookBalanceMinor:'7',openingBalanceMinor:'0',sequence:4};
 const latest={sequence:4,deltaMinor:'7',balanceAfterMinor:'7'};
 const ignoredOldRow={sequence:1,deltaMinor:'20',balanceAfterMinor:'20'};
 assert.deepEqual(drawerHistory(drawer,[latest,ignoredOldRow]),{
  opening:0n,history:[{...latest,delta:7n,balance:7n}]
 });
 assert.equal(drawerHistory(drawer,[{...latest,sequence:3}]),null);
 assert.equal(drawerHistory(drawer,[{...latest,balanceAfterMinor:'8'}]),null);
 assert.equal(drawerHistory({...drawer,sequence:1,openingBalanceMinor:'2'},[{...latest,sequence:1}]),null);
 const truncated=drawerHistory(drawer,[{...latest,deltaMinor:'5'}]);
 assert.equal(truncated.opening,2n,'earlier on-hand cash has unknown cost');
 assert.equal(fifoCost(truncated.opening,[{...truncated.history[0],cost:10n}],1n),undefined);
});

test('FIFO clears unknown cash before it recognizes a later fully evidenced acquisition',()=>{
 const buy={delta:6n,cost:99n};
 assert.equal(fifoCost(4n,[buy],5n),undefined);
 assert.equal(fifoCost(4n,[buy,{delta:-4n}],4n),66n);
 assert.equal(fifoCost(0n,[buy,{delta:5n}],6n),99n);
 assert.equal(fifoCost(0n,[buy,{delta:5n}],7n),undefined,'even one unit of unknown cost prevents valuation');
});

test('FIFO allocates fractional slices without rounding drift and keeps totals beyond safe JS numbers exact',()=>{
 const buy={delta:3n,cost:2n};
 assert.equal(fifoCost(0n,[buy],1n),0n,'a fully traced tiny slice may round down to zero');
 assert.equal(fifoCost(0n,[buy,{delta:-1n}],1n),1n);
 assert.equal(fifoCost(0n,[buy,{delta:-2n}],1n),1n);
 const cost=9007199254740993n;
 assert.equal(fifoCost(0n,[{delta:3n,cost},{delta:-1n}],2n),cost-cost/3n);
});

test('a buy in a different settlement currency enters FIFO with unknown cost',()=>{
 const boughtInTarget={delta:2n,cost:8n};
 const boughtInOther={delta:3n};
 const sold={delta:-2n};
 assert.equal(fifoCost(0n,[boughtInTarget,boughtInOther],2n),8n);
 assert.equal(fifoCost(0n,[boughtInTarget,boughtInOther],3n),undefined);
 assert.equal(fifoCost(0n,[boughtInOther,sold,boughtInTarget],2n),undefined);
 assert.equal(fifoCost(0n,[boughtInOther,sold,{delta:-1n},boughtInTarget],2n),8n);
});

test('reversals drop potentially invalid basis and later buys are usable after unknown cash is spent',()=>{
 const buy={delta:5n,cost:15n};
 const reversal={delta:-5n,reset:true,balance:5n};
 assert.equal(fifoCost(5n,[buy,reversal],1n),undefined,'a reversed buy cannot survive as known cost');
 assert.equal(fifoCost(5n,[buy,reversal,buy,{delta:-5n}],5n),15n);
 assert.equal(fifoCost(0n,[buy,{delta:1n,reset:true,balance:6n}],1n),undefined);
});
