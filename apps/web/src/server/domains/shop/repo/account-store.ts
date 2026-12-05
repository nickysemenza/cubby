import type { DurableObjectStorage } from "@cloudflare/workers-types";

import type { ShopStatus } from "~/contracts/shop.contract";

type Credential = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  clientId: string;
  authMode: "cimd" | "device";
  scopes: string;
  accountEmail: string | null;
};

export type PendingDevice = NonNullable<ShopStatus["device"]> & {
  kind: "device";
  deviceCode: string;
  intervalMs: number;
};
type PendingPkce = {
  kind: "cimd";
  verifier: string;
  state: string;
  expiresAt: number;
  origin: string;
};
export type ShopAccount = {
  credential: Credential | null;
  pending: PendingPkce | PendingDevice | null;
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
  async limit(ms: number) {
    return this.storage.transaction(async (tx) => {
      const until = Math.max(
        (await tx.get<number>("retryAt")) ?? 0,
        Date.now() + ms,
      );
      await tx.put("retryAt", until);
      return until - Date.now();
    });
  }
}
