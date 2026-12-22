import { browserEvidenceRefusal } from "@cubby/schemas/browser-repair";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { itemizationNeverUndone } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { purchaseMissesItems } from "~/domains/purchase/server/repo/work-sources";
import type { Database } from "~/server/db";
import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, run } from "~/server/db/schema";

import type { loadActivePurchaseRepairRun } from "../operations/browser-command-lifecycle";
import { isUnattended } from "../policy/unattended-repair";
import { atAccountStore, orderCheckBinding } from "./browser-evidence";
import { memberAccounts, type AccountRow, type CaptureMember } from "./grants";
import { unattendedEnabled } from "./itemization-switch";
import { memberOwnsPurchase, purchaseOrderKey } from "./purchase-scope";

/** A store that asked this account for a sign-in or a check is left alone
 * until a later history check there finds an order. */
function signedInSince(member: CaptureMember, account: AccountRow) {
  const check = alias(run, "found_check");
  const code = account.vendorAccountShortcode;
  return sql`NOT EXISTS (SELECT 1 FROM ${run} LEFT JOIN ${browserAgentCommand}
      ON ${browserAgentCommand.runId} = ${run.id}
      AND ${inArray(browserAgentCommand.errorCode, ["login_required", "captcha"])}
    WHERE ${notDeleted("Run")}
      AND ${eq(run.ledgerPartyId, parseEntityId("ledgerParty", member.ledgerPartyId))}
      AND ${or(
        eq(
          run.vendorAccountId,
          parseEntityId("vendorAccount", account.vendorAccountId),
        ),
        sql`${run.input}->'admission'->>'vendorAccount' = ${code}`,
        sql`${run.input}->'approval'->>'vendorAccount' = ${code}`,
      )}
      AND (${browserAgentCommand.id} IS NOT NULL
        OR ${run.input}->'result'->>'reason' = ${browserEvidenceRefusal.enum.challenge})
      AND coalesce(${browserAgentCommand.completedAt}, ${run.endedAt}, ${run.updatedAt}) >= ALL (
        SELECT ${check.endedAt} FROM ${run} found_check
        WHERE ${notDeleted("found_check")} AND ${eq(check.ledgerPartyId, member.ledgerPartyId)}
          AND ${eq(check.status, runStatus.enum.completed)}
          AND ${check.input}->'approval'->>'vendorAccount' = ${code}
          AND ${check.input}->'result'->>'orderFound' = 'true'))`;
}

/** The purchases a Run nobody asked for may itemize. An item list a member
 * once took back stays theirs to ask for. */
export const admissiblePurchases = (
  member: CaptureMember,
  account: AccountRow,
  orderKeys: string[],
) =>
  and(
    purchaseMissesItems(),
    memberOwnsPurchase(member),
    isNull(purchase.sourceCurrency),
    atAccountStore(account),
    inArray(purchaseOrderKey, orderKeys),
    itemizationNeverUndone(purchase.id),
    signedInSince(member, account),
  );

type RepairRun = Pick<
  NonNullable<Awaited<ReturnType<typeof loadActivePurchaseRepairRun>>>,
  "input" | "member"
> & { run: { trigger: string | null } };

/**
 * Why a Run nobody asked for may not go on: a member stopped these, or what
 * it was admitted on no longer holds. The purchase, its number, the account,
 * the login and its history must all be the ones the history check saw. The
 * caller holds the Run's grant.
 */
export async function repairStop(
  db: Database,
  { run, input, member }: RepairRun,
): Promise<"stopped" | "changed" | null> {
  if (!isUnattended(run)) return null;
  if (!(await unattendedEnabled(db))) return "stopped";
  if (!("admission" in input && input.admission)) return "changed";
  const { admission, purchaseId } = input;
  const [account] = await memberAccounts(db, member, {
    shortcodes: [admission.vendorAccount],
  });
  if (
    !account ||
    (await orderCheckBinding(account, admission, [purchaseId])) !==
      admission.binding
  )
    return "changed";
  const [current] = await repositoryQueries(db)
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", purchaseId)),
        admissiblePurchases(member, account, [
          normalizeOrderKey(admission.orderNumber),
        ]),
      ),
    );
  return current ? null : "changed";
}
