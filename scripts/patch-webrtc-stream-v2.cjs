// Upgrade only the already authenticated, bounded attachment channels.
const edits={
 'DataChannelWrapper.java':[
  ['"axonic-stream-v1".equals(mDataChannel.label())','AxonicStreamDataGuard.isStream(mDataChannel.label())'],
  ['axonicStream.receive(buffer.data, buffer.binary)','axonicStream.receive(buffer.data, buffer.binary, mDataChannel.label())'],
 ],
 'PeerConnectionObserver.java':[
  ['"axonic-stream-v1".equals(dataChannel.label())','AxonicStreamDataGuard.isStream(dataChannel.label())'],
 ],
 'WebRTCModule.java':[
  ['public int axonicStreamGuardVersion() { return 1; }','public int axonicStreamGuardVersion() { return 2; }'],
 ],
};
exports.apply=(source,name)=>{
 for(const [old,next] of edits[name]??[]){
  if(!source.includes(old))throw Error('Missing WebRTC wide stream anchor: '+name);
  source=source.split(old).join(next);
 }
 return source;
};
exports.strip=(source,name)=>{
 for(const [old,next] of [...(edits[name]??[])].reverse())source=source.split(next).join(old);
 return source;
};
