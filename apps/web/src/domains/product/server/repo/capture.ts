import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { mutationSideEffectsWithWarnings } from "@cubby/schemas/mutation-side-effects";
import {
  type ProductCreateWithInventoryInput,
  type ProductCreateWithInventoryOut,
  productCreateWithInventoryOut,
} from "@cubby/schemas/product-capture";

import { withStagedUploads } from "~/domains/image/server/repo/staged-upload-promotion";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { preloadEntityRuntime } from "~/server/entity-kernel/plugins";

/** A failed placement preserves staging; normal kernel effects wait for the outer commit. */
export const createProductWithInventory = async (
  context: EntityKernelContext,
  input: ProductCreateWithInventoryInput,
): Promise<ProductCreateWithInventoryOut> => {
  await preloadEntityRuntime(["product", "inventory"]);
  return withStagedUploads(
    context.db,
    input.product.pendingImageIds,
    { entityKind: "product", folder: "product" },
    (adoptStagedUploads) =>
      withTransactionDatabase(context.db, async (transactionDb) => {
        await adoptStagedUploads(transactionDb);
        const transactionContext = { ...context, db: transactionDb };
        const product = await executeEntityAs(transactionContext, "create", {
          entity: "product",
          data: input.product,
        });
        const productId = parseShortcodeFor("product", product.item.id);
        const inventory = await executeEntityAs(transactionContext, "create", {
          entity: "inventory",
          data: { ...input.inventory, productId },
        });
        const inventoryId = parseShortcodeFor("inventory", inventory.item.id);
        // Read after both writes so returned relations include the committed stock.
        const [productDetail, inventoryDetail] = await Promise.all([
          executeEntityAs(transactionContext, "get", {
            entity: "product",
            id: productId,
            missing: "error",
          }),
          executeEntityAs(transactionContext, "get", {
            entity: "inventory",
            id: inventoryId,
            missing: "error",
          }),
        ]);
        return productCreateWithInventoryOut.parse({
          product: productDetail.item,
          inventory: inventoryDetail.item,
          sideEffects: mutationSideEffectsWithWarnings([
            ...(product.sideEffects.warnings ?? []),
            ...(inventory.sideEffects.warnings ?? []),
          ]),
        });
      }),
  );
};
