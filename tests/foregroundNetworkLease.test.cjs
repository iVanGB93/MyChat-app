const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),ts=require('typescript');
const exports_={};new Function('exports',ts.transpileModule(fs.readFileSync('src/services/foregroundNetworkLease.ts','utf8'),{compilerOptions:{module:1}}).outputText)(exports_);
const create=exports_.createForegroundNetworkLease;
test('background UI releases only its lease; foreground acquires a fresh lease',()=>{let starts=0,stops=0,resumes=0;const ui=create(()=>{starts++;return {stop(){stops++;},resume(){resumes++;}};});ui.activity(false);assert.equal(starts,0);ui.activity(true);ui.activity(true);assert.equal(starts,1);assert.equal(resumes,1);ui.activity(false);assert.equal(stops,1);ui.activity(true);assert.equal(starts,2);ui.stop();ui.activity(true);assert.equal(stops,2);assert.equal(starts,2);});
test('active call retains runtime in background and terminal event releases it',()=>{let stops=0;const ui=create(()=>({stop(){stops++;},resume(){}}));ui.activity(true);ui.call(true);ui.activity(false);assert.equal(stops,0);ui.call(false);assert.equal(stops,1);ui.call(false);assert.equal(stops,1);});
test('release preserves separately held notification recovery lease',()=>{let refs=1,destroyed=0;const ui=create(()=>{refs++;return {resume(){},stop(){if(--refs===0)destroyed++;}};});ui.activity(true);ui.activity(false);assert.equal(refs,1);assert.equal(destroyed,0);});
test('synchronous call callbacks during stop do not recurse or double-release',()=>{let stops=0,ui;ui=create(()=>({resume(){},stop(){stops++;ui.call(false);}}));ui.activity(true);ui.activity(false);assert.equal(stops,1);});
test('background transition during acquisition releases the newly acquired lease',()=>{let stops=0,ui;ui=create(()=>{ui.activity(false);return {resume(){},stop(){stops++;}};});ui.activity(true);assert.equal(stops,1);});
test('the system picker retains the connection until the foreground lease returns',async()=>{
 let refs=0,closes=0,complete,foreground,removals=0;
 const start=()=>{refs++;return {resume(){},stop(){if(--refs===0)closes++;}};};
 const ui=create(start);ui.activity(true);
 const result=exports_.withPickerNetworkLease(start,()=>new Promise(resolve=>{complete=resolve;}),release=>{
  foreground=release;return ()=>{removals++;};
 });
 ui.activity(false);assert.equal(refs,1);
 complete({canceled:true});assert.deepEqual(await result,{canceled:true});assert.equal(refs,1);
 ui.activity(true);foreground();foreground();assert.equal(refs,1);assert.equal(closes,0);assert.equal(removals,1);
 ui.activity(false);assert.equal(closes,1);
});
test('a picker error releases its lease immediately when the app is active',async()=>{
 let stops=0;
 await assert.rejects(exports_.withPickerNetworkLease(()=>({stop(){stops++;}}),async()=>{throw Error('picker unavailable');},release=>{release();return ()=>{};}),/picker unavailable/);
 assert.equal(stops,1);
});
