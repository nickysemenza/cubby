import type { CalendarFeedInspection } from "@cubby/schemas/calendar-feed-inspection";
import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import { runPurpose } from "@cubby/schemas/run-fields";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { settleAll } from "~/lib/settle-all";
import { CUBBY_AI_GATEWAY_ID } from "~/server/ai/gateway-metadata";
import {
  getAiGatewayEgress,
  getExternalAccountNamespace,
} from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerParty, mailboxCursor } from "~/server/db/retained-tables";
import { externalAccountStub } from "~/server/generic/external-account/client";

import { getCronGateStub, readCronGateStatus } from "./client";
import type { CronGateProviderState } from "./rpc";

type MailDiscoveryRunRow = {
  ledgerPartyId: string;
  shortcode: string;
  status: string;
  failureCode: string | null;
  dispatchError: string | null;
  at: string | null;
};

function readRecentMailDiscoveryRuns(
  q: ReturnType<typeof repositoryQueries>,
  partyId?: string,
) {
  const partyFilter = partyId
    ? sql`"ledgerPartyId" = ${partyId}::uuid`
    : sql`"ledgerPartyId" IS NOT NULL`;
  return q.execute<MailDiscoveryRunRow>(sql`
    WITH ranked AS (
      SELECT "ledgerPartyId"::text AS "ledgerPartyId", shortcode, status,
        "failureCode", "dispatchError",
        to_char(coalesce("endedAt", "updatedAt") AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
        row_number() OVER (PARTITION BY "ledgerPartyId" ORDER BY "createdAt" DESC, id DESC) AS rn
      FROM "Run" run
      WHERE purpose = ${runPurpose.enum.mail_discovery}
        AND ${partyFilter}
        AND ${notDeleted("run")}
    )
    SELECT "ledgerPartyId", shortcode, status, "failureCode", "dispatchError", at
    FROM ranked
    WHERE rn <= 20
    ORDER BY "ledgerPartyId", rn`);
}

function indexGatesByProvider(
  gates: readonly CronGateProviderState[] | undefined,
): ReadonlyMap<string, CronGateProviderState> {
  return new Map((gates ?? []).map((gate) => [gate.provider, gate] as const));
}

function readShopProviderGate(
  partyId: string,
  shortcode: string,
  name: string | null,
  accounts?: ReturnType<typeof getExternalAccountNamespace>,
): Promise<ProviderGateState | null> | null {
  const shop = externalAccountStub("shop", partyId, accounts);
  if (!shop) return null;
  return shop
    .providerGateState({
      provider: "shop",
      gateKey: `shop:${shortcode}`,
      label: name ? `Shop · ${name}` : "Shop",
    })
    .catch(() => null);
}

function buildGmailProviderGate(input: {
  partyId: string;
  userId: string | null;
  shortcode: string;
  name: string | null;
  gatesByProvider: ReadonlyMap<string, CronGateProviderState>;
  recentRuns: readonly MailDiscoveryRunRow[];
  fallbackUpdatedAt?: string | null;
}): ProviderGateState {
  const gateKey = `gmail:${input.shortcode}`;
  const cronEntry =
    input.gatesByProvider.get(`gmail:${input.userId ?? input.partyId}`) ??
    input.gatesByProvider.get(gateKey);
  return applyMailDiscoveryFailureOverlay(
    cronGateToProviderGate(cronEntry, {
      gateKey,
      provider: "gmail",
      label: input.name ? `Gmail · ${input.name}` : "Gmail",
      fallbackUpdatedAt: input.fallbackUpdatedAt,
    }),
    input.recentRuns,
  );
}

function cronGateToProviderGate(
  state: CronGateProviderState | undefined,
  meta: {
    gateKey: string;
    provider: ProviderGateState["provider"];
    label: string;
    fallbackUpdatedAt?: string | null;
  },
): ProviderGateState {
  return {
    gateKey: meta.gateKey,
    provider: meta.provider,
    label: meta.label,
    connected: true,
    status: state?.status ?? "open",
    blockedUntil:
      state?.blockedUntilMs != null
        ? new Date(state.blockedUntilMs).toISOString()
        : null,
    streak: state?.streak ?? 0,
    upstream429Count: state?.upstream429Count ?? 0,
    localDeferralCount: 0,
    lastErrorDetail: null,
    waitingRunCount: 0,
    updatedAt:
      state?.updatedAtMs != null
        ? new Date(state.updatedAtMs).toISOString()
        : (meta.fallbackUpdatedAt ?? null),
  };
}

function applyMailDiscoveryFailureOverlay(
  state: ProviderGateState,
  runs: readonly MailDiscoveryRunRow[],
): ProviderGateState {
  const active = runs.filter(
    (row) => row.status !== "cancelled" && row.failureCode !== "user_cancelled",
  );
  const latest = active[0];
  if (!latest) return state;

  const newerAt =
    latest.at && (!state.updatedAt || latest.at > state.updatedAt)
      ? latest.at
      : state.updatedAt;

  if (latest.status === "paused_auth") {
    const rawError =
      (latest.dispatchError ?? latest.failureCode)?.trim() ||
      "Gmail authorization required";
    return {
      ...state,
      connected: false,
      status: "disconnected",
      streak: Math.max(state.streak, 1),
      lastErrorDetail:
        state.lastErrorDetail ??
        `mail_discovery paused for auth (${latest.shortcode}): ${rawError}`,
      updatedAt: newerAt,
    };
  }

  let consecutiveFailures = 0;
  for (const row of active) {
    if (row.status === "failed" || row.status === "dispatch_failed") {
      consecutiveFailures += 1;
    } else {
      break;
    }
  }
  if (consecutiveFailures === 0) return state;

  const rawError =
    (latest.dispatchError ?? latest.failureCode)?.trim() || latest.status;
  const detail =
    consecutiveFailures > 1
      ? `${consecutiveFailures} consecutive mail_discovery runs failed (latest ${latest.shortcode}): ${rawError}`
      : `mail_discovery run ${latest.shortcode} failed: ${rawError}`;
  const lower = `${latest.failureCode ?? ""} ${rawError}`.toLowerCase();
  const isAuthDisconnected =
    lower.includes("invalid_grant") ||
    lower.includes("auth_expired") ||
    lower.includes("reconnect");
  const isRateLimited =
    lower.includes("rate_limit") ||
    lower.includes("rate limit") ||
    lower.includes("429");

  let connected = state.connected;
  let status = state.status;
  if (status === "open") {
    if (isAuthDisconnected) {
      connected = false;
      status = "disconnected";
    } else if (isRateLimited) {
      status = "rate_limited";
    }
  }

  return {
    ...state,
    connected,
    status,
    streak: Math.max(state.streak, consecutiveFailures),
    lastErrorDetail: state.lastErrorDetail ?? detail,
    updatedAt: newerAt,
  };
}

function calendarInspectionToGate(
  inspection: CalendarFeedInspection | null,
): ProviderGateState {
  if (!inspection) {
    return {
      gateKey: "caldav:household",
      provider: "caldav",
      label: "Calendar Feed",
      connected: false,
      status: "disconnected",
      blockedUntil: null,
      streak: 0,
      upstream429Count: 0,
      localDeferralCount: 0,
      lastErrorDetail: null,
      waitingRunCount: 0,
      updatedAt: null,
    };
  }
  const connected = Boolean(
    inspection.tokenConfigured || inspection.caldav?.ready,
  );
  const generatedAt = inspection.snapshot?.generatedAt ?? null;
  const refreshFailedAt = inspection.caldav?.refreshFailedAt ?? null;
  const refreshFailed = Boolean(
    refreshFailedAt && (!generatedAt || refreshFailedAt > generatedAt),
  );
  const dirtyReason = inspection.dirty?.reason ?? null;
  const status: ProviderGateState["status"] = !connected
    ? "disconnected"
    : "open";
  const lastErrorDetail = refreshFailed
    ? `Calendar refresh failed at ${refreshFailedAt}`
    : dirtyReason
      ? `Pending refresh: ${dirtyReason}`
      : null;
  return {
    gateKey: "caldav:household",
    provider: "caldav",
    label: "Calendar Feed",
    connected,
    status,
    blockedUntil: null,
    streak: refreshFailed ? 1 : 0,
    upstream429Count: 0,
    localDeferralCount: 0,
    lastErrorDetail,
    waitingRunCount: inspection.dirty ? 1 : 0,
    updatedAt: refreshFailed
      ? refreshFailedAt
      : (generatedAt ?? inspection.inspectedAt),
  };
}

export async function readAllProviderGates(
  db: Database,
  inspectCalendar?: () => Promise<CalendarFeedInspection | null>,
): Promise<ProviderGateState[]> {
  const q = repositoryQueries(db);
  const now = Date.now();
  const cronGate = getCronGateStub();
  const [members, mailCursors, mailRunsResult, cronStatus] = await settleAll([
    q
      .select({
        id: ledgerParty.id,
        userId: ledgerParty.userId,
        shortcode: ledgerParty.shortcode,
        name: ledgerParty.name,
      })
      .from(ledgerParty)
      .where(
        and(
          isNull(ledgerParty.deletedAt),
          eq(ledgerParty.kind, ledgerPartyKind.enum.member),
          isNotNull(ledgerParty.userId),
        ),
      ),
    q
      .select({
        ledgerPartyId: mailboxCursor.ledgerPartyId,
        provider: mailboxCursor.provider,
        updatedAt: mailboxCursor.updatedAt,
      })
      .from(mailboxCursor),
    readRecentMailDiscoveryRuns(q),
    readCronGateStatus(cronGate, now).catch(() => null),
  ]);

  const gatesByProvider = indexGatesByProvider(cronStatus?.gates);
  const mailRunsByMember = new Map<string, MailDiscoveryRunRow[]>();
  for (const row of mailRunsResult.rows) {
    const list = mailRunsByMember.get(row.ledgerPartyId) ?? [];
    list.push(row);
    mailRunsByMember.set(row.ledgerPartyId, list);
  }

  const accounts = getExternalAccountNamespace();
  const aiEgress = getAiGatewayEgress(CUBBY_AI_GATEWAY_ID);

  const mailByMember = new Map<string, (typeof mailCursors)[number]>();
  for (const cursor of mailCursors) {
    const existing = mailByMember.get(cursor.ledgerPartyId);
    if (
      !existing ||
      cursor.updatedAt.getTime() > existing.updatedAt.getTime()
    ) {
      mailByMember.set(cursor.ledgerPartyId, cursor);
    }
  }

  const tasks: Promise<ProviderGateState | null>[] = [];

  for (const member of members) {
    const shopGate = readShopProviderGate(
      member.id,
      member.shortcode,
      member.name,
      accounts,
    );
    if (shopGate) tasks.push(shopGate);
    const parcel = externalAccountStub("parcel", member.id, accounts);
    if (parcel) {
      tasks.push(
        parcel
          .providerGateState({
            provider: "parcel",
            gateKey: `parcel:${member.shortcode}`,
            label: `Parcel · ${member.name}`,
          })
          // Members without a Parcel key have no gate to show.
          .then((gate: ProviderGateState) => (gate.connected ? gate : null))
          .catch(() => null),
      );
    }
    const mailCursor = mailByMember.get(member.id);
    if (mailCursor) {
      tasks.push(
        Promise.resolve(
          buildGmailProviderGate({
            partyId: member.id,
            userId: member.userId,
            shortcode: member.shortcode,
            name: member.name,
            gatesByProvider,
            recentRuns: mailRunsByMember.get(member.id) ?? [],
            fallbackUpdatedAt: mailCursor.updatedAt.toISOString(),
          }),
        ),
      );
    }
  }

  if (aiEgress) {
    tasks.push(aiEgress.providerGateState(now).catch(() => null));
  }

  if (inspectCalendar) {
    tasks.push(
      inspectCalendar()
        .then(calendarInspectionToGate)
        .catch(() => null),
    );
  }

  const settled = await Promise.all(tasks);
  return settled.filter((gate): gate is ProviderGateState => gate !== null);
}

export async function readExternalGateForRun(
  db: Database,
  input: {
    purpose: string;
    actorLedgerPartyShortcode: string | null;
    actorLedgerPartyName: string | null;
    waitCause: string | null;
  },
): Promise<ProviderGateState | null> {
  if (input.waitCause === "funding") {
    const aiEgress = getAiGatewayEgress(CUBBY_AI_GATEWAY_ID);
    return aiEgress ? aiEgress.providerGateState().catch(() => null) : null;
  }
  const parsedShortcode = input.actorLedgerPartyShortcode
    ? ledgerPartyShortcode.safeParse(input.actorLedgerPartyShortcode)
    : null;
  if (!parsedShortcode?.success) return null;

  const [party] = await repositoryQueries(db)
    .select({ id: ledgerParty.id, userId: ledgerParty.userId })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.shortcode, parsedShortcode.data),
        notDeleted(ledgerParty),
      ),
    )
    .limit(1);
  if (!party) return null;

  if (input.purpose === "shop_sync") {
    return (
      readShopProviderGate(
        party.id,
        parsedShortcode.data,
        input.actorLedgerPartyName,
      ) ?? null
    );
  }
  if (input.purpose === "mail_discovery" || input.purpose === "mail_import") {
    const cronGate = getCronGateStub();
    const [cronStatus, recentRuns] = await Promise.all([
      readCronGateStatus(cronGate).catch(() => null),
      readRecentMailDiscoveryRuns(repositoryQueries(db), party.id),
    ]);
    return buildGmailProviderGate({
      partyId: party.id,
      userId: party.userId,
      shortcode: parsedShortcode.data,
      name: input.actorLedgerPartyName,
      gatesByProvider: indexGatesByProvider(cronStatus?.gates),
      recentRuns: recentRuns.rows,
    });
  }
  return null;
}
