/** The import Run scope a member owns and the retained Email an order names; both gate every import write. */
import type { ActorContext } from "@cubby/schemas/context";
import {
  type LedgerPartyId,
  type RunId,
  type VendorId,
  type VendorAccountId,
  runEntityId,
  vendorAccountId,
} from "@cubby/schemas/identifiers";
import {
  importSourceIdentity,
  runPurpose,
  type RunPurpose,
} from "@cubby/schemas/purchase-import";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import {
  hydrateRetainedMailRow,
  parseMailSourceKey,
  RETAINED_MAIL_PROVIDERS,
  retainedMailJoin,
  retainedMailRowProjection,
  type RetainedMail,
  type RetainedMailProvider,
} from "~/domains/mail/server/repo/retained-mail";
import { runPurposePolicy } from "~/domains/run/server/repo/purpose-policy-rules";
import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  importPreparedOrder,
  email as emailTable,
  orderMail,
  orderMailAttachment,
  run as runTable,
  vendorAccount,
} from "~/server/db/retained-tables";

import { assertMailRunMembership } from "./mail-run-membership";
import { assertMailSourceIdentityReady } from "./mail-source-identity";
import {
  loadReceiptRepairHandoff,
  matchesReceiptRepairRef,
} from "./receipt-repair-handoff";

export type ImportScope = {
  runId: RunId;
  receiptRepairParentId?: RunId | null;
  shortcode: string;
  purpose: RunPurpose;
  status: string;
  ledgerPartyId: LedgerPartyId;
  vendorId: VendorId | null;
  vendorAccountId: VendorAccountId | null;
};

export class ImportSourceUnavailable extends Error {}

/**
 * Controlled discovery Runs store their selected `vendorAccountId` in
 * `input.controlled.vendorAccountId` rather than `Run.vendorAccountId` so
 * queued requests and sibling child imports never collide on
 * `Run_one_active_vendor_account_key`. Earlier releases stored that selection
 * on the parent discovery Run's `Run.vendorAccountId` column, so child
 * `mail_import` Runs inherit `input.controlled.vendorAccountId` first and fall
 * back to `parent.vendorAccountId` when absent, always verified live and owned
 * by the mailbox owner's ledger party.
 */
export async function resolveImportScopeVendorAccountId(
  db: Database,
  row: {
    purpose: RunPurpose;
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId | null;
    vendorAccountId: VendorAccountId | null;
    parentRunId: RunId | null;
  },
  lock = false,
): Promise<VendorAccountId | null> {
  if (row.vendorAccountId) return row.vendorAccountId;
  if (row.purpose !== "mail_import" || !row.parentRunId) return null;
  const [parent] = await getDb(db)
    .select({
      controlledAccountId: sql<unknown>`${runTable.input}->'controlled'->>'vendorAccountId'`,
      vendorAccountId: runTable.vendorAccountId,
    })
    .from(runTable)
    .where(
      and(
        eq(runTable.id, row.parentRunId),
        eq(runTable.purpose, "mail_discovery"),
        eq(runTable.ledgerPartyId, row.ledgerPartyId),
        notDeleted(runTable),
      ),
    )
    .limit(1);
  const rawAccountId = parent?.controlledAccountId ?? parent?.vendorAccountId;
  if (rawAccountId == null) return null;
  const parsed = vendorAccountId.safeParse(rawAccountId);
  if (!parsed.success)
    throw new ImportSourceUnavailable(
      "Controlled mail import VendorAccount scope is invalid",
    );
  const accountQuery = getDb(db)
    .select({ id: vendorAccount.id })
    .from(vendorAccount)
    .where(
      and(
        eq(vendorAccount.id, parsed.data),
        eq(vendorAccount.ledgerPartyId, row.ledgerPartyId),
        row.vendorId ? eq(vendorAccount.vendorId, row.vendorId) : undefined,
        notDeleted(vendorAccount),
      ),
    )
    .limit(1);
  const [owned] = lock ? await accountQuery.for("share") : await accountQuery;
  if (!owned)
    throw new ImportSourceUnavailable(
      "Controlled mail import VendorAccount is not owned by this mailbox member",
    );
  return owned.id;
}

export async function loadImportScope(
  db: Database,
  runId: RunId,
  actor: ActorContext,
): Promise<ImportScope> {
  const [row] = await getDb(db)
    .select({
      runId: runTable.id,
      receiptRepairParentId: sql<RunId | null>`CASE
        WHEN ${runTable.purpose} = ${"mail_import"} AND ${runTable.input} ? 'receiptRepair'
        THEN ${runTable.parentRunId} END`,
      parentRunId: runTable.parentRunId,
      shortcode: runTable.shortcode,
      purpose: runTable.purpose,
      status: runTable.status,
      ledgerPartyId: runTable.ledgerPartyId,
      actorUserId: runTable.actorUserId,
      vendorId: runTable.vendorId,
      vendorAccountId: runTable.vendorAccountId,
    })
    .from(runTable)
    .where(and(eq(runTable.id, runId), notDeleted(runTable)))
    .limit(1);
  if (!row?.ledgerPartyId)
    throw new ImportSourceUnavailable("Import run ownership is unavailable");
  if (row.actorUserId !== actor.userId)
    throw new ImportSourceUnavailable(
      "Purchase import run is not owned by this member",
    );
  const purpose = runPurpose.parse(row.purpose);
  const resolvedVendorAccountId = await resolveImportScopeVendorAccountId(db, {
    purpose,
    ledgerPartyId: row.ledgerPartyId,
    vendorId: row.vendorId,
    vendorAccountId: row.vendorAccountId,
    parentRunId: row.parentRunId,
  });
  return {
    runId: row.runId,
    receiptRepairParentId: row.receiptRepairParentId,
    shortcode: row.shortcode,
    purpose,
    status: row.status,
    ledgerPartyId: row.ledgerPartyId,
    vendorId: row.vendorId,
    vendorAccountId: resolvedVendorAccountId,
  };
}

/** Reuse import ownership and current-original gates for an explicit review. */
export async function assertReviewedPreparationOriginal(
  db: Database,
  order: typeof importPreparedOrder.$inferSelect,
  actor: ActorContext,
  expectedLedgerPartyId: ImportScope["ledgerPartyId"],
  lock = false,
) {
  if (order.sourceKind !== "mail_message")
    throw new ImportSourceUnavailable(
      "A current original review requires retained order Email evidence.",
    );
  const scope = await loadImportScope(
    db,
    runEntityId.parse(order.runId),
    actor,
  );
  if (scope.ledgerPartyId !== expectedLedgerPartyId)
    throw new ImportSourceUnavailable(
      "Reviewed preparation must belong to the original source owner.",
    );
  const repair =
    scope.purpose === "mail_import"
      ? await loadReceiptRepairHandoff(db, scope.runId, lock)
      : null;
  if (repair && repair.original.ledgerPartyId !== expectedLedgerPartyId)
    throw new ImportSourceUnavailable(
      "The shared original is authorized only for its private receipt repair.",
    );
  const original = await retainedMailSource(
    db,
    scope,
    {
      kind: "mail_message",
      externalKey: order.sourceExternalKey,
      checksum: order.sourceChecksum,
    },
    order.evidenceChecksum,
    lock,
  );
  if (
    !original?.content.bodyText?.trim() &&
    !original?.content.bodyHtml?.trim()
  )
    throw new ImportSourceUnavailable(
      "A current original review requires the retained full message body.",
    );
  await assertMailSourceIdentityReady(getDb(db), original);
  return original;
}

const attachmentKeyPrefix = (
  provider: RetainedMailProvider,
  mailboxId: string,
  messageId: string,
) => `${provider}:${mailboxId}:${messageId}:attachment:`;

/**
 * The stored provider ids an attachment key's segment may name. A read's
 * `attachmentId` is itself the attachment's source key
 * (`<provider>:<mailboxId>:<messageId>:attachment:<part>`) while legacy rows hold
 * the bare part, so a key built from either nests the prefix zero or more
 * times; every depth names the same attachment.
 */
function mailAttachmentIdCandidates(
  provider: RetainedMailProvider,
  mailboxId: string,
  messageId: string,
  attachmentId: string,
): [bare: string, keyed: string] {
  const prefix = attachmentKeyPrefix(provider, mailboxId, messageId);
  let part = attachmentId;
  while (part.startsWith(prefix)) part = part.slice(prefix.length);
  return [part, `${prefix}${part}`];
}

/**
 * An attachment source key in its stored form,
 * `<provider>:<mailboxId>:<messageId>:attachment:<providerAttachmentId>` (the form
 * Email source identity matches in `email-sql.ts`), however deeply the caller
 * nested the attachment's own key. Other keys, and keys naming no retained
 * attachment, return unchanged for the source checks to refuse.
 */
export async function canonicalMailSourceKey(
  db: Database,
  ledgerPartyId: LedgerPartyId,
  source: z.infer<typeof importSourceIdentity>,
): Promise<string> {
  if (source.kind !== "mail_attachment") return source.externalKey;
  const { provider, mailboxId, messageId, attachmentId } = parseMailSourceKey(
    source.externalKey,
  );
  if (!provider || !mailboxId || !messageId || !attachmentId)
    return source.externalKey;
  const rows = await getDb(db)
    .select({ id: orderMailAttachment.providerAttachmentId })
    .from(orderMailAttachment)
    .innerJoin(orderMail, eq(orderMail.id, orderMailAttachment.orderMailId))
    .innerJoin(emailTable, retainedMailJoin)
    .where(
      and(
        eq(orderMail.ledgerPartyId, ledgerPartyId),
        eq(emailTable.provider, provider),
        notDeleted(emailTable),
        eq(emailTable.mailboxId, mailboxId),
        eq(emailTable.messageId, messageId),
        inArray(
          orderMailAttachment.providerAttachmentId,
          mailAttachmentIdCandidates(
            provider,
            mailboxId,
            messageId,
            attachmentId,
          ),
        ),
      ),
    );
  const stored = rows.find((row) => row.id === attachmentId)?.id ?? rows[0]?.id;
  return stored
    ? `${attachmentKeyPrefix(provider, mailboxId, messageId)}${stored}`
    : source.externalKey;
}

/**
 * The retained Email row a mail source names, unchanged and still usable, or
 * null for another source kind. A Mail import Run cannot use another kind to
 * bypass this. The row comes without content, so a caller can finish its own
 * checks before reading R2.
 */
export async function verifyUnchangedMailRow(
  db: Database,
  scope: {
    ledgerPartyId: LedgerPartyId;
    purpose: RunPurpose | null;
    runId?: RunId;
  },
  source: z.infer<typeof importSourceIdentity>,
  evidenceChecksum: string,
  lock: boolean,
) {
  if (source.kind !== "mail_message" && source.kind !== "mail_attachment") {
    if (
      scope.purpose &&
      runPurposePolicy(scope.purpose).mailSources === "admitted"
    )
      throw new ImportSourceUnavailable(
        "A Mail import Run imports only the Emails it admitted.",
      );
    return null;
  }
  const { provider, mailboxId, messageId, attachmentId } = parseMailSourceKey(
    source.externalKey,
  );
  const isAttachment = source.kind === "mail_attachment";
  if (
    !provider ||
    !mailboxId ||
    !messageId ||
    Boolean(attachmentId) !== isAttachment
  )
    throw new ImportSourceUnavailable(
      `A mail source key is (${RETAINED_MAIL_PROVIDERS.join("|")}):<mailboxId>:<messageId>[:attachment:<attachmentId>].`,
    );
  const repair =
    scope.purpose === "mail_import" && scope.runId
      ? await loadReceiptRepairHandoff(db, scope.runId, lock)
      : null;
  if (
    repair &&
    (provider !== "gmail" ||
      isAttachment ||
      !matchesReceiptRepairRef(repair, { mailboxId, messageId }) ||
      source.checksum !== repair.candidate.checksum)
  )
    throw new ImportSourceUnavailable(
      "This Mail Run imports only the exact receipt selected by its investigation.",
    );
  const database = getDb(db);
  const query = database
    .select({
      mail: retainedMailRowProjection,
      message: {
        orderMailId: emailTable.orderMailId,
        status: emailTable.status,
        classification: emailTable.classification,
      },
    })
    .from(orderMail)
    .innerJoin(emailTable, retainedMailJoin)
    .where(
      and(
        eq(
          orderMail.ledgerPartyId,
          repair?.original.ledgerPartyId ?? scope.ledgerPartyId,
        ),
        repair ? eq(orderMail.id, repair.original.orderMailId) : undefined,
        eq(emailTable.provider, provider),
        notDeleted(emailTable),
        eq(emailTable.mailboxId, mailboxId),
        eq(emailTable.messageId, messageId),
      ),
    )
    .limit(1);
  const [retained] = lock ? await query.for("share") : await query;
  const usable =
    retained &&
    retained.message.orderMailId === retained.mail.id &&
    !["excluded", "deleted"].includes(retained.message.status) &&
    retained.message.classification !== "unrelated";
  let checksum = retained?.mail.rawChecksum;
  if (usable && attachmentId) {
    const [attachment] = await database
      .select({ checksum: orderMailAttachment.checksum })
      .from(orderMailAttachment)
      .where(
        and(
          eq(orderMailAttachment.orderMailId, retained.mail.id),
          eq(orderMailAttachment.providerAttachmentId, attachmentId),
        ),
      )
      .limit(1);
    checksum = attachment?.checksum;
  }
  if (
    !usable ||
    checksum !== source.checksum ||
    evidenceChecksum !== source.checksum
  )
    throw new ImportSourceUnavailable(
      "Purchase import must use the member's retained Email unchanged.",
    );
  return retained.mail;
}

/** A Mail import Run writes only the Emails on its roster. */
export async function assertAdmittedMail(
  db: Database,
  scope: ImportScope,
  orderMailId: string,
) {
  if (
    scope.purpose &&
    runPurposePolicy(scope.purpose).mailSources === "admitted"
  )
    await assertMailRunMembership(getDb(db), scope.runId, orderMailId);
}

/**
 * A mail-sourced order must name the member's own retained Email unchanged,
 * never a model-provided key or bytes. Validate before source judgments;
 * the writer additionally requires roster membership through retainedMailSource.
 */
export async function readUnchangedMailSource(
  db: Database,
  scope: {
    ledgerPartyId: LedgerPartyId;
    purpose: RunPurpose | null;
    runId?: RunId;
  },
  source: z.infer<typeof importSourceIdentity>,
  evidenceChecksum: string,
  lock = false,
): Promise<RetainedMail | null> {
  const row = await verifyUnchangedMailRow(
    db,
    scope,
    source,
    evidenceChecksum,
    lock,
  );
  return row && hydrateRetainedMailRow(row);
}

/** Writer authority adds roster membership to the original's deterministic checks. */
export async function retainedMailSource(
  db: Database,
  scope: ImportScope,
  source: z.infer<typeof importSourceIdentity>,
  evidenceChecksum: string,
  lock = false,
): Promise<RetainedMail | null> {
  const row = await verifyUnchangedMailRow(
    db,
    scope,
    source,
    evidenceChecksum,
    lock,
  );
  if (!row) return null;
  await assertAdmittedMail(db, scope, row.id);
  return hydrateRetainedMailRow(row);
}
