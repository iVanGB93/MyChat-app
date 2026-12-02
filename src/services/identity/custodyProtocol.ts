/** Experimental offline envelope. Separate from connection-bound direct test packets. */
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { publicDevice, recordDigest, validAccountId, verifyRecord, type IdentityRecord } from './identityProtocol.ts';
import type { IdentityRecordStore } from './identityAdmission.ts';
import {validReceivedRoute,type ReceivedRoute} from './deliveryEvidence.ts';
export const CUSTODY_TTL = 24 * 60 * 60 * 1000;
export interface CustodyEnvelope {
  version: 1; kind: 'envelope'; id: string; sender: string; senderDevice: string;
  recipient: string; recipientDevice: string; created: number; expires: number;
  ephemeral: string; nonce: string; ciphertext: string; signature: string;
  /** Optional signed public wake metadata; older custodians can ignore it. */
  wakeSignature?: string;
  wakeMode?: 'silent';
}
export interface CustodyReceipt {
  version: 1; kind: 'receipt'; id: string; sender: string; recipient: string;
  recipientDevice: string; expires: number; digest: string; signature: string;
  route?:ReceivedRoute;routeSignature?:string;
}
export interface RelayCustodyStamp {
  version:1; relay:string; device:string; acceptedAt:number; signature:string;
}
const hex = (v: unknown, n: number): v is string => typeof v === 'string' && v.length === n * 2 && /^[a-f0-9]+$/.test(v);
const bytes = (v: unknown[]) => utf8ToBytes(JSON.stringify(v));
const header = (e: CustodyEnvelope) => ['axonic-custody-envelope-v1', e.id, e.sender, e.senderDevice,
  e.recipient, e.recipientDevice, e.created, e.expires, e.ephemeral, e.nonce];
const signedEnvelope = (e: CustodyEnvelope) => bytes([...header(e), e.ciphertext]);
const signedReceipt = (r: CustodyReceipt) => bytes(['axonic-custody-receipt-v1', r.id, r.sender, r.recipient, r.recipientDevice, r.expires, r.digest]);
const signedRoute=(r:CustodyReceipt)=>bytes(['axonic-custody-route-v1',r.signature,r.route!.sources,r.route!.partial]);
export const custodyDigest = (e: CustodyEnvelope) => bytesToHex(sha256(bytes([bytesToHex(signedEnvelope(e)), e.signature])));
/** Diagnostic correlation only; never used to authorize or deduplicate a wake. */
export const custodyWakeTraceId=(digest:string)=>bytesToHex(sha256(utf8ToBytes('axonic-wake-trace-v1:'+digest))).slice(0,24);
type CustodyWake = {version:1;id:string;sender:string;senderDevice:string;recipient:string;recipientDevice:string;expires:number;digest:string;signature:string;wakeMode?:'silent'};
const wakeBody=(e:CustodyWake)=>bytes(['axonic-custody-wake-v1',e.version,e.id,e.sender,e.senderDevice,e.recipient,e.recipientDevice,e.expires,e.digest,...(e.wakeMode==='silent'?['silent']:[])]);
const wakeFields=(e:CustodyEnvelope):CustodyWake=>({version:1,id:e.id,sender:e.sender,senderDevice:e.senderDevice,recipient:e.recipient,recipientDevice:e.recipientDevice,expires:e.expires,digest:custodyDigest(e),signature:e.wakeSignature??'',...(e.wakeMode==='silent'?{wakeMode:'silent' as const}:{})});
// Conservative data budget leaves room for FCM routing fields. No plaintext is added.
export const CUSTODY_WAKE_DATA_BYTES=3500;
export function createCustodyWake(e:CustodyEnvelope,record:IdentityRecord,inline=false,custodian?:string){
  if(!e.wakeSignature)return null;
  const data:{type:string;event:string;record:string;envelope?:string;custodian?:string}={type:'neuron_message',event:JSON.stringify(wakeFields(e)),record:recordDigest(record),
    ...(custodian&&validAccountId(custodian)?{custodian}:{})};
  if(inline){const envelope=JSON.stringify(e);if(utf8ToBytes(JSON.stringify({...data,envelope})).length<=CUSTODY_WAKE_DATA_BYTES)data.envelope=envelope;}
  return data;
}
/** Optional ciphertext must match the signed wake; normal inbox admission verifies it again. */
export function custodyWakeEnvelope(data:unknown,event:CustodyWake,now:number):CustodyEnvelope|null{
  const raw=(data as {envelope?:unknown})?.envelope;
  if(typeof raw!=='string'||raw.length>CUSTODY_WAKE_DATA_BYTES)return null;
  const e=parseCustody(raw,now);
  // Envelope content signatures do not bind optional wake metadata. Do not
  // admit an inline copy that lost/changed the verified presentation flag.
  // Leave the signed hint valid; recovery can fetch the original relay copy.
  return e?.kind==='envelope'&&e.id===event.id&&e.sender===event.sender&&e.senderDevice===event.senderDevice&&e.recipient===event.recipient&&e.recipientDevice===event.recipientDevice&&e.expires===event.expires&&custodyDigest(e)===event.digest&&e.wakeMode===event.wakeMode&&e.wakeSignature===event.signature?e:null;
}
/** Wake verification needs only pinned public keys; private keys never enter FCM. */
export function verifyCustodyWake(data:unknown,record:IdentityRecord,account:string,device:string,now:number):CustodyWake|null{
  try{
    const d=data as {type:string;event:string;record:string};
    if(!d||d.type!=='neuron_message'||typeof d.event!=='string'||d.event.length>2048||d.record!==recordDigest(record)||!verifyRecord(record,now))return null;
    const e=JSON.parse(d.event) as CustodyWake;
    if(e.version!==1||e.sender!==record.account||e.recipient!==account||e.recipientDevice!==device||e.sender===e.recipient
      ||!hex(e.id,32)||!hex(e.senderDevice,32)||!hex(e.digest,32)||!hex(e.signature,64)||!Number.isSafeInteger(e.expires)||e.expires<=now||e.expires>now+CUSTODY_TTL)return null;
    if(e.wakeMode!==undefined&&e.wakeMode!=='silent')return null;
    const signer=record.devices.find(v=>v.id===e.senderDevice);
    return signer&&ed25519.verify(hexToBytes(e.signature),wakeBody(e),hexToBytes(signer.signing),{zip215:false})?e:null;
  }catch{return null;}
}
export function parseCustody(raw: string, now: number): CustodyEnvelope | CustodyReceipt | null {
  if (typeof raw !== 'string' || raw.length > 7000 || !Number.isSafeInteger(now) || now < 0) return null;
  try {
    const p = JSON.parse(raw);
    if (!p || p.version !== 1 || !hex(p.id, 32) || !validAccountId(p.sender) || !validAccountId(p.recipient)
      || p.sender === p.recipient || !hex(p.recipientDevice, 32) || !hex(p.signature, 64)
      || !Number.isSafeInteger(p.expires) || p.expires <= now || p.expires > now + CUSTODY_TTL) return null;
    if (p.kind === 'envelope' && hex(p.senderDevice, 32) && hex(p.ephemeral, 32) && hex(p.nonce, 24)
      && typeof p.ciphertext === 'string' && p.ciphertext.length >= 34 && p.ciphertext.length <= 4128 && /^(?:[a-f0-9]{2})+$/.test(p.ciphertext)
      && Number.isSafeInteger(p.created) && p.created >= 0 && p.created <= now + 30000 && p.expires > p.created && p.expires - p.created <= CUSTODY_TTL) {
      const { version, kind, id, sender, senderDevice, recipient, recipientDevice, created, expires, ephemeral, nonce, ciphertext, signature } = p;
      if(p.wakeMode!==undefined&&p.wakeMode!=='silent')return null;
      if(p.wakeSignature!==undefined&&!hex(p.wakeSignature,64))return null;
      return { version, kind, id, sender, senderDevice, recipient, recipientDevice, created, expires, ephemeral, nonce, ciphertext, signature,...(p.wakeSignature?{wakeSignature:p.wakeSignature}:{}),...(p.wakeMode==='silent'?{wakeMode:'silent' as const}:{}) };
    }
    if (p.kind === 'receipt' && hex(p.digest, 32)) {
      if((p.route===undefined)!==(p.routeSignature===undefined)||p.route!==undefined&&(!validReceivedRoute(p.route)||p.route.sources.includes(p.recipient)||!hex(p.routeSignature,64)))return null;
      const { version, kind, id, sender, recipient, recipientDevice, expires, digest, signature } = p;
      return { version, kind, id, sender, recipient, recipientDevice, expires, digest, signature,...(p.route?{route:p.route,routeSignature:p.routeSignature}:{}) };
    }
  } catch { /* Malformed packets are not admission requests. */ }
  return null;
}
export async function verifyCustody(p: CustodyEnvelope | CustodyReceipt, records: IdentityRecordStore, now: number) {
  try {
    if (!parseCustody(JSON.stringify(p), now)) return false;
    const signer = await records.read(p.kind === 'envelope' ? p.sender : p.recipient);
    if (!signer || signer.account !== (p.kind === 'envelope' ? p.sender : p.recipient) || !verifyRecord(signer, now)) return false;
    const device = signer.devices.find(d => d.id === (p.kind === 'envelope' ? p.senderDevice : p.recipientDevice));
    if (!device) return false;
    return ed25519.verify(hexToBytes(p.signature), p.kind === 'envelope' ? signedEnvelope(p) : signedReceipt(p), hexToBytes(device.signing), { zip215: false })&&(p.kind!=='receipt'||!p.route||ed25519.verify(hexToBytes(p.routeSignature!),signedRoute(p),hexToBytes(device.signing),{zip215:false}));
  } catch { return false; }
}
/** Sender-controlled presentation intent; never authorizes plaintext actions. */
export function silentCustodyText(text:string){
  try{return ['axonic-root-action-v1','axonic-root-group-action-v1',
    'axonic-avatar-part-v1','axonic-avatar-request-v1','axonic-avatar-fetch-v1','axonic-avatar-offer-v1',
    'axonic-group-members-v1','axonic-group-leave-v1','axonic-group-recover-v1','axonic-group-backup-v1','axonic-group-recovery-offer-v1',
  ].includes(JSON.parse(text)?.[0]);}catch{return false;}
}
export async function sealCustody(d: { record: IdentityRecord; signingSeed: Uint8Array; encryptionSeed: Uint8Array;
  recipient: IdentityRecord; recipientDevice: string; id: string; text: string; silent?:boolean; now: number; random(n: number): Promise<Uint8Array> }): Promise<CustodyEnvelope> {
  const device = publicDevice(d.signingSeed, d.encryptionSeed), recipient = d.recipient.devices.find(v => v.id === d.recipientDevice);
  if (!verifyRecord(d.record, d.now) || !verifyRecord(d.recipient, d.now) || !d.record.devices.some(v => v.id === device.id)
    || !recipient || d.record.account === d.recipient.account || !hex(d.id, 32) || typeof d.text !== 'string'
    || !d.text.length || utf8ToBytes(d.text).length > 2048) throw Error('Invalid custody message');
  const secret = await d.random(32); let shared: Uint8Array | undefined, key: Uint8Array | undefined;
  const plain = utf8ToBytes(d.text);
  try {
    const nonce = await d.random(24); if (secret.length !== 32 || nonce.length !== 24) throw Error('Invalid randomness');
    const e: CustodyEnvelope = { version: 1, kind: 'envelope', id: d.id, sender: d.record.account, senderDevice: device.id,
      // Leave headroom for a slower peer without extending its retention cap.
      recipient: d.recipient.account, recipientDevice: recipient.id, created: d.now, expires: d.now + CUSTODY_TTL - 30_000,
      ephemeral: bytesToHex(x25519.getPublicKey(secret)), nonce: bytesToHex(nonce), ciphertext: '', signature: '',...(d.silent||silentCustodyText(d.text)?{wakeMode:'silent' as const}:{}) };
    const aad = bytes(header(e)); shared = x25519.getSharedSecret(secret, hexToBytes(recipient.encryption));
    key = hkdf(sha256, shared, sha256(aad), utf8ToBytes('axonic-custody-key-v1'), 32);
    e.ciphertext = bytesToHex(xchacha20poly1305(key, nonce, aad).encrypt(plain));
    e.signature = bytesToHex(ed25519.sign(signedEnvelope(e), d.signingSeed));
    e.wakeSignature=bytesToHex(ed25519.sign(wakeBody(wakeFields(e)),d.signingSeed));return e;
  } finally { secret.fill(0); shared?.fill(0); key?.fill(0); plain.fill(0); }
}
/** Caller verifies the envelope against current pinned records before decrypting. */
export function openCustody(e: CustodyEnvelope, account: string, signingSeed: Uint8Array, encryptionSeed: Uint8Array): string {
  if (e.recipient !== account || e.recipientDevice !== publicDevice(signingSeed, encryptionSeed).id) throw Error('Wrong custody recipient');
  const aad = bytes(header(e)), shared = x25519.getSharedSecret(encryptionSeed, hexToBytes(e.ephemeral));
  let key: Uint8Array | undefined, plain: Uint8Array | undefined;
  try {
    key = hkdf(sha256, shared, sha256(aad), utf8ToBytes('axonic-custody-key-v1'), 32);
    plain = xchacha20poly1305(key, hexToBytes(e.nonce), aad).decrypt(hexToBytes(e.ciphertext));
    const text = new TextDecoder().decode(plain);
    if (!text.length || plain.length > 2048 || bytesToHex(utf8ToBytes(text)) !== bytesToHex(plain)) throw Error('Invalid custody text');
    return text;
  } finally { shared.fill(0); key?.fill(0); plain?.fill(0); }
}
/** Call only AFTER the recipient durably saves/deduplicates its own message. */
export function signCustodyReceipt(e: CustodyEnvelope, signingSeed: Uint8Array, encryptionSeed: Uint8Array,route?:ReceivedRoute): CustodyReceipt {
  if (publicDevice(signingSeed, encryptionSeed).id !== e.recipientDevice) throw Error('Wrong receipt device');
  const r: CustodyReceipt = { version: 1, kind: 'receipt', id: e.id, sender: e.sender, recipient: e.recipient,
    recipientDevice: e.recipientDevice, expires: e.expires, digest: custodyDigest(e), signature: '' };
  r.signature = bytesToHex(ed25519.sign(signedReceipt(r), signingSeed));
  if(route){if(!validReceivedRoute(route)||route.sources.includes(e.recipient))throw Error('Invalid receipt route');r.route={sources:[...route.sources],partial:route.partial};r.routeSignature=bytesToHex(ed25519.sign(signedRoute(r),signingSeed));}return r;
}
