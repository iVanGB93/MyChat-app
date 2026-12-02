import {t} from '../../localization/language';
import {ATTACHMENT_MAX_BYTES} from '../../services/identity/attachmentProtocol';
import {ATTACHMENT_BATCH_LIMIT,ATTACHMENT_BATCH_LIMIT_MESSAGE} from '../../services/identity/attachmentSelectionLimits';
export type SharedItem = {text:string} | {uri:string;name:string;mime:string;size?:number;caption?:string};
export function sharedItems(input:{text?:string|null;webUrl?:string|null;files?:{path:string;fileName:string;mimeType:string;size?:number|null}[]|null}):SharedItem[]{
 const files=input.files??[];
 if(files.length>ATTACHMENT_BATCH_LIMIT)throw Error(t(ATTACHMENT_BATCH_LIMIT_MESSAGE,{0:ATTACHMENT_BATCH_LIMIT}));
 for(const f of files)if(!f||typeof f.path!=='string'||!/^(file|content):\/\//i.test(f.path)||f.size!=null&&(!Number.isFinite(f.size)||f.size<1||f.size>ATTACHMENT_MAX_BYTES))throw Error('Choose local files between 1 byte and 250 MiB.');
 const text=input.text?.trim()||input.webUrl?.trim()||'';
 const items:SharedItem[]=text?[{text}]:[];
 for(const f of files)items.push({uri:f.path,name:f.fileName||'Attachment',mime:f.mimeType||'application/octet-stream',...(f.size!=null?{size:f.size}:{})});
 if(!items.length)throw Error('There is no supported content to share.');
 return items;
}
/** Advances only after durable enqueue. Retries cannot repeat completed items or change recipient/account. */
export function sharedBatch(items:SharedItem[]){
 let next=0,busy=false,binding:{owner:string;target:string}|undefined;
 return {get completed(){return next;},get target(){return binding?.target;},get busy(){return busy;},
 async send(owner:string,target:string,current:()=>boolean,enqueue:(item:SharedItem)=>Promise<unknown>){
  if(busy)return false;
  if(binding&&(binding.owner!==owner||binding.target!==target))throw Error('Continue with the original account and conversation, or cancel.');
  if(!current())throw Error('Unlock your account to continue.');
  binding={owner,target};busy=true;
  try{while(next<items.length){if(!current())throw Error('Unlock your account to continue.');await enqueue(items[next]);next++;}return true;}finally{busy=false;}
 }};
}
