import { sql } from "drizzle-orm";

import { POSTING_WINDOW_DAYS } from "~/domains/financial-transaction/server/policy/settlement-window";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";

/**
 * Words a restaurant name may open with that say nothing about which one it
 * is: articles, card-network prefixes, and the kind of place ("Taqueria
 * Cancun" and "Taqueria El Farolito" are told apart by their next word).
 */
const OPENING_FILLER = new Set([
  "the",
  "tst",
  "sq",
  "aplpay",
  "cafe",
  "restaurant",
  "bar",
  "grill",
  "kitchen",
  "house",
  "taqueria",
  "pizzeria",
  "pizza",
  "sushi",
  "golden",
  "san",
  "francisco",
]);

/**
 * The word a restaurant's names share however Toast, the bank and the member
 * spell them: accents folded, punctuation dropped, filler and words under
 * three letters skipped ("La", "El"), so "Señor Sisig", "Senor Sisig - SF
 * Mission" and "SENOR SISAN FRANCISCO CA" all give "senor". Null when no
 * such word remains.
 */
function sellerStem(name: string): string | null {
  return (
    name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .find((word) => word.length >= 3 && !OPENING_FILLER.has(word)) ?? null
  );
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
  const pageSize = 200;
  const matches: ToastVendorCandidate[] = [];
  let cursor: string | null = null;
  type CandidateRow = ToastVendorCandidate & {
    name: string;
    aliases: string[];
  };
  for (;;) {
    const { rows }: { rows: CandidateRow[] } = await getDb(db)
      .execute<CandidateRow>(sql`
    SELECT DISTINCT v.id, v.shortcode, v.name, v.aliases
    FROM "Purchase" p
    JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")} AND v."systemKey" IS NULL
    WHERE ${notDeleted("p")}
      AND ${cursor ? sql`v.id > ${cursor}::uuid` : sql`true`}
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
    ORDER BY v.id
    LIMIT ${pageSize}
    `);
    for (const row of rows) {
      if (
        [row.name, ...row.aliases].some((label) => sellerStem(label) === stem)
      )
        matches.push({ id: row.id, shortcode: row.shortcode });
    }
    // Preserve the review limit after filtering, so an unrelated charge
    // cannot hide one of the matches.
    if (matches.length >= pageSize || rows.length < pageSize)
      return matches.slice(0, pageSize);
    cursor = rows.at(-1)!.id;
  }
}
