import type { AxonSignal } from './axonSignaling.ts';
import type { AxonWire } from './persistentAxon.ts';
import type { ConnectionContext, NeuronCandidate } from './neuronConnections.ts';
import type {SharedRtcCallLease} from './sharedRtcCall.ts';
import type {AttachmentLane as RtcAttachmentLane} from './attachmentConnections.ts';
export type {AttachmentLane as RtcAttachmentLane} from './attachmentConnections.ts';

export interface Channel {
  _peerConnectionId?: number; _reactTag?: string;
  label: string; protocol: string; readyState: string; bufferedAmount: number;
  send(data: string|Uint8Array): void; close(): void;
  addEventListener(event: string, callback: (event: any) => void): void;
}
export interface AxonPeerConnection {
  _pcId?:number;
  localDescription: { type: string; sdp: string } | null;
  iceGatheringState: string; connectionState: string;
  getStats?(): Promise<Map<string, any>>;
  createDataChannel(label: string, options: { ordered: boolean; protocol: string }): Channel;
  createOffer(options?: { iceRestart: boolean }): Promise<any>; createAnswer(): Promise<any>;
  setLocalDescription(description: any): Promise<void>; setRemoteDescription(description: any): Promise<void>;
  addEventListener(event: string, callback: (event: any) => void): void;
  close(): void;
}
const LABEL = 'axonic-identity-v1';
const STREAM_V1='axonic-stream-v1',STREAM_V2='axonic-stream-v2';
const BASE64='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
let base64Pairs:string[]|undefined;
/** Encode the exact Uint8Array slice for the existing Android binary bridge. */
export function encodeRtcAttachmentFrame(bytes:Uint8Array):string{
 const pairs=base64Pairs??=Array.from({length:4096},(_,n)=>BASE64[n>>>6]+BASE64[n&63]);
 const end=bytes.length-bytes.length%3;
 let encoded='';
 for(let i=0;i<end;i+=3){
  const bits=(bytes[i]<<16)|(bytes[i+1]<<8)|bytes[i+2];
  encoded+=pairs[bits>>>12]+pairs[bits&4095];
 }
 if(end===bytes.length)return encoded;
 const first=bytes[end],second=bytes[end+1]??0;
 return encoded+BASE64[first>>>2]+BASE64[((first&3)<<4)|(second>>>4)]
  +(end+1===bytes.length?'=':BASE64[(second&15)<<2])+'=';
}

let diagnosticSequence = 0;
const restartParent = (sdp: string) => /^a=x-axonic-restart:([0-9a-f]{64})\r?$/m.exec(sdp)?.[1];
const fingerprints = (sdp: string) => [...new Set(sdp.split(/\r?\n/).filter(l => l.startsWith('a=fingerprint:')).map(l => l.toUpperCase()))].sort().join('\n');
/** Deliberately omit addresses, candidate IDs, certificates and SDP. */
export function rtcPathSummary(reports: Map<string, any>) {
  const values = [...reports.values()];
  const transport = values.find(r => r.type === 'transport' && r.selectedCandidatePairId);
  const pair = transport ? reports.get(transport.selectedCandidatePairId)
    : values.find(r => r.type === 'candidate-pair' && r.selected === true);
  if (!pair || pair.type !== 'candidate-pair') return { selected: false };
  const local = reports.get(pair.localCandidateId), remote = reports.get(pair.remoteCandidateId);
  const allowed = (value: unknown, choices: string[]) => typeof value === 'string' && choices.includes(value) ? value : undefined;
  const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  return { selected: true,
    state: allowed(pair.state, ['frozen', 'waiting', 'in-progress', 'failed', 'succeeded']),
    localType: allowed(local?.candidateType, ['host', 'srflx', 'prflx', 'relay']),
    remoteType: allowed(remote?.candidateType, ['host', 'srflx', 'prflx', 'relay']),
    protocol: allowed(local?.protocol, ['udp', 'tcp']),
    roundTripSeconds: number(pair.currentRoundTripTime), bytesSent: number(pair.bytesSent),
    bytesReceived: number(pair.bytesReceived), requestsSent: number(pair.requestsSent),
    responsesReceived: number(pair.responsesReceived) };
}
// UTF-16 length is a cheap lower bound on UTF-8 size. Never allocate an
// encoder buffer for an already-oversized string from an untrusted peer.
const size = (raw: string) => raw.length > 20000 ? Infinity : new TextEncoder().encode(raw).length;
/** Initial admission is data-only; an authenticated post-call restart may retain media sections. */
export function validAxonSdp(sdp: string, retainedMedia=false) {
  const limit=retainedMedia?9000:7000;
  if (typeof sdp !== 'string' || sdp.length > limit) return false;
  const lines = sdp.split(/\r?\n/), media = lines.filter(l => l.startsWith('m='));
  return size(sdp) <= limit && sdp.startsWith('v=0\r\n')
    && media.filter(l=>/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/.test(l)).length===1
    && (retainedMedia?media.length<=3&&media.filter(l=>l.startsWith('m=audio ')).length<=1&&media.filter(l=>l.startsWith('m=video ')).length<=1&&media.every(l=>/^m=(?:application|audio|video) /.test(l)):media.length===1)
    && lines.some(l => /^a=fingerprint:sha-256 (?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/i.test(l))
    && !lines.some(l => l.startsWith('a=candidate:') && / typ relay(?: |$)/.test(l));
}
export function createRtcAxonTransport(d: {
  mediaLane?:boolean;
  wideAttachmentFrames?:boolean;
  authenticated?(channel: Channel):void;
  streamCredit?(channel:Channel,value:number,authorize:boolean):Promise<boolean>;
  sendAttachmentBinary?(channel:Channel,base64:string):void;
  account(): string | null; now(): number; random(): Promise<string>;
  createConnection(): AxonPeerConnection;
  /** Native clock for bounded background work where React Native timers can pause. */
  wait?(milliseconds: number): Promise<unknown>;
  sign(target: string, session: string, kind: AxonSignal['kind'], sdp: string): string;
  send(via: string, raw: string): boolean;
  accept(candidate: NeuronCandidate, wire: AxonWire): boolean;
}) {
  type Entry = { account: string; session: string; via: string; stop(): void; answer(s: AxonSignal): Promise<void>; restart(s: AxonSignal): Promise<void>; open(): boolean;diagnostics():{initiator:boolean;answered:boolean;state:string;call:boolean;nativeConnectionId?:number};borrow(device:string,id:string):SharedRtcCallLease|null;canStream(device:string):boolean;stream(device:string,wideRtc?:boolean):RtcAttachmentLane };
  const entries = new Map<string, Entry>();
  let incomingStream:((account:string,device:string,lane:RtcAttachmentLane)=>boolean)|undefined;
  let epoch = 0;
  function make(account: string, session: string, via: string, initiator: boolean) {
    if (entries.size >= 5 || entries.has(account) || !d.account()) throw Error('RTC axon capacity');
    const pc = d.createConnection();
    const ownAccount=d.account();
    let streamLane:RtcAttachmentLane|null=null;
    const diagnosticId = ++diagnosticSequence;
    const trace = (event: string, details: object = {}) => console.info('[Axonic RTC lifecycle]', JSON.stringify({connection:diagnosticId,peer:account.slice(-8),via:via.slice(-8),event,initiator,...details}));
    // Each recovery binds to the immediately preceding signed session. A real
    // reconnection rearms recovery for the next outage without admitting replay
    // of an earlier offer or repeated restarts during the same outage.
    let restartBinding = session;
    let authenticated = false, restartUsed = false, restarting = false;
    let callLease:SharedRtcCallLease|null=null;
    let retainedMedia=false;
    let remoteDevice: string | undefined, remoteFingerprint = '';
    let restartDeadline: ReturnType<typeof setTimeout> | undefined;
    let mediaEnabled=false;
    let dead = false, channel: Channel | null = null, answered = false, opened = false;
    let message: ((raw: string) => void) | null = null, closed: (() => void) | null = null;
    let outbound: string[] = [], inbound: string[] = [];
    let disconnectTimer:ReturnType<typeof setTimeout>|undefined;
    let statsPending = false, lastStatsAt = -Infinity;
    function samplePath() {
      if (dead || statsPending || !pc.getStats || d.now() - lastStatsAt < 1000) return;
      statsPending = true; lastStatsAt = d.now();
      const state = pc.connectionState;
      void pc.getStats().then(reports => {
        if (!dead) console.info('[Axonic RTC path]', state, JSON.stringify({connection:diagnosticId,...rtcPathSummary(reports)}));
      }).catch(() => { /* Diagnostics must never change connection behavior. */ })
        .finally(() => { statsPending = false; });
    }
    const deadline = setTimeout(() => { if (!opened) stop('open-timeout'); }, 20000);
    function stop(reason='local-close') {
      if (dead) return; dead = true; clearTimeout(deadline);
      if(disconnectTimer!==undefined)clearTimeout(disconnectTimer);
      if(restartDeadline!==undefined)clearTimeout(restartDeadline);
      trace('closed',{reason,opened,mediaEnabled,restarting,state:pc.connectionState,bufferedBytes:channel?.bufferedAmount??0});
      if (entries.get(account) === entry) entries.delete(account);
      outbound = []; inbound = [];
      streamLane?.close();
      try { channel?.close(); } catch { /* Continue ownership cleanup. */ }
      try { pc.close(); } catch { /* Continue ownership cleanup. */ }
      closed?.();
    }
    function attach(c: Channel) {
      // Android react-native-webrtc reports an empty protocol for incoming channels.
      // The fixed label and independent signed identity handshake still gate this wire.
      if (dead || channel || c.label !== LABEL || (c.protocol !== LABEL && (initiator || c.protocol !== ''))) { c.close(); stop('unexpected-channel'); return; }
      channel = c;
      const flush = () => {
        if (dead || c.readyState !== 'open') return;
        opened = true; clearTimeout(deadline);
        try { for (const raw of outbound) { if (c.bufferedAmount + size(raw) > (mediaEnabled?120000:40000)) throw Error('RTC queue full'); c.send(raw); } outbound = []; }
        catch { stop('initial-send-failed'); }
      };
      c.addEventListener('open', flush);
      c.addEventListener('close',()=>stop('channel-closed')); c.addEventListener('error',()=>stop('channel-error'));
      c.addEventListener('message', e => {
        if (dead) return;
        if (typeof e.data !== 'string' || !e.data.length || size(e.data) > 20000) { stop('invalid-frame'); return; }
        if (message) message(e.data);
        else if (inbound.length < 2 && inbound.reduce((n, s) => n + size(s), 0) + size(e.data) <= 40000) inbound.push(e.data);
        else stop('inbound-queue-full');
      });
      flush();
    }
    function allowsStream(label:string){return label===STREAM_V1||(d.wideAttachmentFrames===true&&label===STREAM_V2);}
    function adoptStream(c:Channel):RtcAttachmentLane {
      // Android's incoming channel event exposes the label but leaves protocol empty.
      // The authenticated request pins the allowed frame size for this label.
      if(dead||!authenticated||!d.streamCredit||!remoteDevice||streamLane||!allowsStream(c.label)){
        c.close();throw Error('RTC stream unavailable');
      }
      let ended=false,onMessage:((data:unknown)=>void)|undefined,onClosed:(()=>void)|undefined;
      let resolve!:()=>void,reject!:(e:Error)=>void;
      const ready=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});void ready.catch(()=>{});
      const timeout=setTimeout(()=>lane.close(),5000);
      const lane:RtcAttachmentLane={
        frameBytes:c.label===STREAM_V2?32768:16384,
        live:()=>!ended&&!dead&&authenticated&&d.account()===ownAccount&&c.readyState==='open',
        ready:()=>ready,
        send(data){
          if(!lane.live()||c.bufferedAmount>262144)throw Error('RTC stream queue unavailable');
          if(typeof data!=='string'&&d.sendAttachmentBinary&&typeof c._peerConnectionId==='number'&&typeof c._reactTag==='string'){
            d.sendAttachmentBinary(c,encodeRtcAttachmentFrame(data));
          }else c.send(data);
        },
        close(){if(ended)return;ended=true;clearTimeout(timeout);if(streamLane===lane)streamLane=null;reject(Error('RTC stream closed'));try{c.close();}finally{onClosed?.();}},
        async credit(value,authorize){if(!lane.live()||!await d.streamCredit!(c,value,authorize)||!lane.live())throw Error('Native stream admission refused');},
        listen(message,closed){if(onMessage)throw Error('Stream already owned');onMessage=message;onClosed=closed;if(ended)closed();},
      };
      streamLane=lane;
      const opened=()=>{if(c.readyState==='open'){clearTimeout(timeout);resolve();}};
      c.addEventListener('open',opened);c.addEventListener('close',()=>lane.close());c.addEventListener('error',()=>lane.close());
      c.addEventListener('message',e=>{if(!lane.live()||!onMessage){lane.close();return;}onMessage(e.data);});opened();return lane;
    }
    pc.addEventListener('datachannel', e => {
      if(callLease?.current()&&e.channel.label===callLease.channelLabel)return;
      // A separate channel must not replace the authenticated identity wire or
      // tear it down. Only the explicitly admitted attachment lane is supported.
      if (authenticated && !allowsStream(e.channel.label)) {
        try { e.channel.close(); } catch { /* Keep the established wire alive. */ }
        trace('extra-channel-rejected');
        return;
      }
      if(allowsStream(e.channel.label)){
        try{const lane=adoptStream(e.channel);if(!incomingStream?.(account,remoteDevice!,lane))lane.close();}catch{e.channel.close();}return;
      }
      if (initiator) { e.channel.close(); stop('extra-channel'); } else attach(e.channel);
    });
    pc.addEventListener('connectionstatechange', () => {
      if(dead)return;
      if (['connected', 'disconnected', 'failed'].includes(pc.connectionState)) samplePath();
      if(pc.connectionState==='disconnected' || pc.connectionState==='failed' && authenticated
        && (callLease || restarting || !restartUsed && (!initiator || answered))){
        // A network switch can go straight to failed without a disconnected
        // event. Give an authenticated session the same bounded ICE restart
        // in either case; the responder waits for the designated initiator.
        if(disconnectTimer===undefined)disconnectTimer=setTimeout(()=>stop('disconnect-timeout'),callLease?30000:8000);
        if(!callLease&&initiator && authenticated && answered && !restartUsed) void restart();
      }else{
        if(pc.connectionState==='connected'){if(disconnectTimer!==undefined){clearTimeout(disconnectTimer);disconnectTimer=undefined;}if(!restarting)restartUsed=false;}
        if(['failed','closed'].includes(pc.connectionState))stop('connection-'+pc.connectionState);
      }
    });
    const wire: AxonWire = {
      setupTimeoutMs:25000,
      mediaLane:!!d.authenticated&&d.mediaLane===true,
      smallAttachmentBatches:!!d.authenticated&&d.mediaLane===true,
      // Four-batch support is tested at the protocol layer, but is not advertised
      // until mobile-data trials demonstrate stable throughput. Keep two in flight.
      enableMediaLane(){mediaEnabled=true;},
      attachments:!!d.authenticated,
      enableAttachments(){if(!dead&&channel){d.authenticated?.(channel);authenticated=!!d.authenticated;}},
      close: stop,
      send(raw) {
        if (dead || size(raw) > 20000) throw Error('RTC axon unavailable');
        if (channel?.readyState === 'open') {
          if (channel.bufferedAmount + size(raw) > (mediaEnabled?120000:40000)) { stop('outbound-buffer-full'); throw Error('RTC queue full'); }
          channel.send(raw);
        } else if (outbound.length < 2 && outbound.reduce((n, s) => n + size(s), 0) + size(raw) <= 40000) outbound.push(raw);
        else { stop('outbound-queue-full'); throw Error('RTC queue full'); }
      },
      listen(onMessage, onClosed) {
        message = onMessage; closed = onClosed;
        if (dead) onClosed(); else { const waiting = inbound; inbound = []; waiting.forEach(onMessage); }
        return () => { message = null; closed = null; };
      },
    };
    async function describe(kind: 'offer' | 'answer', recovery = false) {
      const description = kind === 'offer' ? await pc.createOffer(recovery ? {iceRestart:true} : undefined) : await pc.createAnswer();
      if(dead)return;
      await pc.setLocalDescription(description);
      // Gathering has a deadline; a bounded partial candidate set may still succeed.
      const until = d.now() + 2000;
      for (let attempts = 0; !dead && pc.iceGatheringState !== 'complete' && d.now() < until && attempts < 80; attempts++)
        await (d.wait?.(25) ?? new Promise(resolve => setTimeout(resolve, 25)));
      if (dead) return;
      let sdp = pc.localDescription?.sdp;
      // This binding is inside the existing signed SDP, so old relays need no changes.
      if(sdp && recovery)sdp += `${sdp.endsWith('\n')?'':'\r\n'}a=x-axonic-restart:${restartBinding}\r\n`;
      if (!sdp || !validAxonSdp(sdp,recovery&&retainedMedia)) { stop('invalid-local-sdp'); return; }
      if (!d.send(via, d.sign(account, session, kind, sdp))) { stop('signal-send-failed'); return; }
      trace('signal-sent',{kind,candidates:sdp.split(/\r?\n/).filter(line=>line.startsWith('a=candidate:')).length});
    }
    function beginRestart() {
      restartBinding=session;restartUsed=true;restarting=true;
      trace('restart-started');
      restartDeadline=setTimeout(()=>stop('restart-timeout'),8000);
    }
    async function restart() {
      beginRestart();
      try {
        const fresh=await d.random();
        if(dead)return;
        if(!/^[0-9a-f]{64}$/.test(fresh)||fresh===restartBinding){stop('restart-session');return;}
        session=fresh;entry.session=fresh;answered=false;
        await describe('offer',true);
      }catch{stop('restart-failed');}
    }
    function sameRemote(signal: AxonSignal) {
      return signal.device===remoteDevice && fingerprints(signal.sdp)===remoteFingerprint;
    }
    function finishRestart(){if(restarting)trace('restart-negotiated');restarting=false;if(restartDeadline!==undefined)clearTimeout(restartDeadline);if(pc.connectionState==='connected')restartUsed=false;}
    const entry: Entry = { account, session, via, stop, open: () => opened,
      diagnostics:()=>({initiator,answered,state:pc.connectionState,call:!!callLease,nativeConnectionId:pc._pcId}),
      borrow(device,id){
        if(dead||!authenticated||!opened||restarting||callLease||remoteDevice!==device||pc.connectionState!=='connected'
          ||!/^[0-9a-f]{64}$/.test(id)||d.account()!==ownAccount)return null;
        const lease:SharedRtcCallLease={connection:pc,channelLabel:'axonic-call-v1:'+id,
          current:()=>!dead&&callLease===lease&&d.account()===ownAccount,
          validateRemote:sdp=>lease.current()&&typeof sdp==='string'&&sdp.length<=9000&&!!remoteFingerprint
            &&fingerprints(sdp)===remoteFingerprint&&/^m=application /m.test(sdp),
          release(){if(callLease===lease){callLease=null;trace('call-released');}},
        };
        retainedMedia=true;callLease=lease;trace('call-borrowed');return lease;
      },
      canStream:device=>!dead&&authenticated&&pc.connectionState==='connected'&&channel?.readyState==='open'
        &&!!d.streamCredit&&remoteDevice===device&&!streamLane&&d.account()===ownAccount,
      stream(device,wideRtc){
        if(!entry.canStream(device)||wideRtc&&!d.wideAttachmentFrames)throw Error('RTC stream unavailable');
        const label=wideRtc?STREAM_V2:STREAM_V1;
        return adoptStream(pc.createDataChannel(label,{ordered:true,protocol:label}));
      },
      async answer(signal) {
        if (dead || !initiator || answered || !validAxonSdp(signal.sdp,restarting&&retainedMedia)) return;
        if(restarting && (restartParent(signal.sdp)!==restartBinding || !sameRemote(signal)))return;
        if(!restarting && restartParent(signal.sdp))return;
        answered = true;trace('answer-received');
        remoteDevice=signal.device;remoteFingerprint=fingerprints(signal.sdp);
        try { await pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });if(!dead)finishRestart(); } catch { stop(); }
      },
      async restart(signal) {
        if(dead || callLease || initiator || !authenticated || !opened || restartUsed || !sameRemote(signal)
          || signal.session===session || restartParent(signal.sdp)!==session || !validAxonSdp(signal.sdp,retainedMedia))return;
        beginRestart();session=signal.session;entry.session=session;
        try{
          await pc.setRemoteDescription({type:'offer',sdp:signal.sdp});
          if(dead)return;
          await describe('answer',true);if(!dead)finishRestart();
        }catch{stop('restart-failed');}
      },
    };
    entries.set(account, entry);
    return { wire, entry,
      async start(offer?: AxonSignal) {
        try {
          if (initiator) attach(pc.createDataChannel(LABEL, { ordered: true, protocol: LABEL }));
          else { if (!offer || !validAxonSdp(offer.sdp)) { stop(); return; } remoteDevice=offer.device;remoteFingerprint=fingerprints(offer.sdp);await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp }); }
          if (!dead) await describe(initiator ? 'offer' : 'answer');
        } catch { stop(); }
      },
    };
  }
  return {
    borrowCall:(account:string,device:string,id:string)=>entries.get(account)?.borrow(device,id)??null,
    canStream:(account:string,device:string)=>entries.get(account)?.canStream(device)??false,
    openStream:(account:string,device:string,wideRtc?:boolean)=>{const entry=entries.get(account);if(!entry)throw Error('RTC peer unavailable');return entry.stream(device,wideRtc);},
    listenStreams(handler:(account:string,device:string,lane:RtcAttachmentLane)=>boolean){incomingStream=handler;return ()=>{if(incomingStream===handler)incomingStream=undefined;};},
    async connect(candidate: NeuronCandidate, context: ConnectionContext): Promise<AxonWire> {
      const own = d.account(), generation = epoch;
      if (!own || own >= candidate.account || !candidate.endpoint.startsWith('rtc:') || context.signal.aborted) throw Error('Invalid RTC route');
      const session = await d.random();
      if (generation !== epoch || own !== d.account() || context.signal.aborted) throw Error('RTC attempt canceled');
      const item = make(candidate.account, session, candidate.endpoint.slice(4), true);
      const abort = () => item.entry.stop(); context.signal.addEventListener('abort', abort, { once: true });
      const close = item.wire.close; item.wire.close = reason => { context.signal.removeEventListener('abort', abort); close(reason); };
      void item.start(); return item.wire;
    },
    receive(signal: AxonSignal, via: string) {
      if (signal.target !== d.account() || signal.expiresAt <= d.now()) return;
      const old = entries.get(signal.record.account);
      if (signal.kind === 'answer') {
        if (old && old.session === signal.session && old.via === via) void old.answer(signal);
        return;
      }
      if (signal.record.account >= signal.target) return;
      if(old){if(old.via===via)void old.restart(signal);return;}
      if(!validAxonSdp(signal.sdp))return;
      if(restartParent(signal.sdp))return;
      let item: ReturnType<typeof make>;
      try { item = make(signal.record.account, signal.session, via, false); } catch { return; }
      if (!d.accept({ account: signal.record.account, endpoint: `rtc:${via}`, route: 'internet', expiresAt: signal.expiresAt }, item.wire)) { item.entry.stop(); return; }
      void item.start(signal);
    },
    snapshot: () => [...entries.values()].map(e => ({ account: e.account, via:e.via, open: e.open(),...e.diagnostics() })),
    stop() { epoch++; for (const entry of [...entries.values()]) entry.stop(); },
  };
}
