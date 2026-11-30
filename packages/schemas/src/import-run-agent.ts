import {
  FAST_MODEL,
  QUALITY_MODEL,
  STANDARD_MODEL,
  type SupportedChatModel,
} from "@cubby/shared/ai/models";
import { z } from "zod";

import type {
  CubbyMcpToolAction,
  CubbyMcpToolName,
} from "./generated/mcp-tool-names.gen";
import { runEntityId } from "./identifier-fields";
import { runPurpose } from "./run-fields";

/** Purposes coordinated by the durable import-run agent. */
export const agentImportRunPurpose = runPurpose.extract([
  "mail_import",
  "photo_inventory",
]);
export type AgentImportRunPurpose = z.infer<typeof agentImportRunPurpose>;

// These prefixes are persisted in Run.agentSessionId and the agent's Durable
// Object storage. Existing conversations must retain their original identity.
const instancePrefix = {
  mail_import: "import-run",
  photo_inventory: "photo-inventory",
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
  "report_agent_progress",
  "stop_import_run_for_review",
] as const;
/** Mounted only while a purpose's escalation model differs from its primary. */
export const ESCALATE_TOOL = "escalate_import_work";
export const EXTRACT_ORDER_TOOL = "import_extracted_order";
/** Hosted web search for Vendor and Product identity, capped per Email. */
export const RESEARCH_WEB_TOOL = "research_web";
export type ImportRunAgentToolName =
  | (typeof RUN_AGENT_TOOLS)[number]
  | typeof ESCALATE_TOOL
  | typeof EXTRACT_ORDER_TOOL
  | typeof RESEARCH_WEB_TOOL;

/** Mail import reads Email and writes through the same public tools a member uses. */
const MAIL_IMPORT_MCP_ACTIONS = [
  "purchase_import_read.mail_read",
  "purchase_import.mail_search",
  "purchase_import.mail_resolve",
  "shipments.record",
  "purchase_import.prepare",
  "purchase_import.commit",
  "entity_read.get",
  "entity_read.list",
  "entity_read.resolve",
] as const satisfies readonly CubbyMcpToolAction[];

const PHOTO_MCP_ACTIONS = [
  "run_read.run_context",
  "image_read.status",
  "run_read.product_candidates",
  "run_read.proposals",
  "entity_read.resolve",
  "search_read.similar",
  "run.propose_groups",
  "entity.update",
] as const satisfies readonly CubbyMcpToolAction[];

/** The tools the coordinator mounts for a set of actions: it mounts by tool name. */
const toolsOf = <const Actions extends readonly CubbyMcpToolAction[]>(
  actions: Actions,
) =>
  // SAFETY: every generated action is `${tool}.${action}` with a dot-free
  // tool name, so the segment before the first dot is exactly that tool.
  [...new Set(actions.map((action) => action.split(".")[0]))] as Array<
    Actions[number] extends `${infer Tool}.${string}` ? Tool : never
  >;

export type ImportRunAgentConfig = {
  /**
   * Primary model, named by its tier (`CHAT_TIER_MODELS`): the funding ladder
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
   * The coordinator mounts MCP tools by name and sends every mounted schema
   * on every call; Cubby narrows each mounted tool's advertised schema to
   * these actions and refuses any other action from the run.
   */
  mcpActions: readonly CubbyMcpToolAction[];
  mcpTools: readonly CubbyMcpToolName[];
  /**
   * The host supplies the delegated Run identity (`_runExecution` run, runId
   * and generation), so the model-facing schemas omit it.
   */
  delegatedRunIdentity?: true;
  /** Compact capability actions whose complete inputs the agent uses routinely. */
  mcpInputActions?: readonly CubbyMcpToolAction[];
  /**
   * What each request carries of earlier claimed work items: `current` sends
   * only the latest claim onward, since each Email is independent. Photo
   * pages reload durable proposals and their pending boundary after publication.
   */
  workItemContext: "current" | "photo_page";
  /**
   * What `entity_read` serves this purpose's agent. Its per-kind list filters
   * are most of the mounted schema, resent on every call, so the agent's copy
   * advertises only these kinds (other kinds are refused) and, per kind, only
   * the named list filters; `omit` drops top-level inputs the workflow never
   * uses. Server validation still accepts the full input. Omitted: every
   * kind and input.
   */
  entityRead?: EntityReadView;
  /**
   * Parts of the advertised inputs this purpose's workflow never submits,
   * dropped from the agent's copy of every mounted schema. Server validation
   * still accepts the full input.
   */
  inputView?: InputView;
};

export type InputView = {
  /** Discriminator `kind` value → the properties its branch no longer advertises. */
  omitProperties: Readonly<Record<string, readonly string[]>>;
  /** Union branches with these `kind` values are not advertised. */
  omitKinds: readonly string[];
};

export type EntityReadView = {
  /** Entity kind → the list filter keys its agent-facing copy advertises. */
  filters: Readonly<Record<string, readonly string[]>>;
  omit: readonly string[];
};

/** The kinds an agent's `entity_read` serves (`undefined`: every kind). */
export const entityReadKinds = (view: EntityReadView | undefined) =>
  view ? Object.keys(view.filters) : undefined;

/**
 * Mail import's lookups: a Vendor by name, a Purchase by order id, Vendor and
 * date, a Product to reuse (mail-import.md, extraction.md), and the
 * household's own bank evidence of a charge, read only.
 */
const MAIL_IMPORT_ENTITY_READ = {
  filters: {
    purchase: [
      "ids",
      "search",
      "searchQuery",
      "orderId",
      "vendorId",
      "dateFrom",
      "dateTo",
      "expenseTotalMin",
      "expenseTotalMax",
    ],
    vendor: ["ids", "search", "searchQuery"],
    financialTransaction: [
      "ids",
      "search",
      "amountMin",
      "amountMax",
      "transactionDateFrom",
      "transactionDateTo",
      "vendorId",
      "purchasePresence",
    ],
    product: [
      "ids",
      "searchQuery",
      "nameFilter",
      "vendorId",
      "brandId",
      "modelFilter",
    ],
  },
  omit: ["groupBy", "nesting"],
} as const satisfies EntityReadView;

/**
 * Packages go through `shipments.record` from Email sources only, and a
 * refund settlement, a financial association or an admission path is a
 * member's call, so Mail import's copy of those inputs omits them.
 */
const MAIL_IMPORT_INPUT_VIEW = {
  omitProperties: { linked: ["shipments", "settlement", "via"] },
  omitKinds: ["financial", "tracking_page", "sms_export"],
} as const satisfies InputView;

/** Each purpose's model and authority: host tools plus narrowed MCP actions. */
export const importRunAgentManifest = {
  photo_inventory: {
    model: QUALITY_MODEL,
    effort: "medium",
    readCode: false,
    agentTools: RUN_AGENT_TOOLS,
    mcpActions: PHOTO_MCP_ACTIONS,
    mcpTools: toolsOf(PHOTO_MCP_ACTIONS),
    workItemContext: "photo_page",
  },
  mail_import: {
    model: FAST_MODEL,
    escalationModel: STANDARD_MODEL,
    effort: "medium",
    readCode: true,
    agentTools: [
      ...RUN_AGENT_TOOLS.filter((tool) => tool !== "report_agent_progress"),
      ESCALATE_TOOL,
      EXTRACT_ORDER_TOOL,
      RESEARCH_WEB_TOOL,
    ],
    mcpActions: MAIL_IMPORT_MCP_ACTIONS,
    mcpTools: toolsOf(MAIL_IMPORT_MCP_ACTIONS),
    mcpInputActions: ["purchase_import.mail_resolve", "shipments.record"],
    workItemContext: "current",
    entityRead: MAIL_IMPORT_ENTITY_READ,
    inputView: MAIL_IMPORT_INPUT_VIEW,
    delegatedRunIdentity: true,
  },
} as const satisfies Record<AgentImportRunPurpose, ImportRunAgentConfig>;

/** The model an agent-coordinated run row records as its coordinator. */
export function coordinatorModelFor(
  purpose: AgentImportRunPurpose,
): ImportRunAgentConfig["model"] {
  return importRunAgentManifest[purpose].model;
}
