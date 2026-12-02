'use strict';
// Human-readable rate units are NOT a change to accounting convention.
// Persist rates as "target units per ONE source unit" to preserve all historical
// quotes and immutable posted transactions.
const {forexCurrencies}=require('../../config/currencies');
const SCALE=100000000n;
const DISPLAY_PLACES=20;
const DISPLAY_SCALE=10n**BigInt(DISPLAY_PLACES);
function basis(currency){return ['UGX','SSP','KES'].includes(currency)?1000:1;}
function number(value,label){
 if(typeof value!=='string'||!/^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,8})?$/.test(value))throw new Error('Enter a positive '+label+' with at most eight decimal places');
 const [a,b='']=value.split('.');
 const scaled=BigInt(a)*SCALE+BigInt(b.padEnd(8,'0'));
 if(scaled<=0n)throw new Error(label+' must be greater than zero');
 return scaled;
}
function decimal(scaled,scale=SCALE,places=8){
 const whole=scaled/scale,frac=(scaled%scale).toString().padStart(places,'0').replace(/0+$/,'');
 return whole.toString()+(frac?'.'+frac:'');
}
function normalize({quotedRate,rateBaseUnits}){
 const units=Number(rateBaseUnits);
 if(![1,100,1000].includes(units))throw new Error('Select 1, 100 or 1,000 source units');
 const scaled=number(quotedRate,'quoted rate');
 if(scaled%BigInt(units)!==0n)throw new Error('Rate needs more precision: use fewer source units or a more exact quote');
 const perUnit=scaled/BigInt(units);
 if(perUnit<=0n||perUnit>=1000000000n*SCALE)throw new Error('Normalized exchange rate is outside supported limits');
 return decimal(perUnit);
}
function display(rateDecimal,sourceCurrency){
 if(typeof rateDecimal!=='string'||!/^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,20})?$/.test(rateDecimal))
  throw new Error('Invalid stored or derived rate');
 const units=basis(sourceCurrency);
 const [whole,frac='']=rateDecimal.split('.');
 const scaled=BigInt(whole)*DISPLAY_SCALE+BigInt(frac.padEnd(DISPLAY_PLACES,'0'));
 if(scaled<=0n)throw new Error('Stored rate must be greater than zero');
 return {units,rate:decimal(scaled*BigInt(units),DISPLAY_SCALE,DISPLAY_PLACES),
  text:units.toLocaleString('en-US')+' '+sourceCurrency};
}
function oppositeSide(side){
 return side==='buy'?'sell':side==='sell'?'buy':side;
}
function orient(rate,fromCurrency,toCurrency){
 if(rate.fromCurrency===fromCurrency&&rate.toCurrency===toCurrency)return rate;
 if(rate.fromCurrency!==toCurrency||rate.toCurrency!==fromCurrency)return null;
 const result={...rate,fromCurrency,toCurrency,side:oppositeSide(rate.side),reciprocal:true};
 if(rate.rateDecimal!==undefined){
  const original=number(rate.rateDecimal,'stored rate');
  result.sourceRateDecimal=rate.rateDecimal;
  result.rateDecimal=decimal((SCALE*DISPLAY_SCALE+original/2n)/original,DISPLAY_SCALE,DISPLAY_PLACES);
 }
 return result;
}
function reciprocalPairs(rates){
 const key=rate=>[rate.branchId,rate.fromCurrency,rate.toCurrency,rate.side].join(':');
 const direct=new Map(rates.map(rate=>[key(rate),rate]));
 for(const rate of rates){
  const reversed=orient(rate,rate.toCurrency,rate.fromCurrency);
  if(!direct.has(key(reversed)))direct.set(key(reversed),reversed);
 }
 return [...direct.values()];
}
function activeRateBoard(rates,now=new Date()){
 const approved=rates.flatMap(rate=>{
  if(rate.status!=='active'||!(new Date(rate.expiresAt)>now)||rate.fromCurrency===rate.toCurrency||
   !Object.hasOwn(forexCurrencies,rate.fromCurrency)||!Object.hasOwn(forexCurrencies,rate.toCurrency))return [];
  const side=rate.side??'quote';
  if(!['buy','sell','quote'].includes(side))return [];
  try{number(rate.rateDecimal,'stored rate');}catch{return [];}
  return [{...rate,side}];
 });
 return reciprocalPairs(approved);
}
function ratio(rate){
 // A displayed reciprocal can repeat. Calculate from the saved rate before rounding the amount.
 if(rate.sourceRateDecimal!==undefined)return {numerator:SCALE,denominator:number(rate.sourceRateDecimal,'stored rate')};
 return {numerator:number(rate.rateDecimal,'stored rate'),denominator:SCALE};
}
function convert(amountMinor,fromCurrency,toCurrency,rate){
 const parts=ratio(rate);
 const numerator=amountMinor*parts.numerator*10n**BigInt(forexCurrencies[toCurrency]);
 const denominator=parts.denominator*10n**BigInt(forexCurrencies[fromCurrency]);
 return (numerator+denominator/2n)/denominator;
}
function spreadIsValid(buy,sell){
 const bid=ratio(buy),ask=ratio(sell);
 return bid.numerator*ask.denominator<ask.numerator*bid.denominator;
}
module.exports={basis,normalize,display,oppositeSide,orient,reciprocalPairs,activeRateBoard,ratio,convert,spreadIsValid};
