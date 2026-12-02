import {recoveryPolicy,reserveRecoveryPoll} from './recoveryPolicy.ts';
import { createIntroductionService, verifyIntroductions, type IntroductionHooks } from './identityIntroductions.ts';
import { createIdentityExchange } from './identityExchange.ts';
import { createAxonTestMessages, createAxonNormalMessages, type TestMessageHandler } from './axonTestMessages.ts';
import { bytesToHex } from '@noble/hashes/utils.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { authenticateIdentityPeer, type IdentityPeer } from './identityClient.ts';
import { signIdentityRequest, type IdentityRecordStore } from './identityAdmission.ts';
import { validAccountId, publicDevice, type IdentityRecord } from './identityProtocol.ts';
import type { NeuronLink } from './neuronConnections.ts';
import { verifyCallControl } from './callControlProtocol.ts';
import { verifyCallControlReceipt } from './callControlDelivery.ts';
import { verifyCallMediaSignal, CALL_MEDIA_MAX_BYTES } from './callMediaProtocol.ts';
import {ATTACHMENT_BULK_FRAME_BYTES,ATTACHMENT_STREAM_FRAME_BYTES,isAttachmentUploadBatchRequest} from './attachmentBatch.ts';
import {createRelayBlockStream,RelayBlockStreamTimeout,RELAY_BLOCK_IDLE_MS} from './relayBlockStream.ts';

export const AXON_FRAME_BYTES = 20_000;
export const AXON_BLOCK_PROTOCOL = 5;
export type AxonRelease = {kind:'phone'|'aon';version:string;build?:string};
function announcedRelease(value:unknown):AxonRelease|null{
  if(!value||typeof value!=='object')return null;
  const {kind,version,build}=value as Partial<AxonRelease>;
  if((kind!=='phone'&&kind!=='aon')||typeof version!=='string'||!/^[0-9][0-9A-Za-z.+-]{0,31}$/.test(version))return null;
  const validBuild=typeof build==='string'&&(kind==='phone'?/^\d{1,10}$/:/^[0-9a-f]{12}$/).test(build);
  return {kind,version,...(validBuild?{build}:{})};
}
// Bidirectional call polling (40/min), custody polling (24/min), renewal
// (12/min), and introductions (8/min) already exceed the handshake budget.
export const AXON_CONTROL_FRAMES_PER_MINUTE = 256;
export interface AxonWire {
  /** Local transport allowance, never a peer-advertised timeout. */
  setupTimeoutMs?: number;
  attachments?: boolean;
  mediaLane?: boolean;
  bulkAttachments?: boolean;
  blockStreams?:boolean;
  wss?:boolean;
  preferredAttachmentBatchChunks?:32;
  smallAttachmentBatches?: boolean;
  smallAttachmentWindow?: 4;
  enableBulkAttachments?(blockStreams?:boolean):void;
  enableMediaLane?(): void;
  enableAttachments?(): void;
  sendBinary?(raw:Uint8Array):void;
  listenBinary?(message:(raw:Uint8Array)=>void):()=>void;
  send(raw: string): void;
  close(reason?: string): void;
  listen(message: (raw: string) => void, closed: () => void): () => void;
}
/** Symmetric, connection-bound identity/liveness protocol. Optional introductions and opt-in test messages.
 * Caller supplies a NEW secure instance nonce for EACH socket and calls tick() every second.
 * The wire adapter must bound inbound frames before buffering and outbound queued bytes.
 * Stop before locking/replacing keys. Authentication does not imply conversation access.
 */
export function createPersistentAxon(d: {
  record: IdentityRecord; history?: IdentityRecord[]; signingSeed: Uint8Array; instance: Uint8Array; store: IdentityRecordStore;
  release?: AxonRelease;
  onAttachment?:((raw:string,peer:IdentityPeer)=>Promise<string>) & {uploadBatch?:boolean;streams?:boolean;wssBinary?:(raw:Uint8Array,peer:IdentityPeer)=>boolean;wssStream?:(raw:string,peer:IdentityPeer)=>boolean};
  onPush?: ((raw: string, peer: IdentityPeer) => Promise<string>) & {gateway?:boolean};
  onCallMediaRelay?(raw: string, peer: IdentityPeer): Promise<boolean>;
  onRelayedCallMedia?(raw: string, peer: IdentityPeer): Promise<boolean>;
  onCallRelay?(raw: string, peer: IdentityPeer): Promise<string>;
  onCallControl?(raw: string, peer: IdentityPeer): Promise<string | null>;
  onCallMedia?(raw: string, peer: IdentityPeer, localInstance: string): Promise<boolean>;
  onDirectory?(raw: string, peer: IdentityPeer): Promise<string>;
  onCustody?: ((raw: string, peer: IdentityPeer) => Promise<string>) & {groupCustody?:boolean;custodyEvents?:boolean;callInboxEvents?:boolean};
  onSignal?(raw: string, peer: IdentityPeer): Promise<boolean>;
  /** A signaling relay need not implement a local RTC endpoint. */
  rtcEndpoint?: boolean;
  testMessages?: { encryptionSeed: Uint8Array; received: TestMessageHandler };
  chatMessages?: { encryptionSeed: Uint8Array; received: TestMessageHandler };
  expectedAccount?: string; introductions?: IntroductionHooks; wire: AxonWire; now(): number; current(): boolean;
  random(size: number): Promise<Uint8Array>; onClosed(): void;
}) {
  let stopped = false, closeReason: string | null = null, remote: string | null = null, peer: IdentityPeer | null = null;
  let deferredFrames: string[] = [], deferredBytes = 0;
  let peerMessageTimestamps=false,peerProfileUpdates=false,peerProfileOffers=false;
  let peerSharedAttachments=false,peerAttachments=false,peerAttachmentStreams=false,attachmentFrames=0,attachmentNext=0,peerMediaLane=false;
  let peerWssStreams=false,wssFrames=0,wssWindow=0;
  let peerRelayStreams=false;
  let peerRelease:AxonRelease|null=null,peerBlockProtocol:number|null=null;
  const localBlockProtocol=d.wire.blockStreams&&d.onAttachment?AXON_BLOCK_PROTOCOL:null;
  const release=announcedRelease(d.release);
  let mediaInbound=0,mediaWaiting=0,mediaWindow=1,mediaSuccesses=0;
  let lastMediaAt=-Infinity;
  let peerBulk=false,peerBlockStreams=false,peerUploadBatch=false,bulkInbound=0,bulkFrames=0,bulkBytes=0;
  let smallBatches=false,smallWindow=2;
  const bulkFrameLimit=()=>smallBatches?AXON_FRAME_BYTES:peerBlockStreams?ATTACHMENT_STREAM_FRAME_BYTES:ATTACHMENT_BULK_FRAME_BYTES;
  const smallRequest=(raw:string)=>{try{const r=JSON.parse(raw);return r.operation==='direct-get-batch'&&Number.isSafeInteger(r.count)&&r.count>=1&&r.count<=3;}catch{return false;}};
  let bulkWaiting=0,bulkNext=0;
  // Small RTC batches fit the negotiated two/four-request inbound limit. Start them together
  // instead of forcing the second slot through a mobile timer; keep 200/sec.
  let smallBatchCredits=2,smallBatchCreditAt=d.now();
  function bulkRateReady(){
    if(peerBlockStreams)return true; // Authenticated AoNs use bounded outstanding requests and socket backpressure, not a speed cap.
    if(!smallBatches)return d.now()>=bulkNext;
    const now=d.now();
    if(now>smallBatchCreditAt){smallBatchCredits=Math.min(smallWindow,smallBatchCredits+(now-smallBatchCreditAt)/5);smallBatchCreditAt=now;}
    return smallBatchCredits>=1;
  }
  // Four bounded burst credits, replenished at the existing 200 requests/sec.
  // Mobile timers may run at frame cadence; spacing every request by a timer
  // unnecessarily serializes a negotiated window even on a fast local link.
  let mediaCredits=4,mediaCreditAt=d.now();
  function mediaRateReady(){
    const now=d.now();
    if(now>mediaCreditAt){mediaCredits=Math.min(4,mediaCredits+(now-mediaCreditAt)/5);mediaCreditAt=now;}
    return mediaCredits>=1;
  }
  const mediaPending=new Map<number,{bulk?:boolean;until:number;started:number;resolve(raw:string):void;reject(error:Error):void;timer:ReturnType<typeof setTimeout>}>();
  // A single slow attachment must not tear down an otherwise authenticated axon.
  // Retain only bounded, short-lived IDs so its late reply cannot match a new request.
  const timedOutMedia=new Map<number,{bulk:boolean;until:number}>();let consecutiveMediaTimeouts=0;
  function expireMedia(id:number){
    const task=mediaPending.get(id);if(!task)return;
    mediaPending.delete(id);clearTimeout(task.timer);
    for(const [key,value] of timedOutMedia)if(value.until<=d.now())timedOutMedia.delete(key);
    if(timedOutMedia.size>=16)timedOutMedia.delete(timedOutMedia.keys().next().value!);
    timedOutMedia.set(id,{bulk:!!task.bulk,until:d.now()+30000});
    mediaWindow=Math.max(1,Math.floor(mediaWindow/2));mediaSuccesses=0;
    quality.failures++;quality.updatedAt=d.now();
    task.reject(Error('Attachment request timed out'));
    if(++consecutiveMediaTimeouts>=3)stop('repeated-media-timeout');
  }
  function checkMediaDeadline(id:number){
    const task=mediaPending.get(id);if(!task)return;
    const remaining=task.until-d.now();
    if(remaining>0){task.timer=setTimeout(()=>checkMediaDeadline(id),remaining);return;}
    expireMedia(id);
  }
  let peerPushGateway = false, peerPush = false, peerRelay = false, peerMediaRelay = false, peerMediaForward = false;
  let peerCalls = false;
  let peerMedia = false;
  let peerTests = false, peerDirectory = false, peerCustody = false, peerGroupCustody = false, peerCustodyEvents = false, peerCallInboxEvents = false, peerChat = false;
  const chat = d.chatMessages ? createAxonNormalMessages({
    local: { account: d.record.account, device: publicDevice(d.signingSeed, d.chatMessages.encryptionSeed).id, instance: bytesToHex(d.instance) },
    encryptionSeed: d.chatMessages.encryptionSeed, peer: () => peer, store: d.store, now: d.now, random: d.random,
    current: () => !stopped && peerChat && d.current(), received: d.chatMessages.received,
    send: body => send({ version: 1, kind: 'chat-message', body }),
  }) : null;
  const tests = d.testMessages ? createAxonTestMessages({
    local: { account: d.record.account, device: publicDevice(d.signingSeed, d.testMessages.encryptionSeed).id, instance: bytesToHex(d.instance) },
    encryptionSeed: d.testMessages.encryptionSeed, peer: () => peer, store: d.store, now: d.now, random: d.random,
    current: () => !stopped && peerTests && d.current(), received: d.testMessages.received,
    send: body => send({ version: 1, kind: 'test-message', body }),
  }) : null;
  let peerSignals = false, signalQueued = 0, signalWindow = d.now(), signalCount = 0;
  let peerRtcEndpoint:boolean|undefined;
  let signalTail:Promise<unknown>=Promise.resolve();
  let peerIntroductions = false, introducing = false, introduceAt = d.now() + 5000;
  const scheduleListeners=new Set<()=>void>();
  const qualityListeners=new Set<()=>void>();
  const scheduleChanged=()=>{for(const listener of scheduleListeners)try{listener();}catch{}};
  let authenticating = false, renewalAt = 0, inboundBusy = false, sequence = 0;
  let custodyWaiting = 0, pushWaiting = 0, attachmentWaiting = 0;
  let callWaiting=0,callBurst=0;
  // Two bounded urgent reservations, independent of recovery/push capacity.
  // After two call exchanges, a waiting background reservation gets a turn.
  const callPriority=()=>callWaiting>0&&(callBurst<2||custodyWaiting===0);
  const callMustYield=()=>callBurst>=2&&custodyWaiting>0;
  let attachmentTail:Promise<unknown>=Promise.resolve();
  let windowAt = d.now(), frames = 0, custodyFrames=0;
  const traffic: Record<string, number> = {};
  let chatReceiveTail:Promise<unknown>=Promise.resolve(),chatQueued=0;
  const queuedChatBodies=new Set<string>();
  const started = d.now();
  // Local observations only: never serialized onto the wire.
  const quality={samples:0,responseMs:0,mediaSamples:0,mediaResponseMs:0,mediaBytesPerSecond:0,failures:0,updatedAt:0};
  // Bounded local diagnostics; never included in protocol frames.
  const requestTimings:Record<string,{samples:number;meanMs:number;maxMs:number}>={};
  function observeRequest(name:string,start:number){
    const elapsed=Math.max(0,d.now()-start),row=requestTimings[name];
    if(row){row.meanMs+=(elapsed-row.meanMs)/++row.samples;row.maxMs=Math.max(row.maxMs,elapsed);}
    else requestTimings[name]={samples:1,meanMs:elapsed,maxMs:elapsed};
  }
  function observeResponse(start:number,media:boolean,bytes=0){
    const elapsed=Math.max(1,d.now()-start);quality.updatedAt=d.now();
    if(media){quality.mediaResponseMs=quality.mediaSamples?quality.mediaResponseMs*.8+elapsed*.2:elapsed;quality.mediaSamples++;if(bytes>=4096)quality.mediaBytesPerSecond=quality.mediaBytesPerSecond?quality.mediaBytesPerSecond*.8+(bytes*1000/elapsed)*.2:bytes*1000/elapsed;}
    else {quality.responseMs=quality.samples?quality.responseMs*.8+elapsed*.2:elapsed;quality.samples++;}
    for(const listener of qualityListeners)try{listener();}catch{}
  }
  let pending: { started:number; until:number; operation:string; id: number; resolve(raw: string): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> } | null = null;
  let resolveReady!: (link: NeuronLink) => void, rejectReady!: (error: Error) => void;
  const ready = new Promise<NeuronLink>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  // Consumers may attach after opening; avoid a transient unhandled rejection on early close.
  void ready.catch(() => {});
  const service = createIdentityExchange({ ...d, current: () => !stopped && d.current() });
  const introduce = d.introductions ? createIntroductionService({ ...d, peer: () => peer,
    current: () => !stopped && d.current(), list: d.introductions.list }) : null;
  // tick() is also driven by the native background wake clock on mobile.
  const sleepers=new Set<{until:number;ready?:()=>boolean;finish():void}>();
  // Wake only eligible waiters; predicates retain rate limits and priority.
  function notifyWaiters(){for(const entry of [...sleepers])if(entry.ready?.())entry.finish();}
  function wait(ms:number,ready?:()=>boolean){return new Promise<void>(resolve=>{
    const entry={until:d.now()+ms,ready,finish(){clearTimeout(timer);sleepers.delete(entry);resolve();}};
    const timer=setTimeout(entry.finish,ms);sleepers.add(entry);
  });}
  let unsubscribe = () => {};let unsubscribeBinary=()=>{};let unsubscribeRecords=()=>{};let peerWssBinary=false;
  const relayStreams=createRelayBlockStream({
    current:()=>!stopped&&d.current()&&peerRelayStreams&&!!peer&&peer.expiresAt>d.now(),
    admit:(direction,id)=>direction==='bulk-response'?mediaPending.get(id)?.bulk===true||!!timedOutMedia.get(id)?.bulk&&timedOutMedia.get(id)!.until>d.now():!!d.onAttachment?.uploadBatch&&mediaInbound<4&&bulkInbound<2,
    requestProgress:id=>{
      const task=mediaPending.get(id),now=d.now();
      if(task?.bulk&&now<task.until)task.until=now+RELAY_BLOCK_IDLE_MS;
    },
    send,deliver:frame=>receive(JSON.stringify(frame)),
  });
  async function sendBulk(frame:{version:number;kind:string;id:number;body:string}){
    if(peerRelayStreams&&await relayStreams.transmit(frame))return;
    send(frame);
  }
  function stop(reason = 'session-stopped') {
    if (stopped) return;
    closeReason = reason;
    if(reason.startsWith('exchange-timeout:')){quality.failures++;quality.updatedAt=d.now();}
    stopped = true;
    try { unsubscribeRecords(); } catch { /* Continue session cleanup. */ }
    relayStreams.stop();
    deferredFrames=[];deferredBytes=0;
    for(const sleeper of [...sleepers])sleeper.finish();
    for(const task of mediaPending.values()){clearTimeout(task.timer);task.reject(Error('Axon closed'));}mediaPending.clear();
    timedOutMedia.clear();
    tests?.stop();
    chat?.stop();
    try { unsubscribeBinary(); } catch {}
    try { unsubscribe(); } catch { /* Cleanup must continue even if an adapter fails. */ }
    if (pending) { clearTimeout(pending.timer); pending.reject(Error('Axon closed')); pending = null; }
    rejectReady(Error('Axon closed'));
    try { d.wire.close(reason); } catch { /* The session is already closed. */ }
    try { d.onClosed(); } catch { /* Observer failures cannot retain authentication. */ }
  }
  function send(frame: unknown) {
    if (stopped || !d.current()) throw Error('Axon unavailable');
    if((frame as {kind?:string}).kind==='hello'&&d.wire.wss&&d.onAttachment?.wssStream)Object.assign(frame as object,{wssStream:1,...(d.wire.sendBinary&&d.wire.listenBinary&&d.onAttachment.wssBinary?{wssBinary:2}:{})});
    if((frame as {kind?:string}).kind==='hello'&&d.wire.wss&&d.wire.blockStreams&&d.wire.bulkAttachments&&d.onAttachment)Object.assign(frame as object,{relayBlockStream:1});
    const raw = JSON.stringify(frame);
    const kind=(frame as {kind?:string}).kind;
    const bulk=kind==='bulk-response'||kind==='bulk-request'&&peerUploadBatch&&!smallBatches;
    if (new TextEncoder().encode(raw).length > (bulk&&peerBulk&&peer?bulkFrameLimit():AXON_FRAME_BYTES)) throw Error('Axon frame too large');
    d.wire.send(raw);
  }
  function exchange(operation: 'attachment' | 'describe' | 'authenticate' | 'introductions' | 'custody' | 'directory' | 'push' | 'call-control' | 'call-media' | 'call-relay' | 'call-media-relay' | 'call-media-forward', body: string): Promise<string> {
    if (pending || stopped) return Promise.reject(Error('Axon exchange unavailable'));
    callBurst=operation==='call-control'||operation==='call-media'?Math.min(2,callBurst+1):0;
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      // Give renewal and control traffic sharing an active media channel room
      // for mobile/SCTP stalls. Discovery can begin just before a transfer, so
      // it needs the same bounded grace even before the first media frame.
      // Never extend the proof or initial handshake.
      // Custody may wait for durable storage on a busy phone. A four-second
      // disk delay must not restart an otherwise usable LAN/media connection.
      const grace=peer&&(operation==='custody'||operation==='directory'||operation==='push'||operation==='describe'||operation==='authenticate'||operation==='introductions'||mediaPending.size>0||mediaInbound>0||d.now()-lastMediaAt<5000);
      const timeout=grace?Math.max(1,Math.min(15000,peer!.expiresAt-d.now())):
        operation === 'call-control' || operation === 'call-media' || operation === 'call-relay' || operation === 'call-media-relay' || operation === 'call-media-forward' ? 15000 : 4000;
      pending = { started:d.now(), operation, id, resolve, reject, until:d.now()+timeout, timer:setTimeout(() => stop('exchange-timeout:' + operation),timeout) };scheduleChanged();
      try { send({ version: 1, kind: 'request', id, operation, body }); }
      catch { stop(); }
    });
  }
  async function authenticate() {
    if (!remote || authenticating || introducing || pending || stopped) return;
    authenticating = true;
    try {
      let clockSkew = false;
      const result = await authenticateIdentityPeer({ localAccount: d.record.account, expectedAccount: remote,
        store: d.store, now: d.now, random: d.random, current: () => !stopped && d.current(), exchange,
        onClockSkew:()=>{clockSkew=true;},
        sign: async audience => signIdentityRequest(d.record, d.signingSeed, audience, 'authenticate', '', await d.random(32), d.now(), d.history) });
      if (!result || stopped || (peer && (peer.account !== result.account || peer.device !== result.device || peer.instance !== result.instance))) { stop(clockSkew?'authentication-clock-skew':'authentication-rejected'); return; }
      if (peer) peer.expiresAt = result.expiresAt;
      else {
        peer = { ...result };
        // Lift only the native transport ceiling after authentication. This
        // layer still enforces negotiated attachment support and both budgets.
        d.wire.enableAttachments?.();
        if(peerMediaLane)d.wire.enableMediaLane?.();
        if(peerBulk)d.wire.enableBulkAttachments?.(peerBlockStreams);
        resolveReady({ peer, close: stop });
      }
      renewalAt = d.now() + 20_000;
    } catch { stop('authentication-error'); }
    finally {
      authenticating = false; notifyWaiters();scheduleChanged();
      if(peer&&!stopped){const waiting=deferredFrames;deferredFrames=[];deferredBytes=0;for(const raw of waiting)void receive(raw);}
    }
  }
  async function discover() {
    const source = peer;
    if (!source || !d.introductions || !peerIntroductions || introducing || authenticating || pending || pushWaiting > 0 || callPriority() || stopped) return;
    introducing = true; introduceAt = d.now() + 15_000;
    try {
      const nonce = await d.random(32);
      if (stopped || !d.current() || source.expiresAt <= d.now()) return;
      const request = JSON.stringify(signIdentityRequest(d.record, d.signingSeed,
        { account: source.account, instance: source.instance }, 'lookup', 'introductions-v1', nonce, d.now(), d.history));
      const reply = await exchange('introductions', request);
      const record = await d.store.read(source.account);
      if (stopped || !d.current()) return;
      const peers = record ? verifyIntroductions(reply, request, source, record, d.now()) : null;
      if (!peers) { stop(); return; }
      d.introductions.received(peers);
    } catch { stop(); }
    // A stalled route can delay arrival of the first lookup. Measuring the
    // next interval from its start compresses arrivals after recovery and
    // trips the receiver's ten-second admission limit.
    finally { introducing = false; introduceAt = d.now() + 15_000; notifyWaiters();scheduleChanged(); }
  }
  async function receive(raw: string) {
    try {
      if (stopped) return;
      const maxBytes=peerBulk&&peer&&peer.expiresAt>d.now()?bulkFrameLimit():AXON_FRAME_BYTES;
      if (!d.current() || typeof raw !== 'string' || raw.length>maxBytes) { stop(); return; }
      const rawBytes=new TextEncoder().encode(raw).length;if(rawBytes>maxBytes){stop();return;}
      if (d.now() - windowAt >= 60_000) { windowAt = d.now(); frames = 0; custodyFrames=0; attachmentFrames=0;bulkFrames=0;bulkBytes=0; }
      const f = JSON.parse(raw);
      if(f.kind==='relay-block-stream'){
        if(!peerRelayStreams||!peer||peer.expiresAt<=d.now()||rawBytes>12000||!await relayStreams.receive(f))stop('invalid-relay-block-stream');
        else {traffic['relay-block-stream']=(traffic['relay-block-stream']??0)+1;lastMediaAt=d.now();}
        return;
      }
      if(f.kind==='wss-stream'){
        if(d.now()-wssWindow>=60000){wssWindow=d.now();wssFrames=0;}
        if(f.version!==1||Object.keys(f).sort().join(',')!=='body,kind,version'||!peerWssStreams||!peer||peer.expiresAt<=d.now()
          ||rawBytes>15000||typeof f.body!=='string'||++wssFrames>100000||!d.onAttachment?.wssStream?.(f.body,peer))stop('invalid-wss-stream');
        else {traffic['wss-stream']=(traffic['wss-stream']??0)+1;lastMediaAt=d.now();}
        return;
      }
      // The other side can finish its independent authentication while our
      // final durable identity read is still pending. Bound early application
      // traffic and process it only after our own verification succeeds.
      const application = ['signal','chat-message','test-message','media-request','bulk-request'].includes(f.kind)
        || f.kind==='request' && ['introductions','custody','directory','push','attachment','call-control','call-media','call-relay','call-media-relay','call-media-forward'].includes(f.operation);
      if(!peer&&remote&&authenticating&&f.version===1&&application){
        if(deferredFrames.length>=4||deferredBytes+rawBytes>40000){stop('early-traffic-limit');return;}
        deferredFrames.push(raw);deferredBytes+=rawBytes;return;
      }
      const bulk=f.kind==='bulk-request'||f.kind==='bulk-response';
      const upload=f.kind==='bulk-request'&&peerBulk&&!smallBatches&&d.onAttachment?.uploadBatch===true&&typeof f.body==='string'&&isAttachmentUploadBatchRequest(f.body);
      if(rawBytes>AXON_FRAME_BYTES&&f.kind!=='bulk-response'&&!upload){stop('oversized-control');return;}
      if(bulk&&(!peerBulk||!peer||peer.expiresAt<=d.now()||!peerBlockStreams&&(++bulkFrames>(smallBatches?28000:2048)||!smallBatches&&(bulkBytes+=rawBytes)>256*ATTACHMENT_BULK_FRAME_BYTES))){stop('invalid-bulk-frame');return;}
      // Fixed labels only: never retain payloads, identifiers, or untrusted keys.
      const operations = ['describe','authenticate','introductions','custody','directory','push','attachment','call-control','call-media','call-relay','call-media-relay','call-media-forward'];
      const operation = f.kind === 'response' ? pending?.operation : f.operation;
      const label = f.kind === 'request' || f.kind === 'response'
        ? `${f.kind}:${operations.includes(operation) ? operation : 'other'}`
        : ['hello','signal','chat-message','test-message','media-request','media-response','bulk-request','bulk-response'].includes(f.kind) ? f.kind : 'other';
      traffic[label] = (traffic[label] ?? 0) + 1;
      const media=peerMediaLane&&d.onAttachment&&peer&&peer.expiresAt>d.now()&&(bulk||f.kind==='media-request'||f.kind==='media-response');
      if(media)lastMediaAt=d.now();
      const attachment=media||peerAttachments&&d.onAttachment&&peer&&peer.expiresAt>d.now()&&((f.kind==='request'&&f.operation==='attachment')||(f.kind==='response'&&pending?.operation==='attachment'));
      const controlLimit = peer && peer.expiresAt > d.now() ? AXON_CONTROL_FRAMES_PER_MINUTE : 64;
      const custody=peer&&peer.expiresAt>d.now()&&peerCustody&&operation==='custody'&&(f.kind==='request'||f.kind==='response');
      // Recovery drains up to four envelopes per pass, with receipt/consume
      // exchanges. Keep its finite budget separate from calls and discovery.
      if(attachment?++attachmentFrames>(peerMediaLane?28000:3600):custody?++custodyFrames>4096:++frames>controlLimit){stop(attachment?'attachment-rate-limit':custody?'custody-rate-limit':'control-rate-limit');return;}
      if (f.version !== 1) { stop('invalid-version'); return; }
      // An authenticated peer may support a newer application frame. Ignore
      // bounded unknown kinds after accounting for traffic; do not reset every
      // other operation on the socket. Malformed/oversized frames still fail.
      if(peer&&peer.expiresAt>d.now()&&typeof f.kind==='string'&&f.kind.length>0&&f.kind.length<=64
        &&!['hello','signal','chat-message','test-message','request','response','media-request','media-response','bulk-request','bulk-response'].includes(f.kind))return;
      if (f.kind === 'hello') {
        if (remote || !validAccountId(f.account) || f.account === d.record.account || (d.expectedAccount && f.account !== d.expectedAccount)) { stop('invalid-hello'); return; }
        peerAttachments=f.attachments===1&&d.wire.attachments!==false;
        peerRtcEndpoint=f.rtcEndpoint===0?false:f.rtcEndpoint===1?true:undefined;
        peerAttachmentStreams=peerAttachments&&f.attachmentStreams===1;
        peerWssStreams=peerAttachments&&f.wssStream===1&&d.wire.wss===true&&!!d.onAttachment?.wssStream;
        peerWssBinary=peerWssStreams&&f.wssBinary===2&&!!d.wire.sendBinary&&!!d.wire.listenBinary&&!!d.onAttachment?.wssBinary;
        peerMessageTimestamps=f.messageTimestamps===1;peerProfileUpdates=f.profileUpdates===1;peerProfileOffers=f.profileOffers===1;
        peerSharedAttachments=peerAttachments&&f.sharedAttachments===2;
        peerMediaLane=peerAttachments&&f.mediaLane===1&&d.wire.mediaLane===true;
        peerBulk=peerMediaLane&&f.bulkAttachments===1&&d.wire.bulkAttachments===true;
        peerRelease=announcedRelease(f.release);
        peerBlockProtocol=Number.isSafeInteger(f.blockStreams)&&f.blockStreams>=1&&f.blockStreams<=255?f.blockStreams:null;
        peerBlockStreams=peerBulk&&localBlockProtocol!==null&&peerBlockProtocol===localBlockProtocol;
        peerRelayStreams=peerBlockStreams&&d.wire.wss===true&&f.relayBlockStream===1;
        smallBatches=!peerBulk&&peerMediaLane&&f.smallAttachmentBatches===1&&d.wire.smallAttachmentBatches===true;
        peerBulk ||= smallBatches;
        peerUploadBatch=peerBulk&&!smallBatches&&f.attachmentUploadBatch===1;
        smallWindow=smallBatches&&d.wire.smallAttachmentWindow===4&&f.smallAttachmentWindow===4?4:2;smallBatchCredits=smallWindow;
        peerRelay = f.callRelay === 1;peerMediaRelay=f.callMediaRelay===1;peerMediaForward=f.callMediaForward===1;
        peerPush = Array.isArray(f.features) && f.features.length <= 8 && f.features.includes('push-registration-v1');
        peerPushGateway = peerPush && f.pushGateway !== 0;
        peerMedia = Array.isArray(f.features) && f.features.length <= 8 && f.features.includes('call-control-v2');
        peerCalls = peerMedia || Array.isArray(f.features) && f.features.length <= 8 && f.features.includes('call-control-v1');
        peerSignals = Array.isArray(f.features) && f.features.length <= 8 && f.features.includes('rtc-signals-v1');
        peerDirectory = Array.isArray(f.features) && f.features.length <= 8 && f.features.includes('identity-directory-v1');
        peerGroupCustody = f.groupCustody===1;peerCustodyEvents=f.custodyEvents===1;peerCallInboxEvents=f.callInboxEvents===1;
        peerCustody = Array.isArray(f.features) && f.features.length <= 8 && f.features.includes('custody-v1');
        peerTests = Array.isArray(f.features) && f.features.length <= 8 && f.features.includes('test-messages-v2');
        peerChat = Array.isArray(f.features) && f.features.length <= 8 && f.features.includes('chat-text-v1');
        peerIntroductions = Array.isArray(f.features) && f.features.length <= 8 && f.features.includes('introductions-v1');
        remote = f.account; void authenticate(); return;
      }
      if (f.kind === 'signal') {
        if (!peer || peer.expiresAt <= d.now() || !peerSignals || !d.onSignal || typeof f.body !== 'string') { stop('invalid-signal'); return; }
        if (d.now() - signalWindow >= 60000) { signalWindow = d.now(); signalCount = 0; }
        if (++signalCount > 16) { stop('signal-rate-limit'); return; }
        // Independent offers/answers can arrive while a previous signed signal
        // waits for identity storage. That is normal traffic, not a broken wire.
        if(signalQueued>=4){stop('signal-queue-limit');return;}
        const source=peer;signalQueued++;
        const task=signalTail.then(()=>!stopped&&d.current()&&source.expiresAt>d.now()?d.onSignal!(f.body,source):false);
        signalTail=task.catch(()=>{});
        try { await task; } finally { signalQueued--; }
        return;
      }
      if (f.kind === 'test-message') {
        if (!tests || !peerTests || !peer || peer.expiresAt <= d.now() || !await tests.receive(f.body)) stop();
        return;
      }
      if (f.kind === 'chat-message') {
        if(!chat||!peerChat||!peer||peer.expiresAt<=d.now()||typeof f.body!=='string'||f.body.length>5000){stop('chat-message-unavailable');return;}
        // Socket callbacks overlap while durable insertion/key lookup awaits I/O.
        // Serialize normal encrypted messages and ACKs; keep admission bounded.
        // Duplicate retransmissions share the original durable receipt. Excess
        // work receives no ACK and can retry/fall back; storage pressure must
        // not destroy an otherwise authenticated connection. Global traffic
        // budgets still apply before this bounded admission check.
        if(queuedChatBodies.has(f.body)||chatQueued>=4)return;
        chatQueued++;queuedChatBodies.add(f.body);
        const task=chatReceiveTail.then(()=>!stopped&&d.current()?chat.receive(f.body):false);
        chatReceiveTail=task.catch(()=>{});
        try{if(!await task&&!stopped)stop('chat-message-rejected:'+chat.rejection());}
        finally{chatQueued--;queuedChatBodies.delete(f.body);}
        return;
      }
      if (!remote || !Number.isSafeInteger(f.id) || f.id < 1 || typeof f.body !== 'string' || f.body.length > (f.kind==='bulk-response'||upload?bulkFrameLimit()-(smallBatches?128:1024):16000)) { stop('invalid-envelope'); return; }
      if(f.kind==='media-response'||f.kind==='bulk-response'){
        const task=mediaPending.get(f.id);
        const expired=timedOutMedia.get(f.id);
        if(!task&&media&&expired&&expired.until>d.now()&&expired.bulk===bulk){timedOutMedia.delete(f.id);return;}
        if(!media||!task||!!task.bulk!==bulk){stop('invalid-media-response');return;}
        mediaPending.delete(f.id);clearTimeout(task.timer);
        consecutiveMediaTimeouts=0;
        observeResponse(task.started,true,f.body.length);
        // Grow only as replies arrive; slow storage/links reduce the in-flight window.
        if(d.now()-task.started>1000){mediaWindow=Math.max(1,Math.floor(mediaWindow/2));mediaSuccesses=0;}
        else if(++mediaSuccesses>=mediaWindow){mediaWindow=Math.min(4,mediaWindow+1);mediaSuccesses=0;}
        task.resolve(f.body);notifyWaiters();return;
      }
      if(f.kind==='media-request'||f.kind==='bulk-request'){
        if(bulk&&smallBatches&&!smallRequest(f.body)){stop('invalid-small-batch');return;}
        if(!media||mediaInbound>=4||bulk&&bulkInbound>=(smallBatches?smallWindow:2)||f.body.length>(upload?bulkFrameLimit()-1024:13000)){stop('invalid-media-request');return;}
        mediaInbound++;
        if(bulk)bulkInbound++;
        try{
          const source=peer!,response=await d.onAttachment!(f.body,source);
          if(!stopped&&d.current()&&source.expiresAt>d.now())try{await sendBulk({version:1,kind:bulk?'bulk-response':'media-response',id:f.id,body:response});}catch(e){if(!(e instanceof RelayBlockStreamTimeout))throw e;}
        }finally{mediaInbound--;if(bulk)bulkInbound--;}
        return;
      }
      if (f.kind === 'response') {
        if (!pending || pending.id !== f.id) { stop('unexpected-response'); return; }
        const task = pending; pending = null; clearTimeout(task.timer); observeRequest('roundTrip:'+task.operation,task.started); if(task.operation!=='describe'&&task.operation!=='authenticate')observeResponse(task.started,task.operation==='attachment',f.body.length); task.resolve(f.body); notifyWaiters(); return;
      }
      if(peer&&peer.expiresAt>d.now()&&f.kind==='request'&&typeof f.operation==='string'&&!operations.includes(f.operation)){
        send({version:1,kind:'response',id:f.id,body:JSON.stringify({status:'unsupported'})});return;
      }
      if (f.kind !== 'request' || inboundBusy) { stop(inboundBusy ? 'overlapping-request' : 'invalid-request'); return; }
      inboundBusy = true;
      const handlerStarted=d.now();
      try {
        let response: string | null = null;
        if (f.operation === 'describe') {
          const body = JSON.parse(f.body);
          if (body?.version === 1 && typeof body.nonce === 'string') response = service.describe(body.nonce);
        } else if (f.operation === 'authenticate') {
          const body = JSON.parse(f.body);
          if (body?.record?.account === remote) response = await service.authenticate(f.body);
        }
        if ((f.operation === 'call-media-relay' || f.operation === 'call-media-forward') && peer && peer.expiresAt>d.now()
          && new TextEncoder().encode(f.body).length<=12000) {
          const handler=f.operation==='call-media-relay'?d.onCallMediaRelay:d.onRelayedCallMedia;
          response=JSON.stringify({accepted:handler?await handler(f.body,peer):false});
        }
        if (f.operation === 'call-relay' && d.onCallRelay && peer && peer.expiresAt > d.now()
          && new TextEncoder().encode(f.body).length <= 13000) response = await d.onCallRelay(f.body, peer);
        if (f.operation === 'push' && d.onPush && peerPush && peer && peer.expiresAt > d.now()) response = await d.onPush(f.body, peer);
        if (f.operation === 'call-control' && d.onCallControl && peerCalls && peer && peer.expiresAt > d.now()
          && new TextEncoder().encode(f.body).length <= 6000) response = await d.onCallControl(f.body, peer) ?? '{}';
        if (f.operation === 'call-media' && d.onCallMedia && peerMedia && peer && peer.expiresAt > d.now()
          && new TextEncoder().encode(f.body).length <= CALL_MEDIA_MAX_BYTES)
          response = JSON.stringify({ accepted: await d.onCallMedia(f.body, peer, bytesToHex(d.instance)) });
        if (f.operation === 'directory' && d.onDirectory && peerDirectory && peer && peer.expiresAt > d.now()) response = await d.onDirectory(f.body, peer);
        if(f.operation==='attachment'&&peerAttachments&&d.onAttachment&&peer&&peer.expiresAt>d.now()&&f.body.length<=13000)response=await d.onAttachment(f.body,peer);
        if (f.operation === 'custody' && d.onCustody && peer && peer.expiresAt > d.now()) response = custodyFrames>recoveryPolicy().custodyFramesPerMinute
          ?JSON.stringify({status:'retry',retryAfterMs:Math.max(1000,60000-(d.now()-windowAt))})
          :await d.onCustody(f.body, peer);
        if (f.operation === 'introductions' && introduce && peerIntroductions) response = await introduce(f.body);
        if (!response || stopped || !d.current()) { stop('request-rejected:'+(operations.includes(f.operation)?f.operation:'other')); return; }
        send({ version: 1, kind: 'response', id: f.id, body: response });
      } finally { observeRequest('handler:'+f.operation,handlerStarted); inboundBusy = false; }
    } catch { stop('receive-error'); }
  }
  try {
    unsubscribeRecords=d.store.subscribe?.(record=>{
      // Only committed, verified pins may fence an established device. Ordinary
      // record renewal keeps its authorized device and must not drop the call.
      if(peer&&record.account===peer.account&&!record.devices.some(device=>device.id===peer!.device))stop('peer-device-superseded');
    })??(()=>{});
    unsubscribeBinary=d.wire.listenBinary?.(raw=>{
      if(stopped)return;
      if(d.now()-wssWindow>=60000){wssWindow=d.now();wssFrames=0;}
      if(!d.current()||!peerWssBinary||!peer||peer.expiresAt<=d.now()||raw.length>32838||++wssFrames>100000||!d.onAttachment?.wssBinary?.(raw,peer)){stop('invalid-wss-binary');return;}
      traffic['wss-binary']=(traffic['wss-binary']??0)+1;lastMediaAt=d.now();
    })??(()=>{});
    unsubscribe = d.wire.listen(raw => { void receive(raw); }, () => stop('transport-closed'));
    // An adapter may report an already-closed wire while registering callbacks.
    if (stopped) { try { unsubscribeBinary(); } catch {}
    try { unsubscribe(); } catch { /* Best-effort cleanup. */ } }
  } catch { stop(); }
  const setupTimeout=Math.max(10000,Math.min(25000,Number.isFinite(d.wire.setupTimeoutMs)?d.wire.setupTimeoutMs!:10000));
  const deadline = setTimeout(() => { if (!peer) stop('handshake-timeout'); }, setupTimeout);
  void ready.then(() => clearTimeout(deadline), () => clearTimeout(deadline));
  try { send({ version: 1, kind: 'hello', account: d.record.account, ...(release?{release}:{}), ...(localBlockProtocol!==null?{blockStreams:localBlockProtocol}:{}), ...(d.onSignal?{rtcEndpoint:d.rtcEndpoint===false?0:1}:{}), ...(d.onAttachment?.streams===true&&d.onSignal&&d.wire.attachments!==false?{attachmentStreams:1}:{}), ...(d.onPush?{pushGateway:d.onPush.gateway===false?0:1}:{}), ...(d.onCustody?.groupCustody?{groupCustody:1}:{}),...(d.onCustody?.custodyEvents?{custodyEvents:1}:{}),...(d.onCustody?.callInboxEvents?{callInboxEvents:1}:{}), ...(chat?{messageTimestamps:1,profileUpdates:1,profileOffers:1}:{}), ...(d.onAttachment&&d.wire.attachments!==false?{attachments:1,sharedAttachments:2,...(d.wire.mediaLane===true?{mediaLane:1,...(d.wire.bulkAttachments?{bulkAttachments:1,...(d.onAttachment.uploadBatch?{attachmentUploadBatch:1}:{})}:{}),...(d.wire.smallAttachmentBatches?{smallAttachmentBatches:1,...(d.wire.smallAttachmentWindow===4?{smallAttachmentWindow:4}:{})}:{})}:{})}:{}), ...(d.onCallRelay ? { callRelay: 1 } : {}), ...(d.onCallMediaRelay ? {callMediaRelay:1}:{}), ...(d.onRelayedCallMedia ? {callMediaForward:1}:{}), features: [...(d.onCallControl ? [d.onCallMedia ? 'call-control-v2' : 'call-control-v1'] : []), ...(d.onPush ? ['push-registration-v1'] : []), ...(d.onDirectory ? ['identity-directory-v1'] : []), ...(d.onCustody ? ['custody-v1'] : []), ...(d.introductions ? ['introductions-v1'] : []), ...(d.onSignal ? ['rtc-signals-v1'] : []), ...(tests ? ['test-messages-v2'] : []), ...(chat ? ['chat-text-v1'] : [])] }); } catch { stop(); }
  return {
    connectionInfo:()=>peer&&!stopped&&d.current()&&peer.expiresAt>d.now()?{
      // Release is peer-reported diagnostics. Only negotiated capabilities enable media.
      release:peerRelease?{...peerRelease}:null, localBlockProtocol, peerBlockProtocol,
      transport:d.wire.wss?'wss' as const:'other' as const, relayBlockStream:peerRelayStreams,
    }:null,
    supportsRtcEndpoint:()=>peer&&peer.expiresAt>d.now()&&!stopped?peerRtcEndpoint:undefined,
    ready, stop,
    subscribeSchedule(listener:()=>void){scheduleListeners.add(listener);return()=>{scheduleListeners.delete(listener);};},
    subscribeQuality(listener:()=>void){qualityListeners.add(listener);return()=>{qualityListeners.delete(listener);};},
    mediaRelayPeer:()=>peerMediaRelay && peer && !stopped && d.current() && peer.expiresAt>d.now()?{...peer}:null,
    mediaForwardPeer:()=>peerMediaForward && peer && !stopped && d.current() && peer.expiresAt>d.now()?{...peer}:null,
    async mediaRelayRequest(raw:string,forward=false):Promise<boolean> {
      const permitted=()=>!!peer&&(forward?peerMediaForward:peerMediaRelay)&&peer.expiresAt>d.now()&&!stopped&&d.current();
      if(!permitted()||typeof raw!=='string'||new TextEncoder().encode(raw).length>12000||custodyWaiting>=2||pushWaiting>0)return false;
      custodyWaiting++;
      try {
        for(let waits=0;permitted()&&(authenticating||introducing||pending||callPriority())&&waits<80;waits++)await wait(25,()=>!authenticating&&!introducing&&!pending&&!callPriority());
        if(!permitted()||authenticating||introducing||pending||callPriority())return false;
        const reply=await exchange(forward?'call-media-forward':'call-media-relay',raw);
        return permitted()&&JSON.parse(reply)?.accepted===true;
      }catch{return false;}finally{custodyWaiting--;notifyWaiters();}
    },
    relayPeer: () => peerRelay && peer && !stopped && d.current() && peer.expiresAt > d.now() ? { ...peer } : null,
    async callRelayRequest(raw: string): Promise<string | null> {
      const permitted = () => peerRelay && !!peer && peer.expiresAt > d.now() && !stopped && d.current();
      if (!permitted() || typeof raw !== 'string' || new TextEncoder().encode(raw).length > 13000 || (custodyWaiting >= 2 || pushWaiting > 0)) return null;
      custodyWaiting++;
      try {
        for (let waits = 0; permitted() && (authenticating || introducing || pending || callPriority()) && waits < 80; waits++)
          await wait(25,()=>!authenticating&&!introducing&&!pending&&!callPriority());
        if (!permitted() || authenticating || introducing || pending || callPriority()) return null;
        const result = await exchange('call-relay', raw);
        return permitted() && new TextEncoder().encode(result).length <= 13000 ? result : null;
      } catch { return null; }
      finally { custodyWaiting--; notifyWaiters(); }
    },
    mediaContext: () => d.onCallMedia && peerMedia && peer && !stopped && d.current() && peer.expiresAt > d.now()
      ? { peer: { ...peer }, instance: bytesToHex(d.instance) } : null,
    async callMediaRequest(raw: string): Promise<boolean> {
      const permitted = () => !!d.onCallMedia && peerMedia && !!peer && peer.expiresAt > d.now() && !stopped && d.current();
      const event = verifyCallMediaSignal(raw, d.record, d.now());
      if (!permitted() || !event || event.record.account !== d.record.account || callWaiting >= 2
        || event.sourceInstance !== bytesToHex(d.instance) || event.targetInstance !== peer!.instance
        || event.target !== peer!.account || event.targetDevice !== peer!.device
        || !d.record.devices.some(device => device.id === event.device && device.signing === bytesToHex(ed25519.getPublicKey(d.signingSeed)))) return false;
      callWaiting++;
      try {
        for (let waits = 0; permitted() && (authenticating || introducing || pending || callMustYield()) && waits < 80; waits++)
          await wait(25,()=>!authenticating&&!introducing&&!pending&&!callMustYield());
        if (!permitted() || authenticating || introducing || pending || callMustYield() || event.expiresAt <= d.now()) return false;
        const reply = await exchange('call-media', raw);
        return permitted() && JSON.parse(reply)?.accepted === true;
      } catch { return false; }
      finally { callWaiting--; notifyWaiters(); }
    },
    callPeer: () => d.onCallControl && peerCalls && peer && !stopped && d.current() && peer.expiresAt > d.now() ? { ...peer } : null,
    supportsCallControl: () => !!d.onCallControl && peerCalls && !!peer && !stopped && d.current() && peer.expiresAt > d.now(),
    async callControlRequest(raw: string): Promise<string | null> {
      const permitted = () => !!d.onCallControl && peerCalls && !!peer && peer.expiresAt > d.now() && !stopped && d.current();
      const event = verifyCallControl(raw, d.record, d.now());
      if (!permitted() || !event || event.record.account !== d.record.account || callWaiting >= 2
        || !d.record.devices.some(device => device.id === event.device && device.signing === bytesToHex(ed25519.getPublicKey(d.signingSeed)))) return null;
      if (
        (event.record.account === event.caller ? event.callee : event.caller) !== peer!.account) return null;
      callWaiting++;
      try {
        for (let waits = 0; permitted() && (authenticating || introducing || pending || callMustYield()) && waits < 80; waits++)
          await wait(25,()=>!authenticating&&!introducing&&!pending&&!callMustYield());
        if (!permitted() || authenticating || introducing || pending || callMustYield() || event.expiresAt <= d.now()) return null;
        const reply = await exchange('call-control', raw);
        const latest = await d.store.read(peer!.account);
        const receipt = latest && verifyCallControlReceipt(reply, event, latest, d.now());
        return permitted() && receipt?.device === peer!.device ? reply : null;
      } catch { return null; }
      finally { callWaiting--; notifyWaiters(); }
    },
    supportsDirectory: () => !!d.onDirectory && peerDirectory && !!peer && !stopped && d.current() && peer.expiresAt > d.now(),
    supportsPush: () => !!d.onPush && peerPushGateway && !!peer && !stopped && d.current() && peer.expiresAt > d.now(),
    async pushRequest(raw: string): Promise<string | null> {
      const permitted = () => !!d.onPush && !!peer && peer.expiresAt > d.now() && peerPush && !stopped && d.current();
      if (!permitted() || raw.length > 5000 || pushWaiting>=3) return null;
      // Stop new polling reservations briefly so registration cannot starve behind them.
      pushWaiting++;let reserved=false;
      try {
        for(let waits=0;permitted()&&custodyWaiting>=2&&waits<160;waits++)await wait(25,()=>custodyWaiting<2);
        if(!permitted()||custodyWaiting>=2)return null;
        custodyWaiting++;reserved=true;
        for(let waits=0;permitted()&&(authenticating||introducing||pending||callPriority())&&waits<160;waits++)await wait(25,()=>!authenticating&&!introducing&&!pending&&!callPriority());
        if(!permitted()||authenticating||introducing||pending||callPriority())return null;
        const result=await exchange('push',raw);return permitted()?result:null;
      }catch{return null;}finally{if(reserved)custodyWaiting--;pushWaiting--;notifyWaiters();}
    },
    async directoryRequest(raw: string): Promise<string | null> {
      const permitted = () => !!d.onDirectory && !!peer && peer.expiresAt > d.now() && peerDirectory && !stopped && d.current();
      if (!permitted() || raw.length > 13_000 || (custodyWaiting >= 2 || pushWaiting > 0)) return null;
      custodyWaiting++;
      try {
        for (let waits = 0; permitted() && (authenticating || introducing || pending || callPriority()) && waits < 80; waits++)
          await wait(25,()=>!authenticating&&!introducing&&!pending&&!callPriority());
        if (!permitted() || authenticating || introducing || pending || callPriority()) return null;
        const result = await exchange('directory', raw);
        return permitted() ? result : null;
      } catch { return null; }
      finally { custodyWaiting--; notifyWaiters(); }
    },
    supportsProfileOffers:()=>!!peer&&peer.expiresAt>d.now()&&!stopped&&peerProfileOffers,
    supportsProfileUpdates:()=>peerProfileUpdates&&!!peer&&!stopped&&d.current()&&peer.expiresAt>d.now(),
    supportsMessageTimestamps:()=>peerMessageTimestamps&&!!peer&&!stopped&&d.current()&&peer.expiresAt>d.now(),
    supportsSharedAttachments:()=>peerSharedAttachments&&!!d.onAttachment&&!!peer&&!stopped&&d.current()&&peer.expiresAt>d.now(),
    wssStreamPeer:()=>peerWssStreams&&peer&&!stopped&&d.current()&&peer.expiresAt>d.now()?{...peer}:null,
    supportsWssBinary:()=>peerWssBinary&&!!peer&&!stopped&&d.current()&&peer.expiresAt>d.now(),
    sendWssBinary(raw:Uint8Array,instance:string){
      if(!peerWssBinary||!peer||peer.instance!==instance||peer.expiresAt<=d.now()||raw.length<71||raw.length>32838||stopped||!d.current())return false;
      try{d.wire.sendBinary!(raw);return true;}catch{stop('wss-binary-send-failed');return false;}
    },
    sendWssStream(raw:string,instance:string){
      if(!peerWssStreams||!peer||peer.instance!==instance||peer.expiresAt<=d.now()||typeof raw!=='string'||raw.length>14000||stopped||!d.current())return false;
      send({version:1,kind:'wss-stream',body:raw});return true;
    },
    attachmentStreamPeer:()=>d.onAttachment?.streams===true&&!!d.onSignal&&peerSignals&&peerRtcEndpoint!==false&&peerAttachmentStreams&&peer&&!stopped&&d.current()&&peer.expiresAt>d.now()?{...peer}:null,
    supportsAttachments:(device?:string)=>peerAttachments&&!!d.onAttachment&&!!peer&&(!device||peer.device===device)&&!stopped&&d.current()&&peer.expiresAt>d.now(),
    supportsAttachmentBulk:()=>peerBulk&&!!peer&&!stopped&&d.current()&&peer.expiresAt>d.now(),
    supportsAttachmentBlockStreams:()=>peerBlockStreams&&!!peer&&!stopped&&d.current()&&peer.expiresAt>d.now(),
    supportsAttachmentUploadBatch:()=>peerUploadBatch&&!smallBatches&&!!peer&&!stopped&&d.current()&&peer.expiresAt>d.now(),
    attachmentBatchChunks:()=>smallBatches?3:d.wire.preferredAttachmentBatchChunks??128,
    attachmentBatchWindow:()=>smallBatches?smallWindow:2,
    async attachmentBulkRequest(raw:string):Promise<string|null>{
      const permitted=()=>peerBulk&&!!peer&&peer.expiresAt>d.now()&&!stopped&&d.current();
      if(raw.length>bulkFrameLimit()-1024)return null;
      const upload=isAttachmentUploadBatchRequest(raw);
      if(!permitted()||upload&&(!peerUploadBatch||smallBatches)||raw.length>(upload?bulkFrameLimit()-1024:13000)||bulkWaiting>=(smallBatches?smallWindow:2)||smallBatches&&!smallRequest(raw))return null;
      bulkWaiting++;
      try{
        for(let n=0;permitted()&&(authenticating||custodyWaiting||pushWaiting||callWaiting||mediaPending.size>=4||!bulkRateReady())&&n<400;n++)await wait(5,()=>!authenticating&&!custodyWaiting&&!pushWaiting&&!callWaiting&&mediaPending.size<4&&bulkRateReady());
        if(!permitted()||authenticating||custodyWaiting||pushWaiting||callWaiting||mediaPending.size>=4||!bulkRateReady())return null;
        if(smallBatches)smallBatchCredits--;else if(!peerBlockStreams){
          // Pace by requested bytes, retaining the existing 2 MiB/s ceiling.
          // Unknown requests keep the conservative full-batch interval.
          let count=128;try{const r=JSON.parse(raw);if((r.operation==='direct-get-batch'||upload)&&Number.isSafeInteger(r.count)&&r.count>=1&&r.count<=128)count=r.count;}catch{}
          bulkNext=d.now()+Math.max(5,250*count/128);
        }
        return await new Promise<string>((resolve,reject)=>{
          const id=++sequence,started=d.now();
          const timeout=peerRelayStreams?RELAY_BLOCK_IDLE_MS:15_000;
          mediaPending.set(id,{bulk:true,until:started+timeout,started,resolve,reject,timer:setTimeout(()=>checkMediaDeadline(id),timeout)});scheduleChanged();
          void sendBulk({version:1,kind:'bulk-request',id,body:raw}).catch(()=>expireMedia(id));
        }).then(value=>permitted()?value:null);
      }catch{return null;}finally{bulkWaiting--;}
    },
    async attachmentRequest(raw:string,targetDevice?:string):Promise<string|null>{
      const permitted=()=>peerAttachments&&!!d.onAttachment&&!!peer&&(!targetDevice||peer.device===targetDevice)&&peer.expiresAt>d.now()&&!stopped&&d.current();
      if(!permitted()||raw.length>13000||attachmentWaiting>=4)return null;
      if(peerMediaLane){
        if(mediaWaiting>=4)return null;mediaWaiting++;
        try{
          // A separate request-ID lane leaves authentication, messages and calls free.
          // Bound the window, total queue and start rate, even on zero-latency links.
          for(let waits=0;permitted()&&(mediaPending.size>=mediaWindow||authenticating||custodyWaiting>0||pushWaiting>0||callWaiting>0||!mediaRateReady())&&waits<400;waits++)await wait(5,()=>mediaPending.size<mediaWindow&&!authenticating&&!custodyWaiting&&!pushWaiting&&!callWaiting&&mediaRateReady());
          if(!permitted()||mediaPending.size>=mediaWindow||authenticating||custodyWaiting>0||pushWaiting>0||callWaiting>0||!mediaRateReady())return null;
          mediaCredits--;
          return await new Promise<string>((resolve,reject)=>{
            const id=++sequence,until=d.now()+4000;
            mediaPending.set(id,{until,started:d.now(),resolve,reject,timer:setTimeout(()=>expireMedia(id),4000)});scheduleChanged();
            try{send({version:1,kind:'media-request',id,body:raw});}catch{stop('media-send-failed');}
          }).then(value=>permitted()?value:null);
        }catch{return null;}finally{mediaWaiting--;}
      }
      // Bound read-ahead locally while preserving the single-exchange wire protocol.
      attachmentWaiting++;
      const previous=attachmentTail;let release!:()=>void;
      attachmentTail=new Promise<void>(resolve=>{release=resolve;});
      await previous;
      try{
        for(let waits=0;permitted()&&(authenticating||introducing||pending||custodyWaiting>0||pushWaiting>0||callWaiting>0||d.now()<attachmentNext)&&waits<80;waits++)await wait(25,()=>!authenticating&&!introducing&&!pending&&!custodyWaiting&&!pushWaiting&&!callWaiting&&d.now()>=attachmentNext);
        if(!permitted()||authenticating||introducing||pending||custodyWaiting>0||pushWaiting>0||callWaiting>0||d.now()<attachmentNext)return null;
        // Both endpoints can transfer at once. Reserve headroom within the shared
        // 3,600 incoming attachment frames/minute budget (requests plus responses).
        attachmentNext=d.now()+50;const result=await exchange('attachment',raw);return permitted()?result:null;
      }catch{return null;}finally{attachmentWaiting--;release();}
    },
    supportsCallInboxEvents:()=>peerCallInboxEvents&&peerCustodyEvents&&peerCustody&&!!peer&&!stopped&&d.current()&&peer.expiresAt>d.now(),
    supportsCustodyEvents:()=>peerCustodyEvents&&peerCustody&&!!peer&&!stopped&&d.current()&&peer.expiresAt>d.now(),
    supportsGroupCustody: () => peerGroupCustody && peerCustody && !!peer && !stopped && d.current() && peer.expiresAt>d.now(),
    supportsCustody: () => peerCustody && !!peer && !stopped && d.current() && peer.expiresAt > d.now(),
    async custodyRequest(raw: string): Promise<string | null> {
      const permitted = () => !!peer && peer.expiresAt > d.now() && peerCustody && !stopped && d.current();
      if (!permitted() || raw.length > (peerGroupCustody?16000:8000)) return null;
      const busyReply=()=>JSON.stringify({status:'retry',retryAfterMs:1000});
      if(custodyWaiting>=2||pushWaiting>0)return busyReply();
      custodyWaiting++;
      try {
        // Bounded local contention must not immediately mark a healthy relay unavailable.
        // Use a bounded number of waits so clock changes cannot prolong the queue.
        for (let waits = 0; permitted() && (authenticating || introducing || pending || callPriority()) && waits < 80; waits++)
          await wait(25,()=>!authenticating&&!introducing&&!pending&&!callPriority());
        if (!permitted()) return null;
        if(authenticating||introducing||pending||callPriority())return busyReply();
        let operation:string|undefined;try{operation=JSON.parse(raw)?.operation;}catch{/* Handler validates opaque payloads. */}
        if(operation==='poll'||operation==='group-poll'){
          const retryAfterMs=reserveRecoveryPoll(d.record.account,peer!.account,d.now());
          if(retryAfterMs)return JSON.stringify({status:'retry',retryAfterMs});
        }
        const result = await exchange('custody', raw);
        return permitted() ? result : null;
      } catch { return null; }
      finally { custodyWaiting--; notifyWaiters(); }
    },
    sendTestMessage: (text: string, id?: string) => tests?.send(text, id) ?? Promise.resolve(false),
    async sendChatMessage(text:string,id:string){const start=d.now();const accepted=await (chat?.send(text,id)??Promise.resolve(false));if(accepted)observeResponse(start,false);return accepted;},
    sendSignal(raw: string) {
      if (!peer || peer.expiresAt <= d.now() || !peerSignals || !d.onSignal || stopped || !d.current()) return false;
      try { send({ version: 1, kind: 'signal', body: raw }); return true; } catch { stop(); return false; }
    },
    nextDeadline(){
      if(stopped)return Infinity;
      return Math.min(pending?.until??Infinity,...[...mediaPending.values()].map(task=>task.until),peer?peer.expiresAt:started+setupTimeout,peer&&!authenticating?Math.max(d.now()+1000,renewalAt):Infinity,peer&&peerIntroductions&&d.introductions&&!introducing&&!authenticating?Math.max(d.now()+1000,introduceAt):Infinity);
    },
    tick() {
      if (stopped) return;
      if (!d.current()) { stop('inactive-session'); return; }
      // Android can suspend JS timers while the native wake clock still ticks.
      // Drain contention waits and enforce exchanges from that clock as well.
      for (const sleeper of [...sleepers]) if (sleeper.until <= d.now()) sleeper.finish();
      for(const [id,task] of mediaPending)if(task.until<=d.now())expireMedia(id);
      if(stopped)return;
      if (pending && pending.until <= d.now()) { stop('exchange-timeout:' + pending.operation); return; }
      if (!peer && d.now() - started >= 10_000) { stop('handshake-timeout'); return; }
      if (peer && peer.expiresAt <= d.now()) { stop('authentication-expired'); return; }
      if (peer && d.now() >= renewalAt) void authenticate();
      else if (peer && d.now() >= introduceAt) void discover();
    },
    snapshot: () => ({ state: stopped ? 'closed' : peer ? 'connected' : 'authenticating',
      account: peer?.account ?? null, expiresAt: peer?.expiresAt ?? null, closeReason, mediaLane:peerMediaLane,bulkAttachments:peerBulk,mediaWindow,mediaInFlight:mediaPending.size,consecutiveMediaTimeouts, traffic: {...traffic},quality:{...quality},requestTimings:Object.fromEntries(Object.entries(requestTimings).map(([name,row])=>[name,{...row}])) }),
  };
}
