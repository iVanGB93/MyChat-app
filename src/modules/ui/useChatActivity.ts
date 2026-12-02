import {connectionState,lifecycleState} from './liveState';
import {subscribeChatActivity,nextChatActivityDeadline} from '../messaging';
import {useCallback,useEffect,useState} from 'react';
import {useIsFocused} from '@react-navigation/native';
import {peerRecording,notifyPeerRecording,peerTyping,notifyPeerTyping} from '../messaging';

export function useChatActivity(group?:string,only?:string|readonly string[]){
 const focused=useIsFocused(),[online,setOnline]=useState<string[]>([]),[typing,setTyping]=useState<string[]>([]),[recording,setRecording]=useState<string[]>([]);
 useEffect(()=>{
  if(!focused)return;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const refresh=()=>{
   clearTimeout(timer);
   const peers=lifecycleState.getState().value==='active'?[...new Set(connectionState.getState().value.map(c=>c.account)
    .filter(peer=>only===undefined||(typeof only==='string'?peer===only:only.includes(peer))))].sort():[];
   const recorders=peers.filter(peer=>peerRecording(peer,group));setRecording(old=>old.join()===recorders.join()?old:recorders);
   const typers=peers.filter(peer=>peerTyping(peer,group));
   setOnline(old=>old.join()===peers.join()?old:peers);setTyping(old=>old.join()===typers.join()?old:typers);
   const deadline=nextChatActivityDeadline();if(lifecycleState.getState().value==='active'&&Number.isFinite(deadline))timer=setTimeout(refresh,Math.max(0,deadline-Date.now()));
  };
  const a=subscribeChatActivity(refresh),b=connectionState.subscribe(refresh),app=lifecycleState.subscribe(refresh);refresh();return()=>{clearTimeout(timer);a();b();app();};
 },[focused,group,only]);
 const notify=useCallback((peer:string,value:boolean)=>{
  // Ephemeral hints have no offline delivery value; use the existing local session view.
  if(online.includes(peer))void notifyPeerTyping(peer,value,group).catch(()=>{});
 },[online,group]);
 const notifyRecording=useCallback((peer:string,value:boolean)=>{if(online.includes(peer))void notifyPeerRecording(peer,value,group).catch(()=>{});},[online,group]);
 return {online,typing,recording,notify,notifyRecording};
}
