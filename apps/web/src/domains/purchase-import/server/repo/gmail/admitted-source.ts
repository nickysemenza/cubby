import type { AiProvenance } from "@cubby/schemas/ai-evaluation";
import type { EmailExecutionPolicy } from "@cubby/schemas/email-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  runEntityId,
} from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import {
  recordDiscoveryEmailReceipt,
  recordDiscoveryEmailReceiptsBatch,
} from "~/domains/email/server/repo/discovery-email-audit";
import {
  assertEmailEvidenceScope,
  withEmailEvidenceWrite,
  type EmailEvidenceWriteScope,
} from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import {
  lockMailboxMessagesInCanonicalOrder,
  readExistingGmailMessageIds,
  recordMailboxMessagesBatch,
} from "~/domains/purchase-import/server/repo/gmail/mailbox-message";
import { runInGmailPublication } from "~/domains/purchase-import/server/repo/gmail/publication-context";
import {
  saveReclassificationReceipt,
  reclassificationReceipt,
} from "~/domains/purchase-import/server/repo/gmail/reclassification-receipt";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/domains/purchase-import/server/repo/mail-source-identity";
import { assertExecutableRun } from "~/domains/run/server/repo/execution-context";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  boundTransaction,
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  emailClassificationObservation,
  ledgerParty,
  run,
} from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

export async function deferClassificationRefresh(
  db: Database,
  policy: EmailExecutionPolicy,
  email: typeof emailTable.$inferSelect | null,
) {
  if (policy !== "classification_only" || !email?.runId) return false;
  const [owner] = await getDb(db)
    .select({ purpose: run.purpose })
    .from(run)
    .where(eq(run.id, email.runId))
    .limit(1);
  return owner?.purpose !== "mail_discovery";
}

export function emailPublicationChanged(
  current: typeof emailTable.$inferSelect | null,
  expected: typeof emailTable.$inferSelect | null,
) {
  if (!expected) return Boolean(current);
  if (!current) return true;
  const fields = [
    "id",
    "runId",
    "checksum",
    "orderMailId",
    "status",
    "classification",
    "classificationVersion",
    "classificationStage",
    "classificationReason",
  ] as const;
  return (
    fields.some((key) => current[key] !== expected[key]) ||
    current.updatedAt.getTime() !== expected.updatedAt.getTime() ||
    current.contentClearedAt?.getTime() !== expected.contentClearedAt?.getTime()
  );
}

type PublishedObservation = Pick<
  typeof emailClassificationObservation.$inferSelect,
  "id" | "classification" | "stage"
>;

type GmailPublicationContext = {
  scope: EmailEvidenceWriteScope;
  recordObservation: (observation: PublishedObservation | null) => void;
  recordEmail: (row: typeof emailTable.$inferSelect | null) => void;
};

const reclassificationPublicationSchema = z.object({
  kind: z.string(),
  reason: z.enum(["resolution_kept", "awaiting_acceptance"]).optional(),
});

const publicationRunColumns = {
  id: run.id,
  purpose: run.purpose,
  trigger: run.trigger,
  status: run.status,
  endedAt: run.endedAt,
  failureCode: run.failureCode,
  retiredAt: run.retiredAt,
  deletedAt: run.deletedAt,
  ledgerPartyId: run.ledgerPartyId,
  actorLedgerPartyShortcode: run.actorLedgerPartyShortcode,
};

function lockPublicationRuns(
  tx: DrizzleTransaction,
  ids: ReturnType<typeof runEntityId.parse>[],
) {
  return tx
    .select(publicationRunColumns)
    .from(run)
    .where(inArray(run.id, ids))
    .orderBy(asc(run.id))
    .for("no key update");
}

function checkPublicationRequester(
  requestedId: string | undefined,
  requester:
    | Awaited<ReturnType<typeof lockPublicationRuns>>[number]
    | undefined,
) {
  if (requestedId)
    assertExecutableRun(requester?.deletedAt ? undefined : requester);
}

/** Provider/model IO is complete. Admission wins before this publication boundary. */
export async function publishGmailEvidence<T>(
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageId: string;
    runId?: string;
    executionPolicy: EmailExecutionPolicy;
    expected: typeof emailTable.$inferSelect | null;
    /** The caller fences a Member-session lease and the current import holder in its publish callback. */
    sessionClassification?: true;
    writeMode?: "queued";
    /** Extraction-preview publication is auxiliary evidence, not message handling. */
    recordHandlingReceipt?: boolean;
    observationId?: string | null;
    /** The newly fetched original when publishing acquired evidence. */
    acquiredOriginalChecksum?: string;
    /** Refill the exact body behind the same retained pointer without republishing classification. */
    restoreOriginalChecksum?: string;
    removed?: boolean;
    /** Notified when locked publication declines because the Email changed, was removed, or is frozen. */
    onDecline?: (reason: "removed" | "frozen" | "changed") => void;
    /**
     * Runs in the publication transaction before it locks the mailbox owner. A
     * check that locks several members belongs here: after the owner's lock it
     * would invert the ascending LedgerParty order and deadlock.
     */
    beforeLocks?: (tx: Database) => Promise<void>;
  },
  publish: (
    tx: Database,
    current: typeof emailTable.$inferSelect | null,
    publication: GmailPublicationContext,
  ) => Promise<T>,
  scope?: EmailEvidenceWriteScope,
): Promise<T | null> {
  const initialObservationId = input.observationId ?? null;
  const commitEvidence = async (
    tx: DrizzleTransaction,
    scope: EmailEvidenceWriteScope,
    memberLimits: boolean,
  ) => {
    assertEmailEvidenceScope(databaseForTransaction(tx), scope);
    // Transaction-local: a contended member lock fails fast and frees the
    // socket. An owned scope already entered with its own work class limits.
    if (!memberLimits)
      await tx.execute(sql`SELECT set_config('lock_timeout', '2000', true)`);
    if (input.beforeLocks) await input.beforeLocks(databaseForTransaction(tx));
    let observationId = initialObservationId;
    let observation: PublishedObservation | null = null;
    const partyId = parseEntityId("ledgerParty", input.ledgerPartyId);
    // Shared: removal, admission and correction lock the owner exclusively and
    // win, while unrelated Emails publish concurrently.
    const [party] = await tx
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(and(eq(ledgerParty.id, partyId), notDeleted(ledgerParty)))
      .for("share");
    const runIds = [
      ...new Set(
        [input.runId, input.expected?.runId].filter((id): id is string =>
          Boolean(id),
        ),
      ),
    ].map((id) => runEntityId.parse(id));
    // Requester and captured Runs lock in one sorted statement. Publication
    // may update a captured Run, so neither holds it shared. The lock holds
    // the requester's status and identity for the rest of the publication.
    const lockedRuns = runIds.length
      ? await lockPublicationRuns(tx, runIds)
      : [];
    // The lock returns canonical ids; the requester's may arrive in any case.
    const requesterId = input.runId?.toLowerCase();
    const requester = lockedRuns.find((row) => row.id === requesterId);
    checkPublicationRequester(input.runId, requester);
    const decline = async (reason: "removed" | "frozen" | "changed") => {
      if (input.recordHandlingReceipt !== false)
        await recordDiscoveryEmailReceipt(databaseForTransaction(tx), {
          ...input,
          observationId,
          outcome: reason,
          run: requester,
        });
      if (
        input.runId &&
        input.expected &&
        requester?.purpose === "mail_reclassify"
      )
        await saveReclassificationReceipt(
          databaseForTransaction(tx),
          input.runId,
          input.expected,
          {
            result: {
              id: parseShortcodeFor("email", input.expected.shortcode),
              outcome: reason,
              classification: null,
              stage: null,
              conflict: false,
              error: null,
            },
            observationId,
            sourceChecksum: input.expected.checksum,
          },
        );
      input.onDecline?.(reason);
      return null;
    };
    if (!party) return decline("removed");
    // Canonical lock order: MailboxMessage FIRST, then Email SECOND.
    await lockMailboxMessagesInCanonicalOrder(tx, [
      {
        ledgerPartyId: input.ledgerPartyId,
        provider: "gmail",
        mailboxId: input.mailboxId,
        messageId: input.messageId,
      },
    ]);
    const [current] = await tx
      .select()
      .from(emailTable)
      .where(
        and(
          eq(emailTable.ledgerPartyId, partyId),
          eq(emailTable.provider, "gmail"),
          eq(emailTable.mailboxId, input.mailboxId),
          eq(emailTable.messageId, input.messageId),
          notDeleted(emailTable),
        ),
      )
      .orderBy(asc(emailTable.id))
      .for("update")
      .limit(1);
    if (emailPublicationChanged(current ?? null, input.expected))
      return decline(current ? "changed" : "removed");
    const txDb = databaseForTransaction(tx);
    const restoresExactOriginal =
      !input.runId &&
      input.restoreOriginalChecksum !== undefined &&
      current?.checksum === input.restoreOriginalChecksum &&
      Boolean(current.orderMailId);
    if (input.restoreOriginalChecksum !== undefined && !restoresExactOriginal)
      return decline("changed");
    if (
      current?.classificationVersion ===
        HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION ||
      (!restoresExactOriginal &&
        !input.sessionClassification &&
        (await deferClassificationRefresh(
          txDb,
          input.executionPolicy,
          current ?? null,
        )))
    )
      return decline("frozen");
    // An import's roster resolves through this pointer even after the Run
    // ends. Its immutable Email checksum cannot follow a changed original.
    if (
      input.acquiredOriginalChecksum !== undefined &&
      current?.runId &&
      current.orderMailId &&
      current.checksum !== input.acquiredOriginalChecksum &&
      (await deferClassificationRefresh(txDb, "classification_only", current))
    ) {
      if (requester?.purpose === "mail_discovery") return decline("changed");
      throw new Error("Email candidate original source changed");
    }
    const lockedRunIds = new Set(
      lockedRuns
        .filter((row) => row.ledgerPartyId === partyId)
        .map((row) => row.id.toLowerCase()),
    );
    let publishedEmail: typeof emailTable.$inferSelect | null = current ?? null;
    const result = await runInGmailPublication({ tx, lockedRunIds }, () =>
      publish(txDb, current ?? null, {
        scope,
        recordObservation: (recorded) => {
          observation = recorded;
          observationId = recorded?.id ?? null;
        },
        recordEmail: (row) => {
          publishedEmail = row;
        },
      }),
    );
    // emailState reconciles asynchronously in batches of 32; receipts read the
    // recorded observation and published Email row directly.
    if (input.recordHandlingReceipt !== false)
      await recordDiscoveryEmailReceipt(txDb, {
        ...input,
        observationId,
        outcome: input.removed ? "removed" : undefined,
        run: requester,
        observation,
        email: publishedEmail,
      });
    if (
      input.runId &&
      input.expected &&
      requester?.purpose === "mail_reclassify"
    ) {
      const summary = reclassificationPublicationSchema.safeParse(result);
      await saveReclassificationReceipt(
        txDb,
        input.runId,
        input.expected,
        await reclassificationReceipt(
          txDb,
          input.expected,
          observationId,
          summary.success ? summary.data : undefined,
          input.removed,
        ),
      );
    }
    return result;
  };
  if (scope !== undefined) {
    // An existing owner must prove its gate; never acquire one after its locks.
    assertEmailEvidenceScope(db, scope);
    return withTransaction(db, (tx) => commitEvidence(tx, scope, false));
  }
  // The owned transaction is this publication alone: any failure rolls it
  // back whole, so it needs no savepoint of its own.
  return withEmailEvidenceWrite(
    db,
    (transactionDb, ownedScope) => {
      const tx = boundTransaction(transactionDb);
      if (!tx) throw new Error("Email evidence scope has no open transaction");
      return commitEvidence(tx, ownedScope, true);
    },
    input.writeMode,
  );
}

export type HistoryAcquisitionBatchItem = {
  messageId: string;
  checksum: string;
  sender: string | null;
  subject: string | null;
  receivedAt: Date | null;
  threadId: string | null;
  historyId: string | null;
  labelIds: readonly string[];
  classification: "unrelated" | "uncertain";
  stage: "rule";
  reason: string;
  classificationVersion: string;
  publication: Record<string, unknown>;
  provenance: AiProvenance;
};

/**
 * Batch metadata-only history acquisition (broad mail backfill): publishes up to
 * 25 fetched messages in a single mail-lane transaction without synchronous
 * `emailState` reconciliation.
 */
export async function publishHistoryAcquisitionBatch(
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    runId?: string;
    executionPolicy: EmailExecutionPolicy;
    items: readonly HistoryAcquisitionBatchItem[];
  },
): Promise<{
  published: { messageId: string; classification: "unrelated" | "uncertain" }[];
  declined: { messageId: string; reason: "removed" }[];
}> {
  if (!input.items.length) return { published: [], declined: [] };
  const partyId = parseEntityId("ledgerParty", input.ledgerPartyId);
  return withEmailEvidenceWrite(db, async (txDb) => {
    const tx = boundTransaction(txDb);
    if (!tx) throw new Error("Email evidence scope has no open transaction");
    const [party] = await tx
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(and(eq(ledgerParty.id, partyId), notDeleted(ledgerParty)))
      .for("share");
    const [requester] = input.runId
      ? await lockPublicationRuns(tx, [runEntityId.parse(input.runId)])
      : [];
    checkPublicationRequester(input.runId, requester);
    if (!party)
      return {
        published: [],
        declined: input.items.map((item) => ({
          messageId: item.messageId,
          reason: "removed" as const,
        })),
      };
    const messageIds = input.items.map((item) => item.messageId);
    const existing = await readExistingGmailMessageIds(txDb, {
      ledgerPartyId: input.ledgerPartyId,
      mailboxId: input.mailboxId,
      messageIds,
    });
    const pending = input.items.filter((item) => !existing.has(item.messageId));
    if (!pending.length) return { published: [], declined: [] };
    const now = new Date();
    const parsedRunId = input.runId ? runEntityId.parse(input.runId) : null;
    const unrelatedItems = pending.filter(
      (item) => item.classification === "unrelated",
    );
    const promotedItems = pending.filter(
      (item) => item.classification !== "unrelated",
    );
    const prepared = promotedItems.map((item) => {
      const emailId = parseEntityId("email", crypto.randomUUID());
      const obsPayload = {
        emailId,
        runId: parsedRunId,
        checksum: item.checksum,
        classification: item.classification,
        stage: item.stage,
        reason: item.reason,
        classificationVersion: item.classificationVersion,
        model: null,
        promptVersion: null,
        operation: null,
        conflict: null,
        provenance: item.provenance,
      };
      const observationId = crypto.randomUUID();
      return { item, emailId, observationId, obsPayload };
    });
    if (prepared.length) {
      await insertManyWithShortcode(
        tx,
        "email",
        prepared.map(({ item, emailId }) => ({
          id: emailId,
          ledgerPartyId: partyId,
          provider: "gmail" as const,
          mailboxId: input.mailboxId,
          messageId: item.messageId,
          checksum: item.checksum,
          sender: item.sender,
          subject: item.subject,
          receivedAt: item.receivedAt,
          threadId: item.threadId,
          historyId: item.historyId,
          labelIds: [...item.labelIds],
          executionPolicy: input.executionPolicy,
          searchOrigin: "discovery" as const,
          classification: item.classification,
          classificationStage: item.stage,
          classificationReason: item.reason,
          classificationVersion: item.classificationVersion,
          status: "pending" as const,
        })),
      );
      await tx
        .insert(emailClassificationObservation)
        .values(
          prepared.map(({ item, observationId, obsPayload }) => ({
            ...obsPayload,
            id: observationId,
            publication: item.publication,
            application: "applied" as const,
            createdAt: now,
          })),
        )
        .onConflictDoNothing();
      if (requester?.purpose === "mail_discovery") {
        const insertedRows = await tx
          .select({
            id: emailTable.id,
            shortcode: emailTable.shortcode,
            checksum: emailTable.checksum,
            status: emailTable.status,
            ledgerPartyId: emailTable.ledgerPartyId,
            mailboxId: emailTable.mailboxId,
          })
          .from(emailTable)
          .where(
            inArray(
              emailTable.id,
              prepared.map(({ emailId }) => emailId),
            ),
          );
        const byId = new Map(insertedRows.map((row) => [row.id, row]));
        await recordDiscoveryEmailReceiptsBatch(
          txDb,
          requester,
          input.mailboxId,
          prepared.flatMap(({ emailId, observationId, item }) => {
            const emailRow = byId.get(emailId);
            return emailRow
              ? [
                  {
                    email: emailRow,
                    observation: {
                      id: observationId,
                      classification: item.classification,
                      stage: item.stage,
                    },
                  },
                ]
              : [];
          }),
        );
      }
    }
    // Record canonical mailbox identity for every discovered message in this
    // batch: unrelated messages remain compact identity-only rows (emailId NULL,
    // no Email/Entity/QualitySnapshot bloat) while preserving discoveryRunId
    // membership, and uncertain/related messages link atomically to their Email.
    await recordMailboxMessagesBatch(tx, [
      ...unrelatedItems.map((item) => ({
        ledgerPartyId: input.ledgerPartyId,
        mailboxId: input.mailboxId,
        messageId: item.messageId,
        threadId: item.threadId,
        internalDate: item.receivedAt,
        senderAddress: item.sender,
        subject: item.subject,
        classification: item.classification,
        classificationVersion: item.classificationVersion,
        checksum: item.checksum,
        emailId: null,
        discoveryRunId: parsedRunId,
      })),
      ...prepared.map(({ item, emailId }) => ({
        ledgerPartyId: input.ledgerPartyId,
        mailboxId: input.mailboxId,
        messageId: item.messageId,
        threadId: item.threadId,
        internalDate: item.receivedAt,
        senderAddress: item.sender,
        subject: item.subject,
        classification: item.classification,
        classificationVersion: item.classificationVersion,
        checksum: item.checksum,
        emailId,
        discoveryRunId: parsedRunId,
      })),
    ]);
    await recordChange(tx, { kind: "source", categories: ["email"] });
    return {
      published: pending.map((item) => ({
        messageId: item.messageId,
        classification: item.classification,
      })),
      declined: [],
    };
  });
}
