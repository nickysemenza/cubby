import { z } from "zod";

const count = z.number().int().nonnegative();
const flowCounts = z.object({
  arrived: count,
  resolved: count.nullable(),
});

export const workFlow = z.object({
  observedAt: z.iso.datetime(),
  timeZone: z.string(),
  buckets: z.array(
    z.object({
      day: z.iso.date(),
      start: z.iso.datetime(),
      end: z.iso.datetime(),
      routineStart: z.iso.datetime(),
      routineEnd: z.iso.datetime(),
    }),
  ),
  coverage: z.object({
    needs_you: z.string(),
    background: z.string(),
  }),
  rows: z.array(
    z.object({
      population: z.enum(["needs_you", "background"]),
      source: z.enum(["gap", "scope", "pass", "ask"]),
      producer: z.string(),
      cause: z.string(),
      day: z.iso.date(),
      coverage: z.string(),
      daily: flowCounts,
      routine: flowCounts,
    }),
  ),
  partial: z.boolean(),
});
