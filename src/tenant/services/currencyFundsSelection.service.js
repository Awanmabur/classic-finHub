'use strict';

const forexAccountKinds=Object.freeze(['cash','wallet','bank','forex_stock']);

// Callers supply accounts they have already authorized and checked for opening
// balance and reconciliation. The first eligible kind follows the payment flow.
function selectCurrencyAccount(accounts,{currency,actorId,kinds}){
 const eligible=accounts.filter(account=>account.currency===currency&&
  (account.operatorId?String(account.operatorId)===String(actorId):account.kind!=='cash'));
 for(const kind of kinds){
  const matching=eligible.filter(account=>account.kind===kind);
  if(!matching.length)continue;
  const assigned=matching.filter(account=>account.operatorId);
  const candidates=assigned.length?assigned:matching;
  if(candidates.length===1)return {status:'ready',account:candidates[0]};
  const defaults=candidates.filter(account=>account.isDefault||account.selectionKey);
  if(defaults.length===1)return {status:'ready',account:defaults[0]};
  return {status:'ambiguous',account:null};
 }
 return {status:'missing',account:null};
}

async function withOpenCashDrawers(conn,actor,branchId,accounts,session=null){
 const currencies=[...new Set(accounts.filter(account=>account.kind==='cash').map(account=>account.currency))];
 if(!currencies.length)return accounts;
 const shifts=await require('../models').cashSessionModel(conn).find({branchId,operatorId:actor.id,currency:{$in:currencies},
  status:'open',openingVerifiedAt:{$ne:null}}).select('currency treasuryAccountId').session(session).lean();
 return accounts.filter(account=>account.kind!=='cash'||shifts.some(shift=>shift.currency===account.currency&&
  (!shift.treasuryAccountId||String(shift.treasuryAccountId)===String(account._id))));
}

module.exports={forexAccountKinds,selectCurrencyAccount,withOpenCashDrawers};
