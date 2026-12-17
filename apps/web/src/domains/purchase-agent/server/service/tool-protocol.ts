import {
  type AgentImportRunPurpose,
  PURCHASE_REPAIR_READ_ACTIONS,
  PURCHASE_REPAIR_READ_TOOL,
} from "@cubby/schemas/import-run-agent";
import { CUBBY_MCP_SCRIPT_READS } from "@cubby/schemas/mcp-tools";
import { defineDoc } from "@earendil-works/pi-durable";

export const CLAIM_IMPORT_WORK_TOOL = "claim_next_import_work";
export const MCP_TOOL_PREFIX = "mcp__";
export const CUBBY_MCP_TOOL_PREFIX = `${MCP_TOOL_PREFIX}cubby__`;
const scriptTools = new Set(
  CUBBY_MCP_SCRIPT_READS.map(
    (name) => CUBBY_MCP_TOOL_PREFIX + name.slice(0, name.indexOf(".")),
  ),
);
const repairReadTool = CUBBY_MCP_TOOL_PREFIX + PURCHASE_REPAIR_READ_TOOL;
export function codeCatalogTool(name: string, purpose: AgentImportRunPurpose) {
  if (purpose === "purchase_repair") return name === repairReadTool;
  return scriptTools.has(name);
}
// Code Mode may only compose explicitly local queries. The dispatcher still
// applies current member, purpose and claim checks on each invocation.
const scriptReads = new Set<string>(CUBBY_MCP_SCRIPT_READS);
export function scriptActionDisposition(
  name: string,
  action: string,
  purpose: AgentImportRunPurpose,
) {
  if (!codeCatalogTool(name, purpose)) return "refused";
  const isRepairRead =
    name === repairReadTool && PURCHASE_REPAIR_READ_ACTIONS.has(action);
  if (purpose === "purchase_repair") return isRepairRead ? "read" : "refused";
  if (isRepairRead) return "refused";
  const tool = name.slice(CUBBY_MCP_TOOL_PREFIX.length);
  return scriptReads.has(tool + "." + action) ? "read" : "refused";
}

type ScriptState = {
  deadline: number;
  calls: Record<string, string>;
  resultSizes: Record<string, number>;
  // Older tasks have only the preview in Pi's journal.
  details?: Record<
    string,
    ({ detailRef: string } | { detailMissing: string }) & {
      mcpStartMs?: number;
      mcpEndMs?: number;
    }
  >;
  returnedBytes: number;
  stopped: string;
};

/** pi-durable preserves this admission with its script task across process eviction. */
export const ScriptAdmission = defineDoc({
  kind: "cubby.script.admission",
  version: 1,
  scope: "task",
  initial: (): ScriptState => ({
    deadline: 0,
    calls: {},
    resultSizes: {},
    returnedBytes: 0,
    stopped: "",
  }),
  checkpointWhen: () => false,
});
