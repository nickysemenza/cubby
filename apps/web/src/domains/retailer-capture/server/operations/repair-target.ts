import {
  browserPageReference,
  type BrowserCommandObservation,
  type SavedPageRunInput,
} from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import type { RepairRefusal } from "@cubby/schemas/repair-writes";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import {
  itemizationNeverUndone,
  itemizedByRun,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import {
  assertRunCapability,
  type RunCapability,
} from "~/domains/run/server/repo/purpose-policy-rules";
import type { Database } from "~/server/db";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { runAfterCommit } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, run as runTable, vendorAccount } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { admitRunQuestions } from "~/server/generic/push/repo/admission";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { pageRouteOf } from "../policy/browser-policy";
import { supportsOrderFinding } from "../policy/order-finding";
import {
  provenCard,
  provesTotal,
  textPrintsNumber,
} from "../policy/printed-order";
import { carriesNumber, isUnattended } from "../policy/unattended-repair";
import { readInvestigationTarget } from "../repo/investigation-target";
import { billingFillNeverUndone } from "../repo/open-charges";
import { orderMemoryKey } from "../repo/order-memory";
import {
  memberOwnsPurchase,
  ownedByReceipt,
  targetPurchase,
} from "../repo/purchase-scope";
import type { RepairAsk } from "../repo/repair-ask";
import { askMember } from "../repo/repair-question";
import { completedRunPages } from "../repo/repair-receipt";
import { resolveStoreVendor } from "../repo/store-resolver";
import {
  deliverableObservation,
  loadActivePurchaseRepairRun,
  loadRepairRun,
  scopedObservation,
} from "./browser-command-lifecycle";

/** What every direct write of a private repair Run checks before it writes. */

export const repairUnauthorized = (message: string) =>
  createAppError("RUN_CONTROL_REFUSED", message);

/** A refusal the caller can act on. Throwing it rolls its write back. */
export class RepairRefused extends Error {
  constructor(
    readonly reason: RepairRefusal,
    readonly detail: string,
  ) {
    super(detail);
  }
}
/** What only the purchase's member can settle, and what to ask them. */
export class RepairDoubt extends RepairRefused {
  readonly ask: RepairAsk;
  constructor(
    readonly scope: RepairScope,
    ask: Omit<
      RepairAsk,
      "purchaseShortcode" | "runId" | "generation" | "shown" | "shared"
    >,
    /** What the question rests on besides its own words. */
    facts: unknown,
  ) {
    super("needs_choice", ask.reason);
    const { target, loaded, generation, shared } = scope;
    const { id, shortcode, vendorId, orderId, date, displayLabel } = target;
    const total = String(target.statedTotal);
    const bought = { id, vendorId, orderId, date, displayLabel, total };
    this.ask = {
      ...ask,
      reason: ask.reason || "What made Cubby unsure is gone. Choose again.",
      purchaseShortcode: parseShortcodeFor("purchase", shortcode),
      runId: loaded.run.id,
      generation,
      shared,
      // Another read of the same page keeps the answers.
      shown: digestValue({ ...ask, pageRef: null, facts, bought }),
    };
  }
}
/** Whether to stop and ask: a Run when it has a doubt, and an answer once, to
 * see that what the member was shown is still so. */
export const mustAsk = ({ confirmed }: RepairScope, reason: string) =>
  confirmed ? confirmed === "check" : reason !== "";
/** Leave the question of a refused write, which was rolled back, and say why
 * it was refused. */
export async function askAfter(tx: Database, error: RepairRefused) {
  let { reason, detail } = error;
  if (error instanceof RepairDoubt) {
    const { target, loaded } = error.scope;
    const { ledgerPartyId } = loaded.member;
    if (await askMember(tx, target, ledgerPartyId, error.ask)) {
      detail = `${detail} Cubby has asked the member.`;
      // What Cubby asked by itself waits for the daily notice.
      if (
        !isUnattended(loaded.run) &&
        (await admitRunQuestions(tx, {
          runId: loaded.run.id,
          memberPartyId: ledgerPartyId,
        }))
      )
        await runAfterCommit(tx, async () => {
          await enqueueBackgroundJob(
            { version: BACKGROUND_JOB_MESSAGE_VERSION, kind: "push_deliver" },
            // A little after it is due.
            { delaySeconds: 125 },
          );
        });
    } else {
      reason = "held";
      detail = "A member chose to leave this as it is, so nobody was asked.";
    }
  }
  return { status: "refused" as const, reason, detail };
}
export function refuse(reason: RepairRefusal, detail: string): never {
  throw new RepairRefused(reason, detail);
}

/** A key names one request. It cannot ask for something else later. */
export function assertSameRequest(
  { receipt }: { receipt: { requestDigest: string } },
  requestDigest: string,
) {
  if (receipt.requestDigest !== requestDigest)
    throw createAppError(
      "RUN_OPERATION_REPLAY_CONFLICT",
      "This request key was already used for a different request. Choose a new key.",
    );
}

export type RepairDispatch = {
  runId: RunId;
  generation: string | null;
  /** The member answered what this dispatch left open. The Run may be over.
   * Each answer is checked first, which only asks again, and then saved. */
  confirmed?: "check" | "save";
  /** Another part of the question links the same address. */
  shared?: boolean;
};
/**
 * Authorize the caller's private repair in a transaction and work inside it.
 * A write that needs a model enters once before asking it and again, under
 * the money lock, to write: whatever changed meanwhile is checked anew.
 */
export type EnterRepair = <T>(
  db: Database,
  work: (tx: Database, dispatch: RepairDispatch) => Promise<T>,
) => Promise<T>;

/** Enter under the money lock. */
export const enterToWrite = <T>(
  db: Database,
  enter: EnterRepair,
  work: Parameters<typeof enter<T>>[1],
) => withMoneyLock(db, (locked) => enter(locked, work), { limits: "queued" });

type RepairInput = NonNullable<
  Awaited<ReturnType<typeof loadActivePurchaseRepairRun>>
>["input"];

/** The one write a saved page can prove. Everything else needs a page the Run
 * would have to open. */
const SAVED_PAGE_WRITE = {
  order: "itemize_purchase",
  billing: "fill_from_billing",
} as const satisfies Record<SavedPageRunInput["page"], RunCapability>;

/** The confirmation mail a Run started on, before any payment. */
export const admittedByMail = ({
  input,
}: Pick<RepairScope["loaded"], "input">) =>
  "admission" in input ? input.admission?.confirmation : undefined;

/** A saved order page whose member named no Purchase, so settlement finds it. */
export const namesNoPurchase = (
  input: RepairInput,
): input is SavedPageRunInput =>
  input.targetKind === "saved_page" &&
  input.page === "order" &&
  !input.targets.length;

/** The live repair Run and its member, under lock. */
export async function lockRepairRun(
  tx: Database,
  actor: ActorContext,
  { runId, generation, confirmed, shared = false }: RepairDispatch,
  {
    capability,
    byReceipt = false,
  }: { capability: RunCapability; byReceipt?: boolean },
) {
  const q = repositoryQueries(tx);
  await q
    .select({ id: runTable.id })
    .from(runTable)
    .where(eq(runTable.id, runId))
    .for("no key update");
  const load = confirmed ? loadRepairRun : loadActivePurchaseRepairRun;
  const loaded = await load(tx, runId);
  if (
    !loaded ||
    !generation ||
    (!confirmed &&
      (loaded.run.status !== "running" ||
        loaded.run.dispatchEventId !== generation)) ||
    loaded.member.userId !== actor.userId
  )
    throw repairUnauthorized("This private repair Run is no longer active.");
  assertRunCapability(loaded.run.purpose, capability);
  if (loaded.input.mode !== "repair")
    throw repairUnauthorized(
      "This Run may only investigate. It cannot change a purchase.",
    );
  const saved = loaded.input.targetKind === "saved_page" ? loaded.input : null;
  // Nor may it cite a mail, which `byReceipt` says.
  if (
    saved &&
    (byReceipt ||
      SAVED_PAGE_WRITE[saved.page] !== capability ||
      (saved.enrichOnly && saved.targets.length > 0))
  )
    throw repairUnauthorized("A saved page does not allow this change.");
  return { loaded, generation, confirmed, shared };
}

/** {@link lockRepairRun} with the target Purchase, also under lock. */
export async function lockRepairTarget(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  purchaseShortcode: string,
  {
    capability,
    verb,
    ofAccount = false,
    byReceipt = false,
    acceptedReceiptProducts = false,
    matched,
  }: {
    capability: RunCapability;
    verb: string;
    ofAccount?: boolean;
    /** The change cites a mail, which can say whose purchase it is. */
    byReceipt?: boolean;
    acceptedReceiptProducts?: boolean;
    /** What settlement found for a page that names no Purchase. */
    matched?: PurchaseId | undefined;
  },
) {
  const q = repositoryQueries(tx);
  const run = await lockRepairRun(tx, actor, dispatch, {
    capability,
    byReceipt,
  });
  const { loaded, generation, confirmed } = run;
  let receiptPurchaser: LedgerPartyId | undefined;
  let pinnedReceiptPurchase = false;
  if ("investigation" in loaded.input && loaded.input.investigation) {
    const current = await readInvestigationTarget(
      tx,
      loaded.member,
      loaded.input.investigation.target,
    );
    if (current.purchase !== purchaseShortcode) {
      const household = current.householdReceipt;
      if (!acceptedReceiptProducts || household?.purchase !== purchaseShortcode)
        throw repairUnauthorized(
          "The investigation target no longer proves this Purchase.",
        );
      receiptPurchaser = household.purchaserPartyId;
    }
    pinnedReceiptPurchase =
      acceptedReceiptProducts && loaded.input.targetKind === "investigation";
  }
  const isMatched = matched !== undefined && namesNoPurchase(loaded.input);
  const scope = pinnedReceiptPurchase
    ? eq(purchase.shortcode, purchaseShortcode)
    : isMatched
      ? eq(purchase.id, matched)
      : targetPurchase(loaded.input, purchaseShortcode, ofAccount);
  if (!scope)
    throw repairUnauthorized(
      `Only this Run's own target purchase can be ${verb}.`,
    );
  const [target] = await q
    .select()
    .from(purchase)
    .where(
      and(
        scope,
        notDeleted(purchase),
        or(
          (byReceipt ? ownedByReceipt : memberOwnsPurchase)(
            receiptPurchaser
              ? { ledgerPartyId: sql`${receiptPurchaser}` }
              : loaded.member,
          ),
          // The bank's import can leave open whose charge it booked.
          isMatched
            ? and(
                isNull(purchase.purchaserOverrideId),
                isNull(purchase.vendorAccountId),
              )
            : undefined,
        ),
        // A member's undo of a filled charge sticks, whoever saves the page.
        loaded.input.targetKind === "saved_page" &&
          loaded.input.page === "billing"
          ? billingFillNeverUndone
          : undefined,
      ),
    )
    .for("no key update");
  if (!target)
    throw repairUnauthorized(
      "The purchase is no longer available to this member.",
    );
  if (
    !confirmed &&
    capability !== "itemize_purchase" &&
    isUnattended(loaded.run) &&
    !(await q.$count(
      purchase,
      and(
        eq(purchase.id, target.id),
        itemizedByRun(purchase.id, dispatch.runId, generation),
        itemizationNeverUndone(purchase.id),
      ),
    ))
  )
    throw repairUnauthorized(
      "Itemize this purchase first. Until then nothing shows whose login the browser has.",
    );
  return { ...run, target, ...(receiptPurchaser && { receiptPurchaser }) };
}

export type RepairScope = Awaited<ReturnType<typeof lockRepairTarget>>;

/** The one completed page of this dispatch the reference names, and every
 * page the Run read, also before a restart, which may contradict it. */
export async function readRunPage(
  tx: Database,
  { loaded, generation, confirmed }: Omit<RepairScope, "target">,
  pageRef: string,
) {
  const rows = await completedRunPages(tx, loaded.run.id, null);
  for (const row of rows) {
    if (row.generation !== generation) continue;
    if ((await browserPageReference(row.id)) !== pageRef) continue;
    const page = confirmed
      ? await scopedObservation(tx, row, loaded)
      : await deliverableObservation(tx, row, loaded);
    const grantId = loaded.input.targetGrantId ?? row.targetGrantId;
    if (page && grantId)
      return {
        page,
        grantId,
        commandId: row.id,
        // The row names whoever asked first, also when the other joined.
        route: pageRouteOf(row.piTaskId),
        pages: rows.flatMap(({ observation }) => observation ?? []),
      };
  }
  throw repairUnauthorized(
    "This Run has no completed page with that reference.",
  );
}

/**
 * The store and the member's one account there, when the page is on the
 * purchase's store and neither the Run nor the purchase names another account.
 */
export async function purchaseStore(
  tx: Database,
  { loaded, target }: RepairScope,
  pageUrl: string,
  refused: (
    reason: "wrong_store" | "account_conflict",
    detail: string,
  ) => never,
  /** Also a store where nobody in the household has an account, for a
   * purchase whose purchaser is this member. */
  { withoutAccount = false } = {},
) {
  const store = await resolveStoreVendor(tx, loaded.member, pageUrl);
  if (
    store.kind !== "resolved" ||
    !store.vendor.vendorIds.includes(target.vendorId)
  )
    return refused("wrong_store", "The page is not on this purchase's store.");
  const { account, vendor } = store;
  if (
    withoutAccount &&
    target.purchaserOverrideId === loaded.member.ledgerPartyId &&
    !target.vendorAccountId &&
    !loaded.run.vendorAccountId &&
    !(await repositoryQueries(tx).$count(
      vendorAccount,
      and(
        inArray(vendorAccount.vendorId, vendor.vendorIds),
        notDeleted(vendorAccount),
      ),
    ))
  )
    return { account, vendor };
  if (
    !account ||
    (loaded.run.vendorAccountId &&
      loaded.run.vendorAccountId !== account.vendorAccountId) ||
    (target.vendorAccountId &&
      target.vendorId === vendor.vendorId &&
      target.vendorAccountId !== account.vendorAccountId)
  )
    return refused(
      "account_conflict",
      "The purchase is not on the member's one account at this store.",
    );
  return { account, vendor };
}

/**
 * The stored page a write cites, once it is on the purchase's store, proves
 * this whole order by itself, no other page of the Run contradicts it, and
 * neither the order nor the page is saved for another purchase.
 */
export async function readOrderPage(
  tx: Database,
  scope: RepairScope,
  pageRef: string,
  orderId: string,
) {
  const { loaded, target } = scope;
  const read = await readRunPage(tx, scope, pageRef);
  const { vendor } = await purchaseStore(tx, scope, read.page.finalUrl, refuse);
  const url = verifiedPageUrl(read.page.finalUrl);
  // A page can call the order's number something else, such as a transaction
  // number. Its own address and the purchase's record then say what it is.
  const isOwn = (page: BrowserCommandObservation) =>
    target.orderId === orderId &&
    carriesNumber(page.finalUrl, orderId) &&
    textPrintsNumber(page, orderId);
  const proves = (pages: BrowserCommandObservation[]) =>
    url !== null &&
    supportsOrderFinding(pages, url, { orderId }, "complete_detail", isOwn);
  if (!url || !proves([read.page]) || !proves(read.pages))
    return refuse(
      "page_unusable",
      "The page is not one complete order with this purchase's order number.",
    );
  // The proof stands for the payment or mail it was made on, whatever is read
  // later. An item's listing says nothing about it.
  if (
    isUnattended(loaded.run) &&
    !(admittedByMail(loaded) ? provesTotal : provenCard)(
      read.pages.filter((one) => one.url === read.page.url),
      target.statedTotal,
    )
  )
    refuse(
      "page_unusable",
      "The page does not show the total, or the card, this purchase was itemized from.",
    );
  const [other] = await repositoryQueries(tx)
    .select({ id: purchase.id })
    .from(browserOrderLocator)
    .innerJoin(purchase, eq(purchase.id, browserOrderLocator.purchaseId))
    .where(
      and(
        eq(browserOrderLocator.ledgerPartyId, loaded.member.ledgerPartyId),
        eq(browserOrderLocator.vendorId, target.vendorId),
        or(
          eq(browserOrderLocator.orderKey, orderMemoryKey(orderId) ?? ""),
          eq(browserOrderLocator.detailUrl, url),
        ),
        ne(purchase.id, target.id),
        notDeleted(purchase),
      ),
    )
    .limit(1);
  if (other)
    refuse(
      "different_purchase",
      "This order page belongs to another purchase.",
    );
  return { ...read, url, vendor };
}
