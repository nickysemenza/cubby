import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { gapWorkClass } from "@cubby/schemas/kernel/stage";
import { workExecutor } from "@cubby/schemas/work-queue";
import { sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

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
import {
  workAcceptedOrderOwnersFor,
  workPurchaseTenderOwners,
} from "~/server/domains/purchase/repo/work-owners";
import { workRecordAuthority } from "~/server/domains/work/repo/record-owners";
import {
  selectWorkCandidates,
  type WorkCte,
  type WorkScope,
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
    memberPartyId: string | null,
    cause?: WorkScope["cause"],
    options?: {
      record?: { entity: string; shortcode: string };
      workClass?: "agent_work";
    },
  ) => Promise<SQL>,
  listCauses: NonNullable<WorkSource["listCauses"]>,
): WorkSource => ({
  id: "kernel-gap",
  entity: null,
  mixedRecordSource: true,
  family: "reconciliation",
  executor: "dynamic",
  executors: ["agent", "external"],
  listCauses,
  link: { kind: "record" },
  reasons: [
    { key: agent, label: "Reconciler investigation" },
    { key: waiting, label: "Reconciler evidence wait" },
  ],
  candidates: async (db, scope) => {
    // Record machinery already shows these same gaps on record detail views;
    // Member-session eligibility and completion checks still read them here.
    if (
      (scope.record && !scope.memberWorkOnly) ||
      scope.view === "human" ||
      scope.view === "problems"
    )
      return null;
    const records = await readRecords(
      scope.memberPartyId ?? null,
      scope.cause,
      scope.record
        ? {
            record: { entity: scope.record.entity, shortcode: scope.record.id },
            workClass: "agent_work",
          }
        : undefined,
    );
    const entity = sql`kernel_gap.entity`;
    const id = sql`kernel_gap.id`;
    const workClass = sql`kernel_gap.gap->>'workClass'`;
    const gapIsWaiting = sql`(${workClass}) = ${gapWorkClass.enum.evidence_wait}`;
    const facts = workRecordFacts(entity, id);
    const kernelRecords: WorkCte = {
      name: "kernel_work_records",
      sql: records,
    };
    const acceptedOwnersCte = "kernel_gap_accepted_order_owners";
    const { owners, shared } = workRecordAuthority(
      entity,
      id,
      acceptedOwnersCte,
    );
    const acceptedOwners = workAcceptedOrderOwnersFor(
      sql`
      SELECT k.id FROM kernel_work_records k WHERE k.entity = ${entitySchema.enum.purchase}
      UNION ALL
      SELECT e."purchaseId" FROM kernel_work_records k
      JOIN "Expense" e ON e.id = k.id AND ${notDeleted("e")}
      WHERE k.entity = ${entitySchema.enum.expense}
      UNION ALL
      SELECT a."entityId" FROM kernel_work_records k
      JOIN "EntityAttachment" a ON a."imageId" = k.id AND ${notDeleted("a")}
      WHERE k.entity = ${entitySchema.enum.image} AND a."entityKind" = ${entitySchema.enum.purchase}
    `,
      acceptedOwnersCte,
    );
    return {
      ctes: [kernelRecords, acceptedOwners],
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
          owners: sql`authority.owners`,
          shared: sql`CASE WHEN kernel_gap."scopeKind" = ${"shipmentPacket"} THEN false ELSE ${shared} END`,
          ...facts,
          date: sql`coalesce(${facts.date}, ${householdDaySql(sql`kernel_gap.since::timestamp`)})`,
          cause: sql`jsonb_build_object(
          'reconciler', kernel_gap."scopeKind", 'gapKind', kernel_gap.gap->>'kind',
          'workClass', ${workClass}, 'holdKind', NULL, 'since', kernel_gap.since
        )`,
        },
      ).from(sql`kernel_work_records kernel_gap`).crossJoinLateral(sql`(
          SELECT CASE WHEN kernel_gap."scopeKind" = 'shipmentPacket'
            THEN ARRAY[split_part(kernel_gap."scopeKey", ':', 4)::uuid]
            WHEN ${shared} THEN ARRAY[]::uuid[]
            WHEN ${entity} = ${entitySchema.enum.purchase} AND kernel_gap."scopeKind" = 'purchaseEvent'
              THEN ARRAY(SELECT DISTINCT owner FROM unnest(${owners} || ${workPurchaseTenderOwners(id)}) owner)
            WHEN ${entity} = ${entitySchema.enum.expense} AND kernel_gap."scopeKind" = 'purchaseEvent'
              THEN ARRAY(
                SELECT DISTINCT owner FROM (
                  SELECT unnest(${owners}) AS owner
                  UNION ALL
                  SELECT unnest(${workPurchaseTenderOwners(sql`e."purchaseId"`)})
                  FROM "Expense" e WHERE e.id = ${id} AND ${notDeleted("e")} AND e."purchaseId" IS NOT NULL
                ) purchase_expense_owners
              )
            ELSE ${owners} END AS owners
          OFFSET 0
        ) authority`),
    };
  },
});
