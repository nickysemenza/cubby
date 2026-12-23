import {
  isDeniedBrowserHost,
  type BrowserQuickActionInput,
  type BrowserQuickActionOut,
} from "@cubby/schemas/browser-companion";
import {
  browserPageReference,
  type BrowserCommandObservation,
  type PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, runEntityId } from "@cubby/schemas/identifiers";
import {
  coordinatorModelFor,
  importRunAgentIdentity,
} from "@cubby/schemas/import-run-agent";
import { eq } from "drizzle-orm";

import { formatPlainDate } from "~/lib/date-format";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerParty, run as runTable } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { createLogger } from "~/server/observability/log";

import { onlyTheseCharges } from "../policy/billing-row";
import { effectiveDeniedDomains } from "../policy/browser-policy";
import { ClipRefusal } from "../policy/clip-refusal";
import { fenceGrant } from "../repo/grants";
import { chargeLabel, memberCharges } from "../repo/open-charges";
import { readMemberSettings } from "../repo/settings";
import { resolveStoreVendor } from "../repo/store-resolver";
import { maybeInsertSeedObservationInTx } from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import { fillFromBilling } from "./fill-from-billing";

const logger = createLogger("fill-charges");

/** A Worker outlives its closed request by 30 seconds. Start no charge late. */
const START_WITHIN_MS = 15_000;
const MONTHS_NAMED = 12;

/**
 * Fill in the member's charges at a store from the billing history they have
 * open. Each charge gets a repair Run of its own, started, filled and
 * completed in one transaction and without Pi, so that each has its receipt
 * and undo and a refused one leaves nothing.
 */
export async function fillCharges(
  db: Database,
  grant: ActiveGrant,
  actor: ActorContext,
  { url, tables }: Extract<BrowserQuickActionInput, { action: "fill_charges" }>,
): Promise<BrowserQuickActionOut> {
  const started = Date.now();
  const { member } = grant;
  const { hostname, origin } = new URL(url);
  const settings = await readMemberSettings(db, member);
  if (isDeniedBrowserHost(hostname, effectiveDeniedDomains(settings)))
    throw new ClipRefusal(
      "domain_denied",
      "Cubby does not read pages on this site.",
    );
  const page: BrowserCommandObservation = {
    url,
    finalUrl: url,
    origin,
    kind: "page",
    title: "Billing history",
    headings: [],
    text: "",
    tables,
    identifiers: {},
    links: [],
    images: [],
    challenge: { detected: false },
    truncated: false,
    observedAt: new Date().toISOString(),
  };
  if (onlyTheseCharges(page, []) === page)
    throw new ClipRefusal(
      "conflict",
      "This page has no list of charges Cubby can read. Open the store’s billing history, then try again.",
    );
  const store = await resolveStoreVendor(db, member, hostname);
  const open =
    store.kind === "resolved"
      ? await memberCharges(db, member, store.vendor.vendorIds)
      : [];
  const listed = open.filter((charge) =>
    onlyTheseCharges(page, [charge]).tables.some(({ rows }) => rows.length > 1),
  );
  if (store.kind !== "resolved" || !open.length)
    throw new ClipRefusal(
      "conflict",
      "No charge of yours here needs details. If a charge has no purchaser, set who bought it in Cubby first.",
    );

  const [party] = await repositoryQueries(db)
    .select({ shortcode: ledgerParty.shortcode, name: ledgerParty.name })
    .from(ledgerParty)
    .where(eq(ledgerParty.id, member.ledgerPartyId));
  const fill = async (charge: (typeof listed)[number]) => {
    const purchaseShortcode = parseShortcodeFor(
      "purchase",
      charge.purchaseShortcode,
    );
    const runId = runEntityId.parse(crypto.randomUUID());
    const generation = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const input: PurchaseRepairRunInput = {
      kind: "purchase_repair",
      targetKind: "purchase",
      mode: "repair",
      purchaseId: charge.purchaseId,
      purchaseShortcode,
      targetGrantId: grant.grantId,
      initialUrl: url,
      allowedOrigins: [hostname],
    };
    return fillFromBilling(
      db,
      { ...actor, writeSource: "pi_repair" },
      (locked, work) =>
        withTransaction(locked, async (tx) => {
          const inTx = databaseForTransaction(tx);
          await fenceGrant(inTx, grant);
          await insertWithShortcode(tx, "run", {
            id: runId,
            ledgerPartyId: member.ledgerPartyId,
            actorUserId: member.userId,
            actorName: grant.memberName,
            actorEmail: "",
            actorLedgerPartyShortcode: party!.shortcode,
            actorLedgerPartyName: party!.name,
            actorLedgerPartyKind: "person",
            vendorId: store.vendor.vendorId,
            purpose: "purchase_repair",
            coordinatorModel: coordinatorModelFor("purchase_repair"),
            trigger: "manual",
            cause: "member_request",
            status: "running",
            dispatchEventId: generation,
            agentSessionId: importRunAgentIdentity(runId, "purchase_repair"),
            notes: `Fill in ${purchaseShortcode} from a billing history`,
            input,
          });
          await maybeInsertSeedObservationInTx({
            tx,
            commandId,
            seeded: page,
            runId,
            ...member,
            generation,
            targetGrantId: grant.grantId,
            input,
            settings,
          });
          const done = await work(inTx, { runId, generation });
          await tx
            .update(runTable)
            .set({ status: "completed", endedAt: new Date() })
            .where(eq(runTable.id, runId));
          return done;
        }),
      {
        requestKey: "capture",
        purchaseShortcode,
        pageRef: await browserPageReference(commandId),
      },
    );
  };

  const filled: string[] = [];
  const doubts = new Map<string, string[]>();
  for (const charge of listed) {
    const result =
      Date.now() - started > START_WITHIN_MS
        ? { status: "late" as const, detail: "Press the button again." }
        : await fill(charge).catch((error: unknown) => {
            if (!filled.length) throw error;
            logger.error("A charge was not filled in", { error });
            return {
              status: "failed" as const,
              detail: "Cubby could not save this. Press the button again.",
            };
          });
    if (result.status === "applied") filled.push(result.purchaseShortcode);
    else
      doubts.set(result.detail, [
        ...(doubts.get(result.detail) ?? []),
        chargeLabel(charge),
      ]);
  }
  const count = (n: number) => (n === 1 ? "1 charge" : `${n} charges`);
  const months = new Set(
    open
      .filter((charge) => !listed.includes(charge))
      .map(({ date }) => formatPlainDate(date).replace(/ \d+,/u, "")),
  );
  const named = [...months].slice(0, MONTHS_NAMED).join(", ");
  const summary = [
    filled.length && `Filled in ${count(filled.length)}.`,
    ...[...doubts].map(
      ([detail, labels]) => `Not filled in: ${labels.join("; ")}. ${detail}`,
    ),
    months.size &&
      `Not on this page: ${named}${months.size > MONTHS_NAMED ? " and older" : ""}. If the history has more pages, go to the next one and press the button again.`,
  ]
    .filter(Boolean)
    .join(" ");
  if (!filled.length) throw new ClipRefusal("conflict", summary);
  return {
    ok: true,
    summary,
    entityUrl: `/${filled.length === 1 ? filled[0]! : store.vendor.vendorShortcode}`,
  };
}
