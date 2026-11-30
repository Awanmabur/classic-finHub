// Real entry-fragment/browser regression; disposable loopback databases only.
'use strict';
const path=require('node:path'),req=require('node:module').createRequire(path.resolve(process.cwd(),'package.json'));
const crypto=require('node:crypto'),assert=require('node:assert/strict'),fs=require('node:fs');
const nonce=crypto.randomBytes(7).toString('hex'),scratch='cfh_modal_browser_'+nonce,slug='modal-browser-'+nonce;
Object.assign(process.env,{NODE_ENV:'test',MFA_ENABLED:'false',MFA_ENCRYPTION_KEY:'',APP_URL:'http://localhost:3000',RESEND_API_KEY:'',MAIL_FROM:'',TRANSFER_SMS_PROVIDER:'none',TENANT_BACKUPS_ENABLED:'false',MONGO_PLATFORM_URI:'mongodb://127.0.0.1:27018/'+scratch+'?replicaSet=rs0&directConnection=true'});
delete process.env.PLATFORM_DB_URI;delete process.env.MONGO_URI_BASE;
const mongoose=req('mongoose'),bcrypt=req('bcryptjs'),{chromium}=req('playwright'),core=req('./src/tenant/models'),mongo=req('./src/config/mongo');
const Tenant=req('./src/platform/models/Tenant'),Identity=req('./src/platform/models/AccountIdentity'),commerce=req('./src/platform/services/commercial.service');
const out=path.resolve(process.env.BROWSER_REVIEW_DIR||'/tmp/classicfin-operation-modal-browser');fs.mkdirSync(out,{recursive:true});
const result={browserErrors:[],resourceErrors:[],layouts:[],headerLayouts:[]};let browser,server,conn,page;
async function checkWorkspaceHeader(base,pathname){
 await page.goto(base+pathname);
 for(const width of [320,390,701,1024,1119,1121,1440]){
  await page.setViewportSize({width,height:1000});
  await page.evaluate(()=>document.fonts.ready);
  const facts=await page.locator('.topbar').evaluate(header=>{
   const rect=selector=>header.querySelector(selector)?.getBoundingClientRect();
   const bounds=header.getBoundingClientRect();
   const identity=rect('.headerIdentity'),menu=rect('#menuBtn');
   const branch=rect('#headerViewingBranch'),currency=rect('#currencySelect'),search=rect('.headerSearch');
   const drive=rect('.headerDriveForm button'),notification=rect('#phase2NotifyBtn'),primary=rect('#newTransactionBtn');
   const controls=[...header.querySelectorAll('button,a,select,input:not([type=hidden])')]
    .filter(control=>control.getClientRects().length).map(control=>control.getBoundingClientRect());
   const mobile=innerWidth<=700;
   const center=box=>(box.top+box.bottom)/2;
   return {
    controlsInside:controls.every(control=>control.left>=bounds.left-1&&control.right<=bounds.right+1),
    primaryAligned:Math.abs(primary.right-bounds.right)<3||(!mobile&&menu.width>0&&Math.abs(menu.right-bounds.right)<3&&primary.right<menu.left),
    scopeAligned:Math.abs(branch.top-currency.top)<1&&branch.right<currency.left,
    identityAligned:mobile
     ?Math.abs(identity.left-bounds.left)<3&&Math.abs(menu.right-bounds.right)<3&&Math.abs(center(identity)-center(menu))<2
     :identity.right<branch.left&&Math.abs(center(identity)-center(branch))<2,
    searchAligned:!search||mobile
     ?!search||(menu.bottom<=search.top&&search.bottom<=branch.top)
     :currency.right<search.left&&Math.abs(center(currency)-center(search))<2,
    phoneActionsLast:!mobile||(Math.max(branch.bottom,currency.bottom)<=drive.top&&drive.right<notification.left&&notification.right<primary.left)
   };
  });
  assert.deepEqual(facts,{controlsInside:true,primaryAligned:true,scopeAligned:true,identityAligned:true,searchAligned:true,phoneActionsLast:true},pathname+' at '+width+' pixels');
  result.headerLayouts.push({pathname,width,...facts});
 }
}
async function main(){
 await mongoose.connect(process.env.MONGO_PLATFORM_URI,{...req('./src/config/mongoOptions').options(process.env),autoIndex:false,autoCreate:false,monitorCommands:true});
 await Promise.all([Tenant.createIndexes(),Identity.createIndexes()]);
 const modules=['money_transfer','mobile_money','banking','forex','notifications'],terms=commerce.planSnapshot({...commerce.asPlanVersion({...req('./src/data/store').plans.find(plan=>plan.code==='enterprise'),code:'modal_browser',modules}),status:'published'}),ownerId=new mongoose.Types.ObjectId();
 const tenant=await Tenant.create({name:'Operation Modal Review',slug,dbName:mongo.tenantDbNameFromSlug(slug),owner:'Owner',email:'owner-'+nonce+'@example.invalid',plan:'modal_browser',status:'active',setupStatus:'complete',enabledModules:modules,seatsReserved:1,branchCount:2,subscription:{...terms,status:'granted',source:'manual_admin_grant',generation:1,periodStart:new Date(Date.now()-10000),periodEnd:new Date(Date.now()+86400000)}});
 conn=mongo.getTenantConnection(slug);await core.ensureTenantIndexes(conn);
 const branches=await core.branchModel(conn).create([{name:'Main Branch',code:'main',currency:'UGX',currencies:['UGX','USD','SSP','KES'],createdBy:ownerId,updatedBy:ownerId},{name:'Receiving Branch',code:'receive',currency:'UGX',currencies:['UGX','USD','SSP','KES'],createdBy:ownerId,updatedBy:ownerId}]);
 const password='Modal-Review-'+nonce+'#9a',owner=await core.tenantUserModel(conn).create({_id:ownerId,name:'Owner',email:tenant.email,passwordHash:await bcrypt.hash(password,10),role:'Tenant Owner',branchId:branches[0]._id,allowedModules:modules,status:'active',authVersion:0});
 await Identity.create({email:owner.email,kind:'tenant',tenantId:tenant._id,accountId:owner._id});
 const treasury=req('./src/tenant/treasury/service');
 const ownerActor={id:String(ownerId),name:owner.name,role:owner.role,permissions:['*'],branchId:String(branches[0]._id),authVersion:0};
 const openingAccounts=[
  {kind:'cash',currency:'UGX',name:'Main cash drawer',operatorId:ownerActor.id},
  {kind:'wallet',currency:'UGX',name:'Main MTN wallet',network:'MTN'},
  {kind:'cash',currency:'USD',name:'Main USD cash drawer',operatorId:ownerActor.id},
  {kind:'transfer_clearing',currency:'USD',name:'Main transfer clearing'}
 ];
 for(const config of openingAccounts){
  const account=await treasury.createAccount(conn,tenant,ownerActor,config);
  await treasury.confirmOwnerOpening(conn,tenant,ownerActor,account._id,{
   actualBalance:config.kind==='transfer_clearing'?'0':'1000',idempotencyKey:crypto.randomUUID()
  });
 }
 let fragmentCommands=null;const app=req('./src/app')();server=await new Promise(resolve=>{const listener=require('node:http').createServer((request,response)=>{if(request.url.startsWith('/tenant/operation-form/transfer')){fragmentCommands=[];response.once('finish',()=>{if(response.statusCode===200&&!result.fragmentCommands)result.fragmentCommands=fragmentCommands;fragmentCommands=null;});}app(request,response);}).listen(0,()=>resolve(listener));});
 mongoose.connection.getClient().on('commandStarted',event=>{if(fragmentCommands&&!['hello','endSessions'].includes(event.commandName))fragmentCommands.push({command:event.commandName,collection:event.command[event.commandName]});});
 const base='http://127.0.0.1:'+server.address().port;browser=await chromium.launch({executablePath:'/usr/bin/chromium',headless:true,args:['--no-sandbox']});const context=await browser.newContext({viewport:{width:1440,height:1000}});page=await context.newPage();
 page.on('pageerror',error=>result.browserErrors.push(error.message));page.on('response',response=>{if(response.status()>=400&&/\.(?:css|js|woff2?|png)(?:\?|$)/.test(response.url()))result.resourceErrors.push({path:new URL(response.url()).pathname,status:response.status()});});
 await page.goto(base+'/signin');await page.locator('[name=email]').fill(owner.email);await page.locator('[name=password]').fill(password);await Promise.all([page.waitForURL('**/tenant/dashboard'),page.locator('form[action="/signin"] button[type=submit]').click()]);
 await page.goto(base+'/tenant/dashboard?currency=USD');assert.equal(await page.locator('#currencySelect').inputValue(),'USD');
 await page.waitForFunction(()=>document.body.dataset.connectionMode==='online');
 const accountFooter=page.locator('#sidePanel .tenantSideFoot');
 assert.match(await accountFooter.innerText(),/Owner\s+Tenant Owner\s+Logout\s+Website/);
 assert.equal(await accountFooter.evaluate(footer=>Math.round(
  footer.querySelector('.accountActions .btn').getBoundingClientRect().top -
  footer.querySelector('.mini').getBoundingClientRect().bottom
 )),6,'Sidebar profile actions should sit directly below the signed-in identity');
 assert.equal(await accountFooter.getByRole('button',{name:'Pending sync',exact:true}).count(),0);
 assert.equal(await page.locator('[data-offline-recovery]').count(),0);
 let release,started;const held=new Promise(resolve=>{release=resolve;}),requested=new Promise(resolve=>{started=resolve;});let fragmentGets=0,fullPageGets=0;
 const hold=async route=>{started();await held;await route.continue().catch(()=>{});};await context.route('**/tenant/operation-form/transfer?*',hold);
 const observer=request=>{if(request.method()!=='GET')return;const pathname=new URL(request.url()).pathname;if(pathname==='/tenant/money-transfer/send')fullPageGets++;if(pathname==='/tenant/operation-form/transfer')fragmentGets++;};page.on('request',observer);
 // Measure browser activation to visible layout, excluding automation's own
 // pointer/scroll scheduling while other isolated verification is running.
 await page.evaluate(()=>document.getElementById('newTransactionBtn').addEventListener('click',()=>{const began=performance.now();requestAnimationFrame(()=>{const field=document.querySelector('#transactionDialog [name=senderName]');if(field?.getBoundingClientRect().height)window.modalFirstInputsMs=performance.now()-began;});},{capture:true,once:true}));
 const began=performance.now();await page.locator('#newTransactionBtn').click();const dialog=page.locator('#transactionDialog'),sender=dialog.locator('[name=senderName]');await sender.waitFor({state:'visible',timeout:5000});await page.waitForFunction(()=>Number.isFinite(window.modalFirstInputsMs));result.automationWaitMs=Math.round(performance.now()-began);result.firstInputsMs=Math.round(await page.evaluate(()=>window.modalFirstInputsMs));
 assert(result.firstInputsMs<1000,'Existing server partial must expose fields before the held connection completes');await requested;
 assert.equal(await dialog.locator('form').getAttribute('data-operation-loading'),'true');assert.equal(await dialog.locator('[name=currency]').inputValue(),'USD');assert.equal(await dialog.getByRole('button',{name:'Save transfer & continue'}).isDisabled(),true);
 await sender.fill('Name entered while loading');await dialog.locator('[name=receiverPhone]').fill('+211912345678');await dialog.locator('[name=receiverPhone]').evaluate(field=>field.setSelectionRange(4,6));release();await context.unroute('**/tenant/operation-form/transfer?*',hold);await page.waitForFunction(()=>!document.querySelector('#transactionOperationForm')?.hasAttribute('data-operation-loading'));
 assert.equal(await sender.inputValue(),'Name entered while loading');assert.equal(await dialog.locator('[name=receiverPhone]').inputValue(),'+211912345678');assert.deepEqual(await page.evaluate(()=>({name:document.activeElement.name,start:document.activeElement.selectionStart,end:document.activeElement.selectionEnd})),{name:'receiverPhone',start:4,end:6});result.hydrationKeepsFocusAndCaret=true;assert.equal(await dialog.locator('[name=destinationBranchId] option[value="'+branches[1]._id+'"]').count(),1);assert.equal(await dialog.locator('[name=destinationBranchId] option[value="'+branches[0]._id+'"]').count(),0);
 assert.equal(await dialog.getByRole('button',{name:'Save transfer & continue'}).isEnabled(),true);assert.equal(fullPageGets,0);assert.equal(fragmentGets,1);
 assert(!result.fragmentCommands.some(row=>['transferorderv1','secureauditevents','tenantworkspaceconfigv1'].includes(row.collection)),'Entry fragment must not fetch histories, reporting or receipt branding');assert(!result.fragmentCommands.some(row=>row.command==='aggregate'),'Transfer entry should not run a report aggregation');
 const firstKey=await dialog.locator('[name=idempotencyKey]').inputValue();await dialog.locator('[data-transaction-clear]').click();assert.notEqual(await dialog.locator('[name=idempotencyKey]').inputValue(),firstKey);
 await dialog.locator('[data-transaction-service=mobile]').click();await dialog.locator('[data-mobile-money-form]').waitFor();await dialog.locator('[data-transaction-service=transfer]').click();await dialog.locator('[data-transfer-form]').waitFor();assert.equal(fragmentGets,1,'Warm operation template should not perform another GET');
 // Expiry may refresh untouched choices, but never erase an entered or pending instruction.
 await dialog.locator('[name=senderName]').fill('Keep edited details');await dialog.locator('form').evaluate(form=>{form.dataset.operationLoadedAt=String(Date.now()-60001);});const editedKey=await dialog.locator('[name=idempotencyKey]').inputValue();
 await dialog.locator('[data-close-transaction]').first().click();await page.locator('#newTransactionBtn').click();assert.equal(await dialog.locator('[name=senderName]').inputValue(),'Keep edited details');assert.equal(await dialog.locator('[name=idempotencyKey]').inputValue(),editedKey);assert.equal(fragmentGets,1);
 await dialog.locator('[data-transaction-clear]').click();await page.waitForFunction(()=>document.querySelector('#transactionOperationForm')?.dataset.operationLoadedAt&&Date.now()-Number(document.querySelector('#transactionOperationForm').dataset.operationLoadedAt)<60000);assert.equal(fragmentGets,2,'Explicit Clear refreshes expired branch settings for the new instruction');assert.equal(await dialog.locator('[name=senderName]').inputValue(),'');assert.notEqual(await dialog.locator('[name=idempotencyKey]').inputValue(),editedKey);
 await dialog.locator('form').evaluate(form=>{form.dataset.operationLoadedAt=String(Date.now()-60001);});await dialog.locator('[data-close-transaction]').first().click();await page.locator('#newTransactionBtn').click();await page.waitForFunction(()=>document.querySelector('#transactionOperationForm')?.dataset.operationLoadedAt&&Date.now()-Number(document.querySelector('#transactionOperationForm').dataset.operationLoadedAt)<60000);assert.equal(fragmentGets,3,'Reopening an expired untouched form refreshes its choices');
 const ids=await page.evaluate(()=>{const ids=[...document.querySelectorAll('[id]')].map(node=>node.id);return ids.filter((id,index)=>ids.indexOf(id)!==index);});assert.deepEqual(ids,[]);
 for(const width of [1440,390]){await page.setViewportSize({width,height:1000});await page.waitForTimeout(220);const facts=await page.evaluate(()=>({overflow:document.documentElement.scrollWidth>innerWidth,dialogOverflow:document.querySelector('#transactionDialog').scrollWidth>document.querySelector('#transactionDialog').clientWidth}));assert.equal(facts.overflow,false);assert.equal(facts.dialogOverflow,false);result.layouts.push({width,...facts});await page.screenshot({path:path.join(out,'transfer-'+width+'.png'),fullPage:false});}
 await page.setViewportSize({width:1440,height:1000});await dialog.locator('[data-close-transaction]').first().click();await page.goto(base+'/tenant/dashboard?currency=SSP');await page.waitForFunction(()=>document.body.dataset.connectionMode==='online');
 const unavailable='**/tenant/operation-form/transfer?currency=SSP';await context.route(unavailable,route=>route.fulfill({status:503,contentType:'text/plain',body:'Synthetic temporarily unavailable'}));await page.locator('#newTransactionBtn').click();await dialog.locator('[name=senderName]').fill('Retained after loading failure');await dialog.locator('[data-transaction-status][role=alert]').waitFor();assert.equal(await dialog.locator('form').getAttribute('data-operation-loading'),'true');assert.equal(await dialog.getByRole('button',{name:'Save transfer & continue'}).isDisabled(),true);
 await context.unroute(unavailable);await page.waitForFunction(()=>window.ClassicFinOffline?.mode==='online',null,{timeout:25000});await dialog.locator('[data-close-transaction]').first().click();await page.locator('#newTransactionBtn').click();await page.waitForFunction(()=>!document.querySelector('#transactionOperationForm')?.hasAttribute('data-operation-loading'));assert.equal(await dialog.locator('[name=senderName]').inputValue(),'Retained after loading failure');assert.equal(await dialog.getByRole('button',{name:'Save transfer & continue'}).isEnabled(),true);result.loadingFailureRetryKeepsFields=true;
 await dialog.locator('[data-close-transaction]').first().click();await page.goto(base+'/tenant/money-transfer/send?currency=UGX');const prior=fragmentGets;await page.locator('#newTransactionBtn').click();await page.locator('#transactionDialog [name=senderName]').waitFor();assert.equal(fragmentGets,prior,'The current page already contains the exact entry form');
 await dialog.locator('[data-close-transaction]').first().click();
 await core.mobileTransactionModel(conn).create({
  idempotencyKey:crypto.randomUUID(),operation:'cash_in',
  customer:'A customer with a long name for testing the full Recent activity entry',
  network:'MTN',networkReference:'HEADER-'+nonce+'-LONGTRANSFERREFERENCEFORPHONEANDTABLET',
  amountMinor:'1234567890123',feeMinor:'0',currency:'UGX',
  operatorId:ownerId,branchId:branches[0]._id
 });
 await checkWorkspaceHeader(base,'/tenant/dashboard?currency=USD');
 await checkWorkspaceHeader(base,'/tenant/money-transfer/send?currency=UGX');
 await page.goto(base+'/tenant/dashboard?currency=USD');
 await page.setViewportSize({width:320,height:1000});
 const recent=page.locator('#recentList .tx').first();
 const recentHref=await recent.getAttribute('href');
 assert.match(recentHref,/^\/tenant\/mobile-money\/[a-f0-9]{24}$/,
  'Pending recent activity opens the transaction details');
 assert(await recent.evaluate(row=>[...row.querySelectorAll('.txMeta b,.txMeta span,.txAmt')].every(el=>
  getComputedStyle(el).whiteSpace==='normal'&&el.scrollWidth<=el.clientWidth+1
 )), 'Recent activity must show complete text within a phone-width row');
 result.recentActivityFits=true;
 const menu=page.locator('#menuBtn');
 await page.waitForFunction(()=>document.getElementById('sidePanel').inert);
 await menu.focus();await page.keyboard.press('Enter');assert.equal(await menu.getAttribute('aria-expanded'),'true');
 await page.keyboard.press('Escape');assert.equal(await menu.getAttribute('aria-expanded'),'false');
 assert.equal(await page.evaluate(()=>document.activeElement.id),'menuBtn');
 result.menuKeyboard=true;
 assert.equal(await page.locator('#lastReceiptBtn').count(),0,'A pending transaction does not create a Last receipt button');
 for(const control of ['#search','#headerViewingBranch','#currencySelect','.headerDriveForm button','#phase2NotifyBtn','#newTransactionBtn']){
  await page.keyboard.press('Tab');
  assert.equal(await page.locator(control).evaluate(element=>element===document.activeElement),true,control+' is next in phone header tab order');
 }
 result.phoneHeaderKeyboard=true;
 await page.goto(base+recentHref);
 const correction=page.locator('#reconcile');
 await correction.getByLabel('Evidence reference').fill('TEST-STATEMENT-1');
 await correction.getByLabel('Reason for the correction').fill('Duplicate recorded while checking the test statement');
 await correction.getByLabel('I checked the actual payment or cash evidence.').check();
 await correction.getByRole('button',{name:'Reverse record'}).click();
 await page.getByText('Internal transaction reversed and audited.').waitFor({timeout:10000});
 assert.equal(page.url(),base+recentHref);
 assert.equal(await correction.count(),0,'The owner completed the correction on the record page');
 result.ownerReconcilesOnRecordPage=true;
 const denied=await context.request.get(base+'/tenant/operation-form/not-an-operation');assert.equal(denied.status(),404);
 await Tenant.updateOne({_id:tenant._id},{$pull:{enabledModules:'money_transfer'}});const revoked=await context.request.get(base+'/tenant/operation-form/transfer?currency=UGX');assert.equal(revoked.status(),403);
 result.samePageReuse=true;result.warmReuse=true;result.typedFieldsPreserved=true;result.submitWaitsForCurrentContext=true;result.moduleRevocationEnforced=true;result.toolbarCurrencySeed=true;result.expiredEditsRetained=true;result.explicitClearRefreshes=true;result.expiredPristineFormRefreshes=true;
 assert.deepEqual(result.browserErrors,[]);assert.deepEqual(result.resourceErrors,[]);fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(result,null,2));console.log('PASS '+JSON.stringify(result));
}
main().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(async()=>{await browser?.close();if(server)await new Promise(resolve=>server.close(resolve));if(conn&&mongoose.connection.name===scratch&&/^cfh_modal_browser_[a-f0-9]{14}$/.test(scratch)){await conn.db.dropDatabase();await mongoose.connection.db.dropDatabase();}await mongoose.disconnect();});
