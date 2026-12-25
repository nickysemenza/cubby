import {
  BILLING_PAGES,
  type BillingStop,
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
  boundTransaction,
  databaseForTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerParty, run as runTable } from "~/server/db/schema";
import { auditedInRun } from "~/server/generic/audit-log/repo/audit-log";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { createLogger } from "~/server/observability/log";

import { endsWith, hasRowOf, isChargeList } from "../policy/billing-row";
import { ClipRefusal } from "../policy/clip-refusal";
import { fenceGrant } from "../repo/grants";
import { chargeLabel, filledLately, memberCharges } from "../repo/open-charges";
import { resolveStoreVendor } from "../repo/store-resolver";
import { maybeInsertSeedObservationInTx } from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import { fillFromBilling } from "./fill-from-billing";
import type { PhaseLog } from "./phase-log";

const logger = createLogger("fill-charges");

/** A Worker outlives its closed request by 30 seconds. Start no charge late. */
const START_WITHIN_MS = 15_000;
const MONTHS_NAMED = 12;
const STOPPED: Record<BillingStop, string> = {
  no_button: "Cubby found no button to the next page.",
  no_rows: "The next page took too long to load.",
  same_rows: "The button to the next page brought no other rows.",
  address: "The page’s address changed on the way to the next page.",
  lost: "Cubby could not read the next page.",
};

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
  {
    url,
    tables,
    hasNext,
    after,
    stopped,
  }: Extract<BrowserQuickActionInput, { action: "fill_charges" }>,
  timing: PhaseLog,
): Promise<BrowserQuickActionOut> {
  const started = Date.now();
  const pages = (after?.page ?? 1) - (stopped ? 1 : 0);
  const lists = tables.filter(isChargeList);
  const { member } = grant;
  const { hostname, origin } = new URL(url);
  const page: BrowserCommandObservation = {
    url,
    finalUrl: url,
    origin,
    kind: "page",
    title: "Billing history",
    headings: [],
    text: "",
    tables: lists,
    identifiers: {},
    links: [],
    images: [],
    challenge: { detected: false },
    truncated: false,
    observedAt: new Date().toISOString(),
  };
  if (!lists.length)
    throw new ClipRefusal(
      "conflict",
      "This page has no list of charges Cubby can read. Open the store’s billing history, then try again.",
    );
  const store = await resolveStoreVendor(db, member, hostname);
  const charges =
    store.kind === "resolved"
      ? await memberCharges(db, member, store.vendor.vendorIds)
      : [];
  timing.mark("chargesMs");
  // A member's undo sticks. One they have named since needs no word about it.
  const open = charges.filter(({ undoneName }) => undoneName === null);
  const undone = charges.filter(
    (charge) => charge.undoneName === charge.name && hasRowOf(page, charge),
  );
  const listed = open.filter((charge) => hasRowOf(page, charge));
  if (store.kind !== "resolved" || (!open.length && !undone.length && !after))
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
      // Cubby fills the charge from the member's Capture press; Pi never runs.
      { ...auditedInRun(actor, runId), writeSource: "capture" },
      (locked, work) =>
        withTransactionOn(boundTransaction(locked) ?? locked, async (tx) => {
          timing.mark("lockMs");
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
          });
          timing.mark("runMs");
          const done = await work(inTx, { runId, generation });
          timing.mark("writeMs");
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
  const held = hasNext ? listed.filter((charge) => endsWith(page, charge)) : [];
  const doubts = new Map<string, string[]>();
  if (undone.length)
    doubts.set(
      undone.length === 1
        ? "You undid this before. Name it in Cubby if you want details."
        : "You undid these before. Name them in Cubby if you want details.",
      undone.map(chargeLabel),
    );
  for (const charge of listed) {
    const result = held.includes(charge)
      ? {
          status: "held" as const,
          detail:
            "The next page could have another row of that day and amount.",
        }
      : Date.now() - started > START_WITHIN_MS
        ? { status: "late" as const, detail: "Press the button again." }
        : await fill(charge).catch((error: unknown) => {
            if (!filled.length) throw error;
            logger.error("A charge was not filled in", { error });
            return {
              status: "failed" as const,
              detail: "Cubby could not save this. Press the button again.",
            };
          });
    timing.mark("commitMs");
    timing.count("charges");
    if (result.status === "applied") filled.push(result.purchaseShortcode);
    else
      doubts.set(result.detail, [
        ...(doubts.get(result.detail) ?? []),
        chargeLabel(charge),
      ]);
  }
  const count = (n: number) => (n === 1 ? "1 charge" : `${n} charges`);
  const absent = open.filter((charge) => !listed.includes(charge));
  const months = new Set(
    absent.map(({ date }) => formatPlainDate(date).replace(/ \d+,/u, "")),
  );
  const named = [...months].slice(0, MONTHS_NAMED).join(", ");
  const isMissing = absent.length + held.length > 0;
  const before = after?.filled.length
    ? (await filledLately(db, member, store.vendor.vendorIds)).flatMap(
        ({ shortcode }) =>
          after.filled.some((one) => one === shortcode) ? shortcode : [],
      )
    : [];
  const all = [...new Set([...before, ...filled])];
  // A Run keeps no more tables than this.
  const hasRoom = lists.length + lists.length / pages <= 12;
  const next =
    hasNext && isMissing && hasRoom && pages < BILLING_PAGES && !stopped;
  // Also the answer when Capture cannot come back with the next page.
  const isUnread = next || stopped;
  const summary = [
    all.length && `Filled in ${count(all.length)}.`,
    ...[...doubts].map(
      ([detail, labels]) => `Not filled in: ${labels.join("; ")}. ${detail}`,
    ),
    pages > 1 &&
      `Cubby read ${pages} pages${isUnread ? "" : ", and this page is now on the last of them"}.`,
    isUnread &&
      `${stopped ? STOPPED[stopped] : "Cubby has not read the next page."} Once it shows, press the button again.`,
    !isUnread &&
      months.size &&
      `Not on ${pages > 1 ? "these pages" : "this page"}: ${named}${months.size > MONTHS_NAMED ? " and older" : ""}.`,
    !isUnread &&
      isMissing &&
      (hasNext || pages === 1) &&
      "If the history has more pages, go to the next one and press the button again.",
  ]
    .filter(Boolean)
    .join(" ");
  if (!all.length && !next && !after)
    throw new ClipRefusal("conflict", summary);
  return {
    ok: true,
    summary,
    ...(all.length && {
      entityUrl: `/${all.length === 1 ? all[0]! : store.vendor.vendorShortcode}`,
    }),
    ...(next && {
      next: {
        page: pages + 1,
        filled: all.map((one) => parseShortcodeFor("purchase", one)),
      },
    }),
  };
}
