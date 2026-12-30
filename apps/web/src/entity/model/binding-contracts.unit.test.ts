import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { entityUnion, WHOLE_UNION } from "./binding-contracts";

const setup = (mode: "byEntity" | typeof WHOLE_UNION) => {
  const built: string[] = [];
  const variants = {
    alpha: z.strictObject({ size: z.number() }),
    beta: z.strictObject({ label: z.string().default("none") }),
  };
  const schema = entityUnion(
    "create",
    ["alpha", "beta"],
    (entity: keyof typeof variants) => {
      built.push(entity);
      return z.strictObject({
        action: z.literal("create"),
        entity: z.literal(entity),
        data: variants[entity],
      });
    },
    mode,
  );
  return { built, schema };
};

describe("entityUnion", () => {
  it("builds only the entity a command names", () => {
    const { built, schema } = setup("byEntity");
    expect(
      schema.parse({ action: "create", entity: "beta", data: {} }),
    ).toEqual({ action: "create", entity: "beta", data: { label: "none" } });
    expect(built).toEqual(["beta"]);
  });

  it.each([
    { action: "create", entity: "alpha", data: { size: "1" } },
    { action: "create", entity: "alpha", data: { size: 1, extra: true } },
    { action: "update", entity: "alpha", data: { size: 1 } },
    { action: "create", entity: "gamma", data: {} },
    { action: "create" },
    null,
  ])("refuses %j with the whole union's issues", (value) => {
    expect(setup("byEntity").schema.safeParse(value).error?.issues).toEqual(
      setup(WHOLE_UNION).schema.safeParse(value).error?.issues,
    );
  });

  it("lets an outer union discriminate by action before any variant exists", () => {
    const { built, schema } = setup("byEntity");
    const outer = z.discriminatedUnion("action", [
      // SAFETY: the union presets the discriminator values an outer one reads.
      schema as unknown as z.ZodObject,
      z.object({ action: z.literal("delete") }),
    ]);
    expect(outer.parse({ action: "delete" })).toEqual({ action: "delete" });
    expect(built).toEqual([]);
  });
});
