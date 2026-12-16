import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import {
  sourcesOverviewData,
  type SourcesOverview,
} from "@cubby/schemas/observability";
import { PARCEL_CAP_WARNING_AT } from "@cubby/schemas/parcel";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";

import { googleCalendarErrorMessage } from "~/domains/calendar/server/repo/google-calendar-client";
import { readMessageIntakeTimeline } from "~/domains/message-intake/server/repo/receipt-queries";
import { hasGoogleCalendarReadonlyScope } from "~/lib/google-auth";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  account,
  googleCalendarSource,
  googleCalendarSync,
  googleCalendarSyncReceipt,
  ledgerParty,
  parcelSyncReceipt,
  run,
  shopSyncWindowReceipt,
} from "~/server/db/retained-tables";
import type { ExternalAccountRpc } from "~/server/generic/external-account/rpc";

import {
  readAttachmentSearch,
  readBankBalanceSheet,
  readCoverageCalendar,
} from "./coverage";
import { readEmailFunnels } from "./email";
import { readMailImportQueueStats } from "./mail-import-queue";
import { readConvergence, readRecovery } from "./purchases";

async function shopTimeline(
  db: Database,
  gate: (id: string) => ReturnType<ExternalAccountRpc["gateState"]>,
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
/** What `/system/sources` reads from one member's Parcel account object. */
export type ParcelAccountSnapshot = {
  connected: boolean;
  retryAt: string | null;
  upstream429Count: number;
  localDeferralCount: number;
  recentDeliveryCount: number | null;
  capReachedAt: string | null;
  quotas: readonly { bucketKey: string; used: number; limit: number }[];
};

async function parcelTimeline(
  db: Database,
  account: (id: string) => Promise<ParcelAccountSnapshot | null>,
) {
  const q = repositoryQueries(db);
  const members = await q
    .select({ id: ledgerParty.id, shortcode: ledgerParty.shortcode })
    .from(ledgerParty)
    .where(
      and(
        isNull(ledgerParty.deletedAt),
        eq(ledgerParty.kind, ledgerPartyKind.enum.member),
        isNotNull(ledgerParty.userId),
      ),
    );
  const receipts = await q
    .select({
      runId: run.shortcode,
      ledgerPartyId: ledgerParty.shortcode,
      mode: parcelSyncReceipt.mode,
      deliveriesSeen: parcelSyncReceipt.deliveriesSeen,
      registeredCount: parcelSyncReceipt.registeredCount,
      updatedShipments: parcelSyncReceipt.updatedShipments,
      standaloneShipments: parcelSyncReceipt.standaloneShipments,
      upstream429Count: parcelSyncReceipt.upstream429Count,
      localDeferralCount: parcelSyncReceipt.localDeferralCount,
      capWarning: parcelSyncReceipt.capWarning,
      error: parcelSyncReceipt.error,
      warning: parcelSyncReceipt.warning,
      completedAt: parcelSyncReceipt.completedAt,
    })
    .from(parcelSyncReceipt)
    .innerJoin(ledgerParty, eq(ledgerParty.id, parcelSyncReceipt.ledgerPartyId))
    .leftJoin(run, eq(run.id, parcelSyncReceipt.runId))
    .orderBy(desc(parcelSyncReceipt.completedAt), desc(parcelSyncReceipt.id))
    .limit(30);
  const reads = await Promise.all(
    members.map(async (member) => {
      try {
        return { member, snapshot: await account(member.id), failed: false };
      } catch {
        // SILENT: counted as `unavailableAccounts` below, never as disconnected.
        return { member, snapshot: null, failed: true };
      }
    }),
  );
  const accounts = reads.flatMap(({ member, snapshot }) =>
    snapshot?.connected ? [{ member, snapshot }] : [],
  );
  const quota = (bucketKey: string, field: "used" | "limit") =>
    accounts.reduce(
      (sum, { snapshot }) =>
        sum +
        (snapshot.quotas.find((entry) => entry.bucketKey === bucketKey)?.[
          field
        ] ?? 0),
      0,
    );
  return sourcesOverviewData.shape.parcelTimeline.parse({
    connectedMembers: accounts.length,
    unavailableAccounts: reads.filter((read) => read.failed).length,
    activeRetryAt:
      accounts
        .flatMap(({ snapshot }) => (snapshot.retryAt ? [snapshot.retryAt] : []))
        .sort()
        .at(-1) ?? null,
    totalUpstream429s: accounts.reduce(
      (sum, { snapshot }) => sum + snapshot.upstream429Count,
      0,
    ),
    totalLocalDeferrals: accounts.reduce(
      (sum, { snapshot }) => sum + snapshot.localDeferralCount,
      0,
    ),
    capWarningAccounts: accounts.flatMap(({ member, snapshot }) =>
      snapshot.capReachedAt !== null ||
      (snapshot.recentDeliveryCount ?? 0) >= PARCEL_CAP_WARNING_AT
        ? [
            {
              ledgerPartyId: member.shortcode,
              recentDeliveryCount: snapshot.recentDeliveryCount,
              capReachedAt: snapshot.capReachedAt,
            },
          ]
        : [],
    ),
    activeQuota: {
      readUsed: quota("parcel:read", "used"),
      readLimit: quota("parcel:read", "limit"),
      addUsed: quota("parcel:add", "used"),
      addLimit: quota("parcel:add", "limit"),
    },
    recentReceipts: receipts.map((receipt) => ({
      ...receipt,
      completedAt: receipt.completedAt.toISOString(),
    })),
  });
}

async function googleCalendarTimeline(db: Database) {
  const q = repositoryQueries(db);
  const googleAccounts = await q
    .select({ scope: account.scope })
    .from(account)
    .where(eq(account.providerId, "google"));
  const connectedAccounts = googleAccounts.filter((row) =>
    hasGoogleCalendarReadonlyScope(
      (row.scope ?? "").split(/[,\s]+/).filter(Boolean),
    ),
  ).length;
  const enabledSources = await q
    .select({
      unavailableAt: googleCalendarSource.unavailableAt,
      lastSuccessAt: googleCalendarSync.lastSuccessAt,
      lastErrorCode: googleCalendarSync.lastErrorCode,
    })
    .from(googleCalendarSource)
    .leftJoin(
      googleCalendarSync,
      eq(googleCalendarSync.sourceId, googleCalendarSource.id),
    )
    .where(
      and(
        eq(googleCalendarSource.enabled, true),
        isNotNull(googleCalendarSource.accountId),
      ),
    );
  const receipts = await q
    .select({
      sourceName: googleCalendarSource.name,
      sourceKind: googleCalendarSource.kind,
      ledgerPartyId: ledgerParty.shortcode,
      trigger: googleCalendarSyncReceipt.trigger,
      status: googleCalendarSyncReceipt.status,
      eventsUpserted: googleCalendarSyncReceipt.eventsUpserted,
      eventsDeleted: googleCalendarSyncReceipt.eventsDeleted,
      durationMs: googleCalendarSyncReceipt.durationMs,
      errorCode: googleCalendarSyncReceipt.errorCode,
      createdAt: googleCalendarSyncReceipt.createdAt,
    })
    .from(googleCalendarSyncReceipt)
    .leftJoin(
      googleCalendarSource,
      eq(googleCalendarSource.id, googleCalendarSyncReceipt.sourceId),
    )
    .leftJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, googleCalendarSource.memberId),
        isNull(ledgerParty.deletedAt),
      ),
    )
    .orderBy(
      desc(googleCalendarSyncReceipt.createdAt),
      desc(googleCalendarSyncReceipt.id),
    )
    .limit(30);
  const lastSuccessAt =
    enabledSources
      .flatMap((row) =>
        row.lastSuccessAt ? [row.lastSuccessAt.toISOString()] : [],
      )
      .sort()
      .at(-1) ?? null;
  return sourcesOverviewData.shape.googleCalendarTimeline.parse({
    connectedAccounts,
    enabledCalendars: enabledSources.length,
    failingCalendars: enabledSources.filter(
      (row) => row.lastErrorCode !== null || row.unavailableAt !== null,
    ).length,
    authRequiredCalendars: enabledSources.filter(
      (row) => row.lastErrorCode === "auth_required",
    ).length,
    lastSuccessAt,
    recentReceipts: receipts.map((receipt) => ({
      sourceName: receipt.sourceName,
      sourceKind: receipt.sourceKind,
      ledgerPartyId: receipt.ledgerPartyId,
      trigger: receipt.trigger,
      status: receipt.status,
      eventsUpserted: receipt.eventsUpserted,
      eventsDeleted: receipt.eventsDeleted,
      durationMs: receipt.durationMs,
      errorCode: receipt.errorCode,
      errorMessage: receipt.errorCode
        ? googleCalendarErrorMessage(receipt.errorCode)
        : null,
      createdAt: receipt.createdAt.toISOString(),
    })),
  });
}

export type SourcesOverviewPorts = {
  shopGate: (id: string) => ReturnType<ExternalAccountRpc["gateState"]>;
  parcelAccount: (id: string) => Promise<ParcelAccountSnapshot | null>;
  readProviderGates?: () => Promise<ProviderGateState[]>;
};

export async function readSourcesOverview(
  db: Database,
  ports: SourcesOverviewPorts,
): Promise<NonNullable<SourcesOverview["data"]>> {
  const { shopGate: gate, readProviderGates } = ports;
  // Run Neon queries sequentially so MCP's 1-connection bounded-stale pool
  // never queues parallel scans into acquire timeouts; overlap DO gate RPCs.
  const providerGatesPromise = readProviderGates
    ? readProviderGates()
    : Promise.resolve([]);
  const email = await readEmailFunnels(db);
  const mailImportQueue = await readMailImportQueueStats(db);
  const coverageCalendar = await readCoverageCalendar(db);
  const shop = await shopTimeline(db, gate);
  const parcel = await parcelTimeline(db, ports.parcelAccount);
  const googleCalendar = await googleCalendarTimeline(db);
  const messageIntakeTimeline = await readMessageIntakeTimeline(db);
  const purchaseConvergence = await readConvergence(db);
  const orderRecoveryInbox = await readRecovery(db);
  const bankBalanceSheet = await readBankBalanceSheet(db);
  const attachmentSearch = await readAttachmentSearch(db);
  const providerGates = await providerGatesPromise;
  return {
    ...email,
    mailImportQueue,
    coverageCalendar,
    shopTimeline: shop,
    parcelTimeline: parcel,
    googleCalendarTimeline: googleCalendar,
    messageIntakeTimeline,
    providerGates,
    purchaseConvergence,
    orderRecoveryInbox,
    bankBalanceSheet,
    attachmentSearch,
  };
}
