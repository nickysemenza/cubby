import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import {
  compareMailCoverageRowsByUrgency,
  mailCoverage,
  mailCoverageInput,
  mailCoverageRow,
  mailCoverageRowInView,
  orderCoverageLead,
  type MailCoverage,
  type MailCoverageInput,
  type MailCoverageRow,
  type MailCoverageSection,
  type OrderCoverageLead,
  type SenderAttribution,
} from "@cubby/schemas/mail-coverage";
import {
  mailboxCoverage,
  mailboxClassification,
  emailStatus,
  orderedMailSearches,
  currentScopedPosition,
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { minorToMoney } from "@cubby/schemas/values/money";
import {
  and,
  count,
  desc,
  eq,
  isNotNull,
  isNull,
  inArray,
  sql,
} from "drizzle-orm";

import { emailLinkDecisionsSql } from "~/domains/email/server/repo/email-decision-sql";
import { completedControlledSearches } from "~/domains/purchase-import/server/repo/controlled-mail-import";
import { readMailImportSettings } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { acceptedOrderPurchasesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { householdLocalDate } from "~/lib/household-date";
import {
  broadcastSender,
  distinctSenderDomain,
  senderAddress,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import { vendorAccountLabelSql } from "~/server/db/computed/vendor-account-label";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  ledgerParty,
  shopOrder,
  mailboxCursor,
  run,
  vendor,
  vendorAccount,
} from "~/server/db/retained-tables";

import {
  chargeSearchKey,
  listGmailSyncTargets,
  listMemberMailboxes,
  listUnallocatedCharges,
  type UnallocatedCharge,
} from "./targets";
import { vendorSearchGap, vendorSearchTerms } from "./vendor-identity";
import { vendorMailQueries } from "./vendor-mail-scope";

const activeRunStatuses = new Set<string>(ACTIVE_RUN_STATUSES);

type ObservedCoverageRow = {
  mailboxId: string;
  memberId: string;
  sender: string | null;
  vendorId: string | null;
  related: number;
  pending: number;
  unsettled: number;
  linkedEmails: number;
  imported: number;
  sellerUnresolved: number;
  scanned: number;
  classified: number;
  retained: number;
};

type LinkedCoverageRow = {
  mailboxId: string;
  memberId: string;
  vendorId: string;
  sender: string | null;
  attributedVendorId: string | null;
  classified: number;
  retained: number;
  emails: number;
  purchaseIds: string[];
};

type UnresolvedCoverageEmailRow = {
  id: string;
  mailboxId: string;
  sender: string | null;
  subject: string | null;
  receivedAt: string | null;
};

/**
 * Compute accepted/linked email-purchase evidence, grouped mailbox/sender
 * counts, linked purchase aggregates, and optional per-mailbox unresolved
 * samples in one set-based Postgres pass. Keeping `evidence` in CTEs avoids
 * transferring thousands of UUIDs to JS and scanning `id = ANY(uuid[])` per row.
 */
async function loadCoverageEvidenceAndCounts(
  db: Database,
  options: {
    mailboxId?: string;
    includeUnresolvedEmails: boolean;
  },
): Promise<{
  observed: ObservedCoverageRow[];
  linked: LinkedCoverageRow[];
  unresolvedEmails: UnresolvedCoverageEmailRow[];
}> {
  const mailboxFilter = options.mailboxId
    ? sql`AND e."mailboxId" = ${options.mailboxId}`
    : sql``;
  const unresolvedCte = options.includeUnresolvedEmails
    ? sql`,
    unresolved_ranked AS (
      SELECT
        e.shortcode AS id,
        e."mailboxId" AS "mailboxId",
        e.sender AS sender,
        e.subject AS subject,
        e."receivedAt" AS "receivedAt",
        e.id AS "emailId",
        row_number() OVER (
          PARTITION BY e."ledgerPartyId", e."mailboxId"
          ORDER BY e."receivedAt" DESC NULLS LAST, e.id DESC
        ) AS rn
      FROM "Email" e
      LEFT JOIN "OrderMail" om
        ON om.id = e."orderMailId"
        AND om."ledgerPartyId" = e."ledgerPartyId"
      LEFT JOIN evidence_by_email ev ON ev."emailId" = e.id
      WHERE ${notDeleted("e")}
        ${mailboxFilter}
        AND e.classification = ${mailboxClassification.enum.related}
        AND om.id IS NOT NULL
        AND e."contentClearedAt" IS NULL
        AND om."vendorId" IS NULL
        AND ev."emailId" IS NULL
    )`
    : sql``;
  const unresolvedSelect = options.includeUnresolvedEmails
    ? sql`COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', u.id,
              'mailboxId', u."mailboxId",
              'sender', u.sender,
              'subject', u.subject,
              'receivedAt', to_jsonb(u."receivedAt")
            )
            ORDER BY u."receivedAt" DESC NULLS LAST, u."emailId" DESC
          )
          FROM unresolved_ranked u
          WHERE u.rn <= 50
        ),
        '[]'::jsonb
      )`
    : sql`'[]'::jsonb`;

  const { rows } = await getDb(db).execute<{
    observed: ObservedCoverageRow[];
    linked: LinkedCoverageRow[];
    unresolvedEmails: UnresolvedCoverageEmailRow[];
  }>(sql`
    WITH link_decisions AS MATERIALIZED (
      SELECT * FROM ${emailLinkDecisionsSql}
    ),
    evidence AS MATERIALIZED (
      SELECT "emailId", "purchaseId", bool_or("isAccepted") AS "isAccepted"
      FROM (
        SELECT e.id AS "emailId", p.id AS "purchaseId", true AS "isAccepted"
        FROM ${acceptedOrderPurchasesSql} accepted
        JOIN "Email" e ON e.id = accepted."emailId"
          AND e."ledgerPartyId" = accepted."ledgerPartyId"
          AND ${notDeleted("e")}
          ${mailboxFilter}
        JOIN "Purchase" p ON p.id = accepted."boundPurchaseId"
          AND ${notDeleted("p")}
        LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId"
          AND ${notDeleted("account")}
        WHERE accepted."emailId" IS NOT NULL
          AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = e."ledgerPartyId")
        UNION ALL
        SELECT e.id AS "emailId", p.id AS "purchaseId",
          (decision.decision = ${emailLinkEvidenceKind.enum.accepted}) AS "isAccepted"
        FROM link_decisions decision
        JOIN "OrderMailEvent" event ON event.id = decision."eventId"
        JOIN "OrderMail" original ON original.id = event."orderMailId"
        JOIN "Email" e ON e."orderMailId" = original.id
          AND e."ledgerPartyId" = original."ledgerPartyId"
          AND ${notDeleted("e")}
          ${mailboxFilter}
        JOIN "Purchase" p ON p.id = decision."purchaseId"
          AND ${notDeleted("p")}
        LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId"
          AND ${notDeleted("account")}
        WHERE decision.active
          AND decision.decision IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
          AND (event."supersededAt" IS NULL OR decision.authority = ${feedbackAuthority.enum.member})
          AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = e."ledgerPartyId")
      ) raw_evidence
      GROUP BY "emailId", "purchaseId"
    ),
    evidence_by_email AS MATERIALIZED (
      SELECT "emailId", bool_or("isAccepted") AS "isAccepted"
      FROM evidence
      GROUP BY "emailId"
    ),
    observed_rows AS (
      SELECT
        e."mailboxId" AS "mailboxId",
        e."ledgerPartyId"::text AS "memberId",
        e.sender AS sender,
        om."vendorId"::text AS "vendorId",
        count(*) FILTER (WHERE e.classification = ${mailboxClassification.enum.related})::int AS related,
        count(*) FILTER (WHERE e.status = ${emailStatus.enum.pending})::int AS pending,
        count(*) FILTER (WHERE e.status = ${emailStatus.enum.unsettled})::int AS unsettled,
        count(*) FILTER (WHERE ev."emailId" IS NOT NULL)::int AS "linkedEmails",
        count(*) FILTER (WHERE coalesce(ev."isAccepted", false))::int AS imported,
        count(*) FILTER (
          WHERE e.classification = ${mailboxClassification.enum.related}
            AND om.id IS NOT NULL
            AND e."contentClearedAt" IS NULL
            AND om."vendorId" IS NULL
            AND ev."emailId" IS NULL
        )::int AS "sellerUnresolved",
        count(*)::int AS scanned,
        count(*) FILTER (WHERE e.classification IS NOT NULL)::int AS classified,
        count(*) FILTER (WHERE om.id IS NOT NULL AND e."contentClearedAt" IS NULL)::int AS retained
      FROM "Email" e
      LEFT JOIN "OrderMail" om
        ON om.id = e."orderMailId"
        AND om."ledgerPartyId" = e."ledgerPartyId"
      LEFT JOIN evidence_by_email ev ON ev."emailId" = e.id
      WHERE ${notDeleted("e")}
        ${mailboxFilter}
      GROUP BY e."mailboxId", e."ledgerPartyId", e.sender, om."vendorId"
    ),
    linked_rows AS (
      SELECT
        e."mailboxId" AS "mailboxId",
        e."ledgerPartyId"::text AS "memberId",
        p."vendorId"::text AS "vendorId",
        e.sender AS sender,
        om."vendorId"::text AS "attributedVendorId",
        count(DISTINCT e.id) FILTER (WHERE e.classification IS NOT NULL)::int AS classified,
        count(DISTINCT e.id) FILTER (WHERE om.id IS NOT NULL AND e."contentClearedAt" IS NULL)::int AS retained,
        count(DISTINCT e.id)::int AS emails,
        array_agg(DISTINCT p.shortcode) AS "purchaseIds"
      FROM evidence ev
      JOIN "Email" e ON e.id = ev."emailId" AND ${notDeleted("e")}
      LEFT JOIN "OrderMail" om
        ON om.id = e."orderMailId"
        AND om."ledgerPartyId" = e."ledgerPartyId"
      JOIN "Purchase" p ON p.id = ev."purchaseId" AND ${notDeleted("p")}
      GROUP BY e."mailboxId", e."ledgerPartyId", p."vendorId", e.sender, om."vendorId"
    )
    ${unresolvedCte}
    SELECT
      COALESCE((SELECT jsonb_agg(row_to_json(o)::jsonb) FROM observed_rows o), '[]'::jsonb) AS observed,
      COALESCE((SELECT jsonb_agg(row_to_json(l)::jsonb) FROM linked_rows l), '[]'::jsonb) AS linked,
      ${unresolvedSelect} AS "unresolvedEmails"
  `);
  const row = rows[0];
  return {
    observed: row?.observed ?? [],
    linked: row?.linked ?? [],
    unresolvedEmails: row?.unresolvedEmails ?? [],
  };
}

/** Queue activity and import admission are distinct from historical search coverage. */
function summarizeQueue({
  controlledRun,
  running,
  position,
  active,
  pause,
  enabled,
}: {
  controlledRun: MailCoverageRow["controlledRun"];
  running: boolean;
  position: number | null;
  active: { id: string; status: string } | undefined;
  pause: boolean;
  enabled: boolean;
}): MailCoverageRow["queue"] {
  const controlledActive =
    controlledRun &&
    (activeRunStatuses.has(controlledRun.status) ||
      controlledRun.imports.running > 0 ||
      controlledRun.imports.paused > 0);
  const controlledRunning =
    controlledActive &&
    !controlledRun.queued &&
    (controlledRun.status === "running" || controlledRun.imports.running > 0);
  const controlledPaused =
    controlledActive && !controlledRunning && !controlledRun.queued;
  return mailCoverageRow.shape.queue.parse({
    state:
      running || controlledRunning
        ? "running"
        : controlledActive && controlledRun.queued
          ? "queued"
          : controlledPaused ||
              (position !== null &&
                (pause || (active && active.status !== "running")))
            ? "paused"
            : position !== null
              ? "queued"
              : "idle",
    position: controlledActive && controlledRun.queued ? 1 : position,
    runId: controlledActive
      ? controlledRun.id
      : running || (position !== null && active?.status !== "running")
        ? (active?.id ?? null)
        : null,
    reason: controlledPaused
      ? "Selected work is paused; open its Run for recovery."
      : pause && !controlledActive
        ? "Other imports are paused until you resume this mailbox; automatic searches may still classify mail."
        : !enabled && !controlledActive
          ? "Automatic import is off; discovery can still search and classify mail."
          : active && active.status !== "running"
            ? `Discovery is ${active.status.replaceAll("_", " ")}; open its Run for recovery.`
            : controlledActive && controlledRun.queued
              ? "Waiting for active work to finish."
              : position !== null
                ? "Position among pending targeted queries in this mailbox; new-mail checks may run between searches."
                : null,
  });
}

/**
 * `resolveVendorNames`, passed in by the caller: importing the vendor repo
 * here puts the entity kernel under the Worker binding graph, which collapses
 * the inferred `Env`.
 */
export type VendorNameResolver = (
  db: Database,
  names: readonly string[],
) => Promise<
  readonly {
    readonly status: "matched" | "ambiguous" | "missing";
    readonly id: string | null;
    readonly candidates: readonly { id: string; name: string }[];
  }[]
>;

/** Household coverage report with optional filtering, section selection, and row pagination. */
export async function readMailCoverage(
  db: Database,
  viewerUserId: string,
  resolveVendorNames: VendorNameResolver,
  rawInput?: MailCoverageInput,
): Promise<MailCoverage> {
  const input = mailCoverageInput.parse(rawInput ?? {});
  return projectMailCoverage(
    await loadMailCoverage(db, resolveVendorNames, input),
    viewerUserId,
    input,
  );
}

/**
 * Purchase charges with no Purchase allocation, per merchant search key and
 * member, resolved to a Vendor by name or alias. Refunds, transfers, income and
 * void or expected rows still get merchant mail searches but are not charges.
 */
async function loadChargeGaps(
  db: Database,
  charges: readonly UnallocatedCharge[],
  resolveVendorNames: VendorNameResolver,
) {
  const groups = new Map<
    string,
    { merchant: string; members: Map<string, { count: number; minor: bigint }> }
  >();
  for (const charge of charges) {
    if (
      charge.kind !== financialTransactionKind.enum.purchase ||
      charge.status === "void" ||
      charge.status === "expected"
    )
      continue;
    const key = chargeSearchKey(charge);
    if (!key) continue;
    const group = groups.get(key) ?? {
      merchant: charge.merchant?.trim() || key.slice(key.indexOf(":") + 1),
      members: new Map(),
    };
    const member = group.members.get(charge.ledgerPartyId) ?? {
      count: 0,
      minor: 0n,
    };
    member.count += 1;
    member.minor += charge.amount;
    group.members.set(charge.ledgerPartyId, member);
    groups.set(key, group);
  }
  const entries = [...groups];
  const resolved = await resolveVendorNames(
    db,
    entries.map(([, group]) => group.merchant),
  );
  return entries.map(([key, group], index) => ({
    key,
    ...group,
    vendorId: resolved[index]?.status === "matched" ? resolved[index].id : null,
    candidates: resolved[index]?.candidates ?? [],
  }));
}

async function loadOrderCoverageLeads(
  db: Database,
  options: {
    vendorId?: string;
    include: boolean;
    detailLimit?: number;
  },
): Promise<{ items: OrderCoverageLead[]; totalCount: number }> {
  const predicate = and(
    notDeleted(shopOrder),
    eq(shopOrder.source, "email"),
    isNull(shopOrder.linkedPurchaseId),
    options.vendorId ? eq(vendor.shortcode, options.vendorId) : undefined,
  );
  if (!options.include) {
    const [row] = await getDb(db)
      .select({ total: count() })
      .from(shopOrder)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, shopOrder.ledgerPartyId),
          notDeleted(ledgerParty),
        ),
      )
      .leftJoin(
        vendor,
        and(eq(vendor.id, shopOrder.vendorId), notDeleted(vendor)),
      )
      .where(predicate);
    return { items: [], totalCount: Number(row?.total ?? 0) };
  }
  const baseQuery = getDb(db)
    .select({
      shopOrderId: shopOrder.shortcode,
      vendorId: vendor.shortcode,
      vendorName: sql<
        string | null
      >`coalesce(${vendor.name}, ${shopOrder.sellerName})`,
      vendorDomain: shopOrder.sellerDomain,
      placedAt: shopOrder.placedAt,
      orderRef: shopOrder.shopOrderId,
      memberId: ledgerParty.shortcode,
      totalCount: sql<number>`count(*) OVER ()::int`,
    })
    .from(shopOrder)
    .innerJoin(
      ledgerParty,
      and(eq(ledgerParty.id, shopOrder.ledgerPartyId), notDeleted(ledgerParty)),
    )
    .leftJoin(
      vendor,
      and(eq(vendor.id, shopOrder.vendorId), notDeleted(vendor)),
    )
    .where(predicate)
    .orderBy(desc(shopOrder.placedAt), shopOrder.shortcode);
  const rows =
    options.detailLimit !== undefined
      ? await baseQuery.limit(options.detailLimit)
      : await baseQuery;
  let totalCount = rows[0]?.totalCount ?? 0;
  if (rows.length === 0 && options.detailLimit === 0) {
    const [row] = await getDb(db)
      .select({ total: count() })
      .from(shopOrder)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, shopOrder.ledgerPartyId),
          notDeleted(ledgerParty),
        ),
      )
      .leftJoin(
        vendor,
        and(eq(vendor.id, shopOrder.vendorId), notDeleted(vendor)),
      )
      .where(predicate);
    totalCount = Number(row?.total ?? 0);
  }
  return {
    totalCount,
    items: rows.map(({ placedAt, totalCount: _totalCount, ...row }) =>
      orderCoverageLead.parse({
        ...row,
        sourceKind: "shop_order",
        placedDate: placedAt && householdLocalDate(placedAt),
      }),
    ),
  };
}

async function loadMailCoverage(
  db: Database,
  resolveVendorNames: VendorNameResolver,
  input: MailCoverageInput,
) {
  const allSections = input.include === undefined;
  const includeSet = new Set<MailCoverageSection>(input.include ?? []);
  const includeSection = (section: MailCoverageSection) =>
    allSections || includeSet.has(section);
  const needFullSenderAttributions =
    includeSection("senderAttributions") || includeSection("senderCoverage");

  // Run coverage reads sequentially so MCP's 1-connection bounded-stale pool
  // (3s acquire timeout) never queues parallel scans into connection timeouts.
  const allMembers = await listMemberMailboxes(db);
  const members = input.mailboxId
    ? allMembers.filter((member) => member.mailboxId === input.mailboxId)
    : allMembers;
  const vendors = await getDb(db)
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      name: vendor.name,
      website: vendor.website,
      orderEmailSenders: vendor.orderEmailSenders,
    })
    .from(vendor)
    .where(and(notDeleted(vendor), isNull(vendor.systemKey)))
    .orderBy(vendor.name, vendor.id);
  const vendorSenders = [
    ...new Set(vendors.flatMap((row) => row.orderEmailSenders)),
  ];
  const senderAttributions = needFullSenderAttributions
    ? await readSenderAttributions(db)
    : vendorSenders.length > 0
      ? await readSenderAttributions(db, vendorSenders)
      : [];
  const charges = await listUnallocatedCharges(db);
  const scopedVendors = input.vendorId
    ? vendors.filter((row) => row.shortcode === input.vendorId)
    : vendors;
  const accounts = await getDb(db)
    .select({
      vendorId: vendorAccount.vendorId,
      memberId: vendorAccount.ledgerPartyId,
      shortcode: vendorAccount.shortcode,
      name: vendorAccountLabelSql,
    })
    .from(vendorAccount)
    .where(
      and(
        notDeleted(vendorAccount),
        input.vendorId && scopedVendors.length === 1
          ? eq(vendorAccount.vendorId, scopedVendors[0]!.id)
          : input.vendorId
            ? sql`false`
            : undefined,
      ),
    );
  const settings = await readMailImportSettings(db);
  const { observed, linked, unresolvedEmails } =
    await loadCoverageEvidenceAndCounts(db, {
      mailboxId: input.mailboxId,
      includeUnresolvedEmails: includeSection("unresolvedEmails"),
    });
  const controls = await getDb(db)
    .select({
      id: run.shortcode,
      internalId: run.id,
      shortcode: run.shortcode,
      vendorId: run.vendorId,
      ledgerPartyId: run.ledgerPartyId,
      mailboxId: sql<string>`${run.input}->>'mailboxId'`,
      status: run.status,
      failureCode: run.failureCode,
      phase: sql<string | null>`${run.progress}->>'phase'`,
      controlled: sql<unknown>`${run.input}->'controlled'`,
      // Only a completed request's query list is coverage evidence.
      input: sql<unknown>`CASE WHEN ${run.status} = ${runStatus.enum.completed} THEN ${run.input} END`,
      endedAt: run.endedAt,
    })
    .from(run)
    .where(
      and(
        eq(run.purpose, runPurpose.enum.mail_discovery),
        isNotNull(run.vendorId),
        sql`${run.input}->'controlled' IS NOT NULL`,
        input.mailboxId
          ? sql`${run.input}->>'mailboxId' = ${input.mailboxId}`
          : undefined,
        notDeleted(run),
      ),
    )
    .orderBy(desc(run.startedAt), desc(run.id));
  const cursorRows = await getDb(db)
    .select({
      memberId: mailboxCursor.ledgerPartyId,
      mailboxId: mailboxCursor.mailboxId,
      coverage: mailboxCursor.coverage,
      lastPolledAt: mailboxCursor.lastPolledAt,
    })
    .from(mailboxCursor)
    .where(
      and(
        eq(mailboxCursor.provider, "gmail"),
        input.mailboxId
          ? eq(mailboxCursor.mailboxId, input.mailboxId)
          : undefined,
      ),
    );
  const importRuns = await getDb(db)
    .select({
      parentId: run.parentRunId,
      status: run.status,
      total: count(),
    })
    .from(run)
    .where(
      and(
        eq(run.purpose, runPurpose.enum.mail_import),
        isNotNull(run.parentRunId),
        notDeleted(run),
      ),
    )
    .groupBy(run.parentRunId, run.status);
  const discoveryRuns = await getDb(db)
    .select({
      id: run.shortcode,
      mailboxId: sql<string>`${run.input}->>'mailboxId'`,
      status: run.status,
      failureCode: run.failureCode,
      activeQueryKey: sql<
        string | null
      >`${run.progress}->${mailboxDiscoveryProgress.keyof().enum.page}->>'scopedKey'`,
    })
    .from(run)
    .where(
      and(
        eq(run.purpose, runPurpose.enum.mail_discovery),
        isNull(run.retiredAt),
        inArray(run.status, [
          "running",
          "paused",
          "paused_auth",
          "paused_offline",
        ]),
        input.mailboxId
          ? sql`${run.input}->>'mailboxId' = ${input.mailboxId}`
          : undefined,
        notDeleted(run),
      ),
    )
    .orderBy(desc(run.startedAt), desc(run.id));
  const targets = await listGmailSyncTargets(db, senderAttributions, charges);
  const chargeGaps = await loadChargeGaps(db, charges, resolveVendorNames);
  const orderCoverageLeadsResult = await loadOrderCoverageLeads(db, {
    vendorId: input.vendorId,
    include: includeSection("orderCoverageLeads"),
    detailLimit: input.detailLimit,
  });
  return {
    allSections,
    includeSet,
    needFullSenderAttributions,
    senderAttributions,
    allMembers,
    members,
    vendors: scopedVendors,
    accounts,
    settings,
    observed,
    linked,
    controls,
    cursorRows,
    importRuns,
    discoveryRuns,
    targets,
    unresolvedEmails,
    orderCoverageLeads: orderCoverageLeadsResult.items,
    orderCoverageLeadCount: orderCoverageLeadsResult.totalCount,
    chargeGaps,
  };
}

const MCP_EVIDENCE_PREVIEW_CAP = 5;

function compactSenderAttribution(
  attribution: SenderAttribution,
  detailLimit: number | undefined,
): SenderAttribution {
  if (detailLimit === undefined) return attribution;
  if (attribution.evidence.length <= MCP_EVIDENCE_PREVIEW_CAP)
    return attribution;
  return {
    ...attribution,
    evidence: attribution.evidence.slice(0, MCP_EVIDENCE_PREVIEW_CAP),
  };
}

type LoadedMailCoverage = Awaited<ReturnType<typeof loadMailCoverage>>;

function paginateCoverageRows<
  Row extends Parameters<typeof compareMailCoverageRowsByUrgency>[0] & {
    vendorAccountName: string | null;
    searchTerms: string[];
  },
>(allRows: readonly Row[], input: MailCoverageInput) {
  const searchNeedle = input.search?.toLowerCase();
  const filteredRows = allRows.filter((row) => {
    if (input.view && !mailCoverageRowInView(row, input.view)) return false;
    if (input.state && row.state !== input.state) return false;
    if (searchNeedle) {
      const haystack = [
        row.vendorName,
        row.vendorAccountName ?? "",
        ...row.searchTerms,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(searchNeedle)) return false;
    }
    return true;
  });
  const rowsByState = {
    no_search_identity: 0,
    not_started: 0,
    in_progress: 0,
    no_matches: 0,
    matches_found: 0,
    complete: 0,
  };
  for (const row of filteredRows) rowsByState[row.state] += 1;
  const isPaged = input.offset !== undefined || input.limit !== undefined;
  const orderedRows = isPaged
    ? [...filteredRows].sort(compareMailCoverageRowsByUrgency)
    : filteredRows;
  const pageOffset = input.offset ?? 0;
  const rows = isPaged
    ? orderedRows.slice(
        pageOffset,
        input.limit !== undefined ? pageOffset + input.limit : undefined,
      )
    : orderedRows;
  const totalCount = isPaged ? orderedRows.length : undefined;
  const nextOffset = isPaged
    ? pageOffset + rows.length < orderedRows.length
      ? pageOffset + rows.length
      : null
    : undefined;
  return {
    rows,
    totalRows: filteredRows.length,
    rowsByState,
    totalCount,
    nextOffset,
  };
}

function indexObservedAndLinked(
  observed: readonly ObservedCoverageRow[],
  linked: readonly LinkedCoverageRow[],
) {
  const observedByMailbox = new Map<string, ObservedCoverageRow[]>();
  const observedBySender = new Map<string, ObservedCoverageRow[]>();
  for (const row of observed) {
    const mailboxKey = `${row.memberId}/${row.mailboxId}`;
    const mailboxList = observedByMailbox.get(mailboxKey);
    if (mailboxList) mailboxList.push(row);
    else observedByMailbox.set(mailboxKey, [row]);
    const address = senderAddress(row.sender);
    if (address) {
      const senderKey = `${mailboxKey}/${address}`;
      const senderList = observedBySender.get(senderKey);
      if (senderList) senderList.push(row);
      else observedBySender.set(senderKey, [row]);
    }
  }
  const linkedBySender = new Map<string, LinkedCoverageRow[]>();
  for (const row of linked) {
    const address = senderAddress(row.sender);
    if (!address) continue;
    const senderKey = `${row.memberId}/${row.mailboxId}/${address}`;
    const list = linkedBySender.get(senderKey);
    if (list) list.push(row);
    else linkedBySender.set(senderKey, [row]);
  }
  return { observedByMailbox, observedBySender, linkedBySender };
}

function projectSenderCoverageSection(params: {
  members: LoadedMailCoverage["members"];
  targets: LoadedMailCoverage["targets"];
  cursors: Map<string, ReturnType<typeof mailboxCoverage.parse> | null>;
  observedBySender: Map<string, ObservedCoverageRow[]>;
  linkedBySender: Map<string, LinkedCoverageRow[]>;
  attributionBySender: Map<string, SenderAttribution>;
  include: boolean;
  detailLimit: number | undefined;
}) {
  const {
    members,
    targets,
    cursors,
    observedBySender,
    linkedBySender,
    attributionBySender,
    include,
    detailLimit,
  } = params;
  let senderCoverageCount = 0;
  for (const member of members) {
    const target = targets.find(
      (row) =>
        row.ledgerPartyId === member.ledgerPartyId &&
        row.mailboxId === member.mailboxId,
    );
    for (const query of target?.scopedQueries ?? [])
      if (query.key.startsWith("sender:")) senderCoverageCount += 1;
  }
  if (!include) return { senderCoverageCount, senderCoverage: [] };
  const allSenderCoverage = members.flatMap((member) => {
    const coverage =
      cursors.get(`${member.ledgerPartyId}/${member.mailboxId}`) ?? null;
    const target = targets.find(
      (row) =>
        row.ledgerPartyId === member.ledgerPartyId &&
        row.mailboxId === member.mailboxId,
    );
    return (target?.scopedQueries ?? [])
      .filter((query) => query.key.startsWith("sender:"))
      .map((query) => {
        const sender = query.key.slice("sender:".length);
        const position = currentScopedPosition(coverage, query);
        const senderKey = `${member.ledgerPartyId}/${member.mailboxId}/${sender}`;
        const counts = observedBySender.get(senderKey) ?? [];
        const sum = (
          field:
            | "scanned"
            | "classified"
            | "retained"
            | "related"
            | "imported"
            | "linkedEmails"
            | "sellerUnresolved",
        ) => counts.reduce((total, row) => total + row[field], 0);
        const purchases = new Set(
          (linkedBySender.get(senderKey) ?? []).flatMap(
            (row) => row.purchaseIds,
          ),
        );
        const attribution = attributionBySender.get(sender) ?? {
          sender,
          state: broadcastSender(sender) ? "shared" : "unmapped",
          origin: null,
          vendorId: null,
          vendors: [],
          evidenceCount: 0,
          evidence: [],
        };
        return {
          mailboxId: member.mailboxId,
          sender,
          attribution: compactSenderAttribution(attribution, detailLimit),
          query: query.query,
          state: position?.completed
            ? ("complete" as const)
            : position?.pageToken
              ? ("in_progress" as const)
              : ("not_started" as const),
          completedAt: position?.completedAt ?? null,
          runId: position?.runId ?? null,
          scanned: sum("scanned"),
          classified: sum("classified"),
          retained: sum("retained"),
          related: sum("related"),
          imported: sum("imported"),
          linkedEmails: sum("linkedEmails"),
          linkedPurchases: purchases.size,
          sellerUnresolved: sum("sellerUnresolved"),
        };
      });
  });
  return {
    senderCoverageCount,
    senderCoverage:
      detailLimit !== undefined
        ? allSenderCoverage.slice(0, detailLimit)
        : allSenderCoverage,
  };
}

function projectUnmatchedMerchantsSection(params: {
  members: LoadedMailCoverage["members"];
  isFirstMailbox: (member: LoadedMailCoverage["members"][number]) => boolean;
  targets: LoadedMailCoverage["targets"];
  cursors: Map<string, ReturnType<typeof mailboxCoverage.parse> | null>;
  chargeGaps: LoadedMailCoverage["chargeGaps"];
  include: boolean;
  detailLimit: number | undefined;
}) {
  const {
    members,
    isFirstMailbox,
    targets,
    cursors,
    chargeGaps,
    include,
    detailLimit,
  } = params;
  let unmatchedMerchantCount = 0;
  for (const member of members) {
    if (!isFirstMailbox(member)) continue;
    for (const gap of chargeGaps) {
      if (!gap.vendorId && gap.members.has(member.ledgerPartyId))
        unmatchedMerchantCount += 1;
    }
  }
  if (!include) return { unmatchedMerchantCount, unmatchedMerchants: [] };
  const allUnmatchedMerchants = members.flatMap((member) => {
    if (!isFirstMailbox(member)) return [];
    const coverage =
      cursors.get(`${member.ledgerPartyId}/${member.mailboxId}`) ?? null;
    const target = targets.find(
      (row) =>
        row.ledgerPartyId === member.ledgerPartyId &&
        row.mailboxId === member.mailboxId,
    );
    return chargeGaps.flatMap((gap) => {
      const total = gap.members.get(member.ledgerPartyId);
      if (gap.vendorId || !total) return [];
      const query = target?.scopedQueries.find(
        (entry) => entry.key === gap.key,
      );
      const position = query ? currentScopedPosition(coverage, query) : null;
      return [
        {
          mailboxId: member.mailboxId,
          key: gap.key,
          merchant: gap.merchant,
          charges: total.count,
          amount: minorToMoney(total.minor),
          candidates: gap.candidates.map((candidate) => ({
            id: candidate.id,
            name: candidate.name,
          })),
          state: position?.completed
            ? ("complete" as const)
            : position?.pageToken
              ? ("in_progress" as const)
              : ("not_started" as const),
          completedAt: position?.completedAt ?? null,
          runId: position?.runId ?? null,
        },
      ];
    });
  });
  // The largest gap first, then by merchant for a stable order.
  allUnmatchedMerchants.sort(
    (a, b) => b.amount - a.amount || a.merchant.localeCompare(b.merchant),
  );
  return {
    unmatchedMerchantCount,
    unmatchedMerchants:
      detailLimit !== undefined
        ? allUnmatchedMerchants.slice(0, detailLimit)
        : allUnmatchedMerchants,
  };
}

function projectDiscoverySection(params: {
  members: LoadedMailCoverage["members"];
  cursorRows: LoadedMailCoverage["cursorRows"];
  targets: LoadedMailCoverage["targets"];
  discoveryRuns: LoadedMailCoverage["discoveryRuns"];
  observedByMailbox: Map<string, ObservedCoverageRow[]>;
}) {
  const { members, cursorRows, targets, discoveryRuns, observedByMailbox } =
    params;
  return members.map((member) => {
    const cursor = cursorRows.find(
      (row) =>
        row.memberId === member.ledgerPartyId &&
        row.mailboxId === member.mailboxId,
    );
    const coverage = cursor?.coverage
      ? mailboxCoverage.parse(cursor.coverage)
      : null;
    const target = targets.find(
      (row) =>
        row.ledgerPartyId === member.ledgerPartyId &&
        row.mailboxId === member.mailboxId,
    );
    const queries = (target?.scopedQueries ?? []).map((query) =>
      currentScopedPosition(coverage, query),
    );
    const active = discoveryRuns.find(
      (row) =>
        row.mailboxId === member.mailboxId &&
        row.failureCode !== "controlled_mail_queued",
    );
    const counts =
      observedByMailbox.get(`${member.ledgerPartyId}/${member.mailboxId}`) ??
      [];
    const sum = (
      field:
        | "scanned"
        | "classified"
        | "retained"
        | "pending"
        | "unsettled"
        | "imported"
        | "sellerUnresolved",
    ) => counts.reduce((total, row) => total + row[field], 0);
    return {
      mailboxId: member.mailboxId,
      lastPolledAt: cursor?.lastPolledAt?.toISOString() ?? null,
      newMailCatchupPending: coverage
        ? coverage.history.pageToken !== null
        : null,
      runId: active?.id ?? null,
      runStatus: active?.status ?? null,
      searchesCompleted: queries.filter((query) => query?.completed).length,
      searchesTotal: queries.length,
      scanned: sum("scanned"),
      classified: sum("classified"),
      retained: sum("retained"),
      pending: sum("pending"),
      unsettled: sum("unsettled"),
      imported: sum("imported"),
      sellerUnresolved: sum("sellerUnresolved"),
    };
  });
}

function collectTruncatedSections(params: {
  includeSenderAttributions: boolean;
  senderAttributionCount: number | null;
  senderAttributionsReturned: number;
  senderCoverageCount: number;
  senderCoverageReturned: number;
  unmatchedMerchantCount: number;
  unmatchedMerchantsReturned: number;
  orderCoverageLeadCount: number;
  orderCoverageLeadsReturned: number;
  unresolvedEmailCount: number;
  unresolvedEmailsReturned: number;
}): MailCoverageSection[] {
  const truncated: MailCoverageSection[] = [];
  if (
    !params.includeSenderAttributions ||
    (params.senderAttributionCount !== null &&
      params.senderAttributionsReturned < params.senderAttributionCount)
  )
    truncated.push("senderAttributions");
  if (params.senderCoverageCount > params.senderCoverageReturned)
    truncated.push("senderCoverage");
  if (params.unmatchedMerchantCount > params.unmatchedMerchantsReturned)
    truncated.push("unmatchedMerchants");
  if (params.orderCoverageLeadCount > params.orderCoverageLeadsReturned)
    truncated.push("orderCoverageLeads");
  if (params.unresolvedEmailCount > params.unresolvedEmailsReturned)
    truncated.push("unresolvedEmails");
  return truncated;
}

function projectMailCoverage(
  state: LoadedMailCoverage,
  viewerUserId: string,
  input: MailCoverageInput,
): MailCoverage {
  const {
    allSections,
    includeSet,
    needFullSenderAttributions,
    senderAttributions,
    allMembers,
    members,
    vendors,
    accounts,
    settings,
    observed,
    linked,
    controls,
    cursorRows,
    importRuns,
    discoveryRuns,
    targets,
    unresolvedEmails,
    chargeGaps,
  } = state;
  const includeSection = (section: MailCoverageSection) =>
    allSections || includeSet.has(section);
  const vendorCharges = new Map<string, { count: number; minor: bigint }>();
  for (const gap of chargeGaps) {
    if (!gap.vendorId) continue;
    for (const [memberId, total] of gap.members) {
      const id = `${gap.vendorId}/${memberId}`;
      const current = vendorCharges.get(id) ?? { count: 0, minor: 0n };
      current.count += total.count;
      current.minor += total.minor;
      vendorCharges.set(id, current);
    }
  }
  const attributionBySender = new Map(
    senderAttributions.map((row) => [row.sender, row]),
  );
  const terms = new Map(
    vendors.map((row) => [
      row.id,
      vendorSearchTerms({
        ...row,
        orderEmailSenders: row.orderEmailSenders.filter(
          (address) =>
            attributionBySender.get(address.trim().toLowerCase())?.vendorId ===
            row.shortcode,
        ),
      }),
    ]),
  );
  const vendorQueries = new Map(
    vendors.map((row) => [
      row.id,
      vendorMailQueries(row.id, terms.get(row.id) ?? []),
    ]),
  );
  const identities = new Map<string, Set<string>>();
  for (const row of vendors) {
    for (const term of terms.get(row.id) ?? []) {
      const ids = identities.get(term) ?? new Set<string>();
      ids.add(row.id);
      identities.set(term, ids);
    }
  }
  const observedCounts = new Map<
    string,
    { scanned: number; classified: number; retained: number }
  >();
  const key = (vendorId: string, memberId: string, mailboxId: string) =>
    `${vendorId}/${memberId}/${mailboxId}`;
  const matchingVendors = (
    sender: string | null,
    attributedVendorId: string | null,
  ) => {
    const address = senderAddress(sender);
    const domain = address ? distinctSenderDomain(address) : null;
    // Discovery hints and explicit sender proof are not the only evidence: accepted links also establish scope below.
    return new Set([
      ...(address ? (identities.get(address) ?? []) : []),
      ...(domain ? (identities.get(domain) ?? []) : []),
      ...(attributedVendorId ? [attributedVendorId] : []),
    ]);
  };
  for (const row of observed) {
    const matching = matchingVendors(row.sender, row.vendorId);
    for (const vendorId of matching) {
      const id = key(vendorId, row.memberId, row.mailboxId);
      const current = observedCounts.get(id) ?? {
        scanned: 0,
        classified: 0,
        retained: 0,
      };
      current.scanned += row.scanned;
      current.classified += row.classified;
      current.retained += row.retained;
      observedCounts.set(id, current);
    }
  }
  const links = new Map<
    string,
    { emails: number; retained: number; purchases: Set<string> }
  >();
  for (const row of linked) {
    const id = key(row.vendorId, row.memberId, row.mailboxId);
    const associated = links.get(id) ?? {
      emails: 0,
      retained: 0,
      purchases: new Set<string>(),
    };
    associated.emails += row.emails;
    associated.retained += row.retained;
    for (const purchaseId of row.purchaseIds)
      associated.purchases.add(purchaseId);
    links.set(id, associated);
    // Each Email has one sender/proof group. Add authoritative linked evidence only if discovery matching did not already count it.
    if (
      !matchingVendors(row.sender, row.attributedVendorId).has(row.vendorId)
    ) {
      const counts = observedCounts.get(id) ?? {
        scanned: 0,
        classified: 0,
        retained: 0,
      };
      counts.scanned += row.emails;
      counts.classified += row.classified;
      counts.retained += row.retained;
      observedCounts.set(id, counts);
    }
  }
  const controlRuns = new Map<string, MailCoverageRow["controlledRun"]>();
  const completedSearches = completedControlledSearches(controls);
  const importsByParent = new Map<
    string,
    NonNullable<MailCoverageRow["controlledRun"]>["imports"]
  >();
  for (const child of importRuns) {
    if (!child.parentId) continue;
    const imports = importsByParent.get(child.parentId) ?? {
      running: 0,
      paused: 0,
      needsReview: 0,
      failed: 0,
      completed: 0,
    };
    switch (child.status) {
      case "running":
        imports.running += child.total;
        break;
      case "paused":
      case "paused_auth":
      case "paused_offline":
        imports.paused += child.total;
        break;
      case "needs_review":
        imports.needsReview += child.total;
        break;
      case "failed":
      case "dispatch_failed":
        imports.failed += child.total;
        break;
      case "completed":
        imports.completed += child.total;
        break;
      case "cancelled":
        break;
    }
    importsByParent.set(child.parentId, imports);
  }
  for (const control of controls) {
    if (!control.vendorId || !control.ledgerPartyId) continue;
    const id = key(control.vendorId, control.ledgerPartyId, control.mailboxId);
    if (controlRuns.has(id)) continue;
    const scope = mailboxDiscoveryInput.shape.controlled.safeParse(
      control.controlled ?? undefined,
    );
    controlRuns.set(
      id,
      mailCoverageRow.shape.controlledRun.parse({
        id: control.id,
        status: control.status,
        queued: control.failureCode === "controlled_mail_queued",
        phase: control.phase,
        from: scope.data?.from ?? null,
        to: scope.data?.to ?? null,
        imports: importsByParent.get(control.internalId) ?? {
          running: 0,
          paused: 0,
          needsReview: 0,
          failed: 0,
          completed: 0,
        },
      }),
    );
  }
  const accountCodes = new Map(
    accounts.map((row) => [`${row.vendorId}/${row.memberId}`, row]),
  );
  const cursors = new Map(
    cursorRows.map((row) => [
      `${row.memberId}/${row.mailboxId}`,
      row.coverage ? mailboxCoverage.parse(row.coverage) : null,
    ]),
  );
  const mailboxes = members.map((member, index) => ({
    mailboxId: member.mailboxId,
    memberId: member.memberShortcode,
    memberName: member.name,
    // The provider's numeric account ID is not a readable mailbox name.
    label:
      members.filter((other) => other.ledgerPartyId === member.ledgerPartyId)
        .length > 1
        ? `${member.name} · Gmail ${members.slice(0, index + 1).filter((other) => other.ledgerPartyId === member.ledgerPartyId).length}`
        : `${member.name} · Gmail`,
    enabled: settings.enabledMailboxes.includes(member.mailboxId),
    resumeEnabled:
      settings.controlledPauses.find(
        (pause) => pause.mailboxId === member.mailboxId,
      )?.enabledBefore ?? null,
    canControl: member.userId === viewerUserId,
  }));
  const isFirstMailbox = (member: (typeof members)[number]) =>
    allMembers.find((other) => other.ledgerPartyId === member.ledgerPartyId)
      ?.mailboxId === member.mailboxId;
  const allRows = members.flatMap((member) => {
    const coverage =
      cursors.get(`${member.ledgerPartyId}/${member.mailboxId}`) ?? null;
    const target = targets.find(
      (entry) =>
        entry.mailboxId === member.mailboxId &&
        entry.ledgerPartyId === member.ledgerPartyId,
    );
    const active = discoveryRuns.find(
      (entry) =>
        entry.mailboxId === member.mailboxId &&
        entry.failureCode !== "controlled_mail_queued",
    );

    const ordered = orderedMailSearches(
      coverage,
      target?.scopedQueries ?? [],
      target?.recentChargeKeys,
    );
    const queryKey = (query: { key: string; query: string }) =>
      JSON.stringify([query.key, query.query]);
    // Positions count all pending targeted queries, including unmatched-charge queries.
    const pendingPositions = new Map<string, number>();
    let pendingCount = 0;
    for (const { query, state } of ordered) {
      if (state === "done") continue;
      const id = queryKey(query);
      pendingCount += 1;
      if (!pendingPositions.has(id)) pendingPositions.set(id, pendingCount);
    }
    // A pending cursor is not proof that the worker is processing this query now.
    const activeQueryKey = active?.activeQueryKey;
    const pause = settings.controlledPauses.some(
      (entry) => entry.mailboxId === member.mailboxId,
    );
    const enabled = settings.enabledMailboxes.includes(member.mailboxId);
    // Charges belong to the member; one mailbox row carries them so totals add up.
    const firstMailbox = isFirstMailbox(member);
    return vendors.map((row) => {
      const searchTerms = terms.get(row.id) ?? [];
      const queries = vendorQueries.get(row.id) ?? [];
      const searched = queries.map((query) =>
        currentScopedPosition(
          coverage,
          query,
          completedSearches.get(
            key(row.id, member.ledgerPartyId, member.mailboxId),
          ),
        ),
      );
      const complete = searched.filter((entry) => entry?.completed).length;
      const counts = observedCounts.get(
        key(row.id, member.ledgerPartyId, member.mailboxId),
      ) ?? { scanned: 0, classified: 0, retained: 0 };
      const associated = links.get(
        key(row.id, member.ledgerPartyId, member.mailboxId),
      );
      const allCountsKnown = searched.every(
        (entry) => entry?.messageCount !== undefined,
      );
      const hasMatches = searched.some(
        (entry) => (entry?.messageCount ?? 0) > 0,
      );
      const state: MailCoverageRow["state"] =
        queries.length === 0
          ? "no_search_identity"
          : complete === queries.length
            ? allCountsKnown
              ? hasMatches
                ? "matches_found"
                : "no_matches"
              : "complete"
            : searched.some(
                  (entry) =>
                    entry && (entry.completed || entry.pageToken !== null),
                )
              ? "in_progress"
              : "not_started";
      const controlledRun =
        controlRuns.get(key(row.id, member.ledgerPartyId, member.mailboxId)) ??
        null;
      const queued = queries.flatMap((query) => {
        const position = pendingPositions.get(queryKey(query));
        return position === undefined ? [] : [position];
      });
      const position = queued.length ? Math.min(...queued) : null;
      const running =
        active?.status === "running" &&
        !!activeQueryKey &&
        queries.some((query) => query.key === activeQueryKey);
      const queue = summarizeQueue({
        controlledRun,
        running,
        position,
        active,
        pause,
        enabled,
      });
      const dates = searched
        .flatMap((entry) => (entry?.completedAt ? [entry.completedAt] : []))
        .sort();
      const charges = firstMailbox
        ? vendorCharges.get(`${row.shortcode}/${member.ledgerPartyId}`)
        : undefined;
      return {
        key: `${row.shortcode}/${member.mailboxId}`,
        vendorId: row.shortcode,
        vendorName: row.name,
        vendorAccountId:
          accountCodes.get(`${row.id}/${member.ledgerPartyId}`)?.shortcode ??
          null,
        vendorAccountName:
          accountCodes.get(`${row.id}/${member.ledgerPartyId}`)?.name ?? null,
        mailboxId: member.mailboxId,
        memberId: member.memberShortcode,
        searchTerms,
        domains: [vendorWebsiteDomain(row.website)].filter(
          (domain): domain is string => domain !== null,
        ),
        senderAddresses: row.orderEmailSenders,
        state,
        searchesCompleted: complete,
        searchesTotal: queries.length,
        searches: queries.map((query, index) => {
          const position = searched[index];
          return {
            query: query.query,
            state: position?.completed
              ? "complete"
              : position && position.pageToken !== null
                ? "in_progress"
                : "not_started",
            completedAt: position?.completedAt ?? null,
            runId: position?.runId ?? null,
            queuePosition: pendingPositions.get(queryKey(query)) ?? null,
          };
        }),
        searchGap: queries.length
          ? null
          : vendorSearchGap(
              row,
              (address) =>
                attributionBySender.get(address.trim().toLowerCase())
                  ?.vendorId === row.shortcode,
            ),
        queue,
        lastSearchedAt: dates.at(-1) ?? null,
        controlledRun:
          controlRuns.get(
            key(row.id, member.ledgerPartyId, member.mailboxId),
          ) ?? null,
        ...counts,
        linkedEmails: associated?.emails ?? 0,
        linkedRetainedEmails: associated?.retained ?? 0,
        unlinkedOrderEmails: Math.max(
          0,
          counts.retained - (associated?.retained ?? 0),
        ),
        linkedPurchases: associated?.purchases.size ?? 0,
        linkedPurchaseIds: (() => {
          const sorted = [...(associated?.purchases ?? [])].sort();
          return input.detailLimit !== undefined
            ? sorted.slice(0, input.detailLimit)
            : sorted;
        })(),
        unallocatedCharges: {
          count: charges?.count ?? 0,
          amount: minorToMoney(charges?.minor ?? 0n),
        },
      };
    });
  });
  const { rows, totalRows, rowsByState, totalCount, nextOffset } =
    paginateCoverageRows(allRows, input);
  const { observedByMailbox, observedBySender, linkedBySender } =
    indexObservedAndLinked(observed, linked);

  const discovery = projectDiscoverySection({
    members,
    cursorRows,
    targets,
    discoveryRuns,
    observedByMailbox,
  });
  const { senderCoverageCount, senderCoverage } = projectSenderCoverageSection({
    members,
    targets,
    cursors,
    observedBySender,
    linkedBySender,
    attributionBySender,
    include: includeSection("senderCoverage"),
    detailLimit: input.detailLimit,
  });
  const { unmatchedMerchantCount, unmatchedMerchants } =
    projectUnmatchedMerchantsSection({
      members,
      isFirstMailbox,
      targets,
      cursors,
      chargeGaps,
      include: includeSection("unmatchedMerchants"),
      detailLimit: input.detailLimit,
    });

  const senderAttributionsOut = includeSection("senderAttributions")
    ? (input.detailLimit !== undefined
        ? senderAttributions.slice(0, input.detailLimit)
        : senderAttributions
      ).map((row) => compactSenderAttribution(row, input.detailLimit))
    : [];
  const connectedMailboxIds = new Set(
    members.map((member) => member.mailboxId),
  );
  const allUnresolvedEmails = includeSection("unresolvedEmails")
    ? unresolvedEmails
        .filter((row) => connectedMailboxIds.has(row.mailboxId))
        .map((row) => ({
          ...row,
          receivedAt: row.receivedAt
            ? new Date(row.receivedAt).toISOString()
            : null,
        }))
    : [];
  const unresolvedEmailsOut =
    input.detailLimit !== undefined
      ? allUnresolvedEmails.slice(0, input.detailLimit)
      : allUnresolvedEmails;

  const unresolvedEmailCount = discovery.reduce(
    (total, row) => total + row.sellerUnresolved,
    0,
  );
  const senderAttributionCount = needFullSenderAttributions
    ? senderAttributions.length
    : null;
  const truncatedSections = collectTruncatedSections({
    includeSenderAttributions: includeSection("senderAttributions"),
    senderAttributionCount,
    senderAttributionsReturned: senderAttributionsOut.length,
    senderCoverageCount,
    senderCoverageReturned: senderCoverage.length,
    unmatchedMerchantCount,
    unmatchedMerchantsReturned: unmatchedMerchants.length,
    orderCoverageLeadCount: state.orderCoverageLeadCount,
    orderCoverageLeadsReturned: state.orderCoverageLeads.length,
    unresolvedEmailCount,
    unresolvedEmailsReturned: unresolvedEmailsOut.length,
  });

  return mailCoverage.parse({
    orderCoverageLeads: state.orderCoverageLeads,
    senderAttributions: senderAttributionsOut,
    mailboxes,
    rows,
    discovery,
    senderCoverage,
    unmatchedMerchants,
    unresolvedEmails: unresolvedEmailsOut,
    summary: {
      totalRows,
      rowsByState,
      senderAttributionCount,
      senderCoverageCount,
      unmatchedMerchantCount,
      orderCoverageLeadCount: state.orderCoverageLeadCount,
      unresolvedEmailCount,
      truncatedSections,
    },
    ...(totalCount !== undefined ? { totalCount } : {}),
    ...(nextOffset !== undefined ? { nextOffset } : {}),
  });
}
