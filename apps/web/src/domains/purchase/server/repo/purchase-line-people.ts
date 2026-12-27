/**
 * Who each line of a Purchase is for, recorded in one go. Only lines that name
 * nobody are written, so the undo restores exactly what was there.
 */
import type { ActorContext } from "@cubby/schemas/context";
import { type PurchaseId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  PurchaseLinePeople,
  PurchaseLinePeopleUndo,
  SetPurchaseLinePersonInput,
} from "@cubby/schemas/purchase";
import { nullableMinorToMoney } from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, asc, eq, inArray } from "drizzle-orm";

import { updateExpenses } from "~/domains/expense/server/repo/crud";
import { assertIndividualOwner } from "~/domains/inventory/server/repo/ownership";
import type { Database, DrizzleTransaction } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import {
  databaseForTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { expense, expenseAttribution, ledgerParty } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

async function readLines(
  db: Database | DrizzleTransaction,
  purchaseId: PurchaseId,
) {
  const client = unwrapDb(db);
  const lines = await client
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      name: expense.name,
      cost: expense.cost,
      productId: expense.productId,
    })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, purchaseId),
        notDeleted(expense),
        actualExpense(),
      ),
    )
    .orderBy(asc(expense.id));
  const shares =
    lines.length === 0
      ? []
      : await client
          .select({
            id: expenseAttribution.id,
            expenseId: expenseAttribution.expenseId,
            partyId: expenseAttribution.ledgerPartyId,
            weight: expenseAttribution.weight,
            shortcode: ledgerParty.shortcode,
            name: ledgerParty.name,
          })
          .from(expenseAttribution)
          .leftJoin(
            ledgerParty,
            eq(ledgerParty.id, expenseAttribution.ledgerPartyId),
          )
          .where(
            and(
              inArray(
                expenseAttribution.expenseId,
                lines.map(({ id }) => id),
              ),
              eq(expenseAttribution.role, "beneficiary"),
              notDeleted(expenseAttribution),
            ),
          )
          .orderBy(asc(expenseAttribution.id));
  const rows = lines.map((line) => {
    const held = shares.filter(({ expenseId }) => expenseId === line.id);
    return {
      line,
      code: parseShortcodeFor("expense", line.shortcode),
      // A share without a person names nobody, so the line is still open.
      open:
        held.length === 0 || (held.length === 1 && held[0]?.partyId === null),
      people: held.flatMap(({ shortcode, name }) =>
        shortcode && name
          ? [{ id: parseShortcodeFor("ledgerParty", shortcode), name }]
          : [],
      ),
      beneficiaries: held.map(({ shortcode, weight }) => ({
        partyId: shortcode ? parseShortcodeFor("ledgerParty", shortcode) : null,
        weight,
      })),
    };
  });
  return {
    rows,
    fingerprint: await sha256CanonicalJson({
      lines: lines.map(({ id, cost, productId, name }) => ({
        id,
        productId,
        name,
        cost: cost?.toString() ?? null,
      })),
      shares: shares.map(({ id, expenseId, partyId, weight }) => ({
        id,
        expenseId,
        partyId,
        weight,
      })),
    }),
  };
}

export async function readPurchaseLinePeople(
  db: Database,
  purchaseId: PurchaseId,
): Promise<PurchaseLinePeople> {
  const { rows, fingerprint } = await readLines(db, purchaseId);
  return {
    lines: rows.map(({ line, code, open, people }) => ({
      expenseId: code,
      name: line.name,
      cost: nullableMinorToMoney(line.cost),
      people,
      open,
    })),
    fingerprint,
  };
}

const withReviewedLines = <Result>(
  db: Database,
  purchaseId: PurchaseId,
  fingerprint: string,
  write: (
    tx: DrizzleTransaction,
    rows: Awaited<ReturnType<typeof readLines>>["rows"],
  ) => Promise<Result>,
) =>
  withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    const state = await readLines(tx, purchaseId);
    if (state.fingerprint !== fingerprint)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This purchase changed since you looked. Refresh and try again.",
      );
    const result = await write(tx, state.rows);
    await recordChange(tx, {
      kind: "source",
      categories: ["expense", "inventory", "product"],
    });
    return result;
  });

export async function setPurchaseLinePerson(
  db: Database,
  purchaseId: PurchaseId,
  input: SetPurchaseLinePersonInput,
  actor: ActorContext,
): Promise<{ message: string; undo: PurchaseLinePeopleUndo }> {
  return withReviewedLines(
    db,
    purchaseId,
    input.fingerprint,
    async (tx, rows) => {
      const partyId = await resolveOrThrow(tx, "ledgerParty", input.partyId);
      await assertIndividualOwner(tx, partyId);
      const [party] = await tx
        .select({ name: ledgerParty.name })
        .from(ledgerParty)
        .where(eq(ledgerParty.id, partyId));
      const byCode = new Map<string, (typeof rows)[number]>(
        rows.map((row) => [row.code, row]),
      );
      const chosen = [...new Set(input.expenseIds)].map((code) => {
        const row = byCode.get(code);
        if (!row)
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "One of those lines is not on this purchase.",
          );
        if (!row.open)
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            `${row.line.name} already says who it is for. Change it on that line.`,
          );
        return row;
      });
      await updateExpenses(
        databaseForTransaction(tx),
        chosen.map(({ code }) => ({
          id: code,
          data: { beneficiaries: [{ partyId: input.partyId, weight: 1 }] },
        })),
        actor,
      );
      return {
        message: `${countLabel(chosen.length, "line")} now for ${party?.name ?? "them"}`,
        undo: {
          purchaseId: input.purchaseId,
          lines: chosen.map(({ code, beneficiaries }) => ({
            expenseId: code,
            beneficiaries,
          })),
          fingerprint: (await readLines(tx, purchaseId)).fingerprint,
        },
      };
    },
  );
}

export async function undoPurchaseLinePerson(
  db: Database,
  purchaseId: PurchaseId,
  undo: PurchaseLinePeopleUndo,
  actor: ActorContext,
): Promise<{ message: string }> {
  return withReviewedLines(
    db,
    purchaseId,
    undo.fingerprint,
    async (tx, rows) => {
      const here = new Set<string>(rows.map(({ code }) => code));
      if (undo.lines.some(({ expenseId }) => !here.has(expenseId)))
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "One of those lines is not on this purchase.",
        );
      await updateExpenses(
        databaseForTransaction(tx),
        undo.lines.map(({ expenseId, beneficiaries }) => ({
          id: expenseId,
          data: { beneficiaries },
        })),
        actor,
      );
      return { message: `${countLabel(undo.lines.length, "line")} restored` };
    },
  );
}
