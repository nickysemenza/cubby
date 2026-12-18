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

import {
  BrowserCommandSignal,
  MemberApprovalSignal,
  browserRepairExtension,
  BrowserInvestigationDoc,
  initialInspectionHook,
  projectBrowserLiveState,
} from "./browser-tools";

const context = BACKGROUND_CONTEXT;
const first = "https://store.example/one";
const second = "https://store.example/two";
const third = "https://store.example/three";

const approved = [
  first,
  second,
  third,
  ...Array.from({ length: 5 }, (_, i) => first + "-" + i),
];
it.each(["challenge", "refusal", "complete", "full"])(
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
            text: mode === "full" ? "X".repeat(7000) : "Synthetic".repeat(4000),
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
            urls: mode === "full" ? approved : [first, first, second, third],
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
        mode === "full"
          ? approved
          : mode === "complete"
            ? [first, second, third]
            : [first, second],
      );
      expect(transcript).toContain("Listing 1");
      expect(transcript).not.toContain("Synthetic".repeat(200));
      expect(transcript).toContain(
        mode === "full"
          ? "Listing 8"
          : mode === "complete"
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

it("uses one scoped initial read across model turns and drops it on the next dispatch", async () => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  let generation = "first";
  const reads: string[] = [];
  const enqueue = vi.fn(async () => ({
    status: "refused",
    reason: "Unavailable",
  }));
  registry.install(
    browserRepairExtension({
      services: () =>
        fromPartial({
          enqueueBrowserCommand: enqueue,
        }),
      generationFor: async () => generation,
      loadContext: vi.fn(),
      initialInspection: initialInspectionHook({
        root: (ctx) => pi.root(ctx),
        generation: () => generation,
        read: async (stamp) => {
          reads.push(stamp);
          return fromPartial({
            targetKind: "purchase",
            mode: "investigate",
            initialPage: {
              evidenceRef: "internal-seed-id",
              observation: fromPartial({
                url: first,
                finalUrl: first,
                origin: new URL(first).origin,
                kind: "product",
                title: "Tab marker",
                links: [
                  {
                    href: second,
                    ref: "details",
                    label: "Details",
                    kind: "other",
                  },
                ],
                images: [],
                text: "From tab",
                identifiers: {},
                challenge: { detected: false },
              }),
            },
            purchase: fromPartial({
              shortcode: "PUR-TEST1",
              vendorName: "Fictional",
              notes: "private fixture marker",
              products: [],
            }),
          });
        },
      }),
    }),
  );
  const seen: string[] = [];
  faux.setResponses([
    (req) => {
      seen.push(JSON.stringify(req.messages));
      return fauxAssistantMessage(
        fauxToolCall("browser_follow", {
          pageRef: "p1",
          linkRef: "details",
          reason: "Check listing",
        }),
        { stopReason: "toolUse" },
      );
    },
    (req) => {
      seen.push(JSON.stringify(req.messages));
      return fauxAssistantMessage("Done");
    },
    (req) => {
      seen.push(JSON.stringify(req.messages));
      return fauxAssistantMessage("Done");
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
    const run = async (content: string) =>
      (
        await (
          await root.submit({ type: "input", content }, context)
        ).wait(context)
      ).status;
    expect(await run("Inspect listings")).toBe("done");
    expect(reads).toEqual(["first"]);
    expect(seen[0]).toContain("Tab marker");
    expect(seen[0]).not.toContain("internal-seed-id");
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: second }),
    );
    expect(seen[0]).toContain("private fixture marker");
    expect(seen[1]).toContain("private fixture marker");
    const state = projectBrowserLiveState(
      await pi.snapshot(BrowserInvestigationDoc, root.id, context),
    );
    expect(state?.purchaseShortcode).toEqual("PUR-TEST1");
    expect(JSON.stringify(state)).not.toContain("private fixture marker");
    generation = "second";
    expect(await run("Resume")).toBe("done");
    expect(seen[2]).not.toContain("private fixture marker");
    expect(reads).toEqual(["first"]);
  } finally {
    await pi.close(context);
  }
});

it.each(["approved", "rejected", "expired"] as const)(
  "resumes a parked repair from the saved %s decision without asking the model again",
  async (status) => {
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const waiting = Promise.withResolvers<{
      proposalId: string;
      piTaskId: string;
    }>();
    const applyBrowserRepairProposal = vi
      .fn()
      .mockResolvedValue({ status: "applied", summary: { appliedCount: 1 } });
    const saveBrowserRepairProposal = vi.fn(
      async (input: { proposalId: string; piTaskId: string }) => {
        waiting.resolve(input);
        return {
          proposalId: input.proposalId,
          status: "proposed",
          approvedActionIds: null,
          decisionNote: null,
        };
      },
    );
    const readBrowserRepairProposal = vi.fn().mockResolvedValue({
      status,
      approvedActionIds: status === "approved" ? ["cups"] : null,
    });
    registry.install(
      browserRepairExtension({
        services: () =>
          fromPartial({
            saveBrowserRepairProposal,
            readBrowserRepairProposal,
            applyBrowserRepairProposal,
          }),
        generationFor: async () => "fixture",
        loadContext: vi.fn(),
      }),
    );
    const extra = vi.fn(() => {
      waiting.reject(new Error("Proposal did not park"));
      return fauxAssistantMessage("Unexpected second turn");
    });
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          fauxToolCall("propose_purchase_repair", {
            summary: "Check parcel",
            findings: [],
            actions: [
              {
                id: "cups",
                kind: "attach_parcel_line",
                label: "Cups",
                rationale: "Packing slip",
                purchaseShortcode: "PUR-TEST2",
                shipmentShortcode: "SHIP-TEST2",
                expenseShortcode: "EXP-TEST2",
                productShortcode: "PRD-TEST2",
                quantity: 2,
                trackingNumber: "TESTTRACKA",
                sourceUrl: first,
                evidenceQuote: "TESTTRACKA: two cups",
              },
            ],
          }),
          { stopReason: "toolUse" },
        ),
      extra,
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
        { type: "input", content: "Review parcel" },
        context,
      );
      const { proposalId, piTaskId } = await waiting.promise;
      expect(applyBrowserRepairProposal).not.toHaveBeenCalled();
      // A delayed positive signal must never supersede the recorded decision.
      await pi.commit(
        (tx) =>
          tx.signal(
            Number(piTaskId) as TaskId,
            MemberApprovalSignal,
            proposalId,
            { proposalId, decision: "approved", approvedActionIds: ["cups"] },
          ),
        context,
      );
      expect((await submission.wait(context)).status).toBe("done");
      expect(readBrowserRepairProposal).toHaveBeenCalledWith({
        proposalId,
        expireIfProposed: false,
      });
      expect(applyBrowserRepairProposal.mock.calls.map(([arg]) => arg)).toEqual(
        status === "approved"
          ? [
              {
                proposalId,
                generation: "fixture",
                operationId: "apply-repair:" + piTaskId,
              },
            ]
          : [],
      );
      expect(extra).not.toHaveBeenCalled();
    } finally {
      await pi.close(context);
    }
  },
);
