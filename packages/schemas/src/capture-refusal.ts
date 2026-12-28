import { z } from "zod";

/** Why capture did not write. The detail describes what prevented the write. */
export const captureRefusal = z.enum([
  "stopped",
  "source_unusable",
  "wrong_store",
  "account_conflict",
  "already_done",
  "claim_mismatch",
  "unclear_evidence",
  "wrong_target",
  "needs_member",
  "held",
  "unavailable",
]);
export type CaptureRefusal = z.infer<typeof captureRefusal>;
