import { compactStatementMerchantKey } from "@cubby/schemas/statement-answers";
import { describe, expect, it } from "vite-plus/test";

import {
  compactVendorNameCollisions,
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
    expect(compactStatementMerchantKey("Acme of Widgets")).toBe(
      "acmeofwidgets",
    );
    expect(compactStatementMerchantKey("Acme Ofwidgets")).toBe("acmeofwidgets");
    expect(compactStatementMerchantKey("O'Reilly-Hardware, Inc.")).toBe(
      "oreillyhardwareinc",
    );
  });

  it("detects spacing and punctuation collisions without flagging exact keys or tiny strings", () => {
    const acme = row("v-1", "VEN-AAAA", "Acme of Widgets");
    const northStar = row("v-2", "VEN-BBBB", "North Star Hardware");
    const ups = row("v-3", "VEN-CCCC", "UPS");
    const shortAb = row("v-4", "VEN-DDDD", "AB");
    const shortIo = row("v-5", "VEN-EEEE", "IO");
    const rows = [acme, northStar, ups, shortAb, shortIo];

    expect(
      compactVendorNameCollisions(rows, "Acme Ofwidgets", new Set()),
    ).toEqual([acme]);
    expect(
      compactVendorNameCollisions(rows, "North-Star Hardware", new Set()),
    ).toEqual([northStar]);
    expect(compactVendorNameCollisions(rows, "U.P.S.", new Set())).toEqual([
      ups,
    ]);

    // Exact statementMerchantKey match is handled by exact resolution, not compact collision.
    expect(
      compactVendorNameCollisions(rows, "Acme  of   Widgets", new Set()),
    ).toEqual([]);
    expect(
      vendorDescriptorResolution(rows, "Acme  of   Widgets", new Set()),
    ).toEqual({
      kind: "match",
      row: acme,
    });

    // Very short (< 3 alphanumeric) strings never collide on compact key alone.
    expect(compactVendorNameCollisions(rows, "A & B", new Set())).toEqual([]);
    expect(compactVendorNameCollisions(rows, "I/O", new Set())).toEqual([]);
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
