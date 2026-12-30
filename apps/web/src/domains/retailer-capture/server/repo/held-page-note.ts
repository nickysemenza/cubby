import type { LedgerPartyId, PurchaseId } from "@cubby/schemas/identifiers";
import { browserHoldReasons } from "@cubby/schemas/purchase-import";
import { cents } from "@cubby/schemas/values/money";
import { sql } from "drizzle-orm";
import { isEqual } from "es-toolkit";

import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { heldSentence } from "../policy/held-sentence";
import { findUnreleasedHold, memberReasons } from "./held-receipts";

/** What this member reads about their own held page of the Purchase's order.
 * Nothing is missing when it has every amount the page prints, all paid. */
export async function heldPageNote(
  db: Database,
  ledgerPartyId: LedgerPartyId | undefined,
  id: PurchaseId,
  isPaid: boolean,
) {
  if (!ledgerPartyId) return null;
  const { rows } = await repositoryQueries(db).execute<{
    vendorId: string;
    orderId: string | null;
    booked: number[];
  }>(sql`
    SELECT "vendorId", "orderId",
      ARRAY(SELECT "costMinor"::float8 FROM "Expense" e WHERE "purchaseId" = p.id
        AND ${notDeleted("e")} AND "costMinor" IS DISTINCT FROM 0 ORDER BY 1) AS booked
    FROM "Purchase" p WHERE id = ${id}`);
  const row = rows[0];
  if (!row) return null;
  const { vendorId, orderId, booked } = row;
  const vendorIds = [vendorId, ...(await loadSiblingVendorIds(db, vendorId))];
  const order = { vendorIds, orderId, externalKey: null };
  const hold = await findUnreleasedHold(db, { ledgerPartyId }, order);
  if (!hold) return null;
  const { lines = [], payments = [] } = hold.extraction.candidate ?? {};
  const printed = lines.flatMap(({ amount }) => cents(amount ?? 0) || []);
  printed.sort((a, b) => a - b);
  const isRecorded = isPaid && isEqual(booked, printed);
  return heldSentence([
    ...browserHoldReasons(hold.extraction),
    ...memberReasons(hold),
    ...payments.map(({ tender }) => tender),
    isRecorded ? "recorded" : "",
  ]);
}
