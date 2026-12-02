import {StyleSheet} from 'react-native';
import {Font,Spacing,Radius} from '../../theme';
export const CHAT_STICKER_SIZE = 150;
const defaultPhotoWidth = 220;
const mediaPanelInset = 3; // 1-point outer border and 2-point media padding.
export type ChatMediaSize = {width:number;height:number};
export const mediaPreviewWidth = (shape?:ChatMediaSize) =>
  shape ? Math.min(248, 268 * shape.width / shape.height) : defaultPhotoWidth;
export const mediaPreviewStyle = (shape?:ChatMediaSize) =>
  shape ? {width:mediaPreviewWidth(shape),aspectRatio:shape.width/shape.height} : undefined;
export const mediaMessageWidth = (shape?:ChatMediaSize) =>
  mediaPreviewWidth(shape) + 2 * mediaPanelInset;
export const messageBubbleStyles = StyleSheet.create({
  stickerImage: { width: CHAT_STICKER_SIZE, height: CHAT_STICKER_SIZE },
  stickerBubble: {
    minWidth: 0,
    backgroundColor: 'transparent',
    borderWidth: 0,
    elevation: 0,
    paddingTop: 0,
    paddingHorizontal: 4,
    paddingBottom: 2,
  },
  bubbleRow: { marginBottom: 6 },
  bubbleRowRight: { alignItems: 'flex-end' },
  bubbleRowLeft: { alignItems: 'flex-start' },
  bubble: {
    minWidth: 96,
    paddingHorizontal: 10,
    paddingTop: 6,
    paddingBottom: Spacing.xs,
    borderRadius: Radius.lg,
    borderWidth: 1,
    elevation: 2,
  },
  bubbleSent: { borderBottomRightRadius: Radius.xs ?? 4 },
  mediaBubble: { paddingHorizontal: 2, paddingTop: 2, paddingBottom: 2 },
  fileBubble: { width: 260, maxWidth: '100%', minWidth: 0 },
  voiceBubble: { paddingHorizontal: 8, paddingTop: 6, paddingBottom: 6 },
  photoBubble: { minWidth: 0, width: mediaMessageWidth(), maxWidth: '100%', borderRadius: Radius.sm + mediaPanelInset },
  bubbleReceived: { borderBottomLeftRadius: Radius.xs ?? 4 },
  groupSenderLink: { paddingHorizontal: 10, paddingTop: 6, paddingBottom: 4, maxWidth: '90%' },
  senderName: {
    fontSize: Font.size.xs,
    marginBottom: 2,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  messageText: { fontSize: Font.size.md, lineHeight: 22, letterSpacing: 0.2 },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    marginTop: 3,
    gap: 4,
  },
  timeText: { fontSize: 10, letterSpacing: 0.3 },
  mediaSize: { marginRight: 'auto', marginLeft: 2 },
  fileSizeLeft: { marginRight: 'auto', marginLeft: Spacing.sm },
  fileSizeRight: { marginLeft: 'auto', marginRight: Spacing.sm },
  imageBubble: {
    width: defaultPhotoWidth,
    maxWidth: '100%',
    aspectRatio: 1,
    borderTopLeftRadius: Radius.sm,
    borderTopRightRadius: Radius.sm,
    backgroundColor: '#0002',
  },
  videoBubble: {
    width: defaultPhotoWidth,
    maxWidth: '100%',
    aspectRatio: 16 / 9,
    borderTopLeftRadius: Radius.sm,
    borderTopRightRadius: Radius.sm,
    backgroundColor: '#0002',
  },
  sharedFile: {
    flexDirection: 'row',
    alignItems: 'center',
    minWidth: 220,
    maxWidth: 280,
    borderTopLeftRadius: Radius.lg - mediaPanelInset,
    borderTopRightRadius: Radius.lg - mediaPanelInset,
    padding: Spacing.sm,
  },
  sharedFileIcon: {
    width: 42,
    height: 42,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: Spacing.sm,
  },
  sharedFileInfo: { flex: 1, minWidth: 0, paddingRight: Spacing.xs },
  sharedFileTitle: { fontSize: Font.size.sm, fontWeight: '700' },
  sharedFileHint: { fontSize: Font.size.xs, marginTop: 3 },
  deletedText: { fontSize: Font.size.sm, fontStyle: 'italic', flexShrink: 1 },
  // Constrain against the full row, not an already content-sized touch target.
  // The latter can clip the last word after Android measures wrapped text.
  bubbleTouchTarget: { maxWidth: '80%' },
  bubbleWrap: { minWidth: 0 },
  reactionsOverlay: {
    position: 'absolute',
    bottom: 0,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
  },
  reactionsOverlayLeft: { left: 8 },
  reactionBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: Radius.pill,
    borderWidth: 1,
    shadowOpacity: 0.3,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  reactionBadgeText: { fontSize: 13, lineHeight: 18, fontWeight: '700', marginLeft: 3 },
  reactionEmojiInBadge: { fontSize: 13, lineHeight: 18 },
  swipeReplyHint: {
    width: 48,
    justifyContent: 'center',
    alignItems: 'center',
    paddingLeft: Spacing.sm,
  },
  quoteBlock: {
    maxWidth: '94%',
    borderWidth: 1,
    borderRadius: Radius.lg,
    paddingHorizontal: Spacing.md,
    paddingTop: Spacing.xs,
    paddingBottom: Spacing.md,
    marginBottom: -8,
  },
  replyAlignRight: { alignSelf: 'flex-end' },
  replyAlignLeft: { alignSelf: 'flex-start' },
  quoteName: { fontSize: Font.size.xs, fontWeight: '700', letterSpacing: 0.3 },
  quoteText: { fontSize: Font.size.xs, marginTop: 1 },
});
