import { z } from "zod";

import { entityIdSchema, runShortcode } from "./identifier-fields";

/** Stored source kinds; `browser_order` is retired and only read. */
export const importSourceKind = z.enum([
  "browser_order",
  "mail_message",
  "mail_attachment",
  "receipt_photo",
  "vendor_export",
]);

export const importSourceIdentity = z.object({
  kind: importSourceKind,
  externalKey: z.string().trim().min(1).max(512),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
});

export const importOperationId = z.string().trim().min(1).max(200);
export const importItemOperationId = z.string().trim().min(1).max(200);

/**
 * Stable execution identity is deliberately separate from the payload hash.
 * Reusing an operation id with changed arguments is a fenced conflict, while
 * retrying it verbatim returns the original ledger result.
 */
export const purchaseImportRunExecution = z
  .object({
    // The private run id: it is what the delegation token and agent instance
    // carry, so the public code can change without touching agent state.
    runId: entityIdSchema("run").optional(),
    // A member names the Run its own preparation returned. A member's
    // preparation without either opens a new import Run.
    run: runShortcode.optional(),
    operationId: importOperationId,
    itemOperationIds: z.array(importItemOperationId).min(1).max(50).optional(),
    /**
     * The coordinator dispatch generation this call belongs to. Stamped by
     * the agent host, signed into the run-bound delegation, and overwritten
     * from that signature server-side; any other caller's value is dropped.
     */
    /** A script may narrow a write to the claim and deadline at its start. */
    script: z
      .strictObject({ claim: z.uuid(), deadline: z.number().int().positive() })
      .optional(),
    generation: z.string().min(1).max(200).optional(),
  })
  .refine((value) => !(value.runId && value.run), {
    message: "Name the import Run once: runId (agent) or run (member)",
    path: ["run"],
  });
export type PurchaseImportRunExecution = z.infer<
  typeof purchaseImportRunExecution
>;
