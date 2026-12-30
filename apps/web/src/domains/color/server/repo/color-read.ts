import type {
  ColorTreeOut,
  ProductColorOut,
  SetProductColorInput,
} from "@cubby/schemas/color";
import type { ActorContext } from "@cubby/schemas/context";
import type { ProductColorFamily } from "@cubby/schemas/product-color";

import type { Database } from "~/server/db/database";

export async function readColorTree(
  _db: Database,
  _input: { family?: ProductColorFamily },
): Promise<ColorTreeOut> {
  throw new Error("Not built yet");
}

export async function readProductColor(
  _db: Database,
  _input: { productId: string },
): Promise<ProductColorOut> {
  throw new Error("Not built yet");
}

export async function setProductColor(
  _db: Database,
  _input: SetProductColorInput,
  _actor: ActorContext,
): Promise<ProductColorOut> {
  throw new Error("Not built yet");
}
