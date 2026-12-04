import {ATTACHMENT_BATCH_LIMIT,ATTACHMENT_BATCH_LIMIT_MESSAGE} from '../../services/identity/attachmentSelectionLimits';
import type {ConfirmAttachment} from './attachmentPreview';
import type {RootChatReply} from '../messaging';
import * as ImagePicker from 'expo-image-picker';
import {AudioModule} from 'expo-audio';
import {t} from '../../localization/language';
import {localAccount} from '../identity';
import {validAccountId} from '../identity';
import {queueRootAttachmentBatch,rootGroupAttachmentAudience} from '../media';
import {ATTACHMENT_MAX_BYTES} from '../../services/identity/attachmentProtocol';
import {withRootPickedMedia,pickRootSharedMedia} from '../storage';
import {withAttachmentPickerNetwork} from '../network';

/** Native selection can background and lock the app; only stage bytes until normal unlock. */
type MediaSource='camera'|'camera-video'|'library';
type Capture=(mode?:'picture'|'video')=>Promise<ImagePicker.ImagePickerResult>;
export const pickChatCameraGallery=()=>withAttachmentPickerNetwork(()=>ImagePicker.launchImageLibraryAsync({mediaTypes:['images'],quality:1}));
export async function pickRootMedia(peer:string,source:MediaSource,reply?:RootChatReply,groupId?:string,confirm?:ConfirmAttachment,capture?:Capture){
 const owner=localAccount.status().account;
 if(!owner||localAccount.status().state!=='unlocked'||!groupId&&(!validAccountId(peer)||peer===owner))throw Error('Unlock your account and choose a peer');
 const audience=groupId?await rootGroupAttachmentAudience(groupId,reply):null;
 const video=source==='camera-video';
 if(source!=='library'){
  const existing=await ImagePicker.getCameraPermissionsAsync?.();
  const permission=existing?.granted?existing:await ImagePicker.requestCameraPermissionsAsync();
  if(!permission.granted)throw Error('Allow camera access in Settings to take a photo');
  if(video){
   const microphone=await AudioModule.getRecordingPermissionsAsync();
   if(!microphone.granted&&!(await AudioModule.requestRecordingPermissionsAsync()).granted)throw Error(t('Allow microphone access to record a video'));
  }
 }
 if(localAccount.status().account!==owner)throw Error('Account changed');
 const result=source==='library'
  ?await withAttachmentPickerNetwork(()=>pickRootSharedMedia()??ImagePicker.launchImageLibraryAsync({mediaTypes:['images','videos'],allowsMultipleSelection:true,selectionLimit:ATTACHMENT_BATCH_LIMIT,quality:1}))
  :capture?await capture(video?'video':'picture')
   :await withAttachmentPickerNetwork(()=>ImagePicker.launchCameraAsync(video?{mediaTypes:['videos'],videoMaxDuration:5}:{mediaTypes:['images'],quality:0.7}));
 if(result.canceled)return;
 if(localAccount.status().account!==owner)throw Error('Account changed');
 const drafts:import('./attachmentPreview').AttachmentPreviewDraft[]=result.assets.map(asset=>{
  if(!asset?.uri)throw Error('The selected media is unavailable');
  if(asset.fileSize!==undefined&&asset.fileSize>ATTACHMENT_MAX_BYTES)throw Error('Choose a file smaller than 250 MiB');
  return {uri:asset.uri,name:asset.fileName||(asset.type==='video'?'Video':'Photo'),mime:asset.mimeType||'application/octet-stream',size:asset.fileSize};
 });
 if(!drafts.length)throw Error('The selected media is unavailable');
 if(drafts.length>ATTACHMENT_BATCH_LIMIT)throw Error(t(ATTACHMENT_BATCH_LIMIT_MESSAGE,{0:ATTACHMENT_BATCH_LIMIT}));
 const selected=confirm?await confirm(drafts):drafts;if(!selected)return;
 if(localAccount.status().account!==owner)throw Error('Account changed');
 return withRootPickedMedia(selected.map(item=>({...item,assetId:result.assets.find(a=>a.uri===item.uri)?.assetId})),items=>queueRootAttachmentBatch({peer,owner,reply,audience:audience??undefined,items}));
}
export const pickRootGroupMedia=(id:string,source:MediaSource,confirm?:ConfirmAttachment,reply?:RootChatReply,capture?:Capture)=>pickRootMedia(id,source,reply,id,confirm,capture);
