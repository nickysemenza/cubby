import { MCP_DEFAULT_BATCH_MAX_ITEMS } from "@cubby/schemas/batch";
import { WAYFINDING_DOMAINS } from "@cubby/schemas/entity-definitions/definition-constants";
import { MAX_LIST_FILTER_IDS } from "@cubby/schemas/pagination";
import { SHORTCODE_PREFIX } from "@cubby/schemas/values/shortcode";
import type { Client } from "@modelcontextprotocol/client";
import {
  InMemoryTransport,
  type AuthInfo,
  type CacheHint,
  McpServer,
  createMcpHandler,
} from "@modelcontextprotocol/server";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { type JSONType, z } from "zod";

import {
  ENTITY_PREVIEW_MAX_CARDS,
  ENTITY_PREVIEW_RESOURCE,
} from "~/contracts/mcp.contract";
import { env } from "~/env";
import { APP_ORIGIN } from "~/lib/auth-constants";
import { MCP_TOOL_DECLARATIONS } from "~/server/generated/mcp-tool-data.gen";
import { MCP_TOOL_SOURCES } from "~/server/mcp/tool-binding";

let cachedEntityPreviewHtml: Promise<string> | undefined;

function loadEntityPreviewHtml(): Promise<string> {
  if (!cachedEntityPreviewHtml) {
    cachedEntityPreviewHtml = Promise.all([
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- preview HTML template loads only when an MCP Apps host reads ui://cubby/entity-preview.html.
      import("~/server/mcp/entity-preview.html?raw"),
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- inline design CSS loads only when an MCP Apps host reads ui://cubby/entity-preview.html.
      import("@cubby/design-tokens/inline-css.json"),
    ])
      .then(([{ default: template }, { default: inlineDesignCss }]) =>
        template
          .replace(
            "/* __CUBBY_DESIGN_TOKENS__ */",
            `${inlineDesignCss.brandCss}\n${inlineDesignCss.orchardCss}`,
          )
          .replace(
            "/* __CUBBY_WAYFINDING_DOMAINS__ */",
            JSON.stringify(WAYFINDING_DOMAINS),
          ),
      )
      .catch((error) => {
        cachedEntityPreviewHtml = undefined;
        throw error;
      });
  }
  return cachedEntityPreviewHtml;
}

const MCP_APPS_INSTRUCTIONS = `Cubby MCP Apps UI surface — compact Orchard inline preview cards for Cubby records.

Call \`entity_preview\` with \`{ action: "show", input: { shortcodes: [...] } }\` to display existing household records by shortcode (e.g. PRD-4K7M, RCP-4K7M, EXP-4K7M). The host displays the returned Cubby cards when supported; do not recreate them, substitute illustrative images, or claim rendering failed unless the host reports an error.`;

const MCP_APP_TOOL_SOURCES = Object.fromEntries(
  Object.entries(MCP_TOOL_SOURCES).filter(([, source]) =>
    Boolean(source.uiResourceUri),
  ),
);

import { verifyCubbyRequestState } from "./elicitation";
import { createCubbyEventsExtension } from "./events";
import { isMcpPrincipal, withMcpPrincipal } from "./principal-context";
import { registerCubbyResourceTemplates } from "./resources";
import {
  MCP_APPS_DESCRIPTION,
  MCP_APPS_TITLE,
  MCP_SERVER_DESCRIPTION,
  MCP_SERVER_TITLE,
  mcpServerIcons,
  mcpServerVersion,
} from "./server-card";
import { type McpServerSurface, mcpServerSurface } from "./static-results";
import { cubbyTasksExtension } from "./tasks";
import { installToolCallTelemetryHandler } from "./tools/tool-call-telemetry";
import { installMockStrippedListToolsHandler } from "./tools/tool-catalog";
import { compiledMcpTools, registerMcpTools } from "./tools/tool-registration";

const STATIC_CATALOG_CACHE_HINT: CacheHint = {
  ttlMs: 300_000,
  cacheScope: "public",
};

const loadPlaybookSkillSource = () =>
  // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- playbooks.gen.ts (~750 kB) loads only when a client lists or reads skills.
  import("./playbooks").then((mod) => mod.cubbySkillSource);

/**
 * SEP-2640 `io.modelcontextprotocol/skills` extension for Cubby's household
 * playbooks. `directoryRead` is omitted because Cloudflare MCP Portals do not
 * support `resources/directory/read`.
 */
const cubbySkillsExtension = new SkillsExtension({
  source: {
    async list(params, ctx) {
      return (await loadPlaybookSkillSource()).list(params, ctx);
    },
    async get(uri, ctx) {
      return (await loadPlaybookSkillSource()).get(uri, ctx);
    },
    async read(uri, ctx) {
      return (await loadPlaybookSkillSource()).read(uri, ctx);
    },
    async listResources(ctx) {
      const source = await loadPlaybookSkillSource();
      return source.listResources ? source.listResources(ctx) : [];
    },
  },
  cacheHint: STATIC_CATALOG_CACHE_HINT,
  strict: true,
});

const CATALOG_CACHE_HINTS = {
  "server/discover": STATIC_CATALOG_CACHE_HINT,
  "tools/list": STATIC_CATALOG_CACHE_HINT,
  "resources/list": STATIC_CATALOG_CACHE_HINT,
  "resources/templates/list": STATIC_CATALOG_CACHE_HINT,
} as const;

/**
 * MCP Server for Cubby inventory and product management.
 *
 * Each tool compiles once per isolate, on its first call or listing
 * (`registerMcpTools`); the McpServer and transport are per request — the SDK's `connect()` runs once per
 * instance, and a stateless transport cannot be reused.
 */

const shortcodePrefixInstructions = Object.entries(SHORTCODE_PREFIX)
  .map(([entity, prefix]) => `- ${prefix} ${entity}`)
  .join("\n");

export const MCP_SERVER_INSTRUCTIONS = `Cubby MCP — personal pantry, recipe, and meal-planning API.

Generated capability tools, \`entity_read\`, and \`entity\` take {action, input}; their descriptions list each action. Use action "describe" with input.actions (plus optional input.entity to narrow entity-polymorphic schemas, and input.includeOutputSchema: true when output schemas are needed) to inspect full action schemas. \`entity_read\`, \`entity_graph_read\`, and \`field_explanation\` use uniform \`{ entity, id }\` selectors inside \`input\`; entity-kernel schemas are also published at entities://catalog. This text names actions as tool.action. Read-only tools hold only reads, so they are safe to auto-approve.

Entity ids are public shortcodes, not uuids. Every top-level entity id you receive back from a tool and every entity relationship id you fill in is a short prefixed code (e.g. PRD-4K7M) — the uuid primary key behind it never crosses this API. The prefix names the entity, so a code is self-describing:
${shortcodePrefixInstructions}
A code with the wrong prefix for the field it's passed to (a LOC- code where a tool wants a product) is rejected by input validation before the tool runs, so a mismatched or unresolvable code never reaches a write.

Public outputs omit storage-only child-row and diagnostic ids when no shortcode exists. Three narrow exceptions retain a raw sub-entity id because it is the follow-up write handle: a meal's own rows (a food entry's \`id\` and a recipe occurrence's \`id\` or \`mealRecipeId\`, from entity_read on meal, the nutrition_read entry reads and meal writes), nutrition_read.recipe_usages returns a section \`lineId\`, and a product's \`unitMappings[]\` rows (from entity_read on product) keep their row \`id\` so resending it updates that mapping in place instead of deleting and recreating it. Entity write inputs may accept those raw sub-entity ids when editing an existing section, line, mapping, or meal-recipe row. USDA \`fdc_id\` is an external USDA identifier rather than a Cubby id.

Workflow tips:
- For household workflows, use the MCP Skills extension (\`skills/list\`, \`skills/get\`, \`skill://\` resources) or call playbook.list and playbook.get on clients without Skills support.
- For visual record cards in MCP Apps clients, call entity_preview.show with 1–${ENTITY_PREVIEW_MAX_CARDS} shortcodes; ordinary data reads stay on entity_read.
- Reads go through entity_read ({action:"list", input:{entity:"product"}} or {action:"get", input:{entity:"product", id:"PRD-…"}}), writes through entity ({action:"create", input:{entity:"product", data:{…}}}); consult entity({action:"describe", input:{actions:["create"], entity:"recipe"}}) or entity_read({action:"describe", input:{actions:["list"], entity:"product"}}) when an entity/action schema is unclear. search_read.global searches every indexed entity at once. Project, task, and expense records use the same two tools; a project's markdown notes come back from entity_read.get(project).
- For known shortcodes of one kind, use entity_read.list with \`filters: { ids: [...] }\` (up to ${MAX_LIST_FILTER_IDS} ids) and follow nextCursor, or entity_read.get with \`{ items: [...] }\` (up to ${MCP_DEFAULT_BATCH_MAX_ITEMS} gets, including mixed entities or per-item error/missing handling; same-entity gets with matching fields and detail execute as one set-based read).
- Ingredients and plants: batch-resolve names with entity.resolve ({entity:"ingredient", names} or {entity:"plant", plants}) instead of one search+create per name. A Planting names its Plant, never free-text variety. entity_read.resolve {entity:"vendor", names} reads a merchant name's Vendor by name or alias, reports a name Vendors share as ambiguous, and never creates one.
- Meals: nutrition.plan_recipe returns \`mealRecipeId\`; use that occurrence id (not recipeId) with nutrition.update_recipe or nutrition.remove_recipe. Entity meal reads return the same ids as \`recipes[].id\`, and food entry ids as \`foodEntries[].id\`.
- Diary: log one eating event with nutrition.log_meal, all eaters, foods and recipe portions together, with one \`idempotencyKey\` per event that you reuse only to retry it. Put what the person said in a food's \`evidence\`. To correct past entries, find them with nutrition_read.intake_range, review nutrition_read.preview_entry_change with the member, then pass its \`fingerprint\` to nutrition.apply_entry_change. Never merge look-alike entries unasked.
- Products: usdaFdcId reflects either an explicit fdc_id or a barcode-resolved USDA link. A product carries a SET of barcodes as \`gtin\` external ids, canonical GTIN-14; \`primaryGtin\` is the one that stands for it, and the \`upc\` write field sets that slot in any encoding. Use entity_read.list with sort=[{orderBy:"dataQuality",direction:"asc"}] (ascending = defects first, then lowest 0–100 score; every scored entity accepts it, plus dataStatus/dataGap/dataScoreBand filters) for enrichment worklists, entity.update with externalIds patch items ({op:"add"|"replace"|"remove", key:{source,kind,externalId}}) for slot-safe typed identifier changes, product_enrichment_read.fetch_page_markdown ({productId} or {url}) to read public product pages before escalating to signed-in Chrome, and product_enrichment_read.external_id_collisions for exact (source, kind, externalId) checks before adding identity. A Vendor's Product identifiers go under its issuer source (the Vendor's identifierIssuer, also each collision result's issuer); a new identifier under another source that Vendor owns is refused when the Vendor has a flagged issuer. entity_read.get(product) with resultDetail "full" is the detailed media read; product_enrichment.verify_images is the explicit R2 integrity check. For Product groups (sizes/versions of a maker's same item), call product_enrichment_read.versions to read every group in one call (it leaves out ungrouped Products), or product_enrichment_read.group with \`{ ids: [...] }\` (or \`{ id }\`) to check specific Products including ungrouped ones.
- Recipes: prefer nutrition.create_from_text for pasted prep sheets; use entity.create(recipe) when you already have ingredient ids.
- Interactive: use product_enrichment_read.search when nutrition mapping requires a choice among plausible USDA records; it returns ranked candidates, so present the top few and let the member pick one before linking. Use nutrition_read.get_shopping_list when the user asks what to buy for planned meals in a date range; its checks are temporary and are not saved as manual shopping items.
- Research and reconciliation: start with machinery_read.needs_you for open member questions, entity_read.list (using each entity's research-queue saved view) for catalog/record gaps, and work.retailer_shortlist for login-gated retailer capture. Read evidence, retain research links and excerpts in ordinary notes, and ask the member about material ambiguity. Automatic Mail import runs only for mailboxes the member switched on; paid model work draws from the household AI budget, and ai_funding_read.status reports household-wide frontier AI funding (Claude credit with any recorded refusal, the paid budget, the ChatGPT plan). Runs record imports and model work; read their status and findings through run_read.work_snapshot.
- Problems: activity_read.report with countsOnly=true summarizes every integrity detector, and with a type returns that detector's items (e.g. type="orphanedProducts").
- Ledger shape: \`Expense → Purchase ← FinancialTransaction → FinancialAccount\`, with \`Vendor ──< Purchase\`. ALL spend lives on \`Expense.cost\`; a \`Purchase\` is one vendor order, receipt, or deliberately separate purchase event (not a card charge), and its \`statedTotal\` is literal vendor paperwork that is never summed into spend. Financial Transactions are settlement evidence only: matching paperwork or Expense totals does not prove payment.
- Reconciling a vendor export against the ledger: finance_read.match (read-only, ranks candidates for the whole batch) → entity.update(expense) to set vendor/orderId on what you confirm, or finance.split_with_delta when one ledger row aggregates several export lines. Never write from a match without confirming it — and run the match before entity.create(expense), since the row you are about to add usually already exists under a different name.
- Reconciling a purchase against its paperwork: entity.update(purchase) records \`statedTotal\`; linked posted refund transactions produce the neutral \`refund_adjusted\` reconciliation status when they exactly explain a lower Expense total. Agent work lists unexplained Purchase differences.
- Purchase completeness: start with entity_read.list(purchase), filtering dataStatus="needs_data" and optionally dataGap. Purchase and Product outputs carry computed dataQuality; linked Product gaps and exceptions are returned separately on Purchases with targetType/targetId so mutations can address the owning entity without changing the Purchase's own status. Use data_exception.set_exception only for source-backed negative knowledge, and give documentKind when image.attach_file targets a Purchase.
- Image attachments: image.attach_file and image.attach_existing accept every declared direct-image target. For local files, call image.create_file_upload, PUT each successful item with its declared Content-Type, then pass the returned uploadIds to image.attach_file. Specify role cover for Cookbook covers and logo for Vendor logos; replacement happens only after image validation succeeds. Galleries default to role attachment. Provide a deterministic idempotencyKey for retries and the freshly read expectedImageCount for Product gallery writes; a mismatch is a precondition failure and attaches nothing. MIME/signature conflicts are rejected; product_enrichment.verify_images backfills and checks stored Product files without making ordinary entity_read.get(product) reads contact R2.
- Financial settlement is separate evidence: FinancialTransaction amounts never enter spend. A Purchase is the vendor order/receipt; it may have several FTX- rows (installments, refunds, split tender). Use entity_read.list(financialTransaction) with purchaseId to inspect those rows.
- Household contribution accounting uses standard entities: Expense beneficiaries/funders describe who consumed and initially funded existing cost; LedgerTransfer records later movement between Ledger Parties and owns its complete normalized-claim and evidence-transaction sets. LPY-/LTR- records use entity_read/entity rather than search_read.global; they are not indexed for semantic search.
- Ledger imports are client-orchestrated through standard mutations. Independent creates/updates may use entity.commands; there is intentionally no custom cross-record transactional importer. Retry with the same normalized Source Claim and use a reviewed disambiguator for legitimate indistinguishable duplicates.
- Financial evidence: load the financial-evidence-import playbook for Monarch MCP or Monarch, Mint, Copilot and Apple Card exports. Submit normalized observations through finance.record, preserving scoped provider identities, original fields and stable collection positions. Cubby owns downstream matching, Suggestions and guarded booking; inspect retained collection counts and receipts instead of chaining transaction creation, attachment or Expense writes after intake. Evidence retention, settlement matching and spending completeness are separate outcomes. Scheduled sync requires verified historical reconciliation and explicit member enablement.
- Every paged read (entity_read.list and search, and each generated list) takes \`cursor\` and \`pageSize\`, returns \`pageSize\`, \`nextCursor\` (pass it back unchanged as \`cursor\` with the same filters; null on the last page), \`totalCount\` when known and \`truncated\` when the page ended early under the response size cap. Generated lists return compact rows by default; pass \`fields\` or \`resultDetail: "full"\` for more. Every other action documents its own batch behavior.
- structuredContent is canonical; text content mirrors the same JSON.`;

let entityCatalogText: string | undefined;

/**
 * The `entities://catalog` document. It is static per deploy and converting
 * every kernel action's input costs about a megabyte of JSON, so it is built
 * once per isolate on first read.
 */
async function entityCatalog(): Promise<string> {
  if (entityCatalogText !== undefined) return entityCatalogText;
  const compiled = compiledMcpTools(MCP_TOOL_SOURCES, MCP_TOOL_DECLARATIONS);
  const kernelTools = await Promise.all(
    (["entity_read", "entity"] as const).map(async (name) => {
      const tool = compiled.find((candidate) => candidate.name === name);
      await tool?.load();
      return [name, tool, await MCP_TOOL_SOURCES[name]!.load()] as const;
    }),
  );
  // The kernel's entity roster loads with the kernel, not with every server.
  const { ENTITY_KERNEL_ENTITIES } =
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the kernel's entity roster loads with the kernel, not with every server.
    await import("~/server/entity-kernel/contracts");
  entityCatalogText = JSON.stringify({
    entities: ENTITY_KERNEL_ENTITIES,
    actions: Object.fromEntries(
      kernelTools.flatMap(([name, tool, binding]) => {
        return Object.entries(binding.actions).flatMap(
          ([action, actionBinding]) => {
            const input = tool?.actions.get(action)?.input;
            return "kernel" in actionBinding && input
              ? [
                  [
                    `${name}.${action}`,
                    {
                      writes: name === "entity",
                      inputSchema: z.toJSONSchema(input, {
                        unrepresentable: "any",
                        io: "input",
                      }),
                    },
                  ],
                ]
              : [];
          },
        );
      }),
    ),
  });
  return entityCatalogText;
}

function registerEntityCatalog(server: McpServer) {
  server.registerResource(
    "entities_catalog",
    "entities://catalog",
    {
      title: "Cubby Entity Catalog",
      description:
        "The entity-kernel contract: supported entities, the entity_read / entity actions, and each action's precise JSON Schema.",
      mimeType: "application/json",
      cacheHint: STATIC_CATALOG_CACHE_HINT,
    },
    async () => ({
      contents: [
        {
          uri: "entities://catalog",
          mimeType: "application/json",
          text: await entityCatalog(),
        },
      ],
    }),
  );
}

function registerEntityPreviewResource(server: McpServer) {
  server.registerResource(
    "entity_preview",
    ENTITY_PREVIEW_RESOURCE,
    {
      title: "Cubby Orchard Entity Preview",
      description:
        "Compact, read-only Orchard inline previews of Cubby records.",
      mimeType: "text/html;profile=mcp-app",
      cacheHint: STATIC_CATALOG_CACHE_HINT,
    },
    async () => ({
      contents: [
        {
          uri: ENTITY_PREVIEW_RESOURCE,
          mimeType: "text/html;profile=mcp-app",
          text: await loadEntityPreviewHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
              csp: {
                connectDomains: [],
                resourceDomains: [new URL(env.R2_PUBLIC_URL).origin],
              },
            },
            "openai/ui": {
              availableDisplayModes: ["inline"],
            },
            "openai/widgetDescription":
              "Compact Cubby Orchard inline card(s) displaying household records with photo, status badge, key facts, linked shortcodes, and a direct Open in Cubby link.",
          },
        },
      ],
    }),
  );
}

export function createMcpServer(surface: McpServerSurface = "full") {
  const appsOnly = surface === "apps";
  const server = new McpServer(
    {
      name: appsOnly ? "cubby-apps" : "cubby",
      version: mcpServerVersion(),
      title: appsOnly ? MCP_APPS_TITLE : MCP_SERVER_TITLE,
      description: appsOnly ? MCP_APPS_DESCRIPTION : MCP_SERVER_DESCRIPTION,
      websiteUrl: APP_ORIGIN,
      icons: mcpServerIcons(),
    },
    {
      instructions: appsOnly ? MCP_APPS_INSTRUCTIONS : MCP_SERVER_INSTRUCTIONS,
      capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } },
      cacheHints: CATALOG_CACHE_HINTS,
      ...(!appsOnly
        ? {
            extensions: [
              cubbySkillsExtension,
              createCubbyEventsExtension(),
              cubbyTasksExtension,
            ],
            requestState: {
              verify: verifyCubbyRequestState,
            },
          }
        : {}),
    },
  );

  registerMcpTools(
    server,
    appsOnly ? MCP_APP_TOOL_SOURCES : MCP_TOOL_SOURCES,
    MCP_TOOL_DECLARATIONS,
  );
  if (!appsOnly) {
    registerEntityCatalog(server);
    registerCubbyResourceTemplates(server);
  }
  registerEntityPreviewResource(server);
  installToolCallTelemetryHandler(server);
  installMockStrippedListToolsHandler(server, surface);
  return server;
}

/** Run one introspection call against a throwaway in-process client/server pair. */
async function introspect<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const [{ Client }, { createMcpClientValidator }] = await Promise.all([
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the MCP client SDK loads only for in-process catalog introspection, never for incoming MCP requests.
    import("@modelcontextprotocol/client"),
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the client schema validator loads only for in-process catalog introspection.
    import("./validation"),
  ]);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  const client = new Client(
    { name: "cubby-introspect", version: "1.0.0" },
    { jsonSchemaValidator: createMcpClientValidator() },
  );

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  try {
    return await fn(client);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

/** Introspect the live tool catalog (same JSON external MCP clients see). */
export async function listMcpToolCatalog() {
  return introspect((client) => client.listTools());
}

/** Introspect the live resource catalog (entity catalog and playbooks). */
export async function listMcpResourceCatalog() {
  return introspect((client) => client.listResources());
}

const httpHandler = createMcpHandler(() => createMcpServer("full"), {
  // Modern (2026-07-28+) protocol only: a 2025-era `initialize` handshake
  // gets the unsupported-protocol-version error naming the served revisions.
  legacy: "reject",
  // The private Worker binding closes its database client when fetch
  // returns, so a response must not stream past dispatch.
  responseMode: "json",
});

const appsHttpHandler = createMcpHandler(() => createMcpServer("apps"), {
  legacy: "reject",
  responseMode: "json",
});

/**
 * Each request gets a fresh server with the authenticated caller context.
 * `parsedBody` is the JSON-RPC message the ingress already read under the
 * SDK's size limit, so the SDK does not read the body again.
 */
export function handleMcpRequest(
  request: Request,
  parsedBody: JSONType | undefined,
  authInfo: AuthInfo,
  scope?: "purchase_repair",
): Promise<Response> {
  // `?surface=apps` serves only MCP App UI tools + resources on the same
  // OAuth-protected `/api/mcp` resource so clients can pair it with a
  // Code-Mode portal without duplicating all operational tools in context.
  if (scope === "purchase_repair")
    return Promise.resolve(new Response(null, { status: 401 }));
  const handler =
    mcpServerSurface(request) === "apps" ? appsHttpHandler : httpHandler;
  // An undefined `parsedBody` makes the SDK read the body itself.
  const principal: unknown = authInfo.extra?.principal;
  const dispatch = () => handler.fetch(request, { authInfo, parsedBody });
  return isMcpPrincipal(principal)
    ? withMcpPrincipal(principal, dispatch)
    : dispatch();
}
