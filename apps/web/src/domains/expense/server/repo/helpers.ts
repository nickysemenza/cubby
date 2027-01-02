import { isPurchaseAdjustmentExpense } from "@cubby/schemas/expense-line-kind";
import type { FieldResolution } from "@cubby/schemas/field-resolution";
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
  allocatedResolution,
  expenseFieldResolutions,
} from "~/domains/expense/server/repo/expense-field-resolution";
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
  effectiveTrade?: RawExpenseOut["trade"];
  fallbackProjectShortcode?: string | null;
  fallbackTrade?: RawExpenseOut["trade"];
  projectFromPurchase?: boolean;
  tradeFromPurchase?: boolean;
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

const purchaseSourceEntity = (purchaseRow: ExpenseRow["purchase"]) =>
  purchaseRow
    ? {
        entityKind: "purchase" as const,
        entityId: purchaseRow.shortcode,
        name: purchaseRow.displayLabel ?? purchaseRow.orderId ?? null,
      }
    : null;

/** An adjustment shares its principals' categories; any other line reads the
 * category chain. */
const expenseSpendingCategoryFieldResolution = (
  row: ExpenseComputationRow,
  purchaseRow: ExpenseRow["purchase"],
): FieldResolution => {
  const shares = row.spendingCategoryAllocations;
  if (!isPurchaseAdjustmentExpense(row) || !shares?.length)
    return parseExpenseCategoryResolution(row.spendingCategoryResolution);
  const resolution = allocatedResolution(
    shares.flatMap((share) => share.spendingCategoryShortcode ?? []),
  );
  // An order with no item line lends its own category (basis "default").
  return resolution.value !== null &&
    shares.every((share) => share.basis === "default")
    ? { ...resolution, sourceEntity: purchaseSourceEntity(purchaseRow) }
    : resolution;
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
  if (row.effectiveProjectShortcode === undefined)
    return { fieldResolutions: undefined };
  const purchaseRow = row.purchase?.deletedAt === null ? row.purchase : null;
  return {
    fieldResolutions: {
      spendingCategoryId: expenseSpendingCategoryFieldResolution(
        row,
        purchaseRow,
      ),
      // Every saved line stores a cost type; only an allocated one shares it.
      costType: {
        mode: "explicit" as const,
        storedValue: row.costType,
        value: row.costType,
        fallbackValue: null,
        sourceEntity: null,
        canReset: false,
      },
      ...expenseFieldResolutions({
        line: row,
        purchase: purchaseSourceEntity(purchaseRow),
        project: {
          stored: resolveLiveJoinShortcode(row.project),
          value: row.effectiveProjectShortcode,
          fallback: row.fallbackProjectShortcode ?? null,
          name: row.effectiveProjectName ?? null,
          fromPurchase: row.projectFromPurchase ?? false,
        },
        outing: {
          stored: resolveLiveJoinShortcode(row.outing),
          value: row.effectiveOutingShortcode ?? null,
          fallback: row.fallbackOutingShortcode ?? null,
          name: row.effectiveOutingName ?? null,
        },
        trade: {
          stored: row.trade,
          value: row.effectiveTrade ?? null,
          fallback: row.fallbackTrade ?? null,
          fromPurchase: row.tradeFromPurchase ?? false,
        },
        shares: {
          projects:
            row.projectAllocations?.map((share) => share.projectShortcode) ??
            [],
          lines: row.spendingCategoryAllocations ?? [],
        },
      }),
    },
  };
};
