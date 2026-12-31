import { type inventoryListItemOut } from "@cubby/schemas/entities/inventory";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductColorFact } from "@cubby/schemas/product-color";
import type { ReactNode } from "react";
import type { z } from "zod";

import { ColorLabel } from "~/domains/color/ui/color-swatch";
import { SizeLabel } from "~/domains/product/ui/size-label";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { DataQualityValue } from "~/entity/display/data-quality-value";
import { isSingleUnitEachAmount } from "~/entity/entity-list/record-caption";
import type {
  ShelfCardContext,
  ShelfCardFactItem,
  ShelfCardOverride,
} from "~/entity/list-columns/types";
import { CategoryLabel } from "~/entity/presentation/category-label";
import { formatCurrency, formatUnits } from "~/lib/number-format";

type InventoryListItem = z.infer<typeof inventoryListItemOut>;

const DEFAULT_APPAREL_CARD_FIELDS = [
  "valuation",
  "size",
  "color",
  "location",
  "maker",
  "quantity",
] as const;

const DEFAULT_GENERAL_CARD_FIELDS = [
  "valuation",
  "category",
  "location",
  "quantity",
  "owner",
] as const;

function formatInventoryPrice(amount: number, fixedCents = false): string {
  if (fixedCents) {
    return formatCurrency(amount, 2, { fixedCents: true });
  }
  const whole = Math.abs(amount - Math.round(amount)) < 0.005;
  return formatCurrency(amount, whole ? 0 : 2, { fixedCents: !whole });
}

/**
 * Paid acquisition valuation takes precedence; when unvalued, fall back to the
 * product's saved/retail price with an explicit `List` label so paid totals and
 * retail references stay distinguishable at a glance.
 */
export function InventoryPriceDisplay({
  valuation,
  productPrice,
  showUnpriced = false,
  compact = false,
  fixedCents = false,
}: {
  valuation: number | null;
  productPrice: number | null;
  showUnpriced?: boolean;
  compact?: boolean;
  fixedCents?: boolean;
}) {
  if (valuation !== null) {
    return (
      <span className="font-mono font-semibold text-foreground-strong tabular-nums">
        {formatInventoryPrice(valuation, fixedCents)}
      </span>
    );
  }
  if (productPrice !== null) {
    return (
      <span
        className="inline-flex items-baseline gap-1 font-mono font-medium text-muted-foreground tabular-nums"
        title="Product valuation price per item (paid average, else best saved Price); this stock entry has no valuation"
      >
        <span className="font-sans text-2xs font-medium tracking-[0.02em] text-muted-foreground">
          List
        </span>
        <span className={compact ? "text-xs" : "text-sm"}>
          {formatInventoryPrice(productPrice, fixedCents)}
        </span>
      </span>
    );
  }
  if (!showUnpriced) return null;
  return (
    <span className="font-sans text-2xs font-normal text-muted-foreground">
      Unpriced
    </span>
  );
}

export function inventoryColorFactFor(
  product: InventoryListItem["product"],
): ProductColorFact | null {
  if (product.colorFact) return product.colorFact;
  const name = product.color?.trim() ? product.color.trim() : null;
  const primary = fieldValueOf(product.fields.colorFamily);
  const secondary = fieldValueOf(product.fields.secondaryColorFamily);
  const families = [primary, secondary].filter(
    (family): family is NonNullable<typeof family> => family != null,
  );
  if (!name && families.length === 0) return null;
  return {
    name,
    families,
    pattern: "unknown",
    hexes: [],
    from: null,
  };
}

function isFilteredToSingleOwner(
  columnFilters: ReadonlyArray<{ id: string; value: unknown }>,
): boolean {
  const filter = columnFilters.find(
    (candidate) => candidate.id === "ownerLedgerPartyId",
  );
  if (!filter) return false;
  if (Array.isArray(filter.value)) return filter.value.length === 1;
  return typeof filter.value === "string" && filter.value.length > 0;
}

function formatCompactQuantity(amount: {
  value: number;
  unit: string;
}): string {
  return `${formatUnits(amount.value)} ${amount.unit}`;
}

function buildSpecStrip(params: {
  compact: boolean;
  fieldSet: ReadonlySet<string>;
  size: string | null;
  colorFact: ProductColorFact | null;
  showNonSingleAmount: boolean;
  amount: { value: number; unit: string } | null | undefined;
}): ReactNode | undefined {
  if (params.compact) return undefined;

  const specItems: ReactNode[] = [];
  if (params.fieldSet.has("size") && params.size) {
    specItems.push(<SizeLabel key="size" value={params.size} size="sm" />);
  }
  if (params.fieldSet.has("color") && params.colorFact) {
    specItems.push(
      <span
        key="color"
        className="inline-flex min-w-0 items-center truncate text-xs text-muted-foreground"
      >
        <ColorLabel color={params.colorFact} size="sm" />
      </span>,
    );
  }
  if (
    params.showNonSingleAmount &&
    params.amount &&
    params.fieldSet.has("valuation")
  ) {
    specItems.push(
      <span
        key="qty"
        className="inline-flex shrink-0 items-center rounded-chip bg-well px-1.5 py-0.5 font-mono text-2xs font-medium text-muted-foreground tabular-nums"
      >
        {formatCompactQuantity(params.amount)}
      </span>,
    );
  }

  return specItems.length > 0 ? <>{specItems}</> : undefined;
}

function buildShelfFacts(params: {
  row: InventoryListItem;
  compact: boolean;
  fieldSet: ReadonlySet<string>;
  brandName: string | null | undefined;
  showNonSingleAmount: boolean;
  amount: { value: number; unit: string } | null | undefined;
  owner: { id: string; name: string } | null;
  showOwner: boolean;
}): ShelfCardFactItem[] {
  const { row, compact, fieldSet, brandName } = params;
  const facts: ShelfCardFactItem[] = [];
  const leadParts: ReactNode[] = [];

  if (
    compact &&
    params.showNonSingleAmount &&
    params.amount &&
    fieldSet.has("valuation")
  ) {
    leadParts.push(
      <span
        key="qty"
        className="shrink-0 font-mono text-2xs font-medium text-foreground tabular-nums"
      >
        {formatCompactQuantity(params.amount)}
      </span>,
    );
  }
  if (fieldSet.has("location") && row.location) {
    leadParts.push(
      <EntityRefLink key="location" entity="location" data={row.location} />,
    );
  }
  if (fieldSet.has("maker") && brandName) {
    leadParts.push(
      <span
        key="maker"
        className="min-w-0 truncate text-xs text-muted-foreground"
      >
        {brandName}
      </span>,
    );
  } else if (fieldSet.has("category") && row.product.category) {
    leadParts.push(
      <CategoryLabel key="category" category={row.product.category} />,
    );
  }

  if (leadParts.length > 0) {
    facts.push({
      key: "lead",
      node: (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {leadParts}
        </span>
      ),
    });
  }

  if (
    !compact &&
    fieldSet.has("category") &&
    fieldSet.has("maker") &&
    brandName &&
    row.product.category
  ) {
    facts.push({
      key: "category",
      label: "Category",
      node: <CategoryLabel category={row.product.category} />,
    });
  }

  if (!compact && params.showOwner && params.owner) {
    facts.push({
      key: "owner",
      label: "Owner",
      node: (
        <EntityRefLink
          entity="ledgerParty"
          id={params.owner.id}
          name={params.owner.name}
        />
      ),
    });
  }

  return facts;
}

/**
 * Spec-card presentation for Inventory shelf views (Wardrobe, Books, Records,
 * My stuff, Needs a home, and All): reads the active saved view's
 * `inventoryPresentation.cardFields`, promotes price to the leading figure
 * slot, elides single-unit `1 each` and filter-redundant owners, and renders
 * size + color on a dedicated spec strip.
 */
export function buildInventoryShelfCard(
  row: InventoryListItem,
  context: ShelfCardContext,
): ShelfCardOverride {
  const categoryFeature = row.product.fields.categoryFeature
    ? fieldValueOf(row.product.fields.categoryFeature)
    : null;
  const isApparel = categoryFeature === "apparel";
  const declaredFields =
    context.activeView?.inventoryPresentation?.cardFields ??
    (isApparel ? DEFAULT_APPAREL_CARD_FIELDS : DEFAULT_GENERAL_CARD_FIELDS);
  const fieldSet = new Set<string>(declaredFields);

  const valuation = row.fields.valuation
    ? (fieldValueOf(row.fields.valuation) ?? null)
    : null;
  const productPrice = row.product.fields.price
    ? (fieldValueOf(row.product.fields.price) ?? null)
    : null;
  const amount = row.fields.amount ? fieldValueOf(row.fields.amount) : null;
  const showNonSingleAmount =
    fieldSet.has("quantity") &&
    amount != null &&
    !isSingleUnitEachAmount(amount);

  const size = row.product.size?.trim() ? row.product.size.trim() : null;
  const colorFact = inventoryColorFactFor(row.product);
  const brandName = row.product.fields.brandName
    ? fieldValueOf(row.product.fields.brandName)
    : null;
  const effectiveOwnership = row.fields.effectiveOwnership
    ? fieldValueOf(row.fields.effectiveOwnership)
    : null;
  const owner = effectiveOwnership?.effectiveOwner ?? null;
  const showOwner =
    fieldSet.has("owner") &&
    !isFilteredToSingleOwner(context.columnFilters) &&
    owner != null;

  const figure = fieldSet.has("valuation") ? (
    <InventoryPriceDisplay
      valuation={valuation}
      productPrice={productPrice}
      showUnpriced={!context.compact}
      compact={context.compact}
    />
  ) : showNonSingleAmount && amount ? (
    formatCompactQuantity(amount)
  ) : undefined;

  const specStrip = buildSpecStrip({
    compact: context.compact,
    fieldSet,
    size,
    colorFact,
    showNonSingleAmount,
    amount,
  });

  const facts = buildShelfFacts({
    row,
    compact: context.compact,
    fieldSet,
    brandName,
    showNonSingleAmount,
    amount,
    owner,
    showOwner,
  });

  const qualityRaw = row.fields.dataQuality
    ? fieldValueOf(row.fields.dataQuality)
    : null;
  const metaBadge =
    qualityRaw && qualityRaw.gaps.length > 0 ? (
      <DataQualityValue
        quality={{ status: qualityRaw.status, missing: qualityRaw.gaps.length }}
        compact
      />
    ) : undefined;

  return {
    // Use clean product title when location is already displayed on the card
    // (or in Needs a home where the location is "Unknown") so location is never duplicated.
    title: row.product.name,
    figure,
    specStrip,
    facts,
    metaBadge,
  };
}
