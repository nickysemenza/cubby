import type { CalendarFeedInspection } from "@cubby/schemas/calendar";
import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import { runPurpose } from "@cubby/schemas/run-fields";
import { CUBBY_AI_GATEWAY_ID } from "@cubby/shared/ai/gateway-metadata";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { getAiGatewayEgress, getShopAccountNamespace } from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerParty, mailboxCursor } from "~/server/db/retained-tables";
import { machineryErrorText } from "~/server/kernel/error-presentation";
import { isoText } from "~/server/kernel/sql-time";
import { getProviderGateStub } from "~/server/machinery/client";

type MailDiscoveryRunRow = {
  ledgerPartyId: string;
  shortcode: string;
  status: string;
  failureCode: string | null;
  dispatchError: string | null;
  at: string | null;
};

function applyMailDiscoveryFailureOverlay(
  state: ProviderGateState,
  runs: readonly MailDiscoveryRunRow[],
): ProviderGateState {
  const active = runs.filter((row) => row.failureCode !== "user_cancelled");
  const latest = active[0];
  if (!latest) return state;

  const newerAt =
    latest.at && (!state.updatedAt || latest.at > state.updatedAt)
      ? latest.at
      : state.updatedAt;

  if (latest.status === "paused_auth") {
    const rawError =
      machineryErrorText(latest.dispatchError ?? latest.failureCode) ??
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
    machineryErrorText(latest.dispatchError ?? latest.failureCode) ??
    latest.status;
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

export function calendarInspectionToGate(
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
  const [members, mailCursors, mailRunsResult] = await Promise.all([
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
    q.execute<MailDiscoveryRunRow>(sql`
      WITH ranked AS (
        SELECT "ledgerPartyId"::text AS "ledgerPartyId", shortcode, status,
          "failureCode", "dispatchError",
          ${isoText(sql`coalesce("endedAt", "updatedAt")`)} AS at,
          row_number() OVER (PARTITION BY "ledgerPartyId" ORDER BY "createdAt" DESC, id DESC) AS rn
        FROM "Run" run
        WHERE purpose = ${runPurpose.enum.mail_discovery}
          AND "ledgerPartyId" IS NOT NULL
          AND ${notDeleted("run")}
      )
      SELECT "ledgerPartyId", shortcode, status, "failureCode", "dispatchError", at
      FROM ranked
      WHERE rn <= 20
      ORDER BY "ledgerPartyId", rn`),
  ]);

  const mailRunsByMember = new Map<string, MailDiscoveryRunRow[]>();
  for (const row of mailRunsResult.rows) {
    const list = mailRunsByMember.get(row.ledgerPartyId) ?? [];
    list.push(row);
    mailRunsByMember.set(row.ledgerPartyId, list);
  }

  const shopNs = getShopAccountNamespace();
  const aiEgress = getAiGatewayEgress(CUBBY_AI_GATEWAY_ID);
  const now = Date.now();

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
    if (shopNs) {
      tasks.push(
        shopNs
          .getByName(member.id)
          .providerGateState(
            `shop:${member.shortcode}`,
            `Shop · ${member.name}`,
          )
          .catch(() => null),
      );
    }
    const mailCursor = mailByMember.get(member.id);
    if (mailCursor) {
      const gateKey = `gmail:${member.shortcode}`;
      const label = `Gmail · ${member.name}`;
      const gmailGate = getProviderGateStub(
        `gmail:${member.userId ?? member.id}`,
      );
      const memberMailRuns = mailRunsByMember.get(member.id) ?? [];
      if (gmailGate) {
        tasks.push(
          gmailGate
            .gateState(now)
            .then((state: ProviderGateState): ProviderGateState =>
              applyMailDiscoveryFailureOverlay(
                {
                  ...state,
                  gateKey,
                  provider: "gmail",
                  label,
                  connected: true,
                },
                memberMailRuns,
              ),
            )
            .catch(() => null),
        );
      } else {
        tasks.push(
          Promise.resolve(
            applyMailDiscoveryFailureOverlay(
              {
                gateKey,
                provider: "gmail",
                label,
                connected: true,
                status: "open",
                blockedUntil: null,
                streak: 0,
                upstream429Count: 0,
                localDeferralCount: 0,
                lastErrorDetail: null,
                waitingRunCount: 0,
                updatedAt: mailCursor.updatedAt.toISOString(),
              },
              memberMailRuns,
            ),
          ),
        );
      }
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
    .where(eq(ledgerParty.shortcode, parsedShortcode.data))
    .limit(1);
  if (!party) return null;

  if (input.purpose === "shop_sync") {
    const shopNs = getShopAccountNamespace();
    if (!shopNs) return null;
    const label = input.actorLedgerPartyName
      ? `Shop · ${input.actorLedgerPartyName}`
      : "Shop";
    const gateKey = `shop:${parsedShortcode.data}`;
    return shopNs
      .getByName(party.id)
      .providerGateState(gateKey, label)
      .catch(() => null);
  }
  if (input.purpose === "mail_discovery" || input.purpose === "mail_import") {
    const gmailGate = getProviderGateStub(`gmail:${party.userId ?? party.id}`);
    if (!gmailGate) return null;
    const label = input.actorLedgerPartyName
      ? `Gmail · ${input.actorLedgerPartyName}`
      : "Gmail";
    const gateKey = `gmail:${parsedShortcode.data}`;
    const [gate, recentRuns] = await Promise.all([
      gmailGate.gateState().catch(() => null),
      repositoryQueries(db).execute<MailDiscoveryRunRow>(sql`
        SELECT "ledgerPartyId"::text AS "ledgerPartyId", shortcode, status,
          "failureCode", "dispatchError",
          ${isoText(sql`coalesce("endedAt", "updatedAt")`)} AS at
        FROM "Run" run
        WHERE purpose = ${runPurpose.enum.mail_discovery}
          AND "ledgerPartyId" = ${party.id}::uuid
          AND ${notDeleted("run")}
        ORDER BY "createdAt" DESC, id DESC
        LIMIT 20`),
    ]);
    if (!gate) return null;
    return applyMailDiscoveryFailureOverlay(
      {
        ...gate,
        gateKey,
        provider: "gmail" as const,
        label,
      },
      recentRuns.rows,
    );
  }
  return null;
}

export async function clearProviderGate(
  db: Database,
  gateKey: string,
): Promise<ProviderGateState> {
  const now = Date.now();
  const colon = gateKey.indexOf(":");
  if (colon <= 0 || colon === gateKey.length - 1) {
    throw new Error(
      `Invalid provider gate key "${gateKey}"; expected <provider>:<scope>.`,
    );
  }
  const provider = gateKey.slice(0, colon);
  const scope = gateKey.slice(colon + 1);

  if (provider === "ai" && scope === "gateway") {
    const aiEgress = getAiGatewayEgress(CUBBY_AI_GATEWAY_ID);
    if (!aiEgress) throw new Error("AI gateway gate storage is unavailable.");
    return aiEgress.clearCooldowns(now);
  }

  if (provider === "shop" || provider === "gmail") {
    const parsed = ledgerPartyShortcode.safeParse(scope);
    if (!parsed.success) {
      throw new Error(`Unknown member shortcode in gate key "${gateKey}".`);
    }
    const [party] = await repositoryQueries(db)
      .select({
        id: ledgerParty.id,
        userId: ledgerParty.userId,
        name: ledgerParty.name,
      })
      .from(ledgerParty)
      .where(
        and(
          isNull(ledgerParty.deletedAt),
          eq(ledgerParty.shortcode, parsed.data),
        ),
      )
      .limit(1);
    if (!party) throw new Error(`Member ${parsed.data} was not found.`);

    if (provider === "shop") {
      const shopNs = getShopAccountNamespace();
      if (!shopNs) throw new Error("Shop storage is unavailable.");
      const stub = shopNs.getByName(party.id);
      await stub.clearRateLimit();
      return stub.providerGateState(gateKey, `Shop · ${party.name}`);
    }

    const gmailGate = getProviderGateStub(`gmail:${party.userId ?? party.id}`);
    if (!gmailGate) throw new Error("Provider gate storage is unavailable.");
    const state = await gmailGate.clearGate(now);
    return {
      ...state,
      gateKey,
      provider: "gmail",
      label: `Gmail · ${party.name}`,
      connected: true,
    };
  }

  const genericGate = getProviderGateStub(gateKey);
  if (!genericGate) {
    throw new Error(`Provider gate "${gateKey}" is unavailable.`);
  }
  return genericGate.clearGate(now);
}
