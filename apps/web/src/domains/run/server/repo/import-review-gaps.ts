import {
  runEntityId,
  type LedgerPartyId,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  runFindingEntity,
  storedImportFix,
} from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import type { RunDetail } from "~/domains/run/run.contract";
import {
  importReviewColumns,
  importReviewHistory,
} from "~/domains/run/server/repo/import-review-read";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { entityIdentity, sourceOrderObservation } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { recordChange } from "~/server/generic/changes/repo/change";

/**
 * An open import review is its slot's `pending` importReview `Decision`
 * (ADR 0036): a resolution appends the member's or Cubby's answer, and a
 * machine closure removes the pending row.
 */
const prefix = "work:import-review:";
const field = "importReview";
const PENDING = "pending";
const scopeKey = (id: string) => prefix + id;

const review = z.object({
  runId: z.string().nullable(),
  ledgerPartyId: z.uuid(),
  entityKind: z.string(),
  entityId: z.uuid(),
  kind: z.string(),
  evidenceFingerprint: z.string(),
  proposedFix: z.json().nullable(),
  probability: z.number().nullable(),
  expiresAt: z.string().nullable(),
});
type ReviewGap = {
  /** The review's summary as Work shows it. */
  input: string;
  since: string;
  until: string | null;
  review: z.output<typeof review>;
};

const pendingValue = z.object({
  review,
  summary: z.string(),
  createdAt: z.string(),
  until: z.string().nullable().optional(),
});

/** Findings are shared by every Run purpose, independently of import detail. */
export async function loadRunReportedWork(
  db: Database,
  runId: RunId,
): Promise<RunDetail["reportedWork"]> {
  const findings = await getDb(db)
    .select({
      id: importReviewColumns.id,
      kind: importReviewColumns.kind,
      summary: importReviewColumns.summary,
      entityKind: importReviewColumns.entityKind,
      shortcode: entityIdentity.shortcode,
      status: importReviewColumns.status,
      proposedFix: importReviewColumns.proposedFix,
      autoApplied: importReviewColumns.autoApplied,
      probability: importReviewColumns.probability,
      createdAt: importReviewColumns.createdAt,
      expiresAt: importReviewColumns.expiresAt,
    })
    .from(importReviewHistory)
    .leftJoin(
      entityIdentity,
      and(
        eq(entityIdentity.id, importReviewHistory.entityId),
        eq(entityIdentity.kind, importReviewHistory.entityKind),
      ),
    )
    .where(
      and(
        eq(importReviewHistory.runId, runId),
        ne(importReviewHistory.kind, "product_unresolved"),
      ),
    )
    .orderBy(asc(importReviewHistory.createdAt), asc(importReviewHistory.id));
  const iso = (value: Date) =>
    (value instanceof Date
      ? value
      : new Date(String(value).replace(" ", "T") + "Z")
    ).toISOString();
  return findings.map(({ entityKind, shortcode, ...observation }) => {
    const target = runFindingEntity.safeParse(entityKind);
    return {
      ...observation,
      target:
        shortcode && target.success
          ? { entity: target.data, id: shortcode }
          : null,
      proposedFix:
        storedImportFix.safeParse(observation.proposedFix).data ?? null,
      createdAt: iso(observation.createdAt),
      expiresAt: observation.expiresAt && iso(observation.expiresAt),
    };
  });
}

/** Tell Work, and the Email whose order the review holds: its outcome depends
 * on whether the review is open. */
async function notify(
  tx: Database | DrizzleTransaction,
  entity: string,
  ...fixes: unknown[]
) {
  await recordChange(tx, {
    kind: "projection",
    categories: ["ai", "problems", entity],
  });
  const ids = fixes.flatMap(
    (fix) => reviewedSource.safeParse(fix).data?.observationId ?? [],
  );
  if (!ids.length) return;
  const db = "select" in tx ? databaseForTransaction(tx) : tx;
  const mails = await getDb(db)
    .selectDistinct({ id: sourceOrderObservation.emailId })
    .from(sourceOrderObservation)
    .where(inArray(sourceOrderObservation.id, ids));
  for (const { id } of mails) if (id) await reconcileEmail(db, id);
}

const reviewedSource = z.object({ observationId: z.uuid() });
const closedFix = z.object({ review: z.object({ proposedFix: z.unknown() }) });
const fixOf = (value: unknown) =>
  closedFix.safeParse(value).data?.review.proposedFix;

export function lockImportReview(tx: DrizzleTransaction, id: string) {
  return advisoryXactLock(tx, "import-review", id);
}

const pendingKey = (id: string) =>
  and(
    eq(decision.slot, scopeKey(id)),
    eq(decision.field, field),
    eq(decision.channel, "assignment"),
    sql`${decision.value}->>'status' = ${PENDING}`,
  );

async function readGap(
  tx: DrizzleTransaction,
  id: string,
): Promise<ReviewGap | null> {
  const [row] = await tx
    .select({ value: decision.value })
    .from(decision)
    .where(pendingKey(id))
    .orderBy(sql`${decision.at} DESC, ${decision.id} DESC`)
    .limit(1);
  const pending = pendingValue.safeParse(row?.value);
  if (!pending.success) return null;
  return {
    input: pending.data.summary,
    since: pending.data.createdAt,
    until: pending.data.until ?? pending.data.review.expiresAt,
    review: pending.data.review,
  };
}

/** Store the open review's current shape on its pending row. */
async function writeGap(tx: DrizzleTransaction, id: string, gap: ReviewGap) {
  await tx
    .update(decision)
    .set({
      value: {
        review: gap.review,
        summary: gap.input,
        createdAt: gap.since,
        until: gap.until,
        status: PENDING,
      },
    })
    .where(pendingKey(id));
}

export type ImportReviewInput = Omit<
  z.input<typeof review>,
  "probability" | "expiresAt"
> & {
  runId: RunId | null;
  ledgerPartyId: LedgerPartyId;
  summary: string;
  probability?: number | null;
  expiresAt?: Date | null;
};

async function compactFix(
  tx: DrizzleTransaction,
  value: ImportReviewInput["proposedFix"],
) {
  const fix = storedImportFix.safeParse(value);
  if (!fix.success || !fix.data?.observationId) return value;
  const { proposedExtraction, ...reference } = fix.data;
  const [retained] = await tx
    .select({
      exact: sql<boolean>`${sourceOrderObservation.extraction} = ${JSON.stringify(proposedExtraction)}::jsonb`,
    })
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.id, fix.data.observationId),
        eq(sourceOrderObservation.checksum, fix.data.source.checksum),
      ),
    );
  return retained?.exact ? reference : value;
}

export async function publishImportReview(
  db: Database | DrizzleTransaction,
  input: ImportReviewInput,
  keepRecorded = false,
): Promise<{ id: string; created: boolean; open: boolean }> {
  const database = "select" in db ? databaseForTransaction(db) : db;
  const hash = await sha256Hex(
    [
      "run_finding:v1",
      input.ledgerPartyId,
      input.entityKind,
      input.entityId,
      input.kind,
      input.evidenceFingerprint,
    ].join(":"),
  );
  const id = [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "8" + hash.slice(13, 16),
    "8" + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join("-");
  return withTransaction(database, async (tx) => {
    await lockImportReview(tx, id);
    const existing = await readGap(tx, id);
    const expiresAt = input.expiresAt?.toISOString() ?? null;
    if (existing && keepRecorded) {
      await keepRecordedImportReview(tx, id, input.evidenceFingerprint);
      return { id, created: false, open: false };
    }
    if (existing) {
      const before = existing.review.expiresAt;
      if (before !== null && (expiresAt === null || expiresAt > before)) {
        existing.review.expiresAt = expiresAt;
        existing.until = expiresAt;
        await writeGap(tx, id, existing);
      }
      return { id, created: false, open: true };
    }
    const [answer] = await tx
      .select({ id: decision.id })
      .from(decision)
      .where(
        and(
          eq(decision.subject, input.entityKind + ":" + input.entityId),
          eq(decision.channel, "assignment"),
          eq(decision.slot, scopeKey(id)),
          eq(decision.field, field),
          sql`${decision.value}->>'status' IS DISTINCT FROM ${PENDING}`,
        ),
      )
      .limit(1);
    if (answer) return { id, created: false, open: false };
    const now = new Date();
    const gap: ReviewGap = {
      input: input.summary,
      since: now.toISOString(),
      until: expiresAt,
      review: review.parse({
        ...input,
        proposedFix: await compactFix(tx, input.proposedFix),
        expiresAt,
        probability: input.probability ?? null,
      }),
    };
    await tx.insert(decision).values({
      channel: "assignment",
      kind: "set",
      field,
      subject: input.entityKind + ":" + input.entityId,
      slot: scopeKey(id),
      actorKind: "system",
      actorId: null,
      value: {
        review: gap.review,
        summary: gap.input,
        createdAt: gap.since,
        until: gap.until,
        status: PENDING,
      },
    });
    if (keepRecorded) {
      await keepRecordedImportReview(tx, id, input.evidenceFingerprint);
      return { id, created: false, open: false };
    }
    await notify(tx, input.entityKind, input.proposedFix);
    return { id, created: true, open: true };
  });
}

type ReviewPatch = {
  proposedFix?: z.infer<ReturnType<typeof z.json>> | null;
  summary?: string;
  expiresAt?: Date | null;
};

export async function reviseImportReview(
  db: Database | DrizzleTransaction,
  id: string,
  patch: ReviewPatch,
) {
  const database = "select" in db ? databaseForTransaction(db) : db;
  return withTransaction(database, async (tx) => {
    await lockImportReview(tx, id);
    const gap = await readGap(tx, id);
    if (!gap) return false;
    if (patch.proposedFix !== undefined)
      gap.review.proposedFix = await compactFix(tx, patch.proposedFix);
    if (patch.expiresAt !== undefined)
      gap.until = gap.review.expiresAt = patch.expiresAt?.toISOString() ?? null;
    gap.input = patch.summary ?? gap.input;
    await writeGap(tx, id, gap);
    await notify(tx, gap.review.entityKind);
    return true;
  });
}

/** Member answers keep the reviewed basis on their record. Machine closure
 * clears its gap and leaves its existing domain receipts in place. */
export async function answerImportReview(
  tx: DrizzleTransaction,
  id: string,
  input: {
    verdict: "correct" | "dismissed" | "asked_member";
    intent: "apply" | "history";
    actorUserId: string | null;
    authority?: "automatic";
    historyFingerprint?: string;
    appliedFix?: z.infer<ReturnType<typeof z.json>>;
    status: "applied" | "rejected" | "superseded";
  },
) {
  await lockImportReview(tx, id);
  const gap = await readGap(tx, id);
  if (!gap) throw new Error("Import review is no longer available.");
  if (input.appliedFix !== undefined)
    gap.review.proposedFix = await compactFix(tx, input.appliedFix);
  if (
    input.authority !== "automatic" ||
    input.historyFingerprint ||
    input.appliedFix !== undefined
  ) {
    await tx.insert(decision).values({
      channel: "assignment",
      kind: "set",
      field,
      subject: gap.review.entityKind + ":" + gap.review.entityId,
      slot: scopeKey(id),
      actorKind: input.authority === "automatic" ? "system" : "member",
      actorId: input.actorUserId,
      value: {
        review: gap.review,
        summary: gap.input,
        createdAt: gap.since,
        status: input.status,
        answers: [
          {
            id: crypto.randomUUID(),
            operationId: "resolution",
            verdict: input.verdict,
            intent: input.intent,
            actorUserId: input.actorUserId,
            authority: input.authority ?? "member",
            createdAt: new Date().toISOString(),
            correction: { present: false },
            reason: input.historyFingerprint
              ? "Kept recorded Purchase lines."
              : null,
            evidence: null,
            receipt: input.historyFingerprint
              ? {
                  outcome: "recorded_lines_kept",
                  evidenceFingerprint: input.historyFingerprint,
                }
              : null,
            metadata: null,
          },
        ],
      },
    });
  }
  await tx.delete(decision).where(pendingKey(id));
  await notify(tx, gap.review.entityKind, gap.review.proposedFix);
}

async function keepRecordedImportReview(
  tx: DrizzleTransaction,
  id: string,
  fingerprint: string,
) {
  await lockImportReview(tx, id);
  const gap = await readGap(tx, id);
  if (gap?.review.evidenceFingerprint !== fingerprint) return false;
  if (gap.review.runId) {
    await insertOperation(
      tx,
      {
        runId: runEntityId.parse(gap.review.runId),
        operationId: `recorded-order-history:${id}`,
        kind: "recorded_order_history",
        state: "completed",
        inputFingerprint: fingerprint,
        result: {
          outcome: "recorded_lines_kept",
          evidenceFingerprint: fingerprint,
        },
      },
      { ifAbsent: true },
    );
  }
  await answerImportReview(tx, id, {
    verdict: "dismissed",
    intent: "history",
    actorUserId: null,
    authority: "automatic",
    historyFingerprint: fingerprint,
    status: "rejected",
  });
  return true;
}

export const closedImportReview = z.object({
  subject: z.string(),
  slot: z.string(),
  value: z.json(),
  at: z.iso.datetime(),
});

/** Close what this source's own import asked about its order on the Purchase.
 * An undo opens the returned reviews again. */
export async function closeOrderSourceReviews(
  tx: Database,
  purchaseId: PurchaseId,
  source: { externalKey: string; checksum: string },
) {
  const review = { proposedFix: { kind: "reconcile_source_order", source } };
  const closed = await getDb(tx)
    .delete(decision)
    .where(
      and(
        eq(decision.subject, `purchase:${purchaseId}`),
        eq(decision.field, field),
        sql`${decision.value} @> ${JSON.stringify({ status: PENDING, review })}::jsonb`,
      ),
    )
    .returning();
  if (closed.length)
    await notify(tx, "purchase", ...closed.map(({ value }) => fixOf(value)));
  return closed.map((row) =>
    closedImportReview.parse({ ...row, at: row.at.toISOString() }),
  );
}

export async function reopenImportReviews(
  tx: Database,
  closed: z.output<typeof closedImportReview>[],
) {
  if (!closed.length) return;
  await getDb(tx)
    .insert(decision)
    .values(
      closed.map((row) => ({
        ...row,
        channel: "assignment" as const,
        kind: "set" as const,
        field,
        actorKind: "system" as const,
        at: new Date(row.at),
      })),
    );
  await notify(tx, "purchase", ...closed.map(({ value }) => fixOf(value)));
}

/** Identical packet evidence can close a legacy shipment investigation. */
export async function closePacketReview(
  db: Database,
  ledgerPartyId: string,
  evidenceFingerprint: string,
) {
  await withTransaction(db, async (tx) => {
    const removed = await tx
      .delete(decision)
      .where(
        and(
          eq(decision.field, field),
          sql`${decision.value}->>'status' = ${PENDING}`,
          sql`${decision.value} @> ${JSON.stringify({
            review: {
              ledgerPartyId,
              kind: "shipment_identity_ambiguous",
              evidenceFingerprint,
            },
          })}::jsonb`,
        ),
      )
      .returning({ key: decision.slot });
    if (removed.length) await notify(tx, "shipment");
  });
}
