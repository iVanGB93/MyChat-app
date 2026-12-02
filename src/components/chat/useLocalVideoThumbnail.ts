import {useEffect,useState} from 'react';
import {rootVideoThumbnail} from '../../modules/storage';

/** Decode a local video frame only when the bubble has no usable saved preview. */
export function useLocalVideoThumbnail(owner:string|null,digest:string|undefined){
 const [frame,setFrame]=useState<{owner:string;digest:string;uri:string|null}>();
 useEffect(()=>{
  if(!owner||!digest){setFrame(undefined);return;}
  let active=true;
  void rootVideoThumbnail(owner,digest).then(uri=>{if(active)setFrame({owner,digest,uri});});
  return()=>{active=false;};
 },[owner,digest]);
 const current=frame&&frame.owner===owner&&frame.digest===digest?frame:undefined;
 return {uri:current?.uri??null,loading:!!owner&&!!digest&&!current};
}
