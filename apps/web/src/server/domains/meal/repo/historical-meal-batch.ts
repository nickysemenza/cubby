import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type MealId,
  type MealShortcode,
} from "@cubby/schemas/identifiers";
import { saveMealFoodInput } from "@cubby/schemas/meal";
import { MEAL_TYPE_LABELS } from "@cubby/schemas/meal-classification";
import { isNutrientKey } from "@cubby/usda";
import { TZDate } from "@date-fns/tz";
import { and, eq } from "drizzle-orm";

import type {
  HistoricalMealBatchInput,
  HistoricalMealBatchOut,
} from "~/contracts/historical-meal.schemas";
import {
  HOUSEHOLD_TIMEZONE,
  householdDateTime,
  householdLocalDate,
} from "~/lib/household-date";
import {
  calculateFoodAmount,
  type FoodAmountSource,
} from "~/lib/meal-food-nutrition";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLocks } from "~/server/db/advisory-lock";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { mealRecipePortion, mealSourceReceipt } from "~/server/db/schema";
import { requireHealthAccess } from "~/server/domains/health/repo/archive";
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import { lockLedgerPartiesForReference } from "~/server/domains/ledger-party/repo/ledger-party-reference";
import type { UsdaFoodBatchPort } from "~/server/domains/usda-food/repo/usda-helpers";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  sourcePreviewToken,
  sourceRetryStatus,
  sourceRowFingerprint,
} from "~/server/mcp/source-row";
import { withoutTraceErrorDetails } from "~/server/observability/tracing";

import { addRecipeToMeal, createMealWithEntityId } from "./crud";
import { saveMealFood } from "./food";
import {
  loadHistoricalFoodReferences,
  loadHistoricalMealState,
  writtenMealEntryHash,
} from "./historical-meal-reads";
import {
  batchTotalsFor,
  definiteRecipePortionShare,
  recipePortionExceedsBatch,
  saveMealRecipePreparation,
  yieldBasisFor,
} from "./portions";
import { lockMealSlots } from "./slot-lock";

type BatchRow = HistoricalMealBatchOut["slots"][number]["rows"][number];
type PlannedRow = {
  result: BatchRow;
  sourceHash: string;
  confirmedAt: Date | null;
  referenceRevision?: unknown;
};
type Target = { id: MealId; shortcode: MealShortcode };

function sourceInstant(date: string, time: string | undefined): Date | null {
  if (!time) return householdDateTime(date);
  if (/(?:Z|[+-]\d{2}:\d{2})$/u.test(time)) {
    const instant = new Date(time);
    return Number.isFinite(instant.getTime()) ? instant : null;
  }
  const [day, clock] = time.includes("T") ? time.split("T") : [date, time];
  const [hour, minute, second = "00"] = clock!.split(":");
  const minutes = Number(hour) * 60 + Number(minute);
  const [wholeSeconds, fraction = ""] = second.split(".");
  const milliseconds = Number(fraction.slice(0, 3).padEnd(3, "0"));
  const instant = householdDateTime(
    day!,
    minutes,
    Number(wholeSeconds),
    milliseconds,
  );
  const zoned = new TZDate(instant.getTime(), HOUSEHOLD_TIMEZONE);
  // The household zone repeats one hour in the fall. Require an offset
  // when either neighbouring instant represents the same wall time.
  if (
    [-1, 1].some((delta) => {
      const other = new TZDate(
        instant.getTime() + delta * 3_600_000,
        HOUSEHOLD_TIMEZONE,
      );
      return (
        other.getHours() === zoned.getHours() &&
        other.getMinutes() === zoned.getMinutes()
      );
    })
  )
    return null;
  // The timezone conversion can normalize a wall time in the spring DST gap.
  return householdLocalDate(instant) === day &&
    zoned.getHours() === Number(hour) &&
    zoned.getMinutes() === Number(minute) &&
    zoned.getSeconds() === Number(wholeSeconds)
    ? instant
    : null;
}

function reviewContribution(
  incoming: BatchRow["incoming"],
  resolved: ReturnType<
    Awaited<ReturnType<typeof loadHistoricalFoodReferences>>
  >,
): Pick<BatchRow, "contribution" | "warnings"> {
  const { food, evidence } = incoming;
  let source: FoodAmountSource | undefined = resolved.amountSource;
  if (food.sourceKind === "manual" && evidence.nutrients)
    source = { kind: "manual", nutrients: evidence.nutrients };
  if (food.sourceKind === "recipe" && resolved.recipe) {
    const { recipe } = resolved;
    const scale = Math.fround(food.scale);
    source = {
      kind: "recipe",
      batch: batchTotalsFor(recipe.totals, recipe.totalsComputedAt, scale),
      yieldBasis: yieldBasisFor(
        null,
        food.estimatedYieldGrams ?? null,
        recipe.yield,
        scale,
      ),
      recipeYield: recipe.yield,
      servings: recipe.servings,
      scale,
    };
  }
  if (!source) return { contribution: null, warnings: [] };

  const { totals, weight, batchShare } = calculateFoodAmount(
    food.amount ?? null,
    source,
  );
  const warnings: string[] = [];
  const resolvedAmount = source.kind === "recipe" ? batchShare : weight;
  if (resolvedAmount.status === "unavailable")
    warnings.push(
      "The amount could not be converted using current catalog data.",
    );
  const missingReportedNutrients = Object.entries(
    evidence.nutrients ?? {},
  ).some(
    ([key, value]) =>
      value != null &&
      isNutrientKey(key) &&
      totals.nutrition[key]?.status !== "complete",
  );
  if (missingReportedNutrients)
    warnings.push(
      "Some reported nutrients lack a complete current calculation.",
    );
  return {
    contribution: { nutrition: totals.nutrition, weight, batchShare },
    warnings,
  };
}

async function saveHistoricalRow(
  tx: DrizzleTransaction,
  db: Database,
  actor: ActorContext,
  member: {
    id: LedgerPartyId;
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
      { consumedAt: planned.confirmedAt ?? undefined, insertOnly: true },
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
  usdaClient: UsdaFoodBatchPort,
  previewToken?: string,
): Promise<HistoricalMealBatchOut> {
  const apply = previewToken !== undefined;
  const execute = () =>
    withTransaction<HistoricalMealBatchOut>(
      db,
      async (tx) => {
        const transactionDb = databaseForTransaction(tx);
        const owner = await currentMemberLedgerParty(transactionDb, actor);
        if (!owner || owner.shortcode !== input.memberId)
          throw createAppError(
            "HOUSEHOLD_MEMBER_REQUIRED",
            "This action requires an authorized Health connection.",
          );
        await requireHealthAccess(transactionDb, actor, owner.id, "history");

        if (apply) {
          await lockMealSlots(tx, input.slots);
          // A member's receipt keys also span slots and sources.
          await advisoryXactLocks(tx, "source", [
            JSON.stringify(["historical-meal-member", owner.id]),
          ]);
          const [locked] = await lockLedgerPartiesForReference(tx, [
            owner.shortcode,
          ]);
          if (locked?.id !== owner.id || locked.kind !== "member")
            throw createAppError(
              "HOUSEHOLD_MEMBER_REQUIRED",
              "This action requires an authorized Health connection.",
            );
          // Check again after lock waits so a revoked grant stops the write.
          await requireHealthAccess(transactionDb, actor, owner.id, "history", {
            lockGrant: true,
          });
        }
        const member = owner;

        const resolveReference = await loadHistoricalFoodReferences(
          tx,
          input.slots.flatMap((slot) => slot.rows.map((row) => row.food)),
          apply,
          usdaClient,
        );
        const state = await loadHistoricalMealState(
          tx,
          input,
          member.id,
          apply,
        );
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
            const confirmedAt = sourceInstant(date, evidence.sourceTime);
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
              ...reviewContribution(incoming, resolved),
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
            } else if (!confirmedAt) {
              result.status = "invalid_time";
              result.detail =
                "The reported time does not exist in the household timezone.";
            } else if (date > today || confirmedAt > now) {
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
              confirmedAt,
              referenceRevision: resolved.revision,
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
        if (!apply) {
          for (const { rows } of plans) {
            for (const { result: row } of rows) {
              const receipt = state.receiptByKey.get(row.incoming.rowKey);
              if (receipt) row.recordedEvidence = receipt.provenance;
            }
          }
          return result;
        }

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
  return withoutTraceErrorDetails(execute);
}
