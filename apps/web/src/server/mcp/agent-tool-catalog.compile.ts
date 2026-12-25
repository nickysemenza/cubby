import { mailImportGapCategory } from "@cubby/schemas/email-fields";
import {
  type AgentImportRunPurpose,
  PURCHASE_REPAIR_READ_TOOL,
  PURCHASE_REPAIR_READ_ACTIONS,
} from "@cubby/schemas/import-run-agent";
import { mailDismissalCategory } from "@cubby/schemas/mailbox-research";
import type { CubbyMcpMutationAction } from "@cubby/schemas/mcp-tools";

import { requiresMemberSession } from "~/contracts/mcp-member-controls";
import {
  MCP_TOOL_BINDINGS,
  MCP_TOOL_DECLARATIONS,
} from "~/server/mcp/tool-bindings";

import type { AgentCatalogTool } from "./agent-tool-catalog";
import {
  purchaseRepairReadBinding,
  purchaseRepairWriteBinding,
} from "./agent-tool-catalog.scope";
import {
  compiledMcpTools,
  type McpToolBindings,
} from "./tools/tool-registration";

const bindings: McpToolBindings = MCP_TOOL_BINDINGS;

// The server checks each operation again under the active claim. Publishing
// a whole tool because one action is reachable led Pi to search a mailbox
// with a member-only action and spend another turn recovering from refusal.
const writers = {
  mail_import: [
    "purchase_import.prepare",
    "purchase_import.commit",
    "purchase_import.mail_resolve",
    "shipments.record",
    "entity.update",
    "entity.commands",
    "entity.merge",
    "field_authority.research",
    "finance.allocate_settlement",
    "finance.converge",
    "run.lifecycle",
  ],
  photo_inventory: [
    "run.propose_groups",
    "run.lifecycle",
    "entity.update",
    "entity.commands",
    "field_authority.research",
  ],
} satisfies Record<
  Exclude<AgentImportRunPurpose, "purchase_repair">,
  CubbyMcpMutationAction[]
>;

// Give the model the common write shape where it chooses a tool. Fetching
// the full disposition union costs a model turn and includes member-only paths.
const mailResolution = [
  "Write the current Email outcome with mcp__cubby__purchase_import, action mail_resolve. Its input is {mailboxId, messageId, checksum, disposition}. Copy the IDs and checksum from the claim. Cubby supplies _runExecution.",
  "When present, known.linkablePurchaseIds limits link candidates for this claim. An empty list means no proven target. Check ownership and prior dismissals before linking. A sibling Email cannot authorize a link. Omit shipments without printed tracking or a proven open Shipment.",
  "When the available evidence cannot resolve the Email, use disposition {kind:'unresolved', category, reason}. Name the specific gap. Categories: " +
    mailImportGapCategory
      .extract(["missing_evidence", "invalid_extraction", "identity_ambiguity"])
      .options.join(", ") +
    ".",
  "For missing_evidence include waitingOn unless the Email identifies one order. Never name this Email itself.",
  "For identity_ambiguity, when known.orderIds is empty and the Email prints an order number, include waitingOn {kind:'order', orderId, vendorId:null}. Copy the number as printed. Never use a tracking number.",
  "Only for a confirmed false positive with nothing to record, use disposition {kind:'dismissed_non_actionable', category, reason}. Categories: " +
    mailDismissalCategory.options.join(", ") +
    ". Never dismiss orders, payments, shipments, cancellations, returns, refunds or ambiguous evidence.",
  "For settlement conflicts, questions, explicit wait targets or more complex dispositions describe mail_resolve here. purchase_import_read only reads evidence.",
].join(" ");

function delegatedTools(
  purpose: keyof typeof writers,
  tools: readonly AgentCatalogTool[],
) {
  const allowed = new Set<string>(writers[purpose]);
  const names: string[] = [];
  const replacements: AgentCatalogTool[] = [];
  for (const { name } of tools) {
    const binding = bindings[name]!;
    const entries = Object.entries(binding.actions);
    const actions = entries.filter(([key, action]) => {
      const id = name + "." + key;
      if (requiresMemberSession(id)) return false;
      if (action.kind === "mutation") return allowed.has(id);
      return (
        !action.spec.openWorld &&
        !(
          name === PURCHASE_REPAIR_READ_TOOL &&
          PURCHASE_REPAIR_READ_ACTIONS.has(key)
        )
      );
    });
    if (!actions.length) continue;
    names.push(name);
    if (
      actions.length === entries.length &&
      !actions.some(([, a]) => a.kind === "mutation")
    )
      continue;
    // Use the same compiler for action descriptions, the invocation enum
    // and describe's nested enum. Keep unchanged read schemas shared.
    const [tool] = compiledMcpTools(
      { [name]: { ...binding, actions: Object.fromEntries(actions) } },
      {
        [name]: {
          description:
            name === "shipments"
              ? "Use purchase_import.mail_resolve with disposition.shipments to settle this Email and its packages together. Each package needs printed tracking or a proved open Shipment from known.shipments via order. If neither exists, preserve the gap without inventing a package."
              : name === "run"
                ? "Only cancel is available through lifecycle on the current Run."
                : "Cubby " +
                  name +
                  " for the current Run. Only the offered records are in scope.",
        },
      },
    );
    replacements.push({
      name,
      // The member action summaries require an execution envelope and
      // identity decisions that Mail cannot supply.
      description:
        name === "purchase_import" && purpose === "mail_import"
          ? [
              mailResolution,
              "Call with {action, input}. Use describe with input.actions for schemas.",
              "- prepare: Supply orders from the claimed Email with extractionRevision and evidenceChecksum on each. Cubby supplies the Run.",
              "- commit: Supply prepareOperationId and resolutions, with defaultTrade when known. For multiple orders include stableOrderId on each resolution.",
              "- mail_resolve: Record the current Email outcome as described above.",
            ].join("\n")
          : tool!.description,
      inputSchema: tool!.inputJsonSchema,
    });
  }
  return { names, replacements };
}

const NOISE = new Set(
  "$schema pattern additionalProperties minLength maxLength minItems maxItems minimum maximum exclusiveMinimum".split(
    " ",
  ),
);
/** A repair Run uses nearly every write once. Each `describe` is a model turn
 * of about four seconds, so the tool states its inputs itself. */
const withInputs = (tool: ReturnType<typeof compiledMcpTools>[number]) =>
  [
    tool.description.replace(
      /Use action `describe`[^.]*\./u,
      "The input of each action is at the end, so do not call describe.",
    ),
    ...tool.actionNames.map(
      (name) =>
        `${name} input: ${JSON.stringify(tool.actionInputJson(name), (key, value: unknown) => (NOISE.has(key) ? undefined : value))}`,
    ),
  ].join("\n");

export function compileAgentToolCatalog() {
  const entries = (compiled: ReturnType<typeof compiledMcpTools>) =>
    compiled.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputJsonSchema,
    }));
  const tools = entries(
    compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS),
  );
  const repairBinding = purchaseRepairReadBinding(MCP_TOOL_BINDINGS.run_read);
  const repairTools = compiledMcpTools(
    {
      run_read: repairBinding,
      run: purchaseRepairWriteBinding(MCP_TOOL_BINDINGS.run),
    },
    {
      ...MCP_TOOL_DECLARATIONS,
      run: {
        description:
          "Save what a page this repair Run read proves about its purchases.",
      },
    },
  );
  const privatePurchaseRepair = entries(repairTools).map((tool, at) =>
    tool.name === "run"
      ? { ...tool, description: withInputs(repairTools[at]!) }
      : tool,
  );
  return {
    tools,
    privatePurchaseRepair,
    mail_import: delegatedTools("mail_import", tools),
    photo_inventory: delegatedTools("photo_inventory", tools),
  };
}
