import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  MCP_TOOL_BINDINGS,
  MCP_TOOL_DECLARATIONS,
} from "~/server/mcp/tool-bindings";

import { requiredFields } from "./action-schema";
import { inputRequiredFields } from "./input-required-fields";
import { safeToJsonSchema } from "./tool-json-schema";
import { compiledMcpTools } from "./tool-registration";

// `safeToJsonSchema` checks every node of a converted document with
// `Object.getPrototypeOf`; a publication that converts nothing never calls it.
const conversions = () => vi.spyOn(Object, "getPrototypeOf");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("compact MCP tool publication", () => {
  it("publishes every tool's description and envelope without converting a schema", () => {
    const tools = compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS);
    // Compiling actions builds Zod schemas; publication must add no conversion.
    for (const tool of tools) expect(tool.actions.size).toBeGreaterThan(0);
    const probe = conversions();
    for (const tool of tools) {
      expect(tool.compact).toBe(true);
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputJsonSchema).toMatchObject({
        required: ["action", "input"],
      });
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it("names the same required fields as the converted input schema for every action", () => {
    const probe = conversions();
    const mismatches: string[] = [];
    let withRequired = 0;
    for (const tool of compiledMcpTools(
      MCP_TOOL_BINDINGS,
      MCP_TOOL_DECLARATIONS,
    ))
      for (const action of tool.actions.values()) {
        const schema = action.publishedInput ?? action.input;
        const expected = requiredFields(safeToJsonSchema(schema, "input"));
        const actual = inputRequiredFields(schema);
        if (expected.length) withRequired += 1;
        if (JSON.stringify(actual) !== JSON.stringify(expected))
          mismatches.push(
            `${action.name}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`,
          );
      }
    expect(mismatches).toEqual([]);
    expect(withRequired).toBeGreaterThan(0);
    // The probe is live: converting the same actions trips it.
    expect(probe).toHaveBeenCalled();
  }, 120_000);
});
