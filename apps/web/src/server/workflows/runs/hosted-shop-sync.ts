import { attachShopOrderLineThumbnails } from "~/server/domains/purchase-import/operations/line-thumbnails";
import { intakeShopOrder } from "~/server/domains/shop/operations/order-intake";
import type { RunActorHost } from "~/server/machinery/run/host";
import {
  executeShopSyncTurn,
  registerShopSyncDomainPorts,
} from "~/server/machinery/run/shop-sync-runner";

export function executeHostedShopSyncTurn(host: RunActorHost) {
  registerShopSyncDomainPorts({
    intakeShopOrder,
    attachShopOrderLineThumbnails,
  });
  return executeShopSyncTurn(host);
}
