export type MessageDeliveryInput={groupAttachmentDelivery?:{delivered:number};status:string;deliveredAt?:number;retiredAttachment?:unknown;networkCancelledAt?:number;read?:boolean;attachment?:unknown;descriptorDelivered?:boolean;networkStoredUntil?:number;attachmentStoredUntil?:number};
export type MessageDeliveryStatus='pending'|'stored'|'delivered'|'read'|'cancelled'|'unavailable';
export type MessagePresentationStatus=MessageDeliveryStatus|'partial'|'expired';
export const hasConfirmedDelivery=(m:MessageDeliveryInput)=>m.status==='delivered'||m.deliveredAt!==undefined;
export function rootMessageStatus(m:MessageDeliveryInput,now=Date.now()):MessageDeliveryStatus{
 if(m.retiredAttachment)return 'unavailable';
 if(hasConfirmedDelivery(m))return m.read?'read':'delivered';
 if(m.read&&!m.attachment)return 'read';
 if(m.networkCancelledAt!==undefined)return 'cancelled';
 const description=m.descriptorDelivered||(m.networkStoredUntil??0)>now;
 if(m.attachment)return description&&(m.attachmentStoredUntil??0)>now?'stored':'pending';
 return (m.networkStoredUntil??0)>now?'stored':'pending';
}
export const deliveryStatusIcon=(status:MessagePresentationStatus)=>status==='unavailable'?'document-outline':status==='cancelled'?'close-circle-outline':status==='expired'?'alert-circle-outline':status==='pending'?'time-outline':(status==='stored'||status==='partial')?'checkmark':'checkmark-done';
export const deliveryStatusLabel=(status:MessagePresentationStatus)=>({unavailable:'Attachment from an earlier version',cancelled:'Canceled by network reset',expired:'Attachment expired',pending:'Pending',partial:'Delivered to some recipients',stored:'Stored on Axonic network',delivered:'Delivered',read:'Read'})[status];

export function messagePresentationStatus(message:MessageDeliveryInput,now=Date.now(),attachmentExpiresAt?:number):MessagePresentationStatus{
 const status=rootMessageStatus(message,now);
 if(!hasConfirmedDelivery(message)&&message.groupAttachmentDelivery?.delivered)return 'partial';
 return (status==='pending'||status==='stored')&&message.attachment&&attachmentExpiresAt!==undefined&&attachmentExpiresAt<=now?'expired':status;
}
