import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vite-plus/test";

import { BrowserCommandSignal, browserRepairExtension } from "./browser-tools";

const context = BACKGROUND_CONTEXT;
const first = "https://store.example/one";
const second = "https://store.example/two";
const third = "https://store.example/three";

it.each(["challenge", "refusal", "complete"])(
  "uses one Pi turn for independent listings and respects %s",
  async (mode) => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const visited: string[] = [];
    const firstVisit = Promise.withResolvers<{
      commandId: string;
      piTaskId: string;
    }>();
    const readBrowserCommand = vi.fn();
    const enqueueBrowserCommand = vi.fn(
      async ({
        url,
        commandId,
        piTaskId,
      }: {
        url: string;
        commandId: string;
        piTaskId: string;
      }) => {
        visited.push(url);
        if (mode === "refusal" && url === second)
          return { status: "refused", reason: "Grant ended" };
        const cached = {
          status: "already_completed",
          commandId,
          observation: {
            url,
            finalUrl: url,
            origin: new URL(url).origin,
            title: "Listing " + visited.length,
            kind: "product",
            links: [],
            images: [],
            text: "Synthetic".repeat(4000),
            identifiers: {},
            challenge: { detected: mode === "challenge" && url === second },
          },
        };
        if (url !== first) return cached;
        readBrowserCommand.mockResolvedValue({
          ...cached,
          status: "completed",
        });
        firstVisit.resolve({ commandId, piTaskId });
        return {
          status: "queued",
          url,
          commandId,
          expiresAt: new Date(Date.now() + 30000).toISOString(),
          hasConnectedBrowser: true,
        };
      },
    );
    registry.install(
      browserRepairExtension({
        services: () =>
          fromPartial({ enqueueBrowserCommand, readBrowserCommand }),
        generationFor: async () => "fixture",
        loadContext: vi.fn(),
      }),
    );
    let transcript = "";
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          fauxToolCall("browser_read", {
            urls: [first, first, second, third],
            reason: "Inspect missing variants",
          }),
          { stopReason: "toolUse" },
        ),
      (request) => {
        transcript = JSON.stringify(request.messages);
        return fauxAssistantMessage("Finished");
      },
    ]);
    const pi = await Harness.open(
      new MemoryStorage(),
      { models, registry },
      context,
    );
    try {
      const root = await pi.root(context);
      await root.configure(
        { model: { provider: faux.provider.id, modelId: faux.getModel().id } },
        context,
      );
      const submission = await root.submit(
        { type: "input", content: "Inspect listings" },
        context,
      );
      const { commandId, piTaskId } = await firstVisit.promise;
      expect(visited).toEqual([first]);
      await pi.commit(
        (tx) =>
          tx.signal(
            Number(piTaskId) as TaskId,
            BrowserCommandSignal,
            commandId,
            { commandId, status: "completed", observedUrl: first },
          ),
        context,
      );
      expect((await submission.wait(context)).status).toBe("done");
      expect(visited).toEqual(
        mode === "complete" ? [first, second, third] : [first, second],
      );
      expect(transcript).toContain("Listing 1");
      expect(transcript).not.toContain("Synthetic".repeat(200));
      expect(transcript).toContain(
        mode === "complete"
          ? "Listing 3"
          : mode === "refusal"
            ? "Grant ended"
            : "stoppedAt",
      );
    } finally {
      await pi.close(context);
    }
  },
);
