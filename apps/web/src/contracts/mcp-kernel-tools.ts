import {
  kernelAction,
  mcpAction,
  type McpToolDeclaration,
} from "~/contracts/mcp-define";
import { ENTITY_PREVIEW_RESOURCE } from "~/contracts/mcp.contract";

/**
 * The entity-kernel tools. They name kernel verbs instead of contract members,
 * so they stay apart from `mcp-tools.ts`, which imports every contract.
 */
export const MCP_TOOLS = {
  entity_preview: {
    actions: {
      show: mcpAction({
        op: kernelAction("renderCards", "query"),
        uiResourceUri: ENTITY_PREVIEW_RESOURCE,
        description:
          "Render 1–20 existing records in caller order from shortcodes as compact inline cards. Mixed entity kinds are supported. Returns names, domain accents, canonical display images, declared preview facts, linked shortcodes, and Cubby links; unavailable records remain visible individually. Read-only snapshot; no edits or automatic refresh. The host displays the returned Cubby cards when supported; do not recreate them, substitute illustrative images, or claim rendering failed unless the host reports an error.",
      }),
    },
  },
  entity_read: {
    actions: {
      get: mcpAction({
        op: kernelAction("get", "query"),
        description:
          'One record by its shortcode (`{ entity, id, missing?, resultDetail?, fields? }`), or a batch of up to 50 gets (`{ items: [...], resultDetail? }`) where items for the same entity with the same fields and detail run as one set-based read. `missing: "null"` returns null instead of an error. `resultDetail: "full"` returns the complete projection — for a Product the detailed media read; the default summary is identity plus status; "compact" returns identity and status without child collections, labels or long notes. `fields` returns only those keys (dot paths like "financialReconciliation.status"; `id` always) of the full projection.',
      }),
      list: mcpAction({
        op: kernelAction("list", "query"),
        description:
          'Read one page using the kind\'s typed `filters`, `sort` and `groupBy`. For up to 500 known shortcodes of one kind, pass `filters: { ids: [...] }`. With no `pageSize`, the server tries to fit all matching IDs within page and response limits. While `nextCursor` is non-null, repeat the same list with `cursor` set to that value to get the remaining matches. For Product, Location or Inventory text lookup, use `entity_read.search`. `sort` is a stack, primary first: sort=[{orderBy:"name",direction:"asc"}]. Every scored entity accepts orderBy "dataQuality" (ascending = defects first, then lowest 0–100 score) plus dataStatus/dataGap/dataScoreBand filters, the enrichment worklist. A full page of a large kind can exceed the output limit. Request `resultDetail: "compact"` for scalar list fields and declared data-quality status and score, or use `fields` to return specific keys (`id` always included, dot paths supported). Whole-filtered-set totals (`meta.sums`, `meta.totalLabels`) are omitted by default; pass `includeTotals: true` only when you need aggregate totals across the full filtered set (e.g. on page 1, not while paging or looking up records).',
      }),
      search: mcpAction({
        op: kernelAction("search", "query"),
        page: { items: "lexical" },
        description:
          "Use `query` to find records by text within one kind, including `product`, `location` and `inventory`. Results include lexical name or alias matches and a separate set of semantic hits. Pass `nextCursor` as `cursor` to continue lexical matches.",
      }),
      preview: mcpAction({
        op: kernelAction("preview", "query"),
        // A create preview asks the decision model for manifest-declared field suggestions.
        modelBacked: true,
        description:
          'Preview without writing. `{entity, data, context?}` previews one create: contextual seeds merge first, explicit data wins, and manifest-declared decision suggestions come back with confidence and provenance. `{items: [...]}` previews up to 50 creates independently. `{operation: {action: "attach"|"detach", entity, relation, id, items}}` dry-runs a link change, returning `blockers`, `changes` and `sideEffects` with per-target breakdowns and `canProceed`; it is advisory, since the mutation re-validates in its own transaction. `{operation: {action: "merge", entity: "vendor", data: {keepId, mergeIds}}}` previews a Vendor merge with shared order choices, possible booking folds, allocations, and spend. For each shared order, pass the previewed survivor and absorbed Purchase codes with choice same or distinct in orderChoices on the merge.',
      }),
      resolve: mcpAction({
        op: kernelAction("resolve", "query"),
        description:
          '`{entity: "product", names?, lines?}`: which receipt lines already exist as Products, WITHOUT creating anything. `names` are bare strings; `lines` are `{name, externalIds?: [{source, id}]}` (up to 200 together) for lines that carry identifiers, e.g. one grocery ASIN under `amazon`, `amazon-fresh` and `whole-foods`: a pair hits only under the source that holds it. The reply is `{results: [...]}`. Each line gets `exactIdHits` (live Products holding any of its source/id pairs, the strongest evidence), `ingredientHits` (Ingredients whose name or alias equals the name, case-insensitively), and `candidates`: `exact: true` with the case-insensitive Product name/alias matches, or `exact: false` with up to 3 ranked candidates to read by hand (lexical search: the name contains the request, the request contains the name, any shared word, or a near spelling). `names` are deduplicated case-insensitively; `lines` each answer once, in order, after the names. The dedup pass before an import creates Products (a receipt\'s lines in one call); the create stays a deliberate entity.create or entity.commands call. Unlike entity.resolve this never mints a row, because a Product is identity plus cost basis, not just a name. `{entity: "vendor", names}` reads each merchant name\'s Vendor by exact name or alias, ignoring case: `status` is `matched` with its `id`, `ambiguous` with every sharing Vendor in `candidates`, or `missing`. It never creates a Vendor; a miss is not permission to create one.',
      }),
    },
  },
  entity: {
    actions: {
      create: mcpAction({
        op: kernelAction("create", "mutation"),
        description:
          "Create one record; `data` is that kind's create schema. For recipe line coverage, inspect nutrition_read.costing_explanation or create from raw lines with nutrition.create_from_text.",
      }),
      update: mcpAction({
        op: kernelAction("update", "mutation"),
        description:
          "Patch one record by `id`; fields left out of `data` are unchanged. Inspect nutrition_read.costing_explanation after recipe or product nutrition edits.",
      }),
      delete: mcpAction({
        op: kernelAction("delete", "mutation"),
        destructive: true,
        description:
          'Soft-delete up to 500 records of one kind by `ids`, applying each incoming edge\'s declared disposition (block, detach, repoint). Read entity_graph_read.connections with operation "delete" first when unsure.',
      }),
      merge: mcpAction({
        op: kernelAction("merge", "mutation"),
        destructive: true,
        description:
          'Merge duplicates into one survivor; `data` is that kind\'s merge input, e.g. {action:"merge", input:{entity:"product", data:{keepId:"PRD-2ABC", mergeIds:["PRD-3DEF"]}}}. Where the records disagree, the survivor keeps its own value unless `survivorValues` names another\'s, e.g. {name:"Synthetic name"}. Before a Vendor merge, call entity_read.preview with the merge command as `operation`.',
      }),
      bulkUpdate: mcpAction({
        op: kernelAction("bulkUpdate", "mutation"),
        description:
          "Set the same fields on up to 500 records of one kind (`ids` + `data`); only the fields the kind declares bulk-editable are accepted.",
      }),
      link: mcpAction({
        op: kernelAction("link", "mutation"),
        description:
          "Attach items to one record's relation: product `components`, project `resources`, purchase `products`.",
      }),
      unlink: mcpAction({
        op: kernelAction("unlink", "mutation"),
        description:
          "Detach items from one record's relation. To move a Product's project-use history, use entity.repoint_uses instead.",
      }),
      commands: mcpAction({
        op: kernelAction("commands", "mutation"),
        description:
          "Run up to 50 create/update commands (`commands: [{action, entity, ...}]`) in request order, each with the same validation, side effects and result shape as a single create or update. Items succeed or fail independently — a failed item does not stop or roll back the others — so read every result. Use this for a receipt's lines or a batch of products.",
      }),
      resolve: mcpAction({
        op: kernelAction("resolveOrCreate", "mutation"),
        description:
          'Resolve names to ids in one call, creating what is missing. `{entity: "ingredient", names, linkProductId?}` matches case-insensitively, aliases included; each result carries `candidateProducts` (up to 5 live Products with no ingredient link whose name contains every word of the ingredient, best first) and `linkProductId` (exactly one name) links one of them to the ingredient through the normal Product update. `{entity: "plant", plants: [{name, gardenGuideKey?, ingredientName?}]}` matches a live Plant by name within the crop key when given, returning `created` per row; `ingredientName` only fills a created Plant\'s informational ingredient link. Resolve cultivars before creating Plantings — a Planting names its Plant, never free-text variety.',
      }),
    },
  },
} satisfies Readonly<Record<string, McpToolDeclaration>>;
