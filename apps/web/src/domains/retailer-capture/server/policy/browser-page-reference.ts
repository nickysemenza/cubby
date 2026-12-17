import { sha256Hex } from "@cubby/schemas/values/sha256";

export const browserPageReference = async (id: string) =>
  "page_" + (await sha256Hex("browser-page:" + id)).slice(0, 32);
