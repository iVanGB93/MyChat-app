/** The UI owns a foreground lease, not an always-on background service.
 * Notification recovery owns independent bounded leases on the shared runtime.
 * Keep an existing call alive through backgrounding; release on its terminal event. */
export function createForegroundNetworkLease<T extends {stop():void;resume():void}>(start:()=>T){
 let foreground=false,call=false,stopped=false,reconciling=false,dirty=false,runtime:T|null=null;
 function reconcile(){
  dirty=true;if(reconciling)return;reconciling=true;
  try{while(dirty){dirty=false;
   if(!stopped&&(foreground||call)){if(!runtime)runtime=start();}
   else if(runtime){const old=runtime;runtime=null;old.stop();}
  }}finally{reconciling=false;}
 }
 return {
  activity(active:boolean){const resumed=active&&!foreground;foreground=active;reconcile();if(resumed)runtime?.resume();},
  call(active:boolean){call=active;reconcile();},
  stop(){stopped=true;reconcile();},
 };
}

/** A system picker temporarily owns the foreground. Hold the same network until
 * its result and the app's foreground event have both arrived. */
export async function withPickerNetworkLease<T>(start:()=>{stop():void},pick:()=>Promise<T>,onForeground:(release:()=>void)=>()=>void){
 const lease=start();
 let released=false,unsubscribe=()=>{};
 const release=()=>{
  if(released)return;
  released=true;clearTimeout(safety);unsubscribe();lease.stop();
 };
 // Backstop if the picker or host activity is abandoned without a result.
 const safety=setTimeout(release,120_000);
 try{return await pick();}
 finally{if(!released)unsubscribe=onForeground(release);}
}
