import { buildActorContext } from "@cubby/schemas/context";
import {
  productOut as productTopLevelOut,
  productDetailOut as productWithFoodOut,
} from "@cubby/schemas/entities/product";
import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { mealFoodEntryOut, mealRecipeOut } from "@cubby/schemas/meal";
import {
  buildNutrition,
  type NutritionTotals,
  withMacros,
} from "@cubby/schemas/nutrition";
import { testUserId } from "@cubby/schemas/testing";
import { foodSummary } from "@cubby/schemas/usda-food";
import {
  Client,
  type ClientOptions,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  SKILLS_EXTENSION_ID,
  SkillsClient,
} from "@modelcontextprotocol/client/ext/skills";
import { McpServer } from "@modelcontextprotocol/server";
import { fromAny } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { MCP_TOOL_DESCRIPTIONS } from "~/contracts/mcp-tools";
import { ENTITY_PREVIEW_RESOURCE } from "~/contracts/mcp.contract";
import { mock } from "~/lib/test/mock-schema";
import type { Database } from "~/server/db";
import { entityMcpReadCommandSchema } from "~/server/entity-kernel/contracts";

import {
  bindingsWithKernelExecutor,
  callMcpTool,
  mcpTestPrincipal,
  observedMcpRuntime,
} from "../testing/mcp-test-utils";
import { readEntityCards } from "./entity-cards";
import { readForwardedMcpClient } from "./http-handler";
import type { McpEntityExecutor } from "./kernel-actions";
import {
  handleMcpRequest,
  listMcpResourceCatalog,
  listMcpToolCatalog,
} from "./server";
import {
  type McpToolRegistrationRuntime,
  registerMcpTools,
} from "./tools/tool-registration";
import { createMcpClientValidator } from "./validation";

type ExecuteEntity = McpEntityExecutor;

/**
 * The production tools over a synthetic kernel executor: these tests exercise
 * the tool boundary (dispatch, projection, batches), not the repositories.
 */
function kernelServer(
  execute: ExecuteEntity,
  runtime?: McpToolRegistrationRuntime,
) {
  const server = new McpServer({ name: "test", version: "1.0.0" });
  registerMcpTools(
    server,
    bindingsWithKernelExecutor(execute),
    MCP_TOOL_DESCRIPTIONS,
    runtime ?? observedMcpRuntime({}),
  );
  return server;
}

const emit = vi.fn(async () => undefined);

/** A real HTTP MCP client against the production handler. */
function httpClient(
  versionNegotiation: NonNullable<ClientOptions["versionNegotiation"]>,
  responseTypes: Array<string | null> = [],
  url = "https://cubby.test/api/mcp",
) {
  const client = new Client(
    { name: "test", version: "1.0.0" },
    { versionNegotiation, jsonSchemaValidator: createMcpClientValidator() },
  );
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: async (input, init) => {
      const response = await handleMcpRequest(
        new Request(input, init),
        undefined,
        {
          token: "",
          clientId: "test",
          scopes: [],
          extra: {
            principal: mcpTestPrincipal({}),
            telemetry: {
              identity: {
                userId: "user_1",
                clientId: "test",
                surface: "external_mcp",
              },
              emit,
            },
          },
        },
      );
      // Dispatch must finish before the private Worker binding closes its
      // database client, so no response may stream.
      if (response.status === 200) {
        responseTypes.push(response.headers.get("content-type"));
      }
      return response;
    },
  });
  return { client, connect: () => client.connect(transport) };
}

describe("MCP protocol smoke", () => {
  it("serves catalog, tool calls, and authenticated telemetry over modern MCP HTTP", async () => {
    const responseTypes: Array<string | null> = [];
    const { client, connect } = httpClient(
      { mode: { pin: "2026-07-28" } },
      responseTypes,
    );
    try {
      await connect();
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          "search",
          "entity_read",
          "purchase_import",
          "product_enrichment",
        ]),
      );
      // Unsupported problem types return before any database read.
      const result = await client.callTool({
        name: "activity_read",
        arguments: {
          action: "report",
          input: { type: "notAProblemType" },
        },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toBeDefined();
      expect(responseTypes.length).toBeGreaterThan(0);
      expect(responseTypes).toEqual(
        responseTypes.map(() => expect.stringContaining("application/json")),
      );
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "user_1",
          clientId: "test",
          surface: "external_mcp",
          toolName: "activity_read",
          outcome: "success",
          registeredAtCall: true,
        }),
      );
    } finally {
      await client.close();
    }
  });

  it("serves household playbooks via SEP-2640 Skills over MCP and the playbook tool", async () => {
    const { client, connect } = httpClient({ mode: { pin: "2026-07-28" } });
    try {
      await connect();
      const extensions = client.getServerCapabilities()?.extensions;
      expect(extensions).toMatchObject({
        "io.modelcontextprotocol/ui": {},
        [SKILLS_EXTENSION_ID]: {},
      });

      const skillsClient = new SkillsClient(client);
      expect(skillsClient.supported).toBe(true);
      expect(skillsClient.directoryRead).toBe(false);

      const listing = await skillsClient.list();
      expect(listing.invalid).toEqual([]);
      expect(listing.ttlMs).toBe(300_000);
      expect(listing.cacheScope).toBe("public");
      expect(listing.skills.map((entry) => entry.frontmatter.name)).toContain(
        "purchase-import",
      );

      // Verify every skill's SKILL.md passes digest, size, and frontmatter checks.
      for (const entry of listing.skills) {
        const manifest = await skillsClient.read(entry);
        expect(manifest.verified).toBe(true);
        expect(manifest.frontmatter).toEqual(entry.frontmatter);
      }

      const { skill: purchaseImport } = await skillsClient.get(
        "skill://purchase-import/SKILL.md",
      );
      const purchaseMd = await skillsClient.read(purchaseImport);
      expect(purchaseMd.text).toContain("(references/audit.md)");
      expect(purchaseMd.text).toContain(
        "(shared/docs--guide--work-queue.md#session-authority)",
      );
      expect(purchaseMd.text).toContain("(../product-enrichment/SKILL.md)");
      expect(purchaseMd.text).not.toContain("(.agents/skills/");

      const auditRef = await skillsClient.read(
        purchaseImport,
        "references/audit.md",
      );
      expect(auditRef.verified).toBe(true);
      expect(auditRef.text).toBeTruthy();

      const sharedDoc = await skillsClient.read(
        purchaseImport,
        "shared/docs--guide--work-queue.md#session-authority",
      );
      expect(sharedDoc.verified).toBe(true);
      expect(sharedDoc.text).toContain("Session authority");

      await expect(
        skillsClient.get("skill://does-not-exist/SKILL.md"),
      ).rejects.toThrow(/No skill is served/u);

      const call = async (args: Record<string, unknown>) => {
        const result = await client.callTool({
          name: "playbook",
          arguments: args,
        });
        expect(result.isError).not.toBe(true);
        return result.structuredContent;
      };
      expect(await call({ action: "list", input: {} })).toMatchObject({
        playbooks: expect.arrayContaining([
          expect.objectContaining({ name: "purchase-import" }),
        ]),
      });
      expect(
        await call({
          action: "get",
          input: { name: "log-household-maintenance" },
        }),
      ).toMatchObject({
        content: expect.stringMatching(
          /^---\nname: log-household-maintenance/u,
        ),
      });
      expect(
        await call({
          action: "read",
          input: { path: "README.md", heading: "#tenets" },
        }),
      ).toMatchObject({ content: expect.stringMatching(/Tenets/u) });
      expect(
        await call({
          action: "read",
          input: { path: "references/audit.md" },
        }),
      ).toMatchObject({ content: expect.stringMatching(/\S/u) });
      expect(
        await call({
          action: "read",
          input: {
            path: "shared/docs--guide--work-queue.md",
            heading: "#session-authority",
          },
        }),
      ).toMatchObject({ content: expect.stringMatching(/Session authority/u) });
    } finally {
      await client.close();
    }
  });

  it("serves the Orchard entity_preview MCP App resource and sanitizes X-Forwarded-User-Agent", async () => {
    const { client, connect } = httpClient({ mode: { pin: "2026-07-28" } });
    try {
      await connect();
      const { contents } = await client.readResource({
        uri: ENTITY_PREVIEW_RESOURCE,
      });
      const previewResource = z
        .looseObject({ text: z.string() })
        .parse(contents[0]);
      expect(previewResource).toMatchObject({
        uri: ENTITY_PREVIEW_RESOURCE,
        mimeType: "text/html;profile=mcp-app",
        text: expect.stringContaining("--brand-foreground"),
        _meta: {
          ui: {
            prefersBorder: false,
            csp: {
              connectDomains: [],
              resourceDomains: [expect.stringMatching(/^https?:\/\//u)],
            },
          },
          "openai/ui": {
            availableDisplayModes: ["inline"],
          },
          "openai/widgetDescription": expect.stringMatching(/Orchard/u),
        },
      });
      expect(previewResource.text).toContain("--orchard-image-well");
      expect(previewResource.text).toContain("ui/notifications/tool-result");
      expect(previewResource.text).toContain("availableDisplayModes");
    } finally {
      await client.close();
    }

    const appsClient = httpClient(
      { mode: { pin: "2026-07-28" } },
      [],
      "https://cubby.test/api/mcp?surface=apps",
    );
    try {
      await appsClient.connect();
      const [appsTools, appsResources] = await Promise.all([
        appsClient.client.listTools(),
        appsClient.client.listResources(),
      ]);
      expect(appsTools.tools.map((tool) => tool.name)).toEqual([
        "entity_preview",
      ]);
      expect(appsTools.tools[0]).toMatchObject({
        _meta: {
          ui: { resourceUri: ENTITY_PREVIEW_RESOURCE },
          "openai/outputTemplate": ENTITY_PREVIEW_RESOURCE,
        },
      });
      expect(appsResources.resources.map((resource) => resource.uri)).toEqual([
        ENTITY_PREVIEW_RESOURCE,
      ]);
    } finally {
      await appsClient.client.close();
    }

    expect(
      readForwardedMcpClient(
        new Headers({ "x-forwarded-user-agent": "  claude-code\t /2.1  " }),
      ),
    ).toBe("claude-code /2.1");
    expect(
      readForwardedMcpClient(
        new Headers({ "x-forwarded-user-agent": "x".repeat(120) }),
      ),
    ).toHaveLength(96);
    expect(
      readForwardedMcpClient(new Headers({ "x-forwarded-user-agent": "   " })),
    ).toBeUndefined();
    expect(readForwardedMcpClient(new Headers())).toBeUndefined();

    const envelope = (value: unknown) => ({
      current: {
        assignment: null,
        controls: { kind: "readonly", reason: "computed" },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value },
          provenance: { kind: "computed" },
        },
      },
    });
    const cards = await readEntityCards(
      fromAny({}),
      { shortcodes: ["PRD-4K7MN"] },
      async () => ({
        action: "get",
        entity: "product",
        item: {
          id: "PRD-4K7MN",
          name: "Synthetic Cast Iron Skillet",
          category: { id: "CAT-4K7MN", name: "Cookware" },
          fields: {
            displayImages: envelope([
              {
                url: "https://example.invalid/original.webp",
                representations: {
                  preferred: "https://example.invalid/preferred.webp",
                },
              },
            ]),
            dataQuality: envelope({
              status: "complete",
              passed: 2,
              missing: 0,
              exempt: 0,
              score: 98,
              facets: [],
              gaps: [],
              exceptions: [],
              relatedGaps: [],
              relatedExceptions: [],
            }),
            categoryId: envelope("CAT-4K7MN"),
            price: envelope(42),
            onHandUnits: envelope(1.5),
            stockStatus: envelope("In stock"),
          },
        },
      }),
    );
    expect(cards.items[0]).toMatchObject({
      status: "available",
      shortcode: "PRD-4K7MN",
      name: "Synthetic Cast Iron Skillet",
      imageUrl: "https://example.invalid/preferred.webp",
      heroValue: "1.5",
      badge: { label: "Complete · 98", tone: "positive" },
      links: [{ shortcode: "CAT-4K7MN", label: "Cookware" }],
      facts: expect.arrayContaining([
        { label: "On hand units", value: "1.5", mono: true },
        { label: "Category", value: "Cookware", mono: false },
        { label: "Valuation price", value: "$42", mono: true },
      ]),
    });
  });

  it("publishes command and read-only entity capabilities with a discoverable catalog", async () => {
    const [{ tools }, { resources }] = await Promise.all([
      listMcpToolCatalog(),
      listMcpResourceCatalog(),
    ]);
    const names = new Set(tools.map((tool) => tool.name));
    const entityInput = z
      .object({
        properties: z.object({ action: z.json().optional() }).optional(),
      })
      .parse(tools.find((tool) => tool.name === "entity")?.inputSchema);

    expect(names).toContain("entity");
    expect(names).toContain("entity_read");
    expect(names).toContain("entity_preview");
    expect(tools.find((tool) => tool.name === "entity_preview")).toMatchObject({
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: ENTITY_PREVIEW_RESOURCE } },
    });
    expect(
      tools.find((tool) => tool.name === "entity_read")?.annotations
        ?.readOnlyHint,
    ).toBe(true);
    expect(resources.map((resource) => resource.uri)).toEqual(
      expect.arrayContaining([
        "entities://catalog",
        ENTITY_PREVIEW_RESOURCE,
        "skill://purchase-import/SKILL.md",
        "skill://purchase-import/references/audit.md",
      ]),
    );
    expect(entityInput.properties?.action).toBeDefined();
    // The per-entity tools (`list_products`, `get_recipe`, ...) were folded
    // into `entity` / `entity_read`; none may come back.
    expect(
      [...names].filter((name) =>
        /^(get|list|search|create|update|delete)_(?!read$)/u.test(name),
      ),
    ).toEqual([]);
    for (const retired of [
      "get_entities",
      "entity_batch",
      "move_inventory_entries",
      "delete_entity",
      "attach_entity",
      "detach_entity",
      "merge_entity",
    ])
      expect(names).not.toContain(retired);
  });

  it.each([
    "create",
    "update",
    "delete",
    "merge",
    "bulkUpdate",
    "attach",
    "detach",
  ])("rejects %s at the read-only command boundary", (action) => {
    expect(
      entityMcpReadCommandSchema.safeParse({
        action,
        entity: "ingredient",
        id: "ING-2ABC",
        data: {},
        ids: ["ING-2ABC"],
      }).success,
    ).toBe(false);
  });

  it("dispatches entity commands through the explicit kernel capability", async () => {
    const runEntity = vi.fn<ExecuteEntity>(async (_context, command) => {
      expect(command).toMatchObject({
        action: "list",
        entity: "expense",
        pagination: { pageIndex: 0, pageSize: 10 },
      });
      return {
        action: "list" as const,
        entity: "expense" as const,
        items: [],
        meta: { pageIndex: 0, pageSize: 10, totalCount: 0 },
      };
    });
    const recordDatabaseWrite = vi.fn(async () => {});
    const server = kernelServer(
      runEntity,
      observedMcpRuntime({ recordDatabaseWrite }),
    );

    // The tool boundary validates the injected kernel capability before it
    // dispatches. The executor is mocked here, so only that capability shape
    // is exercised, not a database-backed operation.
    const entityKernel = {
      // SAFETY: a pool-bound stand-in; the runner's after-commit work runs at once.
      db: fromAny<Database, object>({}),
      actorContext: null,
      usdaClient: null,
      upcLookupClient: null,
      services: null,
    };

    const result = await callMcpTool(
      server,
      "entity_read",
      { action: "list", input: { entity: "expense" } },
      {},
      { entityKernel },
    );

    expect(result.isError).not.toBe(true);
    expect(runEntity).toHaveBeenCalledOnce();
    expect(result.structuredContent).toMatchObject({
      action: "list",
      entity: "expense",
      pageSize: 10,
      nextCursor: null,
      totalCount: 0,
    });
    expect(recordDatabaseWrite).not.toHaveBeenCalled();
  });

  const nullKernel = {
    entityKernel: {
      // SAFETY: a pool-bound stand-in; the runner's after-commit work runs at once.
      db: fromAny<Database, object>({}),
      actorContext: null,
      usdaClient: null,
      upcLookupClient: null,
      services: null,
    },
  };

  it("defaults entity reads to identity summaries and keeps compact product ids", async () => {
    const product = mock(productWithFoodOut, {
      overrides: {
        externalIds: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            source: "amazon",
            kind: "asin",
            externalId: "B012345678",
            url: "https://www.amazon.com/dp/B012345678",
            isPrimary: true,
            createdAt: new Date("2026-01-01"),
            updatedAt: new Date("2026-01-01"),
          },
        ],
      },
    });
    const runEntity: ExecuteEntity = async () => ({
      action: "get",
      entity: "product",
      item: {
        ...product,
        attachments: [],
        sources: [],
      },
    });

    const result = await callMcpTool(
      kernelServer(runEntity),
      "entity_read",
      { action: "get", input: { entity: "product", id: product.id } },
      {},
      nullKernel,
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      action: "get",
      entity: "product",
      item: {
        id: product.id,
        name: product.name,
        externalIds: [
          {
            source: "amazon",
            kind: "asin",
            externalId: "B012345678",
            isPrimary: true,
          },
        ],
      },
    });
  });

  it("keeps explicit full entity reads complete and measures the compact default", async () => {
    const product = mock(productWithFoodOut, {
      overrides: { externalIds: [], notes: "synthetic detail ".repeat(40) },
    });
    const runEntity: ExecuteEntity = async () => ({
      action: "get",
      entity: "product",
      item: {
        ...product,
        attachments: [],
        sources: [],
      },
    });
    const [summary, full] = await Promise.all([
      callMcpTool(
        kernelServer(runEntity),
        "entity_read",
        { action: "get", input: { entity: "product", id: product.id } },
        {},
        nullKernel,
      ),
      callMcpTool(
        kernelServer(runEntity),
        "entity_read",
        {
          action: "get",
          input: {
            entity: "product",
            id: product.id,
            resultDetail: "full",
          },
        },
        {},
        nullKernel,
      ),
    ]);
    const summaryJson = JSON.stringify(summary.structuredContent);
    const fullJson = JSON.stringify(full.structuredContent);
    expect(summaryJson.length).toBeLessThan(fullJson.length);
    expect(fullJson).toContain(product.notes);
    expect(summary.content).toEqual([{ type: "text", text: summaryJson }]);
    expect(full.content).toEqual([{ type: "text", text: fullJson }]);
  });

  it("projects storage-only child ids out of generic entity results", async () => {
    const totals: NutritionTotals = withMacros({
      cost: { status: "unavailable", reason: "no_data" },
      nutrition: buildNutrition((key) =>
        key === "sodium"
          ? {
              status: "complete",
              lower: 0,
              upper: null,
              coverage: { covered: 1, total: 1 },
            }
          : { status: "pending", reason: "totals_missing" },
      ),
    });
    const mealRecipe = mock(mealRecipeOut, {
      overrides: { scaledTotals: totals },
    });
    const foodEntry = mock(mealFoodEntryOut, {
      overrides: {
        sourceKind: "manual",
        productId: null,
        ingredientId: null,
        name: "Greek yogurt",
      },
    });
    const meal = mock(entityFieldEnvelopeSchemas.meal.mcpList, {
      overrides: {
        recipes: [mealRecipe],
        foodEntries: [foodEntry],
        totals,
      },
    });
    const runEntity: ExecuteEntity = async () => ({
      action: "list",
      entity: "meal",
      items: [{ ...meal, displayImages: [] }],
      meta: { pageIndex: 0, pageSize: 10, totalCount: 1 },
    });

    const result = await callMcpTool(
      kernelServer(runEntity),
      "entity_read",
      { action: "list", input: { entity: "meal", resultDetail: "full" } },
      {},
      nullKernel,
    );
    const serialized = JSON.stringify(result.structuredContent);

    expect(result.isError).not.toBe(true);
    // A meal's own rows have no shortcode; these ids are their edit handles.
    expect(serialized).toContain(mealRecipe.id);
    expect(serialized).toContain(foodEntry.id);
    expect(serialized).toContain(mealRecipe.recipeId);
    expect(result.structuredContent).toMatchObject({
      items: [
        {
          foodEntries: [
            {
              sourceKind: "manual",
              name: "Greek yogurt",
              ledgerPartyId: foodEntry.ledgerPartyId,
            },
          ],
          totals: {
            nutrition: {
              sodium: { status: "complete", lower: 0 },
              protein: { status: "pending" },
            },
          },
        },
      ],
    });
  });

  it("drops the full USDA nutrient table from product and ingredient reads", async () => {
    const food = mock(foodSummary);
    expect(food.nutritionInfo.nutrientSummary).toBeDefined();
    // `externalIds: []` — the generator can't satisfy the source-slug refine.
    const product = mock(productWithFoodOut, {
      overrides: {
        fields: {
          food: {
            result: {
              kind: "live",
              decision: {
                outcome: { kind: "value", value: food },
                provenance: { kind: "computed" },
              },
            },
          },
        },
        externalIds: [],
      },
    });
    const ingredientSchema = entityFieldEnvelopeSchemas.ingredient.mcpDetail;
    const embedded = mock(ingredientSchema.shape.product.element, {
      overrides: {
        fields: {
          food: {
            result: {
              kind: "live",
              decision: {
                outcome: { kind: "value", value: food },
                provenance: { kind: "computed" },
              },
            },
          },
        },
        externalIds: [],
      },
    });
    const recipe = {
      ...mock(ingredientSchema.shape.appearsInRecipes.element),
      notes: "a headnote that repeats once per usage row",
    };
    const ingredient = mock(ingredientSchema, {
      overrides: { appearsInRecipes: [recipe], product: [embedded] },
    });
    const runEntity: ExecuteEntity = async (_context, command) =>
      command.entity === "product"
        ? {
            action: "get",
            entity: "product",
            item: {
              ...product,
              attachments: [],
              sources: [],
            },
          }
        : {
            action: "get",
            entity: "ingredient",
            item: {
              ...ingredient,
              attachments: [],
              sources: [],
            },
          };
    const server = kernelServer(runEntity);

    const productRead = await callMcpTool(
      server,
      "entity_read",
      {
        action: "get",
        input: {
          entity: "product",
          id: product.id,
          resultDetail: "full",
        },
      },
      {},
      nullKernel,
    );
    const ingredientRead = await callMcpTool(
      kernelServer(runEntity),
      "entity_read",
      {
        action: "get",
        input: {
          entity: "ingredient",
          id: ingredient.id,
          resultDetail: "full",
        },
      },
      {},
      nullKernel,
    );

    expect(productRead.isError).not.toBe(true);
    expect(ingredientRead.isError).not.toBe(true);
    const productJson = JSON.stringify(productRead.structuredContent);
    const ingredientJson = JSON.stringify(ingredientRead.structuredContent);
    expect(productJson).not.toContain("nutrientSummary");
    expect(productJson).toContain("nutrientsPer100");
    expect(ingredientJson).not.toContain("nutrientSummary");
    expect(ingredientJson).not.toContain("a headnote that repeats");
    expect(ingredientJson).toContain(recipe.id);
  });

  it("runs entity.commands independently and reports each outcome", async () => {
    const created = mock(productTopLevelOut, {
      overrides: { externalIds: [] },
    });
    const runEntity = vi.fn<ExecuteEntity>(async (_context, command) => {
      if (command.action !== "create" || command.entity !== "product")
        throw new Error("unexpected command");
      if (command.data.name === "boom") throw new Error("simulated failure");
      return {
        action: "create",
        entity: "product",
        item: { ...created, name: command.data.name },
        sideEffects: {},
      };
    });
    const recordDatabaseWrite = vi.fn(async () => {});
    const server = kernelServer(
      runEntity,
      observedMcpRuntime({ recordDatabaseWrite }),
    );

    const result = await callMcpTool(
      server,
      "entity",
      {
        action: "commands",
        input: {
          commands: [
            { action: "create", entity: "product", data: { name: "first" } },
            { action: "create", entity: "product", data: { name: "boom" } },
            { action: "create", entity: "product", data: { name: "third" } },
          ],
        },
      },
      {},
      nullKernel,
    );

    expect(result.isError).not.toBe(true);
    expect(runEntity).toHaveBeenCalledTimes(3);
    expect(result.structuredContent).toMatchObject({
      summary: { requested: 3, succeeded: 2, failed: 1 },
      results: [
        { index: 0, status: "succeeded", reference: created.id },
        { index: 1, status: "failed" },
        { index: 2, status: "succeeded", reference: created.id },
      ],
    });
    // Each command is its own single-command mutation, not one batch write.
    expect(recordDatabaseWrite.mock.calls).toEqual([
      ["entity.create"],
      ["entity.create"],
      ["entity.create"],
    ]);
  });

  it("runs each keyed member-session command as its own receipted operation", async () => {
    const observed = observedMcpRuntime({});
    const calls: Array<readonly [unknown, string | null]> = [];
    const executeOperation: typeof observed.executeOperation = (options) => {
      calls.push([
        options.operation,
        options.request.principal.context.headers.get("idempotency-key"),
      ]);
      return observed.executeOperation!(options);
    };
    await callMcpTool(
      kernelServer(vi.fn<ExecuteEntity>(), { ...observed, executeOperation }),
      "entity",
      {
        action: "commands",
        input: {
          commands: [
            { action: "create", entity: "product", data: { name: "first" } },
            { action: "update", entity: "product", id: "PRD-4K7M", data: {} },
          ],
        },
      },
      {
        headers: new Headers({ "idempotency-key": "synthetic-key" }),
        actorContext: buildActorContext(testUserId("session-user"), "mcp", {
          agentId: "member-session:synthetic",
        }),
      },
      nullKernel,
    );

    expect(calls).toEqual([
      [{ id: "entity.create", kind: "mutation" }, "synthetic-key/0"],
      [{ id: "entity.update", kind: "mutation" }, "synthetic-key/1"],
    ]);
  });
  it("projects summary references and full receipts without an expanded output read", async () => {
    const full = mock(productTopLevelOut, { overrides: { externalIds: [] } });
    const runEntity = vi.fn<ExecuteEntity>(
      async (_context, command, detail) => {
        if (command.action !== "create" || command.entity !== "product")
          throw new Error("Unexpected command");
        return {
          action: "create",
          entity: "product",
          item:
            detail === "reference"
              ? { id: full.id }
              : command.data.name === "Missing receipt identity"
                ? { name: command.data.name }
                : { id: full.id, name: command.data.name },
          appliedFields: ["name"],
          sideEffects: { derivedRefresh: { mode: "background" } },
        };
      },
    );
    const server = kernelServer(runEntity);
    const command = {
      action: "create",
      entity: "product",
      data: { name: "Synthetic batch product" },
    };
    const summary = await callMcpTool(
      server,
      "entity",
      { action: "commands", input: { commands: [command] } },
      {},
      nullKernel,
    );
    expect(summary.isError).not.toBe(true);
    expect(runEntity).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        ...command,
        data: expect.objectContaining(command.data),
      }),
      "reference",
    );
    expect(summary.structuredContent).toEqual({
      summary: { requested: 1, succeeded: 1, failed: 0 },
      results: [{ index: 0, status: "succeeded", reference: full.id }],
    });
    const detail = await callMcpTool(
      server,
      "entity",
      {
        action: "commands",
        input: { commands: [command], resultDetail: "full" },
      },
      {},
      nullKernel,
    );
    expect(detail.isError).not.toBe(true);
    expect(runEntity).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        ...command,
        data: expect.objectContaining(command.data),
      }),
      undefined,
    );
    expect(detail.structuredContent).toMatchObject({
      summary: { succeeded: 1, failed: 0 },
      results: [{ item: { item: { id: full.id, name: command.data.name } } }],
    });
    const invalidFull = await callMcpTool(
      server,
      "entity",
      {
        action: "commands",
        input: {
          commands: [
            { ...command, data: { name: "Missing receipt identity" } },
          ],
          resultDetail: "full",
        },
      },
      {},
      nullKernel,
    );
    expect(invalidFull.structuredContent).toMatchObject({
      summary: { succeeded: 0, failed: 1 },
      results: [{ status: "failed" }],
    });
  });
});
