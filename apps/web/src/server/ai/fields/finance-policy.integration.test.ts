import type { FieldSuggestionsInput } from "@cubby/schemas/ai";
import { spendingCategoryShortcode } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { spendingCategory, vendor } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { createTestRequestContext } from "~/server/testing/request-context";

import { runFieldFillJob } from "./fill-job";
import { suggestFields } from "./suggest";

// Failure modes: invented or deleted categories; lost parent context; policy
// proposals overwriting explicit decisions before a separate reviewed update.
// Only the external model response is supplied; roster/read/write paths are real.
function modelPicking(...needles: string[]) {
  return vi.fn<DecisionPort>(async (input) => {
    const entries = Object.entries(input.questions.selection.criteria);
    const winner = entries.find(([, label]) =>
      needles.some((needle) => label.includes(needle)),
    );
    if (!winner) throw new Error(`Missing model choice: ${needles.join(", ")}`);
    return {
      answers: {
        selection: {
          type: "choice",
          choice: winner[0],
          confidence: 0.95,
          probabilities: Object.fromEntries(
            entries.map(([key]) => [
              key,
              key === winner[0] ? 0.95 : 0.05 / (entries.length - 1),
            ]),
          ),
        },
      },
    };
  });
}

describe("reviewed finance suggestions", () => {
  const ctx = withTestDb();
  async function suggest(
    input: FieldSuggestionsInput,
    decisionPort: DecisionPort,
  ) {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    return suggestFields(ctx.db, { runId }, input, { decisionPort });
  }

  it.each(["purchase", "expense"] as const)(
    "%s selects a live child with parent context and applies only after review",
    async (entity) => {
      const parent = await insertWithShortcode(ctx.db, "spendingCategory", {
        name: "Fixture food",
        itemizationExpectation: "unknown",
        productExpectation: "unknown",
      });
      const child = await insertWithShortcode(ctx.db, "spendingCategory", {
        name: "Fixture dining",
        parentId: parent.id,
        itemizationExpectation: "not_expected",
        productExpectation: "not_expected",
      });
      await insertWithShortcode(ctx.db, "spendingCategory", {
        name: "Retired fixture dining",
        deletedAt: new Date(),
        itemizationExpectation: "unknown",
        productExpectation: "unknown",
      });
      const before = await getDb(ctx.db).select().from(spendingCategory);
      const decisionPort = modelPicking("Fixture food > Fixture dining");
      const result = await suggest(
        {
          entity,
          basisMode: "provided",
          targets: ["spendingCategoryId"],
          basis: {
            ...(entity === "expense" ? { lineKind: "principal" } : {}),
            merchant: "Fixture restaurant",
            sourceCategory: "Restaurants",
            rawDescription: "Dinner",
            displayLabel: "Restaurants",
            name: "Restaurants",
            vendor: "Fixture restaurant",
          },
        },
        decisionPort,
      );
      expect(result.suggestions.spendingCategoryId).toMatchObject({
        value: child.shortcode,
        operation: "set",
      });
      const request = decisionPort.mock.calls[0]![0];
      expect(request.state).toContain("Restaurants");
      const roster = Object.values(request.questions.selection.criteria).join(
        "\n",
      );
      expect(roster).toContain("Fixture food > Fixture dining");
      expect(roster).not.toContain("Retired fixture dining");
      expect(await getDb(ctx.db).select().from(spendingCategory)).toEqual(
        before,
      );
      // A separate reviewed write can apply a policy proposal; suggestion itself cannot.
      const policy = await suggest(
        {
          entity: "spendingCategory",
          basisMode: "provided",
          targets: ["itemizationExpectation"],
          basis: { name: "Fixture groceries", parentId: parent.shortcode },
        },
        modelPicking("not_expected:"),
      );
      expect(policy.suggestions.itemizationExpectation?.value).toBe(
        "not_expected",
      );
      expect(
        (
          await getDb(ctx.db)
            .select()
            .from(spendingCategory)
            .where(eq(spendingCategory.id, parent.id))
        )[0]?.itemizationExpectation,
      ).toBe("unknown");
      await executeEntity(
        entityKernelContextSchema.parse({
          ...createTestRequestContext(ctx.db),
          actorContext: ctx.actor,
        }),
        {
          action: "update",
          entity: "spendingCategory",
          id: spendingCategoryShortcode.parse(parent.shortcode),
          data: { itemizationExpectation: "not_expected" },
        },
      );
      expect(
        (
          await getDb(ctx.db)
            .select()
            .from(spendingCategory)
            .where(eq(spendingCategory.id, parent.id))
        )[0]?.itemizationExpectation,
      ).toBe("not_expected");
    },
  );

  it("does not call the model or invent a category when no live roster exists", async () => {
    await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Deleted fixture",
      deletedAt: new Date(),
      itemizationExpectation: "unknown",
      productExpectation: "unknown",
    });
    const decisionPort = modelPicking("invented");
    const result = await suggest(
      {
        entity: "purchase",
        basisMode: "provided",
        targets: ["spendingCategoryId"],
        basis: { displayLabel: "Fixture dinner", notes: "Restaurant meal" },
      },
      decisionPort,
    );
    expect(result.suggestions.spendingCategoryId).toBeNull();
    expect(result.outcomes?.spendingCategoryId).toEqual({
      kind: "skipped",
      reason: "no_candidates",
    });
    expect(decisionPort).not.toHaveBeenCalled();
  });

  it("keeps high confidence vendor predictions out of itemization policy", async () => {
    const row = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic seller",
      itemizationExpectation: null,
    });
    const result = await runFieldFillJob(
      ctx.db,
      {
        entity: "vendor",
        recordId: row.id,
        fields: ["itemizationExpectation"],
      },
      {
        produce: async (input) => {
          expect(input.includedModel).toBe("gemini-decision-2");
          return {
            proposal: {
              value: "required",
              label: null,
              confidence: 1,
              runnerUp: null,
            },
            outcome: "synthetic",
          };
        },
      },
    );
    expect(result).toMatchObject([
      { field: "itemizationExpectation", result: "review" },
    ]);
    const [stored] = await getDb(ctx.db)
      .select()
      .from(vendor)
      .where(eq(vendor.id, row.id));
    expect(stored?.itemizationExpectation).toBe(null);
  });

  it.each([
    ["Amazon", "required"],
    ["BiRite groceries", "not_expected"],
    ["Unknown mixed retailer", "unknown"],
  ])(
    "returns a reviewed %s receipt proposal without changing explicit policy",
    async (name, expected) => {
      const row = await insertWithShortcode(ctx.db, "vendor", {
        name,
        itemizationExpectation: "not_expected",
      });
      const result = await suggest(
        {
          entity: "vendor",
          basisMode: "provided",
          targets: ["itemizationExpectation"],
          basis: { name },
        },
        modelPicking(`${expected}:`),
      );
      expect(result.suggestions.itemizationExpectation).toMatchObject({
        value: expected,
        operation: "set",
      });
      expect(
        (
          await getDb(ctx.db).select().from(vendor).where(eq(vendor.id, row.id))
        )[0]?.itemizationExpectation,
      ).toBe("not_expected");
    },
  );

  it.each(["purchase", "financialTransaction"] as const)(
    "%s resolves source/vendor evidence while leaving explicit itemization policy unchanged",
    async (entity) => {
      const row = await insertWithShortcode(ctx.db, "vendor", {
        name: "Home Depot",
        itemizationExpectation: "not_expected",
      });
      const decisionPort = modelPicking("required:");
      const result = await suggest(
        {
          entity,
          basisMode: "provided",
          targets: ["itemizationExpectation"],
          basis: {
            vendorId: row.shortcode,
            merchant: "Home Depot",
            sourceCategory: "Home improvement",
            notes: "Fixture hardware purchase",
          },
        },
        decisionPort,
      );
      expect(result.suggestions.itemizationExpectation?.value).toBe("required");
      expect(decisionPort.mock.calls[0]![0].state).toContain("Home Depot");
      expect(
        (
          await getDb(ctx.db).select().from(vendor).where(eq(vendor.id, row.id))
        )[0]?.itemizationExpectation,
      ).toBe("not_expected");
    },
  );

  it("offers category product policy independently from itemization policy", async () => {
    const result = await suggest(
      {
        entity: "spendingCategory",
        basisMode: "provided",
        targets: ["productExpectation", "itemizationExpectation"],
        basis: { name: "Fixture durable tools" },
      },
      modelPicking("Durable goods", "not_expected:"),
    );
    expect(result.suggestions.productExpectation?.value).toBe("required");
    expect(result.suggestions.itemizationExpectation?.value).toBe(
      "not_expected",
    );
    expect(await getDb(ctx.db).select().from(spendingCategory)).toHaveLength(0);
  });
});
