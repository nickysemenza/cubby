import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { ListToolsResultSchema } from "@modelcontextprotocol/core";
import {
  type ListToolsResult,
  type McpServer,
  type ToolAnnotations,
} from "@modelcontextprotocol/server";
import { type JSONType, z } from "zod";

import { advertisedJsonSchema } from "./tool-json-schema";
import { packedToolList } from "./tool-list-data";

type JsonObject = Extract<JSONType, { [key: string]: JSONType }>;

export type SdkRegisteredTool = {
  title?: string;
  description?: string;
  inputSchema?: ParseableSchema;
  outputSchema?: ParseableSchema;
  annotations?: ToolAnnotations;
  _meta?: object;
  enabled: boolean;
};

type SdkToolRegistry = { [toolName: string]: SdkRegisteredTool };
type SdkServerWithTools = { _registeredTools: SdkToolRegistry };
function hasRegisteredTools(value: object): value is SdkServerWithTools {
  return "_registeredTools" in value;
}

/** Reads the SDK's private registry through one guarded adapter. */
function getRegisteredTools(server: McpServer): SdkToolRegistry {
  const candidate: object = server;
  if (!hasRegisteredTools(candidate)) {
    throw new Error("MCP SDK registered-tool storage is unavailable");
  }
  return candidate._registeredTools;
}

/** @internal Test and telemetry helper for SDK registration metadata. */
export function getRegisteredTool(
  server: McpServer,
  name: string,
): SdkRegisteredTool | undefined {
  return getRegisteredTools(server)[name];
}

/**
 * A registered tool's published contract, read on first listing. A
 * generated tool is compiled lazily, so its description, input JSON Schema
 * and precise output schema are getters the first `tools/list` pays for.
 */
export interface ToolListing {
  /** Loads what the getters below read; `tools/list` awaits every listing. */
  load(): Promise<void>;
  readonly description: string;
  readonly inputJsonSchema: JsonObject;
  /** The precise output, where the SDK registration carries an open object. */
  readonly output: z.core.$ZodType;
}

const declaredListings = new WeakMap<McpServer, Map<string, ToolListing>>();

/** Publish `listing` for `name` in place of its SDK registration's schemas. */
export function declareToolListing(
  server: McpServer,
  name: string,
  listing: ToolListing,
): void {
  const existing = declaredListings.get(server);
  if (existing) {
    existing.set(name, listing);
    return;
  }
  declaredListings.set(server, new Map([[name, listing]]));
}

/** One serialized `tools/list` entry and the values it was built from. */
interface ListedTool {
  readonly from: readonly unknown[];
  readonly json: string;
}

/**
 * Keyed by the declared listing (one per compiled tool per isolate) or, for a
 * tool registered without one, by its SDK registration. Each entry converts
 * and validates once; a warm `tools/list` is one parse of the cached text.
 */
const listedTools = new WeakMap<object, ListedTool>();

function listedToolJson(
  name: string,
  tool: SdkRegisteredTool,
  declared: ToolListing | undefined,
): string {
  const from = [
    name,
    tool.title,
    tool.annotations,
    tool._meta,
    declared ? undefined : tool.description,
    declared ? undefined : tool.inputSchema,
    declared ? undefined : tool.outputSchema,
  ];
  const key = declared ?? tool;
  const cached = listedTools.get(key);
  if (cached?.from.every((value, index) => Object.is(value, from[index])))
    return cached.json;
  const outputSchema = declared?.output ?? tool.outputSchema;
  const [entry] = ListToolsResultSchema.parse({
    tools: [
      {
        name,
        title: tool.title,
        description: declared?.description ?? tool.description,
        inputSchema:
          declared?.inputJsonSchema ??
          advertisedJsonSchema(name, tool.inputSchema, "input"),
        annotations: tool.annotations,
        outputSchema: outputSchema
          ? advertisedJsonSchema(name, outputSchema, "output")
          : undefined,
        _meta: tool._meta,
      },
    ],
  }).tools;
  const json = JSON.stringify(entry);
  listedTools.set(key, { from, json });
  return json;
}

/** Build a listing from the live registry for development and the Worker build. */
export async function compileToolList(
  server: McpServer,
): Promise<ListToolsResult> {
  const registeredTools = getRegisteredTools(server);
  const declared = declaredListings.get(server);
  await Promise.all(
    Object.entries(registeredTools).map(([name, tool]) =>
      tool.enabled
        ? (declared?.get(name)?.load() ?? Promise.resolve())
        : Promise.resolve(),
    ),
  );
  const tools = Object.entries(registeredTools)
    .filter(([, tool]) => tool.enabled)
    .map(([name, tool]) => listedToolJson(name, tool, declared?.get(name)));
  // Each entry was validated when it was serialized; every request gets
  // its own copy because the SDK's encoder spreads into the result.
  const result: ListToolsResult = JSON.parse(`{"tools":[${tools.join(",")}]}`);
  return result;
}

/** Every authenticated principal sees the same catalog. Authorization still
 * runs on every call. Each response owns its parsed copy. */
export function installMockStrippedListToolsHandler(
  server: McpServer,
  options?: { onlyRegistered?: boolean; usePackedCatalog?: boolean },
): void {
  server.server.setRequestHandler("tools/list", async () => {
    if (!packedToolList || options?.usePackedCatalog === false)
      return compileToolList(server);
    // Decode directly. Iterating the binary string creates a large temporary
    // array alongside the uncompressed catalog in a busy isolate.
    const bytes = Buffer.from(packedToolList, "base64");
    const stream = new Response(bytes).body!.pipeThrough(
      new DecompressionStream("gzip"),
    );
    const result: ListToolsResult = await new Response(stream).json();
    if (!options?.onlyRegistered) return result;
    const registered = getRegisteredTools(server);
    return {
      ...result,
      tools: result.tools.filter((tool) => registered[tool.name]?.enabled),
    };
  });
}
