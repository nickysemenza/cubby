import { z } from "zod";

import { UI_CATALOG_LAYERS, type UiCatalogLayer } from "./catalog";

const layerIds = UI_CATALOG_LAYERS.map((layer) => layer.id);

/** `all` draws every layer on one long page; `audit` is the completeness table alone. */
const UI_CATALOG_VIEWS = ["all", ...layerIds, "audit"] as const;
export type UiCatalogView = "all" | UiCatalogLayer | "audit";

// `?stress=1` and `?stress=true` both arrive; anything else reads as off.
const flag = z
  .union([z.boolean(), z.literal(1), z.literal("1"), z.literal("true")])
  .transform((value) => (value === false ? undefined : true))
  .optional()
  .catch(undefined);

/** Every control's default stays off the URL. */
export const uiCatalogSearchSchema = z.object({
  layer: z.enum(UI_CATALOG_VIEWS).optional().catch(undefined),
  theme: z.enum(["app", "light", "dark", "split"]).optional().catch(undefined),
  density: z.enum(["comfortable", "dense"]).optional().catch(undefined),
  width: z.enum(["full", "inspector", "phone"]).optional().catch(undefined),
  stress: flag,
  motion: z.enum(["normal", "reduced"]).optional().catch(undefined),
  q: z.string().max(200).optional().catch(undefined),
  capture: flag,
});

export type UiCatalogSearch = z.output<typeof uiCatalogSearchSchema>;
