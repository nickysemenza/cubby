import type { BrowserContextOut } from "@cubby/schemas/browser-companion";
import { decisionKind } from "@cubby/schemas/field-provenance";
import type { VendorId } from "@cubby/schemas/identifiers";
import { minorToMoney } from "@cubby/schemas/values/money";
import {
  and,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  sql,
  type SQL,
} from "drizzle-orm";

import { productLinkHeld } from "~/domains/expense/server/repo/product-link-hold";
import { liveSettlementAllocationWhere } from "~/domains/purchase/server/repo/settlement-predicates";
import { formatPlainDate } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  decisionCurrentState,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  run,
} from "~/server/db/schema";

import type { CaptureMember } from "./grants";
import { memberOwnsPurchase } from "./purchase-scope";

/** Decisions of a fill from a billing history, by outcome kind. */
const billingFillDecisions = (kind: "set" | "none") =>
  sql`FROM ${decisionCurrentState} fill
    WHERE fill."subjectType" = 'repairWrite'
      AND fill.kind = ${decisionKind.enum[kind]}
      AND fill.value->>'kind' = 'fill_from_billing'`;

/** A Purchase's receipts of a fill from a billing history. */
const fillsOf = (kind: "set" | "none", id = sql`${outer(purchase.id)}::text`) =>
  sql`${billingFillDecisions(kind)}
      AND fill.value->>'purchaseId' = ${id}`;

/** Charges disappear from the button as this Run fills them. Only its own
 * current receipts explain a smaller set on the next press. */
export const coveredBillingTargets = (requested: SQL) =>
  sql`NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(${run.input}->'targets') AS saved(target)
    WHERE NOT (${requested} @> jsonb_build_array(saved.target))
      AND NOT EXISTS (SELECT 1 ${fillsOf("set", sql`saved.target->>'purchaseId'`)}
        AND fill."subjectKey" = ${outer(run.id)}::text)
  )`;

export const BILLING_READING = "browser.billing_reading";
export const BILLING_READING_PREFIX = "billing-reading:";

/** Purchase ids whose billing-history fill a member undid. Read once as a set
 * instead of scanning `repairWrite` decisions per Purchase. */
export const undoneBillingFillPurchaseIdsSql = sql`SELECT DISTINCT fill.value->>'purchaseId' AS "purchaseId"
  ${billingFillDecisions("none")}
  AND fill.value->>'purchaseId' IS NOT NULL`;

export const billingFillNeverUndone = sql`${outer(purchase.id)}::text NOT IN (${undoneBillingFillPurchaseIdsSql})`;

/** The lines of Purchases that are one charge in US dollars, paid at once and
 * without an order, of which Cubby does not yet know what it was for. */
export async function openCharges(db: Database, where: SQL | undefined) {
  const { id, shortcode, name, productQuantity } = getTableColumns(expense);
  const rows = await repositoryQueries(db)
    .select({
      id,
      shortcode,
      name,
      productQuantity,
      purchaseId: purchase.id,
      purchaseShortcode: purchase.shortcode,
      held: productLinkHeld(sql`${expense.id}`),
      date: purchase.date,
      amountMinor: expense.cost,
      /** The name a member's undo of such a fill gave back. */
      undoneName: sql<
        string | null
      >`(SELECT fill.value->'undo'->'before'->>'name' ${fillsOf("none")}
        ORDER BY fill.at DESC LIMIT 1)`,
    })
    .from(purchase)
    .innerJoin(expense, eq(expense.purchaseId, purchase.id))
    .where(
      and(
        where,
        isNull(purchase.orderId),
        isNull(purchase.sourceCurrency),
        isNotNull(purchase.date),
        eq(expense.lineBasis, "allocation"),
        eq(expense.lineKind, "principal"),
        notDeleted(purchase),
        notDeleted(expense),
        sql`(SELECT count(*) FROM "Expense" line
          WHERE line."purchaseId" = ${outer(purchase.id)} AND ${notDeleted("line")}) = 1`,
        sql`(SELECT array_agg(${financialTransactionAllocation.amountMinor})
          FROM ${financialTransactionAllocation}
          JOIN ${financialTransaction}
            ON ${financialTransaction.id} = ${financialTransactionAllocation.transactionId}
          WHERE ${financialTransactionAllocation.purchaseId} = ${outer(purchase.id)}
            AND ${liveSettlementAllocationWhere}) = ARRAY[${outer(expense.cost)}]`,
      ),
    )
    .orderBy(desc(purchase.date), purchase.id);
  return rows.flatMap(({ date, amountMinor, ...line }) =>
    date === null || amountMinor === null ? [] : { ...line, date, amountMinor },
  );
}

const ownAtStore = (member: CaptureMember, vendorIds: VendorId[]) =>
  and(inArray(purchase.vendorId, vendorIds), memberOwnsPurchase(member));

/** Whether one of these amounts is charged at the store in another month too,
 * as a plan's is. Charges that already have their details count. */
async function recurs(db: Database, where: SQL | undefined, amounts: bigint[]) {
  const amount = sql`(SELECT sum(line."costMinor") FROM "Expense" line
    WHERE line."purchaseId" = ${outer(purchase.id)} AND ${notDeleted("line")})`;
  const [found] = await repositoryQueries(db)
    .select({ amount })
    .from(purchase)
    .where(
      and(
        where,
        isNull(purchase.orderId),
        notDeleted(purchase),
        sql`${amount} IN (${sql.join(
          [...new Set(amounts)].map((one) => sql`${one}`),
          sql`, `,
        )})`,
      ),
    )
    .groupBy(amount)
    .having(sql`count(DISTINCT to_char(${purchase.date}, 'YYYY-MM')) > 1`)
    .limit(1);
  return !!found;
}

export const memberCharges = (
  db: Database,
  member: CaptureMember,
  vendorIds: VendorId[],
) => openCharges(db, ownAtStore(member, vendorIds));

export const chargeLabel = (charge: { date: string; amountMinor: bigint }) =>
  `${formatPlainDate(charge.date)}, ${formatCurrency(minorToMoney(charge.amountMinor), 2, { fixedCents: true })}`;

/** Which of the member's charges at a store got their details in the last day. */
const filledLately = (
  db: Database,
  member: CaptureMember,
  vendorIds: VendorId[],
) =>
  repositoryQueries(db)
    .select({ shortcode: purchase.shortcode })
    .from(purchase)
    .where(
      and(
        ownAtStore(member, vendorIds),
        notDeleted(purchase),
        sql`EXISTS (SELECT 1 ${fillsOf("set")} AND fill.at > now() - interval '1 day')`,
      ),
    );

/** What Capture says of the member's charges at a store: those that need
 * details, or that the last ones got them, also once its popup was closed. */
export async function chargesNotice(
  db: Database,
  member: CaptureMember,
  vendorIds: VendorId[],
): Promise<BrowserContextOut["charges"]> {
  if (!vendorIds.length) return undefined;
  const [charges, filled] = await Promise.all([
    memberCharges(db, member, vendorIds),
    filledLately(db, member, vendorIds),
  ]);
  // A press leaves one alone whose fill the member undid.
  const open = charges.filter(({ undoneName }) => undoneName === null);
  const recent = filled.length
    ? `Cubby filled in ${filled.length} here in the last day. `
    : "";
  if (!open.length)
    return recent
      ? {
          title: "Your charges here have details",
          detail: `${recent}No other needs any.`,
        }
      : undefined;
  // Any shop has payments without details, but not a billing history.
  const amounts = open.map(({ amountMinor }) => amountMinor);
  if (!(await recurs(db, ownAtStore(member, vendorIds), amounts)))
    return recent
      ? { title: "Cubby filled in charges here", detail: recent.trim() }
      : undefined;
  return {
    title:
      open.length === 1
        ? "1 charge here needs details"
        : `${open.length} charges here need details`,
    detail: `${recent}${open.length > 3 ? "" : `${open.map(chargeLabel).join("; ")}. `}Open this store’s billing history to fill them in, and keep Capture open while it reads the pages.`,
    button: "Fill in from this page",
  };
}
