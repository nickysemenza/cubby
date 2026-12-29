import type { RunId } from "@cubby/schemas/identifiers";
import {
  mailOutcomeSnapshot,
  type MailOutcomeSnapshot,
} from "@cubby/schemas/mail-import-outcome";
import { runTargetOutcomeReceipt } from "@cubby/schemas/run-fields";
import {
  mailImportOutcome,
  type SuggestionProducer,
} from "@cubby/schemas/suggestion";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  type decision,
  expense,
  purchase,
  runOperation,
  vendor,
} from "~/server/db/schema";

/** Freeze every Purchase reached by this Email commit, including credits and unknown costs. */
export async function importedMailJudgment(
  db: Database,
  purchaseIds: NonNullable<typeof expense.$inferSelect.purchaseId>[],
) {
  const lines = await getDb(db)
    .select({ name: expense.name, cost: expenseCostDollarsSql() })
    .from(expense)
    .where(and(inArray(expense.purchaseId, purchaseIds), notDeleted(expense)))
    .orderBy(expense.name, expenseCostDollarsSql());
  return mailImportOutcome.parse({
    kind: "imported",
    lines,
    total: lines.some((line) => line.cost !== null)
      ? lines.reduce(
          (cents, line) => cents + Math.round((line.cost ?? 0) * 100),
          0,
        ) / 100
      : null,
  });
}

/** Database UUIDs change on replay; order/vendor evidence names the linked target. */
export async function linkedMailJudgment(
  db: Database,
  input: {
    purchaseIds: NonNullable<typeof expense.$inferSelect.purchaseId>[];
    event: string;
  },
) {
  const purchases = input.purchaseIds.length
    ? await getDb(db)
        .select({ orderId: purchase.orderId, vendor: vendor.name })
        .from(purchase)
        .leftJoin(vendor, eq(vendor.id, purchase.vendorId))
        .where(
          and(inArray(purchase.id, input.purchaseIds), notDeleted(purchase)),
        )
        .orderBy(vendor.name, purchase.orderId)
    : [];
  return mailImportOutcome.parse({
    kind: "linked",
    event: input.event,
    purchases,
  });
}

/**
 * The frozen result stored on the Email's `target_outcome`. Run-level usage can
 * arrive asynchronously or name an earlier turn, so only a model receipt
 * causally bound to this settlement could fill producer.model.
 */
export async function mailOutcomeSnapshotFor(input: {
  runId: RunId;
  checksum: string;
  judgment: z.infer<typeof mailImportOutcome>;
  purchaserGroup?: MailOutcomeSnapshot["purchaserGroup"];
  ruleRevision?: string;
  createdAt: Date;
}): Promise<MailOutcomeSnapshot> {
  const producer: SuggestionProducer = {
    kind: input.ruleRevision ? "rule" : "agent",
    model: null,
    revision: input.ruleRevision ?? null,
    runId: input.runId,
    evaluationId: null,
  };
  return mailOutcomeSnapshot.parse({
    id: crypto.randomUUID(),
    judgment: input.judgment,
    purchaserGroup: input.purchaserGroup,
    producer,
    checksum: input.checksum,
    fingerprint: await sha256Hex(
      JSON.stringify({ checksum: input.checksum, judgment: input.judgment }),
    ),
    createdAt: input.createdAt.toISOString(),
  });
}

/** A `target_outcome` carrying a frozen result. */
export const storedMailOutcome = z.object({ mailOutcome: mailOutcomeSnapshot });

const isMailOutcome = sql`${runOperation.kind} = ${"target_outcome"} AND ${runOperation.hasMailOutcome} = true`;

export const mailOutcomeOfEmailSql = (emailId: string): SQL =>
  sql`${isMailOutcome} AND ${runOperation.targetEntityId} = ${emailId}::uuid`;

export const mailOutcomeByHandleSql = (id: string): SQL =>
  sql`${isMailOutcome} AND (${runOperation.result} #>> '{mailOutcome,id}') = ${id}`;

export async function writeMailOutcomeReceipt(
  db: Database,
  input: {
    emailId: string;
    runId: RunId;
    workKey: string;
    checksum: string;
    status: "completed" | "unsettled";
    classification?: string;
    detail: string;
    mailOutcome?: MailOutcomeSnapshot;
    handoff?: true;
    now: Date;
  },
) {
  const {
    emailId,
    runId,
    workKey,
    checksum,
    status,
    classification,
    detail,
    mailOutcome,
    handoff,
    now,
  } = input;
  const fingerprint = await sha256Hex(
    JSON.stringify({
      emailId,
      checksum: checksum,
      status: status,
      classification: classification ?? null,
      detail: detail,
      // A distinct result is another retained outcome; a retry replays.
      outcome: mailOutcome?.fingerprint ?? "bank-payment-notice-handoff",
    }),
  );
  const [recorded] = await getDb(db)
    .insert(runOperation)
    .values({
      runId: runId,
      operationId: `mail-outcome:${emailId}:${fingerprint}`,
      kind: "target_outcome",
      state: "completed",
      inputFingerprint: fingerprint,
      startedAt: now,
      completedAt: now,
      result: {
        ...(mailOutcome ? { mailOutcome } : {}),
        ...runTargetOutcomeReceipt.parse({
          target: {
            entityKind: "email",
            entityId: emailId,
            workKey: workKey,
            state:
              status === "completed" || handoff ? "completed" : "unresolved",
            outcome:
              status === "completed" || handoff ? "verified" : "ambiguous",
            warning: status === "unsettled" ? detail : null,
            diff: null,
            completedAt: now.toISOString(),
            targetFingerprint: checksum,
          },
        }),
      },
    })
    .onConflictDoNothing({
      target: [runOperation.runId, runOperation.operationId],
    })
    .returning({ id: runOperation.id });
  return recorded?.id;
}

/** An Email's import outcome, decided outside its Runs. */
export function outcomeDecision(
  mail: { emailId: string; checksum: string },
  by: Pick<typeof decision.$inferInsert, "actorKind" | "actorId">,
  judgment: z.input<typeof mailImportOutcome>,
) {
  const field = `outcome:${mail.checksum}`;
  return {
    channel: "assignment" as const,
    kind: "set" as const,
    subject: `email:${mail.emailId}`,
    slot: field,
    field,
    value: mailImportOutcome.parse(judgment),
    ...by,
  };
}
