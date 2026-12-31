import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";

import type { mealContract } from "~/domains/meal/meal.contract";
import {
  lockMealPlace,
  resolveOrCreateRestaurantPlace,
} from "~/domains/place/server/repo/place";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { meal, place } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { updateMeal } from "./crud";
import {
  readMealChargeLinks,
  resolveMealChargeId,
} from "./photo-shelf-context";

type Operation = typeof mealContract.ops.linkRestaurant;

export async function linkMealRestaurant(
  db: Database,
  actor: ActorContext,
  input: z.output<Operation["input"]>,
): Promise<z.output<Operation["output"]>> {
  return withTransactionOn(db, async (tx) => {
    await acquireMoneyLock(tx);
    const selected =
      input.place.kind === "existing"
        ? {
            id: await lockMealPlace(
              tx,
              await resolveOrThrow(tx, "place", input.place.placeId),
            ),
            created: false,
          }
        : await resolveOrCreateRestaurantPlace(tx, input.place, actor);
    const mealId = await resolveOrThrow(tx, "meal", input.mealId);
    const [before] = await tx
      .select()
      .from(meal)
      .where(and(eq(meal.id, mealId), notDeleted(meal)))
      .for("update");
    if (!before)
      throw createAppError(
        "MEAL_NOT_FOUND",
        "The meal is no longer available.",
      );
    if (before.placeId && before.placeId !== selected.id) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This meal already has a different restaurant. Edit the meal to change it.",
      );
    }
    const sourceId = await resolveMealChargeId(
      tx,
      input.sourceTransactionRecordId,
    );
    const links = await readMealChargeLinks(
      tx,
      before.sourceTransactionRecordId
        ? [sourceId, before.sourceTransactionRecordId]
        : [sourceId],
    );
    if (
      before.sourceTransactionRecordId &&
      (links.get(before.sourceTransactionRecordId)?.eventId ??
        before.sourceTransactionRecordId) !==
        (links.get(sourceId)?.eventId ?? sourceId)
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This meal already has a different card charge. Edit the meal to change it.",
      );
    }
    const [restaurant] = await tx
      .select({ shortcode: place.shortcode, name: place.name })
      .from(place)
      .where(and(eq(place.id, selected.id), notDeleted(place)));
    if (!restaurant)
      throw createAppError(
        "PLACE_NOT_FOUND",
        "The selected restaurant is no longer available.",
      );
    const placeId = parseShortcodeFor("place", restaurant.shortcode);
    const name =
      input.setName && (input.forceName || !before.name?.trim())
        ? input.setName
        : undefined;
    const { meal: saved } = await updateMeal(
      databaseForTransaction(tx),
      mealId,
      {
        ...(before.placeId ? {} : { placeId }),
        ...(before.sourceTransactionRecordId
          ? {}
          : { sourceTransactionRecordId: input.sourceTransactionRecordId }),
        ...(name === undefined ? {} : { name }),
        ...(input.setMealKind == null || before.mealKind !== "cooked"
          ? {}
          : { mealKind: input.setMealKind }),
      },
      actor,
    );
    if (!saved.sourceTransactionRecordId) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The card charge is no longer available.",
      );
    }
    return {
      mealId: saved.id,
      name: saved.name,
      displayName: saved.displayName,
      placeId,
      placeName: restaurant.name,
      placeCreated: selected.created,
      sourceTransactionRecordId: saved.sourceTransactionRecordId,
    };
  });
}
