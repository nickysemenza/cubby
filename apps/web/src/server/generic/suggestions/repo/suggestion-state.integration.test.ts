import { eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { getDb, withTransaction } from "~/server/db/helpers/core";
import { updateManyAndReturn } from "~/server/db/helpers/crud";
import { suggestionTable } from "~/server/db/schema";
import {
  productFixture,
  recordId,
} from "~/server/domains/run/service/suggestion-sweep.fixtures";
import { insertSuggestionFixture } from "~/server/testing/suggestion.fixtures";

import { retireSuggestionTargetsTx } from "./suggestion-state";

type Ctx = ReturnType<typeof withTestDb>;

const liveRows = async (ctx: Ctx, ids: readonly string[]) =>
  (
    await getDb(ctx.db)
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

// Failure modes: a transition returns evidence payloads, or removing a record
// erases its retained Suggestion history.
describe("Suggestion transitions", () => {
  const ctx = withTestDb();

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
