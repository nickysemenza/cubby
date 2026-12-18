import { describe, expect, it } from "vite-plus/test";

import {
  compactVendorNameCollisions,
  compactVendorNameKey,
  isCompactVendorNameCollision,
  vendorDescriptorResolution,
  vendorPair,
} from "./vendor-identity";

const row = (
  id: string,
  shortcode: string,
  name: string,
  aliases: string[] = [],
) => ({ id, shortcode, name, aliases });

describe("vendor-identity compact-name collision detection", () => {
  it("normalizes compact keys by stripping whitespace and punctuation", () => {
    expect(compactVendorNameKey("Acme of Widgets")).toBe("acmeofwidgets");
    expect(compactVendorNameKey("Acme Ofwidgets")).toBe("acmeofwidgets");
    expect(compactVendorNameKey("O'Reilly-Hardware, Inc.")).toBe(
      "oreillyhardwareinc",
    );
  });

  it("detects spacing and punctuation collisions without flagging exact keys or tiny strings", () => {
    expect(
      isCompactVendorNameCollision("Acme Ofwidgets", "Acme of Widgets"),
    ).toBe(true);
    expect(
      isCompactVendorNameCollision(
        "North-Star Hardware",
        "North Star Hardware",
      ),
    ).toBe(true);
    expect(isCompactVendorNameCollision("U.P.S.", "UPS")).toBe(true);

    // Exact statementMerchantKey match is handled by exact resolution, not compact collision.
    expect(
      isCompactVendorNameCollision("Acme  of   Widgets", "acme of widgets"),
    ).toBe(false);

    // Very short (< 3 alphanumeric) strings never collide on compact key alone.
    expect(isCompactVendorNameCollision("A & B", "AB")).toBe(false);
    expect(isCompactVendorNameCollision("I/O", "IO")).toBe(false);
  });

  it("surfaces probable collisions through vendorDescriptorResolution without auto-merging", () => {
    const acme = row("v-1", "VEN-AAAA", "Acme of Widgets", ["Acme Widgets Co"]);
    const unrelated = row("v-2", "VEN-BBBB", "Orbit Travel Portal");

    expect(
      vendorDescriptorResolution(
        [acme, unrelated],
        "Acme Ofwidgets",
        new Set(),
      ),
    ).toEqual({
      kind: "collision",
      candidates: [acme],
    });

    // Alias compact collision is also detected.
    expect(
      vendorDescriptorResolution(
        [acme, unrelated],
        "Acme-Widgets Co.",
        new Set(),
      ),
    ).toEqual({
      kind: "collision",
      candidates: [acme],
    });

    // Exact alias match resolves directly once verified.
    const verified = row("v-1", "VEN-AAAA", "Acme of Widgets", [
      "Acme Ofwidgets",
    ]);
    expect(
      vendorDescriptorResolution(
        [verified, unrelated],
        "Acme Ofwidgets",
        new Set(),
      ),
    ).toEqual({
      kind: "match",
      row: verified,
    });
  });

  it("respects cleared shortcodes and explicit distinct Vendor pair decisions", () => {
    const acme = row("v-1", "VEN-AAAA", "Acme of Widgets");
    const variant = row("v-2", "VEN-BBBB", "Acme Ofwidgets");

    expect(
      compactVendorNameCollisions([acme], "Acme Ofwidgets", new Set(), [
        acme.shortcode,
      ]),
    ).toEqual([]);

    const distinct = new Set([vendorPair(acme.id, variant.id).join("|")]);
    expect(
      compactVendorNameCollisions(
        [acme, variant],
        variant.name,
        distinct,
        [],
        variant.id,
      ),
    ).toEqual([]);
  });
});
