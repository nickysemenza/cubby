import type { Rpc } from "@cloudflare/workers-types";

import type { CalendarFeedDurableObjectRpc } from "~/domains/calendar/server/operations/rpc";
import type { ImageProcessingCompanionRpc } from "~/domains/image-processing/server/operations/rpc";
import type { PurchaseImportRunAgentRpc } from "~/domains/purchase-agent/server/service/environment";
import type { RunServiceRpc } from "~/domains/purchase-import/server/operations/run-service-rpc";
import type { UsdaReleaseRpc } from "~/domains/usda-release/server/operations/rpc";

import type { ChatGptPlanRpc } from "./ai/chatgpt/rpc";
import type { AiResponseCacheRpc } from "./ai/response-cache-rpc";
import type { DatabaseFreshnessRpc } from "./db/freshness/rpc";
// Type-only RPC contracts keep global Worker environment inference isolated from
// runtime implementations. ConfiguredWorkerRpc checks live config declarations;
// config-runtime-boundary.test.ts checks the entry module's actual re-export names.
import type { DurableSqlRpc, DurableSqlEntrypointRpc } from "./durable-sql-rpc";
import type { ExternalAccountRpc } from "./generic/external-account/rpc";
import type { WebFetchEgressRpc } from "./generic/web-fetch/rpc";
import type { CronGateRpc } from "./machinery/cron-gate/rpc";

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
export type CronGateDurableObject = CronGateRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;

export type WebFetchEgressDurableObject = WebFetchEgressRpc &
  DurableSqlRpc &
  Rpc.DurableObjectBranded;

export type AiGatewayEgressDurableObject =
  import("./ai/gateway-egress-contract").AiGatewayEgressRpc &
    DurableSqlRpc &
    Rpc.DurableObjectBranded;

export interface WorkerRpc {
  DurableObjectSql: new (
    ...args: never[]
  ) => DurableSqlEntrypointRpc & Rpc.WorkerEntrypointBranded;
  PurchaseRunServices: new (
    ...args: never[]
  ) => RunServiceRpc & Rpc.WorkerEntrypointBranded;
  AiGatewayEgressDurableObject: AiGatewayEgressDurableObject;
  AiResponseCacheDurableObject: AiResponseCacheDurableObject;
  ExternalAccountDurableObject: ExternalAccountRpc &
    DurableSqlRpc &
    Rpc.DurableObjectBranded;
  ChatGptPlanDurableObject: ChatGptPlanDurableObject;
  CalendarFeedDurableObject: CalendarFeedDurableObject;
  DatabaseFreshnessDurableObject: DatabaseFreshnessDurableObject;
  ImageProcessingDurableObject: ImageProcessingDurableObject;
  PurchaseImportRunAgent: PurchaseImportRunAgent;
  UsdaReleaseDurableObject: UsdaReleaseDurableObject;
  CronGateDurableObject: CronGateDurableObject;
  WebFetchEgressDurableObject: WebFetchEgressDurableObject;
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
