import {rootMessageStatus,type MessageDeliveryInput} from '../../services/identity/rootMessageStatus';
import type {RootChatMessage} from '../../services/identity/rootChatTypes';
import type {DeliveryEvidence} from '../../services/identity/deliveryEvidence';
export function messageRouteSummary(message:RootChatMessage,now=Date.now()){
 const route=message.messageDelivery;
 if(route?.scope==='payload'){
  if(route.method==='mixed')return 'Direct and relayed';
  if(route.method==='custody')return 'Relayed';
  return route.partial?'Direct observed':'Direct';
 }
 return rootMessageStatus(message,now)==='stored'&&message.messageStorageRelays?.length?'Stored at relay':'Unconfirmed';
}
/** Shared by private info and each group recipient; never infer routes from Stored. */
export function messageInfoRoutes(m:RootChatMessage,context?:{owner:string;name(account:string):string}){
 const sender=m.direction==='outgoing'?context?.owner:m.peer,recipient=m.direction==='incoming'?context?.owner:m.peer;
 const name=(id:string|undefined,fallback:string)=>!id?fallback:id===context?.owner?'You':context?`${context.name(id)} (${id})`:id;
 const from=name(sender,'Sender'),to=name(recipient,'Recipient');
 const message=m.messageDelivery,attachment=m.attachmentDelivery;
 const samePayloadRoute=message?.scope==='payload'&&attachment?.scope==='payload'&&message.method===attachment.method
  &&message.partial===attachment.partial&&message.relays.length===attachment.relays.length&&message.relays.every(relay=>attachment.relays.includes(relay));
 const showAttachmentRoute=!!m.attachment&&!!(message||attachment)&&!samePayloadRoute;
 const storageOnly=(relays:string[]|undefined,evidence:DeliveryEvidence|undefined)=>
  relays?.filter(relay=>evidence?.scope!=='payload'||!evidence.relays.includes(relay));
 const messageStorage=storageOnly(m.messageStorageRelays,message);
 return [{label:showAttachmentRoute?'Message information route':'Message route',evidence:message},
  ...(showAttachmentRoute?[{label:'Complete attachment route',evidence:attachment}]:[])].map(({label,evidence:e})=>({label,
   value:!e?'Unknown — no confirmed route recorded.':[
    e.scope==='receipt'?'Confirmed receipt path (original payload route unknown).':'Confirmed payload sources.',
    e.scope==='payload'?(e.method==='peer'?`${from} → ${to}`:[...(e.method==='mixed'?[`${from} → ${to}`]:[]),...e.relays.map(relay=>`${from} → ${name(relay,'Relay')} → ${to}`)].join('\n')):'',
    e.method==='peer'?'Authenticated peer connection.':e.method==='mixed'?'Peer connection and relay custody.':'Relay custody.',
    e.scope==='receipt'&&e.relays.length?e.relays.map(relay=>name(relay,'Relay')).join(', '):e.method==='custody'&&!e.relays.length?'Relay identity not observed.':'',
    e.partial?'Partial observation; earlier sources may be unknown.':'',
   ].filter(Boolean).join('\n')})).concat([
    {label:'Relay-signed message storage',relays:m.signedMessageRelay&&messageStorage?.includes(m.signedMessageRelay)?[m.signedMessageRelay]:undefined},
    {label:'Confirmed message storage handoffs',relays:messageStorage?.filter(relay=>relay!==m.signedMessageRelay)},
    ...(m.attachment?[{label:'Confirmed attachment storage handoffs',relays:storageOnly(m.attachmentStorageRelays,attachment)}]:[]),
   ].filter(row=>row.relays?.length).map(row=>({label:row.label,value:row.relays!.map(relay=>`${from} → ${name(relay,'Relay')}`).join('\n')+'\nStorage acceptance is not proof of the final delivery path.'})));
}
/** Local observations only: receipts do not carry a trusted remote wall-clock time. */
export function messageInfoTimeline(m:RootChatMessage,now=Date.now()){
 const rows:{label:string;at?:number}[]=[];
 if(m.networkCancelledAt!==undefined)rows.push({label:'Local delivery work canceled by network reset',at:m.networkCancelledAt});
 if(m.direction==='outgoing')rows.push({label:'Pending (queued on this device)',at:m.queuedAt});
 if(m.attachment)rows.push({label:m.direction==='outgoing'?'Message information receipt confirmed':'Message information received',at:m.descriptorReceivedAt});
 if(m.direction==='outgoing'&&(m.storedAt!==undefined||rootMessageStatus(m,now)==='stored'))rows.push({label:'First confirmed Stored',at:m.storedAt});
 rows.push({label:m.direction==='outgoing'?'Delivery confirmed on this device':'Received on this device',at:m.deliveredAt});
 rows.push({label:m.direction==='outgoing'?'Read confirmation received':'Read on this device',at:m.readAt});
 return rows;
}
export function messageInfoDescription(message:MessageDeliveryInput&{direction:'incoming'|'outgoing'},now=Date.now()){
 const status=rootMessageStatus(message,now);
 if(status==='cancelled')return 'Local delivery or download work was canceled by your network reset. This is not confirmation of delivery. Other devices may still hold a copy.';
 if(message.direction==='incoming'){
  if(message.attachment&&status==='pending')return 'Message information received. The full attachment has not been received yet.';
  if(status==='read')return 'Read on this device.';
  if(status==='delivered')return message.attachment?'The complete attachment was received on this device.':'Received on this device.';
  return 'Waiting for the message to finish arriving on this device.';
 }
 if(status==='stored')return message.attachment?'Message information and the full attachment are stored on the network, not yet confirmed received by the destination device.':'Stored on the network, not yet confirmed received by the destination device.';
 if(status==='pending')return message.attachment?'Waiting for confirmed storage or receipt of the complete attachment. A notification or metadata receipt alone is not delivery.':'Waiting for network storage or device acknowledgment.';
 if(status==='read')return 'Read by the recipient.';
 return message.attachment?'The destination device confirmed receipt of the complete attachment.':'Confirmed by the receiving device.';
}
/** Only a currently Stored state needs a clock-driven refresh. */
export function nextMessageStateExpiry(messages:readonly MessageDeliveryInput[],now:number){
 let next:number|undefined;
 for(const message of messages){
  if(rootMessageStatus(message,now)!=='stored')continue;
  const deadlines=message.attachment?[...(!message.descriptorDelivered?[message.networkStoredUntil]:[]),message.attachmentStoredUntil]:[message.networkStoredUntil];
  for(const at of deadlines)if(at!==undefined&&Number.isFinite(at)&&at>now&&(next===undefined||at<next))next=at;
 }
 return next;
}
