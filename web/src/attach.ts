/**
 * Attachment manifest formatting — re-exported from `@baton/client-core` (§11.1 SSOT).
 */
export {
  ATTACH_HEADING,
  attachmentSuffix,
  splitAttachments,
  isImageName,
  fmtBytes,
  type SentFile,
} from '@baton/client-core';

/** An uploaded attachment queued to accompany the next message. */
export type Attachment = {
  name: string;
  bytes: number;
  relative: string;
  previewUri: string | null;
  isImage: boolean;
};
