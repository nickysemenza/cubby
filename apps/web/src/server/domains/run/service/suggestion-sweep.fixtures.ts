import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  type VendorId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import { taxonomyId } from "tooling/product-category-fixtures";
import type { TestDbContext } from "tooling/test-setup";

import type { Database } from "~/server/db";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

type Ctx = Pick<TestDbContext, "db" | "actor">;

export const kernelCtx = (ctx: Ctx) =>
  entityKernelContextSchema.parse(
    createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
  );

/** Provider seam shared by the existing review journeys. */

export async function recordId<E extends ShortcodeEntity>(
  db: Database,
  shortcode: string,
  entity: E,
) {
  const id = await resolveLiveShortcode(db, shortcode, entity);
  if (!id) throw new Error(`Synthetic ${entity} record is missing`);
  return id;
}

/** The review queue filters by a Run's public shortcode. */

export const productFixture = (
  ctx: Ctx,
  name: string,
  input: {
    brandId?: VendorId | VendorShortcode | null;
    model?: ReturnType<typeof makeProductInput>["model"];
    notes?: string;
    categoryId?: ReturnType<typeof taxonomyId>;
  } = {},
) =>
  createProductFixture(ctx.db, makeProductInput({ name, ...input }), ctx.actor);
