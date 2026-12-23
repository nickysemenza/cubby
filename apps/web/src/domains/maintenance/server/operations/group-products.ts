import type { ActorContext } from "@cubby/schemas/context";
import {
  groupProductsInputSchema,
  groupProductsOutSchema,
  undoProductGroupsInputSchema,
  undoProductGroupsOutSchema,
  type GroupProductsOut,
  type UndoProductGroupsOut,
} from "@cubby/schemas/product-group";

import type { GroupInput } from "~/domains/product/server/repo/product-groups";
import { undoProductGroupRun } from "~/domains/product/server/repo/product-groups";
import {
  productGroupPorts,
  regroupProducts,
} from "~/domains/product/server/service/product-groups";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import type { Database } from "~/server/db";
import {
  lookupEntityReferences,
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

const named = ({
  shortcode,
  name,
}: Pick<GroupInput, "shortcode" | "name">) => ({
  id: shortcode,
  name,
});

/** Operator regrouping of the catalog, one bounded and undoable page per call. */
export async function groupProducts(
  db: Database,
  actor: ActorContext,
  rawInput: unknown,
  ports = productGroupPorts,
): Promise<GroupProductsOut> {
  requireMemberControl(actor);
  const input = groupProductsInputSchema.parse(rawInput);
  const page = await regroupProducts(
    db,
    actor,
    {
      dryRun: input.dryRun,
      batchSize: input.batchSize,
      brandIds:
        input.brandIds &&
        (await resolveAllOrThrow(db, "vendor", input.brandIds)),
      productIds:
        input.productIds &&
        (await resolveAllOrThrow(db, "product", input.productIds)),
      afterBrandId: input.afterBrandId
        ? await resolveOrThrow(db, "vendor", input.afterBrandId)
        : undefined,
    },
    ports,
  );
  const nextAfterBrand =
    page.nextAfterBrandId &&
    (await lookupEntityReferences(db, "vendor", [page.nextAfterBrandId])).get(
      page.nextAfterBrandId,
    );
  const run =
    page.runId &&
    (await lookupEntityReferences(db, "run", [page.runId])).get(page.runId);
  return groupProductsOutSchema.parse({
    dryRun: input.dryRun,
    runId: run ? run.id : null,
    scanned: page.scanned,
    changed: page.changed,
    groups: page.groups.map(({ brand, members }) => ({
      brand,
      members: members.map(({ row, groupKey, facts }) => ({
        ...named(row),
        facts,
        already: row.entry?.groupKey === groupKey,
      })),
    })),
    ungrouped: page.ungrouped.map(named),
    failures: page.failures.map(({ rows, message }) => ({
      productIds: rows.map((row) => row.shortcode),
      message,
    })),
    remaining: page.remaining,
    nextAfterBrandId: nextAfterBrand ? nextAfterBrand.id : null,
  });
}

export async function undoProductGroups(
  db: Database,
  actor: ActorContext,
  rawInput: unknown,
): Promise<UndoProductGroupsOut> {
  requireMemberControl(actor);
  const { runId, dryRun } = undoProductGroupsInputSchema.parse(rawInput);
  const { restored, skipped } = await undoProductGroupRun(
    db,
    actor,
    await resolveOrThrow(db, "run", runId),
    dryRun,
  );
  return undoProductGroupsOutSchema.parse({
    dryRun,
    restored: restored.map(named),
    skipped: skipped.map((item) => ({ ...named(item), reason: item.reason })),
  });
}
