import { moneyToMinor } from "@cubby/schemas/values/money";

import {
  type CancellationLine,
  hasCompleteCancellationOffsets,
  reversibleLine,
} from "~/domains/purchase-money/server/policy/cancellation-offsets";
import { sumMinor } from "~/domains/purchase-money/server/policy/order-match";

/**
 * Non-money fields whose member decisions do not block re-applying a
 * cancellation once the Purchase is already cancelled.
 */
const NON_MONEY_CANCELLATION_FIELDS: ReadonlySet<string> = new Set([
  "notes",
  "spendingCategoryId",
  "projectId",
  "defaultProjectId",
  "outingId",
  "defaultOutingId",
  "trade",
  "defaultTrade",
  "costType",
  "name",
  "url",
]);

type CancellationObservationInput = {
  id: string;
  sourceKind: string;
  printedGrandTotal: number | null | undefined;
  lineCount: number;
  paymentCount: number;
};

type PriorCancellationObservationInput = {
  id: string;
  sourceKind: string;
  sourceEvent: string | null | undefined;
};

type CancellationPurchaseInput = {
  lifecycleDisposition: string | null;
  statedTotal: bigint | null;
};

export type CancellationExpenseInput = CancellationLine & {
  name: string;
  date: string | null;
};

type CancellationMemberDecisionInput = {
  field: string | null;
  slot: string;
};

export type OrderCancellationHold = {
  gapKind: "decision" | "unsupported";
  reason: string;
  cause: string;
  actor?: "member";
  workClass?: "member_hold";
};

type OrderCancellationPreCheck =
  | {
      kind: "hold";
      hold: OrderCancellationHold;
    }
  | {
      kind: "continue";
      alreadyCancelled: boolean;
      invalidOffsets: boolean;
      lifecycleOnly: boolean;
    };

type OrderCancellationPurchaseUpdate = {
  lifecycleDisposition: "cancelled";
  statedTotal: 0n;
  auditChanges: {
    lifecycleDisposition: { from: string | null; to: "cancelled" };
    statedTotal?: { from: string | null; to: "0" };
  };
};

type PlannedCancellationOffset<TExpense extends CancellationExpenseInput> = {
  source: TExpense;
  offsetsExpenseId: TExpense["id"];
  name: string;
  cost: bigint | null;
  date: string | null;
  productId: TExpense["productId"] | null;
  productQuantity: number | null;
};

export type OrderCancellationPlan<TExpense extends CancellationExpenseInput> =
  | {
      kind: "hold";
      hold: OrderCancellationHold;
    }
  | {
      kind: "apply";
      alreadyCancelled: boolean;
      lifecycleOnly: boolean;
      purchaseUpdate: OrderCancellationPurchaseUpdate | null;
      offsetLines: PlannedCancellationOffset<TExpense>[];
    };

/**
 * Evaluates pre-query cancellation retraction holds in precedence order:
 * 1. Live bank allocations or prior refund observations hold for refund accounting.
 * 2. Non-mail prior observations cannot be retracted by a mail cancellation unless
 *    this is a zero-total `vendor_export` lifecycle-only replay over complete offsets.
 */
export function evaluateOrderCancellationPreChecks(input: {
  observation: CancellationObservationInput;
  existingPurchase: CancellationPurchaseInput;
  existingExpenses: readonly CancellationExpenseInput[];
  hasLiveAllocations: boolean;
  hasRefundHistory?: boolean;
  priorObservations: readonly PriorCancellationObservationInput[];
}): OrderCancellationPreCheck {
  const priorActiveObs = input.priorObservations.filter(
    (o) => o.id !== input.observation.id && o.sourceEvent !== "cancelled",
  );
  const alreadyCancelled =
    input.existingPurchase.lifecycleDisposition === "cancelled" ||
    input.existingExpenses.some((e) => e.offsetsExpenseId !== null);
  const completeOffsets = hasCompleteCancellationOffsets(
    input.existingExpenses,
  );
  const invalidOffsets =
    alreadyCancelled && input.existingExpenses.length > 0 && !completeOffsets;

  if (
    input.hasLiveAllocations ||
    input.hasRefundHistory ||
    priorActiveObs.some((o) => o.sourceEvent === "refunded")
  ) {
    return {
      kind: "hold",
      hold: {
        gapKind: "decision",
        reason:
          "refund accounting for the cancelled order's recorded settlement",
        cause: "purchaseEvent.order.cancellation-settled",
        actor: "member",
        workClass: "member_hold",
      },
    };
  }

  const lifecycleOnly =
    input.observation.sourceKind === "vendor_export" &&
    input.observation.printedGrandTotal === 0 &&
    input.observation.lineCount === 0 &&
    input.observation.paymentCount === 0 &&
    input.existingPurchase.statedTotal === 0n &&
    priorActiveObs.every(
      (o) =>
        (o.sourceKind === "mail_message" || o.sourceKind === "vendor_export") &&
        (o.sourceEvent ?? "confirmation") === "confirmation",
    ) &&
    completeOffsets;

  if (
    !lifecycleOnly &&
    priorActiveObs.some((o) => o.sourceKind !== "mail_message")
  ) {
    return {
      kind: "hold",
      hold: {
        gapKind: "decision",
        reason:
          "whether the merchant's cancellation retracts the independently captured order",
        cause: "purchaseEvent.order.cancellation-source",
        actor: "member",
        workClass: "member_hold",
      },
    };
  }

  return {
    kind: "continue",
    alreadyCancelled,
    invalidOffsets,
    lifecycleOnly,
  };
}

/**
 * Whether any member decision blocks automatic whole-order cancellation.
 * `vendorAccountId` never blocks, `lineKind` is exempt on lifecycle-only
 * export replays, and non-money fields are exempt once already cancelled.
 */
export function hasBlockingCancellationMemberDecision(
  memberDecisions: readonly CancellationMemberDecisionInput[],
  context: { alreadyCancelled: boolean; lifecycleOnly: boolean },
): boolean {
  return memberDecisions.some((d) => {
    const field = d.field ?? d.slot;
    if (field === "vendorAccountId") return false;
    if (context.lifecycleOnly && field === "lineKind") return false;
    if (context.alreadyCancelled && NON_MONEY_CANCELLATION_FIELDS.has(field)) {
      return false;
    }
    return true;
  });
}

/**
 * Plans signed inverse offset Expense rows for each original vendor line.
 * Only principal lines carry `productId` and negated `productQuantity`, and
 * lines with neither non-zero cost nor non-zero quantity are skipped.
 */
export function planCancellationOffsets<
  TExpense extends CancellationExpenseInput,
>(
  originalLines: readonly TExpense[],
  bookingDate: string | null,
): PlannedCancellationOffset<TExpense>[] {
  const offsets: PlannedCancellationOffset<TExpense>[] = [];
  for (const row of originalLines) {
    const offsetCost = row.cost !== null ? -row.cost : null;
    const offsetProductId: TExpense["productId"] | null =
      row.lineKind === "principal" ? row.productId : null;
    const offsetQuantity =
      offsetProductId &&
      row.productQuantity !== null &&
      row.productQuantity !== 0
        ? -row.productQuantity
        : null;
    if ((offsetCost === null || offsetCost === 0n) && offsetQuantity === null) {
      continue;
    }
    offsets.push({
      source: row,
      offsetsExpenseId: row.id,
      name: `${row.name} — cancelled`.slice(0, 200),
      cost: offsetCost,
      date: bookingDate ?? row.date,
      productId: offsetProductId,
      productQuantity: offsetQuantity,
    });
  }
  return offsets;
}

function cancellationProtectionHoldReason(input: {
  alreadyCancelled: boolean;
  invalidOffsets: boolean;
  lifecycleOnly: boolean;
  existingExpenses: readonly CancellationExpenseInput[];
  hasShipments: boolean;
  memberDecisions: readonly CancellationMemberDecisionInput[];
}): string | null {
  // The writer can reverse quantity only on a principal line with a Product.
  // Refuse a new reversal that would discard evidence needed to verify replay.
  const losesProduct =
    !input.alreadyCancelled &&
    input.existingExpenses.some(
      (line) =>
        (line.lineKind !== "principal" && line.productId !== null) ||
        (line.productId === null && (line.productQuantity ?? 0) !== 0),
    );
  if (losesProduct)
    return "the cancellation cannot preserve the product and quantity on each reversal";
  if (input.invalidOffsets)
    return "the cancellation does not have a complete set of verified reversals";
  if (input.hasShipments)
    return "the merchant cancelled this order, but it has linked shipments";
  if (input.existingExpenses.some((e) => !reversibleLine(e)))
    return "the merchant cancelled this order, and its booking has lines that cannot be reversed automatically";
  if (
    hasBlockingCancellationMemberDecision(input.memberDecisions, {
      alreadyCancelled: input.alreadyCancelled,
      lifecycleOnly: input.lifecycleOnly,
    })
  )
    return "the merchant cancelled this order, and its booking carries member decisions";
  return null;
}

function isPartialCancellationMismatch(
  observation: Pick<
    CancellationObservationInput,
    "printedGrandTotal" | "lineCount"
  >,
  originalLines: readonly CancellationExpenseInput[],
): boolean {
  if (observation.lineCount <= 0 || originalLines.length === 0) return false;
  if (
    observation.printedGrandTotal === null ||
    observation.printedGrandTotal === undefined
  )
    return false;
  const cancelTotal = moneyToMinor(observation.printedGrandTotal);
  return cancelTotal !== sumMinor(originalLines.map((e) => e.cost!));
}

function buildCancellationPurchaseUpdate(
  existingPurchase: CancellationPurchaseInput,
): OrderCancellationPurchaseUpdate | null {
  if (
    existingPurchase.lifecycleDisposition === "cancelled" &&
    existingPurchase.statedTotal === 0n
  )
    return null;
  const lifecycleDisposition = {
    from: existingPurchase.lifecycleDisposition,
    to: "cancelled" as const,
  };
  return {
    lifecycleDisposition: "cancelled",
    statedTotal: 0n,
    auditChanges:
      existingPurchase.statedTotal === 0n
        ? { lifecycleDisposition }
        : {
            lifecycleDisposition,
            statedTotal: {
              from: existingPurchase.statedTotal?.toString() ?? null,
              to: "0",
            },
          },
  };
}

/**
 * Evaluates post-query cancellation protection guards (offset completeness,
 * shipments, line reversibility, member decisions, and partial cancellation)
 * and builds the idempotent Purchase header update and signed offset plan.
 */
export function planOrderCancellationPostChecks<
  TExpense extends CancellationExpenseInput,
>(input: {
  preCheck: Extract<OrderCancellationPreCheck, { kind: "continue" }>;
  observation: Pick<
    CancellationObservationInput,
    "printedGrandTotal" | "lineCount"
  >;
  existingPurchase: CancellationPurchaseInput;
  existingExpenses: readonly TExpense[];
  hasShipments: boolean;
  memberDecisions: readonly CancellationMemberDecisionInput[];
  bookingDate: string | null;
}): OrderCancellationPlan<TExpense> {
  const { alreadyCancelled, invalidOffsets, lifecycleOnly } = input.preCheck;
  const holdReason = cancellationProtectionHoldReason({
    alreadyCancelled,
    invalidOffsets,
    lifecycleOnly,
    existingExpenses: input.existingExpenses,
    hasShipments: input.hasShipments,
    memberDecisions: input.memberDecisions,
  });
  if (holdReason) {
    return {
      kind: "hold",
      hold: {
        gapKind: "unsupported",
        reason: holdReason,
        cause: "purchaseEvent.order.cancellation-hold",
        actor: "member",
        workClass: "member_hold",
      },
    };
  }

  const originalLines = input.existingExpenses.filter(
    (e) => !e.offsetsExpenseId && e.economicRole === "vendor" && !e.future,
  );
  if (isPartialCancellationMismatch(input.observation, originalLines)) {
    return {
      kind: "hold",
      hold: {
        gapKind: "decision",
        reason: "accounting for the merchant's partial cancellation",
        cause: "purchaseEvent.order.accounting-merchant-s-partial-cancellation",
      },
    };
  }

  const purchaseUpdate = buildCancellationPurchaseUpdate(
    input.existingPurchase,
  );
  const offsetLines =
    lifecycleOnly || alreadyCancelled
      ? []
      : planCancellationOffsets(originalLines, input.bookingDate);

  return {
    kind: "apply",
    alreadyCancelled,
    lifecycleOnly,
    purchaseUpdate,
    offsetLines,
  };
}
