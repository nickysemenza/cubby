import { describe, expect, it } from "vitest";

import { sha256Text } from "~/server/lib/sha256-text";

import { fingerprint } from "./fingerprint";
import { canonicalJson } from "./keys";

function legacyCanonicalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(legacyCanonicalize);
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, legacyCanonicalize(entry)]),
    );
  }
  return value;
}

function legacyPlain(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Map)
    return Array.from(value.entries(), ([k, v]) => [
      legacyPlain(k),
      legacyPlain(v),
    ]);
  if (value instanceof Set) return Array.from(value, legacyPlain);
  if (ArrayBuffer.isView(value))
    return Array.from(
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
    );
  if (Array.isArray(value)) return value.map(legacyPlain);
  if (typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, legacyPlain(v)]),
    );
  return value;
}

describe("canonicalJson and fingerprint legacy parity", () => {
  const cases: Array<[string, unknown]> = [
    ["mixed numeric and string keys", { "10": "a", "2": "b", a: "c" }],
    ["negative/symbol keys vs array index", { "-x": 1, $s: 3, "5": 2 }],
    [
      "uint32 boundary keys",
      {
        "4294967295": "not-index",
        "4294967294": "max-index",
        "01": "leading-zero",
        "-1": "neg",
        "1.5": "float",
        "0": "zero",
      },
    ],
    ["typed array in canonicalJson", new Uint8Array(12).map((_, i) => i)],
    [
      "nested special values",
      {
        when: new Date("2026-12-08T00:00:00.000Z"),
        cents: 1234n,
        missing: undefined,
        nothing: null,
        negZero: -0,
        badNums: [Number.NaN, Number.POSITIVE_INFINITY],
        unicode: "café \uD800",
      },
    ],
  ];

  it.each(cases)(
    "canonicalJson matches legacy Object.fromEntries for %s",
    (_, input) => {
      expect(canonicalJson(input)).toBe(
        JSON.stringify(legacyCanonicalize(input)),
      );
    },
  );

  it("fingerprint matches legacy plain()+canonicalJson() for objects, Maps, Sets, and typed arrays", () => {
    const complex = {
      "10": "ten",
      "2": "two",
      "-a": "dash",
      undef: undefined,
      map: new Map<unknown, unknown>([
        ["b", 2n],
        ["a", new Date("2026-12-08T12:00:00.000Z")],
      ]),
      set: new Set(["z", "a"]),
      bytes: new Uint8Array([0, 255, 42]),
    };
    expect(fingerprint(complex)).toBe(
      sha256Text(JSON.stringify(legacyCanonicalize(legacyPlain(complex)))),
    );
  });
});
