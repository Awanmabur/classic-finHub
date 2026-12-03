'use strict';

const funds=require('../treasury/service');
const {models:fundedModels}=require('../funded/models');
const {forexQuoteModel}=require('../models');

const historyLimit=1000;
const fundedBuy=/^FUNDED:([0-9a-f]{24})$/;

function fail(message,status=400){return Object.assign(new Error(message),{status});}

function read(input,actor,{operation,directTrade}){
 const amount=input.acquisitionCost,reference=input.acquisitionCostEvidence;
 if((amount===undefined||amount==='')&&(reference===undefined||reference===''))return null;
 if(actor?.role!=='Tenant Owner')throw fail('Only the tenant owner can record acquisition cost',403);
 if(operation!=='sell'||!directTrade)throw fail('Acquisition cost can only be recorded with a completed Forex sale');
 if(typeof amount!=='string'||!amount.trim()||typeof reference!=='string'||reference.trim().length<5||reference.trim().length>120||/[<>\u0000-\u001f\u007f]/.test(reference))
  throw fail('Enter the acquisition cost and a purchase evidence reference');
 return {amount:amount.trim(),reference:reference.trim()};
}

function normalize(cost,currency){
 if(!cost)return undefined;
 const amountMinor=funds.major(cost.amount,currency);
 if(amountMinor<=0n)throw fail('Acquisition cost must be greater than zero');
 return {amountMinor:String(amountMinor),reference:cost.reference};
}

function matches(saved,cost,currency){
 if(!saved||!cost)return !saved&&!cost;
 const {amountMinor,reference}=normalize(cost,currency);
 return saved.amountMinor===amountMinor&&saved.reference===reference;
}

function exactMinor(value){
 const digits=String(value??'');
 return /^-?(0|[1-9]\d{0,17})$/.test(digits)?BigInt(digits):null;
}

// Read a provably consecutive suffix of the physical drawer's native books.
// Older carried cash has no defensible cost when the scan reaches its limit.
function drawerHistory(drawer,rows){
 let balance=exactMinor(drawer.bookBalanceMinor),sequence=drawer.sequence;
 if(balance===null||balance<0n||!Number.isSafeInteger(sequence)||sequence<0)return null;
 const history=[];
 for(const row of rows){
  if(balance===0n)break;
  const delta=exactMinor(row.deltaMinor);
  if(row.sequence!==sequence||exactMinor(row.balanceAfterMinor)!==balance||delta===null||delta===0n)return null;
  history.push({...row,delta,balance});
  balance-=delta;
  sequence--;
  if(balance<0n||sequence<0)return null;
 }
 if(sequence===0&&balance!==exactMinor(drawer.openingBalanceMinor))return null;
 return {opening:balance,history:history.reverse()};
}

function fifoCost(opening,history,unitsSold){
 const lot=(units,cost=null)=>({units,cost,consumed:0n});
 let lots=opening>0n?[lot(opening)]:[],head=0;
 for(const move of history){
  if(move.reset){
   // A reversal targets a particular transaction, so FIFO cannot establish
   // which costs are still represented by the remaining physical cash.
   lots=move.balance>0n?[lot(move.balance)]:[];
   head=0;
  }else if(move.delta>0n){
   lots.push(lot(move.delta,move.cost??null));
  }else{
   let used=-move.delta;
   while(used>0n){
    const first=lots[head];
    if(!first)return undefined;
    const left=first.units-first.consumed;
    const take=used<left?used:left;
    first.consumed+=take;
    used-=take;
    if(first.consumed===first.units)head++;
   }
  }
 }
 let cost=0n;
 for(let index=head;unitsSold>0n;index++){
  const first=lots[index];
  if(!first||first.cost===null)return undefined;
  const left=first.units-first.consumed;
  const take=unitsSold<left?unitsSold:left;
  // Allocate differences between cumulative integer costs. All partial sales
  // together recognize the exact original purchase cost down to the last unit.
  cost+=first.cost*(first.consumed+take)/first.units-first.cost*first.consumed/first.units;
  unitsSold-=take;
 }
 return exactMinor(cost)??undefined;
}

function matchingBuy(move,batch,purchase,quote,counterpart,settlementDrawer,foreignDrawer){
 const source=purchase.sourceSnapshot;
 const target=exactMinor(source.targetMinor),fee=exactMinor(source.feeMinor??'0');
 if(target===null||fee===null||fee<0n||target<=fee)return undefined;
 if(!quote||String(quote.manualExecutionId)!==String(purchase._id)||quote.reference!==purchase.sourceReference||
  String(quote.createdBy)!==String(purchase.createdBy)||exactMinor(quote.sourceMinor)!==move.delta||exactMinor(quote.targetMinor)!==target||
  source.reference!==quote.reference||String(source.sourceId)!==String(quote._id)||exactMinor(source.sourceMinor)!==move.delta)return undefined;
 if(!settlementDrawer||String(settlementDrawer.operatorId)!==String(purchase.createdBy)||
  String(foreignDrawer.operatorId)!==String(purchase.createdBy)||String(batch.operatingActorId)!==String(purchase.createdBy)||
  !counterpart||String(counterpart.accountId)!==String(settlementDrawer._id)||counterpart.sourceRef!==move.sourceRef||
  exactMinor(counterpart.deltaMinor)!==fee-target)return undefined;
 if(!Array.isArray(batch.journalIds)||!Array.isArray(purchase.journalIds))return undefined;
 const batchJournals=new Set(batch.journalIds.map(String)),purchaseJournals=new Set(purchase.journalIds.map(String));
 if(String(move.journalId)===String(counterpart.journalId)||![move.journalId,counterpart.journalId].every(id=>
  batchJournals.has(String(id))&&purchaseJournals.has(String(id))))return undefined;
 return target-fee;
}

async function purchaseCosts(conn,session,scope,pair,foreignDrawer,moves,batches){
 const candidates=new Map();
 for(const move of moves){
  const batch=batches.get(String(move.batchId));
  if(move.delta<=0n||move.sourceType!=='forex'||batch?.sourceType!=='forex'||batch.reversesBatchId||batch.sourceRef!==move.sourceRef)continue;
  const match=fundedBuy.exec(move.sourceRef);
  if(match)candidates.set(match[1],move);
 }
 if(!candidates.size)return new Map();
 const {fromCurrency,toCurrency}=pair;
 const {account:Account,movement:Movement}=funds.models(conn);
 const purchases=await fundedModels(conn).execution.find({
  _id:{$in:[...candidates.keys()]},branchId:scope.branchId,sourceType:'forex',action:'forex',status:'posted_manual',
  'accounts.foreignAccountId':foreignDrawer._id,'accounts.settlementAccountId':{$type:'objectId'},
  'sourceSnapshot.sourceType':'forex','sourceSnapshot.operation':'buy',
  'sourceSnapshot.originModule':'forex','sourceSnapshot.originRecordId':null,
  'sourceSnapshot.fromCurrency':fromCurrency,'sourceSnapshot.toCurrency':toCurrency
 }).select('sourceId sourceReference sourceSnapshot createdBy accounts journalIds').session(session).lean();
 if(!purchases.length)return new Map();
 const batchIds=purchases.map(purchase=>candidates.get(String(purchase._id)).batchId);
 const quotes=await forexQuoteModel(conn).find({
  _id:{$in:purchases.map(purchase=>purchase.sourceId)},branchId:scope.branchId,status:'posted_manual',
  operation:'buy',originModule:{$in:['forex',null]},originRecordId:null,fromCurrency,toCurrency
 }).select('manualExecutionId reference createdBy sourceMinor targetMinor').session(session).lean();
 const settlements=await Account.find({...scope,_id:{$in:purchases.map(purchase=>purchase.accounts.settlementAccountId)},kind:'cash',currency:toCurrency})
  .select('operatorId').session(session).lean();
 const opposite=await Movement.find({...scope,batchId:{$in:batchIds},sourceType:'forex',currency:toCurrency})
  .select('batchId accountId sourceRef deltaMinor journalId').session(session).lean();
 const quotesById=new Map(quotes.map(quote=>[String(quote._id),quote]));
 const settlementById=new Map(settlements.map(drawer=>[String(drawer._id),drawer]));
 const oppositeByBatch=new Map(opposite.map(move=>[String(move.batchId)+':'+String(move.accountId),move]));
 const costs=new Map();
 for(const purchase of purchases){
  const move=candidates.get(String(purchase._id)),batchId=String(move.batchId),settlementId=String(purchase.accounts.settlementAccountId);
  const cost=matchingBuy(move,batches.get(batchId),purchase,quotesById.get(String(purchase.sourceId)),
   oppositeByBatch.get(batchId+':'+settlementId),settlementById.get(settlementId),foreignDrawer);
  if(cost!==undefined)costs.set(batchId,cost);
 }
 return costs;
}

async function resolve(conn,session,{tenantId,branchId,foreignAccountId,fromCurrency,toCurrency,sourceMinor}){
 if(!session?.inTransaction())throw fail('Acquisition cost must be calculated within the exchange transaction',409);
 const unitsSold=exactMinor(sourceMinor);
 if(unitsSold===null||unitsSold<=0n||fromCurrency===toCurrency)return undefined;
 const {account:Account,movement:Movement,batch:Batch}=funds.models(conn);
 const scope={tenantId,branchId};
 const drawer=await Account.findOne({...scope,_id:foreignAccountId,kind:'cash',currency:fromCurrency})
  .select('bookBalanceMinor openingBalanceMinor sequence operatorId').session(session).lean();
 const available=exactMinor(drawer?.bookBalanceMinor);
 if(!drawer?.sequence||drawer.openingBalanceMinor==null||available===null||available<unitsSold)return undefined;
 const movements=await Movement.find({...scope,accountId:drawer._id,currency:fromCurrency})
  .select('sequence deltaMinor balanceAfterMinor sourceType sourceRef batchId journalId')
  .sort({sequence:-1}).limit(historyLimit).session(session).lean();
 const recorded=drawerHistory(drawer,movements);
 if(!recorded?.history.length)return undefined;
 const batches=await Batch.find({...scope,_id:{$in:recorded.history.map(move=>move.batchId)}})
  .select('sourceType sourceRef operatingActorId journalIds reversesBatchId').session(session).lean();
 const byId=new Map(batches.map(batch=>[String(batch._id),batch]));
 const history=recorded.history.map(move=>{
  const batch=byId.get(String(move.batchId));
  return {...move,reset:!batch||batch.sourceRef!==move.sourceRef||batch.sourceType!==move.sourceType||Boolean(batch.reversesBatchId)};
 });
 const lastReset=history.findLastIndex(move=>move.reset);
 // Opening cash, owner capital, transfers and other receipts have no known
 // Forex purchase cost. Only posted buys in the same settlement currency do.
 const costs=await purchaseCosts(conn,session,scope,{fromCurrency,toCurrency},drawer,history.slice(lastReset+1),byId);
 const amount=fifoCost(recorded.opening,history.map(move=>({...move,cost:costs.get(String(move.batchId))})),unitsSold);
 if(amount===undefined)return undefined;
 return {amountMinor:String(amount),reference:`CASH-FIFO:${drawer._id}:${drawer.sequence}`,method:'fifo'};
}

async function ledgerLines(conn,session,authorization,snapshot){
 if(!snapshot.acquisitionCost)return [];
 if(snapshot.sourceType!=='forex'||snapshot.originModule!=='forex'||snapshot.operation!=='sell'||snapshot.feeMinor!=='0')
  throw fail('Acquisition cost requires a standalone Forex sale at the recorded rate',409);
 const {amountMinor,method}=snapshot.acquisitionCost;
 const cost=funds.signedMinor(amountMinor,{zero:method==='fifo'});
 if(cost<0n)throw fail('Stored acquisition cost must be non-negative',409);
 const difference=BigInt(snapshot.targetMinor)-cost;
 if(difference===0n)return [];
 const gain=difference>0n;
 const counter=await funds.ensureCounterAccount(conn,session,{
  tenantId:authorization.tenant._id,branchId:snapshot.branchId,currency:snapshot.toCurrency,
  purpose:gain?'fx_realized_gain':'fx_realized_loss',actorId:authorization.actor.id
 });
 // Treasury balances the remaining settlement journal against clearing. This
 // line records only the measured difference and leaves actual funds unchanged.
 return [{currency:snapshot.toCurrency,accountId:String(counter.ledgerAccountId),side:gain?'credit':'debit',amountMinor:String(gain?difference:-difference)}];
}

module.exports={read,normalize,matches,resolve,ledgerLines,drawerHistory,fifoCost};
