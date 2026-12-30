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
import { z } from "zod";

import {
  baseTimestamps,
  pkUuid,
  softDeletedAt,
} from "~/server/db/schema-primitives";

import { sqlEnumList } from "../sql-enum";

const standingRuleDomainSchema = z.enum(["finance", "email", "purchase"]);
const standingRuleStatusSchema = z.enum(["proposed", "active", "disabled"]);
const standingRuleSourceSchema = z.enum(["member", "ai"]);

/**
 * Retired table kept in schema until the follow-up migration drops it after
 * both Workers stop querying it. Nothing reads or writes it.
 */
export const standingRule = pgTable(
  "StandingRule",
  {
    id: pkUuid(),
    shortcode: text("shortcode").notNull(),
    domain: text("domain").notNull(),
    status: text("status").notNull().default("active"),
    source: text("source").notNull().default("member"),
    priority: integer("priority").notNull().default(100),
    label: text("label").notNull(),
    match: jsonb("match").notNull(),
    outcome: jsonb("outcome").notNull(),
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
