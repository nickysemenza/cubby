import { runFindingEntity } from "@cubby/schemas/purchase-import";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { eq, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  publishImportReview,
  reviseImportReview,
  answerImportReview,
  type ImportReviewInput,
} from "~/server/domains/run/repo/import-review-gaps";
import { importReviewHistory as runFindingTable } from "~/server/domains/run/repo/import-review-read";
import { importReviewColumns } from "~/server/domains/run/repo/import-review-read";

const resolution = (key: "createdAt" | "actorUserId") =>
  sql`(SELECT r.value->>${key} FROM jsonb_array_elements(${runFindingTable.resolutions}) r(value) WHERE r.value->>'authority' = ${feedbackAuthority.enum.member} ORDER BY r.value->>'createdAt' DESC LIMIT 1)`;

/**
 * Read-only findings under their presented column names, so assertions read
 * what members see. Seed through {@link seedRunFinding}.
 */
export const runFinding = new QueryBuilder()
  .select({
    id: importReviewColumns.id,
    runId: importReviewColumns.runId,
    ledgerPartyId: importReviewColumns.ledgerPartyId,
    entityKind: importReviewColumns.entityKind,
    entityId: importReviewColumns.entityId,
    kind: importReviewColumns.kind,
    summary: importReviewColumns.summary,
    proposedFix: importReviewColumns.proposedFix,
    probability: importReviewColumns.probability,
    expiresAt: importReviewColumns.expiresAt,
    status: importReviewColumns.status.as("status"),
    autoApplied: importReviewColumns.autoApplied,
    evidenceFingerprint: runFindingTable.evidenceFingerprint,
    resolvedAt: sql<Date | null>`${resolution("createdAt")}::timestamptz`.as(
      "resolvedAt",
    ),
    resolvedByUserId: sql<string | null>`${resolution("actorUserId")}`.as(
      "resolvedByUserId",
    ),
    createdAt: importReviewColumns.createdAt,
  })
  .from(runFindingTable)
  .as("RunFindingRead");

type RunFindingSeed = Omit<
  ImportReviewInput,
  "proposedFix" | "runId" | "entityKind"
> & {
  runId?: ImportReviewInput["runId"];
  entityKind: string;
  proposedFix?: unknown;
  status?: "open" | "applied" | "dismissed";
  autoApplied?: boolean;
};

/** Publishes a finding, then moves it to the seeded status; returns the read row. */
export async function seedRunFinding(db: Database, seed: RunFindingSeed) {
  const published = await publishImportReview(db, {
    ...seed,
    runId: seed.runId ?? null,
    entityKind: runFindingEntity.parse(seed.entityKind),
    proposedFix: z
      .json()
      .nullable()
      .parse(seed.proposedFix ?? null),
  });
  if (seed.autoApplied || (seed.status && seed.status !== "open")) {
    const status =
      seed.autoApplied || seed.status === "applied" ? "applied" : "rejected";
    await withTransaction(db, (tx) =>
      answerImportReview(tx, published.id, {
        status,
        actorUserId: null,
        intent: "history",
        verdict: status === "applied" ? "correct" : "dismissed",
      }),
    );
  }
  const [row] = await getDb(db)
    .select()
    .from(runFinding)
    .where(eq(runFinding.id, published.id));
  if (!row) throw new Error("Seeded finding is not readable");
  return row;
}

/** Seeds in order, so `createdAt` follows the list. */
export async function seedRunFindings(
  db: Database,
  seeds: readonly RunFindingSeed[],
) {
  const rows = [];
  for (const seed of seeds) rows.push(await seedRunFinding(db, seed));
  return rows;
}

/** Changes what the current finding row reads; `judgment` keeps the original. */
export async function patchRunFindingData(
  db: Database,
  id: string,
  patch: { proposedFix?: unknown; expiresAt?: Date | null },
) {
  await reviseImportReview(db, id, {
    ...("proposedFix" in patch && {
      proposedFix: z.json().parse(patch.proposedFix),
    }),
    ...("expiresAt" in patch && { expiresAt: patch.expiresAt ?? null }),
  });
}
