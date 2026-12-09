import type { Rpc } from "@cloudflare/workers-types";

import type { ChatGptPlanRpc } from "./ai/chatgpt/rpc";
import type { AiResponseCacheRpc } from "./ai/response-cache-rpc";
import type { DatabaseFreshnessRpc } from "./db/freshness/rpc";
import type { CalendarFeedDurableObjectRpc } from "./domains/calendar/operations/rpc";
import type { ImageProcessingCompanionRpc } from "./domains/image-processing/operations/rpc";
import type { PurchaseImportRunAgentRpc } from "./domains/purchase-agent/service/environment";
import type { ShopAccountRpc } from "./domains/shop/operations/rpc";
import type { UsdaReleaseRpc } from "./domains/usda-release/operations/rpc";
// Type-only RPC contracts keep global Worker environment inference isolated from
// runtime implementations. ConfiguredWorkerRpc checks live config declarations;
// config-runtime-boundary.test.ts checks the entry module's actual re-export names.
import type { DurableSqlRpc, DurableSqlEntrypointRpc } from "./durable-sql-rpc";
import type { CronGateRpc } from "./machinery/cron-gate/rpc";
import type { HouseholdMachineryRpc } from "./machinery/household/rpc";
import type { ProviderGateRpc } from "./machinery/provider-gate/rpc";
import type { RunActorRpc } from "./machinery/run/rpc";

export type AiResponseCacheDurableObject = AiResponseCacheRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;
export type ChatGptPlanDurableObject = ChatGptPlanRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;

export type CalendarFeedDurableObject = CalendarFeedDurableObjectRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;
export type DatabaseFreshnessDurableObject = DatabaseFreshnessRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;
export type ImageProcessingDurableObject = ImageProcessingCompanionRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;
export type PurchaseImportRunAgent = PurchaseImportRunAgentRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;
export type UsdaReleaseDurableObject = UsdaReleaseRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;
export type HouseholdMachineryDurableObject = HouseholdMachineryRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;
export type ProviderGateDurableObject = ProviderGateRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;
export type RunDurableObject = RunActorRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;
export type CronGateDurableObject = CronGateRpc & Rpc.DurableObjectBranded;

export type AiGatewayEgressDurableObject =
  import("./ai/gateway-egress-contract").AiGatewayEgressRpc &
    DurableSqlRpc &
    Rpc.DurableObjectBranded;

export interface WorkerRpc {
  DurableObjectSql: new (
    ...args: never[]
  ) => DurableSqlEntrypointRpc & Rpc.WorkerEntrypointBranded;
  AiGatewayEgressDurableObject: AiGatewayEgressDurableObject;
  AiResponseCacheDurableObject: AiResponseCacheDurableObject;
  ShopAccountDurableObject: ShopAccountRpc &
    DurableSqlRpc &
    Rpc.DurableObjectBranded;
  ChatGptPlanDurableObject: ChatGptPlanDurableObject;
  CalendarFeedDurableObject: CalendarFeedDurableObject;
  DatabaseFreshnessDurableObject: DatabaseFreshnessDurableObject;
  ImageProcessingDurableObject: ImageProcessingDurableObject;
  PurchaseImportRunAgent: PurchaseImportRunAgent;
  UsdaReleaseDurableObject: UsdaReleaseDurableObject;
  HouseholdMachineryDurableObject: HouseholdMachineryDurableObject;
  ProviderGateDurableObject: ProviderGateDurableObject;
  RunDurableObject: RunDurableObject;
  CronGateDurableObject: CronGateDurableObject;
}

type Worker = typeof import("../../cloudflare.config").productionWorker;
type LiveExport = {
  [E in keyof Worker["exports"]]: Worker["exports"][E] extends {
    state: "deleted" | "renamed" | "transferred";
  }
    ? never
    : E;
}[keyof Worker["exports"]];
/** A new live export must supply its isolated RPC contract. */
export type ConfiguredWorkerRpc = { [E in LiveExport]: WorkerRpc[E] };
