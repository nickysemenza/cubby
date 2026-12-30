import { z } from "zod";
import { recordKeys } from "./record";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import {
  SHORTCODE_PREFIX,
  type AnyShortcode,
  type EmailShortcode,
  type RunShortcode,
  type ProductShortcode,
  extractShortcodeFromScan,
  generateShortcode,
  parseShortcode,
  shortcode,
  shortcodeSchema,
} from "./shortcode";

const ENTITIES = recordKeys(SHORTCODE_PREFIX);

const REPRESENTATIVE_ENTITIES = ["product", "run", "email"] as const;

// Prefix inference must not misbrand a literal or accept an invalid body;
// runtime strings must retain the union until their entity is narrowed.
describe("shortcode", () => {
  it("validates prefix-inferred identifiers without losing their brands", () => {
    const run = shortcode("RUN-4K7M");
    const email = shortcode("eml-4k7m");
    expectTypeOf(run).toEqualTypeOf<RunShortcode>();
    expectTypeOf(email).toEqualTypeOf<EmailShortcode>();
    expectTypeOf(run).not.toMatchTypeOf<EmailShortcode>();
    expect(run).toBe("RUN-4K7M");
    expect(email).toBe("EML-4K7M");
    const input: string = " EML-4K7M ";
    const dynamic = shortcode(input);
    expectTypeOf(dynamic).toEqualTypeOf<AnyShortcode>();
    expect(dynamic).toBe("EML-4K7M");
    const union = shortcode(Math.random() < 0.5 ? "RUN-4K7M" : "EML-4K7M");
    expectTypeOf(union).toEqualTypeOf<RunShortcode | EmailShortcode>();
    const legacy = shortcode("P-4K7M");
    expectTypeOf(legacy).toEqualTypeOf<ProductShortcode>();
    expect(legacy).toBe("PRD-4K7M");
  });

  it("throws for unknown prefixes and invalid bodies", () => {
    for (const invalid of [
      "XYZ-4K7M",
      "RUN-0OIL",
      "EML-4K7",
      "RUN-4K7MNN",
      "",
    ]) {
      expect(() => shortcode(invalid)).toThrow(/Invalid shortcode/);
    }
  });
});

describe("shortcodeSchema", () => {
  it("publishes a canonical pattern and example in the input schema", () => {
    const schema = z.toJSONSchema(shortcodeSchema("product"), { io: "input" });
    expect(schema.description).toBe("product shortcode, e.g. PRD-4K7MN");
    const pattern = new RegExp(String(schema.pattern));
    expect(pattern.test("PRD-4K7MN")).toBe(true);
    expect(pattern.test("prd-4k7mn")).toBe(false);
  });

  it.each(REPRESENTATIVE_ENTITIES)(
    "normalizes and brands a %s code",
    (entity) => {
      const schema = shortcodeSchema(entity);
      const canonical = `${SHORTCODE_PREFIX[entity]}4K7M`;
      expect(schema.parse(canonical)).toBe(canonical);
      expect(schema.parse(`  ${canonical.toLowerCase()}  `)).toBe(canonical);
    },
  );

  it.each(REPRESENTATIVE_ENTITIES)(
    "rejects another entity's prefix for %s",
    (entity) => {
      const schema = shortcodeSchema(entity);
      for (const other of ENTITIES) {
        if (other === entity) continue;
        expect(schema.safeParse(`${SHORTCODE_PREFIX[other]}4K7M`).success).toBe(
          false,
        );
      }
    },
  );

  it("rejects confusable characters and wrong lengths", () => {
    const schema = shortcodeSchema("product");
    expect(schema.safeParse("PRD-4K7MN").success).toBe(true);
    for (const bad of [
      "PRD-0OIL",
      "PRD-4K7",
      "PRD-4K7MNN",
      "PRD-",
      "4K7M",
      "",
    ]) {
      expect(schema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("generateShortcode", () => {
  it.each(REPRESENTATIVE_ENTITIES)(
    "produces canonical codes for %s",
    (entity) => {
      for (let i = 0; i < 50; i++) {
        const code = generateShortcode(entity);
        expect(code.startsWith(SHORTCODE_PREFIX[entity])).toBe(true);
        expect(code.slice(SHORTCODE_PREFIX[entity].length)).toMatch(
          /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{5}$/,
        );
      }
    },
  );
});

describe("parseShortcode", () => {
  it.each(REPRESENTATIVE_ENTITIES)(
    "round-trips a canonical %s code",
    (entity) => {
      const code = generateShortcode(entity);
      expect(parseShortcode(code)).toEqual({ type: entity, shortcode: code });
    },
  );

  it("canonicalizes legacy single-letter codes", () => {
    // The whole reason no alias table exists: the body survives the prefix swap,
    // so a QR label printed before the cutover still names the same row.
    expect(parseShortcode("P-4K7M")).toEqual({
      type: "product",
      shortcode: "PRD-4K7M",
    });
    expect(parseShortcode("  L-4K7M  ")).toEqual({
      type: "location",
      shortcode: "LOC-4K7M",
    });
    expect(parseShortcode("R-4K7M")).toBeNull();
  });

  it("rejects malformed input", () => {
    for (const bad of [
      "",
      "4K7M",
      "-4K7M",
      "ZZZ-4K7M",
      "PRD-0OIL",
      "PRD-4K7",
      "PRD_4K7M",
    ]) {
      expect(parseShortcode(bad)).toBeNull();
    }
  });
});

describe("extractShortcodeFromScan", () => {
  it("reads a code out of a label URL, canonical or legacy", () => {
    expect(
      extractShortcodeFromScan("https://cubby.example.com/PRD-4K7M"),
    ).toMatchObject({ type: "product", shortcode: "PRD-4K7M" });
    expect(
      extractShortcodeFromScan("https://cubby.example.com/L-4K7M"),
    ).toEqual({ type: "location", shortcode: "LOC-4K7M" });
  });

  it("reads a bare code and rejects an unrelated URL", () => {
    expect(extractShortcodeFromScan(" prd-4k7m ")).toMatchObject({
      shortcode: "PRD-4K7M",
    });
    expect(
      extractShortcodeFromScan("https://example.com/some/page"),
    ).toBeNull();
  });
});
