import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";

type GoodsLine = Pick<
  ExtractedPurchaseLine,
  "lineKind" | "costType" | "sku" | "productUrl" | "imageUrl"
>;

type PricedGoodsLine = GoodsLine & { amount: number | null };

function hasTypedGoodsEvidence(line: GoodsLine) {
  return line.costType === "materials" || line.costType === "tools";
}

export function hasGoodsEvidence(line: GoodsLine) {
  return (
    line.lineKind === "principal" &&
    (hasTypedGoodsEvidence(line) ||
      (line.costType === undefined &&
        Boolean(line.sku || line.productUrl || line.imageUrl)))
  );
}

/** A goods line can bind to a uniquely proven Product, even when it is free. */
export function canBindProvenGoods(line: PricedGoodsLine) {
  return hasGoodsEvidence(line) && (line.amount === null || line.amount >= 0);
}

/** An explicit, uniquely proven Product can identify a priced untyped principal. */
export function canBindReceiptProduct(
  line: PricedGoodsLine,
  automatic = false,
) {
  return (
    line.amount !== null &&
    (canBindProvenGoods(line) ||
      (!automatic &&
        line.amount > 0 &&
        line.lineKind === "principal" &&
        line.costType === undefined))
  );
}

/** A receipt must positively price and classify goods to create a Product. */
export function canCreateReceiptProduct(line: PricedGoodsLine) {
  return (
    line.lineKind === "principal" &&
    hasTypedGoodsEvidence(line) &&
    (line.amount ?? 0) > 0
  );
}

const GIFT_CARD_TITLE = /\b(?:e-?gift|gift)[\s-]*cards?\b/iu;
const SERVICE_TITLE =
  /\b(?:membership|subscription|protection\s+plan|extended\s+warranty|installation\s+service|delivery\s+fee|service\s+fee)\b/iu;
/**
 * Unresolved mail-template variables (e.g. `@@totalCurrentPaidAndFreeStorageWithUnit@@`,
 * `@@ plan @@`, `{{plan_name}}`, `${tier}`) collapse distinct tiers onto one literal string.
 */
const UNRESOLVED_TEMPLATE_TOKEN =
  /@@[^@\n]+@@|\{\{[^}\n]+\}\}|\$\{[^}\n]+\}|%\([^)\n]+\)[sd]/u;
/**
 * Bare subscription tier words with no service/product name (e.g.
 * `"Individual (Automatic Renewal)"`, `"Premium Family (Monthly)"`, `"Individual (12 Months)"`,
 * `"Annual Plan"`, `"Automatic Renewal"`).
 */
const BILLING_WORDS = new Set([
  "renewal",
  "renew",
  "renewing",
  "monthly",
  "annual",
  "annually",
  "yearly",
  "weekly",
  "quarterly",
  "plan",
  "tier",
  "billing",
  "subscription",
  "membership",
  "trial",
]);
const DURATION_UNIT_WORDS = new Set([
  "month",
  "months",
  "year",
  "years",
  "week",
  "weeks",
  "day",
  "days",
]);
const RENEWAL_MODIFIER_WORDS = new Set(["automatic", "auto", "recurring"]);
const BARE_TIER_WORDS = new Set([
  "individual",
  "family",
  "premier",
  "standard",
  "basic",
  "plus",
  "pro",
  "premium",
  "student",
  "duo",
  "team",
  "enterprise",
  "personal",
  "starter",
  "essential",
]);

/** Whether a receipt title contains an unresolved template placeholder. */
export const hasUnresolvedTitlePlaceholder = (title: string): boolean =>
  UNRESOLVED_TEMPLATE_TOKEN.test(title);

/** Whether a receipt title names only a generic subscription tier without the service. */
export function isBareGenericTierTitle(title: string): boolean {
  const tokens = title
    .toLowerCase()
    .replace(/[()[\]{}]/g, " ")
    .match(/[\p{L}\p{N}]+/gu);
  if (!tokens?.length) return false;
  const hasBillingWord = tokens.some((token) => BILLING_WORDS.has(token));
  const hasDurationUnit = tokens.some((token) =>
    DURATION_UNIT_WORDS.has(token),
  );
  if (!hasBillingWord && !hasDurationUnit) {
    return tokens.length === 1 && BARE_TIER_WORDS.has(tokens[0]);
  }
  const substantive = tokens.filter(
    (token) =>
      !BILLING_WORDS.has(token) &&
      !DURATION_UNIT_WORDS.has(token) &&
      !RENEWAL_MODIFIER_WORDS.has(token) &&
      !/^\d+$/u.test(token),
  );
  if (!hasBillingWord && substantive.length === 0) return false;
  return substantive.every((token) => BARE_TIER_WORDS.has(token));
}

/**
 * Receipt titles that cannot safely auto-create or title-match a Product on
 * their own because they omit the underlying product/tier identity.
 */
export const isAmbiguousReceiptTitle = (title: string): boolean =>
  hasUnresolvedTitlePlaceholder(title) || isBareGenericTierTitle(title);

/**
 * A weighed produce item's fractional printed weight (e.g. `(0.53 lb)`), kept
 * on the Expense but stripped from the Product name. Whole-integer package
 * sizes like `(5 lb)` are preserved.
 */
const WEIGHED_SUFFIX = /\s*\(\d+\.\d+\s*lbs?\)$/iu;

/** The Product name a line proposes: its title without a weight. */
export const lineProductName = (title: string) =>
  title.trim().replace(WEIGHED_SUFFIX, "").trim();

/** Whether a title names something to stock, not a service, gift card, or ambiguous placeholder. */
export const namesStock = (title: string) =>
  !SERVICE_TITLE.test(title) &&
  !GIFT_CARD_TITLE.test(title) &&
  !isAmbiguousReceiptTitle(title);
