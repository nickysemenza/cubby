import {
  SHORTCODE_CHARS,
  SHORTCODE_BODY_LENGTH,
  SHORTCODE_PREFIX,
  type ShortcodeType,
} from "@cubby/shared";
/**
 * Kernel key spellings and canonical hashing. A key is the unit of
 * dependency: a read records it, and a mutation of it dirties every scope
 * that discovers it or whose `dependents` rules resolve it from current rows.
 */
import { sha256Hex } from "@cubby/shared/sha256";

import { sha256Text } from "~/server/lib/sha256-text";

import type { FactRef, Key, ScopeRef } from "./define";

/** An in-memory identity for a scope within a batch. */
export const scopeId = (scope: ScopeRef) => `${scope.kind}\u0000${scope.key}`;

/** A row of a declared table, read by id. */
export const rowKey = (table: string, id: string): Key => `row:${table}:${id}`;
/** Key for accepted content snapshots derived from a base key. */
export const acceptedContentKey = (key: Key): Key => `accepted-content:${key}`;
/** Membership and values of a declared table, including empty predicate reads. */
export const tableKey = (table: string): Key => `table:${table}`;
/** Public identity and optimistic revision for an offered standing answer. */
export function groupAnswerFor(
  answerTarget: import("@cubby/schemas/kernel/stage").GroupAnswer["answerTarget"],
  key: string,
  choice: string,
  ...evidence: readonly (string | null)[]
) {
  const groupKey = sha256Text(JSON.stringify([answerTarget, key]));
  return {
    answerTarget,
    groupKey,
    choice,
    revision: sha256Text(JSON.stringify([groupKey, choice, ...evidence])),
  };
}

/** Every decision on one subject, across channels. */
export const decisionKey = (subject: string): Key => `decision:${subject}`;
export const answerKey = (inputHash: string): Key => `answer:${inputHash}`;
export const bindingEventKey = (eventKey: string): Key =>
  `binding:event:${eventKey}`;
export const bindingFactKey = (fact: FactRef): Key =>
  `binding:fact:${fact.kind}:${fact.id}`;
export const bindingScopeKey = (scope: ScopeRef): Key =>
  `binding:scope:${scope.kind}:${scope.key}`;

/**
 * The scopes that own one record: raised whenever a `RecordKey` row naming it
 * is inserted, deleted, rejected, cleared, merged or moved to another scope.
 */
export const ownerKey = (entity: string, id: string): Key =>
  `owner:${entity}:${id}`;

/**
 * The records one scope owns: raised whenever a `RecordKey` row of that scope
 * is inserted, deleted, rejected, cleared, repointed by a merge or moved to or
 * from it. A reader that knows the owning scope but not the record reads its
 * owners through this key.
 */
export const scopeOwnerKey = (scope: ScopeRef): Key =>
  `owned:${scope.kind}:${scope.key}`;

/** Both owner keys of changed `RecordKey` rows. */
export const recordOwnerKeys = (
  rows: readonly {
    scopeKind: string;
    scopeKey: string;
    entity: string;
    entityId: string;
  }[],
): Key[] =>
  rows.flatMap((row) => [
    ownerKey(row.entity, row.entityId),
    scopeOwnerKey({ kind: row.scopeKind, key: row.scopeKey }),
  ]);

/** A decision subject for a record. */
export const recordSubject = (entity: string, id: string) => `${entity}:${id}`;
/** A drift proposal's approval subject, by item or by class. */
export const driftSubject = (scope: ScopeRef | { kind: string }) =>
  "key" in scope ? `drift:${scope.kind}:${scope.key}` : `drift:${scope.kind}`;

/** UUID v8 from the immutable ownership key, never the record's contents. */
export function recordIdentity(
  scope: ScopeRef,
  table: string,
  naturalKey: string,
): string {
  const hash = sha256Text(
    JSON.stringify([
      "cubby.RecordKey",
      scope.kind,
      scope.key,
      table,
      naturalKey,
    ]),
  );
  const variant = ((Number.parseInt(hash[16]!, 16) & 3) | 8).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** Deterministic public code, retaining tombstones and other reserved codes. */
export function recordShortcode(
  entity: ShortcodeType,
  id: string,
  reserved: ReadonlyMap<string, string>,
): string {
  for (let attempt = 0; attempt < 100; attempt++) {
    const hash = sha256Text(JSON.stringify(["cubby.shortcode", id, attempt]));
    const body = Array.from(
      { length: SHORTCODE_BODY_LENGTH },
      (_, index) =>
        SHORTCODE_CHARS[
          Number.parseInt(hash.slice(index * 2, index * 2 + 2), 16) %
            SHORTCODE_CHARS.length
        ],
    ).join("");
    const code = `${SHORTCODE_PREFIX[entity]}${body}`;
    if (!reserved.has(code) || reserved.get(code) === id) return code;
  }
  throw new Error("Could not reserve a reconciled record's shortcode");
}

/** Separates a veto slot's field from its value key; Postgres text holds no NUL. */
export const VETO_SEPARATOR = "\u001f";

/** JSON with object keys sorted, so equal values hash equally. */
export function canonicalJson(value: unknown): string {
  return serializeCanonical(value, false);
}

const ARRAY_INDEX_KEY = /^(?:0|[1-9]\d*)$/;
const isArrayIndexKey = (key: string) =>
  ARRAY_INDEX_KEY.test(key) && Number(key) < 0xffff_ffff;

/**
 * Matches JS `Object.fromEntries` property enumeration order (array indices
 * `< 2^32 - 1` first in numeric order, then string keys lexicographically) so
 * single-pass serialization stays byte-for-byte identical to `JSON.stringify`
 * over a rebuilt sorted object.
 */
const compareCanonicalKeys = (a: string, b: string) => {
  const ai = isArrayIndexKey(a);
  const bi = isArrayIndexKey(b);
  if (ai && bi) return Number(a) - Number(b);
  if (ai !== bi) return ai ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

/**
 * Single-pass canonical JSON serializer without intermediate object clones.
 * When `normalizeCollections` is true (used by `fingerprint`), `Map`, `Set`,
 * typed arrays, and object `undefined` values normalize identically to
 * `canonicalJson(plain(value))`.
 */
export function serializeCanonical(
  value: unknown,
  normalizeCollections: boolean,
): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  const type = typeof value;
  if (type === "string" || type === "boolean") return JSON.stringify(value);
  if (type === "number") return Number.isFinite(value) ? String(value) : "null";
  if (type === "bigint") return JSON.stringify(value.toString());
  if (normalizeCollections) {
    if (value instanceof Map) {
      let out = "[";
      let first = true;
      for (const [key, entry] of value) {
        if (!first) out += ",";
        first = false;
        out += `[${serializeCanonical(key, true)},${serializeCanonical(entry, true)}]`;
      }
      return `${out}]`;
    }
    if (value instanceof Set) {
      let out = "[";
      let first = true;
      for (const entry of value) {
        if (!first) out += ",";
        first = false;
        out += serializeCanonical(entry, true);
      }
      return `${out}]`;
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(
        value.buffer,
        value.byteOffset,
        value.byteLength,
      );
      let out = "[";
      for (let i = 0; i < bytes.length; i++) {
        if (i > 0) out += ",";
        out += String(bytes[i]);
      }
      return `${out}]`;
    }
  }
  if (Array.isArray(value)) {
    let out = "[";
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out += ",";
      out += serializeCanonical(value[i], normalizeCollections);
    }
    return `${out}]`;
  }
  if (type === "object") {
    const entries = Object.entries(value).sort(([a], [b]) =>
      compareCanonicalKeys(a, b),
    );
    let out = "{";
    let first = true;
    for (let i = 0; i < entries.length; i++) {
      const [key, entry] = entries[i]!;
      if (!normalizeCollections && entry === undefined) continue;
      if (!first) out += ",";
      first = false;
      out += `${JSON.stringify(key)}:${serializeCanonical(entry, normalizeCollections)}`;
    }
    return `${out}}`;
  }
  throw new Error(`Kernel cannot hash a ${type} value`);
}

export const hashCanonical = (value: unknown) =>
  sha256Hex(canonicalJson(value));

export const indexKey = (name: string, value: string): Key =>
  `index:${name}:${value}`;

export const columnKey = (table: string, column: string): Key =>
  `column:${table}:${column}`;

/** The decision field a member answers on an owed ask. */
export const ASK_OUTCOME_FIELD = "outcome";
export const askOutcomes = ["retry", "abandoned"] as const;
export type AskOutcome = (typeof askOutcomes)[number];

/** The decision subject of an owed answer. */
export const askSubject = (inputHash: string) => `ask:${inputHash}`;
export const askOfSubject = (subject: string) =>
  subject.startsWith("ask:") ? subject.slice("ask:".length) : null;
