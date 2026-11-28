import { entityRefKey } from "@cubby/schemas/entity";
import { parseEntityRef, type ProductId } from "@cubby/schemas/identifiers";
import type {
  sweepRunInput,
  SweepFamilyScope,
} from "@cubby/schemas/run-fields";
import { z } from "zod";

import { readAutomaticAiStop } from "~/server/domains/run/repo/automatic-ai-stop";
import { widenQueuedScheduledSweep } from "~/server/domains/run/repo/run-step";
import { startSweep } from "~/server/domains/run/service/sweep";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { lookupShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** The product list filter's `ids` limit, which the Sweep's roster reads through. */
const SWEEP_PRODUCT_LIMIT = 500;

const categoryScope = (ids: readonly string[]): SweepFamilyScope[] => [
  {
    family: "field",
    scope: {
      targets: [
        {
          entity: "product",
          fields: ["categoryId"],
          filters: { ids: [...ids] },
        },
      ],
    },
  },
];

/** A queued category Sweep's input with `ids` added, or null when it is another Sweep or full. */
function withProducts(
  input: z.infer<typeof sweepRunInput>,
  ids: readonly string[],
) {
  const [entry] = input.families;
  if (input.families.length !== 1 || entry?.family !== "field") return null;
  const [target] = entry.scope.targets ?? [];
  const queued = z.array(z.string()).safeParse(target?.filters.ids).data;
  if (
    entry.scope.targets?.length !== 1 ||
    target?.entity !== "product" ||
    target.fields.join() !== "categoryId" ||
    !queued
  )
    return null;
  const merged = [...new Set([...queued, ...ids])];
  if (merged.length > SWEEP_PRODUCT_LIMIT) return null;
  return { ...input, families: categoryScope(merged) };
}

/**
 * Suggest categories for the Products an import commit just created, as a
 * `scheduled` field Sweep: import Runs grant no entity writes, and nobody
 * started this sweep. Products join their import's scheduled category Sweep
 * when no page has started it yet, so the import's later commits share it
 * (another import's Sweep spends under that import's grant); otherwise a new Sweep nests under the import Run and waits its turn
 * behind older scheduled Sweeps. Additions at the auto-apply threshold apply;
 * an applied category settles the Purchase's arrival prompt
 * (`suggestion-sweep.ts`). The household automatic-work stop prevents launch.
 */
export async function sweepImportedProductCategories(
  context: EntityKernelContext,
  productIds: readonly ProductId[],
): Promise<void> {
  if (productIds.length === 0) return;
  if (await readAutomaticAiStop(context.db)) return;
  const codes = await lookupShortcodes(
    context.db,
    productIds.map((id) => parseEntityRef("product", id)),
  );
  const ids = productIds.flatMap((id) => {
    const code = codes.get(entityRefKey("product", id));
    return code ? [code] : [];
  });
  if (ids.length === 0) return;
  if (
    await widenQueuedScheduledSweep(
      context.db,
      context.actorContext.runId ?? null,
      (input) => withProducts(input, ids),
    )
  )
    return;
  await startSweep(
    context.db,
    { ...context.actorContext, runId: null },
    {
      trigger: "scheduled",
      cause: "import_completed",
      ...(context.actorContext.runId
        ? { parentRunId: context.actorContext.runId }
        : {}),
      families: categoryScope(ids),
    },
  );
}
