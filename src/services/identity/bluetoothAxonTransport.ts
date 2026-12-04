import {openNativeWire} from './nativeAxonTransport';
import type {AxonWire} from './persistentAxon';
import type {ConnectionContext, NeuronCandidate} from './neuronConnections';

type Incoming = {id:string; account:string; hello:string};
export type PairedAxonDevice = {name:string; address:string};
export interface NativeBluetoothAxon {
  axonBluetoothPaired?():Promise<PairedAxonDevice[]>;
  axonBluetoothListen?():Promise<void>;
  axonBluetoothAccept?():Promise<Partial<Incoming>|null>;
  axonBluetoothConnect?(address:string):Promise<string>;
  axonBluetoothRead?(id:string):Promise<string>;
  axonBluetoothWrite?(id:string,raw:string):Promise<boolean>;
  axonBluetoothClose?(id:string):void;
  axonBluetoothStop?():void;
}
export const isBluetoothAxon = (candidate:NeuronCandidate) =>
  candidate.route==='private' && candidate.endpoint.startsWith('bluetooth:');
const addressPattern = /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const accountPattern = /^axonic:1:[0-9a-f]{64}$/;

export function createBluetoothAxon(native:NativeBluetoothAxon, d:{
  now():number;
  current():boolean;
  offer(candidate:NeuronCandidate):boolean;
  accept(candidate:NeuronCandidate, wire:AxonWire):boolean;
  changed():void;
}) {
  const {axonBluetoothRead,axonBluetoothWrite,axonBluetoothClose,axonBluetoothStop,axonBluetoothAccept,
    axonBluetoothListen,axonBluetoothConnect,axonBluetoothPaired}=native;
  if (!axonBluetoothRead || !axonBluetoothWrite || !axonBluetoothClose || !axonBluetoothStop ||
    !axonBluetoothAccept || !axonBluetoothListen || !axonBluetoothConnect || !axonBluetoothPaired) return null;
  const stopNative=()=>axonBluetoothStop.call(native);
  const acceptNative=()=>axonBluetoothAccept.call(native);
  const socket = {
    axonRead:(id:string)=>axonBluetoothRead.call(native,id),
    axonWrite:(id:string,raw:string)=>axonBluetoothWrite.call(native,id,raw),
    axonClose:(id:string)=>axonBluetoothClose.call(native,id),
  };
  let listening:AbortController|null=null;
  let outgoing:NeuronCandidate|null=null;
  function stop() {
    const hadWork=!!listening||!!outgoing;
    listening?.abort();
    listening=null;outgoing=null;
    if (hadWork) {
      stopNative();
      d.changed();
    }
  }
  async function acceptLoop(own:AbortController) {
    try {
      while (!own.signal.aborted && d.current()) {
        const incoming = await acceptNative();
        if (!incoming) break;
        const {id, account, hello}=incoming;
        if (!id) continue;
        if (own.signal.aborted || !d.current() || !account || !accountPattern.test(account) || !hello) {
          socket.axonClose(id);
          continue;
        }
        const wire=await openNativeWire(socket,{signal:own.signal,onClosed(){}},async()=>id,hello,true);
        d.accept({account,endpoint:'bluetooth:accepted',route:'private',expiresAt:d.now()+60_000},wire);
      }
    } catch { /* A disconnected native listener releases its pending accept. */ }
    finally { if (listening===own) stop(); }
  }
  return {
    listening:()=>listening!==null,
    paired:()=>axonBluetoothPaired.call(native),
    offerPending(){if(outgoing && outgoing.expiresAt>d.now())d.offer(outgoing);},
    allows:(candidate:NeuronCandidate)=>candidate.endpoint==='bluetooth:accepted'?!!listening:
      outgoing?.account===candidate.account && outgoing.endpoint===candidate.endpoint,
    async listen() {
      if (!d.current() || listening) throw Error('Bluetooth listener unavailable');
      const own=new AbortController();listening=own;
      try { await axonBluetoothListen.call(native); }
      catch(error) { if (listening===own) stop(); throw error; }
      if (listening!==own || !d.current()) { if (listening===own) stop(); return; }
      d.changed();
      void acceptLoop(own);
    },
    dial(account:string,address:string) {
      if (!d.current() || !accountPattern.test(account) || !addressPattern.test(address)) throw Error('Invalid Bluetooth peer');
      const candidate:NeuronCandidate={account,endpoint:'bluetooth:'+address,route:'private',expiresAt:d.now()+60_000};
      if (!d.offer(candidate)) throw Error('Bluetooth peer unavailable');
      outgoing=candidate;
      d.changed();
    },
    async connect(candidate:NeuronCandidate,context:ConnectionContext) {
      const address=candidate.endpoint.slice('bluetooth:'.length);
      if (!d.current() || outgoing?.account!==candidate.account || outgoing.endpoint!==candidate.endpoint ||
        !addressPattern.test(address) || context.signal.aborted) throw Error('Bluetooth route unavailable');
      return openNativeWire(socket,context,()=>axonBluetoothConnect.call(native,address),undefined,true);
    },
    stop,
  };
}
