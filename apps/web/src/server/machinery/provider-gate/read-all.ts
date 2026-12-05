import type { CalendarFeedInspection } from "@cubby/schemas/calendar";
import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import { CUBBY_AI_GATEWAY_ID } from "@cubby/shared/ai/gateway-metadata";
import { and, eq, isNotNull, isNull } from "drizzle-orm";

import { getAiGatewayEgress, getShopAccountNamespace } from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerParty, mailboxCursor } from "~/server/db/retained-tables";
import { getProviderGateStub } from "~/server/machinery/client";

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
  const dirtyReason = inspection.dirty?.reason ?? null;
  const blockedUntil = inspection.alarmAt;
  const status: ProviderGateState["status"] = !inspection.tokenConfigured
    ? "disconnected"
    : "open";
  return {
    gateKey: "caldav:household",
    provider: "caldav",
    label: "Calendar Feed",
    connected: inspection.tokenConfigured,
    status,
    blockedUntil,
    streak: 0,
    upstream429Count: 0,
    localDeferralCount: 0,
    lastErrorDetail: dirtyReason ? `Pending refresh: ${dirtyReason}` : null,
    waitingRunCount: inspection.dirty ? 1 : 0,
    updatedAt: inspection.snapshot?.generatedAt ?? inspection.inspectedAt,
  };
}

export async function readAllProviderGates(
  db: Database,
  inspectCalendar?: () => Promise<CalendarFeedInspection | null>,
): Promise<ProviderGateState[]> {
  const q = repositoryQueries(db);
  const [members, mailCursors] = await Promise.all([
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
        providerRetryAt: mailboxCursor.providerRetryAt,
        updatedAt: mailboxCursor.updatedAt,
      })
      .from(mailboxCursor),
  ]);

  const shopNs = getShopAccountNamespace();
  const aiEgress = getAiGatewayEgress(CUBBY_AI_GATEWAY_ID);
  const now = Date.now();

  const mailByMember = new Map<string, (typeof mailCursors)[number]>();
  for (const cursor of mailCursors) {
    const existing = mailByMember.get(cursor.ledgerPartyId);
    if (
      !existing ||
      (cursor.providerRetryAt?.getTime() ?? 0) >
        (existing.providerRetryAt?.getTime() ?? 0)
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
      if (gmailGate) {
        tasks.push(
          gmailGate
            .gateState(now)
            .then((state: ProviderGateState): ProviderGateState => ({
              ...state,
              gateKey,
              provider: "gmail",
              label,
              connected: true,
              blockedUntil:
                state.blockedUntil ??
                (mailCursor.providerRetryAt &&
                mailCursor.providerRetryAt.getTime() > now
                  ? mailCursor.providerRetryAt.toISOString()
                  : null),
              status:
                state.status !== "open"
                  ? state.status
                  : mailCursor.providerRetryAt &&
                      mailCursor.providerRetryAt.getTime() > now
                    ? "rate_limited"
                    : "open",
            }))
            .catch(() => null),
        );
      } else {
        const retryAt =
          mailCursor.providerRetryAt &&
          mailCursor.providerRetryAt.getTime() > now
            ? mailCursor.providerRetryAt.toISOString()
            : null;
        tasks.push(
          Promise.resolve({
            gateKey,
            provider: "gmail",
            label,
            connected: true,
            status: retryAt ? "rate_limited" : "open",
            blockedUntil: retryAt,
            streak: retryAt ? 1 : 0,
            upstream429Count: 0,
            localDeferralCount: 0,
            lastErrorDetail: null,
            waitingRunCount: 0,
            updatedAt: mailCursor.updatedAt.toISOString(),
          }),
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
    return gmailGate
      .gateState()
      .then((state: ProviderGateState) => ({
        ...state,
        gateKey,
        provider: "gmail" as const,
        label,
      }))
      .catch(() => null);
  }
  return null;
}
