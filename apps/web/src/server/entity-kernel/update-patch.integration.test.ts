/**
 * A kernel update is a patch: fields the command omits keep their stored
 * values, and only a write that changes something leaves an audit row and
 * moves `updatedAt`. Failure modes pinned here, for several entities whose
 * repositories assemble their update rows differently:
 *
 * - an omitted field is reset to its default or null by a later patch;
 * - a repeated identical patch, or an empty one, writes an audit row (or, for
 *   entities that already guarantee it, bumps `updatedAt`) as if it changed
 *   the record.
 */
import { and, eq, isNull } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { createDevice } from "~/domains/device/server/repo/device";
import { createRecipe } from "~/domains/recipe/server/repo/crud";
import { getDb } from "~/server/db/helpers/core";
import { auditLog } from "~/server/db/schema";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { updateThroughKernel } from "~/server/testing/entity-kernel";

type Patch = Record<string, string | number | boolean | null>;

const updatedItem = z.object({
  item: z.looseObject({ updatedAt: z.date() }),
});

describe("entity kernel update patch", () => {
  const ctx = withTestDb();

  const cases = [
    {
      entity: "vendor",
      create: () =>
        createRepoEntity(ctx, "vendor", { name: "Scalar patch vendor" }),
      seed: { notes: "Keep this note", website: "https://example.com" },
      patch: { name: "Renamed scalar vendor" },
      noopKeepsUpdatedAt: true,
    },
    {
      entity: "task",
      create: () =>
        createRepoEntity(ctx, "task", {
          trade: "other",
          name: "Scalar patch task",
        }),
      seed: { status: "in_progress" },
      patch: { name: "Renamed scalar task" },
      noopKeepsUpdatedAt: false,
    },
    {
      entity: "expense",
      create: () =>
        createRepoEntity(ctx, "expense", {
          trade: "plumbing",
          costType: "materials",
          name: "Scalar patch expense",
          cost: 42.5,
          date: "2026-01-15",
        }),
      seed: { notes: "Keep this note", url: "https://example.com/receipt" },
      patch: { name: "Renamed scalar expense" },
      noopKeepsUpdatedAt: false,
    },
    {
      entity: "device",
      create: () =>
        createDevice(
          ctx.db,
          {
            name: "Scalar patch tablet",
            platform: "ios",
            ledgerPartyId: null,
          },
          ctx.actor,
        ),
      seed: { name: "Scalar patch tablet v2" },
      patch: { name: "Renamed scalar tablet" },
      noopKeepsUpdatedAt: false,
    },
  ] as const satisfies ReadonlyArray<{
    entity: string;
    create: () => Promise<{ output: { id: string }; entityId: string }>;
    seed: Patch;
    patch: Patch;
    noopKeepsUpdatedAt: boolean;
  }>;

  // Only Vendor keeps `updatedAt` on a no-op patch today; Task, Expense and
  // Device still move it (without an audit row), so only the audit contract
  // is shared across them.
  it.each(cases)(
    "$entity preserves omitted fields and audits only actual changes",
    async ({ entity, create, seed, patch, noopKeepsUpdatedAt }) => {
      const { output, entityId } = await create();
      const update = (data: Patch) =>
        updateThroughKernel(ctx.db, ctx.actor, entity, output.id, data);
      const read = async () => {
        const table = SHORTCODE_TABLE[entity];
        const [item] = await getDb(ctx.db)
          .select()
          .from(table)
          .where(eq(table.id, entityId));
        return updatedItem.parse({ item }).item;
      };
      const updateAudits = () =>
        getDb(ctx.db)
          .select({ id: auditLog.id })
          .from(auditLog)
          .where(
            and(
              eq(auditLog.entityKind, entity),
              eq(auditLog.entityId, entityId),
              eq(auditLog.action, "update"),
              // The kernel audits the `fields` columns it applies on its own row.
              entity === "expense" ? undefined : isNull(auditLog.provenance),
            ),
          );

      await update(seed);
      const changed = await update(patch);
      expect(changed).toMatchObject({
        action: "update",
        item: { id: output.id, ...patch },
      });
      const changedItem = await read();
      expect(changedItem).toMatchObject({ ...seed, ...patch });
      await expect(updateAudits()).resolves.toHaveLength(2);

      // Repeating the same patch, or sending none, is not a change.
      const repeated = await update(patch);
      const empty = await update({});
      await expect(updateAudits()).resolves.toHaveLength(2);
      for (const unchanged of [repeated, empty]) {
        expect(unchanged).toMatchObject({
          action: "update",
          item: { id: output.id },
        });
        const item = await read();
        expect(item).toMatchObject({ ...seed, ...patch });
        // A case that keeps `updatedAt` must report the changing write's time.
        expect(
          noopKeepsUpdatedAt ? item.updatedAt : changedItem.updatedAt,
        ).toEqual(changedItem.updatedAt);
      }
    },
  );

  it("recipe meta updates read back split provenance and minute columns without false unapplied warnings", async () => {
    const created = await createRecipe(
      ctx.db,
      { name: "Meta receipt test recipe", sections: [] },
      ctx.actor,
    );

    const urlUpdate = await updateThroughKernel(
      ctx.db,
      ctx.actor,
      "recipe",
      created.id,
      { meta: { url: "https://example.com/recipes/soup" } },
    );
    expect(urlUpdate).toMatchObject({
      action: "update",
      appliedFields: ["meta"],
      item: {
        id: created.id,
        meta: { url: "https://example.com/recipes/soup" },
      },
    });
    expect("sideEffects" in urlUpdate && urlUpdate.sideEffects.warnings).toBe(
      undefined,
    );

    // Repeating the same partial meta payload should stay clean with no false warning.
    const repeatedUrl = await updateThroughKernel(
      ctx.db,
      ctx.actor,
      "recipe",
      created.id,
      { meta: { url: "https://example.com/recipes/soup" } },
    );
    expect(repeatedUrl).toMatchObject({
      action: "update",
      appliedFields: ["meta"],
    });
    expect(
      "sideEffects" in repeatedUrl && repeatedUrl.sideEffects.warnings,
    ).toBe(undefined);

    // Updating only promoted minute columns (stored outside the meta jsonb) also reflects cleanly.
    const minutesUpdate = await updateThroughKernel(
      ctx.db,
      ctx.actor,
      "recipe",
      created.id,
      {
        meta: {
          url: "https://example.com/recipes/soup",
          times: { activeMinutes: 15, totalMinutes: 45 },
        },
      },
    );
    expect(minutesUpdate).toMatchObject({
      action: "update",
      appliedFields: ["meta"],
      item: {
        id: created.id,
        meta: {
          url: "https://example.com/recipes/soup",
          times: { activeMinutes: 15, totalMinutes: 45 },
        },
      },
    });
    expect(
      "sideEffects" in minutesUpdate && minutesUpdate.sideEffects.warnings,
    ).toBe(undefined);
  });
});
