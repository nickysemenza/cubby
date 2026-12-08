import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, parseEntityId } from "@cubby/schemas/identifiers";
import {
  statementDecisionInput,
  type StatementDecisionInput,
  type StatementDecisionOut,
} from "@cubby/schemas/statement-decision";
import { and, eq, isNull, ne, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { recordKey } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialTransaction,
  financialTransactionAllocation,
  sourceTransactionRecord,
  transactionImport,
} from "~/server/db/schema";
import { bankTransactionWrites } from "~/server/domains/financial-transaction/repo/bank-event";
import { updateBankTransactions } from "~/server/domains/financial-transaction/repo/bank-mutations";
import { sourceOccurrenceReview } from "~/server/domains/transaction-import/policy/source-occurrence-review";
import { createAppError } from "~/server/errors/app-error";
import {
  householdWrite,
  decide,
  changed,
  merge,
  reconcileNow,
  resolveForRead,
} from "~/server/kernel/api";
import {
  type DecisionInput,
  type Outcome,
  recordSubject,
} from "~/server/kernel/declare";
import { jsonSnapshot } from "~/server/lib/canonical-json";

const gapsOf = (outcomes: readonly Outcome[]) =>
  outcomes.flatMap((outcome) =>
    outcome.error ? [outcome.error] : outcome.gaps.map((gap) => gap.input),
  );

/** The bank acceptance slot grants first creation. Bulk authority is pinned to the reviewed head and account. */
export function statementAcceptance(
  occurrenceId: string,
  value: DecisionInput["value"] = true,
): DecisionInput {
  return {
    channel: "assignment",
    kind: "set",
    subject: `bank:${occurrenceId}`,
    field: "accept",
    value,
    scopes: [{ kind: "bankEvent", key: occurrenceId }],
  };
}

/** A member's apply, attach or book is a set of durable decisions about current evidence. */
export async function decideStatement(
  db: Database,
  actor: ActorContext,
  raw: StatementDecisionInput,
): Promise<StatementDecisionOut> {
  const input = statementDecisionInput.parse(raw);
  // oxlint-disable-next-line complexity -- rejection, reviewed attachment and booking share one atomic money command.
  return householdWrite(db, async (tx) => {
    const q = repositoryQueries(tx);
    const [observation] = await q
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.shortcode, input.observationId));
    const [occurrence] = observation
      ? await q
          .select()
          .from(sourceTransactionRecord)
          .where(eq(sourceTransactionRecord.id, observation.eventId))
      : [];
    if (!observation || !occurrence || occurrence.retiredAt)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The source observation has no live occurrence to apply.",
      );
    if (occurrence.currentObservationId !== observation.id)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        sourceOccurrenceReview(
          occurrence,
          await q
            .select()
            .from(sourceTransactionRecord)
            .where(eq(sourceTransactionRecord.eventId, occurrence.id)),
          observation,
        ),
      );
    const scope = { kind: "bankEvent", key: occurrence.id };
    const subject = `bank:${occurrence.id}`;
    if (input.application.action === "reject") {
      const [owner] = await q
        .select()
        .from(recordKey)
        .where(
          and(
            eq(recordKey.scopeKind, scope.kind),
            eq(recordKey.scopeKey, scope.key),
            eq(recordKey.entity, "financialTransaction"),
            isNull(recordKey.mergedAt),
          ),
        );
      const recorded = owner ? await resolveForRead(tx, owner.entityId) : null;
      const slices = recorded
        ? await q
            .select()
            .from(financialTransactionAllocation)
            .where(
              and(
                eq(
                  financialTransactionAllocation.transactionId,
                  parseEntityId("financialTransaction", recorded.id),
                ),
                isNull(financialTransactionAllocation.deletedAt),
              ),
            )
        : [];
      const decisions: DecisionInput[] = [
        { channel: "rejection", kind: "reject", subject, scopes: [scope] },
      ];
      const [transaction] = recorded
        ? await q
            .select()
            .from(financialTransaction)
            .where(
              eq(
                financialTransaction.id,
                parseEntityId("financialTransaction", recorded.id),
              ),
            )
        : [];
      // Another statement row attached to the transaction keeps it: rejecting
      // this row withdraws only this row's evidence.
      const [attached, coOwned] = recorded
        ? await Promise.all([
            q
              .select({ id: sourceTransactionRecord.id })
              .from(sourceTransactionRecord)
              .where(
                and(
                  eq(
                    sourceTransactionRecord.acceptedTransactionId,
                    parseEntityId("financialTransaction", recorded.id),
                  ),
                  eq(
                    sourceTransactionRecord.id,
                    sourceTransactionRecord.eventId,
                  ),
                  ne(sourceTransactionRecord.id, occurrence.id),
                  isNull(sourceTransactionRecord.retiredAt),
                  isNull(sourceTransactionRecord.withdrawnAt),
                  isNull(sourceTransactionRecord.supersededByEventId),
                ),
              ),
            q
              .select({ key: recordKey.scopeKey })
              .from(recordKey)
              .where(
                and(
                  eq(recordKey.scopeKind, scope.kind),
                  eq(recordKey.entity, "financialTransaction"),
                  eq(recordKey.entityId, recorded.id),
                  ne(recordKey.scopeKey, scope.key),
                  isNull(recordKey.mergedAt),
                ),
              ),
          ])
        : [[], []];
      const removable =
        recorded &&
        owner?.minted &&
        !owner.mergedAt &&
        !attached.length &&
        !coOwned.length &&
        !slices.length &&
        !transaction?.ledgerTransferId;
      if (removable)
        decisions.push({
          channel: "rejection",
          kind: "reject",
          subject: recordSubject("financialTransaction", recorded.id),
        });
      await decide(tx, actor, decisions);
      await reconcileNow(tx, [scope], { revive: actor });
      return {
        status: "rejected",
        transactionId: recorded
          ? parseShortcodeFor("financialTransaction", recorded.shortcode)
          : null,
        gaps:
          recorded && !removable
            ? [
                "Accepted spending or transfer evidence is retained. Review its records before changing the ledger.",
              ]
            : [],
      };
    }
    const assignments: DecisionInput[] = [];
    if (input.accountId)
      assignments.push({
        channel: "assignment",
        kind: "set",
        subject,
        field: "accountId",
        value: input.accountId,
        scopes: [scope],
      });
    if (input.application.kindOverride)
      assignments.push({
        channel: "assignment",
        kind: "set",
        subject,
        field: "kind",
        value: input.application.kindOverride,
        scopes: [scope],
      });
    // The member's explicit acceptance covers the transaction it creates,
    // also on a scope whose accepted baseline holds automatic changes.
    if (["create", "book", "void"].includes(input.application.action))
      assignments.push(statementAcceptance(occurrence.id));
    await decide(tx, actor, assignments);
    if (
      input.application.action === "attach" ||
      input.application.action === "supersede"
    ) {
      const target = input.application.transactionId
        ? await resolveForRead(tx, input.application.transactionId)
        : null;
      if (!target || target.entity !== "financialTransaction")
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "The reviewed financial transaction is not live.",
        );
      const [existing] = await q
        .select()
        .from(recordKey)
        .where(
          and(
            eq(recordKey.scopeKind, scope.kind),
            eq(recordKey.scopeKey, scope.key),
            eq(recordKey.entity, "financialTransaction"),
            isNull(recordKey.mergedAt),
          ),
        );
      if (!existing) {
        await decide(tx, actor, [
          {
            channel: "assignment",
            kind: "set",
            subject,
            field: "transactionAttachment",
            value: { observationId: observation.id, transactionId: target.id },
            scopes: [scope],
          },
        ]);
        await q
          .update(sourceTransactionRecord)
          .set({
            acceptedTransactionId: parseEntityId(
              "financialTransaction",
              target.id,
            ),
          })
          .where(eq(sourceTransactionRecord.id, occurrence.id));
        await changed(tx, {
          table: sourceTransactionRecord,
          ids: [occurrence.id],
          columns: ["acceptedTransactionId"],
        });
      }
    }
    const bank = await reconcileNow(tx, [scope], { revive: actor });
    const [owned] = await q
      .select()
      .from(recordKey)
      .where(
        and(
          eq(recordKey.scopeKind, scope.kind),
          eq(recordKey.scopeKey, scope.key),
          eq(recordKey.entity, "financialTransaction"),
          isNull(recordKey.mergedAt),
        ),
      );
    let identity = owned ? await resolveForRead(tx, owned.entityId) : null;
    if (!identity)
      return { status: "waiting", transactionId: null, gaps: gapsOf(bank) };
    let id = parseEntityId("financialTransaction", identity.id);
    const action = input.application.action;
    const attaching = action === "attach" || action === "supersede";
    let targetId = id;
    if (attaching) {
      if (!input.application.transactionId)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Attach needs the reviewed financial transaction.",
        );
      const target = await resolveForRead(tx, input.application.transactionId);
      if (!target || target.entity !== "financialTransaction")
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "The reviewed financial transaction is not live.",
        );
      targetId = parseEntityId("financialTransaction", target.id);
    }
    // A transaction this scope only attached never derived the observation's
    // values, so the member's fields project from the observation itself, as
    // bankEvent derives them for a transaction it records.
    const attached = owned!.naturalKey.startsWith("accepted:");
    const fields = attaching || attached ? input.application.fields : [];
    const [source] = fields.length
      ? await q
          .select()
          .from(financialTransaction)
          .where(eq(financialTransaction.id, id))
      : [];
    if (fields.length && !source)
      throw new Error("The bank event has no financial transaction");
    const values: Partial<typeof financialTransaction.$inferInsert> = {};
    if (source && fields.includes("amount"))
      values.amount = attached ? observation.amount : source.amount;
    if (source && fields.includes("status"))
      values.status = attached
        ? (observation.providerStatus ?? source.status)
        : source.status;
    if (fields.includes("postedDate")) {
      const [batch] = await q
        .select({ dateKind: transactionImport.dateKind })
        .from(transactionImport)
        .where(eq(transactionImport.id, observation.batchId));
      if (batch?.dateKind === "posted")
        values.postedDate = observation.statementDate;
    }
    if (attaching && input.application.kindOverride)
      values.kind = input.application.kindOverride;
    if (values.amount !== undefined) {
      const slices = await q
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, targetId),
            isNull(financialTransactionAllocation.deletedAt),
          ),
        );
      if (
        slices.length &&
        slices.reduce((sum, slice) => sum + slice.amountMinor, 0n) !==
          values.amount
      )
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Reconcile the target's allocation split before changing its movement.",
        );
    }
    if (Object.keys(values).length)
      await updateBankTransactions(tx, [{ id: targetId, values }], actor);
    if (id !== targetId) {
      await decide(tx, actor, [
        {
          channel: "identity",
          kind: "same",
          subject: recordSubject("financialTransaction", id),
          field: recordSubject("financialTransaction", targetId),
        },
      ]);
      const result = await merge(tx, {
        target: bankTransactionWrites,
        a: id,
        b: targetId,
        basis: "decision",
        actor,
      });
      if (!result.merged)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `The reviewed bank events could not be attached: ${result.reason}`,
        );
      identity = await resolveForRead(tx, id);
      id = parseEntityId("financialTransaction", identity!.id);
    }
    if (action === "void")
      await updateBankTransactions(
        tx,
        [{ id, values: { status: "void" } }],
        actor,
      );
    await q
      .update(sourceTransactionRecord)
      .set({
        acceptedTransactionId: id,
        accountId: sql`COALESCE(${sourceTransactionRecord.accountId}, (SELECT "accountId" FROM "FinancialTransaction" WHERE id = ${id}))`,
      })
      .where(eq(sourceTransactionRecord.id, occurrence.id));
    await changed(tx, {
      table: sourceTransactionRecord,
      ids: [occurrence.id],
      columns: ["acceptedTransactionId"],
    });
    const purchaseScope = { kind: "purchaseEvent", key: id };
    const booking: DecisionInput[] = [];
    for (const [field, value] of Object.entries(
      input.application.booking ?? {},
    )) {
      if (value !== undefined)
        booking.push({
          channel: "assignment",
          kind: value === null ? "none" : "set",
          subject: `purchaseEvent:${id}`,
          field: field === "reviewedVendorName" ? "vendorName" : field,
          value: jsonSnapshot.parse(value),
          scopes: [purchaseScope],
        });
    }
    if (action === "book")
      booking.push({
        channel: "assignment",
        kind: "set",
        subject: `purchaseEvent:${id}`,
        field: "book",
        value: true,
        scopes: [purchaseScope],
      });
    for (const code of input.application.rejectedCandidateIds) {
      const other = await resolveForRead(tx, code);
      if (other?.entity === "financialTransaction" && other.id !== id)
        booking.push({
          channel: "identity",
          kind: "distinct",
          subject: recordSubject("financialTransaction", id),
          field: recordSubject("financialTransaction", other.id),
          scopes: [scope],
        });
    }
    await decide(tx, actor, booking);
    const settled = await reconcileNow(tx, [purchaseScope], { revive: actor });
    return {
      status: settled.some((outcome) => outcome.gaps.length || outcome.error)
        ? "waiting"
        : "applied",
      transactionId: parseShortcodeFor(
        "financialTransaction",
        identity!.shortcode,
      ),
      gaps: gapsOf(settled),
    };
  });
}
