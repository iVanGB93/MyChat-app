const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),ts=require('typescript');
function load(path,deps={}){const out={};new Function('exports','require',ts.transpileModule(fs.readFileSync(path,'utf8'),{compilerOptions:{module:1,target:9}}).outputText)(out,n=>deps[n]);return out;}
const status=load('src/services/identity/rootMessageStatus.ts'),info=load('src/modules/messaging/messageInfoState.ts',{'../../services/identity/rootMessageStatus':status});

test('route display names endpoints and keeps storage attempts separate from confirmed delivery',()=>{
 const owner='sender',peer='recipient',relay='relay';
 const m={direction:'outgoing',peer,messageStorageRelays:['first-relay'],messageDelivery:{version:1,scope:'payload',method:'custody',relays:[relay],partial:false,at:100}};
 const rows=info.messageInfoRoutes(m,{owner,name:id=>id==='relay'?'FirstNeuron':'Wife'});
 assert.match(rows[0].value,/You → FirstNeuron \(relay\) → Wife \(recipient\)/);
 assert(!rows[0].value.includes('first-relay'));assert.match(rows[1].value,/Storage acceptance is not proof/);
});
test('route display distinguishes receipt paths, payload sources and unknown media',()=>{
 const legacy={direction:'outgoing',status:'delivered',attachment:{}};
 assert.equal(info.messageInfoRoutes(legacy).length,1);
 assert(info.messageInfoRoutes(legacy).every(r=>r.value.startsWith('Unknown')));
 const m={...legacy,messageDelivery:{version:1,method:'custody',scope:'receipt',relays:['relay-id'],at:100,partial:false}};
 const rows=info.messageInfoRoutes(m);assert.match(rows[0].value,/original payload route unknown/);assert.match(rows[0].value,/relay-id/);assert.match(rows[1].value,/Unknown/);
 m.attachmentDelivery={...m.messageDelivery,scope:'payload',method:'mixed',partial:true};
 assert.match(info.messageInfoRoutes(m)[1].value,/Peer connection and relay custody/);
 assert.match(info.messageInfoRoutes(m)[1].value,/Partial observation/);
});
test('a verified storage signature is shown once without implying delivery',()=>{
 const rows=info.messageInfoRoutes({direction:'outgoing',peer:'recipient',messageStorageRelays:['relay'],signedMessageRelay:'relay'});
 assert.equal(rows[1].label,'Relay-signed message storage');
 assert.match(rows[0].value,/Unknown/);
 assert.equal(rows.length,2);
});
test('matching payload routes and relays already shown in the route are displayed once',()=>{
 const route={version:1,method:'custody',scope:'payload',relays:['relay'],at:100,partial:false};
 const message={peer:'recipient',direction:'outgoing',attachment:{},messageDelivery:route,attachmentDelivery:{...route,at:200},
  messageStorageRelays:['relay','other'],signedMessageRelay:'relay',attachmentStorageRelays:['relay']};
 const rows=info.messageInfoRoutes(message);
 assert.deepEqual(rows.map(r=>r.label),['Message route','Confirmed message storage handoffs']);
 assert.equal(rows[0].value.match(/\brelay\b/g)?.length,1);
 assert.match(rows[1].value,/other/);
 const different={...message,attachmentDelivery:{...route,method:'peer',relays:[]},attachmentStorageRelays:[]};
 assert.deepEqual(info.messageInfoRoutes(different).slice(0,2).map(r=>r.label),['Message information route','Complete attachment route']);
});
test('collapsed route distinguishes payload delivery, relay storage and receipt evidence',()=>{
 const message={status:'pending',direction:'outgoing',networkStoredUntil:100,messageStorageRelays:['relay']};
 const route={version:1,scope:'payload',method:'peer',relays:[],partial:false,at:1};
 assert.equal(info.messageRouteSummary(message,50),'Stored at relay');
 assert.equal(info.messageRouteSummary(message,100),'Unconfirmed');
 assert.equal(info.messageRouteSummary({...message,status:'delivered',messageDelivery:{...route,scope:'receipt',method:'custody',relays:['relay']}},50),'Unconfirmed');
 assert.equal(info.messageRouteSummary({...message,messageDelivery:route},50),'Direct');
 assert.equal(info.messageRouteSummary({...message,messageDelivery:{...route,partial:true}},50),'Direct observed');
 assert.equal(info.messageRouteSummary({...message,messageDelivery:{...route,method:'custody',relays:['relay']}},50),'Relayed');
 assert.equal(info.messageRouteSummary({...message,messageDelivery:{...route,method:'mixed',relays:['relay']}},50),'Direct and relayed');
});
test('status timeline preserves unknown historical times and expired custody evidence',()=>{
 const legacy={direction:'outgoing',at:1,status:'delivered',read:true};
 assert.deepEqual(info.messageInfoTimeline(legacy).map(r=>r.at),[undefined,undefined,undefined]);
 const expired={direction:'outgoing',at:1,status:'pending',storedAt:20,networkStoredUntil:100};
 const rows=info.messageInfoTimeline(expired,101);assert.equal(rows.find(r=>r.label==='First confirmed Stored').at,20);assert.equal(status.rootMessageStatus(expired,101),'pending');
 const media={...expired,attachment:{},descriptorReceivedAt:50};assert.equal(info.messageInfoTimeline(media,101).find(r=>r.label==='Message information receipt confirmed').at,50);
});
test('private and group incoming media explanations do not claim full-file receipt',()=>{
 const m={status:'pending',attachment:{},direction:'incoming',read:true};assert.match(info.messageInfoDescription(m),/full attachment has not been received/);assert.equal(status.rootMessageStatus(m),'pending');
 assert.match(info.messageInfoDescription({...m,status:'delivered',read:false}),/complete attachment was received/);
 assert.match(info.messageInfoDescription({...m,status:'delivered'}),/Read on this device/);
 const group=load('src/modules/messaging/groupMessageInfo.ts',{'../../services/identity/rootMessageStatus':status,'./messageInfoState':info});
 const row={...m,peer:'sender',id:'transport',at:1,text:'photo',group:{id:'g',messageId:'logical'}};
 const result=group.groupMessageInfo({messages:[row]},'owner','g',{id:'logical',author:'sender'});
 assert.equal(result.status,'pending');assert.equal(result.description,info.messageInfoDescription(row));assert.deepEqual(result.recipients,[]);
});
test('expiry follows the first required custody deadline, never completed delivery',()=>{
 const m={status:'pending',attachment:{},networkStoredUntil:200,attachmentStoredUntil:300};
 assert.equal(info.nextMessageStateExpiry([m],100),200);
 assert.equal(info.nextMessageStateExpiry([{...m,descriptorDelivered:true}],100),300);
 assert.equal(info.nextMessageStateExpiry([{...m,status:'delivered'}],100),undefined);
 assert.equal(info.nextMessageStateExpiry([m],200),undefined);
 assert.equal(status.rootMessageStatus(m,200),'pending');
 assert.equal(info.nextMessageStateExpiry([{status:'pending',networkStoredUntil:200}],100),200);
});
test('expiry clock updates without storage changes, pauses in background, and cleans up',()=>{
 let now=100,cleanup,listener;const updates=[],timers=new Map();let sequence=0;
 const app={currentState:'active',addEventListener:(_event,fn)=>{listener=fn;return {remove:()=>listener=null};}};
 const deps={'react':{useState:init=>[init(),value=>updates.push(value)],useEffect:fn=>cleanup=fn()},'react-native':{AppState:app},'@react-navigation/native':{useIsFocused:()=>true},'../messaging/messageInfoState':info};
 const out={};new Function('exports','require','Date','setTimeout','clearTimeout',ts.transpileModule(fs.readFileSync('src/modules/ui/useMessageStateClock.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(out,n=>deps[n],{now:()=>now},(fn,ms)=>{timers.set(++sequence,{fn,ms});return sequence;},id=>timers.delete(id));
 out.useMessageStateClock([{status:'pending',networkStoredUntil:200}]);assert.equal([...timers.values()][0].ms,101);
 app.currentState='background';listener();assert.equal(timers.size,0);
 now=201;app.currentState='active';listener();assert.equal(updates.at(-1),201);assert.equal(timers.size,0);cleanup();assert.equal(listener,null);
 now=100;out.useMessageStateClock([{status:'pending',networkStoredUntil:200}]);const timer=[...timers.values()][0];now=201;timer.fn();assert.equal(updates.at(-1),201);assert.equal(timers.size,0);cleanup();
});
