import type { Entity } from "@cubby/schemas/entity";
import { gapWorkClass } from "@cubby/schemas/kernel/stage";
import { workExecutor } from "@cubby/schemas/work-queue";
import { sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import {
  expense,
  email,
  financialTransaction,
  purchase,
  run,
} from "~/server/db/schema";
import { financialTransactionWorkFacts } from "~/server/domains/financial-transaction/repo/work-facts";
import { workAcceptedOrderOwners } from "~/server/domains/purchase/repo/work-owners";
import { workRecordAuthority } from "~/server/domains/work/repo/record-owners";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

type RecordFacts = { amount: SQL; date: SQL };
const transactionFacts = financialTransactionWorkFacts();
const recordFacts = {
  run: {
    table: sql`${run}`,
    amount: sql`NULL::double precision`,
    date: householdDaySql(sql`"Run"."startedAt"`),
  },
  purchase: {
    table: sql`${purchase}`,
    amount: sql`(SELECT (sum(e."costMinor") / 100.0)::double precision FROM "Expense" e
      WHERE e."purchaseId" = "Purchase".id AND ${notDeleted(alias(expense, "e"))})`,
    date: sql`"Purchase"."date"`,
  },
  expense: {
    table: sql`${expense}`,
    amount: sql`("Expense"."costMinor"::float8 / 100)`,
    date: sql`"Expense"."date"`,
  },
  financialTransaction: {
    table: sql`${financialTransaction}`,
    ...transactionFacts,
    amount: sql`(${transactionFacts.amount})::double precision`,
  },
  email: {
    table: sql`${email}`,
    amount: sql`NULL::double precision`,
    date: householdDaySql(sql`"Email"."receivedAt"`),
  },
} satisfies Partial<Record<Entity, RecordFacts & { table: SQL }>>;

/** Variable-record sources retain the named record's own facts. */
export const workRecordFacts = (kind: SQL, id: SQL) => {
  const pick = (fact: keyof RecordFacts) =>
    sql`CASE ${kind} ${sql.join(
      Object.entries(recordFacts).map(
        ([entity, facts]) =>
          sql`WHEN ${entity} THEN (SELECT (${facts[fact]}) FROM ${facts.table} WHERE ${facts.table}.id = ${id})`,
      ),
      sql` `,
    )} END`;
  return { amount: pick("amount"), date: pick("date") };
};

/** Static record sources already select from the fact's owning table. */
export const workRecordFactsFor = (entity: Entity): RecordFacts => {
  const facts = Object.entries(recordFacts).find(
    ([key]) => key === entity,
  )?.[1];
  return {
    amount: facts?.amount ?? sql`NULL::double precision`,
    date: facts?.date ?? sql`NULL::date`,
  };
};

/** Explicit domains, with request-local evidence shared only by this read. */
const agent = "kernel:agent-work";
const waiting = "kernel:evidence-wait";

export const kernelGapWorkSource = (
  readRecords: (
    db: Database,
    memberPartyId: string | null,
    workClass?: "agent_work" | "evidence_wait",
  ) => Promise<{ records: SQL; incomplete: boolean }>,
): WorkSource => ({
  id: "kernel-gap",
  entity: null,
  family: "reconciliation",
  executor: "dynamic",
  link: { kind: "record" },
  reasons: [
    { key: agent, label: "Reconciler investigation" },
    { key: waiting, label: "Reconciler evidence wait" },
  ],
  candidates: async (db, scope) => {
    // Record machinery already shows these same gaps.
    if (scope.record || scope.view === "human" || scope.view === "problems")
      return null;
    const workClassFilter =
      scope.view === "agent"
        ? gapWorkClass.enum.agent_work
        : scope.view === "external"
          ? gapWorkClass.enum.evidence_wait
          : undefined;
    const { records, incomplete } = await readRecords(
      db,
      scope.memberPartyId ?? null,
      workClassFilter,
    );
    const entity = sql`kernel_gap.entity`;
    const id = sql`kernel_gap.id`;
    const workClass = sql`kernel_gap.gap->>'workClass'`;
    const gapIsWaiting = sql`(${workClass}) = ${gapWorkClass.enum.evidence_wait}`;
    const facts = workRecordFacts(entity, id);
    return {
      ctes: [workAcceptedOrderOwners],
      inputCoverage: incomplete
        ? {
            executor: workExecutor.enum.external,
            message:
              "The queue includes the first 100 metered Ask waits. Its totals cover the displayed selection.",
          }
        : undefined,
      query: selectWorkCandidates(
        db,
        { id: "kernel-gap", family: "reconciliation", executor: "dynamic" },
        {
          entity,
          id: sql`kernel_gap.shortcode`,
          key: sql`'kernel-gap:' || kernel_gap.cluster || ':' || kernel_gap.shortcode`,
          name: sql`kernel_gap.shortcode`,
          reason: sql`kernel_gap."firstGap"`,
          reasonKeys: sql`ARRAY[CASE WHEN ${gapIsWaiting} THEN ${waiting} ELSE ${agent} END]`,
          executor: sql`CASE WHEN ${gapIsWaiting} THEN ${workExecutor.enum.external} ELSE ${workExecutor.enum.agent} END`,
          ...workRecordAuthority(entity, id),
          ...facts,
          date: sql`coalesce(${facts.date}, ${householdDaySql(sql`kernel_gap.since::timestamp`)})`,
          cause: sql`jsonb_build_object(
          'reconciler', kernel_gap."scopeKind", 'gapKind', kernel_gap.gap->>'kind',
          'workClass', ${workClass}, 'holdKind', NULL, 'since', kernel_gap.since
        )`,
        },
      ).from(sql`(${records}) kernel_gap`),
    };
  },
});
