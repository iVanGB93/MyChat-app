import { createRtcAxonTransport } from './rtcAxonTransport';
import { createIdentityNetwork } from './identityNetwork';
import { createNativeAxonConnector, adoptNativeAxonWire, type NativeAxonTransport } from './nativeAxonTransport';
import {createBluetoothAxon,isBluetoothAxon,type NativeBluetoothAxon} from './bluetoothAxonTransport';

export type LanAdvertisement = {state:'inactive'} | {
  state:'registering'|'advertising'; host:string; port:number; service:string;
};

export interface NativeAxonLan extends NativeAxonTransport, NativeBluetoothAxon {
  axonLanEvents?():boolean;
  axonLanAvailable?():boolean|null;
  addListener?(event:string,listener:()=>void):{remove():void};
  axonLanStart(account: string): Promise<void>;
  axonLanStop(): void;
  axonLanSnapshot(): { active: boolean; advertisement?:LanAdvertisement; peers: { account: string; host: string; port: number }[] };
  axonAccept(): Promise<{ id: string; account: string; host: string; hello: string } | null>;
  axonClaim(id: string): void;
}
type Dependencies = Omit<Parameters<typeof createIdentityNetwork>[0], 'connect'> & {
  remembered?():import('./neuronConnections').NeuronCandidate[];
  recoveryPeers?(): ReadonlySet<string> | undefined;
  bluetoothForeground?():boolean;
  onStartupPhase?(phase:'bootstrap'|'expanded'):void;
  native: NativeAxonLan;
  rtc?: Pick<Parameters<typeof createRtcAxonTransport>[0], 'random' | 'createConnection' | 'sign' | 'authenticated' | 'wait' | 'mediaLane' | 'streamCredit' | 'sendAttachmentBinary' | 'wideAttachmentFrames'>;
  internet?: { ready?():boolean; connect: Parameters<typeof createIdentityNetwork>[0]['connect'];
    peers: { account: string; endpoint: string; preferredBootstrap?: boolean }[] };
};
const BOOTSTRAP_HEAD_START_MS=3000;
const validAccount = (id: string) => /^axonic:1:[0-9a-f]{64}$/.test(id);
/** One current signaling route per destination, using the existing local peer
 * ranking. Discovery iteration order must not silently override that choice. */
export function rankedRtcIntroductions<T extends {account:string;via:string;expiresAt:number}>(
  introductions:readonly T[], connections:readonly {account:string;state:string}[], now:number,
):T[]{
  const rank=new Map(connections.filter(c=>c.state==='connected').map((c,i)=>[c.account,i]));
  const selected=new Map<string,T>();
  for(const peer of introductions){
    if(peer.expiresAt<=now||!rank.has(peer.via))continue;
    const old=selected.get(peer.account);
    if(!old||rank.get(peer.via)!<rank.get(old.via)!||peer.via===old.via&&peer.expiresAt>old.expiresAt)selected.set(peer.account,peer);
  }
  return [...selected.values()];
}
/** Combines LAN discovery with authenticated Internet routes. */
export function createLanIdentityRuntime(d: Dependencies) {
  const lan = createNativeAxonConnector(d.native);
  // The first unrestricted route pass reserves discovery for the saved AoN.
  // Recovery can already have its own authenticated session when normal work joins.
  let startupUntil:number|undefined;
  const routesReady=()=>d.internet?.ready?.()!==false;
  const preferredBootstrap=()=>d.internet?.peers.find(peer=>peer.preferredBootstrap);
  const bootstrapOnly=()=>startupUntil!==0&&!!preferredBootstrap();
  // Discovery can retain a vanished Wi-Fi peer. A failed dial must not let
  // that advertisement suppress an independently authenticated RTC route.
  const failedLan = new Map<string, number>();
  const deferLan = (account: string) => {
    if (failedLan.size < 128 || failedLan.has(account)) failedLan.set(account, d.now() + 120_000);
  };
  const lanDeferred = (account: string) => (failedLan.get(account) ?? 0) > d.now();
  const streamRequests=new Map<string,{device:string;until:number}>();
  let rtc: ReturnType<typeof createRtcAxonTransport> | null = null;
  const network = createIdentityNetwork({ ...d, limit: d.limit ?? 5,
    clockReference: candidate=>d.internet?.peers.some(peer=>peer.account===candidate.account&&peer.endpoint===candidate.endpoint)===true,
    allowRoute: candidate=>{
      const peers=d.recoveryPeers?.();
      const configured=()=>d.internet?.peers.some(peer=>peer.account===candidate.account&&peer.endpoint===candidate.endpoint)===true;
      if(peers)return peers.has(candidate.account)&&configured();
      if(isBluetoothAxon(candidate)) return bluetoothCurrent() && bluetooth?.allows(candidate)===true;
      if(!routesReady())return false;
      if(candidate.route==='internet'&&candidate.endpoint.startsWith('wss:')&&!configured())return false;
      if(!bootstrapOnly())return true;
      const preferred=preferredBootstrap();
      return candidate.route==='internet'&&candidate.account===preferred?.account&&candidate.endpoint===preferred.endpoint;
    },
    onSignal: (signal, via) => rtc?.receive(signal, via),
    connect: async (candidate, context) => {
      if (isBluetoothAxon(candidate) && bluetooth) return bluetooth.connect(candidate,context);
      if (candidate.endpoint.startsWith('rtc:') && rtc) return rtc.connect(candidate, context);
      if (candidate.route === 'internet' && d.internet) return d.internet.connect(candidate, context);
      try {
        const wire = await lan(candidate, context);
        return { ...wire, listen(message, closed) {
          return wire.listen(message, () => {
            if (!context.signal.aborted) deferLan(candidate.account);
            closed();
          });
        } };
      } catch (error) { deferLan(candidate.account); throw error; }
    } });
  function bluetoothCurrent() {
    if (disposed || d.bluetoothForeground?.()!==true || d.recoveryPeers?.()) return false;
    const identity=d.identity.status();
    return identity.state==='unlocked' && !identity.busy;
  }
  const bluetooth=createBluetoothAxon(d.native,{
    now:d.now,current:bluetoothCurrent,offer:network.offer,accept:network.accept,changed:()=>d.onWorkChanged?.(),
  });
  if (d.rtc) rtc = createRtcAxonTransport({ ...d.rtc, account: () => network.snapshot().account,
    now: d.now, send: network.sendSignal, accept: network.accept });
  let rtcAccount: string | null = null;
  let active: { account: string; abort: AbortController } | null = null;
  let lanAdvertisement:LanAdvertisement|null = null;
  let starting = false, disposed = false, retryAt = 0, error: string | null = null;
  function stopLan() {
    lanAdvertisement = null;
    const old = active; active = null; old?.abort.abort();
    try { d.native.axonLanStop(); } catch { /* Native lifecycle also closes sockets. */ }
  }
  async function accept(own: NonNullable<typeof active>) {
    while (!disposed && active === own && !own.abort.signal.aborted) {
      let incoming: Awaited<ReturnType<NativeAxonLan['axonAccept']>> = null;
      try {
        incoming = await d.native.axonAccept();
        if (!incoming) { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
        if (active !== own || own.abort.signal.aborted || !validAccount(incoming.account) || incoming.account >= own.account) {
          d.native.axonClose(incoming.id); continue;
        }
        d.native.axonClaim(incoming.id);
        const wire = await adoptNativeAxonWire(d.native, incoming.id, incoming.hello, { signal: own.abort.signal, onClosed() {} });
        if (active !== own) { wire.close(); continue; }
        network.accept({ account: incoming.account, endpoint: `accepted:${incoming.id}`, route: 'lan', expiresAt: d.now() + 60_000 }, wire);
      } catch {
        if (incoming) { try { d.native.axonClose(incoming.id); } catch { /* Already closed. */ } }
        if (active === own) { error = 'LAN listener unavailable'; retryAt = d.now() + 5000; stopLan(); }
        return;
      }
    }
  }
  function reconcile() {
    const state = network.snapshot();
    if (!bluetoothCurrent()) bluetooth?.stop();
    if (rtcAccount !== state.account || state.state !== 'active') { rtc?.stop();streamRequests.clear(); rtcAccount = state.account; }
    const desired = !disposed && routesReady() && !bootstrapOnly() && !d.recoveryPeers?.() && state.state === 'active' ? state.account : null;
    if (active && active.account !== desired) stopLan();
    if (!desired || active || starting || d.now() < retryAt) return state;
    if (d.native.axonLanAvailable?.()===false) {
      error = 'Connect to Wi-Fi to discover nearby neurons';
      return state;
    }
    starting = true;
    const own = { account: desired, abort: new AbortController() }; active = own;
    void d.native.axonLanStart(desired).then(() => {
      if (disposed || active !== own || own.abort.signal.aborted) { d.native.axonLanStop(); return; }
      error = null; void accept(own);
    }).catch(() => {
      if (active === own) { error = 'Connect to Wi-Fi to discover nearby neurons'; retryAt = d.now() + 5000; stopLan(); }
    }).finally(() => { starting = false;d.onWorkChanged?.(); });
    return state;
  }
  const unsubscribe = d.identity.subscribe(reconcile);
  const eventDiscovery=d.native.axonLanEvents?.()===true&&!!d.native.addListener;
  const discoveryListener=eventDiscovery?d.native.addListener!('axonLanChanged',()=>d.onWorkChanged?.()):null;
  return {
    bluetooth,
    nextDeadline:()=>disposed?Infinity:Math.min(network.nextDeadline(),startupUntil||Infinity,retryAt>d.now()?retryAt:Infinity,d.now()+(eventDiscovery?30000:5000)),
    tick() {
      if (disposed) return;
      const recoveryPeers = d.recoveryPeers?.();
      if(!recoveryPeers&&!routesReady()){network.tick();return;}
      const now=d.now(),preferred=recoveryPeers?undefined:preferredBootstrap();
      if(startupUntil===undefined&&network.snapshot().state==='active'){
        startupUntil=preferred?now+BOOTSTRAP_HEAD_START_MS:0;
        if(preferred)d.onStartupPhase?.('bootstrap');
      }
      if(startupUntil&&now>=startupUntil){
        startupUntil=0;d.onStartupPhase?.('expanded');
      }
      const state=reconcile();
      if (recoveryPeers) {
        for (const peer of d.internet?.peers ?? []) {
          if (recoveryPeers.has(peer.account)) network.offer({...peer,route:'internet',expiresAt:now+60000});
        }
        network.tick();
        return;
      }
      if(bootstrapOnly()&&preferred){
        network.offer({...preferred,route:'internet',expiresAt:now+60000});
        network.tick();
        return;
      }
      for (const [account, until] of failedLan) if (until <= now) failedLan.delete(account);
      for(const peer of d.remembered?.().slice(0,16)??[]){if(peer.expiresAt>now&&!lanDeferred(peer.account))network.offer(peer);}
      const internetPeers=d.internet?.peers.slice(0,10)??[];
      for (const peer of internetPeers) {
        network.offer({ ...peer, route: 'internet', expiresAt: now + 60_000 });
      }
      const nearby = new Set<string>();
      if (active && (!starting || rtc)) {
        try {
          const snapshot = d.native.axonLanSnapshot();
          lanAdvertisement = snapshot.advertisement ?? null;
          if (snapshot.active) for (const peer of snapshot.peers) nearby.add(peer.account);
          if (!starting) {
            if (!snapshot.active) { error = 'Wi-Fi discovery stopped'; retryAt = now + 5000; stopLan(); }
            else for (const peer of snapshot.peers.slice(0, 32)) {
              // The lower account dials and the higher account accepts.
              if (!validAccount(peer.account) || peer.account <= active.account || (rtc && lanDeferred(peer.account))) continue;
              network.offer({ account: peer.account, endpoint: `axon-lan://${peer.host}:${peer.port}`, route: 'lan', expiresAt: now + 60_000 });
            }
          }
        } catch { if (!starting) { error = 'LAN discovery unavailable'; retryAt = now + 5000; stopLan(); } }
      }
      if (rtc) {
        // An introduction is a signaling locator, not proof that an endpoint
        // supports RTC. Keep the configured direct route to a bootstrap peer.
        for (const peer of rankedRtcIntroductions(state.introductions,state.pool?.connections??[],now)) if (state.account && state.account < peer.account
          && !internetPeers.some(seed=>seed.account===peer.account)
          && (!nearby.has(peer.account) || lanDeferred(peer.account)))
          network.offer({ account: peer.account, endpoint: 'rtc:' + peer.via, route: 'internet', expiresAt: peer.expiresAt });
        // Signed signaling travels over the existing authenticated control link.
        // Only a real transfer requests this promotion. The pool retains LAN
        // until RTC authentication succeeds, with its usual limits and backoff.
        for(const [peer,wanted] of streamRequests){
          if(wanted.until<=now){streamRequests.delete(peer);continue;}
          if(state.account&&state.account<peer
            &&network.attachmentStreamPeer(peer)?.device===wanted.device)
            network.offer({account:peer,endpoint:'rtc:'+peer,route:'internet',expiresAt:now+30000});
        }
      }
      bluetooth?.offerPending();
      network.tick();
    },
    setLimit: network.setLimit,
    // A real local foreground transition permits a fresh LAN attempt. Periodic
    // discovery refreshes still preserve the stale-peer backoff.
    resume(peer?:string) { if(!peer){retryAt=0;failedLan.clear();}network.resume(peer); },
    sendTestMessage: network.sendTestMessage,
    sendChatMessage: network.sendChatMessage,
    acquireCallPeer(account:string,device:string,id:string,current:()=>boolean):Promise<import('./sharedRtcCall').SharedRtcCallLease>{
      return new Promise((resolve,reject)=>{
        let done=false,off=()=>{};
        const timer=setTimeout(()=>finish(null),25000);
        const finish=(lease:import('./sharedRtcCall').SharedRtcCallLease|null)=>{
          if(done){lease?.release();return;}done=true;clearTimeout(timer);off();
          if(lease)resolve(lease);else reject(Error('Shared peer connection unavailable'));
        };
        const attempt=()=>{
          if(disposed||!current()){finish(null);return;}
          const lease=rtc?.borrowCall(account,device,id);if(lease){
            const release=network.retainCallPeer(account);let released=false;
            finish({...lease,release(){if(released)return;released=true;lease.release();release();d.onWorkChanged?.();}});return;
          }
          if(network.attachmentStreamPeer(account)?.device===device){
            if(streamRequests.has(account)||streamRequests.size<5)streamRequests.set(account,{device,until:d.now()+30000});
            d.onWorkChanged?.();
          }
        };
        off=network.subscribeTopology(attempt);attempt();
      });
    },
    subscribeConnected:network.subscribeConnected,profileOfferPeers:network.profileOfferPeers,
    custodyRequest: network.custodyRequest,groupCustodians:network.groupCustodians,
    attachmentStreams:{available:(account:string,device:string)=>rtc?.canStream(account,device)??false,
      unavailableReason(account:string,device:string){
        const state=network.snapshot();
        if(disposed||state.state!=='active'||!state.account)return 'inactive-account';
        if(!rtc||!d.rtc?.streamCredit)return 'native-unavailable';
        if(network.attachmentStreamPeer(account)?.device!==device)return 'peer-stream-unsupported';
        return 'route-not-ready';
      },
      request(account:string,device:string){
        const state=network.snapshot();
        if(disposed||!rtc||!d.rtc?.streamCredit||state.state!=='active'||!state.account
          ||network.attachmentStreamPeer(account)?.device!==device)return false;
        for(const [peer,wanted] of streamRequests)if(wanted.until<=d.now())streamRequests.delete(peer);
        if(!streamRequests.has(account)&&streamRequests.size>=5)return false;
        streamRequests.set(account,{device,until:d.now()+30000});d.onWorkChanged?.();return true;
      },
      supportsWideFrames:()=>d.rtc?.wideAttachmentFrames===true,
      open:(account:string,device:string,wideRtc?:boolean)=>{if(!rtc)throw Error('RTC unavailable');return rtc.openStream(account,device,wideRtc);},
      listen:(handler:Parameters<NonNullable<typeof rtc>['listenStreams']>[0])=>rtc?.listenStreams(handler)??(()=>{})},
    supportsWssBinary:network.supportsWssBinary,sendWssBinary:network.sendWssBinary,wssStreamPeer:network.wssStreamPeer,sendWssStream:network.sendWssStream,
    subscribeTopology:network.subscribeTopology,eventCallPeers:network.eventCallPeers,
    profilePeers:network.profilePeers,timestampPeers:network.timestampPeers,sharedAttachmentPeers:network.sharedAttachmentPeers,attachmentPeers:network.attachmentPeers,attachmentRequest:network.attachmentRequest,
    attachmentBlockStreamPeers:network.attachmentBlockStreamPeers,attachmentBulkPeers:network.attachmentBulkPeers,attachmentBulkRequest:network.attachmentBulkRequest,
    attachmentUploadBatchPeers:network.attachmentUploadBatchPeers,
    attachmentBatchChunks:network.attachmentBatchChunks,
    attachmentBatchWindow:network.attachmentBatchWindow,
    pushRequest: network.pushRequest,
    pushPeers: network.pushPeers,
    mediaRelayPeers:network.mediaRelayPeers,
    sendRelayedMedia:network.sendRelayedMedia,
    forwardMedia:network.forwardMedia,
    relayPeers: network.relayPeers,
    callRelayRequest: network.callRelayRequest,
    callPeers: network.callPeers,
    mediaContexts: network.mediaContexts,
    callMediaRequest: network.callMediaRequest,
    callControlRequest: network.callControlRequest,
    directoryPeers: network.directoryPeers,
    directoryRequest: network.directoryRequest,
    custodians: network.custodians,eventCustodians:network.eventCustodians,
    connectionView: network.connectionView,
    snapshot: () => ({ ...network.snapshot(), rtc: rtc?.snapshot() ?? [], discovering: !!active && !starting,
      lanAdvertisement, bluetoothListening:bluetooth?.listening()??false, error }),
    stop() { if (disposed) return; disposed = true; bluetooth?.stop(); discoveryListener?.remove();unsubscribe(); rtc?.stop(); network.stop(); stopLan(); failedLan.clear();streamRequests.clear(); },
  };
}
