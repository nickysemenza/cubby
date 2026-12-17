import {
  type DataCheck,
  dataCheck,
  type DataQuality,
  type DataQualityException,
  dataCheckFacet,
  dataCheckKind,
  dataCheckLabel,
  dataCheckPresentation,
  dataCheckMessage,
  dataCheckAssessed,
  dataExceptionReasonLabel,
  scoredEntities,
  type QualityTerm,
  qualityStatusOf,
  qualityCompleteness,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { qualityBreakdown } from "@cubby/schemas/field-explanation";
import { type EntityId } from "@cubby/schemas/identifiers";
import { MAX_PAGE_SIZE } from "@cubby/schemas/pagination";
import { sql } from "drizzle-orm";
import { chunk, uniq, uniqBy } from "es-toolkit";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  exceptionReasonsFor,
  isWaitingQualityReason,
} from "~/server/generic/data-quality/repo/exception-reasons";
import {
  qualityTerms,
  isExpected,
  evaluateRow,
} from "~/server/generic/data-quality/repo/presentation";
import { liveQualityRow } from "~/server/generic/data-quality/repo/registry";

import { storedEntryFor } from "./entry";
import { checksOf } from "./sql";
import {
  evaluateLiveQuality,
  loadPublishedQuality,
  type StoredEvaluation,
} from "./stored";

const exceptionOf = (
  recorded: readonly DataQualityException[],
  check: string,
) => {
  const found = recorded.find((exception) => exception.check === check);
  return found
    ? {
        exception: {
          reason: found.reason,
          note: found.note,
          recordedAt: found.recordedAt,
          state: found.state,
        },
      }
    : {};
};

/** What is missing, for a client to show verbatim. */
const missingSummary = (
  terms: ReadonlyArray<QualityTerm & { check: DataCheck }>,
) => {
  const gaps = terms.filter((term) => term.state === "gap");
  if (gaps.length > 0)
    return `${gaps.length} unresolved: ${gaps.map((term) => dataCheckLabel[term.check]).join(", ")}.`;
  if (terms.length === 0)
    return "No applicable checks: quality is not assessed.";
  if (terms.some((term) => term.state === "excepted"))
    return "No open checks. Exempt checks are excluded from the score.";
  return terms.some((term) => term.assessed)
    ? "Nothing is missing from the checks defined for this record."
    : "No applicable assessed checks: quality is not assessed. Diagnostics remain visible below.";
};

export const buildQualityBreakdown = (
  expectedChecks: readonly DataCheck[],
  unresolvedChecks: readonly DataCheck[],
  activeExceptions: readonly DataCheck[],
  recorded: readonly DataQualityException[] = [],
): z.infer<typeof qualityBreakdown> => {
  const waiting = new Set(
    recorded
      .filter(
        (e) =>
          e.state === "active" && isWaitingQualityReason(e.reason, e.check),
      )
      .map((e) => e.check),
  );
  const absent = new Set(
    recorded
      .filter((e) => e.state === "active" && e.reason === "not_issued")
      .map((e) => e.check),
  );
  const terms = qualityTerms(
    expectedChecks,
    [
      ...unresolvedChecks,
      ...activeExceptions.filter((check) => waiting.has(check)),
    ],
    activeExceptions,
  );
  const counts = qualityCompleteness(terms);
  return qualityBreakdown.parse({
    ...counts,
    status: qualityStatusOf(terms),
    weightedScore: null,
    scoreCap: null,
    expectedWeight: counts.passed + counts.missing,
    satisfiedWeight: counts.passed,
    summary: missingSummary(terms),
    checks: terms.map(({ check, state }) => ({
      check,
      label:
        state === "satisfied"
          ? dataCheckPresentation[check].satisfiedLabel
          : dataCheckLabel[check],
      facet: dataCheckFacet[check],
      kind: dataCheckKind[check],
      weight: dataCheckAssessed[check] ? 1 : 0,
      scoreCap: 100,
      state,
      stateLabel:
        state === "gap" && waiting.has(check)
          ? "Waiting for evidence"
          : state === "gap"
            ? dataCheckKind[check] === "defect"
              ? "Defect"
              : "Missing data"
            : state === "excepted"
              ? absent.has(check)
                ? "Confirmed absent"
                : "Accepted exception"
              : "Satisfied",
      weightLabel: dataCheckAssessed[check] ? "Check" : "Diagnostic",
      description: dataCheckMessage[check],
      exceptionReasons: exceptionReasonsFor(check)
        .filter((reason) => !isWaitingQualityReason(reason, check))
        .map((reason) => ({
          reason,
          label: dataExceptionReasonLabel[reason],
        })),
      ...exceptionOf(recorded, check),
    })),
  });
};

/** The lazy explanation uses current inputs, sharing the registered check functions. */
export const loadQualityBreakdown = async (
  db: Database | DrizzleTransaction,
  entity: ScoredEntity,
  id: string,
) => {
  const entry = storedEntryFor(entity);
  const selected = z
    .array(z.object({ id: z.string() }))
    .parse(
      await unwrapDb(db).execute(
        sql`SELECT ${entry.table.id} AS "id" FROM ${entry.table} WHERE ${entry.table.shortcode} = ${id} AND ${liveQualityRow(entry.table)}`,
        "objects",
      ),
    );
  const target = selected[0];
  if (!target)
    throw new Error(`No live ${entity} record for quality explanation`);
  const [row] = await loadEvaluations(db, entity, [target.id], "live");
  if (!row) throw new Error("Quality evaluation was not loaded");
  const evaluation = evaluateRow(entity, row);
  const expected = checksOf(entity).filter((check) => isExpected(row, check));
  return buildQualityBreakdown(
    expected,
    evaluation.gaps.map((gap) => dataCheck.parse(gap.check)),
    evaluation.exceptions
      .filter(
        (exception) =>
          exception.state === "active" &&
          row.checks[dataCheck.parse(exception.check)] === "waived",
      )
      .map((exception) => dataCheck.parse(exception.check)),
    evaluation.exceptions,
  );
};

/** Published rows for list pages, or the same TypeScript checks evaluated live. */
const loadEvaluations = async (
  db: Database | DrizzleTransaction,
  entity: ScoredEntity,
  ids: readonly string[],
  source: "stored" | "live" = "stored",
): Promise<Array<StoredEvaluation & { score?: number | null }>> =>
  source === "live"
    ? evaluateLiveQuality(db, storedEntryFor(entity), ids)
    : loadPublishedQuality(db, entity, ids);

type Evaluated = ReturnType<typeof evaluateRow>;

const targetKey = (target: { targetType: string; targetId: string }) =>
  `${target.targetType}:${target.targetId}`;

/**
 * Real, computed `DataQuality` for live rows of one entity, keyed by id. A
 * requested id that is deleted or unknown is absent from the map. Record
 * reads, including record-scoped Work strips, evaluate stored-mode checks
 * live; list pages and population Work queues pass `"stored"` so displayed
 * quality matches the published rows they sort by.
 */
export const loadDataQualities = async <E extends ScoredEntity>(
  db: Database | DrizzleTransaction,
  entity: E,
  ids: readonly EntityId<E>[],
  source: "stored" | "live" = "live",
): Promise<Map<EntityId<E>, DataQuality>> => {
  const uniqueIds = uniq(ids);
  if (!uniqueIds.length) return new Map();
  const hydrate = (reader: Database | DrizzleTransaction) =>
    hydrateQualityRows(reader, entity, uniqueIds, source);
  if (source === "stored" || !storedEntryFor(entity).related)
    return hydrate(db);
  const client = unwrapDb(db);
  return client.transaction(async (tx) => {
    const nested = "rollback" in client;
    const [prior] = await tx.execute<{ previous: string }>(
      sql`
      SELECT setting AS previous,
        set_config('statement_timeout', least(nullif(setting::int, 0), 3000)::text, true)
      FROM pg_settings WHERE name='statement_timeout'`,
      "objects",
    );
    const result = await hydrate(tx);
    if (nested && prior)
      await tx.execute(
        sql`SELECT set_config('statement_timeout', ${prior.previous}, true)`,
      );
    return result;
  });
};

/**
 * Published quality for any number of owners, read one page-sized batch at a
 * time so each `= ANY(ids)` read stays bounded. A record's Work ledger lists
 * every row it owns, which can exceed one list page.
 */
export const loadPageDataQualities = async <E extends ScoredEntity>(
  db: Database | DrizzleTransaction,
  entity: E,
  ids: readonly EntityId<E>[],
) => {
  const result = new Map<EntityId<E>, DataQuality>();
  for (const batch of chunk(uniq(ids), MAX_PAGE_SIZE))
    for (const [id, quality] of await loadDataQualities(
      db,
      entity,
      batch,
      "stored",
    ))
      result.set(id, quality);
  return result;
};

const hydrateQualityRows = async <E extends ScoredEntity>(
  db: Database | DrizzleTransaction,
  entity: E,
  ids: readonly EntityId<E>[],
  source: "stored" | "live",
) => {
  const result = new Map<EntityId<E>, DataQuality>();
  const rows = await loadEvaluations(db, entity, ids, source);
  // One hop only. The owner evaluation excludes missing and deleted owners.
  const ownerIds = rows.map((row) => row.id);
  const related = new Map<string, Evaluated[]>();
  const links = storedEntryFor(entity).related;
  if (links && ownerIds.length)
    for (const target of scoredEntities) {
      const link = links[target];
      if (!link || (link.detailOnly && source === "stored")) continue;
      const pairs = await unwrapDb(db).execute<{
        ownerId: string;
        relatedId: string;
      }>(
        link.pairs(
          (ownerId) => sql`${ownerId} = ANY(${uuidArrayParam(ownerIds)})`,
        ),
        "objects",
      );
      if (!pairs.length) continue;
      const evaluations = await loadEvaluations(
        db,
        target,
        uniq(pairs.map((pair) => pair.relatedId)),
        source,
      );
      const byId = new Map(
        evaluations.map((row) => [row.id, evaluateRow(target, row)]),
      );
      for (const pair of pairs) {
        const quality = byId.get(pair.relatedId);
        if (!quality) continue;
        const values = related.get(pair.ownerId) ?? [];
        values.push(quality);
        related.set(pair.ownerId, values);
      }
    }
  for (const row of rows) {
    const relatives = related.get(row.id) ?? [];
    // SAFETY: the row was selected by `id = ANY(ids)` from the entity's table.
    result.set(row.id as EntityId<E>, {
      ...evaluateRow(entity, row),
      relatedGaps: uniqBy(
        relatives.flatMap((quality) => quality.gaps),
        (gap) => `${targetKey(gap)}:${gap.check}`,
      ),
      relatedExceptions: uniqBy(
        relatives.flatMap((quality) => quality.exceptions),
        (exception) => `${targetKey(exception)}:${exception.check}`,
      ),
    });
  }
  return result;
};
