import type {
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import {
  mailCoverageStatePresentation,
  mailSearchActivity,
  vendorMailSearchNotice,
  type VendorMailSearchRow,
} from "@cubby/schemas/mail-coverage";
import { MAIL_SEARCH_STATE_LABEL } from "@cubby/schemas/mailbox-research";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { readVendorMailSearch } from "~/domains/purchase-import/server/repo/gmail/vendor-mail-search";
import type { Database } from "~/server/db";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const SEARCH_LABEL = {
  complete: MAIL_SEARCH_STATE_LABEL.done,
  in_progress: MAIL_SEARCH_STATE_LABEL.in_progress,
  not_started: MAIL_SEARCH_STATE_LABEL.not_started,
} as const satisfies Record<
  VendorMailSearchRow["searches"][number]["state"],
  string
>;

const rowState = (row: VendorMailSearchRow): ReportRecordRow["state"] => {
  const activity = mailSearchActivity(row);
  if (activity)
    return {
      kind: activity.problem ? "warning" : "running",
      label: activity.label,
    };
  const { label, role } = mailCoverageStatePresentation[row.state];
  return {
    kind:
      role === "done" ? "done" : role === "working" ? "running" : "not_reached",
    label,
  };
};

const count = (value: number, noun: string) =>
  countLabel(value, noun, { formatted: true });

/**
 * Mail search per member mailbox for clients without the web section's
 * controls: the same facts as `purchaseImport.vendorMailSearch`, read-only.
 */
export async function vendorMailSearchReport(
  db: Database,
  code: string,
): Promise<ReportBlock[]> {
  const { notice, mailboxes, rows } = await readVendorMailSearch(
    db,
    await resolveOrThrow(db, "vendor", code),
    null,
  );
  if (notice === "generic_brand" || notice === "no_search_terms")
    return [{ kind: "note", text: vendorMailSearchNotice[notice] }];
  const mailboxById = new Map(
    mailboxes.map((mailbox) => [mailbox.mailboxId, mailbox]),
  );
  return [
    {
      kind: "records",
      rows: rows.map((row) => {
        const mailbox = mailboxById.get(row.mailboxId);
        const run = mailSearchActivity(row)?.run;
        return {
          entity: "ledgerParty",
          id: row.memberId,
          title: mailbox?.label ?? "Gmail",
          state: rowState(row),
          trailing: count(row.scanned, "email"),
          ...(row.lastSearchedAt ? { at: row.lastSearchedAt } : {}),
          ...(mailbox?.enabled === false
            ? { badges: [{ label: "Import off", tone: "warning" as const }] }
            : {}),
          lines: [
            {
              text: `${row.searchesCompleted} of ${count(row.searchesTotal, "search")} done`,
            },
            ...(row.unlinkedOrderEmails
              ? [
                  {
                    text: `${count(row.unlinkedOrderEmails, "order email")} not linked to a Purchase`,
                    tone: "warning" as const,
                  },
                ]
              : []),
            ...(run
              ? [{ text: run.label, ref: { entity: "run", id: run.id } }]
              : []),
          ],
          detail: {
            label: "Searches",
            text: row.searches
              .map((search) =>
                [
                  search.query,
                  SEARCH_LABEL[search.state],
                  search.emailCount === null
                    ? null
                    : count(search.emailCount, "email"),
                ]
                  .filter(Boolean)
                  .join(" · "),
              )
              .join("\n"),
          },
        };
      }),
      empty: vendorMailSearchNotice.no_mailbox,
    },
  ];
}
