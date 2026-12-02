const test=require('node:test'),assert=require('node:assert/strict');const {load}=require('./helpers/attachment.cjs');const {createTrialCredits,trialReference}=load('trialCredits');
function fixture(){let rows=new Map(),fail=false;const store={async transaction(work){const next=new Map(structuredClone([...rows]));const result=work({get:k=>next.get(k),put:(k,v)=>{if(k!=='balance'&&k!=='metrics'&&next.has(k))throw Error('immutable');next.set(k,structuredClone(v));}});if(fail)throw Error('disk');rows=next;return result;}};return {store,rows:()=>rows,fail:v=>fail=v};}
const event=(kind='relay-receipt',n=1)=>({kind,reference:trialReference('sender',String(n),'recipient')});
test('media debits are per block and separate from the message debit, including refill and replay',async()=>{
 const f=fixture(),ledger=createTrialCredits(f.store);
 for(let i=0;i<99;i++)await ledger.observe(event('relay-use',i));
 const media={...event('media-relay-use',98),blocks:3};
 f.fail(true);assert.equal(await ledger.observe(media),false);
 assert.equal(f.rows().get('balance').balance,1);
 f.fail(false);
 await Promise.all([ledger.observe(media),ledger.observe(media)]);
 const reopened=createTrialCredits(f.store);await reopened.observe(media);
 assert.equal(reopened.snapshot().balance,48);
 assert.equal(reopened.snapshot().spent,102);
 assert.equal(reopened.snapshot().topUps,50);
 assert.equal(reopened.snapshot().metrics.mediaRelayDebits,3);
 assert.equal(reopened.snapshot().metrics.zeroBalanceEvents,1);
 assert.equal(await reopened.observe(event('media-relay-use')),false);
});
test('media earns one credit per block with one atomic receipt, including when replayed against an older ledger',async()=>{
 const f=fixture(),ledger=createTrialCredits(f.store),old=event('media-receipt',1),current=event('media-receipt',2);
 await ledger.observe(old);
 await Promise.all([ledger.observe({...old,blocks:3}),ledger.observe({...current,blocks:3}),ledger.observe({...current,blocks:3})]);
 assert.equal(ledger.snapshot().earned,4);
 assert.equal(ledger.snapshot().balance,104);
 assert.equal(f.rows().get('media-receipt:'+current.reference).amount,3);
 assert.equal(await ledger.observe({...event('relay-receipt'),blocks:2}),false);
 assert.equal(await ledger.observe({...event('media-receipt',3),blocks:0.5}),false);
 const reopened=createTrialCredits(f.store);await reopened.observe({...current,blocks:3});
 assert.equal(reopened.snapshot().balance,104);
});
test('allowance and observations survive reopening; duplicates and concurrent retries settle once',async()=>{const f=fixture(),a=createTrialCredits(f.store);await a.load();await Promise.all(Array.from({length:20},()=>a.observe(event())));assert.equal(a.snapshot().balance,101);const b=createTrialCredits(f.store);await b.load();await b.observe(event());assert.equal(b.snapshot().balance,101);assert.equal(f.rows().size,3);await b.observe(event('relay-use'));assert.equal(b.snapshot().balance,100);assert.equal(b.snapshot().earned,1);assert.equal(b.snapshot().spent,1);});
test('automatic refills settle once at zero, including after a failed transaction or duplicate debit',async()=>{const f=fixture(),a=createTrialCredits(f.store);await a.load();for(let i=0;i<99;i++)await a.observe(event('relay-use',i));const debit=event('relay-use',99);f.fail(true);assert.equal(await a.observe(debit),false);assert.equal(f.rows().get('balance').balance,1);f.fail(false);await Promise.all([a.observe(debit),a.observe(debit)]);assert.equal(a.snapshot().balance,50);assert.equal(a.snapshot().spent,100);assert.equal(a.snapshot().earned,0);assert.equal(a.snapshot().topUps,50);const b=createTrialCredits(f.store);await b.load();await b.observe(debit);assert.equal(b.snapshot().topUps,50);for(let i=100;i<150;i++)await b.observe(event('relay-use',i));assert.equal(b.snapshot().balance,50);assert.equal(b.snapshot().spent,150);assert.equal(b.snapshot().topUps,100);assert.equal(b.snapshot().serviceRestricted,false);});
test('rollback and corrupted balance fail accounting without clearing or granting new credits',async()=>{const f=fixture(),a=createTrialCredits(f.store);await a.load();f.fail(true);assert.equal(await a.observe(event()),false);assert.equal(f.rows().size,2);f.fail(false);await a.observe(event());assert.equal(a.snapshot().balance,101);f.rows().delete('balance');const b=createTrialCredits(f.store);assert.equal(await b.load(),false);assert.equal(b.snapshot().status,'unavailable');assert.equal(f.rows().size,2);});
test('invalid or caller-mutated events cannot invent amounts or destinations',async()=>{const f=fixture(),a=createTrialCredits(f.store);await a.load();assert.equal(await a.observe({kind:'reward',reference:'x'}),false);const e=event(),p=a.observe(e);e.kind='relay-use';await p;assert.equal(a.snapshot().balance,101);assert.equal(a.snapshot().serviceRestricted,false);});
test('storage failures and observer failures do not escape trial accounting',async()=>{const a=createTrialCredits({transaction:async()=>{throw Error('unavailable');}});assert.equal(await a.load(),false);const b=createTrialCredits(fixture().store,()=>{throw Error('UI');});assert.equal(await b.observe(event()),true);assert.equal(b.snapshot().balance,101);});

test('trial top-ups preserve old history, remain separate from earnings and allow continued spending',async()=>{const f=fixture(),a=createTrialCredits(f.store);await a.load();for(let i=0;i<12;i++)await a.observe(event('relay-use',i));const old=structuredClone([...f.rows()].filter(([key])=>key!=='balance'));const legacy=f.rows().get('balance');delete legacy.topUps;const b=createTrialCredits(f.store);await b.load();assert.equal(b.snapshot().balance,88);const id=event('relay-use',999).reference;await Promise.all([b.addTrialCredits(id),b.addTrialCredits(id)]);assert.equal(b.snapshot().balance,138);assert.equal(b.snapshot().topUps,50);assert.equal(b.snapshot().earned,0);assert.equal(b.snapshot().spent,12);for(const [key,value] of old)assert.deepEqual(f.rows().get(key),value);const c=createTrialCredits(f.store);await c.load();await c.addTrialCredits(id);await c.observe(event('relay-use',102));assert.equal(c.snapshot().balance,137);assert.equal(c.snapshot().spent,13);assert.equal(c.snapshot().entries,15);assert.equal(c.snapshot().serviceRestricted,false);await c.addTrialCredits(event('relay-use',1000).reference);assert.equal(c.snapshot().balance,187);assert.equal(c.snapshot().topUps,100);});
test('failed top-up leaves history and balance intact and retries the same request once',async()=>{const f=fixture(),a=createTrialCredits(f.store);await a.load();const before=structuredClone([...f.rows()]);f.fail(true);const id=event().reference;assert.equal(await a.addTrialCredits(id),false);assert.deepEqual([...f.rows()],before);f.fail(false);assert.equal(await a.addTrialCredits(id),true);assert.equal(await a.addTrialCredits(id),true);assert.equal(a.snapshot().balance,150);assert.equal(a.snapshot().earned,0);assert.equal(a.snapshot().entries,2);});

test('an older negative balance is refilled on load without replacing prior history',async()=>{const f=fixture();await createTrialCredits(f.store).load();f.rows().set('balance',{version:1,allowance:100,earned:0,spent:201,balance:-101,entries:202});const b=createTrialCredits(f.store);await b.load();assert.equal(b.snapshot().balance,49);assert.equal(b.snapshot().spent,201);assert.equal(b.snapshot().topUps,150);await b.load();assert.equal(b.snapshot().topUps,150);assert.equal([...f.rows().keys()].filter(k=>k.startsWith('trial-auto-top-up:')).length,3);});

test('route and refill counts persist without charging for a direct delivery or counting duplicates',async()=>{
 const f=fixture(),a=createTrialCredits(f.store);
 await a.observe(event('relay-use',0));
 for(let i=1;i<100;i++)await a.observe({...event('relay-use',i),chat:i===1?'private':'group'});
 await Promise.all([a.observe(event('direct-delivery')),a.observe(event('direct-delivery'))]);
 await a.addTrialCredits(event().reference);
 const b=createTrialCredits(f.store);await b.load();
 assert.equal(b.snapshot().balance,100);assert.equal(b.snapshot().spent,100);
 assert.deepEqual(b.snapshot().metrics,{privateRelayDebits:1,groupRelayDebits:98,mediaRelayDebits:0,directDeliveries:1,zeroBalanceEvents:1,automaticRefills:1,manualRefills:1,unclassifiedRelayDebits:1,unclassifiedRefills:0,writeFailures:0,recoveredWrites:0,pendingRetries:0,droppedRetries:0});
});

test('failed verified observations retry on the next successful ledger event and settle once',async()=>{
 const f=fixture(),a=createTrialCredits(f.store),debit={...event('relay-use'),chat:'group'};
 f.fail(true);assert.equal(await a.observe(debit),false);assert.equal(a.snapshot().metrics.pendingRetries,1);
 f.fail(false);await a.observe(event('relay-receipt'));await a.observe(debit);
 assert.equal(a.snapshot().spent,1);assert.equal(a.snapshot().earned,1);
 assert.equal(a.snapshot().metrics.groupRelayDebits,1);assert.equal(a.snapshot().metrics.pendingRetries,0);
 assert.equal(a.snapshot().metrics.writeFailures,1);assert.equal(a.snapshot().metrics.recoveredWrites,1);
});
test('one recovery read drains more than eight queued observations and keeps their original classification',async()=>{
 const f=fixture(),a=createTrialCredits(f.store);
 await a.load();f.fail(true);
 for(let i=0;i<12;i++)assert.equal(await a.observe({...event('relay-use',i),chat:'group'}),false);
 assert.equal(await a.observe({...event('relay-use',0),chat:'private'}),false);
 assert.equal(a.snapshot().metrics.pendingRetries,12);
 f.fail(false);
 assert.equal(await a.load(),true);
 assert.equal(a.snapshot().spent,12);
 assert.equal(a.snapshot().metrics.groupRelayDebits,12);
 assert.equal(a.snapshot().metrics.privateRelayDebits,0);
 assert.equal(a.snapshot().metrics.pendingRetries,0);
});
