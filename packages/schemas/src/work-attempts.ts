import { z } from "zod";

import {
  expenseShortcode,
  productShortcode,
  purchaseShortcode,
  runShortcode,
  shipmentShortcode,
} from "./identifier-fields";
import { runStatus } from "./run-fields";

export const workAttemptsInput = z.strictObject({
  id: z.union([purchaseShortcode, shipmentShortcode, productShortcode]),
});

export const WORK_ATTEMPTS_LIMIT = 8;

export const workAttemptsOutput = z.strictObject({
  items: z
    .array(
      z.strictObject({
        runId: runShortcode,
        status: runStatus,
        at: z.iso.datetime(),
        step: z.string().min(1).max(80),
        chrome: z.string().max(160).nullable(),
        why: z.string().max(160).nullable(),
        outcome: z.string().max(160).nullable(),
        next: z.string().max(360).nullable(),
        nextAt: z.iso.datetime().nullable(),
      }),
    )
    .max(WORK_ATTEMPTS_LIMIT),
  more: z.boolean(),
  wholeFoods: z
    .array(
      z.strictObject({
        purchaseShortcode,
        expenseShortcode,
        status: z.enum(["authorized", "held"]),
        message: z.string().max(180),
        missingProof: z.string().max(100).nullable(),
      }),
    )
    .max(12)
    .optional(),
});

export type WorkAttemptsOutput = z.output<typeof workAttemptsOutput>;
