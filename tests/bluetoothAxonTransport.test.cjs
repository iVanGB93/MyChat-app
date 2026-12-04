const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const ts=require('typescript');

const output=ts.transpileModule(fs.readFileSync('src/services/identity/bluetoothAxonTransport.ts','utf8'),
 {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const peer='axonic:1:'+'a'.repeat(64);
const address='12:34:56:78:9A:BC';

function fixture() {
 const api={},offered=[],accepted=[],closed=[],dials=[];
 let current=true,receiving,stops=0;
 const openNativeWire=async (native,context,dial,hello,lan)=>{
  const id=await dial();
  return {id,hello,lan,close:()=>native.axonClose(id)};
 };
 new Function('exports','require',output)(api,()=>({openNativeWire}));
 const adapter=api.createBluetoothAxon({
  axonBluetoothRead:async()=>'',axonBluetoothWrite:async()=>true,axonBluetoothClose:id=>closed.push(id),
  axonBluetoothStop:()=>stops++,axonBluetoothListen:async()=>{},axonBluetoothAccept:()=>new Promise(resolve=>{receiving=resolve;}),
  axonBluetoothConnect:async address=>{dials.push(address);return 'outbound';},axonBluetoothPaired:async()=>[],
 },{
  now:()=>1000,current:()=>current,offer:row=>{offered.push(row);return true;},
  accept:(row,wire)=>{accepted.push({row,wire});return true;},changed(){},
 });
 return {adapter,offered,accepted,closed,dials,receive:incoming=>receiving(incoming),stops:()=>stops,leave:()=>{current=false;}};
}

test('Bluetooth offers a single chosen address with the expected Axon identity',async()=>{
 const f=fixture();
 const context={signal:new AbortController().signal,onClosed(){}};
 assert.throws(()=>f.adapter.dial(peer,'invalid'));
 f.adapter.dial(peer,address);
 const [candidate]=f.offered;
 assert.equal(candidate.route,'private');
 assert.equal(candidate.account,peer);
 await assert.rejects(f.adapter.connect({...candidate,account:'wrong'},context));
 assert.equal((await f.adapter.connect(candidate,context)).lan,true);
 assert.deepEqual(f.dials,[address]);
 f.adapter.stop();
 await assert.rejects(f.adapter.connect(candidate,context));
 assert.equal(f.stops(),1);
});

test('Bluetooth replays the incoming hello into existing peer admission and closes a late socket',async()=>{
 const f=fixture();
 await f.adapter.listen();
 f.receive({id:'incoming',account:peer,hello:'signed protocol follows'});
 await new Promise(setImmediate);
 assert.equal(f.accepted[0].row.account,peer);
 assert.equal(f.accepted[0].wire.hello,'signed protocol follows');
 f.leave();
 f.adapter.stop();
 f.receive({id:'late',account:peer,hello:'ignored'});
 await new Promise(setImmediate);
 assert.deepEqual(f.closed,['late']);
 assert.equal(f.accepted.length,1);
 assert.equal(f.adapter.listening(),false);
});
