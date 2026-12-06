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
  const status: ProviderGateState["status"] = !inspection.tokenConfigured
    ? "disconnected"
    : "open";
  return {
    gateKey: "caldav:household",
    provider: "caldav",
    label: "Calendar Feed",
    connected: inspection.tokenConfigured,
    status,
    blockedUntil: null,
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
            }))
            .catch(() => null),
        );
      } else {
        tasks.push(
          Promise.resolve({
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
