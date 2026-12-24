import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type { ExpenseId } from "@cubby/schemas/identifiers";
import type { LedgerAttributionInput } from "@cubby/schemas/ledger-party";
import { and, eq, inArray, or, sql } from "drizzle-orm";

import { rejectPurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { lockLedgerPartiesForReference } from "~/domains/ledger-party/server/repo/ledger-party-reference";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { expenseAttribution, ledgerParty } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

/** The review freezes live party semantics; the writer acquires reference locks at commit. */
export async function readExpenseAttributionParties(
  db: Database,
  values: readonly LedgerAttributionInput[] | undefined,
) {
  const codes =
    values?.flatMap((share) => (share.partyId ? [share.partyId] : [])) ?? [];
  const rows = codes.length
    ? await unwrapDb(db)
        .select({
          shortcode: ledgerParty.shortcode,
          name: ledgerParty.name,
          kind: ledgerParty.kind,
        })
        .from(ledgerParty)
        .where(
          and(inArray(ledgerParty.shortcode, codes), notDeleted(ledgerParty)),
        )
        .orderBy(ledgerParty.id)
    : [];
  if (rows.length !== codes.length)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A reviewed beneficiary is no longer live.",
    );
  return rows;
}

type AttributionReplacement = {
  expenseId: ExpenseId;
  role: "beneficiary" | "funder";
  values: readonly LedgerAttributionInput[];
};

export async function replaceExpenseAttributionRole(
  tx: DrizzleTransaction,
  expenseId: ExpenseId,
  role: AttributionReplacement["role"],
  values: readonly LedgerAttributionInput[],
  actor: ActorContext = systemActor(),
  options: { scopes?: readonly string[] } = {},
) {
  await replaceExpenseAttributionRoles(
    tx,
    [{ expenseId, role, values }],
    actor,
    options,
  );
}

export async function replaceExpenseAttributionRoles(
  tx: DrizzleTransaction,
  replacements: readonly AttributionReplacement[],
  actor: ActorContext,
  options: { scopes?: readonly string[] } = {},
) {
  if (!replacements.length) return;
  const parties = await lockLedgerPartiesForReference(
    tx,
    replacements.flatMap(({ values }) =>
      values.flatMap(({ partyId }) => (partyId === null ? [] : [partyId])),
    ),
  );
  let partyIndex = 0;
  const rows = replacements.flatMap(({ expenseId, role, values }) =>
    values.map(({ partyId, weight }) => ({
      expenseId,
      role,
      ledgerPartyId: partyId ? parties[partyIndex++]!.id : null,
      weight,
    })),
  );
  await rejectPurchaseEventWhere(
    tx,
    "ExpenseAttribution",
    and(
      or(
        ...(["beneficiary", "funder"] as const).flatMap((role) => {
          const ids = replacements
            .filter((set) => set.role === role)
            .map((set) => set.expenseId);
          return ids.length
            ? [
                and(
                  eq(expenseAttribution.role, role),
                  sql`${expenseAttribution.expenseId} = ANY(${uuidArrayParam(ids)})`,
                ),
              ]
            : [];
        }),
      ),
      notDeleted(expenseAttribution),
    ),
    actor,
    options,
  );
  if (rows.length)
    await insertPurchaseEventRows(
      tx,
      "ExpenseAttribution",
      rows,
      actor,
      options,
    );
}
