const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),ts=require('typescript'),crypto=require('crypto'),{DatabaseSync}=require('node:sqlite');
const {load,fixture,now}=require('./helpers/attachment.cjs'),a=load('attachmentProtocol'),{createAttachmentTransfer:makeTransfer}=load('attachmentTransfer');
function createAttachmentTransfer(d){
 const {store,readChunk,readChunks,writeChunk,writeChunks,commitFile,reuseFile,readPreview,savePreview,hasPreview,peers,request,sharedPeers,bulkPeers,blockStreamPeers,uploadBatchPeers,batchChunks,batchWindow,bulkRequest,directStream,serveStream,sendingStream,canSendDirectStream,streamReceiptDeadline,...policy}=d;
 return makeTransfer({...policy,storage:{jobs:store,files:{readChunk,readChunks,writeChunk,writeChunks,commitFile,reuseFile,readPreview,savePreview,hasPreview}},connections:{peers,request,sharedPeers,bulkPeers:bulkPeers??peers,blockStreamPeers:blockStreamPeers??peers,uploadBatchPeers:uploadBatchPeers??peers,batchChunks,batchWindow:batchWindow??(()=>d.downloadWindow?Math.min(2,d.downloadWindow):1),bulkRequest:bulkRequest??request,directStream,serveStream,sendingStream,canSendDirectStream,streamReceiptDeadline}});
}
function directContext(t,overrides={}){
 const f=context(t),charges=[],sender=createAttachmentTransfer({...f.deps(0),trial:(_owner,event)=>charges.push(event)}),base=f.deps(1);
 const peer={account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000};
 const receiver=createAttachmentTransfer({...base,peers:()=>[f.ids[0].record.account],
  request:(_p,raw)=>sender.receive(raw,peer),...overrides(f,base)});
 return {...f,sender,receiver,charges,begin:async()=>{await sender.enqueue(f.descriptor,'outgoing');await receiver.enqueue(f.descriptor,'incoming');}};
}

test('verified local reuse publishes a durable signed receipt with no payload requests',async t=>{
 const f=context(t,1000),base=f.deps(1);let requests=0;
 const receiver=createAttachmentTransfer({...base,peers:()=>[],request:async()=>{requests++;throw Error('No download expected');},reuseFile:async()=>{f.written[0]=f.plain.slice();return true;}});
 await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();const job=await f.job(1);
 assert(job.receipt);assert(a.verifyAttachmentReceipt(job.receipt,f.manifest,f.ids[1].record,now));assert(f.complete.includes('incoming'));assert.equal(requests,0);assert.equal(job.delivery,undefined,'no invented network route');
});
test('local reuse cannot acknowledge failed verification or a lock during candidate lookup',async t=>{
 for(const mode of ['verification','lock']){
  const f=context(t,1000),base=f.deps(1);let signatures=0;
  const receiver=createAttachmentTransfer({...base,reuseFile:async()=>{if(mode==='lock')f.lock();return true;},commitFile:async()=>{throw Error('file changed');},signReceipt:async(...args)=>{signatures++;return base.signReceipt(...args);}});
  await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();f.unlock();const job=await f.job(1);
  assert.equal(job.receipt,null);assert.equal(signatures,0);assert.equal(f.complete.length,0);
 }
});

test('locally reused media sends its receipt to the original sender when it reconnects',async t=>{
 let connected=false;
 const f=directContext(t,(fixture)=>({
  peers:()=>connected?[fixture.manifest.sender]:[],
  reuseFile:async()=>{fixture.written[0]=fixture.plain.slice();return true;},
 }));
 await f.begin();await f.receiver.tick();await f.receiver.tick();
 assert.equal((await f.job(1)).phase,'confirming');
 assert.equal((await f.job(0)).receipt,null);
 connected=true;await f.receiver.tick();await f.sender.tick();
 assert.equal((await f.job(1)).phase,'complete');
 assert.equal((await f.job(0)).phase,'complete');
 assert(f.complete.includes('outgoing'));
});

test('a failed payload request does not delay the first verified receipt',async t=>{
 const f=context(t,1000),sender=createAttachmentTransfer(f.deps(0)),source=f.manifest.sender;
 const peer={account:f.manifest.recipient,device:f.manifest.recipientDevice,expiresAt:now+60000};
 let reused=false,failedReads=0;
 const receiver=createAttachmentTransfer({...f.deps(1),peers:()=>[source],
  bulkRequest:async()=>{failedReads++;return '{bad response';},
  request:(_peer,raw)=>sender.receive(raw,peer),
  reuseFile:async()=>{if(!reused)return false;f.written[0]=f.plain.slice();return true;},
 });
 await sender.enqueue(f.descriptor,'outgoing');await receiver.enqueue(f.descriptor,'incoming');
 await receiver.tick();assert.equal(failedReads,1);
 assert.equal((await f.job(0)).receipt,null);
 f.advance(1100);reused=true;
 await receiver.tick();
 assert((await f.job(0)).receipt);
 assert.equal((await f.job(1)).phase,'complete');
});

test('outgoing media waits for the descriptor route and only offers bytes to its bound relay',async t=>{
 const f=context(t,1000),base=f.deps(0),relay=f.ids[2].record.account,other='axonic:1:'+'aa'.repeat(32),calls=[];
 let bound=null,peers=[other,relay];
 const sender=createAttachmentTransfer({...base,peers:()=>peers,outgoingCustodian:async()=>bound,request:async(peer,raw)=>{
  calls.push(peer);return base.request(peer,raw);
 }});
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();assert.deepEqual(calls,[]);
 bound=relay;peers=[other];await sender.tick();assert.deepEqual(calls,[]);
 peers=[other,relay];await sender.tick();assert.deepEqual(calls,[relay]);
});

test('stale direct peer is not probed again before each relay block or receipt lookup',async t=>{
 const f=context(t,12_000_001),base=f.deps(0);let probes=0;
 const sender=createAttachmentTransfer({...base,peers:()=>[f.manifest.recipient,...base.peers()],request:async(peer,raw)=>{
  if(JSON.parse(raw).operation==='direct-status'){probes++;return null;}
  return base.request(peer,raw);
 }});
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();
 const before=probes;assert.equal((await f.job(0)).phase,'uploading');
 await sender.tick();await sender.tick();assert.equal((await f.job(0)).phase,'confirming');
 await sender.tick();assert.equal(probes,before+1);await sender.tick();assert.equal(probes,before+1,'confirmation probes are throttled');assert.equal(f.rows[0].received,2);
 assert.equal((await f.job(0)).receipt,null,'custody alone is never delivery');
});
test('direct stream uses normal file verification and signed delivery receipt',async t=>{
 const events=[];const f=directContext(t,(f,base)=>({directStream:async(job,live)=>{
  assert(await live());assert.equal(job.descriptor.checksum,f.descriptor.checksum);
  f.written.push(f.plain.slice());events.push('stream');return true;
 },commitFile:async(...args)=>{await base.commitFile(...args);events.push('verify');},
 signReceipt:async m=>{events.push('receipt');return base.signReceipt(m);}}));
 await f.begin();await f.receiver.tick();await f.receiver.tick();
 assert.deepEqual(events,['stream','verify','receipt']);assert.equal((await f.job(1)).phase,'complete');assert((await f.job(0)).receipt);
 assert.deepEqual((await f.job(1)).delivery,{version:1,scope:'payload',method:'peer',relays:[],at:now,partial:false});
 assert.equal((await f.job(0)).delivery.scope,'receipt');assert.equal((await f.job(0)).delivery.method,'peer');
});
test('recipient signed source report survives relay receipt polling without confusing receipt and payload routes',async t=>{
 const f=context(t,1_000_000),charges=[],sender=createAttachmentTransfer({...f.deps(0),trial:(_owner,event)=>charges.push(event)}),base=f.deps(1);let sourceReport;
 const receiver=createAttachmentTransfer({...base,signReceipt:async(m,route)=>{
  sourceReport=route;return a.signAttachmentReceipt(m,f.ids[1].signingSeed,f.ids[1].record,now,route);
 }});
 await sender.enqueue(f.descriptor,'outgoing');for(let i=0;i<6;i++)await sender.tick();
 assert.deepEqual(charges,[]);
 await receiver.enqueue(f.descriptor,'incoming');for(let i=0;i<8;i++)await receiver.tick();
 f.advance(30001);await sender.tick();
 assert.equal((await f.job(1)).phase,'complete',JSON.stringify({phase:(await f.job(1)).phase,error:(await f.job(1)).error,cursor:(await f.job(1)).cursor}));
 assert.deepEqual(sourceReport,{sources:[f.ids[2].record.account],partial:false},JSON.stringify({sources:(await f.job(1)).receivedSources,delivery:(await f.job(1)).delivery,receipt:(await f.job(1)).receipt?.route}));
 assert.equal((await f.job(0)).phase,'complete');
 assert.deepEqual((await f.job(0)).receipt.route,sourceReport);
 assert.equal((await f.job(0)).delivery.scope,'payload');
 assert.deepEqual((await f.job(0)).delivery.relays,sourceReport.sources);
 assert.equal(charges.length,1);
 assert.equal(charges[0].kind,'media-relay-use');
 assert.equal(charges[0].blocks,1);
 assert.equal((await f.job(1)).phase,'complete');
});

test('custodian forwards its committed signed media receipt and completes sender before next poll',async t=>{
 let sender,forwarded,notice;
 const f=context(t,1000,(account,device,raw)=>{
  assert.equal(account,f.manifest.sender);assert.equal(device,f.manifest.senderDevice);
  assert(f.rows[0].receipt,'relay commits before forwarding');
  notice=raw;forwarded=sender.receive(raw,peer(2));return forwarded;
 });
 const peer=i=>({account:f.ids[i].record.account,device:f.ids[i].device.id,expiresAt:now+60000});
 const base=f.deps(0);let statusPolls=0,recipientAllowed=true;
 sender=createAttachmentTransfer({...base,allowed:account=>recipientAllowed&&account===f.manifest.recipient,
  request:(account,raw)=>{if(JSON.parse(raw).operation==='status')statusPolls++;return base.request(account,raw);}});
 const receiver=createAttachmentTransfer(f.deps(1));
 await sender.enqueue(f.descriptor,'outgoing');
 for(let i=0;i<4;i++)await sender.tick();
 const held=await f.job(0);assert(held.next>now);assert.equal(held.receipt,null);
 const receipt=a.signAttachmentReceipt(f.manifest,f.ids[1].signingSeed,f.ids[1].record,now);
 const raw=JSON.stringify({version:1,operation:'custody-receipt',digest:held.digest,receipt});
 assert.equal(JSON.parse(await sender.receive(raw,peer(1))).status,'rejected','recipient uses direct receipt operation');
 assert.equal(JSON.parse(await sender.receive(JSON.stringify({...JSON.parse(raw),receipt:{...receipt,signature:'00'.repeat(64)}}),peer(2))).status,'rejected');
 recipientAllowed=false;
 assert.equal(JSON.parse(await sender.receive(raw,peer(2))).status,'rejected');
 recipientAllowed=true;
 assert.equal((await f.job(0)).receipt,null);
 await receiver.enqueue(f.descriptor,'incoming');
 for(let i=0;i<4;i++)await receiver.tick();
 assert(forwarded);assert.equal(JSON.parse(await forwarded).status,'completed');
 const before=statusPolls;await sender.tick();
 assert.equal(statusPolls,before);assert.equal((await f.job(0)).phase,'complete');
 assert.equal((await f.job(0)).delivery.method,'custody');
 assert.equal(JSON.parse(await sender.receive(notice,peer(2))).status,'completed','duplicate notice is harmless');
});

test('DTLS sender does not need encrypted relay block capabilities',async t=>{
 let attempts=0,bulk=0;
 const f=directContext(t,(f)=>({blockStreamPeers:()=>[],bulkPeers:()=>[],sharedPeers:()=>[],
  bulkRequest:async()=>{bulk++;throw Error('No relay block capability');},
  directStream:async(job,live)=>{assert(await live());attempts++;f.written.push(f.plain.slice());return true;}}));
 await f.begin();await f.receiver.tick();await f.receiver.tick();
 assert.equal(attempts,1);assert.equal(bulk,0);assert.equal((await f.job(1)).phase,'complete');
 assert((await f.job(0)).receipt);
 await f.sender.tick();assert.equal((await f.job(0)).phase,'complete');
 assert.deepEqual(f.charges,[]);
});

test('unavailable DTLS-only sender cannot receive plaintext through block fallback',async t=>{
 let attempts=0,bulk=0;
 const f=directContext(t,()=>({blockStreamPeers:()=>[],bulkPeers:()=>[],
  bulkRequest:async()=>{bulk++;throw Error('Unexpected fallback');},
  directStream:async()=>{attempts++;return 'unavailable';}}));
 await f.begin();for(let n=0;n<4;n++)await f.receiver.tick();
 assert.equal(attempts,1);assert.equal(bulk,0);assert.equal((await f.job(1)).cursor,0);
 assert.equal((await f.job(1)).receipt,null);
 f.advance(1001);await f.receiver.tick();assert.equal(attempts,2);
});

for(const failure of ['unavailable','disconnect'])test(`direct stream ${failure} falls back to encrypted chunks`,async t=>{
 let attempts=0;const f=directContext(t,()=>({directStream:async()=>{attempts++;if(failure==='disconnect')throw Error('lost channel');return false;}}));
 await f.begin();for(let n=0;n<8;n++)await f.receiver.tick();
 assert.equal(attempts,1);assert.equal((await f.job(1)).phase,'complete');assert.deepEqual(Buffer.concat(f.written.map(Buffer.from)),Buffer.from(f.plain));
});
test('a long failed stream switches to a connected custodian and stays on encrypted blocks',async t=>{
 const f=context(t,12_000_001),base=f.deps(1),sender=createAttachmentTransfer(f.deps(0)),relay=f.ids[2].record.account;
 let attempts=0,relayReads=0;
 await sender.enqueue(f.descriptor,'outgoing');
 for(let n=0;n<5;n++)await sender.tick();
 const receiver=createAttachmentTransfer({...base,peers:()=>[f.manifest.sender,relay],
  directStream:async()=>{attempts++;f.advance(110000);return false;},
  bulkRequest:async(peer,raw)=>{assert.equal(peer,relay);relayReads++;return base.request(peer,raw);}});
 await receiver.enqueue(f.descriptor,'incoming');
 for(let n=0;n<8;n++)await receiver.tick();
 assert.equal(attempts,1);assert.equal(relayReads,2);
 assert.equal((await f.job(1)).phase,'complete');assert((await f.job(1)).receipt);
});
test('a held receive does not block a second verified file or its receipt',async t=>{
 const f=context(t,1000),base=f.deps(1),started=Promise.withResolvers(),release=Promise.withResolvers();
 const fields={...f.manifest,id:crypto.randomBytes(32).toString('hex')};
 const second={...f.descriptor,manifest:a.signAttachmentManifest(fields,f.ids[0].signingSeed,f.ids[0].record,now)};
 const block=a.signAttachmentBlock(second.manifest,0,a.encryptAttachmentChunk(fields,0,f.plain,f.key),f.signer);
 const batch=load('attachmentBatch').packAttachmentBatch(second.manifest,0,[block]);
 const firstDigest=a.attachmentDigest(f.manifest),secondDigest=a.attachmentDigest(second.manifest);
 const owner=f.manifest.recipient;
 let wakes=0,attempts=0;
 const receiver=createAttachmentTransfer({...base,peers:()=>[f.manifest.sender],
  incomingLanes:{limit:2,changed:()=>wakes++},
  directStream:async job=>{if(job.digest===secondDigest)return 'unavailable';attempts++;started.resolve();await release.promise;return true;},
  bulkRequest:async(_peer,raw)=>{assert.equal(JSON.parse(raw).digest,secondDigest);return JSON.stringify({status:'ok',index:0,count:1,data:batch});},
  commitFile:async(job,current)=>{assert(current());if(job.digest===secondDigest)assert.deepEqual(f.written[0],f.plain);},
  request:async()=>JSON.stringify({status:'completed'})});
 const until=async predicate=>{for(let n=0;n<100;n++){if(await predicate())return;await new Promise(resolve=>setImmediate(resolve));}assert.fail('Expected receive step to settle');};
 await receiver.enqueue(f.descriptor,'incoming');
 try{
  await receiver.tick();await started.promise;
  await receiver.enqueue(second,'incoming');await receiver.tick({maxSteps:4});
  await until(async()=>!!(await f.store.get(owner,secondDigest)).receipt&&wakes===1);
  await receiver.tick();
  assert.equal((await f.store.get(owner,secondDigest)).phase,'complete');
  assert.equal((await f.store.get(owner,firstDigest)).receipt,null);assert.equal(attempts,1);
 }finally{release.resolve();await until(()=>wakes===2);receiver.stop();}
});
test('not-yet-ready stream retries promptly while encrypted fallback still makes progress',async t=>{
 let attempts=0;
 const f=directContext(t,(f)=>({directStream:async()=>{
  if(++attempts===1)return 'unavailable';
  f.written.splice(0,f.written.length,f.plain.slice());return true;
 }}));
 await f.begin();await f.receiver.tick();assert.equal(attempts,1);assert.equal((await f.job(1)).cursor,1);
 f.advance(1001);await f.receiver.tick();await f.receiver.tick();
 assert.equal(attempts,2);assert.equal((await f.job(1)).phase,'complete');assert((await f.job(0)).receipt);
});

test('not-yet-ready stream has a bounded retry interval',async t=>{
 let attempts=0;const f=directContext(t,()=>({directStream:async()=>{attempts++;return 'unavailable';}}));
 await f.begin();await f.receiver.tick();await f.receiver.tick();assert.equal(attempts,1);
 assert.equal((await f.job(1)).cursor,2);
});

for(const response of [null,JSON.stringify({status:'unavailable'})])test(`temporary source response ${response} recovers after bounded retry without a ten-second exclusion`,async t=>{
 let requests=0;const f=directContext(t,()=>({request:async(p,raw)=>{
  if(++requests===1)return response;
  return f.sender.receive(raw,{account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000});
 }}));
 await f.begin();await f.receiver.tick();assert.equal((await f.job(1)).failures,1);
 f.advance(999);await f.receiver.tick();assert.equal(requests,1);
 f.advance(1);for(let n=0;n<5;n++)await f.receiver.tick();
 assert.equal((await f.job(1)).phase,'complete');assert((await f.job(0)).receipt);
 assert.deepEqual(Buffer.concat(f.written.map(Buffer.from)),Buffer.from(f.plain));
});

test('persistent source unavailability backs off instead of flooding a connected peer',async t=>{
 let requests=0;const f=directContext(t,()=>({request:async()=>{requests++;return JSON.stringify({status:'unavailable'});}}));
 await f.begin();await f.receiver.tick();
 for(const delay of [1000,2000,4000,8000,16000,30000,30000]){
  const prior=requests;f.advance(delay-1);await f.receiver.tick();assert.equal(requests,prior);
  f.advance(1);await f.receiver.tick();assert.equal(requests,prior+1);
 }
 assert.equal((await f.job(1)).receipt,null);
});

test('malformed source responses retain the longer peer exclusion',async t=>{
 let requests=0;const f=directContext(t,()=>({request:async()=>{requests++;return JSON.stringify({status:'ok',chunk:{index:999}});}}));
 await f.begin();await f.receiver.tick();f.advance(1000);await f.receiver.tick();assert.equal(requests,1);
 f.advance(8999);await f.receiver.tick();assert.equal(requests,1);
 f.advance(1);await f.receiver.tick();assert.equal(requests,2);assert.equal((await f.job(1)).receipt,null);
});

test('corrupt streamed file never produces a receipt',async t=>{
 let signed=0;const f=directContext(t,(f,base)=>({directStream:async()=>{f.written.push(new Uint8Array(f.plain.length));return true;},
 signReceipt:async m=>{signed++;return base.signReceipt(m);}}));
 await f.begin();await f.receiver.tick();assert.equal(signed,0);assert.equal((await f.job(1)).receipt,null);assert.notEqual((await f.job(1)).phase,'complete');
});
test('cancelling a direct transfer invalidates its lease and prevents publication',async t=>{
 let release,entered=false,lease;const gate=new Promise(r=>release=r);
 const f=directContext(t,()=>({directStream:async(_job,live)=>{lease=live;entered=true;await gate;return true;}}));
 await f.begin();const pending=f.receiver.tick();while(!entered)await new Promise(setImmediate);
 await f.receiver.cancel(a.attachmentDigest(f.manifest));assert.equal(await lease(),false);release();await pending;
 assert.equal((await f.job(1)).phase,'cancelled');assert.equal((await f.job(1)).receipt,null);assert.equal(f.complete.length,0);
});
test('custodian downloads never invoke plaintext direct stream',async t=>{
 const f=context(t);let attempts=0;const sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');
 for(let n=0;n<5;n++)await sender.tick();
 const receiver=createAttachmentTransfer({...f.deps(1),directStream:async()=>{attempts++;return true;}});
 await receiver.enqueue(f.descriptor,'incoming');for(let n=0;n<8;n++)await receiver.tick();
 assert.equal(attempts,0);assert.equal((await f.job(1)).phase,'complete');
 assert.equal((await f.job(1)).delivery.method,'custody');assert.equal((await f.job(1)).delivery.scope,'payload');
 assert.deepEqual((await f.job(1)).delivery.relays,[f.ids[2].record.account]);
 assert.equal((await f.job(1)).delivery.partial,false);
});
test('direct stream serving requires the exact recipient device and revokes on cancellation',async t=>{
 const f=context(t);let calls=0,lease;
 const sender=createAttachmentTransfer({...f.deps(0),serveStream:async(_job,live)=>{calls++;lease=live;return true;}});
 const job=await sender.enqueue(f.descriptor,'outgoing'),raw=JSON.stringify({version:1,operation:'direct-stream',digest:job.digest});
 const peer={account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000};
 assert.equal(JSON.parse(await sender.receive(raw,{...peer,device:f.ids[2].device.id})).status,'rejected');assert.equal(calls,0);
 assert.equal(JSON.parse(await sender.receive(raw,peer)).status,'streaming');assert.equal(calls,1);assert(await lease());
 await sender.cancel(job.digest);assert.equal(await lease(),false);
 assert.equal(JSON.parse(await sender.receive(raw,peer)).status,'unavailable');assert.equal(calls,1);
});
test('older attachment adapters reject stream requests without changing the job',async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0)),job=await sender.enqueue(f.descriptor,'outgoing');
 const result=await sender.receive(JSON.stringify({version:1,operation:'direct-stream',digest:job.digest}),{account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000});
 assert.equal(JSON.parse(result).status,'unavailable');assert.equal((await f.job(0)).revision,0);
});
test('a newly connected sender can stream a partially downloaded attachment',async t=>{
 let receivedCursor=-1;const f=directContext(t,(f)=>({directStream:async(job)=>{receivedCursor=job.cursor;f.written.splice(0,f.written.length,f.plain.slice());return true;}}));
 await f.begin();const j=await f.job(1);f.written.push(f.plain.slice(0,12_000_000));
 await f.store.save({...j,revision:j.revision+1,cursor:1,phase:'downloading'},j.revision,()=>true);
 await f.receiver.tick();await f.receiver.tick();assert.equal(receivedCursor,1);assert.equal((await f.job(1)).phase,'complete');assert((await f.job(0)).receipt);
 assert.equal((await f.job(1)).delivery.partial,false);assert.equal((await f.job(1)).delivery.method,'peer');
});

test('relay download upgrades when the sender connects later and keeps real source evidence',async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');
 for(let i=0;i<5;i++)await sender.tick();
 let online=false,upgradedAt=-1;const base=f.deps(1),source=f.ids[0].record.account,relay=f.ids[2].record.account;
 const receiver=createAttachmentTransfer({...base,peers:()=>online?[relay,source]:[relay],
  request:(peer,raw)=>peer===source?sender.receive(raw,{account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000}):base.request(peer,raw),
  directStream:async job=>{assert(online);upgradedAt=job.cursor;f.written.splice(0,f.written.length,f.plain.slice());return true;}});
 await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();assert.equal((await f.job(1)).cursor,1);assert.equal(upgradedAt,-1);
 online=true;for(let i=0;i<8;i++)await receiver.tick();
 assert.equal(upgradedAt,1);assert.equal((await f.job(1)).phase,'complete');assert((await f.job(0)).receipt);
 assert.equal((await f.job(1)).delivery.method,'peer');assert.deepEqual((await f.job(1)).delivery.relays,[]);
});
test('legacy partial media does not invent the source of previously downloaded bytes',async t=>{
 const f=directContext(t,()=>({}));await f.begin();const j=await f.job(1);
 f.written.push(f.plain.slice(0,12_000_000));await f.store.save({...j,revision:j.revision+1,cursor:1,phase:'downloading'},j.revision,()=>true);
 for(let i=0;i<8;i++)await f.receiver.tick();
 assert.equal((await f.job(1)).phase,'complete');assert.equal((await f.job(1)).delivery.partial,true);
});
test('reused journal writer hides uncommitted checkpoints, rolls back on lock, and preserves compare-and-set',async t=>{
 const path=require('node:path'),os=require('node:os'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'axonic-journal-'));
 const connections=[];let gate=null,entered=false;
 t.after(()=>{for(const c of connections)c.close();for(const name of fs.readdirSync(dir))fs.unlinkSync(path.join(dir,name));fs.rmdirSync(dir);});
 const openDatabaseAsync=async()=>{
  const c=new DatabaseSync(path.join(dir,'jobs.db'));connections.push(c);
  return {execAsync:async sql=>c.exec(sql),
   getFirstAsync:async(sql,...args)=>c.prepare(sql).get(...args)??null,
   getFirstSync:(sql,...args)=>c.prepare(sql).get(...args)??null,
   getAllAsync:async(sql,...args)=>c.prepare(sql).all(...args),
   runAsync:async(sql,...args)=>{const result=c.prepare(sql).run(...args);if(gate&&sql.startsWith('INSERT INTO jobs')){entered=true;await gate;}return result;},
   withTransactionAsync:async work=>{c.exec('BEGIN');try{await work();c.exec('COMMIT');}catch(e){c.exec('ROLLBACK');throw e;}}
  };
 };
 const out={};new Function('require','exports',ts.transpileModule(fs.readFileSync('src/services/identity/mobileAttachmentJobs.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(n=>n==='expo-sqlite'?{openDatabaseAsync}:load(n.slice(2)),out);
 const phases=[];const measure=async(stage,work)=>{try{const result=await work();phases.push({stage,ok:true});return result;}catch(error){phases.push({stage,ok:false});throw error;}};
 const f=context(t),store=out.createMobileAttachmentJobs(Date.now,measure),worker=createAttachmentTransfer({...f.deps(0),store});
 const original=await worker.enqueue(f.descriptor,'outgoing'),changed={...original,revision:1,cursor:1,phase:'uploading'};
 let release,active=true;gate=new Promise(r=>release=r);
 const pending=store.save(changed,0,()=>active);
 while(!entered)await new Promise(setImmediate);
 assert.equal((await store.get(original.owner,original.digest)).revision,0);
 assert.equal(await store.isCurrent(original.owner,original.digest,0),true,'reader cannot see the uncommitted revision');
 assert.equal(await store.isCurrent(original.owner,original.digest,1),false);
 phases.length=0;active=false;release();await assert.rejects(pending,/locked/);gate=null;
 assert.ok(phases.some(p=>p.stage==='checkpointTransaction'&&!p.ok));assert.ok(!phases.some(p=>p.stage==='checkpointPublish'),'rolled-back changes are never published');
 assert.equal((await store.get(original.owner,original.digest)).cursor,0);
 const other=out.createMobileAttachmentJobs();
 assert.deepEqual(await Promise.all([store.save(changed,0,()=>true),other.save({...changed,cursor:2},0,()=>true)]),[true,false]);
 assert.equal((await other.get(original.owner,original.digest)).cursor,1);
 assert.equal(await store.isCurrent(original.owner,original.digest,0),false,'another store invalidates the old revision');
 assert.equal(await store.isCurrent(original.owner,original.digest,1),true);
 assert.equal(connections.length,2,'one reader and one writer are reused across store factories');
 assert.ok(phases.some(p=>p.stage==='checkpointQueue'&&p.ok));assert.ok(phases.some(p=>p.stage==='checkpointWrite'&&p.ok));assert.ok(phases.some(p=>p.stage==='checkpointPublish'&&p.ok));
});

test('indexed liveness rejects absent, cancelled and archived jobs and invalid arguments',async t=>{
 const f=context(t),worker=createAttachmentTransfer(f.deps(0)),j=await worker.enqueue(f.descriptor,'outgoing');
 assert.equal(await f.store.isCurrent(j.owner,j.digest,0),true);
 assert.equal(await f.store.isCurrent(j.owner,'0'.repeat(64),0),false);
 assert.equal(await f.store.isCurrent(j.owner,j.digest,-1),false);
 assert.equal(await f.store.isCurrent('invalid',j.digest,0),false);
 await worker.cancel(j.digest);const paused=await f.job(0);
 assert.equal(await f.store.isCurrent(j.owner,j.digest,paused.revision),false);
 assert.equal(await f.store.save({...paused,phase:'expired',revision:paused.revision+1},paused.revision,()=>true),true);
 assert.equal(await f.store.isCurrent(j.owner,j.digest,paused.revision+1),false);
});

test('external journal revision changes revoke a downloaded window before writing bytes',async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');
 for(let i=0;i<5;i++)await sender.tick();
 const base=f.deps(1);let release,entered=false;const gate=new Promise(r=>release=r);
 const receiver=createAttachmentTransfer({...base,downloadWindow:4,request:async(...args)=>{const r=await base.request(...args);entered=true;await gate;return r;}});
 const j=await receiver.enqueue(f.descriptor,'incoming'),pending=receiver.tick();
 while(!entered)await new Promise(setImmediate);
 const saved=await f.job(1);
 assert.equal(await f.store.save({...saved,phase:'cancelled',revision:saved.revision+1},saved.revision,()=>true),true);
 release();await pending;assert.equal(f.written.length,0);assert.equal((await f.job(1)).phase,'cancelled');
});

test('journal liveness fallback still delivers for adapters without indexed checks',async t=>{
 const f=context(t),store={...f.store,isCurrent:undefined},sender=createAttachmentTransfer({...f.deps(0),store});
 await sender.enqueue(f.descriptor,'outgoing');for(let i=0;i<5;i++)await sender.tick();
 const receiver=createAttachmentTransfer({...f.deps(1),store,downloadWindow:4});await receiver.enqueue(f.descriptor,'incoming');
 for(let i=0;i<8;i++)await receiver.tick();assert.equal((await f.job(1)).phase,'complete');assert.equal(f.written.length,3);
});

// New protocol: one authenticated block per envelope, at most two in flight.
for(const failure of ['none','unavailable','tamper','write','lock','cancel'])test('block window verifies only a contiguous durable prefix: '+failure,async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');
 const base=f.deps(1),source=f.ids[0].record.account,peer={account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000};
 let failed=false,active=0,peak=0,receiver;const retained=[],counts=[];
 const deps={...base,peers:()=>[source],batchWindow:()=>2,request:(_p,raw)=>sender.receive(raw,peer),
  bulkRequest:async(_p,raw)=>{const q=JSON.parse(raw);counts.push(q.count);active++;peak=Math.max(peak,active);
   try{await new Promise(setImmediate);const value=await sender.receive(raw,peer);
    if(q.index===1&&!failed&&failure==='unavailable'){failed=true;return JSON.stringify({status:'unavailable'});}
    if(q.index===1&&!failed&&failure==='tamper'){failed=true;const r=JSON.parse(value),bytes=Buffer.from(r.data,'base64');bytes[bytes.length-1]^=1;r.data=bytes.toString('base64');return JSON.stringify(r);}
    return value;
   }finally{active--;}
  },
  writeChunks:async(j,index,parts,current)=>{assert.equal(parts.length,1);retained.push(...parts);
   if(index===1&&!failed&&['write','lock','cancel'].includes(failure)){failed=true;
    if(failure==='write')throw Error('disk');
    if(failure==='lock')f.lock();else await receiver.cancel(j.digest);return;
   }
   await base.writeChunk(j,index,parts[0],current);
  }};
 receiver=createAttachmentTransfer(deps);await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();
 assert.equal(active,0);assert.equal(peak,2);assert(counts.every(n=>n===1));
 assert(retained.every(p=>p.every(v=>v===0)));
 if(failure!=='none'){
  f.unlock();const j=await f.job(1);assert.equal(j.receipt,null);assert.equal(j.cursor,['lock','cancel'].includes(failure)?0:1);
  receiver.stop();receiver=createAttachmentTransfer(deps);if(failure==='cancel')await receiver.retry(j.digest);f.advance(11000);
 }
 for(let n=0;n<8&&(await f.job(1)).phase!=='complete';n++)await receiver.tick();
 assert.equal((await f.job(1)).phase,'complete');assert((await f.job(0)).receipt);
 assert.equal(crypto.createHash('sha256').update(Buffer.concat(f.written.map(Buffer.from))).digest('hex'),f.descriptor.checksum);
});

for(const mode of ['short','tampered','locked'])test('block serving fails closed: '+mode,async t=>{
 const f=context(t,9001),base=f.deps(0);
 const sender=createAttachmentTransfer({...base,readChunks:async(j,index,count)=>{
  const chunks=await Promise.all(Array.from({length:count},(_,n)=>base.readChunk(j,index+n)));
  if(mode==='short')chunks.pop();if(mode==='tampered')chunks[0]={...chunks[0],ciphertext:'00'.repeat(chunks[0].ciphertext.length/2)};if(mode==='locked')f.lock();return chunks;
 }});
 const j=await sender.enqueue(f.descriptor,'outgoing'),peer={account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000};
 const result=JSON.parse(await sender.receive(JSON.stringify({version:1,operation:'direct-get-batch',digest:j.digest,index:0,count:1}),peer));
 assert.notEqual(result.status,'ok');assert.equal(result.data,undefined);
 assert.equal(await sender.receive(JSON.stringify({version:1,operation:'direct-get',digest:j.digest,index:0}),peer),null);
});

test('optional indexed journal benchmark uses identical committed rows', {skip:process.env.AXON_JOURNAL_BENCHMARK!=='1'},async t=>{
 const f=context(t),worker=createAttachmentTransfer(f.deps(0)),j=await worker.enqueue(f.descriptor,'outgoing');
 const samples={full:[],indexed:[]},iterations=2000;
 for(let round=0;round<6;round++)for(const name of round%2?['indexed','full']:['full','indexed']){
  const start=performance.now();for(let n=0;n<iterations;n++){
   const ok=name==='indexed'?await f.store.isCurrent(j.owner,j.digest,j.revision):await f.store.get(j.owner,j.digest).then(r=>r?.revision===j.revision&&!['complete','expired','cancelled'].includes(r.phase));assert.equal(ok,true);
  }samples[name].push(performance.now()-start);
 }
 t.diagnostic(JSON.stringify({scope:'PC SQLite journal checks only, not phone transfer latency',iterations,samples}));
});

test('bounded bursts transfer multiple chunks without timer sleeps and preserve verified delivery',async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');
 for(let n=0;n<5&&(await f.job(0)).cursor<3;n++)assert.equal(await sender.tick({maxSteps:32,maxMilliseconds:100}),true);
 assert.equal((await f.job(0)).cursor,3);assert.equal(f.complete.length,0);
 sender.stop();const resumed=createAttachmentTransfer(f.deps(0));
 const receiver=createAttachmentTransfer(f.deps(1));await receiver.enqueue(f.descriptor,'incoming');
 for(let n=0;n<8&&(await f.job(1)).phase!=='complete';n++)await receiver.tick({maxSteps:32,maxMilliseconds:100});
 assert.equal((await f.job(1)).phase,'complete');assert.equal(f.written.length,3);assert.equal(f.chunks.size,0);
 f.advance(3000);await resumed.tick({maxSteps:32,maxMilliseconds:100});assert.equal((await f.job(0)).phase,'complete');
 assert.equal(await receiver.tick({maxSteps:32}),false);
});
test('burst respects its step budget and stops on cancellation while a chunk is in flight',async t=>{
 const f=context(t),base=f.deps(0);let release,waiting=false;
 const gate=new Promise(r=>release=r),worker=createAttachmentTransfer({...base,readChunk:async(j,i)=>{waiting=true;await gate;return base.readChunk(j,i);}});
 await worker.enqueue(f.descriptor,'outgoing');await worker.tick({maxSteps:1});assert.equal(f.chunks.size,0);
 const pending=worker.tick({maxSteps:32,maxMilliseconds:100});while(!waiting)await new Promise(setImmediate);
 assert.equal(await worker.tick({maxSteps:32}),false);await worker.cancel(a.attachmentDigest(f.manifest));release();
 assert.equal(await pending,false);assert.equal(f.chunks.size,0);assert.equal((await f.job(0)).phase,'cancelled');
 for(const maxSteps of [0,33,NaN])await assert.rejects(worker.tick({maxSteps}),/budget/);
});
test('burst does not spin on unavailable records or retry a failed route without backoff',async t=>{
 const f=context(t),base=f.deps(0);let reads=0,requests=0;
 await createAttachmentTransfer(base).enqueue(f.descriptor,'outgoing');
 const unavailable=createAttachmentTransfer({...base,record:async()=>{reads++;return null;}});
 assert.equal(await unavailable.tick({maxSteps:32}),false);assert.equal(reads,1);
 const failed=createAttachmentTransfer({...base,request:async()=>{requests++;return null;}});
 assert.equal(await failed.tick({maxSteps:32}),false);assert.equal(requests,1);
 assert.equal(await failed.tick({maxSteps:32}),false);assert.equal(requests,1);
});
test('slow requests exhaust the burst time budget without starting another request',async t=>{
 const f=context(t),base=f.deps(0);let requests=0;
 const worker=createAttachmentTransfer({...base,request:async(p,raw)=>{requests++;await new Promise(r=>setTimeout(r,10));return base.request(p,raw);}});
 await worker.enqueue(f.descriptor,'outgoing');
 await worker.tick({maxSteps:32,maxMilliseconds:1});assert.equal(requests,1);assert.equal((await f.job(0)).cursor,0);
 await worker.tick({maxSteps:32,maxMilliseconds:1});assert.equal(requests,2);assert.equal((await f.job(0)).cursor,1);
});
test('per-job membership policy rejects direct media and stops in-flight upload after removal',async t=>{
 const f=context(t);let allowed=true,reads=0;const deps=f.deps(0),sender=createAttachmentTransfer({...deps,allowedJob:()=>allowed,readChunk:async(...args)=>{reads++;allowed=false;return deps.readChunk(...args);}});
 await sender.enqueue(f.descriptor,'outgoing');allowed=false;await sender.tick();assert.equal(f.chunks.size,0);
 const peer={account:f.ids[1].record.account,device:f.ids[1].device.id,instance:'1'.repeat(64),expiresAt:now+60000},raw=JSON.stringify({version:1,operation:'direct-get-batch',count:1,digest:a.attachmentDigest(f.manifest),index:0});
 assert.equal(JSON.parse(await sender.receive(raw,peer)).status,'unavailable');assert.equal(reads,0);
 allowed=true;await sender.tick();await sender.tick();assert.equal(f.chunks.size,0);assert.equal((await f.job(0)).cursor,0);sender.stop();
});
test('an incapable peer never causes scalar upload fallback',async t=>{
 const f=context(t,9001),base=f.deps(0),calls=[];
 const sender=createAttachmentTransfer({...base,blockStreamPeers:()=>[],request:async(p,raw)=>{calls.push(JSON.parse(raw).operation);return base.request(p,raw);}});
 await sender.enqueue(f.descriptor,'outgoing');for(let n=0;n<4;n++)await sender.tick();
 assert.equal(calls.length,0);assert.equal((await f.job(0)).cursor,0);assert.equal(f.chunks.size,0);
});

test('lost batch response replays safely and never advances an unacknowledged cursor',async t=>{
 const f=context(t,12_000_001),base=f.deps(0);let lost=true,calls=0;
 const sender=createAttachmentTransfer({...base,uploadBatchPeers:()=>[f.ids[2].record.account],batchChunks:()=>32,bulkRequest:async(p,raw)=>{calls++;const result=await base.request(p,raw);if(lost){lost=false;return null;}return result;}});
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();await sender.tick();assert.equal(f.chunks.size,1);assert.equal((await f.job(0)).cursor,0);
 f.advance(10001);for(let n=0;n<5;n++)await sender.tick();assert.equal(f.chunks.size,2);assert.equal((await f.job(0)).phase,'confirming');assert.equal(calls,2);assert.equal(f.complete.length,0);sender.stop();
});
for(const mode of ['cancel','lock','wrong-ack','completed-without-receipt'])test('batch sender preserves lifecycle/receipt guard: '+mode,async t=>{
 const f=context(t),base=f.deps(0);let sender;
 sender=createAttachmentTransfer({...base,uploadBatchPeers:()=>[f.ids[2].record.account],bulkRequest:async(p,raw)=>{
  const body=JSON.parse(raw);if(mode==='cancel')await sender.cancel(body.digest);if(mode==='lock')f.lock();
  return JSON.stringify(mode==='completed-without-receipt'?{status:'completed'}:{status:'held',index:mode==='wrong-ack'?99:body.index,count:body.count,received:body.count});}});
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();await sender.tick();f.unlock();assert.equal((await f.job(0)).cursor,0);assert.equal(f.complete.length,0);assert.equal((await f.job(0)).receipt,null);sender.stop();
});

function jobs(t,capture){const database=new DatabaseSync(':memory:');if(capture)capture.database=database;t.after(()=>database.close());const tx={getFirstSync:(s,...p)=>database.prepare(s).get(...p)??null,runAsync:async(s,...p)=>{const result=database.prepare(s).run(...p);capture?.onWrite?.(s);return result;},getAllAsync:async(s,...p)=>{if(capture)capture.scans=(capture.scans??0)+1;return database.prepare(s).all(...p);},getFirstAsync:async(s,...p)=>{if(capture?.rejectAsyncCounts&&s.includes('COUNT(*)'))throw Error('Unexpected async capacity read');return database.prepare(s).get(...p)??null;}};
 const db={...tx,execSync:s=>{if(capture&&s==='BEGIN')capture.transactions=(capture.transactions??0)+1;return database.exec(s);},getFirstSync:(s,...p)=>database.prepare(s).get(...p)??null,execAsync:async s=>{if(capture&&s==='BEGIN')capture.transactions=(capture.transactions??0)+1;return database.exec(s);},withTransactionAsync:async fn=>{if(capture)capture.transactions=(capture.transactions??0)+1;database.exec('BEGIN');try{await fn(tx);database.exec('COMMIT');}catch(e){database.exec('ROLLBACK');throw e;}}};
 const out={};new Function('require','exports',ts.transpileModule(fs.readFileSync('src/services/identity/mobileAttachmentJobs.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(n=>n==='expo-sqlite'?{openDatabaseAsync:async()=>{if(capture)capture.opens=(capture.opens??0)+1;return db;}}:load(n.slice(2)),out);if(capture)capture.createStore=out.createMobileAttachmentJobs;return out.createMobileAttachmentJobs(capture?.now);}
test('checkpoint capacity checks avoid async query turns and preserve terminal records',async t=>{
 const f=context(t,100),capture={rejectAsyncCounts:true},store=jobs(t,capture);
 const worker=createAttachmentTransfer({...f.deps(0),store});
 const job=await worker.enqueue(f.descriptor,'outgoing');
 assert.equal(await store.save({...job,phase:'expired',revision:1},0,()=>true),true);
 assert.equal((await store.get(job.owner,job.digest)).phase,'expired');
 assert.equal(await store.save({...job,phase:'queued',revision:2},1,()=>true),false);
 assert.equal((await store.get(job.owner,job.digest)).revision,1);
});
function context(t,size=24_000_001,sendReceipt){const f=fixture(size),store=jobs(t),rows=[],chunks=new Map(),complete=[],written=[],descriptor={manifest:f.manifest,key:Buffer.from(f.key).toString('hex'),checksum:crypto.createHash('sha256').update(f.plain).digest('hex'),name:'photo.png',mime:'image/png'};let clock=now,active=true;
 // The real AttachmentStore contract serializes transactions. Model that here
 // too, including concurrent legacy puts, instead of racing cloned snapshots.
 let transactionTail=Promise.resolve();
 const custodyStore={transaction:work=>{const task=transactionTail.then(async()=>{const saved=structuredClone(rows),savedChunks=new Map([...chunks].map(([k,v])=>[k,structuredClone(v)]));const result=await work({rows:async()=>saved,save:async row=>{const i=saved.findIndex(r=>r.digest===row.digest);if(i<0)saved.push(structuredClone(row));else saved[i]=structuredClone(row);},chunk:async(d,i)=>savedChunks.get(d+':'+i)??null,saveChunk:async(d,c)=>savedChunks.set(d+':'+c.index,structuredClone(c)),eraseChunks:async d=>{for(const k of savedChunks.keys())if(k.startsWith(d+':'))savedChunks.delete(k);},erase:async d=>{const i=saved.findIndex(r=>r.digest===d);if(i>=0)saved.splice(i,1);for(const k of savedChunks.keys())if(k.startsWith(d+':'))savedChunks.delete(k);}});rows.splice(0,rows.length,...saved);chunks.clear();for(const [k,v] of savedChunks)chunks.set(k,v);return result;});transactionTail=task.catch(()=>{});return task;}};
 const records={read:async account=>f.ids.find(i=>i.record.account===account)?.record??null};const relay=load('attachmentCustody').createAttachmentCustody({owner:f.ids[2].record.account,store:custodyStore,records,now:()=>clock,current:()=>true,sendReceipt});
 const deps=i=>({owner:()=>active?f.ids[i].record.account:null,device:()=>f.ids[i].device.id,now:()=>clock,store,record:records.read,peers:()=>[f.ids[2].record.account],allowed:()=>true,
 request:async(_peer,raw)=>relay.receive(raw,{account:f.ids[i].record.account,device:f.ids[i].device.id,expiresAt:clock+60000}),
 readChunk:async(_job,index)=>f.chunks[index],writeChunk:async(_job,index,plain,current)=>{if(!current())throw Error('locked');written[index]=plain.slice();},
 commitFile:async(_job,current)=>{assert(current());const plain=Buffer.concat(written.map(p=>Buffer.from(p)));assert.equal(plain.length,f.plain.length);assert.equal(crypto.createHash('sha256').update(plain).digest('hex'),descriptor.checksum);},
 signReceipt:async m=>a.signAttachmentReceipt(m,f.ids[i].signingSeed,f.ids[i].record,clock),completed:async(job,current)=>{assert(current());complete.push(job.direction);}});
 return {...f,store,descriptor,rows,chunks,complete,written,deps,advance:ms=>clock+=ms,lock:()=>active=false,unlock:()=>active=true,job:i=>store.get(f.ids[i].record.account,a.attachmentDigest(f.manifest))};
}
test('durable attachment jobs survive worker recreation and only complete after file verification and a signed receipt',async t=>{
 const f=context(t);let sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');await sender.tick();await sender.tick();sender.stop();sender=createAttachmentTransfer(f.deps(0));
 for(let i=0;i<5;i++)await sender.tick();assert.equal((await f.job(0)).phase,'confirming');assert.equal(f.complete.length,0);
 const receiver=createAttachmentTransfer(f.deps(1));await receiver.enqueue(f.descriptor,'incoming');for(let i=0;i<8;i++)await receiver.tick();
 assert.equal((await f.job(1)).phase,'complete');assert.equal(f.chunks.size,0);f.advance(3000);await sender.tick();assert.equal((await f.job(0)).phase,'complete');assert(f.complete.includes('incoming'));assert(f.complete.includes('outgoing'));
});
test('last download window verifies, durably publishes, and acknowledges in the same turn',async t=>{
 const f=context(t,12_000_001),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');
 for(let i=0;i<5;i++)await sender.tick();
 const base=f.deps(1),events=[];
 const receiver=createAttachmentTransfer({...base,downloadWindow:4,
  commitFile:async(...args)=>{await base.commitFile(...args);events.push('verified');},
  request:async (peer,raw)=>{
   if(JSON.parse(raw).operation==='receipt'){
    assert.deepEqual(events,['verified','published']);
    assert.equal(f.chunks.size,2,'custody is retained until the remote receipt is acknowledged');
    events.push('acknowledging');
   }
   return base.request(peer,raw);
  },
  completed:async(job,current)=>{assert.deepEqual(events,['verified']);assert.deepEqual((await f.job(1)).receipt,job.receipt);assert(job.receipt);events.push('published');await base.completed(job,current);}});
 await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();
 assert.deepEqual(events,['verified','published','acknowledging']);
 assert.equal((await f.job(1)).phase,'complete');assert.equal(f.chunks.size,0);assert.equal(f.complete.length,1);
});

test('locking during final verification prevents receipt signing and immediate publication',async t=>{
 const f=context(t,12_000_001),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');for(let i=0;i<5;i++)await sender.tick();
 const base=f.deps(1);let signed=0;
 const receiver=createAttachmentTransfer({...base,downloadWindow:4,
  commitFile:async(...args)=>{await base.commitFile(...args);f.lock();},
  signReceipt:async m=>{signed++;return base.signReceipt(m);}});
 await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();f.unlock();
 assert.equal(signed,0);assert.equal((await f.job(1)).receipt,null);assert.equal(f.complete.length,0);assert.equal(f.chunks.size,2);
});

test('failed immediate publication resumes from its durable receipt after worker recreation',async t=>{
 const f=context(t,12_000_001),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');for(let i=0;i<5;i++)await sender.tick();
 const base=f.deps(1);let signed=0;
 const deps={...base,downloadWindow:4,signReceipt:async m=>{signed++;return base.signReceipt(m);}};
 let receiver=createAttachmentTransfer({...deps,completed:async()=>{throw Error('chat storage temporarily unavailable');}});
 await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();assert((await f.job(1)).receipt);assert.equal(f.complete.length,0);
 receiver.stop();f.advance(11000);receiver=createAttachmentTransfer(deps);await receiver.tick();
 assert.equal(signed,1);assert.equal(f.complete.length,1);assert.equal((await f.job(1)).phase,'complete');assert.equal(f.chunks.size,0);
});

test('lost chunk reply retries the same ciphertext without inflating remote progress',async t=>{
 const f=context(t),deps=f.deps(0);let lost=true;const sender=createAttachmentTransfer({...deps,request:async(p,raw)=>{const result=await deps.request(p,raw);if(JSON.parse(raw).operation==='put-batch'&&lost){lost=false;return null;}return result;}});
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();await sender.tick();assert.equal(f.rows[0].received,1);f.advance(11000);
 for(let i=0;i<6;i++)await sender.tick();assert.equal(f.rows[0].received,f.chunks.size);assert.equal(f.rows[0].received,3);assert.equal(f.complete.length,0);
});
test('failed final file verification never signs a receipt or deletes custodian bytes',async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');for(let i=0;i<5;i++)await sender.tick();let signed=0;
 const deps=f.deps(1),receiver=createAttachmentTransfer({...deps,commitFile:async()=>{throw Error('corrupt disk');},signReceipt:async m=>{signed++;return deps.signReceipt(m);}});
 await receiver.enqueue(f.descriptor,'incoming');for(let i=0;i<5;i++)await receiver.tick();assert.equal(signed,0);assert.equal(f.chunks.size,3);assert.equal(f.complete.length,0);
});
test('lock and cancellation revoke in-flight work without advancing progress',async t=>{
 for(const cancel of [false,true]){const f=context(t),deps=f.deps(0);let release;const gate=new Promise(r=>release=r);let waiting=false;
 const worker=createAttachmentTransfer({...deps,readChunk:async(j,i)=>{waiting=true;await gate;return deps.readChunk(j,i);}});await worker.enqueue(f.descriptor,'outgoing');await worker.tick();const pending=worker.tick();while(!waiting)await new Promise(setImmediate);
 if(cancel)await worker.cancel(a.attachmentDigest(f.manifest));else f.lock();release();await pending;f.unlock();assert.equal((await f.job(0)).cursor,0);assert.equal(f.chunks.size,0);if(cancel)assert.equal((await f.job(0)).phase,'cancelled');}
});
test('expired jobs stop sending, and counterfeit completed status cannot deliver an attachment',async t=>{
 const f=context(t),deps=f.deps(0);let requests=0;const worker=createAttachmentTransfer({...deps,request:async(p,raw)=>{requests++;if(JSON.parse(raw).operation==='status')return JSON.stringify({status:'completed',receipt:{signature:'00'.repeat(64)}});return deps.request(p,raw);}});
 await worker.enqueue(f.descriptor,'outgoing');for(let i=0;i<6;i++)await worker.tick();assert.equal(f.complete.length,0);f.advance(a.ATTACHMENT_TTL+40000);const before=requests;await worker.tick();assert.equal((await f.job(0)).phase,'expired');assert.equal(requests,before);
});
test('job journal rejects stale concurrent updates, changed descriptors and cross-owner reads',async t=>{
 const f=context(t),worker=createAttachmentTransfer(f.deps(0)),job=await worker.enqueue(f.descriptor,'outgoing');
 const results=await Promise.all([f.store.save({...job,revision:1,next:1},0,()=>true),f.store.save({...job,revision:1,next:2},0,()=>true)]);assert.equal(results.filter(Boolean).length,1);
 const saved=await f.job(0);assert.equal(await f.store.save({...saved,revision:2,descriptor:{...saved.descriptor,name:'changed.png'}},1,()=>true),false);
 assert.equal(await f.store.get(f.ids[1].record.account,job.digest),null);assert.equal(await f.store.save({...saved,revision:2},1,()=>false),false);
});

test('two endpoints deliver directly with no third-party custody and retain signed delivery semantics',async t=>{
 const f=context(t),workers=[],operations=[];
 for(const i of [0,1])workers.push(createAttachmentTransfer({...f.deps(i),peers:()=>[f.ids[1-i].record.account],request:async(peer,raw)=>{
  assert.equal(peer,f.ids[1-i].record.account);operations.push(JSON.parse(raw).operation);
  return workers[1-i].receive(raw,{account:f.ids[i].record.account,device:f.ids[i].device.id,expiresAt:now+60000});
 }}));
 await workers[0].enqueue(f.descriptor,'outgoing');await workers[1].enqueue(f.descriptor,'incoming');
 for(let n=0;n<12;n++){await workers[0].tick();await workers[1].tick();f.advance(2100);}
 assert.equal((await f.job(0)).phase,'complete');assert.equal((await f.job(1)).phase,'complete');
 assert.equal(f.rows.length,0);assert.equal(f.chunks.size,0);assert(operations.includes('direct-get-batch'));assert(operations.includes('direct-receipt'));
 assert(operations.every(o=>o.startsWith('direct-')));assert(f.complete.includes('outgoing'));
});

test('direct receipt retries a concurrent outgoing checkpoint without losing progress',async t=>{
 const f=context(t),base=f.deps(0);let raced=false;
 const store={...base.store,save:async(j,expected,current)=>{
  if(j.receipt&&!raced){raced=true;const latest=await base.store.get(j.owner,j.digest);
   assert(await base.store.save({...latest,revision:latest.revision+1,cursor:1,phase:'uploading'},latest.revision,current));
  }return base.store.save(j,expected,current);
 }};
 const sender=createAttachmentTransfer({...base,store});await sender.enqueue(f.descriptor,'outgoing');
 const receipt=a.signAttachmentReceipt(f.manifest,f.ids[1].signingSeed,f.ids[1].record,now);
 const peer={account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000};
 const reply=JSON.parse(await sender.receive(JSON.stringify({version:1,operation:'direct-receipt',digest:a.attachmentDigest(f.manifest),receipt}),peer));
 assert.equal(reply.status,'completed');assert.equal((await f.job(0)).cursor,1);assert.deepEqual((await f.job(0)).receipt,receipt);
 await sender.tick();assert.equal((await f.job(0)).phase,'complete');assert.deepEqual(f.complete,['outgoing']);
});

test('direct receipt race never overwrites concurrent cancellation',async t=>{
 const f=context(t),base=f.deps(0);let raced=false;
 const store={...base.store,save:async(j,expected,current)=>{
  if(j.receipt&&!raced){raced=true;const latest=await base.store.get(j.owner,j.digest);
   assert(await base.store.save({...latest,revision:latest.revision+1,phase:'cancelled'},latest.revision,current));
  }return base.store.save(j,expected,current);
 }};
 const sender=createAttachmentTransfer({...base,store});await sender.enqueue(f.descriptor,'outgoing');
 const receipt=a.signAttachmentReceipt(f.manifest,f.ids[1].signingSeed,f.ids[1].record,now);
 const reply=JSON.parse(await sender.receive(JSON.stringify({version:1,operation:'direct-receipt',digest:a.attachmentDigest(f.manifest),receipt}),{account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000}));
 assert.equal(reply.status,'unavailable');assert.equal((await f.job(0)).phase,'cancelled');assert.equal((await f.job(0)).receipt,null);
});

test('direct receipt retries are bounded and stop when the account locks',async t=>{
 for(const lock of [false,true]){
  const f=context(t),base=f.deps(0);let attempts=0;
  const store={...base.store,save:async(j,expected,current)=>{
   if(j.receipt){attempts++;if(lock)f.lock();return false;}return base.store.save(j,expected,current);
  }};
  const sender=createAttachmentTransfer({...base,store});await sender.enqueue(f.descriptor,'outgoing');
  const receipt=a.signAttachmentReceipt(f.manifest,f.ids[1].signingSeed,f.ids[1].record,now);
  const reply=JSON.parse(await sender.receive(JSON.stringify({version:1,operation:'direct-receipt',digest:a.attachmentDigest(f.manifest),receipt}),{account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000}));
  assert.equal(reply.status,'unavailable');assert.equal(attempts,lock?1:3);assert.equal((await f.job(0)).receipt,null);
 }
});

test('direct own-file endpoint rejects other accounts, wrong devices, counterfeit receipts and locked reads',async t=>{
 const f=context(t),worker=createAttachmentTransfer(f.deps(0));await worker.enqueue(f.descriptor,'outgoing');
 const peer={account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000};
 const raw=operation=>JSON.stringify({version:1,operation,digest:a.attachmentDigest(f.manifest),index:0,count:1,receipt:{signature:'00'.repeat(64)}});
 for(const invalid of [{...peer,account:f.ids[2].record.account},{...peer,device:f.ids[2].device.id},{...peer,expiresAt:now-1}])assert.notEqual(JSON.parse(await worker.receive(raw('direct-get-batch'),invalid)).status,'ok');
 assert.equal(JSON.parse(await worker.receive(raw('direct-receipt'),peer)).status,'rejected');assert.equal((await f.job(0)).receipt,null);
 assert.equal(JSON.parse(await worker.receive(raw('direct-get-batch'),peer)).status,'ok');f.lock();assert.equal(JSON.parse(await worker.receive(raw('direct-get-batch'),peer)).status,'rejected');
 assert.equal(await worker.receive(JSON.stringify({operation:'get'}),peer),null);
});

test('unavailable direct endpoint falls back to a custodian',async t=>{
 const f=context(t),base=f.deps(1),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');for(let n=0;n<5;n++)await sender.tick();
 const receiver=createAttachmentTransfer({...base,peers:()=>[f.ids[2].record.account,f.ids[0].record.account],request:async(peer,raw)=>peer===f.ids[0].record.account?JSON.stringify({status:'rejected'}):base.request(peer,raw)});
 await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();f.advance(2000);
 for(let n=0;n<10;n++)await receiver.tick();assert.equal((await f.job(1)).phase,'complete');assert.equal(f.chunks.size,0);
});

test('switching from a partial custody upload to direct download also clears the partial custodian',async t=>{
 const f=context(t),workers=[],base=f.deps(1);let connected=false;
 const sender=createAttachmentTransfer({...f.deps(0),peers:()=>connected?[f.ids[1].record.account,f.ids[2].record.account]:[f.ids[2].record.account],request:async(peer,raw)=>peer===f.ids[1].record.account?workers[1].receive(raw,{account:f.ids[0].record.account,device:f.ids[0].device.id,expiresAt:now+60000}):f.deps(0).request(peer,raw)});workers[0]=sender;
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();await sender.tick();assert.equal(f.chunks.size,1);
 const receiver=createAttachmentTransfer({...base,peers:()=>[f.ids[0].record.account,f.ids[2].record.account],request:async(peer,raw)=>peer===f.ids[0].record.account?sender.receive(raw,{account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000}):base.request(peer,raw)});workers[1]=receiver;connected=true;
 await receiver.enqueue(f.descriptor,'incoming');for(let n=0;n<12;n++){await sender.tick();await receiver.tick();f.advance(2100);}
 assert.equal((await f.job(1)).phase,'complete');assert.equal((await f.job(0)).phase,'complete');assert.equal(f.chunks.size,0);
 assert.deepEqual(new Set((await f.job(1)).acknowledged),new Set([f.ids[0].record.account,f.ids[2].record.account]));
});

test('paused download retains its checkpoint across worker recreation and resumes without duplicate writes',async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');for(let n=0;n<5;n++)await sender.tick();
 let receiver=createAttachmentTransfer(f.deps(1));await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();assert.equal((await f.job(1)).cursor,1);
 await receiver.cancel(a.attachmentDigest(f.manifest));receiver.stop();receiver=createAttachmentTransfer(f.deps(1));
 for(let n=0;n<3;n++)await receiver.tick();assert.equal((await f.job(1)).cursor,1);assert.equal(f.written.length,1);
 await receiver.retry(a.attachmentDigest(f.manifest));for(let n=0;n<8;n++)await receiver.tick();assert.equal((await f.job(1)).phase,'complete');assert.equal(f.written.length,3);
 await assert.rejects(receiver.retry(a.attachmentDigest(f.manifest)),/complete/);
});

test('retry rejects expired, locked or blocked transfers and pause cannot interrupt signed-receipt cleanup',async t=>{
 const f=context(t),deps=f.deps(0);let allowed=true;const worker=createAttachmentTransfer({...deps,allowed:()=>allowed});const j=await worker.enqueue(f.descriptor,'outgoing');
 await worker.cancel(j.digest);allowed=false;await assert.rejects(worker.retry(j.digest),/unblock/);allowed=true;f.lock();await assert.rejects(worker.retry(j.digest),/Unlock/);f.unlock();
 f.advance(a.ATTACHMENT_TTL+1);await assert.rejects(worker.retry(j.digest),/expired/);
 const g=context(t),w=createAttachmentTransfer(g.deps(0)),job=await w.enqueue(g.descriptor,'outgoing'),receipt=a.signAttachmentReceipt(g.manifest,g.ids[1].signingSeed,g.ids[1].record,now);
 await g.store.save({...job,receipt,revision:1},0,()=>true);await assert.rejects(w.cancel(job.digest),/received/);assert.equal((await g.job(0)).phase,'queued');
});

test('finished jobs leave the active queue but retain receipt lookups beyond 128 lifetime transfers',async t=>{
 const f=context(t),worker=createAttachmentTransfer(f.deps(0)),base=await worker.enqueue(f.descriptor,'outgoing');let archived;
 for(let i=0;i<130;i++){
  const manifest=a.signAttachmentManifest({...f.manifest,id:(i+1).toString(16).padStart(64,'0')},f.ids[0].signingSeed,f.ids[0].record,now),digest=a.attachmentDigest(manifest);
  archived={...base,descriptor:{...f.descriptor,manifest},digest,phase:'complete',receipt:a.signAttachmentReceipt(manifest,f.ids[1].signingSeed,f.ids[1].record,now)};
  assert(await f.store.save(archived,null,()=>true));
 }
 assert.equal((await f.store.list(base.owner)).length,1);assert.deepEqual(await f.store.get(base.owner,archived.digest),archived);
 assert.equal(await f.store.save({...archived,phase:'queued',revision:1},0,()=>true),false);assert.equal(await f.store.get(f.ids[1].record.account,archived.digest),null);
});

test('legacy completed-job retirement rolls back on lock and preserves active work and receipts',async t=>{
 const f=fixture(),capture={},store=jobs(t,capture);await store.list(f.manifest.sender);
 const manifest=f.manifest,job={version:1,owner:manifest.sender,digest:a.attachmentDigest(manifest),descriptor:{manifest,key:Buffer.from(f.key).toString('hex'),checksum:crypto.createHash('sha256').update(f.plain).digest('hex'),name:'fixture.bin',mime:'application/octet-stream'},direction:'outgoing',revision:7,phase:'complete',cursor:1,relay:null,next:0,failures:0,receipt:a.signAttachmentReceipt(manifest,f.ids[1].signingSeed,f.ids[1].record,now),custodians:[],acknowledged:[]};
 capture.database.prepare('INSERT INTO jobs VALUES(?,?,?,?)').run(job.owner,job.digest,job.revision,JSON.stringify(job));let active=true;capture.onWrite=sql=>{if(sql.startsWith('INSERT INTO finished_jobs'))active=false;};
 await assert.rejects(store.retire(job.owner,()=>active),/locked/);assert.equal((await store.list(job.owner)).length,1);
 capture.onWrite=undefined;await store.retire(job.owner,()=>true);assert.deepEqual(await store.list(job.owner),[]);assert.deepEqual(await store.get(job.owner,job.digest),job);
 assert.equal(await store.save({...job,revision:8},6,()=>true),false);
});

test('paused jobs retire after expiration so abandoned transfers cannot permanently fill the queue',async t=>{
 const f=context(t);let clock=now;const store=jobs(t,{now:()=>clock}),worker=createAttachmentTransfer({...f.deps(0),store});
 const job=await worker.enqueue(f.descriptor,'outgoing');await worker.cancel(job.digest);await store.retire(job.owner,()=>true);
 const paused=await store.get(job.owner,job.digest);assert.equal((await store.list(job.owner)).length,1);
 clock+=a.ATTACHMENT_TTL+1;await store.retire(job.owner,()=>true);assert.deepEqual(await store.list(job.owner),[]);assert.equal((await store.get(job.owner,job.digest)).phase,'expired');
 assert.equal(await store.save({...paused,phase:'queued',revision:paused.revision+1},paused.revision,()=>true),false);
});

test('maintenance scans follow durable queue changes and expiry instead of an idle polling interval',async t=>{
 const f=context(t);let clock=now;const capture={now:()=>clock},store=jobs(t,capture),other=capture.createStore(()=>clock);
 const owner=f.manifest.sender;
 await store.retire(owner,()=>true);const emptyScans=capture.scans;
 clock+=120000;await store.retire(owner,()=>true);assert.equal(capture.scans,emptyScans);
 const worker=createAttachmentTransfer({...f.deps(0),store:other}),job=await worker.enqueue(f.descriptor,'outgoing');
 await store.retire(owner,()=>true);assert.equal(capture.scans,emptyScans+1,'another journal instance invalidates an empty observation');
 const scanned=capture.scans;
 assert(await other.save({...job,revision:1,phase:'downloading'},0,()=>true));
 await store.retire(owner,()=>true);assert.equal(capture.scans,scanned,'progress does not rescan unchanged expiry');
 assert.equal(await other.save({...job,revision:2},0,()=>true),false);
 clock=job.descriptor.manifest.expires-1;await store.retire(owner,()=>true);assert.equal(capture.scans,scanned);
 clock++;await store.retire(owner,()=>true);assert.equal((await store.get(owner,job.digest)).phase,'expired');
 const expiredScans=capture.scans;clock+=120000;await store.retire(owner,()=>true);assert.equal(capture.scans,expiredScans);
 worker.stop();
});


test('network-stored callback waits for every encrypted chunk and never implies recipient delivery',async t=>{
 const f=context(t);let held=0;const worker=createAttachmentTransfer({...f.deps(0),stored:async(job,current)=>{assert(current());held++;assert.equal(f.chunks.size,Math.ceil(f.manifest.bytes/a.ATTACHMENT_STREAM_BLOCK_BYTES));}});
 await worker.enqueue(f.descriptor,'outgoing');await worker.tick();assert.equal(held,0);
 const count=Math.ceil(f.manifest.bytes/a.ATTACHMENT_STREAM_BLOCK_BYTES);
 for(let n=0;n<count;n++){await worker.tick();if(n<count-1)assert.equal(held,0);}
 assert.equal(held,1);assert.equal(f.complete.length,0);assert.equal((await f.job(0)).phase,'confirming');
});

test('download read-ahead overlaps requests but persists only an ordered verified prefix',async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');for(let n=0;n<4;n++)await sender.tick();
 const base=f.deps(1);let outstanding=0,maximum=0;const release=[];
 const receiver=createAttachmentTransfer({...base,downloadWindow:4,request:async(p,raw)=>{if(JSON.parse(raw).operation!=='get-batch'||JSON.parse(raw).index>=2)return base.request(p,raw);outstanding++;maximum=Math.max(maximum,outstanding);await new Promise(r=>release.push(r));try{return await base.request(p,raw);}finally{outstanding--;}}});
 await receiver.enqueue(f.descriptor,'incoming');const work=receiver.tick();while(release.length<2)await new Promise(setImmediate);
 release[1]();release[0]();await work;
 assert.equal(maximum,2);assert.equal(outstanding,0);assert.equal((await f.job(1)).cursor,2);assert.equal(f.written.length,2);
 await receiver.tick();await receiver.tick();assert.equal((await f.job(1)).phase,'complete');
});
test('failed prefetched chunk keeps durable prefix and retries without skipping or duplicating bytes',async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');for(let n=0;n<4;n++)await sender.tick();
 const base=f.deps(1);let corrupt=true;const indices=[];
 const receiver=createAttachmentTransfer({...base,downloadWindow:4,request:async(p,raw)=>{const request=JSON.parse(raw);if(request.operation==='get-batch'){indices.push(request.index);if(corrupt&&request.index===1)return JSON.stringify({status:'ok',chunk:{index:1,ciphertext:'00',proof:[]}});}return base.request(p,raw);}});
 const job=await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();assert.equal((await f.job(1)).cursor,1);assert.equal(f.written.length,1);assert.equal((await f.job(1)).receipt,null);
 corrupt=false;await receiver.retry(job.digest);await receiver.tick();assert.equal((await f.job(1)).cursor,3);assert.deepEqual(indices,[0,1,1,2]);
});
test('cancelling a prefetched window drains requests and never publishes their bytes',async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');for(let n=0;n<4;n++)await sender.tick();
 const base=f.deps(1);let release,requests=0;const gate=new Promise(r=>release=r);
 const receiver=createAttachmentTransfer({...base,downloadWindow:4,request:async(p,raw)=>{requests++;await gate;return base.request(p,raw);}});
 const job=await receiver.enqueue(f.descriptor,'incoming'),work=receiver.tick();while(requests<2)await new Promise(setImmediate);await receiver.cancel(job.digest);release();await work;
 assert.equal(f.written.length,0);assert.equal((await f.job(1)).phase,'cancelled');assert.equal((await f.job(1)).receipt,null);
 for(const downloadWindow of [0,5,NaN])assert.throws(()=>createAttachmentTransfer({...base,downloadWindow}),/window/);
});

test('verified download window uses one checkpoint and replays safely after checkpoint failure',async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');for(let n=0;n<4;n++)await sender.tick();
 const base=f.deps(1);let fail=true;const checkpoints=[];
 const store={...base.store,save:async(j,expected,current)=>{if(j.cursor>0&&j.direction==='incoming'&&!j.receipt){checkpoints.push(j.cursor);if(fail)throw Error('disk unavailable');}return base.store.save(j,expected,current);}};
 const receiver=createAttachmentTransfer({...base,store,downloadWindow:4});const job=await receiver.enqueue(f.descriptor,'incoming');
 await receiver.tick();assert.equal((await f.job(1)).cursor,0);assert.equal(f.written.length,2);assert.deepEqual(checkpoints,[2]);
 receiver.stop();fail=false;const resumed=createAttachmentTransfer({...base,store,downloadWindow:4});await resumed.retry(job.digest);await resumed.tick();
 assert.equal((await f.job(1)).cursor,2);assert.deepEqual(checkpoints,[2,2]);
 await resumed.tick();await resumed.tick();assert.equal((await f.job(1)).phase,'complete');
 assert.equal(crypto.createHash('sha256').update(Buffer.concat(f.written)).digest('hex'),f.descriptor.checksum);
});

test('cancelling during a window write cannot checkpoint or publish the partial file',async t=>{
 const f=context(t),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');for(let n=0;n<4;n++)await sender.tick();
 const base=f.deps(1);let receiver;
 receiver=createAttachmentTransfer({...base,downloadWindow:4,writeChunk:async(...args)=>{await base.writeChunk(...args);if(args[1]===1)await receiver.cancel(args[0].digest);}});
 await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();const job=await f.job(1);
 assert.equal(job.phase,'cancelled');assert.equal(job.cursor,0);assert.equal(job.receipt,null);
});

test('attachment timings aggregate fixed stages and preserve failures without retaining content',async()=>{
 const {createAttachmentTiming}=load('attachmentTiming');let clock=0;const timing=createAttachmentTiming(true,()=>clock);
 assert.equal(await timing.measure('network',async()=>{clock+=20;return 'private payload';}),'private payload');
 await assert.rejects(timing.measure('network',async()=>{clock+=5;throw Error('private failure');}));
 assert.deepEqual(timing.snapshot(),{network:{calls:2,milliseconds:25,maximum:20,errors:1}});
 const snapshot=timing.snapshot();snapshot.network.calls=100;assert.equal(timing.snapshot().network.calls,2);
 const disabled=createAttachmentTiming(false,()=>{throw Error('clock should not run');});await disabled.measure('chat',async()=>{});assert.deepEqual(disabled.snapshot(),{});
});

test('offline custody cleanup does not republish a delivered attachment every tick',async t=>{
 const f=context(t,12_000_001),sender=createAttachmentTransfer(f.deps(0));await sender.enqueue(f.descriptor,'outgoing');for(let n=0;n<4;n++)await sender.tick();
 const base=f.deps(1);let online=true,publications=0;
 const receiver=createAttachmentTransfer({...base,downloadWindow:4,peers:()=>online?base.peers():[],completed:async(...args)=>{await base.completed(...args);if(++publications===1)online=false;}});
 await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();
 for(let n=0;n<20;n++)await receiver.tick();
 assert.equal((await f.job(1)).phase,'confirming');assert.equal(publications,1);
 receiver.invalidate();await receiver.tick();assert.equal(publications,2,'new account generation rechecks durable chat publication');
 online=true;await receiver.tick();assert.equal((await f.job(1)).phase,'complete');assert.equal(publications,2);
});

test('indexed attachment policy matches first-reference group rules and is isolated to its snapshot owner',t=>{
 const {indexAttachmentPolicy}=load('attachmentPolicy'),f=context(t),owner=f.manifest.recipient,peer=f.manifest.sender,digest=a.attachmentDigest(f.manifest);
 const message={id:f.manifest.id,peer,direction:'incoming',status:'pending',attachment:f.descriptor};
 const state={version:1,contacts:[],messages:[message],groups:[]};
 let allows=indexAttachmentPolicy(state,owner);assert.equal(allows({owner,digest}),true);assert.equal(allows({owner:peer,digest}),false);
 const groupContext={id:'a'.repeat(64),revision:0,messageId:'b'.repeat(64)};
 const denied={...message,group:groupContext};state.messages=[denied,message];
 allows=indexAttachmentPolicy(state,owner);assert.equal(allows({owner,digest}),false,'first reference controls admission');
 state.groups=[{id:groupContext.id,revision:0,members:[owner,peer],accepted:true,blocked:false}];
 assert.equal(indexAttachmentPolicy(state,owner)({owner,digest}),true);
 state.groups[0].accepted=false;assert.equal(indexAttachmentPolicy(state,owner)({owner,digest}),false);
 state.groups[0].accepted=true;state.contacts=[{account:peer,blocked:true}];assert.equal(indexAttachmentPolicy(state,owner)({owner,digest}),false);
 assert.equal(allows({owner,digest}),false,'an existing index retains its captured policy');
});

test('upload window drains all replies, preserves exact encrypted chunks and batches its checkpoint',async t=>{
 const f=context(t),deps=f.deps(0);let tail=Promise.resolve(),active=0,peak=0,saves=0;
 const sender=createAttachmentTransfer({...deps,uploadWindow:4,store:{...deps.store,save:async(...args)=>{saves++;return deps.store.save(...args);}},request:async(peer,raw)=>{
  if(JSON.parse(raw).operation!=='put-batch')return deps.request(peer,raw);
  active++;peak=Math.max(peak,active);const result=tail.then(()=>deps.request(peer,raw));tail=result.catch(()=>{});
  try{const reply=await result;await new Promise(r=>setTimeout(r,5));return reply;}finally{active--;}
 }});
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();const before=saves;await sender.tick();
 assert.equal(peak,1);assert.equal(active,0);assert.equal(saves-before,1);assert.equal((await f.job(0)).cursor,1);assert.equal(f.rows[0].received,1);await sender.tick();await sender.tick();
 const receiver=createAttachmentTransfer({...f.deps(1),downloadWindow:1});await receiver.enqueue(f.descriptor,'incoming');for(let i=0;i<8;i++)await receiver.tick();
 assert.equal((await f.job(1)).phase,'complete');assert.equal(f.chunks.size,0);
});
test('upload window failure waits for all work and resumes without inventing a received prefix',async t=>{
 const f=context(t),deps=f.deps(0);let active=0,fail=true,tail=Promise.resolve();
 const sender=createAttachmentTransfer({...deps,uploadWindow:4,request:async(peer,raw)=>{
  const request=JSON.parse(raw);if(request.operation!=='put-batch')return deps.request(peer,raw);
  active++;try{if(request.index===0&&fail){await new Promise(r=>setTimeout(r,5));return null;}
   const result=tail.then(()=>deps.request(peer,raw));tail=result.catch(()=>{});return await result;
  }finally{active--;}
 }});
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();await sender.tick();assert.equal(active,0);assert.equal((await f.job(0)).cursor,0);
 fail=false;f.advance(11000);for(let i=0;i<4;i++)await sender.tick();assert.equal(f.rows[0].received,3);assert.equal((await f.job(0)).cursor,3);
});

test('negotiated block sessions resume after a 12 MB checkpoint and verify the final receipt',async t=>{
 const f=context(t,12_000_001),{createPersistentAxon}=load('persistentAxon');let sessions=[],workers=[],dead=false;const epoch=Date.now();
 const records=new Map(f.ids.map(v=>[v.record.account,v.record])),recordStore={read:async id=>records.get(id)??null,compareAndSet:async(id,_expected,next)=>{records.set(id,next);return true;}};
 const deps=i=>({...f.deps(i),peers:()=>[f.ids[1-i].record.account],bulkPeers:()=>sessions[i]?.supportsAttachmentBulk()?[f.ids[1-i].record.account]:[],
  request:(_,raw)=>sessions[i].attachmentRequest(raw),bulkRequest:(_,raw)=>sessions[i].attachmentBulkRequest(raw)});
 workers=[createAttachmentTransfer(deps(0)),createAttachmentTransfer(deps(1))];t.after(()=>{workers.forEach(w=>w.stop());sessions.forEach(s=>s.stop());});
 async function connect(){dead=false;const listeners=[],ends=[];sessions=f.ids.slice(0,2).map((id,i)=>createPersistentAxon({...id,instance:new Uint8Array(crypto.randomBytes(32)),store:recordStore,now:()=>now+Date.now()-epoch,current:()=>true,random:async n=>new Uint8Array(crypto.randomBytes(n)),onClosed(){},
  onAttachment:async(raw,peer)=>(await workers[i].receive(raw,peer))??'{"status":"rejected"}',wire:{mediaLane:true,bulkAttachments:true,blockStreams:true,listen(fn,end){listeners[i]=fn;ends[i]=end;return()=>{listeners[i]=null;};},send(raw){setTimeout(()=>{if(!dead)listeners[1-i]?.(raw);},2);},close(){if(dead)return;dead=true;ends.forEach(end=>end?.());}}}));await Promise.all(sessions.map(s=>s.ready));}
 await workers[0].enqueue(f.descriptor,'outgoing');await workers[1].enqueue(f.descriptor,'incoming');await connect();await workers[1].tick();
 assert.equal((await f.job(1)).cursor,1);sessions.forEach(s=>s.stop());workers[1].stop();workers[1]=createAttachmentTransfer(deps(1));await connect();
 for(let i=0;i<8&&(await f.job(1)).phase!=='complete';i++)await workers[1].tick();
 assert.equal((await f.job(1)).phase,'complete');assert((await f.job(0)).receipt);assert.deepEqual(Buffer.concat(f.written.map(Buffer.from)),Buffer.from(f.plain));
 assert(sessions.every(s=>s.snapshot().state==='connected'&&s.snapshot().bulkAttachments));
});

for(const mode of ['lock','cancel'])test('async platform decrypt rechecks liveness and erases plaintext after '+mode,async t=>{
 const f=context(t,19);let plain,called=0,receiver;
 const sender=createAttachmentTransfer(f.deps(0));
 receiver=createAttachmentTransfer({...f.deps(1),decryptBlock:async(cipher,key,aad)=>{
  called++;plain=f.plain.slice();
  await Promise.resolve();if(mode==='lock')f.lock();else await receiver.cancel(a.attachmentDigest(f.manifest));return plain;
 }});
 await sender.enqueue(f.descriptor,'outgoing');for(let i=0;i<3;i++)await sender.tick();
 await receiver.enqueue(f.descriptor,'incoming');for(let i=0;i<3;i++)await receiver.tick();
 assert.equal(called,1);assert.equal(f.written.length,0);assert.equal((await f.job(1)).receipt,null);assert(plain.every(n=>n===0));
});

test('empty retirement avoids opening a writer or entering a transaction',async t=>{
 const capture={},store=jobs(t,capture),owner=fixture(1).manifest.sender;
 await store.retire(owner,()=>true);assert.equal(capture.opens,1);assert.equal(capture.transactions??0,0);
 await store.retire(owner,()=>true);assert.equal(capture.opens,1);assert.deepEqual(await store.list(owner),[]);
});

test('successful custody publication is not repeated by receipt polling; invalidate rechecks durable history',async t=>{
 const f=context(t);let held=0;const worker=createAttachmentTransfer({...f.deps(0),stored:async()=>{held++;}});
 await worker.enqueue(f.descriptor,'outgoing');for(let i=0;i<5;i++)await worker.tick();
 assert.equal((await f.job(0)).phase,'confirming');assert.equal(held,1);
 for(let i=0;i<3;i++){f.advance(3000);await worker.tick();}assert.equal(held,1);assert.equal(f.complete.length,0);
 worker.invalidate();f.advance(30000);await worker.tick();assert.equal(held,2);
});
test('failed custody publication retries instead of suppressing the durable mark',async t=>{
 const f=context(t);let held=0;const worker=createAttachmentTransfer({...f.deps(0),stored:async()=>{if(++held===1)throw Error('storage unavailable');}});
 await worker.enqueue(f.descriptor,'outgoing');for(let i=0;i<5;i++)await worker.tick();
 assert.equal(held,1);f.advance(120001);for(let i=0;i<8;i++)await worker.tick();
 assert.equal(held,2);assert.equal((await f.job(0)).phase,'confirming');assert.equal(f.complete.length,0);
});
test('ready receiver gets a bounded head start; stalled pull cannot starve custody',async t=>{
 const f=context(t),base=f.deps(0);let probes=0;
 const worker=createAttachmentTransfer({...base,peers:()=>[f.manifest.recipient,...base.peers()],request:async(peer,raw)=>{
  if(JSON.parse(raw).operation==='direct-status'){probes++;return JSON.stringify({status:'ready'});}
  return base.request(peer,raw);
 }});
 await worker.enqueue(f.descriptor,'outgoing');await worker.tick();assert.equal((await f.job(0)).phase,'queued');
 f.advance(2000);await worker.tick();assert.equal((await f.job(0)).phase,'queued');
 f.advance(1000);await worker.tick();assert.equal((await f.job(0)).phase,'uploading');
 for(let n=0;n<4;n++)await worker.tick();assert.equal((await f.job(0)).phase,'confirming');assert.equal((await f.job(0)).receipt,null);
 assert(probes>=1);
});

test('sender recovers a verified recipient receipt when the custodian is disconnected',async t=>{
 const f=context(t,1000),charges=[],receiver=createAttachmentTransfer(f.deps(1)),custodian=f.ids[2].record.account;
 const manifest=a.signAttachmentManifest({...f.manifest,bytes:25_000_000},f.ids[0].signingSeed,f.ids[0].record,now);
 const descriptor={...f.descriptor,manifest};
 const incoming=await receiver.enqueue(descriptor,'incoming');
 const receipt=a.signAttachmentReceipt(manifest,f.ids[1].signingSeed,f.ids[1].record,now,{sources:[custodian],partial:false});
 assert(await f.store.save({...incoming,revision:1,phase:'complete',receipt},0,()=>true));
 const sender=createAttachmentTransfer({...f.deps(0),trial:(_owner,event)=>charges.push(event),peers:()=>[manifest.recipient],request:(_peer,raw)=>receiver.receive(raw,{account:manifest.sender,device:manifest.senderDevice,expiresAt:now+60000})});
 const outgoing=await sender.enqueue(descriptor,'outgoing');
 assert(await f.store.save({...outgoing,revision:1,phase:'confirming',cursor:3,relay:custodian,custodians:[custodian]},0,()=>true));
 await sender.tick();
 const finished=await f.store.get(manifest.sender,outgoing.digest);
 assert.equal(finished.phase,'complete');assert.deepEqual(finished.receipt,receipt);assert.equal(f.chunks.size,0);assert.deepEqual(f.complete,['outgoing']);
 await sender.tick();assert.deepEqual(charges.map(event=>event.blocks),[3]);
});
test('recipient status cannot complete sender without a valid signed receipt',async t=>{
 const f=context(t,1000),sender=createAttachmentTransfer({...f.deps(0),peers:()=>[f.manifest.recipient],request:async()=>JSON.stringify({status:'completed',receipt:{signature:'invalid'}})});
 const job=await sender.enqueue(f.descriptor,'outgoing');await f.store.save({...job,revision:1,phase:'confirming'},0,()=>true);
 await sender.tick();assert.equal((await f.job(0)).receipt,null);assert.notEqual((await f.job(0)).phase,'complete');assert.deepEqual(f.complete,[]);
});

test('a verified direct receipt updates sender chat while the transfer worker is waiting',async t=>{
 const f=context(t,1000),base=f.deps(0);
 let enter,release;
 const entered=new Promise(resolve=>{enter=resolve;});
 const pending=new Promise(resolve=>{release=resolve;});
 const sender=createAttachmentTransfer({...base,request:async(...args)=>{enter();await pending;return base.request(...args);}});
 const job=await sender.enqueue(f.descriptor,'outgoing');
 const tick=sender.tick();
 try{
  await entered;
  const receipt=await f.deps(1).signReceipt(f.manifest);
  const peer={account:f.manifest.recipient,device:f.manifest.recipientDevice,expiresAt:now+60000};
  const request=JSON.stringify({version:1,operation:'direct-receipt',digest:job.digest,receipt});
  assert.equal(JSON.parse(await sender.receive(request,peer)).status,'completed');
  assert.equal(JSON.parse(await sender.receive(request,peer)).status,'completed');
  assert.deepEqual((await f.job(0)).receipt,receipt);
  assert.deepEqual(f.complete,['outgoing']);
 }finally{release();await tick;}
 await sender.tick();
 assert.equal((await f.job(0)).phase,'complete');
 assert.deepEqual(f.complete,['outgoing']);
});

test('held custody sleeps between recovery polls but a signed direct receipt bypasses that wait',async t=>{
 const f=context(t),base=f.deps(0);let statusCalls=0;
 const sender=createAttachmentTransfer({...base,request:async(peer,raw)=>{if(JSON.parse(raw).operation==='status')statusCalls++;return base.request(peer,raw);}});
 await sender.enqueue(f.descriptor,'outgoing');for(let i=0;i<8;i++)await sender.tick();
 const held=await f.job(0);assert.equal(held.phase,'confirming');f.advance(2000);await sender.tick();const before=statusCalls;
 f.advance(2000);await sender.tick();assert.equal(statusCalls,before);
 const receipt=await f.deps(1).signReceipt(f.manifest);
 const response=JSON.parse(await sender.receive(JSON.stringify({version:1,operation:'direct-receipt',digest:held.digest,receipt}),{account:f.manifest.recipient,device:f.manifest.recipientDevice,expiresAt:now+60000}));
 assert.equal(response.status,'completed');assert.equal((await f.job(0)).next,0);
 await sender.tick();assert.equal((await f.job(0)).phase,'complete');
});

test('an admitted local stream defers redundant custody without checkpointing or blocking fallback',async t=>{const f=context(t,300001),base=f.deps(0);let streaming=true,requests=0;const worker=createAttachmentTransfer({...base,sendingStream:()=>streaming,request:async(...args)=>{requests++;return base.request(...args);}});await worker.enqueue(f.descriptor,'outgoing');const before=await f.job(0);await worker.tick();assert.equal(requests,0);assert.deepEqual(await f.job(0),before);streaming=false;await worker.tick();assert(requests>0);assert.equal((await f.job(0)).phase,'uploading');});
test('a stream admitted during block preparation prevents the redundant bulk send',async t=>{const f=context(t,300001),base=f.deps(0);let streaming=false,bulk=0;const worker=createAttachmentTransfer({...base,sendingStream:()=>streaming,readChunks:undefined,readChunk:async(...args)=>{const chunk=await base.readChunk(...args);streaming=true;return chunk;},bulkRequest:async(...args)=>{bulk++;return base.request(...args);}});await worker.enqueue(f.descriptor,'outgoing');await worker.tick();assert.equal((await f.job(0)).phase,'uploading');await worker.tick();assert.equal(streaming,true);assert.equal(bulk,0);assert.equal((await f.job(0)).cursor,0);assert.equal((await f.job(0)).receipt,null);});
test('direct receipt tells receiver about partial custodians and cleanup survives restart',async t=>{
 const f=context(t,12_000_001),sender=createAttachmentTransfer(f.deps(0)),base=f.deps(1);
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();
 // Deposit one block through the real relay, then a direct stream wins.
 const out=await f.job(0);await base.request(f.ids[2].record.account,JSON.stringify({version:1,operation:'status',digest:out.digest}));
 const upload=f.deps(0);const batch=load('attachmentBatch');
 await upload.request(f.ids[2].record.account,JSON.stringify({version:1,operation:'put-batch',digest:out.digest,index:0,count:1,data:batch.packAttachmentBatch(f.manifest,0,[await upload.readChunk(out,0)])}));
 assert.equal(f.chunks.size,1);
 const peer={account:f.ids[1].record.account,device:f.ids[1].device.id,expiresAt:now+60000};
 const deps={...base,peers:()=>[f.manifest.sender,f.ids[2].record.account],request:(p,raw)=>p===f.manifest.sender?sender.receive(raw,peer):base.request(p,raw),directStream:async()=>{f.written.push(f.plain.slice());return true;}};
 let receiver=createAttachmentTransfer(deps);await receiver.enqueue(f.descriptor,'incoming');await receiver.tick();
 assert.equal((await f.job(1)).phase,'confirming');assert.equal(f.chunks.size,1);assert((await f.job(1)).custodians.includes(f.ids[2].record.account));
 receiver.stop();receiver=createAttachmentTransfer(deps);await receiver.tick();
 assert.equal((await f.job(1)).phase,'complete');assert.equal(f.chunks.size,0);assert(f.rows[0].receipt);
});


test('relay accepts and serves one encrypted preview before block zero; its receipt still waits for the file',async t=>{
 const f=context(t,1000),data=Buffer.from('small preview'),wire=a.sealAttachmentPreview(f.manifest,f.key,data);
 const manifest=a.signAttachmentManifest({...f.manifest,preview:{width:7,height:3,ciphertextHash:a.attachmentPreviewHash(wire)}},f.ids[0].signingSeed,f.ids[0].record,now);
 const descriptor={...f.descriptor,manifest},digest=a.attachmentDigest(manifest);
 const base=f.deps(1),events=[];
 const sender=createAttachmentTransfer({...f.deps(0),readPreview:async()=>Buffer.from(wire).toString('base64')});
 await sender.enqueue(descriptor,'outgoing');await sender.tick();
 assert.equal(f.rows[0].preview,Buffer.from(wire).toString('base64'));assert.equal(f.chunks.size,0);
 const reader=createAttachmentTransfer({...base,
  hasPreview:()=>events.includes('preview'),
  savePreview:async(_job,b64)=>{assert.deepEqual(Buffer.from(a.openAttachmentPreview(manifest,f.key,Buffer.from(b64,'base64'))),data);events.push('preview');},
  bulkRequest:async(peer,request)=>{events.push('block');return base.request(peer,request);}});
 await reader.enqueue(descriptor,'incoming');await reader.tick();
 assert.deepEqual(events,['preview','block']);assert.equal((await f.store.get(manifest.recipient,digest)).receipt,null);
 await sender.tick();f.advance(5000);await reader.tick();
 assert((await f.store.get(manifest.recipient,digest)).receipt);
 assert.equal(events.filter(x=>x==='preview').length,1);
});

test('a rejected preview leaves the original relay upload and checksum verification usable',async t=>{
 const f=context(t,1000),wire=a.sealAttachmentPreview(f.manifest,f.key,new Uint8Array([1,2,3]));
 const manifest=a.signAttachmentManifest({...f.manifest,preview:{width:7,height:3,ciphertextHash:a.attachmentPreviewHash(wire)}},f.ids[0].signingSeed,f.ids[0].record,now);
 const descriptor={...f.descriptor,manifest},digest=a.attachmentDigest(manifest);
 const sender=createAttachmentTransfer({...f.deps(0),readPreview:async()=>Buffer.alloc(wire.length,11).toString('base64')});
 await sender.enqueue(descriptor,'outgoing');await sender.tick();await sender.tick();
 assert.equal(f.rows[0].preview,undefined);assert.equal(f.chunks.size,1);
 const reader=createAttachmentTransfer({...f.deps(1),hasPreview:()=>false,savePreview:async()=>assert.fail('unverified preview')});
 await reader.enqueue(descriptor,'incoming');await reader.tick();
 assert((await f.store.get(manifest.recipient,digest)).receipt);
});

test('an open RTC route gets its bounded head start when the status probe is unavailable',async t=>{
 const f=context(t,1000),base=f.deps(0);let offers=0;
 const sender=createAttachmentTransfer({...base,canSendDirectStream:()=>true,peers:()=>[f.manifest.recipient,...base.peers()],
  request:async(peer,raw)=>{const op=JSON.parse(raw).operation;if(op==='direct-status')return null;if(op==='offer')offers++;return base.request(peer,raw);}});
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();
 assert.equal(offers,0);assert.equal((await f.job(0)).phase,'queued');
 f.advance(3100);await sender.tick();
 assert.equal(offers,1);
});
test('custody preparation stopped by an admitted direct stream keeps its checkpoint retryable',async t=>{
 const f=context(t,300001),base=f.deps(0);let active=false;
 const sender=createAttachmentTransfer({...base,sendingStream:()=>active,
  readChunks:async(_job,_index,_count,_purpose,continueRead)=>{active=true;assert.equal(continueRead(),false);throw Error('stream took over');}});
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();
 const before=await f.job(0);
 assert.equal(before.phase,'uploading');
 await sender.tick();assert.deepEqual(await f.job(0),before);
});

test('verified stream waits for the signed receipt and resumes custody if it never arrives',async t=>{
 const f=context(t,1000),base=f.deps(0);let offers=0;
 const sender=createAttachmentTransfer({...base,streamReceiptDeadline:()=>now+2000,request:async(peer,raw)=>{
  if(JSON.parse(raw).operation==='offer')offers++;return base.request(peer,raw);
 }});
 await sender.enqueue(f.descriptor,'outgoing');await sender.tick();
 assert.equal(offers,0);assert.equal((await f.job(0)).receipt,null);
 f.advance(2001);await sender.tick();
 assert.equal(offers,1);
});
test('signed receipt bypasses the stream receipt deadline',async t=>{
 const f=context(t,1000),sender=createAttachmentTransfer({...f.deps(0),streamReceiptDeadline:()=>now+2000});
 const job=await sender.enqueue(f.descriptor,'outgoing');
 const receipt=await f.deps(1).signReceipt(f.manifest);
 const peer={account:f.manifest.recipient,device:f.manifest.recipientDevice,expiresAt:now+60000};
 const result=await sender.receive(JSON.stringify({version:1,operation:'direct-receipt',digest:job.digest,receipt}),peer);
 assert.equal(JSON.parse(result).status,'completed');await sender.tick();
 assert.equal((await f.job(0)).phase,'complete');assert.deepEqual(f.complete,['outgoing']);
});

test('wide RTC requests cannot smuggle WSS fields or an unrecognized transport',async t=>{
 const f=context(t,1000),frames=[];
 const sender=createAttachmentTransfer({...f.deps(0),serveStream:async(_job,_live,id,wideRtc)=>{frames.push([id,wideRtc]);return true;}});
 const job=await sender.enqueue(f.descriptor,'outgoing');
 const peer={account:f.manifest.recipient,device:f.manifest.recipientDevice,expiresAt:now+60000};
 const request=extra=>sender.receive(JSON.stringify({version:1,operation:'direct-stream',digest:job.digest,...extra}),peer).then(JSON.parse);
 assert.equal((await request({transport:'bogus'})).status,'unavailable');
 assert.equal((await request({transport:'rtc-v2',id:'d'.repeat(64)})).status,'unavailable');
 assert.equal((await request({transport:'rtc-v2'})).status,'streaming');
 assert.equal((await request({})).status,'streaming');
 assert.deepEqual(frames,[[undefined,true],[undefined,false]]);
});
