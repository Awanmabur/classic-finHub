'use strict';

const {forexRateModel}=require('../models');
const {currencyLabel}=require('../../config/currencies');
const {orient,oppositeSide}=require('./forexRateUnits.service');

function pairFilter(branchId,fromCurrency,toCurrency,side){
 return {branchId,fromCurrency,toCurrency,side,reviewedBy:{$ne:null}};
}

function classify(rates,{now=new Date(),minRemainingMs=0}={}){
 const active=rates.find(rate=>rate.status==='active');
 if(active){
  const remaining=new Date(active.expiresAt).getTime()-now.getTime();
  if(remaining>minRemainingMs)return {status:'active',rate:active};
  if(remaining>0)return {status:'expiring',rate:active};
 }
 const expired=rates.find(rate=>rate.status==='expired')||active;
 return expired?{status:'expired',rate:expired}:{status:'missing'};
}

function preferred(direct,reverse){
 if(direct.status==='active')return direct;
 if(reverse.status==='active'||direct.status==='missing'||(reverse.status==='expiring'&&direct.status==='expired'))return reverse;
 return direct;
}

async function find(conn,{branchId,fromCurrency,toCurrency,side,now=new Date(),minRemainingMs=0,session=null}){
 const Rate=forexRateModel(conn);
 const load=(from,to,filter)=>Rate.find({
  ...pairFilter(branchId,from,to,filter),status:{$in:['active','expired']}
 }).sort({status:1,expiresAt:-1,_id:-1}).limit(2).session(session).lean();
 const direct=classify(await load(fromCurrency,toCurrency,side),{now,minRemainingMs});
 if(direct.status==='active')return direct;
 const reverseSide=side?.$in?{$in:side.$in.map(oppositeSide)}:oppositeSide(side);
 const reverse=classify(await load(toCurrency,fromCurrency,reverseSide),{now,minRemainingMs});
 if(reverse.rate)reverse.rate=orient(reverse.rate,fromCurrency,toCurrency);
 return preferred(direct,reverse);
}

// A remittance conversion uses the business's Buy convention when available.
// When only a Sell price is available, it can still convert at that approved quote.
async function findConversion(conn,{now=new Date(),...direction}){
 const buy=await find(conn,{...direction,now,side:'buy'});
 if(buy.status==='active')return buy;
 const sell=await find(conn,{...direction,now,side:'sell'});
 return preferred(buy,sell);
}

function isIssue(error){
 return /^FX_RATE_(?:MISSING|EXPIRED|EXPIRING|CHANGED)$/.test(error?.code||'');
}

function remaining(rate,direction,now=Date.now()){
 const milliseconds=new Date(rate.expiresAt).getTime()-now;
 if(!(milliseconds>0))throw problem('expired',direction);
 return milliseconds;
}

function problem(status,{fromCurrency,toCurrency,side,minRemainingMs=0,canSetRate=false}){
 const pair=currencyLabel(fromCurrency)+' → '+currencyLabel(toCurrency);
 const label=(side==='buy'?'Buy':side==='sell'?'Sell':'Exchange')+' rate for '+pair;
 const messages={
  missing:'No '+label+' is set for this branch. '+(canSetRate?'Set the rate':'Ask the owner to set it')+' before continuing.',
  expired:'The '+label+' has expired. '+(canSetRate?'Renew the rate':'Ask the owner to renew it')+' before continuing.',
  expiring:'The '+label+' expires too soon'+(minRemainingMs>=60000?' (less than '+Math.ceil(minRemainingMs/60000)+' min remaining)':'')+'. '+(canSetRate?'Renew the rate.':'Ask the owner to renew it.'),
  changed:'The '+label+' changed. Check the current rate and confirm the amounts again.'
 };
 const state=Object.hasOwn(messages,status)?status:'changed';
 return Object.assign(new Error(messages[state]),{status:409,code:'FX_RATE_'+state.toUpperCase()});
}

module.exports={pairFilter,classify,preferred,find,findConversion,problem,isIssue,remaining};
