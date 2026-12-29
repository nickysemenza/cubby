import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entitySchema } from "@cubby/schemas/entity";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { RecordTrace } from "@cubby/schemas/observability";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { reportRows } from "~/domains/observability/server/repo/query";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql } from "~/server/db/helpers/query";
import { memberVisibleEntitySql } from "~/server/entity-kernel/repo/member-visible-entity";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";

const productKind = entitySchema.enum.product;
const catalogRow = z.object({
  shortcode: z.string(),
  missingIdentifier: z.boolean(),
  requestedAt: z.iso.datetime().nullable(),
  attemptedAt: z.iso.datetime().nullable(),
  dueAt: z.iso.datetime().nullable(),
  outcome: z.string().nullable(),
  wait: z.string().nullable(),
  interrupted: z.boolean(),
});

/** One indexed batch over the purchase's distinct live product links. */
export function readPurchaseTraceCatalog(
  db: Database,
  purchaseId: string,
  member: LedgerPartyId | null,
) {
  return reportRows(
    db,
    catalogRow,
    sql`WITH products AS (
      SELECT DISTINCT x."productId" AS id FROM "Expense" x
      WHERE x."purchaseId"=${purchaseId}::uuid AND ${notDeleted("x")}
      AND x."productId" IS NOT NULL
    )
    SELECT e.shortcode,
      coalesce(q.checks->>'product_external_id' = ${entityQualityCheckState.enum.gap}, false) AS "missingIdentifier",
      ${isoTimestampSql(sql`c."requestedAt"`)} AS "requestedAt",
      ${isoTimestampSql(sql`c."attemptedAt"`)} AS "attemptedAt",
      ${isoTimestampSql(sql`c."nextAttemptAt"`)} AS "dueAt",
      c.outcome->>'status' AS outcome, c.outcome#>>'{waits,0,reason}' AS wait,
      coalesce(c.outcome->>'reason' = 'attempt_interrupted', false) AS interrupted
    FROM products p JOIN "Entity" e ON e.id=p.id AND e.kind=${productKind}
      AND ${notDeleted("e")} AND ${memberVisibleEntitySql(member)}
    LEFT JOIN "QualitySnapshot" q ON q."entityId"=e.id AND q.kind=e.kind
      AND q."rulesVersion"=${storedEntryFor("product").rulesVersion}
    LEFT JOIN "ProductCatalogLookup" c ON c."productId"=e.id
    ORDER BY e."createdAt", e.shortcode`,
  );
}

type PurchaseEvidence = NonNullable<RecordTrace["purchaseEvidence"]>;
type CatalogState = PurchaseEvidence["catalog"][number]["state"];
type Moment = PurchaseEvidence["intake"][number];

const momentLabels = {
  email_received: "Order email received",
  email_evidence: "Order email evidence recorded",
  email_captured: "Email captured by Cubby",
  run_created: "Run created",
  purchase_booked: "Purchase booked",
} satisfies Record<Moment["kind"], string>;
const momentRank = Object.keys(momentLabels);

const catalogLabels = {
  no_lookup: "No lookup recorded",
  awaiting_quality: "Awaiting quality checks",
  lookup_due: "Lookup due",
  retry_due: "Retry due",
  lookup_recorded: "Lookup recorded",
} satisfies Record<CatalogState, string>;

// Only these display messages cross the wire. Provider errors, identifiers,
// candidate records and claim tokens can all contain private evidence.
const reasons = new Map([
  ["filled", "Catalog ID added"],
  ["failed", "Lookup failed"],
  ["no_match", "No catalog match"],
  ["ambiguous", "Multiple catalog matches"],
  ["review", "Catalog match needs review"],
  ["possible_duplicate", "Possible duplicate product"],
  ["conflict", "Conflicting catalog ID"],
  ["recorded_facts_first", "Order line has recorded identifiers"],
  ["unchanged", "Existing product details kept"],
  ["not_eligible", "Product was ineligible at lookup"],
]);
const waitReasons = new Map([
  ["no_identifier", "Lookup needs a source identifier"],
  ["issuer_only", "Only an issuer-specific identifier is available"],
  ["no_unpaid_provider", "No eligible free catalog source"],
]);

function catalogState(row: z.infer<typeof catalogRow>): CatalogState {
  if (row.outcome === "awaiting_quality") return "awaiting_quality";
  if (row.dueAt) return row.outcome === "failed" ? "retry_due" : "lookup_due";
  return row.requestedAt ? "lookup_recorded" : "no_lookup";
}

export function buildPurchaseTraceEvidence(
  rows: readonly {
    step: RecordTrace["steps"][number];
    receiptEmail: boolean;
    receiptEmailReceivedAt: string | null;
    receiptRun: boolean;
  }[],
  hops: readonly RecordTrace["hops"][number][],
  catalog: readonly z.infer<typeof catalogRow>[],
): PurchaseEvidence {
  const fallbackByEmail = new Map(
    hops.flatMap((hop) =>
      hop.kind === "evidence" && hop.record?.entity === "email" && hop.at
        ? [[hop.record.shortcode, hop.at] as const]
        : [],
    ),
  );
  const intake: Moment[] = [];
  const labels = new Map<string, string>();
  for (const {
    step,
    receiptEmail,
    receiptEmailReceivedAt,
    receiptRun,
  } of rows) {
    const { entity, shortcode, label } = step;
    labels.set(shortcode, label);
    const record = { entity, shortcode, label };
    const add = (kind: Moment["kind"], at: string | null | undefined) => {
      if (at) intake.push({ kind, label: momentLabels[kind], at, record });
    };
    if (receiptEmail) {
      if (receiptEmailReceivedAt) add("email_received", receiptEmailReceivedAt);
      else add("email_evidence", fallbackByEmail.get(shortcode));
      add("email_captured", step.at);
    }
    if (receiptRun) add("run_created", step.at);
    if (step.isRoot) add("purchase_booked", step.at);
  }
  intake.sort(
    (a, b) =>
      a.at.localeCompare(b.at) ||
      momentRank.indexOf(a.kind) - momentRank.indexOf(b.kind) ||
      a.record.shortcode.localeCompare(b.record.shortcode),
  );

  return {
    intake,
    catalog: catalog.map((row) => {
      const state = catalogState(row);
      const reason = row.interrupted
        ? "An attempt was interrupted"
        : row.outcome === "waiting"
          ? (waitReasons.get(row.wait ?? "") ?? "Lookup needs more evidence")
          : (reasons.get(row.outcome ?? "") ?? null);
      return {
        product: {
          entity: productKind,
          shortcode: row.shortcode,
          label: labels.get(row.shortcode) ?? row.shortcode,
        },
        state,
        label: catalogLabels[state],
        missingIdentifier: row.missingIdentifier,
        reason,
        requestedAt: row.requestedAt,
        attemptedAt: row.attemptedAt,
        dueAt: state === "awaiting_quality" ? null : row.dueAt,
      };
    }),
  };
}
