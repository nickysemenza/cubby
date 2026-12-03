import { and, desc, eq, like } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  isTransaction,
} from "~/server/db/helpers/core";
import { decision } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/schema";
import { recordSubject } from "~/server/kernel/keys";

const vendorDatabase = (db: Database | DrizzleTransaction) =>
  isTransaction(db) ? databaseForTransaction(db) : db;

/**
 * Take the household write gate before writing a Vendor's names. Reconcilers
 * read Vendors by name and alias, so the write reports its keys; the gate must
 * be the transaction's first lock, and entering refuses a transaction that
 * already holds another one.
 */
export async function enterVendorNameWrite(db: Database | DrizzleTransaction) {
  const { enterHouseholdGate } = await import("~/server/kernel/api");
  await enterHouseholdGate(vendorDatabase(db));
}

/** Report a Vendor whose names a writer set, with its row before the write. */
export async function reportVendorNameWrite(
  db: Database | DrizzleTransaction,
  id: string,
  columns: readonly string[],
  before?: typeof vendor.$inferSelect,
) {
  const { emitWrites } = await import("~/server/kernel/api");
  await emitWrites(vendorDatabase(db), {
    table: vendor,
    ids: [id],
    columns,
    before: before ? [before] : [],
  });
}

export const vendorPair = (left: string, right: string): [string, string] =>
  left < right
    ? [recordSubject("vendor", left), recordSubject("vendor", right)]
    : [recordSubject("vendor", right), recordSubject("vendor", left)];

export async function readVendorPairDecisions(
  db: Database | DrizzleTransaction,
) {
  const rows = await repositoryQueries(vendorDatabase(db))
    .selectDistinctOn([decision.subject, decision.slot], {
      subject: decision.subject,
      other: decision.other,
      kind: decision.kind,
      actorKind: decision.actorKind,
    })
    .from(decision)
    .where(
      and(
        eq(decision.channel, "identity"),
        like(decision.subject, "vendor:%"),
        like(decision.other, "vendor:%"),
      ),
    )
    .orderBy(
      decision.subject,
      decision.slot,
      desc(decision.at),
      desc(decision.id),
    );
  return new Map<string, (typeof rows)[number]>(
    rows.flatMap((row) =>
      row.other ? [[`${row.subject}|${row.other}`, row] as const] : [],
    ),
  );
}

export async function readDistinctVendorPairs(
  db: Database | DrizzleTransaction,
) {
  return new Set(
    [...(await readVendorPairDecisions(db))].flatMap(([key, row]) =>
      row.kind === "distinct" ? [key] : [],
    ),
  );
}
