import {AppState} from 'react-native';
import {startLocalAccountNetwork} from '../../composition/neuronRuntime';
import {withPickerNetworkLease} from '../../services/foregroundNetworkLease';

export function withAttachmentPickerNetwork<T>(pick:()=>Promise<T>){
 if(AppState.currentState!=='active')return pick();
 return withPickerNetworkLease(startLocalAccountNetwork,pick,release=>{
  if(AppState.currentState==='active'){release();return ()=>{};}
  const subscription=AppState.addEventListener('change',state=>{if(state==='active')release();});
  return ()=>subscription.remove();
 });
}
