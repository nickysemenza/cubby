import {
  CUBBY_MCP_TOOL_ACTIONS,
  CUBBY_MCP_MUTATION_ACTIONS,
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
const catalogActions = new Set(
  Object.entries(CUBBY_MCP_TOOL_ACTIONS).flatMap(([tool, actions]) =>
    actions.map((action) => tool + "." + action),
  ),
);
const catalogWrites = new Set<string>(CUBBY_MCP_MUTATION_ACTIONS);
/** Each nested writer has a bounded footprint and the same domain fence as a direct call. */
export const cohortScriptWrites = new Set([
  "entity.update",
  "image.attach_existing",
]);
export function scriptActionDisposition(
  name: string,
  action: string,
  cohort: boolean,
) {
  if (!codeCatalogTool(name)) return "refused";
  const tool = name.slice(CUBBY_MCP_TOOL_PREFIX.length);
  const qualified = tool + "." + action;
  if (!catalogActions.has(qualified)) return "refused";
  if (catalogWrites.has(qualified))
    return cohort && cohortScriptWrites.has(qualified) ? "write" : "refused";
  return "read";
}

type ScriptState = {
  deadline: number;
  claim: string;
  calls: Record<string, string>;
  writes: number;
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
    claim: "",
    calls: {},
    writes: 0,
    resultSizes: {},
    returnedBytes: 0,
    stopped: "",
  }),
  checkpointWhen: () => false,
});
