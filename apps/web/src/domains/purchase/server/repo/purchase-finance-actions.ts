import type { ActorContext } from "@cubby/schemas/context";
import { resolveExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import {
  type ExpenseShortcode,
  parseShortcodeFor,
  type ProductShortcode,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import {
  purchaseLinkExpenseCandidate,
  SPLIT_NEEDS_PURCHASE_REASON,
} from "@cubby/schemas/purchase";
import type {
  purchaseLinkExpensesCandidatesInput,
  purchaseLinkExpensesCandidatesOut,
  purchaseLinkExpensesCheckInput,
  purchaseLinkExpensesCheckOut,
  purchaseSplitCheckInput,
  purchaseSplitCheckOut,
} from "@cubby/schemas/purchase";
import { rawExpenseListItemOut } from "@cubby/schemas/work-raw-read";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";

import { readExpense } from "~/domains/expense/server/repo/crud";
import { validateExpenseInheritance } from "~/domains/expense/server/repo/expense-inheritance";
import {
  requireLineRoleClassifier,
  type ExpenseLineRoleClassifier,
} from "~/domains/expense/server/repo/line-role-classifier";
import { expenseScaffold } from "~/domains/expense/server/repo/lookup";
import { readPurchase } from "~/domains/purchase/server/repo/purchase";
import {
  LINK_CANDIDATE_LIMIT,
  LINK_EXPENSE_SCOPES,
  checkLinkExpenses,
  composeLinkExpenseCandidates,
  expenseFiltersForScope,
} from "~/domains/purchase/server/repo/purchase-link-draft";
import { listPurchaseProducts } from "~/domains/purchase/server/repo/purchase-products";
import {
  checkSplitDraft,
  resolveSplitPartClassification,
  type SplitOriginal,
} from "~/domains/purchase/server/repo/purchase-split-draft";
import { assertClassificationPolicies } from "~/domains/spending-category/server/repo/classification-field-policy";
import type { Database } from "~/server/db";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  expenseAttribution,
  ledgerSourceClaim,
  purchase,
} from "~/server/db/schema";
import { AppError, createAppError } from "~/server/errors/app-error";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/**
 * The reads behind the split, attach-expenses and attach-products actions. The wording and
 * every rule live in `purchase-split-draft.ts` and `purchase-link-draft.ts`; this file only
 * loads what they are given.
 */

/** The expense a split would replace, with the facts that decide whether it can be split. */
export async function loadSplitOriginal(
  db: Database,
  expenseId: ExpenseShortcode,
): Promise<SplitOriginal & { future: boolean }> {
  const original = await readExpense(db, expenseId);
  if (!original) throw createAppError("EXPENSE_NOT_FOUND", "Expense not found");
  const dbc = getDb(db);
  const [row] = await dbc
    .select({
      id: expense.id,
      sourceCurrency: expense.sourceCurrency,
      sourceCostMinor: expense.sourceCostMinor,
      purchaseSourceCurrency: purchase.sourceCurrency,
    })
    .from(expense)
    .leftJoin(
      purchase,
      and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
    )
    .where(and(eq(expense.shortcode, expenseId), notDeleted(expense)))
    .limit(1);
  if (!row) throw createAppError("EXPENSE_NOT_FOUND", "Expense not found");
  const [attributions, sourceClaims] = await Promise.all([
    dbc
      .select({ total: count() })
      .from(expenseAttribution)
      .where(
        and(
          eq(expenseAttribution.expenseId, row.id),
          notDeleted(expenseAttribution),
        ),
      ),
    dbc
      .select({ total: count() })
      .from(ledgerSourceClaim)
      .where(
        and(
          eq(ledgerSourceClaim.expenseId, row.id),
          notDeleted(ledgerSourceClaim),
        ),
      ),
  ]);
  return {
    name: original.name,
    cost: original.cost,
    future: original.future,
    costType: original.costType,
    trade: original.trade,
    spendingCategoryId: original.spendingCategoryId,
    projectId: original.projectId,
    productId: original.productId,
    productName: original.productName,
    productQuantity: original.productQuantity,
    purchaseId: original.purchaseId,
    unitemized: original.lineBasis === "allocation",
    hasAttribution: (attributions[0]?.total ?? 0) > 0,
    imported: (sourceClaims[0]?.total ?? 0) > 0,
    sourceCurrency: row.sourceCurrency,
    sourceCostMinor:
      row.sourceCostMinor == null ? null : Number(row.sourceCostMinor),
    purchaseSourceCurrency: row.purchaseSourceCurrency,
  };
}

type CandidatesInput = z.output<typeof purchaseLinkExpensesCandidatesInput>;
type CandidatesOut = z.output<typeof purchaseLinkExpensesCandidatesOut>;

/** Expenses worth attaching to a purchase for a scope and search, as the dialogs list them. */
export async function listLinkExpenseCandidates(
  db: Database,
  input: CandidatesInput,
): Promise<CandidatesOut> {
  const target = await readPurchase(db, input.purchaseId);
  if (!target) throw createAppError("PURCHASE_NOT_FOUND", "Purchase not found");
  const targetId = await resolveOrThrow(db, "purchase", input.purchaseId);
  const request: Parameters<typeof expenseScaffold.read>[1] = {
    filters: expenseFiltersForScope(input.scope, target.vendorId, input.search),
    sorts: [{ orderBy: "date", direction: "desc" }],
    pagination: { pageIndex: 0, pageSize: LINK_CANDIDATE_LIMIT },
  };
  const context = await expenseScaffold.context(db, request);
  const page = await expenseScaffold.read(db, request, {
    context,
    where: and(
      expenseScaffold.plan(request.filters, { context }).where,
      sql`${expense.purchaseId} IS DISTINCT FROM ${targetId}::uuid`,
    ),
  });
  const composed = composeLinkExpenseCandidates(
    input.purchaseId,
    page.data.map((row) => rawExpenseListItemOut.parse(row)),
  );
  return {
    ...composed,
    scopes: LINK_EXPENSE_SCOPES,
    candidates: await publicFieldEnvelopeRows({
      db,
      entity: "expense",
      schema: purchaseLinkExpenseCandidate,
      rows: composed.candidates,
    }),
  };
}

type CheckInput = z.output<typeof purchaseLinkExpensesCheckInput>;
type CheckOut = z.output<typeof purchaseLinkExpensesCheckOut>;

/** Whether the selection can be attached, and what that does to the purchase's total. */
export async function checkLinkExpensesFor(
  db: Database,
  input: CheckInput,
): Promise<CheckOut> {
  const target = await readPurchase(db, input.purchaseId);
  if (!target) throw createAppError("PURCHASE_NOT_FOUND", "Purchase not found");
  const requested = [...new Set(input.expenseIds)];
  const rows =
    requested.length === 0
      ? []
      : await getDb(db)
          .select({
            id: expense.shortcode,
            cost: expenseCostDollarsSql(),
            future: expense.future,
            purchaseId: purchase.shortcode,
          })
          .from(expense)
          .leftJoin(
            purchase,
            and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
          )
          .where(
            and(inArray(expense.shortcode, requested), notDeleted(expense)),
          );
  return checkLinkExpenses(
    {
      id: target.id,
      expenseTotal: target.expenseTotal,
      unpricedExpenseCount: target.unpricedExpenseCount,
    },
    rows.map((row) => ({
      id: parseShortcodeFor("expense", row.id),
      cost: row.cost,
      future: row.future,
      purchaseId: row.purchaseId
        ? parseShortcodeFor("purchase", row.purchaseId)
        : null,
    })),
    requested,
  );
}

/** The products already attached on purpose; derived ones (from itemized expenses) are not. */
export async function explicitlyAttachedProductIds(
  db: Database,
  purchaseId: PurchaseShortcode,
): Promise<Set<ProductShortcode>> {
  return new Set(
    (
      await listPurchaseProducts(
        db,
        await resolveOrThrow(db, "purchase", purchaseId),
      )
    )
      .filter((item) => item.linkAttachedAt !== null)
      .map((item) => item.productId),
  );
}

type SplitCheckInput = z.output<typeof purchaseSplitCheckInput>;
type SplitCheckOut = z.output<typeof purchaseSplitCheckOut>;

/**
 * The split form's check: pure draft rules, one role decision for each missing
 * role, then per-part authority checks. Returned roles are the same facts the
 * write validates, so model uncertainty cannot change between check and save.
 */
export async function checkSplitFor(
  db: Database,
  input: SplitCheckInput,
  actor: ActorContext,
  classifyLineRole?: ExpenseLineRoleClassifier,
): Promise<SplitCheckOut> {
  const original = await loadSplitOriginal(db, input.expenseId);
  const result = checkSplitDraft(original, input);
  const body = result.split;
  if (!body) return result;
  if (!original.purchaseId)
    return {
      ...result,
      split: null,
      reason: SPLIT_NEEDS_PURCHASE_REASON,
    };
  try {
    const purchaseId = await resolveOrThrow(
      db,
      "purchase",
      original.purchaseId,
    );
    const preparedParts = [];
    for (const [index, part] of body.parts.entries()) {
      const where = `Part ${index + 1}`;
      try {
        const productId = part.productId
          ? await resolveOrThrow(db, "product", part.productId)
          : null;
        const lineKind =
          part.lineKind !== undefined || productId !== null
            ? resolveExpenseLineKind({
                lineKind: part.lineKind,
                productId,
              })
            : await requireLineRoleClassifier(classifyLineRole)(db, actor, {
                name: part.name,
                cost: part.cost,
                notes: part.notes ?? null,
              });
        const preparedPart = { ...part, lineKind };
        const classification = resolveSplitPartClassification({
          originalSpendingCategoryId: original.spendingCategoryId,
          lineKind,
          partSpendingCategoryId: preparedPart.spendingCategoryId,
        });
        assertClassificationPolicies("expense", {
          ...classification,
          lineBasis:
            body.lineBasis ??
            (original.unitemized ? "allocation" : "item_line"),
          productId,
        });
        await validateExpenseInheritance(db, {
          lineKind,
          cost: preparedPart.cost,
          future: original.future,
          projectId: preparedPart.projectId
            ? await resolveOrThrow(db, "project", preparedPart.projectId)
            : null,
          productId,
          productQuantity: preparedPart.productQuantity,
          purchaseId,
          trade: preparedPart.trade,
        });
        preparedParts.push(preparedPart);
      } catch (error) {
        if (error instanceof AppError)
          return {
            ...result,
            split: null,
            reason: `${where}: ${error.message}`,
          };
        throw error;
      }
    }
    return { ...result, split: { ...body, parts: preparedParts } };
  } catch (error) {
    if (error instanceof AppError)
      return { ...result, split: null, reason: error.message };
    throw error;
  }
}
