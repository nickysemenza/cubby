import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { decideVendorIdentity } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";

import { findDuplicateVendors } from "./detectors-label-variants";

describe("Vendor duplicate review", () => {
  const ctx = withTestDb();

  it("keeps both direct matches without grouping distinct names through a bridge", async () => {
    const ridge = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Ridge Supply",
    });
    const bridge = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Ridge alias",
      aliases: ["  synthetic ridge   supply "],
      website: "https://orders.synthetic-shore.example/store",
    });
    const shore = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Shore Supply",
      website: "https://www.synthetic-shore.example/",
    });
    await insertFieldsFixture(ctx.db, "purchase", { vendorId: ridge.id });
    await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Cedar",
      website: "https://squareup.com/cedar",
    });
    await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Elm",
      website: "https://squareup.com/elm",
    });

    expect(await findDuplicateVendors(ctx.db)).toEqual([
      {
        canonical: ridge.name,
        canonicalCount: 1,
        canonicalSampleId: ridge.shortcode,
        value: bridge.name,
        count: 0,
        sampleId: bridge.shortcode,
      },
      {
        canonical: bridge.name,
        canonicalCount: 0,
        canonicalSampleId: bridge.shortcode,
        value: shore.name,
        count: 0,
        sampleId: shore.shortcode,
      },
    ]);
  });

  it("groups directly matching vendors and suppresses only the pair marked distinct", async () => {
    const insertVendor = (suffix: string) =>
      insertFieldsFixture(ctx.db, "vendor", {
        name: `Synthetic Orbit ${suffix}`,
        website: "https://synthetic-orbit.example/",
      });
    const [first, second, third] = await Promise.all([
      insertVendor("A"),
      insertVendor("B"),
      insertVendor("C"),
    ]);
    expect(await findDuplicateVendors(ctx.db)).toMatchObject([
      {
        canonicalSampleId: first.shortcode,
        sampleId: second.shortcode,
        additional: [{ sampleId: third.shortcode }],
      },
    ]);

    await decideVendorIdentity(
      ctx.db,
      [first.shortcode, second.shortcode],
      ctx.actor,
    );
    expect(await findDuplicateVendors(ctx.db)).toMatchObject([
      { canonicalSampleId: first.shortcode, sampleId: third.shortcode },
      { canonicalSampleId: second.shortcode, sampleId: third.shortcode },
    ]);
  });

  it("surfaces spacing and punctuation compact-name Vendor duplicates and respects distinct decisions", async () => {
    const canonical = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Acme of Widgets",
    });
    const spacingVariant = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Acme Ofwidgets",
    });
    const punctuationVariant = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Acme-of-Widgets!",
    });
    await insertFieldsFixture(ctx.db, "purchase", { vendorId: canonical.id });

    expect(await findDuplicateVendors(ctx.db)).toMatchObject([
      {
        canonicalSampleId: canonical.shortcode,
        sampleId: spacingVariant.shortcode,
        additional: [{ sampleId: punctuationVariant.shortcode }],
      },
    ]);

    await decideVendorIdentity(
      ctx.db,
      [canonical.shortcode, spacingVariant.shortcode],
      ctx.actor,
    );
    expect(await findDuplicateVendors(ctx.db)).toMatchObject([
      {
        canonicalSampleId: canonical.shortcode,
        sampleId: punctuationVariant.shortcode,
      },
      {
        canonicalSampleId: spacingVariant.shortcode,
        sampleId: punctuationVariant.shortcode,
      },
    ]);
  });
});
