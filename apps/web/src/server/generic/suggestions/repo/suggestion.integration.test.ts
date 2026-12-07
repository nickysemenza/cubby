import { parseEntityId } from "@cubby/schemas/identifiers";
import { eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { updateManyAndReturn } from "~/server/db/helpers/crud";
import { image, suggestionTable } from "~/server/db/schema";
import { confirmImageDescription } from "~/server/domains/image/repo/image-description-confirmation";
import { readConfirmedDescription } from "~/server/domains/image/repo/image-description-read";
import { loadSelectedDescriptionEvidence } from "~/server/domains/image/repo/image-description-selection";
import {
  productFixture,
  recordId,
} from "~/server/domains/run/service/suggestion-sweep.fixtures";
import { insertSuggestionFixture } from "~/server/testing/suggestion.fixtures";

import { retireSuggestionTargetsTx } from "./suggestion-state";

describe("immutable image evidence", () => {
  const ctx = withTestDb();
  it("fences confirmed descriptions to current image content in direct and batch readers", async () => {
    const picture = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/content-fence.jpg",
      filename: "content-fence.jpg",
      size: 1,
      contentType: "image/jpeg",
      sha256: "a".repeat(64),
    });
    const first = {
      imageId: picture.id,
      contentHash: "a".repeat(64),
      description: "Superseded description",
      operationId: crypto.randomUUID(),
      expectedEffectId: null,
    };
    await confirmImageDescription(ctx.db, first, ctx.actor.userId);
    await confirmImageDescription(
      ctx.db,
      {
        ...first,
        description: "Confirmed description",
        operationId: crypto.randomUUID(),
        expectedEffectId: first.operationId,
      },
      ctx.actor.userId,
    );
    // A lost-response retry of the first confirmation must not overwrite the newer one.
    await expect(
      confirmImageDescription(ctx.db, first, ctx.actor.userId),
    ).rejects.toThrow(/description changed/);
    const readDirect = () =>
      readConfirmedDescription(ctx.db, parseEntityId("image", picture.id));
    const readBatch = async () =>
      (await loadSelectedDescriptionEvidence(ctx.db, [picture.shortcode])).get(
        picture.shortcode,
      );
    expect((await readDirect())?.description).toBe("Confirmed description");
    expect((await readBatch())?.description).toBe("Confirmed description");
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: "b".repeat(64) })
      .where(eq(image.id, picture.id));
    expect(await readDirect()).toBeNull();
    expect((await readBatch())?.description ?? null).toBeNull();
    expect(
      (
        await getDb(ctx.db).select().from(image).where(eq(image.id, picture.id))
      )[0]?.confirmedDescription,
    ).toBe("Confirmed description");
    await expect(
      confirmImageDescription(
        ctx.db,
        {
          imageId: picture.id,
          contentHash: "a".repeat(64),
          description: "Stale correction",
          operationId: crypto.randomUUID(),
          expectedEffectId: null,
        },
        ctx.actor.userId,
      ),
    ).rejects.toThrow(/evidence changed/);
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: "a".repeat(64), deletedAt: new Date() })
      .where(eq(image.id, picture.id));
    expect(await readDirect()).toBeNull();
    expect((await readBatch())?.description ?? null).toBeNull();
  });

  // Public history must never impersonate a private domain-application receipt.
});

// Failure modes: a transition returns evidence payloads, or removing a record
// erases its retained Suggestion history.
describe("Suggestion transitions", () => {
  const ctx = withTestDb();
  type Ctx = ReturnType<typeof withTestDb>;

  const liveRows = async (testCtx: Ctx, ids: readonly string[]) =>
    (
      await getDb(testCtx.db)
        .select()
        .from(suggestionTable)
        .where(inArray(suggestionTable.id, [...ids]))
        .orderBy(suggestionTable.id)
    ).map(({ updatedAt: _updatedAt, ...row }) => row);

  const recommendation = (productId: string, key: string) => ({
    publicationKey: `synthetic:state-parity:${key}`,
    family: "recommendation" as const,
    subject: {
      kind: "recommendation" as const,
      entity: "product",
      recordId: productId,
      scope: "product.related",
      candidateKey: key,
    },
    judgment: { candidateKey: key },
    fingerprint: `synthetic-${key}`,
    producer: null,
    evidence: null,
  });

  it("decodes an explicit native update projection without returning evidence payloads", async () => {
    const product = await productFixture(ctx, "Synthetic native projection");
    const productId = await recordId(ctx.db, product.id, "product");
    const published = await insertSuggestionFixture(
      ctx.db,
      recommendation(productId, "native-projection"),
      { data: { retained: "synthetic evidence" }, fingerprint: "before" },
    );
    const changed = await withTransaction(ctx.db, (tx) =>
      updateManyAndReturn(tx, suggestionTable, {
        key: "id",
        returning: [
          "id",
          "updatedAt",
          "fingerprint",
          "suggestedValue",
          "confidence",
        ],
        changes: [
          {
            keyValue: published.id,
            patch: {
              fingerprint: null,
              suggestedValue: sql`'null'::jsonb`,
              confidence: undefined,
            },
          },
        ],
      }),
    );
    expect(changed).toEqual([
      {
        id: published.id,
        updatedAt: expect.any(Date),
        fingerprint: null,
        suggestedValue: null,
        confidence: 0,
      },
    ]);
    expect(await liveRows(ctx, [published.id])).toMatchObject([
      { data: { retained: "synthetic evidence" }, suggestedValue: null },
    ]);
  });

  it("retains stored recommendation history when its record is removed", async () => {
    const product = await productFixture(ctx, "Synthetic removed parity item");
    const productId = await recordId(ctx.db, product.id, "product");
    const published = await insertSuggestionFixture(
      ctx.db,
      recommendation(productId, "removed"),
    );
    await withTransaction(ctx.db, (tx) =>
      retireSuggestionTargetsTx(tx, "product", [productId]),
    );
    const [live] = await liveRows(ctx, [published.id]);
    expect(live).toMatchObject({ active: true, status: "pending" });
    // History stays: the Suggestion row is untouched.
    expect(
      await getDb(ctx.db)
        .select({ id: suggestionTable.id })
        .from(suggestionTable)
        .where(eq(suggestionTable.id, published.id)),
    ).toEqual([{ id: published.id }]);
  });
});
