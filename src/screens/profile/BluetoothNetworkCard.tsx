import React, {useState} from 'react';
import {Linking, PermissionsAndroid, Platform, Text, View} from 'react-native';
import {parseIdentityInput} from '../../modules/identity';
import {localBluetoothAxon} from '../../modules/network';
import {useNetworkDiagnostics} from '../../modules/ui/liveState';
import {useTheme} from '../../contexts/ThemeContext';
import {t} from '../../localization/language';
import {Chrome} from '../../theme';
import Button from '../../components/ui/Button';
import {KeyboardAwareTextInput} from '../../components/ui/KeyboardForm';

type Device={name:string;address:string};

export default function BluetoothNetworkCard() {
  const {colors}=useTheme();
  const listening=useNetworkDiagnostics(s=>s.network?.bluetoothListening??false);
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false);
  const [devices,setDevices]=useState<Device[]|null>(null),[selected,setSelected]=useState('');
  const [identity,setIdentity]=useState(''),[message,setMessage]=useState(''),[connecting,setConnecting]=useState(false);
  const account=parseIdentityInput(identity);
  const connected=useNetworkDiagnostics(s=>s.network?.pool?.connections.some(
    peer=>peer.account===account&&peer.state==='connected')===true);
  if(Platform.OS!=='android') return null;

  async function act(action:'paired'|'listen'|'dial') {
    const bluetooth=localBluetoothAxon();
    setMessage('');
    if(!bluetooth){setMessage(t("Bluetooth peer connections are unavailable in this build."));return;}
    setBusy(true);
    try {
      if(Number(Platform.Version)>=31 &&
        await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT)!==PermissionsAndroid.RESULTS.GRANTED) {
        setMessage(t("Allow Nearby devices to connect over Bluetooth."));
        return;
      }
      if(action==='paired'){
        const paired=await bluetooth.paired();
        setDevices(paired);
        setSelected(previous=>paired.some(device=>device.address===previous)?previous:'');
      }else if(action==='listen'){
        await bluetooth.listen();
      }else if(account&&selected){
        bluetooth.dial(account,selected);
        setConnecting(true);
      }
    } catch {
      setMessage(t("Could not start Bluetooth. Check that Bluetooth is on and the phones are paired."));
    } finally { setBusy(false); }
  }

  return <View style={{padding:18,borderWidth:1,borderRadius:Chrome.cardRadius,marginTop:18,gap:10,backgroundColor:colors.card,borderColor:colors.neonBorder}}>
    <Button title={t("Bluetooth nearby")} variant="outline" onPress={()=>setOpen(!open)}/>
    {open&&<>
      <Text style={{color:colors.textSecondary}}>{t("Pair the two phones in Android. Tap Listen on one phone, then select it and enter its Axon ID on the other.")}</Text>
      <Button title={t("Open Bluetooth settings")} variant="outline" onPress={()=>void Linking.sendIntent('android.settings.BLUETOOTH_SETTINGS').catch(()=>{
        setMessage(t("Open Bluetooth from Android Settings."));
      })}/>
      {listening&&<Text accessibilityLiveRegion="polite" style={{color:colors.primary}}>{t("Listening for nearby Axons…")}</Text>}
      <Button title={t("Listen over Bluetooth")} disabled={busy||listening} onPress={()=>void act('listen')}/>
      <Button title={t("Show paired devices")} variant="outline" disabled={busy} onPress={()=>void act('paired')}/>
      {devices?.length===0&&<Text style={{color:colors.textSecondary}}>{t("No paired Bluetooth devices found.")}</Text>}
      {devices?.map(device=><Button key={device.address} title={device.name}
        variant={selected===device.address?'primary':'outline'} onPress={()=>{setSelected(device.address);setConnecting(false);}}/>)}
      {!!selected&&<>
        <KeyboardAwareTextInput value={identity} onChangeText={value=>{setIdentity(value);setConnecting(false);}}
          accessibilityLabel={t("Peer Axon ID")} placeholder={t("Peer Axon ID")} autoCapitalize="none" autoCorrect={false} maxLength={100}
          style={{color:colors.text,padding:12,borderWidth:1,borderRadius:16,borderColor:colors.border}}/>
        <Button title={t("Connect over Bluetooth")} disabled={busy||!account} onPress={()=>void act('dial')}/>
      </>}
      {(listening||connecting)&&<Button title={t("Stop Bluetooth connection")} variant="outline" onPress={()=>{
        localBluetoothAxon()?.stop();setConnecting(false);
      }}/>}
      {connecting&&<Text accessibilityLiveRegion="polite" style={{color:colors.textSecondary}}>{connected?t("Axon connected"):t("Bluetooth connection requested")}</Text>}
      {!!message&&<Text accessibilityLiveRegion="polite" style={{color:colors.textSecondary}}>{message}</Text>}
    </>}
  </View>;
}
