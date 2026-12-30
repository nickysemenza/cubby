import { eq } from "drizzle-orm";

import { image, orderMail, orderMailAttachment } from "~/server/db/schema";
import { createUploadReservationStore } from "~/server/generic/blob-storage/repo/upload-reservations";

export const MAIL_ATTACHMENT_UPLOAD_REASON = "mail_attachment_upload";
const MAIL_CONTENT_UPLOAD_REASON = "mail_content_upload";
export const MAIL_UPLOAD_REASONS = [
  MAIL_ATTACHMENT_UPLOAD_REASON,
  MAIL_CONTENT_UPLOAD_REASON,
] as const;

const attachmentUploads = createUploadReservationStore({
  reason: MAIL_ATTACHMENT_UPLOAD_REASON,
  async isAdopted(tx, key) {
    // Soft-deleted media still owns its physical object until media disposal.
    const [attachment] = await tx
      .select({ id: orderMailAttachment.id })
      .from(orderMailAttachment)
      .where(eq(orderMailAttachment.pendingObjectKey, key))
      .limit(1);
    if (attachment) return true;
    const [promoted] = await tx
      .select({ id: image.id })
      .from(image)
      .where(eq(image.key, key))
      .limit(1);
    return Boolean(promoted);
  },
});

const contentUploads = createUploadReservationStore({
  reason: MAIL_CONTENT_UPLOAD_REASON,
  async isAdopted(tx, key) {
    const [adopted] = await tx
      .select({ id: orderMail.id })
      .from(orderMail)
      .where(eq(orderMail.contentObjectKey, key))
      .limit(1);
    return Boolean(adopted);
  },
});

export const reserveMailAttachmentUpload = attachmentUploads.reserve;
export const lockMailAttachmentUpload = attachmentUploads.lock;
export const finalizeMailAttachmentUpload = attachmentUploads.finalize;
export const discardMailAttachmentUpload = attachmentUploads.discard;
export const cleanupAbandonedMailAttachmentUploads =
  attachmentUploads.cleanupAbandoned;

export const reserveMailContentUpload = contentUploads.reserve;
export const lockMailContentUpload = contentUploads.lock;
export const finalizeMailContentUpload = contentUploads.finalize;
export const discardMailContentUpload = contentUploads.discard;
export const cleanupAbandonedMailContentUploads =
  contentUploads.cleanupAbandoned;
