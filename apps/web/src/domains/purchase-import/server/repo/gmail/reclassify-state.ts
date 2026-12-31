import type { ActorContext } from "@cubby/schemas/context";
import { mailReclassificationCheckpoint } from "@cubby/schemas/email-actions";
import type { RunId, UserId } from "@cubby/schemas/identifiers";
import {
  mailReclassifyRunInput,
  type MailReclassifyRunInput,
} from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { withEmailEvidenceWrite } from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import type { Database } from "~/server/db";
import { advisoryXactLocks } from "~/server/db/advisory-lock";
import {
  boundTransaction,
  getDb,
  isTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { email as emailTable, ledgerParty, run } from "~/server/db/schema";
import { launchWorkflowRun } from "~/server/workflows/runs/lifecycle";

import { readReclassificationReceiptByKey } from "./reclassification-receipt";

/** Member-owned Gmail Emails and the Runs that hold a member-requested rerun. */

export type OwnedEmail = typeof emailTable.$inferSelect;

export async function ownedEmailRows(
  db: Database,
  actor: ActorContext,
  filter:
    | { shortcodes: readonly string[] }
    | { mailboxId: string; messageId: string },
) {
  requireMemberControl(actor);
  return getDb(db)
    .select({ email: emailTable })
    .from(emailTable)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, emailTable.ledgerPartyId),
        eq(ledgerParty.userId, actor.userId),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        "shortcodes" in filter
          ? inArray(emailTable.shortcode, [...filter.shortcodes])
          : and(
              eq(emailTable.mailboxId, filter.mailboxId),
              eq(emailTable.messageId, filter.messageId),
            ),
        eq(emailTable.provider, "gmail"),
        notDeleted(emailTable),
      ),
    );
}

export async function ownedEmails(
  db: Database,
  codes: readonly string[],
  actor: ActorContext,
) {
  const rows = await ownedEmailRows(db, actor, { shortcodes: codes });
  const found = new Map(rows.map(({ email }) => [email.shortcode, email]));
  const missing = codes.filter((code) => !found.has(code));
  if (missing.length)
    throw new Error(
      `No live Gmail Email owned by this member: ${missing.join(", ")}`,
    );
  return codes.map((code) => found.get(code)!);
}

export async function finishReclassifyRun(
  db: Database,
  runId: RunId,
  notes: readonly string[],
  receiptFailure = false,
) {
  await withTransactionDatabase(db, async (tx) => {
    // A budget pause (`needs_review`) keeps its status and failure code.
    await getDb(tx)
      .update(run)
      .set({
        status: receiptFailure ? "failed" : "completed",
        endedAt: new Date(),
        notes: notes.length ? notes.join("\n").slice(0, 2_000) : null,
        updatedAt: new Date(),
      })
      .where(and(eq(run.id, runId), eq(run.status, "running")));
  });
}

/** A live batch may already have settled this particular Email. */
export async function hasLiveReclassificationTarget(
  db: Database,
  actorUserId: UserId,
  {
    id,
    ledgerPartyId,
    mailboxId,
    messageId,
    checksum,
  }: Pick<
    OwnedEmail,
    "id" | "ledgerPartyId" | "mailboxId" | "messageId" | "checksum"
  >,
) {
  if (!checksum) return false;
  const target = { emailId: id, checksum };
  const classifiers = await getDb(db)
    .select({ id: run.id, input: run.input, progress: run.progress })
    .from(run)
    .where(
      and(
        eq(run.actorUserId, actorUserId),
        eq(run.ledgerPartyId, ledgerPartyId),
        eq(run.purpose, "mail_reclassify"),
        inArray(run.status, ACTIVE_RUN_STATUSES),
        notDeleted(run),
        isNull(run.retiredAt),
        sql`${run.input}->>'mailboxId' = ${mailboxId}`,
        sql`${run.input}->'emails' @> ${JSON.stringify([target])}::jsonb`,
      ),
    );
  for (const classifier of classifiers) {
    const input = mailReclassifyRunInput.safeParse(classifier.input).data;
    if (input?.mode !== "relevance") continue;
    const progress = mailReclassificationCheckpoint.safeParse(
      classifier.progress,
    ).data;
    // Prepared Runs start at attempt zero. Launch stamps the first attempt.
    if (!progress?.attempt || progress.complete) continue;
    const remaining = input.emails.slice(progress.results.length);
    if (
      remaining.some(
        (item) =>
          item.emailId === id &&
          item.checksum === checksum &&
          (item.messageId === undefined || item.messageId === messageId),
      ) &&
      !(await readReclassificationReceiptByKey(db, classifier.id, id, checksum))
    )
      return true;
  }
  return false;
}

/**
 * One Run per mailbox holds the rerun's model usage and observations. It never
 * becomes the Email's processing Run, so later discovery refreshes are not
 * frozen by it.
 */
export async function startReclassifyRun(
  db: Database,
  actor: ActorContext,
  mode: MailReclassifyRunInput["mode"],
  emails: readonly (Pick<
    OwnedEmail,
    "id" | "ledgerPartyId" | "mailboxId" | "checksum" | "messageId"
  > & { answerOnly?: true })[],
  clientKey?: string,
  fallback?: true,
  retained?: true,
) {
  const [first] = emails;
  if (!first) throw new Error("Reclassify needs at least one Email.");
  const targetIds = [...new Set(emails.map((email) => email.id))].sort();
  const admitRun = async (txDb: Database) => {
    const tx = getDb(txDb);
    // Serialize reclassification admission against unrelated-Email compaction:
    // take email-reconcile locks and re-verify target Emails are still live
    // before inserting the Run with `input.emails` in the same transaction.
    await advisoryXactLocks(tx, "email-reconcile", targetIds);
    const liveTargets = await tx
      .select({ id: emailTable.id })
      .from(emailTable)
      .where(and(inArray(emailTable.id, targetIds), notDeleted(emailTable)))
      .orderBy(emailTable.id)
      .for("key share");
    if (liveTargets.length !== targetIds.length) {
      throw new Error(
        "One or more selected Emails were removed before reclassification started; refresh and retry.",
      );
    }
    const runId = await ensureRun(
      txDb,
      { ...actor, runId: null },
      {
        clientKey,
        purpose: mode === "relevance" ? "mail_reclassify" : "background",
        // Search and member reruns explicitly launch after preparation. Only
        // the retained daily roster relies on ensureRun for its initial wake.
        execution: retained === true,
        trigger: retained ? "scheduled" : "manual",
        status: "running",
        progress:
          mode === "relevance"
            ? {
                kind: "mail_reclassification",
                version: 1,
                complete: false,
                results: [],
                attempt: 0,
              }
            : undefined,
        input: mailReclassifyRunInput.parse({
          kind: "mail_reclassify",
          mode,
          fallback,
          retained,
          mailboxId: first.mailboxId,
          emails: emails.map((email) => ({
            emailId: email.id,
            checksum: email.checksum,
            ...((fallback || retained) && { messageId: email.messageId }),
            ...(email.answerOnly && { answerOnly: true }),
          })),
        }),
      },
    );
    const [created] = await tx
      .select({ ledgerPartyId: run.ledgerPartyId, shortcode: run.shortcode })
      .from(run)
      .where(eq(run.id, runId))
      .limit(1);
    return { runId, created };
  };

  const { runId, created } =
    boundTransaction(db) || isTransaction(db)
      ? await withTransactionDatabase(db, admitRun)
      : await withEmailEvidenceWrite(
          db,
          (txDb) => admitRun(txDb),
          retained ? "background" : "member",
        );

  if (created?.ledgerPartyId !== first.ledgerPartyId) {
    const message =
      "Reclassify Run owner differs from the Email owner; reclassify each member's Emails separately.";
    await finishReclassifyRun(db, runId, [message], true);
    throw new Error(message);
  }
  return { id: runId, shortcode: created.shortcode };
}

/** Acquire canonical `email-reconcile` advisory locks in global sorted order for a batch of Emails. */
export async function lockReclassifyTargetEmails(
  db: Database,
  targetIds: readonly string[],
) {
  const sorted = [...new Set(targetIds)].sort();
  if (!sorted.length) return;
  await advisoryXactLocks(getDb(db), "email-reconcile", sorted);
}

/** One prepared relevance rerun per mailbox batch, created together or not at all. */
export async function startPreparedReclassifyRuns(
  db: Database,
  actor: ActorContext,
  groups: readonly (readonly OwnedEmail[])[],
  fallback?: true,
) {
  const allTargetIds = groups.flatMap((group) =>
    group.map((email) => email.id),
  );
  const runBatch = async (txDb: Database) => {
    await lockReclassifyTargetEmails(txDb, allTargetIds);
    const runs = [];
    for (const group of groups) {
      const started = await startReclassifyRun(
        txDb,
        actor,
        "relevance",
        group,
        undefined,
        fallback,
      );
      runs.push(started);
    }
    return runs;
  };
  return boundTransaction(db) || isTransaction(db)
    ? withTransactionDatabase(db, runBatch)
    : withEmailEvidenceWrite(db, (txDb) => runBatch(txDb), "member");
}

/** Acquisition and durable classifier intent commit together; search never judges relevance. */
export async function queueSearchClassification(
  db: Database,
  actor: ActorContext,
  email: OwnedEmail,
) {
  const started = await startReclassifyRun(
    db,
    actor,
    "relevance",
    [email],
    `mail-search-classification:${email.id}:${email.checksum}`,
  );
  // Funding/auth waits can outlive the retired seven-day caller-judged search cache.
  await getDb(db)
    .update(emailTable)
    .set({ searchExpiresAt: null })
    .where(eq(emailTable.id, email.id));
  await launchWorkflowRun(db, {
    runId: started.id,
    purpose: "mail_reclassify",
    automatic: true,
  });
  return started;
}
