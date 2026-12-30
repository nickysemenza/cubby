import type { ReportBlock } from "@cubby/schemas/entity-report";
import {
  currentScopedPosition,
  MAIL_SEARCH_STATE_LABEL,
  scopedPositionState,
} from "@cubby/schemas/mailbox-research";
import { eq } from "drizzle-orm";

import { readCompletedControlledSearches } from "~/domains/purchase-import/server/repo/controlled-mail-import";
import { loadGmailCursor } from "~/domains/purchase-import/server/repo/gmail/persistence";
import { listMemberMailboxes } from "~/domains/purchase-import/server/repo/gmail/targets";
import { vendorSearchTerms } from "~/domains/purchase-import/server/repo/gmail/vendor-identity";
import { vendorMailQueries } from "~/domains/purchase-import/server/repo/gmail/vendor-mail-scope";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { GENERIC_BRAND_SYSTEM_KEY } from "~/domains/vendor/server/repo/product-brand";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { vendor } from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const finishedAt = (iso: string | undefined) =>
  iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : "—";

/**
 * Each current Mail search of a Vendor in each member mailbox, with the
 * finish time and Email count recorded since those were tracked.
 */
export async function vendorMailSearchReport(
  db: Database,
  code: string,
): Promise<ReportBlock[]> {
  const vendorId = await resolveOrThrow(db, "vendor", code);
  const [[row], mailboxes] = await Promise.all([
    getDb(db)
      .select({
        shortcode: vendor.shortcode,
        systemKey: vendor.systemKey,
        website: vendor.website,
        orderEmailSenders: vendor.orderEmailSenders,
      })
      .from(vendor)
      .where(eq(vendor.id, vendorId))
      .limit(1),
    listMemberMailboxes(db),
  ]);
  if (row?.systemKey === GENERIC_BRAND_SYSTEM_KEY)
    return [
      {
        kind: "note",
        text: "Generic / Unbranded is a Brand only and has no order-mail searches.",
      },
    ];
  const attributions = row
    ? await readSenderAttributions(db, row.orderEmailSenders)
    : [];
  const attributed = new Set(
    attributions
      .filter(({ vendorId: owner }) => owner === row?.shortcode)
      .map(({ sender }) => sender),
  );
  const queries = row
    ? vendorMailQueries(
        vendorId,
        vendorSearchTerms({
          ...row,
          orderEmailSenders: row.orderEmailSenders.filter((address) =>
            attributed.has(address.trim().toLowerCase()),
          ),
        }),
      )
    : [];
  if (queries.length === 0)
    return [
      {
        kind: "note",
        text: "No Mail searches: add a verified order Email sender or a website.",
      },
    ];
  const [cursors, controlledSearches] = await Promise.all([
    Promise.all(
      mailboxes.map(async (mailbox) => ({
        mailbox,
        coverage: (
          await loadGmailCursor(db, {
            ledgerPartyId: mailbox.ledgerPartyId,
            mailboxId: mailbox.mailboxId,
          })
        ).coverage,
      })),
    ),
    readCompletedControlledSearches(db, [vendorId]),
  ]);
  return [
    {
      kind: "table",
      columns: ["Search", "Mailbox", "Status", "Finished", "Emails"],
      rows: cursors.flatMap(({ mailbox, coverage }) =>
        queries.map((query) => {
          const position = currentScopedPosition(
            coverage,
            query,
            controlledSearches.get(
              `${vendorId}/${mailbox.ledgerPartyId}/${mailbox.mailboxId}`,
            ),
          );
          return {
            id: `${mailbox.ledgerPartyId}:${mailbox.mailboxId}:${query.key}`,
            cells: [
              query.query,
              `${mailbox.name} · ${mailbox.mailboxId}`,
              MAIL_SEARCH_STATE_LABEL[scopedPositionState(position)],
              finishedAt(position?.completedAt),
              position?.emailCount === undefined
                ? "—"
                : String(position.emailCount),
            ],
          };
        }),
      ),
      empty: "No member has connected a Google mailbox.",
    },
  ];
}
