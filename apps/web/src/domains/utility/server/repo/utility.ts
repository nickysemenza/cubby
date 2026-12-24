import {
  parseShortcodeFor,
  type PurchaseId,
  type VendorAccountId,
} from "@cubby/schemas/identifiers";
import {
  UTILITY_SERVICES,
  type RecordUtilityInput,
  type recordUtilityOut,
  type UtilityBill,
  type utilityBillsInput,
  type utilityBillsOut,
  type UtilityStream,
} from "@cubby/schemas/utility";
import { minorToMoney, moneyToMinor } from "@cubby/schemas/values/money";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { chunk, uniq } from "es-toolkit";
import type { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  purchase,
  utilityBill,
  utilityDay,
  vendorAccount,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import { checkUtilityLine } from "../bill-check";

const CHUNK = 500;

/** One stream's days, for graphs and bill checks. */
export async function readUtilityDays(
  db: Database,
  stream: UtilityStream,
  dateFrom: string,
  dateTo: string,
): Promise<Map<string, number>> {
  const rows = await getDb(db)
    .select({ date: utilityDay.date, value: utilityDay.value })
    .from(utilityDay)
    .where(
      and(
        eq(utilityDay.stream, stream),
        gte(utilityDay.date, dateFrom),
        lte(utilityDay.date, dateTo),
      ),
    )
    .orderBy(utilityDay.date);
  return new Map(rows.map((row) => [row.date, row.value]));
}

type Resolved = {
  accounts: Map<string, VendorAccountId>;
  purchases: Map<string, PurchaseId>;
};

/** Resolve a batch's codes and refuse a payment made to another vendor. */
async function resolveBills(
  db: Database,
  bills: readonly UtilityBill[],
): Promise<Resolved> {
  const accountCodes = uniq(bills.map((bill) => bill.vendorAccountId));
  const purchaseCodes = uniq(
    bills.flatMap((bill) => (bill.purchaseId ? [bill.purchaseId] : [])),
  );
  const accountIds = await resolveAllOrThrow(db, "vendorAccount", accountCodes);
  const purchaseIds = await resolveAllOrThrow(db, "purchase", purchaseCodes);
  const accounts = new Map(
    accountCodes.map((code, index) => [code as string, accountIds[index]!]),
  );
  const purchases = new Map(
    purchaseCodes.map((code, index) => [code as string, purchaseIds[index]!]),
  );
  if (purchaseIds.length > 0) {
    const [accountRows, purchaseRows] = await Promise.all([
      getDb(db)
        .select({ id: vendorAccount.id, vendorId: vendorAccount.vendorId })
        .from(vendorAccount)
        .where(inArray(vendorAccount.id, accountIds)),
      getDb(db)
        .select({ id: purchase.id, vendorId: purchase.vendorId })
        .from(purchase)
        .where(inArray(purchase.id, purchaseIds)),
    ]);
    const vendorOf = new Map<string, string | null>(
      [...accountRows, ...purchaseRows].map((row) => [row.id, row.vendorId]),
    );
    for (const bill of bills)
      if (
        bill.purchaseId &&
        vendorOf.get(purchases.get(bill.purchaseId)!) !==
          vendorOf.get(accounts.get(bill.vendorAccountId)!)
      )
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `${bill.purchaseId} was not paid to the vendor of ${bill.vendorAccountId}.`,
        );
  }
  return { accounts, purchases };
}

const newCounts = () => ({ inserted: 0, changed: 0, unchanged: 0 });
const digest = (value: unknown) => canonicalJson(jsonSnapshot.parse(value));

/** Write only what differs, and report the same counts for a dry run. */
export async function recordUtility(
  db: Database,
  { days, bills, dryRun }: RecordUtilityInput,
): Promise<z.output<typeof recordUtilityOut>> {
  const { accounts, purchases } = await resolveBills(db, bills);
  const result = { dryRun, days: newCounts(), bills: newCounts() };
  await withTransaction(db, async (tx) => {
    // Two loads of the same period would otherwise both read, then both write.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${"cubby:utility"}))`,
    );
    for (const batch of chunk(days, CHUNK)) {
      const existing = await tx
        .select()
        .from(utilityDay)
        .where(
          and(
            inArray(utilityDay.stream, uniq(batch.map((day) => day.stream))),
            inArray(utilityDay.date, uniq(batch.map((day) => day.date))),
          ),
        );
      const before = new Map(
        existing.map((day) => [`${day.stream}/${day.date}`, day.value]),
      );
      const writes = batch.filter((day) => {
        const value = before.get(`${day.stream}/${day.date}`);
        const kind =
          value === undefined
            ? "inserted"
            : value === day.value
              ? "unchanged"
              : "changed";
        result.days[kind] += 1;
        return kind !== "unchanged";
      });
      if (dryRun || writes.length === 0) continue;
      await tx
        .insert(utilityDay)
        .values(writes)
        .onConflictDoUpdate({
          target: [utilityDay.stream, utilityDay.date],
          set: { value: sql`excluded."value"`, updatedAt: new Date() },
        });
    }
    for (const bill of bills) {
      const row = {
        vendorAccountId: accounts.get(bill.vendorAccountId)!,
        statementDate: bill.statementDate,
        dueDate: bill.dueDate,
        amountMinor: moneyToMinor(bill.amount),
        purchaseId: bill.purchaseId ? purchases.get(bill.purchaseId)! : null,
        lines: bill.lines,
      };
      const [current] = await tx
        .select({
          vendorAccountId: utilityBill.vendorAccountId,
          statementDate: utilityBill.statementDate,
          dueDate: utilityBill.dueDate,
          amountMinor: utilityBill.amountMinor,
          purchaseId: utilityBill.purchaseId,
          lines: utilityBill.lines,
        })
        .from(utilityBill)
        .where(
          and(
            eq(utilityBill.vendorAccountId, row.vendorAccountId),
            eq(utilityBill.statementDate, row.statementDate),
          ),
        );
      const kind = !current
        ? "inserted"
        : digest(current) === digest(row)
          ? "unchanged"
          : "changed";
      result.bills[kind] += 1;
      if (dryRun || kind === "unchanged") continue;
      await tx
        .insert(utilityBill)
        .values(row)
        .onConflictDoUpdate({
          target: [utilityBill.vendorAccountId, utilityBill.statementDate],
          set: { ...row, updatedAt: new Date() },
        });
    }
  });
  return result;
}

export async function readUtilityBills(
  db: Database,
  { dateFrom, dateTo }: z.output<typeof utilityBillsInput>,
): Promise<z.output<typeof utilityBillsOut>> {
  const rows = await getDb(db)
    .select({
      vendorAccountId: vendorAccount.shortcode,
      statementDate: utilityBill.statementDate,
      dueDate: utilityBill.dueDate,
      amountMinor: utilityBill.amountMinor,
      purchaseId: purchase.shortcode,
      lines: utilityBill.lines,
    })
    .from(utilityBill)
    .innerJoin(vendorAccount, eq(vendorAccount.id, utilityBill.vendorAccountId))
    .leftJoin(purchase, eq(purchase.id, utilityBill.purchaseId))
    .where(
      and(
        dateFrom ? gte(utilityBill.statementDate, dateFrom) : undefined,
        dateTo ? lte(utilityBill.statementDate, dateTo) : undefined,
      ),
    )
    .orderBy(desc(utilityBill.statementDate), vendorAccount.shortcode);
  const lines = rows.flatMap((row) => row.lines);
  const days = new Map<UtilityStream, Map<string, number>>();
  if (lines.length > 0) {
    const from = lines.map((line) => line.periodStart).sort()[0]!;
    const to = lines
      .map((line) => line.periodEnd)
      .sort()
      .at(-1)!;
    const streams = uniq(
      lines.flatMap((line) => UTILITY_SERVICES[line.service].stream ?? []),
    );
    for (const stream of streams)
      days.set(stream, await readUtilityDays(db, stream, from, to));
  }
  return {
    bills: rows.map((row) => ({
      vendorAccountId: parseShortcodeFor("vendorAccount", row.vendorAccountId),
      statementDate: row.statementDate,
      dueDate: row.dueDate,
      amount: minorToMoney(row.amountMinor),
      purchaseId: row.purchaseId
        ? parseShortcodeFor("purchase", row.purchaseId)
        : null,
      lines: row.lines.map((line) => {
        const { stream, unit } = UTILITY_SERVICES[line.service];
        return {
          ...line,
          unit,
          check: checkUtilityLine(
            line,
            (stream && days.get(stream)) || new Map<string, number>(),
          ),
        };
      }),
    })),
  };
}
