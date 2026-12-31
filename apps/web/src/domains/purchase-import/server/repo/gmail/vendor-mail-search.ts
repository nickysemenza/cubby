import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import type { VendorId } from "@cubby/schemas/identifiers";
import {
  vendorMailSearch,
  type VendorMailSearch,
} from "@cubby/schemas/mail-coverage";
import {
  indexScopedPositions,
  mailboxCoverage,
} from "@cubby/schemas/mailbox-research";
import { and, eq, sql, type SQL } from "drizzle-orm";

import { readMailImportSettings } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/retained-tables";

import {
  aggregateObservedAndLinked,
  buildControlRuns,
  buildCoverageRowShells,
  buildMailboxesSection,
  hydrateCoverageRows,
  loadMailSearchState,
  type LinkedCoverageRow,
  type ObservedMailRow,
} from "./mail-coverage";
import { listMemberMailboxes } from "./targets";
import { vendorSearchTerms } from "./vendor-identity";
import { vendorMailQueries } from "./vendor-mail-scope";

/**
 * Mail one Vendor's rows count: what its search terms or attribution match,
 * and what its Purchases link. No index serves a sender's domain, so this scans
 * senders once with `strpos`; parsing each address in SQL costs more than the
 * rest of the read. `aggregateObservedAndLinked` then decides each match exactly.
 */
async function loadVendorMail(
  db: Database,
  vendorId: VendorId,
  terms: readonly string[],
) {
  const senderMatches = (sender: SQL): SQL[] =>
    terms.map((term) => sql`strpos(lower(${sender}), ${term}) > 0`);
  const { rows } = await getDb(db).execute<{
    observed: ObservedMailRow[];
    linked: LinkedCoverageRow[];
  }>(sql`
    WITH observed_rows AS (
      SELECT
        mail."mailboxId",
        mail."ledgerPartyId"::text AS "memberId",
        mail.sender,
        mail."vendorId"::text AS "vendorId",
        count(*)::int AS scanned,
        count(*) FILTER (WHERE mail.classification IS NOT NULL)::int AS classified,
        count(*) FILTER (WHERE mail.retained)::int AS retained,
        NULL::int[] AS "weeklyMail"
      FROM (
        SELECT e."mailboxId", e."ledgerPartyId", e.sender, e.classification,
          om."vendorId",
          (om.id IS NOT NULL AND e."contentClearedAt" IS NULL) AS retained
        FROM "Email" e
        LEFT JOIN "OrderMail" om
          ON om.id = e."orderMailId" AND om."ledgerPartyId" = e."ledgerPartyId"
        WHERE ${notDeleted("e")}
          AND (${sql.join(
            [
              sql`e."attributedVendorId" = ${vendorId}::uuid`,
              ...senderMatches(sql`e.sender`),
            ],
            sql` OR `,
          )})
        UNION ALL
        SELECT mm."mailboxId", mm."ledgerPartyId", mm."senderAddress",
          mm.classification, NULL::uuid, false
        FROM "MailboxMessage" mm
        WHERE mm."emailId" IS NULL
          AND (${sql.join(senderMatches(sql`mm."senderAddress"`), sql` OR `)})
          AND NOT EXISTS (
            SELECT 1 FROM "Email" live
            WHERE live."ledgerPartyId" = mm."ledgerPartyId"
              AND live.provider = mm.provider
              AND live."mailboxId" = mm."mailboxId"
              AND live."messageId" = mm."messageId"
              AND ${notDeleted("live")}
          )
      ) mail
      GROUP BY mail."mailboxId", mail."ledgerPartyId", mail.sender, mail."vendorId"
    ),
    linked_rows AS (
      SELECT
        e."mailboxId",
        e."ledgerPartyId"::text AS "memberId",
        p."vendorId"::text AS "vendorId",
        e.sender,
        om."vendorId"::text AS "attributedVendorId",
        count(DISTINCT e.id) FILTER (WHERE e.classification IS NOT NULL)::int AS classified,
        count(DISTINCT e.id) FILTER (
          WHERE e."orderMailId" IS NOT NULL AND e."contentClearedAt" IS NULL
        )::int AS retained,
        count(DISTINCT e.id)::int AS emails,
        array_agg(DISTINCT p.shortcode) AS "purchaseIds",
        NULL::int[] AS "weeklyMail"
      FROM "Purchase" p
      JOIN "EmailPurchaseLink" link
        ON link."purchaseId" = p.id
        AND link.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
      JOIN "Email" e ON e.id = link."emailId" AND ${notDeleted("e")}
      LEFT JOIN "OrderMail" om
        ON om.id = e."orderMailId" AND om."ledgerPartyId" = e."ledgerPartyId"
      LEFT JOIN "VendorAccount" account
        ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
      WHERE p."vendorId" = ${vendorId}::uuid
        AND ${notDeleted("p")}
        AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = e."ledgerPartyId")
      GROUP BY e."mailboxId", e."ledgerPartyId", p."vendorId", e.sender, om."vendorId"
    )
    SELECT
      coalesce((SELECT jsonb_agg(to_jsonb(o)) FROM observed_rows o), '[]'::jsonb) AS observed,
      coalesce((SELECT jsonb_agg(to_jsonb(l)) FROM linked_rows l), '[]'::jsonb) AS linked
  `);
  const [row] = rows;
  if (!row) throw new Error("Vendor mail query returned no row");
  return row;
}

/**
 * Mail search for one Vendor: a row per member mailbox. The counts, states and
 * Runs come from the Mail coverage projection, so both pages always agree, but
 * the read covers one Vendor: no charges, senders or other Vendors, and so no
 * place in the mailbox's queue.
 */
export async function readVendorMailSearch(
  db: Database,
  vendorId: VendorId,
  viewer: { userId: string; canControlOtherMembers: boolean } | null,
): Promise<VendorMailSearch> {
  const without = (notice: VendorMailSearch["notice"]): VendorMailSearch => ({
    notice,
    mailboxes: [],
    rows: [],
  });
  const [[row], members] = await Promise.all([
    getDb(db)
      .select({
        id: vendor.id,
        shortcode: vendor.shortcode,
        name: vendor.name,
        website: vendor.website,
        orderEmailSenders: vendor.orderEmailSenders,
        orderEmailSenderPolicies: vendor.orderEmailSenderPolicies,
        systemKey: vendor.systemKey,
      })
      .from(vendor)
      .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
      .limit(1),
    listMemberMailboxes(db),
  ]);
  if (!row) return without("no_search_terms");
  if (row.systemKey !== null) return without("generic_brand");
  const attributionBySender = new Map(
    (await readSenderAttributions(db, row.orderEmailSenders)).map((entry) => [
      entry.sender,
      entry,
    ]),
  );
  const terms = vendorSearchTerms({
    ...row,
    orderEmailSenders: row.orderEmailSenders.filter(
      (address) =>
        attributionBySender.get(address.trim().toLowerCase())?.vendorId ===
        row.shortcode,
    ),
  });
  const queries = vendorMailQueries(vendorId, terms);
  if (queries.length === 0) return without("no_search_terms");
  if (members.length === 0) return without("no_mailbox");

  const [mail, state, settings] = await Promise.all([
    loadVendorMail(db, vendorId, terms),
    loadMailSearchState(db, {
      vendorIds: [vendorId],
      queries: queries.map(({ query }) => query),
    }),
    readMailImportSettings(db),
  ]);
  const termsByVendor = new Map([[vendorId, terms]]);
  const cursors = new Map(
    state.cursorRows.map((cursor) => [
      `${cursor.memberId}/${cursor.mailboxId}`,
      cursor.coverage ? mailboxCoverage.parse(cursor.coverage) : null,
    ]),
  );
  const shells = buildCoverageRowShells({
    members,
    vendors: [row],
    terms: termsByVendor,
    vendorQueries: new Map([[vendorId, queries]]),
    cursors,
    scopedIndexes: new Map(
      members.map((member) => {
        const key = `${member.ledgerPartyId}/${member.mailboxId}`;
        return [key, indexScopedPositions(cursors.get(key) ?? null)];
      }),
    ),
    targetsByMailbox: new Map(),
    discoveryRuns: state.discoveryRuns,
    settings,
    ...aggregateObservedAndLinked(
      [row],
      termsByVendor,
      mail.observed,
      mail.linked,
    ),
    ...buildControlRuns(state.controls, state.importRuns),
    vendorCharges: new Map(),
    accountCodes: new Map(),
    isFirstMailbox: () => false,
    ranked: false,
  });
  return vendorMailSearch.parse({
    notice: null,
    mailboxes: buildMailboxesSection(
      members,
      settings,
      viewer?.userId ?? null,
      viewer?.canControlOtherMembers ?? false,
    ),
    rows: hydrateCoverageRows(shells, attributionBySender, 0).map(
      (coverageRow, index) => ({
        ...coverageRow,
        searches: coverageRow.searches.map((search, position) => ({
          ...search,
          emailCount: shells[index]?.searched[position]?.emailCount ?? null,
        })),
      }),
    ),
  });
}
