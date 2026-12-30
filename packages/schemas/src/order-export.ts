import { z } from "zod";

import {
  emailShortcode,
  financialTransactionShortcode,
  purchaseShortcode,
  runShortcode,
  sha256HexSchema,
  vendorShortcode,
} from "./identifier-fields";
import { currencyCode } from "./money";

const ORDER_EXPORT_MAX_MB = 2;
export const ORDER_EXPORT_MAX_BYTES = ORDER_EXPORT_MAX_MB * 1_000_000;
export const ORDER_EXPORT_MAX_LABEL = `${ORDER_EXPORT_MAX_MB} MB`;
export const ORDER_EXPORT_PAGE_SIZE = 20;

export const orderExportInput = z.strictObject({
  csv: z.string().min(1).max(ORDER_EXPORT_MAX_BYTES),
  vendorId: vendorShortcode.optional(),
  page: z.number().int().nonnegative().max(1_000),
});

const orderExportAmount = z.object({
  label: z.string(),
  minor: z.number().int(),
  currency: currencyCode,
});

const orderExportRow = z.object({
  key: z.string(),
  row: z.number().int().positive(),
  reference: z.string().nullable(),
  date: z.string().nullable(),
  description: z.string(),
  status: z.enum([
    "matched",
    "duplicate",
    "adjustment",
    "unmatched",
    "conflict",
    "held",
  ]),
  detail: z.string().nullable(),
  purchaseId: purchaseShortcode.nullable(),
  possibleShipmentCharges: z.array(financialTransactionShortcode).optional(),
  selectable: z.boolean(),
  targetFingerprint: sha256HexSchema.nullable(),
  amounts: z.array(orderExportAmount),
  items: z.array(
    z.object({
      title: z.string(),
      quantity: z.number().int().positive().nullable(),
      amount: orderExportAmount.nullable(),
    }),
  ),
});

export const orderExportPreviewOut = z.object({
  provider: z.enum(["amazon", "ebay"]),
  page: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  fingerprint: sha256HexSchema,
  rows: z.array(orderExportRow).max(ORDER_EXPORT_PAGE_SIZE),
});

export const orderExportCommitInput = orderExportInput.extend({
  fingerprint: sha256HexSchema,
  selected: z
    .array(
      z.object({
        key: z.string().min(1).max(200),
        targetFingerprint: sha256HexSchema.nullable(),
      }),
    )
    .min(1)
    .max(ORDER_EXPORT_PAGE_SIZE)
    .refine(
      (items) => new Set(items.map(({ key }) => key)).size === items.length,
      "Select each row once.",
    ),
});

export const orderExportCommitOut = z.object({
  runId: runShortcode,
  items: z.array(
    z.object({
      key: z.string(),
      outcome: z.enum([
        "created",
        "updated",
        "replayed",
        "waiting",
        "conflict",
        "retained",
      ]),
      purchaseId: purchaseShortcode.nullable(),
      findingCount: z.number().int().nonnegative(),
    }),
  ),
});

export type OrderExportInput = z.infer<typeof orderExportInput>;
export type OrderExportCommitInput = z.infer<typeof orderExportCommitInput>;
export type OrderExportPreview = z.infer<typeof orderExportPreviewOut>;
export type OrderExportRow = z.infer<typeof orderExportRow>;
export type OrderExportAmount = z.infer<typeof orderExportAmount>;

export const settlementNoticePreviewInput = z.strictObject({
  emailId: emailShortcode,
});
export const settlementNoticePreviewOut = z.object({
  status: z.enum(["unsupported", "ready", "review"]),
  kind: z.enum(["payment", "refund", "payout"]).nullable(),
  reference: z.string().nullable(),
  amounts: z.array(orderExportAmount),
  reason: z.string().nullable(),
});
