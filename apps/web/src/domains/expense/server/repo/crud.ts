import type { ActorContext } from "@cubby/schemas/context";
import { type ExpenseUpdateInput } from "@cubby/schemas/entities/expense";
import {
  EXPENSE_DATE_REQUIRED_MESSAGE,
  hasValidExpenseDate,
} from "@cubby/schemas/expense-fields";
import { resolveExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import type {
  ExpenseId,
  ExpenseShortcode,
  OutingId,
  ProductId,
  ProjectId,
  PurchaseId,
  SpendingCategoryId,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  DeleteExpensesWithPurchaseEffectsOut,
  ExpenseCreateInput,
} from "@cubby/schemas/project";
import {
  nullableMinorToMoney,
  nullableWholeCentToMinor,
} from "@cubby/schemas/values/money";
import { rawExpenseOut } from "@cubby/schemas/work-raw-read";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { alias, type PgTable } from "drizzle-orm/pg-core";
import { uniq } from "es-toolkit";

import {
  replaceExpenseAttributionRole,
  replaceExpenseAttributionRoles,
} from "~/domains/expense/server/repo/expense-attribution";
import {
  refreshExpenseShares,
  refreshExpenseSharesForPurchases,
} from "~/domains/expense/server/repo/expense-share-store";
import { validateProductPolicy } from "~/domains/expense/server/repo/inheritance-validation";
import {
  requireLineRoleClassifier,
  type ExpenseLineRoleClassifier,
} from "~/domains/expense/server/repo/line-role-classifier";
import { rethrowMoneyRefusal } from "~/domains/financial-transaction/server/repo/money-patches";
import {
  createPurchaseEventRecord,
  createPurchaseEventRecords,
  updatePurchaseEventRecords,
  updatePurchaseEventRecordsReturning,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { rejectPurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { beforeExpenseRemoval } from "~/domains/financial-transaction/server/repo/spending-predictions";
import { snapForeignPurchasesFxAfterCommit } from "~/domains/fx/server/repo/fx-snap";
import {
  refreshExpenseContributions,
  refreshExpenseContributionsForPurchases,
} from "~/domains/household-contribution/server/repo/expense-contribution-store";
import {
  assertExplicitSourceClaimsForAmountChange,
  replaceLedgerSourceClaims,
  replaceLedgerSourceClaimSets,
} from "~/domains/ledger-party/server/repo/ledger-source-claim";
import {
  kitAncestorCteSql,
  kitSeedForProductIds,
} from "~/domains/product/server/repo/kit-projection";
import {
  pricingProductIds,
  syncChangedEffectivePrices,
} from "~/domains/product/server/repo/price-sync";
import { loadEffectiveProductPricesById } from "~/domains/product/server/repo/pricing";
import { requestOrderLineEnrichment } from "~/domains/purchase-import/server/repo/order-line-enrichment";
import {
  canonicalOrderId,
  purchaseOwnerFor,
} from "~/domains/purchase-money/server/repo/order-identity";
import { foreignExpenseOriginSql } from "~/domains/purchase-money/server/repo/writer-policy";
import { renameChargeOrderId } from "~/domains/purchase/server/repo/order-number-correction";
import { foldChargeInto } from "~/domains/purchase/server/repo/purchase-fold";
import {
  assertAssignableSpendingCategories,
  assertAssignableSpendingCategory,
} from "~/domains/spending-category/server/repo/assignable";
import {
  assertClassificationPolicies,
  classificationFieldsToClear,
} from "~/domains/spending-category/server/repo/classification-field-policy";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  boundTransaction,
  databaseForTransaction,
  getDb,
  isTransaction,
  withTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { touchUpdatedAt } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import {
  acquireMoneyLock,
  hasActiveMoneyLockBoundary,
  moneyLockCoversScopes,
  moneyScopeKeys,
  MoneyScopeStaleError,
  withMoneyLock,
  withMoneyScope,
} from "~/server/db/money-lock";
import { getRelationalDb } from "~/server/db/relational";
import {
  expense,
  ledgerSourceClaim,
  outing,
  product,
  purchase,
} from "~/server/db/schema";
import {
  createEntityCrud,
  defineMutationWriter,
  type MutationReceipt,
} from "~/server/entity-kernel/repo/repository";
import { createAppError, isExpectedAppError } from "~/server/errors/app-error";
import {
  computeChanges,
  logAuditEntries,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import {
  resolveAllOrThrow,
  resolveLiveShortcode,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  expenseInheritanceReadExtras,
  validateExpenseInheritance,
  validateExpenseInheritances,
} from "./expense-inheritance";
import { assertQuantitySignMatchesCost, expenseAuditChildren } from "./helpers";
import { expenseScaffold } from "./lookup";

type ExpenseUpdateData = ExpenseUpdateInput["data"];

const assertExpenseDate = (cost: number | null, date: string | null) => {
  if (!hasValidExpenseDate({ cost, date })) {
    throw createAppError("CONSTRAINT_VIOLATION", EXPENSE_DATE_REQUIRED_MESSAGE);
  }
};

type ResolvedExpenseUpdate = Omit<
  ExpenseUpdateData,
  | "spendingCategoryId"
  | "vendor"
  | "orderId"
  | "projectId"
  | "productId"
  | "outingId"
  | "purchaseId"
  | "beneficiaries"
  | "funders"
  | "sourceClaims"
> & {
  spendingCategoryId?: SpendingCategoryId | null;
  projectId?: ProjectId | null;
  productId?: ProductId | null;
  outingId?: OutingId | null;
  purchaseId?: PurchaseId | null;
};

const resolveOptionalRef = <
  E extends "project" | "product" | "outing" | "purchase" | "spendingCategory",
>(
  tx: DrizzleTransaction,
  entity: E,
  value: string | null | undefined,
) =>
  value === undefined
    ? Promise.resolve(undefined)
    : value === null
      ? Promise.resolve(null)
      : resolveOrThrow(tx, entity, value);

const expenseUpdateValues = (data: ResolvedExpenseUpdate) =>
  buildPartialUpdateValues({
    spendingCategoryId: data.spendingCategoryId,
    economicRole: data.economicRole,
    name: data.name,
    cost:
      data.cost === undefined ? undefined : nullableWholeCentToMinor(data.cost),
    sourceCurrency: data.sourceCurrency,
    sourceCostMinor: data.sourceCostMinor,
    date: data.date,
    lineKind: data.lineKind,
    lineBasis: data.lineBasis,
    costType: data.costType,
    trade: data.trade,
    url: data.url,
    notes: data.notes,
    future: data.future,
    projectId: data.projectId,
    productId: data.productId,
    outingId: data.outingId,
    productQuantity: data.productQuantity,
    productQuantityUnit: data.productQuantityUnit,
    purchaseId: data.purchaseId,
  });

const expenseCrud = createEntityCrud({
  table: expense,
  entity: "expense",
  scaffold: expenseScaffold,
  output: rawExpenseOut,
  toUpdate: expenseUpdateValues,
});

/** One live Expense by internal id; throws when absent. */
export const readExpenseById = expenseCrud.getByID;
/** One live Expense by public code, or null. */
export const readExpense = expenseCrud.getByShortcode;

type ChargeResolutionCurrent = {
  purchaseId: PurchaseId | null;
  vendorName: string | null;
  orderId: string | null;
  lineCount: number;
};

const tryRenameCurrentCharge = async (
  tx: DrizzleTransaction,
  actor: ActorContext,
  current: ChargeResolutionCurrent | undefined,
  vendorName: string,
  requestedOrderId: string | null,
  orderIdProvided: boolean,
) => {
  if (
    !current?.purchaseId ||
    current.vendorName !== vendorName ||
    current.lineCount > 1 ||
    !orderIdProvided
  ) {
    return false;
  }
  return renameChargeOrderId(tx, current.purchaseId, requestedOrderId, actor);
};

const chargeVendorName = (
  provided: string | null | undefined,
  current: ChargeResolutionCurrent | undefined,
) => provided?.trim() || current?.vendorName || undefined;

const currentChargeIsUnchanged = (
  current: ChargeResolutionCurrent | undefined,
  vendorName: string,
  orderId: string | null | undefined,
  requestedOrderId: string | null,
) =>
  Boolean(
    current?.purchaseId &&
    current.vendorName === vendorName &&
    (orderId === undefined || current.orderId === requestedOrderId),
  );

const foldSupersededCharge = async (
  tx: DrizzleTransaction,
  actor: ActorContext,
  current: ChargeResolutionCurrent | undefined,
  target: PurchaseId,
) => {
  if (
    current?.purchaseId &&
    current.purchaseId !== target &&
    current.lineCount <= 1
  ) {
    await foldChargeInto(tx, current.purchaseId, target, actor);
  }
};

/**
 * Resolves vendor/order input inside the caller's transaction. `undefined`
 * means unchanged, `null` means detach, and vendorless order IDs are discarded.
 * Existing single-line charges are renamed rather than orphaned.
 */
const resolveCharge = async (
  tx: DrizzleTransaction,
  actor: ActorContext,
  data: {
    vendor?: string | null;
    orderId?: string | null;
    date?: string | null;
    amountMinor: bigint | null;
  },
  current?: ChargeResolutionCurrent,
): Promise<PurchaseId | null | undefined> => {
  if (data.vendor === undefined && data.orderId === undefined) return undefined;

  if (data.vendor === null) return null;

  // ⚠️ Falling back to the row's CURRENT vendor is load-bearing, not defensive.
  // Both Order # inline editors save `data: { orderId }` and nothing else
  // (expenselist.tsx and projects/shared.tsx), which is the ONLY shape the UI ever
  // sends for an order-id correction. Reading only `data.vendor` here made that
  // write a silent no-op — it appeared to save and changed nothing — which broke
  // the central purchase-import workflow of reconciling an order id against a
  // charge. A row with no vendor anywhere still drops the order id below, because
  // an order id alone can't name a transaction.
  const vendorName = chargeVendorName(data.vendor, current);
  if (!vendorName) return undefined;

  const requestedOrderId = data.orderId?.trim() || null;
  if (
    currentChargeIsUnchanged(
      current,
      vendorName,
      data.orderId,
      requestedOrderId,
    )
  ) {
    return undefined;
  }

  if (
    await tryRenameCurrentCharge(
      tx,
      actor,
      current,
      vendorName,
      requestedOrderId,
      data.orderId !== undefined,
    )
  )
    return undefined;

  const vendorId = await findOrCreateVendor(tx, vendorName);
  if (!data.date) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A dated Expense is required to create its Purchase.",
    );
  }
  const orderId = canonicalOrderId(
    data.orderId === undefined ? (current?.orderId ?? null) : requestedOrderId,
  );
  const owner = await purchaseOwnerFor(tx, {
    vendorId,
    orderId,
    date: data.date,
    amountMinor: data.amountMinor,
  });
  if (owner.kind === "review")
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      `${owner.candidates.join(", ")} may already hold this spending. Pass purchaseId to attach the Expense, or create a separate Purchase first.`,
    );
  const target =
    owner.kind === "existing"
      ? owner.purchase.id
      : (
          await createPurchaseEventRecord(
            tx,
            "purchase",
            { vendorId, orderId, date: data.date },
            actor,
          )
        ).id;

  await foldSupersededCharge(tx, actor, current, target);

  return target;
};

const assertExpenseProductLink = (input: {
  productId: ProductId | null;
  lineKind: string;
  lineBasis: string;
  spendingCategoryId?: string | null;
  projectId?: ProjectId | null;
  productQuantity: number | null;
  productQuantityUnit: string | null;
  cost: number | null;
}) => {
  assertClassificationPolicies("expense", input);
  if (input.productQuantity != null && input.productId === null) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Product quantity requires a linked product.",
    );
  }
  assertQuantitySignMatchesCost(input.cost, input.productQuantity);
  if (input.productQuantityUnit !== null && !input.productQuantity) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A mass unit requires a nonzero product quantity.",
    );
  }
};

const readNestedExpenseAudits = async (
  tx: DrizzleTransaction,
  ids: readonly ExpenseId[],
) => {
  if (!ids.length)
    return new Map<ExpenseId, ReturnType<typeof expenseAuditChildren>>();
  const rows = await getRelationalDb(tx).query.expense.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(
            sql`${expense.id} = ANY(${uuidArrayParam(ids)})`,
            notDeleted(expense),
          ),
        ),
    },
    columns: { id: true },
    with: {
      attributions: {
        with: {
          ledgerParty: { columns: { shortcode: true, deletedAt: true } },
        },
      },
      sourceClaims: true,
    },
  });
  return new Map(rows.map((row) => [row.id, expenseAuditChildren(row)]));
};

const readNestedExpenseAudit = async (
  tx: DrizzleTransaction,
  id: ExpenseId,
) => {
  const row = (await readNestedExpenseAudits(tx, [id])).get(id);
  if (!row)
    throw createAppError("EXPENSE_NOT_FOUND", "Expense no longer exists");
  return row;
};

const readExpenseUpdateRows = async (
  tx: DrizzleTransaction,
  ids: readonly ExpenseId[],
) =>
  getRelationalDb(tx).query.expense.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(
            sql`${expense.id} = ANY(${uuidArrayParam(ids)})`,
            notDeleted(expense),
          ),
        ),
    },
    extras: expenseInheritanceReadExtras(),
    columns: {
      id: true,
      shortcode: true,
      cost: true,
      future: true,
      date: true,
      productId: true,
      outingId: true,
      productQuantity: true,
      productQuantityUnit: true,
      purchaseId: true,
      lineKind: true,
      lineBasis: true,
      projectId: true,
      spendingCategoryId: true,
      trade: true,
      sourceCostMinor: true,
    },
  });

type ExpenseBefore = Omit<
  Awaited<ReturnType<typeof readExpenseUpdateRows>>[number],
  "cost"
> & {
  cost: number | null;
};

const expensePriceCanChange = (data: ExpenseUpdateData) =>
  [
    data.cost,
    data.future,
    data.productId,
    data.productQuantity,
    data.productQuantityUnit,
    data.lineKind,
    data.lineBasis,
  ].some((value) => value !== undefined);

const expenseQualityCanChange = (data: ExpenseUpdateData) =>
  [
    data.cost,
    data.future,
    data.productId,
    data.outingId,
    data.purchaseId,
    data.lineKind,
    data.lineBasis,
  ].some((value) => value !== undefined);

const expenseNeedsChargeResolution = (data: ExpenseUpdateData) =>
  data.purchaseId === undefined &&
  (data.vendor !== undefined || data.orderId !== undefined);

/** Sorted unique money scope keys covering an in-place Expense update. */
export const buildExpenseUpdateScopes = (
  id: ExpenseId,
  purchaseId: PurchaseId | null,
  beforeProductId: ProductId | null,
  nextProductId: ProductId | null | undefined,
): readonly string[] => {
  const keys = [`expense:${id}`];
  if (purchaseId) keys.push(`purchase:${purchaseId}`);
  if (beforeProductId) keys.push(`product:${beforeProductId}`);
  if (nextProductId) keys.push(`product:${nextProductId}`);
  return moneyScopeKeys(keys);
};

/**
 * Preflight money scopes for a single-record Expense update, or `undefined`
 * when the update requires exclusive `cubby:money` (charge resolution or
 * explicit `purchaseId` reassignment). Inside the lock, {@link updateExpense}
 * revalidates `(purchaseId, productId)` against the held scopes and throws
 * {@link MoneyScopeStaleError} on concurrent drift so the caller retries cleanly.
 */
export const expenseUpdateMoneyScopes = async (
  id: ExpenseId,
  data: ExpenseUpdateData,
  db?: Database,
): Promise<readonly string[] | undefined> => {
  if (
    expenseNeedsChargeResolution(data) ||
    data.purchaseId !== undefined ||
    !db ||
    (!hasActiveMoneyLockBoundary(db) &&
      (isTransaction(db) || boundTransaction(db) !== undefined))
  )
    return undefined;
  const [current] = await getDb(db)
    .select({
      purchaseId: expense.purchaseId,
      productId: expense.productId,
    })
    .from(expense)
    .where(and(eq(expense.id, id), notDeleted(expense)))
    .limit(1);
  if (!current) return undefined;
  let nextProductId: ProductId | null | undefined;
  if (typeof data.productId === "string") {
    const resolved = await resolveLiveShortcode(db, data.productId, "product");
    if (!resolved) return undefined;
    nextProductId = resolved;
  }
  return buildExpenseUpdateScopes(
    id,
    current.purchaseId,
    current.productId,
    nextProductId,
  );
};

const normalizeExpenseUpdate = (
  previous: ExpenseBefore,
  nextCost: number | null,
  update: ResolvedExpenseUpdate,
) => {
  for (const field of classificationFieldsToClear("expense", previous, update))
    Object.assign(update, { [field]: null });
  if (update.productId === null && update.productQuantity === undefined)
    update.productQuantity = null;
  const resultingProductId =
    update.productId === undefined ? previous.productId : update.productId;
  const resultingQuantity =
    update.productQuantity === undefined
      ? previous.productQuantity
      : update.productQuantity;
  if (
    update.productQuantityUnit === undefined &&
    previous.productQuantityUnit !== null &&
    (resultingProductId !== previous.productId ||
      resultingQuantity !== previous.productQuantity)
  ) {
    update.productQuantityUnit = null;
  }
  assertExpenseProductLink({
    productId: resultingProductId,
    lineKind: update.lineKind ?? previous.lineKind,
    lineBasis: update.lineBasis ?? previous.lineBasis,
    productQuantity: resultingQuantity,
    productQuantityUnit:
      update.productQuantityUnit === undefined
        ? previous.productQuantityUnit
        : update.productQuantityUnit,
    cost: nextCost,
  });
  return resultingProductId;
};

const expenseUpdateInheritance = (
  previous: ExpenseBefore,
  nextCost: number | null,
  update: ResolvedExpenseUpdate,
  resultingPurchaseId: PurchaseId | null,
) => {
  const lineKind = update.lineKind ?? previous.lineKind;
  // Preserve effective attribution on detachment unless explicitly replaced.
  if (previous.purchaseId && resultingPurchaseId === null) {
    if (lineKind === "principal") {
      if (update.projectId === undefined)
        update.projectId = previous.effectiveProjectId;
      if (update.trade === undefined) update.trade = previous.effectiveTrade;
    }
    if (
      (lineKind === "principal" || lineKind === "unclassified") &&
      update.outingId === undefined
    ) {
      update.outingId = previous.effectiveOutingId;
    }
  }
  return {
    lineKind,
    cost: nextCost,
    future: update.future ?? previous.future,
    projectId:
      update.projectId === undefined ? previous.projectId : update.projectId,
    productId:
      update.productId === undefined ? previous.productId : update.productId,
    productQuantity:
      update.productQuantity === undefined
        ? previous.productQuantity
        : update.productQuantity,
    purchaseId: resultingPurchaseId,
    trade: update.trade === undefined ? previous.trade : update.trade,
  };
};

const nestedExpenseAuditFields: (keyof ReturnType<
  typeof expenseAuditChildren
>)[] = ["beneficiaries", "funders", "sourceClaims"];

/** Called under the money lock before changing the owner of a ledger line. */
export async function assertExpensePurchaseMoves(
  tx: DrizzleTransaction,
  requested: readonly {
    id: ExpenseId;
    purchaseId: PurchaseId | null;
    nextPurchaseId: PurchaseId | null | undefined;
  }[],
) {
  const moves = requested.filter(
    (row) =>
      row.nextPurchaseId !== undefined && row.nextPurchaseId !== row.purchaseId,
  );
  if (!moves.length) return;
  const destinations = new Map(
    moves.map((row) => [row.id, row.nextPurchaseId ?? null]),
  );
  const ids = [...destinations.keys()];
  const purchases = uniq(
    moves.flatMap((row) =>
      [row.purchaseId, row.nextPurchaseId].filter((id) => id != null),
    ),
  );
  const [cancelled] = await tx
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(
        inArray(purchase.id, purchases),
        eq(purchase.lifecycleDisposition, "cancelled"),
        notDeleted(purchase),
      ),
    )
    .limit(1);
  if (cancelled)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Undo the cancellation before moving expenses into or out of a cancelled purchase.",
    );

  const reversal = alias(expense, "movingReversal");
  const original = alias(expense, "movingOriginal");
  const pairs = await tx
    .select({
      reversalId: reversal.id,
      reversalPurchaseId: reversal.purchaseId,
      originalId: original.id,
      originalPurchaseId: original.purchaseId,
    })
    .from(reversal)
    .innerJoin(original, eq(reversal.offsetsExpenseId, original.id))
    .where(
      and(
        notDeleted(reversal),
        notDeleted(original),
        or(inArray(reversal.id, ids), inArray(original.id, ids)),
      ),
    );
  const destination = (id: ExpenseId, current: PurchaseId | null) =>
    destinations.has(id) ? destinations.get(id)! : current;
  if (
    pairs.some((pair) => {
      const reversalOwner = destination(
        pair.reversalId,
        pair.reversalPurchaseId,
      );
      const originalOwner = destination(
        pair.originalId,
        pair.originalPurchaseId,
      );
      return reversalOwner === null || reversalOwner !== originalOwner;
    })
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Keep both expenses in a cancellation pair under the same purchase.",
    );
}

export const updateExpense = defineMutationWriter({
  entity: "expense",
  read: async (
    receipt: MutationReceipt<"expense"> & {
      priceAffectedProductIds: ProductId[];
    },
    db: Database,
    _shortcode: ExpenseShortcode,
    _data: ExpenseUpdateData,
    _actor: ActorContext,
  ) => ({
    output: await readExpenseById(db, receipt.entityId),
    entityId: receipt.entityId,
    priceAffectedProductIds: receipt.priceAffectedProductIds,
  }),
  write: async (
    readOutput,
    db: Database,
    shortcode: ExpenseShortcode,
    data: ExpenseUpdateData,
    actor: ActorContext,
  ) => {
    const {
      vendor: _vendor,
      orderId: _orderId,
      projectId,
      productId,
      outingId,
      purchaseId,
      beneficiaries,
      funders,
      sourceClaims,
      ...restColumns
    } = data;

    const needsResolve = expenseNeedsChargeResolution(data);
    const priceCanChange = expensePriceCanChange(data);
    const qualityCanChange = expenseQualityCanChange(data);

    const loadUpdateState = async (tx: DrizzleTransaction) => {
      const id = await resolveOrThrow(tx, "expense", shortcode);
      const [before] = await tx
        .select()
        .from(expense)
        .where(and(eq(expense.id, id), notDeleted(expense)))
        .for("update")
        .limit(1);
      if (!before) {
        throw createAppError(
          "EXPENSE_NOT_FOUND",
          `Expense not found: ${shortcode}`,
        );
      }
      const nestedChanged =
        beneficiaries !== undefined ||
        funders !== undefined ||
        sourceClaims !== undefined;
      const nestedBefore = nestedChanged
        ? await readNestedExpenseAudit(tx, id)
        : undefined;
      const [storedQuality] = await readExpenseUpdateRows(tx, [id]);
      if (!storedQuality)
        throw createAppError(
          "EXPENSE_NOT_FOUND",
          `Expense not found: ${shortcode}`,
        );
      const qualityBefore = {
        ...storedQuality,
        cost: nullableMinorToMoney(storedQuality.cost),
      };
      const nextCost = data.cost === undefined ? qualityBefore.cost : data.cost;
      if (qualityBefore.cost === null && nextCost !== null) {
        const [original] = await tx
          .select({ id: expense.id })
          .from(expense)
          .where(
            and(eq(expense.id, id), foreignExpenseOriginSql(outer(expense.id))),
          )
          .limit(1);
        if (original)
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Use reviewed source reconciliation to price a foreign receipt line.",
          );
      }
      assertExpenseDate(
        nextCost,
        data.date === undefined ? (qualityBefore.date ?? null) : data.date,
      );
      await assertExplicitSourceClaimsForAmountChange(
        tx,
        { expenseId: id },
        qualityBefore.cost ?? null,
        nextCost,
        sourceClaims,
      );
      return { id, before, nestedBefore, qualityBefore, nextCost };
    };

    type UpdateState = Awaited<ReturnType<typeof loadUpdateState>>;

    const resolveUpdateColumns = async (
      tx: DrizzleTransaction,
      state: UpdateState,
    ) => {
      const [
        resolvedProjectId,
        resolvedProductId,
        resolvedOutingId,
        explicitPurchaseId,
        resolvedSpendingCategoryId,
      ] = await Promise.all([
        resolveOptionalRef(tx, "project", projectId),
        resolveOptionalRef(tx, "product", productId),
        resolveOptionalRef(tx, "outing", outingId),
        resolveOptionalRef(tx, "purchase", purchaseId),
        resolveOptionalRef(tx, "spendingCategory", data.spendingCategoryId),
      ]);
      await assertAssignableSpendingCategory(tx, resolvedSpendingCategoryId);
      const update: ResolvedExpenseUpdate = {
        ...restColumns,
        spendingCategoryId: resolvedSpendingCategoryId,
      };
      if (resolvedProductId === null && data.productQuantity === undefined) {
        update.productQuantity = null;
      }
      if (resolvedProjectId !== undefined) update.projectId = resolvedProjectId;
      if (resolvedProductId !== undefined) update.productId = resolvedProductId;
      if (resolvedOutingId !== undefined) update.outingId = resolvedOutingId;
      const resultingProductId = normalizeExpenseUpdate(
        state.qualityBefore,
        state.nextCost,
        update,
      );
      return {
        explicitPurchaseId,
        resolvedProductId,
        resolvedOutingId,
        resultingProductId,
        update,
      };
    };

    const applyNestedChanges = async (
      tx: DrizzleTransaction,
      state: UpdateState,
      scopes: readonly string[] | undefined,
    ) => {
      if (beneficiaries !== undefined) {
        await replaceExpenseAttributionRole(
          tx,
          state.id,
          "beneficiary",
          beneficiaries ?? [],
          actor,
          { scopes },
        );
      }
      if (funders !== undefined) {
        await replaceExpenseAttributionRole(
          tx,
          state.id,
          "funder",
          funders ?? [],
          actor,
          { scopes },
        );
      }
      if (sourceClaims !== undefined) {
        await replaceLedgerSourceClaims(
          tx,
          { expenseId: state.id, targetAmount: state.nextCost },
          sourceClaims ?? [],
        );
      }
    };

    const auditNestedChanges = async (
      tx: DrizzleTransaction,
      state: UpdateState,
      output: ReturnType<typeof expenseAuditChildren>,
    ) => {
      if (!state.nestedBefore) return;
      const changes = computeChanges(
        state.nestedBefore,
        output,
        nestedExpenseAuditFields,
      );
      if (changes) {
        await logAuditEntry(tx, actor, {
          entityKind: "expense",
          entityId: state.id,
          action: "update",
          changes,
        });
      }
    };

    const currentCharge = async (
      tx: DrizzleTransaction,
      state: UpdateState,
    ) => {
      const existing = await getRelationalDb(tx).query.expense.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(
              table,
              and(eq(expense.id, state.id), notDeleted(expense)),
            ),
        },
        columns: { purchaseId: true, date: true, cost: true },
        with: {
          purchase: {
            columns: { id: true, orderId: true, deletedAt: true },
            with: { vendor: { columns: { name: true, deletedAt: true } } },
          },
        },
      });
      const live =
        existing?.purchase?.deletedAt === null ? existing.purchase : undefined;
      const lineCount = live
        ? ((
            await tx
              .select({ n: sql<number>`count(*)::int` })
              .from(expense)
              .where(and(eq(expense.purchaseId, live.id), notDeleted(expense)))
          )[0]?.n ?? 0)
        : 0;
      return {
        existing,
        current: {
          purchaseId: live ? (existing?.purchaseId ?? null) : null,
          vendorName:
            live?.vendor && live.vendor.deletedAt === null
              ? live.vendor.name
              : null,
          orderId: live?.orderId ?? null,
          lineCount,
        },
      };
    };

    const canScope = !needsResolve && purchaseId === undefined;

    const executeUpdate = async (tx: DrizzleTransaction) => {
      const state = await loadUpdateState(tx);
      const {
        explicitPurchaseId,
        resolvedProductId,
        resolvedOutingId,
        resultingProductId,
        update: rest,
      } = await resolveUpdateColumns(tx, state);

      const effectiveScopes = canScope
        ? buildExpenseUpdateScopes(
            state.id,
            state.before.purchaseId,
            state.before.productId,
            resolvedProductId,
          )
        : undefined;
      if (effectiveScopes && !moneyLockCoversScopes(tx, effectiveScopes)) {
        throw new MoneyScopeStaleError();
      }

      const priceCandidates = priceCanChange
        ? pricingProductIds([state.qualityBefore.productId, resultingProductId])
        : [];
      const pricesBefore = await loadEffectiveProductPricesById(
        tx,
        priceCandidates,
      );

      // Count and charge metadata are read on `tx`; using the outer handle would
      // miss this transaction's writes and race the reassignment decision.
      const nextPurchaseId = needsResolve
        ? await (async () => {
            const { existing, current } = await currentCharge(tx, state);
            return resolveCharge(
              tx,
              actor,
              {
                ...data,
                date: data.date === undefined ? existing?.date : data.date,
                amountMinor:
                  data.cost === undefined
                    ? (existing?.cost ?? null)
                    : nullableWholeCentToMinor(data.cost),
              },
              current,
            );
          })()
        : explicitPurchaseId;
      await assertExpensePurchaseMoves(tx, [
        {
          id: state.id,
          purchaseId: state.before.purchaseId,
          nextPurchaseId,
        },
      ]);

      await applyNestedChanges(tx, state, effectiveScopes);

      const update = { ...rest };
      if (nextPurchaseId !== undefined) update.purchaseId = nextPurchaseId;
      normalizeExpenseUpdate(state.qualityBefore, state.nextCost, update);
      await validateExpenseInheritance(
        tx,
        expenseUpdateInheritance(
          state.qualityBefore,
          state.nextCost,
          update,
          nextPurchaseId === undefined
            ? state.qualityBefore.purchaseId
            : nextPurchaseId,
        ),
      );
      // A foreign line's source amount or Purchase moved: re-price its order.
      const [afterSource] = await updatePurchaseEventRecordsReturning(
        databaseForTransaction(tx),
        "expense",
        [{ id: state.id, values: expenseUpdateValues(update) }],
        actor,
        // Finding the charge's Purchase can fold this line into another.
        {
          scopes: effectiveScopes,
          beforeRows: needsResolve ? undefined : [state.before],
        },
      );
      if (
        state.qualityBefore.sourceCostMinor != null ||
        afterSource?.sourceCostMinor != null
      )
        await snapForeignPurchasesFxAfterCommit(
          tx,
          uniq(
            [state.qualityBefore.purchaseId, afterSource?.purchaseId].filter(
              (value) => value != null,
            ),
          ),
        );
      if (
        resultingProductId &&
        afterSource?.purchaseId &&
        (resultingProductId !== state.qualityBefore.productId ||
          afterSource.purchaseId !== state.qualityBefore.purchaseId)
      ) {
        await requestOrderLineEnrichment(databaseForTransaction(tx), {
          productIds: [resultingProductId],
        });
      }
      const receipt = {
        entityId: state.id,
        shortcode: state.before.shortcode,
      };
      // A Product or category change can put a Product where its spending
      // category forbids one; a folded superseded charge can reclassify the
      // target Purchase's other lines, so check it whole once this line lands.
      await validateProductPolicy(
        tx,
        needsResolve && nextPurchaseId
          ? { purchaseId: nextPurchaseId }
          : { expenseIds: [state.id] },
      );

      if (state.nestedBefore)
        await auditNestedChanges(
          tx,
          state,
          await readNestedExpenseAudit(tx, state.id),
        );
      if (needsResolve || qualityCanChange) {
        await touchUpdatedAt(
          tx,
          product,
          [state.qualityBefore.productId, resolvedProductId].filter(
            (value) => value != null,
          ),
        );
        await touchUpdatedAt(
          tx,
          purchase,
          [state.qualityBefore.purchaseId, nextPurchaseId].filter(
            (value) => value != null,
          ),
        );
        await touchUpdatedAt(
          tx,
          outing,
          [state.qualityBefore.outingId, resolvedOutingId].filter(
            (value) => value != null,
          ),
        );
      }
      const priceAffectedProductIds = await syncChangedEffectivePrices(
        tx,
        pricesBefore,
      );
      // Each refresh covers every line of the Expense's present Purchase.
      const hasLeftPurchase =
        nextPurchaseId !== undefined &&
        state.qualityBefore.purchaseId !== nextPurchaseId;
      await refreshExpenseShares(tx, [state.id]);
      if (state.qualityBefore.purchaseId && hasLeftPurchase) {
        await refreshExpenseSharesForPurchases(tx, [
          state.qualityBefore.purchaseId,
        ]);
      }
      await refreshExpenseContributions(tx, [state.id]);
      if (state.qualityBefore.purchaseId && hasLeftPurchase) {
        await refreshExpenseContributionsForPurchases(tx, [
          state.qualityBefore.purchaseId,
        ]);
      }
      return readOutput({ ...receipt, priceAffectedProductIds }, async () => ({
        output: await readExpenseById(tx, state.id),
        entityId: state.id,
        priceAffectedProductIds,
      }));
    };

    if (hasActiveMoneyLockBoundary(db)) {
      // Preserve a savepoint inside an outer boundary (OWN_ROW_SAVEPOINT_ENTITIES).
      return withTransaction(db, (tx) => executeUpdate(tx));
    }
    if (isTransaction(db) || boundTransaction(db) !== undefined) {
      // Raw caller transaction without a money lock boundary: preserve exclusive lock.
      return withTransaction(db, async (tx) => {
        await acquireMoneyLock(tx);
        return executeUpdate(tx);
      });
    }
    if (!canScope) {
      return withMoneyLock(
        db,
        (txDb) => executeUpdate(boundTransaction(txDb)!),
        { label: "expense.update" },
      );
    }
    const preflightId = await resolveLiveShortcode(db, shortcode, "expense");
    let scopes = preflightId
      ? await expenseUpdateMoneyScopes(preflightId, data, db)
      : undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        return scopes
          ? await withMoneyScope(
              db,
              scopes,
              (txDb) => executeUpdate(boundTransaction(txDb)!),
              { label: "expense.update" },
            )
          : await withMoneyLock(
              db,
              (txDb) => executeUpdate(boundTransaction(txDb)!),
              { label: "expense.update" },
            );
      } catch (error) {
        if (
          !(error instanceof MoneyScopeStaleError) ||
          !scopes?.length ||
          attempt >= 2
        ) {
          throw error;
        }
        scopes =
          attempt === 0 && preflightId
            ? await expenseUpdateMoneyScopes(preflightId, data, db)
            : undefined;
      }
    }
  },
});

type ExpenseEdit = { id: ExpenseShortcode; data: ExpenseUpdateData };
type ExpenseBatchReceipt = { entityId: ExpenseId; shortcode: ExpenseShortcode };

async function resolveExpenseEditRefs<
  E extends "project" | "product" | "outing" | "purchase" | "spendingCategory",
>(
  tx: DrizzleTransaction,
  entity: E,
  codes: readonly (string | null | undefined)[],
) {
  const ids = await resolveAllOrThrow(
    tx,
    entity,
    codes.filter((code) => code != null),
  );
  let index = 0;
  return codes.map((code) => (code == null ? code : ids[index++]!));
}

// A reviewed correction is indivisible. Never fall back to individual edits.
export async function writeReviewedExpenseCosts(
  tx: DrizzleTransaction,
  edits: readonly { id: ExpenseShortcode; data: { cost: number } }[],
  actor: ActorContext,
  undo: boolean,
) {
  const result = await writeExpenseSet(tx, edits, actor, undo);
  if (!result || result.priceAffectedProductIds.length)
    throw createAppError(
      "RECORD_WORK_STALE",
      "Review the expense lines and their source claims again.",
    );
}

async function writeExpenseSet(
  tx: DrizzleTransaction,
  edits: readonly ExpenseEdit[],
  actor: ActorContext,
  releaseExpenseCosts = false,
) {
  const ids = await resolveAllOrThrow(
    tx,
    "expense",
    edits.map(({ id }) => id),
  );
  if (new Set(ids).size !== ids.length) return null;

  const db = databaseForTransaction(tx);
  const locked = await tx
    .select({ id: expense.id })
    .from(expense)
    .where(
      and(
        sql`${expense.id} = ANY(${uuidArrayParam(ids)})`,
        notDeleted(expense),
      ),
    )
    .orderBy(expense.id)
    .for("update");
  if (locked.length !== ids.length) return null;
  const beforeById = new Map(
    (await readExpenseUpdateRows(tx, ids)).map((row) => [
      row.id,
      {
        ...row,
        cost: nullableMinorToMoney(row.cost),
      },
    ]),
  );
  if (beforeById.size !== ids.length) return null;

  const [projects, products, outings, purchases, categories] =
    await Promise.all([
      resolveExpenseEditRefs(
        tx,
        "project",
        edits.map(({ data }) => data.projectId),
      ),
      resolveExpenseEditRefs(
        tx,
        "product",
        edits.map(({ data }) => data.productId),
      ),
      resolveExpenseEditRefs(
        tx,
        "outing",
        edits.map(({ data }) => data.outingId),
      ),
      resolveExpenseEditRefs(
        tx,
        "purchase",
        edits.map(({ data }) => data.purchaseId),
      ),
      resolveExpenseEditRefs(
        tx,
        "spendingCategory",
        edits.map(({ data }) => data.spendingCategoryId),
      ),
    ]);
  await assertAssignableSpendingCategories(tx, categories);
  const rows = edits.map(({ data }, index) => {
    const id = ids[index]!;
    const before = beforeById.get(id)!;
    const {
      vendor: _vendor,
      orderId: _orderId,
      beneficiaries,
      funders,
      sourceClaims,
      ...columns
    } = data;
    const nextCost = data.cost === undefined ? before.cost : data.cost;
    assertExpenseDate(
      nextCost,
      data.date === undefined ? before.date : data.date,
    );
    const update: ResolvedExpenseUpdate = {
      ...columns,
      projectId: projects[index],
      productId: products[index],
      outingId: outings[index],
      purchaseId: purchases[index],
      spendingCategoryId: categories[index],
    };
    const nextProduct = normalizeExpenseUpdate(before, nextCost, update);
    const nextPurchase =
      update.purchaseId === undefined ? before.purchaseId : update.purchaseId;
    const inheritance = expenseUpdateInheritance(
      before,
      nextCost,
      update,
      nextPurchase,
    );
    return {
      id,
      before,
      update,
      inheritance,
      nextCost,
      nextProduct,
      nextPurchase,
      beneficiaries,
      funders,
      sourceClaims,
      priceCandidates: expensePriceCanChange(data)
        ? pricingProductIds([before.productId, nextProduct])
        : [],
      touch: expenseQualityCanChange(data),
    };
  });

  await assertExpensePurchaseMoves(
    tx,
    rows.map(({ id, before, nextPurchase }) => ({
      id,
      purchaseId: before.purchaseId,
      nextPurchaseId: nextPurchase,
    })),
  );

  // Price candidates sharing a Product or kit path must observe each edit
  // in sequence, including intermediate price changes for recipe costing.
  const prices = rows.flatMap((row) => row.priceCandidates);
  if (new Set(prices).size !== prices.length) return null;
  if (prices.length > 1) {
    const related = await tx.execute<{ target: string }>(sql`
      ${kitAncestorCteSql(kitSeedForProductIds(prices))}
      SELECT target FROM kit_anc
      WHERE target <> "productId" AND "productId" = ANY(${uuidArrayParam(prices)})
      LIMIT 1
    `);
    if (related.rows.length) return null;
  }

  // Enrichment snapshots all accepted bindings for the requested Product.
  // A second edit to the same bindings would change that snapshot.
  const bindingEdits = rows.filter(
    (row) =>
      row.nextProduct !== row.before.productId ||
      row.nextPurchase !== row.before.purchaseId,
  );
  const bindingProducts = bindingEdits.flatMap(({ before, nextProduct }) =>
    pricingProductIds([before.productId, nextProduct]),
  );
  const seenBindings = new Set<ProductId>();
  const sharedBindings = new Set<ProductId>();
  for (const id of bindingProducts) {
    if (seenBindings.has(id)) sharedBindings.add(id);
    seenBindings.add(id);
  }
  const enrichmentProducts = bindingEdits.flatMap(
    ({ nextProduct, nextPurchase }) =>
      nextProduct && nextPurchase ? [nextProduct] : [],
  );
  if (enrichmentProducts.some((id) => sharedBindings.has(id))) return null;

  const unpriced = rows.filter(
    ({ before, nextCost }) => before.cost === null && nextCost !== null,
  );
  if (unpriced.length) {
    const [original] = await tx
      .select({ id: expense.id })
      .from(expense)
      .where(
        and(
          sql`${expense.id} = ANY(${uuidArrayParam(unpriced.map(({ id }) => id))})`,
          foreignExpenseOriginSql(outer(expense.id)),
        ),
      )
      .limit(1);
    if (original) return null; // The single writer preserves refusal precedence.
  }

  const guarded = rows.filter(
    ({ before, nextCost, sourceClaims }) =>
      sourceClaims === undefined && before.cost !== nextCost,
  );
  const replacements = rows.flatMap((row) =>
    row.sourceClaims === undefined
      ? []
      : [
          {
            owner: { expenseId: row.id, targetAmount: row.nextCost },
            claims: row.sourceClaims ?? [],
            shortcode: row.before.shortcode,
          },
        ],
  );
  if (guarded.length) {
    const [claimed] = await tx
      .select({ id: ledgerSourceClaim.id })
      .from(ledgerSourceClaim)
      .where(
        and(
          notDeleted(ledgerSourceClaim),
          sql`${ledgerSourceClaim.expenseId} = ANY(${uuidArrayParam(guarded.map(({ id }) => id))})`,
        ),
      )
      .limit(1);
    // Recheck in order so a stale amount names the first affected Expense.
    if (claimed) return null;
  }

  const nestedIds = rows
    .filter(
      ({ beneficiaries, funders, sourceClaims }) =>
        beneficiaries !== undefined ||
        funders !== undefined ||
        sourceClaims !== undefined,
    )
    .map(({ id }) => id);
  const nestedBefore = await readNestedExpenseAudits(tx, nestedIds);
  const pricesBefore = await loadEffectiveProductPricesById(tx, prices);

  await replaceExpenseAttributionRoles(
    tx,
    rows.flatMap(({ id, beneficiaries, funders }) => [
      ...(beneficiaries === undefined
        ? []
        : [
            {
              expenseId: id,
              role: "beneficiary" as const,
              values: beneficiaries ?? [],
            },
          ]),
      ...(funders === undefined
        ? []
        : [{ expenseId: id, role: "funder" as const, values: funders ?? [] }]),
    ]),
    actor,
  );
  await replaceLedgerSourceClaimSets(tx, replacements);
  await validateExpenseInheritances(
    tx,
    rows.map(({ inheritance }) => inheritance),
  );
  await updatePurchaseEventRecords(
    db,
    "expense",
    rows.map(({ id, update }) => ({
      id,
      values: expenseUpdateValues(update),
    })),
    actor,
    { releaseExpenseCosts },
  );

  const afterSources = new Map(
    (
      await tx
        .select({
          id: expense.id,
          purchaseId: expense.purchaseId,
          sourceCostMinor: expense.sourceCostMinor,
        })
        .from(expense)
        .where(sql`${expense.id} = ANY(${uuidArrayParam(ids)})`)
    ).map((row) => [row.id, row]),
  );
  await snapForeignPurchasesFxAfterCommit(
    tx,
    uniq(
      rows.flatMap(({ id, before }) => {
        const after = afterSources.get(id);
        return before.sourceCostMinor != null || after?.sourceCostMinor != null
          ? [before.purchaseId, after?.purchaseId].filter((id) => id != null)
          : [];
      }),
    ),
  );
  if (enrichmentProducts.length)
    await requestOrderLineEnrichment(db, { productIds: enrichmentProducts });

  await validateProductPolicy(tx, { expenseIds: ids });
  const nestedAfter = await readNestedExpenseAudits(tx, nestedIds);
  const audits = nestedIds.flatMap((id) => {
    const changes = computeChanges(
      nestedBefore.get(id)!,
      nestedAfter.get(id)!,
      nestedExpenseAuditFields,
    );
    return changes
      ? [
          {
            entityKind: "expense" as const,
            entityId: id,
            action: "update" as const,
            changes,
          },
        ]
      : [];
  });
  await logAuditEntries(tx, actor, audits);
  const touches = rows.filter(({ touch }) => touch);
  await touchUpdatedAt(
    tx,
    product,
    touches.flatMap(({ before, update }) =>
      [before.productId, update.productId].filter((id) => id != null),
    ),
  );
  await touchUpdatedAt(
    tx,
    purchase,
    touches.flatMap(({ before, update }) =>
      [before.purchaseId, update.purchaseId].filter((id) => id != null),
    ),
  );
  await touchUpdatedAt(
    tx,
    outing,
    touches.flatMap(({ before, update }) =>
      [before.outingId, update.outingId].filter((id) => id != null),
    ),
  );
  const priceAffectedProductIds = await syncChangedEffectivePrices(
    tx,
    pricesBefore,
  );
  await refreshExpenseShares(tx, ids);
  await refreshExpenseSharesForPurchases(
    tx,
    rows.flatMap(({ before, nextPurchase }) =>
      before.purchaseId && before.purchaseId !== nextPurchase
        ? [before.purchaseId]
        : [],
    ),
  );
  await refreshExpenseContributions(tx, ids);
  await refreshExpenseContributionsForPurchases(
    tx,
    rows.flatMap(({ before, nextPurchase }) =>
      before.purchaseId && before.purchaseId !== nextPurchase
        ? [before.purchaseId]
        : [],
    ),
  );
  return {
    receipts: rows.map(({ id, before }) => ({
      entityId: id,
      shortcode: parseShortcodeFor("expense", before.shortcode),
    })),
    priceAffectedProductIds,
  };
}

/** Save independent Expenses as a set and serialize edits with shared state. */
export async function updateExpenses(
  db: Database,
  edits: readonly ExpenseEdit[],
  actor: ActorContext,
  onPricesChanged?: (db: Database, ids: readonly ProductId[]) => Promise<void>,
): Promise<ExpenseBatchReceipt[]> {
  if (!edits.length) return [];
  return withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    const txDb = databaseForTransaction(tx);
    if (
      edits.length > 1 &&
      !edits.some(({ data }) => expenseNeedsChargeResolution(data))
    ) {
      // Recheck expected set refusals in input order. The savepoint also
      // discards nested writes and queued after-commit work from the attempt.
      const batch = await withTransaction(txDb, (setTx) =>
        writeExpenseSet(setTx, edits, actor),
      ).catch((error: unknown) => {
        if (!isExpectedAppError(error)) throw error;
        return null;
      });
      if (batch) {
        await onPricesChanged?.(txDb, batch.priceAffectedProductIds);
        return batch.receipts;
      }
    }
    const receipts = [];
    for (const { id, data } of edits) {
      try {
        const result = await updateExpense.read(["id"], txDb, id, data, actor);
        await onPricesChanged?.(txDb, result.priceAffectedProductIds);
        receipts.push({
          entityId: result.entityId,
          shortcode: parseShortcodeFor("expense", result.output.id),
        });
      } catch (error) {
        rethrowMoneyRefusal(edits.length > 1 ? id : undefined, error);
      }
    }
    return receipts;
  });
}

export const createExpense = defineMutationWriter({
  entity: "expense",
  read: async (
    receipt: MutationReceipt<"expense"> & {
      priceAffectedProductIds: ProductId[];
    },
    db: Database,
    _data: ExpenseCreateInput,
    _actor: ActorContext,
    _classifyLineRole?: ExpenseLineRoleClassifier,
  ) => ({
    output: await readExpenseById(db, receipt.entityId),
    entityId: receipt.entityId,
    priceAffectedProductIds: receipt.priceAffectedProductIds,
  }),
  write: async (
    readOutput,
    db: Database,
    data: ExpenseCreateInput,
    actor: ActorContext,
    classifyLineRole?: ExpenseLineRoleClassifier,
  ) => {
    const { created, priceAffectedProductIds } = await createExpenses(
      db,
      [data],
      actor,
      classifyLineRole,
    );
    return readOutput({
      entityId: created[0]!.id,
      shortcode: created[0]!.shortcode,
      priceAffectedProductIds,
    });
  },
});

/** Optional shortcodes resolved in one statement, in input order. */
const resolveOptional = async <
  E extends "product" | "project" | "outing" | "spendingCategory",
>(
  db: Database | DrizzleTransaction,
  entity: E,
  codes: readonly (string | null | undefined)[],
) => {
  const present = codes.filter((code): code is string => Boolean(code));
  const ids = await resolveAllOrThrow(db, entity, present);
  let index = 0;
  return codes.map((code) => (code ? ids[index++]! : null));
};

/**
 * The create path for one or many Expenses: each reference kind, the
 * inheritance check, the product policy and the audit take one statement for
 * the whole set, and rows are created and returned in input order. An input
 * that names no Purchase still resolves its charge on its own.
 */
type ExpenseReferences = {
  lineKind: ReturnType<typeof resolveExpenseLineKind>;
  projectId: ProjectId | null;
  productId: ProductId | null;
  outingId: OutingId | null;
  purchaseId: PurchaseId | null;
};

/** One new Expense's classification, date and quantity checks on resolved references. */
function expenseCreateTuple(
  data: ExpenseCreateInput,
  references: ExpenseReferences,
) {
  assertExpenseProductLink({
    lineKind: references.lineKind,
    lineBasis: data.lineBasis ?? "item_line",
    productId: references.productId,
    spendingCategoryId: data.spendingCategoryId ?? null,
    projectId: references.projectId,
    productQuantity: data.productQuantity,
    productQuantityUnit: data.productQuantityUnit,
    cost: data.cost,
  });
  assertExpenseDate(data.cost, data.date);
  return {
    ...references,
    cost: data.cost,
    future: data.future,
    productQuantity: data.productQuantity,
    trade: data.trade,
  };
}

/** A new Expense's stored values. */
const expenseInsertValues = (
  data: ExpenseCreateInput,
  tuple: ReturnType<typeof expenseCreateTuple>,
  spendingCategoryId: SpendingCategoryId | null,
) => ({
  spendingCategoryId,
  economicRole: data.economicRole,
  name: data.name,
  cost: nullableWholeCentToMinor(data.cost),
  sourceCurrency: data.sourceCurrency,
  sourceCostMinor: data.sourceCostMinor,
  date: data.date,
  lineKind: tuple.lineKind,
  lineBasis: data.lineBasis,
  costType: data.costType,
  trade: data.trade,
  url: data.url,
  notes: data.notes,
  future: data.future,
  projectId: tuple.projectId,
  productId: tuple.productId,
  outingId: tuple.outingId,
  productQuantity: data.productQuantity,
  productQuantityUnit: data.productQuantityUnit,
  purchaseId: tuple.purchaseId,
});

/** A new Expense has no attributions or source claims to replace. */
async function writeNewExpenseLedgerRows(
  tx: DrizzleTransaction,
  inputs: readonly ExpenseCreateInput[],
  created: readonly { id: ExpenseId }[],
  actor: ActorContext,
) {
  for (const [index, data] of inputs.entries()) {
    const expenseId = created[index]!.id;
    if (data.beneficiaries?.length)
      await replaceExpenseAttributionRole(
        tx,
        expenseId,
        "beneficiary",
        data.beneficiaries,
        actor,
      );
    if (data.funders?.length)
      await replaceExpenseAttributionRole(
        tx,
        expenseId,
        "funder",
        data.funders,
        actor,
      );
    if (data.sourceClaims?.length)
      await replaceLedgerSourceClaims(
        tx,
        { expenseId, targetAmount: data.cost },
        data.sourceClaims,
      );
  }
}

async function createExpenses(
  db: Database,
  inputs: readonly ExpenseCreateInput[],
  actor: ActorContext,
  classifyLineRole?: ExpenseLineRoleClassifier,
) {
  const preflightProductIds = await resolveOptional(
    db,
    "product",
    inputs.map((data) => data.productId),
  );
  const lineKinds: ReturnType<typeof resolveExpenseLineKind>[] = [];
  for (const [index, data] of inputs.entries())
    lineKinds.push(
      data.lineKind !== undefined || preflightProductIds[index]
        ? resolveExpenseLineKind({
            lineKind: data.lineKind,
            productId: preflightProductIds[index]!,
          })
        : await requireLineRoleClassifier(classifyLineRole)(db, actor, data),
    );
  return withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    // Same transaction as the insert: a vendor or charge created here must not
    // outlive a failed expense write.
    // A caller-supplied `purchaseId` skips `resolveCharge` entirely, so this is
    // the only place it gets checked for liveness: resolving through the
    // live-only resolver folds in what `assertPurchaseLive` used to check
    // separately (an FK proves the row exists, not that it isn't tombstoned).
    const explicitPurchaseIds = await resolveAllOrThrow(
      tx,
      "purchase",
      inputs.flatMap((data) => (data.purchaseId ? [data.purchaseId] : [])),
    );
    let explicit = 0;
    const purchaseIds: (PurchaseId | null)[] = [];
    for (const data of inputs)
      purchaseIds.push(
        data.purchaseId
          ? explicitPurchaseIds[explicit++]!
          : ((await resolveCharge(tx, actor, {
              ...data,
              amountMinor: nullableWholeCentToMinor(data.cost),
            })) ?? null),
      );
    const projectIds = await resolveOptional(
      tx,
      "project",
      inputs.map((data) => data.projectId),
    );
    const productIds = await resolveOptional(
      tx,
      "product",
      inputs.map((data) => data.productId),
    );
    const outingIds = await resolveOptional(
      tx,
      "outing",
      inputs.map((data) => data.outingId),
    );
    const tuples = inputs.map((data, index) => {
      const productId = productIds[index]!;
      if (productId !== preflightProductIds[index]) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Expense Product changed while its receipt role was being resolved.",
        );
      }
      return expenseCreateTuple(data, {
        lineKind: lineKinds[index]!,
        projectId: projectIds[index]!,
        productId,
        outingId: outingIds[index]!,
        purchaseId: purchaseIds[index]!,
      });
    });
    await validateExpenseInheritances(tx, tuples);
    const pricesBefore = await loadEffectiveProductPricesById(
      tx,
      pricingProductIds(productIds),
    );
    const categoryIds = await resolveOptional(
      tx,
      "spendingCategory",
      inputs.map((data) => data.spendingCategoryId),
    );
    await assertAssignableSpendingCategories(tx, categoryIds);
    const created = await createPurchaseEventRecords(
      tx,
      "expense",
      inputs.map((data, index) =>
        expenseInsertValues(data, tuples[index]!, categoryIds[index]!),
      ),
      actor,
    );
    await writeNewExpenseLedgerRows(tx, inputs, created, actor);
    // The policy constrains Product-linked principal lines only.
    await validateProductPolicy(tx, {
      expenseIds: created.flatMap((row) => (row.productId ? [row.id] : [])),
    });
    await touchUpdatedAt(
      tx,
      product,
      uniq(productIds.filter((id) => id !== null)),
    );
    await touchUpdatedAt(
      tx,
      purchase,
      uniq(purchaseIds.filter((id) => id !== null)),
    );
    await touchUpdatedAt(
      tx,
      outing,
      uniq(outingIds.filter((id) => id !== null)),
    );
    await snapForeignPurchasesFxAfterCommit(
      tx,
      uniq(
        created.flatMap((row) =>
          row.purchaseId &&
          (row.sourceCurrency !== null || row.sourceCostMinor !== null)
            ? [row.purchaseId]
            : [],
        ),
      ),
    );
    if (created.length <= 20) {
      const createdIds = created.map((row) => row.id);
      await refreshExpenseShares(tx, createdIds);
      await refreshExpenseContributions(tx, createdIds);
    }
    return {
      created,
      priceAffectedProductIds: await syncChangedEffectivePrices(
        tx,
        pricesBefore,
      ),
    };
  });
}

export const deleteExpensesWithPurchaseEffects = async (
  db: Database,
  shortcodes: ExpenseShortcode[],
  actor: ActorContext,
): Promise<{
  priceAffectedProductIds: ProductId[];
  result: DeleteExpensesWithPurchaseEffectsOut;
}> => {
  if (shortcodes.length === 0) {
    return {
      priceAffectedProductIds: [],
      result: {
        deleted: 0,
        deletedIds: [],
        affectedPurchaseIds: [],
        newlyEmptyPurchaseIds: [],
      },
    };
  }

  return await withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    const ids = await resolveAllOrThrow(tx, "expense", shortcodes);
    const result = await removeExpensesWithPurchaseEffects(tx, ids, actor);
    await rejectPurchaseEventWhere(
      tx,
      "expense",
      inArray(expense.id, ids),
      actor,
    );
    return result;
  });
};

/** The Expense delete policy by id; the kernel's removal of an Expense runs it too. */
const removeExpensesWithPurchaseEffects = async (
  db: Database | DrizzleTransaction,
  ids: ExpenseId[],
  actor: ActorContext,
): Promise<{
  priceAffectedProductIds: ProductId[];
  result: DeleteExpensesWithPurchaseEffectsOut;
}> =>
  withTransactionOn(db, async (tx) => {
    const qualityTargets = await tx
      .select({
        shortcode: expense.shortcode,
        productId: expense.productId,
        outingId: expense.outingId,
        purchaseId: expense.purchaseId,
      })
      .from(expense)
      .where(and(inArray(expense.id, ids), notDeleted(expense)));
    const affectedPurchaseDbIds = uniq(
      qualityTargets
        .map((row) => row.purchaseId)
        .filter((value): value is PurchaseId => value !== null),
    );
    const pricesBefore = await loadEffectiveProductPricesById(
      tx,
      pricingProductIds(qualityTargets.map((row) => row.productId)),
    );

    // The generic delete (policy dispositions + removal) joins this
    // transaction; the purchase and pricing effects around it are expense's.
    const { deleted } = await deleteByPolicy(tx, {
      entity: "expense",
      beforeDelete: beforeExpenseRemoval,
      ids,
      actor,
    });

    await touchUpdatedAt(
      tx,
      product,
      qualityTargets.flatMap((row) => (row.productId ? [row.productId] : [])),
    );
    await touchUpdatedAt(
      tx,
      purchase,
      qualityTargets.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
    );
    await touchUpdatedAt(
      tx,
      outing,
      qualityTargets.flatMap((row) => (row.outingId ? [row.outingId] : [])),
    );

    const purchases =
      affectedPurchaseDbIds.length === 0
        ? []
        : await tx
            .select({ id: purchase.id, shortcode: purchase.shortcode })
            .from(purchase)
            .where(
              and(
                inArray(purchase.id, affectedPurchaseDbIds),
                notDeleted(purchase),
              ),
            );
    const liveExpensePurchaseIds =
      affectedPurchaseDbIds.length === 0
        ? []
        : await tx
            .select({ purchaseId: expense.purchaseId })
            .from(expense)
            .where(
              and(
                inArray(expense.purchaseId, affectedPurchaseDbIds),
                notDeleted(expense),
              ),
            );
    const purchasesWithLiveExpenses = new Set(
      liveExpensePurchaseIds
        .map((row) => row.purchaseId)
        .filter((value): value is PurchaseId => value !== null),
    );
    const purchaseShortcodes = new Map(
      purchases.map((row) => [row.id, row.shortcode]),
    );
    const affectedPurchaseIds = affectedPurchaseDbIds.flatMap((id) => {
      const shortcode = purchaseShortcodes.get(id);
      return shortcode ? [parseShortcodeFor("purchase", shortcode)] : [];
    });
    const newlyEmptyPurchaseIds = affectedPurchaseDbIds.flatMap((id) => {
      const shortcode = purchaseShortcodes.get(id);
      return shortcode && !purchasesWithLiveExpenses.has(id)
        ? [parseShortcodeFor("purchase", shortcode)]
        : [];
    });

    return {
      priceAffectedProductIds: await syncChangedEffectivePrices(
        tx,
        pricesBefore,
      ),
      result: {
        deleted,
        deletedIds: qualityTargets.map((row) =>
          parseShortcodeFor("expense", row.shortcode),
        ),
        affectedPurchaseIds,
        newlyEmptyPurchaseIds,
      },
    };
  });

export const deleteExpenses = async (
  db: Database,
  shortcodes: ExpenseShortcode[],
  actor: ActorContext,
): Promise<ProductId[]> =>
  (await deleteExpensesWithPurchaseEffects(db, shortcodes, actor))
    .priceAffectedProductIds;
