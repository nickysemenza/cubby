import { colorContract } from "~/domains/color/color.contract";
import {
  deleteColor,
  setColor,
  undoColorChange,
} from "~/domains/color/server/repo/color";
import {
  readColorProducts,
  readColorTree,
  readProductColor,
  setProductColor,
} from "~/domains/color/server/repo/color-read";
import {
  fillProductColors,
  undoColorFill,
} from "~/domains/color/server/service/fill-product-colors";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const colorHandlers = implementOperationDomain(colorContract, {
  colorTree: (context, input) => readColorTree(context.db, input),
  colorProducts: (context, input) => readColorProducts(context.db, input),
  productColor: (context, input) => readProductColor(context.db, input),
  setColor: (context, input) =>
    setColor(context.db, input, context.actorContext),
  deleteColor: (context, input) =>
    deleteColor(context.db, input.id, context.actorContext),
  undoColorChange: async (context, input) => ({
    id: input.id,
    color: await undoColorChange(
      context.db,
      input.id,
      context.actorContext,
      input,
    ),
  }),
  fillProductColors: (context, input) =>
    fillProductColors(context.db, input, context.actorContext),
  undoColorFill: (context, input) =>
    undoColorFill(context.db, input, context.actorContext),
  setProductColor: (context, input) =>
    setProductColor(context.db, input, context.actorContext),
});
