import { type JSONType, z } from "zod";

import { toWire } from "~/lib/operation-wire";
import { createLogger } from "~/server/observability/log";

const log = createLogger("mcp.tool-json-schema");

type JsonObject = Extract<JSONType, { [key: string]: JSONType }>;

const EMPTY_OBJECT_JSON_SCHEMA = {
  type: "object",
  properties: {},
} satisfies JsonObject;

function isJsonObject(value: JSONType): value is JsonObject {
  return value !== null && !Array.isArray(value) && typeof value === "object";
}

/**
 * Copy the converted schema, rejecting non-JSON values and non-plain objects.
 */
function copyJson(value: unknown): JSONType {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number") {
    if (Number.isFinite(value)) return value;
    throw new Error("A JSON Schema number must be finite");
  }
  if (Array.isArray(value)) return value.map(copyJson);
  if (typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new Error("A JSON Schema object must be a plain object");
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, copyJson(entry)]),
    );
  }
  throw new Error(`A JSON Schema cannot hold a ${typeof value}`);
}

/**
 * Keep root union variants in separate validator functions. Inlining every
 * entity/action branch made AJV's entity_read validator exceed V8's stack
 * frame limit even for a name-only selection. References preserve constraints.
 */
function factorOutputUnions(schema: JsonObject): JsonObject {
  const existing = schema.definitions;
  const definitions: JsonObject =
    existing !== undefined && isJsonObject(existing) ? { ...existing } : {};
  let count = 0;
  const factor = (value: JSONType): JSONType => {
    if (!isJsonObject(value)) return value;
    const node = { ...value };
    // Stop at value-bearing properties/items: only the root branch graph
    // needs splitting, and existing references keep their document scope.
    for (const key of ["anyOf", "oneOf", "allOf"]) {
      const branches = node[key];
      if (!Array.isArray(branches)) continue;
      node[key] = branches.map((branch) => {
        const child = factor(branch);
        if (!isJsonObject(child) || !isJsonObject(child.properties ?? null))
          return child;
        let name: string;
        do name = `cubby_union_${count++}`;
        while (Object.hasOwn(definitions, name));
        definitions[name] = child;
        return { $ref: `#/definitions/${name}` };
      });
    }
    return node;
  };
  const output = factor(schema);
  if (!isJsonObject(output))
    throw new Error("A JSON Schema root must be an object");
  return count ? { ...output, definitions } : schema;
}

export function safeToJsonSchema(
  schema: z.core.$ZodType,
  io: "input" | "output",
): JsonObject {
  try {
    if (!(schema instanceof z.ZodType)) {
      throw new Error("Expected a Zod schema instance for the wire walker");
    }
    // `toWire` already turns every `z.date()` into `z.iso.datetime()`
    // (`format: "date-time"`), so there is no separate date override here —
    // one walk decides the wire shape for both the HTTP contract and the
    // MCP-advertised JSON Schema.
    const converted = z.toJSONSchema(toWire(schema, io), {
      target: "draft-7",
      // Repeated entity outputs otherwise expand the catalog into megabytes
      // that ChatGPT rejects during discovery. References retain constraints.
      reused: io === "output" ? "ref" : "inline",
      io,
      unrepresentable: "any",
      override: ({ jsonSchema }) => {
        delete jsonSchema.mock;
        delete jsonSchema.mockValue;
        // `format: date` is not consistently accepted by MCP client validators;
        // retain the date-only string shape without advertising the format.
        if (jsonSchema.format === "date") delete jsonSchema.format;
        // An exact-entity or token filter states its whole public contract as
        // `type` and `pattern` beside the union. The branches only repeat it
        // and name the internal match-nothing value, which `pattern` rejects.
        if (
          io === "input" &&
          jsonSchema.type === "string" &&
          jsonSchema.pattern &&
          jsonSchema.anyOf
        )
          delete jsonSchema.anyOf;
        // Clients cache `tools/list` across deploys and validate results
        // against it; a closed output object turns every added output field
        // into a failure for every open session. Outputs are published open;
        // the server still parses each result with the exact Zod schema.
        if (io === "output" && jsonSchema.additionalProperties === false)
          delete jsonSchema.additionalProperties;
        // Clients validate tool schemas as 2020-12, where `items` is one
        // schema; a draft-7 tuple (`items: [...]`) made them reject the whole
        // tool. Publish a tuple as an array of its member schemas bounded to
        // its length (Zod's own bounds): valid in both drafts, and the response is still parsed
        // with the exact Zod tuple.
        if (Array.isArray(jsonSchema.items)) {
          const prefix = jsonSchema.items;
          const rest = jsonSchema.additionalItems;
          const members =
            rest === undefined || rest === true || rest === false
              ? prefix
              : [...prefix, rest];
          // `anyOf` takes object schemas; `true`/`false` are `{}`/`{not: {}}`.
          const asObject = (member: (typeof members)[number]) =>
            member === true ? {} : member === false ? { not: {} } : member;
          jsonSchema.items =
            members.length === 0
              ? (rest ?? true)
              : members.length === 1
                ? members[0]
                : { anyOf: members.map(asObject) };
          // Zod already emits the tuple's `minItems`/`maxItems` (optional
          // members lower `minItems`), so the length bounds stay its own.
          delete jsonSchema.additionalItems;
        }
      },
    });
    const parsed = copyJson(converted);
    if (!isJsonObject(parsed)) {
      throw new Error("A generated JSON Schema root must be an object");
    }
    const stripped = io === "output" ? factorOutputUnions(parsed) : parsed;
    return io === "output" && stripped.type === undefined
      ? { ...stripped, type: "object" }
      : stripped;
  } catch (error) {
    log.error("Failed to convert Zod schema to JSON Schema", { io, error });
    return { type: "object", additionalProperties: true };
  }
}

export function advertisedJsonSchema(
  toolName: string,
  schema: z.core.$ZodType | undefined,
  io: "input" | "output",
): JsonObject {
  if (!schema) return EMPTY_OBJECT_JSON_SCHEMA;
  if (io === "output") return safeToJsonSchema(schema, io);
  if (!(schema instanceof z.ZodType)) {
    throw new Error(
      `${toolName}: registered input schema is not a Zod schema.`,
    );
  }
  if (!(schema instanceof z.ZodObject)) {
    throw new Error(
      `${toolName}: registered ${io} schema is not an object schema, so it cannot be advertised without dropping every field.`,
    );
  }
  return safeToJsonSchema(schema, io);
}
