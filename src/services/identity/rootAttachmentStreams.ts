import Native from '../../../modules/axonic-nearby';
import {localAccount} from './localAccount';
import {rootAttachmentFile,createRootStreamTemporary,sweepRootStreamTemporaries,hashRootAttachmentFile} from './rootAttachmentFiles';
import {createStreamWake} from './streamWake';
import {createDirectAttachmentStream} from './directAttachmentStream';
import type {createAttachmentTiming} from './attachmentTiming';
import type {AttachmentJob} from './attachmentTransfer';
import type {AttachmentLane as RtcAttachmentLane,AttachmentStreams} from './attachmentConnections';
export type {AttachmentStreams} from './attachmentConnections';
/** One incoming and one outgoing transfer at most. Runtime owns cancellation;
 * the worker remains the only publisher and signer of attachment receipts. */
export function createRootAttachmentStreams(network:AttachmentStreams,request:(peer:string,raw:string)=>Promise<string|null>,changed:()=>void=()=>{},receiveProgress?:(job:AttachmentJob)=>(bytes:number)=>void,timing?:ReturnType<typeof createAttachmentTiming>){
 type Attempt={job:AttachmentJob;temporary:string;wideRtc:boolean;live():Promise<boolean>;lane?:RtcAttachmentLane;run?:ReturnType<typeof createDirectAttachmentStream>;task?:Promise<void>;finish?:(result:boolean)=>void;cancel():void};
 let stopped=false,incoming:Attempt|undefined,outgoing:Attempt|undefined;
 const sentUntil=new Map<string,number>();
 const key=(job:AttachmentJob)=>job.owner+':'+job.digest;
 let sweptAt=0;
 const active=(a:Attempt)=>!stopped&&localAccount.status().state==='unlocked'&&localAccount.status().account===a.job.owner;
 async function run(a:Attempt,lane:RtcAttachmentLane,role:'send'|'receive'){
  a.lane=lane;let valid=true,created=false;let temporary:ReturnType<typeof createRootStreamTemporary>|undefined;const started=Date.now();
  let stage='channel';
  const report=role==='receive'?receiveProgress?.(a.job):undefined;
  const live=()=>valid&&active(a)&&lane.live()&&a.job.descriptor.manifest.expires>Date.now();
  const validate=async()=>{const allowed=await a.live();valid=valid&&active(a)&&allowed;if(!valid)throw Error('Attachment stream revoked');};
  const wake=createStreamWake(undefined,250);
  const signal=()=>wake.signal();
  const frameBytes=lane.frameBytes??16384;
  const stream=a.run=createDirectAttachmentStream({role,...(frameBytes===32768?{frameBytes}:{}),
   expected:{digest:a.job.digest,bytes:a.job.descriptor.manifest.bytes,checksum:a.job.descriptor.checksum},
   live,now:Date.now,wait:async idle=>{
    if(timing)await timing.measure(idle?'streamIdleWait':'streamBurstYield',()=>wake.wait(idle));
    else await wake.wait(idle);
    await validate();
   },
   send:data=>{stage='send';if(timing)timing.measureSync('streamSend',()=>lane.send(data));else lane.send(data);},close:()=>lane.close(),
   authorize:async()=>{await validate();await lane.credit(a.job.descriptor.manifest.bytes,true);await validate();},
   consumed:async offset=>{await validate();report?.(offset);if(timing)await timing.measure('streamCredit',()=>lane.credit(offset,false));else await lane.credit(offset,false);},
   reader:()=>{
    stage='source-open';if(!live())throw Error('Stream closed');
    // Gallery export can adopt the source while channel admission is awaiting.
    // Resolve at open, not before that wait. Retry only a changed canonical URI
    // if export raced this open too; never recreate a removed source.
    const file=rootAttachmentFile(a.job.owner,a.job.digest);
    let handle:ReturnType<typeof file.open>;
    try{handle=file.open();}catch(error){
     const adopted=rootAttachmentFile(a.job.owner,a.job.digest);
     if(adopted.uri===file.uri)throw error;
     handle=adopted.open();
    }
    return {read:(n:number)=>{stage='source-read';return timing?timing.measureSync('streamRead',()=>handle.readBytes(n)):handle.readBytes(n);},close:()=>handle.close()};
   },
   writer:()=>{if(!live())throw Error('Stream closed');temporary=createRootStreamTemporary(a.job.owner,a.temporary);created=true;
    const handle=temporary.open();return {write:(bytes:Uint8Array)=>timing?timing.measureSync('streamWrite',()=>handle.writeBytes(bytes)):handle.writeBytes(bytes),close:()=>handle.close()};},
   hash:async()=>{await validate();const hash=await hashRootAttachmentFile(a.job.owner,role==='send'?a.job.digest:a.temporary,a.job.descriptor.manifest.bytes);await validate();return hash;},
   discard:()=>{if(created&&temporary?.parentDirectory.exists)temporary.parentDirectory.delete();created=false;},
  });
  // Control records wake the sender immediately. Data frames already validate
  // before replenishing native credit and at final verification; waking the idle
  // pump per frame duplicates journal reads and competes with file processing.
  let initialized=false,earlyControl:string|undefined;
  const receive=(data:unknown)=>{void stream.receive(data).catch(()=>{}).finally(()=>{if(typeof data==='string')signal();});};
  lane.listen(data=>{
   // Native channel-open and first-message events can share one bridge batch.
   // Admit only one bounded control until start() establishes the protocol state;
   // binary data still requires the normal native and protocol authorization.
   if(!initialized){
    if(typeof data!=='string'||data.length>1024||earlyControl!==undefined){stream.abort('Unexpected early stream frame');return;}
    earlyControl=data;return;
   }
   receive(data);
  },()=>{stream.abort('RTC stream closed');signal();});
  try{await lane.ready();if(role==='send')await validate();const done=stream.start();initialized=true;
   if(earlyControl!==undefined){receive(earlyControl);earlyControl=undefined;}
   await done;await validate();
   if(role==='receive'){
    // A failed rename leaves the durable chunk prefix intact. Older clients
    // without this primitive continue with chunks instead of unsafe replacement.
    if(!Native!.attachmentStageStream!(a.job.owner,a.temporary,a.job.digest,a.job.descriptor.manifest.bytes))throw Error('Stream staging unavailable');
   }
   console.info('[Axonic direct attachment]',JSON.stringify({direction:role,bytes:a.job.descriptor.manifest.bytes,result:'verified',frameBytes,elapsedMs:Date.now()-started,...(role==='receive'?{previousVerifiedChunks:a.job.cursor}:{})}));
  }catch(error){stream.abort(error);
   const reason=error instanceof Error?error.message.toLowerCase():'';
   console.info('[Axonic direct attachment]',JSON.stringify({direction:role,bytes:a.job.descriptor.manifest.bytes,result:'fallback',
    reason:['revoked','timeout','admission','closed','checksum','unavailable','collision'].find(value=>reason.includes(value))??'transfer-error',stage,elapsedMs:Date.now()-started,...stream.progress()}));throw error;}
  finally{signal();if(created&&temporary?.parentDirectory.exists)temporary.parentDirectory.delete();lane.close();}
 }
 const unlisten=network.listen((account,device,lane)=>{
  const a=incoming,m=a?.job.descriptor.manifest;
  if(!a||a.lane||!active(a)||m?.sender!==account||m.senderDevice!==device||(lane.frameBytes??16384)!==(a.wideRtc?32768:16384))return false;
  // Receiver's pending promise is wired before requesting this lane.
  a.task=run(a,lane,'receive');void a.task.then(()=>a.finish?.(true),()=>a.finish?.(false));return true;
 });
 async function attempt(job:AttachmentJob,live:()=>Promise<boolean>,wideRtc=false):Promise<Attempt>{
  if(Date.now()-sweptAt>=15*60*1000){sweepRootStreamTemporaries(job.owner);sweptAt=Date.now();}
  const temporary=await Native!.identityRandomBytes!(32);
  const a:Attempt={job,temporary,live,wideRtc,cancel(){a.run?.abort('Attachment runtime stopped');a.lane?.close();}};return a;
 }
 return {
  receiptDeadline(job:AttachmentJob){return sentUntil.get(key(job));},
  // The admitted lane has its own open timeout. Hold fallback during the
  // handshake as well, so it cannot start encrypting a redundant relay block.
  sending(job:AttachmentJob){return !!outgoing&&outgoing.job.owner===job.owner&&outgoing.job.digest===job.digest&&active(outgoing);},
  async pull(job:AttachmentJob,live:()=>Promise<boolean>){
   const m=job.descriptor.manifest;
   if(stopped||incoming||!Native?.attachmentFileSha256||!Native?.attachmentStageStream||!await live()){
    console.info('[Axonic direct attachment]',JSON.stringify({direction:'receive',result:'skipped',reason:stopped?'stopped':incoming?'busy':!Native?.attachmentFileSha256||!Native?.attachmentStageStream?'native-unavailable':'revoked'}));return 'unavailable' as const;
   }
   // The normal request also wakes the sender's route preference, whichever
   // account owns the dialing role. Chunks keep moving while RTC negotiates.
   const upgrading=!network.available(m.sender,m.senderDevice);
   if(upgrading&&!network.request?.(m.sender,m.senderDevice)){
    const reason=network.unavailableReason?.(m.sender,m.senderDevice);
    console.info('[Axonic direct attachment]',JSON.stringify({direction:'receive',result:'skipped',reason:
     ['inactive-account','native-unavailable','peer-stream-unsupported','route-not-ready'].includes(reason??'')?reason:'upgrade-not-admitted'}));
    return 'unavailable' as const;
   }
   const a=await attempt(job,live,network.supportsWideFrames?.()===true);if(stopped||incoming||!await live())return 'unavailable' as const;incoming=a;let timer:ReturnType<typeof setTimeout>|undefined;
   const completed=new Promise<boolean>(resolve=>{a.finish=resolve;timer=setTimeout(()=>{a.cancel();resolve(false);},10*60*1000);});
   try{
    const demand=()=>request(m.sender,JSON.stringify({version:1,operation:'direct-stream',digest:job.digest,...(a.wideRtc?{transport:'rtc-v2'}:{})}));
    async function openLane(){
     const response=await demand();
     if(!a.wideRtc||a.lane||!response||JSON.parse(response).status!=='unavailable')return response;
     if(!await live()||a.lane)return response;
     // Only a definite refusal permits a downgrade. An uncertain request may
     // still open its original channel, and the two layouts cannot mix.
     a.wideRtc=false;
     return demand();
    }
    let response=await openLane();
    // Both endpoints have been asked to promote this authenticated route.
    // Bound the head start before expensive relay-block materialization.
    // Unsupported peers and opened lanes never enter this wait.
    if(upgrading&&!a.lane&&response&&JSON.parse(response).status==='unavailable'){
     const deadline=Date.now()+1500;
     while(!stopped&&!a.lane&&!network.available(m.sender,m.senderDevice)&&Date.now()<deadline){
      await new Promise<void>(resolve=>setTimeout(resolve,100));
      if(!active(a)||!await live())return 'unavailable' as const;
     }
     if(!stopped&&!a.lane&&active(a)&&network.available(m.sender,m.senderDevice)&&await live())response=await openLane();
    }
    if(!response||JSON.parse(response).status!=='streaming')return a.lane?false:'unavailable' as const;
    // A successful request that never opens a channel must not hold the worker.
    const arrival=setTimeout(()=>{if(!a.lane){a.cancel();a.finish?.(false);}},5000);
    try{return await completed&&await live();}finally{clearTimeout(arrival);}
   }catch{return a.lane?false:'unavailable' as const;}finally{
    if(timer)clearTimeout(timer);a.cancel();await a.task?.catch(()=>{});
    if(incoming===a)incoming=undefined;
   }
  },
  async serve(job:AttachmentJob,live:()=>Promise<boolean>,wideRtc=false){
   const m=job.descriptor.manifest;
   if(stopped||outgoing||wideRtc&&network.supportsWideFrames?.()!==true||!Native?.attachmentFileSha256||!await live())return false;
   if(!network.available(m.recipient,m.recipientDevice)){network.request?.(m.recipient,m.recipientDevice);return false;}
   const a=await attempt(job,live);if(stopped||outgoing||!await live())return false;outgoing=a;
   try{const lane=network.open(m.recipient,m.recipientDevice,wideRtc);
    a.task=run(a,lane,'send');
    void a.task.then(()=>{
      // The stream checksum response precedes the signed, durable file receipt.
      // Give that receipt a bounded head start over new custody work.
      if(!active(a))return;
      if(sentUntil.size>=128)sentUntil.delete(sentUntil.keys().next().value!);
      sentUntil.set(key(job),Date.now()+2000);
    },()=>{}).finally(()=>{if(outgoing===a){outgoing=undefined;changed();}});
    return true;
   }catch{a.cancel();if(outgoing===a)outgoing=undefined;return false;}
  },
  stop(){stopped=true;sentUntil.clear();unlisten();incoming?.cancel();outgoing?.cancel();incoming?.finish?.(false);},
 };
}
