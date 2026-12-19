import { randomUUID } from "node:crypto";

import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { GENERIC_BRAND_SYSTEM_KEY } from "~/domains/vendor/server/repo/product-brand";
import { unwrapDb } from "~/server/db/helpers/core";

const pgCodeOf = (error: unknown): string | undefined => {
  if (!error || typeof error !== "object") return undefined;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  return pgCodeOf((error as { cause?: unknown }).cause);
};

const pgMessageOf = (error: unknown): string => {
  if (!error || typeof error !== "object") return "";
  const cause = (error as { cause?: unknown }).cause;
  if (cause) return pgMessageOf(cause);
  return String((error as { message?: unknown }).message ?? "");
};

describe("Wave C2c declarative generic-brand role constraints", () => {
  const ctx = withTestDb();

  it("retires the 3 role triggers, installs validated composite FKs, and keeps Vendor_protect_generic_brand", async () => {
    const triggers = await unwrapDb(ctx.db).execute<{ tgname: string }>(
      sql`
        SELECT tgname
        FROM pg_trigger
        WHERE NOT tgisinternal
          AND tgname IN (
            'Purchase_reject_generic_seller',
            'VendorAccount_reject_generic_seller',
            'ExternalSource_reject_generic_issuer',
            'Vendor_protect_generic_brand'
          )
        ORDER BY tgname
      `,
      "objects",
    );
    expect(triggers).toEqual([{ tgname: "Vendor_protect_generic_brand" }]);

    const constraints = await unwrapDb(ctx.db).execute<{
      conname: string;
      convalidated: boolean;
    }>(
      sql`
        SELECT conname, convalidated
        FROM pg_constraint
        WHERE conname IN (
          'Vendor_id_isOrdinary_key',
          'Purchase_ordinary_vendor_fk',
          'VendorAccount_ordinary_vendor_fk',
          'ExternalSource_ordinary_vendor_fk'
        )
        ORDER BY conname
      `,
      "objects",
    );
    expect(constraints).toEqual([
      { conname: "ExternalSource_ordinary_vendor_fk", convalidated: true },
      { conname: "Purchase_ordinary_vendor_fk", convalidated: true },
      { conname: "VendorAccount_ordinary_vendor_fk", convalidated: true },
      { conname: "Vendor_id_isOrdinary_key", convalidated: true },
    ]);
  });

  it("rejects Generic / Unbranded on Purchase, VendorAccount, and ExternalSource via composite FK while allowing ordinary vendors and NULL ExternalSource.vendorId", async () => {
    const [generic] = await unwrapDb(ctx.db).execute<{
      id: string;
      isOrdinary: boolean;
    }>(
      sql`SELECT id, "isOrdinary" FROM "Vendor" WHERE "systemKey" = ${GENERIC_BRAND_SYSTEM_KEY}`,
      "objects",
    );
    expect(generic?.isOrdinary).toBe(false);
    const genericId = generic!.id;

    const vendorKind = "vendor";
    const ordinaryId = randomUUID();
    await unwrapDb(ctx.db).execute(
      sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${ordinaryId}::uuid, ${vendorKind}, 'VEN-C2C01')`,
    );
    await unwrapDb(ctx.db).execute(
      sql`
        INSERT INTO "Vendor" (id, shortcode, name)
        VALUES (${ordinaryId}::uuid, 'VEN-C2C01', 'Synthetic Ordinary Seller C2c')
      `,
    );
    const createdParty = (
      await createRepoEntity(ctx, "ledgerParty", {
        name: "Synthetic C2c Member",
      })
    ).output;
    const [party] = await unwrapDb(ctx.db).execute<{ id: string }>(
      sql`SELECT id FROM "LedgerParty" WHERE shortcode = ${createdParty.id}`,
      "objects",
    );
    const ordinary = { id: ordinaryId };

    // 1. Purchase rejects Generic / Unbranded with 23503
    const purchaseKind = "purchase";
    const purchaseId = randomUUID();
    await unwrapDb(ctx.db).execute(
      sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${purchaseId}::uuid, ${purchaseKind}, 'PUR-C2C01')`,
    );
    await expect(
      unwrapDb(ctx.db).execute(
        sql`
          INSERT INTO "Purchase" (id, shortcode, "vendorId", date)
          VALUES (${purchaseId}::uuid, 'PUR-C2C01', ${genericId}::uuid, '2026-01-15')
        `,
      ),
    ).rejects.toSatisfy((err: unknown) => pgCodeOf(err) === "23503");

    // Ordinary vendor succeeds on Purchase, and flipping vendorIsOrdinary to false violates CHECK (23514)
    await unwrapDb(ctx.db).execute(
      sql`
        INSERT INTO "Purchase" (id, shortcode, "vendorId", date)
        VALUES (${purchaseId}::uuid, 'PUR-C2C01', ${ordinary.id}::uuid, '2026-01-15')
      `,
    );
    await expect(
      unwrapDb(ctx.db).execute(
        sql`UPDATE "Purchase" SET "vendorIsOrdinary" = false WHERE id = ${purchaseId}::uuid`,
      ),
    ).rejects.toSatisfy((err: unknown) => pgCodeOf(err) === "23514");

    // 2. VendorAccount rejects Generic / Unbranded with 23503
    const vendorAccountKind = "vendorAccount";
    const vaId = randomUUID();
    const vaShortcode = generateShortcode("vendorAccount");
    await unwrapDb(ctx.db).execute(
      sql`INSERT INTO "Entity" (id, kind, shortcode) VALUES (${vaId}::uuid, ${vendorAccountKind}, ${vaShortcode})`,
    );
    await expect(
      unwrapDb(ctx.db).execute(
        sql`
          INSERT INTO "VendorAccount" (id, shortcode, "vendorId", "ledgerPartyId")
          VALUES (${vaId}::uuid, ${vaShortcode}, ${genericId}::uuid, ${party!.id}::uuid)
        `,
      ),
    ).rejects.toSatisfy((err: unknown) => pgCodeOf(err) === "23503");

    await unwrapDb(ctx.db).execute(
      sql`
        INSERT INTO "VendorAccount" (id, shortcode, "vendorId", "ledgerPartyId")
        VALUES (${vaId}::uuid, ${vaShortcode}, ${ordinary.id}::uuid, ${party!.id}::uuid)
      `,
    );
    await expect(
      unwrapDb(ctx.db).execute(
        sql`UPDATE "VendorAccount" SET "vendorIsOrdinary" = false WHERE id = ${vaId}::uuid`,
      ),
    ).rejects.toSatisfy((err: unknown) => pgCodeOf(err) === "23514");

    // 3. ExternalSource rejects Generic / Unbranded with 23503, allows NULL (MATCH SIMPLE) & ordinary vendor
    await expect(
      unwrapDb(ctx.db).execute(
        sql`
          INSERT INTO "ExternalSource" (slug, label, "vendorId")
          VALUES ('synthetic-c2c-generic', 'Synthetic C2c Generic', ${genericId}::uuid)
        `,
      ),
    ).rejects.toSatisfy((err: unknown) => pgCodeOf(err) === "23503");

    await unwrapDb(ctx.db).execute(
      sql`
        INSERT INTO "ExternalSource" (slug, label, "vendorId")
        VALUES ('synthetic-c2c-null', 'Synthetic C2c Null', NULL)
      `,
    );
    await unwrapDb(ctx.db).execute(
      sql`
        INSERT INTO "ExternalSource" (slug, label, "vendorId")
        VALUES ('synthetic-c2c-ord', 'Synthetic C2c Ordinary', ${ordinary.id}::uuid)
      `,
    );
    await expect(
      unwrapDb(ctx.db).execute(
        sql`UPDATE "ExternalSource" SET "vendorIsOrdinary" = false WHERE slug = 'synthetic-c2c-ord'`,
      ),
    ).rejects.toSatisfy((err: unknown) => pgCodeOf(err) === "23514");

    // 4. Vendor_protect_generic_brand allows true no-op updates (despite PG17 setting NEW.isOrdinary = NULL in BEFORE UPDATE)
    //    while still enforcing immutability & delete protection on Vendor.
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Vendor" SET name = name WHERE id = ${genericId}::uuid`,
    );
    await expect(
      unwrapDb(ctx.db).execute(
        sql`UPDATE "Vendor" SET name = 'Mutated' WHERE id = ${genericId}::uuid`,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      /cannot be changed, deleted or merged/u.test(pgMessageOf(err)),
    );
    await expect(
      unwrapDb(ctx.db).execute(
        sql`DELETE FROM "Vendor" WHERE id = ${genericId}::uuid`,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      /cannot be changed, deleted or merged/u.test(pgMessageOf(err)),
    );
    await expect(
      unwrapDb(ctx.db).execute(
        sql`UPDATE "Vendor" SET "systemKey" = 'generic-unbranded' WHERE id = ${ordinary.id}::uuid`,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      /system designation cannot be changed/u.test(pgMessageOf(err)),
    );
  });
});
