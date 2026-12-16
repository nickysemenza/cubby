import type { ProductId, RunId, UserId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import {
  publicManualCase,
  publicManualStatuses,
} from "~/contracts/public-manual-case";
import { user } from "~/server/db/auth.schema";
import { run } from "~/server/generated/entity-table-definitions.gen";
import { product } from "~/server/generated/identity-storage-tables.gen";

import { sqlEnumConstant, sqlEnumList } from "./sql-enum";

const status = publicManualCase.shape.status;
export const publicManualPickupGrant = pgTable(
  "PublicManualPickupGrant",
  {
    userId: text("userId")
      .$type<UserId>()
      .primaryKey()
      .references(() => user.id, {
        onDelete: "cascade",
        name: "PublicManualPickupGrant_user_fk",
      }),
    runner: text("runner").notNull(),
  },
  (table) => [index("PublicManualPickupGrant_runner_idx").on(table.runner)],
);

export const publicManualPickup = pgTable(
  "PublicManualPickup",
  {
    runId: uuid("runId")
      .$type<RunId>()
      .primaryKey()
      .references(() => run.id, {
        onDelete: "cascade",
        name: "PublicManualPickup_run_fk",
      }),
    userId: text("userId")
      .$type<UserId>()
      .notNull()
      .references(() => user.id, {
        onDelete: "cascade",
        name: "PublicManualPickup_user_fk",
      }),
    productId: uuid("productId")
      .$type<ProductId>()
      .notNull()
      .references(() => product.id, {
        onDelete: "cascade",
        name: "PublicManualPickup_product_fk",
      }),
    brand: text("brand").notNull(),
    model: text("model").notNull(),
    productUpdatedAt: timestamp("productUpdatedAt", {
      mode: "string",
    }).notNull(),
    status: text("status", { enum: publicManualStatuses })
      .notNull()
      .default("pending"),
    generation: integer("generation").notNull().default(0),
    claim: uuid("claim"),
    expiresAt: timestamp("expiresAt", { withTimezone: true }).$type<Date>(),
    evidenceUrl: text("evidenceUrl"),
    createdAt: timestamp("createdAt", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("PublicManualPickup_active_product_idx")
      .on(table.productId)
      .where(sql`${table.status} = ${sqlEnumConstant(status, "pending")}`),
    uniqueIndex("PublicManualPickup_claim_idx")
      .on(table.claim)
      .where(sql`${table.claim} IS NOT NULL`),
    index("PublicManualPickup_owner_idx").on(
      table.userId,
      table.status,
      table.createdAt,
    ),
    check(
      "PublicManualPickup_status_check",
      sql`${table.status} IN (${sqlEnumList(status)})`,
    ),
    check(
      "PublicManualPickup_lease_check",
      sql`(${table.claim} IS NULL AND ${table.expiresAt} IS NULL) OR
    (${table.claim} IS NOT NULL AND ${table.expiresAt} IS NOT NULL AND ${table.status} = ${sqlEnumConstant(status, "pending")})`,
    ),
    check(
      "PublicManualPickup_evidence_check",
      sql`(${table.status} = ${sqlEnumConstant(status, "candidate")}) = (${table.evidenceUrl} IS NOT NULL)`,
    ),
  ],
);
