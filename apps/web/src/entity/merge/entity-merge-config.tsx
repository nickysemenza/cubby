import { purchaseFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/purchase";
import { vendorFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/vendor";
import { productListItemOut } from "@cubby/schemas/entities/product";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { displayGtin } from "@cubby/schemas/external-id";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { productShortcode } from "@cubby/schemas/identifiers";
import { duplicateProductIdentitySchema } from "@cubby/schemas/problems";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { z } from "zod";

import { entityListFor } from "~/entity/entity-list-query";
import {
  defineMergeableConfig,
  type MergeableConfig,
  type MergeDisplayRow,
} from "~/entity/types";
import { formatCurrency } from "~/lib/number-format";
import { purchaseLabel } from "~/lib/purchase-label";

interface NamedMergeRow extends MergeDisplayRow {
  name: string;
}

const productMergeRowSchema = z.union([
  duplicateProductIdentitySchema.shape.products.element,
  // List rows may omit the barcode until relation enrichment completes.
  productListItemOut.pick({ id: true, name: true }).extend({
    fields: productListItemOut.shape.fields
      .pick({ primaryGtin: true })
      .partial()
      .optional(),
  }),
]);
type ProductMergeRow = z.output<typeof productMergeRowSchema>;

const vendorMergeRowSchema = vendorFieldEnvelopeSchemas.list
  .pick({ id: true, name: true })
  .extend({
    fields: vendorFieldEnvelopeSchemas.list.shape.fields.pick({
      purchaseCount: true,
      spend: true,
    }),
  });
type VendorMergeRow = z.output<typeof vendorMergeRowSchema>;

const purchaseMergeRowSchema = purchaseFieldEnvelopeSchemas.list
  .pick({
    id: true,
    date: true,
    displayLabel: true,
    orderId: true,
    vendorName: true,
  })
  .extend({
    fields: purchaseFieldEnvelopeSchemas.list.shape.fields.pick({
      expenseCount: true,
      expenseTotal: true,
      vendorId: true,
    }),
  });
type PurchaseMergeRow = z.output<typeof purchaseMergeRowSchema>;

const isNamedMergeRow = (row: MergeDisplayRow): row is NamedMergeRow =>
  "name" in row && typeof row.name === "string";

const isProductMergeRow = (row: MergeDisplayRow): row is ProductMergeRow =>
  productShortcode.safeParse(row.id).success &&
  productMergeRowSchema.safeParse(row).success;

const isVendorMergeRow = (row: MergeDisplayRow): row is VendorMergeRow =>
  vendorMergeRowSchema.safeParse(row).success;

const isPurchaseMergeRow = (row: MergeDisplayRow): row is PurchaseMergeRow =>
  purchaseMergeRowSchema.safeParse(row).success;

const bespokeMergeConfigs: Partial<
  Record<BrowserRoutedEntity, MergeableConfig>
> = {
  spendingCategory: defineMergeableConfig({
    keeperMode: "ranked",
    isRow: isNamedMergeRow,
    rowLabel: (row) => <span className="truncate">{row.name}</span>,
    copy: {
      title: "Merge spending categories?",
      description:
        "References and child categories move to the kept category, and the others leave the roster. Review the historical spending impact next.",
    },
  }),
  ingredient: defineMergeableConfig({
    keeperMode: "ranked",
    isRow: isNamedMergeRow,
    rowLabel: (row) => <span className="truncate">{row.name}</span>,
    copy: {
      title: "Merge ingredients?",
    },
  }),
  product: defineMergeableConfig({
    keeperMode: "ranked",
    isRow: isProductMergeRow,
    rowLabel: (row) => <span className="truncate">{row.name}</span>,
    rowStat: (row) => {
      const primaryGtin =
        "fields" in row && row.fields?.primaryGtin
          ? fieldValueOf(row.fields.primaryGtin)
          : null;
      const gtins =
        "gtins" in row ? row.gtins : primaryGtin ? [primaryGtin] : [];
      return (
        <>
          {gtins.length > 0 && (
            <span>UPC {gtins.map(displayGtin).join(", ")}</span>
          )}
          <span>
            {"sources" in row
              ? row.sources.length > 0
                ? row.sources.join(", ")
                : "no external ids"
              : "Review external identities in the merge preview"}
          </span>
        </>
      );
    },
    copy: {
      title: "Merge products?",
      description: "Pick which Product to keep — the rest merge into it.",
    },
  }),
  vendor: defineMergeableConfig({
    keeperMode: "fixed",
    isRow: isVendorMergeRow,
    candidateQuery: () =>
      entityListFor("vendor").listQueryPlan({
        filters: {},
        // Generous relative to the whole roster (~150 vendors), within
        // MAX_PAGE_SIZE — every other vendor is a merge candidate.
        pagination: { pageIndex: 0, pageSize: 200 },
      }),
    rowLabel: (row) => row.name,
    rowStat: (row) =>
      `${countLabel(fieldValueOf(row.fields.purchaseCount) ?? 0, "purchase")} · ${formatCurrency(fieldValueOf(row.fields.spend) ?? 0)}`,
    copy: {
      title: (keeperLabel) => <>Merge into {keeperLabel}</>,
      description:
        "Pick other vendors to fold in. Their purchases move onto this vendor — any purchases sharing an order id are folded together — and the folded vendors leave the roster. Website and notes carry over only where this vendor has none.",
      emptyTitle: "Nothing to merge",
      emptyDescription: "No other vendors are on file.",
    },
  }),
  purchase: defineMergeableConfig({
    keeperMode: "fixed",
    isRow: isPurchaseMergeRow,
    candidateQuery: (keeper) =>
      entityListFor("purchase").listQueryPlan({
        filters: {
          vendorId: fieldValueOf(keeper.fields.vendorId) ?? undefined,
        },
        // Generous relative to any one vendor's purchase count, within MAX_PAGE_SIZE.
        pagination: { pageIndex: 0, pageSize: 200 },
      }),
    rowLabel: (row) =>
      purchaseLabel({
        date: row.date,
        displayLabel: row.displayLabel,
        orderId: row.orderId,
        vendorName: row.vendorName,
      }),
    rowStat: (row) =>
      `${fieldValueOf(row.fields.expenseCount) ?? 0} · ${formatCurrency(fieldValueOf(row.fields.expenseTotal) ?? 0)}`,
    copy: {
      title: (keeperLabel) => <>Merge into {keeperLabel}</>,
      description:
        "Pick other purchases from the same vendor to fold in. Their expenses and documents move onto this purchase; the folded purchases are then deleted.",
      emptyTitle: "Nothing to merge",
      emptyDescription: "This vendor has no other purchases on file.",
      caution:
        "One purchase is one vendor order or receipt event, never a contract — a payment schedule stays as separate purchases. Merge only rows that are genuinely the same transaction.",
    },
  }),
};

/**
 * The merge dialog configuration for an entity: its own, or — for any entity
 * the kernel merges without a bespoke dialog — a ranked pick among the
 * selected rows by name. Null where the kernel serves no merge.
 */
export const mergeConfigFor = (
  entity: BrowserRoutedEntity,
): MergeableConfig | null => {
  const bespoke = bespokeMergeConfigs[entity];
  if (bespoke) return bespoke;
  if (!entityRoster[entity].merge) return null;
  return defineMergeableConfig({
    keeperMode: "ranked",
    isRow: isNamedMergeRow,
    rowLabel: (row) => <span className="truncate">{row.name}</span>,
    copy: {
      title: `Merge ${entityRoster[entity].plural.toLowerCase()}?`,
    },
  });
};
