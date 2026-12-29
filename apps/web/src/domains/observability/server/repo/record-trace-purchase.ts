import { productRepairKind } from "@cubby/schemas/browser-repair";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entitySchema } from "@cubby/schemas/entity";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { RecordTrace } from "@cubby/schemas/observability";
import {
  CAPTURE_PRODUCT_KIND,
  productCaptureResult,
} from "@cubby/schemas/product-capture-research";
import {
  runPurpose,
  runStatus,
  runStatusLabel,
  runTrigger,
} from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { reportRows } from "~/domains/observability/server/repo/query";
import type { PurchaseTraceImport } from "~/domains/observability/server/repo/record-trace-purchase-import";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql } from "~/server/db/helpers/query";
import { memberVisibleEntitySql } from "~/server/entity-kernel/repo/member-visible-entity";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";

const productKind = entitySchema.enum.product;
// Read one extra row per slice to distinguish complete coverage from truncation.
const recentRunsPerStatus = 128;
const statuses = sql.join(
  runStatus.options.map((status) => sql`(${status}::text)`),
  sql`,`,
);
const catalogRow = z.object({
  shortcode: z.string(),
  missingIdentifier: z.boolean(),
  requestedAt: z.iso.datetime().nullable(),
  attemptedAt: z.iso.datetime().nullable(),
  dueAt: z.iso.datetime().nullable(),
  outcome: z.string().nullable(),
  wait: z.string().nullable(),
  interrupted: z.boolean(),
  researchRun: z.string().nullable(),
  researchStatus: runStatus.nullable(),
  researchAt: z.iso.datetime().nullable(),
  researchKind: z.string().nullable(),
  captureResult: productCaptureResult.nullable().catch(null),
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
    sql`WITH products AS MATERIALIZED (
      SELECT DISTINCT x."productId" AS id FROM "Expense" x
      WHERE x."purchaseId"=${purchaseId}::uuid AND ${notDeleted("x")}
      AND x."productId" IS NOT NULL
    ), recent_runs AS MATERIALIZED (
      SELECT r.* FROM (VALUES ${statuses}) AS states(status)
      CROSS JOIN (VALUES
        (${runPurpose.enum.purchase_repair}::text), (${runPurpose.enum.product_enrichment}::text)
      ) AS purposes(purpose)
      CROSS JOIN LATERAL (
        SELECT r.shortcode, r.id, r."createdAt", r.trigger, r.status, r.purpose,
          r.input->>'kind' AS kind, r.input->>'targetKind' AS target, r.input->>'productId' AS product,
          CASE WHEN r.purpose=${runPurpose.enum.product_enrichment}
            AND r.status=${runStatus.enum.completed} THEN r.input->>'result' END AS capture_result
        FROM "Run" r
        WHERE r.purpose=purposes.purpose AND r."ledgerPartyId"=${member}::uuid
          AND r.status=states.status AND ${notDeleted("r")} AND EXISTS (SELECT FROM products)
        ORDER BY r."createdAt" DESC LIMIT ${recentRunsPerStatus + 1}
      ) r
    ), research_coverage AS (
      SELECT max(oldest) AS "cutoff"
      FROM (
        SELECT min("createdAt") AS oldest FROM recent_runs
        GROUP BY purpose, status HAVING count(*) > ${recentRunsPerStatus}
      ) truncated
    ), research AS (
      SELECT DISTINCT ON (p.id) p.id, r.shortcode, r.status, r."createdAt", r.kind, r.capture_result
      FROM recent_runs r JOIN products p ON r.product=p.id::text
      CROSS JOIN research_coverage coverage
      -- Any omitted Run can be as recent as the cutoff, including timestamp ties.
      WHERE (coverage.cutoff IS NULL OR r."createdAt">coverage.cutoff)
        AND r.trigger=${runTrigger.enum.scheduled} AND (
        (r.purpose=${runPurpose.enum.purchase_repair} AND r.target=${productKind}
          AND r.kind IN (${productRepairKind.enum.included_product_research}, ${productRepairKind.enum.public_product_research}))
        OR (r.purpose=${runPurpose.enum.product_enrichment} AND r.kind=${CAPTURE_PRODUCT_KIND})
        )
      ORDER BY p.id, r."createdAt" DESC, r.id DESC
    )
    SELECT e.shortcode,
      coalesce(q.checks->>'product_external_id' = ${entityQualityCheckState.enum.gap}, false) AS "missingIdentifier",
      ${isoTimestampSql(sql`c."requestedAt"`)} AS "requestedAt",
      ${isoTimestampSql(sql`c."attemptedAt"`)} AS "attemptedAt",
      ${isoTimestampSql(sql`c."nextAttemptAt"`)} AS "dueAt",
      c.outcome->>'status' AS outcome, c.outcome#>>'{waits,0,reason}' AS wait,
      coalesce(c.outcome->>'reason' = 'attempt_interrupted', false) AS interrupted,
      s.shortcode AS "researchRun", s.status AS "researchStatus",
      ${isoTimestampSql(sql`s."createdAt"`)} AS "researchAt", s.kind AS "researchKind",
      s.capture_result AS "captureResult"
    FROM products p JOIN "Entity" e ON e.id=p.id AND e.kind=${productKind}
      AND ${notDeleted("e")} AND ${memberVisibleEntitySql(member)}
    LEFT JOIN "QualitySnapshot" q ON q."entityId"=e.id AND q.kind=e.kind
      AND q."rulesVersion"=${storedEntryFor("product").rulesVersion}
    LEFT JOIN "ProductCatalogLookup" c ON c."productId"=e.id
    LEFT JOIN research s ON s.id=e.id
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
  import_committed: "Purchase import committed",
  import_run_completed: "Import run completed",
} satisfies Record<Moment["kind"], string>;
const momentRank = Object.keys(momentLabels);

const catalogLabels = {
  no_lookup: "No lookup recorded",
  awaiting_quality: "Awaiting quality checks",
  lookup_due: "Lookup due",
  retry_due: "Retry due",
  lookup_recorded: "Lookup recorded",
} satisfies Record<CatalogState, string>;

const captureResultLabels = {
  sign_in: "Waiting for store sign-in",
  challenge: "Store check required",
  timeout: "Store page timed out",
  identity: "Account unconfirmed",
  unresolved: "Details still missing",
  stale_source: "Access or evidence changed",
  verified: "Evidence saved",
} satisfies Record<z.infer<typeof productCaptureResult>, string>;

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
  imported?: PurchaseTraceImport,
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
  let elapsed: PurchaseEvidence["elapsed"];
  if (imported) {
    const run = {
      entity: "run",
      shortcode: imported.run,
      label: labels.get(imported.run) ?? imported.run,
    };
    intake.push({
      kind: "import_committed",
      label: momentLabels.import_committed,
      at: imported.committedAt,
      record: run,
    });
    if (imported.runCompletedAt)
      intake.push({
        kind: "import_run_completed",
        label: momentLabels.import_run_completed,
        at: imported.runCompletedAt,
        record: run,
      });
    if (imported.email) {
      const booked = Date.parse(imported.bookedAt);
      const since = (start: string | null) =>
        start && Date.parse(start) <= booked
          ? booked - Date.parse(start)
          : null;
      const captureToBookedMs = since(imported.capturedAt);
      const emailToBookedMs =
        captureToBookedMs !== null &&
        imported.receivedAt &&
        imported.capturedAt &&
        imported.receivedAt <= imported.capturedAt
          ? since(imported.receivedAt)
          : null;
      if (emailToBookedMs !== null || captureToBookedMs !== null)
        elapsed = {
          email: {
            entity: "email",
            shortcode: imported.email,
            label: labels.get(imported.email) ?? imported.email,
          },
          emailToBookedMs,
          captureToBookedMs,
        };
    }
  }
  intake.sort(
    (a, b) =>
      a.at.localeCompare(b.at) ||
      momentRank.indexOf(a.kind) - momentRank.indexOf(b.kind) ||
      a.record.shortcode.localeCompare(b.record.shortcode),
  );

  return {
    intake,
    ...(elapsed ? { elapsed } : {}),
    catalog: catalog.map((row) => {
      const state = catalogState(row);
      const route =
        row.researchKind === CAPTURE_PRODUCT_KIND
          ? "capture"
          : "public_research";
      const research =
        row.researchRun && row.researchStatus && row.researchAt
          ? ({
              route,
              label:
                route === "capture"
                  ? "Scheduled Capture research"
                  : "Scheduled public research",
              status:
                route === "capture" &&
                row.researchStatus === runStatus.enum.completed
                  ? row.captureResult
                    ? captureResultLabels[row.captureResult]
                    : "Run ended"
                  : runStatusLabel(row.researchStatus),
              at: row.researchAt,
              run: {
                entity: "run",
                shortcode: row.researchRun,
                label: "Open research run",
              },
            } as const)
          : undefined;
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
        ...(research ? { research } : {}),
      };
    }),
  };
}
