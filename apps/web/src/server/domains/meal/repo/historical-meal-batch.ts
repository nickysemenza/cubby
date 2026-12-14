import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type MealId,
  type MealShortcode,
} from "@cubby/schemas/identifiers";
import { saveMealFoodInput } from "@cubby/schemas/meal";
import { MEAL_TYPE_LABELS } from "@cubby/schemas/meal-classification";
import { and, eq } from "drizzle-orm";

import type {
  HistoricalMealBatchInput,
  HistoricalMealBatchOut,
} from "~/contracts/historical-meal.schemas";
import { householdLocalDate } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLocks } from "~/server/db/advisory-lock";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  mealRecipePortion,
  mealSourceReceipt,
} from "~/server/db/schema";
import { lockLedgerPartiesForReference } from "~/server/domains/ledger-party/repo/ledger-party-reference";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  sourcePreviewToken,
  sourceRetryStatus,
  sourceRowFingerprint,
} from "~/server/mcp/source-row";

import { addRecipeToMeal, createMealWithEntityId } from "./crud";
import { saveMealFood } from "./food";
import {
  loadHistoricalFoodReferences,
  loadHistoricalMealState,
  writtenMealEntryHash,
} from "./historical-meal-reads";
import {
  definiteRecipePortionShare,
  recipePortionExceedsBatch,
  saveMealRecipePreparation,
  yieldBasisFor,
} from "./portions";

type BatchRow = HistoricalMealBatchOut["slots"][number]["rows"][number];
type PlannedRow = {
  result: BatchRow;
  sourceHash: string;
  referenceRevision?: unknown;
};
type Target = { id: MealId; shortcode: MealShortcode };

function sourceInstant(time: string | undefined) {
  return time && /(?:Z|[+-]\d{2}:\d{2})$/u.test(time)
    ? new Date(time)
    : undefined;
}

async function saveHistoricalRow(
  tx: DrizzleTransaction,
  db: Database,
  actor: ActorContext,
  member: {
    id: typeof ledgerParty.$inferSelect.id;
    shortcode: HistoricalMealBatchInput["memberId"];
  },
  source: string,
  target: Target,
  planned: PlannedRow,
) {
  const { incoming, reference } = planned.result;
  const { food, evidence, rowKey } = incoming;
  const common = {
    mealId: target.shortcode,
    ledgerPartyId: member.shortcode,
    intakeIntent: "logged" as const,
  };
  const receipt: Omit<typeof mealSourceReceipt.$inferInsert, "entryHash"> = {
    memberId: member.id,
    source,
    rowKey,
    mealId: target.id,
    provenance: { ...evidence, source, rowKey },
    sourceHash: planned.sourceHash,
  };
  if (food.sourceKind === "recipe") {
    const { mealRecipeId } = await addRecipeToMeal(
      db,
      target.id,
      {
        recipeId: food.recipeId,
        scale: food.scale,
        estimatedYieldGrams: food.estimatedYieldGrams,
      },
      actor,
    );
    await saveMealRecipePreparation(
      db,
      {
        mealRecipeId,
        closed: true,
        changes: [{ ...common, action: "set", amount: food.amount }],
      },
      actor,
      sourceInstant(evidence.sourceTime),
    );
    const [portion] = await tx
      .select({ id: mealRecipePortion.id })
      .from(mealRecipePortion)
      .where(
        and(
          eq(mealRecipePortion.mealRecipeId, mealRecipeId),
          notDeleted(mealRecipePortion),
        ),
      );
    if (!portion) throw new Error("Historical recipe portion was not saved");
    receipt.portionId = portion.id;
  } else {
    const saved = await saveMealFood(
      db,
      saveMealFoodInput.parse({
        ...food,
        ...common,
        ...(reference?.sourceKind === "product"
          ? { sourceKind: "product", productId: reference.id }
          : {}),
        ...(food.sourceKind === "manual"
          ? { name: evidence.label, nutrients: evidence.nutrients }
          : {}),
      }),
      actor,
    );
    receipt.foodId = saved.id;
  }
  await tx.insert(mealSourceReceipt).values({
    ...receipt,
    entryHash: await writtenMealEntryHash(tx, {
      mealId: target.id,
      foodId: receipt.foodId ?? null,
      portionId: receipt.portionId ?? null,
    }),
  });
  planned.result.status = "applied";
  planned.result.mealId = target.shortcode;
}

export async function historicalMealBatch(
  db: Database,
  actor: ActorContext,
  input: HistoricalMealBatchInput,
  previewToken?: string,
): Promise<HistoricalMealBatchOut> {
  const apply = previewToken !== undefined;
  return withTransaction(
    db,
    async (tx) => {
      const transactionDb = databaseForTransaction(tx);
      // Serialize imports into each household slot across sources and members.
      // Row locks below also keep ordinary diary edits off the reviewed meals.
      if (apply)
        await advisoryXactLocks(tx, "source", [
          JSON.stringify(["historical-meal-member", input.memberId]),
          ...input.slots.map(({ date, mealType }) =>
            JSON.stringify(["historical-meal-slot", date, mealType]),
          ),
        ]);
      const parties = apply
        ? await lockLedgerPartiesForReference(tx, [input.memberId])
        : await tx
            .select({ id: ledgerParty.id, kind: ledgerParty.kind })
            .from(ledgerParty)
            .where(
              and(
                eq(ledgerParty.shortcode, input.memberId),
                notDeleted(ledgerParty),
              ),
            );
      const [member] = parties;
      if (member?.kind !== "member")
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Choose a live household member for historical meals.",
        );

      const resolveReference = await loadHistoricalFoodReferences(
        tx,
        input.slots.flatMap((slot) => slot.rows.map((row) => row.food)),
        apply,
      );
      const state = await loadHistoricalMealState(tx, input, member.id, apply);
      const now = new Date();
      const today = householdLocalDate(now);

      const plans = [];
      for (const slot of input.slots) {
        const { date, mealType, targetMealId } = slot;
        const candidates = state.candidates(slot);
        const eligible = candidates.filter(({ view }) => view.canAppend);
        const sourceOwned = eligible.filter(
          (candidate) => candidate.sourceOwned,
        );
        const target = targetMealId
          ? eligible.find(({ view }) => view.mealId === targetMealId)?.view
              .mealId
          : sourceOwned.length === 1
            ? sourceOwned[0]!.view.mealId
            : undefined;
        const rows: PlannedRow[] = [];
        for (const incoming of slot.rows) {
          const { rowKey, evidence, food, decision } = incoming;
          const receipt = state.receiptByKey.get(rowKey);
          const resolved = resolveReference(food);
          const sourceHash = await sourceRowFingerprint({
            date,
            mealType,
            evidence,
            food,
            resolvedId: resolved.identity,
          });
          const result: BatchRow = {
            incoming,
            reference: resolved.reference,
            status: "ready",
            mealId: target ?? null,
          };
          if (receipt) {
            result.status = sourceRetryStatus(
              receipt,
              sourceHash,
              await state.receiptEntryHash(receipt),
            );
            const originalMeal = state.mealById.get(receipt.mealId);
            if (
              result.status === "already_applied" &&
              targetMealId &&
              targetMealId !== originalMeal?.shortcode
            )
              result.status = "changed_source";
            result.mealId = originalMeal
              ? parseShortcodeFor("meal", originalMeal.shortcode)
              : null;
          } else if (decision === "skip") {
            result.status = "skipped";
          } else if (
            date > today ||
            (sourceInstant(evidence.sourceTime)?.getTime() ?? 0) > now.getTime()
          ) {
            result.status = "future_date";
          } else if (resolved.error) {
            result.status = "invalid_reference";
            result.detail = resolved.error;
          } else if (targetMealId && !target) {
            result.status = "ineligible_meal";
            result.detail = "Choose an eligible meal on this date and slot.";
          } else if (food.sourceKind === "recipe" && resolved.recipe) {
            const scale = Math.fround(food.scale);
            const basis = yieldBasisFor(
              null,
              food.estimatedYieldGrams ?? null,
              resolved.recipe.yield,
              scale,
            );
            const share = definiteRecipePortionShare(food.amount, {
              sourceRecipe: resolved.recipe,
              basis,
              scale,
              actualYieldGrams: null,
            });
            if (recipePortionExceedsBatch(share)) {
              result.status = "invalid_portion";
              result.detail =
                "The portion exceeds the recipe batch. Review its amount or scale.";
            }
          }
          if (
            result.status === "ready" &&
            candidates.length &&
            decision !== "add"
          )
            result.status = "overlap";
          rows.push({
            result,
            sourceHash,
            referenceRevision: resolved.recipe,
          });
        }
        const output = {
          date,
          mealType,
          targetMealId: target ?? null,
          existing: candidates.map(({ view }) => view),
          rows: rows.map(({ result }) => result),
        };
        plans.push({
          output,
          rows,
          revisions: candidates.map(({ revision }) => revision),
        });
      }

      const token = await sourcePreviewToken("meal.history", {
        input,
        member: member.id,
        plans,
      });
      const result: HistoricalMealBatchOut = {
        outcome: "preview",
        previewToken: token,
        slots: plans.map(({ output }) => output),
      };
      if (!apply) return result;

      const rows = plans.flatMap((plan) => plan.rows);
      const allowed = new Set<BatchRow["status"]>([
        "ready",
        "already_applied",
        "skipped",
      ]);
      if (rows.some(({ result }) => !allowed.has(result.status))) {
        return { ...result, outcome: "blocked" };
      }
      // An exact resend is safe after a lost response, even though its original
      // preview described uncommitted rows. Every saved target was rechecked.
      if (!rows.some(({ result }) => result.status === "ready"))
        return { ...result, outcome: "applied" };
      if (token !== previewToken)
        return { ...result, outcome: "stale_preview" };

      for (const { output, rows } of plans) {
        const ready = rows.filter(({ result }) => result.status === "ready");
        if (!ready.length) continue;
        const existing = [...state.mealById.values()].find(
          (row) => row.shortcode === output.targetMealId,
        );
        let target: Target;
        if (existing) {
          target = {
            id: existing.id,
            shortcode: parseShortcodeFor("meal", existing.shortcode),
          };
        } else {
          const created = await createMealWithEntityId(
            transactionDb,
            {
              date: output.date,
              mealType: output.mealType,
              mealKind: "other",
              name: MEAL_TYPE_LABELS[output.mealType],
            },
            actor,
          );
          target = { id: created.entityId, shortcode: created.output.id };
        }
        output.targetMealId = target.shortcode;
        for (const row of ready)
          await saveHistoricalRow(
            tx,
            transactionDb,
            actor,
            { id: member.id, shortcode: input.memberId },
            input.source,
            target,
            row,
          );
      }
      await recordChange(transactionDb, {
        kind: "source",
        categories: ["meal"],
      });
      return { ...result, outcome: "applied" };
    },
    apply
      ? undefined
      : { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
