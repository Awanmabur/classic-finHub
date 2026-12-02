'use strict';

const funds=require('../treasury/service');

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

async function ledgerLines(conn,session,authorization,snapshot){
 if(!snapshot.acquisitionCost)return [];
 if(snapshot.sourceType!=='forex'||snapshot.originModule!=='forex'||snapshot.operation!=='sell'||snapshot.feeMinor!=='0')
  throw fail('Acquisition cost requires a standalone Forex sale at the recorded rate',409);
 const {amountMinor}=snapshot.acquisitionCost;
 const difference=BigInt(snapshot.targetMinor)-funds.signedMinor(amountMinor,{zero:false});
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

module.exports={read,normalize,matches,ledgerLines};
