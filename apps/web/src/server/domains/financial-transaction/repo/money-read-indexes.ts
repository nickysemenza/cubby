import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import { expenseCreateInput } from "@cubby/schemas/project";
import { sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { financialAccount, vendor } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";

/** Standing read-index descriptor kept for `standing-fact-keys.ts` until `domains/work` is retired. */
export const accountAliases = {
  table: financialAccount,
  name: "financialAccount.statementAlias",
  sharedLookup: true as const,
  standing: true as const,
  routesUntilAccepted: "financialTransaction",
  values: (): string[] => [],
  project: (): string | null => null,
  where: () => notDeleted(financialAccount),
};

/** One lookup value per transaction: its absolute amount and effective day. */
export const amountDayValue = (amount: bigint, date: string) =>
  `${amount < 0n ? -amount : amount}:${date}`;

const VENDOR_ROLE_SQL = sqlEnumConstant(
  expenseCreateInput.shape.economicRole.unwrap(),
  "vendor",
);
const REIMBURSEMENT_ROLE_SQL = sqlEnumConstant(
  expenseCreateInput.shape.economicRole.unwrap(),
  "reimbursement",
);
const PRINCIPAL_LINE_KIND_SQL = sqlEnumConstant(
  expenseCreateInput.shape.lineKind.unwrap(),
  "principal",
);
const INCOME_KIND_SQL = sqlEnumConstant(financialTransactionKind, "income");

export const openRemainder = (id: SQL) => sql`(
  SELECT CASE WHEN paid > 0 THEN
    (SELECT coalesce(sum(e."costMinor"), 0) FROM "Expense" e
      WHERE e."purchaseId"=${id} AND ${notDeleted("e")} AND NOT e.future AND e."economicRole"=${VENDOR_ROLE_SQL}
        AND (e."costMinor">=0 OR e."lineKind"<>${PRINCIPAL_LINE_KIND_SQL})) - paid ELSE 0 END
  FROM (SELECT coalesce(sum(a."amountMinor"), 0) AS paid
    FROM "FinancialTransactionAllocation" a JOIN "FinancialTransaction" t ON t.id=a."transactionId"
    WHERE a."purchaseId"=${id} AND ${notDeleted("a")} AND a."amountMinor">0 AND t.kind<>${INCOME_KIND_SQL}
      AND NOT EXISTS (SELECT 1 FROM "Expense" e WHERE e."purchaseId"=${id} AND ${notDeleted("e")}
        AND e."economicRole"=${REIMBURSEMENT_ROLE_SQL} AND e."bookingTransactionCode"=t.shortcode)) settlement
)`;

export const purchasesForCharge = (
  requests: readonly {
    key: string;
    vendor: string;
    amount: string;
    day: string;
    refund: boolean;
  }[],
  window: number,
) => sql`
  WITH wanted AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset(${JSON.stringify(requests)}::jsonb)
      AS request(key text,vendor uuid,amount bigint,day date,refund boolean)
  ), remainders AS MATERIALIZED (
    SELECT p.id, p."vendorId", ${openRemainder(sql`p.id`)} AS remaining
    FROM "Purchase" p JOIN (SELECT DISTINCT vendor FROM wanted WHERE amount > 0) sellers
      ON sellers.vendor=p."vendorId" AND ${notDeleted("p")}
  )
  SELECT wanted.key, p.id FROM wanted
  JOIN "Purchase" p ON p."vendorId"=wanted.vendor AND ${notDeleted("p")}
  WHERE p.date BETWEEN wanted.day - ${window}::int AND wanted.day + (CASE WHEN wanted.refund THEN 0 ELSE ${window}::int END)
  UNION
  SELECT wanted.key, r.id FROM wanted JOIN remainders r
    ON r."vendorId"=wanted.vendor AND wanted.amount>0 AND r.remaining>=wanted.amount`;

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ\u212A";
const LOWER = "abcdefghijklmnopqrstuvwxyzk";
const coarse = (key: string) =>
  key
    .replace(/[A-Z\u212A]/gu, (letter) => LOWER[UPPER.indexOf(letter)]!)
    .replace(/[^a-z0-9]/gu, "");
const coarseMerchantKeySql = (expr: SQL) =>
  sql`regexp_replace(translate(${expr}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ\u212A', 'abcdefghijklmnopqrstuvwxyzk'), '[^abcdefghijklmnopqrstuvwxyz0123456789]', '', 'g')`;
const hasNonAscii = (values: readonly string[]) =>
  values.some((value) => {
    for (let index = 0; index < value.length; index++) {
      if (value.charCodeAt(index) > 0x7f) return true;
    }
    return false;
  });

export const merchantNameCandidatesSql = (
  merchant: SQL,
  values: readonly string[],
) => {
  const coarseMatch = sql`${coarseMerchantKeySql(merchant)} = ANY(${textArrayParam([...new Set(values.map(coarse))])})`;
  if (!hasNonAscii(values)) return coarseMatch;
  return sql`(octet_length(${merchant}) <> char_length(${merchant}) OR ${coarseMatch})`;
};

/** Standing read-index descriptor kept for `standing-fact-keys.ts` until `domains/work` is retired. */
export const vendorMerchants = {
  table: vendor,
  name: "vendor.merchant",
  sharedLookup: true as const,
  acceptedProjection: 1,
  standing: true as const,
  values: (): string[] => [],
  project: (): string | null => null,
  where: () => notDeleted(vendor),
};

export const idsFor = (keys: readonly string[], prefix: string) =>
  keys
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
