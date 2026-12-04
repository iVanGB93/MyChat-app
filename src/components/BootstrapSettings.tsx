import React, {useEffect, useState} from 'react';
import {Text, View} from 'react-native';
import {useTheme} from '../contexts/ThemeContext';
import {t} from '../localization/language';
import {bootstrapEndpoint, defaultBootstrapEndpoint, loadBootstrapEndpoint, parseBootstrapEndpoint,
  saveBootstrapEndpoint, testBootstrapEndpoint, additionalNeuron, saveAdditionalNeuron, removeAdditionalNeuron} from '../modules/network';
import {displayIdentity} from '../modules/identity';
import Button from './ui/Button';
import {KeyboardAwareTextInput} from './ui/KeyboardForm';

export default function BootstrapSettings() {
  const {colors} = useTheme();
  const [saved, setSaved] = useState(bootstrapEndpoint);
  const [input, setInput] = useState(bootstrapEndpoint);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let current = true;
    loadBootstrapEndpoint().then(() => {
      if (current) { setSaved(bootstrapEndpoint()); setInput(bootstrapEndpoint()); }
    }).catch(() => {
      if (current) setMessage(t("Could not load the bootstrap address."));
    }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, []);
  const valid = parseBootstrapEndpoint(input);
  async function change(action: 'test' | 'save' | 'reset') {
    setBusy(true); setMessage('');
    try {
      if (action === 'test') {
        await testBootstrapEndpoint(input);
        setMessage(t("FirstNeuron identity verified."));
      } else {
        const endpoint = action === 'reset' ? defaultBootstrapEndpoint : input;
        if (action === 'save') await testBootstrapEndpoint(endpoint);
        await saveBootstrapEndpoint(endpoint);
        setSaved(bootstrapEndpoint()); setInput(bootstrapEndpoint());
        setMessage(t("Address saved for the next connection."));
      }
    } catch {
      setMessage(t("Could not verify or save the bootstrap address."));
    } finally { setBusy(false); }
  }
  return <View style={{gap:12, marginBottom:24}}>
    <Text accessibilityRole="header" style={{color:colors.text,fontSize:20,fontWeight:'700'}}>{t("Bootstrap AoN")}</Text>
    <Text style={{color:colors.textSecondary}}>{t("FirstNeuron connection address. Enter a secure WebSocket address ending in /v2/axon.")}</Text>
    <Text selectable style={{color:colors.textSecondary}}>{t("Current address")}{' · '}{saved}</Text>
    <Text selectable style={{color:colors.textSecondary}}>{t("Default address")}{' · '}{defaultBootstrapEndpoint}</Text>
    <KeyboardAwareTextInput accessibilityLabel={t("Bootstrap AoN")} value={input} editable={!busy}
      autoCapitalize="none" autoCorrect={false} inputMode="url" maxLength={270}
      onChangeText={value=>{setInput(value);setMessage('');}}
      style={{color:colors.text,borderColor:colors.border,borderWidth:1,borderRadius:16,padding:14}}/>
    <Button title={t("Test connection")} variant="outline" disabled={busy || !valid} onPress={()=>void change('test')}/>
    <Button title={t("Save address")} disabled={busy || !valid || valid === saved} onPress={()=>void change('save')}/>
    <Button title={t("Restore default address")} variant="outline" disabled={busy || saved === defaultBootstrapEndpoint}
      onPress={()=>void change('reset')}/>
    {!!message && <Text accessibilityLiveRegion="polite" style={{color:colors.text}}>{message}</Text>}
    <AdditionalNeuronSettings/>
  </View>;
}

function AdditionalNeuronSettings() {
  const {colors} = useTheme();
  const [identity, setIdentity] = useState('');
  const [address, setAddress] = useState('');
  const [certificate, setCertificate] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let current = true;
    loadBootstrapEndpoint().then(() => {
      if (!current) return;
      const peer = additionalNeuron();
      if (peer) {
        setIdentity(displayIdentity(peer.account));
        setAddress(peer.endpoint);
        setCertificate(peer.certificate ?? '');
        setSaved(true);
      }
    }).catch(() => {
      if (current) setMessage(t("Could not load the additional neuron."));
    }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, []);
  async function change(remove: boolean) {
    setBusy(true);
    setMessage('');
    try {
      if (remove) {
        await removeAdditionalNeuron();
        setIdentity('');
        setAddress('');
        setCertificate('');
      } else {
        await saveAdditionalNeuron(identity, address, certificate);
      }
      setSaved(!remove);
      setMessage(remove ? t("Additional neuron removed.") : t("Neuron verified and saved."));
    } catch {
      setMessage(remove ? t("Could not remove the additional neuron.") : t("Could not verify this neuron. Check its address, Axon ID, and certificate."));
    } finally { setBusy(false); }
  }
  const fieldStyle = {color:colors.text,borderColor:colors.border,borderWidth:1,borderRadius:16,padding:14};
  return <View style={{gap:12,marginTop:8}}>
    <Text accessibilityRole="header" style={{color:colors.text,fontSize:20,fontWeight:'700'}}>{t("Additional neuron")}</Text>
    <KeyboardAwareTextInput accessibilityLabel={t("Neuron Axon ID")} placeholder={t("Neuron Axon ID")} value={identity} onChangeText={setIdentity}
      autoCapitalize="none" autoCorrect={false} editable={!busy} maxLength={90} style={fieldStyle}/>
    <KeyboardAwareTextInput accessibilityLabel={t("Neuron IP address or DNS name")} placeholder={t("Neuron IP address or DNS name")} value={address} onChangeText={setAddress}
      autoCapitalize="none" autoCorrect={false} editable={!busy} maxLength={270} style={fieldStyle}/>
    <KeyboardAwareTextInput accessibilityLabel={t("Private CA certificate (optional)")} placeholder={t("Private CA certificate (optional)")} value={certificate} onChangeText={setCertificate}
      autoCapitalize="none" autoCorrect={false} editable={!busy} multiline maxLength={4096} style={fieldStyle}/>
    <Button title={t("Verify and save neuron")} disabled={busy || !identity.trim() || !address.trim()} onPress={()=>void change(false)}/>
    {saved && <Button title={t("Remove additional neuron")} variant="outline" disabled={busy} onPress={()=>void change(true)}/>}
    {!!message && <Text accessibilityLiveRegion="polite" style={{color:colors.text}}>{message}</Text>}
  </View>;
}
