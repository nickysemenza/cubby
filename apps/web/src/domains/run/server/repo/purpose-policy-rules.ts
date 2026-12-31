import { PURCHASE_REPAIR_WRITES } from "@cubby/schemas/import-run-agent";
import type { RunPurpose } from "@cubby/schemas/run-fields";

/** Domain writer contracts, independent of the caller's tool catalog. */
export type RunCapability =
  | "prepare"
  | "commit_purchase_import"
  | "photo_commit"
  | (typeof PURCHASE_REPAIR_WRITES)[number];

/**
 * Everything generic Run code needs to know about one purpose. Code outside
 * the owning domain reads these fields instead of comparing purpose literals.
 */
type RunPurposePolicy = {
  /** What a Run of this purpose may write; approval never widens it. */
  readonly capabilities: ReadonlySet<RunCapability>;
  /**
   * Who may pause, cancel, retry or restart it (ADR 0044). `household`: any
   * direct member; the Run keeps executing as the member it started for.
   * `owner`: only the member it belongs to, because it works inside something
   * only they hold: their signed-in Chrome or their own session.
   */
  readonly control: "owner" | "household";
  /**
   * Which retained Emails its import and shipment writers may read: only the
   * sources it admitted, any of its owner's retained mail, or none.
   */
  readonly mailSources: "admitted" | "owner" | null;
  /** A retry or restart successor stays under the same parent Run. */
  readonly successorKeepsParent: boolean;
};

const authorizesNothing: RunPurposePolicy = {
  capabilities: new Set(),
  control: "household",
  mailSources: null,
  successorKeepsParent: false,
};

const RUN_PURPOSE_POLICY = {
  mail_import: {
    capabilities: new Set(["prepare", "commit_purchase_import"]),
    control: "household",
    mailSources: "admitted",
    successorKeepsParent: true,
  },
  photo_inventory: {
    capabilities: new Set(["photo_commit"]),
    control: "household",
    mailSources: null,
    successorKeepsParent: false,
  },
  // Resuming or repeating a repair drives its member's signed-in Chrome.
  purchase_repair: {
    capabilities: new Set(PURCHASE_REPAIR_WRITES),
    control: "owner",
    mailSources: null,
    successorKeepsParent: false,
  },
  // A member's own import (a receipt, an order Email, a vendor export).
  file_import: {
    capabilities: new Set(["prepare", "commit_purchase_import"]),
    control: "household",
    mailSources: "owner",
    successorKeepsParent: false,
  },
  shop_sync: {
    ...authorizesNothing,
    capabilities: new Set(["prepare", "commit_purchase_import"]),
  },
  // Retired purposes (ADR 0010) keep readable history and authorize nothing.
  account_sync: authorizesNothing,
  purchase_validation: authorizesNothing,
  agent_work: authorizesNothing,
  // One member's session holds these records and its private Pi conversation.
  member_session: { ...authorizesNothing, control: "owner" },
  // Capture owns deterministic Product visits in its member's Chrome and does
  // not use Pi authority.
  product_enrichment: { ...authorizesNothing, control: "owner" },
  // Runs that only group AI work never authorize purchase-agent writes.
  ai_refresh: authorizesNothing,
  ai_suggest: authorizesNothing,
  background: authorizesNothing,
  mail_search: authorizesNothing,
  mail_discovery: authorizesNothing,
  mail_reclassify: authorizesNothing,
  connection_discovery: authorizesNothing,
  maintenance: authorizesNothing,
  derived_refresh: authorizesNothing,
  sweep: authorizesNothing,
} satisfies Record<RunPurpose, RunPurposePolicy>;

export const runPurposePolicy = (purpose: RunPurpose): RunPurposePolicy =>
  RUN_PURPOSE_POLICY[purpose];

export function runHasCapability(
  purpose: RunPurpose,
  capability: RunCapability,
): boolean {
  return runPurposePolicy(purpose).capabilities.has(capability);
}

export function assertRunCapability(
  purpose: RunPurpose,
  capability: RunCapability,
): void {
  if (runHasCapability(purpose, capability)) return;
  throw new Error(
    `Import run purpose ${purpose} forbids ${capability}; this cannot be overridden by approval`,
  );
}
