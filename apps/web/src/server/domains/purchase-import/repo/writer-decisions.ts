import type { ExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import type {
  ExtractedPurchaseLine,
  ImportWriterInput,
} from "@cubby/schemas/purchase-import";

import { wasm } from "~/lib/wasm";
import { amazonAsin } from "~/server/domains/product/repo/amazon-asin";
import type { ExternalIdPair } from "~/server/domains/product/repo/find-by-external-ids";
import { manufacturerPartRequests } from "~/server/domains/purchase-import/repo/manufacturer-identity";

const PURCHASE_EXTERNAL_ID_KIND = "retailer_sku" as const;

export const lineIdentifiers = (
  line: Pick<ExtractedPurchaseLine, "productUrl" | "sku" | "itemNumber">,
) => {
  const asin = amazonAsin(line.productUrl);
  return [
    ...(line.itemNumber
      ? [{ kind: "item_number" as const, externalId: line.itemNumber }]
      : []),
    ...(line.sku && line.sku !== line.itemNumber
      ? [{ kind: PURCHASE_EXTERNAL_ID_KIND, externalId: line.sku }]
      : []),
    ...(asin ? [{ kind: "asin" as const, externalId: asin }] : []),
  ];
};

/** Every exact identifier a line can share with a Product; prepare flags and commit refuses the same set. */
export const lineIdentifierRequests = (
  source: string,
  line: Pick<
    ExtractedPurchaseLine,
    "title" | "productUrl" | "sku" | "itemNumber"
  >,
): ExternalIdPair[] => {
  const ids = [
    ...new Set(
      [line.sku, amazonAsin(line.productUrl)].filter((id): id is string =>
        Boolean(id),
      ),
    ),
  ];
  return [
    ...(line.itemNumber
      ? [{ source, kind: "item_number" as const, externalId: line.itemNumber }]
      : []),
    ...ids.flatMap((externalId) => [
      { source, externalId, kind: "retailer_sku" as const },
      { source, externalId, kind: "asin" as const },
    ]),
    ...ids.flatMap<ExternalIdPair>((id) => {
      const gtin = wasm.scan_code_gtin14(id);
      return gtin
        ? [{ source: GTIN_SOURCE, externalId: gtin, kind: GTIN_KIND }]
        : [];
    }),
    ...manufacturerPartRequests(line),
  ];
};

/** The same vendor SKU in one order must resolve to one Product decision. */
export const lineExternalIdentity = (
  line: Pick<ExtractedPurchaseLine, "productUrl" | "sku" | "itemNumber">,
  source: string,
): string | null => {
  const [first] = lineIdentifiers(line);
  return first ? `${source}:${first.kind}:${first.externalId}` : null;
};

export type LineIdentityDecision = {
  productId: string | null;
  promote: boolean;
  /** Automatic imports roll back if the exact identity changes during learning. */
  automatic?: boolean;
  /** Prepared existing choices must support the identity before catalog learning. */
  reviewedExisting?: { retainedMatch: boolean };
  /**
   * The resolution affirmatively said this line is not a stocked item
   * (`expense_only`); distinct from a line left without a Product for lack of
   * identity.
   */
  expenseOnly?: boolean;
  variantDoubt: boolean;
  unresolvedReason: string | null;
  probability: number;
  lineKind: ExpenseLineKind;
  kitKind: "kit_with_components" | "single" | "n_pack";
  reversalKind: "return" | "concession" | "cancellation" | "replacement" | null;
  /** Exact name matches a sourced Distinct-from decision cleared for creation. */
  distinctFrom?: ExplicitDistinctFrom[];
};

type ExplicitProductResolution = NonNullable<
  ImportWriterInput["productResolutions"]
>[number];
export type ExplicitDistinctFrom = NonNullable<
  Extract<ExplicitProductResolution, { kind: "new" }>["distinctFrom"]
>[number];
