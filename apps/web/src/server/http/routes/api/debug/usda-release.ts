import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import type { UsdaReleaseRpc } from "~/domains/usda-release/server/operations/rpc";
import { activeUsdaRelease } from "~/domains/usda-release/server/service/client";
import { getUsdaReleaseEnv } from "~/server/cf-env";
import { db } from "~/server/db";
import { API_AUTH, isChallenge } from "~/server/http/authenticate";
import { authenticate } from "~/server/http/member-authenticate";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

const headers = { "Cache-Control": "private, no-store" };

async function timed<T>(fn: () => PromiseLike<T>) {
  const start = performance.now();
  const value = await fn();
  return { ms: Math.round((performance.now() - start) * 10) / 10, value };
}

async function withRelease(
  request: Request,
  action: (release: UsdaReleaseRpc) => Promise<object>,
) {
  const authenticated = await authenticate(request, API_AUTH);
  if (isChallenge(authenticated))
    return Response.json(
      { error: authenticated.message },
      { status: authenticated.status, headers },
    );
  const env = getUsdaReleaseEnv();
  if (!env)
    return Response.json(
      { error: "USDA_RELEASE binding is unavailable outside Workers" },
      { status: 503, headers },
    );
  try {
    return Response.json(await action(activeUsdaRelease(env)), { headers });
  } catch (error) {
    return Response.json(
      { error: getErrorMessage(error) },
      { status: 500, headers },
    );
  }
}

/**
 * The active USDA release's load state (ADR 0008). The first request after a
 * release is activated starts its load; `?probe=1` on a ready release also
 * times one search and one batch lookup through the binding. POST resumes a
 * failed load from its last committed shard, or on a ready release advances
 * Product links from superseded food revisions.
 */

export const handlers: ServerRouteHandlers<"/api/debug/usda-release"> = {
  GET: ({ request }) =>
    withRelease(request, async (release) => {
      const status = await timed(() => release.status());
      if (
        status.value.state !== "ready" ||
        new URL(request.url).searchParams.get("probe") !== "1"
      )
        return { ...status.value, statusMs: status.ms };
      const search = await timed(() =>
        release.search({
          nameFilter: "cheddar cheese",
          orderBy: "relevance",
          direction: "asc",
          foodsOnly: true,
          pageIndex: 0,
          pageSize: 50,
        }),
      );
      const ids = search.value.data.map((row) => row.fdc_id);
      const batch = await timed(() =>
        release.lookupBatch(ids.map((fdc_id) => ({ kind: "fdc", fdc_id }))),
      );
      return {
        ...status.value,
        statusMs: status.ms,
        probe: {
          searchMs: search.ms,
          searchCount: search.value.count,
          batchMs: batch.ms,
          batchSize: ids.length,
        },
      };
    }),
  POST: ({ request }) =>
    withRelease(request, async (release) => {
      const status = await release.status();
      if (status.state === "failed") return await release.resume();
      if (status.state !== "ready") return status;
      // Lazy: product orchestration stays off the first-request bundle.
      const [{ USDAClient }, { advanceProductUsdaLinks }] = await Promise.all([
        import("~/server/clients/usda"),
        import("~/domains/usda-food/server/service/usda-link-advance.service"),
      ]);
      return {
        ...status,
        advanced: await advanceProductUsdaLinks(db, new USDAClient(release)),
      };
    }),
};
