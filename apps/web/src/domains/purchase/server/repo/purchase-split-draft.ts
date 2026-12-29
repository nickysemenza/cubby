import type {
  ExpenseLineBasis,
  ExpenseLineKind,
} from "@cubby/schemas/expense-line-kind";
import {
  type ProductShortcode,
  productShortcode,
  type ProjectShortcode,
  projectShortcode,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import type { CostType, Trade } from "@cubby/schemas/project";
import {
  MAX_SPLIT_EXPENSE_PARTS,
  type purchaseSplitCheckOut,
  type purchaseSplitCheckInput,
  type purchaseSplitStartOut,
  SPLIT_NEEDS_PURCHASE_REASON,
  type SplitExpenseInput,
  type SplitPartDraft,
} from "@cubby/schemas/purchase";
import {
  allocateProportionalMinor,
  cents,
  currencyMinorDigits,
  dollars,
  formatSourceMoney,
  round2,
  sourceMajorToMinor,
  sourceMinorToMajor,
} from "@cubby/schemas/values/money";
import type { z } from "zod";

import { assertQuantitySignMatchesCost } from "~/domains/expense/server/repo/helpers";
import { formatCurrency } from "~/lib/number-format";

/**
 * The split form's rules, kept on the server so web and native share one answer and the write
 * path (`splitExpense`) re-checks the same ones. Money is whole cents: `0.1 + 0.2` is not `0.3`,
 * and a split that is a cent off must never read as complete.
 */

/** What a split needs to know about the expense it replaces. */
export interface SplitOriginal {
  name: string;
  cost: number | null;
  costType: CostType;
  trade: Trade | null;
  spendingCategoryId: string | null;
  projectId: ProjectShortcode | null;
  productId: ProductShortcode | null;
  productName: string | null;
  productQuantity: number | null;
  purchaseId: PurchaseShortcode | null;
  /** A lump-sum allocation, not an itemized line: it cannot link a product. */
  unitemized: boolean;
  /** Household attribution rows exist, so a policy must be chosen. */
  hasAttribution: boolean;
  /** An external source row claims it, so it cannot become several. */
  imported: boolean;
  /** The non-USD code the expense line was stated in; null for USD. */
  sourceCurrency?: string | null;
  /** The line's cost in source minor units, when it carries one. */
  sourceCostMinor?: number | null;
  /** The parent Purchase's source currency; null for a USD purchase. */
  purchaseSourceCurrency?: string | null;
}

/** The currency a split's parts are entered in by default: the line's, else its Purchase's. */
const inheritedSourceCurrency = (original: SplitOriginal): string | null =>
  original.sourceCurrency ?? original.purchaseSourceCurrency ?? null;

/** Source minor units as the plain major text a form field edits (`563.5`, `1000`). */
const sourceInputText = (minor: number, currency: string): string =>
  String(sourceMinorToMajor(minor, currency));

/**
 * A typed source-currency amount to exact minor units: at most the
 * currency's decimals (none for JPY), thousands separators allowed. Blank or
 * malformed text is null — a foreign part always needs its amount.
 */
const parseSourceMinor = (raw: string, currency: string): number | null => {
  const trimmed = raw.trim();
  if (
    trimmed.includes(",") &&
    !/^-?\d{1,3}(?:,\d{3})+(?:\.\d*)?$/u.test(trimmed)
  )
    return null;
  const text = trimmed.replaceAll(",", "");
  if (text === "") return null;
  const digits = currencyMinorDigits(currency);
  const pattern =
    digits === 0
      ? /^-?\d+$/u
      : new RegExp(
          `^-?(?:\\d+(?:\\.\\d{0,${digits}})?|\\.\\d{1,${digits}})$`,
          "u",
        );
  if (!pattern.test(text)) return null;
  try {
    return sourceMajorToMinor(Number(text), currency);
  } catch {
    return null;
  }
};

/** Resolve the category a replacement part will store after its classifier is known. */
export function resolveSplitPartClassification<
  TOriginalCategory extends string | null,
  TPartCategory extends string | null,
>(input: {
  originalSpendingCategoryId: TOriginalCategory;
  lineKind: ExpenseLineKind;
  partSpendingCategoryId?: TPartCategory;
}) {
  const inheritsOriginal =
    input.partSpendingCategoryId === undefined &&
    input.lineKind === "principal";
  return {
    lineKind: input.lineKind,
    inheritsOriginal,
    spendingCategoryId:
      input.partSpendingCategoryId !== undefined
        ? input.partSpendingCategoryId
        : inheritsOriginal
          ? input.originalSpendingCategoryId
          : null,
  };
}

type CheckOut = z.output<typeof purchaseSplitCheckOut>;
type StartOut = z.output<typeof purchaseSplitStartOut>;
type CheckInput = z.output<typeof purchaseSplitCheckInput>;

const DECIMAL = /^-?(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/;
const NUMBER = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;

const parseDollars = (raw: string): number | null => {
  const text = raw.trim();
  if (text === "") return 0;
  return DECIMAL.test(text) ? Number(text) : null;
};

const SPLIT_CONFIRM =
  "Splitting replaces this expense with its parts, filed under the same purchase. The original expense is deleted — it is not kept alongside them.";

export function startSplitDraft(original: SplitOriginal): StartOut {
  const sourceCurrency = inheritedSourceCurrency(original);
  const blank = (): SplitPartDraft => ({
    name: "",
    cost: "",
    ...(sourceCurrency !== null ? { sourceCost: "" } : {}),
    costType: original.costType,
    trade: original.trade,
    projectId: original.projectId ?? "",
    keepProduct: false,
    productQuantity: "",
  });
  return {
    title: `Split "${original.name}"`,
    description:
      "The parts below are filed under the same Purchase and this Expense is deleted — a split replaces the row, it doesn't add to it. Each part carries its own trade and cost type, which is what makes a combo kit's saw half tools and its blade half materials.",
    confirm: SPLIT_CONFIRM,
    originalCost: original.cost,
    unitemized: original.unitemized,
    ...(sourceCurrency !== null
      ? {
          sourceCurrency,
          originalSourceCostMinor:
            original.sourceCurrency === sourceCurrency
              ? (original.sourceCostMinor ?? null)
              : null,
        }
      : {}),
    productName: original.productName,
    // An unitemized allocation cannot link a product, so none is offered.
    productNote:
      original.productId && !original.unitemized
        ? `"Product" hands ${original.productName ?? "the linked product"} to one part; the rest start with no product.`
        : null,
    maxParts: MAX_SPLIT_EXPENSE_PARTS,
    parts: [
      {
        ...blank(),
        name: original.name,
        // The whole cost on part 1 so the starting form already reconciles; moving money to
        // part 2 is the person's edit, not a guess at the split.
        cost: original.cost === null ? "" : String(original.cost),
        ...(sourceCurrency !== null
          ? {
              sourceCost:
                original.sourceCurrency === sourceCurrency &&
                original.sourceCostMinor != null
                  ? sourceInputText(original.sourceCostMinor, sourceCurrency)
                  : "",
            }
          : {}),
        productQuantity:
          original.productQuantity === null
            ? ""
            : String(original.productQuantity),
      },
      blank(),
    ],
  };
}

const note = (partsCents: number, original: number | null) => {
  if (original === null)
    return "The original has no cost recorded, so there's nothing to reconcile against.";
  const delta = partsCents - cents(original);
  if (delta === 0) return "Parts add up to the original cost.";
  return `Parts are ${formatCurrency(Math.abs(dollars(delta)))} ${delta > 0 ? "over" : "under"} the original — a split must add up to it exactly.`;
};

export function checkSplitDraft(
  original: SplitOriginal,
  input: CheckInput,
): CheckOut {
  const { parts, attributionPolicy } = input;
  let reason: string | null = null;
  const refuse = (message: string) => {
    reason ??= message;
  };
  const label = (index: number) => `Part ${index + 1}`;
  const originalLineBasis: ExpenseLineBasis = original.unitemized
    ? "allocation"
    : "item_line";
  const targetLineBasis: ExpenseLineBasis =
    input.lineBasis ?? originalLineBasis;
  if (originalLineBasis === "item_line" && targetLineBasis === "allocation") {
    refuse(
      "Itemized receipt lines cannot be downgraded to unitemized allocations when splitting.",
    );
  }

  const sourceCurrency =
    input.sourceCurrency === undefined
      ? inheritedSourceCurrency(original)
      : input.sourceCurrency;
  if (
    sourceCurrency === null &&
    original.sourceCurrency != null &&
    original.sourceCostMinor != null
  )
    refuse(
      `This expense was stated in ${original.sourceCurrency}; split it in that currency so each part keeps its ${original.sourceCurrency} amount.`,
    );
  if (parts.length < 2) refuse("A split needs at least 2 parts.");
  const source =
    sourceCurrency === null || parts.length < 2
      ? null
      : checkSourceParts(original, parts, sourceCurrency, refuse);
  const costs = source
    ? source.costs
    : parts.map((part) => parseDollars(part.cost));
  const partsCents = costs.reduce<number>(
    (sum, cost) => sum + (cost === null ? 0 : cents(cost)),
    0,
  );
  const delta =
    original.cost === null ? null : partsCents - cents(original.cost);

  if (!original.purchaseId) refuse(SPLIT_NEEDS_PURCHASE_REASON);
  if (original.imported)
    refuse(
      "Imported Expenses cannot be split because one external source row cannot identify multiple replacement Expenses.",
    );
  if (parts.length > MAX_SPLIT_EXPENSE_PARTS)
    refuse(`A split can contain at most ${MAX_SPLIT_EXPENSE_PARTS} parts.`);

  const keeping = parts.filter((part) => part.keepProduct).length;
  if (keeping > 1) refuse("Only one part can keep the product.");

  const body: SplitExpenseInput["parts"] = [];
  parts.forEach((part, index) => {
    const name = part.name.trim();
    if (name === "") return refuse(`${label(index)} needs a name.`);
    if (!source && original.cost === null && part.cost.trim() === "")
      return refuse(
        `${label(index)}: enter a cost — the original has no cost recorded, so a blank would invent $0.`,
      );
    const cost = costs[index];
    // A foreign part's own refusal already names what is wrong with its amount.
    if (source && (cost === null || cost === undefined)) return;
    if (cost === null || cost === undefined)
      return refuse(
        `${label(index)}: cost must be a dollar amount with at most two decimals.`,
      );
    const projectText = part.projectId.trim();
    let project: ProjectShortcode | null = null;
    if (projectText !== "") {
      const parsed = projectShortcode.safeParse(projectText);
      if (!parsed.success)
        return refuse(
          `${label(index)}: project must be a code such as PRJ-4K7M, or blank.`,
        );
      project = parsed.data;
    }
    let product: ProductShortcode | null = null;
    let quantity: number | null = null;
    const explicitProductText = part.productId?.trim() ?? "";
    if (part.keepProduct && explicitProductText !== "") {
      return refuse(
        `${label(index)}: choose either the original product or a different product, not both.`,
      );
    }
    if (part.keepProduct) {
      if (!original.productId)
        return refuse(`${label(index)}: the original has no product to keep.`);
      if (targetLineBasis === "allocation")
        return refuse(
          "Unitemized allocations cannot link a Product. Switch to Receipt lines or review actual itemization through the receipt replacement workflow.",
        );
      product = original.productId;
    } else if (explicitProductText !== "") {
      if (targetLineBasis === "allocation")
        return refuse(
          "Unitemized allocations cannot link a Product. Switch to Receipt lines to link products.",
        );
      const parsedProduct = productShortcode.safeParse(explicitProductText);
      if (!parsedProduct.success)
        return refuse(
          `${label(index)}: product must be a code such as PRD-4K7M, or blank.`,
        );
      product = parsedProduct.data;
    }
    if (product !== null) {
      const text = part.productQuantity.trim();
      if (text !== "") {
        if (!NUMBER.test(text))
          return refuse(`${label(index)}: quantity must be a number.`);
        quantity = Number(text);
      }
      try {
        assertQuantitySignMatchesCost(cost, quantity);
      } catch (error) {
        return refuse(
          `${label(index)}: ${error instanceof Error ? error.message : "quantity does not match the cost."}`,
        );
      }
    }
    body.push({
      ...(part.lineKind !== undefined ? { lineKind: part.lineKind } : {}),
      name,
      cost: round2(cost),
      costType: part.costType,
      trade: part.trade,
      projectId: project,
      productId: product,
      productQuantity: quantity,
      ...(source && sourceCurrency !== null
        ? {
            sourceCurrency,
            sourceCostMinor: source.minors[index] ?? null,
          }
        : {}),
    });
  });

  if (reason === null && delta !== null && delta !== 0)
    refuse(
      "Split parts must add up to the original cost exactly — nothing is auto-balanced.",
    );
  if (reason === null && original.hasAttribution && !attributionPolicy)
    refuse(
      "Choose whether the parts inherit or clear the original household attribution.",
    );

  const total = dollars(partsCents);
  let split: SplitExpenseInput | null = null;
  if (reason === null) {
    split = {
      expenseId: input.expenseId,
      ...(input.lineBasis !== undefined ? { lineBasis: targetLineBasis } : {}),
      ...(source && sourceCurrency !== null ? { sourceCurrency } : {}),
      parts: body,
    };
    // A policy is meaningful only when there is attribution to inherit or clear.
    if (original.hasAttribution && attributionPolicy)
      split.attributionPolicy = attributionPolicy;
  }
  return {
    split,
    lineBasis: targetLineBasis,
    partsTotal: total,
    originalCost: original.cost,
    delta: delta === null ? null : dollars(delta),
    reason,
    note:
      source && sourceCurrency !== null
        ? sourceNote(source.total, sourceCurrency, original)
        : note(partsCents, original.cost),
    needsAttributionPolicy: original.hasAttribution,
    ...(source && sourceCurrency !== null
      ? { sourceCurrency, sourcePartsTotalMinor: source.total }
      : {}),
  };
}

const sourceNote = (
  totalMinor: number,
  currency: string,
  original: SplitOriginal,
): string => {
  const parts = formatSourceMoney(totalMinor, currency);
  if (original.cost === null)
    return `Parts add up to ${parts}. The original has no USD cost yet, so there is nothing to pro-rate.`;
  return `Parts add up to ${parts}; the ${formatCurrency(original.cost)} USD cost is pro-rated across them by their ${currency} amounts.`;
};

/**
 * A foreign split: every part is typed in the source currency (`sourceCost`,
 * else `cost`), and the original's USD cost is pro-rated across the parts by
 * those amounts, so the USD parts always add up to the original exactly.
 * Where the original carries its own source cost in the same currency, the
 * parts must add up to that exactly, as a USD split must.
 */
function checkSourceParts(
  original: SplitOriginal,
  parts: readonly SplitPartDraft[],
  currency: string,
  refuse: (message: string) => void,
): { minors: (number | null)[]; costs: (number | null)[]; total: number } {
  const label = (index: number) => `Part ${index + 1}`;
  const lineCurrency = original.sourceCurrency ?? null;
  if (
    (lineCurrency !== null && lineCurrency !== currency) ||
    (original.purchaseSourceCurrency != null &&
      original.purchaseSourceCurrency !== currency)
  )
    refuse(
      `This expense was stated in ${lineCurrency ?? original.purchaseSourceCurrency}; split it in that currency.`,
    );
  const negative = original.cost !== null && original.cost < 0;
  const minors = parts.map((part, index) => {
    const minor = parseSourceMinor(part.sourceCost ?? part.cost, currency);
    if (minor === null) {
      refuse(
        `${label(index)}: enter its ${currency} amount${currencyMinorDigits(currency) === 0 ? " in whole units" : ` with at most ${currencyMinorDigits(currency)} decimals`}.`,
      );
      return null;
    }
    if (minor === 0 || minor < 0 !== negative) {
      refuse(
        `${label(index)}: its ${currency} amount must be ${negative ? "negative" : "positive"}, like the original.`,
      );
      return null;
    }
    return minor;
  });
  const total = minors.reduce<number>((sum, minor) => sum + (minor ?? 0), 0);
  if (
    lineCurrency === currency &&
    original.sourceCostMinor != null &&
    minors.every((minor) => minor !== null) &&
    total !== original.sourceCostMinor
  ) {
    const gap = total - original.sourceCostMinor;
    refuse(
      `Parts are ${formatSourceMoney(Math.abs(gap), currency)} ${gap > 0 ? "over" : "under"} the original ${formatSourceMoney(original.sourceCostMinor, currency)} — a split must add up to it exactly.`,
    );
  }
  if (original.cost === null) {
    refuse(
      "The original has no USD cost yet, so its parts cannot be pro-rated. Wait for its FX estimate or record its cost first.",
    );
    return { minors, costs: minors.map(() => null), total };
  }
  if (minors.some((minor) => minor === null))
    return { minors, costs: minors.map(() => null), total };
  const usd = allocateProportionalMinor(
    BigInt(cents(original.cost)),
    minors.map((minor) => BigInt(minor ?? 0)),
  );
  return {
    minors,
    costs: usd.map((amount) => dollars(Number(amount))),
    total,
  };
}
