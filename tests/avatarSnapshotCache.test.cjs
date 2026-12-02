const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),ts=require('typescript');
const mod={};new Function('exports',ts.transpileModule(fs.readFileSync('src/modules/ui/avatarSnapshotCache.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(mod);
test('targeted invalidation retains other peers and rejects an old in-flight read',async()=>{
 let resolve;let reads=0;const cache=mod.createAvatarSnapshotCache({current:()=>true,read:async(_,peer)=>{reads++;if(peer==='slow')return new Promise(r=>resolve=r);return peer;}});
 await cache.read('a','one');await cache.read('a','two');const old=cache.read('a','slow');await Promise.resolve();cache.invalidate('a','slow');resolve('obsolete');assert.equal(await old,null);
 cache.invalidate('a','one');assert.equal(await cache.read('a','two'),'two');assert.equal(reads,3);await cache.read('a','one');assert.equal(reads,4);
});
test('navigation shares avatar reads, including missing photos, with bounded eviction',async()=>{
 let reads=0;const cache=mod.createAvatarSnapshotCache({current:o=>o==='a',read:async(o,p)=>{reads++;return p==='missing'?null:p;}},2);
 assert.equal(cache.peek('a','one'),undefined);
 await Promise.all([cache.read('a','one'),cache.read('a','one')]);assert.equal(reads,1);
 assert.equal(cache.peek('a','one'),'one');assert.equal(cache.peek('other','one'),undefined);
 for(let i=0;i<10;i++)assert.equal(await cache.read('a','missing'),null);assert.equal(reads,2);
 assert.equal(cache.peek('a','missing'),null);
 await cache.read('a','two');await cache.read('a','one');assert.equal(reads,4);
 assert.equal(await cache.read('other','one'),null);assert.equal(reads,4);
});
test('avatar changes and same-account relock invalidate in-flight and cached images',async()=>{
 const releases=[];let active=true;
 const cache=mod.createAvatarSnapshotCache({current:()=>active,read:()=>new Promise(r=>releases.push(r))});
 const old=cache.read('a','one');await Promise.resolve();assert.equal(cache.peek('a','one'),undefined);cache.clear();releases.shift()('old');assert.equal(await old,null);assert.equal(cache.peek('a','one'),undefined);
 const fresh=cache.read('a','one');await Promise.resolve();releases.shift()('new');assert.equal(await fresh,'new');
 cache.clear();const locked=cache.read('a','one');await Promise.resolve();active=false;releases.shift()('private');assert.equal(await locked,null);
});
test('failed avatar storage reads are retried instead of cached as missing',async()=>{
 let reads=0;const cache=mod.createAvatarSnapshotCache({current:()=>true,read:async()=>{if(++reads===1)throw Error('disk');return 'image';}});
 await assert.rejects(cache.read('a','one'),/disk/);assert.equal(await cache.read('a','one'),'image');
});

test('a large avatar request keeps every in-flight read valid while bounding the completed cache',async()=>{
 const releases=new Map();let reads=0;
 const cache=mod.createAvatarSnapshotCache({current:()=>true,read:(_,peer)=>{reads++;return new Promise(resolve=>releases.set(peer,resolve));}},2);
 const batch=['one','two','three','four'].map(peer=>cache.read('owner',peer));
 assert.equal(cache.read('owner','one'),batch[0]);
 await Promise.resolve();
 for(const [peer,release] of releases)release(peer);
 assert.deepEqual(await Promise.all(batch),['one','two','three','four']);
 assert.equal(reads,4);
 assert.equal(cache.peek('owner','one'),undefined);
 assert.equal(cache.peek('owner','four'),'four');
});
