import { encodeBase64Url } from "@cubby/shared/base64";
import { z } from "zod";

export async function createPkcePair() {
  const verifier = encodeBase64Url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: encodeBase64Url(new Uint8Array(digest)) };
}

const oauthError = z.object({
  error: z.union([
    z.string(),
    z.object({ code: z.string() }).transform((value) => value.code),
  ]),
});

export function oauthErrorCode(body: string): string | null {
  try {
    return oauthError.safeParse(JSON.parse(body)).data?.error ?? null;
  } catch {
    // SILENT: OAuth providers can return a non-JSON error page.
    return null;
  }
}

/** Per credential owner. Serialize every mutation, including login and disconnect,
 * so a late response cannot overwrite a newer set of rotating credentials. */
export class ExternalOAuthSession {
  private pending: Promise<unknown> = Promise.resolve();
  private retryAt = 0;
  private failures = 0;

  serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => undefined);
    return result;
  }

  resetBackoff() {
    this.failures = 0;
    this.retryAt = 0;
  }

  /** Called inside serial after re-reading storage. Back off subsequent callers
   * on transient failure instead of replaying a potentially consumed token. */
  async refresh(
    send: () => Promise<Response>,
    invalidate: (code: string) => Promise<void>,
    provider: string,
  ) {
    if (Date.now() < this.retryAt)
      throw new Error(
        `${provider} token refresh temporarily unavailable. Try again shortly.`,
      );
    const backoff = () => {
      this.retryAt =
        Date.now() + Math.min(30_000, 2000 * 2 ** Math.min(this.failures++, 4));
    };
    let response: Response;
    try {
      response = await send();
    } catch (error) {
      backoff();
      throw error;
    }
    if (!response.ok) {
      const code = oauthErrorCode(await response.text());
      if (
        code &&
        [
          "invalid_client",
          "invalid_grant",
          "invalid_refresh_token",
          "token_expired",
          "refresh_token_expired",
          "refresh_token_invalidated",
          "refresh_token_reused",
        ].includes(code)
      ) {
        await invalidate(code);
      } else if (response.status === 429 || response.status >= 500) backoff();
      throw new Error(
        `${provider} HTTP ${response.status}${code ? `: ${code}` : ""}`,
      );
    }
    this.resetBackoff();
    return response;
  }
}
