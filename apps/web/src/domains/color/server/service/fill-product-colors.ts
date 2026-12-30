import { colorShortcode } from "@cubby/schemas/color";
import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { z } from "zod";

import type {
  fillProductColorsInput,
  fillProductColorsOut,
} from "~/domains/color/color.contract";
import { colorRowsFor } from "~/domains/color/server/policy/resolve-color";
import { loadColorBook } from "~/domains/color/server/repo/color";
import { hasOwnColor } from "~/domains/color/server/repo/color-inputs";
import { fillTitleColor } from "~/domains/color/server/repo/product-color-write";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import {
  askTitleColor,
  colorPorts,
  createColor,
  loadColorProducts,
  planColors,
  type ColorPlan,
  type ColorPorts,
} from "~/server/ai/fields/color-names";
import type { Database } from "~/server/db";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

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
      const answer = asked.get(key) ?? ports.meaning(db, question, actor);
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
  const options = { actor, ports: askingOnce(ports), recreate: true };
  const deadline = Date.now() + ASK_FOR_MS;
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
        const color = titled?.color ?? item.color;
        const plans = await planColors(db, book, { ...item, color }, options);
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
        if (
          titled &&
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
        for (const [index, plan] of plans.entries()) {
          const { row, written } = await createColor(db, plan, actor);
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
    filledProductIds: dryRun
      ? []
      : products.flatMap(({ productId, proposedColor }) =>
          proposedColor === null ? [] : [productId],
        ),
  };
}
