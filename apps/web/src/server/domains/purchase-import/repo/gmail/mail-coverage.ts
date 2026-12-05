import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import { bindingBasis } from "@cubby/schemas/kernel/machinery";
import {
  mailCoverage,
  mailCoverageRow,
  orderCoverageLead,
  type OrderCoverageLead,
  type MailCoverage,
  type MailCoverageRow,
} from "@cubby/schemas/mail-coverage";
import {
  mailboxCoverage,
  mailboxClassification,
  emailStatus,
  mergeMailboxQueries,
  currentScopedPosition,
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { minorToMoney } from "@cubby/shared";
import { ACTIVE_RUN_STATUSES } from "@cubby/shared/client-constants";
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
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  email,
  ledgerParty,
  shopOrder,
  mailboxCursor,
  orderMail,
  purchase,
  run,
  vendor,
  vendorAccount,
} from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { emailLinkDecisionsSql } from "~/server/domains/email/repo/email-decision-sql";
import { acceptedOrderPurchasesSql } from "~/server/domains/purchase-import/repo/accepted-order-read";
import { completedControlledSearches } from "~/server/domains/purchase-import/repo/controlled-mail-import";
import { readMailImportSettings } from "~/server/domains/purchase-import/repo/mail-import-settings";
import { readSenderAttributions } from "~/server/domains/purchase-import/repo/sender-attribution-read";

import {
  chargeSearchKey,
  listCoverageMailboxes,
  listGmailSyncTargets,
  listUnallocatedCharges,
  type UnallocatedCharge,
} from "./targets";
import { vendorSearchGap, vendorSearchTerms } from "./vendor-identity";
import { vendorMailQueries } from "./vendor-mail-scope";

const activeRunStatuses = new Set<string>(ACTIVE_RUN_STATUSES);

/**
 * Load all accepted and linked `(emailId, purchaseId)` pairs in one set-based
 * pass so coverage queries never run correlated `"Decision"` scans per Email.
 */
async function loadEmailPurchaseEvidence(db: Database) {
  const { rows } = await getDb(db).execute<{
    emailId: string;
    purchaseId: string;
    isAccepted: boolean;
  }>(sql`
    WITH link_decisions AS MATERIALIZED (
      SELECT * FROM ${emailLinkDecisionsSql}
    ), evidence AS (
      SELECT e.id AS "emailId", p.id AS "purchaseId", true AS "isAccepted"
      FROM ${acceptedOrderPurchasesSql} accepted
      JOIN "Email" e ON e.id = accepted."emailId"
        AND e."ledgerPartyId" = accepted."ledgerPartyId"
        AND ${notDeleted("e")}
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
      JOIN "Purchase" p ON p.id = decision."purchaseId"
        AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId"
        AND ${notDeleted("account")}
      WHERE decision.active
        AND decision.decision IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
        AND (event."supersededAt" IS NULL OR decision.authority = ${feedbackAuthority.enum.member})
        AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = e."ledgerPartyId")
      UNION ALL
      SELECT e.id AS "emailId", p.id AS "purchaseId", false AS "isAccepted"
      FROM "EvidenceBinding" binding
      JOIN "OrderMailEvent" event ON event.id::text = binding."factId"
        AND event."supersededAt" IS NULL
      JOIN "Email" e ON e.id::text = binding."scopeKey"
        AND e."orderMailId" = event."orderMailId"
        AND e.checksum = split_part(binding."eventKey", ':', 2)
        AND ${notDeleted("e")}
      JOIN "Entity" target ON target.id::text = split_part(binding."eventKey", ':', 1)
      JOIN "Purchase" p ON p.id = coalesce(target."mergedIntoId", target.id)
        AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId"
        AND ${notDeleted("account")}
      WHERE binding."scopeKind" = 'emailState'
        AND binding."factKind" = 'email.order-event'
        AND binding.basis = ${sqlEnumConstant(bindingBasis, bindingBasis.enum.proven)}
        AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = e."ledgerPartyId")
        AND NOT EXISTS (
          SELECT 1 FROM link_decisions choice
          WHERE choice."originalId" = event."orderMailId"
            AND choice.active
            AND (
              (choice."eventId" = event.id AND choice.decision = ${emailLinkEvidenceKind.enum.linked})
              OR ((choice."eventId" IS NULL OR choice."eventId" = event.id)
                AND choice."purchaseId" = p.id)
            )
        )
    )
    SELECT "emailId"::text AS "emailId", "purchaseId"::text AS "purchaseId",
      bool_or("isAccepted") AS "isAccepted"
    FROM evidence
    GROUP BY "emailId", "purchaseId"
  `);
  return rows;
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

/** Complete household report; grouped metadata avoids a query per Vendor/mailbox row. */
export async function readMailCoverage(
  db: Database,
  viewerUserId: string,
  resolveVendorNames: VendorNameResolver,
): Promise<MailCoverage> {
  return projectMailCoverage(
    await loadMailCoverage(db, resolveVendorNames),
    viewerUserId,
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
): Promise<OrderCoverageLead[]> {
  const rows = await getDb(db)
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
    .where(
      and(
        notDeleted(shopOrder),
        eq(shopOrder.source, "email"),
        isNull(shopOrder.linkedPurchaseId),
      ),
    )
    .orderBy(desc(shopOrder.placedAt), shopOrder.shortcode);
  return rows.map(({ placedAt, ...row }) =>
    orderCoverageLead.parse({
      ...row,
      sourceKind: "shop_order",
      placedDate: placedAt && householdLocalDate(placedAt),
    }),
  );
}

async function loadMailCoverage(
  db: Database,
  resolveVendorNames: VendorNameResolver,
) {
  // Run coverage reads sequentially so MCP's 1-connection bounded-stale pool
  // (3s acquire timeout) never queues parallel scans into connection timeouts.
  const senderAttributions = await readSenderAttributions(db);
  const charges = await listUnallocatedCharges(db);
  const members = await listCoverageMailboxes(db);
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
  const accounts = await getDb(db)
    .select({
      vendorId: vendorAccount.vendorId,
      memberId: vendorAccount.ledgerPartyId,
      shortcode: vendorAccount.shortcode,
      name: vendorAccountLabelSql,
    })
    .from(vendorAccount)
    .where(notDeleted(vendorAccount));
  const settings = await readMailImportSettings(db);
  const evidencePairs = await loadEmailPurchaseEvidence(db);
  const linkedEmailIds = [...new Set(evidencePairs.map((row) => row.emailId))];
  const importedEmailIds = [
    ...new Set(
      evidencePairs.filter((row) => row.isAccepted).map((row) => row.emailId),
    ),
  ];
  const hasPurchase = linkedEmailIds.length
    ? sql`${email.id} = ANY(${uuidArrayParam(linkedEmailIds)})`
    : sql`false`;
  const hasImport = importedEmailIds.length
    ? sql`${email.id} = ANY(${uuidArrayParam(importedEmailIds)})`
    : sql`false`;
  const sellerUnresolved = sql`${email.classification} = ${mailboxClassification.enum.related} AND ${orderMail.id} IS NOT NULL AND ${email.contentClearedAt} IS NULL AND ${orderMail.vendorId} IS NULL AND NOT (${hasPurchase})`;
  const observed = await getDb(db)
    .select({
      mailboxId: email.mailboxId,
      memberId: email.ledgerPartyId,
      sender: email.sender,
      vendorId: orderMail.vendorId,
      related:
        sql<number>`count(*) FILTER (WHERE ${email.classification} = ${mailboxClassification.enum.related})`.mapWith(
          Number,
        ),
      pending:
        sql<number>`count(*) FILTER (WHERE ${email.status} = ${emailStatus.enum.pending})`.mapWith(
          Number,
        ),
      unsettled:
        sql<number>`count(*) FILTER (WHERE ${email.status} = ${emailStatus.enum.unsettled})`.mapWith(
          Number,
        ),
      linkedEmails: sql<number>`count(*) FILTER (WHERE ${hasPurchase})`.mapWith(
        Number,
      ),
      imported: sql<number>`count(*) FILTER (WHERE ${hasImport})`.mapWith(
        Number,
      ),
      sellerUnresolved:
        sql<number>`count(*) FILTER (WHERE ${sellerUnresolved})`.mapWith(
          Number,
        ),
      scanned: count(),
      classified:
        sql<number>`count(*) FILTER (WHERE ${email.classification} IS NOT NULL)`.mapWith(
          Number,
        ),
      retained:
        sql<number>`count(*) FILTER (WHERE ${orderMail.id} IS NOT NULL AND ${email.contentClearedAt} IS NULL)`.mapWith(
          Number,
        ),
    })
    .from(email)
    .leftJoin(
      orderMail,
      and(
        eq(orderMail.id, email.orderMailId),
        eq(orderMail.ledgerPartyId, email.ledgerPartyId),
      ),
    )
    .where(notDeleted(email))
    .groupBy(
      email.mailboxId,
      email.ledgerPartyId,
      email.sender,
      orderMail.vendorId,
    );
  const linked = evidencePairs.length
    ? await getDb(db)
        .select({
          mailboxId: email.mailboxId,
          memberId: email.ledgerPartyId,
          vendorId: purchase.vendorId,
          sender: email.sender,
          attributedVendorId: orderMail.vendorId,
          classified:
            sql<number>`count(DISTINCT ${email.id}) FILTER (WHERE ${email.classification} IS NOT NULL)`.mapWith(
              Number,
            ),
          retained:
            sql<number>`count(DISTINCT ${email.id}) FILTER (WHERE ${orderMail.id} IS NOT NULL AND ${email.contentClearedAt} IS NULL)`.mapWith(
              Number,
            ),
          emails: sql<number>`count(DISTINCT ${email.id})`.mapWith(Number),
          purchaseIds: sql<string[]>`array_agg(DISTINCT ${purchase.shortcode})`,
        })
        .from(
          sql`unnest(${uuidArrayParam(evidencePairs.map((row) => row.emailId))}, ${uuidArrayParam(evidencePairs.map((row) => row.purchaseId))}) AS evidence("emailId", "purchaseId")`,
        )
        .innerJoin(
          email,
          and(sql`${email.id} = evidence."emailId"`, notDeleted(email)),
        )
        .leftJoin(
          orderMail,
          and(
            eq(orderMail.id, email.orderMailId),
            eq(orderMail.ledgerPartyId, email.ledgerPartyId),
          ),
        )
        .innerJoin(
          purchase,
          and(
            sql`${purchase.id} = evidence."purchaseId"`,
            notDeleted(purchase),
          ),
        )
        .groupBy(
          email.mailboxId,
          email.ledgerPartyId,
          purchase.vendorId,
          email.sender,
          orderMail.vendorId,
        )
    : [];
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
    .where(eq(mailboxCursor.provider, "gmail"));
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
        notDeleted(run),
      ),
    )
    .orderBy(desc(run.startedAt), desc(run.id));
  const targets = await listGmailSyncTargets(db, senderAttributions, charges);
  const chargeGaps = await loadChargeGaps(db, charges, resolveVendorNames);
  const orderCoverageLeads = await loadOrderCoverageLeads(db);
  const unresolvedEmails = [];
  for (const member of members) {
    const rows = await getDb(db)
      .select({
        id: email.shortcode,
        mailboxId: email.mailboxId,
        sender: email.sender,
        subject: email.subject,
        receivedAt: email.receivedAt,
      })
      .from(email)
      .leftJoin(
        orderMail,
        and(
          eq(orderMail.id, email.orderMailId),
          eq(orderMail.ledgerPartyId, email.ledgerPartyId),
        ),
      )
      .where(
        and(
          notDeleted(email),
          sellerUnresolved,
          eq(email.mailboxId, member.mailboxId),
          eq(email.ledgerPartyId, member.ledgerPartyId),
        ),
      )
      .orderBy(desc(email.receivedAt), desc(email.id))
      .limit(50);
    unresolvedEmails.push(...rows);
  }
  return {
    senderAttributions,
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
    orderCoverageLeads,
    chargeGaps,
  };
}

function projectMailCoverage(
  state: Awaited<ReturnType<typeof loadMailCoverage>>,
  viewerUserId: string,
): MailCoverage {
  const {
    senderAttributions,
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
    label: member.inbound
      ? `${member.name} · inbox@`
      : members.filter(
            (other) =>
              !other.inbound && other.ledgerPartyId === member.ledgerPartyId,
          ).length > 1
        ? `${member.name} · Gmail ${members.slice(0, index + 1).filter((other) => other.ledgerPartyId === member.ledgerPartyId).length}`
        : `${member.name} · Gmail`,
    enabled: settings.enabledMailboxes.includes(member.mailboxId),
    resumeEnabled:
      settings.controlledPauses.find(
        (pause) => pause.mailboxId === member.mailboxId,
      )?.enabledBefore ?? null,
    canControl: !member.inbound && member.userId === viewerUserId,
  }));
  const isFirstMailbox = (member: (typeof members)[number]) =>
    members.find((other) => other.ledgerPartyId === member.ledgerPartyId)
      ?.mailboxId === member.mailboxId;
  const rows = members.flatMap((member) => {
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

    const ordered = coverage
      ? mergeMailboxQueries(coverage, target?.scopedQueries ?? []).scoped
      : (target?.scopedQueries ?? []).map((query) => ({
          ...query,
          completed: false,
          pageToken: null,
        }));
    const queryKey = (query: { key: string; query: string }) =>
      JSON.stringify([query.key, query.query]);
    const targetQueries = new Set((target?.scopedQueries ?? []).map(queryKey));
    // Positions count all pending targeted queries, including unmatched-charge queries.
    const pendingPositions = new Map<string, number>();
    let pendingCount = 0;
    for (const entry of ordered) {
      const id = queryKey(entry);
      if (entry.completed || !targetQueries.has(id)) continue;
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
      const queries = member.inbound ? [] : (vendorQueries.get(row.id) ?? []);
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
        key: member.inbound
          ? `${row.shortcode}/${member.memberShortcode}/${member.mailboxId}`
          : `${row.shortcode}/${member.mailboxId}`,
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
        linkedPurchaseIds: [...(associated?.purchases ?? [])].sort(),
        unallocatedCharges: {
          count: charges?.count ?? 0,
          amount: minorToMoney(charges?.minor ?? 0n),
        },
      };
    });
  });
  const discovery = members.map((member) => {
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
    const counts = observed.filter(
      (row) =>
        row.memberId === member.ledgerPartyId &&
        row.mailboxId === member.mailboxId,
    );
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
  const senderCoverage = members.flatMap((member) => {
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
        const counts = observed.filter(
          (row) =>
            row.memberId === member.ledgerPartyId &&
            row.mailboxId === member.mailboxId &&
            senderAddress(row.sender) === sender,
        );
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
          linked
            .filter(
              (row) =>
                row.memberId === member.ledgerPartyId &&
                row.mailboxId === member.mailboxId &&
                senderAddress(row.sender) === sender,
            )
            .flatMap((row) => row.purchaseIds),
        );
        return {
          mailboxId: member.mailboxId,
          sender,
          attribution: attributionBySender.get(sender) ?? {
            sender,
            state: broadcastSender(sender) ? "shared" : "unmapped",
            origin: null,
            vendorId: null,
            vendors: [],
            evidenceCount: 0,
            evidence: [],
          },
          query: query.query,
          state: position?.completed
            ? "complete"
            : position?.pageToken
              ? "in_progress"
              : "not_started",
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
  const unmatchedMerchants = members.flatMap((member) => {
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
            ? "complete"
            : position?.pageToken
              ? "in_progress"
              : "not_started",
          completedAt: position?.completedAt ?? null,
          runId: position?.runId ?? null,
        },
      ];
    });
  });
  // The largest gap first, then by merchant for a stable order.
  unmatchedMerchants.sort(
    (a, b) => b.amount - a.amount || a.merchant.localeCompare(b.merchant),
  );
  return mailCoverage.parse({
    orderCoverageLeads: state.orderCoverageLeads,
    senderAttributions,
    mailboxes,
    rows,
    discovery,
    senderCoverage,
    unmatchedMerchants,
    unresolvedEmails: unresolvedEmails
      .filter((row) =>
        members.some((member) => member.mailboxId === row.mailboxId),
      )
      .map((row) => ({
        ...row,
        receivedAt: row.receivedAt?.toISOString() ?? null,
      })),
  });
}
