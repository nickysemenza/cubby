import { AsyncLocalStorage } from "node:async_hooks";

import type { AiProvenance } from "@cubby/schemas/ai-evaluation";
import type { EmailExecutionPolicy } from "@cubby/schemas/email-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  runEntityId,
} from "@cubby/schemas/identifiers";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  boundTransaction,
  databaseForTransaction,
  getDb,
  parentTransactionDatabase,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email as emailTable,
  emailClassificationObservation,
  ledgerParty,
  run,
} from "~/server/db/schema";
import { readRetainedMailIdentity } from "~/server/domains/mail/repo/retained-mail";
import {
  assertEmailEvidenceScope,
  withEmailEvidenceWrite,
  type EmailEvidenceWriteScope,
} from "~/server/domains/purchase-import/repo/email-evidence-write-scope";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/server/domains/purchase-import/repo/mail-source-identity";
import { append } from "~/server/kernel/api";
import { evidenceRow, recordIdentity } from "~/server/kernel/declare";

/** Refresh does not transfer, repair or readmit an assigned import source. */
async function classificationRefreshDisposition(
  db: Database,
  email: typeof emailTable.$inferSelect,
) {
  if (!email.runId) return "refresh";
  const [owner] = await getDb(db)
    .select({
      purpose: run.purpose,
      ledgerPartyId: run.ledgerPartyId,
      input: run.input,
    })
    .from(run)
    .where(eq(run.id, email.runId))
    .limit(1);
  if (owner?.purpose === "mail_discovery") return "refresh";
  if (
    owner?.purpose !== "mail_import" ||
    owner.ledgerPartyId !== email.ledgerPartyId
  )
    return "historical";
  const frozen = mailResearchRunInput.safeParse(owner.input);
  if (!frozen.success || !email.orderMailId) return "historical";
  const source = frozen.data.sources.find(
    (candidate) =>
      candidate.orderMailId === email.orderMailId &&
      candidate.checksum === email.checksum,
  );
  if (!source) return "historical";
  const [original] = await readRetainedMailIdentity(db, {
    ledgerPartyIds: [email.ledgerPartyId],
    mailboxId: email.mailboxId,
    messageId: email.messageId,
    orderMailIds: [source.orderMailId],
  });
  return original?.rawChecksum === source.checksum ? "frozen" : "historical";
}

export async function deferClassificationRefresh(
  db: Database,
  policy: EmailExecutionPolicy,
  email: typeof emailTable.$inferSelect | null,
) {
  if (policy !== "classification_only" || !email?.runId) return false;
  return (await classificationRefreshDisposition(db, email)) !== "refresh";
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

/**
 * The Gmail publication running in this async context: its transaction.
 * Email state writes inside a publication leave `emailState` dirty in
 * `ScopeDirty` so the kernel runner reconciles them asynchronously in batches
 * of 32 instead of running synchronous per-message reconciles under any gate.
 */
const publications = new AsyncLocalStorage<{
  tx: DrizzleTransaction;
  lockedRunIds: ReadonlySet<string>;
}>();

/**
 * The transaction of the Gmail publication `db` runs inside, if any. A gated
 * writer nested in a publication joins it instead of opening a savepoint:
 * nothing in a publication catches a writer's error, so the whole publication
 * rolls back and a writer savepoint is never rolled back to alone.
 */
export function gmailPublicationTransaction(
  db: Database,
): DrizzleTransaction | undefined {
  const publication = publications.getStore()?.tx;
  const tx = boundTransaction(db);
  let candidate: Database | undefined = publication && tx ? db : undefined;
  while (candidate && boundTransaction(candidate) !== publication)
    candidate = parentTransactionDatabase(candidate);
  return candidate ? tx : undefined;
}

/** Whether `runId` was already locked and ownership-checked by the enclosing Gmail publication. */
export function isRunLockedInGmailPublication(
  db: Database,
  runId: string,
): boolean {
  if (!gmailPublicationTransaction(db)) return false;
  return (
    publications.getStore()?.lockedRunIds.has(runId.toLowerCase()) ?? false
  );
}

/**
 * Inside a Gmail publication, Email state writes leave `emailState` scopes
 * dirty for batched asynchronous reconciliation instead of reconciling inline.
 * Returns false outside a publication so direct member edits still reconcile.
 */
export function deferEmailStateReconcile(
  db: Database,
  _emailIds: readonly string[],
): boolean {
  return Boolean(gmailPublicationTransaction(db));
}

/**
 * Run a gated writer's `work` joined to its enclosing Gmail publication, or
 * in its own `open` boundary elsewhere.
 */
export async function joinGmailPublication<T>(
  db: Database,
  work: (tx: DrizzleTransaction) => Promise<T>,
  open: (
    db: Database,
    work: (tx: DrizzleTransaction) => Promise<T>,
  ) => Promise<T>,
): Promise<T> {
  const tx = gmailPublicationTransaction(db);
  if (!tx) return open(db, work);
  return work(tx);
}

const reclassificationPublicationSchema = z.object({
  kind: z.string(),
  reason: z.enum(["resolution_kept", "awaiting_acceptance"]).optional(),
});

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
    /** Refill the exact body behind the same retained pointer without republishing classification. */
    restoreOriginalChecksum?: string;
    removed?: boolean;
    /** Notified when locked publication declines because the Email changed, was removed, or is frozen. */
    onDecline?: (reason: "removed" | "frozen" | "changed") => void;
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
      ? await tx
          .select({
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
          })
          .from(run)
          .where(inArray(run.id, runIds))
          .orderBy(asc(run.id))
          .for("no key update")
      : [];
    // The lock returns canonical ids; the requester's may arrive in any case.
    const requesterId = input.runId?.toLowerCase();
    const requester = lockedRuns.find((row) => row.id === requesterId);
    if (input.runId)
      (
        await import("~/server/domains/run/repo/execution-context")
      ).assertExecutableRun(requester?.deletedAt ? undefined : requester);
    const decline = async (
      reason: "removed" | "frozen" | "changed",
      _current: typeof emailTable.$inferSelect | null,
    ) => {
      if (input.recordHandlingReceipt !== false)
        await (
          await import("~/server/domains/email/repo/discovery-email-audit")
        ).recordDiscoveryEmailReceipt(databaseForTransaction(tx), {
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
        await (
          await import("~/server/domains/purchase-import/repo/gmail/reclassification-receipt")
        ).saveReclassificationReceipt(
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
    if (!party) return decline("removed", null);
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
      .for("update")
      .limit(1);
    if (emailPublicationChanged(current ?? null, input.expected))
      return decline(current ? "changed" : "removed", current ?? null);
    const txDb = databaseForTransaction(tx);
    const restoresExactOriginal =
      !input.runId &&
      input.restoreOriginalChecksum !== undefined &&
      current?.checksum === input.restoreOriginalChecksum &&
      Boolean(current.orderMailId);
    if (input.restoreOriginalChecksum !== undefined && !restoresExactOriginal)
      return decline("changed", current ?? null);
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
      return decline("frozen", current ?? null);
    const lockedRunIds = new Set(
      lockedRuns
        .filter((row) => row.ledgerPartyId === partyId)
        .map((row) => row.id.toLowerCase()),
    );
    let publishedEmail: typeof emailTable.$inferSelect | null = current ?? null;
    const result = await publications.run({ tx, lockedRunIds }, () =>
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
      await (
        await import("~/server/domains/email/repo/discovery-email-audit")
      ).recordDiscoveryEmailReceipt(txDb, {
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
      const { reclassificationReceipt, saveReclassificationReceipt } =
        await import("~/server/domains/purchase-import/repo/gmail/reclassification-receipt");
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
    const requester = input.runId
      ? (
          await tx
            .select({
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
            })
            .from(run)
            .where(eq(run.id, runEntityId.parse(input.runId)))
            .for("no key update")
        )[0]
      : undefined;
    if (input.runId)
      (
        await import("~/server/domains/run/repo/execution-context")
      ).assertExecutableRun(requester?.deletedAt ? undefined : requester);
    if (!party)
      return {
        published: [],
        declined: input.items.map((item) => ({
          messageId: item.messageId,
          reason: "removed" as const,
        })),
      };
    const existing = new Set(
      (
        await tx
          .select({ messageId: emailTable.messageId })
          .from(emailTable)
          .where(
            and(
              eq(emailTable.ledgerPartyId, partyId),
              eq(emailTable.provider, "gmail"),
              eq(emailTable.mailboxId, input.mailboxId),
              inArray(
                emailTable.messageId,
                input.items.map((item) => item.messageId),
              ),
            ),
          )
          .for("update")
      ).map((row) => row.messageId),
    );
    const pending = input.items.filter((item) => !existing.has(item.messageId));
    if (!pending.length) return { published: [], declined: [] };
    const { emailEvidence } =
      await import("~/server/domains/purchase-import/repo/order-evidence");
    const { emailPredictionEvidence } =
      await import("~/server/domains/email/repo/email-state");
    const { supersedeLegacyEmails } = await import("./persistence");
    const { recordChange } =
      await import("~/server/generic/changes/repo/change");
    const now = new Date();
    const parsedRunId = input.runId ? runEntityId.parse(input.runId) : null;
    const prepared = pending.map((item) => {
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
      const observationId = recordIdentity(
        { kind: "emailState", key: emailId },
        "EmailClassificationObservation",
        JSON.stringify({
          previousId: null,
          ...obsPayload,
          publication: item.publication,
        }),
      );
      return { item, emailId, observationId, obsPayload };
    });
    await append(txDb, [
      ...prepared.map(({ item, emailId }) =>
        evidenceRow(emailEvidence, {
          id: emailId,
          ledgerPartyId: partyId,
          provider: "gmail",
          mailboxId: input.mailboxId,
          messageId: item.messageId,
          checksum: item.checksum,
          sender: item.sender,
          subject: item.subject,
          receivedAt: item.receivedAt,
          threadId: item.threadId,
          historyId: item.historyId,
          executionPolicy: input.executionPolicy,
          searchOrigin: "discovery",
          status: item.classification === "unrelated" ? "completed" : "pending",
        }),
      ),
      ...prepared.map(({ item, observationId, obsPayload }) =>
        evidenceRow(emailPredictionEvidence, {
          ...obsPayload,
          id: observationId,
          publication: item.publication,
          application: "applied",
          createdAt: now,
        }),
      ),
    ]);
    await supersedeLegacyEmails(tx, {
      ledgerPartyId: input.ledgerPartyId,
      mailboxId: input.mailboxId,
      messageIds: prepared.map(({ item }) => item.messageId),
    });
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
      await (
        await import("~/server/domains/email/repo/discovery-email-audit")
      ).recordDiscoveryEmailReceiptsBatch(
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
    await recordChange(tx, { kind: "source", categories: ["email"] });
    return {
      published: prepared.map(({ item }) => ({
        messageId: item.messageId,
        classification: item.classification,
      })),
      declined: [],
    };
  });
}
