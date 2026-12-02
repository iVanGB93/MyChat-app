import {ed25519} from '@noble/curves/ed25519.js';
import {bytesToHex,hexToBytes,utf8ToBytes} from '@noble/hashes/utils.js';
import {CUSTODY_TTL,parseCustody,verifyCustody,verifyCustodyWake,
  type CustodyEnvelope,type CustodyReceipt,type RelayCustodyStamp} from './custodyProtocol.ts';
import type {IdentityRecordStore} from './identityAdmission.ts';
import {recordDigest,validAccountId,verifyRecord,type IdentityRecord} from './identityProtocol.ts';
import {trialReference} from './trialCredits.ts';
import {isSingleCustodianRoute} from './deliveryEvidence.ts';

export interface CustodyBinding {
  sender:string; id:string; recipient:string; recipientDevice:string; digest:string; expires:number;
}
type SenderAttestation={device:string;signature:string};
export interface RelayDeliveryProof {
  stamp:RelayCustodyStamp; receipt:CustodyReceipt; sender:SenderAttestation;
}
export type StampCustody = (binding:CustodyBinding, now:number)=>RelayCustodyStamp;

const body = (s:Omit<RelayCustodyStamp,'signature'>, b:CustodyBinding) =>
  utf8ToBytes(JSON.stringify(['axonic-relay-custody-v1',s.relay,s.device,s.acceptedAt,
    b.sender,b.id,b.recipient,b.recipientDevice,b.digest,b.expires]));

export function createCustodyStamper(record:IdentityRecord, seed:Uint8Array):StampCustody {
  const publicKey=bytesToHex(ed25519.getPublicKey(seed));
  const device=record.devices.find(device=>device.signing===publicKey);
  if(!device)throw Error('Custody stamp signing device missing');
  return (binding,now)=>{
    const stamp={version:1 as const,relay:record.account,device:device.id,acceptedAt:now};
    return {...stamp,signature:bytesToHex(ed25519.sign(body(stamp,binding),seed))};
  };
}

export function parseRelayCustodyStamp(value:unknown,binding:CustodyBinding):RelayCustodyStamp|null {
  if(!value||typeof value!=='object')return null;
  const {version,relay,device,acceptedAt,signature}=value as RelayCustodyStamp;
  if(version!==1||!validAccountId(relay)||relay===binding.sender||relay===binding.recipient
    ||typeof device!=='string'||!/^[0-9a-f]{64}$/.test(device)
    ||typeof signature!=='string'||!/^[0-9a-f]{128}$/.test(signature)
    ||!Number.isSafeInteger(acceptedAt)||acceptedAt<0||acceptedAt>=binding.expires
    ||binding.expires-acceptedAt>CUSTODY_TTL+30_000)return null;
  return {version,relay,device,acceptedAt,signature};
}

export async function verifyRelayCustodyStamp(value:unknown,binding:CustodyBinding,relay:string,records:IdentityRecordStore,now:number){
  const stamp=parseRelayCustodyStamp(value,binding);
  if(!stamp||stamp.relay!==relay||stamp.acceptedAt>now+30_000)return false;
  try{
    const record=await records.read(relay);
    const device=record?.devices.find(device=>device.id===stamp.device);
    return !!(record&&record.account===relay&&verifyRecord(record,now)&&device
      &&ed25519.verify(hexToBytes(stamp.signature),body(stamp,binding),hexToBytes(device.signing),{zip215:false}));
  }catch{return false;}
}

export function singleCustodianReceipt(receipt:CustodyReceipt,relay:string){
  return isSingleCustodianRoute(receipt.route,relay);
}

export const relayDeliveryReference=(receipt:CustodyReceipt)=>trialReference(receipt.sender,receipt.id,receipt.recipient);

export function deliverySenderAttestation(envelope:CustodyEnvelope):SenderAttestation|null{
  if(!envelope.wakeSignature||envelope.wakeMode==='silent')return null;
  return {device:envelope.senderDevice,signature:envelope.wakeSignature};
}

async function verifyDeliverySender(value:unknown,receipt:CustodyReceipt,records:IdentityRecordStore,now:number){
  if(!value||typeof value!=='object')return null;
  const {device,signature}=value as SenderAttestation;
  try{
    const record=await records.read(receipt.sender);
    if(!record||record.account!==receipt.sender)return null;
    const {id,sender,recipient,recipientDevice,expires,digest}=receipt;
    const event=JSON.stringify({version:1,id,sender,senderDevice:device,recipient,recipientDevice,expires,digest,signature});
    return verifyCustodyWake({type:'neuron_message',record:recordDigest(record),event},record,recipient,recipientDevice,now)
      ?{device,signature}:null;
  }catch{return null;}
}

export async function verifyRelayDeliveryProof(value:unknown,relay:string,records:IdentityRecordStore,now:number):Promise<RelayDeliveryProof|null>{
  if(!value||typeof value!=='object')return null;
  const {stamp:rawStamp,receipt:rawReceipt,sender:rawSender}=value as RelayDeliveryProof;
  const receipt=parseCustody(JSON.stringify(rawReceipt),now);
  if(receipt?.kind!=='receipt'||!singleCustodianReceipt(receipt,relay))return null;
  const stamp=parseRelayCustodyStamp(rawStamp,receipt);
  if(!stamp||!await verifyRelayCustodyStamp(stamp,receipt,relay,records,now)||!await verifyCustody(receipt,records,now))return null;
  const sender=await verifyDeliverySender(rawSender,receipt,records,now);
  return sender?{stamp,receipt,sender}:null;
}
