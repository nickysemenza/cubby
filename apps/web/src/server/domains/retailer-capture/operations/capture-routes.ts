import { buildActorContext } from "@cubby/schemas/context";
import { retailerIntakeExternalKey } from "@cubby/schemas/retailer-intake";

import { db as productionDb, type Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { ingestRetailerCapture } from "~/server/domains/purchase-import/operations/ingest-retailer-capture";
import { sourceOrderKey } from "~/server/domains/purchase-money/repo/source-order-key";
import { readRetailerPreview } from "~/server/domains/work/operations/retailer-preview";
import {
  authenticate,
  BROWSER_AUTH,
  isChallenge,
} from "~/server/http/authenticate";

import {
  captureInputFromIntake,
  previewInputFromIntake,
} from "../policy/intake-to-capture";
import {
  insertMemberGrant,
  lockCapture,
  lookupGrant,
  orderAccountConflict,
  readCaptureSettings,
  receiptBinding,
  recordGrantCapture,
  resolveMemberBinding,
  revokeGrantByToken,
  revokeMemberGrant,
} from "../repo/grants";
import {
  acknowledgeHistoryReceipt,
  recordHistory,
  summaryConflict,
} from "../repo/history";
import { recordPageEvidence } from "../repo/page-evidence";
import { settleCapturedReceipt } from "../repo/settle-receipt";
import { retainTenderEvidence } from "../repo/tender-evidence";
import {
  createCaptureHandlers,
  type AuthenticatedMember,
} from "./capture-endpoint";

async function memberFrom(
  request: Request,
): Promise<AuthenticatedMember | null> {
  const principal = await authenticate(request, BROWSER_AUTH);
  if (isChallenge(principal)) return null;
  const party = await principal.context.currentParty();
  if (!party) return null;
  return {
    member: {
      userId: principal.context.actorContext.userId,
      ledgerPartyId: party.id,
    },
    actor: principal.context.actorContext,
  };
}

export function captureForDatabase(db: Database) {
  return createCaptureHandlers({
    recordPageEvidence: (binding, id, items) =>
      withTransactionDatabase(db, (tx) =>
        recordPageEvidence(tx, binding, id, items),
      ),
    recordHistory: (binding, id, orders) =>
      withTransactionDatabase(db, (tx) =>
        recordHistory(tx, binding, id, orders),
      ),
    lookupGrant: (tokenHash) => lookupGrant(db, tokenHash),
    revokeGrantByToken: (tokenHash) => revokeGrantByToken(db, tokenHash),

    browserMember: memberFrom,
    resolveMemberBinding: (member, retailer, shortcode) =>
      resolveMemberBinding(db, member, retailer, { shortcode }),
    orderAccountConflict: async (source, order) => {
      const binding = await receiptBinding(db, source, order.pageUrl);
      return (
        !binding ||
        orderAccountConflict(
          db,
          binding,
          sourceOrderKey({
            vendorId: binding.vendorId,
            orderId: order.orderId,
          }),
          order.orderId,
        )
      );
    },
    previewAndIngest: (source, actor, order, grantId) =>
      withMoneyLock(db, async (tx) => {
        const binding = await receiptBinding(tx, source, order.pageUrl);
        if (!binding) return "account_conflict" as const;
        const key = sourceOrderKey({
          vendorId: binding.vendorId,
          orderId: order.orderId,
        });
        const denied = await lockCapture(
          tx,
          source,
          binding,
          [key, retailerIntakeExternalKey(order.retailer, order.orderId)],
          grantId,
        );
        if (denied) return denied;
        const current = await receiptBinding(tx, source, order.pageUrl);
        if (
          current?.vendorAccountId !== binding.vendorAccountId ||
          current.vendorId !== binding.vendorId
        )
          return "account_conflict" as const;
        if (
          (await summaryConflict(
            tx,
            source,
            order.orderId,
            new URL(order.pageUrl).pathname.startsWith("/fopo/"),
          )) ||
          (await orderAccountConflict(tx, binding, key, order.orderId))
        )
          return "account_conflict" as const;

        const preview = await readRetailerPreview(
          tx,
          previewInputFromIntake(order, binding),
        );
        const out = await ingestRetailerCapture(
          tx,
          actor,
          binding.ledgerPartyId,
          captureInputFromIntake(order, binding),
        );
        const item = out.items[0]!;
        const settlement = await settleCapturedReceipt(tx, actor, {
          vendorId: binding.vendorId,
          vendorAccountId: binding.vendorAccountId,
          ledgerPartyId: binding.ledgerPartyId,
          orderId: order.orderId,
          externalKey: item.externalKey,
          checksum: item.checksum,
          giftCardApplied: order.giftCardApplied,
          giftCardRefunds: order.giftCardRefunds,
        });
        if (order.giftCardApplied || order.giftCardRefunds?.length)
          await retainTenderEvidence(
            tx,
            grantId,
            binding.ledgerPartyId,
            item.externalKey,
            order,
            settlement,
          );
        if (settlement.status !== "missing_observation")
          await acknowledgeHistoryReceipt(tx, item.externalKey);
        if (item.status === "ingested") await recordGrantCapture(tx, grantId);
        return {
          status: item.status,
          externalKey: item.externalKey,
          extractionStatus: item.extractionStatus,
          extractionReason: item.extractionReason,
          match: preview.orders[0]?.status ?? "unknown",
        };
      }),
    readSettings: (member) => readCaptureSettings(db, member),
    insertGrant: (binding, tokenHash) =>
      withTransactionDatabase(db, (tx) =>
        insertMemberGrant(tx, binding, tokenHash),
      ),
    revokeMemberGrant: (userId, grantId) =>
      revokeMemberGrant(db, userId, grantId),
    actorFor: (userId) => buildActorContext(userId, "api"),
  });
}
export const captureHandlers = captureForDatabase(productionDb);
