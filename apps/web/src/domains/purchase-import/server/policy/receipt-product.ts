import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";

/** Only priced goods on the receipt can acquire a catalog Product. */
export const isReceiptProductLine = (
  line: Pick<ExtractedPurchaseLine, "lineKind" | "costType" | "amount">,
  resolution: "new" | "existing" = "new",
) =>
  line.lineKind === "principal" &&
  (line.amount ?? 0) > 0 &&
  (line.costType === "materials" ||
    line.costType === "tools" ||
    // A live Product match can identify a line with no retained cost type.
    (resolution === "existing" && line.costType === undefined));
