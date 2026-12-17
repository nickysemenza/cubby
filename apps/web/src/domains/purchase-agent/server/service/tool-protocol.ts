import {
  CUBBY_MCP_TOOL_ACTIONS,
  CUBBY_MCP_SCRIPT_READS,
} from "@cubby/schemas/mcp-tools";
import { defineDoc } from "@earendil-works/pi-durable";

export const CLAIM_IMPORT_WORK_TOOL = "claim_next_import_work";
export const MCP_TOOL_PREFIX = "mcp__";
export const CUBBY_MCP_TOOL_PREFIX = `${MCP_TOOL_PREFIX}cubby__`;
export const codeCatalogTool = (name: string) =>
  name.startsWith(CUBBY_MCP_TOOL_PREFIX) &&
  Object.hasOwn(
    CUBBY_MCP_TOOL_ACTIONS,
    name.slice(CUBBY_MCP_TOOL_PREFIX.length),
  );
// Code Mode may only compose explicitly local queries. The dispatcher still
// applies current member, purpose and claim checks on each invocation.
const scriptReads = new Set<string>(CUBBY_MCP_SCRIPT_READS);
export function scriptActionDisposition(name: string, action: string) {
  if (!codeCatalogTool(name)) return "refused";
  const tool = name.slice(CUBBY_MCP_TOOL_PREFIX.length);
  return scriptReads.has(tool + "." + action) ? "read" : "refused";
}

type ScriptState = {
  deadline: number;
  calls: Record<string, string>;
  resultSizes: Record<string, number>;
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
