import { entityKeys, entityReadDependents } from "@cubby/schemas/entity-roster";
import { imagePolicyCatalog } from "@cubby/schemas/image-policy";
import { hasFdcLink } from "@cubby/schemas/product-fields";

import type { RippleKey } from "~/contracts/cache-policy";
import { generatedRelationMutationTargets } from "~/entity/generated/relation-mutation-targets.gen";
import type { EntityBrowserMutationInput } from "~/server/entity-kernel/contracts";

import type { OperationCacheTag } from "./operation-meta";

/**
 * An invalidation set can only be minted by this module. Keeping the brand at
 * the policy boundary prevents a call site from quietly reintroducing an
 * ad-hoc query-key array instead of naming its cache ripple here.
 */
declare const invalidationTagSet: unique symbol;
export type InvalidationTagSet = readonly OperationCacheTag[] & {
  readonly [invalidationTagSet]: "InvalidationTagSet";
};

/**
 * Tag-space translation of the legacy `invalidationFanout` table.
 *
 * The legacy→tag bridge (`operationTagForQueryRoot`) took `key[0]` and
 * discarded the rest, so `queryKeys.recipe.list` (`["recipe","list"]`) and
 * `queryKeys.recipe.all` (`["recipe"]`) were already the SAME tag. That
 * collapse is why the two-level `queryKeys` tree flattens to a set of entity
 * roots here: every row below is its legacy row with each key mapped to
 * `[key[0]]` and deduped. Refetch-neutral by construction.
 */

/**
 * Every ripple carries the filter-option roster. This is a deliberate DEPARTURE
 * from the legacy table, not part of the translation: nothing invalidated
 * `entity.filterOptions` at all, because `operationTagForQueryRoot` only ever
 * produced one-segment roots like `["product"]`, and `["product"]` does not
 * prefix-match `["entity","filterOptions"]`. Filter bars therefore went stale
 * after a mutation and stayed stale until a hard reload. Any write can change a
 * facet roster — a rename moves a brandName option, a delete empties a
 * bucket — so the rule is uniform rather than a per-row judgement call.
 */
const ENTITY_FILTER_OPTIONS: OperationCacheTag = ["entity", "filterOptions"];
const FIELD_SUGGESTIONS: OperationCacheTag = ["ai", "suggestFields"];

/** Dedupe by tag content — tags are fresh arrays rather than the stable
 * references `queryKeys` handed out, so a group spread into a fan-out that
 * already names one of its tags collapses instead of invalidating the same
 * prefix twice. */
const createRippleTags = (
  includeEntityFilterOptions: boolean,
  groups: readonly (readonly OperationCacheTag[])[],
): InvalidationTagSet => {
  const tags = Object.freeze([
    ...new Map(
      [
        ...groups.flat(),
        ...(includeEntityFilterOptions ? [ENTITY_FILTER_OPTIONS] : []),
      ].map((tag) => [tag.join(" "), tag]),
    ).values(),
  ]);
  // SAFETY: this module is the sole constructor and freezes every tag set before branding it.
  return tags as InvalidationTagSet;
};

const rippleTags = (
  ...groups: readonly (readonly OperationCacheTag[])[]
): InvalidationTagSet => createRippleTags(true, groups);

export const exactRippleTags = (
  ...groups: readonly (readonly OperationCacheTag[])[]
): InvalidationTagSet => createRippleTags(false, groups);

/** Stable, explicit no-op policy for mutations that do not write cache-backed state. */
export const EMPTY_INVALIDATION_TAG_SET = exactRippleTags();

/**
 * The surfaces that re-read whenever a product's price, quantity, or shelf
 * moves. Shared by every money- or stock-moving fan-out (expense, purchase,
 * product merge, ingredient merge) rather than re-listed at each.
 */
const costAndStock = rippleTags([
  ["product"],
  ["inventory"],
  ["location"],
  // Cost inputs changed → recipe totals and the meal rollups read off them.
  ["recipe"],
  ["meal"],
  // Rows leave/enter the catalog: stale hits and detector rows both go.
  ["problems"],
  ["search"],
]);

const productBase = rippleTags([
  FIELD_SUGGESTIONS,
  ["product"],
  ["relatedData"],
  // Task rows embed their subject product's display name. A product rename
  // must not leave the task list/detail cache showing the old name.
  ["task"],
  ["expense"],
  ["project"],
  ["purchase"],
  ["calendar"],
  ["householdContribution"],
  ["dashboard"],
  // DEPARTURE from the legacy row, deliberate: the Problems page's own fix
  // cards (unit coverage, missing price, duplicate identity) write products
  // through the generic entity kernel, and the always-`problems` invalidation
  // used to come from `useProblemCardMutation` wrapping the call site rather
  // than from the operation. With that wrapper gone the descriptor has to
  // carry it, or a fixed card stays on screen. `productLookup`, `productMerge`
  // and `inventory` already name it for the same reason. Costs nothing unless
  // the Problems page is mounted — an inactive query is only marked stale.
  ["problems"],
]);

const ingredientAll = rippleTags([
  ["ingredient"],
  ["dashboard"],
  ["recipe", "availability"],
  ["recipe", "makeable"],
  ["meal", "getShoppingList"],
]);

/**
 * The surfaces that re-read whenever inventory quantity or its bin moves.
 * Hoisted because `locationReparent` below is defined as this SAME set plus
 * the location root — not a coincidence: a reparent moves stock, so anything
 * an inventory write invalidates a reparent must invalidate too.
 */
const inventoryRipple = rippleTags([
  ["inventory"],
  ["location"],
  ["product"],
  ["problems"],
  ["search"],
  ["dashboard"],
]);

/**
 * Purchase mutations move MONEY-bearing rows around (`link` re-parents
 * expenses, `split` replaces one with several, `merge` re-points a charge), so
 * the expense and project rollups go stale alongside the vendor's own
 * `purchaseCount`/`spend`. Splitting a purchase-owned Expense can also change
 * Product quantity/cost basis, hence the ripple. Hoisted out of the table
 * because a vendor merge ripples exactly like a purchase write.
 */
const purchaseRipple = rippleTags(
  [
    FIELD_SUGGESTIONS,
    ["purchase"],
    ["relatedData"],
    ["vendor"],
    ["expense"],
    ["project"],
  ],
  costAndStock,
  [["dashboard"], ["calendar"], ["householdContribution"]],
);

/**
 * A declared relation write (#2275) moves both ends' views and the shared
 * relationship surface. Relation edges carry no money or quantity of their
 * own (a kit keeps its own Expense), so spend, inventory and calendar state
 * stay put.
 */
const relationMutationRipple = (
  entity: string,
  relation: string,
): InvalidationTagSet => {
  const target = Object.entries(generatedRelationMutationTargets).find(
    ([key]) => key === `${entity}:${relation}`,
  )?.[1];
  if (target === undefined)
    throw new Error(`${entity}.${relation} declares no relation mutation`);
  return rippleTags([[entity], [target], ["relatedData"]]);
};

/**
 * Per-entity invalidation fan-out. The bare entity name is what an ordinary
 * create/update/delete of that entity invalidates; the compound entries name
 * the writes that move MORE than the entity's own rows and would otherwise
 * leave other views rendering pre-mutation state.
 *
 * Deliberately NOT a blanket invalidation: every tag here costs a refetch
 * against Neon (#887), and `useOptimisticDelete` walks a tag surface to do
 * `setQueriesData` cache surgery — so they must stay real, narrow tag lists
 * rather than a catch-all prefix.
 */
export const ripple = {
  planting: rippleTags([
    ["planting"],
    ["gardenEntry"],
    ["dashboard"],
    ["calendar"],
  ]),
  /** A plant's own photos and its garden surfaces. */
  plant: rippleTags([["plant"], ["planting"], ["image"]]),
  gardenEntry: rippleTags([
    ["dashboard"],
    ["gardenEntry"],
    ["planting"],
    ["image"],
  ]),
  none: EMPTY_INVALIDATION_TAG_SET,
  search: exactRippleTags([["search"]]),
  /** A Maintenance Run or repair: the backlog counts, problems, and search all move. */
  maintenance: exactRippleTags([["maintenance"], ["problems"], ["search"]]),
  machinery: exactRippleTags([["machinery"], ["providerGate"], ["run"]]),
  providerGate: exactRippleTags([["providerGate"], ["machinery"], ["run"]]),
  problemsSearch: exactRippleTags([["problems"], ["search"]]),
  recommendations: exactRippleTags([["recommendations"]]),
  connections: exactRippleTags(
    entityKeys.map((entity): OperationCacheTag => [entity]),
    [["recommendations"], ["workQueue"], ["maintenance"], FIELD_SUGGESTIONS],
  ),
  /** The cross-family Suggestion list and its counts. */
  suggestions: exactRippleTags([["suggestions"]]),
  connectedApps: exactRippleTags([["oauth", "connectedApps"]]),
  orphanedOAuth: exactRippleTags([["oauth", "orphaned"]]),
  calendarFeed: exactRippleTags([["calendar", "feed"]]),
  calendarCredential: exactRippleTags([["calendar", "credential"]]),
  calendar: exactRippleTags([["calendar"]]),
  /** Google Calendar connections and sources (`calendar.listGoogleCalendars`). */
  calendarGoogle: exactRippleTags([["calendar", "google"]]),
  /** The unified calendar window and schedule reads. */
  calendarRange: exactRippleTags([["calendar", "range"]]),
  /** Event imports cannot affect the task and planting timeline. */
  calendarEvents: exactRippleTags([["calendar", "events"]]),
  projectOnly: exactRippleTags([["project"]]),
  /** The Run record the generic run detail page reads (`run.detail`). */
  email: rippleTags([["email"], ["run"], ["dashboard"]]),
  runOnly: exactRippleTags([["run"]]),
  memberLogins: exactRippleTags([["ledgerParty"], ["run"]]),
  productOnly: exactRippleTags([["product"]]),
  product: productBase,
  /** Taxonomy moves change Product evidence and inherited food-project costs. */
  productCategory: rippleTags(productBase, [
    ["productCategory"],
    ["financialTransaction"],
    ["inventory"],
  ]),
  /**
   * Product MERGE moves far more than a product write does. A rename touches
   * the product row and the surfaces that embed its name; a merge re-parents
   * rows across five other entities: inventory entries move and value at
   * the keeper's price on their next read (`planInventoryFold`), expenses and projectUses are
   * re-pointed, and dependent recipe costs are recomputed (#603). Left on the
   * narrow set, every one of those views kept rendering the pre-merge state —
   * including rows pointing at a now soft-deleted loser.
   */
  productMerge: rippleTags(productBase, costAndStock, [
    ["expense"],
    ["project"],
  ]),
  /** A product write that also changed recipe cost inputs → meal rollups
   * (read from `recipe.totals`) go stale with them. */
  productRecipe: rippleTags(productBase, [["recipe"], ["meal"]]),
  /** UPC/USDA lookup: identity resolves, detectors and search re-read. */
  productLookup: rippleTags([
    ["product"],
    ["problems"],
    ["search"],
    ["dashboard"],
  ]),

  inventory: inventoryRipple,
  /** The declared relation writes a dedicated operation also performs. */
  projectResource: relationMutationRipple("project", "resources"),
  purchaseProduct: relationMutationRipple("purchase", "products"),

  location: rippleTags([["location"], ["dashboard"]]),
  /**
   * Reparenting changes tree SHAPE, so the list prefix is not enough: the
   * detail page's subtree, the arrange forest, and both ends' parent chains
   * all re-read.
   *
   * It carries the stock surfaces too, which the fan-out table's `reparent` row
   * did not. The arrange surface — the only place a subtree actually moves —
   * settled its reparent with `invalidatesFor("inventory")` rather than the
   * reparent row, because moving a bin moves every descendant's
   * `location.inventoryBreakdown` and its valuation rollup with it. This row is
   * the union of what the two reparent call sites named.
   *
   * Structurally that union IS `inventoryRipple` plus the location root: a
   * reparent moves stock, so anything an inventory write invalidates a
   * reparent must too. Defined as that sum, not re-listed, so the two rows
   * cannot silently drift apart — do not "simplify" this into a bare alias of
   * `inventory`; the equality is real and load-bearing, not coincidental.
   */
  locationReparent: rippleTags(inventoryRipple, [["location"]]),

  // The broad `image` prefix, not an image-list tag: a list-only invalidation
  // doesn't refresh the image DETAIL page after a rename.
  image: rippleTags(
    [["image"], ["dashboard"], ["problems"], ["maintenance"], ["search"]],
    entityKeys
      .filter((entity) => imagePolicyCatalog[entity].displaySources.length > 0)
      .map((entity): OperationCacheTag => [entity]),
  ),
  /** Culling pending uploads / unreferenced files resolves the Problems
   * "unreferenced files" section alongside the image list. */
  imageCull: rippleTags([["image"], ["problems"], ["dashboard"]]),

  "usda-food": rippleTags([["usda-food"]]),

  /** The broad prefix — list / getByName / getByID all re-read. */
  ingredient: ingredientAll,
  /** Ingredient↔Product link: visible from both ends. */
  ingredientProduct: rippleTags(ingredientAll, productBase),
  /**
   * Ingredient↔Product link where the product also names an explicit USDA
   * food (`fdc_id`) — the usda-food detail query embeds its own
   * `linkedProducts` roster, so it goes stale alongside the ingredient and
   * product ends. Used by `operation-overrides.ts`'s dynamic product
   * widening, not by a static per-entity write.
   */
  ingredientProductUsdaFood: rippleTags(ingredientAll, productBase, [
    ["usda-food"],
  ]),
  /** Merge re-points recipes, products, and stock at the keeper. */
  ingredientMerge: rippleTags([["ingredient"]], costAndStock, [["dashboard"]]),
  /**
   * Unused-ingredient sweep — resolves the detector card that offered it.
   * Carries the product fan-out UNCONDITIONALLY: the sweep takes an
   * `alsoDeleteProducts` flag, and the legacy call sites added
   * `invalidatesFor("product")` only when it was set. A flag-conditional
   * invalidation set is a config that can drift; one refetch on the negative
   * branch is the accepted price (decided during the cache-authority
   * migration).
   *
   * This happens to be tag-identical to `ingredientProduct` today, but for
   * unrelated reasons — that row is a link edge visible from both ends;
   * this one is a delete sweep carrying the product fan-out unconditionally
   * because of `alsoDeleteProducts`, as above. Narrowing that flag decision
   * would move only THIS row's tags, not `ingredientProduct`'s, so do not
   * collapse them into a shared alias.
   */
  ingredientCleanup: rippleTags(
    [["problems"], ["ingredient"], ["dashboard"]],
    productBase,
  ),

  /** Broad prefix + meal rollups, which read recipe totals. */
  recipe: rippleTags([["recipe"], ["meal"], ["dashboard"]]),
  recipeList: rippleTags([["recipe"], ["dashboard"]]),
  /** A recipe moving between cookbooks also moves the browse index. */
  recipeCookbook: rippleTags([["recipe"], ["cookbook"], ["dashboard"]]),

  cookbook: rippleTags([["cookbook"], ["dashboard"]]),
  /** Linking or unlinking a cookbook's physical copy moves data on BOTH
   * detail pages: the cookbook page reads the projected link, and
   * the product page reads the reverse embedded in its own detail payload.
   * Invalidating only the cookbook side leaves a stale "Cookbook" panel on
   * the product. */
  cookbookProductLink: rippleTags([["cookbook"], ["product"]]),

  meal: rippleTags([["meal"], ["calendar"], ["dashboard"]]),

  // Task/expense mutations also invalidate `project`: the dashboard and
  // project rollups (spent/progress) aggregate over them.
  project: rippleTags([
    FIELD_SUGGESTIONS,
    ["project"],
    ["task"],
    ["expense"],
    ["product"],
    ["householdContribution"],
    ["search"],
    ["relatedData"],
    ["calendar"],
    ["dashboard"],
  ]),

  task: rippleTags([
    FIELD_SUGGESTIONS,
    ["task"],
    ["project"],
    ["product"],
    ["relatedData"],
    ["calendar"],
    ["dashboard"],
    ["search"],
  ]),
  /** Promoting a task selection into a new project writes on both sides. */
  taskProject: rippleTags([
    ["task"],
    ["project"],
    ["relatedData"],
    ["calendar"],
    ["dashboard"],
  ]),

  expense: rippleTags(
    [
      FIELD_SUGGESTIONS,
      ["expense"],
      ["relatedData"],
      ["project"],
      ["calendar"],
      ["dashboard"],
    ],
    // An expense can link to a product (cost basis / disposition) — recording
    // one from the product page should refresh that product's hero/stamp too.
    costAndStock,
    // Writing an expense's `vendor`/`orderId` resolves a Vendor and a Purchase
    // into existence, and EVERY expense write moves a charge's `expenseTotal`
    // and its vendor's `spend`/`purchaseCount` — all three are rollups over
    // this table. Without these, a charge's reconciliation cue keeps showing
    // a stale total.
    [["vendor"], ["purchase"], ["financialTransaction"]],
    // Beneficiary/funder attribution and cost both feed the contribution
    // report, which is otherwise never invalidated from this client.
    [["householdContribution"]],
  ),

  // A vendor's name is denormalized into `purchaseOut.vendorName`, so a rename
  // has to refresh the charge queries too — otherwise the ledger keeps showing
  // the old name until a hard reload. No expense/project tags: a vendor holds
  // identity only, and every dollar lives on `Expense`.
  spendingCategory: rippleTags([
    FIELD_SUGGESTIONS,
    ["spendingCategory"],
    ["productCategory"],
    ["vendor"],
    ["project"],
    ["purchase"],
    ["expense"],
    ["financialTransaction"],
    ["problems"],
  ]),
  /** Account status and last run move when a sync starts. */
  vendorAccountOnly: exactRippleTags([["vendorAccount"]]),
  /** Toggling a store account's ownership default or party updates inherited stock and product owners. */
  vendorAccount: rippleTags([
    ["vendorAccount"],
    ["purchase"],
    ["product"],
    ["inventory"],
    ["dashboard"],
  ]),
  vendor: rippleTags([
    FIELD_SUGGESTIONS,
    ["project"],
    ["expense"],
    ["financialTransaction"],
    ["vendor"],
    ["purchase"],
    ["relatedData"],
    ["dashboard"],
  ]),
  /**
   * A vendor MERGE re-parents purchases (and folds any sharing an order id
   * with the keeper), which re-parents their expenses in turn — so it ripples
   * like a purchase write, not a vendor write. Both legacy call sites
   * (`vendor-detail`, the Problems duplicate-vendor card) named
   * `invalidatesFor("purchase")` for exactly that reason.
   */
  vendorMerge: purchaseRipple,
  /** Fetching a logo writes the vendor's image, which the search index and the
   * Problems "vendor without a logo" card both read. */
  vendorLogo: rippleTags([
    ["vendor"],
    ["purchase"],
    ["relatedData"],
    ["search"],
    ["problems"],
    ["dashboard"],
  ]),

  purchase: purchaseRipple,
  shipment: rippleTags([
    ["shipment"],
    ["purchase"],
    ["vendor"],
    ["shipment.timeline"],
    ["calendar"],
    ["dashboard"],
  ]),

  /** Finance entries are settlement evidence only, but changing one refreshes
   * the purchase settlement summary and advisory problems. */
  financialAccount: rippleTags([
    ["financialAccount"],
    ["financialTransaction"],
    ["dashboard"],
    // The owning LedgerParty is denormalized into `financialAccountOut`, and
    // the party roster carries no count of its own — but an Expense's funder is
    // DERIVED from the paying account's owner, so setting an owner moves the
    // contribution report too.
    ["ledgerParty"],
    ["householdContribution"],
    ["product"],
    ["inventory"],
  ]),

  /** Renaming a party changes every account row that names it as owner, and
   * re-parties every Expense funder derived through those accounts. */
  ledgerParty: rippleTags([
    ["ledgerParty"],
    ["financialAccount"],
    ["householdContribution"],
  ]),

  /** A transfer is never spend; it only moves a party's ledger position. */
  ledgerTransfer: rippleTags([["ledgerTransfer"], ["householdContribution"]]),
  financialTransaction: rippleTags([
    FIELD_SUGGESTIONS,
    ["financialTransaction"],
    ["sourceTransactionRecord"],
    ["financialAccount"],
    ["purchase"],
    ["product"],
    ["inventory"],
    ["problems"],
    ["dashboard"],
  ]),

  /** Intake changes source records, collection coverage, and dashboard counts. */
  sourceTransactionRecord: rippleTags([
    ["sourceTransactionRecord"],
    ["transactionImport"],
    ["dashboard"],
  ]),

  /** Device and DeviceInstall state move together on install writes and merges. */
  device: rippleTags([["device"], ["deviceInstall"]]),

  wishlistItem: rippleTags([["wishlistItem"], ["product"], ["ledgerParty"]]),

  /** A price reweighs its kits, so product and stock values move with it. */
  price: rippleTags([
    ["price"],
    ["product"],
    ["ingredient"],
    ["vendor"],
    ["inventory"],
    ["location"],
  ]),

  artist: rippleTags([["artist"], ["outing"], ["product"], ["ranking"]]),

  place: rippleTags([["place"], ["outing"], ["ranking"]]),

  outing: rippleTags([
    ["outing"],
    ["artist"],
    ["place"],
    ["expense"],
    ["ranking"],
  ]),

  ranking: rippleTags([["ranking"]]),

  utility: rippleTags([["utility"]]),

  /** A member's browser keys and capture defaults. */
  browserCompanion: exactRippleTags([["browserCompanion"]]),

  /** Not an entity — the Problems page's own detector cards, resolved by a fix
   * that touched nothing else. */
  problems: rippleTags([["problems"]]),
} as const satisfies Record<RippleKey | "none", InvalidationTagSet>;

const problemsRippleCache = new WeakMap<
  InvalidationTagSet,
  InvalidationTagSet
>();

/** Stable union for stream-only Problems actions, which have no mutation meta. */
export const rippleWithProblems = (
  tags: InvalidationTagSet,
): InvalidationTagSet => {
  const cached = problemsRippleCache.get(tags);
  if (cached) return cached;
  const combined = rippleTags(ripple.problems, tags);
  problemsRippleCache.set(tags, combined);
  return combined;
};

/**
 * Resolve a contract's `invalidates` list to one set. The fan-out row itself
 * for a single key, so a set with no filter-option roster (`exactRippleTags`)
 * stays without one; the plain union for several.
 */
export const rippleFor = (keys: readonly RippleKey[]): InvalidationTagSet => {
  const [first, ...rest] = keys;
  if (first === undefined) return EMPTY_INVALIDATION_TAG_SET;
  const resolve = (key: RippleKey) =>
    readDependents.has(key) ? entityRipple(key) : ripple[key];
  return rest.length === 0
    ? resolve(first)
    : exactRippleTags(...keys.map(resolve));
};

/** Union named ripple sets without allowing a call site to construct tags. */
export const combineRippleTags = (
  ...tagSets: readonly InvalidationTagSet[]
): InvalidationTagSet =>
  tagSets.length === 0
    ? EMPTY_INVALIDATION_TAG_SET
    : rippleTags(tagSets[0]!, ...tagSets.slice(1));

const calendarHouseholdRipples = new Map<string, InvalidationTagSet>();

/** Input-keyed policy used where a calendar feed is scoped to one household. */
export const calendarHouseholdRipple = (
  household: string,
): InvalidationTagSet => {
  const cached = calendarHouseholdRipples.get(household);
  if (cached) return cached;
  const tags = exactRippleTags([["calendar", household]]);
  calendarHouseholdRipples.set(household, tags);
  return tags;
};

/**
 * Reverse-check audit (do not re-derive this — read it): does every declared
 * query tag get invalidated by SOME mutation? Checked once, across 171
 * declared query tags and 31 distinct invalidation tags: 19 orphans, ZERO
 * confirmed bugs. ⚠️ ONE of those orphans stopped being deliberate:
 * `householdContribution` (×2) was listed here as MCP-only, but an Expense's
 * funder is now derived from `FinancialAccount.ledgerPartyId`, so setting an
 * account's owner in the browser moves the report. `expense`,
 * `financialAccount`, `ledgerParty`, and `ledgerTransfer` now ripple to it.
 * `["entity","list"]` / `["entity","detail"]` look orphaned
 * statically but are matched at runtime via the `[[entity]]` root
 * `descriptorMeta` appends to every query. `auditLog.list` has no client
 * mutation because those writes arrive over MCP from a different client.
 * The rest — `ai` (×4), `mcp` (×3), `upc.lookup`,
 * `relatedness.product`, `entity.inspectorHealth`, `entityIntegrity` — are
 * external or derived reads with nothing that "writes" them from this app.
 * The `browse` profile's five-minute staleness in `query-policy.ts`, plus the
 * one-minute interaction catch-up in `database-changes.ts`, means none of
 * these is ever PERMANENTLY stale even when nothing invalidates it, which is
 * why a reverse-direction checker was not built. Revisit only if a descriptor
 * gains a permanently fresh cache profile.
 */

/** `entityRipple` hands back the SAME array reference for the same entity, so
 * the result stays safe to pass into a hook dependency array or a memoized
 * config — the contract `invalidatesFor` documented. */
const fallbackRipples = new Map<string, InvalidationTagSet>();
const readDependents = new Map<string, readonly string[]>(
  Object.entries(entityReadDependents),
);

const isDeclaredRipple = (entity: string): entity is keyof typeof ripple =>
  entity in ripple;

/**
 * The tags one write on `entity` invalidates. Total by construction: an entity
 * with no row degrades to its own root plus the dashboard counts rather than
 * silently invalidating nothing.
 */
export const entityRipple = (entity: string): InvalidationTagSet => {
  const cached = fallbackRipples.get(entity);
  if (cached) return cached;
  const declared = isDeclaredRipple(entity)
    ? ripple[entity]
    : rippleTags([[entity], ["dashboard"]]);
  // Add only explicit read consumers. Never recursively expand their mutation ripples.
  const consumers = readDependents.get(entity) ?? [];
  const built =
    consumers.length === 0
      ? declared
      : rippleTags(
          declared,
          consumers.map((consumer): OperationCacheTag => [consumer]),
        );
  fallbackRipples.set(entity, built);
  return built;
};

/**
 * A product create/update whose payload names an ingredient link (and,
 * optionally, an explicit USDA food link) moves more than a plain product
 * write does: the linked ingredient's own queries, and the linked usda-food
 * detail query, both go stale otherwise. Widening `ripple.product`
 * unconditionally would cost every product write in the app a refetch of
 * ingredient/usda-food queries it never touches — so this
 * widens only when the mutation's own input says the link is really there.
 * Named callers today: `usda-food-actions.tsx`'s "link to an ingredient"
 * flow and the ingredient-enrichment create paths
 * (`enrich-ingredient-dialog.tsx`, `enrichment-editor.tsx`).
 */
function productWriteTags(
  input: EntityBrowserMutationInput,
): InvalidationTagSet {
  if (
    input.entity !== "product" ||
    (input.action !== "create" && input.action !== "update")
  ) {
    return entityRipple("product");
  }
  const ingredientId = input.data.ingredientId;
  if (!ingredientId) return entityRipple("product");
  return hasFdcLink(input.data.fdc_id)
    ? ripple.ingredientProductUsdaFood
    : ripple.ingredientProduct;
}

/**
 * Keyed on `entity` alone. `["entity"]` must NEVER appear here: `entity.list`
 * is tagged `[["entity","list"]]` and `entity.detail` `[["entity","detail"]]`,
 * both entity-agnostic, so the bare root would refetch every list and detail
 * query for every entity on every write.
 */
export const entityMutationRipple = (
  input: EntityBrowserMutationInput,
): InvalidationTagSet => {
  if (input.action === "attach" || input.action === "detach")
    return relationMutationRipple(input.entity, input.relation);
  // A product merge re-parents inventory, expenses and project uses and
  // recomputes dependent recipe costs, none of which a product write does.
  if (input.action === "merge") {
    if (input.entity === "product") return ripple.productMerge;
    if (input.entity === "purchase")
      return rippleTags(entityRipple("purchase"), [["email"]]);
    return entityRipple(input.entity);
  }
  return input.entity === "product"
    ? productWriteTags(input)
    : // A location reparent moves inventory, product and problem views
      // too, so bulk updates need the full reparent fan-out.
      // `entityRipple("location")` is the narrow one.
      input.entity === "location" && input.action === "bulkUpdate"
      ? ripple.locationReparent
      : entityRipple(input.entity);
};
