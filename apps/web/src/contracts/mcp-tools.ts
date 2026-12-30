import {
  productMcpOut as productTopLevelMcpEntityOut,
  productMcpDetailOut as productWithFoodMcpEntityOut,
} from "@cubby/schemas/entities/product";
import { entitySchema } from "@cubby/schemas/entity";
import { entityConnectionsInput } from "@cubby/schemas/entity-connections";
import { entityGraphInputSchema } from "@cubby/schemas/entity-graph";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import { fieldExplanationInput } from "@cubby/schemas/field-explanation";
import { anyShortcodeSchema } from "@cubby/schemas/identifiers";
import { mailCoverageInput } from "@cubby/schemas/mail-coverage";
import {
  mcpUsdaFoodListItemOut,
  recipeAvailabilityMcpOut,
  usdaFoodMcpListOut,
  usdaFoodMcpOut,
} from "@cubby/schemas/mcp";
import { traceInput } from "@cubby/schemas/observability";
import {
  photoGroupProposal,
  photoGroupProposalList,
  proposePhotoGroupsOutput,
  reviewPhotoGroupsOutput,
  type PhotoGroupProposalList,
} from "@cubby/schemas/photo-import-run";
import { photoRunDefaults } from "@cubby/schemas/photo-run-input";
import {
  plotShipmentRowsInputSchema,
  plotExpenseRowsInputSchema,
} from "@cubby/schemas/plot";
import {
  productLookupUpcOut,
  productFindOrCreateByUPCOut,
} from "@cubby/schemas/product";
import {
  recipesUsingIngredientOut,
  recipeTagsOut,
  recipeRefOut,
} from "@cubby/schemas/recipe";
import { lazyEntries } from "@cubby/schemas/values/record";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import { auditLogContract } from "~/contracts/audit-log.contract";
import { entityGraphContract } from "~/contracts/entity-graph.contract";
import { fieldExplanationContract } from "~/contracts/field-explanation.contract";
import {
  mcpActionOverride,
  type McpActionOverride,
} from "~/contracts/mcp-define";
import {
  mcpItemsEnvelope,
  slimUsdaFood,
  slimUsdaFoodListItem,
} from "~/contracts/mcp-projections";
import { mcpContract } from "~/contracts/mcp.contract";
import { healthContract } from "~/domains/health/health.contract";
import { householdContributionContract } from "~/domains/household-contribution/household-contribution.contract";
import { imageUploadContract } from "~/domains/image/image-upload.contract";
import { imageContract } from "~/domains/image/image.contract";
import { ingredientContract } from "~/domains/ingredient/ingredient.contract";
import { mealContract } from "~/domains/meal/meal.contract";
import { photoImportContract } from "~/domains/photo-import/photo-import.contract";
import { plotContract } from "~/domains/plot/plot.contract";
import { productContract } from "~/domains/product/product.contract";
import { purchaseImportContract } from "~/domains/purchase-import/purchase-import.contract";
import { rankingContract } from "~/domains/ranking/ranking.contract";
import {
  recipeContract,
  recipeAvailabilityContract,
} from "~/domains/recipe/recipe.contract";
import { runContract } from "~/domains/run/run.contract";
import { searchContract } from "~/domains/search/search.contract";
import { sourceTransactionRecordContract } from "~/domains/transaction-import/source-transaction-record.contract";
import {
  usdaFoodContract,
  usdaSuggestionReason,
} from "~/domains/usda-food/usda.contract";
import { workQueueContract } from "~/domains/work-queue/work-queue.contract";
import { workContract } from "~/domains/work/work.contract";

const usdaFoodLookupOut = z.object({ food: usdaFoodMcpOut });
const usdaFood = <TInput>(output: { food: TInput | null }) => ({
  food: output.food ? slimUsdaFood(output.food) : null,
});

// The meal tree needs the occurrence ID. MCP only discloses the blocked line.
const mcpUnexpandedSubRecipes =
  mealContract.ops.getShoppingList.output.shape.unexpanded.element
    .omit({ mealRecipeId: true })
    .array();

const shortcodeEntitySchema = z.enum(shortcodeEntities);
const anyEntityShortcodeSchema = anyShortcodeSchema(shortcodeEntities);

/** Uniform `{ entity, id }` selector for MCP graph roots and field explanations. */
const mcpShortcodeEntityRef = z
  .strictObject({
    entity: shortcodeEntitySchema,
    id: z.string().meta({
      pattern: z.toJSONSchema(anyEntityShortcodeSchema).pattern,
    }),
  })
  .superRefine((ref, ctx) => {
    const parsed = parseShortcode(ref.id);
    if (!parsed || parsed.type !== ref.entity) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "expected a shortcode for the declared entity",
      });
    }
  });

const mcpExplainEntityRef = z
  .strictObject({
    entity: entitySchema,
    id: z.string().min(1),
  })
  .superRefine((ref, ctx) => {
    if (ref.entity === "usda-food") return;
    const parsed = parseShortcode(ref.id);
    if (!parsed || parsed.type !== ref.entity) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "expected a shortcode for the declared entity",
      });
    }
  });

const mcpEntityGraphInput = entityGraphInputSchema
  .omit({ roots: true })
  .extend({
    roots: z.array(mcpShortcodeEntityRef).min(1).max(25),
  });

const mcpEntityConnectionsInput = entityConnectionsInput
  .extend({
    entity: shortcodeEntitySchema
      .optional()
      .describe(
        "Optional entity kind matching the shortcode prefix of `id`, for uniform `{ entity, id }` calls.",
      ),
  })
  .superRefine((value, ctx) => {
    if (!value.entity) return;
    const parsed = parseShortcode(value.id);
    if (!parsed || parsed.type !== value.entity) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "expected a shortcode for the declared entity",
      });
    }
  });

const mcpTraceInput = traceInput
  .extend({
    entity: shortcodeEntitySchema
      .optional()
      .describe(
        "Optional entity kind matching the shortcode prefix of `id`, for uniform `{ entity, id }` calls.",
      ),
  })
  .superRefine((value, ctx) => {
    if (!value.entity) return;
    const parsed = parseShortcode(value.id);
    if (parsed && parsed.type !== value.entity) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "expected a shortcode for the declared entity",
      });
    }
  });

const mcpFieldExplanationInput = mcpExplainEntityRef.safeExtend({
  field: fieldExplanationInput.shape.field,
  displayedResult: fieldExplanationInput.shape.displayedResult,
  scope: mcpExplainEntityRef.optional(),
  surface: fieldExplanationInput.shape.surface,
});

/** MCP-only metadata: kernel verbs, tool descriptions, and schema/output shaping. */
export const MCP_TOOL_DESCRIPTIONS = {
  shop_read: {
    description:
      "Read live orders and shipments from the calling member’s connected Shop account, its connection status and rate-limit state, and a materialized shopOrder's raw payload with linked shipments, expenses and mapped products.",
  },
  shop: {
    description:
      "Start or join Shop account sync and historical backfill Runs for the calling member, or link a materialized ShopOrder to its live Purchase.",
  },
  observability_read: {
    description:
      "Read household system topology, source intake coverage, and data quality overviews. Quiet hours serve the retained snapshot unless forceRefresh is set.",
  },
  plot: {
    description:
      "Start with plot.catalog for available metrics and presets. Query day, week or month totals and compatible breakdowns across household domains. Use plot.events for attended outings on the same dates. Event markers never change totals.",
  },
  machinery_read: {
    description:
      "Read the household pulse, background work, scheduled jobs and open Needs you questions.",
  },
  machinery: {
    description:
      "Answer open Needs you questions with one of their offered actions, or run one ready background work item now.",
  },
  activity: { description: "What changed recently, and what needs fixing." },
  ai: {
    description: "Agent-facing AI operations, usage, and suggestion work.",
  },
  ai_funding: {
    description:
      "Clear recorded household-wide frontier AI funding refusals (every feature's frontier chat calls, not only Mail import); read funding with ai_funding_read.status. Call only on the member's explicit instruction.",
  },
  data_exception: {
    description:
      "Explicit negative knowledge on one completeness check of a Product, Vendor, Purchase, FinancialTransaction, or Expense; each call returns the recomputed dataQuality.",
  },
  entity: {
    description:
      "Write household entities: create, update, delete, merge, bulk-update, link/unlink an attachable relation, run up to 50 creates/updates at once, resolve-or-create ingredient and plant names, receive, add, discard and move household inventory (these change recorded stock; ordinary household use does not), and repoint a Product's project-use history. Reads are entity_read. A field's own description in the schema (e.g. product.tags) states its contract — follow it rather than a pattern seen on other records.",
  },
  entity_graph_read: {
    description:
      "Read declared relationships and physical connections, with pagination and the edge disposition for a proposed delete or merge.",
  },
  entity_read: {
    description:
      "Read household entities: get one, list or search a kind, preview a create or a link change without writing, read an attachable relation or one-hop connections, and resolve Product names or external ids and Vendor names or aliases. Project, budget, tool and spend rollups, the task backlog (actionable tasks, summary, maintenance history) and the inventory receiving context are read here too. Every action is read-only. Ingredient usuallyOnHand means assumed planning availability; recorded inventory remains separate. Recipe availability includes planning coverage and incomplete-quantity warnings. Consult entities://catalog only when the schema leaves a supported entity/action unclear.",
  },
  field_authority: {
    description:
      "Who decides a field Cubby fills: keep a value Cubby set, clear it so Cubby tries again, or release yours; a Member session records researched values here. Reads are field_authority_read.",
  },
  field_explanation: {
    description:
      "Explain a named field using its contract and current record context.",
  },
  calendar: {
    description:
      "Read the unified household calendar window (meals, tasks, spending, projects, garden plantings, and shipment deliveries/ETAs) with optional kind and household-member filters, read schedule timelines, and inspect or clear CalDAV feed delivery markers.",
  },
  finance: {
    description:
      "Apply uniquely supported financial evidence, or a member's explicit booking of one posted transaction, through server checks. Ambiguous or changed accepted facts remain review work. Also re-attributes existing Expense money within purchases (link, split with delta, reclassify a document, confirm an inventory beneficiary) and reads expense analytics and settlement candidates; no action creates money or moves it to another vendor.",
  },
  image: {
    description:
      "Files and images on declared image-bearing records. Galleries append; role cover replaces a Cookbook cover and role logo replaces a Vendor logo after image validation succeeds.",
  },
  imports: {
    description:
      "Confirm Vendor import identity, fetch a representative logo from a Vendor's public website after reviewing the resolved site, or durably ingest retailer order captures and settle each ready order.",
  },
  work: {
    description:
      "Read prioritized household work shortlists, set-based bulk retailer order previews, and compact capture-to-settlement convergence receipts.",
  },
  maintenance: {
    description:
      "Inspect and repair operational state when the member asks. These actions can read diagnostics, retry work, or change retained support data.",
  },
  coaching_read: {
    description: "Review nutrition history, trends and coaching decisions.",
  },
  coaching: {
    description:
      "Preview and apply historical nutrition batches. Use a dry run before writing.",
  },
  entity_preview: {
    description:
      "Show compact Orchard inline preview cards of existing household records by shortcode (MCP Apps UI). Use deliberately when the member asks to see records or visual context helps; ordinary reads stay on entity_read. The host displays the returned Cubby cards when supported. Do not recreate them, substitute illustrative images, or claim rendering failed unless the host reports an error.",
  },
  health: {
    description:
      "Read health measurements and series from the household Health archive.",
  },
  nutrition: {
    description:
      "Daily intake, meal preparations, and shopping needs, plus recipe nutrition, costing, availability, imports from text or URLs, line patches and reverse lookups.",
  },
  playbook: {
    description:
      "Cubby's household playbooks. Call playbook.list to discover workflows and playbook.get to read the matching instructions.",
  },
  product_enrichment: {
    description:
      "Product identity upkeep: image integrity, match proposals, and Product groups (sizes/versions of a maker's same item). Use product_enrichment_read.versions to read every Product group in one call (it leaves out ungrouped Products), or product_enrichment_read.group with `id` or `ids` for specific Products including ungrouped ones. USDA FoodData Central records (the external nutrition source a Product maps to by `fdc_id`) are read here. Product facts and identifier slots are written with entity.update; preserve research in `notes` inside `data`.",
  },
  purchase_import: {
    description:
      "Import a purchase from its source: prepare then commit one immutable import plan; confirm a merchant's Vendor; reclassify a Purchase document; control the member's Mail import and Mail discovery. A member's Claude/Codex session and Pi's Mail import use the same writers. set_mail_import, discover_mail and crawl_mail_history require the member's explicit instruction.",
  },
  run: {
    description:
      "Control Runs (Mail import, photo inventory, or a member's import); read one with run_read.work_snapshot. For local photos use create_run, admit_batch for additional batches, stage_upload, PUT the files, finalize_upload and seal_batch. Use propose_groups for initial grouping. In a member session, read run_read.proposals and use save_groups for requested edits, including member-reviewed drafts. Resolve answered concerns with resolve_concern. Only on explicit instruction use approve_groups to finish review or commit_group to skip it. Continue an existing prepared import with commit_prepared and its original operation IDs when its resolutions are known. approve/reject require the member's explicit instruction.",
  },
  search: {
    description:
      "Search across indexed entities, compare similarity candidates, and diagnose or request repair of search embeddings.",
  },
  shipments: {
    description:
      "Retain source-backed package tracking evidence without changing money or inventory, and read, sync or register Shipments with the member's Parcel tracking account.",
  },
  spending_classification_write: {
    description:
      "Preview and apply reviewed spending-classification changes atomically.",
  },
  outing_read: {
    description:
      "Read Outing expense links, Place subtree outing roll-ups, and Artist lineup/hierarchy/merch activity.",
  },
  outing: {
    description:
      "Manage Outing sets, per-member outing/set attendance and ratings, linked ticket expenses, and Product-to-Artist links.",
  },
  ranking_read: {
    description:
      "Read pairwise ranking leaderboards, next recommended matchups, comparison history, head-to-head insights, equal-weight household consensus, rateable product categories, and the experiences, notes and scores members logged for products.",
  },
  ranking: {
    description:
      "Log, edit and correct times members tried a product with their scores and notes, and record or void pairwise ranking comparisons for attended outing sets, eaten recipes and tried products.",
  },
  utility_read: {
    description:
      "Read utility bills by service with a check of each against the meter's daily readings. Graph the readings with plot.query `utility.*` measures.",
  },
  utility: {
    description:
      "Record daily electricity, gas and water readings, and utility bills. Use a dry run before writing.",
  },
} as const;

// Review writes return receipts. Full drafts remain available by key through proposals.
const reviewReceipt = reviewPhotoGroupsOutput.omit({
  proposals: true,
  unassignedImageIds: true,
});
const reviewWrite = {
  output: reviewReceipt,
  project: (out: z.output<typeof reviewPhotoGroupsOutput>) =>
    reviewReceipt.parse(out),
};

const photoProposalSummary = z.object({
  nextCursor: photoGroupProposalList.shape.nextCursor,
  runId: photoGroupProposalList.shape.runId,
  runStatus: photoGroupProposalList.shape.runStatus,
  proposalCount: z.number(),
  unassignedImageCount: z.number(),
  conflictedGroupCount: z.number(),
  failedGroupCount: z.number(),
  groupsNeedingRepair: z.array(
    z.object({
      groupKey: z.string(),
      conflict: photoGroupProposal.shape.conflict,
      lastError: z.string().nullable(),
    }),
  ),
  savedGroupKeys: z.array(z.string()).optional(),
  frozenGroupKeys: z.array(z.string()).optional(),
});
const summarizePhotoProposals = (list: PhotoGroupProposalList) => ({
  runId: list.runId,
  runStatus: list.runStatus,
  nextCursor: list.nextCursor,
  proposalCount: list.proposals.length,
  unassignedImageCount: list.unassignedImageIds.length,
  conflictedGroupCount: list.proposals.filter((p) => p.conflict?.length).length,
  failedGroupCount: list.proposals.filter((p) => p.lastError).length,
  groupsNeedingRepair: list.proposals
    .filter((p) => p.conflict?.length || p.lastError)
    .slice(0, 8)
    .map((p) => ({
      groupKey: p.groupKey,
      conflict: p.conflict?.slice(0, 8) ?? null,
      lastError: p.lastError?.slice(0, 2000) ?? null,
    })),
});

/** Each override is built when its action binds, so a call loads one contract. */
export const MCP_ACTION_OVERRIDES = lazyEntries({
  // The report UI numbers pages from one. MCP cursors use zero-based page indices.
  "plot.expenseRows": () =>
    mcpActionOverride(plotContract.ops.expenseRows, {
      input: z
        .object(plotExpenseRowsInputSchema.shape)
        .omit({ page: true })
        .extend({ pageIndex: z.number().int().nonnegative().default(0) }),
      mapInput: ({ pageIndex, ...args }) =>
        plotExpenseRowsInputSchema.parse({ ...args, page: pageIndex + 1 }),
      page: { items: "rows", fullRows: true },
    }),
  "plot.shipmentRows": () =>
    mcpActionOverride(plotContract.ops.shipmentRows, {
      input: z
        .object(plotShipmentRowsInputSchema.shape)
        .omit({ page: true })
        .extend({ pageIndex: z.number().int().nonnegative().default(0) }),
      mapInput: ({ pageIndex, ...args }) =>
        plotShipmentRowsInputSchema.parse({ ...args, page: pageIndex + 1 }),
      page: { items: "rows", fullRows: true },
    }),
  "householdContribution.termEvidence": () =>
    mcpActionOverride(householdContributionContract.ops.termEvidence, {
      page: { items: "rows", fullRows: true },
    }),
  // Already compacted by nutrient detail. Generic row selection drops nutrition.
  "meal.intakeRange": () =>
    mcpActionOverride(mealContract.ops.intakeRange, {
      page: { fullRows: true },
    }),
  "meal.getShoppingList": () =>
    mcpActionOverride(mealContract.ops.getShoppingList, {
      output: mealContract.ops.getShoppingList.output.extend({
        unexpanded: mcpUnexpandedSubRecipes,
      }),
      project: (output) => ({
        ...output,
        unexpanded: mcpUnexpandedSubRecipes.parse(output.unexpanded),
      }),
    }),
  "ranking.experiences": () =>
    mcpActionOverride(rankingContract.ops.experiences, {
      page: { fullRows: true },
    }),
  "health.browse": () =>
    mcpActionOverride(healthContract.ops.browse, {
      page: { items: "samples", fullRows: true },
    }),
  "auditLog.list": () =>
    mcpActionOverride(auditLogContract.ops.list, {
      page: { items: "entries" },
    }),
  "work.retailerShortlist": () =>
    mcpActionOverride(workContract.ops.retailerShortlist, {
      page: { items: "retailers" },
    }),
  "workQueue.causes": () =>
    mcpActionOverride(workQueueContract.ops.causes, {
      page: { fullRows: true },
    }),
  "workQueue.recordChecks": () =>
    mcpActionOverride(workQueueContract.ops.recordChecks, {
      telemetryEntity: (input) => parseShortcode(input.id)?.type,
    }),
  "entity.graph": () =>
    mcpActionOverride(entityGraphContract.ops.graph, {
      input: mcpEntityGraphInput,
      mapInput: ({ roots, ...rest }) => ({
        ...rest,
        roots: roots.map(({ entity, id }) => ({
          entityKind: entity,
          entityId: id,
        })),
      }),
      page: { items: "nodes", refetch: true },
      telemetryEntity: (input) => input.roots[0]?.entity,
    }),
  "entity.connections": () =>
    mcpActionOverride(entityGraphContract.ops.connections, {
      input: mcpEntityConnectionsInput,
      mapInput: ({ entity: _entity, ...rest }) => rest,
      telemetryEntity: (input) =>
        input.entity ?? parseShortcode(input.id)?.type,
    }),
  "entity.trace": () =>
    mcpActionOverride(entityGraphContract.ops.trace, {
      input: mcpTraceInput,
      mapInput: ({ entity: _entity, ...args }) => args,
      telemetryEntity: (input) =>
        input.entity ?? parseShortcode(input.id)?.type,
    }),
  "fieldExplanation.explain": () =>
    mcpActionOverride(fieldExplanationContract.ops.explain, {
      input: mcpFieldExplanationInput,
      mapInput: ({ entity, id, scope, ...rest }) => ({
        ...rest,
        entityKind: entity,
        entityId: id,
        ...(scope
          ? { scope: { entityKind: scope.entity, entityId: scope.id } }
          : {}),
      }),
    }),
  "fieldExplanation.imageChain": () =>
    mcpActionOverride(fieldExplanationContract.ops.imageChain, {
      input: mcpShortcodeEntityRef,
      mapInput: ({ entity, id }) => ({
        entityKind: entity,
        entityId: id,
      }),
    }),
  "mcp.usageActivity": () =>
    mcpActionOverride(mcpContract.ops.usageActivity, {
      page: { items: "entries" },
    }),
  "photoImport.createRun": () =>
    mcpActionOverride(photoImportContract.ops.createRun, {
      input: photoImportContract.ops.createRun.input
        .extend({ defaults: photoRunDefaults.strict().optional() })
        .strict(),
    }),
  "photoImport.admitBatch": () =>
    mcpActionOverride(photoImportContract.ops.admitBatch, {
      input: photoImportContract.ops.admitBatch.input.strict(),
    }),
  "photoImport.sealBatch": () =>
    mcpActionOverride(photoImportContract.ops.sealBatch, {
      input: photoImportContract.ops.sealBatch.input.strict(),
    }),
  "photoImport.proposeGroups": () =>
    mcpActionOverride(photoImportContract.ops.proposeGroups, {
      output: z.union([proposePhotoGroupsOutput, photoProposalSummary]),
      project: (out, input) =>
        input.resultDetail !== "compact"
          ? out
          : {
              ...summarizePhotoProposals(out),
              frozenGroupKeys: out.frozenGroupKeys,
              savedGroupKeys: input.groups
                .map((group) => group.groupKey)
                .filter((key) => !out.frozenGroupKeys.includes(key)),
            },
    }),
  "photoImport.approveGroups": () =>
    mcpActionOverride(photoImportContract.ops.approveGroups, reviewWrite),
  "photoImport.saveGroups": () =>
    mcpActionOverride(photoImportContract.ops.saveGroups, reviewWrite),
  "photoImport.proposals": () =>
    mcpActionOverride(photoImportContract.ops.proposals, {
      output: z.union([photoGroupProposalList, photoProposalSummary]),
      project: (out, input) =>
        input.resultDetail === "compact" ? summarizePhotoProposals(out) : out,
    }),
  "photoImport.runContext": () =>
    mcpActionOverride(photoImportContract.ops.runContext, {
      page: { items: "images" },
    }),
  "purchaseImport.mailCoverage": () =>
    mcpActionOverride(purchaseImportContract.ops.mailCoverage, {
      input: z.strictObject({
        mailboxId: mailCoverageInput.shape.mailboxId,
        vendorId: mailCoverageInput.shape.vendorId,
        view: mailCoverageInput.shape.view,
        state: mailCoverageInput.shape.state,
        search: mailCoverageInput.shape.search,
        include: mailCoverageInput.shape.include,
        detailLimit: z.number().int().min(0).max(50).default(25),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(100).default(25),
      }),
      mapInput: ({ include, detailLimit, offset, limit, ...filters }) => ({
        ...filters,
        // Omit bulky secondary sections by default on MCP so coverage reads
        // stay well under the 100 KB response cap; summary reports full counts.
        include: include ?? [],
        detailLimit,
        offset,
        limit,
      }),
      page: { items: "rows", fullRows: true },
    }),
  "run.aiUsage": () =>
    mcpActionOverride(runContract.ops.aiUsage, {
      page: { items: "records" },
    }),
  "run.transcript": () =>
    mcpActionOverride(runContract.ops.transcript, {
      page: { items: "messages", fullRows: true },
    }),
  "search.debug": () =>
    mcpActionOverride(searchContract.ops.debug, {
      page: { items: "results" },
    }),
  "search.global": () =>
    mcpActionOverride(searchContract.ops.global, {
      page: { items: "results" },
    }),
  "search.similar": () =>
    mcpActionOverride(searchContract.ops.similar, {
      page: { items: "results" },
    }),
  "search.documents": () =>
    mcpActionOverride(searchContract.ops.documents, {
      page: { items: "results" },
    }),
  "sourceTransactionRecord.drift": () =>
    mcpActionOverride(sourceTransactionRecordContract.ops.drift, {
      page: { items: "candidates" },
    }),
  "image.attachExisting": () =>
    mcpActionOverride(imageContract.ops.attachExisting, {
      telemetryEntity: (input) => parseShortcode(input.targetId)?.type,
    }),
  "image.attachFile": () =>
    mcpActionOverride(imageUploadContract.ops.attachFile, {
      batch: { resultDetail: "full", reference: (item) => item.imageId },
      telemetryEntity: (item) => parseShortcode(item.entityId)?.type,
    }),
  "image.createFileUpload": () =>
    mcpActionOverride(imageUploadContract.ops.createFileUpload, {
      batch: { resultDetail: "full", reference: (item) => item.uploadId },
    }),
  "ingredient.recipeUsages": () =>
    mcpActionOverride(ingredientContract.ops.recipeUsages, {
      project: (usages, input) => {
        const byRecipe = new Map<string, typeof usages>();
        for (const usage of usages)
          byRecipe.set(usage.recipe.id, [
            ...(byRecipe.get(usage.recipe.id) ?? []),
            usage,
          ]);
        const recipes = [...byRecipe.values()].map((rows) => ({
          ...recipeRefOut.parse(rows[0]!.recipe),
          usages: rows.map((usage) => ({
            lineId: usage.id,
            sectionName: usage.sectionName ?? null,
            amounts: usage.amounts,
            rawLine: usage.rawLine ?? null,
            modifier: usage.modifier ?? null,
          })),
        }));
        return { ingredientId: input.id, count: recipes.length, recipes };
      },
      output: recipesUsingIngredientOut,
    }),
  "product.findOrCreateByUPC": () =>
    mcpActionOverride(productContract.ops.findOrCreateByUPC, {
      project: (output) => ({
        ...output,
        product: productTopLevelMcpEntityOut.parse(output.product),
      }),
      output: productFindOrCreateByUPCOut.extend({
        product: productTopLevelMcpEntityOut,
      }),
    }),
  "product.lookupUpc": () =>
    mcpActionOverride(productContract.ops.lookupUpc, {
      project: (output) => ({
        ...output,
        localProduct: output.localProduct
          ? productTopLevelMcpEntityOut.parse(output.localProduct)
          : null,
      }),
      output: productLookupUpcOut.extend({
        localProduct: productTopLevelMcpEntityOut.nullable(),
      }),
    }),
  "product.verifyImages": () =>
    mcpActionOverride(productContract.ops.verifyImages, {
      project: (output) => productWithFoodMcpEntityOut.parse(output),
      output: productWithFoodMcpEntityOut,
      batch: {
        maxItems: 20,
        resultDetail: "full",
        reference: (item) => item.id,
        uniqueIds: true,
      },
    }),
  "recipe.tags": () =>
    mcpActionOverride(recipeContract.ops.tags, {
      project: (items) => ({ items }),
      output: mcpItemsEnvelope(recipeTagsOut),
    }),
  "recipeAvailability.getMakeable": () =>
    mcpActionOverride(recipeAvailabilityContract.ops.getMakeable, {
      project: (output) => ({ recipes: output.recipes }),
      output: recipeAvailabilityMcpOut,
      page: { items: "recipes" },
    }),
  "run.workSnapshot": () =>
    mcpActionOverride(runContract.ops.workSnapshot, {
      project: (output) => ({
        ...output,
        reportedWork: output.reportedWork.map(
          ({ proposedFix, ...finding }) => ({
            ...finding,
            hasProposedFix: proposedFix !== null,
          }),
        ),
      }),
      output: runContract.ops.workSnapshot.output.extend({
        reportedWork: z.array(
          runContract.ops.workSnapshot.output.shape.reportedWork.element
            .omit({ proposedFix: true })
            .extend({ hasProposedFix: z.boolean() }),
        ),
      }),
    }),
  "usda-food.byFdcId": () =>
    mcpActionOverride(usdaFoodContract.ops.byFdcId, {
      project: usdaFood,
      output: usdaFoodLookupOut,
    }),
  "usda-food.find": () =>
    mcpActionOverride(usdaFoodContract.ops.find, {
      project: usdaFood,
      output: usdaFoodLookupOut,
    }),
  "usda-food.search": () =>
    mcpActionOverride(usdaFoodContract.ops.search, {
      project: (output) => ({
        meta: {
          pageIndex: output.meta.pageIndex,
          pageSize: output.meta.pageSize,
          totalCount: output.meta.totalCount,
          hasNextPage: output.meta.hasNextPage,
        },
        items: output.items.map(slimUsdaFoodListItem),
      }),
      output: usdaFoodMcpListOut,
    }),
  "usda-food.suggestForProduct": () =>
    mcpActionOverride(usdaFoodContract.ops.suggestForProduct, {
      project: (output) => ({
        currentFdcId: output.currentFdcId,
        candidates: output.candidates.map((candidate) => ({
          reason: candidate.reason,
          food: slimUsdaFoodListItem(candidate.food),
        })),
      }),
      output: z.object({
        currentFdcId: z.number().int().nullable(),
        candidates: z.array(
          z.object({
            reason: usdaSuggestionReason,
            food: mcpUsdaFoodListItemOut,
          }),
        ),
      }),
    }),
} satisfies Readonly<Record<string, () => McpActionOverride>>);
