import {
  parseEntityId,
  runShortcode,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  emailStatus,
  MAIL_DISCOVERY_ADMISSION_WAIT,
  mailboxDiscoveryInput,
  type MailboxScopedPosition,
} from "@cubby/schemas/mailbox-research";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { z } from "zod";

import { historyDeferredEmailSql } from "~/domains/email/server/repo/email-sql";
import {
  admissionRequestedAtSql,
  LEGACY_CONTROLLED_MAIL_WAIT,
} from "~/domains/purchase-import/server/repo/gmail/discovery-admission";
import { vendorSearchTerms } from "~/domains/purchase-import/server/repo/gmail/vendor-identity";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/domains/purchase-import/server/repo/mail-source-identity";
import { senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { email, orderMail, run, vendor } from "~/server/db/retained-tables";

type DiscoveryInput = z.infer<typeof mailboxDiscoveryInput>;
type ControlledScope = NonNullable<DiscoveryInput["controlled"]>;
type ControlledMailScope = DiscoveryInput & { vendorId: VendorId };
/** A new controlled scope never reopens a settled Email or a review stop. */
export const CONTROLLED_MAIL_SOURCE_STATUSES = [
  emailStatus.enum.pending,
  emailStatus.enum.researching,
];

/**
 * The Vendors a controlled request selected. A request for one Vendor names it
 * on its Run, which follows Vendor merges; older requests froze nothing else.
 */
export const controlledVendorIds = (
  request: Pick<typeof run.$inferSelect, "vendorId">,
  controlled: ControlledScope,
): VendorId[] =>
  request.vendorId ? [request.vendorId] : (controlled.vendorIds ?? []);

/** The frozen searches that serve one selected Vendor. */
const controlledQueriesFor = (
  request: Pick<typeof run.$inferSelect, "vendorId">,
  input: DiscoveryInput,
  vendorId: VendorId,
) =>
  request.vendorId
    ? input.scopedQueries
    : input.scopedQueries.filter((query) =>
        input.controlled?.queryVendors?.[query.key]?.includes(vendorId),
      );

/** Controlled requests for any of these Vendors, alone or among several. */
export const controlledRunSelectsVendorSql = (vendorIds: readonly VendorId[]) =>
  or(
    inArray(run.vendorId, [...vendorIds]),
    and(
      isNull(run.vendorId),
      eq(run.trigger, "manual"),
      sql`${run.input}->'controlled'->'vendorIds' ?| ${textArrayParam(vendorIds)}`,
    ),
  );

export type ControlledSeller = { id: VendorId; terms: string[] };

export async function readControlledSellers(
  db: Database,
  vendorIds: readonly VendorId[],
): Promise<ControlledSeller[]> {
  if (!vendorIds.length) return [];
  const rows = await getDb(db)
    .select({
      id: vendor.id,
      website: vendor.website,
      orderEmailSenders: vendor.orderEmailSenders,
    })
    .from(vendor)
    .where(and(inArray(vendor.id, [...vendorIds]), notDeleted(vendor)));
  return rows.map((row) => ({ id: row.id, terms: vendorSearchTerms(row) }));
}

const senderMatchesTerm = (sender: string, term: string) =>
  term.includes("@")
    ? sender === term
    : sender.endsWith(`@${term}`) || sender.endsWith(`.${term}`);

/**
 * The one selected Vendor an original belongs to. A request for one Vendor
 * keeps every original no other Vendor claims. Among several, only recorded
 * attribution or a sender exactly one of them uses proves it; the rest are
 * null, because a child import must stay limited to one Vendor.
 */
export function provenControlledVendor(
  selected: readonly VendorId[],
  sellers: readonly ControlledSeller[],
  source: { vendorId: string | null; sender: string | null },
): VendorId | null {
  if (source.vendorId)
    return selected.find((id) => id === source.vendorId) ?? null;
  if (selected.length === 1) return selected[0] ?? null;
  const sender = senderAddress(source.sender);
  if (!sender) return null;
  const matches = sellers.filter(({ terms }) =>
    terms.some((term) => senderMatchesTerm(sender, term)),
  );
  return matches.length === 1 ? matches[0]!.id : null;
}

type CompletedSearches = Map<string, Map<string, MailboxScopedPosition>>;
type SearchReceipt = Pick<
  typeof run.$inferSelect,
  "vendorId" | "ledgerPartyId" | "status" | "endedAt"
> & { shortcode?: string; input: unknown };

/** Completed all-history requests prove coverage even after request cursors are pruned. */
export function completedControlledSearches(
  rows: readonly SearchReceipt[],
): CompletedSearches {
  const result: CompletedSearches = new Map();
  for (const row of rows) {
    const input = mailboxDiscoveryInput.safeParse(row.input);
    if (
      !row.ledgerPartyId ||
      row.status !== "completed" ||
      !input.success ||
      !input.data.controlled ||
      input.data.controlled.from ||
      input.data.controlled.to
    )
      continue;
    for (const vendorId of controlledVendorIds(row, input.data.controlled)) {
      const key = `${vendorId}/${row.ledgerPartyId}/${input.data.mailboxId}`;
      const queries =
        result.get(key) ?? new Map<string, MailboxScopedPosition>();
      for (const query of controlledQueriesFor(row, input.data, vendorId)) {
        if (!queries.has(query.query))
          queries.set(query.query, {
            ...query,
            pageToken: null,
            completed: true,
            completedAt: row.endedAt?.toISOString(),
            ...(row.shortcode
              ? { runId: runShortcode.parse(row.shortcode) }
              : {}),
          });
      }
      result.set(key, queries);
    }
  }
  return result;
}

export async function readCompletedControlledSearches(
  db: Database,
  vendorIds: readonly VendorId[],
): Promise<CompletedSearches> {
  if (vendorIds.length === 0) return new Map();
  return completedControlledSearches(
    await getDb(db)
      .select({
        shortcode: run.shortcode,
        vendorId: run.vendorId,
        ledgerPartyId: run.ledgerPartyId,
        input: run.input,
        status: run.status,
        endedAt: run.endedAt,
      })
      .from(run)
      .where(
        and(
          eq(run.purpose, "mail_discovery"),
          eq(run.status, "completed"),
          controlledRunSelectsVendorSql(vendorIds),
          notDeleted(run),
        ),
      )
      .orderBy(desc(run.endedAt), desc(run.id)),
  );
}

/** One child's Vendor, with only that Vendor's searches from its parent's frozen scope. */
export async function controlledMailScopeForRun(
  db: Database,
  runId: RunId,
): Promise<ControlledMailScope | null> {
  const [owner] = await getDb(db)
    .select({
      purpose: run.purpose,
      parentRunId: run.parentRunId,
      vendorId: run.vendorId,
    })
    .from(run)
    .where(and(eq(run.id, runId), notDeleted(run)))
    .limit(1);
  if (owner?.purpose !== "mail_import" || !owner.parentRunId || !owner.vendorId)
    return null;
  const [parent] = await getDb(db)
    .select({
      // An ordinary parent's query roster is never this child's scope.
      input: sql<unknown>`CASE WHEN ${run.input}->'controlled' IS NOT NULL THEN ${run.input} END`,
      purpose: run.purpose,
      vendorId: run.vendorId,
    })
    .from(run)
    .where(and(eq(run.id, owner.parentRunId), notDeleted(run)))
    .limit(1);
  const policy = mailboxDiscoveryInput.safeParse(parent?.input);
  return parent?.purpose === "mail_discovery" &&
    policy.success &&
    policy.data.controlled
    ? {
        ...policy.data,
        vendorId: owner.vendorId,
        scopedQueries: controlledQueriesFor(
          parent,
          policy.data,
          owner.vendorId,
        ),
      }
    : null;
}

async function controlledSelection(db: Database, runId: RunId) {
  const [owner] = await getDb(db)
    .select()
    .from(run)
    .where(eq(run.id, runId))
    .limit(1);
  const policy = mailboxDiscoveryInput.safeParse(owner?.input);
  if (!owner?.ledgerPartyId || !policy.success || !policy.data.controlled)
    return null;
  const vendorIds = controlledVendorIds(owner, policy.data.controlled);
  const sellers = await readControlledSellers(db, vendorIds);
  if (!sellers.length) return null;
  const { from, to } = policy.data.controlled;
  return {
    ledgerPartyId: owner.ledgerPartyId,
    vendorIds,
    mailboxId: policy.data.mailboxId,
    from,
    to,
    terms: [...new Set(sellers.flatMap((seller) => seller.terms))],
  };
}

const controlledSender = senderAddressSql(email.sender);
const selectedDate = (from?: string, to?: string) =>
  and(
    from
      ? sql`${householdDaySql(email.receivedAt)} >= ${from}::date`
      : undefined,
    to ? sql`${householdDaySql(email.receivedAt)} <= ${to}::date` : undefined,
  );
const controlledSenderMatches = (terms: readonly string[]) =>
  // oxlint-disable-next-line cubby/sql-parameter-shape -- terms are the configured controlled-sender domains, not requested records.
  or(
    ...terms.map((term) =>
      term.includes("@")
        ? sql`${controlledSender} = ${term}`
        : sql`(right(${controlledSender}, ${term.length + 1}) IN (${"@" + term}, ${"." + term}))`,
    ),
  );

/** Reuse local related originals even when the selected Gmail search already finished. */
export async function retainedControlledMailIds(
  db: Database,
  runId: RunId,
): Promise<string[]> {
  const selection = await controlledSelection(db, runId);
  if (!selection) return [];
  const { ledgerPartyId, vendorIds, mailboxId, from, to, terms } = selection;
  const rows = await getDb(db)
    .select({ id: orderMail.id })
    .from(email)
    .innerJoin(
      orderMail,
      and(
        eq(orderMail.id, email.orderMailId),
        eq(orderMail.rawChecksum, email.checksum),
      ),
    )
    .where(
      and(
        eq(email.ledgerPartyId, ledgerPartyId),
        eq(email.mailboxId, mailboxId),
        eq(email.classification, "related"),
        or(
          isNull(email.classificationVersion),
          ne(
            email.classificationVersion,
            HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
          ),
        ),
        notDeleted(email),
        inArray(email.status, CONTROLLED_MAIL_SOURCE_STATUSES),
        selectedDate(from, to),
        terms.length
          ? or(
              inArray(orderMail.vendorId, vendorIds),
              and(isNull(orderMail.vendorId), controlledSenderMatches(terms)),
            )
          : inArray(orderMail.vendorId, vendorIds),
      ),
    );
  return rows.map(({ id }) => id);
}

/** Held metadata enters classification only when this explicit scope selects it. */
export async function controlledDeferredMailIds(
  db: Database,
  runId: RunId,
  after?: string,
): Promise<string[]> {
  const selection = await controlledSelection(db, runId);
  if (!selection || !selection.terms.length) return [];
  const { ledgerPartyId, mailboxId, from, to, terms } = selection;
  const rows = await getDb(db)
    .select({ id: email.messageId })
    .from(email)
    .where(
      and(
        eq(email.provider, "gmail"),
        eq(email.mailboxId, mailboxId),
        eq(email.ledgerPartyId, ledgerPartyId),
        historyDeferredEmailSql(),
        selectedDate(from, to),
        after ? gt(email.messageId, after) : undefined,
        controlledSenderMatches(terms),
      ),
    )
    .orderBy(asc(email.messageId))
    .limit(5);
  return rows.map(({ id }) => id);
}

/**
 * Searches unfinished controlled requests in this mailbox still own. The
 * automatic roster neither prunes nor runs them.
 */
export async function liveControlledQueryKeys(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string },
): Promise<Set<string>> {
  const rows = await getDb(db)
    .select({ queries: sql<unknown>`${run.input}->'scopedQueries'` })
    .from(run)
    .where(
      and(
        eq(run.purpose, "mail_discovery"),
        eq(
          run.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        sql`${run.input}->>'mailboxId' = ${input.mailboxId}`,
        sql`${run.input}->'controlled' IS NOT NULL`,
        inArray(run.status, [...ACTIVE_RUN_STATUSES]),
        isNull(run.retiredAt),
        notDeleted(run),
      ),
    );
  return new Set(
    rows.flatMap(({ queries }) =>
      mailboxDiscoveryInput.shape.scopedQueries
        .parse(queries)
        .map(({ key }) => key),
    ),
  );
}

/**
 * Controlled requests waiting for a mailbox, in line order: one mailbox's, or
 * every one an earlier release parked outside the shared admission queue.
 */
export async function queuedControlledRuns(
  db: Database,
  scope: "legacy" | { ledgerPartyId: string; mailboxId: string },
): Promise<RunId[]> {
  const rows = await getDb(db)
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        eq(run.purpose, "mail_discovery"),
        eq(run.status, "paused"),
        scope === "legacy"
          ? eq(run.failureCode, LEGACY_CONTROLLED_MAIL_WAIT)
          : and(
              inArray(run.failureCode, [
                LEGACY_CONTROLLED_MAIL_WAIT,
                MAIL_DISCOVERY_ADMISSION_WAIT,
              ]),
              eq(
                run.ledgerPartyId,
                parseEntityId("ledgerParty", scope.ledgerPartyId),
              ),
              sql`${run.input}->>'mailboxId' = ${scope.mailboxId}`,
            ),
        sql`${run.input}->'controlled' IS NOT NULL`,
        isNull(run.retiredAt),
        notDeleted(run),
      ),
    )
    .orderBy(asc(admissionRequestedAtSql()), asc(run.id));
  return rows.map(({ id }) => id);
}
