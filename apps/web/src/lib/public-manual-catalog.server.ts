import { createPublicKey, verify, type KeyObject } from "node:crypto";

import type { z } from "zod";

import {
  publicManualSignedEntry,
  type publicManualCatalogEntry,
} from "./public-manual-pickup.ts";

export function parsePublicManualCatalogKey(configuredKey: string | undefined) {
  if (!configuredKey || !/^[A-Za-z0-9_-]{59}$/.test(configuredKey)) return null;
  try {
    const key = createPublicKey({
      key: Buffer.from(configuredKey, "base64url"),
      format: "der",
      type: "spki",
    });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

export function isApprovedPublicManualEntry(
  base: URL,
  key: KeyObject,
  entry: z.infer<typeof publicManualCatalogEntry>,
) {
  return verify(
    null,
    Buffer.from(publicManualSignedEntry(base, entry)),
    key,
    Buffer.from(entry.signature, "base64url"),
  );
}
