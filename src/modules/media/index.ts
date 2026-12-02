/** Attachment and voice application API; file ownership remains in the platform adapter. */
export {controlRootAttachment} from '../../services/identity/rootAttachmentRuntime';
export type {Selection as AttachmentSelection} from '../../services/identity/rootAttachmentSelections';
export {retryRootAttachmentCaption,queueRootAttachmentBatch,queueRootAttachmentSource,queueRootGroupAttachmentSource,rootGroupAttachmentAudience,rootAttachmentProgress,retryRootAttachmentSelection,removeRootAttachmentSelection} from '../../services/identity/rootAttachmentSelections';
export {createRootVoiceRecorder,rootVoiceRecordingActive,subscribeRootVoiceRecording} from '../../services/identity/rootVoiceRecorder';
export {subscribeAttachmentChanges,subscribeAttachmentContentChanges} from '../../services/identity/attachmentChanges';
export {subscribeAttachmentSelections,groupAttachmentSelections} from '../../services/identity/rootAttachmentSelections';
export {subscribeAttachmentJobProgress,subscribeAttachmentReceiveProgress} from '../../services/identity/mobileAttachmentJobs';

export {backgroundUploadScheduled} from '../../services/identity/backgroundUploadStatus';

export {resendExpiredRootAttachment} from '../../services/identity/rootExpiredAttachment';
export {attachmentTransferExpiry,attachmentTransferPresentation} from './transferPresentation';
