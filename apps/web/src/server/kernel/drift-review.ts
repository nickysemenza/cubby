/**
 * The reviewed-drift contract a member approves (ADR 0029 section 8): the
 * exact proposal a preview showed and the default approval limits. Drift
 * itself loads only when a preview or approval runs.
 */
import { z } from "zod";

export const reviewedDrift = z.strictObject({
  scope: z.strictObject({ kind: z.string(), key: z.string() }),
  proposalHash: z.string(),
  inputsHash: z.string(),
  rules: z.string(),
  /** The public record the preview showed, so a retired proposal stays identifiable. */
  record: z.string().nullable(),
});
export type ReviewedDrift = z.infer<typeof reviewedDrift>;

/** Default per-request ceiling so class-wide drift approvals finish within Worker HTTP timeouts. */
export const DEFAULT_APPROVE_DRIFT_LIMIT = 50;
/** Default wall-clock budget (ms) for one `approveReviewedDrift` call; at least one chunk always runs. */
export const DEFAULT_APPROVE_DRIFT_BUDGET_MS = 8_000;
