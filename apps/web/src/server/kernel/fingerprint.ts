/**
 * Content fingerprints of kernel reads (ADR 0029, "Invalidation and
 * publication"). A read records, per key, a fingerprint of what it returned
 * for that key. An accepted scope compares the fingerprints of its exact
 * inputs with those of its next visit to tell an unchanged input from a
 * changed one; concurrency is fenced by `ScopeDirty.seq`, not by these.
 */
import { sha256Text } from "~/server/lib/sha256-text";

import { serializeCanonical } from "./keys";

export type Fingerprint = string;

/** The fingerprint of a key whose read returned nothing. */
export const ABSENT: Fingerprint = "absent";

/**
 * A stable fingerprint of any read value. A value the kernel cannot hash
 * reads as changed on every visit, the protective reading.
 */
export function fingerprint(value: unknown): Fingerprint {
  try {
    return sha256Text(serializeCanonical(value, true));
  } catch {
    return `unhashable:${crypto.randomUUID()}`;
  }
}

/** One fingerprint per key, all of the same value. */
export const fingerprintAll = (
  keys: readonly string[],
  value: unknown,
): Map<string, Fingerprint> => {
  const print = fingerprint(value);
  return new Map(keys.map((key) => [key, print]));
};
