// Type-only RPC contracts keep global Worker environment inference isolated from
// runtime implementations. ConfiguredWorkerRpc checks live config declarations;
// config-runtime-boundary.test.ts checks the entry module's actual re-export names.
import type { Rpc } from "@cloudflare/workers-types";

import type { ChatGptPlanRpc } from "./ai/chatgpt/rpc";
import type { AiResponseCacheRpc } from "./ai/response-cache-rpc";
import type { DatabaseFreshnessRpc } from "./db/freshness/rpc";
import type { CalendarFeedDurableObjectRpc } from "./domains/calendar/operations/rpc";
import type { ImageProcessingCompanionRpc } from "./domains/image-processing/operations/rpc";
import type { PurchaseImportRunAgentRpc } from "./domains/purchase-agent/service/environment";
import type { UsdaReleaseRpc } from "./domains/usda-release/operations/rpc";
import type { DurableStorageStatsRpc } from "./durable-storage-rpc";

export type AiResponseCacheDurableObject = AiResponseCacheRpc &
  DurableStorageStatsRpc &
  Rpc.DurableObjectBranded;
export type ChatGptPlanDurableObject = ChatGptPlanRpc &
  DurableStorageStatsRpc &
  Rpc.DurableObjectBranded;

export type CalendarFeedDurableObject = CalendarFeedDurableObjectRpc &
  DurableStorageStatsRpc &
  Rpc.DurableObjectBranded;
export type DatabaseFreshnessDurableObject = DatabaseFreshnessRpc &
  DurableStorageStatsRpc &
  Rpc.DurableObjectBranded;
export type ImageProcessingDurableObject = ImageProcessingCompanionRpc &
  DurableStorageStatsRpc &
  Rpc.DurableObjectBranded;
export type PurchaseImportRunAgent = PurchaseImportRunAgentRpc &
  DurableStorageStatsRpc &
  Rpc.DurableObjectBranded;
export type UsdaReleaseDurableObject = UsdaReleaseRpc &
  DurableStorageStatsRpc &
  Rpc.DurableObjectBranded;

export type AiGatewayEgressDurableObject =
  import("./ai/gateway-egress-contract").AiGatewayEgressRpc &
    DurableStorageStatsRpc &
    Rpc.DurableObjectBranded;

export interface WorkerRpc {
  AiGatewayEgressDurableObject: AiGatewayEgressDurableObject;
  AiResponseCacheDurableObject: AiResponseCacheDurableObject;
  ChatGptPlanDurableObject: ChatGptPlanDurableObject;
  CalendarFeedDurableObject: CalendarFeedDurableObject;
  DatabaseFreshnessDurableObject: DatabaseFreshnessDurableObject;
  ImageProcessingDurableObject: ImageProcessingDurableObject;
  PurchaseImportRunAgent: PurchaseImportRunAgent;
  UsdaReleaseDurableObject: UsdaReleaseDurableObject;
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
