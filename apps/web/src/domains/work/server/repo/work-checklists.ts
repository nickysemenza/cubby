import {
  type DataCheck,
  dataCheckKind,
  dataCheckLabel,
  dataCheckMessage,
  dataChecksByEntity,
  dataCheckTier,
  dataCheckWeight,
  isProblemOnlyEntity,
  type QualityEntity,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entityRoster } from "@cubby/schemas/entity-roster";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import {
  workChecklistsInput,
  type WorkChecklistCheck,
  type WorkChecklistGroup,
  type WorkChecklistsInput,
  type WorkChecklistsOutput,
  type WorkChecklistType,
} from "@cubby/schemas/work-checklists";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { WORK_RECORD_GROUPS } from "~/domains/work/work-records.contract";
import type { Database } from "~/server/db";
import { historyHeldEmailSql } from "~/server/db/computed/mail-history";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { memberVisibleEntitySql } from "~/server/entity-kernel/repo/member-visible-entity";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { waitingQualitySql } from "~/server/generic/data-quality/repo/exception-reasons";
import { heldHistoryStatesSql } from "~/server/generic/data-quality/repo/stored-sql";

import { countAllListEntities } from "./work-records";

type CheckStat = { passed: number; applicable: number };

const scoredChecklistRow = z.object({
  kind: z.string(),
  evaluatedRecords: z.coerce.number().int().nonnegative(),
  staleRecords: z.coerce.number().int().nonnegative(),
  openRecords: z.coerce.number().int().nonnegative(),
  checks: z.record(
    z.string(),
    z.object({
      passed: z.coerce.number().int().nonnegative(),
      applicable: z.coerce.number().int().nonnegative(),
    }),
  ),
});

type ScoredChecklistStats = {
  evaluatedRecords: number;
  staleRecords: number;
  openRecords: number;
  checks: Record<string, CheckStat>;
};

type UsdaService = NonNullable<EntityKernelContext["usdaService"]>;

const USDA_PAGE_SIZE = 500;
const USDA_MAX_PAGES = 100;

function checkCountsAsLabel(check: DataCheck): string {
  if (dataCheckKind[check] === "defect") return "Problem check, 0 points";
  const tier = dataCheckTier[check];
  if (tier === "essential") return "Essential, 3 points";
  if (tier === "core") return "Core, 2 points";
  return "Polish, 1 point";
}

function buildCheckDefinitions(
  entity: QualityEntity,
  stats: Readonly<Record<string, CheckStat>> | null,
): WorkChecklistCheck[] {
  const checks = dataChecksByEntity[entity].options;
  return checks
    .map((check): WorkChecklistCheck => {
      const kind = dataCheckKind[check];
      const weight = dataCheckWeight[check];
      const tier = kind === "defect" ? null : dataCheckTier[check];
      const stat = stats
        ? (stats[check] ?? { passed: 0, applicable: 0 })
        : null;
      return {
        check,
        label: dataCheckLabel[check],
        countsAs: checkCountsAsLabel(check),
        weight,
        kind,
        tier,
        failsWhen: dataCheckMessage[check],
        passed: stat ? stat.passed : null,
        applicable: stat ? stat.applicable : null,
      };
    })
    .toSorted(
      (a, b) =>
        Number(a.kind === "defect") - Number(b.kind === "defect") ||
        b.weight - a.weight ||
        a.label.localeCompare(b.label),
    );
}

function countByTier(checks: readonly WorkChecklistCheck[]) {
  let essential = 0;
  let core = 0;
  let polish = 0;
  let problem = 0;
  for (const check of checks) {
    if (check.kind === "defect") problem += 1;
    else if (check.tier === "essential") essential += 1;
    else if (check.tier === "core") core += 1;
    else polish += 1;
  }
  return { essential, core, polish, problem };
}

async function readScoredChecklistStats(
  db: Database,
  memberPartyId: LedgerPartyId,
  entities: readonly ScoredEntity[],
): Promise<Map<string, ScoredChecklistStats>> {
  if (entities.length === 0) return new Map();
  const state = entityQualityCheckState.enum;
  const specs = entities.map((kind) => ({
    kind,
    version: storedEntryFor(kind).rulesVersion,
    allKeys: [...dataChecksByEntity[kind].options],
  }));
  const includeEmail = entities.includes("email");
  const heldCte = includeEmail
    ? sql`held_map AS MATERIALIZED (
        SELECT coalesce(jsonb_object_agg(mail.id::text, true), '{}'::jsonb) AS m
        FROM "Email" mail
        WHERE ${historyHeldEmailSql("mail")}
      ),`
    : sql``;
  const checksExpr = includeEmail
    ? sql`CASE
        WHEN q.kind = ${"email"} AND ((SELECT m FROM held_map) ? q."entityId"::text)
          THEN q.checks || ${heldHistoryStatesSql}
        ELSE q.checks
      END`
    : sql`q.checks`;
  const result = await getDb(db).execute(
    sql`WITH specs AS (
      SELECT r.kind, r.version,
        ARRAY(SELECT jsonb_array_elements_text(r."allKeys")) AS all_keys
      FROM jsonb_to_recordset(${JSON.stringify(specs)}::jsonb)
        AS r(kind text, version int, "allKeys" jsonb)
    ),
    ${heldCte}
    waits_map AS MATERIALIZED (
      SELECT wait."entityId",
        jsonb_object_agg(wait."check", ${state.gap}::text) AS overrides
      FROM "DataException" wait
      WHERE ${waitingQualitySql(sql`wait`)}
      GROUP BY wait."entityId"
    ),
    effective AS MATERIALIZED (
      SELECT
        q.kind,
        CASE
          WHEN w.overrides IS NULL THEN ${checksExpr}
          ELSE (${checksExpr}) || coalesce((
            SELECT jsonb_object_agg(ov.key, ov.value)
            FROM jsonb_each_text(w.overrides) ov
            WHERE (${checksExpr})->>ov.key = ${state.waived}
          ), '{}'::jsonb)
        END AS checks,
        count(*)::int AS copies
      FROM "QualitySnapshot" q
      JOIN specs s ON s.kind = q.kind AND s.version = q."rulesVersion"
      JOIN "Entity" e ON e.id = q."entityId" AND e.kind = q.kind
        AND ${notDeleted("e")} AND ${memberVisibleEntitySql(memberPartyId)}
      LEFT JOIN waits_map w ON w."entityId" = q."entityId"
      GROUP BY 1, 2
    ),
    entity_open AS (
      SELECT p.kind,
        coalesce(sum(p.copies), 0)::int AS evaluated_records,
        coalesce(sum(p.copies) FILTER (WHERE EXISTS (
          SELECT 1 FROM jsonb_each_text(p.checks) c
          WHERE c.key = ANY(s.all_keys) AND c.value = ${state.gap}
        )), 0)::int AS open_records
      FROM effective p
      JOIN specs s ON s.kind = p.kind
      GROUP BY p.kind
    ),
    stale_counts AS (
      SELECT q.kind, count(*)::int AS stale_records
      FROM "QualitySnapshot" q
      JOIN specs s ON s.kind = q.kind AND q."rulesVersion" <> s.version
      JOIN "Entity" e ON e.id = q."entityId" AND e.kind = q.kind
        AND ${notDeleted("e")} AND ${memberVisibleEntitySql(memberPartyId)}
      GROUP BY q.kind
    ),
    check_stats AS (
      SELECT f.kind,
        jsonb_object_agg(
          f.key,
          jsonb_build_object('passed', f.passed, 'applicable', f.applicable)
        ) AS checks
      FROM (
        SELECT p.kind, c.key,
          coalesce(sum(p.copies) FILTER (WHERE c.value = ${state.pass}), 0)::int AS passed,
          coalesce(sum(p.copies) FILTER (WHERE c.value <> ${state.not_applicable}), 0)::int AS applicable
        FROM effective p
        JOIN specs s ON s.kind = p.kind
        CROSS JOIN LATERAL jsonb_each_text(p.checks) c(key, value)
        WHERE c.key = ANY(s.all_keys)
        GROUP BY p.kind, c.key
      ) f
      GROUP BY f.kind
    )
    SELECT s.kind,
      coalesce(o.evaluated_records, 0)::int AS "evaluatedRecords",
      coalesce(st.stale_records, 0)::int AS "staleRecords",
      coalesce(o.open_records, 0)::int AS "openRecords",
      coalesce(cs.checks, '{}'::jsonb) AS checks
    FROM specs s
    LEFT JOIN entity_open o ON o.kind = s.kind
    LEFT JOIN stale_counts st ON st.kind = s.kind
    LEFT JOIN check_stats cs ON cs.kind = s.kind`,
    "objects",
  );
  const parsed = z.array(scoredChecklistRow).parse(result);
  return new Map(
    parsed.map((row) => [
      row.kind,
      {
        evaluatedRecords: row.evaluatedRecords,
        staleRecords: row.staleRecords,
        openRecords: row.openRecords,
        checks: row.checks,
      },
    ]),
  );
}

async function readUsdaChecklistStats(usdaService: UsdaService): Promise<{
  available: boolean;
  error: string | null;
  records: number | null;
  evaluatedRecords: number | null;
  countsIncomplete: boolean;
  openRecords: number | null;
  checks: Record<string, CheckStat> | null;
}> {
  try {
    const checkKeys = dataChecksByEntity["usda-food"].options;
    const stats: Record<string, CheckStat> = Object.fromEntries(
      checkKeys.map((key) => [key, { passed: 0, applicable: 0 }]),
    );
    let totalCount = 0;
    let evaluatedRecords = 0;
    let openRecords = 0;
    let truncated = false;
    for (let pageIndex = 0; ; pageIndex += 1) {
      if (pageIndex >= USDA_MAX_PAGES) {
        truncated = true;
        break;
      }
      const page = await usdaService.listFoods(
        undefined,
        undefined,
        { orderBy: "fdc_id", direction: "asc" },
        { pageIndex, pageSize: USDA_PAGE_SIZE },
        true,
        undefined,
        true,
      );
      if (pageIndex === 0) totalCount = page.count;
      for (const row of page.data) {
        if (!row.dataQuality) continue;
        evaluatedRecords += 1;
        const gapSet = new Set(row.dataQuality.gaps.map((gap) => gap.check));
        if (gapSet.size > 0) openRecords += 1;
        for (const key of checkKeys) {
          const entry = stats[key];
          if (!entry) continue;
          entry.applicable += 1;
          if (!gapSet.has(key)) entry.passed += 1;
        }
      }
      if ((pageIndex + 1) * USDA_PAGE_SIZE >= page.count) {
        break;
      }
      if (page.data.length === 0) {
        truncated = true;
        break;
      }
    }
    const countsIncomplete =
      truncated || (totalCount > 0 && evaluatedRecords < totalCount);
    return {
      available: true,
      error: null,
      records: totalCount,
      evaluatedRecords,
      countsIncomplete,
      openRecords: countsIncomplete ? null : openRecords,
      checks: countsIncomplete ? null : stats,
    };
  } catch (error) {
    const message =
      error instanceof Error && error.message
        ? error.message
        : "Linked USDA foods are unavailable right now.";
    return {
      available: false,
      error: message,
      records: null,
      evaluatedRecords: null,
      countsIncomplete: false,
      openRecords: null,
      checks: null,
    };
  }
}

function buildChecklistType(
  entity: QualityEntity,
  scoredCounts: Readonly<Record<string, number>> | null,
  scoredStats: ReadonlyMap<string, ScoredChecklistStats>,
  usdaStats: Awaited<ReturnType<typeof readUsdaChecklistStats>> | null,
): WorkChecklistType {
  const scoreRule = isProblemOnlyEntity(entity) ? "100 or blank" : "0 to 100";
  if (entity === "usda-food") {
    const checks = buildCheckDefinitions(
      "usda-food",
      usdaStats?.checks ?? null,
    );
    return {
      entity: "usda-food",
      label: "USDA foods",
      scoreRule,
      counts: countByTier(checks),
      records: usdaStats?.records ?? null,
      evaluatedRecords: usdaStats?.evaluatedRecords ?? null,
      countsIncomplete: usdaStats?.countsIncomplete ?? false,
      openRecords: usdaStats?.openRecords ?? null,
      available: usdaStats?.available ?? false,
      error: usdaStats?.error ?? null,
      checks,
    };
  }
  const records = scoredCounts?.[entity] ?? 0;
  const stat = scoredStats.get(entity);
  const evaluatedRecords = Math.min(records, stat?.evaluatedRecords ?? 0);
  const staleRecords = stat?.staleRecords ?? 0;
  const countsIncomplete =
    (records > 0 && evaluatedRecords < records) || staleRecords > 0;
  const checks = buildCheckDefinitions(
    entity,
    countsIncomplete ? null : (stat?.checks ?? {}),
  );
  return {
    entity,
    label: entityRoster[entity].plural,
    scoreRule,
    counts: countByTier(checks),
    records,
    evaluatedRecords,
    countsIncomplete,
    openRecords: countsIncomplete ? null : (stat?.openRecords ?? 0),
    available: true,
    error: null,
    checks,
  };
}

/**
 * Member-scoped checklist rubric and live passing/open counts across all 39
 * Cubby record types (including `usda-food`), grouped by domain/place.
 */
export async function readMemberWorkChecklists(
  db: Database,
  memberPartyId: LedgerPartyId,
  usdaService: UsdaService,
  rawInput: WorkChecklistsInput = {},
  now: Date = new Date(),
): Promise<WorkChecklistsOutput> {
  const input = workChecklistsInput.parse(rawInput);
  const requested = input.entity;
  const targetScored = scoredEntities.filter(
    (entity) => !requested || entity === requested,
  );
  const includeUsda = !requested || requested === "usda-food";

  const [scoredCounts, scoredStats, usdaStats] = await Promise.all([
    targetScored.length > 0 ? countAllListEntities(db, memberPartyId) : null,
    readScoredChecklistStats(db, memberPartyId, targetScored),
    includeUsda ? readUsdaChecklistStats(usdaService) : null,
  ]);

  const groups: WorkChecklistGroup[] = WORK_RECORD_GROUPS.flatMap((group) => {
    const entities = group.entities.filter(
      (entity) => !requested || entity === requested,
    );
    if (entities.length === 0) return [];
    return [
      {
        id: group.id,
        label: group.label,
        domain: group.domain,
        types: entities.map((entity) =>
          buildChecklistType(entity, scoredCounts, scoredStats, usdaStats),
        ),
      },
    ];
  });

  const totalTypes = groups.reduce((sum, group) => sum + group.types.length, 0);
  return {
    observedAt: now.toISOString(),
    totalTypes,
    groups,
  };
}
