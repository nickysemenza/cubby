import { browserPageReference } from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import type { RepairRefusal } from "@cubby/schemas/repair-writes";
import { and, eq, type SQL } from "drizzle-orm";

import {
  assertRunCapability,
  type RunCapability,
} from "~/domains/run/server/repo/purpose-policy-rules";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, run as runTable } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import { memberOwnsPurchase, purchaseWindow } from "../repo/purchase-scope";
import { completedRunPages } from "../repo/repair-receipt";
import { resolveStoreVendor } from "../repo/store-resolver";
import {
  deliverableObservation,
  loadActivePurchaseRepairRun,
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

export type RepairDispatch = { runId: RunId; generation: string | null };
/**
 * Authorize the caller's private repair in a transaction and work inside it.
 * A write that needs a model enters once before asking it and again, under
 * the money lock, to write: whatever changed meanwhile is checked anew.
 */
export type EnterRepair = <T>(
  db: Database,
  work: (tx: Database, dispatch: RepairDispatch) => Promise<T>,
) => Promise<T>;

type RepairInput = NonNullable<
  Awaited<ReturnType<typeof loadActivePurchaseRepairRun>>
>["input"];

/**
 * The one Purchase this Run may change under that shortcode, or null. A
 * Vendor Account Run reaches each Purchase of that account in its window,
 * and only for a write that says so.
 */
function targetPurchase(
  input: RepairInput,
  purchaseShortcode: string,
  ofAccount: boolean,
): SQL | null {
  if (input.targetKind === "product") return null;
  if (input.targetKind === "vendor_account")
    return ofAccount
      ? and(
          eq(purchase.shortcode, purchaseShortcode),
          eq(
            purchase.vendorAccountId,
            parseEntityId("vendorAccount", input.vendorAccountId),
          ),
          eq(purchase.vendorId, parseEntityId("vendor", input.vendorId)),
          purchaseWindow(input.reconciliation),
        )!
      : null;
  return input.purchaseShortcode === purchaseShortcode
    ? eq(purchase.id, parseEntityId("purchase", input.purchaseId))
    : null;
}

/** The live repair Run, its member and the target Purchase, under lock. */
export async function lockRepairTarget(
  tx: Database,
  actor: ActorContext,
  { runId, generation }: RepairDispatch,
  purchaseShortcode: string,
  {
    capability,
    verb,
    ofAccount = false,
  }: { capability: RunCapability; verb: string; ofAccount?: boolean },
) {
  const q = repositoryQueries(tx);
  await q
    .select({ id: runTable.id })
    .from(runTable)
    .where(eq(runTable.id, runId))
    .for("no key update");
  const loaded = await loadActivePurchaseRepairRun(tx, runId);
  if (
    !loaded ||
    loaded.run.status !== "running" ||
    !generation ||
    loaded.run.dispatchEventId !== generation ||
    loaded.member.userId !== actor.userId
  )
    throw repairUnauthorized("This private repair Run is no longer active.");
  assertRunCapability(loaded.run.purpose, capability);
  if (loaded.input.mode !== "repair")
    throw repairUnauthorized(
      "This Run may only investigate. It cannot change a purchase.",
    );
  const scope = targetPurchase(loaded.input, purchaseShortcode, ofAccount);
  if (!scope)
    throw repairUnauthorized(
      `Only this Run's own target purchase can be ${verb}.`,
    );
  const [target] = await q
    .select()
    .from(purchase)
    .where(and(scope, notDeleted(purchase), memberOwnsPurchase(loaded.member)))
    .for("no key update");
  if (!target)
    throw repairUnauthorized(
      "The purchase is no longer available to this member.",
    );
  return { loaded, generation, target };
}

type RepairScope = Awaited<ReturnType<typeof lockRepairTarget>>;

/** The one completed page of this dispatch the reference names, and every
 * page the dispatch read, which may contradict it. */
export async function readRunPage(
  tx: Database,
  { loaded, generation }: RepairScope,
  pageRef: string,
) {
  const rows = await completedRunPages(tx, loaded.run.id, generation);
  for (const row of rows) {
    if ((await browserPageReference(row.id)) !== pageRef) continue;
    const page = await deliverableObservation(tx, row, loaded);
    const grantId = loaded.input.targetGrantId ?? row.targetGrantId;
    if (page && grantId)
      return {
        page,
        grantId,
        commandId: row.id,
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
) {
  const store = await resolveStoreVendor(tx, loaded.member, pageUrl);
  if (
    store.kind !== "resolved" ||
    !store.vendor.vendorIds.includes(target.vendorId)
  )
    return refused("wrong_store", "The page is not on this purchase's store.");
  const { account, vendor } = store;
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
