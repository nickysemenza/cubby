import type { DurableObjectStorage } from "@cloudflare/workers-types";

import type { ShopStatus } from "~/contracts/shop.contract";

type Credential = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  clientId: string;
  authMode: "device";
  scopes: string;
  accountEmail: string | null;
};

type PendingDevice = NonNullable<ShopStatus["device"]> & {
  kind: "device";
  deviceCode: string;
  intervalMs: number;
};
export type ShopAccount = {
  credential: Credential | null;
  pending: PendingDevice | null;
  issue: string | null;
};

export class ShopAccountStore {
  constructor(private readonly storage: DurableObjectStorage) {}
  async read(): Promise<ShopAccount> {
    return (
      (await this.storage.get<ShopAccount>("account")) ?? {
        credential: null,
        pending: null,
        issue: null,
      }
    );
  }
  save(value: ShopAccount) {
    return this.storage.put("account", value);
  }
  async retryAfterMs() {
    const until = await this.storage.get<number>("retryAt");
    return Math.max(0, (until ?? 0) - Date.now());
  }
  async gate() {
    const stats = await this.storage.get<number>([
      "retryAt",
      "upstream429Count",
      "localDeferralCount",
    ]);
    const until = stats.get("retryAt") ?? 0;
    return {
      retryAt: until > Date.now() ? new Date(until).toISOString() : null,
      upstream429Count: stats.get("upstream429Count") ?? 0,
      localDeferralCount: stats.get("localDeferralCount") ?? 0,
    };
  }
  async recordDeferral() {
    await this.storage.transaction(async (tx) =>
      tx.put(
        "localDeferralCount",
        ((await tx.get<number>("localDeferralCount")) ?? 0) + 1,
      ),
    );
  }
  async limit(ms: number, http429 = true) {
    return this.storage.transaction(async (tx) => {
      const until = Math.max(
        (await tx.get<number>("retryAt")) ?? 0,
        Date.now() + ms,
      );
      if (http429)
        await tx.put(
          "upstream429Count",
          ((await tx.get<number>("upstream429Count")) ?? 0) + 1,
        );
      await tx.put("retryAt", until);
      return until - Date.now();
    });
  }
}
