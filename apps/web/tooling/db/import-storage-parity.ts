import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  acceptedOrderLinesSql,
  acceptedOrderPurchasesSql,
} from "../../src/domains/purchase-money/server/repo/accepted-order-read";
import { suggestionStatus } from "@cubby/schemas/ai";
import { createPostgresPool } from "./postgres-pool";

/**
 * `pnpm db:import-parity`: whether `SourceOrderObservation` plus `Decision`
 * already say everything `ImportSourceOrder` and `ImportSourceProduct` say.
 *
 * It rebuilds each stored row from the other two tables and reports every fact
 * that is absent or different. Any gap blocks retiring the tables. Read-only:
 * it reports row ids, fingerprints and counts, never names, order numbers or amounts. Set
 * `IMPORT_PARITY_DATABASE_URL`; `--rows` lists each gap. Exits 0 on parity and
 * 3 when blocked.
 *
 * Rebuild rule, over a source family's observations of one order: the oldest is
 * the first payload and owns the line indexes. The accepted capture is the last
 * one accepted, by an applied review or, with no review, when it arrived; an
 * open or declined review accepts nothing. Purchases and line Expenses come
 * from the accepted-order projections that current reads use.
 */
const importParityGap = z.enum([
  /** No observation of this order: the row is its only evidence. */
  "unobserved_order",
  /** Several rows for one family and order cannot be told apart. */
  "repeated_order",
  /** The selected capture is not the last accepted one, or none was selected. */
  "accepted_capture",
  "checksum",
  /** The first payload differs, or is deliberately recorded as unknown. */
  "first_payload",
  "output_fingerprint",
  "purchase_binding",
  /** Acceptance time decides whether an Email predates a booking. */
  "accepted_at",
  /** Permanent history names this row's own id. */
  "referenced_id",
  /** Bound spending differs from the rebuilt lines' spending. */
  "bound_total",
  "missing_line",
  "extra_line",
  "line_product",
  /** Stored as belonging to no Expense, rebuilt as belonging to one. */
  "detached_line",
  "line_expense",
]);

const importParityFinding = z.object({
  gap: importParityGap,
  sourceOrderId: z.uuid(),
  lineIndex: z.number().int().nullable(),
  stored: z.string().nullable(),
  rebuilt: z.string().nullable(),
});

const survivor = (id: SQL) =>
  sql`coalesce((SELECT e."mergedIntoId" FROM "Entity" e WHERE e.id = ${id}), ${id})`;
const sameEntity = (left: SQL, right: SQL) =>
  sql`(${survivor(left)} IS NOT DISTINCT FROM ${survivor(right)})`;

const boundCents = (expenseIds: SQL) => sql`(
  SELECT coalesce(sum(spent."costMinor"), 0) FROM "Expense" spent
  WHERE spent."deletedAt" IS NULL AND spent.id IN (${expenseIds})
)`;

const importParitySql = sql`
WITH stored AS MATERIALIZED (
  SELECT o.*, coalesce(claim."canonicalClaimId", claim.id) AS "familyId",
    count(*) OVER (PARTITION BY coalesce(claim."canonicalClaimId", claim.id), o."orderKey") AS repeats
  FROM "ImportSourceOrder" o
  JOIN "ImportSourceClaim" claim ON claim.id = o."sourceClaimId"
),
reviews AS MATERIALIZED (
  SELECT "observationId", max(at) FILTER (WHERE status = ${suggestionStatus.enum.applied}) AS "acceptedAt"
  FROM (
    SELECT DISTINCT ON (review.slot) review.at, review.value->>'status' AS status,
      review.value#>>'{review,proposedFix,observationId}' AS "observationId"
    FROM "Decision" review
    WHERE review.field = 'importReview'
    ORDER BY review.slot, review.at DESC, review.id DESC
  ) latest
  WHERE "observationId" IS NOT NULL
  GROUP BY "observationId"
),
captures AS MATERIALIZED (
  SELECT o.id AS "sourceOrderId", observation.*,
    row_number() OVER (PARTITION BY o.id ORDER BY observation."createdAt", observation.id) AS oldest,
    row_number() OVER (PARTITION BY o.id
      ORDER BY (reviews."observationId" IS NOT NULL AND reviews."acceptedAt" IS NULL),
        greatest(observation."createdAt", reviews."acceptedAt") DESC, observation.id DESC) AS latest,
    (reviews."observationId" IS NULL OR reviews."acceptedAt" IS NOT NULL) AS accepted
  FROM stored o
  JOIN "SourceOrderObservation" observation ON observation."orderKey" = o."orderKey"
  LEFT JOIN reviews ON reviews."observationId" = observation.id::text
  WHERE EXISTS (
    SELECT FROM "ImportSourceClaim" member
    WHERE coalesce(member."canonicalClaimId", member.id) = o."familyId"
      AND (observation."sourceClaimId" = member.id
        OR (observation."sourceClaimId" IS NULL
          AND observation."ledgerPartyId" = member."ledgerPartyId"
          AND observation."sourceKind" = member.kind
          AND observation."sourceExternalKey" = member."externalKey"))
  )
),
bound AS MATERIALIZED (SELECT * FROM ${acceptedOrderPurchasesSql} accepted),
rebuilt AS MATERIALIZED (
  SELECT o.*, head.id AS "headId", head.checksum AS "headChecksum",
    first.id AS "firstId", first."createdAt" AS "firstAt",
    jsonb_build_object('checksum', first.checksum, 'extraction', first.extraction) AS "firstPayload"
  FROM stored o
  LEFT JOIN captures head ON head."sourceOrderId" = o.id AND head.latest = 1 AND head.accepted
  LEFT JOIN captures first ON first."sourceOrderId" = o.id AND first.oldest = 1
),
lines AS MATERIALIZED (
  SELECT DISTINCT ON (o.id, line."lineIndex")
    o.id AS "sourceOrderId", line."lineIndex", line."productId", line."expenseId"
  FROM rebuilt o
  JOIN ${acceptedOrderLinesSql} line ON line."sourceOrderId" = o."firstId"
  ORDER BY o.id, line."lineIndex", (line."purchaseId" IS NOT DISTINCT FROM o."purchaseId") DESC
)
SELECT finding.gap, finding.id AS "sourceOrderId", finding."lineIndex",
  finding.stored, finding.rebuilt
FROM (
  SELECT o.id, NULL::int AS "lineIndex", fact.gap, fact.stored, fact.rebuilt
  FROM rebuilt o
  CROSS JOIN LATERAL (VALUES
    (${importParityGap.enum.unobserved_order}, o."firstId" IS NULL, NULL, NULL),
    (${importParityGap.enum.repeated_order}, o.repeats > 1, o.repeats::text, '1'),
    (${importParityGap.enum.accepted_capture},
      o."firstId" IS NOT NULL AND o."acceptedObservationId" IS DISTINCT FROM o."headId",
      o."acceptedObservationId"::text, o."headId"::text),
    (${importParityGap.enum.checksum},
      o."headId" IS NOT NULL AND o.checksum <> o."headChecksum", o.checksum, o."headChecksum"),
    (${importParityGap.enum.first_payload},
      o."firstId" IS NOT NULL AND o."originalOrder" IS DISTINCT FROM o."firstPayload",
      o."originalOrder"->>'checksum', o."firstPayload"->>'checksum'),
    (${importParityGap.enum.output_fingerprint},
      NOT EXISTS (
        SELECT FROM captures capture
        JOIN "Decision" review ON review.value#>>'{review,proposedFix,observationId}' = capture.id::text
        CROSS JOIN LATERAL (SELECT review.value#>'{review,proposedFix}' AS fix) applied
        WHERE capture."sourceOrderId" = o.id AND review.field = 'importReview'
          AND review.value->>'status' = ${suggestionStatus.enum.applied}
          AND o."outputFingerprint" = encode(sha256(convert_to(
            '{"observation":' || to_json(applied.fix->>'observationId')::text
            || ',"reviewedFingerprint":' || to_json(applied.fix->>'reviewedFingerprint')::text || '}', 'UTF8')), 'hex')),
      o."outputFingerprint", NULL),
    (${importParityGap.enum.purchase_binding},
      o."firstId" IS NOT NULL AND NOT EXISTS (
        SELECT FROM captures capture JOIN bound ON bound.id = capture.id
        WHERE capture."sourceOrderId" = o.id AND capture.accepted AND bound."acceptedPurchaseId" IS NOT NULL
          AND bound."boundPurchaseId" IS NOT DISTINCT FROM o."purchaseId"),
      o."purchaseId"::text,
      (SELECT string_agg(DISTINCT bound."boundPurchaseId"::text, ',' ORDER BY bound."boundPurchaseId"::text)
        FROM captures capture JOIN bound ON bound.id = capture.id
        WHERE capture."sourceOrderId" = o.id AND capture.accepted AND bound."acceptedPurchaseId" IS NOT NULL)),
    (${importParityGap.enum.accepted_at},
      o."firstAt" IS NOT NULL AND o."createdAt" <> o."firstAt", o."createdAt"::text, o."firstAt"::text),
    (${importParityGap.enum.referenced_id},
      EXISTS (SELECT FROM "AuditLog" audit
        WHERE audit.changes#>>'{reviewedOriginalPreparation,to,sourceOrderId}' = o.id::text)
      OR EXISTS (SELECT FROM "Decision" review WHERE review.field = 'importReview'
        AND review.value#>>'{review,proposedFix,retainedPreparation,sourceOrderId}' = o.id::text),
      o.id::text, NULL),
    (${importParityGap.enum.bound_total},
      o."purchaseId" IS NOT NULL
      AND ${boundCents(sql`SELECT l."expenseId" FROM "ImportSourceProduct" l WHERE l."sourceOrderId" = o.id`)}
        <> ${boundCents(sql`SELECT l."expenseId" FROM lines l WHERE l."sourceOrderId" = o.id`)},
      NULL, NULL)
  ) fact(gap, differs, stored, rebuilt)
  WHERE fact.differs
  UNION ALL
  SELECT o.id, coalesce(kept."lineIndex", line."lineIndex"), fact.gap, fact.stored, fact.rebuilt
  FROM rebuilt o
  JOIN (
    "ImportSourceProduct" kept
    FULL JOIN lines line
      ON line."sourceOrderId" = kept."sourceOrderId" AND line."lineIndex" = kept."lineIndex"
  ) ON o.id = coalesce(kept."sourceOrderId", line."sourceOrderId")
  CROSS JOIN LATERAL (VALUES
    (${importParityGap.enum.missing_line}, line."lineIndex" IS NULL, kept.id::text, NULL),
    (${importParityGap.enum.extra_line},
      kept.id IS NULL AND o."purchaseId" IS NOT NULL, NULL, line."lineIndex"::text),
    (${importParityGap.enum.line_product},
      kept.id IS NOT NULL AND line."lineIndex" IS NOT NULL
        AND NOT ${sameEntity(sql`kept."productId"`, sql`line."productId"`)},
      kept."productId"::text, line."productId"::text),
    (${importParityGap.enum.detached_line},
      kept.id IS NOT NULL AND kept."expenseId" IS NULL AND line."expenseId" IS NOT NULL,
      NULL, line."expenseId"::text),
    (${importParityGap.enum.line_expense},
      kept."expenseId" IS NOT NULL AND line."lineIndex" IS NOT NULL
        AND NOT ${sameEntity(sql`kept."expenseId"`, sql`line."expenseId"`)},
      kept."expenseId"::text, line."expenseId"::text)
  ) fact(gap, differs, stored, rebuilt)
  WHERE fact.differs
) finding
ORDER BY finding.id, finding."lineIndex" NULLS FIRST, finding.gap`;

/** Every fact the two tables hold that cannot be rebuilt. Empty means parity. */
export async function readImportParity(db: NodePgDatabase) {
  return db.transaction(
    async (tx) =>
      z
        .array(importParityFinding)
        .parse(
          (await tx.execute<Record<string, unknown>>(importParitySql)).rows,
        ),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function main(): Promise<number> {
  const connectionString = process.env.IMPORT_PARITY_DATABASE_URL;
  if (!connectionString) {
    console.error("[db:import-parity] set IMPORT_PARITY_DATABASE_URL");
    return 2;
  }
  const pool = createPostgresPool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 15_000,
  });
  pool.on("error", (err) =>
    console.warn("[db:import-parity] idle pool error:", err),
  );
  try {
    const findings = await readImportParity(drizzle({ client: pool }));
    const orders = new Set(findings.map((row) => row.sourceOrderId));
    for (const gap of importParityGap.options) {
      const count = findings.filter((row) => row.gap === gap).length;
      if (count) console.log(`[db:import-parity] ${gap}: ${count}`);
    }
    if (process.argv.includes("--rows"))
      for (const row of findings) console.log(JSON.stringify(row));
    console.log(
      findings.length
        ? `[db:import-parity] blocked: ${orders.size} order(s) cannot be rebuilt`
        : "[db:import-parity] ok: every row can be rebuilt",
    );
    return findings.length ? 3 : 0;
  } finally {
    await pool.end();
  }
}

if (import.meta.main) process.exitCode = await main();
