const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

const first = {account:'first', endpoint:'wss://143.198.121.2/v2/axon'};
const second = {account:'second', endpoint:'wss://second.example/v2/axon'};
const source = ts.transpileModule(fs.readFileSync('src/services/identity/bootstrapSettings.ts','utf8'),
  {compilerOptions:{module:1,target:9}}).outputText;
const transport = {};
const transportSource = ts.transpileModule(fs.readFileSync('src/services/identity/internetAxonTransport.ts','utf8'),
  {compilerOptions:{module:1,target:9}}).outputText;
new Function('exports','require','URL',transportSource)(transport,()=>({
  openNativeWire:(_native,_context,connect)=>connect(),
}),undefined);

function fixture(value, put = async () => {}, verify = async () => {}, storedPeer = null, directory = {}) {
  const exports = {};
  const deps = {
    '@react-native-async-storage/async-storage': {default:{getItem:async key=>key.includes('additional_neuron')?storedPeer:key.includes('directory')?directory.cached??null:value,setItem:put,removeItem:async()=>{}}},
    './internetAxonTransport': {...transport,FIRST_NEURON:first,SECOND_NEURON:second,BOOTSTRAP_NEURONS:[first,second]},
    './identityPresentation': {parseIdentityCode: value=>value==='third' || value==='first' ? value : null},
    './mobileRecoveryDiscovery': {createMobileRecoveryDiscovery: peer=>({verifyConnection:()=>verify(peer),stop(){}})},
    './publicPeerDirectory': {verifyPeerDirectory:JSON.parse, fetchPeerDirectory:directory.fetch},
  };
  new Function('exports','require',source)(exports,id=>deps[id]);
  return exports;
}

test('bootstrap parser accepts HTTPS-compatible hostnames without ambiguous URL forms', () => {
  const {parseBootstrapEndpoint:parse} = fixture(null);
  assert.equal(parse(' wss://New.Example:443/v2/axon '),'wss://new.example/v2/axon');
  assert.equal(parse(first.endpoint),first.endpoint);
  for (const address of ['ws://new.example/v2/axon','wss://@new.example/v2/axon',
    'wss://new.example:8443/v2/axon','wss://new.example/v2/axon#','wss://new.example/v2/axon?',
    'wss://new.example/a/../v2/axon','wss://127.1/v2/axon','wss://-host.example/v2/axon']) {
    assert.equal(parse(address),null,address);
  }
});

test('directory reads are non-blocking, coalesced and persisted, with manual peers taking precedence', async () => {
  const third = {account:'third',endpoint:'wss://third.example/v2/axon'};
  const catalog = {revision:2,expiresAt:Date.now()+60_000,payload:'list-2',peers:[second,first]};
  let finish, requests = 0;
  const response = new Promise(resolve => { finish = resolve; });
  const writes = [];
  const settings = fixture(null, async (...write) => { writes.push(write); }, undefined, null,
    {fetch:() => { requests++; return response; }});
  const refresh = settings.refreshBootstrapDirectory();
  assert.equal(settings.refreshBootstrapDirectory(),refresh);
  await settings.loadBootstrapEndpoint();
  assert.equal(settings.bootstrapEndpoint(),first.endpoint);
  await settings.saveBootstrapEndpoint(third.endpoint,third.account);
  finish(JSON.stringify(catalog));
  await refresh;
  assert.equal(requests,1);
  assert.deepEqual(settings.bootstrapPeers(),[{...third,preferredBootstrap:true},second,first]);
  assert.equal(writes.find(([key])=>key.includes('directory'))[1],JSON.stringify(catalog));
  await settings.restoreAutomaticBootstrap();
  assert.equal(settings.bootstrapEndpoint(),second.endpoint);
});

test('an expired signed withdrawal prevents fallback and rejects an older revision after reopening', async () => {
  const cached = JSON.stringify({revision:3,expiresAt:Date.now()-1,payload:'withdrawal',peers:[]});
  const older = JSON.stringify({revision:2,expiresAt:Date.now()+60_000,payload:'older',peers:[first]});
  const writes = [];
  const settings = fixture(null, async (...write)=>{writes.push(write);}, undefined, null, {cached,fetch:async()=>older});
  await settings.refreshBootstrapDirectory();
  assert.deepEqual(writes,[]);
  assert.deepEqual(settings.bootstrapPeers(),[]);
});

test('a numeric-IP neuron is verified before being saved, with default peers retained', async () => {
  let settings, saved, changeCount=0;
  const expected = {account:'third', endpoint:'wss://10.0.0.195/v2/axon'};
  settings=fixture(null, async (_key,value)=>{ saved=value; }, async peer=>{
    assert.deepEqual(peer,expected);
    assert.equal(saved,undefined);
  });
  settings.subscribeBootstrapChanges(()=>{changeCount++;});
  await assert.rejects(settings.saveAdditionalNeuron('first','10.0.0.195',''));
  await settings.saveAdditionalNeuron('third','10.0.0.195','');
  assert.deepEqual(JSON.parse(saved),expected);
  assert.deepEqual(settings.bootstrapPeers(),[{...first,preferredBootstrap:true},second,expected]);
  const reopened=fixture(null,async()=>{},async()=>{},saved);
  await reopened.loadBootstrapEndpoint();
  assert.deepEqual(reopened.additionalNeuron(),expected);
  await settings.removeAdditionalNeuron();
  assert.deepEqual(settings.bootstrapPeers(),[{...first,preferredBootstrap:true},second]);
  assert.equal(changeCount,2);
});

test('a failed authenticated check cannot replace the saved neuron', async () => {
  const old={account:'third',endpoint:'wss://10.0.0.195/v2/axon'};
  const settings=fixture(null,async()=>assert.fail('unexpected write'),async()=>{throw Error('wrong identity');},JSON.stringify(old));
  await assert.rejects(settings.saveAdditionalNeuron('third','10.0.0.196',''),/wrong identity/);
  assert.deepEqual(settings.additionalNeuron(),old);
});

test('the Android connector receives the verified locator hostname without relying on global URL', async () => {
  const account = 'axonic:1:'+'ab'.repeat(32);
  const seed = {account, endpoint:first.endpoint};
  const connect = transport.createInternetAxonConnector({
    axonWssConnect:async(host,owner)=>({host,owner}),
  },()=>account,()=>[seed]);
  assert.deepEqual(await connect({...seed,route:'internet'},{signal:new AbortController().signal}),
    {host:'143.198.121.2',owner:account});
});

test('saved locator keeps the expected identity and a failed write keeps the active route', async () => {
  const endpoint = 'wss://new.example/v2/axon';
  const settings = fixture(endpoint,async()=>{throw Error('storage unavailable');});
  await settings.loadBootstrapEndpoint();
  assert.deepEqual(settings.bootstrapPeers(),[{...first,endpoint,preferredBootstrap:true},second]);
  await assert.rejects(settings.saveBootstrapEndpoint(first.endpoint),/storage unavailable/);
  assert.equal(settings.bootstrapEndpoint(),endpoint);
  const corrupt = fixture('ws://new.example/v2/axon');
  await corrupt.loadBootstrapEndpoint();
  assert.equal(corrupt.bootstrapEndpoint(),first.endpoint);
});
