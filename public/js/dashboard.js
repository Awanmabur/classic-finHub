
(function(){
  // Browser top-layer dialog prevents sidebar clipping/positioning.
  const signoutDialog=document.getElementById('dashboardSignoutDialog');
  document.querySelectorAll('form[action="/logout"]').forEach(form=>{
    form.addEventListener('submit',()=>{
      if(signoutDialog && !signoutDialog.open && typeof signoutDialog.showModal==='function')signoutDialog.showModal();
      const button=form.querySelector('button[type="submit"]');
      if(button)button.disabled=true;
    });
    window.addEventListener('pageshow',()=>{
      if(signoutDialog?.open && typeof signoutDialog.close==='function')signoutDialog.close();
      const button=form.querySelector('button[type="submit"]');
      if(button)button.disabled=false;
    });
  });

  const side = document.getElementById('sidePanel');
  const overlay = document.getElementById('menuOverlay');
  const menuBtn = document.getElementById('menuBtn');
  const sideCloseBtn = document.getElementById('sidePanelClose');
  const mobile = window.matchMedia('(max-width:1120px)');
  const scheduleNavigation=handler=>typeof requestAnimationFrame==='function'?requestAnimationFrame(handler):handler();
  const navigation=document.getElementById('nav');
  const activeNavigation=()=>navigation?.querySelector('[aria-current="page"]');
  const keepActiveNavigationVisible=()=>{
    const active=activeNavigation();if(!active||!navigation||mobile.matches&&!side?.classList.contains('show'))return;
    const bounds=navigation.getBoundingClientRect(),item=active.getBoundingClientRect(),gap=10;
    if(item.top<bounds.top+gap)navigation.scrollTop+=item.top-bounds.top-gap;
    else if(item.bottom>bounds.bottom-gap)navigation.scrollTop+=item.bottom-bounds.bottom+gap;
  };
  const focusable = () => [...(side?.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex="0"]') || [])];
  const setMenu = (open, restoreFocus = false) => {
    const visible = mobile.matches && open;
    side?.classList.toggle('show', visible);
    overlay?.classList.toggle('show', visible);
    document.body.classList.toggle('drawerOpen', visible);
    menuBtn?.setAttribute('aria-expanded', String(visible));
    menuBtn?.setAttribute('aria-label', visible ? 'Close menu' : 'Open menu');
    if (side) side.inert = mobile.matches && !visible;
    if (visible) { (activeNavigation()||focusable()[0])?.focus({preventScroll:true});scheduleNavigation(keepActiveNavigationVisible); }
    else if (restoreFocus) menuBtn?.focus();
  };
  menuBtn?.addEventListener('click', () => setMenu(!side?.classList.contains('show')));
  sideCloseBtn?.addEventListener('click', () => setMenu(false, true));
  overlay?.addEventListener('click', () => setMenu(false, true));
  mobile.addEventListener('change', () => setMenu(false));
  document.addEventListener('keydown', event => {
    if (!side?.classList.contains('show')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setMenu(false, true);
    } else if (event.key === 'Tab') {
      const items = focusable();
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  });
  setMenu(false);
  scheduleNavigation(keepActiveNavigationVisible);
  document.fonts?.ready.then(keepActiveNavigationVisible);
  window.addEventListener?.('pageshow',keepActiveNavigationVisible);
  if(navigation&&typeof ResizeObserver!=='undefined')new ResizeObserver(()=>scheduleNavigation(keepActiveNavigationVisible)).observe(navigation);

  // Keep native scrolling, and make wider tables discoverable and keyboard reachable.
  if(document.body?.dataset?.workspace==='tenant'){
    const scrollers=[...document.querySelectorAll('#workspaceContent :is(.tableWrap,.cardBody,.networkTariffScroll)>table')]
      .map(table=>{
        const container=table.parentElement;
        return {
          table,container,
          addedTabStop:!container.hasAttribute('tabindex'),
          addedRole:!container.hasAttribute('role'),
          addedLabel:!(container.hasAttribute('aria-label')||container.hasAttribute('aria-labelledby')),
          label:table.caption?.textContent.trim()||
            container.closest('.card')?.querySelector('.cardHead :is(b,h2,h3)')?.textContent.trim()||'Scrollable table'
        };
      });
    const refreshTables=()=>{
      for(const {container,addedTabStop,addedRole,addedLabel,label} of scrollers){
        const wide=container.clientWidth>0&&container.scrollWidth>container.clientWidth+1&&
          ['auto','scroll'].includes(getComputedStyle(container).overflowX);
        container.toggleAttribute('data-table-overflow',wide);
        for(const [attribute,value,added] of [
          ['tabindex','0',addedTabStop],['role','region',addedRole],['aria-label',label,addedLabel]
        ]){
          if(!added)continue;
          if(wide)container.setAttribute(attribute,value);
          else container.removeAttribute(attribute);
        }
      }
    };
    if(scrollers.length){
      refreshTables();
      if(typeof ResizeObserver==='function'){
        const observer=new ResizeObserver(refreshTables);
        for(const {table,container} of scrollers){
          observer.observe(table);
          observer.observe(container);
        }
      }else window.addEventListener('resize',refreshTables);
      document.addEventListener('toggle',event=>{
        if(event.target.tagName==='DETAILS')refreshTables();
      },true);
      document.fonts?.ready.then(refreshTables);
    }
  }

  // Role templates are presentation defaults, never client authorization.
  // The server validates every assignment against the actual subscription.
  document.querySelectorAll('[data-role-module-select]').forEach(select=>{
    const form=select.closest('form'),inputs=form?.querySelectorAll('[data-role-module-choice]')||[];
    const editingTemplate=form?.hasAttribute('data-role-default-editor');
    const sync=(useDefaults)=>{
      const option=select.selectedOptions[0];
      const available=new Set((option?.dataset.availableModules||'').split(',').filter(Boolean));
      const defaults=new Set((option?.dataset.defaultModules||'').split(',').filter(Boolean));
      for(const checkbox of inputs){
        checkbox.disabled=!available.has(checkbox.value);
        if(useDefaults)checkbox.checked=available.has(checkbox.value)&&defaults.has(checkbox.value);
        else if(checkbox.disabled)checkbox.checked=false;
        checkbox.closest('label')?.classList.toggle('moduleChoiceUnavailable',checkbox.disabled);
      }
      if(editingTemplate){
        const revision=form.querySelector('[data-role-default-revision]');
        if(revision)revision.value=option?.dataset.templateRevision||'0';
      }
    };
    select.addEventListener('change',()=>sync(true));
    sync(editingTemplate||form?.dataset.roleDefaultInitial==='true');
  });

  const search = document.getElementById('search');
  search?.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    document.querySelectorAll('[data-search-row]').forEach((row) => {
      row.style.display = row.textContent.toLowerCase().includes(q) ? '' : 'none';
    });
  });

  // Choosing a branch fills its already-configured currency; the server validates
  // both values again. No account identifiers or balances are fetched here.
  document.querySelectorAll('select[data-currency-target]').forEach(branch => {
    const currency=document.getElementById(branch.dataset.currencyTarget);
    if(!currency) return;
    const sync=()=>{
      const value=branch.selectedOptions[0]?.dataset.currency;
      if(value && [...currency.options].some(option=>option.value===value))currency.value=value;
    };
    branch.addEventListener('change',sync);
    sync();
  });

  document.querySelectorAll('[data-confirm]').forEach((el) => {
    el.addEventListener('click', (event) => {
      if (!confirm(el.getAttribute('data-confirm'))) event.preventDefault();
    });
  });

  document.querySelectorAll('[data-module-record-allocation]').forEach(select=>{
    const input=select.form?.elements.namedItem('recordsPerMonth');
    if(!input)return;
    let previousPositive=Number(input.value)>0?input.value:'1000';
    const sync=()=>{
      const required=select.selectedOptions[0]?.dataset.requiresRecords==='true';
      if(Number(input.value)>0)previousPositive=input.value;
      input.min=required?'1':'0';input.max=required?'1000000':'0';
      input.value=required?previousPositive:'0';input.readOnly=!required;
    };
    select.addEventListener('change',sync);sync();
  });

  // External event handling keeps the dashboard functional under a strict script CSP.
  document.querySelectorAll('[data-select-on-focus]').forEach(el => el.addEventListener('focus', () => el.select()));

  document.querySelectorAll('[data-tenant-create-form]').forEach(form => {
    const status = form.querySelector('[data-tenant-form-status]');
    const submit = form.querySelector('button[type="submit"]');
    const label = submit?.textContent;
    form.addEventListener('invalid', event => {
      if (status) {
        status.hidden = false;
        status.textContent = 'Please check the form. ' + event.target.validationMessage;
      }
    }, true);
    form.addEventListener('submit', () => {
      if (status) {
        status.hidden = false;
        status.textContent = 'Creating the tenant and preparing the owner invitation…';
      }
      if (submit) { submit.disabled = true; submit.textContent = 'Creating tenant…'; }
    });
    window.addEventListener('pageshow', () => {
      if (submit) { submit.disabled = false; submit.textContent = label; }
      if (status) status.hidden = true;
    });
  });

  let approvedFieldNumber=0;
  const initialiseApprovedFields = form => {
    form.querySelectorAll('label.field').forEach(outer=>{
      const control=[...outer.children].find(node=>node.matches('input,select,textarea,.control')&&!node.matches('input[type="hidden"],input[type="checkbox"],input[type="radio"]'));
      if(!control)return;
      const field=document.createElement('div');
      for(const attribute of outer.attributes){if(attribute.name!=='for')field.setAttribute(attribute.name,attribute.value);}
      const label=document.createElement('label');
      for(const node of [...outer.childNodes]){if(node===control)break;if(node.nodeType===1&&node.matches('input[type="hidden"]'))field.append(node);else label.append(node);}
      const input=control.matches('input,select,textarea')?control:control.querySelector('input,select,textarea');
      if(input){if(!input.id)input.id='approved-field-'+(++approvedFieldNumber);label.htmlFor=input.id;}
      field.append(label);
      if(control.matches('input,select,textarea')){const wrapper=document.createElement('div');wrapper.className='control';control.classList.remove('control');wrapper.append(control);field.append(wrapper);}else field.append(control);
      while(outer.firstChild)field.append(outer.firstChild);outer.replaceWith(field);
    });
  };
  document.querySelectorAll('[data-mobile-money-form],[data-transfer-form],[data-forex-form],#directoryForm,[data-expense-form],[data-funded-form],[data-payout-form],[data-cash-open-form]').forEach(initialiseApprovedFields);

  // Mobile Money uses the same server-issued form on its pages and in the sheet.
  // The preview is for display only; amounts and branch assignment are checked
  // again by the server when the operation is recorded.
  const initialiseMobileMoneyForm = (form, onOperationChange) => {
    if (!form?.matches('[data-mobile-money-form]')||form.dataset.unifiedCurrency==='true') return;
    const amount = form.elements.namedItem('amount');
    const fee = form.elements.namedItem('fee');
    const currencyControl = form.elements.namedItem('currency');
    const networkControl=form.elements.namedItem('network');
    const currencyField=form.querySelector('[data-mobile-currency-field]');
    const marketLabel=form.querySelector('[data-mobile-currency-label]');
    const syncNetworkCurrency=()=>{
      const code=networkControl?.selectedOptions?.[0]?.dataset.marketCurrency||networkControl?.dataset.marketCurrency||'';
      networkControl?.setCustomValidity(code&&!Array.from(currencyControl?.options||[]).some(option=>option.value===code)?'This branch does not support the selected network currency. Ask the administrator to enable it.':'');
      if(code&&currencyControl?.querySelector('option[value="'+code+'"]'))currencyControl.value=code;
      if(currencyField)currencyField.hidden=Boolean(code);
      if(marketLabel)marketLabel.textContent=currencyControl?.value||form.dataset.currency;
      const phone=form.elements.namedItem('customerPhone');
      const prefix={UGX:'+256...',SSP:'+211...',KES:'+254...'}[code||currencyControl?.value];
      if(phone&&prefix)phone.placeholder=prefix;
      if(currencyControl)currencyControl.dispatchEvent(new Event('change',{bubbles:true}));
    };
    networkControl?.addEventListener('change',syncNetworkCurrency);
    const selectedCurrency = () => currencyControl?.value || form.dataset.currency;
    const toMinor = (value,decimals) => {
      const match = String(value || '').match(/^(\d+)(?:\.(\d{1,2}))?$/);
      if (!match || (match[2] || '').length > decimals) return null;
      return BigInt(match[1]) * (10n ** BigInt(decimals)) + BigInt((match[2] || '').padEnd(decimals, '0') || '0');
    };
    const updateTotal = () => {
      const currency=selectedCurrency(),decimals=currency==='UGX'?0:2;
      form.dataset.currency=currency;form.dataset.currencyLabel=currency==='KES'?'KSH':currency;
      const pattern=decimals?'[0-9]{1,11}([.][0-9]{1,2})?':'[0-9]{1,11}';amount.pattern=pattern;fee.pattern=pattern;
      const amountMinor = toMinor(amount.value,decimals), feeMinor = toMinor(fee.value,decimals);
      fee.setCustomValidity(amountMinor !== null && feeMinor !== null && feeMinor > amountMinor ? 'Fee / commission cannot exceed the amount.' : '');
      const total = form.querySelector('[data-mobile-total]');
      if (!total) return;
      const totalLabel=form.querySelector('[data-mobile-total-label]');
      if(totalLabel)totalLabel.textContent=form.dataset.operation==='cash_out'?'Total customer receives':'Total customer pays';
      if (amountMinor === null || amountMinor <= 0n || feeMinor === null || feeMinor > amountMinor) { total.textContent = '—'; return; }
      const collected=(form.elements.namedItem('feeTreatment')?.value||form.querySelector('[data-wallet-account]')?.selectedOptions[0]?.dataset.feeTreatment)==='payment_collected';
      const totalMinor = amountMinor + (collected?(form.dataset.operation === 'cash_in' ? feeMinor : -feeMinor):0n);
      total.textContent = (form.dataset.currencyLabel || currency) + ' ' + (Number(totalMinor) / 10 ** decimals).toLocaleString('en-US', {minimumFractionDigits:decimals, maximumFractionDigits:decimals});
    };
    amount.addEventListener('input', updateTotal);
    fee.addEventListener('input', updateTotal);
    currencyControl?.addEventListener('change',updateTotal);
    form.addEventListener('reset',()=>queueMicrotask(updateTotal));
    form.querySelectorAll('[data-mobile-operation]').forEach(tab => tab.addEventListener('click', event => {
      if (!onOperationChange) return; // Real page links remain usable without a dialog.
      event.preventDefault();
      const kind = tab.dataset.mobileOperation;
      if (!onOperationChange(kind)) return;
      form.dataset.operation = kind;
      form.querySelector('[data-mobile-operation-label]').value = kind === 'cash_in' ? 'Deposit' : 'Withdrawal';
      form.querySelectorAll('[data-mobile-operation]').forEach(option => {
        const selected = option === tab;
        option.classList.toggle('active', selected);
        if (selected) option.setAttribute('aria-current', 'page'); else option.removeAttribute('aria-current');
      });
      updateTotal();
    }));
    syncNetworkCurrency();
    updateTotal();
  };
  document.querySelectorAll('[data-mobile-money-form]').forEach(form => initialiseMobileMoneyForm(form));

  const operationBindings = new WeakSet();
  const operationMinor = (text,scale,maxWholeDigits=9) => {
    if(!/^(?:0|[1-9]\d{0,9})(?:\.\d{1,8})?$/.test(String(text||'')))return null;
    const [whole,part='']=String(text).split('.');
    if(part.length>scale||whole.length>maxWholeDigits)return null;
    return BigInt(whole)*10n**BigInt(scale)+BigInt(part.padEnd(scale,'0')||'0');
  };
  const operationAmount = (amount,code) => {
    const scale=code==='UGX'?0:2,factor=10n**BigInt(scale),n=amount<0n?-amount:amount;
    return `${code==='KES'?'KSH':code} ${amount<0n?'-':''}${(n/factor).toString().replace(/\B(?=(\d{3})+(?!\d))/g,',')}${scale?'.'+(n%factor).toString().padStart(scale,'0'):''}`;
  };
  const mobileFundsBindings=new WeakSet();
  const initialiseMobileFunds=form=>{
    if(!form?.matches('[data-mobile-money-form]')||form.dataset.unifiedCurrency==='true'||mobileFundsBindings.has(form))return;
    const wallet=form.querySelector('[data-wallet-account]');
    if(!wallet)return;mobileFundsBindings.add(form);
    const network=form.elements.namedItem('network'),method=form.elements.namedItem('paymentMethod'),amount=form.elements.namedItem('amount'),fee=form.elements.namedItem('fee'),currencyControl=form.elements.namedItem('currency');
    const selectedCurrency=()=>currencyControl?.value||form.dataset.currency;
    const parse=value=>{
      const scale=selectedCurrency()==='UGX'?0:2;
      const match=String(value||'').match(/^(\d{1,11})(?:\.(\d{1,2}))?$/);if(!match||(match[2]||'').length>scale)return null;
      return BigInt(match[1])*10n**BigInt(scale)+BigInt((match[2]||'').padEnd(scale,'0')||'0');
    };
    const refresh=()=>{
      const currency=selectedCurrency(),current=wallet.value,available=[];
      for(const option of wallet.options){if(!option.value)continue;const visible=option.dataset.network===network.value&&option.dataset.currency===currency;option.hidden=!visible;option.disabled=!visible||option.dataset.state!=='active'||option.dataset.reconciliation!=='matched'||!/^\d{1,34}$/.test(option.dataset.expectedMinor||'');if(!option.disabled)available.push(option);}
      if(!available.some(option=>option.value===current)){
        const own=available.filter(option=>option.dataset.assigned==='true'),eligible=own.length?own:available,defaults=eligible.filter(option=>option.dataset.default==='true');
        wallet.value=defaults.length===1?defaults[0].value:eligible.length===1?eligible[0].value:'';
      }
      const walletField=form.querySelector('[data-wallet-account-field]');
      if(walletField)walletField.hidden=available.length===1&&Boolean(wallet.value);
      // Mobile Money agent deposit/withdrawal always exchanges cash and provider float.
      // Customer wallet balances and bank transfers remain separate operational modules.
      const payment=form.querySelector('[data-payment-account]');
      const paymentField=form.querySelector('[data-payment-account-field]');
      if(payment&&paymentField){
        const validAccounts=[];
        for(const option of payment.options){
          if(!option.value)continue;
          const eligible=option.dataset.method==='Cash'&&option.dataset.assigned==='true'&&
            option.dataset.currency===currency&&option.dataset.state==='active'&&
            option.dataset.reconciliation==='matched'&&option.dataset.opened==='true';
          option.disabled=!eligible;option.hidden=!eligible;
          if(eligible)validAccounts.push(option);
        }
        const configuredDrawer=wallet.selectedOptions?.[0]?.dataset.cashDrawer||'';
        // Never allow the teller to choose a cash drawer. Server independently
        // recomputes the mapping, checks branch, operator, approval and shift.
        const mapped=configuredDrawer?validAccounts.filter(option=>option.value===configuredDrawer):[];
        const resolved=configuredDrawer?
          (mapped.length===1?mapped[0]:null):
          (validAccounts.length===1?validAccounts[0]:null);
        payment.value=resolved?.value||'';
        payment.disabled=!resolved;
        payment.required=false;
        paymentField.hidden=true;
        const notice=form.querySelector('[data-momo-account-notice]');
        const problem=wallet.value&&!resolved?
          (validAccounts.length===0?
            'No approved cash drawer belongs to this login. Sign in as the operator assigned to the physical drawer and verified cash shift; do not create another drawer.':
            configuredDrawer?
              'This wallet is linked to a drawer that is unavailable to this operator. The Tenant Owner should check the account mapping.':
              'More than one approved drawer is available. The Tenant Owner must link this wallet to the correct physical drawer once in Treasury.'):'';
        wallet.setCustomValidity(problem);
        if(notice){notice.textContent=problem;notice.hidden=!problem;}
      }
      const chosenCash=payment?.value||'';
      const chosenWallet=wallet.value||'';
      for(const stat of form.querySelectorAll('[data-balance-kind]')){
        stat.hidden=stat.dataset.balanceCurrency!==currency||
          (stat.dataset.balanceKind==='wallet'&&stat.dataset.balanceAccount!==chosenWallet)||
          (stat.dataset.balanceKind==='cash'&&stat.dataset.balanceAccount!==chosenCash);
      }
    };
    const update=()=>{
      const currency=selectedCurrency();
      const option=wallet.selectedOptions[0],value=parse(amount.value),charge=parse(fee.value||'0'),treatment=option?.dataset.feeTreatment||'record_only';
      const policy=form.querySelector('[data-wallet-fee-policy]');if(policy){policy.value=treatment;policy.disabled=!option?.value;}
      const before=option?.value&&/^\d{1,34}$/.test(option.dataset.expectedMinor||'')?BigInt(option.dataset.expectedMinor):null;
      const after=before!==null&&value!==null&&charge!==null?before+(form.dataset.operation==='cash_in'?-value:value)+(treatment==='wallet_commission'?charge:0n):null;
      amount.setCustomValidity(value!==null&&value<=0n?'Enter an amount greater than zero.':after!==null&&after<0n?'The selected wallet has insufficient funds.':'');
      const label=form.querySelector('[data-mobile-total-label]');if(label)label.textContent=form.dataset.operation==='cash_out'?'Total customer receives':'Total customer pays';
      const total=form.querySelector('[data-mobile-total]');if(total)total.textContent=value!==null&&value>0n&&charge!==null&&charge<=value?operationAmount(value+(treatment==='payment_collected'?(form.dataset.operation==='cash_in'?charge:-charge):0n),currency):'—';
    };
    network.addEventListener('change',()=>{refresh();update();});method.addEventListener('change',()=>{refresh();update();});
    currencyControl?.addEventListener('change',()=>{refresh();update();});
    form.addEventListener('input',update);form.addEventListener('change',update);form.addEventListener('reset',()=>queueMicrotask(()=>{refresh();update();}));
    refresh();update();
  };
  document.querySelectorAll('[data-mobile-money-form]').forEach(initialiseMobileFunds);
  // Keep the approved compact report controls; a known network supplies its
  // currency. The tenant can still explicitly request All networks.
  document.querySelectorAll('.mobileMoneyFilters [data-momo-report-period]').forEach(period=>{
    const form=period.form;
    const sync=()=>{
      for(const field of form.querySelectorAll('[data-momo-custom-date]'))field.hidden=period.value!=='custom';
    };
    period.addEventListener('change',sync);
    sync();
  });
  document.querySelectorAll('.mobileMoneyFilters [data-momo-filter-network]').forEach(network=>{
    const form=network.form,currency=form?.elements.namedItem('currency');
    const wrapper=form?.querySelector('[data-momo-filter-currency]');
    if(!currency)return;
    network.addEventListener('change',()=>{
      const fixed=network.selectedOptions?.[0]?.dataset.marketCurrency||'';
      currency.value=fixed||'';
      if(wrapper)wrapper.hidden=Boolean(fixed);
    });
  });


  const initialiseOperationForm = form => {
    if(!form?.matches('[data-transfer-form],[data-forex-form],form:has([data-account-currency])')||operationBindings.has(form))return;
    operationBindings.add(form);
    if(form.matches('[data-transfer-form]')){
      const update=()=>{
        const currency=form.elements.namedItem('currency')?.value||form.dataset.currency;
        form.dataset.currency=currency;
        const destination=form.elements.namedItem('destinationBranchId');if(destination){for(const option of destination.options){if(!option.value)continue;option.disabled=Boolean(option.dataset.currencies)&&!option.dataset.currencies.split(',').includes(currency);}if(destination.selectedOptions[0]?.disabled)destination.value='';}
        const scale=currency==='UGX'?0:2;
        const amount=operationMinor(form.elements.namedItem('amount').value,scale),fee=operationMinor(form.elements.namedItem('fee').value,scale);
        form.querySelector('[data-transfer-total]').textContent=amount!==null&&amount>0n&&fee!==null?operationAmount(amount+fee,form.dataset.currency):'—';
      };
      form.addEventListener('input',update);form.addEventListener('change',update);form.addEventListener('reset',()=>queueMicrotask(update));update();
    }
    if(form.querySelector('[data-account-currency]')){
      const currency=form.elements.namedItem('currency'),kind=form.elements.namedItem('kind'),source=form.elements.namedItem('sourceId'),destination=form.elements.namedItem('destinationId'),channel=form.elements.namedItem('paymentChannel');
      const update=()=>{
        const transfer=kind?.value==='transfer_request';
        form.querySelectorAll('select:has([data-account-currency])').forEach(select=>{
          for(const option of select.options){
            if(!option.value)continue;
            const sameAccount=select===destination&&Boolean(source?.value)&&option.value===source.value;
            option.hidden=option.dataset.accountCurrency!==currency.value||sameAccount;option.disabled=option.hidden;
          }
          if(select.selectedOptions[0]?.disabled)select.value='';
        });
        if(destination){
          destination.disabled=!transfer;destination.required=transfer;
          const field=form.querySelector('[data-banking-destination-field]');if(field)field.hidden=!transfer;
          if(!transfer)destination.value='';
        }
        if(channel){
          for(const option of channel.options){option.hidden=(option.dataset.bankingChannel==='transfer')!==transfer;option.disabled=option.hidden;}
          if(!channel.value||channel.selectedOptions[0]?.disabled)channel.value=[...channel.options].find(option=>!option.disabled)?.value||'';
        }
        const available=source?[...source.options].filter(option=>option.value&&!option.disabled).length:0;
        const insufficient=available<(transfer?2:1),submit=form.querySelector('[data-banking-submit]'),status=form.querySelector('[data-banking-choices-status]');
        if(submit)submit.disabled=insufficient;
        if(status)status.textContent=insufficient?(transfer?'Account transfers need two different accounts in the selected currency.':'No customer account is available in the selected currency.'):'';
      };
      currency?.addEventListener('change',update);kind?.addEventListener('change',update);source?.addEventListener('change',update);
      form.addEventListener('reset',()=>queueMicrotask(update));if(currency)update();
    }
    if(form.matches('[data-forex-form]')){
      const rate=form.elements.namedItem('rateId'),validity=form.elements.namedItem('validMinutes'),commission=form.elements.namedItem('commission');
      const fromField=form.querySelector('[data-forex-currency="from"]'),toField=form.querySelector('[data-forex-currency="to"]');
      const notice=form.querySelector('[data-forex-rate-notice]'),status=form.querySelector('[data-forex-rate-status]');
      const submit=form.querySelector('[data-forex-save]'),output=form.querySelector('[data-forex-total]');
      const foreignAccount=form.querySelector('[data-forex-account="from"]'),settlementAccount=form.querySelector('[data-forex-account="to"]');
      const direct=Boolean(foreignAccount&&settlementAccount),accountStatus=form.querySelector('[data-forex-account-status]');
      const costCurrency=form.querySelector('[data-forex-cost-currency]');
      if(!rate||!fromField||!toField||!output)return;
      const expiredPairs=new Set((status?.dataset.expiredPairs||'').split(' '));
      const label=code=>code==='KES'?'KSH':code;
      const expiry=option=>Date.parse(option.dataset.expiresAt);
      const minValidityMs=direct?0:5*60000+1000;
      let timer;
      const setDestinations=()=>{
        if(toField?.tagName!=='SELECT')return;
        for(const option of toField.options){option.disabled=option.value===fromField.value;option.hidden=option.disabled;}
        if(!toField.value||toField.selectedOptions[0]?.disabled)
          toField.value=[...toField.options].find(option=>!option.disabled)?.value||'';
      };
      const matchAccounts=(select,currency)=>{
        const matching=[...select.options].filter(option=>option.value&&option.dataset.currency===currency);
        for(const option of select.options){if(option.value)option.hidden=option.disabled=!matching.includes(option);}
        if(!matching.includes(select.selectedOptions[0])){
          const defaults=matching.filter(option=>option.dataset.default==='true');
          select.value=matching.length===1?matching[0].value:defaults.length===1?defaults[0].value:'';
        }
        return matching.length>0;
      };
      const update=()=>{
        const now=Date.now();
        setDestinations();
        const from=fromField.value,to=toField.value;
        const fromReady=!direct||matchAccounts(foreignAccount,from);
        const toReady=!direct||matchAccounts(settlementAccount,to);
        if(accountStatus)accountStatus.textContent=!fromReady||!toReady?'Choose a pair with both money accounts ready. Cash drawers need an open Cash Day.':'';
        if(costCurrency)costCurrency.textContent=label(to);
        const pair=[...rate.options].filter(option=>option.value&&option.dataset.from===from&&option.dataset.to===to);
        const unexpired=pair.filter(option=>expiry(option)>now+minValidityMs);
        const directSides=new Set(unexpired.filter(option=>option.dataset.reverse!=='true').map(option=>option.dataset.side));
        const available=unexpired.filter(option=>option.dataset.reverse!=='true'||!directSides.has(option.dataset.side));
        for(const option of rate.options){if(option.value)option.hidden=option.disabled=!available.includes(option);}
        if(!available.some(option=>option.value===rate.value))rate.value=available[0]?.value||'';
        const option=rate.selectedOptions[0];
        const rateName=status?.dataset.rateName||'Exchange';
        const pairLabel=rateName+' rate for '+label(from)+' → '+label(to);
        const problem=!from||!to?'Enable another currency for this branch before recording an exchange.':
          pair.some(item=>expiry(item)>now)?pairLabel+' expires too soon to create a quote.':
          pair.some(item=>expiry(item)<=now)||expiredPairs.has(from+':'+to)?pairLabel+' has expired.':
          'No '+pairLabel+' is set for this branch.';
        if(status){status.textContent=rate.value?'':problem+(from&&to&&status.dataset.canSet!=='true'?' Ask the owner to update the rate.':'');}
        if(notice)notice.hidden=Boolean(rate.value);
        if(submit&&!form.hasAttribute?.('aria-busy')&&!form.dataset.operationSaving)submit.disabled=!rate.value||!fromReady||!toReady;
        window.clearTimeout?.(timer);
        const nextBoundary=pair.flatMap(item=>[expiry(item)-minValidityMs,expiry(item)]).filter(at=>at>now).sort((a,b)=>a-b)[0];
        if(nextBoundary&&form.isConnected)timer=window.setTimeout?.(()=>{if(form.isConnected)update();}, Math.min(nextBoundary-now+10,2147483647));
        if(validity&&option?.dataset.expiresAt){
          const expiresAt=expiry(option),previous=Number(validity.value)||15;
          if(validity.tagName==='SELECT'){
            for(const minutes of validity.options){minutes.hidden=!Number.isFinite(expiresAt)||expiresAt<=now+Number(minutes.value)*60000+1000;minutes.disabled=minutes.hidden;}
            if(!validity.value||validity.selectedOptions[0]?.disabled)validity.value=[...validity.options].filter(minutes=>!minutes.disabled&&Number(minutes.value)<=previous).at(-1)?.value||[...validity.options].find(minutes=>!minutes.disabled)?.value||'';
          }else{const maximum=Math.min(60,Math.floor((expiresAt-now-1000)/60000));validity.value=Number.isFinite(maximum)&&maximum>=5?String(Math.min(15,maximum)):'';}
        }
        rate.setCustomValidity(!rate.value?problem:validity&&!validity.value?'Choose a rate with sufficient remaining validity.':'');
        const source=from?operationMinor(form.elements.namedItem('amount').value,from==='UGX'?0:2):null;
        const scaled=option?.dataset.rate?operationMinor(option.dataset.rate,8,10):null;
        commission?.setCustomValidity('');
        if(source===null||source<=0n||scaled===null||scaled<=0n||!to){output.textContent='—';return;}
        const inverse=option.dataset.reverse==='true';
        const numerator=source*(inverse?100000000n:scaled)*10n**BigInt(to==='UGX'?0:2);
        const denominator=(inverse?scaled:100000000n)*10n**BigInt(from==='UGX'?0:2);
        const converted=(numerator+denominator/2n)/denominator,fee=operationMinor(commission?.value||'0',to==='UGX'?0:2),operation=form.elements.namedItem('operation')?.value||'quote';
        const invalidFee=fee===null||fee>converted||operation==='buy'&&fee===converted;
        if(commission&&invalidFee)commission.setCustomValidity(fee===null?'Enter a commission in the settlement currency’s precision.':operation==='buy'?'Commission must leave a positive amount for the customer.':'Commission cannot exceed the quoted settlement amount.');
        if(invalidFee){output.textContent='—';return;}
        output.textContent=operationAmount(operation==='buy'?converted-fee:operation==='sell'?converted+fee:converted,to)+(direct?'':' (indicative)');
      };
      form.addEventListener('input',event=>{if(event.target!==fromField&&event.target!==toField)update();});
      rate.addEventListener('change',update);
      fromField.addEventListener('change',update);
      toField.addEventListener('change',update);
      form.addEventListener('submit',event=>{update();if(!rate.value||validity&&!validity.value){event.preventDefault();rate.reportValidity();}},{capture:true});
      form.addEventListener('classicfin:submit-restored',update);
      form.addEventListener('reset',()=>queueMicrotask(update));update();
    }
  };
  document.querySelectorAll('[data-transfer-form],[data-forex-form],form:has([data-account-currency])').forEach(initialiseOperationForm);
  const payoutBindings=new WeakSet();
  const initialisePayoutForm=form=>{
    if(!form?.matches('[data-payout-form]')||payoutBindings.has(form))return;
    const drawer=form.querySelector('[data-payout-account]');
    if(!drawer)return;
    payoutBindings.add(form);
    const rate=form.elements.namedItem('rateChoice');
    const rateField=form.querySelector('[data-payout-rate-field]');
    const status=form.querySelector('[data-payout-status]');
    const amount=form.querySelector('.sumRow [data-payout-amount]');
    const submit=form.querySelector('[data-payout-submit]');
    const refresh=form.querySelector('[data-payout-refresh]');
    const windowMs=Number(form.dataset.payoutRateWindow);
    const verificationExpires=Number(form.dataset.payoutTokenExpires);
    let timer;
    const update=()=>{
      clearTimeout(timer);
      if(!form.isConnected)return false;
      const now=Date.now(),option=drawer.selectedOptions[0];
      const choice=option?.dataset.payoutRate||'',pair=option?.dataset.payoutPair;
      const expires=Number(option?.dataset.payoutRateExpires);
      const expired=verificationExpires<=now;
      const issue=expired?'PIN verification expired. Check the PIN again.':
        choice&&expires<=now?'The Buy rate for '+pair+' has expired. Refresh the payout.':
        choice&&expires<=now+windowMs?'The Buy rate for '+pair+' expires too soon. Refresh the payout.':'';
      if(rate){rate.value=choice;rateField.hidden=true;}
      if(amount)amount.textContent=issue?'—':option?.dataset.payoutAmount||'—';
      status.textContent=issue;
      status.hidden=!issue;
      refresh.hidden=!issue;
      drawer.setCustomValidity(issue);
      submit.disabled=Boolean(issue||!drawer.value);
      const next=[verificationExpires,expires-windowMs,expires].filter(time=>time>now);
      if(next.length)timer=setTimeout(update,Math.min(...next)-now);
      return !submit.disabled;
    };
    drawer.addEventListener('change',()=>{
      const confirmed=form.elements.namedItem('confirmPayoutCompleted');
      if(confirmed)confirmed.checked=false;
      update();
    });
    form.addEventListener('reset',()=>queueMicrotask(update));
    form.addEventListener('submit',event=>{if(!update())event.preventDefault();},{capture:true});
    update();
  };
  document.querySelectorAll('[data-payout-form]').forEach(initialisePayoutForm);

  document.querySelectorAll('[data-wallet-funding-form]').forEach(form=>{
    const source=form.elements.namedItem('sourceAccountId'),destination=form.elements.namedItem('destinationAccountId'),submit=form.querySelector('[data-funding-submit]'),status=form.querySelector('[data-funding-choices-status]');
    if(!source||!destination)return;
    const compatible=(from,to)=>Boolean(from?.value&&to?.value&&from.value!==to.value&&from.dataset.branchId&&from.dataset.currency&&from.dataset.branchId===to.dataset.branchId&&from.dataset.currency===to.dataset.currency&&(!from.dataset.operatorId||!to.dataset.operatorId||from.dataset.operatorId===to.dataset.operatorId));
    const update=()=>{
      const selected=source.selectedOptions[0];let available=0;
      for(const option of destination.options){
        if(!option.value)continue;
        option.hidden=Boolean(source.value)&&!compatible(selected,option);option.disabled=option.hidden;
        if(source.value&&!option.disabled)available++;
      }
      if(destination.selectedOptions[0]?.disabled)destination.value='';
      destination.disabled=!source.value;
      if(submit)submit.disabled=!compatible(selected,destination.selectedOptions[0]);
      if(status)status.textContent=!source.value?'Choose a funding source to see compatible destinations.':!available?'No other eligible account uses this source’s branch, currency and operator assignment.':'';
    };
    source.addEventListener('change',update);destination.addEventListener('change',update);form.addEventListener('reset',()=>queueMicrotask(update));update();
  });

  // The launcher uses the same server partials as module pages. Cached entry
  // choices never replace the POST's live authorization or financial checks.
  const transactionDialog = document.getElementById('transactionDialog');
  if (transactionDialog && typeof transactionDialog.showModal === 'function') {
    const operations = Object.freeze({
      cash_in: {page:'/tenant/mobile-money/cash-in',form:'/tenant/mobile-money/cash-in',action:'/tenant/mobile-money/cash-in',title:'Mobile Money - Deposit',description:'Only mobile money fields are shown.'},
      cash_out: {page:'/tenant/mobile-money/cash-out',form:'/tenant/mobile-money/cash-out',action:'/tenant/mobile-money/cash-out',title:'Mobile Money - Withdrawal',description:'Only mobile money fields are shown.'},
      transfer: {page:'/tenant/money-transfer/send',form:'/tenant/money-transfer/requests',action:'/tenant/money-transfer/requests',title:'New transaction'},
      payout: {page:'/tenant/funded/payout',form:'/tenant/funded/payout',action:'/tenant/funded/payout',title:'Payout by PIN',keepOpenAfterPost:true},
      banking_deposit: {page:'/tenant/banking/deposit',form:'/tenant/banking/requests',action:'/tenant/banking/requests',entryKind:'deposit_request',title:'Banking - Deposit'},
      banking_withdrawal: {page:'/tenant/banking/withdraw',form:'/tenant/banking/requests',action:'/tenant/banking/requests',entryKind:'withdrawal_request',title:'Banking - Withdraw'},
      banking_transfer: {page:'/tenant/banking/transfer',form:'/tenant/banking/requests',action:'/tenant/banking/requests',entryKind:'transfer_request',title:'Banking - Account transfer'},
      customer: {page:'/tenant/customers/new',form:'/tenant/customers',action:'/tenant/customers',title:'New customer'},
      account: {page:'/tenant/accounts/new',form:'/tenant/accounts',action:'/tenant/accounts',title:'New account'},
      expense: {page:'/tenant/expenses/new',form:'/tenant/expenses',action:'/tenant/expenses',title:'Add expense'},
      forex_buy: {page:'/tenant/forex/buy',form:'/tenant/forex/exchanges',action:'/tenant/forex/exchanges',operation:'buy',title:'Buy forex from customer'},
      forex_sell: {page:'/tenant/forex/sell',form:'/tenant/forex/exchanges',action:'/tenant/forex/exchanges',operation:'sell',title:'Sell forex to customer'},
      banking: {page:'/tenant/banking',form:'/tenant/banking/requests',action:'/tenant/banking/requests',title:'New banking request'},
      forex: {page:'/tenant/forex',form:'/tenant/forex/quotes',action:'/tenant/forex/quotes',title:'New forex quotation'},
      approval: {page:'/tenant/approvals',form:'/tenant/approvals/requests',action:'/tenant/approvals/requests',title:'New approval request'},
      cash_shift_close: {page:'/tenant/day/close',form:'/tenant/day/close',action:'/tenant/day/close',title:'Close day',description:'Auto closing balances from reports.'},
      cash_shift_open: {page:'/tenant/cash/shifts',form:'/tenant/day/open',action:'/tenant/day/open',title:'Open day',description:'Opening drawer by currency. An independent supervisor verifies the opening count.'}
    });
    const choices = transactionDialog.querySelector('[data-transaction-choices]');
    const formHost = transactionDialog.querySelector('[data-transaction-form]');
    const status = transactionDialog.querySelector('[data-transaction-status]');
    const title = transactionDialog.querySelector('#transactionTitle');
    const description = transactionDialog.querySelector('#transactionDescription');
    const enabledKinds = new Set([...choices.querySelectorAll('[data-transaction-kind]')].map(button=>button.dataset.transactionKind));
    const groups = Object.freeze({transfer:'transfer',payout:'transfer',banking:'banking',banking_deposit:'banking',banking_withdrawal:'banking',banking_transfer:'banking',customer:'banking',account:'banking',cash_in:'mobile',cash_out:'mobile',forex:'forex',forex_buy:'forex',forex_sell:'forex',expense:'daily',cash_shift_open:'daily',cash_shift_close:'daily',approval:'daily'});
    // The launcher can reuse a deposit form for a withdrawal (and vice versa).
    // Keep the visible action, server endpoint, quote direction and total in sync.
    const syncMobileOperation=(form,kind)=>{
      if(!form?.matches?.('[data-mobile-money-form]')||!['cash_in','cash_out'].includes(kind))return;
      const isWithdrawal=kind==='cash_out';
      form.dataset.operation=kind;
      const field=form.querySelector('[data-mobile-operation-label]');
      if(field)field.value=isWithdrawal?'Withdrawal':'Deposit';
      const button=form.querySelector('[data-mobile-submit-label]')||
        [...form.querySelectorAll('button[type="submit"]')].find(button=>/^Record (deposit|withdrawal)$/.test(button.textContent.trim()));
      if(button)button.textContent=isWithdrawal?'Record withdrawal':'Record deposit';
    };
    const lastKinds = new Map();
    const quickKinds=new Set(['transfer','cash_in','cash_out','banking_deposit','banking_withdrawal','banking_transfer','forex_buy','forex_sell']);
    const templates=new Map();
    const selectedCurrency=()=>document.getElementById('currencySelect')?.value||document.body.dataset.operationCurrency||'';
    const templateKey=kind=>[kind,selectedCurrency(),document.body.dataset.offlineScope||'',document.body.dataset.offlineBranch||''].join(':');
    const sourceIn= (root,operation) => [...root.querySelectorAll('form[method="post"]')].find(form=>{
      if(transactionDialog.contains(form))return false;
      const url=new URL(form.getAttribute('action')||'',location.origin);if(url.pathname!==operation.form)return false;
      if(operation.operation&&form.elements.namedItem('operation')?.value!==operation.operation)return false;
      if(operation.entryKind&&form.elements.namedItem('kind')?.value!==operation.entryKind)return false;
      const chosen=form.elements.namedItem('currency')?.value;
      return !chosen||!selectedCurrency()||chosen===selectedCurrency();
    });
    const sourceFromHTML=html=>new DOMParser().parseFromString(html,'text/html').querySelector('form');
    const keepTemplate=(key,source)=>{templates.delete(key);templates.set(key,{html:source.outerHTML,savedAt:Date.now()});while(templates.size>24)templates.delete(templates.keys().next().value);};
    let previousFocus = null, activeRequest = null, requestVersion = 0, saving = false, currentKind = null;
    const statusHome=status.parentElement,statusAnchor=status.nextSibling;
    status.tabIndex=-1;
    const message = (text, failed = false) => {
      // In a modal, failures belong immediately BEFORE the active form,
      // never behind it or behind the scrollable sheet.
      const activeForm=formHost.querySelector('form:not([data-operation-loading])');
      if(failed&&activeForm)formHost.insertBefore(status,activeForm);
      else if(status.parentElement!==statusHome)statusHome.insertBefore(status,statusAnchor);
      status.hidden = !text;
      status.textContent = text;
      status.setAttribute('role', failed ? 'alert' : 'status');
      status.classList.toggle('failed', failed);
      if(failed&&text){
        status.focus({preventScroll:true});
        status.scrollIntoView({block:'start',behavior:'smooth'});
      }
    };
    const selectKind = kind => {
      currentKind=kind;
      const group=groups[kind];lastKinds.set(group,kind);
      choices.querySelectorAll('[data-transaction-service]').forEach(button=>{
        const selected=button.dataset.transactionService===group;
        button.classList.toggle('active',selected);button.setAttribute('aria-pressed',String(selected));
      });
      choices.querySelectorAll('[data-transaction-actions]').forEach(row=>{row.hidden=row.dataset.transactionActions!==group;});
      choices.querySelectorAll('[data-transaction-kind]').forEach(button=>{
        const selected=button.dataset.transactionKind===kind;
        button.classList.toggle('active',selected);button.setAttribute('aria-pressed',String(selected));
      });
      title.textContent=operations[kind].title;
      description.textContent=group==='forex'?'Record a completed exchange against your selected money accounts.':'Choose a service and enter clean details';
    };
    const show = () => {
      if(transactionDialog.open)return;
      previousFocus=document.activeElement;setMenu(false);transactionDialog.showModal();document.body.classList.add('transactionOpen');
    };
    const close = () => {
      if (saving) return;
      activeRequest?.abort();requestVersion++;
      transactionDialog.close();document.body.classList.remove('transactionOpen');
      if(mobile.matches && side?.contains(previousFocus))menuBtn?.focus();else previousFocus?.focus();
    };
    const responseMessage = async response => {
      const text = await response.text();
      if ((response.headers.get('content-type') || '').includes('text/plain')) return text.slice(0,1000);
      const errorPage = new DOMParser().parseFromString(text,'text/html');
      return errorPage.querySelector('[role="alert"]')?.textContent?.trim().slice(0,1000) ||
        `The request could not be completed (HTTP ${response.status}). Review the details and try again.`;
    };
    const load = async (kind,{refresh=false}={}) => {
      if (!enabledKinds.has(kind) || !operations[kind] || saving) return;
      show();
      const present=formHost.querySelector('form');
      const previousSeed=currentKind===kind&&present?.dataset.operationLoading?present:null;
      if(previousSeed)refresh=true;
      if(!refresh&&currentKind===kind&&present&&!present.dataset.operationLoading){
        const age=Date.now()-Number(present.dataset.operationLoadedAt||Date.now()),hasEntry=present.dataset.operationDirty==='true'||present.querySelector('[data-offline-saved]');
        if(age<60000||hasEntry){present.querySelector('input:not([type="hidden"]):not([readonly]),select,textarea')?.focus();return;}
        // Reopening an untouched form can refresh old choices. An instruction
        // being edited or waiting for sync keeps its fields and original key.
        refresh=true;
      }
      // Deposit/out share one immutable server-issued request key. Switching the
      // approved child tabs preserves entered details until the operation saves.
      if(present?.matches('[data-mobile-money-form]')&&['cash_in','cash_out'].includes(kind)){
        selectKind(kind);present.setAttribute('action',operations[kind].action);syncMobileOperation(present,kind);
        window.ClassicFinPricing?.initialise(present);
        window.ClassicFinMobileQuote?.initialise(present);
        window.ClassicFinMobileUnified?.initialise(present);
        present.elements.namedItem('amount')?.dispatchEvent(new Event('input',{bubbles:true}));message('');return;
      }
      activeRequest?.abort();activeRequest=new AbortController();
      const version=++requestVersion,operation=operations[kind],request=activeRequest;
      let timedOut=false;const loadTimeout=setTimeout(()=>{timedOut=true;request.abort();},12000);
      selectKind(kind);formHost.replaceChildren();message('Loading operation details…');
      try {
        const key=templateKey(kind),cached=templates.get(key),currency=selectedCurrency();
        let source=!refresh?sourceIn(document,operation):null,seed=null;
        // Reading outerHTML, rather than live input properties, starts a separate
        // instruction without copying another form's entered private values.
        if(source)source=sourceFromHTML(source.outerHTML);
        if(!source&&!refresh&&cached&&Date.now()-cached.savedAt<60000)source=sourceFromHTML(cached.html);
        if(!source){
          const prototype=transactionDialog.querySelector('template[data-operation-seed="'+kind+'"]');
          if(previousSeed||prototype&&(!currency||prototype.dataset.operationCurrency===currency)){
            seed=previousSeed||prototype.content.querySelector('form').cloneNode(true);seed.id='transactionOperationForm';seed.dataset.operationLoading='true';
            seed.querySelectorAll('button[type="submit"],button:not([type])').forEach(button=>{button.disabled=true;});
            const reference=seed.elements.namedItem('idempotencyKey');if(reference)reference.value=crypto.randomUUID();
            seed.addEventListener('submit',event=>{event.preventDefault();event.stopImmediatePropagation();});
            formHost.append(seed);syncMobileOperation(seed,kind);initialiseApprovedFields(seed);window.ClassicFinMobileQuote?.initialise(seed);const editSeed=event=>{if(event.target.matches('input:not([type="hidden"]):not([readonly]),select,textarea'))seed.dataset.operationDirty='true';};seed.addEventListener('input',editSeed);seed.addEventListener('change',editSeed);seed.querySelector('input:not([type="hidden"]):not([readonly])')?.focus();
            message('Checking current branch choices and charges…');
          }
          const requestUrl=new URL(quickKinds.has(kind)?'/tenant/operation-form/'+kind:operation.page,location.origin);
          if(currency)requestUrl.searchParams.set('currency',currency);
          const requestOptions={credentials:'same-origin',headers:{Accept:'text/html','X-ClassicFin-Background':'true'},signal:request.signal};
          let response;
          try{response=await (window.ClassicFinOffline?.pageResponse||fetch)(requestUrl,requestOptions);}
          catch(error){
            if(!quickKinds.has(kind)||!window.ClassicFinOffline||error.code==='AUTH_DENIED')throw error;
            // Existing encrypted full-page preparations remain usable after the
            // lightweight endpoint is introduced; no second offline UI is built.
            const legacy=new URL(operation.page,location.origin);if(currency)legacy.searchParams.set('currency',currency);
            response=await window.ClassicFinOffline.pageResponse(legacy,requestOptions);
          }
          if(version!==requestVersion)return;
          if(!response.ok)throw new Error(await responseMessage(response));
          const responsePath=new URL(response.url).pathname;
          if(responsePath!==requestUrl.pathname&&responsePath!==operation.page)throw new Error('Your session or access has changed. Open the module page to continue.');
          const page=new DOMParser().parseFromString(await response.text(),'text/html');
          source=[...page.querySelectorAll('form[method="post"]')].find(form=>new URL(form.getAttribute('action')||'',location.origin).pathname===operation.form);
          if(!source)throw new Error(page.querySelector('[data-operation-branch-error]')?.textContent?.trim()||'This operation needs an assigned operating branch and its required setup. Open the module to review what is needed.');
          keepTemplate(key,source);
        }
        if(source.querySelector('select[name="branchId"]'))throw new Error('Your operating branch must come from your account assignment.');
        const form=source.cloneNode(true);form.setAttribute('action',operation.action);form.classList.remove('card');form.classList.add('transactionForm','svc');form.id='transactionOperationForm';
        delete form.dataset.operationLoading;
        const reference=form.elements.namedItem('idempotencyKey');if(reference){const previous=reference.value;reference.value=reference.defaultValue=crypto.randomUUID();form.querySelectorAll('[data-mobile-reference],.summary .mono').forEach(label=>{if(label.hasAttribute('data-mobile-reference')||label.textContent.trim()===previous)label.textContent=reference.value;});}
        if(seed){for(const [name,value]of new FormData(seed)){if(typeof value!=='string'||['_csrf','idempotencyKey','pricingMode','pricingPolicy','fee','commission'].includes(name))continue;const field=form.elements.namedItem(name);if(!field||field.type==='hidden'||field.readOnly)continue;if(field.tagName==='SELECT'&&![...field.options].some(option=>option.value===value&&!option.disabled))continue;field.value=value;}}
        form.querySelector('.cardHead')?.remove();
        form.querySelectorAll('[data-expense-close],[data-directory-close],.childActions').forEach(node=>node.remove());
        form.querySelectorAll('script,style,iframe,object,embed').forEach(node=>node.remove());
        form.querySelectorAll('*').forEach(node=>{[...node.attributes].filter(attribute=>/^on/i.test(attribute.name)).forEach(attribute=>node.removeAttribute(attribute.name));});
        const body=form.querySelector(':scope > .cardBody');if(body)body.replaceWith(...body.childNodes);
        form.querySelectorAll('button').forEach(button=>{const action=button.getAttribute('formaction');if(action&&action!==operation.action)button.remove();else button.removeAttribute('formaction');});
        const submitButtons=[...form.querySelectorAll('button[type="submit"],button:not([type])')];
        const submitActions=document.createElement('div');submitActions.dataset.transactionSubmitActions='';
        submitButtons.forEach(button=>{button.setAttribute('form','transactionOperationForm');submitActions.append(button);});
        form.querySelectorAll('.rowBtns').forEach(row=>{if(!row.children.length)row.remove();});form.append(submitActions);syncMobileOperation(form,kind);
        const ids=new Map();form.querySelectorAll('[id]').forEach(node=>{ids.set(node.id,'operation-'+node.id);node.id='operation-'+node.id;});
        form.querySelectorAll('[for],[list],[aria-describedby]').forEach(node=>{for(const attribute of ['for','list','aria-describedby']){const value=node.getAttribute(attribute);if(value)node.setAttribute(attribute,value.split(' ').map(id=>ids.get(id)||id).join(' '));}});
        initialiseApprovedFields(form);
        window.ClassicFinPricing?.initialise(form);
        initialiseMobileMoneyForm(form);
        form.addEventListener('invalid',event=>message(event.target.validationMessage||'Check the highlighted field.',true),true);
        form.addEventListener('submit',async event=>{
          if(event.defaultPrevented)return;
          event.preventDefault();if(saving||!form.reportValidity())return;
          const disabled=submitButtons.map(button=>button.disabled),data=new FormData(form);
          if(event.submitter?.name)data.set(event.submitter.name,event.submitter.value);
          const fields=new URLSearchParams(data);
          const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),20000);
          saving=true;form.dataset.operationSaving='true';submitButtons.forEach(button=>{button.disabled=true;});
          transactionDialog.querySelectorAll('[data-close-transaction],[data-transaction-clear],[data-transaction-service],[data-transaction-kind]').forEach(button=>{button.disabled=true;});
          message('Saving the operation…');
          try{
            const action=operations[currentKind]?.action;if(!action)throw new Error('Operation selection changed. Reload the form.');
            const result=await fetch(action,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/x-www-form-urlencoded','X-ClassicFin-Redirect':'json','X-ClassicFin-Background':'true'},body:fields,signal:controller.signal});
            if(result.headers.get('content-type')?.includes('application/json')){
              const outcome=await window.ClassicFinFeedback.response(result);
              if(window.ClassicFinMobileUnified?.handleRateError(form,result,outcome.message)){message('');return;}
              if(result.ok&&outcome.redirect){
                if(outcome.flash?.type==='bad'){
                  if(currentKind==='payout'&&new URL(outcome.redirect).pathname===operations.payout.page){
                    saving=false;await load(currentKind,{refresh:true});
                  }
                  message(outcome.flash.message,true);return;
                }
                if(operations[currentKind]?.keepOpenAfterPost&&new URL(outcome.redirect).pathname===operations[currentKind].page){saving=false;await load(currentKind,{refresh:true});message(outcome.flash?.message||'Request completed.');return;}
                location.assign(outcome.redirect);return;
              }
              message(outcome.message||'The operation could not be completed.',true);return;
            }
            if(result.ok&&result.redirected&&new URL(result.url).origin===location.origin){
              if(operations[currentKind]?.keepOpenAfterPost&&new URL(result.url).pathname===operations[currentKind].page){saving=false;await load(currentKind,{refresh:true});return;}
              location.assign(result.url);return;
            }
            message(await responseMessage(result),true);
          }catch{message('The connection was interrupted. Check the module history before retrying; your request may already have been recorded.',true);}
          finally{
            clearTimeout(timeout);saving=false;delete form.dataset.operationSaving;
            submitButtons.forEach((button,index)=>{button.disabled=disabled[index];});
            form.dispatchEvent(new Event('classicfin:submit-restored'));
            transactionDialog.querySelectorAll('[data-close-transaction],[data-transaction-clear],[data-transaction-service],[data-transaction-kind]').forEach(button=>{button.disabled=false;});
          }
        });
        if(version!==requestVersion)return;
        const activeSeed=seed?.contains(document.activeElement)?document.activeElement:null;
        const seedFocus=activeSeed?.name?{name:activeSeed.name,start:activeSeed.selectionStart,end:activeSeed.selectionEnd,direction:activeSeed.selectionDirection}:null;
        formHost.replaceChildren(form);window.ClassicFinDirectory?.initialiseForm(form);initialiseOperationForm(form);initialisePayoutForm(form);initialiseMobileFunds(form);window.ClassicFinMobileQuote?.initialise(form);window.ClassicFinMobileUnified?.initialise(form);message('');
        form.dataset.operationLoadedAt=String(Date.now());form.dataset.operationDirty=seed?.dataset.operationDirty==='true'?'true':'false';
        const markDirty=event=>{if(event.target.matches('input:not([type="hidden"]):not([readonly]),select,textarea'))form.dataset.operationDirty='true';};form.addEventListener('input',markDirty);form.addEventListener('change',markDirty);
        const restoredFocus=seedFocus?form.elements.namedItem(seedFocus.name):null;
        const focusTarget=restoredFocus?.tagName&&restoredFocus.type!=='hidden'?restoredFocus:form.querySelector('input:not([type="hidden"]):not([readonly]),select,textarea');focusTarget?.focus();
        if(seedFocus&&Number.isInteger(seedFocus.start)&&Number.isInteger(seedFocus.end)&&typeof focusTarget?.setSelectionRange==='function'){try{focusTarget.setSelectionRange(seedFocus.start,seedFocus.end,seedFocus.direction);}catch{/* Non-text controls do not expose a caret. */}}
      }catch(error){if(version!==requestVersion||error.name==='AbortError'&&!timedOut)return;message(timedOut?'Operation details took too long to load. Try again when connected, or open the module.':error.message||'This operation is unavailable. Open the module to continue.',true);const fallback=document.createElement('a');fallback.className='btn';fallback.href=operation.page;fallback.textContent='Open module';formHost.append(fallback);}finally{clearTimeout(loadTimeout);}
    };
    const firstKind=group=>group?[...enabledKinds].find(kind=>groups[kind]===group):['transfer','banking','mobile','forex','daily'].map(service=>[...enabledKinds].find(kind=>groups[kind]===service)).find(Boolean);
    const open=group=>load(lastKinds.get(group)||firstKind(group==='mobile_money'?'mobile':group));
    document.querySelectorAll('[data-open-transaction]').forEach(button=>button.addEventListener('click',event=>{event.preventDefault();open();}));
    document.querySelectorAll('a[data-transaction-kind]').forEach(link=>link.addEventListener('click',event=>{const kind=link.dataset.transactionKind;if(kind==='mobile_money'){event.preventDefault();open('mobile');}else if(enabledKinds.has(kind)){event.preventDefault();load(kind);}}));
    choices.querySelectorAll('[data-transaction-kind]').forEach(button=>button.addEventListener('click',()=>load(button.dataset.transactionKind)));
    choices.querySelectorAll('[data-transaction-service]').forEach(button=>button.addEventListener('click',()=>open(button.dataset.transactionService)));
    transactionDialog.querySelectorAll('[data-close-transaction]').forEach(button=>button.addEventListener('click',close));
    transactionDialog.querySelector('[data-transaction-clear]')?.addEventListener('click',()=>{
      if(saving)return;const form=formHost.querySelector('form');if(!form)return;
      const reload=quickKinds.has(currentKind)&&(Date.now()-Number(form.dataset.operationLoadedAt||Date.now())>=60000||Boolean(form.querySelector('.feedback-bad,[role="alert"]')));
      form.reset();form.dataset.operationDirty='false';form.querySelectorAll('[data-feedback-message],[data-offline-saved]').forEach(node=>node.remove());
      const reference=form.elements.namedItem('idempotencyKey');if(reference){const previous=reference.value;reference.value=reference.defaultValue=crypto.randomUUID();form.querySelectorAll('[data-mobile-reference],.summary .mono').forEach(label=>{if(label.hasAttribute('data-mobile-reference')||label.textContent.trim()===previous)label.textContent=reference.value;});}
      if(reload){load(currentKind,{refresh:true});return;}
      if(form.matches('[data-mobile-money-form]'))syncMobileOperation(form,currentKind);
      form.dispatchEvent(new Event('input',{bubbles:true}));form.elements.namedItem('amount')?.dispatchEvent(new Event('input',{bubbles:true}));form.dataset.operationDirty='false';message('');
    });
    transactionDialog.addEventListener('cancel',event=>{event.preventDefault();close();});
    transactionDialog.addEventListener('click',event=>{if(event.target===transactionDialog){const rect=transactionDialog.getBoundingClientRect();if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)close();}});
  }

  // New Treasury wallet setup inherits the provider market's currency and
  // does not burden the owner with redundant or incompatible choices.
  document.querySelectorAll('[data-treasury-account-setup]').forEach(form=>{
    const kind=form.querySelector('[data-treasury-account-kind]');
    const network=form.querySelector('[data-treasury-account-network]');
    const currency=form.querySelector('[data-treasury-account-currency]');
    const networkField=form.querySelector('[data-treasury-account-network-field]');
    const currencyField=form.querySelector('[data-treasury-account-currency-field]');
    if(!kind||!network||!currency||!networkField||!currencyField)return;
    const update=()=>{
      const wallet=kind.value==='wallet';
      network.disabled=!wallet;
      network.required=wallet;
      networkField.hidden=!wallet;
      if(!wallet)network.value='';
      const market=wallet?(network.selectedOptions?.[0]?.dataset.marketCurrency||''):'';
      const supported=market&&[...currency.options].some(option=>option.value===market);
      if(supported)currency.value=market;
      // Keep currency visible when a provider has multiple possible markets,
      // or when the branch does not support its required fixed currency.
      currencyField.hidden=Boolean(supported);
    };
    kind.addEventListener('change',update);
    network.addEventListener('change',update);
    update();
  });

  document.querySelectorAll('[data-dashboard-currency-form]').forEach(form=>form.querySelector('select')?.addEventListener('change',()=>form.requestSubmit()));
  document.querySelectorAll('[data-branch-view-form]').forEach(form=>form.querySelector('select')?.addEventListener('change',()=>form.requestSubmit()));

  document.querySelectorAll('[data-print-report]').forEach(button=>button.addEventListener('click',()=>window.print()));

  const toast = document.querySelector('.toast');
  if (toast) setTimeout(() => toast.remove(), 5200);
})();

// Suggest the trusted edge country without changing existing international numbers.
(function(){
 const preparePhones=()=>document.querySelectorAll('input[type="tel"]').forEach(input=>{
  if(input.dataset.phonePrepared)return;input.dataset.phonePrepared='true';const prefix=input.dataset.phonePrefix||document.body.dataset?.phonePrefix;if(!prefix)return;
  input.placeholder=prefix+'…';
 });preparePhones();if(typeof MutationObserver!=='undefined')new MutationObserver(preparePhones).observe(document.body,{childList:true,subtree:true});
})();

// A queued backup reports completion without requiring another button click.
(function(){
 const panel=document.querySelector('[data-backup-pending="true"]');if(!panel)return;let attempts=0;
 const poll=async()=>{
  if(++attempts>45)return;
  try{const response=await fetch('/tenant/backups/status',{cache:'no-store',headers:{Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(8000)});if(!response.ok)return;const state=await response.json();
   if(state.result!=='queued'){
    panel.querySelector('[data-backup-result-label]').textContent=({never:'No backup yet',complete:'Backup complete',no_changes:'No unbacked data',error:'Needs attention'})[state.result]||'Check backup status';
    panel.querySelector('[data-backup-target]').textContent=state.target==='drive'?'Google Drive + platform':state.target==='fallback'?'Encrypted platform backup':'—';
    panel.querySelector('[data-backup-saved]').textContent=state.lastBackupAt?new Date(state.lastBackupAt).toLocaleString():'—';
    const notice=document.createElement('p');notice.className='tiny';notice.setAttribute('role','status');notice.textContent=(state.result==='no_changes'?'No unbacked data.':state.result==='complete'?'Backup complete.':'Backup needs attention.')+' Refresh status to view the latest archive history and any service details.';panel.prepend(notice);return;
   }
  }catch{}
  setTimeout(poll,2500);
 };setTimeout(poll,1500);
})();
