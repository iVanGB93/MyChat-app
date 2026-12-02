const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),ts=require('typescript');
function fixture(){
 const rows=new Map(),staged=new Map(),removed=[];let seq=0,fail=false;const groupMessages=[],feedback=[];const status={account:'owner',state:'unlocked'};
 const out={},deps=name=>{
  if(name==='./rootAttachmentSelections')return out;
  if(name==='./attachmentSelectionLimits')return {ATTACHMENT_BATCH_LIMIT:24};
  if(name.includes('async-storage'))return {default:{getItem:async k=>rows.get(k),setItem:async(k,v)=>rows.set(k,v)}};
  if(name.includes('axonic-nearby'))return {default:{identityRandomBytes:async()=>String(++seq).padStart(64,'0')}};
  if(name==='./attachmentChanges')return {attachmentChanged(){}};
  if(name==='./rootGroups')return {validGroupContext:()=>true};
  if(name==='./rootMessageFeedback')return {publishRootMessageFeedback:event=>feedback.push(event)};
  if(name==='./localRootChat')return {subscribeRootChatCommitted:()=>()=>{},localRootChat:()=>({groupSnapshot:async()=>({messages:groupMessages}),messageIdSnapshot:async()=>({messages:groupMessages})})};
  if(name==='./rootGroupActions')return {validGroupReply:r=>!!r&&/^[a-f0-9]{64}$/.test(r.id)&&['owner','peer','other'].includes(r.author),groupReplyAvailable:(state,owner,group,reply)=>state.messages.some(m=>m.group?.id===group&&m.group.messageId===reply.id&&m.peer===reply.author)};
  if(name==='./localAccount')return {localAccount:{status:()=>status,subscribe:()=>()=>{}}};
  if(name==='./attachmentTiming')return {createAttachmentTiming:()=>({snapshot:()=>({})})};
  if(name==='./attachmentPolicy')return require('./helpers/attachment.cjs').load('attachmentPolicy');
  if(name==='./attachmentSchedule')return require('./helpers/attachment.cjs').load('attachmentSchedule');
  if(name==='./identityRecordStore')return {createMobileIdentityRecordStore:()=>({})};
  if(name==='./mobileAttachmentJobs')return {createMobileAttachmentJobs:()=>({})};
  if(name==='./attachmentTransfer')return {createAttachmentTransfer:()=>({stop(){}})};
  if(name==='./rootMediaExport')return {startRootMediaExport:()=>({stop(){}})};
  if(name==='../workPump')return {createWorkPump:()=>({wake(){},stop(){}})};
  if(name==='../../modules/storage/chatStore')return {subscribeOwnChatWrites:()=>()=>{}};
  if(name==='./identityProtocol')return {validAccountId:p=>['owner','peer','other'].includes(p)||/^member[0-8]$/.test(p)};
  if(name==='./rootAttachmentFiles')return {restageRootAttachmentSource:(owner,id,previous,shared)=>{staged.set(shared??id,'file://retained-'+previous);},stageRootAttachmentSource:(owner,id,uri,shared)=>{if(fail&&uri==='file://two')throw Error('Disk full');staged.set(shared??id,uri);},removeRootAttachmentSource:(owner,id)=>{removed.push(id);staged.delete(id);}};
  return {};
 };
 for(const file of ['rootAttachmentSelections','rootAttachmentRuntime'])new Function('require','exports','setTimeout','clearTimeout',ts.transpileModule(fs.readFileSync('src/services/identity/'+file+'.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(deps,out,()=>0,()=>{});
 return {out,rows,staged,status,groupMessages,feedback,fail:()=>fail=true,items:[{uri:'file://one',name:'One',mime:'image/jpeg',caption:'First'},{uri:'file://two',name:'Two',mime:'image/png'}]};
}
for(const version of [1,2])test(`diagnostic v${version} queues once and retries its exact stable ID`,async()=>{
 const f=fixture(),id='a'.repeat(64),name=f.out.diagnosticAttachmentName(id,version);
 assert.equal(f.out.diagnosticAttachmentName(id),`axonic-diagnostic-v2-${id}.json`);
 for(let i=0;i<2;i++)assert.equal(await f.out.queueRootAttachmentSource('peer','file://report',name,'application/json','owner',undefined,'Report',id),id);
 assert.equal((await f.out.selections('owner')).length,1);assert.equal(f.staged.size,1);
 await assert.rejects(f.out.queueRootAttachmentSource('other','file://report',name,'application/json','owner',undefined,'Report',id),/conflict/);
});
test('four pending attachments do not block a voice message or a diagnostic report',async()=>{
 const f=fixture();
 for(let i=0;i<4;i++)await f.out.queueRootAttachmentSource('peer',`file://photo-${i}`,'Photo','image/jpeg','owner');
 await f.out.changeSelections('owner',rows=>{rows[0].failed=true;rows[1].reason='identity';});
 const previous=await f.out.selections('owner');
 const voiceId=await f.out.queueRootAttachmentSource('peer','file://voice','Voice message.m4a','audio/mp4','owner');
 const reportId='a'.repeat(64);
 await f.out.queueRootAttachmentSource('peer','file://report',f.out.diagnosticAttachmentName(reportId),'application/json','owner',undefined,'Report',reportId);
 const rows=await f.out.selections('owner');
 assert.deepEqual(rows.slice(0,4),previous);
 assert.deepEqual(rows.slice(4).map(row=>row.id),[voiceId,reportId]);
 assert.equal(f.staged.size,6);
});
test('diagnostic reports have reserved queue space and retry by ID even at capacity',async()=>{
 const f=fixture();
 const queueRegular=()=>f.out.queueRootAttachmentSource('peer','file://photo','Photo','image/jpeg','owner');
 const queueReport=id=>f.out.queueRootAttachmentSource('peer','file://report',f.out.diagnosticAttachmentName(id),'application/json','owner',undefined,'Report',id);
 const first='a'.repeat(64),second='b'.repeat(64);
 for(let i=0;i<128;i++)await queueRegular();
 await assert.rejects(queueRegular(),/Finish or remove a pending attachment/);
 assert.equal(await queueReport(first),first);
 assert.equal(await queueReport(second),second);
 assert.equal(await queueReport(first),first);
 await assert.rejects(queueReport('c'.repeat(64)),/Finish or remove a pending attachment/);
 const rows=await f.out.selections('owner');
 assert.deepEqual(rows.filter(f.out.isDiagnosticSelection).map(row=>row.id),[first,second]);
 assert.equal(rows.length,130);
 assert.equal(f.staged.size,130);
});
test('diagnostic naming rejects a different ID, version, MIME or path before staging',async()=>{
 for(const [name,mime] of [[`axonic-diagnostic-v2-${'b'.repeat(64)}.json`,'application/json'],[`axonic-diagnostic-v3-${'a'.repeat(64)}.json`,'application/json'],[`axonic-diagnostic-v2-${'a'.repeat(64)}.json`,'text/plain'],['../report.json','application/json']]){
  const f=fixture();await assert.rejects(f.out.queueRootAttachmentSource('peer','file://report',name,mime,'owner',undefined,'Report','a'.repeat(64)),/Invalid diagnostic attachment/);assert.equal(f.staged.size,0);assert.equal(f.rows.size,0);
 }
});
test('reviewed batch commits all selections together and preserves captions',async()=>{
 const f=fixture();await f.out.queueRootAttachmentBatch({owner:'owner',peer:'peer',items:f.items});
 const rows=JSON.parse([...f.rows.values()][0]);assert.equal(rows.length,2);assert.equal(rows[0].caption,'First');assert.equal(f.staged.size,2);
});

test('a 24-file group batch counts shared files once and preserves every recipient',async()=>{
 const f=fixture(),peers=Array.from({length:9},(_,i)=>'member'+i);
 const items=Array.from({length:24},(_,i)=>({uri:'file://photo-'+i,name:'Photo',mime:'image/jpeg'}));
 const audience={owner:'owner',peers,group:{id:'g',revision:1}};
 await f.out.queueRootAttachmentBatch({owner:'owner',peer:'',items,audience});
 const rows=await f.out.selections('owner');
 assert.equal(rows.length,216);
 assert.equal(f.staged.size,24);
 assert.equal(new Set(rows.map(r=>r.shared.id)).size,24);
 for(const peer of peers)assert.equal(rows.filter(r=>r.peer===peer).length,24);
 await assert.rejects(f.out.queueRootAttachmentBatch({owner:'owner',peer:'',items:[...items,items[0]],audience}),/Too many attachments/);
 assert.deepEqual(await f.out.selections('owner'),rows);
});
test('group preparation shares one source per item even with offline recipients and no custodian',async()=>{
 for(const capable of [[],['peer','relay'],['peer','other'],['peer','other','relay']]){
  const f=fixture(),runtime=f.out.startRootAttachmentRuntime({peers:()=>capable,sharedPeers:()=>capable,request:async()=>null});
  try{await f.out.queueRootAttachmentBatch({owner:'owner',peer:'',items:f.items,audience:{owner:'owner',peers:['peer','other'],group:{id:'g',revision:1}}});
   const rows=JSON.parse([...f.rows.values()][0]);
   {assert(rows.every(r=>r.shared));assert.equal(rows[0].shared.id,rows[1].shared.id);assert.notEqual(rows[0].shared.id,rows[2].shared.id);assert.deepEqual(rows.map(r=>r.shared.slot),[0,1,0,1]);}
   assert.equal(f.staged.size,2,'two media sources, not four recipient copies');
  }finally{runtime.stop();}
 }
});
test('later staging failure rolls back every file and publishes no partial batch',async()=>{
 const f=fixture();f.fail();await assert.rejects(f.out.queueRootAttachmentBatch({owner:'owner',peer:'peer',items:f.items}),/Disk full/);assert.equal(f.staged.size,0);assert.equal(f.rows.size,0);
});
test('each group item has a distinct shared message ID and independent per-recipient transfers',async()=>{
 const f=fixture();await f.out.queueRootAttachmentBatch({owner:'owner',peer:'',items:f.items,audience:{owner:'owner',peers:['peer','other'],group:{id:'g',revision:1}}});
 const rows=JSON.parse([...f.rows.values()][0]);assert.equal(rows.length,4);assert.equal(new Set(rows.map(r=>r.id)).size,4);assert.equal(rows[0].group.messageId,rows[1].group.messageId);assert.notEqual(rows[0].group.messageId,rows[2].group.messageId);
});
test('empty audience and account replacement cannot stage files',async()=>{
 for(const changed of [false,true]){const f=fixture();if(changed)f.status.account='other';await assert.rejects(f.out.queueRootAttachmentBatch({owner:'owner',peer:'peer',items:f.items,...(!changed?{audience:{owner:'owner',peers:[],group:{}}}:{})}));assert.equal(f.staged.size,0);}
});

test('reviewed group media and voice staging preserve a third-member quote for every recipient',async()=>{
 const f=fixture(),reply={id:'a'.repeat(64),author:'other'},audience={owner:'owner',peers:['peer','other'],group:{id:'g',revision:1,messageId:'b'.repeat(64)},reply};
 f.groupMessages.push({peer:'other',group:{id:'g',messageId:reply.id}});
 await f.out.queueRootAttachmentBatch({owner:'owner',peer:'',items:f.items,audience,reply});
 let rows=JSON.parse([...f.rows.values()][0]);assert.equal(rows.length,4);assert(rows.every(row=>JSON.stringify(row.reply)===JSON.stringify(reply)));assert.equal(f.feedback.length,1);
 const voice=fixture();voice.groupMessages.push(...f.groupMessages);await voice.out.queueRootGroupAttachmentSource(audience,'file://voice','Voice message.m4a','audio/mp4');
 rows=JSON.parse([...voice.rows.values()][0]);assert.equal(rows.length,2);assert(rows.every(row=>row.reply.author==='other'&&row.group.messageId==='b'.repeat(64)));assert.equal(voice.feedback.length,1);
});
test('an unavailable group quote fails before any batch file is staged',async()=>{
 const f=fixture();await assert.rejects(f.out.queueRootAttachmentBatch({owner:'owner',peer:'',items:f.items,audience:{owner:'owner',peers:['peer'],group:{id:'g',revision:1}},reply:{id:'a'.repeat(64),author:'other'}}),/Original/);assert.equal(f.staged.size,0);assert.equal(f.feedback.length,0);
});

test('group preparation displays one row per photo and retries/removes the whole failed selection',async()=>{
 const f=fixture();await f.out.queueRootAttachmentBatch({owner:'owner',peer:'',items:f.items,audience:{owner:'owner',peers:['peer','other'],group:{id:'g',revision:1}}});
 let rows=JSON.parse([...f.rows.values()][0]);rows[1].failed=true;f.rows.set([...f.rows.keys()][0],JSON.stringify(rows));
 let visible=f.out.groupAttachmentSelections(rows);assert.equal(visible.length,2);assert.equal(visible[0].failed,true);assert.equal(rows[0].failed,false,'projection does not mutate durable rows');
 await f.out.retryRootAttachmentSelection(visible[0].id);rows=JSON.parse([...f.rows.values()][0]);assert(rows.every(r=>!r.failed));
 rows[1].failed=true;f.rows.set([...f.rows.keys()][0],JSON.stringify(rows));await f.out.removeRootAttachmentSelection(visible[0].id);
 rows=JSON.parse([...f.rows.values()][0]);assert.equal(rows.length,2);assert(rows.every(r=>r.group.messageId===visible[1].group.messageId));
});

test('caption retry creates fresh grants and preserves the old source and quote',async()=>{
 const f=fixture(),group={id:'a'.repeat(64),revision:2,messageId:'b'.repeat(64)};
 await f.out.queueRootAttachmentBatch({owner:'owner',peer:'peer',audience:{owner:'owner',peers:['peer','other'],group},items:[f.items[0]]});
 await f.out.changeSelections('owner',rows=>{for(const r of rows){r.failed=true;r.reason='caption';}});
 const before=await f.out.selections('owner');await f.out.retryRootAttachmentCaption(before[0].id,'Short');
 const after=await f.out.selections('owner');assert.equal(after.length,2);
 assert(after.every(r=>r.caption==='Short'&&!r.failed&&!r.reason&&!before.some(b=>b.id===r.id)));
 assert.equal(after[0].shared.id,after[1].shared.id);assert.notEqual(after[0].shared.id,before[0].shared.id);
 assert.equal(after[0].group.messageId,after[1].group.messageId);assert.notEqual(after[0].group.messageId,before[0].group.messageId);
 assert(f.staged.has(before[0].shared.id),'original staged source survives until durable replacement is known');
 await assert.rejects(f.out.retryRootAttachmentCaption(after[0].id,'Again'),/no longer/);
});
