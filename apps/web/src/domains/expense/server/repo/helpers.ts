import { isPurchaseAdjustmentExpense } from "@cubby/schemas/expense-line-kind";
import type {
  ExpenseId,
  OutingId,
  ProductId,
  ProjectId,
  PurchaseId,
  SpendingCategoryId,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  type ImageRenderStatus,
  type ImageStorageStatus,
} from "@cubby/schemas/image";
import { minorToMoney } from "@cubby/schemas/values/money";
import { purchaseOrderUrl } from "@cubby/schemas/vendor";
import type { RawExpenseOut } from "@cubby/schemas/work-raw-read";

import { parseExpenseCategoryResolution } from "~/domains/expense/server/repo/expense-category-resolution";
import {
  resolveLiveJoinName,
  resolveLiveJoinShortcode,
  brandJoinShortcode,
} from "~/server/db/helpers/transform";
import type { purchase } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import type { ExpenseProjectAllocationRow } from "./expense-project-allocation";
import type { ExpenseSpendingAllocationRow } from "./expense-spending-allocation";

/** Keep receipts hashed before the nullable unit column was added readable. */
export function expenseReceiptRow<
  T extends { productQuantityUnit: string | null },
>(row: T) {
  if (row.productQuantityUnit !== null) return row;
  const { productQuantityUnit: _unit, ...legacyRow } = row;
  return legacyRow;
}

/**
 * Reject a quantity whose sign contradicts the money's direction.
 *
 * `Expense.productQuantity` is signed and money direction wins: a positive cost
 * is an acquisition of `+|qty|` and a negative cost an exit of `−|qty|`, so a
 * contradicting sign says nothing and only corrupts the aggregates that sum the
 * raw column.
 *
 * The negative-cost half is enforced unconditionally: a returns/refund row
 * must store a negative quantity matching its negative cost, keeping the
 * aggregates that sum the raw column trustworthy. The readers deliberately
 * keep their `abs()` (see `expenseSignedUnitsSql`): this enforcement makes the
 * column trustworthy, it does not make them depend on it.
 *
 * A negative-cost line where no unit actually left — an Amazon "Account
 * adjustment" is a price concession with the item KEPT — takes `0`, not a
 * negative and no longer `null`: the quantity there is known to be zero, and
 * spelling it `null` reported a certainty as missing data (the `−N?` cue beside
 * Expected).
 *
 * Zero is rejected in every other direction, because "money moved but no unit
 * did" is a claim about the money, and only a **known negative** cost supports
 * it. A positive line with no units is a fee or an allocation, neither of which
 * may carry a product; a $0 line with no units is not an event at all; and an
 * unclassified line (`cost IS NULL`) does not yet know which way the money
 * went, so it cannot assert a concession either. That last case is why the zero
 * check sits ABOVE the null-cost early return — the return exists to stop this
 * function second-guessing a direction it cannot see, but zero is wrong
 * *because* the direction is unknown, which is a conclusion, not a guess.
 */
export const assertQuantitySignMatchesCost = (
  cost: number | null,
  productQuantity: number | null,
) => {
  // Deliberately before the early return below: a null cost makes zero wrong,
  // not unknowable. See the doc comment.
  if (productQuantity === 0 && !(cost !== null && cost < 0)) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A quantity of zero means money moved but no unit did, which only a refund can claim. Give this line a negative cost, or leave the quantity null if the count is genuinely unknown.",
    );
  }
  if (cost === null || productQuantity === null) {
    return;
  }
  if (cost > 0 && productQuantity < 0) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A positive-cost line is an acquisition; its quantity cannot be negative. Record an exit as a negative cost, or as a $0 line with a negative quantity.",
    );
  }
  if (cost < 0 && productQuantity > 0) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A negative-cost line is an exit; its quantity cannot be positive. Record the units that left as a negative quantity, or use 0 if no unit left (a price concession where the item was kept).",
    );
  }
};

/**
 * Shape of an `expense` row loaded with its (nullable) parent `project`, its
 * linked `product`, and the vendor `purchase` event it belongs to — with that
 * charge's `vendor` in turn.
 */

type ExpenseRow = {
  id: ExpenseId;
  shortcode: string;
  name: string;
  cost: number | null;
  date: string | null;
  spendingCategoryResolution?: unknown;
  spendingCategoryId?: SpendingCategoryId | null;
  spendingCategoryShortcode?: string | null;
  spendingCategoryName?: string | null;
  storedSpendingCategoryShortcode?: string | null;
  fallbackSpendingCategoryShortcode?: string | null;
  economicRole?: RawExpenseOut["economicRole"];
  bookingTransactionCode?: string | null;
  lineKind: RawExpenseOut["lineKind"];
  lineBasis: RawExpenseOut["lineBasis"];
  costType: RawExpenseOut["costType"];
  trade: RawExpenseOut["trade"];
  url: string | null;
  notes: string | null;
  future: boolean;
  projectId: ProjectId | null;
  effectiveProjectId?: ProjectId | null;
  effectiveProjectShortcode?: string | null;
  effectiveProjectName?: string | null;
  effectiveOutingId?: OutingId | null;
  effectiveOutingShortcode?: string | null;
  effectiveOutingName?: string | null;
  fallbackOutingShortcode?: string | null;
  outingResolutionSource?: string;
  effectiveTrade?: RawExpenseOut["trade"];
  fallbackProjectShortcode?: string | null;
  fallbackTrade?: RawExpenseOut["trade"];
  projectResolutionSource?: string;
  tradeResolutionSource?: string;
  projectAllocations?: ExpenseProjectAllocationRow[];
  spendingCategoryAllocations?: ExpenseSpendingAllocationRow[];
  productId: ProductId | null;
  outingId: OutingId | null;
  productQuantity: number | null;
  purchaseId: PurchaseId | null;
  createdAt: Date;
  updatedAt: Date;
  project: { name: string; shortcode: string; deletedAt: Date | null } | null;
  product: { name: string; shortcode: string; deletedAt: Date | null } | null;
  outing: { name: string; shortcode: string; deletedAt: Date | null } | null;
  purchase:
    | (Pick<
        typeof purchase.$inferSelect,
        | "id"
        | "shortcode"
        | "orderId"
        | "displayLabel"
        | "date"
        | "vendorId"
        | "deletedAt"
      > & {
        vendor: {
          name: string;
          shortcode: string;
          orderUrlTemplate: string | null;
          deletedAt: Date | null;
          /** The vendor's live `logo` attachment, at most one. */
          attachments: Array<{
            image: {
              key: string;
              contentType: string;
              renderStatus: ImageRenderStatus | null;
              storageStatus: ImageStorageStatus | null;
              deletedAt: Date | null;
            };
          }>;
        } | null;
      })
    | null;
  attributions: Array<{
    role: "beneficiary" | "funder";
    ledgerPartyId: string | null;
    weight: number;
    deletedAt: Date | null;
    ledgerParty: { shortcode: string; deletedAt: Date | null } | null;
  }>;
  sourceClaims: Array<{
    source: string;
    sourceKey: string;
    sourceKeyVersion: number;
    normalizedEvidence: RawExpenseOut["sourceClaims"][number]["normalizedEvidence"];
    targetAmountMinor: bigint;
    reconciliationDecision: "amounts_match" | "accept_target_amount";
    reconciliationNote: string | null;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
  }>;
};

const expenseAttributions = (
  row: Pick<ExpenseRow, "attributions">,
  role: "beneficiary" | "funder",
): RawExpenseOut["beneficiaries"] =>
  row.attributions
    .filter((value) => value.deletedAt === null && value.role === role)
    .map((value) => ({
      partyId:
        value.ledgerParty?.deletedAt === null
          ? parseShortcodeFor("ledgerParty", value.ledgerParty.shortcode)
          : null,
      weight: value.weight,
    }));

const expenseSourceClaims = (
  row: Pick<ExpenseRow, "sourceClaims">,
): RawExpenseOut["sourceClaims"] =>
  row.sourceClaims
    .filter((value) => value.deletedAt === null)
    .map((value) => ({
      source: value.source,
      normalizedEvidence: value.normalizedEvidence,
      reconciliation:
        value.reconciliationDecision === "amounts_match"
          ? { decision: "amounts_match" as const }
          : {
              decision: "accept_target_amount" as const,
              note: value.reconciliationNote ?? "Reconciliation note missing",
            },
      sourceKey: value.sourceKey,
      sourceKeyVersion: value.sourceKeyVersion,
      targetAmountAtClaim: minorToMoney(value.targetAmountMinor),
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
    }));

export const expenseAuditChildren = (
  row: Pick<ExpenseRow, "attributions" | "sourceClaims">,
) => ({
  beneficiaries: expenseAttributions(row, "beneficiary"),
  funders: expenseAttributions(row, "funder"),
  sourceClaims: expenseSourceClaims(row),
});

const expenseSpendingCategoryAllocationSource = (
  hasSingleCategory: boolean,
  fromPurchase: boolean,
) =>
  !hasSingleCategory
    ? "Follows items"
    : fromPurchase
      ? "purchase default"
      : "Principal line allocation";

const purchaseSourceEntity = (purchaseRow: ExpenseRow["purchase"]) =>
  purchaseRow
    ? {
        entityKind: "purchase" as const,
        entityId: purchaseRow.shortcode,
        name: purchaseRow.displayLabel ?? purchaseRow.orderId ?? null,
      }
    : null;

const expenseSpendingCategoryFieldResolution = (
  row: ExpenseComputationRow,
  purchaseRow: ExpenseRow["purchase"],
): NonNullable<RawExpenseOut["fieldResolutions"]>[string] => {
  if (
    isPurchaseAdjustmentExpense({ lineKind: row.lineKind }) &&
    row.spendingCategoryAllocations?.length
  ) {
    const categories = [
      ...new Set(
        row.spendingCategoryAllocations
          .map((a) => a.spendingCategoryShortcode)
          .filter(Boolean),
      ),
    ];
    // An order with no item line lends its own category (basis "default").
    const fromPurchase = row.spendingCategoryAllocations.every(
      (a) => a.basis === "default",
    );
    return {
      mode: "allocated",
      storedValue: null,
      value: categories.length === 1 ? categories[0]! : null,
      ...(categories.length !== 1
        ? { emptyReason: categories.length === 0 ? "unset" : "mixed" }
        : {}),
      fallbackValue: null,
      source: expenseSpendingCategoryAllocationSource(
        categories.length === 1,
        fromPurchase,
      ),
      sourceEntity:
        fromPurchase && categories.length === 1
          ? purchaseSourceEntity(purchaseRow)
          : null,
      matchesFallback: true,
      canReset: false,
    };
  }
  if (row.spendingCategoryResolution !== undefined)
    return parseExpenseCategoryResolution(row.spendingCategoryResolution);
  const value = row.spendingCategoryShortcode ?? null;
  const storedValue = row.storedSpendingCategoryShortcode ?? null;
  const fallbackValue = row.fallbackSpendingCategoryShortcode ?? null;
  return {
    mode: storedValue ? "explicit" : value ? "inherit" : "none",
    storedValue,
    value,
    fallbackValue,
    source: storedValue
      ? "expense override"
      : value
        ? "purchase default"
        : "none",
    sourceEntity: storedValue
      ? {
          entityKind: "spendingCategory",
          entityId: storedValue,
          name: row.spendingCategoryName ?? null,
        }
      : value
        ? purchaseSourceEntity(purchaseRow)
        : null,
    matchesFallback: value === fallbackValue,
    canReset: storedValue !== null,
  };
};

const expenseProjectResolutionSource = (
  row: ExpenseComputationRow,
  mode: "allocated" | "explicit" | "inherit" | "none",
  storedProjectShortcode: string | null,
  effectiveProjectShortcode: string | null,
): string => {
  if (mode === "allocated" && effectiveProjectShortcode === null)
    return "Follows items";
  return (
    row.projectResolutionSource ??
    (isPurchaseAdjustmentExpense({ lineKind: row.lineKind })
      ? "purchase allocation"
      : storedProjectShortcode
        ? "expense override"
        : effectiveProjectShortcode
          ? "inherited default"
          : "none")
  );
};

const expenseProjectFieldResolution = (
  row: ExpenseComputationRow,
  purchaseRow: ExpenseRow["purchase"],
  storedProjectShortcode: string | null,
  effectiveProjectShortcode: string | null,
): NonNullable<RawExpenseOut["fieldResolutions"]>[string] => {
  let mode: "allocated" | "explicit" | "inherit" | "none" = "inherit";
  if (row.lineKind === "unclassified") mode = "none";
  else if (isPurchaseAdjustmentExpense({ lineKind: row.lineKind }))
    mode = "allocated";
  else if (storedProjectShortcode) mode = "explicit";

  const source = expenseProjectResolutionSource(
    row,
    mode,
    storedProjectShortcode,
    effectiveProjectShortcode,
  );
  const allocatedProjects = new Set(
    row.projectAllocations?.flatMap((allocation) =>
      allocation.projectShortcode ? [allocation.projectShortcode] : [],
    ),
  );
  let sourceEntity: NonNullable<
    RawExpenseOut["fieldResolutions"]
  >[string]["sourceEntity"] = effectiveProjectShortcode
    ? {
        entityKind: "project" as const,
        entityId: effectiveProjectShortcode,
        name: row.effectiveProjectName ?? null,
      }
    : null;
  if ((source === "purchase default" || mode === "allocated") && purchaseRow) {
    sourceEntity = purchaseSourceEntity(purchaseRow);
  }
  return {
    mode,
    storedValue: storedProjectShortcode,
    value: effectiveProjectShortcode,
    ...(mode === "allocated" && effectiveProjectShortcode === null
      ? { emptyReason: allocatedProjects.size > 1 ? "mixed" : "unset" }
      : {}),
    fallbackValue: row.fallbackProjectShortcode ?? null,
    source,
    sourceEntity,
    matchesFallback:
      effectiveProjectShortcode === (row.fallbackProjectShortcode ?? null),
    canReset: storedProjectShortcode !== null,
  };
};

const expenseOutingFieldResolution = (
  row: ExpenseComputationRow,
  purchaseRow: ExpenseRow["purchase"],
  storedOutingShortcode: string | null,
  effectiveOutingShortcode: string | null,
): NonNullable<RawExpenseOut["fieldResolutions"]>[string] => {
  const mode: "explicit" | "inherit" | "none" = storedOutingShortcode
    ? "explicit"
    : effectiveOutingShortcode
      ? "inherit"
      : "none";
  const source =
    row.outingResolutionSource ??
    (storedOutingShortcode
      ? "expense override"
      : effectiveOutingShortcode
        ? "purchase default"
        : "none");
  let sourceEntity: NonNullable<
    RawExpenseOut["fieldResolutions"]
  >[string]["sourceEntity"] = effectiveOutingShortcode
    ? {
        entityKind: "outing" as const,
        entityId: effectiveOutingShortcode,
        name: row.effectiveOutingName ?? resolveLiveJoinName(row.outing),
      }
    : null;
  if (source === "purchase default" && purchaseRow) {
    sourceEntity = purchaseSourceEntity(purchaseRow);
  }
  return {
    mode,
    storedValue: storedOutingShortcode,
    value: effectiveOutingShortcode,
    fallbackValue: row.fallbackOutingShortcode ?? null,
    source,
    sourceEntity,
    matchesFallback:
      effectiveOutingShortcode === (row.fallbackOutingShortcode ?? null),
    canReset: storedOutingShortcode !== null,
  };
};

/**
 * An adjustment without its own trade follows its principals' shares, like
 * spending category: one shared value reads as that value, several as none.
 * A typed trade on the adjustment keeps it (and its cost type) explicit.
 */
const allocatedShareResolution = <K extends "trades" | "costTypes">(
  row: ExpenseComputationRow,
  key: K,
): NonNullable<RawExpenseOut["fieldResolutions"]>[string] | null => {
  if (
    !isPurchaseAdjustmentExpense({ lineKind: row.lineKind }) ||
    row.trade !== null
  )
    return null;
  const allocations = row.spendingCategoryAllocations;
  if (!allocations?.length) return null;
  // With no item line to follow, an adjustment keeps its own cost type.
  if (key === "costTypes" && allocations.every((a) => a.basis === "default"))
    return null;
  const values = [...new Set(allocations.flatMap((a) => a[key]))];
  return {
    mode: "allocated",
    // Every Expense keeps a stored cost type; editors seed from it.
    storedValue: key === "costTypes" ? row.costType : null,
    value: values.length === 1 ? values[0]! : null,
    ...(values.length !== 1
      ? { emptyReason: values.length === 0 ? "unset" : "mixed" }
      : {}),
    fallbackValue: null,
    // Purchases carry no trade or cost-type default to name as a source.
    source: expenseSpendingCategoryAllocationSource(values.length === 1, false),
    sourceEntity: null,
    matchesFallback: true,
    canReset: false,
  };
};

const expenseCostTypeFieldResolution = (
  row: ExpenseComputationRow,
): NonNullable<RawExpenseOut["fieldResolutions"]>[string] =>
  allocatedShareResolution(row, "costTypes") ?? {
    mode: "explicit",
    storedValue: row.costType,
    value: row.costType,
    fallbackValue: null,
    source: "expense",
    sourceEntity: null,
    matchesFallback: false,
    canReset: false,
  };

const expenseTradeFieldResolution = (
  row: ExpenseComputationRow,
  purchaseRow: ExpenseRow["purchase"],
  effectiveProjectShortcode: string | null,
  effectiveTrade: RawExpenseOut["trade"],
): NonNullable<RawExpenseOut["fieldResolutions"]>[string] => {
  const allocated = allocatedShareResolution(row, "trades");
  if (allocated) return allocated;
  const source =
    row.tradeResolutionSource ??
    (row.trade !== null
      ? "expense override"
      : effectiveTrade
        ? "inherited default"
        : "none");
  let sourceEntity = null;
  if (source === "purchase default") {
    sourceEntity = purchaseSourceEntity(purchaseRow);
  } else if (source === "project default" && effectiveProjectShortcode) {
    sourceEntity = {
      entityKind: "project" as const,
      entityId: effectiveProjectShortcode,
      name: row.effectiveProjectName ?? null,
    };
  }
  return {
    mode: row.trade !== null ? "explicit" : effectiveTrade ? "inherit" : "none",
    storedValue: row.trade,
    value: effectiveTrade,
    fallbackValue: row.fallbackTrade ?? null,
    source,
    sourceEntity,
    matchesFallback: effectiveTrade === (row.fallbackTrade ?? null),
    // A principal line must keep a trade from somewhere (Expense, Purchase, or
    // effective Project) — offering reset with no fallback would only send the
    // write into validateExpenseInheritance's "requires a trade" error.
    canReset:
      row.trade !== null &&
      (row.lineKind !== "principal" || (row.fallbackTrade ?? null) !== null),
  };
};

const expenseProjectAllocations = (
  row: ExpenseComputationRow,
): RawExpenseOut["projectAllocations"] =>
  row.projectAllocations
    ?.filter(
      (
        allocation,
      ): allocation is typeof allocation & {
        basis: "positive" | "refund" | "default" | "unclassified";
      } => allocation.basis !== "principal",
    )
    .map((allocation) => ({
      projectId: allocation.projectShortcode
        ? parseShortcodeFor("project", allocation.projectShortcode)
        : null,
      projectName: allocation.projectName,
      amount:
        allocation.attributedCents === null
          ? null
          : Number(allocation.attributedCents) / 100,
      basis: allocation.basis,
      incomplete: allocation.incomplete,
    }));

const expenseProjectId = (
  row: ExpenseComputationRow,
  effectiveProjectShortcode: string | null,
) =>
  brandJoinShortcode(
    "project",
    row.effectiveProjectShortcode === undefined
      ? resolveLiveJoinShortcode(row.project)
      : effectiveProjectShortcode,
  );

const expenseProjectName = (row: ExpenseComputationRow) =>
  row.effectiveProjectName === undefined
    ? resolveLiveJoinName(row.project)
    : row.effectiveProjectName;

const expenseEvidenceFields = (row: ExpenseComputationRow) => ({
  spendingCategoryId: row.spendingCategoryShortcode
    ? parseShortcodeFor("spendingCategory", row.spendingCategoryShortcode)
    : null,
  spendingCategoryName: row.spendingCategoryName ?? null,
  economicRole: row.economicRole ?? "vendor",
  bookingTransactionCode: row.bookingTransactionCode
    ? parseShortcodeFor("financialTransaction", row.bookingTransactionCode)
    : null,
});

type ExpenseComputationRow = Omit<ExpenseRow, "attributions" | "sourceClaims">;

export const expenseRelationFields = (row: ExpenseRow) => {
  const purchaseRow = row.purchase?.deletedAt === null ? row.purchase : null;
  const evidence = expenseEvidenceFields(row);

  const effectiveProjectShortcode =
    row.effectiveProjectShortcode === undefined
      ? resolveLiveJoinShortcode(row.project)
      : row.effectiveProjectShortcode;

  const effectiveOutingShortcode =
    row.effectiveOutingShortcode === undefined
      ? resolveLiveJoinShortcode(row.outing)
      : row.effectiveOutingShortcode;

  return {
    spendingCategoryId: evidence.spendingCategoryId,
    spendingCategoryName: evidence.spendingCategoryName,
    projectId: expenseProjectId(row, effectiveProjectShortcode),
    projectName: expenseProjectName(row),
    productId: brandJoinShortcode(
      "product",
      resolveLiveJoinShortcode(row.product),
    ),
    productName: resolveLiveJoinName(row.product),
    outingId: brandJoinShortcode("outing", effectiveOutingShortcode),
    outingName:
      row.effectiveOutingName === undefined
        ? resolveLiveJoinName(row.outing)
        : row.effectiveOutingName,
    purchaseId: purchaseRow
      ? parseShortcodeFor("purchase", purchaseRow.shortcode)
      : null,
    vendorId:
      purchaseRow?.vendor != null
        ? parseShortcodeFor("vendor", purchaseRow.vendor.shortcode)
        : null,
    ...expenseAuditChildren(row),
    projectAllocations: expenseProjectAllocations(row),
    spendingCategoryAllocations: row.spendingCategoryAllocations?.map(
      (allocation) => ({
        spendingCategoryId: allocation.spendingCategoryShortcode
          ? parseShortcodeFor(
              "spendingCategory",
              allocation.spendingCategoryShortcode,
            )
          : null,
        spendingCategoryName: allocation.spendingCategoryName,
        amount: allocation.amount,
        basis: allocation.basis,
        incomplete: allocation.incomplete,
        ...(allocation.suggested ? { suggested: allocation.suggested } : {}),
      }),
    ),
  };
};

export const expenseDerivedFields = (row: ExpenseComputationRow) => {
  const purchaseRow = row.purchase?.deletedAt === null ? row.purchase : null;

  const effectiveTrade =
    row.effectiveTrade === undefined ? row.trade : row.effectiveTrade;

  return {
    trade: effectiveTrade,
    purchaseDate: purchaseRow?.date ?? null,
    purchaseDisplayLabel: purchaseRow?.displayLabel ?? null,
    orderUrl:
      purchaseRow?.vendor?.deletedAt === null
        ? purchaseOrderUrl({
            orderUrlTemplate: purchaseRow.vendor.orderUrlTemplate,
            orderId: purchaseRow.orderId,
          })
        : null,
  };
};

export const expenseResolutionFields = (row: ExpenseComputationRow) => {
  const purchaseRow = row.purchase?.deletedAt === null ? row.purchase : null;

  const effectiveProjectShortcode =
    row.effectiveProjectShortcode === undefined
      ? resolveLiveJoinShortcode(row.project)
      : row.effectiveProjectShortcode;
  const effectiveTrade =
    row.effectiveTrade === undefined ? row.trade : row.effectiveTrade;
  const storedProjectShortcode = resolveLiveJoinShortcode(row.project);
  const storedOutingShortcode = resolveLiveJoinShortcode(row.outing);
  const effectiveOutingShortcode =
    row.effectiveOutingShortcode === undefined
      ? storedOutingShortcode
      : row.effectiveOutingShortcode;

  return {
    fieldResolutions:
      row.effectiveProjectShortcode === undefined
        ? undefined
        : {
            spendingCategoryId: expenseSpendingCategoryFieldResolution(
              row,
              purchaseRow,
            ),
            projectId: expenseProjectFieldResolution(
              row,
              purchaseRow,
              storedProjectShortcode,
              effectiveProjectShortcode,
            ),
            outingId: expenseOutingFieldResolution(
              row,
              purchaseRow,
              storedOutingShortcode,
              effectiveOutingShortcode,
            ),
            trade: expenseTradeFieldResolution(
              row,
              purchaseRow,
              effectiveProjectShortcode,
              effectiveTrade,
            ),
            costType: expenseCostTypeFieldResolution(row),
          },
  };
};
