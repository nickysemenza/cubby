import type {
  AggregatedNeed,
  BlockedSubRecipe,
  DecisionNode,
  RecipeAvailability,
} from "@cubby/schemas/availability";
import type { ActorContext } from "@cubby/schemas/context";
import type { EntityRef } from "@cubby/schemas/entity";
import type { ExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import type {
  IngredientId,
  MealId,
  ProductId,
  RecipeId,
  RecipeShortcode,
  TaskId,
} from "@cubby/schemas/identifiers";
import type { PaginationParams, SortParams } from "@cubby/schemas/pagination";
import type { ExpenseCreateInput } from "@cubby/schemas/project";
import type {
  RecipeDryRunRecomputeTotalsInput,
  RecipeDryRunRecomputeTotalsOut,
} from "@cubby/schemas/recipe";
import type {
  RecipeCostingExplain,
  RecipeDecisions,
  RecipeTotals,
} from "@cubby/schemas/recipe-shared";
import type { shopRateLimitSource } from "@cubby/schemas/shop-fields";
import type {
  FoodSummaryWithLinkedProducts,
  UsdaFoodListRow,
} from "@cubby/schemas/usda";
import type { DataType, FoodLookupParam, FoodSummary } from "@cubby/usda";
import type { z } from "zod";

import type { ShopStatus } from "~/contracts/shop.contract";
import type {
  SearchResponse,
  UPCLookupResponse,
} from "~/contracts/upc.contract";
import type {
  RecipeCosting,
  RecipeCostingIngredient,
} from "~/lib/recipe-costing";
import type { Database, DrizzleTransaction } from "~/server/db";

type ExpenseLineRoleEvidence = Pick<
  ExpenseCreateInput,
  "name" | "cost" | "notes"
>;

/**
 * The Expense line-role Decision, supplied by the caller: an Expense write
 * that must classify a line asks it before its transaction, and the repo never
 * calls the model itself.
 */
export type ExpenseLineRoleClassifier = (
  db: Database,
  actor: ActorContext,
  evidence: ExpenseLineRoleEvidence,
) => Promise<ExpenseLineKind>;

/** Protocol hook for transactional CalDAV stale-write checks on Meal updates. */
export type MealMutationHooks = {
  beforeUpdate?: (tx: DrizzleTransaction, id: MealId) => Promise<void>;
};

/** Protocol hook for transactional CalDAV stale-write checks on Task updates. */
export type TaskMutationHooks = {
  beforeUpdate?: (tx: DrizzleTransaction, id: TaskId) => Promise<void>;
};

/** Request-scoped UPC lookup capability injected into the entity kernel. */
export interface UpcLookupPort {
  bindActorContext(actor: ActorContext): this;
  lookup(upc: string): Promise<UPCLookupResponse | null>;
  lookupBatch(upcs: string[]): Promise<Map<string, UPCLookupResponse>>;
  search(query: string, limit?: number): Promise<SearchResponse>;
}

/** Request-scoped USDA food service facade injected into the entity kernel. */
export interface UsdaServicePort {
  findFood(
    lookup: FoodLookupParam,
  ): Promise<FoodSummaryWithLinkedProducts | null>;
  getFoodSummaryByID(
    fdc_id: number,
  ): Promise<FoodSummaryWithLinkedProducts | null>;
  listFoods(
    nameFilter: string | undefined,
    dataTypeFilter: DataType | undefined,
    sort: SortParams,
    pagination: PaginationParams,
    foodsOnly?: boolean,
    dataTypes?: DataType[],
    linkedProductsOnly?: boolean,
  ): Promise<{ data: UsdaFoodListRow[]; count: number }>;
}

interface RecipeRecomputeDispatchMetadata {
  source?: string;
  entity?: EntityRef;
}

/** Transaction-rebindable recipe costing capability injected into the entity kernel. */
export interface RecipeCostingPort {
  readonly database: Database;
  bindTo(db: Database): RecipeCostingPort;
  computeStoredTotals(
    ids: RecipeId[],
  ): Promise<Map<string, RecipeTotals | null>>;
  computeTotalsWithDecisions(
    entries: Array<{ recipeId: RecipeId; decisions: RecipeDecisions }>,
  ): Promise<Map<number, RecipeTotals | null>>;
  costingWithContext(
    recipeId: RecipeId,
    decisions?: RecipeDecisions,
  ): Promise<{
    costing: RecipeCosting;
    ingMap: Record<string, RecipeCostingIngredient>;
  }>;
  explainRecipe(
    recipeId: RecipeId,
    decisions?: RecipeDecisions,
  ): Promise<RecipeCostingExplain>;
  recompute(recipeIds: RecipeId[]): Promise<number>;
  recomputeQueued(recipeIds: RecipeId[]): Promise<number>;
  recomputeForIngredient(
    ingredientId: IngredientId,
    metadata?: RecipeRecomputeDispatchMetadata,
  ): Promise<void>;
  recomputeForIngredients(
    ingredientIds: IngredientId[],
    metadata?: RecipeRecomputeDispatchMetadata,
  ): Promise<void>;
  dispatchRecompute(
    recipeIds: RecipeId[],
    metadata?: RecipeRecomputeDispatchMetadata,
  ): Promise<number>;
  dryRunRecomputeTotals(
    input?: Partial<RecipeDryRunRecomputeTotalsInput>,
  ): Promise<RecipeDryRunRecomputeTotalsOut>;
  selectAllQueued(): Promise<RecipeId[]>;
  enqueueAllQueued(
    ids: RecipeId[],
  ): Promise<{ enqueued: number; total: number }>;
  selectStaleQueued(): Promise<RecipeId[]>;
  enqueueStaleQueued(
    ids: RecipeId[],
  ): Promise<{ enqueued: number; total: number }>;
}

/** One planned recipe to make, at a scale, with optional cook/plan decisions. */
interface PlannedAvailabilityLine {
  recipeId: RecipeShortcode;
  scale: number;
  decisions?: RecipeDecisions;
}

/** Repository reads depend on food lookup behavior, not the request-scoped RPC client. */
export interface UsdaFoodBatchPort {
  findFoodsBatch(
    lookups: FoodLookupParam[],
  ): Promise<Array<FoodSummary | null>>;
}

/** Stored catalog conversion coverage projection row. */
export type ProductConversionCoverageProjection = {
  productId: ProductId;
  coverageTier: string;
  coveredKinds: string[];
  applicableKinds: string[];
  islandCount: number;
  status: "ready" | "unavailable";
};

/** Request-scoped recipe availability capability used by detail reports. */
export interface AvailabilityPort {
  getRecipesAvailability(
    recipeShortcodes: readonly RecipeShortcode[],
  ): Promise<RecipeAvailability[]>;
  getRecipeAvailability(
    recipeShortcode: RecipeShortcode,
    resolvedId?: RecipeId,
    decisions?: RecipeDecisions,
  ): Promise<RecipeAvailability>;
  getAggregatedNeeds(lines: PlannedAvailabilityLine[]): Promise<{
    needs: AggregatedNeed[];
    unexpanded: BlockedSubRecipe[];
    decisionNodes: DecisionNode[];
  }>;
}

/** Order-level open-Shipment resolution shape shared with delegated package checks. */
export type OrderShipmentMatch<
  TShipment extends { shortcode: string } = { shortcode: string },
> =
  | {
      kind: "unique";
      shipment: TShipment;
      basis: "sole_open" | "items";
    }
  | {
      kind: "ambiguous";
      candidates: string[];
      /** `partial_order`: one open box, but the order still has unshipped items. */
      reason: "several_open" | "partial_order";
    }
  | { kind: "none" };

export type ShopOrderSearch = {
  query?: string;
  filters?: {
    status?: "all" | "in_progress";
    date?: { from?: string; to?: string };
  };
  pagination?: { cursor?: string; limit?: number };
};

export type ShopSyncMode = "incremental" | "backfill" | "tracking";

export type ShopPendingFetchInput = {
  runId: string;
  generation: number;
  mode: ShopSyncMode;
  request: ShopOrderSearch;
  readyAt: number;
};

export type ShopRecord = Record<string, z.JSONType>;

export type ShopOrders = ShopRecord & {
  orders?: ShopRecord[];
  shipments?: ShopRecord[];
};

export type ShopRead<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      code: "shop_rate_limited";
      source: z.infer<typeof shopRateLimitSource>;
      retryAfterMs: number;
      detail?: string;
    }
  | {
      ok: false;
      code: "upstream_response_rejected";
      detail?: string;
    };

/** What the account DO holds for one Run's next page. */
export type ShopPrefetchState =
  | { state: "ready"; response: ShopRead<ShopOrders> }
  | { state: "pending"; readyAt: number }
  | { state: "none" };

/**
 * Shop's RPC on its `ExternalAccountDurableObject` (`shop:<ledgerPartyId>`).
 * The gate, `clearRateLimit` and `disconnect` are the account object's own.
 */
export interface ShopAccountRpc {
  status(): Promise<ShopStatus>;
  startDevice(): Promise<ShopStatus>;
  pollDevice(): Promise<ShopStatus>;
  searchOrders(
    input: ShopOrderSearch,
    options?: { paced?: boolean },
  ): Promise<ShopRead<ShopOrders>>;
  schedulePendingFetch(input: ShopPendingFetchInput): Promise<void>;
  consumePrefetchedOrders(
    runId: string,
    request: ShopOrderSearch,
    generation?: number,
  ): Promise<ShopPrefetchState>;
  cancelPendingFetch(runId: string, generation?: number): Promise<void>;
  getOrder(id: string): Promise<ShopRead<ShopOrders>>;
}
