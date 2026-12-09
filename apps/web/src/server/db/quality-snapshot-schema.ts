import type { EntityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { workQueueGapViews } from "@cubby/schemas/work-queue";
import { sql, type SQL } from "drizzle-orm";
import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { entityIdentity } from "~/server/db/entity-identity-schema";

const RESEARCH_QUALITY_KINDS_SQL = sql.raw(
  workQueueGapViews
    .filter((view) => view.family === "research")
    .map((view) => `'${view.entity}'`)
    .join(", "),
);

/** Matches the partial index predicate used by edited-research enumeration. */
const researchQualityGapWhere = (kind: SQL, checks: SQL) =>
  sql`${kind} IN (${RESEARCH_QUALITY_KINDS_SQL}) AND jsonb_path_exists(${checks}, '$.* ? (@ == "gap")')`;

/** Rebuildable check outcomes. DataException remains the owner of member waivers. */
export const qualitySnapshot = pgTable(
  "QualitySnapshot",
  {
    entityId: uuid("entityId").primaryKey(),
    kind: text("kind").notNull(),
    rulesVersion: integer("rulesVersion").notNull(),
    checks: jsonb("checks")
      .$type<Record<string, EntityQualityCheckState>>()
      .notNull(),
    computedAt: timestamp("computedAt", { mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "QualitySnapshot_entity_fk",
      columns: [t.entityId, t.kind],
      foreignColumns: [entityIdentity.id, entityIdentity.kind],
    }).onDelete("cascade"),
    // Edited-research enumeration scans only the small subset of research
    // snapshots carrying a gap rather than all QualitySnapshot and Entity rows.
    index("QualitySnapshot_research_gap_idx")
      .on(t.kind, t.entityId, t.computedAt)
      .where(researchQualityGapWhere(sql`${t.kind}`, sql`${t.checks}`)),
    // Cohort scorecard and per-kind backfill lookups avoid full-table scans.
    index("QualitySnapshot_kind_rulesVersion_entityId_idx").on(
      t.kind,
      t.rulesVersion,
      t.entityId,
    ),
    // Partial GIN index over snapshots with at least one gap so `gapCondition`
    // and Problem counts drive from gap rows instead of scanning all Emails.
    index("QualitySnapshot_gap_checks_gin_idx")
      .using("gin", sql`${t.checks} jsonb_path_ops`)
      .where(sql`jsonb_path_exists(${t.checks}, '$.* ? (@ == "gap")')`),
  ],
);
