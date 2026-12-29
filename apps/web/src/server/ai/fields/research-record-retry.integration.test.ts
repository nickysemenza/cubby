import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it, vi } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { answer } from "~/server/db/tables/field-provenance";

import { insertFieldsFixture } from "./fields.fixtures";
import { readResearchBasis, recordFieldResearch } from "./research-record";

const ctx = withTestDb();

it("resends a fill after the research answer committed and queue delivery failed", async () => {
  const vendor = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic research vendor",
  });
  const target = {
    entity: "vendor" as const,
    id: vendor.shortcode,
    field: "itemizationExpectation",
  };
  const { basis } = await readResearchBasis(ctx.db, target);
  const send = vi
    .fn(async (_message: unknown) => {})
    .mockRejectedValueOnce(new Error("Synthetic lost queue delivery"));
  const env = fromPartial<Env>({ BACKGROUND_QUEUE: { send } });
  const record = () =>
    withCfEnv(env, () =>
      recordFieldResearch(
        ctx.db,
        { ...ctx.actor, agentId: "synthetic-research-agent" },
        {
          ...target,
          basis,
          value: "required",
          confidence: 0.9,
          sources: [{ url: "https://example.test", note: "Synthetic source" }],
          model: "synthetic",
        },
        async () => {
          throw new Error("No notes were requested");
        },
      ),
    );

  await expect(record()).rejects.toThrow("Synthetic lost queue delivery");
  await expect(record()).resolves.toEqual({ status: "already_answered" });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind: "field_fill", recordId: vendor.id }),
    undefined,
  );
  expect(
    await repositoryQueries(ctx.db)
      .select({ inputHash: answer.inputHash })
      .from(answer)
      .where(eq(answer.recordKey, `vendor:${vendor.id}`)),
  ).toHaveLength(1);
});

it("refuses research for photo-owned garment fields before issuing a basis", async () => {
  const product = await insertFieldsFixture(ctx.db, "product", {
    name: "Synthetic garment",
  });
  await expect(
    readResearchBasis(ctx.db, {
      entity: "product",
      id: product.shortcode,
      field: "garmentType",
    }),
  ).rejects.toThrow("from garment photos");
});
