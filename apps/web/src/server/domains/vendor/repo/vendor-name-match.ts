import { and, desc, eq, like, sql } from "drizzle-orm";

import { trimTextSql } from "~/server/db/computed/text-whitespace";
import { decision } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/retained-tables";
import {
  nameMatchesAnySql,
  textArraySomeSql,
} from "~/server/lib/name-alias-match";

/** A live Vendor's trimmed name or any alias equals `name`, case-insensitively. */
export const vendorNamedSql = (name: string) =>
  sql`(${nameMatchesAnySql(trimTextSql(vendor.name), [name])} OR ${textArraySomeSql(vendor.aliases, (value) => nameMatchesAnySql(trimTextSql(value), [name]))})`;

export const vendorPair = (left: string, right: string): [string, string] =>
  left < right
    ? [`vendor:${left}`, `vendor:${right}`]
    : [`vendor:${right}`, `vendor:${left}`];

export async function readVendorPairDecisions(db: RepositoryQueryInput) {
  const rows = await repositoryQueries(db)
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

export async function readDistinctVendorPairs(db: RepositoryQueryInput) {
  return new Set(
    [...(await readVendorPairDecisions(db))].flatMap(([key, row]) =>
      row.kind === "distinct" ? [key] : [],
    ),
  );
}
