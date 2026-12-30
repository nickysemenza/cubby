import { colorContract } from "~/domains/color/color.contract";
import { deleteColor, setColor } from "~/domains/color/server/repo/color";
import {
  readColorTree,
  readProductColor,
  setProductColor,
} from "~/domains/color/server/repo/color-read";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const colorHandlers = implementOperationDomain(colorContract, {
  colorTree: (context, input) => readColorTree(context.db, input),
  productColor: (context, input) => readProductColor(context.db, input),
  setColor: (context, input) =>
    setColor(context.db, input, context.actorContext),
  deleteColor: (context, input) => deleteColor(context.db, input.id),
  setProductColor: (context, input) =>
    setProductColor(context.db, input, context.actorContext),
});
