import { sql } from "drizzle-orm";

import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { POSTING_WINDOW_DAYS } from "~/server/domains/financial-transaction/policy/settlement-window";

/** Words a restaurant name may open with that say nothing about which one it is. */
const OPENING_FILLER = new Set(["the", "tst", "sq", "cafe", "restaurant"]);

/**
 * The word a restaurant's names share however Toast, the bank and the member
 * spell them: accents folded, punctuation dropped, filler skipped, so "Señor
 * Sisig", "Senor Sisig - SF Mission" and "SENOR SISAN FRANCISCO CA" all give
 * "senor". Null when no word of three letters or more remains.
 */
function sellerStem(name: string): string | null {
  const words = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0 && !OPENING_FILLER.has(word));
  const first = words[0];
  return first && first.length >= 3 ? first : null;
}

export type ToastVendorCandidate = { id: string; shortcode: string };

/**
 * Vendors already holding the bank's side of this receipt: an orderless,
 * uncaptured Purchase whose live Expenses add up to exactly what the card was
 * charged, dated within the posting window of the meal, at a Vendor whose name
 * opens with the same word as the restaurant Toast prints. The exact cents
 * carry the match; the shared word keeps an unrelated same-total charge out.
 */
export async function toastVendorsHoldingCharge(
  db: Database,
  input: { restaurantName: string; orderedAt: string; paidCents: number },
): Promise<ToastVendorCandidate[]> {
  const stem = sellerStem(input.restaurantName);
  if (!stem || input.paidCents <= 0) return [];
  const day = input.orderedAt.slice(0, 10);
  const rows = await getDb(db).execute<{
    id: string;
    shortcode: string;
    name: string;
    aliases: string[];
  }>(sql`
    SELECT DISTINCT v.id, v.shortcode, v.name, v.aliases
    FROM "Purchase" p
    JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")} AND v."systemKey" IS NULL
    WHERE ${notDeleted("p")}
      AND p."orderId" IS NULL
      AND p.date BETWEEN ${shiftPlainDate(day, -POSTING_WINDOW_DAYS)}::date
        AND ${shiftPlainDate(day, POSTING_WINDOW_DAYS + 1)}::date
      AND NOT EXISTS (
        SELECT 1 FROM "SourceOrderObservation" o WHERE o."purchaseId" = p.id
      )
      AND (
        SELECT sum(e."costMinor") FROM "Expense" e
        WHERE e."purchaseId" = p.id AND ${notDeleted("e")}
      ) = ${input.paidCents}
    LIMIT 20
  `);
  return rows.rows
    .filter((row) =>
      [row.name, ...row.aliases].some((label) => sellerStem(label) === stem),
    )
    .map(({ id, shortcode }) => ({ id, shortcode }));
}
