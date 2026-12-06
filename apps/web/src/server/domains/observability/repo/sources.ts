import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import {
  sourcesOverviewData,
  type SourcesOverview,
} from "@cubby/schemas/observability";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  ledgerParty,
  run,
  shopSyncWindowReceipt,
} from "~/server/db/retained-tables";
import type { ShopAccountRpc } from "~/server/domains/shop/operations/rpc";

import {
  readAttachmentSearch,
  readBankBalanceSheet,
  readCoverageCalendar,
} from "./coverage";
import { readEmailFunnels } from "./email";
import { readConvergence, readRecovery } from "./purchases";

export async function shopTimeline(
  db: Database,
  gate: (id: string) => ReturnType<ShopAccountRpc["gateState"]>,
) {
  const q = repositoryQueries(db);
  const members = await q
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        isNull(ledgerParty.deletedAt),
        eq(ledgerParty.kind, ledgerPartyKind.enum.member),
        isNotNull(ledgerParty.userId),
      ),
    );
  const windows = await q
    .select({
      runId: run.shortcode,
      ledgerPartyId: ledgerParty.shortcode,
      mode: shopSyncWindowReceipt.mode,
      windowFrom: shopSyncWindowReceipt.windowFrom,
      windowTo: shopSyncWindowReceipt.windowTo,
      nativeOrders: shopSyncWindowReceipt.nativeOrders,
      emailOrders: shopSyncWindowReceipt.emailOrders,
      standaloneShipments: shopSyncWindowReceipt.standaloneShipments,
      linkedPurchases: shopSyncWindowReceipt.linkedPurchases,
      pagesFetched: shopSyncWindowReceipt.pagesFetched,
      upstream429Count: shopSyncWindowReceipt.upstream429Count,
      localDeferralCount: shopSyncWindowReceipt.localDeferralCount,
      completedAt: shopSyncWindowReceipt.completedAt,
    })
    .from(shopSyncWindowReceipt)
    // Public shortcodes stand in for the receipt's storage-only UUIDs.
    .innerJoin(
      ledgerParty,
      eq(ledgerParty.id, shopSyncWindowReceipt.ledgerPartyId),
    )
    .leftJoin(run, eq(run.id, shopSyncWindowReceipt.runId))
    .orderBy(
      desc(shopSyncWindowReceipt.completedAt),
      desc(shopSyncWindowReceipt.id),
    )
    .limit(30);
  const gates = await Promise.all(members.map((m) => gate(m.id)));
  return sourcesOverviewData.shape.shopTimeline.parse({
    connectedMembers: gates.filter((g) => g.connected).length,
    activeRetryAt:
      gates
        .flatMap((g) => (g.retryAt ? [g.retryAt] : []))
        .sort()
        .at(-1) ?? null,
    totalUpstream429s: gates.reduce((sum, g) => sum + g.upstream429Count, 0),
    totalLocalDeferrals: gates.reduce(
      (sum, g) => sum + g.localDeferralCount,
      0,
    ),
    recentWindows: windows.map((w) => ({
      ...w,
      windowFrom: w.windowFrom.toISOString(),
      windowTo: w.windowTo.toISOString(),
      completedAt: w.completedAt.toISOString(),
    })),
  });
}
export async function readSourcesOverview(
  db: Database,
  gate: (id: string) => ReturnType<ShopAccountRpc["gateState"]>,
  readProviderGates?: () => Promise<ProviderGateState[]>,
): Promise<NonNullable<SourcesOverview["data"]>> {
  // Run Neon queries sequentially so MCP's 1-connection bounded-stale pool
  // never queues parallel scans into acquire timeouts; overlap DO gate RPCs.
  const providerGatesPromise = readProviderGates
    ? readProviderGates()
    : Promise.resolve([]);
  const email = await readEmailFunnels(db);
  const coverageCalendar = await readCoverageCalendar(db);
  const shop = await shopTimeline(db, gate);
  const purchaseConvergence = await readConvergence(db);
  const orderRecoveryInbox = await readRecovery(db);
  const bankBalanceSheet = await readBankBalanceSheet(db);
  const attachmentSearch = await readAttachmentSearch(db);
  const providerGates = await providerGatesPromise;
  return {
    ...email,
    coverageCalendar,
    shopTimeline: shop,
    providerGates,
    purchaseConvergence,
    orderRecoveryInbox,
    bankBalanceSheet,
    attachmentSearch,
  };
}
