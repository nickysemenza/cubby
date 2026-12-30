import { z } from "zod";
import { dateTime } from "./codec";
import { ledgerPartyShortcode } from "./identifier-fields";

export const revokeConnectedAppInput = z.object({
  consentId: z.string(),
  member: ledgerPartyShortcode.optional(),
});

const connectedAppOut = z.object({
  consentId: z.string(),
  clientId: z.string(),
  name: z.string().nullable(),
  uri: z.string().nullable(),
  scopes: z.array(z.string()),
  grantedAt: dateTime.nullable(),
  /** Live (unrevoked, unexpired) refresh tokens — i.e. can it still get in. */
  activeTokens: z.number(),
  /**
   * Newest refresh token, which stands in for "last used": the token endpoint
   * rotates the refresh token on every use, so a fresh row means recent
   * activity. Without it, several connect attempts from the same client are
   * indistinguishable and there's no way to tell which one is still live.
   */
  lastActiveAt: dateTime.nullable(),
});
export type ConnectedApp = z.infer<typeof connectedAppOut>;

export const connectedAppsOut = z.array(connectedAppOut);
export const revokeConnectedAppOut = z.object({ revoked: z.boolean() });
export const orphanedOAuthClientsOut = z.object({ count: z.number() });
export const pruneOrphanedOAuthClientsOut = z.object({
  deleted: z.array(z.string()),
});
