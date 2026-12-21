import { normalizeBrowserDomain } from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, eq, sql, type SQL } from "drizzle-orm";

import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import { currentOrderObservationSql } from "~/domains/purchase-money/server/repo/order-observation-keys";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityExternalId as identifier,
  expense,
  externalSource,
  product,
  purchase,
  sourceOrderObservation as observation,
  vendor,
} from "~/server/db/schema";
import { decisionCurrentState as state } from "~/server/db/tables/field-provenance";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

import type { CaptureMember } from "./grants";
import { memberOwnsPurchase } from "./purchase-scope";

function listingCode(url: URL) {
  return (
    /^\/[a-z0-9_-]+\/([a-z0-9_-]{4,48})(?:\.html)?$/iu.exec(
      url.pathname,
    )?.[1] ?? null
  );
}

/** A seller-scoped search hint. Navigation still requires the bound order line below. */
export function sellerListingCode(website: string | null, url: string | null) {
  if (!website || !url || verifiedPageUrl(url) !== url) return null;
  const parsed = URL.parse(url);
  const host = normalizeBrowserDomain(website);
  if (
    !host ||
    !parsed ||
    parsed.search ||
    normalizeBrowserDomain(parsed.hostname) !== host
  )
    return null;
  return listingCode(parsed);
}

// The saved line, its current Expense and the live catalog identifier must agree.
// Never synthesize a listing from an identifier or promote a private URL to the catalog.
export async function orderListings(
  db: Database,
  member: CaptureMember,
  scope: SQL,
  requestedUrl?: string,
) {
  const url = sql<string>`${observation.extraction} #>> ARRAY[${"candidate"}::text,${"lines"}::text,binding->>'lineIndex','productUrl']`;
  // Keep the exact subject index lookup separate. An OR with the legacy
  // prefix makes Postgres scan every matching slot for each line/Expense pair.
  const q = repositoryQueries(db);
  const assignments = (subject: SQL) =>
    q
      .select({ subject: state.subject, slot: state.slot, value: state.value })
      .from(state)
      .where(
        and(
          eq(state.channel, "assignment"),
          eq(state.kind, "set"),
          sql`${state.slot} = 'line-record:' || coalesce(binding->>'stableLineId',binding->>'lineIndex')`,
          subject,
        ),
      );
  const assignment = assignments(
    sql`${state.subject} = 'purchaseEvent:order:vendor:' || ${vendor.id} || ':' || ${observation.orderScopeKey}`,
  )
    .unionAll(
      assignments(
        sql`${observation.orderScopeKey} is null and starts_with(${state.subject}, 'purchaseEvent:order:')`,
      ),
    )
    .as("assignment");
  const rows = await q
    .select({
      purchaseId: purchase.id,
      subject: assignment.subject,
      orderScopeKey: observation.orderScopeKey,
      orderKey: observation.orderKey,
      vendorId: observation.vendorId,
      sourceKind: observation.sourceKind,
      sourceClaimId: observation.sourceClaimId,
      sourceExternalKey: observation.sourceExternalKey,
      ledgerPartyId: observation.ledgerPartyId,
      extraction: sql<
        Parameters<typeof orderEventKey>[0]["extraction"]
      >`case when ${observation.orderScopeKey} is null then jsonb_build_object(${"candidate"}::text,jsonb_build_object('orderId',${observation.extraction}#>'{candidate,orderId}','orderAliases',${observation.extraction}#>'{candidate,orderAliases}')) else '{}'::jsonb end`,
      expenseCode: expense.shortcode,
      fingerprint: observation.contentFingerprint,
      line: assignment.slot,
      identifierId: identifier.id,
      code: identifier.externalId,
      website: vendor.website,
      url,
    })
    .from(purchase)
    .innerJoin(
      vendor,
      and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)),
    )
    .innerJoin(
      observation,
      and(
        eq(observation.purchaseId, purchase.id),
        eq(observation.vendorId, vendor.id),
        eq(observation.ledgerPartyId, member.ledgerPartyId),
        sql`${observation.extraction}->>'status'=${"ready"}`,
      ),
    )
    .innerJoin(
      sql`lateral jsonb_array_elements(${observation.productBindings}) as lines(binding)`,
      sql`true`,
    )
    .innerJoinLateral(assignment, sql`true`)
    .innerJoin(
      expense,
      and(
        eq(expense.purchaseId, purchase.id),
        notDeleted(expense),
        eq(expense.lineKind, "principal"),
        sql`(binding->>'productId' IS NULL OR binding->>'productId'=${expense.productId}::text)`,
        sql`${assignment.value} = to_jsonb(${expense.id})`,
      ),
    )
    .innerJoin(
      product,
      and(eq(product.id, expense.productId), notDeleted(product)),
    )
    .innerJoin(
      identifier,
      and(
        eq(identifier.entityId, product.id),
        eq(identifier.entityKind, "product"),
        notDeleted(identifier),
      ),
    )
    .innerJoin(
      externalSource,
      and(
        eq(externalSource.slug, identifier.source),
        eq(externalSource.vendorId, vendor.id),
        eq(externalSource.issuer, true),
      ),
    )
    .where(
      and(
        scope,
        memberOwnsPurchase(member),
        notDeleted(purchase),
        currentOrderObservationSql(sql`${assignment.subject}`),
        sql`binding->>'lineIndex' ~ '^[0-9]+$'`,
        sql`${url} is not null`,
        requestedUrl
          ? eq(identifier.externalId, listingCode(new URL(requestedUrl)) ?? "")
          : undefined,
      ),
    );
  const verified = rows.filter((row) => {
    if (row.subject !== "purchaseEvent:" + orderEventKey(row)) return false;
    return sellerListingCode(row.website, row.url) === row.code;
  });
  const listings = new Map<
    string,
    {
      url: string;
      entityRef: { entityKind: "expense"; entityId: string };
      evidenceRef: string;
    }
  >();
  const ambiguous = new Set<string>();
  for (const row of verified) {
    const key = row.purchaseId + ":" + row.identifierId;
    if (listings.has(key)) ambiguous.add(key);
    listings.set(key, {
      url: row.url,
      entityRef: { entityKind: "expense", entityId: row.expenseCode },
      evidenceRef: await sha256CanonicalJson([
        row.fingerprint,
        row.line,
        row.url,
      ]),
    });
  }
  for (const key of ambiguous) listings.delete(key);
  if (requestedUrl)
    for (const [key, entry] of listings)
      if (entry.url !== requestedUrl) listings.delete(key);
  return listings;
}
