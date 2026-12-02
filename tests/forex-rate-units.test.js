'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const rate=require('../src/tenant/services/forexRateUnits.service');
const fx=require('../src/tenant/services/forex.service');

test('UGX KES SSP rates display per 1000, USD per 1, without changing journal rate convention',()=>{
 for(const code of ['UGX','KES','SSP'])assert.equal(rate.basis(code),1000);
 assert.equal(rate.basis('USD'),1);
 assert.deepEqual(rate.display('4','UGX'),{units:1000,rate:'4000',text:'1,000 UGX'});
 assert.deepEqual(rate.display('0.000275','UGX'),{units:1000,rate:'0.275',text:'1,000 UGX'});
 assert.deepEqual(rate.display('4','KES'),{units:1000,rate:'4000',text:'1,000 KES'});
 assert.equal(rate.display('4000','UGX').rate,'4000000','Historical per-unit rates are never automatically divided by 1000');
});
test('FX rate editor normalizes actual target amount for 1000 source units exactly',()=>{
 assert.equal(rate.normalize({quotedRate:'4000',rateBaseUnits:'1000'}),'4');
 assert.equal(rate.normalize({quotedRate:'0.275',rateBaseUnits:'1000'}),'0.000275');
 assert.equal(rate.normalize({quotedRate:'3',rateBaseUnits:'1'}),'3');
 assert.equal(fx.rateInput({fromCurrency:'UGX',toCurrency:'SSP',side:'buy',
  quotedRate:'4000',rateBaseUnits:'1000',validHours:'24',
  note:'Actual branch rate verified by operator'}).rateDecimal,'4');
});
test('reject unsupported base, imprecise normalized rate and invented negative or scientific inputs',()=>{
 for(const units of ['2','0','10000',null])assert.throws(()=>rate.normalize({quotedRate:'4000',rateBaseUnits:units}),/source units/);
 for(const value of ['-10','1e4','0','0.','1.123456789',' 4','01'])assert.throws(()=>rate.normalize({quotedRate:value,rateBaseUnits:'1000'}),/rate/);
 assert.throws(()=>rate.normalize({quotedRate:'0.00000001',rateBaseUnits:'1000'}),/precision/);
});
test('reversed pairs keep the exact original rate and use the opposite buy or sell side',()=>{
 const saved={_id:'rate-id',revision:2,fromCurrency:'USD',toCurrency:'UGX',side:'buy',rateDecimal:'3700'};
 const reverse=rate.orient(saved,'UGX','USD');
 assert.equal(reverse.reciprocal,true);
 assert.equal(reverse.side,'sell');
 assert.equal(reverse._id,saved._id);
 assert.equal(reverse.revision,2);
 assert.equal(reverse.rateDecimal,'0.00027027027027027027');
 assert.equal(rate.display(reverse.rateDecimal,'UGX').rate,'0.27027027027027027');
 assert.equal(rate.convert(3700n,'UGX','USD',reverse),100n);
 assert.equal(rate.convert(100n,'USD','UGX',saved),3700n);
 const explicit={fromCurrency:'UGX',toCurrency:'USD',side:'sell',rateDecimal:'0.000271'};
 assert.deepEqual(rate.reciprocalPairs([saved,explicit]),[saved,explicit]);
});

test('current rate boards derive reversals within the same branch and keep explicit prices',()=>{
 const now=new Date('2026-01-01T12:00:00Z');
 const stored={_id:'kampala',branchId:'kampala',fromCurrency:'USD',toCurrency:'UGX',side:'buy',rateDecimal:'3700',status:'active',expiresAt:'2026-01-02T12:00:00Z'};
 const other={...stored,_id:'jinja',branchId:'jinja',rateDecimal:'4000'};
 const direct={...stored,_id:'kampala-sell',fromCurrency:'UGX',toCurrency:'USD',side:'sell',rateDecimal:'0.000271'};
 const expired={...other,_id:'jinja-expired',fromCurrency:'UGX',toCurrency:'USD',side:'sell',expiresAt:now};
 const malformed={...other,_id:'invalid',fromCurrency:'SSP',rateDecimal:'0.00000000'};
 const board=rate.activeRateBoard([stored,other,direct,expired,malformed],now);
 assert.deepEqual(board.slice(0,3),[stored,other,direct]);
 assert.equal(board.length,4);
 assert.deepEqual(board[3],rate.orient(other,'UGX','USD'));
});

test('remittance can convert with its only live approved price in the reverse direction',async()=>{
 const {find,findConversion}=require('../src/tenant/services/exchangeRateAvailability.service');
 const now=new Date('2026-01-01T12:00:00Z');
 const stored={_id:'usd-to-ugx',branchId:'main',fromCurrency:'USD',toCurrency:'UGX',side:'buy',rateDecimal:'3700',status:'active',expiresAt:'2026-01-02T12:00:00Z'};
 const rows=[stored,{...stored,branchId:'other',fromCurrency:'UGX',toCurrency:'USD',rateDecimal:'0.001'}];
 const conn={models:{ForexRateV1:{find(filter){
  return {sort(){return this;},limit(){return this;},session(){return this;},
   lean:async()=>rows.filter(row=>['branchId','fromCurrency','toCurrency','side'].every(key=>row[key]===filter[key]))};
 }}}};
 const direction={branchId:'main',fromCurrency:'UGX',toCurrency:'USD',now};
 assert.equal((await find(conn,{...direction,side:'buy'})).status,'missing','an explicit Buy requires a Buy price');
 const conversion=await findConversion(conn,direction);
 assert.equal(conversion.status,'active');
 assert.equal(conversion.rate.side,'sell');
 assert.equal(conversion.rate.reciprocal,true);
 assert.equal(rate.convert(3700n,'UGX','USD',conversion.rate),100n);
 const direct={...stored,_id:'ugx-to-usd',fromCurrency:'UGX',toCurrency:'USD',rateDecimal:'0.00025'};
 rows.push(direct);
 assert.equal((await findConversion(conn,direction)).rate._id,direct._id);
 direct.expiresAt=now;
 assert.equal((await findConversion(conn,direction)).rate._id,stored._id);
 stored.expiresAt=new Date(now.getTime()+30_000);
 assert.equal((await findConversion(conn,{...direction,minRemainingMs:60_000})).status,'expiring');
});
