'use strict';
(()=>{
 const bound=new WeakSet();
 function initialise(form){
  const status=form?.querySelector('[data-currency-account]');
  if(!status||bound.has(form))return;
  const choices=JSON.parse(status.dataset.currencyAccount);
  const currency=form.elements.namedItem(status.dataset.currencyField);
  const method=status.dataset.currencyMethod?form.elements.namedItem(status.dataset.currencyMethod):null;
  const expected=form.elements.namedItem('expectedCurrencyAccountId');
  const currencyCode=()=>currency?.selectedOptions?.[0]?.dataset.currency||currency?.value||status.dataset.currencyCode;
  function update(){
   const code=currencyCode();
   const choice=choices.find(item=>item.currency===code&&(!method||item.method===method.value));
   const message=choice?.name?`${status.dataset.currencyLabel} ${choice.name}`:
    choice?.message||'No ready account for this currency.';
   status.textContent=message;
   expected.value=choice?.accountId||'';
   (method||currency)?.setCustomValidity(choice?.accountId?'':message);
  }
  function updateCurrency(){
   if(method){
    const code=currencyCode();
    const ready=choices.filter(choice=>choice.currency===code&&choice.accountId);
    if(ready.length&&!ready.some(choice=>choice.method===method.value))method.value=ready[0].method;
   }
   update();
  }
  bound.add(form);
  currency?.addEventListener('change',updateCurrency);
  method?.addEventListener('change',update);
  form.addEventListener('reset',()=>queueMicrotask(update));
  update();
 }
 window.ClassicFinCurrencyAccount={initialise};
 document.querySelectorAll('form:has([data-currency-account])').forEach(initialise);
})();
