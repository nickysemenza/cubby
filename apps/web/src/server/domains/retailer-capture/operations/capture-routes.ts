import { buildActorContext } from "@cubby/schemas/context";

import { db as productionDb, type Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { ingestRetailerCapture } from "~/server/domains/purchase-import/operations/ingest-retailer-capture";
import { sourceOrderKey } from "~/server/domains/purchase-money/repo/source-order-key";
import { readRetailerPreview } from "~/server/domains/work/operations/retailer-preview";
import {
  authenticate,
  BROWSER_AUTH,
  DEVICE_AUTH,
  isChallenge,
  type AuthPolicy,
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
  recordGrantCapture,
  resolveMemberBinding,
  revokeGrantByToken,
  revokeMemberGrant,
} from "../repo/grants";
import {
  createCaptureHandlers,
  type AuthenticatedMember,
} from "./capture-endpoint";

async function memberFrom(
  request: Request,
  policy: AuthPolicy,
): Promise<AuthenticatedMember | null> {
  const principal = await authenticate(request, policy);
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
    lookupGrant: (tokenHash) => lookupGrant(db, tokenHash),
    revokeGrantByToken: (tokenHash) => revokeGrantByToken(db, tokenHash),

    nativeMember: (request) => memberFrom(request, DEVICE_AUTH),
    browserMember: (request) => memberFrom(request, BROWSER_AUTH),
    resolveMemberBinding: (member, retailer, shortcode) =>
      resolveMemberBinding(db, member, retailer, { shortcode }),
    orderAccountConflict: (binding, order) =>
      orderAccountConflict(
        db,
        binding,
        sourceOrderKey({ vendorId: binding.vendorId, orderId: order.orderId }),
        order.orderId,
      ),
    previewAndIngest: (binding, actor, order, grantId) =>
      withTransactionDatabase(db, async (tx) => {
        const key = sourceOrderKey({
          vendorId: binding.vendorId,
          orderId: order.orderId,
        });
        const denied = await lockCapture(tx, binding, key, grantId);
        if (denied) return denied;
        if (await orderAccountConflict(tx, binding, key, order.orderId))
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
        if (grantId && item.status === "ingested")
          await recordGrantCapture(tx, grantId);
        return {
          status: item.status,
          externalKey: item.externalKey,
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
