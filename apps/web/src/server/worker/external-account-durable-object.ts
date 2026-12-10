import type { WebFetchAttemptInput } from "@cubby/schemas/web-fetch";

import { ShopAccountActor } from "~/server/domains/shop/operations/account-actor";
import type {
  ShopOrderSearch,
  ShopPendingFetchInput,
} from "~/server/domains/shop/policy/read";
import { ExternalAccountDurableObjectCore } from "~/server/generic/external-account/durable-object";
import type { ExternalAccountRpc } from "~/server/generic/external-account/rpc";
import { WEB_FETCH_EGRESS_NAME } from "~/server/generic/web-fetch/rpc";

/**
 * The deployed `ExternalAccountDurableObject`: the generic account object
 * composed with each provider whose calls run inside it. Shop's OAuth and
 * paced MCP reads live in its actor; Parcel needs only the generic gate,
 * quotas and burst alarm.
 */
export class ExternalAccountDurableObject
  extends ExternalAccountDurableObjectCore
  implements ExternalAccountRpc
{
  private readonly shop = new ShopAccountActor({
    store: this.store,
    rearmAlarm: (now) => this.rearmAlarm(now),
    publishGateChange: () => this.publishGateChange(),
    enqueue: (message) => this.enqueue(message),
    recordFetch: (attempt: WebFetchAttemptInput) =>
      this.env.WEB_FETCH_EGRESS.getByName(WEB_FETCH_EGRESS_NAME).recordAttempt(
        attempt,
      ),
  });

  private isShop() {
    return this.store.provider() === "shop";
  }

  protected override async onProviderAlarm(now: number) {
    if (this.isShop()) await this.shop.onAlarm(now);
  }
  protected override providerAlarmCandidates(now: number) {
    return this.isShop() ? this.shop.alarmCandidates(now) : [];
  }
  protected override onRateLimitCleared(now: number) {
    if (this.isShop()) this.shop.shop.releasePendingAfterClear(now);
    // Clearing a Parcel gate is also the member's word that the store has room.
    else if (this.store.provider() === "parcel")
      this.store.patchMetaInTransaction(
        "parcel",
        { capReachedAtMs: null },
        now,
      );
  }
  protected override async beforeDisconnect() {
    if (this.isShop()) await this.shop.disconnect();
  }
  protected override providerConnected(now: number) {
    return this.isShop()
      ? this.shop.shop.isConnected(now)
      : super.providerConnected(now);
  }
  protected override waitingRunCount() {
    return this.isShop() ? this.shop.shop.waitingRunCount() : 0;
  }

  status() {
    return this.shop.status();
  }
  startDevice() {
    return this.shop.startDevice();
  }
  pollDevice() {
    return this.shop.pollDevice();
  }
  searchOrders(input: ShopOrderSearch, options?: { paced?: boolean }) {
    return this.shop.searchOrders(input, options);
  }
  getOrder(id: string) {
    return this.shop.getOrder(id);
  }
  schedulePendingFetch(input: ShopPendingFetchInput) {
    return this.shop.schedulePendingFetch(input);
  }
  consumePrefetchedOrders(
    runId: string,
    request: ShopOrderSearch,
    generation?: number,
  ) {
    return this.shop.consumePrefetchedOrders(runId, request, generation);
  }
  cancelPendingFetch(runId: string, generation?: number) {
    return this.shop.cancelPendingFetch(runId, generation);
  }
}
