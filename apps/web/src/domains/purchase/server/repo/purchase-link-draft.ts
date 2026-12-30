import type {
  ExpenseShortcode,
  ProductShortcode,
  PurchaseShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import type { ExpenseFilters } from "@cubby/schemas/project";
import type { rawPurchaseLinkExpenseCandidate } from "@cubby/schemas/purchase";
import type {
  LinkExpenseScope,
  purchaseLinkExpensesCandidatesOut,
  purchaseLinkExpensesCheckOut,
  purchaseLinkProductsCandidatesOut,
} from "@cubby/schemas/purchase";
import { cents, dollars } from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { RawExpenseOut } from "@cubby/schemas/work-raw-read";
import type { z } from "zod";

import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";

/**
 * The rules of the two attach dialogs, kept on the server so web and native offer the same
 * candidates and make the same promises. Attaching moves ledger rows between purchases, so the
 * totals are whole cents and an expense with no cost stays unknown (it adds nothing, and is
 * counted out loud).
 */

export const LINK_EXPENSE_SCOPES: z.output<
  typeof purchaseLinkExpensesCandidatesOut
>["scopes"] = [
  { value: "vendorOrUnattached", label: "This vendor or unattached" },
  { value: "unattached", label: "Unattached expenses only" },
  { value: "any", label: "Any expense" },
];

/** The page of candidates, as many as either dialog has ever shown. */
export const LINK_CANDIDATE_LIMIT = 100;
export const LINK_PRODUCT_LIMIT = 50;

/**
 * Which expenses the list reads for a scope. "Vendor or unattached" is one filter, not an
 * impossible conjunction: the expense list ORs the vendor with the unattached sentinel.
 */
export const expenseFiltersForScope = (
  scope: LinkExpenseScope,
  vendorId: VendorShortcode,
  search: string | undefined,
): ExpenseFilters => {
  const term = search?.trim() || undefined;
  switch (scope) {
    case "vendorOrUnattached":
      return {
        vendorId,
        purchaseIdPresenceFilter: "none",
        search: term,
      };
    case "unattached":
      return { purchaseIdPresenceFilter: "none", search: term };
    case "any":
      return { search: term };
  }
};

/** The expense list's fields an attach candidate is worded from. */
export type LinkExpenseRow = Pick<
  RawExpenseOut,
  | "id"
  | "name"
  | "date"
  | "cost"
  | "trade"
  | "projectId"
  | "projectName"
  | "purchaseId"
  | "vendor"
  | "fieldResolutions"
>;

type CandidatesOut = z.output<typeof purchaseLinkExpensesCandidatesOut>;

const CAUTION =
  "A payment schedule is not one Purchase — separate transactions stay separate Purchases. Attaching an already-filed expense moves it off its current purchase.";

type LinkExpenseCandidates = {
  candidates: Array<
    z.output<typeof rawPurchaseLinkExpenseCandidate> &
      Pick<LinkExpenseRow, "fieldResolutions">
  >;
  message: CandidatesOut["message"];
  caution: CandidatesOut["caution"];
};

export function composeLinkExpenseCandidates(
  purchaseId: PurchaseShortcode,
  rows: readonly LinkExpenseRow[],
): LinkExpenseCandidates {
  const candidates = rows
    .filter((row) => row.purchaseId !== purchaseId)
    .map((row) => {
      const filed = row.purchaseId !== null;
      const current = filed ? (row.vendor ?? "another purchase") : "unattached";
      return {
        id: row.id,
        name: row.name,
        date: row.date,
        cost: row.cost,
        trade: row.trade,
        projectId: row.projectId,
        projectName: row.projectName,
        fieldResolutions: row.fieldResolutions,
        current,
        filed,
        summary: [
          row.date ? formatCalendarDay(row.date, "dateShort") : null,
          row.cost === null ? "no cost recorded" : formatCurrency(row.cost),
          row.trade,
          row.projectName,
          filed ? `on ${current}` : "unattached",
        ]
          .filter((part) => part !== null && part !== "")
          .join(" · "),
      };
    });
  return {
    candidates,
    message:
      candidates.length === 0
        ? "Nothing matches this scope. Widen it to any expense, or clear the search."
        : null,
    caution: CAUTION,
  };
}

type CheckOut = z.output<typeof purchaseLinkExpensesCheckOut>;

/**
 * Whether a selection can be attached, and what attaching does to the purchase's expense total.
 * `lines` are the live expenses that exist among the requested ids.
 */
export function checkLinkExpenses(
  purchase: {
    id: PurchaseShortcode;
    expenseTotal: number;
    /** Expenses already on the purchase with no cost: they keep the total partial. */
    unpricedExpenseCount: number;
  },
  lines: readonly {
    id: ExpenseShortcode;
    cost: number | null;
    /** Planned lines attach but add nothing to the purchase's incurred total. */
    future: boolean;
    purchaseId: PurchaseShortcode | null;
  }[],
  requested: readonly ExpenseShortcode[],
): CheckOut {
  const ids = [...new Set(requested)];
  const refused = (reason: string): CheckOut => ({
    expenseIds: null,
    selectedCount: ids.length,
    selectedTotal: 0,
    resultingTotal: null,
    movedCount: 0,
    reason,
    note: null,
    confirm: null,
  });
  if (ids.length === 0) return refused("Select at least one expense.");

  const byId = new Map(lines.map((line) => [line.id, line]));
  const present: (typeof lines)[number][] = [];
  const missing: ExpenseShortcode[] = [];
  for (const id of ids) {
    const line = byId.get(id);
    if (line) present.push(line);
    else missing.push(id);
  }
  if (missing.length > 0)
    return refused(
      `${missing.join(", ")} no longer exists. Refresh the list and select again.`,
    );
  const already = present.filter((line) => line.purchaseId === purchase.id);
  if (already.length > 0)
    return refused(
      `${already.map((line) => line.id).join(", ")} is already on this purchase.`,
    );

  const totalCents = present.reduce(
    (sum, line) => sum + (line.cost === null ? 0 : cents(line.cost)),
    0,
  );
  const incurredCents = present.reduce(
    (sum, line) =>
      sum + (line.cost === null || line.future ? 0 : cents(line.cost)),
    0,
  );
  const resultingTotal = dollars(cents(purchase.expenseTotal) + incurredCents);
  const unpriced = present.filter((line) => line.cost === null).length;
  const movedCount = present.filter((line) => line.purchaseId !== null).length;
  const selectedTotal = totalCents / 100;
  return {
    expenseIds: ids,
    selectedCount: ids.length,
    selectedTotal,
    resultingTotal,
    movedCount,
    reason: null,
    note: `${countLabel(ids.length, "expense")} selected · ${formatCurrency(selectedTotal)}${
      unpriced > 0 ? ` · ${unpriced} without a cost` : ""
    }${
      purchase.unpricedExpenseCount > 0
        ? ` · ${purchase.unpricedExpenseCount} already on this purchase without a cost`
        : ""
    }. Purchase expense total would go to ${formatCurrency(resultingTotal)}.`,
    confirm:
      movedCount > 0
        ? `Attaching moves ${countLabel(movedCount, "expense")} off ${movedCount === 1 ? "its" : "their"} current purchase.`
        : null,
  };
}

type ProductsOut = z.output<typeof purchaseLinkProductsCandidatesOut>;
type LinkProductRow = ProductsOut["candidates"][number];

/**
 * Products worth attaching: everything the search returned except what is already attached
 * explicitly. `purchase.products` also lists products derived from this order's itemized
 * expenses; those are not attached, so hiding them would hide exactly the products still worth
 * linking.
 */
export function composeLinkProductCandidates(
  found: readonly LinkProductRow[],
  attachedIds: ReadonlySet<ProductShortcode>,
  limit: number,
): ProductsOut {
  const candidates = found
    .filter((item) => !attachedIds.has(item.id))
    .slice(0, limit)
    // Only what the picker shows: the search rows carry more than a client should receive here.
    .map(({ id, name, fields, coverImageUrl }) => ({
      id,
      name,
      fields: { brandName: fields.brandName, price: fields.price },
      coverImageUrl,
    }));
  return {
    candidates,
    message:
      candidates.length === 0
        ? "Adjust the search, or every match is already attached."
        : null,
    note: "Record which products this purchase bought. The link carries no money or quantity — spend stays on the purchase's Expenses.",
  };
}
