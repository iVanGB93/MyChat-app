import {t} from '../../localization/language';
import React from 'react';
import {ActivityIndicator,View} from 'react-native';
import {Image} from 'expo-image';
import {Ionicons} from '@expo/vector-icons';
import {useTheme} from '../../contexts/ThemeContext';
import {useLocalVideoThumbnail} from './useLocalVideoThumbnail';
export default function RootVideoThumbnail({owner,digest}:{owner:string;digest:string}){
 const {colors}=useTheme(),{uri,loading}=useLocalVideoThumbnail(owner,digest);
 return <View accessibilityRole="image" accessibilityLabel={t("Video preview")} style={{width:72,height:56,borderRadius:6,overflow:'hidden',justifyContent:'center',alignItems:'center',backgroundColor:colors.surface}}>
  {uri?<Image source={{uri}} recyclingKey={uri} cachePolicy="memory" style={{position:'absolute',width:'100%',height:'100%'}} contentFit="cover"/>
   :loading?<ActivityIndicator color={colors.primary}/>:<Ionicons name="videocam-outline" size={24} color={colors.primary}/>}
  {!loading&&<View style={{width:24,height:24,borderRadius:12,backgroundColor:'#0009',alignItems:'center',justifyContent:'center'}}><Ionicons name="play" size={16} color="#fff"/></View>}
 </View>;
}
