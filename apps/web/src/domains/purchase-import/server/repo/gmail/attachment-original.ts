import {
  MAIL_ATTACHMENT_MAX_BYTES,
  mailAttachmentOriginal,
  type MailAttachmentOriginal,
} from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq } from "drizzle-orm";

import { inspectImageFile } from "~/domains/image/server/repo/image-integrity";
import { getS3Object } from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { image, orderMailAttachment } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { readResponseWithLimit } from "~/server/external-fetch";

export type MailAttachmentReader = (
  key: string,
  maxBytes: number,
) => Promise<Uint8Array>;
const readOriginal: MailAttachmentReader = async (key, maxBytes) => {
  const response = await getS3Object(key);
  if (!response.ok)
    throw new Error(
      `Attachment original read failed: ${response.status} ${response.statusText}`,
    );
  return readResponseWithLimit(response, maxBytes);
};

export function normalizedAttachmentMimeType(mimeType: string) {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** The reference is admitted against its parent source before any object read. */
export async function loadMailAttachmentOriginal(
  db: Database,
  input: {
    orderMailId: string;
    attachmentRef: string;
    expectedChecksum?: string;
    expectedMimeType?: string;
    expectedObjectKey?: string;
  },
  read: MailAttachmentReader = readOriginal,
): Promise<MailAttachmentOriginal> {
  const [source] = await getDb(db)
    .select({ attachment: orderMailAttachment, imageKey: image.key })
    .from(orderMailAttachment)
    .leftJoin(
      image,
      and(eq(image.id, orderMailAttachment.imageId), notDeleted(image)),
    )
    .where(
      and(
        eq(orderMailAttachment.id, input.attachmentRef),
        eq(orderMailAttachment.orderMailId, input.orderMailId),
      ),
    )
    .limit(1);
  if (!source)
    throw new Error(
      "Attachment reference does not belong to this retained mail source.",
    );
  const { attachment } = source;
  const mimeType = normalizedAttachmentMimeType(attachment.mimeType);
  const generic =
    mimeType === "application/octet-stream" ||
    mimeType === "application/binary";
  const supported = mailAttachmentOriginal.shape.mimeType.safeParse(mimeType);
  if (input.expectedMimeType && mimeType !== input.expectedMimeType)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Original attachment MIME type does not match the requested format.",
    );
  if (!supported.success && !generic)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Original attachment reads support images and PDFs; this file requires another document reader.",
    );
  if (input.expectedChecksum && attachment.checksum !== input.expectedChecksum)
    throw new Error("Attachment original checksum changed.");
  const descriptor = mailAttachmentOriginal
    .omit({ dataBase64: true, mimeType: true })
    .parse({
      attachmentId: attachment.providerAttachmentId,
      filename: attachment.filename,
      checksum: attachment.checksum,
    });
  const key = attachment.pendingObjectKey || source.imageKey;
  if (!key)
    throw new Error(
      "Attachment original is unavailable; no readable bytes were retained.",
    );
  if (input.expectedObjectKey && key !== input.expectedObjectKey)
    throw new Error("Attachment original object changed.");
  const bytes = await read(key, MAIL_ATTACHMENT_MAX_BYTES);
  if (bytes.byteLength > MAIL_ATTACHMENT_MAX_BYTES)
    throw new Error(
      "Attachment original exceeds the 3 MiB byte limit; a larger-document capability is required.",
    );
  if ((await sha256Hex(bytes)) !== attachment.checksum)
    throw new Error("Attachment original checksum changed.");
  let contentType = mimeType;
  if (generic) {
    // A generic transport label makes no format claim. Identify only supported
    // bytes; filenames and provider metadata cannot certify a readable format.
    try {
      contentType = (await inspectImageFile(bytes, "application/octet-stream"))
        .contentType;
    } catch (cause) {
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "Original attachment bytes are not a supported image or PDF.",
        cause,
      );
    }
  }
  await assertMailAttachmentOriginal(db, {
    orderMailId: input.orderMailId,
    attachmentRef: attachment.id,
    checksum: attachment.checksum,
    expectedMimeType: input.expectedMimeType,
  });
  return mailAttachmentOriginal.parse({
    ...descriptor,
    mimeType: contentType,
    dataBase64: Buffer.from(bytes).toString("base64"),
  });
}

async function assertMailAttachmentOriginal(
  db: Database,
  input: {
    orderMailId: string;
    attachmentRef: string;
    checksum: string;
    expectedMimeType?: string;
  },
) {
  const [source] = await getDb(db)
    .select({
      checksum: orderMailAttachment.checksum,
      mimeType: orderMailAttachment.mimeType,
    })
    .from(orderMailAttachment)
    .where(
      and(
        eq(orderMailAttachment.id, input.attachmentRef),
        eq(orderMailAttachment.orderMailId, input.orderMailId),
      ),
    )
    .for("share")
    .limit(1);
  if (
    !source ||
    source.checksum !== input.checksum ||
    (input.expectedMimeType &&
      normalizedAttachmentMimeType(source.mimeType) !== input.expectedMimeType)
  )
    throw new Error(
      "Retained mail attachment original changed or no longer belongs to this source.",
    );
}
