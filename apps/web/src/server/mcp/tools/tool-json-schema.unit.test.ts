import { galleryEntities } from "@cubby/schemas/entity-manifest";
import { testShortcode } from "@cubby/schemas/testing";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { type JSONType, z } from "zod";

import { toWire } from "~/lib/operation-wire";
import {
  MCP_TOOL_BINDINGS,
  MCP_TOOL_DECLARATIONS,
} from "~/server/mcp/tool-bindings";
import {
  callMcpTool,
  observedMcpRuntime,
} from "~/server/testing/mcp-test-utils";

import { describeMcpActions } from "./progressive-disclosure";
import { advertisedJsonSchema, safeToJsonSchema } from "./tool-json-schema";
import { compiledMcpTools, registerMcpTools } from "./tool-registration";

type JsonObject = Extract<JSONType, { [key: string]: JSONType }>;

function isJsonObject(value: JSONType): value is JsonObject {
  return value !== null && !Array.isArray(value) && typeof value === "object";
}

/** Every `{ format: "date" }` leaf in a JSON Schema tree, as a dotted path. */
function collectBareDateFormats(
  node: JSONType,
  path: string,
  hits: string[],
): void {
  if (Array.isArray(node)) {
    node.forEach((child, index) =>
      collectBareDateFormats(child, `${path}[${index}]`, hits),
    );
    return;
  }
  if (!isJsonObject(node)) return;
  if (node.format === "date") hits.push(path);
  for (const [key, value] of Object.entries(node)) {
    collectBareDateFormats(value, `${path}.${key}`, hits);
  }
}

type ActionSchemas = { name: string; input: z.ZodType; output: z.ZodType };

const tools = compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS);

/** Paths whose `items` is an array: a tuple in draft-7 form. */
function collectTupleItems(node: JSONType, path: string, hits: string[]) {
  if (Array.isArray(node)) {
    node.forEach((child, index) =>
      collectTupleItems(child, `${path}[${index}]`, hits),
    );
    return;
  }
  if (!isJsonObject(node)) return;
  if (Array.isArray(node.items)) hits.push(`${path}.items`);
  for (const [key, value] of Object.entries(node))
    collectTupleItems(value, `${path}.${key}`, hits);
}

const actions: readonly ActionSchemas[] = tools.flatMap((tool) =>
  [...tool.actions.values()].map((action) => ({
    name: action.name,
    input: action.input,
    output: action.output,
  })),
);

function requireAction(name: string): ActionSchemas {
  const action = actions.find((candidate) => candidate.name === name);
  if (!action) throw new Error(`${name} is not a registered MCP action`);
  return action;
}

/** Walks a JSON Schema by draft-7 `properties`/`items` path segments. */
function jsonAt(node: JSONType, ...path: string[]): JSONType {
  let current = node;
  for (const segment of path) {
    if (!isJsonObject(current)) {
      throw new Error(`Expected an object schema before "${segment}"`);
    }
    current = current[segment] ?? null;
  }
  return current;
}

describe("MCP tool JSON Schema — toWire parity", () => {
  it("compiles distinct description registries against the same bindings", () => {
    for (const description of [
      "First synthetic description",
      "Second synthetic description",
    ]) {
      const compiled = compiledMcpTools(MCP_TOOL_BINDINGS, {
        nutrition: { description },
      });
      expect(
        compiled.find((tool) => tool.name === "nutrition")?.declaration,
      ).toBe(description);
    }
  });

  it("preserves fields named like mock metadata", () => {
    const schema = z.object({
      mock: z.string().meta({ mockValue: "synthetic" }),
      mockValue: z.number(),
    });
    expect(advertisedJsonSchema("test", schema, "input")).toMatchObject({
      required: ["mock", "mockValue"],
      properties: {
        mock: { type: "string" },
        mockValue: { type: "number" },
      },
    });
    expect(
      JSON.stringify(advertisedJsonSchema("test", schema, "input")),
    ).not.toContain("synthetic");
  });

  it("describe returns input schemas by default and outputSchema when includeOutputSchema is true", async () => {
    const nutrition = tools.find((tool) => tool.name === "nutrition");
    if (!nutrition) throw new Error("Missing nutrition tool");
    expect(nutrition.inputJsonSchema).toMatchObject({
      properties: {
        action: { enum: expect.arrayContaining(["plan_recipe", "describe"]) },
        input: { type: "object" },
      },
      required: ["action", "input"],
    });
    const described = describeMcpActions(nutrition, ["plan_recipe"]);

    expect(described.actions).toHaveLength(1);
    expect(described.actions[0]).toMatchObject({
      action: "plan_recipe",
      description: expect.any(String),
      inputSchema: { type: "object", properties: expect.any(Object) },
    });
    expect(described.actions[0]?.outputSchema).toBeUndefined();

    const describedWithOutput = describeMcpActions(
      nutrition,
      ["plan_recipe"],
      undefined,
      { includeOutputSchema: true },
    );
    expect(describedWithOutput.actions[0]).toMatchObject({
      action: "plan_recipe",
      outputSchema: { type: "object" },
    });
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerMcpTools(
      server,
      MCP_TOOL_BINDINGS,
      MCP_TOOL_DECLARATIONS,
      observedMcpRuntime({}),
    );
    const describedResult = await callMcpTool(server, "nutrition", {
      action: "describe",
      input: { actions: ["plan_recipe"] },
    });
    expect(describedResult.isError).not.toBe(true);
    expect(describedResult.structuredContent).toMatchObject({
      actions: [
        {
          action: "plan_recipe",
          inputSchema: { type: "object", properties: expect.any(Object) },
        },
      ],
    });
    const describedOutputResult = await callMcpTool(server, "nutrition", {
      action: "describe",
      input: { actions: ["plan_recipe"], includeOutputSchema: true },
    });
    expect(describedOutputResult.isError).not.toBe(true);
    expect(describedOutputResult.structuredContent).toMatchObject({
      actions: [
        {
          action: "plan_recipe",
          outputSchema: { type: "object" },
        },
      ],
    });
    const unknownKey = await callMcpTool(server, "nutrition", {
      action: "describe",
      input: { actions: ["plan_recipe"] },
      extra: true,
    });
    expect(unknownKey.isError).toBe(true);
    expect(unknownKey._meta?.["cubby/error"]).toMatchObject({
      reason: "INVALID_INPUT",
      next: expect.stringContaining("input.actions"),
    });
    const unknownResult = await callMcpTool(server, "nutrition", {
      action: "describe",
      input: { actions: ["missing"] },
    });
    expect(unknownResult.isError).toBe(true);
    expect(unknownResult._meta?.["cubby/error"]).toMatchObject({
      code: "BAD_REQUEST",
      reason: "INVALID_INPUT",
      issues: [
        {
          path: ["input", "actions"],
          message: expect.stringMatching(
            /^Unknown action "missing"\. Available actions: \w+/u,
          ),
        },
      ],
      next: expect.stringContaining("describe"),
    });
    // A flat `{action, ...fields}` call is refused: compact fields live in `input`.
    const flat = await callMcpTool(server, "nutrition", {
      action: "plan_recipe",
      recipeId: "RCP-SYN1",
    });
    expect(flat.isError).toBe(true);
    expect(flat._meta?.["cubby/error"]).toMatchObject({
      reason: "INVALID_INPUT",
      next: expect.stringContaining('input.actions ["plan_recipe"]'),
    });
    const reads = tools.find((tool) => tool.name === "nutrition_read");
    expect(() => describeMcpActions(nutrition, ["tags"], reads)).toThrow(
      'Unknown action "tags". It is an action of nutrition_read.',
    );
  });

  it.each(
    ["entity_read.list", "nutrition.plan_recipe"].map(
      (name) => [name, requireAction(name)] as const,
    ),
  )(
    "%s: input and output schema pass through toWire without throwing",
    (_name, action) => {
      expect(() => toWire(action.input, "input")).not.toThrow();
      expect(() => toWire(action.output, "output")).not.toThrow();
    },
  );

  it("documents activity_read.list's nested createdAt as date-time", () => {
    const action = requireAction("activity_read.list");
    const schema = advertisedJsonSchema(action.name, action.output, "output");
    const createdAt = jsonAt(
      schema,
      "properties",
      "entries",
      "items",
      "properties",
      "createdAt",
    );
    if (!isJsonObject(createdAt)) throw new Error("Expected an object schema");
    expect(createdAt.type).toBe("string");
    expect(createdAt.format).toBe("date-time");
  });

  // Clients validate tool schemas as JSON Schema 2020-12, where `items` must
  // be one schema; a draft-7 tuple (`items: [...]`) made claude.ai reject the
  // whole `entity_read` tool ("items value must be [object, boolean]").
  it("advertises no draft-7 tuple `items` arrays in any tool schema", () => {
    const hits: string[] = [];
    for (const tool of tools) {
      collectTupleItems(tool.inputJsonSchema, `${tool.name}.input`, hits);
      collectTupleItems(
        advertisedJsonSchema(tool.name, tool.output, "output"),
        `${tool.name}.output`,
        hits,
      );
    }
    expect(hits).toEqual([]);
  });

  it.each(["list", "get"])(
    "keeps all projections of one entity in %s output discovery",
    (action) => {
      const read = tools.find((tool) => tool.name === "entity_read");
      if (!read) throw Error("Missing entity_read");
      const response = describeMcpActions(read, [action], undefined, {
        entity: "financialTransaction",
        includeOutputSchema: true,
      });
      const output = response.actions[0]?.outputSchema;
      const json = JSON.stringify(output);
      expect(
        new TextEncoder().encode(JSON.stringify(response)).length,
      ).toBeLessThan(256 * 1024);
      expect(json).toContain('"const":"financialTransaction"');
      expect(json).not.toContain('"const":"recipe"');
      const variants = z.object({ anyOf: z.array(z.unknown()) }).parse(output);
      expect(variants.anyOf).toHaveLength(action === "get" ? 4 : 3);
      if (!output) throw Error("Missing output schema");
      const validate = new AjvJsonSchemaValidator().getValidator(output);
      const other = {
        id: testShortcode("recipe", "ABC1"),
        name: "Synthetic soup",
      };
      expect(
        validate({
          action,
          entity: "recipe",
          ...(action === "list"
            ? { items: [other], pageSize: 1, nextCursor: null }
            : { item: other }),
        }).valid,
      ).toBe(false);
      const item = { id: testShortcode("financialTransaction", "ABC1") };
      expect(
        validate({
          action,
          entity: "financialTransaction",
          ...(action === "list"
            ? { items: [item], pageSize: 1, nextCursor: null }
            : { item }),
        }).valid,
      ).toBe(true);
    },
  );

  it("validates the aggregate entity_read schema without an oversized AJV stack frame", () => {
    const tool = tools.find((candidate) => candidate.name === "entity_read");
    if (!tool) throw new Error("Missing entity_read tool");
    const schema = advertisedJsonSchema(tool.name, tool.output, "output");
    const validate = new AjvJsonSchemaValidator().getValidator(schema);
    expect(
      validate({
        action: "list",
        entity: "location",
        items: [
          { id: testShortcode("location", "ABC1"), name: "Synthetic cupboard" },
        ],
      }).valid,
    ).toBe(true);
    expect(
      validate({ action: "list", entity: "location", items: [{ id: 123 }] })
        .valid,
    ).toBe(false);
  }, 30_000);

  it("publishes a tuple as one items schema with Zod's own length bounds", () => {
    const schema = safeToJsonSchema(
      z.object({ pair: z.tuple([z.string(), z.number().optional()]) }),
      "input",
    );
    expect(jsonAt(schema, "properties", "pair")).toMatchObject({
      items: { anyOf: [{ type: "string" }, { type: "number" }] },
      minItems: 1,
      maxItems: 2,
    });
  });

  it("advertises no bare `format: date` anywhere in the catalog", () => {
    const hits: string[] = [];
    for (const action of actions) {
      const input = safeToJsonSchema(action.input, "input");
      const output = advertisedJsonSchema(action.name, action.output, "output");
      collectBareDateFormats(input, `${action.name}.input`, hits);
      collectBareDateFormats(output, `${action.name}.output`, hits);
    }
    expect(hits).toEqual([]);
  });

  it("advertises gallery and singular attachments with explicit replacement roles", () => {
    const attachFiles = requireAction("image.attach_file").input;
    const attachExisting = requireAction("image.attach_existing").input;
    const image = tools.find((tool) => tool.name === "image");
    if (!image) throw new Error("Missing image tool");
    const description = describeMcpActions(image, [
      "attach_file",
      "attach_existing",
    ]);

    for (const entity of galleryEntities) {
      const targetId = testShortcode(entity, "ABC1");
      expect(JSON.stringify(description)).toContain(entity);
      expect(
        attachFiles.safeParse({
          items: [
            {
              entityId: targetId,
              url: "https://example.test/file.jpg",
              ...(entity === "purchase" && { documentKind: "receipt" }),
            },
          ],
        }).success,
      ).toBe(true);
      expect(
        attachExisting.safeParse({
          imageId: testShortcode("image", "IMG1"),
          targetId,
        }).success,
      ).toBe(true);
    }

    for (const [entity, role] of [
      ["vendor", "logo"],
      ["cookbook", "cover"],
    ] as const) {
      const targetId = testShortcode(entity, "ABC1");
      expect(
        attachFiles.safeParse({
          items: [
            { entityId: targetId, role, url: "https://example.test/file.jpg" },
          ],
        }).success,
      ).toBe(true);
      expect(
        attachExisting.safeParse({
          imageId: testShortcode("image", "IMG1"),
          targetId,
          role,
        }).success,
      ).toBe(true);
      expect(
        attachExisting.safeParse({
          imageId: testShortcode("image", "IMG1"),
          targetId,
          role: "attachment",
        }).success,
      ).toBe(false);
    }
    const vendorId = testShortcode("vendor", "ABC1");
    expect(
      attachFiles.safeParse({
        items: [{ entityId: vendorId, url: "https://example.test/file.jpg" }],
      }).success,
    ).toBe(false);
    expect(
      attachExisting.safeParse({
        imageId: testShortcode("image", "IMG1"),
        targetId: vendorId,
      }).success,
    ).toBe(false);
  });

  it("unifies entity, entity_read, entity_graph_read, and field_explanation on compact { action, input } with entity-scoped describe", async () => {
    const entityWrite = tools.find((tool) => tool.name === "entity");
    const entityRead = tools.find((tool) => tool.name === "entity_read");
    const entityGraphRead = tools.find(
      (tool) => tool.name === "entity_graph_read",
    );
    const fieldExplanation = tools.find(
      (tool) => tool.name === "field_explanation",
    );
    if (!entityWrite || !entityRead || !entityGraphRead || !fieldExplanation)
      throw new Error("Missing unified entity tools");

    for (const tool of [
      entityWrite,
      entityRead,
      entityGraphRead,
      fieldExplanation,
    ]) {
      expect(tool.inputJsonSchema).toMatchObject({
        properties: {
          action: { enum: expect.arrayContaining(["describe"]) },
          input: { type: "object" },
        },
        required: ["action", "input"],
      });
      // Compact progressive-disclosure envelope stays well under 4 KB
      // (shrinking entity and entity_read from ~400 KB / ~100k tokens).
      expect(JSON.stringify(tool.inputJsonSchema).length).toBeLessThan(4_000);
    }

    // Entity-scoped describe narrows entity.create to a single entity branch and prunes unused $defs.
    const fullEntityCreate = describeMcpActions(entityWrite, ["create"]);
    const recipeEntityCreate = describeMcpActions(
      entityWrite,
      ["create"],
      undefined,
      { entity: "recipe" },
    );
    expect(JSON.stringify(recipeEntityCreate).length).toBeLessThan(
      JSON.stringify(fullEntityCreate).length / 2,
    );
    expect(JSON.stringify(recipeEntityCreate)).toContain('"const":"recipe"');
    expect(JSON.stringify(recipeEntityCreate)).not.toContain(
      '"const":"financialTransaction"',
    );
    const vendorEntityCreate = describeMcpActions(
      entityWrite,
      ["create"],
      undefined,
      { entity: "vendor" },
    );
    expect(JSON.stringify(vendorEntityCreate).length).toBeLessThan(5_000);
    // Recipe create does not require `meta`, and discriminated entity validation names exact paths.
    const createRecipeAction = requireAction("entity.create");
    expect(
      createRecipeAction.input.safeParse({
        action: "create",
        entity: "recipe",
        data: {
          name: "Synthetic Curry",
          sections: [
            {
              name: null,
              ingredients: [
                {
                  type: "ingredient",
                  ingredientId: testShortcode("ingredient", "ABC1"),
                  recipeId: null,
                  amounts: [{ value: 1, unit: "cup" }],
                },
              ],
              instructions: [{ instruction: "Cook." }],
            },
          ],
        },
      }).success,
    ).toBe(true);
    const badRecipe = createRecipeAction.input.safeParse({
      action: "create",
      entity: "recipe",
      data: { sections: [] },
    });
    expect(badRecipe.success).toBe(false);
    expect(
      badRecipe.success
        ? []
        : badRecipe.error.issues.map((issue) => issue.path.join(".")),
    ).toContain("data.name");
    expect(() =>
      describeMcpActions(entityWrite, ["create"], undefined, {
        entity: "notAnEntity",
      }),
    ).toThrow(/does not support entity "notAnEntity"/u);

    const describedEntityRead = describeMcpActions(entityRead, ["get", "list"]);
    expect(describedEntityRead.actions).toHaveLength(2);
    // Verb action literals are stripped from compact `inputSchema`.
    const getSchema = describedEntityRead.actions[0]!.inputSchema;
    expect(JSON.stringify(getSchema)).not.toContain('"const":"get"');

    const productId = testShortcode("product", "ABC1");
    expect(
      requireAction("entity_graph_read.graph").input.safeParse({
        roots: [{ entity: "product", id: productId }],
      }).success,
    ).toBe(true);
    expect(
      requireAction("entity_graph_read.graph").input.safeParse({
        roots: [{ entityKind: "product", entityId: productId }],
      }).success,
    ).toBe(false);
    expect(
      requireAction("entity_graph_read.connections").input.safeParse({
        entity: "product",
        id: productId,
      }).success,
    ).toBe(true);
    expect(
      requireAction("entity_graph_read.connections").input.safeParse({
        entity: "vendor",
        id: productId,
      }).success,
    ).toBe(false);
    expect(
      requireAction("entity_graph_read.trace").input.safeParse({
        entity: "product",
        id: productId,
      }).success,
    ).toBe(true);
    expect(
      requireAction("field_explanation.explain").input.safeParse({
        entity: "product",
        id: productId,
        field: "price",
      }).success,
    ).toBe(true);
    expect(
      requireAction("field_explanation.explain").input.safeParse({
        entityKind: "product",
        entityId: productId,
        field: "price",
      }).success,
    ).toBe(false);
    expect(
      requireAction("field_explanation.image_chain").input.safeParse({
        entity: "product",
        id: productId,
      }).success,
    ).toBe(true);
    expect(
      requireAction("field_explanation.image_chain").input.safeParse({
        entityKind: "product",
        entityId: productId,
      }).success,
    ).toBe(false);

    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerMcpTools(
      server,
      MCP_TOOL_BINDINGS,
      MCP_TOOL_DECLARATIONS,
      observedMcpRuntime({}),
    );
    const describedViaCall = await callMcpTool(server, "entity_read", {
      action: "describe",
      input: { actions: ["get"] },
    });
    expect(describedViaCall.isError).not.toBe(true);
    // Scoped entity.describe omits the verb's top-level `action` inside `inputSchema`
    // even for intersection schemas like create/update (`generatedMcpEntity*CommandSchema.and(resultDetail)`).
    const describedCreate = await callMcpTool(server, "entity", {
      action: "describe",
      input: { actions: ["create", "update"], entity: "recipe" },
    });
    expect(describedCreate.isError).not.toBe(true);
    const describedJson = JSON.stringify(describedCreate.structuredContent);
    expect(describedJson).not.toContain('"const":"create"');
    expect(describedJson).not.toContain('"const":"update"');
    // Flat calls to entity_read are refused cleanly in place.
    const flatRefused = await callMcpTool(server, "entity_read", {
      action: "get",
      entity: "product",
      id: productId,
    });
    expect(flatRefused.isError).toBe(true);
    expect(flatRefused._meta?.["cubby/error"]).toMatchObject({
      reason: "INVALID_INPUT",
      next: expect.stringContaining('input.actions ["get"]'),
    });
  });

  it("publishes batched upload initiation and excludes base64 attachment input", () => {
    const createUploads = requireAction("image.create_file_upload").input;
    const attachFiles = requireAction("image.attach_file").input;
    const entityId = testShortcode("product", "ABC1");
    const upload = {
      entityId,
      filename: "item.jpg",
      contentType: "image/jpeg",
      size: 123,
    };

    expect(createUploads.safeParse({ items: [upload] }).success).toBe(true);
    expect(
      createUploads.safeParse({ items: [{ ...upload, size: 0 }] }).success,
    ).toBe(false);
    expect(
      createUploads.safeParse({
        items: Array.from({ length: 51 }, () => upload),
      }).success,
    ).toBe(false);
    expect(
      attachFiles.safeParse({
        items: [{ entityId, data: "aGVsbG8=", contentType: "image/jpeg" }],
      }).success,
    ).toBe(false);
    expect(
      attachFiles.safeParse({
        items: [
          {
            entityId,
            url: "https://example.test/item.jpg",
            uploadId: testShortcode("image", "IMG1"),
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("bounds narrowNode recursion on self-referencing items schemas", () => {
    type RecursiveNode = {
      entity: "product" | "location";
      items?: RecursiveNode[];
    };
    const recursiveSchema: z.ZodType<RecursiveNode> = z.lazy(() =>
      z.object({
        entity: z.enum(["product", "location"]),
        items: z.array(recursiveSchema).optional(),
      }),
    );
    const compiled = compiledMcpTools(
      {
        synthetic: {
          readOnly: true,
          destructive: false,
          openWorld: false,
          actions: {
            recurse: {
              operation: "synthetic.recurse",
              spec: {
                description: "Synthetic recursive entity schema",
                op: {
                  kind: "query",
                  input: z.object({
                    entity: z.enum(["product", "location"]),
                    items: z.array(recursiveSchema).optional(),
                  }),
                  output: z.object({ ok: z.boolean() }),
                },
              },
            },
          },
        } as never,
      },
      { synthetic: { description: "Synthetic" } },
    );
    const synthetic = compiled.find((tool) => tool.name === "synthetic");
    if (!synthetic) throw new Error("Missing synthetic tool");
    const described = describeMcpActions(synthetic, ["recurse"], undefined, {
      entity: "product",
    });
    expect(described.actions).toHaveLength(1);
    expect(JSON.stringify(described.actions[0]?.inputSchema)).toContain(
      '"product"',
    );
  });

  it("logs conversion failures in safeToJsonSchema before returning the fallback object schema", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const fallback = safeToJsonSchema(
        {} as unknown as z.core.$ZodType,
        "output",
      );
      expect(fallback).toEqual({ type: "object", additionalProperties: true });
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
