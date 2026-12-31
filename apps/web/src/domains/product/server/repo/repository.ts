import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  mergeProductsInput,
  productMergeSummaryOut,
} from "@cubby/schemas/product";
import {
  rawProductDetail,
  rawProductOutput,
} from "@cubby/schemas/product-raw-read";
import { z } from "zod";

import {
  createProductWithReadSideEffects,
  updateProductWithReadSideEffects,
} from "~/domains/product/server/repo/write/product-orchestration";
import { createProductReceiptActions } from "~/domains/product/server/repo/write/product-writes";
import { productSchemaBindings } from "~/entity/generated/entity-schema-bindings.product.gen";
import type { Database } from "~/server/db";
import { boundTransaction } from "~/server/db/helpers/core";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  bindShortcodeResolver,
  resolveLiveShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  followUpProductUpdates,
  productAuditFields,
  deleteProducts,
  productScaffold,
  readProduct,
} from "./crud";
import { mergeProducts, previewMergeProducts } from "./merge";

const productShortcodes = bindShortcodeResolver("product");

const linkedIngredient = rawProductDetail.pick({ ingredient: true });

async function linkedProductIngredientIds(db: Database, shortcodes: string[]) {
  const { data } = await productScaffold.get(db, shortcodes, ["ingredient"]);
  const resolved = await resolveLiveShortcodes(
    db,
    data.flatMap((row) => {
      const { ingredient } = linkedIngredient.parse(row);
      return ingredient ? [ingredient.id] : [];
    }),
    "ingredient",
  );
  return [...resolved.values()].map((id) => parseEntityId("ingredient", id));
}

/**
 * Product writes own catalog cover requests and recipe re-costing. They receive the kernel's
 * transaction-bound context, and publications wait for its commit.
 */
export const productRepository = defineRepository("product", {
  schemas: productSchemaBindings,
  updatePolicy: {
    recordFields: [
      "fdc_id",
      "labelNutrition",
      "kind",
      "colorFamily",
      "secondaryColorFamily",
      "garmentType",
    ],
  },
  afterColumnUpdates: async (ctx, edits) => {
    const tx = boundTransaction(ctx.db);
    if (!tx) throw new Error("Product column updates require a transaction");
    await followUpProductUpdates(
      tx,
      ctx.actorContext,
      edits.map(({ id, patch, changedFields }) => ({
        id,
        patch,
        changedFields,
        changed: productAuditFields.some((key) => changedFields.includes(key)),
      })),
    );
    const hasLinkedIngredient = edits.some(
      ({ before }) =>
        typeof before?.ingredientId === "string" &&
        before.ingredientId.length > 0,
    );
    if (hasLinkedIngredient) {
      await recordChange(tx, { kind: "source", categories: ["ingredient"] });
    }
  },
  scaffold: productScaffold,
  create: async (ctx, _fields, data) => {
    const { output, entityId } = await createProductWithReadSideEffects(
      {
        db: ctx.db,
        product: createProductReceiptActions(ctx.db, ctx.usdaClient),
        recipeCosting: ctx.services.recipeCosting,
      },
      data,
      ctx.actorContext,
    );
    return {
      output,
      entityId,
      savedColumns: { name: output.name },
      warnings: output.sideEffects.warnings,
    };
  },
  update: async (ctx, _fields, shortcode, data) => {
    const entityId = await productShortcodes.one(ctx.db, shortcode);
    const output = await updateProductWithReadSideEffects(
      {
        db: ctx.db,
        product: createProductReceiptActions(ctx.db, ctx.usdaClient, {
          ingredientLinkOnly: ctx.productIngredientLinkOnly,
        }),
        recipeCosting: ctx.services.recipeCosting,
      },
      entityId,
      data,
      ctx.actorContext,
    );
    return {
      output,
      entityId,
      savedColumns: { name: output.name },
      warnings: output.sideEffects.warnings,
    };
  },
  delete: async (ctx, shortcodes) => {
    const ids = await productShortcodes.all(ctx.db, shortcodes);
    const { detachedImageKeys, deletedImageShortcodes, ingredientIds } =
      await deleteProducts(ctx.db, ids, ctx.actorContext);
    await Promise.all([
      recordChange(ctx.db, { kind: "source", categories: ["product"] }),
      ctx.services.recipeCosting.recomputeForIngredients(ingredientIds, {
        source: "product.delete",
      }),
    ]);
    return { detachedImageKeys, deletedImageShortcodes };
  },
  merge: {
    input: mergeProductsInput,
    output: z.object({
      product: rawProductOutput,
      mergeSummary: productMergeSummaryOut,
    }),
    item: (output) => output.product,
    summary: (output) => output.mergeSummary,
    execute: async (ctx, input) => {
      const ingredientIds = await linkedProductIngredientIds(ctx.db, [
        input.keepId,
        ...input.mergeIds,
      ]);
      const summary = await mergeProducts(ctx.db, input, ctx.actorContext);
      await Promise.all([
        recordChange(ctx.db, { kind: "source", categories: ["product"] }),
        ctx.services.recipeCosting.recomputeForIngredients(ingredientIds, {
          source: "product.merge",
          entity: { entityKind: "product", entityId: summary.keepEntityId },
        }),
      ]);
      const product = await readProduct(ctx.db, input.keepId);
      if (!product) throw new Error("Merged Product keeper disappeared");
      return {
        output: {
          product,
          mergeSummary: productMergeSummaryOut.parse(summary),
        },
        entityId: summary.keepEntityId,
        detachedImageKeys: [],
      };
    },
    // Edition, kit-cycle and classification refusals, from the same plan
    // `mergeProducts` writes against.
    blockers: async (ctx, input) => {
      const [keepId, mergeIds] = await Promise.all([
        productShortcodes.one(ctx.db, input.keepId),
        productShortcodes.all(ctx.db, input.mergeIds),
      ]);
      const preview = await previewMergeProducts(ctx.db, { keepId, mergeIds });
      return preview.blockers.map((blocker) => blocker.label);
    },
  },
});
