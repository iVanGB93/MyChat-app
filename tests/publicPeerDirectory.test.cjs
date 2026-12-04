const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const {ed25519} = require('@noble/curves/ed25519.js');

function load(name, resolve) {
  const exports = {};
  const source = fs.readFileSync(`src/services/identity/${name}.ts`, 'utf8');
  const {outputText} = ts.transpileModule(source, {compilerOptions:{module:1,target:9}});
  new Function('exports', 'require', outputText)(exports, resolve);
  return exports;
}

const transport = load('internetAxonTransport', () => ({}));
const {verifyPeerDirectory} = load('publicPeerDirectory', name => {
  if (name === './internetAxonTransport') return transport;
  if (name === './identityProtocol') return {
    validAccountId: value => typeof value === 'string' && /^axonic:1:[0-9a-f]{64}$/.test(value),
    verifyPublicSignature: ed25519.verify,
  };
  return require(name);
});
const now = 1796420000000;
const seed = Buffer.alloc(32, 19);
const key = Buffer.from(ed25519.getPublicKey(seed)).toString('hex');
const peer = {account:'axonic:1:'+'7a'.repeat(32),name:'Test AoN',endpoint:'wss://peer.example.com/v2/axon',capabilities:['push']};

function signed(data = {}) {
  const payload = JSON.stringify({schema:'axonic-peer-directory-v1',revision:4,issuedAt:now/1000-60,
    expiresAt:now/1000+60,peers:[peer],...data});
  const signature = Buffer.from(ed25519.sign(Buffer.from(payload), seed)).toString('hex');
  return JSON.stringify({payload,signature});
}

test('uses only the pinned signature over the exact catalog payload', () => {
  const verified = verifyPeerDirectory(signed(),now,key);
  assert.equal(verified.revision,4);
  assert.deepEqual(verified.peers,[{account:peer.account,endpoint:peer.endpoint}]);
  assert.equal(verifyPeerDirectory(signed(),now),null);
  const changed = JSON.parse(signed());
  changed.payload = changed.payload.replace('peer.example.com','changed.example.com');
  assert.equal(verifyPeerDirectory(JSON.stringify(changed),now,key),null);
});

test('only accepts canonical addresses and bounded, unique catalog entries', () => {
  assert.equal(verifyPeerDirectory(signed({peers:[peer,peer]}),now,key),null);
  assert.equal(verifyPeerDirectory(signed({peers:[{...peer,endpoint:'ws://peer.example.com/v2/axon'}]}),now,key),null);
  assert.equal(verifyPeerDirectory(signed({peers:[{...peer,endpoint:'wss://10.0.0.1/v2/axon'}]}),now,key),null);
  assert.equal(verifyPeerDirectory(signed({issuedAt:now/1000+1}),now,key),null);
  assert.equal(verifyPeerDirectory(signed({expiresAt:now/1000+8*86400}),now,key),null);
  assert.deepEqual(verifyPeerDirectory(signed({peers:[]}),now,key).peers,[]);
});
