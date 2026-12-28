import { and, eq, type SQL, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { hasText } from "~/lib/text-whitespace";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { photoRunImage, run, runOperation } from "~/server/db/retained-tables";
import { loadRunQualityCheckHooks } from "~/server/entity-kernel/plugins";
import { filled, not, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const RUN_QUALITY_RULES_VERSION = 2;
type RunQualityRecord = Awaited<
  ReturnType<typeof loadRunQualityRecords>
>[number];

// `related.expense` is `detailOnly: true`, so only live detail hydration invokes
// `pairs`, immediately after `loadRunQualityRecords` primes this lazy hook.
let acceptedOrderLinesForObservations: ((observations: SQL) => SQL) | undefined;

const targetSettled = (target: RunQualityRecord["outcomes"][number]) =>
  (target.state === "completed" ||
    target.state === "skipped" ||
    target.state === "unavailable") &&
  target.outcome !== null &&
  target.completedAt !== null &&
  (target.state === "completed" || hasText(target.warning));

export const runChecks = defineStoredEntityChecks({
  entity: "run",
  table: run,
  rulesVersion: RUN_QUALITY_RULES_VERSION,
  load: loadRunQualityRecords,
  prepareRelated: async () => {
    if (!acceptedOrderLinesForObservations) {
      const hooks = await loadRunQualityCheckHooks();
      acceptedOrderLinesForObservations =
        hooks.acceptedOrderLinesForObservationsSql;
    }
  },
  related: {
    expense: {
      // Retained observations can outlive import receipts. Only detail pays the
      // single scan for runId until it has a leading index.
      detailOnly: true,
      pairs: (requested) => {
        if (!acceptedOrderLinesForObservations) {
          throw new Error(
            "Run quality hooks were not loaded before resolving related expenses.",
          );
        }
        return sql`WITH lines AS MATERIALIZED (
        SELECT line."runId", line."expenseId", line."purchaseId"
        FROM ${acceptedOrderLinesForObservations(requested(sql`observation."runId"`))} line
      )
      SELECT DISTINCT lines."runId" AS "ownerId", bound.id AS "relatedId"
      FROM lines JOIN "Expense" bound ON bound.id=lines."expenseId"
        AND bound."purchaseId"=lines."purchaseId" AND ${notDeleted("bound")}`;
      },
    },
  },
  facts: {
    actorName: "actor",
    endedAt: "end time",
    outcomes: "target outcomes",
  },
  checks: {
    run_attribution: { pass: { actorName: filled } },
    run_timeline: {
      pass: {
        any: [
          {
            endedAt: null,
            status: not("completed", "failed", "dispatch_failed"),
          },
          {
            endedAt: present,
            custom: {
              label: "ended on or after it started",
              test: (r) => r.endedAt !== null && r.endedAt >= r.startedAt,
            },
          },
        ],
      },
    },
    run_target_outcomes: {
      when: {
        status: "completed",
        purpose: [
          "purchase_validation",
          "product_enrichment",
          "photo_inventory",
        ],
      },
      // Generic receipts are immutable history; only photo membership is a live roster.
      pass: {
        outcomes: filled,
        custom: {
          label: "every target finished with an outcome",
          test: (r) => r.outcomes.every(targetSettled),
        },
      },
    },
  },
});

async function loadRunQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const database = unwrapDb(db);
  const [hooks, runs, receipts, photos] = await Promise.all([
    acceptedOrderLinesForObservations
      ? Promise.resolve(undefined)
      : loadRunQualityCheckHooks(),
    database
      .select({
        id: run.id,
        shortcode: run.shortcode,
        actorName: run.actorName,
        status: run.status,
        purpose: run.purpose,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
      })
      .from(run)
      .where(
        and(notDeleted(run), sql`${run.id} = ANY(${uuidArrayParam(ids)})`),
      ),
    database
      .select({
        runId: runOperation.runId,
        state: sql<
          string | null
        >`${runOperation.result}->${"target"}->>${"state"}`,
        outcome: sql<
          string | null
        >`${runOperation.result}->${"target"}->>${"outcome"}`,
        completedAt: sql<
          string | null
        >`${runOperation.result}->${"target"}->>${"completedAt"}`,
        warning: sql<
          string | null
        >`${runOperation.result}->${"target"}->>${"warning"}`,
      })
      .from(runOperation)
      .where(
        and(
          sql`${runOperation.runId} = ANY(${uuidArrayParam(ids)})`,
          eq(runOperation.kind, "target_outcome"),
          eq(runOperation.state, "completed"),
        ),
      ),
    database
      .select({
        runId: photoRunImage.runId,
        state: photoRunImage.state,
        outcome: photoRunImage.outcome,
        completedAt: sql<string | null>`${photoRunImage.completedAt}::text`,
        warning: photoRunImage.skipReason,
      })
      .from(photoRunImage)
      .where(sql`${photoRunImage.runId} = ANY(${uuidArrayParam(ids)})`),
  ]);
  if (hooks) {
    acceptedOrderLinesForObservations =
      hooks.acceptedOrderLinesForObservationsSql;
  }
  const genericByRun = groupBy(receipts, (row) => row.runId);
  const photoByRun = groupBy(photos, (row) => row.runId);
  return runs.map((row) => ({
    ...row,
    outcomes:
      (row.purpose === "photo_inventory"
        ? photoByRun[row.id]
        : genericByRun[row.id]) ?? [],
  }));
}
