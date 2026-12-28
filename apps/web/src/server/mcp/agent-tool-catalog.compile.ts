import { mailImportGapCategory } from "@cubby/schemas/email-fields";
import {
  type AgentImportRunPurpose,
  PRIVATE_REPAIR_READ_ACTIONS,
  PURCHASE_REPAIR_READ_TOOL,
  PURCHASE_REPAIR_WRITE_TOOL,
} from "@cubby/schemas/import-run-agent";
import { mailDismissalCategory } from "@cubby/schemas/mailbox-research";
import type { CubbyMcpMutationAction } from "@cubby/schemas/mcp-tools";
import {
  isReceiptImportTool,
  receiptImportActions,
  type ReceiptImportTool,
} from "@cubby/schemas/purchase-agent-services";
import { purchaseImportRunExecution } from "@cubby/schemas/purchase-import";
import { z } from "zod";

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
import { safeToJsonSchema } from "./tools/tool-json-schema";
import {
  compiledMcpTools,
  type CompiledTool,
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
    "run.command",
  ],
  photo_inventory: [
    "run.propose_groups",
    "run.command",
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
  "Write the current Email outcome with mcp__cubby__purchase_import, action mail_resolve. Its input is {disposition}. Cubby supplies the claimed Email's IDs and checksum, and _runExecution.",
  "When present, known.linkablePurchaseIds limits link candidates for this claim. An empty list means no proven target. Check ownership and prior dismissals before linking. A sibling Email cannot authorize a link. Omit shipments without printed tracking or a proven open Shipment.",
  "When the available evidence cannot resolve the Email, use disposition {kind:'unresolved', category, reason}. Name the specific gap. Categories: " +
    mailImportGapCategory
      .extract(["missing_evidence", "invalid_extraction", "identity_ambiguity"])
      .options.join(", ") +
    ".",
  "For missing_evidence include waitingOn. Never name this Email itself.",
  "For identity_ambiguity, if the Email identifies one order, include waitingOn {kind:'order', orderId, vendorId:null} even when indexed. Copy the printed order number. Never substitute an invoice or tracking number.",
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
          PRIVATE_REPAIR_READ_ACTIONS.has(key)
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
                ? "Only cancel is available through command on the current Run. Read the Run with entity_read get and fields ['availableCommands'], then send the revision of its cancel command."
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
              "- prepare: Supply orders from the claimed Email with extractionRevision on each. Cubby supplies the source, evidenceChecksum and Run.",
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
const withInputs = (tool: CompiledTool) =>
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

function catalogEntry(
  tool: CompiledTool,
  description = tool.description,
): AgentCatalogTool {
  return { name: tool.name, description, inputSchema: tool.inputJsonSchema };
}

export function compileAgentToolCatalog() {
  const tools = compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS).map(
    (tool) => catalogEntry(tool),
  );
  const repairTools = (investigation?: "investigate" | "repair") => {
    const surface = investigation ? "investigation" : "discovery";
    const compiled = compiledMcpTools(
      {
        [PURCHASE_REPAIR_READ_TOOL]: purchaseRepairReadBinding(
          MCP_TOOL_BINDINGS[PURCHASE_REPAIR_READ_TOOL],
          surface,
        ),
        ...(investigation !== "investigate" && {
          [PURCHASE_REPAIR_WRITE_TOOL]: purchaseRepairWriteBinding(
            MCP_TOOL_BINDINGS[PURCHASE_REPAIR_WRITE_TOOL],
            surface,
          ),
        }),
      },
      {
        ...MCP_TOOL_DECLARATIONS,
        [PURCHASE_REPAIR_WRITE_TOOL]: {
          description: investigation
            ? "Save verified evidence and reversible repairs within the current Run."
            : "Save what a page this repair Run read proves about its purchases.",
        },
      },
    );
    return compiled.map((tool) =>
      catalogEntry(
        tool,
        tool.name === PURCHASE_REPAIR_WRITE_TOOL ? withInputs(tool) : undefined,
      ),
    );
  };
  const receiptDescriptions: Record<ReceiptImportTool, string> = {
    purchase_import:
      "Prepare and commit the receipt acquired by this repair. Call with {action,input}. For prepare supply one order with its extractionRevision and the quoted evidence, omitting source and evidenceChecksum. For commit supply prepareOperationId and resolutions. Cubby supplies the claim and Run.",
    purchase_import_read:
      "Read an earlier preparation or commit in this receipt repair. Supply its exact operationId to operation_status.",
  };
  const receiptTools: AgentCatalogTool[] = Object.keys(receiptImportActions)
    .filter(isReceiptImportTool)
    .map((name) => ({
      name,
      description: receiptDescriptions[name],
      inputSchema: safeToJsonSchema(
        z.strictObject({
          action: z.enum(receiptImportActions[name]),
          input: z.looseObject({}),
          _runExecution: purchaseImportRunExecution.optional(),
        }),
        "input",
      ),
    }));
  return {
    tools,
    privatePurchaseRepair: repairTools(),
    investigateOrder: repairTools("investigate"),
    repairOrder: [...repairTools("repair"), ...receiptTools],
    mail_import: delegatedTools("mail_import", tools),
    photo_inventory: delegatedTools("photo_inventory", tools),
  };
}
