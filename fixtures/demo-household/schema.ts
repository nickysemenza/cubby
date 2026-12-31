import { readFile } from "node:fs/promises";
import { z } from "zod";

const name = z.string().trim().min(1);
const day = z.iso.date();
const mealSlot = z.enum(["breakfast", "lunch", "dinner"]);
const coordinate = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
const filename = z.string().regex(/^cubby-demo-[a-z0-9-]+\.jpg$/u);
const label = z.object({
  identifier: name,
  confidence: z.number().min(0).max(1),
});
const reason = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("elsewhere"), meters: z.int().nonnegative() }),
  z.object({ kind: z.literal("apart"), minutes: z.int() }),
  z.object({ kind: z.literal("otherMeal"), title: name }),
  z.object({
    kind: z.enum(["doubtful", "notFood", "screenshot", "inCubby", "unchecked"]),
  }),
]);

export const storySchema = z.object({
  household: name,
  visionRun: z.object({
    macOS: name,
    revision: z.int().positive(),
    thumbnailMaxPixels: z.int().positive(),
  }),
  home: coordinate.extend({ name, timeZone: name }),
  restaurants: z
    .array(coordinate.extend({ id: name, name, timeZone: name }))
    .min(1)
    .max(2),
  recipes: z.array(
    z.object({
      id: name,
      name,
      servings: z.int().positive(),
      ingredient: name,
      grams: z.number().positive(),
      instruction: name,
    }),
  ),
  meals: z.array(
    z.object({
      id: name,
      name,
      day,
      slot: mealSlot,
      recipe: name.optional(),
      restaurant: name.optional(),
      expected: z.object({
        picked: z.array(filename).nonempty(),
        leftOut: z.array(reason.and(z.object({ file: filename }))),
      }),
    }),
  ),
  charges: z.array(
    z.object({
      restaurant: name,
      postedOn: day,
      amount: z.number().positive(),
      currency: z.enum(["USD", "EUR"]),
      description: name,
    }),
  ),
  visits: z.array(
    z.object({
      restaurant: name,
      name,
      day,
      slot: mealSlot,
      amount: z.number().positive(),
      description: name,
    }),
  ),
  photos: z.array(
    z.object({
      file: filename,
      capturedAt: z.iso.datetime(),
      offset: z.string().regex(/^[+-](0[0-9]|1[0-4]):[0-5][0-9]$/u),
      gps: coordinate.nullable(),
      screenshot: z.boolean(),
      food: z.boolean(),
      labels: z.array(label),
      vision: z.object({
        food: z.boolean(),
        labels: z.array(label).nonempty(),
      }),
    }),
  ),
});

export const sourcesSchema = z.record(
  filename,
  z.object({
    title: name,
    author: name,
    source: z.union([
      z.url({ protocol: /^https$/u }),
      z.literal("Original fixture artwork"),
    ]),
    license: z.enum(["CC0-1.0", "Public domain"]),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
);

export const demoHouseholdDirectory = new URL("./", import.meta.url);

export async function readDemoHousehold() {
  return storySchema.parse(
    JSON.parse(
      await readFile(new URL("story.json", demoHouseholdDirectory), "utf8"),
    ),
  );
}
