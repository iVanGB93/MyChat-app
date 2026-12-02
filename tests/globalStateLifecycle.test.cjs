const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),ts=require('typescript');
const settle=()=>new Promise(r=>setTimeout(r,15));
function fixture(checkConnections=false){
 const accountListeners=new Set(),writeListeners=new Set(),appListeners=new Set(),jobs=new Set(),selections=new Set();
 let account='owner',unlocked=true,revision=0,reads=0,fail=false,defer=false,progressReads=0,progressGate;
 const pending=[];let data={version:1,contacts:[],messages:[]},progress={jobs:[],selections:[]};
 const app={currentState:'active',addEventListener:(_,fn)=>{appListeners.add(fn);return {remove:()=>appListeners.delete(fn)};}};
 const identity={status:()=>({state:unlocked?'unlocked':'locked',account}),subscribe:fn=>{accountListeners.add(fn);return()=>accountListeners.delete(fn);}};
 const overrides=new Map(Object.entries({
  'src/modules/identity/index.ts':{localAccount:identity},
  'src/modules/storage/chatStore.ts':{ownConversationPages:()=>({index:async()=>{reads++;if(fail)throw Error('disk');const snapshot={version:1,owner:account,generation:revision,state:structuredClone(data),summaries:{},rooms:{}};return defer?new Promise(r=>pending.push(()=>r(snapshot))):snapshot;}}),ownChatRevision:()=>revision,subscribeOwnChatWrites:fn=>{writeListeners.add(fn);return()=>writeListeners.delete(fn);}},
  'src/services/diagnosticJournal.ts':{diagnosticJournal:{record(){}}},
  'src/modules/ui/liveState.ts':{useForeground:()=>true},
  'src/modules/media/index.ts':{groupAttachmentSelections:rows=>rows,rootAttachmentProgress:async()=>{progressReads++;const value=structuredClone(progress);if(progressGate)await progressGate;return value;},subscribeAttachmentSelections:fn=>{selections.add(fn);return()=>selections.delete(fn);},
   subscribeAttachmentJobProgress:fn=>{jobs.add(fn);return()=>jobs.delete(fn);},subscribeAttachmentReceiveProgress:()=>()=>{}},
 }).map(([k,v])=>[path.resolve(k),v]));
 const networkListeners=new Set();let connections=[],fullReads=0;
 if(checkConnections){
  overrides.delete(path.resolve('src/modules/ui/liveState.ts'));
  overrides.set(path.resolve('src/modules/network/index.ts'),{
   localAccountConnectionView:()=>connections,
   localAccountNetworkSnapshot:()=>{fullReads++;return null;},
   localAccountDirectorySnapshot:()=>{fullReads++;return null;},
   localAccountScorecard:()=>{fullReads++;return null;},
   subscribeLocalNetworkChanges:fn=>{networkListeners.add(fn);return()=>networkListeners.delete(fn);},
  });
  overrides.set(path.resolve('src/modules/calls/index.ts'),{localAccountCalls:()=>null});
  overrides.set(path.resolve('src/services/identity/mobileTrialCredits.ts'),{mobileTrialCredits:()=>({snapshot:()=>null})});
  overrides.set(path.resolve('src/services/identity/callMediaState.ts'),{clearCallMediaState(){}});
  overrides.set(path.resolve('src/services/identity/rootNotificationPreferences.ts'),{});
 }
 const cache=new Map();function load(file){file=path.resolve(file);if(overrides.has(file))return overrides.get(file);if(cache.has(file))return cache.get(file);const exports={};cache.set(file,exports);
  new Function('exports','require',ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:1,target:9}}).outputText)(exports,n=>{
   if(n==='react-native')return {AppState:app};if(n==='@react-navigation/native')return {useIsFocused:()=>true};
   if(!n.startsWith('.'))return require(n);const base=path.resolve(path.dirname(file),n.replace(/\.ts$/,''));return load(fs.existsSync(base+'.ts')?base+'.ts':path.join(base,'index.ts'));
  });return exports;
 }
 const chat=load('src/modules/ui/conversationState.ts').conversationState,transfer=load('src/modules/ui/transferState.ts').transferState;
 const connection=checkConnections?load('src/modules/ui/liveState.ts').connectionState:null;
 return {chat,transfer,pending,connection,fullReads:()=>fullReads,connections(next){connections=next;for(const fn of networkListeners)fn();},reads:()=>reads,progressReads:()=>progressReads,
  data(next){data=next;},defer(value){defer=value;},fail(value){fail=value;},
  write(who=account){revision++;for(const fn of writeListeners)fn(who);},
  lock(){unlocked=false;for(const fn of accountListeners)fn();},unlock(){unlocked=true;for(const fn of accountListeners)fn();},
  switch(next){account=next;for(const fn of accountListeners)fn();},
  background(){app.currentState='background';for(const fn of appListeners)fn('background');},foreground(){app.currentState='active';for(const fn of appListeners)fn('active');},
  progress(value){progress=value;},progressGate(value){progressGate=value;},job(value){for(const fn of jobs)fn(value);},selection(){for(const fn of selections)fn(account,true,undefined,structuredClone(progress.selections));},
 };
}
test('progress checkpoints update one row without rereading the job list or selections',async()=>{
 const f=fixture(),off=f.transfer.subscribe(()=>{});
 try{await settle();assert.equal(f.progressReads(),1);const row={owner:'owner',id:'one',digest:'a',phase:'uploading',cursor:1,bytes:10,failures:0,canPause:true};
  f.job(row);const selections=f.transfer.getState().value.selections;for(let i=2;i<12;i++)f.job({...row,cursor:i});
  assert.equal(f.progressReads(),1);assert.equal(f.transfer.getState().value.jobs[0].cursor,11);assert.equal(f.transfer.getState().value.selections,selections);
  f.job({...row,owner:'other',cursor:99});assert.equal(f.transfer.getState().value.jobs[0].cursor,11);
  f.job({...row,phase:'complete'});assert.equal(f.transfer.getState().value.jobs.length,0);
  f.lock();assert.equal(f.transfer.getState().value.jobs.length,0);
 }finally{off();}
});
test('inactive progress observers detach and rehydrate after returning',async()=>{
 const f=fixture(),off=f.transfer.subscribe(()=>{});await settle();off();f.job({owner:'owner',digest:'ignored'});assert.equal(f.transfer.getState().value.jobs.length,0);
 const again=f.transfer.subscribe(()=>{});try{await settle();assert.equal(f.progressReads(),2);}finally{again();}
});

test('summary readers share one index load, suspend in background and clear on lock',async()=>{
 const f=fixture(),one=f.chat.subscribe(()=>{}),two=f.chat.subscribe(()=>{});
 try{await settle();assert.equal(f.reads(),1);assert(f.chat.getState().index);f.write('another');await settle();assert.equal(f.reads(),1);
 f.background();f.write();await settle();assert.equal(f.reads(),1);f.foreground();await settle();assert.equal(f.reads(),2);
 f.lock();assert.equal(f.chat.getState().index,null);f.unlock();await settle();assert.equal(f.reads(),3);
 }finally{one();two();}f.write();await settle();assert.equal(f.reads(),3);
});
test('late summaries from a previous account session cannot replace the new session',async()=>{
 const f=fixture();f.defer(true);const off=f.chat.subscribe(()=>{});
 try{await settle();f.lock();f.unlock();await settle();assert.equal(f.pending.length,2);f.pending[1]();await settle();const index=f.chat.getState().index;f.pending[0]();await settle();assert.equal(f.chat.getState().index,index);}finally{off();}
});
test('summary read failures preserve the last good list rather than displaying empty chats',async()=>{
 const f=fixture(),off=f.chat.subscribe(()=>{});try{await settle();const index=f.chat.getState().index;f.fail(true);f.write();await settle();assert.equal(f.chat.getState().index,index);assert.match(f.chat.getState().error,/Saved data was not replaced/);}finally{off();}
});

test('unchanged summary on foreground does not notify React consumers again',async()=>{
 const f=fixture();let updates=0;const off=f.chat.subscribe(()=>updates++);
 try{await settle();const state=f.chat.getState();assert.equal(updates,1);f.background();f.foreground();await settle();assert.equal(f.reads(),2);assert.equal(f.chat.getState(),state);assert.equal(updates,1);}finally{off();}
});

test('a committed selection updates immediately and a slow progress read cannot overwrite it',async()=>{
 const f=fixture();let release;f.progressGate(new Promise(r=>release=r));const off=f.transfer.subscribe(()=>{});
 try{await settle();f.progress({jobs:[],selections:[{id:'new',peer:'peer',phase:'preparing'}]});f.selection();assert.equal(f.transfer.getState().value.selections[0].id,'new');f.progressGate(null);release();await settle();assert.equal(f.progressReads(),1);assert.equal(f.transfer.getState().value.selections[0].id,'new');}finally{off();}
});

test('hydrating jobs merges live checkpoints without dropping other transfers or reviving a finished job',async()=>{
 const f=fixture(),changed={owner:'owner',id:'one',digest:'a',phase:'uploading',cursor:1,bytes:10,failures:0,canPause:true};
 const untouched={...changed,id:'two',digest:'b'},finished={...changed,id:'three',digest:'c'};
 f.progress({jobs:[changed,untouched,finished],selections:[]});
 let release;f.progressGate(new Promise(r=>release=r));
 const off=f.transfer.subscribe(()=>{});
 try{
  f.job({...changed,cursor:7});f.job({...finished,phase:'complete'});
  release();await settle();
  assert.equal(f.transfer.getState().lookup('a').cursor,7);
  assert.equal(f.transfer.getState().lookup('b').cursor,1);
  assert.equal(f.transfer.getState().lookup('c'),undefined);
 }finally{off();}
});

test('chat connectivity uses the live view without reading network diagnostics',()=>{
 const f=fixture(true),connection=f.connection;
 let updates=0;const off=connection.subscribe(()=>updates++);
 try{
  assert.equal(f.fullReads(),0);
  const route={account:'peer',route:'internet',state:'connected',expiresAt:Date.now()+5000};
  f.connections([route]);assert.deepEqual(connection.getState().value,[route]);
  f.connections([{...route}]);assert.equal(updates,1);
  f.connections([{...route,expiresAt:Date.now()-1}]);assert.deepEqual(connection.getState().value,[]);
  f.connections([route]);f.lock();assert.deepEqual(connection.getState().value,[]);
  assert.equal(f.fullReads(),0);
 }finally{off();}
});
