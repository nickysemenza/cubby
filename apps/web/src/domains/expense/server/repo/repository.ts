import { recomputeRecipesForPriceAffectedProducts } from "~/domains/expense/server/repo/price-affected-recipes";
import { expenseSchemaBindings } from "~/entity/generated/entity-schema-bindings.expense.gen";
import { defineRepository } from "~/server/entity-kernel/repo/repository";

import {
  createExpense,
  deleteExpensesWithPurchaseEffects,
  expenseUpdateMoneyScopes,
  updateExpense,
  updateExpenses,
} from "./crud";
import { expenseScaffold } from "./lookup";

export const expenseRepository = defineRepository("expense", {
  schemas: expenseSchemaBindings,
  scaffold: expenseScaffold,
  updateMoneyScopes: expenseUpdateMoneyScopes,
  create: async (ctx, fields, data) => {
    const result = await createExpense.read(
      fields,
      ctx.db,
      data,
      ctx.actorContext,
      ctx.services.expenseLineRole,
    );
    await recomputeRecipesForPriceAffectedProducts(
      ctx.db,
      ctx.services.recipeCosting,
      result.priceAffectedProductIds,
      "expense.create",
    );
    return result;
  },
  update: async (ctx, fields, id, data) => {
    const result = await updateExpense.read(
      fields,
      ctx.db,
      id,
      data,
      ctx.actorContext,
    );
    await recomputeRecipesForPriceAffectedProducts(
      ctx.db,
      ctx.services.recipeCosting,
      result.priceAffectedProductIds,
      "expense.update",
    );
    return result;
  },
  updateMany: (ctx, edits) =>
    updateExpenses(ctx.db, edits, ctx.actorContext, (db, ids) =>
      recomputeRecipesForPriceAffectedProducts(
        db,
        ctx.services.recipeCosting.bindTo(db),
        ids,
        "expense.update",
      ),
    ),
  delete: async (ctx, ids) => {
    const { priceAffectedProductIds, result } =
      await deleteExpensesWithPurchaseEffects(ctx.db, ids, ctx.actorContext);
    await recomputeRecipesForPriceAffectedProducts(
      ctx.db,
      ctx.services.recipeCosting,
      priceAffectedProductIds,
      "expense.delete",
    );
    return { removed: result.deletedIds };
  },
});
