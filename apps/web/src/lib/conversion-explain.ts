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
  toWAmount,
  toWUnitMapping,
} from "~/lib/unit-mapping-utils";
import { unitKindOrNull, wasm } from "~/lib/wasm";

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

const nutritionKindFor = (kind: SpendTarget): AmountKind | null => {
  if (kind === "calories" || kind.startsWith("nutrient:")) {
    return kind as AmountKind;
  }
  if (kind.startsWith("other:")) {
    const unitKind = unitKindOrNull(kind.slice("other:".length));
    if (unitKind === "calories" || unitKind?.startsWith("nutrient:")) {
      return unitKind as AmountKind;
    }
  }
  return null;
};

/**
 * Format a converted amount for display, preserving zero-lower ranges like
 * `$0 - $4` or `0 - 100 g` where the engine's default range formatter drops 0.
 */
export const formatConvertedAmount = (amount: WAmount): string => {
  if (
    amount.value === 0 &&
    amount.upper_value != null &&
    amount.upper_value > 0
  ) {
    const upper = wasm.format_amount({
      value: amount.upper_value,
      unit: amount.unit,
    });
    return isMoneyUnit(amount.unit)
      ? `${wasm.format_amount({ value: 0, unit: amount.unit })} - ${upper}`
      : `0 - ${upper}`;
  }
  return wasm.format_amount(amount);
};

const isMoneyNode = (unit: string): boolean =>
  unit === "cent" || unit === "dollar";

const displayStep = (step: WConversionStep) => {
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
};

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
  const steps = path.map(displayStep);
  const first = steps[0];
  if (!first) return "";
  return [
    first.from,
    ...steps.map((s) => `×${fmtFactor(s.factor)}→ ${s.to}`),
  ].join(" ");
};

const exactUnitFactor = (fromUnit: string, toUnit: string): number | null => {
  const probeKind: AmountKind = toUnit === "kcal" ? "weight" : "calories";
  const probeUnit = probeKind === "weight" ? "g" : "kcal";
  try {
    const res = wasm.conv_amount_to_kind(
      [{ a: { value: 1, unit: toUnit }, b: { value: 1, unit: probeUnit } }],
      probeKind,
      { value: 1, unit: fromUnit },
    );
    return Number.isFinite(res.value) && res.value > 0 ? res.value : null;
  } catch {
    return null;
  }
};

const normalizedUnitLabel = (rawUnit: string): string => {
  const trimmed = rawUnit.trim();
  if (isMoneyUnit(trimmed)) {
    const factor = exactUnitFactor(trimmed, "dollar");
    return factor != null && Math.abs(factor - 0.01) <= 1e-12
      ? "cent"
      : "dollar";
  }
  const formatted = wasm.format_amount({ value: 1, unit: trimmed });
  return formatted.startsWith("1 ") ? formatted.slice(2) : trimmed;
};

const prependLeadingStep = (
  rawUnit: string,
  steps: readonly WConversionStep[],
): WConversionStep[] => {
  const first = steps[0];
  if (!first) return [];
  const factor = exactUnitFactor(rawUnit, first.from_unit);
  if (factor == null || Math.abs(factor - 1) <= 1e-12) return [...steps];
  return [
    {
      from_unit: normalizedUnitLabel(rawUnit),
      to_unit: first.from_unit,
      factor,
    },
    ...steps,
  ];
};

const isCentUnit = (unit: string): boolean => {
  const factor = exactUnitFactor(unit, "dollar");
  return factor != null && Math.abs(factor - 0.01) <= 1e-12;
};

const approxEqual = (a: number, b: number): boolean =>
  Math.abs(a - b) <= Math.max(1e-9, Math.max(Math.abs(a), Math.abs(b)) * 1e-4);

/**
 * Only return a single-factor path when replaying its displayed factors
 * multiplies both ends of `input` out to `result`. Ranged rates omit the path
 * rather than showing one misleading factor.
 */
const verifiedPath = (
  input: Amount,
  result: WAmount | undefined,
  steps: readonly WConversionStep[] | undefined,
): readonly WConversionStep[] | undefined => {
  if (!result || !steps || steps.length === 0) return undefined;
  const totalFactor = steps.reduce(
    (acc, step) => acc * displayStep(step).factor,
    1,
  );
  if (!Number.isFinite(totalFactor)) return undefined;
  const highInput = input.upperValue ?? input.value;
  const highResult = result.upper_value ?? result.value;
  return approxEqual(input.value * totalFactor, result.value) &&
    approxEqual(highInput * totalFactor, highResult)
    ? steps
    : undefined;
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

const moneyInStepsFor = (
  inputUnit: string,
  bought: BoughtAmount,
): WConversionStep[] => {
  const forward = prependLeadingStep(bought.amount.unit, bought.rate.steps);
  const inverted = invertSteps(forward);
  if (inverted.length === 0) return [];
  return isCentUnit(inputUnit)
    ? [{ from_unit: "cent", to_unit: "dollar", factor: 0.01 }, ...inverted]
    : inverted;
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
  const moneySteps =
    moneyExplained?.path && moneyExplained.path.length > 0
      ? moneyExplained.path
      : isCentUnit(inputAmount.unit)
        ? [{ from_unit: "cent", to_unit: "dollar", factor: 0.01 }]
        : undefined;

  const nonMoneyKinds = kinds.filter((kind) => kind !== "money");
  const hasNutrition = nonMoneyKinds.some(
    (kind) => nutritionKindFor(kind) != null,
  );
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
      const result = toWAmount(bought.amount);
      const steps = moneyInStepsFor(inputAmount.unit, bought);
      resolvedByKind.set(kind, {
        kind,
        result,
        path: verifiedPath(inputAmount, result, steps),
        averaged: bought.rate.averaged ?? null,
        productId: bought.productId,
        productName: productById.get(bought.productId)?.name ?? null,
      });
      continue;
    }

    // A zero-valued nutrient has no inverse rate in `spendOnProducts`; buy
    // weight (or volume) first and convert using that same product's nutrition.
    const nutritionKind = nutritionKindFor(kind);
    if (nutritionKind) {
      const baseBought =
        boughtByKind.get("weight") ?? boughtByKind.get("volume");
      const supplier = baseBought
        ? productById.get(baseBought.productId)
        : undefined;
      if (baseBought && supplier) {
        const [converted] = wasm.conv_amount_explain_kinds(
          ownPhysicalFor(supplier),
          [nutritionKind],
          toWAmount(baseBought.amount),
        );
        if (
          converted?.result &&
          converted.result.value === 0 &&
          (converted.result.upper_value ?? 0) === 0
        ) {
          const baseSteps = moneyInStepsFor(inputAmount.unit, baseBought);
          const tailSteps = converted.path
            ? prependLeadingStep(baseBought.amount.unit, converted.path)
            : [];
          const steps =
            baseSteps.length > 0 && tailSteps.length > 0
              ? [...baseSteps, ...tailSteps]
              : tailSteps;
          resolvedByKind.set(kind, {
            kind,
            result: converted.result,
            path: verifiedPath(inputAmount, converted.result, steps),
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
      return {
        kind,
        result: dollars,
        path: verifiedPath(inputAmount, dollars, moneySteps),
      };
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
  const engineAmount = toWAmount(inputAmount);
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
      const steps = entry?.path
        ? prependLeadingStep(inputAmount.unit, entry.path)
        : undefined;
      byKind.set(kind, {
        kind,
        result: entry?.result,
        path: verifiedPath(inputAmount, entry?.result, steps),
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
    const steps = entry?.path
      ? prependLeadingStep(inputAmount.unit, entry.path)
      : undefined;
    byKind.set(kind, {
      kind,
      result: entry?.result,
      path: verifiedPath(inputAmount, entry?.result, steps),
    });
  }
  if (winningMoney) {
    const steps = prependLeadingStep(
      inputAmount.unit,
      winningMoney.quote.steps,
    );
    byKind.set("money", {
      kind: "money",
      result: winningMoney.quote.price,
      path: verifiedPath(inputAmount, winningMoney.quote.price, steps),
      averaged: winningMoney.quote.averaged ?? null,
      productId: winningMoney.product.id,
      productName: winningMoney.product.name,
    });
  }
  return kinds.map((kind) => byKind.get(kind) ?? { kind });
};
