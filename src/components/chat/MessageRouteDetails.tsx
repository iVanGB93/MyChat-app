import {t} from '../../localization/language';
import {useState} from 'react';
import {Ionicons} from '@expo/vector-icons';
import {Pressable,StyleSheet,Text,View} from 'react-native';
import type {RootChatMessage} from '../../modules/messaging';
import {messageInfoTimeline,messageInfoRoutes,messageRouteSummary} from '../../modules/messaging';
import {useTheme} from '../../contexts/ThemeContext';
import {Chrome} from '../../theme';

export function MessageRouteDetails({message,now,owner,name}:{message:RootChatMessage;now:number;owner?:string|null;name?:(account:string)=>string}){
 const {colors}=useTheme();
 const [expanded,setExpanded]=useState(false);
 const title=t('Message route'),summary=t(messageRouteSummary(message,now));
 return <View style={[styles.card,{borderColor:colors.neonBorder,backgroundColor:colors.surface}]}>
  <Pressable accessibilityRole="button" accessibilityLabel={`${title}, ${summary}`} accessibilityState={{expanded}} onPress={()=>setExpanded(value=>!value)}
   style={({pressed})=>[styles.header,pressed&&styles.pressed]}>
   <Text style={[styles.title,{color:colors.text}]}>{title}</Text>
   <Text style={[styles.summary,{color:colors.primary}]}>{summary}</Text>
   <Ionicons name={expanded?'chevron-up':'chevron-down'} size={18} color={colors.primary} accessible={false}/>
  </Pressable>
  {expanded&&<View style={[styles.details,{borderTopColor:colors.neonBorder}]}>
   {messageInfoRoutes(message,owner&&name?{owner,name}:undefined).map(row=><View key={row.label} style={styles.detailRow}>
    {row.label!=='Message route'&&<Text style={{color:colors.textSecondary}}>{t(row.label)}</Text>}
    <Text selectable style={{color:colors.text}}>{t(row.value)}</Text>
   </View>)}
   <View style={[styles.timeline,{borderTopColor:colors.neonBorder}]}>
    {messageInfoTimeline(message,now).map(row=><View key={row.label} style={styles.detailRow}>
     <Text style={{color:colors.textSecondary}}>{t(row.label)}</Text>
     <Text style={{color:colors.text}}>{row.at===undefined?t('Not recorded'):new Date(row.at).toLocaleString()}</Text>
    </View>)}
    <Text style={{color:colors.textSecondary}}>{t('Times use this device’s clock. Missing times are not estimated.')}</Text>
   </View>
  </View>}
 </View>;
}

const styles=StyleSheet.create({
 card:{borderRadius:Chrome.cardRadius,borderWidth:1,overflow:'hidden'},
 header:{minHeight:48,paddingHorizontal:14,paddingVertical:12,flexDirection:'row',alignItems:'center',gap:8},
 pressed:{opacity:0.75},
 title:{flex:1,fontWeight:'700'},
 summary:{flexShrink:1,textAlign:'right'},
 details:{padding:14,borderTopWidth:StyleSheet.hairlineWidth,gap:12},
 detailRow:{gap:3},
 timeline:{gap:8,paddingTop:12,borderTopWidth:StyleSheet.hairlineWidth},
});
