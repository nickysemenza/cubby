import { AsyncLocalStorage } from "node:async_hooks";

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
import type { Outcome } from "~/server/kernel/api";
import { HouseholdWriteBusyError } from "~/server/kernel/gate";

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
};

/**
 * The Gmail publication running in this async context: its transaction and
 * the Emails whose state reconcile it has deferred.
 */
const publications = new AsyncLocalStorage<{
  tx: DrizzleTransaction;
  emails: Set<string>;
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

/**
 * Inside a Gmail publication, an Email state write leaves its emailState
 * scopes dirty instead of reconciling them. The publication reconciles them
 * before the next step that reads derived Email columns or writes an
 * emailState input ({@link reconcileDeferredEmailState}), and after its last
 * write, still under the gate. Every such step therefore sees what a
 * reconcile after each write showed it; only reconciles no step reads are
 * merged. Returns false outside a publication: the writer reconciles itself.
 */
export function deferEmailStateReconcile(
  db: Database,
  emailIds: readonly string[],
): boolean {
  if (!gmailPublicationTransaction(db)) return false;
  const emails = publications.getStore()!.emails;
  for (const id of emailIds) emails.add(id);
  return true;
}

/**
 * Reconcile the Emails whose state reconcile this publication deferred.
 * Inside a publication, every read of derived Email columns (classification,
 * resolution, relationship facts, a prediction snapshot or a write's after
 * image) and every write of an emailState input calls this first. Gated
 * writers joined through {@link joinGmailPublication} do so on joining.
 */
export async function reconcileDeferredEmailState(db: Database) {
  if (!gmailPublicationTransaction(db)) return;
  await reconcileEmailState(db, publications.getStore()!.emails);
}

async function reconcileEmailState(db: Database, emails: Set<string>) {
  if (!emails.size) return;
  const keys = [...emails];
  emails.clear();
  assertPublicationEmailStateProjected(
    await (
      await import("~/server/kernel/api")
    ).reconcileNow(
      db,
      keys.map((key) => ({ kind: "emailState", key })),
    ),
  );
}

/**
 * A publication decides only from Email rows its reconcile projected. A scope
 * another claimant holds comes back waiting without gaps, and a failed
 * reconcile leaves the stored derived columns stale; either fails the whole
 * publication for retry while the scope stays dirty.
 */
export function assertPublicationEmailStateProjected(
  outcomes: readonly Outcome[],
) {
  const failed = outcomes.find((outcome) => outcome.status === "failed");
  if (failed)
    throw failed.cause instanceof Error
      ? failed.cause
      : new Error(
          `Email state reconcile failed for ${failed.scope.key}: ${failed.error ?? "unknown error"}`,
        );
  if (
    outcomes.some(
      (outcome) =>
        outcome.status === "conflict" ||
        (outcome.status === "waiting" && !outcome.gaps.length),
    )
  )
    throw new HouseholdWriteBusyError();
}

/**
 * Run a gated writer's `work` joined to its enclosing Gmail publication, or
 * in its own `open` boundary elsewhere. A joined writer first reconciles the
 * publication's deferred Email state; `deferred: true` is only for a writer
 * that neither reads derived Email columns nor needs earlier writes
 * reconciled before its own.
 */
export async function joinGmailPublication<T>(
  db: Database,
  work: (tx: DrizzleTransaction) => Promise<T>,
  open: (
    db: Database,
    work: (tx: DrizzleTransaction) => Promise<T>,
  ) => Promise<T>,
  options: { deferred?: true } = {},
): Promise<T> {
  const tx = gmailPublicationTransaction(db);
  if (!tx) return open(db, work);
  if (!options.deferred) await reconcileDeferredEmailState(db);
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
          .select()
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
    const emails = new Set<string>();
    const result = await publications.run({ tx, emails }, () =>
      publish(txDb, current ?? null, {
        scope,
        recordObservation: (recorded) => {
          observation = recorded;
          observationId = recorded?.id ?? null;
        },
      }),
    );
    // Receipts below read the reconciled classification.
    await reconcileEmailState(txDb, emails);
    if (input.recordHandlingReceipt !== false)
      await (
        await import("~/server/domains/email/repo/discovery-email-audit")
      ).recordDiscoveryEmailReceipt(txDb, {
        ...input,
        observationId,
        outcome: input.removed ? "removed" : undefined,
        run: requester,
        observation,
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
