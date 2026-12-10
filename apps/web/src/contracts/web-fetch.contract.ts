import {
  webFetchAttemptFilter,
  webFetchAttemptInputById,
  webFetchAttemptOut,
  webFetchAttemptsOut,
  webFetchProbeOut,
  webFetchSummary,
  webFetchTestInput,
} from "@cubby/schemas/web-fetch";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

/**
 * The System → Fetches console over the web-fetch egress object: Browser Run
 * budget, host cooldowns and the redacted attempt log, plus a live probe and
 * a replay that re-reads its target instead of trusting the stored URL.
 */
export const webFetchContract = defineContract(
  "webFetch",
  {
    summary: query({
      input: z.strictObject({}),
      output: webFetchSummary,
      description:
        "Today's Browser Run budget, active host cooldowns and attempt counts.",
    }),
    attempts: query({
      input: webFetchAttemptFilter,
      output: webFetchAttemptsOut,
      description: "Recent redacted web-fetch attempts, newest first.",
    }),
    attempt: query({
      input: webFetchAttemptInputById,
      output: webFetchAttemptOut,
      description:
        "One web-fetch attempt with its redirect hops, tiers and redacted preview.",
    }),
    testUrl: mutation({
      note: "System console probe of outbound fetching; agents read pages through their own tools",
      input: webFetchTestInput,
      output: webFetchProbeOut,
      openWorld: true,
      description:
        "Fetch a public URL now through the gateway, ignoring the daily budget.",
    }),
    replay: mutation({
      note: "System console re-run of a recorded fetch attempt; UI diagnostics only",
      input: webFetchAttemptInputById,
      output: webFetchProbeOut,
      openWorld: true,
      description:
        "Re-fetch a recorded attempt's un-tokenized public URL. A tracking-link attempt replays through shipment.replay_tracking_link.",
    }),
  },
  { exposure: "view", readPolicy: "strong" },
);
