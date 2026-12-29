import type { DisplayItem } from "@cubby/schemas/entity-definitions/label-field";
import {
  groupIdentifiers,
  presentIdentifier,
  type PresentedIdentifier,
} from "@cubby/schemas/external-id";
import type {
  FinancialAccountCardNumber,
  FinancialAccountSourceAlias,
} from "@cubby/schemas/financial-account";
import type {
  FinancialTransactionSourceRef,
  MerchantVendorInference,
} from "@cubby/schemas/financial-transaction";
import type { ImageProvenanceEvidence } from "@cubby/schemas/image-capture-fields";
import type { NutritionTotals } from "@cubby/schemas/nutrition";
import {
  attributeLabel,
  type ProductAttributes,
  type ProductRatingProfile,
} from "@cubby/schemas/product-rating-profiles";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { uniq } from "es-toolkit";

import { formatCurrency } from "~/lib/number-format";
import { purchaseLabel, type PurchaseLabelInput } from "~/lib/purchase-label";
import { wasm } from "~/lib/wasm";
import { estimateLabel } from "~/server/generic/list/repo/list-display-labels";

/**
 * Server-owned detail text for structured values a client would otherwise
 * re-word. Each function backs one field's `display.detailLabelPath` or
 * `display.itemsPath`: web and native print what the record carries, while the
 * structured value stays the editable source. A `null` label means the row is
 * empty. Lines are joined with "\n"; a client draws them as written.
 */

const joined = (parts: readonly string[], separator: string): string | null =>
  parts.length > 0 ? parts.join(separator) : null;

/** A category's ancestry, root first. */
export const categoryPathLabel = (
  path: readonly { name: string }[],
): string | null =>
  joined(
    path.map((node) => node.name),
    " / ",
  );

export const sourceAliasesLabel = (
  aliases: readonly FinancialAccountSourceAlias[],
): string | null =>
  joined(
    aliases.map((alias) => `${alias.source}: ${alias.alias}`),
    ", ",
  );

/** Stated attributes in the order and words its category's profile gives them. */
export const attributesLabel = (
  attributes: ProductAttributes,
  profile: ProductRatingProfile,
): string | null =>
  joined(
    uniq([
      ...profile.fields.map(({ key }) => key),
      ...Object.keys(attributes).toSorted(),
    ]).flatMap((key) =>
      attributes[key]
        ? [`${attributeLabel(key, profile)}: ${attributes[key]}`]
        : [],
    ),
    "\n",
  );

/** Shared identifier meaning, including issuer and saved role. */
export const externalIdsLabel = (
  ids: readonly PresentedIdentifier[],
): string | null =>
  joined(
    groupIdentifiers(ids).flatMap((group) =>
      group.map(
        (id) =>
          presentIdentifier(
            id,
            (gtin) => wasm.isbn_from_gtin(gtin)?.isbn13 ?? null,
          ).text,
      ),
    ),
    "\n",
  );

export const sourceRefsLabel = (
  refs: readonly Pick<FinancialTransactionSourceRef, "source" | "externalId">[],
): string | null =>
  joined(
    refs.map((ref) => `${ref.source}: ${ref.externalId}`),
    ", ",
  );

/** One row per confirmed allocation, opening its Purchase and preserving the allocated amount. */
export const financialAllocationItems = (
  allocations: readonly (PurchaseLabelInput & {
    purchaseId: string;
    amount: number;
  })[],
): DisplayItem[] =>
  allocations.map((allocation) => ({
    entity: "purchase",
    id: allocation.purchaseId,
    title: purchaseLabel(allocation),
    subtitle: null,
    trailing: formatCurrency(allocation.amount),
  }));

/** One line per card: digits, kind, the dates it was valid (an open end is "…"), and its note. */
export const cardNumbersLabel = (
  cards: readonly FinancialAccountCardNumber[],
): string | null =>
  joined(
    cards.map((card) =>
      [
        `•••• ${card.last4}`,
        card.kind.replaceAll("_", " "),
        card.validFrom || card.validTo
          ? `${card.validFrom ?? "…"} → ${card.validTo ?? "…"}`
          : null,
        card.note,
      ]
        .filter(Boolean)
        .join(" · "),
    ),
    "\n",
  );

export const agentHintsLabel = (hints: {
  ordersListUrl: string | null;
  pagination: string | null;
  orderLinkPattern: string | null;
  trackingUrlTemplate?: string | null;
  notes: readonly string[];
}): string | null =>
  joined(
    [
      hints.ordersListUrl && `Orders: ${hints.ordersListUrl}`,
      hints.pagination && `Pagination: ${hints.pagination}`,
      hints.orderLinkPattern && `Order links: ${hints.orderLinkPattern}`,
      hints.trackingUrlTemplate && `Tracking: ${hints.trackingUrlTemplate}`,
      ...hints.notes,
    ].filter((part): part is string => Boolean(part)),
    "\n",
  );

/** What a recipe holds, for the scan before opening its body. */
export const recipeCompositionLabel = (
  sections: readonly {
    ingredients: readonly unknown[];
    instructions: readonly unknown[];
  }[],
): string =>
  [
    countLabel(sections.length, "section"),
    countLabel(
      sections.reduce(
        (total, section) => total + section.ingredients.length,
        0,
      ),
      "ingredient",
    ),
    countLabel(
      sections.reduce(
        (total, section) => total + section.instructions.length,
        0,
      ),
      "step",
    ),
  ].join(" · ");

/** The recipe's cost and calories, each with its range and confidence language intact. */
export const recipeTotalsLabel = (
  totals:
    | (Pick<NutritionTotals, "cost"> & {
        nutrition: Pick<NutritionTotals["nutrition"], "kcal">;
      })
    | null
    | undefined,
): string | null =>
  totals
    ? [
        estimateLabel(totals.cost, "cost"),
        estimateLabel(totals.nutrition.kcal, "kcal"),
      ].join(" · ")
    : null;

export const provenanceEvidenceLabel = (
  evidence: ImageProvenanceEvidence | null | undefined,
): string | null =>
  evidence
    ? [evidence.basis, evidence.ruleId, evidence.detail]
        .filter(Boolean)
        .join(" · ")
    : null;

/**
 * The vendor a card line probably came from, only while the inference is worth
 * showing: one confirmed historical Vendor identifies the statement label.
 */
export const possibleVendorLabel = (
  inference: Pick<MerchantVendorInference, "status" | "candidates"> | null,
): string | null =>
  inference?.status === "suggested" || inference?.status === "ambiguous"
    ? joined(
        inference.candidates.map((candidate) => candidate.vendorName),
        ", ",
      )
    : null;
