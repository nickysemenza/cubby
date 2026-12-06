import type { RetainedMailContent } from "@cubby/schemas/mailbox-research";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { email as emailTable, orderMail } from "~/server/db/schema";
import {
  compactOrderMailHeaders,
  hasRetainedMailBody,
  hasRetainedMailText,
  orderMailContentKey,
  productionOrderMailContentStorage,
  putOrderMailContent,
} from "~/server/domains/mail/repo/order-mail-content-storage";
import { readRetainedMail } from "~/server/domains/mail/repo/retained-mail";

type RetainedMailFixtureInput = typeof orderMail.$inferInsert &
  Pick<
    typeof emailTable.$inferInsert,
    | "mailboxId"
    | "messageId"
    | "threadId"
    | "historyId"
    | "sender"
    | "subject"
    | "receivedAt"
  > & {
    content?: RetainedMailContent | null;
  };

/** Persist the content shell and its unique Email owner without granting import authority. */
export async function syntheticRetainedMail(
  db: Database,
  input: RetainedMailFixtureInput,
) {
  const {
    mailboxId,
    messageId,
    threadId,
    historyId,
    sender,
    subject,
    receivedAt,
    content,
    ...remaining
  } = input;
  const id = remaining.id ?? crypto.randomUUID();
  let contentObjectKey = remaining.contentObjectKey ?? null;
  let hasRetainedText = remaining.hasRetainedText ?? false;
  let hasRetainedBody = remaining.hasRetainedBody ?? false;
  let headers = remaining.headers ?? null;
  if (content && !contentObjectKey) {
    contentObjectKey = orderMailContentKey(id, crypto.randomUUID());
    await putOrderMailContent(
      productionOrderMailContentStorage,
      contentObjectKey,
      content,
    );
    hasRetainedText = hasRetainedMailText(content);
    hasRetainedBody = hasRetainedMailBody(content);
    headers = headers ?? compactOrderMailHeaders(content.headers);
  }
  const [shell] = await getDb(db)
    .insert(orderMail)
    .values({
      ...remaining,
      id,
      contentObjectKey,
      hasRetainedText,
      hasRetainedBody,
      headers,
    })
    .returning();
  if (!shell) throw new Error("Synthetic retained shell missing");
  await insertWithShortcode(db, "email", {
    ledgerPartyId: shell.ledgerPartyId,
    provider: "gmail",
    mailboxId,
    messageId,
    threadId,
    historyId,
    sender,
    subject,
    receivedAt,
    orderMailId: shell.id,
    checksum: shell.rawChecksum,
    status: "pending",
    executionPolicy: "classification_only",
  });
  const [source] = await readRetainedMail(db, {
    ledgerPartyIds: [shell.ledgerPartyId],
    orderMailIds: [shell.id],
  });
  if (!source) throw new Error("Synthetic retained Email missing");
  return source;
}
