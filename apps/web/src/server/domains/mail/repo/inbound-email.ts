import type { EmailExecutionPolicy } from "@cubby/schemas/email-fields";
import {
  parseEntityId,
  userId,
  type EmailId,
  type LedgerPartyId,
  type UserId,
} from "@cubby/schemas/identifiers";
import {
  retainedMailContent,
  type RetainedMailContent,
} from "@cubby/schemas/mailbox-research";
import { createLogger } from "@cubby/worker-tracing";
import { and, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  ledgerParty,
  orderMailAttachment,
} from "~/server/db/schema";
import {
  INBOUND_EMAIL_PROVIDER,
  type InboundTagRoute,
} from "~/server/domains/mail/policy/inbound-email";
import {
  discardMailAttachmentUpload,
  discardMailContentUpload,
  finalizeMailAttachmentUpload,
  finalizeMailContentUpload,
  lockMailAttachmentUpload,
  lockMailContentUpload,
  reserveMailAttachmentUpload,
  reserveMailContentUpload,
} from "~/server/domains/mail/repo/mail-attachment-uploads";
import {
  compactOrderMailHeaders,
  hasRetainedMailBody,
  hasRetainedMailText,
  orderMailContentKey,
  productionOrderMailContentStorage,
  putOrderMailContent,
  type OrderMailContentStorage,
} from "~/server/domains/mail/repo/order-mail-content-storage";
import {
  orderMailAttachmentKey,
  type OrderMailAttachmentStorage,
} from "~/server/domains/purchase-import/repo/gmail/attachment-storage";
import { wakeRetainedMailClassification } from "~/server/domains/purchase-import/repo/gmail/execution-policy";
import {
  appendEmailIdentity,
  mailOriginalEvidence,
} from "~/server/domains/purchase-import/repo/order-evidence";
import { recordChange } from "~/server/generic/changes/repo/change";
import { append, changed } from "~/server/kernel/api";
import { evidenceRow } from "~/server/kernel/declare";
import { enterWriteTransaction } from "~/server/kernel/gate";

const log = createLogger("inbound-email-repo");

export type ResolvedInboundMember = {
  ledgerPartyId: LedgerPartyId;
  userId: UserId;
  name: string;
};

export type ExistingInboundEmail = {
  id: EmailId;
  shortcode: string;
  orderMailId: string | null;
  checksum: string;
};

export type StagedInboundAttachment = {
  sourceKey: string;
  filename: string;
  mimeType: string;
  checksum: string;
  stagedKey: string | null;
};

export type InboundAttachmentDraft = {
  sourceKey: string;
  filename: string;
  mimeType: string;
  checksum: string;
  bytes: Uint8Array | null;
};

/** Resolve a verified household member's owning LedgerParty from their sign-in email. */
export async function resolveInboundMember(
  db: Database,
  memberEmail: string,
): Promise<ResolvedInboundMember | null> {
  const normalized = memberEmail.trim().toLowerCase();
  if (!normalized) return null;
  const [row] = await getDb(db)
    .select({
      ledgerPartyId: ledgerParty.id,
      userId: user.id,
      name: ledgerParty.name,
    })
    .from(ledgerParty)
    .innerJoin(user, eq(user.id, ledgerParty.userId))
    .where(
      and(
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
        sql`lower(${user.email}) = ${normalized}`,
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    ledgerPartyId: parseEntityId("ledgerParty", row.ledgerPartyId),
    userId: userId.parse(row.userId),
    name: row.name,
  };
}

/** Check whether this exact inbound message identity already exists for the member. */
export async function findExistingInboundEmail(
  db: Database,
  identity: {
    ledgerPartyId: LedgerPartyId;
    mailboxId: string;
    messageId: string;
  },
): Promise<ExistingInboundEmail | null> {
  // includes-deleted: Email_mailbox_message_key spans deleted rows, so duplicate
  // deliveries stay idempotent without colliding on the unique index.
  const [row] = await getDb(db)
    .select({
      id: emailTable.id,
      shortcode: emailTable.shortcode,
      orderMailId: emailTable.orderMailId,
      checksum: emailTable.checksum,
    })
    .from(emailTable)
    .where(
      and(
        eq(emailTable.ledgerPartyId, identity.ledgerPartyId),
        eq(emailTable.provider, INBOUND_EMAIL_PROVIDER),
        eq(emailTable.mailboxId, identity.mailboxId),
        eq(emailTable.messageId, identity.messageId),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    id: parseEntityId("email", row.id),
    shortcode: row.shortcode,
    orderMailId: row.orderMailId,
    checksum: row.checksum,
  };
}

/**
 * Reserve and upload inbound attachment bytes to R2 before the publication
 * transaction. Reservations survive rollback and are reaped if publication fails.
 */
export async function stageInboundAttachments(
  db: Database,
  attachments: readonly InboundAttachmentDraft[],
  storage: OrderMailAttachmentStorage,
): Promise<StagedInboundAttachment[]> {
  const staged: StagedInboundAttachment[] = [];
  const uploadedKeys: string[] = [];
  try {
    for (const attachment of attachments) {
      if (!attachment.bytes) {
        staged.push({
          sourceKey: attachment.sourceKey,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          checksum: attachment.checksum,
          stagedKey: null,
        });
        continue;
      }
      const attemptId = crypto.randomUUID();
      const key = `${orderMailAttachmentKey(crypto.randomUUID())}/${attemptId}`;
      await reserveMailAttachmentUpload(db, { key, attemptId });
      uploadedKeys.push(key);
      await withTransaction(db, async (tx) => {
        await lockMailAttachmentUpload(tx, key);
        await storage.put(key, attachment.bytes!, attachment.mimeType);
      });
      staged.push({
        sourceKey: attachment.sourceKey,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        checksum: attachment.checksum,
        stagedKey: key,
      });
    }
    return staged;
  } catch (error) {
    await discardStagedInboundAttachments(db, uploadedKeys, storage);
    throw error;
  }
}

export async function discardStagedInboundAttachments(
  db: Database,
  keys: readonly string[],
  storage: Pick<OrderMailAttachmentStorage, "delete">,
): Promise<void> {
  for (const key of keys) {
    try {
      await discardMailAttachmentUpload(db, key, storage);
    } catch (error) {
      log.warn(
        "Failed to discard staged inbound attachment; cleanup will reap it",
        {
          key,
          error,
        },
      );
    }
  }
}

export type StagedInboundContent = {
  orderMailId: string;
  key: string;
  hasRetainedText: boolean;
  hasRetainedBody: boolean;
  headers: Record<string, string> | null;
};

/**
 * Reserve and upload inbound OrderMail content bytes to R2 before the
 * publication transaction. Reservations survive rollback and are reaped if
 * publication fails.
 */
export async function stageInboundContent(
  db: Database,
  content: RetainedMailContent,
  storage: OrderMailContentStorage = productionOrderMailContentStorage,
): Promise<StagedInboundContent> {
  const parsed = retainedMailContent.parse(content);
  const orderMailId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const key = orderMailContentKey(orderMailId, attemptId);
  await reserveMailContentUpload(db, { key, attemptId });
  try {
    await withTransaction(db, async (tx) => {
      await lockMailContentUpload(tx, key);
      await putOrderMailContent(storage, key, parsed);
    });
    return {
      orderMailId,
      key,
      hasRetainedText: hasRetainedMailText(parsed),
      hasRetainedBody: hasRetainedMailBody(parsed),
      headers: compactOrderMailHeaders(parsed.headers),
    };
  } catch (error) {
    await discardStagedInboundContent(db, key, storage);
    throw error;
  }
}

export async function discardStagedInboundContent(
  db: Database,
  key: string,
  storage: Pick<
    OrderMailContentStorage,
    "delete"
  > = productionOrderMailContentStorage,
): Promise<void> {
  try {
    await discardMailContentUpload(db, key, storage);
  } catch (error) {
    log.warn("Failed to discard staged inbound content; cleanup will reap it", {
      key,
      error,
    });
  }
}

export type PersistInboundEmailInput = {
  ledgerPartyId: LedgerPartyId;
  mailboxId: string;
  messageId: string;
  checksum: string;
  sender: string | null;
  subject: string | null;
  receivedAt: Date;
  threadId: string | null;
  tag: string | null;
  tagRoute: InboundTagRoute;
  stagedContent: StagedInboundContent;
  attachments: readonly StagedInboundAttachment[];
};

export type PersistInboundEmailResult = {
  created: boolean;
  emailId: EmailId;
  shortcode: string;
  orderMailId: string | null;
  checksum: string;
};

/**
 * Atomically persist an inbound Email, its retained OrderMail content pointer,
 * and its staged OrderMailAttachment pointers. Idempotent on concurrent duplicate delivery.
 */
export async function persistInboundEmail(
  db: Database,
  input: PersistInboundEmailInput,
): Promise<PersistInboundEmailResult> {
  const executionPolicy: EmailExecutionPolicy =
    input.tagRoute === "tagged_other" ? "classification_only" : "import";

  return withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    const txDb = databaseForTransaction(tx);
    const { row, created } = await appendEmailIdentity(txDb, {
      where: and(
        eq(emailTable.ledgerPartyId, input.ledgerPartyId),
        eq(emailTable.provider, INBOUND_EMAIL_PROVIDER),
        eq(emailTable.mailboxId, input.mailboxId),
        eq(emailTable.messageId, input.messageId),
      ),
      values: () => ({
        ledgerPartyId: input.ledgerPartyId,
        provider: INBOUND_EMAIL_PROVIDER,
        mailboxId: input.mailboxId,
        messageId: input.messageId,
        checksum: input.checksum,
        sender: input.sender,
        subject: input.subject,
        receivedAt: input.receivedAt,
        threadId: input.threadId,
        status: "pending",
        executionPolicy,
        ...(input.tagRoute === "purchase"
          ? {
              classification: "related" as const,
              classificationStage: "rule" as const,
              classificationReason: `Inbound forward tag: +${input.tag}`,
              classificationVersion: "inbound-tag/v1",
            }
          : {}),
      }),
    });

    if (!created) {
      return {
        created: false,
        emailId: parseEntityId("email", row.id),
        shortcode: row.shortcode,
        orderMailId: row.orderMailId,
        checksum: row.checksum,
      };
    }

    const { orderMailId } = input.stagedContent;
    await lockMailContentUpload(tx, input.stagedContent.key);
    const facts = await append(txDb, [
      evidenceRow(mailOriginalEvidence, {
        id: orderMailId,
        ledgerPartyId: input.ledgerPartyId,
        rawChecksum: input.checksum,
        contentObjectKey: input.stagedContent.key,
        hasRetainedText: input.stagedContent.hasRetainedText,
        hasRetainedBody: input.stagedContent.hasRetainedBody,
        headers: input.stagedContent.headers,
      }),
    ]);
    if (!facts.some((fact) => fact.id === orderMailId)) {
      throw new Error("Inbound OrderMail append returned no id");
    }
    await finalizeMailContentUpload(tx, input.stagedContent.key);

    await tx
      .update(emailTable)
      .set({ orderMailId })
      .where(eq(emailTable.id, row.id));

    for (const attachment of input.attachments) {
      if (attachment.stagedKey) {
        await lockMailAttachmentUpload(tx, attachment.stagedKey);
      }
      await tx
        .insert(orderMailAttachment)
        .values({
          orderMailId,
          providerAttachmentId: attachment.sourceKey,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          checksum: attachment.checksum,
          ...(attachment.stagedKey
            ? { pendingObjectKey: attachment.stagedKey }
            : {}),
        })
        .onConflictDoUpdate({
          target: [
            orderMailAttachment.orderMailId,
            orderMailAttachment.providerAttachmentId,
          ],
          set: {
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            checksum: attachment.checksum,
            ...(attachment.stagedKey
              ? { pendingObjectKey: attachment.stagedKey }
              : {}),
            updatedAt: new Date(),
          },
        });
      if (attachment.stagedKey) {
        await finalizeMailAttachmentUpload(tx, attachment.stagedKey);
      }
    }

    await changed(txDb, {
      table: emailTable,
      ids: [row.id],
      columns: ["orderMailId"],
    });
    await wakeRetainedMailClassification(txDb, {
      ledgerPartyId: input.ledgerPartyId,
      mailboxId: input.mailboxId,
      messageId: input.messageId,
    });
    await recordChange(tx, { kind: "source", categories: ["email"] });

    return {
      created: true,
      emailId: parseEntityId("email", row.id),
      shortcode: row.shortcode,
      orderMailId,
      checksum: input.checksum,
    };
  });
}
