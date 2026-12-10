import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { memberImportWorld } from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { listGmailSyncTargets } from "~/server/domains/purchase-import/repo/gmail/targets";
import { upsertRecipe } from "~/server/domains/recipe/repo/crud";
import {
  createIngredients,
  ingredientRef,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";

import { readQualityOverview } from "./quality";
import { readSourcesOverview } from "./sources";

describe("observability overview", () => {
  const ctx = withTestDb();

  it("counts retained mail at source grain without scheduling Gmail and reports safe Shop counters", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      provider: "gmail",
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-message",
      checksum: "a".repeat(64),
      classification: "related",
      status: "pending",
      receivedAt: new Date(),
    });
    expect(await listGmailSyncTargets(ctx.db)).toEqual([]);
    const data = await readSourcesOverview(ctx.db, {
      shopGate: async () => ({
        provider: "shop",
        connected: true,
        status: "open",
        retryAt: null,
        streak: 0,
        upstream429Count: 2,
        localDeferralCount: 3,
        lastErrorDetail: null,
        updatedAt: null,
      }),
      // An unreadable account object counts as unavailable, never as disconnected.
      parcelAccount: async () => {
        throw new Error("synthetic account object unavailable");
      },
    });
    expect(data.parcelTimeline).toMatchObject({
      connectedMembers: 0,
      unavailableAccounts: 1,
    });
    expect(data.globalEmailFunnel).toMatchObject({
      known: 1,
      related: 1,
      pending: 1,
    });
    expect(data.coverageCalendar.at(-1)).toMatchObject({
      mailState: "observed_only",
      emailCount: 1,
      shopState: "unknown",
    });
    expect(data.shopTimeline).toMatchObject({
      connectedMembers: 1,
      totalUpstream429s: 2,
      totalLocalDeferrals: 3,
    });
  });

  it("keeps all 27 entity kinds visible before assessment and upserts one daily cohort", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const [ingredient] = await createIngredients(
      ctx.db,
      ["Synthetic millet"],
      ctx.actor,
    );
    await upsertRecipe(
      makeRecipeInput({
        name: "Synthetic grain bowl",
        sections: [
          {
            ingredients: [
              ingredientRef(ingredient!.id, {
                amounts: [{ value: 1, unit: "cup" }],
              }),
            ],
            instructions: [{ instruction: "Stir." }],
          },
        ],
      }),
      ctx.db,
      ctx.actor,
    );
    const first = await readQualityOverview(ctx.db);
    expect(first.recipeWaterfall).toMatchObject({
      totalLines: 1,
      linkedIngredient: 1,
      linkedProduct: 0,
      hasUsablePrice: 0,
    });
    expect(first.entityScorecard).toHaveLength(27);
    expect(
      first.entityScorecard.find((r) => r.entityType === "ledgerParty")
        ?.unassessed,
    ).toBeGreaterThan(0);
    expect(first.typedEvidence).toHaveLength(5);
    expect(first.cohortTrend).toHaveLength(1);
    expect((await readQualityOverview(ctx.db)).cohortTrend).toEqual(
      first.cohortTrend,
    );
  });
});
