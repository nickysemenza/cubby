import { browserCommandObservation } from "@cubby/schemas/browser-repair";
import { z } from "zod";

export const corpusId = z.string().regex(/^[0-9a-f]{24}$/);
export const corpusIndex = z.object({
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  cases: z.array(
    z.object({
      id: corpusId,
      site: z.string(),
      title: z.string(),
      kind: z.string(),
      observedAt: z.string(),
      reviewed: z.boolean(),
      markup: z.boolean(),
    }),
  ),
});
export const corpusCase = z.object({
  id: corpusId,
  observation: z.looseObject({ text: z.string(), finalUrl: z.string() }),
  expected: z.record(z.string(), z.unknown()).nullable(),
  html: z.string().optional(),
  thumbnails: z
    .record(
      z.string(),
      z
        .string()
        .max(180000)
        .regex(/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/u),
    )
    .optional(),
});

export const corpusAssets = browserCommandObservation
  .pick({ tables: true, links: true, images: true })
  .partial();
