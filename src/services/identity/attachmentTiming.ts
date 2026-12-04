type Stage='localReuse'|'streamSetup'|'jobIdentity'|'rtcStreamAttempt'|'streamSeal'|'streamOpen'|'streamIdleWait'|'streamBurstYield'|'streamRead'|'streamWrite'|'streamSend'|'streamCredit'|'streamHash'|'queueMaintenance'|'historySnapshot'|'reconcile'|'decryptBlock'|'decodeBlock'|'decodeBlockNative'|'verifyDecryptBlock'|'serve'|'prepare'|'network'|'networkStatus'|'networkDirectStatus'|'networkCustodyStatus'|'networkOther'|'networkBulk'|'streamControl'|'directStream'|'checkpoint'|'checkpointQueue'|'checkpointTransaction'|'checkpointPublish'|'checkpointWrite'|'checkpointCount'|'checkpointReady'|'checkpointBody'|'checkpointBegin'|'checkpointCommit'|'checkpointRollback'|'leaseCheck'|'readFile'|'readPeerBlock'|'readCustodyBlock'|'writeFile'|'verifyFile'|'receipt'|'chat';
/** Local aggregate timings only: never accepts identities, filenames, payloads or keys. */
export function createAttachmentTiming(enabled:boolean,now:()=>number=Date.now){
 const rows=new Map<Stage,{calls:number;milliseconds:number;maximum:number;errors:number}>();
 return {
  measureSync<T>(stage:Stage,work:()=>T):T{
   if(!enabled)return work();
   const start=now();let failed=false;
   try{return work();}catch(error){failed=true;throw error;}
   finally{const elapsed=Math.max(0,now()-start),row=rows.get(stage)??{calls:0,milliseconds:0,maximum:0,errors:0};
    row.calls++;row.milliseconds+=elapsed;row.maximum=Math.max(row.maximum,elapsed);if(failed)row.errors++;rows.set(stage,row);}
  },
  async measure<T>(stage:Stage,work:()=>Promise<T>):Promise<T>{
   if(!enabled)return work();
   const start=now();let failed=false;
   try{return await work();}catch(error){failed=true;throw error;}
   finally{
    const elapsed=Math.max(0,now()-start),row=rows.get(stage)??{calls:0,milliseconds:0,maximum:0,errors:0};
    row.calls++;row.milliseconds+=elapsed;row.maximum=Math.max(row.maximum,elapsed);if(failed)row.errors++;
    rows.set(stage,row);
   }
  },
  snapshot(){return Object.fromEntries([...rows].map(([stage,row])=>[stage,{...row}]));},
 };
}
