import type { ActorContext } from "@cubby/schemas/context";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { runPurpose } from "@cubby/schemas/purchase-import";
import {
  mailResearchRunInput,
  runTargetOutcomeReceipt,
} from "@cubby/schemas/run-fields";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { countLabel } from "@cubby/shared/pluralize";
import { and, eq, isNull, not, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  withTransaction,
  databaseForTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerParty, run as runTable, runOperation } from "~/server/db/schema";
import { emitEmailRunAssignment } from "~/server/domains/purchase-import/repo/mail-run-kernel";
import {
  readMailRunSources,
  readMailSourceTransfers,
  releaseRetryableMailRunWaits,
  releaseUnsettledMailRunSources,
  researchingMailSource,
} from "~/server/domains/purchase-import/repo/mail-run-membership";
import {
  importReviewGap as runFinding,
  importReviewHistory,
} from "~/server/domains/run/repo/import-review-read";
import { presentedReviewStatus } from "~/server/domains/run/repo/import-review-read";
import { readMailRunOutcomeCounts } from "~/server/domains/run/repo/run-target";
import { recordChange } from "~/server/generic/changes/repo/change";
import { enterHouseholdGate, changed } from "~/server/kernel/api";

/** Admitted Email outcomes a settled Mail import accepts as final. */
const SETTLED_MAIL_STATUSES = new Set(["completed", "excluded", "unsettled"]);

/**
 * The outcome this Run recorded for each unresolved Email at its current
 * checksum, by Email id: the gap category the Work queue routes by.
 */
async function unresolvedMailOutcomes(
  tx: DrizzleTransaction,
  runId: RunId,
  emails: readonly { id: string; checksum: string }[],
) {
  const outcomes = new Set<string>();
  if (!emails.length) return outcomes;
  const rows = await tx
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runEntityId.parse(runId)),
        eq(runOperation.kind, "target_outcome"),
        eq(runOperation.state, "completed"),
      ),
    )
    .orderBy(runOperation.completedAt);
  const checksums = new Map(emails.map((email) => [email.id, email.checksum]));
  for (const row of rows) {
    const parsed = runTargetOutcomeReceipt
      .extend({ mailOutcome: z.object({ judgment: mailImportOutcome }) })
      .safeParse(row.result);
    if (
      parsed.success &&
      parsed.data.mailOutcome.judgment.kind === "unresolved" &&
      checksums.get(parsed.data.target.entityId) ===
        parsed.data.target.targetFingerprint
    )
      outcomes.add(parsed.data.target.entityId);
  }
  return outcomes;
}

/**
 * Whether a Mail import's admitted Emails are settled: null while one is
 * unowned, changed or still unsettled without a final status; otherwise the
 * unsettled Emails with no recorded outcome, the Run's open findings and the
 * recorded gap outcomes.
 */
export async function readMailRunSettlement(
  tx: DrizzleTransaction,
  runId: RunId,
) {
  const sources = await readMailRunSources(tx, runId);
  const transferred = await readMailSourceTransfers(tx, runId);
  // Only an immutable, checksum-matched transfer receipt may remove a
  // source from a live Run's settlement responsibility.
  const remaining = sources.filter(
    (source) =>
      source.owned ||
      transferred.get(source.orderMailId)?.checksum !== source.checksum,
  );
  if (
    !sources.length ||
    remaining.some(
      (source) =>
        !source.owned ||
        !source.unchanged ||
        !SETTLED_MAIL_STATUSES.has(source.email.status),
    )
  )
    return null;
  const outcomes = await unresolvedMailOutcomes(
    tx,
    runId,
    remaining
      .filter((source) => source.email.status === "unsettled")
      .map(({ email }) => email),
  );
  const unresolved = remaining
    .filter(
      (source) =>
        source.email.status === "unsettled" && !outcomes.has(source.email.id),
    )
    .map(({ email }) => email);
  const findings = await tx
    .select({
      id: runFinding.id,
      kind: runFinding.kind,
      summary: runFinding.summary,
    })
    .from(runFinding)
    .where(
      and(
        eq(runFinding.runId, runId),
        eq(presentedReviewStatus(runFinding), "open"),
        not(
          and(
            eq(runFinding.entityKind, "run"),
            eq(runFinding.entityId, runId),
            eq(runFinding.kind, "unresolved_targets"),
          )!,
        ),
      ),
    );
  return { unresolved, findings };
}

/** Fence an undispatched generation before it can start a coordinator for an empty roster. */
export async function finishEmptyMailRun(
  db: Database,
  runId: RunId,
  eventId: string,
) {
  const peek = await readMailRunSources(repositoryQueries(db), runId, true);
  if (peek.some(researchingMailSource)) return;
  await withTransaction(db, async (tx) => {
    const database = databaseForTransaction(tx);
    await enterHouseholdGate(database);
    const [locked] = await tx
      .select({ party: runTable.ledgerPartyId, input: runTable.input })
      .from(runTable)
      .where(
        and(
          eq(runTable.id, runId),
          eq(runTable.purpose, "mail_import"),
          eq(runTable.dispatchEventId, eventId),
          eq(runTable.status, "running"),
          isNull(runTable.coordinatorStartedAt),
          notDeleted(runTable),
        ),
      )
      .for("no key update");
    const frozen = mailResearchRunInput.safeParse(locked?.input);
    if (!locked || !frozen.success) return;
    const sources = await readMailRunSources(tx, runId, true);
    if (sources.some(researchingMailSource)) return;
    const settlement =
      sources.length === frozen.data.sources.length
        ? await readMailRunSettlement(tx, runId)
        : null;
    if (
      settlement &&
      !settlement.unresolved.length &&
      !settlement.findings.length
    ) {
      await completeSettledMailRun(tx, runId);
      return;
    }
    const now = new Date();
    const summary = settlement?.unresolved.length
      ? unresolvedTargetsSummary(settlement.unresolved, settlement.findings)
      : "No admitted Email can be claimed. Review the retained roster and its outcomes.";
    await tx
      .update(runTable)
      .set({
        status: "needs_review",
        dispatchError: summary,
        endedAt: now,
        updatedAt: now,
        auditedAt: now,
      })
      .where(eq(runTable.id, runId));
    await emitEmailRunAssignment(
      tx,
      (await releaseUnsettledMailRunSources(tx, runId)).map(({ id }) => id),
    );
    await changed(database, {
      table: runTable,
      entity: "run",
      ids: [runId],
      columns: ["status", "endedAt", "updatedAt"],
    });
    await recordChange(tx, { kind: "source", categories: ["run", "email"] });
  });
}

/** A stopped Run keeps the end time of its stop; a running one ends now. */
export async function completeSettledMailRun(
  tx: DrizzleTransaction,
  runId: RunId,
) {
  const now = new Date();
  const [current] = await tx
    .select({
      ordersSeen: runTable.ordersSeen,
      imported: runTable.imported,
      updated: runTable.updated,
      skipped: runTable.skipped,
    })
    .from(runTable)
    .where(eq(runTable.id, runId));
  const outcomeCounts = (await readMailRunOutcomeCounts(tx, [runId])).get(
    runId,
  );
  const outcomeImported = outcomeCounts?.imported ?? 0;
  const outcomeUpdated = outcomeCounts?.linked ?? 0;
  const outcomeSkipped =
    (outcomeCounts?.unrelated ?? 0) +
    (outcomeCounts?.waiting ?? 0) +
    (outcomeCounts?.needsResearch ?? 0) +
    (outcomeCounts?.needsMember ?? 0);
  const outcomeTotal = outcomeImported + outcomeUpdated + outcomeSkipped;
  const sources = outcomeTotal === 0 ? await readMailRunSources(tx, runId) : [];
  const fallbackImported = sources.filter(
    (source) => source.email.status === "completed",
  ).length;
  const fallbackSkipped = sources.filter(
    (source) =>
      source.email.status === "excluded" || source.email.status === "unsettled",
  ).length;
  const imported = Math.max(
    current?.imported ?? 0,
    outcomeTotal > 0 ? outcomeImported : fallbackImported,
  );
  const updated = Math.max(current?.updated ?? 0, outcomeUpdated);
  const skipped = Math.max(
    current?.skipped ?? 0,
    outcomeTotal > 0 ? outcomeSkipped : fallbackSkipped,
  );
  const ordersSeen = Math.max(
    current?.ordersSeen ?? 0,
    outcomeTotal,
    sources.length,
    imported + updated + skipped,
  );
  await tx
    .update(runTable)
    .set({
      status: "completed",
      auditedAt: now,
      endedAt: sql`coalesce(${runTable.endedAt}, ${now.toISOString()}::timestamp)`,
      ordersSeen,
      imported,
      updated,
      skipped,
      updatedAt: now,
    })
    .where(eq(runTable.id, runId));
  await changed(databaseForTransaction(tx), {
    table: runTable,
    entity: "run",
    ids: [runId],
    columns: [
      "status",
      "endedAt",
      "ordersSeen",
      "imported",
      "updated",
      "skipped",
      "updatedAt",
    ],
  });
  await emitEmailRunAssignment(
    tx,
    (await releaseRetryableMailRunWaits(tx, runId)).map(({ id }) => id),
  );
  await recordChange(tx, { kind: "source", categories: ["email", "run"] });
}

/** The review summary a Mail import publishes for its unresolved Emails and open findings. */
export function unresolvedTargetsSummary(
  emails: readonly {
    id: string;
    shortcode: string;
    subject: string | null;
    messageId: string;
  }[],
  findings: readonly { id: string; kind: string; summary: string }[] = [],
) {
  const summary = [
    findings.length
      ? `${countLabel(findings.length, "open finding")}: ${findings.map((finding) => `${finding.id} (${finding.kind}): ${finding.summary}`).join("; ")}`
      : null,
    emails.length
      ? `${countLabel(emails.length, "admitted Email")} unresolved; settle each with purchase_import.mail_resolve. ${emails.map((email) => `${email.shortcode} (${email.subject ?? email.messageId}): no reason recorded`).join("; ")}`
      : null,
  ]
    .filter(Boolean)
    .join(" ");
  return summary.length > 1_000 ? `${summary.slice(0, 999)}…` : summary;
}

/** A checksum-matched target outcome or transfer settles that Email's work on this Run. */
export async function settleMailRunInReview(
  tx: DrizzleTransaction,
  runId: RunId,
) {
  const [row] = await tx
    .select({
      purpose: runTable.purpose,
      status: runTable.status,
    })
    .from(runTable)
    .where(eq(runTable.id, runId));
  if (
    row?.purpose !== runPurpose.enum.mail_import ||
    row.status !== "needs_review"
  )
    return;
  const settlement = await readMailRunSettlement(tx, runId);
  if (!settlement) return;
  if (settlement.unresolved.length || settlement.findings.length) return;
  await completeSettledMailRun(tx, runId);
}

/**
 * A Mail import stopped for review only over findings completes once the
 * member resolves the last one and every admitted Email still has a final
 * status or a recorded outcome; otherwise it stays in review.
 */
export async function settleReviewedMailRun(
  db: Database,
  findingId: string,
  actorUserId: ActorContext["userId"],
) {
  await withTransaction(db, async (tx) => {
    // The gate before the Run row lock; completing the Run dirties it.
    await enterHouseholdGate(databaseForTransaction(tx));
    const [row] = await tx
      .select({ id: runTable.id })
      .from(importReviewHistory)
      .innerJoin(runTable, eq(runTable.id, importReviewHistory.runId))
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, importReviewHistory.ledgerPartyId),
          eq(ledgerParty.userId, actorUserId),
          notDeleted(ledgerParty),
        ),
      )
      .where(
        and(
          eq(importReviewHistory.id, findingId),
          eq(runTable.purpose, runPurpose.enum.mail_import),
          eq(runTable.status, "needs_review"),
        ),
      )
      .for("no key update", { of: runTable });
    if (!row) return;
    await settleMailRunInReview(tx, row.id);
  });
}
