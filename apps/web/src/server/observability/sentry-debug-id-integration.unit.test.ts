import * as Sentry from "@sentry/cloudflare";
import { describe, expect, it } from "vite-plus/test";

import {
  debugIdIntegration,
  parseDebugIds,
} from "~/server/observability/sentry-debug-id-integration";

const ID = "11111111-2222-4333-8444-555555555555";

async function sentEvent(ids: () => Promise<ReadonlyMap<string, string>>) {
  const sent: Sentry.Event[] = [];
  const client = new Sentry.CloudflareClient({
    dsn: "https://public@sentry.example/1",
    integrations: [debugIdIntegration(ids)],
    stackParser: () => [],
    transport: () => ({
      send: async ([, items]) => {
        for (const [header, payload] of items)
          // SAFETY: an `event` item's payload is an event.
          if (header.type === "event") sent.push(payload as Sentry.Event);
        return {};
      },
      flush: async () => true,
    }),
  });
  client.init();
  client.captureEvent({
    exception: {
      values: [
        {
          type: "Error",
          value: "synthetic",
          stacktrace: {
            frames: [
              { filename: "node:internal/index.js", lineno: 1, colno: 1 },
              {
                filename: "file:///bundle/assets/server/widget.js",
                lineno: 2,
                colno: 40,
              },
            ],
          },
        },
      ],
    },
  });
  await client.flush(1_000);
  return sent[0];
}

describe("debugIdIntegration", () => {
  it("names the source map of each bundled frame in the sent event", async () => {
    const event = await sentEvent(async () =>
      parseDebugIds(`assets/server/widget.js ${ID},index.js ${ID}`),
    );
    expect(event?.debug_meta?.images).toEqual([
      {
        type: "sourcemap",
        code_file: "file:///bundle/assets/server/widget.js",
        debug_id: ID,
      },
    ]);
  });

  it("still sends the event when the IDs cannot load", async () => {
    const event = await sentEvent(() => Promise.reject(new Error("synthetic")));
    expect(event?.exception?.values?.[0]?.value).toBe("synthetic");
  });
});
