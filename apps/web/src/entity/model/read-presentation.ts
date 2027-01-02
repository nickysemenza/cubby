import { paginatedMetaSchema } from "@cubby/schemas/pagination";
import { PAGE_SURFACES } from "@cubby/schemas/record-page";
import {
  progressPresentation,
  recordStatePresentation,
} from "@cubby/schemas/record-state";
import { z } from "zod";

export const presentationRequestSchema = z.object({
  version: z.literal(1),
  surface: z.enum(PAGE_SURFACES),
});
export type PresentationRequest = z.infer<typeof presentationRequestSchema>;

const sectionPresentationSchema = z.object({
  id: z.string(),
  place: z.enum(["main", "side", "tab", "record"]),
  folded: z.boolean(),
  keepWhenEmpty: z.boolean(),
  emptyActions: z.array(z.string()),
});

export const detailPresentationSchema = presentationRequestSchema.extend({
  actions: z.array(z.string()),
  sections: z.array(sectionPresentationSchema),
  editor: z
    .object({ intents: z.record(z.string(), z.array(z.string())) })
    .optional(),
  revision: z.string().optional(),
  /** Server-computed record state badge (label, tone, role, trailing, jobs). */
  recordState: recordStatePresentation.nullable().optional(),
  /** Server-computed record progress track and label when declared. */
  recordProgress: progressPresentation.nullable().optional(),
});
export type DetailPresentation = z.infer<typeof detailPresentationSchema>;

export const listInlineEditSchema = z.object({
  fields: z.array(z.string()),
  revision: z.string().optional(),
});

/** The editors whose saves compare an opening revision under the write lock. */
const revisionEditors = new Set([
  "price",
  "purchase",
  "shipment",
  "device",
  "wishlistItem",
]);
export function hasEditorRevision(entity: string): boolean {
  return revisionEditors.has(entity);
}

const listPresentationSchema = presentationRequestSchema.extend({
  columns: z.array(z.string()),
  hiddenColumns: z.array(z.string()),
  mobile: z.object({
    title: z.array(z.string()),
    subtitle: z.array(z.string()),
    meta: z.array(z.string()),
    trailing: z.array(z.string()),
  }),
  actions: z.array(z.string()),
  createFields: z.array(z.string()).optional(),
  /** Per-row server-computed record states keyed by row shortcode/id when declared. */
  recordStates: z.record(z.string(), recordStatePresentation).optional(),
});
export type ListPresentation = z.infer<typeof listPresentationSchema>;

export const entityListMetaSchema = paginatedMetaSchema.extend({
  presentation: listPresentationSchema.optional(),
});
