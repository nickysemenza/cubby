import { colorShortcode } from "@cubby/schemas/color";
import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { z } from "zod";

import type {
  fillProductColorsInput,
  fillProductColorsOut,
  undoColorFillInput,
  undoColorFillOut,
} from "~/domains/color/color.contract";
import { colorRowsFor } from "~/domains/color/server/policy/resolve-color";
import {
  loadColorBook,
  undoColorChange,
} from "~/domains/color/server/repo/color";
import { hasOwnColor } from "~/domains/color/server/repo/color-inputs";
import {
  fillTitleColor,
  undoTitleColor,
} from "~/domains/color/server/repo/product-color-write";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import {
  askTitleColor,
  colorPorts,
  createColor,
  loadColorProducts,
  planColors,
  shownColorText,
  type ColorPlan,
  type ColorPorts,
} from "~/server/ai/fields/color-names";
import type { Database } from "~/server/db";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

const MODEL_CONCURRENCY = 4;
/** One call stops asking after this; saved answers make the next one quick. */
const ASK_FOR_MS = 60_000;

type Output = z.output<typeof fillProductColorsOut>;
type Entry = Output["products"][number]["colors"][number];

/** Several products of a batch often share a name; ask about it once. */
function askingOnce(ports: ColorPorts): ColorPorts {
  const asked = new Map<string, ReturnType<ColorPorts["meaning"]>>();
  return {
    ...ports,
    meaning: (db, question, actor) => {
      const key = JSON.stringify([question.brand, question.name]);
      const existing = asked.get(key);
      if (existing) return existing;
      const answer = ports.meaning(db, question, actor).catch((error) => {
        if (asked.get(key) === answer) asked.delete(key);
        throw error;
      });
      asked.set(key, answer);
      return answer;
    },
  };
}

const planned = ({ brandId, values }: ColorPlan): Entry => ({
  id: null,
  action: "create",
  shared: brandId === null,
  ...values,
});

/**
 * Do for named products now what the background fill does as they change: read
 * a missing color from the name, and describe color names nobody has yet. A dry
 * run proposes and writes no product or color.
 */
export async function fillProductColors(
  db: Database,
  { productIds, dryRun }: z.output<typeof fillProductColorsInput>,
  actor: ActorContext,
  ports: ColorPorts = colorPorts,
): Promise<Output> {
  const ids = [...new Set(await resolveAllOrThrow(db, "product", productIds))];
  const [items, book] = await Promise.all([
    loadColorProducts(db, ids),
    loadColorBook(db),
  ]);
  const options = { actor, ports: askingOnce(ports) };
  const deadline = Date.now() + ASK_FOR_MS;
  const filled = new Set<string>();
  const products = await mapConcurrently(
    items,
    MODEL_CONCURRENCY,
    async (item): Promise<Output["products"][number]> => {
      const result: Output["products"][number] = {
        productId: parseShortcodeFor("product", item.shortcode),
        name: item.name,
        color: item.color,
        proposedColor: null,
        hasOwnColor: hasOwnColor(item),
        colors: [],
        error: null,
      };
      if (Date.now() > deadline)
        return { ...result, error: "Out of time. Run this product again." };
      try {
        const titled = await askTitleColor(db, book, item, options);
        const color = titled?.color ?? shownColorText(item);
        const { plans, left } = await planColors(
          db,
          book,
          { ...item, color },
          options,
        );
        result.error = left.join(" ") || null;
        result.proposedColor = titled?.color ?? null;
        const used = color
          ? colorRowsFor(book, item.brandId, color)[0]
          : undefined;
        result.colors = used
          ? [
              {
                id: colorShortcode.parse(used.shortcode),
                action: "use",
                shared: used.brandId === null,
                name: used.name,
                family: used.family,
                hex: used.hex,
                source: used.source,
              },
            ]
          : plans.map(planned);
        if (dryRun) return result;
        if (titled) {
          if (
            !(await fillTitleColor(
              db,
              item.id,
              { name: item.name, ...titled },
              actor,
            ))
          )
            return {
              ...result,
              proposedColor: null,
              colors: [],
              error: "The product changed. Nothing was written.",
            };
          filled.add(result.productId);
        }
        for (const [index, plan] of plans.entries()) {
          const saved = await createColor(db, plan, actor);
          if (!saved)
            return {
              ...result,
              error: `${plan.values.name} was deleted meanwhile, or the run was stopped.`,
            };
          const { row, written } = saved;
          result.colors[index] = {
            ...planned(plan),
            id: colorShortcode.parse(row.shortcode),
            action: written ? "create" : "use",
            name: row.name,
            family: row.family,
            hex: row.hex,
            source: row.source,
          };
        }
        return result;
      } catch (error) {
        return { ...result, error: getErrorMessage(error) };
      }
    },
  );
  return {
    dryRun,
    products,
    withOwnColor: products.filter((item) => item.hasOwnColor).length,
    createdColorIds: products.flatMap(({ colors }) =>
      colors.flatMap(({ id, action }) =>
        id && action === "create" ? [id] : [],
      ),
    ),
    filledProductIds: products.flatMap(({ productId }) =>
      filled.has(productId) ? [productId] : [],
    ),
  };
}

/**
 * Take back what a fill wrote, as if it never ran: a later one can write it
 * again. Whatever changed since is left alone and named.
 */
export async function undoColorFill(
  db: Database,
  { productIds, colorIds }: z.output<typeof undoColorFillInput>,
  actor: ActorContext,
): Promise<z.output<typeof undoColorFillOut>> {
  const undone: z.output<typeof undoColorFillOut>["undone"] = {
    productIds: [],
    colorIds: [],
  };
  const skipped: { id: string; reason: string }[] = [];
  const attempt = async <Id extends string>(
    ids: readonly Id[],
    done: Id[],
    undo: (id: Id) => Promise<string | null>,
  ) => {
    for (const id of new Set(ids)) {
      const reason = await undo(id).catch(getErrorMessage);
      if (reason === null) done.push(id);
      else skipped.push({ id, reason });
    }
  };
  await attempt(productIds, undone.productIds, async (id) =>
    undoTitleColor(db, await resolveOrThrow(db, "product", id), actor),
  );
  await attempt(colorIds, undone.colorIds, async (id) => {
    await undoColorChange(db, id, actor, { only: "fill" });
    return null;
  });
  return { undone, skipped };
}
