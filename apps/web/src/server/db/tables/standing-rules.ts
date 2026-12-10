import {
  standingRuleDomainSchema,
  standingRuleSourceSchema,
  standingRuleStatusSchema,
  type StandingRuleDomain,
  type StandingRuleMatch,
  type StandingRuleOutcome,
  type StandingRuleSource,
  type StandingRuleStatus,
} from "@cubby/schemas/standing-rule";
import { sql } from "drizzle-orm";
import {
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import {
  baseTimestamps,
  pkUuid,
  softDeletedAt,
} from "~/server/db/schema-primitives";

import { sqlEnumList } from "../sql-enum";

/**
 * Generic triage rule (`RUL-…`) shared by finance, email and purchase
 * reconciliation. `match` and `outcome` are typed JSON discriminated by
 * `domain`; evaluation lives in `domains/standing-rules/policy`.
 */
export const standingRule = pgTable(
  "StandingRule",
  {
    id: pkUuid(),
    shortcode: text("shortcode").notNull(),
    domain: text("domain").$type<StandingRuleDomain>().notNull(),
    status: text("status")
      .$type<StandingRuleStatus>()
      .notNull()
      .default("active"),
    source: text("source")
      .$type<StandingRuleSource>()
      .notNull()
      .default("member"),
    priority: integer("priority").notNull().default(100),
    label: text("label").notNull(),
    match: jsonb("match").$type<StandingRuleMatch>().notNull(),
    outcome: jsonb("outcome").$type<StandingRuleOutcome>().notNull(),
    confidence: doublePrecision("confidence"),
    hitCount: integer("hitCount").notNull().default(0),
    lastMatchedAt: timestamp("lastMatchedAt", { mode: "date" }),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table) => [
    uniqueIndex("StandingRule_shortcode_uidx").on(table.shortcode),
    index("StandingRule_live_domain_status_priority_idx")
      .on(table.domain, table.status, table.priority)
      .where(sql`${table.deletedAt} IS NULL`),
    check(
      "StandingRule_domain_check",
      sql`${table.domain} IN (${sqlEnumList(standingRuleDomainSchema)})`,
    ),
    check(
      "StandingRule_status_check",
      sql`${table.status} IN (${sqlEnumList(standingRuleStatusSchema)})`,
    ),
    check(
      "StandingRule_source_check",
      sql`${table.source} IN (${sqlEnumList(standingRuleSourceSchema)})`,
    ),
    check(
      "StandingRule_confidence_check",
      sql`${table.confidence} IS NULL OR (${table.confidence} >= 0 AND ${table.confidence} <= 1)`,
    ),
  ],
);

export type StandingRuleRow = typeof standingRule.$inferSelect;
