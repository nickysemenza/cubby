import type { ActorContext } from "@cubby/schemas/context";
import type { SourceTransactionRecordId } from "@cubby/schemas/identifiers";
import {
  sourceOccurrenceIdentityKind,
  type SourceIdentityResolution,
} from "@cubby/schemas/source-occurrence-fields";
import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { DrizzleTransaction } from "~/server/db";
import { sourceHistoricalTransactionRows } from "~/server/db/computed/source-occurrence-history-sql";
import { databaseForTransaction, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { transactionImportRecord } from "~/server/db/retained-tables";
import {
  financialAccount,
  financialEvidenceAlias,
  financialTransaction,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { financialEvidenceAmountMinor } from "~/server/domains/financial-transaction/repo/financial-evidence";
import { transactionDollars } from "~/server/domains/financial-transaction/repo/transaction-money";
import {
  checkLockedIdentity,
  selectIdentityOwner,
  type SourceIdentityLoaded,
  type SourceIdentityPlan,
} from "~/server/domains/transaction-import/policy/source-identity-plan";
import { providerIdentityClaims } from "~/server/domains/transaction-import/policy/source-transaction-record-identity";
import { constraintViolation } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { changed } from "~/server/kernel/api";
import { enterHouseholdGate } from "~/server/kernel/gate";

import { auditEvidenceRows } from "./intake-audit";
import { dirtySourceOccurrences } from "./source-event-dirty";

const sameSet = (left: readonly string[], right: readonly string[]) =>
  JSON.stringify([...new Set(left)].sort()) ===
  JSON.stringify([...new Set(right)].sort());

// oxlint-disable-next-line complexity -- Ordered locks fence the distinct reviewed closure checks.
export async function lockAndLoadSourceIdentity(
  tx: DrizzleTransaction,
  observationId: SourceTransactionRecordId,
  input: SourceIdentityResolution,
): Promise<SourceIdentityLoaded> {
  const db = unwrapDb(tx);
  const [initial] = await db
    .select()
    .from(sourceTransactionRecord)
    .where(eq(sourceTransactionRecord.id, observationId));
  if (!initial || initial.deletedAt)
    return constraintViolation(
      "The reviewed source observation is no longer live.",
    );
  await enterHouseholdGate(tx);
  const initialOwners = await db
    .select()
    .from(sourceTransactionRecord)
    .where(
      or(
        eq(sourceTransactionRecord.id, initial.eventId),
        input.decision === "assign"
          ? eq(sourceTransactionRecord.shortcode, input.eventId)
          : undefined,
      ) ?? sql`false`,
    );
  const [chosenTransaction] =
    input.decision === "accept_existing"
      ? await db
          .select()
          .from(financialTransaction)
          .where(eq(financialTransaction.shortcode, input.transactionId))
          .then((rows) => rows.map(transactionDollars))
      : [];
  await enterHouseholdGate(tx);
  const owners = initialOwners.length
    ? await db
        .select()
        .from(sourceTransactionRecord)
        .where(
          inArray(
            sourceTransactionRecord.id,
            initialOwners.map((owner) => owner.id),
          ),
        )
        .orderBy(asc(sourceTransactionRecord.id))
        .for("update")
    : [];
  const [lockedObservation] = await db
    .select()
    .from(sourceTransactionRecord)
    .where(eq(sourceTransactionRecord.id, observationId))
    .for("update");
  const { observation, originalOwner } = checkLockedIdentity(
    input,
    initial,
    initialOwners,
    owners,
    lockedObservation,
  );
  const [priorAccepted] = originalOwner.acceptedTransactionId
    ? await db
        .select({ code: financialTransaction.shortcode })
        .from(financialTransaction)
        .where(eq(financialTransaction.id, originalOwner.acceptedTransactionId))
    : [];
  const owner = selectIdentityOwner(
    input,
    observation,
    originalOwner,
    owners,
    priorAccepted?.code ?? null,
  );
  const [account] = await db
    .select()
    .from(financialAccount)
    .where(
      and(
        eq(financialAccount.shortcode, input.accountId),
        notDeleted(financialAccount),
      ),
    )
    .for("key share");
  if (!account)
    return constraintViolation(
      "The reviewed source account is no longer live.",
    );
  const financialJudgment =
    input.judgment.disposition === "open"
      ? {
          disposition: "open" as const,
          dispositionReason: null,
          dispositionNote: null,
        }
      : input.judgment;
  if (originalOwner.withdrawnAt && input.decision !== "assign") {
    const positive = await db.execute(
      sql`SELECT 1 FROM ${transactionImportRecord} member
      JOIN "TransactionImport" collection ON collection.id=member."importId" AND ${notDeleted("collection")}
      WHERE member."statementRowId"=${observation.id}::uuid AND collection."observedAt">${originalOwner.withdrawnAt} LIMIT 1`,
      "objects",
    );
    if (!positive.length)
      return constraintViolation(
        "A confirmed withdrawal needs retained positive source evidence from after its proof before reappearance can be confirmed.",
      );
  }
  if (!owner)
    return constraintViolation("The reviewed target owner is missing.");
  if (originalOwner.disposition !== input.expectedDisposition)
    return constraintViolation("The source disposition changed after review.");
  if (
    input.decision === "assign" &&
    (originalOwner.accountId !== owner.accountId ||
      originalOwner.disposition !== owner.disposition ||
      originalOwner.dispositionReason !== owner.dispositionReason ||
      originalOwner.dispositionNote !== owner.dispositionNote ||
      owner.accountId !== account.id ||
      financialJudgment.disposition !== owner.disposition ||
      financialJudgment.dispositionReason !== owner.dispositionReason ||
      financialJudgment.dispositionNote !== owner.dispositionNote ||
      originalOwner.withdrawnAt ||
      originalOwner.replacementObservationId ||
      (originalOwner.acceptedTransactionId &&
        owner.acceptedTransactionId &&
        originalOwner.acceptedTransactionId !== owner.acceptedTransactionId))
  )
    return constraintViolation(
      "Resolve conflicting account, ignore, lifecycle or accepted transaction judgments before consolidation.",
    );
  // Ordered owner locks and versions fence the complete closure against serializable intake.
  const closure = await db
    .select()
    .from(sourceTransactionRecord)
    .where(eq(sourceTransactionRecord.eventId, originalOwner.id))
    .orderBy(sourceTransactionRecord.id)
    .for("update");
  const [head] = owner.currentObservationId
    ? await db
        .select()
        .from(sourceTransactionRecord)
        .where(eq(sourceTransactionRecord.id, owner.currentObservationId))
        .for("update")
    : [];
  if (input.decision === "assign") {
    if (
      !head ||
      head.deletedAt ||
      closure.some((record) => {
        const claims = providerIdentityClaims(
          z.json().parse(record.providerData),
        );
        return (
          claims.malformed ||
          record.amount !== head.amount ||
          record.deletedAt ||
          (record.providerAccountId !== null &&
            record.providerAccountId !== head.providerAccountId) ||
          (record.providerTransactionId !== null &&
            record.providerTransactionId !== head.providerTransactionId) ||
          claims.accounts.some((id) => id !== head.providerAccountId) ||
          claims.providerIds.some((id) => id !== head.providerTransactionId)
        );
      })
    )
      return constraintViolation(
        "Consolidation needs equal amounts, compatible provider identity and live evidence across the complete closure.",
      );
    const replacements = await db
      .select({ id: sourceTransactionRecord.id })
      .from(sourceTransactionRecord)
      .where(
        and(
          eq(sourceTransactionRecord.supersededByEventId, originalOwner.id),
          isNotNull(sourceTransactionRecord.replacementObservationId),
        ),
      );
    if (replacements.length)
      return constraintViolation(
        "Another owner names an exact replacement in this closure; resolve that replacement before consolidation.",
      );
  }
  const history = await db.execute<{ id: string; code: string }>(
    sql`
    SELECT * FROM (${sourceHistoricalTransactionRows(
      sql`${observation.id}::uuid`,
      uuidArrayParam(owners.map((item) => item.id)),
    )}) history ORDER BY history.id`,
    "objects",
  );
  if (
    !sameSet(
      history.map((item) => item.code),
      input.historicalTransactionIds,
    )
  )
    return constraintViolation(
      "Historical transaction evidence changed. Review every retained live binding before resolving source identity.",
    );
  const targetId =
    input.decision === "accept_existing"
      ? chosenTransaction?.id
      : input.decision === "assign"
        ? (owner.acceptedTransactionId ?? originalOwner.acceptedTransactionId)
        : null;
  const [target] = targetId
    ? await db
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, targetId))
        .for("update")
        .then((rows) => rows.map(transactionDollars))
    : [];
  if (
    targetId &&
    (!target ||
      target.deletedAt ||
      target.status === "void" ||
      target.accountId !== account.id ||
      financialEvidenceAmountMinor(target.amount) !== observation.amount ||
      (input.decision === "assign" &&
        (!head || head.amount !== financialEvidenceAmountMinor(target.amount))))
  )
    return constraintViolation(
      "The chosen transaction must be live and match the exact reviewed source account and amount.",
    );
  if (input.decision === "accept_existing" && !target)
    return constraintViolation("The chosen transaction is no longer live.");
  if (input.decision === "assign") {
    const conflicts = await db.execute(
      sql`
      SELECT 1 FROM "FinancialEvidenceAlias" evidence
      JOIN "FinancialEvidenceAlias" binding ON binding.source=evidence.source AND binding.value=evidence.value AND ${notDeleted("binding")}
      JOIN "FinancialTransaction" money ON money.id=binding."historicalTransactionId" AND ${notDeleted("money")}
      WHERE evidence."eventId" IN (${originalOwner.id}::uuid, ${owner.id}::uuid)
        AND money.id IS DISTINCT FROM ${target?.id ?? null}::uuid LIMIT 1`,
      "objects",
    );
    if (conflicts.length)
      return constraintViolation(
        "A direct historical binding names different live money; consolidation cannot resolve it implicitly.",
      );
  }
  return {
    owners,
    observation,
    originalOwner,
    owner,
    account,
    financialJudgment,
    closure,
    head,
    history,
    target,
  };
}

export async function loadSourceIdentityAliases(
  tx: DrizzleTransaction,
  { owners }: SourceIdentityLoaded,
) {
  return unwrapDb(tx)
    .select()
    .from(financialEvidenceAlias)
    .where(
      inArray(
        financialEvidenceAlias.eventId,
        owners.map((item) => item.id),
      ),
    );
}

/** Execute the plan's writes in order; nothing here decides what to write. */
export async function applySourceIdentity(
  tx: DrizzleTransaction,
  actor: ActorContext,
  plan: SourceIdentityPlan,
) {
  const db = unwrapDb(tx);
  let retired: typeof sourceTransactionRecord.$inferSelect | undefined;
  let updatedOwner: typeof sourceTransactionRecord.$inferSelect | undefined;
  for (const write of plan.writes) {
    switch (write.kind) {
      case "release_accepted_owner": {
        const [alias] = await db
          .insert(financialEvidenceAlias)
          .values(write.alias)
          .returning({ id: financialEvidenceAlias.id });
        if (alias)
          await changed(databaseForTransaction(tx), {
            table: financialEvidenceAlias,
            ids: [alias.id],
            columns: [],
          });
        break;
      }
      case "retire_owner": {
        [retired] = await db
          .update(sourceTransactionRecord)
          .set(write.set)
          .where(eq(sourceTransactionRecord.id, write.id))
          .returning();
        if (!retired)
          return constraintViolation("The retired owner disappeared.");
        break;
      }
      case "move_evidence": {
        const moved = await db
          .update(sourceTransactionRecord)
          .set({ eventId: write.to })
          .where(eq(sourceTransactionRecord.eventId, write.from))
          .returning({ id: sourceTransactionRecord.id });
        const movedIds = [
          ...new Set([
            ...moved.map((row) => row.id),
            ...(retired ? [retired.id] : []),
          ]),
        ];
        if (movedIds.length)
          await changed(databaseForTransaction(tx), {
            table: sourceTransactionRecord,
            ids: movedIds,
            columns: ["eventId"],
          });
        await db
          .update(financialEvidenceAlias)
          .set({ eventId: write.to })
          .where(eq(financialEvidenceAlias.eventId, write.from));
        break;
      }
      case "set_owner": {
        const overlaps = write.overlap
          ? (
              await db.execute<{
                remaining: boolean;
              }>(sql`-- includes-deleted: retained legacy records and identity reservations still fence duplicate acceptance.
        SELECT EXISTS (
        SELECT 1 FROM "SourceTransactionRecord" record
        JOIN "SourceTransactionRecord" other ON other.id=record."eventId"
        WHERE record.source=${write.overlap.source} AND record."providerTransactionId"=${write.overlap.providerIdentity}
          AND record."eventId"<>${write.id}::uuid AND other."identityKind"<>${sqlEnumConstant(sourceOccurrenceIdentityKind, sourceOccurrenceIdentityKind.enum.provider)}
      ) OR
        -- includes-deleted: retained alias overlaps still fence unresolved identities after tombstoning.
      EXISTS (
        SELECT 1 FROM "FinancialEvidenceAlias" own
        JOIN "FinancialEvidenceAlias" sibling ON sibling.source=own.source AND sibling.value=own.value
        JOIN "SourceTransactionRecord" record ON record.id=sibling."observationId"
        JOIN "SourceTransactionRecord" other ON other.id=record."eventId"
        WHERE own."eventId"=${write.id}::uuid AND record."eventId"<>${write.id}::uuid
          AND other."identityKind"<>${sqlEnumConstant(sourceOccurrenceIdentityKind, sourceOccurrenceIdentityKind.enum.provider)}
      ) AS remaining`)
            ).rows
          : [];
        [updatedOwner] = await db
          .update(sourceTransactionRecord)
          .set({
            ...write.set,
            reviewState: overlaps[0]?.remaining ? "identity_conflict" : "ready",
          })
          .where(eq(sourceTransactionRecord.id, write.id))
          .returning();
        await changed(databaseForTransaction(tx), {
          table: sourceTransactionRecord,
          ids: [write.id],
          columns: [
            "acceptedTransactionId",
            "reviewState",
            "currentObservationId",
            "accountId",
          ],
        });
        break;
      }
      case "audit_resolution": {
        const updatedObservations = await db
          .select()
          .from(sourceTransactionRecord)
          .where(
            inArray(
              sourceTransactionRecord.id,
              write.closure.map((record) => record.id),
            ),
          );
        const afterAliases = await db
          .select()
          .from(financialEvidenceAlias)
          .where(inArray(financialEvidenceAlias.eventId, write.ownerIds));
        if (
          !updatedOwner ||
          updatedObservations.length !== write.closure.length
        )
          return constraintViolation(
            "Source resolution did not retain its evidence rows.",
          );
        const ownerSnapshot = (
          item: typeof sourceTransactionRecord.$inferSelect,
          aliases: typeof afterAliases,
        ) => ({
          ...item,
          aliases: aliases.filter((alias) => alias.eventId === item.id),
        });
        await auditEvidenceRows(
          tx,
          actor,
          "sourceTransactionRecord",
          write.beforeOwners.map((item) =>
            ownerSnapshot(item, write.beforeAliases),
          ),
          [...(write.retired && retired ? [retired] : []), updatedOwner].map(
            (item) => ownerSnapshot(item, afterAliases),
          ),
        );
        const ownerIdSet = new Set(write.ownerIds);
        const recordSnapshot = (
          record: typeof sourceTransactionRecord.$inferSelect,
          aliases: typeof afterAliases,
        ) => ({
          id: record.id,
          eventId: record.eventId,
          aliases: aliases.filter((alias) => alias.observationId === record.id),
        });
        await auditEvidenceRows(
          tx,
          actor,
          "sourceTransactionRecord",
          write.closure
            .filter((record) => !ownerIdSet.has(record.id))
            .map((record) => recordSnapshot(record, write.beforeAliases)),
          updatedObservations
            .filter((record) => !ownerIdSet.has(record.id))
            .map((record) => recordSnapshot(record, afterAliases)),
        );
        break;
      }
      case "record_change":
        await recordChange(tx, { kind: "source", categories: [] });
        break;
      default: {
        const unreachable: never = write;
        throw new Error(
          `Unplanned identity write ${JSON.stringify(unreachable)}`,
        );
      }
    }
  }
  await dirtySourceOccurrences(
    tx,
    [retired?.id, updatedOwner?.id].flatMap((id) => (id ? [id] : [])),
  );
  return plan.result;
}
