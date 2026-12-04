const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),ts=require('typescript');
function harness(failConfig=false,missing=false,rejectCandidates=false,shared=false,noShared=false,room=false){
  const effects=[],cleanups=[],sent=[],legacySent=[],pcs=[],paths=[];
  let configReads=0,subscriptions=0,listener,closed=0,stopped=0,disconnected=0,released=0,detached=0,streamsReleased=0;
  const track={kind:'audio',stop(){stopped++;}},stream={getTracks:()=>[track],release(){streamsReleased++;}};
  class PC {
    constructor(config){this.config=config;this.iceGatheringState='complete';this.signalingState='stable';pcs.push(this);}
    createDataChannel(label){return {label,readyState:"connecting",bufferedAmount:0,send(){},close(){}};}
    addTrack(){return {replaceTrack:async track=>{assert.equal(track,null);detached++;}};} getStats(){return Promise.resolve(new Map());} getSenders(){return [];}
    getTransceivers(){return [];}
    getReceivers(){return [];}
    createOffer(){return Promise.resolve({type:'offer',sdp:'v=0'});}
    createAnswer(){return Promise.resolve({type:'answer',sdp:'v=0'});}
    setLocalDescription(d){this.localDescription={...d,toJSON:()=>d};
      this.onicecandidate?.({candidate:{toJSON:()=>({candidate:'candidate:1 1 UDP 1 127.0.0.1 1234 typ host',sdpMid:'0',sdpMLineIndex:0})}});
      return Promise.resolve();}
    setRemoteDescription(d){this.remoteDescription=d;return Promise.resolve();}
    close(){closed++;}
  }
  function loadHook(file){
  const code=ts.transpileModule(fs.readFileSync('src/hooks/'+file+'.ts','utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const exports={};
  new Function('require','exports',code)(name=>{
    if(name.includes('callExpansion')){const api={};new Function('exports','require',ts.transpileModule(fs.readFileSync('src/services/callExpansion.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(api,()=>require('./helpers/attachment.cjs').load('groupCallRoom'));return api;}
    if(name.includes('callQualityMonitor')){const api={};new Function('require','exports',ts.transpileModule(fs.readFileSync('src/services/callQualityMonitor.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(()=>require('./helpers/attachment.cjs').load('eventDeadlineTask'),api);return api;}
    if(name==='./useWebRTCCore')return loadHook('useWebRTCCore');
    if(name.includes('call-screen-capture'))return {callScreenCaptureAvailable:true,excludeScreenControls:async()=>{}};
    if(name.includes('callCameraPreview'))return {callCameraPreview:{stop:async()=>{}}};
    if(name.endsWith('/rtcAxonTransport'))return require('./helpers/attachment.cjs').load('rtcAxonTransport');
    if(name==='react')return {useRef:v=>({current:v}),useCallback:f=>f,useEffect:f=>effects.push(f),useState:v=>[v,next=>{if(v==='connecting')paths.push(typeof next==='function'?next(paths.at(-1)??v):next);}]};
    if(name==='react-native-webrtc')return {RTCPeerConnection:PC,RTCSessionDescription:class {constructor(d){Object.assign(this,d);}},
      RTCIceCandidate:class {constructor(d){Object.assign(this,d);}},mediaDevices:{getUserMedia:async()=>stream}};
    if(name.includes('NotificationContext'))return {useNotificationContext:()=>({sendSignal:(...args)=>legacySent.push(args),
      subscribe:fn=>{subscriptions++;listener=fn;return ()=>{listener=null;};}})};
    if(name.includes('callService'))return {getIceConfig:async()=>{configReads++;return {ice_servers:[],ice_transport_policy:'all'};}};
    if(name.includes('diagnostics'))return {debugLog:()=>{}};
    return require('../src/services/'+name.split('/').at(-1)+'.ts');
  },exports);
  return exports;
  }
  const exports=loadHook('useWebRTCCore');
  const transport={send:async(...args)=>{sent.push(args);return !(rejectCandidates&&args[0]==='ice-candidate');},subscribe:fn=>{listener=fn;return()=>{listener=null;};},
    loadIceConfig:async()=>{if(failConfig)throw Error('unavailable');return {ice_servers:[],ice_transport_policy:'all'};}};
  transport.acquirePeer=async()=>{
    if(failConfig||noShared)throw Error('Shared peer unavailable');
    const pc=new PC({network:true});
    return {connection:pc,channelLabel:'call',current:()=>true,validateRemote:s=>s==='v=0\r\na=x-axonic-call-peer:shared\r\n',release:()=>released++};
  };
  const hook=exports.default({callId:'one-call',peerUserId:14,callType:'voice',isOutgoing:true,
    roomStream:room?stream:undefined,mediaTransport:missing?undefined:transport,onDisconnected:()=>{disconnected++;}});
  for(const effect of effects){const cleanup=effect();if(cleanup)cleanups.push(cleanup);}
  return {hook,sent,legacySent,pcs,paths,emit:(...a)=>listener?.(...a),unmount:()=>cleanups.forEach(f=>f()),
    counts:()=>({configReads,subscriptions,closed,stopped,disconnected,released,detached,streamsReleased})};
}
const settle=()=>new Promise(r=>setImmediate(r));
test('call path follows the selected ICE pair and discards a late sample after loss',async()=>{
 const h=harness();try{
  await h.hook.startAsOfferer();
  const pc=h.pcs[0];pc.iceConnectionState='connected';pc.oniceconnectionstatechange();await settle();
  assert.equal(h.paths.at(-1),'connected');
  const stats=new Map([
   ['old',{type:'candidate-pair',state:'succeeded',localCandidateId:'host',remoteCandidateId:'host'}],
   ['transport',{type:'transport',selectedCandidatePairId:'selected'}],
   ['selected',{type:'candidate-pair',state:'succeeded',localCandidateId:'host',remoteCandidateId:'relay'}],
   ['host',{candidateType:'host'}],['relay',{candidateType:'relay'}],
  ]);
  pc.getStats=async()=>stats;pc.oniceconnectionstatechange();await settle();assert.equal(h.paths.at(-1),'relayed');
  let release;pc.getStats=()=>new Promise(resolve=>release=resolve);pc.oniceconnectionstatechange();
  pc.iceConnectionState='disconnected';pc.oniceconnectionstatechange();release(stats);await settle();
  assert.equal(h.paths.at(-1),'connecting');
 }finally{h.unmount();}
});
test('shared call borrows the network PC and hangup detaches tracks without closing it',async()=>{
 const h=harness(false,false,false,true);
 await h.hook.startAsOfferer();await settle();assert.equal(h.pcs.length,1);assert.equal(h.pcs[0].config.network,true);
 h.emit('answer',{type:'answer',sdp:'v=0\r\na=x-axonic-call-peer:shared\r\n'});await settle();assert.equal(h.pcs[0].remoteDescription.type,'answer');
 h.unmount();await settle();assert.equal(h.counts().closed,0);assert.equal(h.counts().released,1);
 assert.equal(h.counts().detached,1);assert.equal(h.counts().stopped,1);assert.equal(h.counts().streamsReleased,1);
 assert.equal(h.pcs[0].ontrack,null);assert.equal(h.pcs[0].onicecandidate,null);
});
test('neuron adapter exclusively owns signaling and ICE; cleanup stops native media',async()=>{
  const h=harness();
  try {
    await h.hook.startAsOfferer();await settle();
    assert.deepEqual(h.sent.map(e=>e[0]),['offer'],'gathered ICE cannot queue ahead of the neuron offer');assert.deepEqual(h.legacySent,[]);
    assert.equal(h.counts().configReads,0);assert.equal(h.counts().subscriptions,0);assert.equal(h.pcs[0].config.network,true);
    h.emit('answer',{type:'answer',sdp:'v=0\r\na=x-axonic-call-peer:shared\r\n'});await settle();
    assert.equal(h.pcs[0].remoteDescription.type,'answer');
  } finally {h.unmount();}
  await settle();assert.equal(h.counts().closed,0);assert.equal(h.counts().released,1);assert.equal(h.counts().stopped,1);
  const count=h.sent.length;h.pcs[0].onicecandidate?.({candidate:{toJSON:()=>({candidate:'late'})}});
  await settle();assert.equal(h.sent.length,count);
});
test('unavailable shared peer and failed ICE lookup fail closed',async()=>{
  const h=harness(true);
  try {
    await settle();await h.hook.startAsOfferer();await settle();
    assert.equal(h.pcs.length,0);assert.equal(h.sent.length,0);assert.equal(h.legacySent.length,0);
    assert.equal(h.counts().configReads,0);assert.equal(h.counts().disconnected,1);
  } finally {h.unmount();}
});

test('unavailable shared peer uses negotiated call-only ICE and closes only its owned PC',async()=>{
 const h=harness(false,false,false,false,true);
 try{await h.hook.startAsOfferer();await settle();assert.equal(h.pcs.length,1);assert.equal(h.pcs[0].config.iceTransportPolicy,'all');assert.equal(h.pcs[0].config.network,undefined);
  assert(h.sent.find(e=>e[0]==='offer')[1].sdp.includes('a=x-axonic-call-peer:dedicated'));
  h.emit('answer',{type:'answer',sdp:'v=0\r\na=fingerprint:sha-256 '+Array(32).fill('AA').join(':')+'\r\na=x-axonic-call-peer:dedicated\r\n'});await settle();assert.equal(h.pcs[0].remoteDescription.type,'answer');
 }finally{h.unmount();}await settle();assert.equal(h.counts().closed,1);assert.equal(h.counts().released,0);
});

test('missing neuron transport fails closed without creating a peer connection',async()=>{
 const h=harness(false,true);try{await settle();await h.hook.startAsOfferer();await settle();assert.equal(h.pcs.length,0);assert.equal(h.sent.length,0);assert.equal(h.counts().disconnected,1);}finally{h.unmount();}
});

test('transient ICE disconnect preserves native media and failed ICE restarts before ending',async()=>{
 const h=harness();try{await h.hook.startAsOfferer();const pc=h.pcs[0];pc.iceConnectionState='disconnected';pc.oniceconnectionstatechange();assert.equal(h.counts().disconnected,0);assert.equal(h.counts().stopped,0);pc.iceConnectionState='connected';pc.oniceconnectionstatechange();pc.iceConnectionState='failed';pc.oniceconnectionstatechange();await settle();assert.equal(h.sent.filter(s=>s[0]==='offer').length,2);assert.equal(h.counts().disconnected,0);pc.iceConnectionState='completed';pc.oniceconnectionstatechange();}finally{h.unmount();}
});

test('failed optional trickle candidate does not tear down established media',async()=>{
 const h=harness(false,false,true);try{await h.hook.startAsOfferer();const pc=h.pcs[0];pc.iceConnectionState='connected';pc.oniceconnectionstatechange();pc.onicecandidate({candidate:{toJSON:()=>({candidate:'late candidate'})}});await settle();assert.equal(h.sent.at(-1)[0],'ice-candidate');assert.equal(h.counts().disconnected,0);assert.equal(h.counts().stopped,0);}finally{h.unmount();}
});

test('a group leg detaches its senders without stopping room-owned capture',async()=>{const h=harness(false,false,false,true,false,true);await h.hook.startAsOfferer();h.unmount();await settle();assert.equal(h.counts().stopped,0);assert.equal(h.counts().streamsReleased,0);assert.equal(h.counts().released,1);assert.equal(h.counts().closed,0);assert.equal(h.counts().detached,1);});

test('RTC attachment bridge encodes all byte values and exact sliced tails',()=>{
 const {encodeRtcAttachmentFrame}=require('./helpers/attachment.cjs').load('rtcAxonTransport');
 const data=Uint8Array.from({length:16389},(_,index)=>(index*97+Math.floor(index/256))&255);
 for(const size of [0,1,2,3,4,5,256,4096,16382,16383,16384]){
  const frame=data.subarray(3,3+size);
  assert.equal(encodeRtcAttachmentFrame(frame),Buffer.from(frame).toString('base64'));
 }
});
