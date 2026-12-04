const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),ts=require('typescript');
const source=fs.readFileSync('src/screens/LocalAccountApp.tsx','utf8');
const action=source.slice(source.indexOf('  async function action('),source.indexOf('  async function inspect('));
const confirm=source.split('\n').find(line=>line.includes('const confirmPassword ='));
const lifecycleEffect=source.slice(source.indexOf('  useEffect(() => {',source.indexOf('  async function inspect()')),source.indexOf('  const button ='));
function fixture(password,repeat){const changes=[],context=vm.createContext({t:s=>s,identityUnlockErrorMessage:"Couldn’t unlock your account. Check your password and try again.",setup:true,restoring:true,password,repeat,status:{busy:false},actionRunning:{current:false},generation:{current:0},setBusy:v=>changes.push(['busy',v]),setError:v=>changes.push(['error',v]),setNotice:()=>{},closeRecovery:()=>changes.push(['closed']),setSetup:v=>changes.push(['setup',v]),setPassword:()=>changes.push(['cleared']),setRepeat:()=>changes.push(['cleared']),setNewPassword:()=>{},setNewRepeat:()=>{}});vm.runInContext(ts.transpileModule(action+confirm,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,context);return{changes,run:()=>vm.runInContext('action(async()=>confirmPassword())',context)};}
test('short recovery password stays on setup with entered values and a specific error',async()=>{const f=fixture('short','short');await f.run();assert(f.changes.some(x=>x[0]==='error'&&/at least 6 characters/.test(x[1])));assert(!f.changes.some(x=>['closed','setup','cleared'].includes(x[0])));assert.deepEqual(f.changes.at(-1),['busy',false]);});
test('mismatched passwords produce a different error; six matching characters pass',async()=>{const f=fixture('six123','six456');await f.run();assert(f.changes.some(x=>x[0]==='error'&&/do not match/.test(x[1])));const good=fixture('six123','six123');await good.run();assert(!good.changes.some(x=>x[0]==='error'&&x[1]));});

test('disposing a replaced account screen preserves the new screen’s unlocked session',()=>{
 let state='unlocked',networkStops=0,locks=0;const listeners=new Set();
 function mount(autoLock){
  let cleanup;const context={useEffect:effect=>{cleanup=effect();},
   createForegroundNetworkLease:()=>({activity(){},call(){},stop(){networkStops++;}}),startLocalAccountNetwork(){},
   subscribeLocalAccountCalls:()=>()=>{},inspect:async()=>{},AppState:{currentState:'active',addEventListener:(_type,fn)=>{listeners.add(fn);return {remove:()=>listeners.delete(fn)};}},
   localAccount:{status:()=>({state})},biometrics:{lock(){locks++;state='locked';}},autoLockRef:{current:autoLock},
   rootCallMayRunBackground:()=>false,setForeground(){},clearSecrets(){},setError(){},setNotice(){},generation:{current:0},recovery:{current:null}};
  vm.runInNewContext(lifecycleEffect,context);return cleanup;
 }
 const disposeOld=mount(false),disposeCurrent=mount(true);
 disposeOld();assert.equal(networkStops,1);assert.equal(listeners.size,1);assert.equal(state,'unlocked');assert.equal(locks,0);
 for(const listener of listeners)listener('background');
 assert.equal(state,'locked');assert.equal(locks,1);
 disposeCurrent();assert.equal(listeners.size,0);assert.equal(networkStops,2);
});
