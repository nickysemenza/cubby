import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type {
  WebFetchProbeOut,
  WebFetchSummary,
} from "@cubby/schemas/web-fetch";

import { webFetchContract } from "~/contracts/web-fetch.contract";
import { createAppError } from "~/server/errors/app-error";
import { ExternalFetchError } from "~/server/external-fetch";
import { webFetchEgress } from "~/server/generic/web-fetch/repo/egress-client";
import {
  WEB_FETCH_BROWSER_CALLS_PER_DAY,
  WEB_FETCH_BROWSER_MS_PER_DAY,
  webFetchBudgetDay,
} from "~/server/generic/web-fetch/rpc";
import {
  fetchWebResource,
  type WebFetchRequest,
} from "~/server/generic/web-fetch/service/gateway";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

const emptySummary = (): WebFetchSummary => ({
  available: false,
  budget: {
    day: webFetchBudgetDay(Date.now()),
    calls: 0,
    browserMs: 0,
    callLimit: WEB_FETCH_BROWSER_CALLS_PER_DAY,
    browserMsLimit: WEB_FETCH_BROWSER_MS_PER_DAY,
  },
  dailyOutcomes: [],
  dailyBudget: [],
  cooldowns: [],
  total: 0,
  byOutcome: [],
  byCaller: [],
  byHost: [],
});

/** One admin probe: always recorded as `admin_test`, never budget-limited. */
async function probe(
  request: Omit<WebFetchRequest, "caller" | "bypassBudget">,
): Promise<WebFetchProbeOut> {
  try {
    const result = await fetchWebResource({
      ...request,
      caller: "admin_test",
      bypassBudget: true,
    });
    return { attempt: result.attempt, trackingPoll: null };
  } catch (error) {
    if (error instanceof ExternalFetchError)
      throw createAppError("WEB_FETCH_REFUSED", getErrorMessage(error), error);
    throw error;
  }
}

export const webFetchHandlers = implementOperationDomain(webFetchContract, {
  summary: async () => {
    const egress = webFetchEgress();
    if (!egress) return emptySummary();
    return { available: true, ...(await egress.getSummary()) };
  },
  attempts: async (_context, input) => {
    const egress = webFetchEgress();
    return egress
      ? { available: true, attempts: await egress.listAttempts(input) }
      : { available: false, attempts: [] };
  },
  attempt: async (_context, input) => {
    const egress = webFetchEgress();
    return { attempt: egress ? await egress.getAttempt(input.id) : null };
  },
  testUrl: (_context, input) =>
    probe({ url: input.url, tier: input.tier, browserAction: input.action }),
  replay: async (_context, input) => {
    const egress = webFetchEgress();
    const recorded = egress ? await egress.getAttempt(input.id) : null;
    const target = recorded?.replayTarget;
    if (!target)
      throw createAppError(
        "WEB_FETCH_REFUSED",
        "This attempt has no replay target: its URL carried a token and no tracking link names it.",
      );
    if (target.kind === "public_url")
      return probe({
        url: target.url,
        entityType: recorded.entityType,
        entityId: recorded.entityId,
      });
    throw createAppError(
      "WEB_FETCH_REFUSED",
      "A tracking-link attempt replays through shipment.replay_tracking_link.",
    );
  },
});
