import {
  FAST_MODEL,
  QUALITY_MODEL,
  STANDARD_MODEL,
  type SupportedChatModel,
} from "@cubby/schemas/values/ai/models";
import { z } from "zod";

import { runEntityId } from "./identifier-fields";
import { runPurpose } from "./run-fields";

/** Purposes coordinated by the durable import-run agent. */
export const agentImportRunPurpose = runPurpose.extract([
  "mail_import",
  "photo_inventory",
  "purchase_repair",
]);
/** `Run.failureCode` of a Run paused because its member's agent permission is missing. */
export const AGENT_AUTHORIZATION_REQUIRED = "agent_authorization_required";
export const AGENT_AUTHORIZATION_WAIT = "Waiting for agent authorization";
export type AgentImportRunPurpose = z.infer<typeof agentImportRunPurpose>;

// These prefixes are persisted in Run.agentSessionId and the agent's Durable
// Object storage. Existing conversations must retain their original identity.
const instancePrefix = {
  mail_import: "import-run",
  photo_inventory: "photo-inventory",
  purchase_repair: "purchase-repair",
} satisfies Record<AgentImportRunPurpose, string>;
const validPrefixes = new Set<string>(Object.values(instancePrefix));

export function importRunAgentIdentity(
  runId: string,
  purpose: AgentImportRunPurpose,
): string {
  return `${instancePrefix[purpose]}:${runEntityId.parse(runId)}`;
}

/** Resolve only agent-owned instances; other observations are ignored. */
export function importRunIdFromAgentIdentity(
  instanceId: string | undefined,
): string | undefined {
  if (!instanceId) return undefined;
  const colon = instanceId.indexOf(":");
  if (colon < 0) return undefined;
  const prefix = instanceId.slice(0, colon);
  if (!validPrefixes.has(prefix)) return undefined;
  return runEntityId.safeParse(instanceId.slice(colon + 1)).data;
}

/** Host-owned import tools; each purpose selects its model-facing subset. */
const RUN_AGENT_TOOLS = [
  "claim_next_import_work",
  "stop_import_run_for_review",
] as const;
/** Mounted only while a purpose's escalation model differs from its primary. */
export const ESCALATE_TOOL = "escalate_import_work";
export const PURCHASE_REPAIR_READ_TOOL = "run_read";
export const PURCHASE_REPAIR_CONTEXT_ACTION = "repair_context";
export const PURCHASE_REPAIR_PRODUCTS_ACTION = "repair_products";
export const PURCHASE_REPAIR_RECEIPT_ACTION = "repair_receipt";
export const PURCHASE_REPAIR_IMAGE_ACTION = "repair_image";
export const PURCHASE_REPAIR_SHOP_ACTION = "repair_shop";
export const INVESTIGATION_MAIL_SEARCH = "investigation_mail_search";
export const INVESTIGATION_MAIL_ACQUIRE = "investigation_mail_acquire";
export const PURCHASE_REPAIR_READ_ACTIONS = new Set<string>([
  PURCHASE_REPAIR_CONTEXT_ACTION,
  PURCHASE_REPAIR_PRODUCTS_ACTION,
  PURCHASE_REPAIR_RECEIPT_ACTION,
  PURCHASE_REPAIR_IMAGE_ACTION,
  PURCHASE_REPAIR_SHOP_ACTION,
]);
export const PRIVATE_REPAIR_READ_ACTIONS = new Set([
  ...PURCHASE_REPAIR_READ_ACTIONS,
  INVESTIGATION_MAIL_SEARCH,
]);
/** Every write a private repair Run may make, beside its scoped reads. Its
 * catalog, client, gate and Run policy all read this one list. */
export const PURCHASE_REPAIR_WRITE_TOOL = "run";
export const PURCHASE_REPAIR_WRITES = [
  "itemize_purchase",
  "fill_from_billing",
  "save_order_page",
  "link_products",
  "save_product_cover",
] as const;
export const PRIVATE_REPAIR_WRITES = [
  ...PURCHASE_REPAIR_WRITES,
  INVESTIGATION_MAIL_ACQUIRE,
] as const;
/** Hosted web search for Vendor and Product identity, capped per Email. */
const RESEARCH_WEB_TOOL = "research_web";
export type ImportRunAgentToolName =
  | (typeof RUN_AGENT_TOOLS)[number]
  | typeof ESCALATE_TOOL
  | typeof RESEARCH_WEB_TOOL;

export type ImportRunAgentConfig = {
  /**
   * Primary model, named by its tier (`CHAT_PROVIDERS`): the funding ladder
   * answers with each source's model of that tier.
   */
  model: SupportedChatModel;
  /**
   * The model one work item escalates to (Mail import: an `escalate_import_work`
   * call with a repairable reasoning gap). Unresolved outcomes and prepare
   * refusals do not force escalation. Absent, or equal to `model`, turns
   * escalation off: no tool is mounted and no request changes.
   */
  escalationModel?: SupportedChatModel;
  effort: "low" | "medium" | "high";
  /** Offer bounded read-only Code Mode through on-demand tool discovery. */
  readCode: boolean;
  agentTools: readonly ImportRunAgentToolName[];
  /**
   * What each request carries of earlier claimed work items: `current` sends
   * only the latest claim onward, since each Email is independent. Photo
   * pages reload durable proposals and their pending boundary after publication.
   */
  workItemContext: "current" | "photo_page";
};

/** Coordinator model and host workflow for each agent Run. */
export const importRunAgentManifest = {
  photo_inventory: {
    model: QUALITY_MODEL,
    effort: "medium",
    readCode: true,
    agentTools: RUN_AGENT_TOOLS,
    workItemContext: "photo_page",
  },
  mail_import: {
    model: FAST_MODEL,
    escalationModel: STANDARD_MODEL,
    effort: "medium",
    readCode: true,
    agentTools: [...RUN_AGENT_TOOLS, ESCALATE_TOOL, RESEARCH_WEB_TOOL],
    workItemContext: "current",
  },
  purchase_repair: {
    model: STANDARD_MODEL,
    effort: "medium",
    readCode: true,
    agentTools: [],
    workItemContext: "current",
  },
} as const satisfies Record<AgentImportRunPurpose, ImportRunAgentConfig>;

/** The model an agent-coordinated run row records as its coordinator. */
export function coordinatorModelFor(
  purpose: AgentImportRunPurpose,
): ImportRunAgentConfig["model"] {
  return importRunAgentManifest[purpose].model;
}

/** Raw MCP arguments are decoded against the selected action contract. */
const agentToolArguments = z.looseObject({});
export type AgentToolArguments = z.output<typeof agentToolArguments>;

export function scriptOperationScope(operationId: string) {
  if (!operationId.startsWith("script:")) return undefined;
  const [, invocation, claim, deadline] = z
    .tuple([
      z.literal("script"),
      z.string().regex(/^[a-f0-9]{64}$/u),
      z.uuid(),
      z.coerce.number().int().positive(),
      z.string().regex(/^[a-f0-9]{64}$/u),
    ])
    .parse(operationId.split(":"));
  return { invocation, claim, deadline };
}
