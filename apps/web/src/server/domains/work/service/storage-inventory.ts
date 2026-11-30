import type {
  CloudStorage,
  DurableObjectClassStorage,
  DurableObjectStorageInventory,
} from "@cubby/schemas/kernel/storage-inventory";
import {
  CF_ACCOUNT_ID,
  CUBBY_AI_GATEWAY_ID,
} from "@cubby/shared/ai/gateway-metadata";
import { releaseId, usdaReleaseObjectName } from "@cubby/usda/release";
import { z } from "zod";

import {
  getAiResponseCacheNamespace,
  getAppOrigin,
  getCalendarFeedNamespace,
  getChatGptPlanNamespace,
  getCloudflareApiToken,
  getDatabaseFreshnessNamespace,
  getImageProcessingNamespace,
  getPurchaseImportRunAgentNamespace,
  getUsdaReleaseEnv,
  getVectorIndex,
  getAiGatewayEgress,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import { readCoordinatorRuns } from "~/server/domains/work/repo/storage-inventory";
import type {
  DurableStorageStats,
  DurableStorageStatsRpc,
} from "~/server/durable-storage-rpc";

/** Production store names (`apps/web/cloudflare.config.ts`). */
const R2_BUCKETS = ["foo", "cubby-usda-releases"];
const QUEUES = ["cubby-background", "cubby-telemetry"];
const RESPONSE_CACHE_SHARDS = 64;
/**
 * The Worker has 128 MB: thousands of in-flight RPCs exceeded it. Probes run
 * in batches and only the newest unretired coordinators are opened.
 */
const PROBE_BATCH = 16;
const COORDINATOR_SAMPLE = 100;

type Probe = {
  name: string;
  /** Resolved inside the probe: an unavailable binding fails only its own rows. */
  stub: () => DurableStorageStatsRpc | undefined;
  run?: DurableObjectClassStorage["instances"][number]["run"];
};

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

async function probe({ name, stub, run = null }: Probe) {
  const empty: DurableStorageStats = {
    databaseBytes: 0,
    tables: [],
    kvKeys: null,
  };
  try {
    const target = stub();
    if (!target)
      return {
        name,
        run,
        ...empty,
        error: "Binding is unavailable in this runtime",
      };
    // The census is household-wide on purpose: any member sees every sampled
    // coordinator's storage metadata (status and table counts), never its
    // transcript, which stays behind the Run-ownership proxy check.
    return { name, run, ...(await target.storageStats()), error: null };
  } catch (error) {
    return { name, run, ...empty, error: message(error) };
  }
}

/**
 * Every instance name the code addresses: singletons, the fixed cache shards,
 * the active USDA release, the gateway, the calendar origin, and each
 * unretired import Run coordinator. Retired coordinators already deleted
 * their storage, so they are counted without being opened.
 */
export async function readDurableObjectStorage(
  db: Database,
): Promise<DurableObjectStorageInventory> {
  const coordinators = await readCoordinatorRuns(db, COORDINATOR_SAMPLE);
  const usda = getUsdaReleaseEnv();
  const origin = getAppOrigin();
  const usdaName = usda
    ? usdaReleaseObjectName(releaseId.parse(usda.USDA_ACTIVE_RELEASE))
    : "active release";
  const calendarName = origin ? new URL(origin).hostname : "app origin";

  const classes: {
    className: string;
    binding: string;
    probes: Probe[];
    retired?: number;
    unmeasured?: number;
  }[] = [
    {
      className: "DatabaseFreshnessDurableObject",
      binding: "DB_FRESHNESS",
      probes: [
        {
          name: "household",
          stub: () =>
            getDatabaseFreshnessNamespace()?.getByName("household", {
              locationHint: "wnam",
            }),
        },
      ],
    },
    {
      className: "ImageProcessingDurableObject",
      binding: "IMAGE_PROCESSING",
      probes: [
        {
          name: "household",
          stub: () => getImageProcessingNamespace()?.getByName("household"),
        },
      ],
    },
    {
      className: "ChatGptPlanDurableObject",
      binding: "CHATGPT_PLAN",
      probes: [
        {
          name: "household",
          stub: () => getChatGptPlanNamespace()?.getByName("household"),
        },
      ],
    },
    {
      className: "AiGatewayEgressDurableObject",
      binding: "AI_GATEWAY_EGRESS",
      probes: [
        {
          name: CUBBY_AI_GATEWAY_ID,
          stub: () => getAiGatewayEgress(CUBBY_AI_GATEWAY_ID),
        },
      ],
    },
    {
      className: "AiResponseCacheDurableObject",
      binding: "AI_RESPONSE_CACHE",
      probes: Array.from({ length: RESPONSE_CACHE_SHARDS }, (_, shard) => ({
        name: `shard-${shard}`,
        stub: () => getAiResponseCacheNamespace()?.getByName(`shard-${shard}`),
      })),
    },
    {
      className: "CalendarFeedDurableObject",
      binding: "CALENDAR_FEED",
      probes: [
        {
          name: calendarName,
          stub: () =>
            origin
              ? getCalendarFeedNamespace()?.getByName(calendarName)
              : undefined,
        },
      ],
    },
    {
      className: "UsdaReleaseDurableObject",
      binding: "USDA_RELEASE",
      probes: [
        {
          name: usdaName,
          stub: () =>
            usda?.USDA_RELEASE.getByName(usdaName, {
              locationHint: "wnam",
            }),
        },
      ],
    },
    {
      className: "PurchaseImportRunAgent",
      binding: "PURCHASE_IMPORT_RUN",
      retired: coordinators.retired,
      unmeasured: coordinators.live - coordinators.rows.length,
      probes: coordinators.rows.map((row) => ({
        name: row.agentId ?? row.shortcode,
        stub: () =>
          row.agentId
            ? getPurchaseImportRunAgentNamespace()?.getByName(row.agentId)
            : undefined,
        run: {
          id: row.shortcode,
          status: row.status,
          awaitingRetirement: ["completed", "failed", "needs_review"].includes(
            row.status,
          ),
        },
      })),
    },
  ];
  const measured: DurableObjectClassStorage["instances"][] = classes.map(
    () => [],
  );
  const queue = classes.flatMap((entry, index) =>
    entry.probes.map((item) => ({ index, item })),
  );
  for (let at = 0; at < queue.length; at += PROBE_BATCH) {
    const batch = queue.slice(at, at + PROBE_BATCH);
    const results = await Promise.all(batch.map(({ item }) => probe(item)));
    batch.forEach(({ index }, offset) => {
      const result = results[offset];
      if (result) measured[index]?.push(result);
    });
  }
  return {
    classes: classes.map((entry, index) => ({
      className: entry.className,
      binding: entry.binding,
      retiredInstances: entry.retired ?? 0,
      unmeasuredInstances: entry.unmeasured ?? 0,
      instances: measured[index] ?? [],
    })),
  };
}

const ANALYTICS_QUERY = `query($account: string!, $since: Time!, $backlogSince: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    r2StorageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $since }, orderBy: [datetime_DESC]) {
      max { objectCount payloadSize metadataSize }
      dimensions { bucketName datetime }
    }
    queueBacklogAdaptiveGroups(limit: 1000, filter: { datetime_geq: $backlogSince }, orderBy: [datetime_DESC]) {
      avg { bytes messages }
      dimensions { queueId datetime }
    }
  } }
}`;

const analyticsAccount = z.object({
  r2StorageAdaptiveGroups: z.array(
    z.object({
      max: z.object({
        objectCount: z.number(),
        payloadSize: z.number(),
        metadataSize: z.number(),
      }),
      dimensions: z.object({ bucketName: z.string() }),
    }),
  ),
  queueBacklogAdaptiveGroups: z.array(
    z.object({
      avg: z.object({ bytes: z.number(), messages: z.number() }),
      dimensions: z.object({ queueId: z.string() }),
    }),
  ),
});
type AnalyticsAccount = z.infer<typeof analyticsAccount>;

const analyticsResponse = z.object({
  data: z.object({
    viewer: z.object({ accounts: z.array(analyticsAccount) }),
  }),
});
const queuesResponse = z.object({
  result: z.array(z.object({ queue_id: z.string(), queue_name: z.string() })),
});
const cloudflareErrors = z.object({
  errors: z.array(z.object({ message: z.string() })).nullish(),
});

async function cloudflare<S extends z.ZodTypeAny>(
  token: string,
  path: string,
  schema: S,
  init?: RequestInit,
): Promise<z.output<S>> {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
  });
  const body: unknown = await response.json();
  const errors = cloudflareErrors.safeParse(body).data?.errors ?? [];
  if (!response.ok || errors.length)
    throw new Error(
      `Cloudflare ${path} ${response.status}: ${errors.map((error) => error.message).join("; ") || response.statusText}`,
    );
  return schema.parse(body);
}

/** Queue names need Queues Read; without it the backlog keeps the queue id. */
async function queueNames(token: string) {
  try {
    const body = await cloudflare(
      token,
      `/accounts/${CF_ACCOUNT_ID}/queues`,
      queuesResponse,
    );
    return {
      names: new Map(
        body.result.map((queue) => [queue.queue_id, queue.queue_name]),
      ),
      error: null,
    };
  } catch (error) {
    return { names: null, error: message(error) };
  }
}

async function readAnalytics(token: string): Promise<CloudStorage["stores"]> {
  const now = Date.now();
  const [body, queues] = await Promise.all([
    cloudflare(token, "/graphql", analyticsResponse, {
      method: "POST",
      body: JSON.stringify({
        query: ANALYTICS_QUERY,
        variables: {
          account: CF_ACCOUNT_ID,
          since: new Date(now - 2 * 86_400_000).toISOString(),
          backlogSince: new Date(now - 3_600_000).toISOString(),
        },
      }),
    }),
    queueNames(token),
  ]);
  const account = body.data.viewer.accounts[0];
  // Rows are newest first, so the first row per bucket or queue is current.
  const buckets = new Map<
    string,
    AnalyticsAccount["r2StorageAdaptiveGroups"][number]
  >();
  for (const row of account?.r2StorageAdaptiveGroups ?? [])
    if (!buckets.has(row.dimensions.bucketName))
      buckets.set(row.dimensions.bucketName, row);
  const backlog = new Map<
    string,
    AnalyticsAccount["queueBacklogAdaptiveGroups"][number]
  >();
  for (const row of account?.queueBacklogAdaptiveGroups ?? [])
    if (!backlog.has(row.dimensions.queueId))
      backlog.set(row.dimensions.queueId, row);

  const r2 = R2_BUCKETS.map((name) => {
    const row = buckets.get(name);
    return {
      kind: "r2" as const,
      name,
      bytes: row ? row.max.payloadSize + row.max.metadataSize : null,
      items: row?.max.objectCount ?? null,
      error: row ? null : "No storage sample in the last two days",
    };
  });
  const queueRows = queues.names
    ? QUEUES.map((name) => {
        const id = [...queues.names.entries()].find(
          ([, queue]) => queue === name,
        )?.[0];
        const row = id ? backlog.get(id) : undefined;
        return {
          kind: "queue" as const,
          name,
          bytes: row?.avg.bytes ?? 0,
          items: Math.round(row?.avg.messages ?? 0),
          error: id ? null : "Queue not found in the account",
        };
      })
    : [...backlog.entries()].map(([id, row]) => ({
        kind: "queue" as const,
        name: id,
        bytes: row.avg.bytes,
        items: Math.round(row.avg.messages),
        error: `Named by id: ${queues.error}`,
      }));
  return [...r2, ...queueRows];
}

/** Vectorize through its binding; R2 and Queues through account analytics. */
export async function readCloudStorage(): Promise<CloudStorage> {
  const index = getVectorIndex();
  const vectorize = await (index
    ? index.describe().then(
        (info) => ({ bytes: null, items: info.vectorCount, error: null }),
        (error: unknown) => ({
          bytes: null,
          items: null,
          error: message(error),
        }),
      )
    : Promise.resolve({
        bytes: null,
        items: null,
        error: "Binding is unavailable in this runtime",
      }));
  const token = getCloudflareApiToken();
  let analytics: CloudStorage["stores"];
  try {
    if (!token) throw new Error("AI_GATEWAY_API_KEY is not set");
    analytics = await readAnalytics(token);
  } catch (error) {
    const reason = message(error);
    analytics = [
      ...R2_BUCKETS.map((name) => ({
        kind: "r2" as const,
        name,
        bytes: null,
        items: null,
        error: reason,
      })),
      ...QUEUES.map((name) => ({
        kind: "queue" as const,
        name,
        bytes: null,
        items: null,
        error: reason,
      })),
    ];
  }
  return {
    stores: [
      {
        kind: "vectorize",
        name: "cubby-openai-text-embedding-3-small-1536",
        ...vectorize,
      },
      ...analytics,
    ],
  };
}
