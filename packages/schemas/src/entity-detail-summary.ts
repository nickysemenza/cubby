import { z } from "zod";
import { reportSlot } from "./entity-report-slots";

/**
 * The one client a summary slot or detail section is limited to; omitted, both
 * web and native render it.
 */
export const detailSurfacesSchema = z
  .tuple([z.enum(["web", "native"])])
  .optional();
export type DetailSurface = "web" | "native";

/** Whether a declared slot or section renders on `surface`. */
export const onDetailSurface = (
  item: { readonly surfaces?: readonly DetailSurface[] },
  surface: DetailSurface,
): boolean => item.surfaces === undefined || item.surfaces.includes(surface);

const identity = {
  id: z.string().min(1),
  title: z.string().min(1),
  surfaces: detailSurfacesSchema,
};

/**
 * Ordered detail cells shared by web and native, at most six: the record's
 * glance. The first four are the native glance. A field a slot shows is
 * omitted from later field sections.
 */
const detailSummarySlotSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...identity,
    kind: z.literal("fields"),
    fields: z.array(z.string().min(1)).length(1),
  }),
  z.strictObject({
    ...identity,
    kind: z.literal("records"),
    viewKey: z.string().min(1),
  }),
  z.strictObject({
    ...identity,
    kind: z.literal("report"),
    slot: reportSlot,
  }),
  z.strictObject({
    ...identity,
    kind: z.literal("chart"),
    viewKey: z.string().min(1),
  }),
]);
export type DetailSummarySlot = z.infer<typeof detailSummarySlotSchema>;
export const detailSummarySchema = z.array(detailSummarySlotSchema).max(6);

/**
 * Band anchors every record page draws (`#evidence`, `#relations`,
 * `#activity`). No declared section may take one of these ids.
 */
export const DETAIL_BAND_ANCHORS = [
  "evidence",
  "relations",
  "activity",
] as const;

/**
 * The detail read's `breadcrumb`: the records above this one, outermost
 * first, projected from the declared `hero.breadcrumb` field.
 */
export const detailBreadcrumbSchema = z.array(
  z.strictObject({ entity: z.string(), id: z.string(), name: z.string() }),
);
export type DetailBreadcrumb = z.infer<typeof detailBreadcrumbSchema>;
