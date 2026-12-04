import { z } from "zod";

import { safeToJsonSchema } from "~/server/mcp/tools/tool-json-schema";
import type { CompiledTool } from "~/server/mcp/tools/tool-registration";

/** The `input` of a compact tool's `describe` call. */
export const describeInputSchema = z.object({
  actions: z.array(z.string()).min(1),
});

export const describeToolOutputSchema = z.object({
  actions: z.array(
    z.object({
      action: z.string(),
      description: z.string(),
      inputSchema: z.json(),
      outputSchema: z.json(),
    }),
  ),
});

const shortName = (action: { name: string }) => action.name.split(".")[1]!;

/** Full schema details for requested actions in a generated capability tool. */
export function describeMcpActions(
  tool: Pick<CompiledTool, "actions" | "actionInputJson">,
  names: readonly string[],
  sibling?: Pick<CompiledTool, "name" | "actions">,
) {
  if (names.length === 0)
    throw new Error(
      "describe needs input.actions with at least one action name",
    );
  return {
    actions: names.map((name) => {
      const action = tool.actions.get(name);
      if (!action) {
        const available = [...tool.actions.values()].map(shortName).join(", ");
        const moved = sibling?.actions.has(name)
          ? ` It is an action of ${sibling.name}.`
          : "";
        throw new Error(
          `Unknown action ${JSON.stringify(name)}.${moved} Available actions: ${available}.`,
        );
      }
      return {
        action: shortName(action),
        description: action.spec.description,
        inputSchema: tool.actionInputJson(name)!,
        outputSchema: safeToJsonSchema(action.output, "output"),
      };
    }),
  };
}
