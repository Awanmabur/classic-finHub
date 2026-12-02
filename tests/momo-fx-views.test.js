'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const ejs=require('ejs');
const fs=require('node:fs');
const path=require('node:path');
test('cross-currency history EJS template compiles',()=>{
 const filename=path.join(__dirname,'../src/views/tenant/mobile-money/fx-history.ejs');
 const source=fs.readFileSync(filename,'utf8');
 assert.doesNotThrow(()=>ejs.compile(source,{filename}));
});

test('banking links to posted exchange and remittance offers one PIN payout entry',()=>{
 const banking=fs.readFileSync(path.join(__dirname,'../src/views/tenant/banking/index.ejs'),'utf8');
 const transfer=fs.readFileSync(path.join(__dirname,'../src/views/tenant/money-transfer/index.ejs'),'utf8');
 for(const [source,module] of [[banking,'banking'],[transfer,'money_transfer']]){
  assert.match(source,module==='banking'?/if\(data\.canFx\)/:/if\(data\.canPayout\)/);
  const target=module==='banking'?'/tenant/banking/exchange':'/tenant/funded/payout';
  assert(source.includes(target),'home page must link to the module-native transfer');
  const detail=fs.readFileSync(path.join(__dirname,'../src/views/tenant',module==='banking'?'banking/detail.ejs':'money-transfer/detail.ejs'),'utf8');
  assert(detail.includes(target),'detail must link to true posted settlement');
  if(module==='money_transfer'){
   for(const page of [source,detail])assert.equal(page.match(/\/tenant\/funded\/payout/g)?.length,1);
  }
  assert(!detail.includes('originModule='+module),'must not double-spend an existing payable');
 }
});
