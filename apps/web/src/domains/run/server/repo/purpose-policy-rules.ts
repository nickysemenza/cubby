import type { RunPurpose } from "@cubby/schemas/run-fields";

/** Domain writer contracts, independent of the caller's tool catalog. */
export type RunCapability =
  | "prepare"
  | "commit_purchase_import"
  | "photo_commit"
  | "itemize_purchase"
  | "save_order_page"
  | "link_products"
  | "save_product_cover";

/**
 * Everything generic Run code needs to know about one purpose. Code outside
 * the owning domain reads these fields instead of comparing purpose literals.
 */
type RunPurposePolicy = {
  /** What a Run of this purpose may write; approval never widens it. */
  readonly capabilities: ReadonlySet<RunCapability>;
  /**
   * Who may pause, cancel, retry or restart it: only the member it belongs
   * to, or any household member (a shared photo Run).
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
  control: "owner",
  mailSources: null,
  successorKeepsParent: false,
};

const RUN_PURPOSE_POLICY = {
  mail_import: {
    capabilities: new Set(["prepare", "commit_purchase_import"]),
    control: "owner",
    mailSources: "admitted",
    successorKeepsParent: true,
  },
  photo_inventory: {
    capabilities: new Set(["photo_commit"]),
    control: "household",
    mailSources: null,
    successorKeepsParent: false,
  },
  // Its direct writes. Everything else a repair changes goes through a proposal.
  purchase_repair: {
    capabilities: new Set([
      "itemize_purchase",
      "save_order_page",
      "link_products",
      "save_product_cover",
    ]),
    control: "owner",
    mailSources: null,
    successorKeepsParent: false,
  },
  // A member's own import (a receipt, an order Email, a vendor export).
  file_import: {
    capabilities: new Set(["prepare", "commit_purchase_import"]),
    control: "owner",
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
  product_enrichment: authorizesNothing,
  agent_work: authorizesNothing,
  member_session: authorizesNothing,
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
