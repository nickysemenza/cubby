import type { BrowserLineEvidence } from "@cubby/schemas/browser-companion";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import {
  parseEntityId,
  type ProductId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { wholeCentToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, isNull } from "drizzle-orm";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense } from "~/server/db/schema";
import { product } from "~/server/generated/identity-storage-tables.gen";

import { bookedLineTitle } from "../policy/ai-receipt-extraction";
import { pairMutuallyUnique } from "../policy/pair-lines";
import {
  matchesProductTitles,
  titleEvidenceTokenSet,
} from "../policy/repair-title-proof";
import type { CaptureMember } from "../repo/grants";
import { listingSkuConflict } from "../repo/product-evidence";
import { recordedPayments } from "../repo/recorded-payments";
import { titlesMatch, type ClipPurchase } from "./clip-handler";

function matchesPrintedAmount(amount: number, cost: bigint | null) {
  try {
    const cents = wholeCentToMinor(amount);
    return cost === null || cents === cost;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}

type PrintedRow = Pick<BrowserLineEvidence, "title" | "amount">;
type BookedLine = { name: string; cost: bigint | null };

/** Whether a row prints this line's title, and its amount when both have one. */
export const isPrintedAs = (row: PrintedRow, line: BookedLine) =>
  titlesMatch(row.title, line.name) &&
  (row.amount === undefined || matchesPrintedAmount(row.amount, line.cost));

/**
 * Pair submitted rows with the Purchase's existing item lines one to one: a
 * row pairs with the one line whose title it prints (and amount, when both
 * have one), and only when no other row claims that line. Anything else is
 * ambiguous or unmatched and is left alone, never guessed.
 */
export function pairLines(
  rows: readonly PrintedRow[],
  lines: readonly BookedLine[],
): { pairs: Map<number, number>; ambiguous: number; unmatched: number } {
  return pairMutuallyUnique(rows, lines, isPrintedAs);
}

export const itemLinesOf = (purchase: Pick<ClipPurchase, "id">) =>
  and(
    eq(expense.purchaseId, parseEntityId("purchase", purchase.id)),
    isNull(expense.deletedAt),
    eq(expense.lineBasis, expenseLineBasisSchema.enum.item_line),
    inArray(expense.lineKind, ["principal", "unclassified"]),
  );

/**
 * Whether the page prints exactly the Purchase's item lines, and one posted
 * bank charge paid exactly the page's total, on the card if it prints one.
 */
export async function isRecordedInFull(
  db: Database,
  purchase: Pick<ClipPurchase, "id">,
  order: {
    total: number | null;
    lines: readonly Pick<
      BrowserExtractedOrder["lines"][number],
      "title" | "quantity" | "unit" | "amount"
    >[];
    payments: readonly { cardLastFour?: string | null | undefined }[];
  },
): Promise<boolean> {
  const lines = await repositoryQueries(db)
    .select({ name: expense.name, cost: expense.cost })
    .from(expense)
    .where(itemLinesOf(purchase));
  const rows = order.lines.map((line) => ({
    title: bookedLineTitle(line),
    amount: line.amount ?? undefined,
  }));
  const [paid, ...more] = await recordedPayments(
    db,
    parseEntityId("purchase", purchase.id),
  );
  const card = order.payments[0]?.cardLastFour;
  return (
    order.lines.every((line) => line.amount !== null) &&
    lines.every((line) => line.cost !== null) &&
    rows.length === lines.length &&
    pairLines(rows, lines).pairs.size === lines.length &&
    more.length === 0 &&
    paid?.status === "posted" &&
    paid.amountMinor !== null &&
    paid.chargeMinor === paid.amountMinor &&
    order.total !== null &&
    matchesPrintedAmount(order.total, paid.amountMinor) &&
    (!card || !paid.known.length || paid.known.includes(card))
  );
}

// A shared listing or a previous Expense assignment can point at another
// variant. Require the same order, line and catalog names for both paths.
export async function matchesOrderVariant(
  tx: Database,
  member: CaptureMember,
  productId: ProductId,
  input: {
    name: string;
    rowTitle: string;
    url: string | null;
    sku: string | null;
    vendorId: VendorId;
  },
) {
  const [current] = await repositoryQueries(tx)
    .select({ name: product.name })
    .from(product)
    .where(and(eq(product.id, productId), isNull(product.deletedAt)))
    .for("share");
  if (
    !current ||
    !matchesProductTitles(titleEvidenceTokenSet(input.rowTitle), [
      input.name,
      current.name,
    ])
  )
    return false;
  return (
    !input.url ||
    !input.sku ||
    !(await listingSkuConflict(tx, member, {
      productId,
      vendorId: input.vendorId,
      url: input.url,
      sku: input.sku,
    }))
  );
}
