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
import { formatUnitPrice } from "~/lib/unit-price-format";
import { unitKindOrNull, wasm } from "~/lib/wasm";

export interface AmountKindExplanation {
  kind: SpendTarget;
  result?: WAmount;
  path?: readonly WConversionStep[];
  /** Verified path string computed once at the precision that replays to `result`. */
  pathText?: string;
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

const isMoneyNode = (unit: string): boolean =>
  unit === "cent" || unit === "dollar";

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

const isCentUnit = (unit: string): boolean => {
  const factor = exactUnitFactor(unit, "dollar");
  return factor != null && Math.abs(factor - 0.01) <= 1e-12;
};

const formatMoneyScalar = (dollars: number): string => {
  if (dollars > 0 && dollars < 0.01) return formatUnitPrice(dollars);
  return wasm.format_amount({ value: dollars, unit: "dollar" });
};

/**
 * Format a converted amount for display:
 * - preserves zero-lower ranges (`$0 - $4`, `0 - 100 g`) where the engine's
 *   default range formatter drops 0;
 * - keeps sub-cent positive money amounts legible via `formatUnitPrice`
 *   (`$0.004`, `$0 - $0.004`) while keeping exact zero as `$0`.
 */
export const formatConvertedAmount = (amount: WAmount): string => {
  if (isMoneyUnit(amount.unit)) {
    const scale = isCentUnit(amount.unit) ? 0.01 : 1;
    const low = amount.value * scale;
    const high =
      amount.upper_value != null ? amount.upper_value * scale : undefined;
    if (high != null && high !== low) {
      return `${formatMoneyScalar(low)} - ${formatMoneyScalar(high)}`;
    }
    return formatMoneyScalar(low);
  }
  if (
    amount.value === 0 &&
    amount.upper_value != null &&
    amount.upper_value > 0
  ) {
    const upper = wasm.format_amount({
      value: amount.upper_value,
      unit: amount.unit,
    });
    return `0 - ${upper}`;
  }
  return wasm.format_amount(amount);
};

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

const MIN_STEP_DIGITS = 4;
const MAX_STEP_DIGITS = 8;

const formatDisplaySteps = (
  steps: readonly ReturnType<typeof displayStep>[],
  digits: number,
): { text: string; factors: number[] } | null => {
  const first = steps[0];
  if (!first) return null;
  const factors: number[] = [];
  const parts = [first.from];
  for (const step of steps) {
    const printed = Number.parseFloat(step.factor.toPrecision(digits));
    if (!Number.isFinite(printed)) return null;
    factors.push(printed);
    parts.push(`×${printed.toString()}→ ${step.to}`);
  }
  return { text: parts.join(" "), factors };
};

const hasRange = (amount: WAmount | undefined): boolean =>
  amount != null &&
  amount.upper_value != null &&
  amount.upper_value !== amount.value;

const isSinglePositiveInput = (input: Amount): boolean =>
  input.value > 0 &&
  (input.upperValue == null || input.upperValue === input.value);

/**
 * Verify steps using the factors as printed: start at 4 significant digits and
 * add digits only until replaying the printed factors formats to the exact
 * shown answer. Ranged rates are rejected explicitly before checking replay.
 */
const verifyPath = (
  input: Amount,
  result: WAmount | undefined,
  steps: readonly WConversionStep[] | undefined,
  rangedRate: boolean,
): { path: readonly WConversionStep[]; pathText: string } | undefined => {
  if (rangedRate || !result || !steps || steps.length === 0) return undefined;
  const expectedText = formatConvertedAmount(result);
  const normalized = steps.map(displayStep);
  const hasInputRange =
    input.upperValue != null && input.upperValue !== input.value;
  for (let digits = MIN_STEP_DIGITS; digits <= MAX_STEP_DIGITS; digits++) {
    const formatted = formatDisplaySteps(normalized, digits);
    if (!formatted) return undefined;
    const low = formatted.factors.reduce((acc, f) => acc * f, input.value);
    const high = hasInputRange
      ? formatted.factors.reduce((acc, f) => acc * f, input.upperValue!)
      : undefined;
    if (!Number.isFinite(low) || (high != null && !Number.isFinite(high))) {
      return undefined;
    }
    const replayed: WAmount = {
      value: low,
      unit: result.unit,
      ...(high != null ? { upper_value: high } : {}),
    };
    if (formatConvertedAmount(replayed) === expectedText) {
      return { path: steps, pathText: formatted.text };
    }
  }
  return undefined;
};

const normalizedUnitLabel = (rawUnit: string): string => {
  const trimmed = rawUnit.trim();
  if (isMoneyUnit(trimmed)) {
    return isCentUnit(trimmed) ? "cent" : "dollar";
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

const explainPhysicalKinds = (
  graph: ReturnType<typeof toWUnitMapping>[],
  kinds: readonly AmountKind[],
  inputAmount: Amount,
  engineAmount: WAmount,
): Map<SpendTarget, AmountKindExplanation> => {
  const byKind = new Map<SpendTarget, AmountKindExplanation>();
  if (kinds.length === 0) return byKind;
  const explained = wasm.conv_amount_explain_kinds(
    graph,
    [...kinds],
    engineAmount,
  );
  const unitProbes = isSinglePositiveInput(inputAmount)
    ? undefined
    : wasm.conv_amount_explain_kinds(graph, [...kinds], {
        value: 1,
        unit: inputAmount.unit,
      });
  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i]!;
    const entry = explained[i];
    const rangedRate = hasRange(
      unitProbes ? unitProbes[i]?.result : entry?.result,
    );
    const steps = entry?.path
      ? prependLeadingStep(inputAmount.unit, entry.path)
      : undefined;
    const verified = verifyPath(inputAmount, entry?.result, steps, rangedRate);
    byKind.set(kind, {
      kind,
      result: entry?.result,
      path: verified?.path,
      pathText: verified?.pathText,
    });
  }
  return byKind;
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
      const rangedRate = hasRange(bought.rate.price);
      const steps = rangedRate
        ? undefined
        : moneyInStepsFor(inputAmount.unit, bought);
      const verified = verifyPath(inputAmount, result, steps, rangedRate);
      resolvedByKind.set(kind, {
        kind,
        result,
        path: verified?.path,
        pathText: verified?.pathText,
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
          const rangedRate = hasRange(baseBought.rate.price);
          const baseSteps = rangedRate
            ? []
            : moneyInStepsFor(inputAmount.unit, baseBought);
          const tailSteps = converted.path
            ? prependLeadingStep(baseBought.amount.unit, converted.path)
            : [];
          const steps =
            baseSteps.length > 0 && tailSteps.length > 0
              ? [...baseSteps, ...tailSteps]
              : tailSteps;
          const verified = verifyPath(
            inputAmount,
            converted.result,
            steps,
            rangedRate,
          );
          resolvedByKind.set(kind, {
            kind,
            result: converted.result,
            path: verified?.path,
            pathText: verified?.pathText,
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
      const verified = verifyPath(inputAmount, dollars, moneySteps, false);
      return {
        kind,
        result: dollars,
        path: verified?.path,
        pathText: verified?.pathText,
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
    const byKind = explainPhysicalKinds(
      mappings.map(toWUnitMapping),
      explainableKinds,
      inputAmount,
      engineAmount,
    );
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

  const byKind = explainPhysicalKinds(
    physical,
    explainableKinds.filter((kind) => kind !== "money"),
    inputAmount,
    engineAmount,
  );
  if (winningMoney) {
    const rateProbe = isSinglePositiveInput(inputAmount)
      ? winningMoney.quote.price
      : quoteProducts([
          {
            product: winningMoney.product,
            amounts: [{ value: 1, unit: inputAmount.unit }],
          },
        ])[0]?.[0]?.price;
    const rangedRate = hasRange(rateProbe);
    const steps = rangedRate
      ? undefined
      : prependLeadingStep(inputAmount.unit, winningMoney.quote.steps);
    const verified = verifyPath(
      inputAmount,
      winningMoney.quote.price,
      steps,
      rangedRate,
    );
    byKind.set("money", {
      kind: "money",
      result: winningMoney.quote.price,
      path: verified?.path,
      pathText: verified?.pathText,
      averaged: winningMoney.quote.averaged ?? null,
      productId: winningMoney.product.id,
      productName: winningMoney.product.name,
    });
  }
  return kinds.map((kind) => byKind.get(kind) ?? { kind });
};
