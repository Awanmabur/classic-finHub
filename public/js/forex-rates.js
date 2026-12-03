'use strict';

(() => {
 const form=document.getElementById('forexRateProposalForm');
 if(!form)return;
 const {fromCurrency,toCurrency,side,rateBaseUnits,quotedRate,note}=form.elements;

 function syncOptions(){
  for(const option of toCurrency.options)option.disabled=option.value===fromCurrency.value;
  if(toCurrency.value===fromCurrency.value)toCurrency.value=Array.from(toCurrency.options).find(option=>!option.disabled).value;

  const quoteOnly=fromCurrency.value==='EUR'||toCurrency.value==='EUR';
  for(const option of side.options)option.disabled=quoteOnly&&option.value!=='quote';
  if(quoteOnly)side.value='quote';
 }

 fromCurrency.addEventListener('change',()=>{
  rateBaseUnits.value=['UGX','KES','SSP'].includes(fromCurrency.value)?'1000':'1';
  syncOptions();
 });
 toCurrency.addEventListener('change',syncOptions);
 syncOptions();

 for(const action of document.querySelectorAll('[data-replace-forex-rate]')){
  action.addEventListener('click',()=>{
   fromCurrency.value=action.dataset.from;
   toCurrency.value=action.dataset.to;
   side.value=action.dataset.side;
   rateBaseUnits.value=action.dataset.units;
   quotedRate.value=action.dataset.amount;
   note.value='';
   syncOptions();
   quotedRate.focus({preventScroll:true});
  });
 }
})();
