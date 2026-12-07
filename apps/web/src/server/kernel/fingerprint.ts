/**
 * Content fingerprints of kernel reads (ADR 0029, "Invalidation and
 * publication"). A read records, per key, a fingerprint of what it returned
 * for that key. An accepted scope compares the fingerprints of its exact
 * inputs with those of its next visit to tell an unchanged input from a
 * changed one; concurrency is fenced by `ScopeDirty.seq`, not by these.
 */
import { sha256Text } from "~/server/lib/sha256-text";

import { canonicalJson } from "./keys";

export type Fingerprint = string;

/** The fingerprint of a key whose read returned nothing. */
export const ABSENT: Fingerprint = "absent";

function plain(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  if (value instanceof Map)
    return [...value].map(([key, entry]) => [plain(key), plain(entry)]);
  if (value instanceof Set) return [...value].map(plain);
  if (Array.isArray(value)) return value.map(plain);
  if (ArrayBuffer.isView(value))
    return [
      ...new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
    ];
  if (typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, plain(entry)]),
    );
  return value;
}

/**
 * A stable fingerprint of any read value. A value the kernel cannot hash
 * reads as changed on every visit, the protective reading.
 */
export function fingerprint(value: unknown): Fingerprint {
  try {
    return sha256Text(canonicalJson(plain(value)));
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
