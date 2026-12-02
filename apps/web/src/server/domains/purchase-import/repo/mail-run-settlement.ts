import type { ActorContext } from "@cubby/schemas/context";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { runPurpose } from "@cubby/schemas/purchase-import";
import {
  mailResearchRunInput,
  runTargetOutcomeReceipt,
} from "@cubby/schemas/run-fields";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { countLabel } from "@cubby/shared/pluralize";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  withTransaction,
  databaseForTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  run as runTable,
  runFinding,
  runOperation,
} from "~/server/db/schema";
import { emitEmailRunAssignment } from "~/server/domains/purchase-import/repo/mail-run-kernel";
import {
  readMailRunSources,
  readMailSourceTransfers,
  releaseRetryableMailRunWaits,
  releaseUnsettledMailRunSources,
  researchingMailSource,
} from "~/server/domains/purchase-import/repo/mail-run-membership";
import {
  publishRunFinding,
  runFindingColumns,
  updateRunFinding,
} from "~/server/domains/run/repo/run-finding";
import { recordChange } from "~/server/generic/changes/repo/change";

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
      id: runFindingColumns.id,
      kind: runFindingColumns.kind,
      summary: runFindingColumns.summary,
    })
    .from(runFinding)
    .where(
      and(eq(runFinding.runId, runId), eq(runFindingColumns.status, "open")),
    );
  return { unresolved, findings };
}

/** Fence an undispatched generation before it can start a coordinator for an empty roster. */
export async function finishEmptyMailRun(
  db: Database,
  runId: RunId,
  eventId: string,
) {
  const { repositoryQueries } =
    await import("~/server/db/repository-access.boundary");
  const peek = await readMailRunSources(repositoryQueries(db), runId, true);
  if (peek.some(researchingMailSource)) return;
  const { enterHouseholdGate, emitWrites } =
    await import("~/server/kernel/api");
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
    const { loadPurchaseAuditBatch } =
      await import("~/server/domains/purchase-import/repo/audit-batch");
    if ((await loadPurchaseAuditBatch(database, runId)).length) return;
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
    await tx
      .update(runTable)
      .set({
        status: "needs_review",
        endedAt: now,
        updatedAt: now,
        auditedAt: now,
      })
      .where(eq(runTable.id, runId));
    await emitEmailRunAssignment(
      tx,
      (await releaseUnsettledMailRunSources(tx, runId)).map(({ id }) => id),
    );
    await emitWrites(database, {
      table: runTable,
      entity: "run",
      ids: [runId],
      columns: ["status", "endedAt", "updatedAt"],
    });
    const summary = settlement?.unresolved.length
      ? unresolvedTargetsSummary(settlement.unresolved, settlement.findings)
      : "No admitted Email can be claimed. Review the retained roster and its outcomes.";
    if (locked.party && (!settlement || settlement.unresolved.length))
      await publishRunFinding(tx, {
        runId,
        ledgerPartyId: locked.party,
        entityKind: "run",
        entityId: runId,
        kind: "unresolved_targets",
        summary,
        proposedFix: null,
        evidenceFingerprint: await sha256Hex(`unresolved_targets:${summary}`),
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
  await tx
    .update(runTable)
    .set({
      status: "completed",
      auditedAt: now,
      endedAt: sql`coalesce(${runTable.endedAt}, ${now.toISOString()}::timestamp)`,
      updatedAt: now,
    })
    .where(eq(runTable.id, runId));
  await (
    await import("~/server/kernel/api")
  ).emitWrites(databaseForTransaction(tx), {
    table: runTable,
    entity: "run",
    ids: [runId],
    columns: ["status", "endedAt", "updatedAt"],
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

/**
 * The review summaries `stopRunForReview` derives from a Run's own unresolved
 * targets, recognised by their published shape and never by their prose. One
 * a member already answered is theirs to close.
 */
async function derivedReviewSummaries(tx: DrizzleTransaction, runId: RunId) {
  const open = await tx
    .select({
      id: runFinding.id,
      entityKind: runFinding.entityKind,
      entityId: runFinding.entityId,
      kind: runFinding.kind,
      summary: runFinding.summary,
      proposedFix: runFinding.proposedFix,
      evidenceFingerprint: runFinding.evidenceFingerprint,
      memberResolved: sql<boolean>`EXISTS (SELECT 1 FROM jsonb_array_elements(${runFinding.resolutions}) resolved WHERE resolved->>'authority' = ${"member"})`,
    })
    .from(runFinding)
    .where(
      and(eq(runFinding.runId, runId), eq(runFindingColumns.status, "open")),
    );
  const derived: { id: string; summary: string }[] = [];
  for (const finding of open)
    if (
      finding.entityKind === "run" &&
      finding.entityId === runId &&
      finding.kind === "unresolved_targets" &&
      finding.proposedFix === null &&
      !finding.memberResolved &&
      finding.evidenceFingerprint ===
        (await sha256Hex(`${finding.kind}:${finding.summary}`))
    )
      derived.push({ id: finding.id, summary: finding.summary });
  return derived;
}

/**
 * Bring a Mail import in review up to date with what it still answers for,
 * after a source transfer or a finding's resolution. Its derived summary is
 * recomputed from the remaining unresolved Emails (none once they settled or
 * moved), while every other open finding stays open on its own. With neither
 * left and every remaining Email final or with a recorded outcome, the Run
 * completes. The caller holds the household write gate and the Run's row lock.
 */
export async function settleMailRunInReview(
  tx: DrizzleTransaction,
  runId: RunId,
) {
  const [row] = await tx
    .select({
      purpose: runTable.purpose,
      status: runTable.status,
      ledgerPartyId: runTable.ledgerPartyId,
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
  const derived = await derivedReviewSummaries(tx, runId);
  const genuine = settlement.findings.filter(
    (finding) => !derived.some((summary) => summary.id === finding.id),
  );
  const summary = settlement.unresolved.length
    ? unresolvedTargetsSummary(settlement.unresolved)
    : null;
  for (const stale of derived.filter((item) => item.summary !== summary))
    await updateRunFinding(tx, stale.id, { status: "superseded" });
  if (
    summary &&
    row.ledgerPartyId &&
    !derived.some((item) => item.summary === summary)
  )
    await publishRunFinding(tx, {
      runId,
      ledgerPartyId: row.ledgerPartyId,
      entityKind: "run",
      entityId: runId,
      kind: "unresolved_targets",
      summary,
      proposedFix: null,
      evidenceFingerprint: await sha256Hex(`unresolved_targets:${summary}`),
    });
  if (summary || genuine.length) return;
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
    await (
      await import("~/server/kernel/api")
    ).enterHouseholdGate(databaseForTransaction(tx));
    const [row] = await tx
      .select({ id: runTable.id })
      .from(runFinding)
      .innerJoin(runTable, eq(runTable.id, runFinding.runId))
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, runFinding.ledgerPartyId),
          eq(ledgerParty.userId, actorUserId),
          notDeleted(ledgerParty),
        ),
      )
      .where(
        and(
          eq(runFinding.id, findingId),
          eq(runTable.purpose, runPurpose.enum.mail_import),
          eq(runTable.status, "needs_review"),
        ),
      )
      .for("no key update", { of: runTable });
    if (!row) return;
    await settleMailRunInReview(tx, row.id);
  });
}
