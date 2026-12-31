import type {
  AmountKind,
  WAmount,
  WAveragedPrices,
  WConversionStep,
  WPriceQuote,
} from "@cubby/recipebridge";
import type { Amount } from "@cubby/schemas/codec";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type { UnitMapping } from "@cubby/schemas/unitmapping";

import { isMoneyMapping, isMoneyUnit } from "~/lib/price-mapping-utils";
import {
  type BoughtAmount,
  getAllUnitMappingsFromProduct,
  type ProductQuoteInput,
  quoteProducts,
  spendOnProducts,
  type SpendTarget,
  toWUnitMapping,
} from "~/lib/unit-mapping-utils";
import { wasm } from "~/lib/wasm";

export interface AmountKindExplanation {
  kind: SpendTarget;
  result?: WAmount;
  path?: readonly WConversionStep[];
  /** Average-price groups behind a money quote or inverse, when averaged. */
  averaged?: WAveragedPrices | null;
  /** Product that supplied the winning money quote or inverse. */
  productId?: ProductShortcode;
  productName?: string | null;
  /** Plain-words explanation when money-in has no single answer (free / possibly free). */
  unavailableReason?: string;
}

const isNutritionKind = (
  kind: SpendTarget,
): kind is "calories" | `nutrient:${string}` =>
  kind === "calories" || kind.startsWith("nutrient:");

const toEngineAmount = (value: Amount): WAmount => ({
  value: value.value,
  unit: value.unit,
  ...(value.upperValue != null ? { upper_value: value.upperValue } : {}),
});

const isMoneyNode = (unit: string): boolean =>
  unit === "cent" || unit === "dollar";

/**
 * Render an explained conversion path compactly, e.g. `each ×4→ $` or
 * `$ ×0.25→ each`. Money steps display in dollars rather than the engine's
 * internal cent node.
 */
export const formatConversionPath = (
  path: readonly WConversionStep[],
): string => {
  const fmtFactor = (f: number) =>
    Number.parseFloat(f.toPrecision(4)).toString();
  const steps = path.map((step) => {
    let from = step.from_unit;
    let to = step.to_unit;
    let factor = step.factor;
    if (from === "cent" && !isMoneyNode(to)) {
      from = "$";
      factor *= 100;
    } else if (from === "dollar") {
      from = "$";
    }
    if (to === "cent" && !isMoneyNode(from)) {
      to = "$";
      factor /= 100;
    } else if (to === "dollar") {
      to = "$";
    }
    return { from, to, factor };
  });
  const first = steps[0];
  if (!first) return "";
  return [
    first.from,
    ...steps.map((s) => `×${fmtFactor(s.factor)}→ ${s.to}`),
  ].join(" ");
};

const invertSteps = (steps: readonly WConversionStep[]): WConversionStep[] => {
  const inverted: WConversionStep[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]!;
    const factor = 1 / step.factor;
    if (!Number.isFinite(factor) || factor <= 0) return [];
    inverted.push({
      from_unit: step.to_unit,
      to_unit: step.from_unit,
      factor,
    });
  }
  return inverted;
};

/** One canonical unit to probe when checking why `spendOnProducts` returned null. */
const probeUnitForKind = (kind: SpendTarget): string | null => {
  if (kind === "weight") return "g";
  if (kind === "volume") return "ml";
  if (kind === "calories") return "kcal";
  if (kind === "time") return "second";
  if (kind === "length") return "inch";
  if (kind.startsWith("nutrient:")) return kind.slice("nutrient:".length);
  if (kind.startsWith("other:")) return kind.slice("other:".length);
  return null;
};

const pickCheapestQuote = (
  products: readonly ProductQuoteInput[],
  quotes: readonly (WPriceQuote | null)[],
): { product: ProductQuoteInput; quote: WPriceQuote } | null => {
  let best: { product: ProductQuoteInput; quote: WPriceQuote } | null = null;
  for (let i = 0; i < products.length; i++) {
    const product = products[i]!;
    const quote = quotes[i] ?? null;
    if (!quote) continue;
    if (
      !best ||
      quote.price.value < best.quote.price.value ||
      (quote.price.value === best.quote.price.value &&
        product.id < best.product.id)
    ) {
      best = { product, quote };
    }
  }
  return best;
};

const explainMoneyIn = (
  products: readonly ProductQuoteInput[],
  kinds: readonly SpendTarget[],
  inputAmount: Amount,
  engineAmount: WAmount,
): AmountKindExplanation[] => {
  const [moneyExplained] = kinds.includes("money")
    ? wasm.conv_amount_explain_kinds([], ["money"], engineAmount)
    : [];
  const dollars = kinds.includes("money")
    ? (moneyExplained?.result ??
      wasm.conv_amount_to_kind([], "money", engineAmount))
    : undefined;

  const nonMoneyKinds = kinds.filter((kind) => kind !== "money");
  const hasNutrition = nonMoneyKinds.some(isNutritionKind);
  const spendKinds: SpendTarget[] = [
    ...new Set<SpendTarget>([
      ...nonMoneyKinds,
      ...(hasNutrition ? (["weight", "volume"] as const) : []),
    ]),
  ];
  const boughtList =
    spendKinds.length > 0
      ? spendOnProducts(products, inputAmount, spendKinds)
      : [];
  const boughtByKind = new Map<SpendTarget, BoughtAmount>();
  for (let i = 0; i < spendKinds.length; i++) {
    const bought = boughtList[i];
    if (bought) boughtByKind.set(spendKinds[i]!, bought);
  }

  const productById = new Map(products.map((p) => [p.id, p]));
  const ownPhysicalById = new Map<
    ProductShortcode,
    ReturnType<typeof toWUnitMapping>[]
  >();
  const ownPhysicalFor = (product: ProductQuoteInput) => {
    let cached = ownPhysicalById.get(product.id);
    if (!cached) {
      cached = getAllUnitMappingsFromProduct(product)
        .filter((mapping) => !isMoneyMapping(mapping))
        .map(toWUnitMapping);
      ownPhysicalById.set(product.id, cached);
    }
    return cached;
  };

  const resolvedByKind = new Map<SpendTarget, AmountKindExplanation>();
  const unresolvedKinds: SpendTarget[] = [];

  for (const kind of nonMoneyKinds) {
    const bought = boughtByKind.get(kind);
    if (bought) {
      const steps = invertSteps(bought.rate.steps);
      resolvedByKind.set(kind, {
        kind,
        result: toEngineAmount(bought.amount),
        path: steps.length > 0 ? steps : undefined,
        averaged: bought.rate.averaged ?? null,
        productId: bought.productId,
        productName: productById.get(bought.productId)?.name ?? null,
      });
      continue;
    }

    // A zero-valued nutrient has no inverse rate in `spendOnProducts`; buy
    // weight (or volume) first and convert using that same product's nutrition.
    if (isNutritionKind(kind)) {
      const baseBought =
        boughtByKind.get("weight") ?? boughtByKind.get("volume");
      const supplier = baseBought
        ? productById.get(baseBought.productId)
        : undefined;
      if (baseBought && supplier) {
        const [converted] = wasm.conv_amount_explain_kinds(
          ownPhysicalFor(supplier),
          [kind],
          toEngineAmount(baseBought.amount),
        );
        if (
          converted?.result &&
          converted.result.value === 0 &&
          (converted.result.upper_value ?? 0) === 0
        ) {
          const baseSteps = invertSteps(baseBought.rate.steps);
          const steps =
            baseSteps.length > 0 && converted.path?.length
              ? [...baseSteps, ...converted.path]
              : converted.path;
          resolvedByKind.set(kind, {
            kind,
            result: converted.result,
            path: steps,
            averaged: baseBought.rate.averaged ?? null,
            productId: baseBought.productId,
            productName: supplier.name,
          });
          continue;
        }
      }
    }

    unresolvedKinds.push(kind);
  }

  // Distinguish a zero / possibly-zero price from an unconvertible kind.
  const nonNegativeInput =
    inputAmount.value >= 0 &&
    (inputAmount.upperValue == null || inputAmount.upperValue >= 0);
  if (unresolvedKinds.length > 0 && nonNegativeInput) {
    const probes = unresolvedKinds.flatMap((kind) => {
      const unit = probeUnitForKind(kind);
      return unit ? [{ kind, amount: { value: 1, unit } }] : [];
    });
    if (probes.length > 0) {
      const probeQuotes = quoteProducts(
        products.map((product) => ({
          product,
          amounts: probes.map((probe) => probe.amount),
        })),
      );
      for (let j = 0; j < probes.length; j++) {
        const probe = probes[j]!;
        const cheapest = pickCheapestQuote(
          products,
          probeQuotes.map((row) => row[j] ?? null),
        );
        if (cheapest && cheapest.quote.price.value <= 0) {
          const mayBePositive =
            cheapest.quote.price.upper_value != null &&
            cheapest.quote.price.upper_value > 0;
          resolvedByKind.set(probe.kind, {
            kind: probe.kind,
            unavailableReason: mayBePositive
              ? "May be free, so there's no single amount"
              : "Free, so any amount costs $0",
            averaged: cheapest.quote.averaged ?? null,
            productId: cheapest.product.id,
            productName: cheapest.product.name,
          });
        }
      }
    }
  }

  return kinds.map((kind): AmountKindExplanation => {
    if (kind === "money") {
      return { kind, result: dollars, path: moneyExplained?.path };
    }
    return resolvedByKind.get(kind) ?? { kind };
  });
};

/**
 * Convert one amount to each requested kind or `other:<unit>` target. Linked
 * products supply every price through `quoteProducts` (money out) and
 * `spendOnProducts` (money in), each using its own sizes only. Physical
 * conversions still pool across linked products.
 */
export const explainAmountConversion = (
  mappings: UnitMapping[],
  products: readonly ProductQuoteInput[],
  kinds: readonly SpendTarget[],
  inputAmount: Amount,
): AmountKindExplanation[] => {
  const engineAmount = toEngineAmount(inputAmount);
  const explainableKinds = kinds.filter(
    (kind): kind is AmountKind => !kind.startsWith("other:"),
  );

  if (products.length === 0) {
    const explained = wasm.conv_amount_explain_kinds(
      mappings.map(toWUnitMapping),
      explainableKinds,
      engineAmount,
    );
    const byKind = new Map<SpendTarget, AmountKindExplanation>();
    for (let i = 0; i < explainableKinds.length; i++) {
      const kind = explainableKinds[i]!;
      const entry = explained[i];
      byKind.set(kind, {
        kind,
        result: entry?.result,
        path: entry?.path,
      });
    }
    return kinds.map((kind) => byKind.get(kind) ?? { kind });
  }

  if (isMoneyUnit(inputAmount.unit)) {
    return explainMoneyIn(products, kinds, inputAmount, engineAmount);
  }

  const physical = mappings
    .filter((mapping) => !isMoneyMapping(mapping))
    .map(toWUnitMapping);

  const winningMoney = kinds.includes("money")
    ? pickCheapestQuote(
        products,
        quoteProducts(
          products.map((product) => ({ product, amounts: [inputAmount] })),
        ).map((row) => row[0] ?? null),
      )
    : null;

  const physicalKinds = explainableKinds.filter((kind) => kind !== "money");
  const physicalExplained =
    physicalKinds.length > 0
      ? wasm.conv_amount_explain_kinds(physical, physicalKinds, engineAmount)
      : [];
  const byKind = new Map<SpendTarget, AmountKindExplanation>();
  for (let i = 0; i < physicalKinds.length; i++) {
    const kind = physicalKinds[i]!;
    const entry = physicalExplained[i];
    byKind.set(kind, {
      kind,
      result: entry?.result,
      path: entry?.path,
    });
  }
  if (winningMoney) {
    byKind.set("money", {
      kind: "money",
      result: winningMoney.quote.price,
      path: winningMoney.quote.steps,
      averaged: winningMoney.quote.averaged ?? null,
      productId: winningMoney.product.id,
      productName: winningMoney.product.name,
    });
  }
  return kinds.map((kind) => byKind.get(kind) ?? { kind });
};
