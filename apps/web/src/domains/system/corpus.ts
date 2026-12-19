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
      source: z.enum(["synthetic", "production", "local"]).optional(),
    }),
  ),
});
export const captureExchange = z.object({
  request: z.record(z.string(), z.unknown()).nullable(),
  response: z.record(z.string(), z.unknown()).nullable(),
  seed: z.boolean().optional(),
  createdAt: z.string().optional(),
  completedAt: z.string().nullable().optional(),
});
export const corpusCase = z.object({
  id: corpusId,
  source: z.enum(["synthetic", "production", "local"]).optional(),
  exchange: captureExchange.optional(),
  observation: z
    .looseObject({ text: z.string(), finalUrl: z.string() })
    .nullable(),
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
  .pick({ tables: true, links: true })
  // A snapshot can retain a gallery larger than the live command payload.
  .extend({ images: z.array(browserCommandObservation.shape.images.element) })
  .partial();
