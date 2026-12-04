const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),ts=require('typescript');
const {load}=require('./helpers/attachment.cjs');
function evaluate(file,requireMock){
 const out={};
 const js=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:1,target:9,jsx:2,esModuleInterop:true}}).outputText;
 new Function('exports','require',js)(out,requireMock);return out;
}
test('message rows skip equivalent projections but repaint changed receipts, highlights or reply targets',()=>{
 const {default:compare}=evaluate('src/components/chat/ChatMessageRow.tsx',name=>name==='react'?{memo:(_row,equal)=>equal}:name.endsWith('/useChatSnapshot')?{retainEqualChatProps:load('sharedState').retainEqual}:{});
 const callback=()=>{};
 const previous={message:{id:'one',status:'pending',attachment:{manifest:{id:'file'}}},quoted:{id:'two',text:'hello'},highlighted:false,onJump:callback};
 assert.equal(compare(previous,{...previous,message:structuredClone(previous.message),quoted:{...previous.quoted}}),true);
 for(const next of [{...previous,message:{...previous.message,status:'delivered'}},{...previous,highlighted:true},{...previous,quoted:{...previous.quoted,text:'edited'}},{...previous,onJump:()=>{}}])assert.equal(compare(previous,next),false);
});
test('portrait, square and landscape media share the same bubble sizing in both directions',()=>{
 const native={StyleSheet:{create:styles=>styles},View:'View',Text:'Text',Pressable:'Pressable'};
 const layout=evaluate('src/components/chat/message-bubble-styles.ts',name=>name==='react-native'?native:require('./helpers/theme.cjs'));
 const react={createElement:(type,props,...children)=>({type,props,children}),memo:component=>component,useMemo:fn=>fn(),useState:()=>[undefined,()=>{}]};
 const {default:render}=evaluate('src/components/chat/ChatMessageRow.tsx',name=>({
  react,'react-native':native,'./message-bubble-styles':layout,'../../localization/useLanguage':{useLanguage(){}},
  '../../contexts/ThemeContext':{useTheme:()=>({colors:{}})},'../../modules/storage':{chatMediaPresentation:m=>m.localMedia},
  '../../modules/messaging':{pendingMessages:{layoutCallback:()=>undefined}},
 }[name]??{}));
 function bubble(tree){if(tree?.type==='Pressable')return tree;for(const child of tree?.children??[]){const match=bubble(child);if(match)return match;}}
 for(const direction of ['incoming','outgoing'])for(const mime of ['video/mp4','image/jpeg'])for(const preview of [
  {width:1080,height:1920},{width:1080,height:1080},{width:1920,height:1080},
 ]){
  const row=render({message:{id:'media',direction,localMedia:{mime,name:'Media',preview}},time:'6:03'});
  const style=Object.assign({},...bubble(row).props.style.filter(Boolean));
  assert.equal(style.width-2*(style.paddingHorizontal+style.borderWidth),layout.mediaPreviewWidth(preview));
  assert.equal(layout.mediaPreviewStyle(preview).aspectRatio,preview.width/preview.height);
  assert.equal(layout.messageBubbleStyles.videoBubble.maxWidth,'100%');
  assert.equal(layout.messageBubbleStyles.videoBubble.borderTopRightRadius,style.borderRadius-style.paddingHorizontal-style.borderWidth);
 }
});
test('the shared media bubble measures local video frames and falls back from a broken photo thumbnail',()=>{
 const native={StyleSheet:{create:styles=>styles},Pressable:'Pressable',View:'View'};
 const layout=evaluate('src/components/chat/message-bubble-styles.ts',name=>name==='react-native'?native:require('./helpers/theme.cjs'));
 const state=[];let stateIndex=0;
 const react={createElement:(type,props,...children)=>({type,props,children}),useEffect:()=>{},useMemo:fn=>fn(),
  useState:initial=>{const i=stateIndex++;if(!(i in state))state[i]=initial;return [state[i],value=>state[i]=value];}};
 let thumbnail=null,fileUri='file://original',videoRequest,measured;
 const {default:render}=evaluate('src/components/RootAttachmentBubble.tsx',name=>({
  react,'react-native':native,'expo-image':{Image:'Image'},'./chat/message-bubble-styles':layout,
  '../localization/language':{t:text=>text},'../contexts/ThemeContext':{useTheme:()=>({colors:{}})},
  '../modules/identity':{localAccount:{status:()=>({account:'owner'})}},'../modules/media':{attachmentTransferPresentation:()=>null},
  '../modules/messaging':{hasConfirmedDelivery:()=>true},'../modules/ui/transferState':{useReceivingProgress:()=>[null,0]},
  './chat/useAttachmentFile':{useAttachmentFile:()=>fileUri?{uri:fileUri}:null,useAttachmentPreview:()=>thumbnail},
  './chat/useChatMediaViewer':{chatMediaKind:mime=>mime.split('/')[0]},'./chat/useMotionPhoto':{useMotionPhoto:()=>null},
  './chat/useLocalVideoThumbnail':{useLocalVideoThumbnail:(_owner,digest)=>{videoRequest=digest;return {uri:digest?'data:image/jpeg;base64,frame':null};}},
 }[name]??{}));
 function bubble(mime,size,preview,direction='outgoing'){
  stateIndex=0;
  return render({message:{id:'media',direction},media:{fileKey:'key',bytes:1,mime,preview},mediaSize:size,onMediaSize:value=>measured=value}).children[0];
 }
 const video=bubble('video/mp4'),frame=video.children[0];
 assert.equal(videoRequest,'key');assert.equal(frame.props.contentFit,'contain');
 frame.props.onLoad({source:{width:247,height:440}});
 assert.deepEqual(measured,{width:247,height:440});
 const style=Object.assign({},...bubble('video/mp4',measured).props.style);
 assert.equal(style.aspectRatio,247/440);assert.equal(style.width,layout.mediaPreviewWidth(measured));
 thumbnail='file://thumbnail';
 const photo=bubble('image/jpeg').children[0];
 assert.equal(photo.props.source.uri,thumbnail);assert.equal(videoRequest,undefined);
 photo.props.onError();
 assert.equal(bubble('image/jpeg').children[0].props.source.uri,'file://original');
 thumbnail='file://tiny-thumbnail';
 const tiny={fileKey:'key',width:104,height:138};
 fileUri=null;
 assert.equal(bubble('image/jpeg',undefined,tiny,'incoming').children[0].props.source.uri,thumbnail);
 fileUri='file://original';
 for(const direction of ['incoming','outgoing']){
  const image=bubble('image/jpeg',undefined,tiny,direction).children[0];
  assert.equal(image.props.source.uri,fileUri);assert.equal(image.props.allowDownscaling,true);
 }
 bubble('image/jpeg',undefined,tiny).children[0].props.onError();
 assert.equal(bubble('image/jpeg',undefined,tiny).children[0].props.source.uri,thumbnail);
 fileUri='file://sharp-original';thumbnail='file://sharp-thumbnail';
 assert.equal(bubble('image/jpeg',undefined,{fileKey:'key',width:288,height:288}).children[0].props.source.uri,thumbnail);
});
test('an identical measured time/status footer is available on the next row’s first render',()=>{
 let scale=1,updates=0;
 const react={createElement:(type,props,...children)=>({type,props,children}),useState:()=>[undefined,()=>updates++]};
 const {default:render}=evaluate('src/components/chat/MessageTextWithFooter.tsx',name=>name==='react'?react:name==='react-native'?{View:'View',PixelRatio:{getFontScale:()=>scale}}:{default:'SmartText',__esModule:true});
 const props={text:'a',footer:'meta',footerKey:'same'},footer=tree=>tree.children[1],spacer=tree=>tree.children[0].props.trailing;
 const first=render(props);assert.equal(spacer(first),undefined);
 footer(first).props.onLayout({nativeEvent:{layout:{width:30.1,height:12.2}}});
 const second=render({...props,text:'b'});
 assert.deepEqual(spacer(second).props.style,{width:39,height:13});
 footer(second).props.onLayout({nativeEvent:{layout:{width:30.1,height:12.2}}});
 assert.equal(updates,1);
 scale=1.25;assert.equal(spacer(render(props)),undefined);
});
test('attachment file observation publishes only changes to the observed file',()=>{
 let fileListener,foreground,changes=0,read,detach;
 const paths={one:'file://original',two:'file://other'};
 const {useAttachmentFile}=evaluate('src/components/chat/useAttachmentFile.ts',name=>{
  if(name==='react')return {useMemo:fn=>fn(),useSyncExternalStore:(subscribe,snapshot)=>{read=snapshot;detach=subscribe(()=>changes++);return snapshot();}};
  if(name==='react-native')return {AppState:{addEventListener:(_event,fn)=>{foreground=fn;return {remove(){foreground=null;}};}}};
  if(name.endsWith('/media'))return {subscribeAttachmentContentChanges:fn=>{fileListener=fn;return ()=>fileListener=null;}};
  return {rootAttachmentFile:(_owner,digest)=>({uri:paths[digest],exists:!!paths[digest]})};
 });
 useAttachmentFile('owner','one','delivered');
 paths.two=undefined;fileListener();assert.equal(changes,0);
 paths.one='content://adopted';fileListener();assert.equal(read().uri,'content://adopted');assert.equal(changes,1);
 paths.one=undefined;foreground('active');assert.equal(read(),null);assert.equal(changes,2);
 detach();assert.equal(fileListener,null);assert.equal(foreground,null);
});
