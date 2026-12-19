import {
  mergePurchasesInput,
  mergePurchasesOut,
} from "@cubby/schemas/purchase";
import { rawPurchaseOut } from "@cubby/schemas/purchase-raw-read";

import { purchaseSchemaBindings } from "~/entity/generated/entity-schema-bindings.purchase.gen";
import {
  asActor,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { recordChange } from "~/server/generic/changes/repo/change";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  createPurchase,
  deletePurchases,
  mergePurchases,
  purchaseScaffold,
  purchaseUpdateMoneyScopes,
  updatePurchase,
  updatePurchases,
} from "./purchase";

const purchaseShortcodes = bindShortcodeResolver("purchase");

export const purchaseRepository = defineRepository("purchase", {
  schemas: purchaseSchemaBindings,
  scaffold: purchaseScaffold,
  create: asActor(createPurchase.read),
  update: (ctx, fields, id, data) =>
    updatePurchase.read(fields, ctx.db, id, data, ctx.actorContext),
  updateMany: (ctx, edits) => updatePurchases(ctx.db, edits, ctx.actorContext),
  updateMoneyScopes: purchaseUpdateMoneyScopes,
  returnsBeforeColumns: true,
  // Detached transactions re-project without the purchase.
  delete: async (ctx, ids) => {
    const deleted = await deletePurchases(ctx.db, ids, ctx.actorContext);
    await recordChange(ctx.db, {
      kind: "source",
      categories: ["financialTransaction"],
    });
    return deleted;
  },
  merge: {
    input: mergePurchasesInput,
    output: mergePurchasesOut.extend({ purchase: rawPurchaseOut }),
    item: (output) => output.purchase,
    summary: (output) => output.mergeSummary,
    execute: async (ctx, input) => {
      const output = await mergePurchases(ctx.db, input, ctx.actorContext);
      return {
        output,
        entityId: await purchaseShortcodes.one(ctx.db, output.purchase.id),
        detachedImageKeys: [],
      };
    },
  },
});
