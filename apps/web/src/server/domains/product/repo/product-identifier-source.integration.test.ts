import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { entityExternalId, externalSource } from "~/server/db/schema";
import { updateProduct } from "~/server/domains/product/repo/crud";
import { findProductExternalIdCollisions } from "~/server/domains/product/repo/external-id-collisions";
import {
  lookupProductIdentifierSources,
  resolveProductIdentifierSource,
} from "~/server/domains/product/repo/product-identifier-source";
import {
  findOrCreateVendor,
  readVendor,
} from "~/server/domains/vendor/repo/vendor";
import { findProductIdentifiersOutsideIssuer } from "~/server/generic/problems/repo/detectors-product";

// Registry ownership is a DB boundary: name-only registrations cannot authorize
// a host, and competing or incompatible bindings must leave historical rows alone.
describe("Product identifier issuer registry", () => {
  const ctx = withTestDb();
  it("reuses the sole explicitly bound source for canonical domain aliases and URL-less orders", async () => {
    const issuer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example canonical retailer",
      website: "https://example.test",
      browserDomains: ["catalog.example.test"],
    });
    await getDb(ctx.db).insert(externalSource).values({
      slug: "retained-catalog",
      label: "Example catalog",
      vendorId: issuer.id,
      issuer: true,
    });
    for (const url of [
      "https://www.example.test/p/1",
      "https://catalog.example.test/p/2",
      undefined,
    ]) {
      expect(
        await resolveProductIdentifierSource(ctx.db, {
          url,
          vendorId: issuer.id,
        }),
      ).toBe("retained-catalog");
    }
    expect(
      await lookupProductIdentifierSources(ctx.db, [
        { url: "https://www.example.test/p/1" },
        { url: "https://catalog.example.test/p/2" },
        { vendorId: issuer.id },
        { url: "https://unregistered.example.test/p/3" },
        { url: "https://unregistered.invalid.test/p/4" },
      ]),
    ).toEqual(
      [null, null, "retained-catalog", null, null].map((source) => ({
        source,
        error: null,
      })),
    );
    expect(await getDb(ctx.db).select().from(externalSource)).toHaveLength(1);
  });
  it("preserves unowned legacy prefixes and distinguishes punctuation in full hosts", async () => {
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "shop", label: "Legacy shop" });
    const first = await resolveProductIdentifierSource(ctx.db, {
      url: "https://shop.alpha.example.test/p/1",
    });
    const second = await resolveProductIdentifierSource(ctx.db, {
      url: "https://shop-alpha.example.test/p/1",
    });
    expect(first).toBe("host-73686f702e616c7068612e6578616d706c652e74657374");
    expect(second).toBe("host-73686f702d616c7068612e6578616d706c652e74657374");
    expect(
      await lookupProductIdentifierSources(ctx.db, [
        { url: "https://shop.alpha.example.test/p/1" },
        { url: "https://shop-alpha.example.test/p/1" },
      ]),
    ).toEqual([
      { source: first, error: null },
      { source: second, error: null },
    ]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(externalSource)
        .where(eq(externalSource.slug, "shop")),
    ).toMatchObject([{ vendorId: null }]);
  });
  it("keeps URL-only identity independent of Brands sharing a website", async () => {
    const vendors = [];
    for (const name of ["Example first retailer", "Example second retailer"])
      vendors.push(
        await insertWithShortcode(ctx.db, "vendor", {
          name,
          website: "https://example.test",
        }),
      );
    const source = await resolveProductIdentifierSource(ctx.db, {
      url: "https://example.test/p/1",
    });
    const [lookup] = await lookupProductIdentifierSources(ctx.db, [
      { url: "https://example.test/p/1" },
    ]);
    expect(lookup).toEqual({ source, error: null });
    expect(await getDb(ctx.db).select().from(externalSource)).toMatchObject([
      { slug: source, vendorId: null },
    ]);
  });
  // Regression: one Vendor owning a legacy slug beside its host registration
  // threw for every claim, failing the catalog-wide duplicate detector.
  it("resolves the flagged issuer beside the Vendor's export and legacy sources", async () => {
    const issuer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example retailer",
      website: "https://example.test",
    });
    await getDb(ctx.db)
      .insert(externalSource)
      .values([
        { slug: "example-orders", label: "Orders", vendorId: issuer.id },
        {
          slug: "example-catalog",
          label: "Catalog",
          vendorId: issuer.id,
          issuer: true,
        },
      ]);
    expect(
      await resolveProductIdentifierSource(ctx.db, {
        url: "https://example.test/p/1",
        vendorId: issuer.id,
      }),
    ).toBe("example-catalog");
    expect(
      await lookupProductIdentifierSources(ctx.db, [
        { url: "https://example.test/p/1", vendorId: issuer.id },
        { vendorId: issuer.id },
      ]),
    ).toEqual([
      { source: "example-catalog", error: null },
      { source: "example-catalog", error: null },
    ]);
  });
  it("registers a stable Vendor issuer instead of reusing an owned export source", async () => {
    const issuer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example retailer",
      website: "https://example.test",
    });
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "example-orders", label: "Orders", vendorId: issuer.id });
    expect(
      await lookupProductIdentifierSources(ctx.db, [{ vendorId: issuer.id }]),
    ).toEqual([{ source: null, error: null }]);
    const registered = await resolveProductIdentifierSource(ctx.db, {
      vendorId: issuer.id,
    });
    expect(registered).toBe(`vendor-${issuer.id}`);
    expect(
      await getDb(ctx.db)
        .select({ slug: externalSource.slug, issuer: externalSource.issuer })
        .from(externalSource)
        .orderBy(externalSource.slug),
    ).toEqual([
      { slug: "example-orders", issuer: false },
      { slug: registered, issuer: true },
    ]);
  });
  it("stores at most one issuer per Vendor", async () => {
    const issuer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example retailer",
      website: "https://example.test",
    });
    await getDb(ctx.db).insert(externalSource).values({
      slug: "example-first",
      label: "First",
      vendorId: issuer.id,
      issuer: true,
    });
    await expect(
      getDb(ctx.db).insert(externalSource).values({
        slug: "example-second",
        label: "Second",
        vendorId: issuer.id,
        issuer: true,
      }),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({
        constraint: "ExternalSource_vendor_issuer_key",
      }),
    });
  });
  it("refuses an encoded full-host registration bound to an incompatible Vendor", async () => {
    const other = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example other retailer",
      website: "https://other.test",
    });
    await getDb(ctx.db).insert(externalSource).values({
      slug: "host-6578616d706c652e74657374",
      label: "Conflicting registration",
      vendorId: other.id,
    });
    await expect(
      resolveProductIdentifierSource(ctx.db, {
        url: "https://example.test/p/1",
      }),
    ).rejects.toThrow("incompatible");
    const lookups = await lookupProductIdentifierSources(ctx.db, [
      { url: "https://example.test/p/1" },
      { url: "ftp://example.test/p/1" },
      { url: "https://other.test/p/2" },
    ]);
    expect(lookups[0]?.error).toContain(other.shortcode);
    expect(lookups[1]?.error).toContain("HTTP page host");
    expect(lookups[2]).toEqual({ source: null, error: null });
    expect(await getDb(ctx.db).select().from(externalSource)).toMatchObject([
      { vendorId: other.id },
    ]);
  });
  it("reports a Vendor's Product identifiers held outside its issuer", async () => {
    const issuer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example drifting retailer",
      website: "https://example.test",
    });
    await getDb(ctx.db)
      .insert(externalSource)
      .values([
        { slug: "example-orders", label: "Orders", vendorId: issuer.id },
        { slug: "example-unowned", label: "Unowned legacy" },
        {
          slug: "example-catalog",
          label: "Catalog",
          vendorId: issuer.id,
          issuer: true,
        },
      ]);
    const owner = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic drifting product",
      brandId: await findOrCreateVendor(ctx.db, "Synthetic maker"),
    });
    await getDb(ctx.db)
      .insert(entityExternalId)
      .values(
        (
          [
            ["example-orders", "retailer_sku", "100200"],
            ["example-orders", "internet_number", "300400500"],
            ["example-unowned", "retailer_sku", "600700"],
            ["example-catalog", "retailer_sku", "800900"],
          ] as const
        ).map(([source, kind, externalId]) => ({
          entityKind: "product" as const,
          entityId: owner.id,
          source,
          kind,
          externalId,
          isPrimary: false,
        })),
      );
    expect(await findProductIdentifiersOutsideIssuer(ctx.db)).toEqual([
      {
        vendorId: issuer.shortcode,
        vendorName: "Example drifting retailer",
        source: "example-orders",
        issuer: "example-catalog",
        identifierCount: 2,
        kinds: ["internet_number", "retailer_sku"],
      },
    ]);
    // Agents read the issuer before writing and are refused elsewhere.
    expect(await readVendor(ctx.db, issuer.shortcode)).toMatchObject({
      identifierIssuer: "example-catalog",
    });
    const collisions = await findProductExternalIdCollisions(ctx.db, {
      identifiers: ["example-orders", "example-catalog", "example-unowned"].map(
        (source) => ({ source, kind: "retailer_sku", externalId: "111222" }),
      ),
    });
    expect(collisions.results.map((result) => result.issuer)).toEqual([
      "example-catalog",
      "example-catalog",
      null,
    ]);
    await expect(
      updateProduct(
        ctx.db,
        owner.id,
        {
          externalIds: [
            {
              source: "example-orders",
              kind: "retailer_sku",
              externalId: "111222",
              url: null,
            },
          ],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(
      `Source example-orders belongs to ${issuer.shortcode}, whose Product identifiers are written under its issuer source example-catalog.`,
    );
    // The patch add agents use is refused the same way.
    await expect(
      updateProduct(
        ctx.db,
        owner.id,
        {
          externalIds: [
            {
              op: "add",
              key: {
                source: "example-orders",
                kind: "retailer_sku",
                externalId: "111223",
              },
            },
          ],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(
      "whose Product identifiers are written under its issuer source example-catalog",
    );
  });
  it("refuses a new issuer beside owned sources that already hold Product identifiers", async () => {
    const issuer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example unflagged retailer",
      website: "https://example.test",
    });
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "example-legacy", label: "Legacy", vendorId: issuer.id });
    const owner = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic legacy-sourced product",
      brandId: await findOrCreateVendor(ctx.db, "Synthetic maker"),
    });
    await getDb(ctx.db).insert(entityExternalId).values({
      entityKind: "product",
      entityId: owner.id,
      source: "example-legacy",
      kind: "retailer_sku",
      externalId: "445566",
      isPrimary: true,
    });
    await expect(
      resolveProductIdentifierSource(ctx.db, { vendorId: issuer.id }),
    ).rejects.toThrow(
      `Identifier issuer is unset for ${issuer.shortcode}, whose sources example-legacy already hold Product identifiers.`,
    );
    expect(await getDb(ctx.db).select().from(externalSource)).toHaveLength(1);
  });
});
