import { z } from "zod";

import { plainDate } from "./base-entity";
import {
  runShortcode,
  vendorShortcode,
  vendorAccountShortcode,
} from "./identifier-fields";

export const controlledMailDateRange = z.strictObject({
  from: plainDate.optional(),
  to: plainDate.optional(),
});

/** Bounds one request's union query, which the match preview sends to Gmail whole. */
export const CONTROLLED_MAIL_MAX_VENDORS = 20;

export const controlledMailImportInput = controlledMailDateRange
  .extend({
    mailboxId: z.string().min(1),
    vendorId: vendorShortcode.optional(),
    /** Several Vendors share one search pass; each import stays with one of them. */
    vendorIds: z
      .array(vendorShortcode)
      .min(1)
      .max(CONTROLLED_MAIL_MAX_VENDORS)
      .optional(),
    vendorAccountId: vendorAccountShortcode.optional(),
  })
  .refine(
    (input) =>
      Boolean(input.vendorId || input.vendorIds || input.vendorAccountId),
    "Choose a Vendor or VendorAccount.",
  )
  .refine((input) => !(input.vendorId && input.vendorIds), {
    message: "Pass vendorId or vendorIds, not both.",
    path: ["vendorIds"],
  })
  .refine(
    (input) =>
      !input.vendorAccountId || new Set(input.vendorIds ?? []).size <= 1,
    {
      message:
        "A VendorAccount belongs to one Vendor. Choose only that Vendor.",
      path: ["vendorAccountId"],
    },
  )
  .refine((input) => !input.from || !input.to || input.from <= input.to, {
    message: "The start date must be on or before the end date.",
    path: ["to"],
  });
export type ControlledMailImportInput = z.infer<
  typeof controlledMailImportInput
>;

export const mailMatchPreview = z.object({
  query: z.string(),
  matchedMessages: z.number().int().nonnegative().nullable(),
  approximate: z.boolean(),
  checkedAt: z.iso.datetime(),
});
export type MailMatchPreview = z.infer<typeof mailMatchPreview>;

export const controlledMailImportOutput = z.object({
  run: runShortcode,
  state: z.enum(["queued", "running"]),
});
export type ControlledMailImportOutput = z.infer<
  typeof controlledMailImportOutput
>;
