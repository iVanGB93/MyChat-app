const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {patch,patchPeer}=require('../scripts/patch-webrtc-identity.cjs');
const installed=()=>fs.readFileSync('node_modules/react-native-webrtc/android/src/main/java/com/oney/WebRTCModule/DataChannelWrapper.java','utf8');

test('incoming identity channel is announced before registering an observer that can drain buffered hello',()=>{
  const source=fs.readFileSync('node_modules/react-native-webrtc/android/src/main/java/com/oney/WebRTCModule/PeerConnectionObserver.java','utf8');
  const incoming=patchPeer(source,'PeerConnectionObserver.java').split('public void onDataChannel(DataChannel dataChannel)')[1].split('public void onRenegotiationNeeded')[0];
  const announce=incoming.indexOf('webRTCModule.sendEvent("peerConnectionDidOpenDataChannel", params)');
  const register=incoming.indexOf('if (axonicIdentityGuard) dataChannel.registerObserver(dcw)');
  assert.ok(announce>=0&&register>announce,'queued hello must follow the channel creation event');
  assert.ok(incoming.includes('if (!axonicIdentityGuard) dataChannel.registerObserver(dcw)'));
});
test('native identity patch is repeatable and rejects dependency drift or tampering',()=>{
  const result=patch(installed(),'124.0.7');
  assert.equal(patch(result,'124.0.7'),result);
  assert.throws(()=>patch(result,'125.0.0'),/Review/);
  assert.throws(()=>patch(result.replace('20_000','30_000').replace('axonicGuard.receive','axonicGuard.bypass'),'124.0.7'),/Unexpected|Partial/);
  assert.throws(()=>patch(result+'\n// unexpected upstream change','124.0.7'),/Unexpected/);
});
test('native peer policy is pinned, repeatable and gates unknown channels before bridge registration',()=>{
  for(const name of ['PeerConnectionObserver.java','WebRTCModule.java']){
    const source=fs.readFileSync('node_modules/react-native-webrtc/android/src/main/java/com/oney/WebRTCModule/'+name,'utf8');
    const result=patchPeer(source,name);assert.equal(patchPeer(result,name),result);
    assert.throws(()=>patchPeer(result+'\n// drift',name),/Unexpected/);
  }
});
test('stream bridge has separate bounded admission and exact-slice copy',()=>{
 const result=patch(installed(),'124.0.7');
 assert(result.indexOf('axonicStream.receive')<result.indexOf('byte[] admitted'));
 assert(result.includes('axonicStream.receive(buffer.data, buffer.binary, mDataChannel.label())'));
 assert(result.includes('AxonicStreamDataGuard.isStream(mDataChannel.label())'));
 assert(result.includes('buffer.data.asReadOnlyBuffer().get(admitted)'));
 assert.throws(()=>patch(result.replace('axonicStream.receive','axonicStream.bypass'),'124.0.7'),/Partial|Unexpected/);
 const name='PeerConnectionObserver.java',source=fs.readFileSync('node_modules/react-native-webrtc/android/src/main/java/com/oney/WebRTCModule/'+name,'utf8');
 const patched=patchPeer(source,name);
 assert(patched.includes('AxonicStreamDataGuard.isStream(dataChannel.label())'));
 assert(patched.includes('axonicStreamPeerAuthenticated && dataChannels.size() < 3'));
 assert(patched.includes('dataChannel.label().matches("axonic-call-v1:[0-9a-f]{64}")'));
 assert.equal(patchPeer(patched,name),patched);
 assert.throws(()=>patchPeer(source.replace('dataChannels.size() < 3','dataChannels.size() < 99'),name),/Partial|Unexpected|anchor missing/);
});
