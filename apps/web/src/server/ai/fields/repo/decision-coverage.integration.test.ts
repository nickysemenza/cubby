import { suggestFieldKeys } from "@cubby/schemas/entity-fields";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb } from "~/server/db/helpers/core";
import { product } from "~/server/db/schema";
import { answer } from "~/server/db/tables/field-provenance";

import { appendDecisions } from "./append-decisions";
import { readDecisionCoverage } from "./decision-coverage";
import { FIELD_RESEARCH_FEATURE } from "./field-answer";
import { recordScopeKey } from "./provenance-keys";

describe("readDecisionCoverage", () => {
  const ctx = withTestDb();
  const minute = 60_000;

  const seedProduct = (name: string) =>
    insertFieldsFixture(ctx.db, "product", { name });

  async function seedAnswer(
    subject: string,
    field: string,
    value: string | string[] | null,
    options: Partial<typeof answer.$inferInsert> = {},
  ) {
    const inputHash = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(answer)
      .values({
        inputHash,
        feature: FIELD_SUGGESTION_FEATURE.feature,
        producer: "model",
        promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
        output: {
          proposal:
            value === null
              ? null
              : { value, label: null, confidence: 0.9, runnerUp: null },
          outcome: value === null ? "none" : "pick",
        },
        field,
        recordKey: subject,
        ...options,
      });
    return inputHash;
  }

  async function coverage(key: string) {
    const row = (await readDecisionCoverage(ctx.db)).find(
      (candidate) => candidate.key === key,
    );
    if (!row) throw new Error(`No coverage for ${key}`);
    return row;
  }

  async function deleteProduct(id: typeof product.$inferSelect.id) {
    const deletedAt = new Date();
    const db = getDb(ctx.db);
    await db.update(product).set({ deletedAt }).where(eq(product.id, id));
    await db
      .update(entityIdentity)
      .set({ deletedAt })
      .where(eq(entityIdentity.id, id));
  }

  it("covers every catalog field in order, with no answers saved", async () => {
    await seedProduct("Synthetic lamp");
    const rows = await readDecisionCoverage(ctx.db);
    expect(rows.map((row) => row.key)).toEqual([...suggestFieldKeys]);
    expect(await coverage("product.brandId")).toEqual({
      key: "product.brandId",
      total: 1,
      suggested: 0,
      accepted: null,
      redundant: null,
      stale: 0,
      tbd: 1,
      abstained: 0,
    });
  });

  it("counts only the newest answer of each live record", async () => {
    const names = ["replaced", "outdated", "blank", "unasked", "deleted"];
    const [replaced, outdated, blank, unasked, deleted] = await Promise.all(
      names.map(async (name) => {
        const row = await seedProduct(`Synthetic ${name}`);
        return { id: row.id, subject: recordScopeKey("product", row.id) };
      }),
    );
    if (!replaced || !outdated || !blank || !unasked || !deleted)
      throw new Error("Missing synthetic products");
    const field = "categoryId";
    const older = new Date(Date.now() - minute);
    const picked = crypto.randomUUID();

    // An outdated abstention gave way to a current pick.
    await seedAnswer(replaced.subject, field, null, {
      promptVersion: "2025-01-01.0",
      createdAt: older,
    });
    await seedAnswer(replaced.subject, field, picked);
    // A current pick gave way to an abstention from another version.
    await seedAnswer(outdated.subject, field, picked, { createdAt: older });
    await seedAnswer(outdated.subject, field, null, {
      promptVersion: "2025-01-01.0",
    });
    await seedAnswer(blank.subject, field, " ");
    // Research and benchmarks are not this decision's saved answers.
    await seedAnswer(unasked.subject, field, picked, {
      feature: FIELD_RESEARCH_FEATURE,
    });
    await seedAnswer(unasked.subject, field, picked, {
      feature: "benchmark:field-suggestion",
    });
    await seedAnswer(deleted.subject, field, picked);
    await deleteProduct(deleted.id);

    expect(await coverage("product.categoryId")).toEqual({
      key: "product.categoryId",
      total: 4,
      suggested: 1,
      accepted: null,
      redundant: null,
      stale: 1,
      tbd: 1,
      abstained: 2,
    });
    expect(await coverage("product.brandId")).toMatchObject({
      suggested: 0,
      tbd: 4,
    });
  });

  it("reads an undecided placeholder as an abstention", async () => {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic vendor",
    });
    await seedAnswer(
      recordScopeKey("vendor", vendor.id),
      "spendingProfile",
      "unspecified",
    );
    expect(await coverage("vendor.spendingProfile")).toMatchObject({
      suggested: 0,
      abstained: 1,
    });
  });

  it("counts acceptance only while a decision in force names the answer", async () => {
    const field = "categoryId";
    const value = crypto.randomUUID();
    const seed = async (name: string) => {
      const row = await seedProduct(name);
      const subject = recordScopeKey("product", row.id);
      return {
        id: row.id,
        subject,
        hash: await seedAnswer(subject, field, value),
      };
    };
    const linked = await seed("Synthetic linked");
    const matching = await seed("Synthetic matching");
    const deleted = await seed("Synthetic deleted");
    const accept = (subject: string, proposalHash: string | null) =>
      appendDecisions(ctx.db, ctx.actor, [
        {
          channel: "assignment",
          kind: "set",
          subject,
          field,
          value,
          proposalHash,
        },
      ]);

    // The same value without a link, or with another record's, proves nothing.
    await accept(matching.subject, null);
    expect((await coverage("product.categoryId")).accepted).toBeNull();
    await accept(matching.subject, linked.hash);
    expect((await coverage("product.categoryId")).accepted).toBeNull();

    await accept(linked.subject, linked.hash);
    await accept(deleted.subject, deleted.hash);
    expect((await coverage("product.categoryId")).accepted).toBe(2);
    await deleteProduct(deleted.id);
    expect((await coverage("product.categoryId")).accepted).toBe(1);

    // Asking again keeps the acceptance; a later edit replaces it.
    await seedAnswer(linked.subject, field, null);
    expect((await coverage("product.categoryId")).accepted).toBe(1);
    await accept(linked.subject, null);
    expect((await coverage("product.categoryId")).accepted).toBeNull();
  });

  it("counts a best-guess answer as suggested, not abstained or accepted", async () => {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic corner market",
    });
    const guessedCategoryId = crypto.randomUUID();
    await seedAnswer(
      recordScopeKey("vendor", vendor.id),
      "defaultSpendingCategoryId",
      guessedCategoryId,
      {
        output: {
          proposal: {
            value: guessedCategoryId,
            label: "Groceries",
            confidence: 0.25,
            runnerUp: null,
          },
          outcome: "guess",
        },
      },
    );
    expect(await coverage("vendor.defaultSpendingCategoryId")).toMatchObject({
      suggested: 1,
      accepted: null,
      abstained: 0,
    });
  });
});
