import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { gtin, GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { isGtin } from "@cubby/schemas/values/upc";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { entityExternalId, externalSource } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import {
  findProductsWithInvalidBarcodes,
  findProductsWithUpcGaps,
} from "~/server/generic/problems/repo/detectors-product";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { selectUpcImageBackfill } from "./write/product-orchestration";

// Synthetic UPC-A 012345678905 with its check digit changed from 5 to 0: the
// shape of a barcode stored before the write boundary enforced the GS1 rule.
const LEGACY_BARCODE = "00012345678900";

describe("legacy Product barcodes failing the check digit", () => {
  const ctx = withTestDb();

  it("read verbatim, surface for reviewed correction, and never drive a lookup", async () => {
    expect(isGtin(LEGACY_BARCODE)).toBe(false);
    // The write boundary still refuses it; only reads became tolerant.
    expect(gtin.safeParse(LEGACY_BARCODE).success).toBe(false);

    const created = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic legacy barcode product" }),
      ctx.actor,
    );
    // Seeded below the write boundary, as legacy rows were.
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: GTIN_SOURCE, label: "GTIN" })
      .onConflictDoNothing();
    await getDb(ctx.db).insert(entityExternalId).values({
      entityId: created.entityId,
      entityKind: "product",
      source: GTIN_SOURCE,
      kind: GTIN_KIND,
      externalId: LEGACY_BARCODE,
      isPrimary: true,
    });

    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const read = await executeEntity(kernel, {
      action: "get",
      entity: "product",
      id: created.id,
      missing: "error",
    });
    const detail = entityFieldEnvelopeSchemas.product.detail.parse(read.item);
    expect(detail.fields.primaryGtin.result).toMatchObject({
      kind: "live",
      decision: { outcome: { kind: "value", value: LEGACY_BARCODE } },
    });

    expect(await findProductsWithInvalidBarcodes(ctx.db)).toEqual([
      {
        id: created.id,
        name: "Synthetic legacy barcode product",
        source: GTIN_SOURCE,
        kind: GTIN_KIND,
        barcode: LEGACY_BARCODE,
        isPrimary: true,
      },
    ]);
    expect(
      (await findProductsWithUpcGaps(ctx.db)).map((row) => row.shortcode),
    ).not.toContain(created.id);
    expect(
      (await selectUpcImageBackfill(ctx.db)).map((row) => row.productName),
    ).not.toContain("Synthetic legacy barcode product");

    // The stored source row is untouched by every read above.
    const [stored] = await getDb(ctx.db)
      .select({ externalId: entityExternalId.externalId })
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityId, created.entityId),
          eq(entityExternalId.source, GTIN_SOURCE),
        ),
      );
    expect(stored?.externalId).toBe(LEGACY_BARCODE);
  });
});
