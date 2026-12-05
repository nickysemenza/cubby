import { z } from "zod";

import type { ShopStatus } from "~/contracts/shop.contract";
import {
  createPkcePair,
  ExternalOAuthSession,
  oauthErrorCode,
} from "~/server/lib/external-oauth-session";

import {
  DEVICE_CLIENT,
  retryAfterMs,
  shopClientMetadata,
  SHOP_ISSUER,
  SHOP_RESOURCE,
  SHOP_SCOPE,
} from "../policy/oauth";
import type { ShopAccount, ShopAccountStore } from "../repo/account-store";

const token = z.object({
  access_token: z.string().min(1),
  token_type: z.string().regex(/^bearer$/iu),
  expires_in: z.number().positive(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
  email: z.email().optional(),
});
const deviceGrant = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url({ protocol: /^https$/u }),
  expires_in: z.number().positive(),
  interval: z.number().positive().default(5),
});

export class ShopOAuthSession {
  private readonly oauth = new ExternalOAuthSession();
  constructor(
    private readonly store: ShopAccountStore,
    private readonly upstream: typeof fetch = (input, init) =>
      fetch(input, init),
    private readonly lookupEmail?: (
      accessToken: string,
    ) => Promise<string | null>,
  ) {}

  private post(path: string, fields: Record<string, string>) {
    return this.upstream(`${SHOP_ISSUER}/oauth/${path}`, {
      method: "POST",
      body: new URLSearchParams(fields),
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
  }

  async status(): Promise<ShopStatus> {
    const [{ credential, pending, issue }, retryAfterMs] = await Promise.all([
      this.store.read(),
      this.store.retryAfterMs(),
    ]);
    const device =
      pending?.kind === "device" && pending.expiresAt > Date.now()
        ? {
            verificationUrl: pending.verificationUrl,
            userCode: pending.userCode,
            expiresAt: pending.expiresAt,
            nextPollAt: pending.nextPollAt,
          }
        : null;
    return {
      connected:
        !!credential &&
        (!!credential.refreshToken || credential.expiresAt > Date.now()),
      authMode: credential?.authMode ?? null,
      accountEmail: credential?.accountEmail ?? null,
      issue:
        issue ??
        (credential &&
        !credential.refreshToken &&
        credential.expiresAt <= Date.now()
          ? "Shop authorization expired. Connect again."
          : null),
      retryAfterMs,
      device,
    };
  }

  startCimd(origin: string) {
    return this.oauth.serial(async () => {
      const account = await this.store.read();
      const { verifier, challenge } = await createPkcePair();
      const state = crypto.randomUUID();
      const metadata = shopClientMetadata(origin);
      const url = new URL(`${SHOP_ISSUER}/oauth/authorize`);
      url.search = new URLSearchParams({
        client_id: metadata.client_id,
        redirect_uri: metadata.redirect_uris[0]!,
        response_type: "code",
        scope: SHOP_SCOPE,
        resource: SHOP_RESOURCE,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString();
      await this.store.save({
        ...account,
        pending: {
          kind: "cimd",
          origin,
          state,
          verifier,
          expiresAt: Date.now() + 600_000,
        },
      });
      return url.toString();
    });
  }
  finishCimd(state: string, code: string | null) {
    return this.oauth.serial(async () => {
      const account = await this.store.read();
      const pending = account.pending;
      if (
        pending?.kind !== "cimd" ||
        pending.state !== state ||
        pending.expiresAt <= Date.now()
      )
        throw new Error("Shop sign-in expired. Start again.");
      if (!code) {
        await this.store.save({
          ...account,
          pending: null,
          issue:
            "Shop sign-in was declined. Try signing in with a device code.",
        });
        return this.status();
      }
      await this.store.save({ ...account, pending: null });
      const metadata = shopClientMetadata(pending.origin);
      const response = await this.post("token", {
        grant_type: "authorization_code",
        client_id: metadata.client_id,
        code,
        code_verifier: pending.verifier,
        redirect_uri: metadata.redirect_uris[0]!,
        resource: SHOP_RESOURCE,
      });
      return this.complete(account, response, "cimd", metadata.client_id);
    });
  }

  startDevice() {
    return this.oauth.serial(async () => {
      const account = await this.store.read();
      const response = await this.post("device", {
        client_id: DEVICE_CLIENT,
        scope: SHOP_SCOPE,
        resource: SHOP_RESOURCE,
        device_name: "Cubby",
      });
      if (!response.ok)
        throw new Error(`Shop device login failed (HTTP ${response.status}).`);
      const grant = deviceGrant.parse(await response.json());
      const intervalMs = grant.interval * 1000;
      await this.store.save({
        ...account,
        pending: {
          kind: "device",
          deviceCode: grant.device_code,
          userCode: grant.user_code,
          verificationUrl: grant.verification_uri,
          intervalMs,
          nextPollAt: Date.now() + intervalMs,
          expiresAt: Date.now() + grant.expires_in * 1000,
        },
      });
      return this.status();
    });
  }

  pollDevice() {
    return this.oauth.serial(async () => {
      const account = await this.store.read();
      const pending = account.pending;
      if (pending?.kind !== "device") return this.status();
      if (pending.expiresAt <= Date.now()) {
        await this.store.save({
          ...account,
          pending: null,
          issue: "Shop device code expired.",
        });
        return this.status();
      }
      if (Date.now() < pending.nextPollAt) return this.status();
      pending.nextPollAt = Date.now() + pending.intervalMs;
      await this.store.save(account);
      const response = await this.post("token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: DEVICE_CLIENT,
        device_code: pending.deviceCode,
      });
      if (!response.ok) {
        if (response.status === 429) {
          const delay = retryAfterMs(
            response.headers.get("Retry-After"),
            Date.now(),
          );
          await response.body?.cancel();
          const wait = await this.store.limit(delay);
          pending.nextPollAt = Date.now() + Math.max(pending.intervalMs, wait);
          await this.store.save(account);
          return this.status();
        }
        const code = oauthErrorCode(await response.text());
        if (code === "slow_down") {
          pending.intervalMs += 5000;
          pending.nextPollAt = Date.now() + pending.intervalMs;
          await this.store.save(account);
        } else if (code !== "authorization_pending" && response.status < 500) {
          await this.store.save({
            ...account,
            pending: null,
            issue: "Shop device sign-in ended. Start again.",
          });
        }
        return this.status();
      }
      return this.complete(account, response, "device", DEVICE_CLIENT);
    });
  }

  private async complete(
    account: ShopAccount,
    response: Response,
    authMode: "device" | "cimd",
    clientId: string,
  ) {
    if (!response.ok) {
      await this.store.save({
        ...account,
        pending: null,
        issue: `Shop authorization failed (HTTP ${response.status}). Try signing in with a device code.`,
      });
      return this.status();
    }
    const result = token.parse(await response.json());
    const scopes = result.scope ?? SHOP_SCOPE;
    if (!scopes.split(" ").includes(SHOP_SCOPE))
      throw new Error("Shop did not grant account access.");
    const credential = {
      accessToken: result.access_token,
      refreshToken: result.refresh_token ?? null,
      expiresAt: Date.now() + result.expires_in * 1000,
      clientId,
      authMode,
      scopes,
      accountEmail: result.email ?? null,
    };
    const connected = { pending: null, issue: null, credential };
    await this.store.save(connected);
    this.oauth.resetBackoff();
    if (!credential.accountEmail && this.lookupEmail) {
      // Persist the renewable grant before probing the display identity. A
      // transient account-read failure must not discard an approved login.
      try {
        credential.accountEmail = await this.lookupEmail(
          credential.accessToken,
        );
      } catch {
        // SILENT: email is optional. The MCP client has already recorded any rate limit.
      }
      if (credential.accountEmail) await this.store.save(connected);
    }
    return this.status();
  }

  accessToken() {
    return this.oauth.serial(async () => {
      const account = await this.store.read();
      const saved = account.credential;
      if (!saved) throw new Error(account.issue ?? "Connect Shop in Settings.");
      if (saved.expiresAt > Date.now() + (saved.refreshToken ? 60_000 : 0))
        return saved.accessToken;
      const invalidate = () =>
        this.store.save({
          ...account,
          credential: null,
          issue: "Shop authorization expired. Connect again.",
        });
      if (!saved.refreshToken) {
        await invalidate();
        throw new Error("Shop authorization expired. Connect again.");
      }
      const fields = {
        grant_type: "refresh_token",
        client_id: saved.clientId,
        refresh_token: saved.refreshToken,
      };
      const response = await this.oauth.refresh(
        () => this.post("token", fields),
        invalidate,
        "Shop",
      );
      const result = token.parse(await response.json());
      const scopes = result.scope ?? saved.scopes;
      if (!scopes.split(" ").includes(SHOP_SCOPE)) {
        await invalidate();
        throw new Error("Shop removed account access.");
      }
      await this.store.save({
        ...account,
        credential: {
          ...saved,
          scopes,
          accessToken: result.access_token,
          refreshToken: result.refresh_token ?? saved.refreshToken,
          expiresAt: Date.now() + result.expires_in * 1000,
        },
      });
      return result.access_token;
    });
  }

  disconnect() {
    return this.oauth.serial(async () => {
      const { credential } = await this.store.read();
      const cleared = { pending: null, credential: null, issue: null };
      await this.store.save(cleared);
      this.oauth.resetBackoff();
      if (credential) {
        try {
          const response = await this.post("revoke", {
            client_id: credential.clientId,
            token: credential.refreshToken ?? credential.accessToken,
            token_type_hint: credential.refreshToken
              ? "refresh_token"
              : "access_token",
          });
          if (!response.ok) throw new Error("Shop revocation refused.");
        } catch {
          // SILENT: credentials are already cleared locally. Status tells the member how to confirm revocation.
          await this.store.save({
            ...cleared,
            issue:
              "Cubby cleared the connection. Revoke Cubby in Shop settings to confirm disconnection.",
          });
        }
      }
      return this.status();
    });
  }
}
