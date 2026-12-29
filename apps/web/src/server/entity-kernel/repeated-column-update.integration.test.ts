import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { product } from "~/server/db/schema";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { entityKernelContextSchema } from "./adapter";
import { executeEntityUpdates } from "./execute";

describe("repeated column updates", () => {
  const ctx = withTestDb();

  it.each([true, false])(
    "applies A, B, A in order with the first patch on the same product: %s",
    async (sameProduct) => {
      const queue = captureBackgroundQueue();
      try {
        const { id, entityId } = await createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name: "Synthetic repeated update", model: null }),
          ctx.actor,
        );
        const firstId = sameProduct
          ? id
          : (
              await createProductIdentityFixture(
                ctx.db,
                makeProductInput({
                  name: "Synthetic distinct update",
                  model: null,
                }),
                ctx.actor,
              )
            ).id;
        const context = entityKernelContextSchema.parse(
          createTestRequestContext(ctx.db, {
            auth: { userId: ctx.actor.userId },
          }),
        );
        const outcomes = await executeEntityUpdates(
          context,
          ["Alpha", "Beta", "Alpha"].map((model, index) => ({
            action: "update",
            entity: "product",
            id: index === 0 ? firstId : id,
            data: { model },
          })),
          "reference",
        );
        expect(outcomes?.map(({ ok }) => ok)).toEqual([true, true, true]);
        const [saved] = await repositoryQueries(ctx.db)
          .select({ model: product.model })
          .from(product)
          .where(eq(product.id, entityId));
        expect(saved?.model).toBe("Alpha");
      } finally {
        queue.restore();
      }
    },
  );
});
