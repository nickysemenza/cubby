import {
  browserLiveStateSchema,
  browserPageReference,
} from "@cubby/schemas/browser-repair";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineSignal,
  defineTool,
  Harness,
  type TaskId,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vite-plus/test";

import {
  BrowserCommandSignal,
  browserRepairExtension,
  BrowserInvestigationDoc,
  initialInspectionHook,
  projectBrowserLiveState,
  discardRefusedContinuation,
  recordAccountPage,
  recordSavedEvidence,
  type BrowserInvestigationDocState,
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
it.each(["challenge", "refusal", "complete", "exchange", "mismatch", "full"])(
  "uses one Pi turn for independent listings and respects %s",
  async (mode) => {
    const complete = ["complete", "exchange", "mismatch"].includes(mode);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const visited: string[] = [];
    const parked =
      mode === "full" ? approved : complete ? [first] : [first, second];
    const nextVisit = () =>
      Promise.withResolvers<{ commandId: string; piTaskId: string }>();
    let firstVisit = nextVisit();
    const firstEnqueueStarted = Promise.withResolvers<void>();
    const releaseFirstEnqueue = Promise.withResolvers<void>();
    const pendingCounts: number[] = [];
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
        after?: string;
      }) => {
        // Until a slow answer is there, the next page is not asked for.
        if (mode === "full" && url === first) {
          firstEnqueueStarted.resolve();
          await releaseFirstEnqueue.promise;
        }
        visited.push(url);
        if (mode === "refusal" && url === third)
          return { status: "refused", reason: "Grant ended" };
        // Simulate the queued reply so the test can check orchestration after the challenge.
        if (mode === "challenge" && url === third)
          return {
            status: "queued",
            url,
            commandId,
            expiresAt: new Date(Date.now() + 30000).toISOString(),
          };
        const cached = {
          status: "already_completed",
          commandId,
          observation: {
            url,
            finalUrl: url,
            origin: new URL(url).origin,
            title: "Listing " + visited.length,
            kind: complete
              ? url === third && mode === "complete"
                ? "order"
                : "order_list"
              : "product",
            headings:
              complete && url === third
                ? [mode === "mismatch" ? "Order #OTHER" : "Order #SYN-FIRST"]
                : [],
            ...(complete &&
              url !== third && {
                visibleOrders: [
                  { orderId: "SYN-FIRST", linkRef: "l0" },
                  { orderId: "SYN-LAST", linkRef: "l39" },
                ],
              }),
            links: complete
              ? Array.from({ length: 40 }, (_, index) => ({
                  ref: "l" + index,
                  kind: "other",
                  label:
                    index === 0
                      ? "View receipt"
                      : "Item " + index + " 🧶".repeat(75),
                  href: index === 0 ? third : first + "/long-link-" + index,
                }))
              : [],
            images: [],
            tables: [],
            text:
              url === third && complete
                ? "Confirmed from order #SYN-OLD"
                : mode === "full"
                  ? "X".repeat(7000)
                  : "Synthetic".repeat(4000),
            identifiers: {},
            challenge: { detected: mode === "challenge" && url === second },
          },
        };
        if (!parked.includes(url)) return cached;
        readBrowserCommand.mockResolvedValueOnce({
          ...cached,
          status: "completed",
        });
        firstVisit.resolve({ commandId, piTaskId });
        return {
          status: "queued",
          url,
          commandId,
          expiresAt: new Date(Date.now() + 30000).toISOString(),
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
    const anyRef: unknown = expect.stringMatching(/^p[1-8]$/u);
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          fauxToolCall("browser_read", {
            urls:
              mode === "full"
                ? approved
                : [first, ...approved.slice(0, mode === "refusal" ? 4 : 3)],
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
      if (mode === "full") {
        await firstEnqueueStarted.promise;
        pendingCounts.push(enqueueBrowserCommand.mock.calls.length);
        releaseFirstEnqueue.resolve();
      }
      for (const [index, url] of parked.entries()) {
        const { commandId, piTaskId } = await firstVisit.promise;
        firstVisit = nextVisit();
        // Exactly one page is queued behind the open one.
        const ahead = Math.min(index + 2, mode === "full" ? 8 : 3);
        await vi.waitFor(() =>
          expect(visited).toEqual(approved.slice(0, ahead)),
        );
        await pi.commit(
          (tx) =>
            tx.signal(
              Number(piTaskId) as TaskId,
              BrowserCommandSignal,
              commandId,
              { commandId, status: "completed", observedUrl: url },
            ),
          context,
        );
      }
      expect((await submission.wait(context)).status).toBe("done");
      expect(pendingCounts).toEqual(mode === "full" ? [1] : []);
      const expected =
        mode === "full"
          ? approved
          : approved.slice(0, mode === "challenge" ? 2 : 3);
      const stopped = !complete && mode !== "full";
      const asked = enqueueBrowserCommand.mock.calls.map(([c]) => c);
      expect(asked.map((c) => c.url)).toEqual(
        mode === "full" ? approved : approved.slice(0, 3),
      );
      // Check that each queued command names its predecessor in the request.
      expect(asked.map((c) => c.after)).toEqual(
        asked.map((_, i) =>
          i > 0 && i <= parked.length ? asked[i - 1]!.piTaskId : undefined,
        ),
      );
      expect(readBrowserCommand.mock.calls.map(([c]) => c.commandId)).toEqual(
        enqueueBrowserCommand.mock.calls
          .slice(0, parked.length)
          .map(([c]) => c.commandId),
      );
      const output: Record<string, unknown> = JSON.parse(
        JSON.parse(transcript).at(-1).content[0].text,
      );
      expect(output).toMatchObject({
        pages: expected.map((url, i) =>
          mode === "refusal" && url === third
            ? { ok: false, refused: "Grant ended" }
            : {
                pageRef: anyRef,
                url,
                title: "Listing " + (i + 1),
                challenge: { detected: mode === "challenge" && url === second },
              },
        ),
        remaining: stopped ? 1 : 0,
      });
      expect(output.stoppedAt).toBe(stopped ? expected.length : undefined);
      const snapshot = await pi.snapshot(
        BrowserInvestigationDoc,
        root.id,
        context,
      );
      if (!snapshot) throw Error("Missing grouped observations");
      const scan = {
        revision: "a".repeat(64),
        afterPurchase: null,
        evidence: null,
        loaded: 1,
        total: 1,
      };
      const doc = { ...snapshot, accountScan: scan };
      const counts = () => projectBrowserLiveState(doc)?.savedOrders;
      // Both listings point to the same pair, including a link beyond
      // the model preview. Only one detail was opened.
      const details = complete
        ? { opened: mode === "mismatch" ? 0 : 1, total: 2 }
        : undefined;
      expect(counts()).toEqual({ loaded: 1, total: 1, storeDetails: details });
      doc.pageOrder = [...doc.pageOrder].reverse();
      expect(counts()?.storeDetails).toEqual(details);
      doc.pages = Object.fromEntries(
        Object.entries(doc.pages).map(([ref, page]) => [
          ref,
          page.url === third ? { ...page, generation: "previous" } : page,
        ]),
      );
      expect(counts()?.storeDetails).toEqual(
        details && { opened: 0, total: 2 },
      );
      expect(transcript.includes("View receipt")).toBe(complete);
      expect(JSON.stringify(output).includes("omittedTextChars")).toBe(
        mode !== "full",
      );
      expect(transcript.includes("SYN-FIRST")).toBe(complete);
      expect(transcript.includes("SYN-LAST")).toBe(complete);
      expect(transcript).not.toContain("/long-link-");
      expect(transcript).not.toContain("Synthetic".repeat(1_400));
    } finally {
      await pi.close(context);
    }
  },
);

it.each(["browser_follow", "browser_read", "group", "photos"])(
  "uses the scoped initial page via %s and drops it on the next dispatch",
  async (variant) => {
    const tool = variant === "photos" ? "browser_follow" : variant;
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    let generation = "first";
    const reads: string[] = [];
    const enqueue = vi.fn(
      async (command: { preferStart?: true; url: string; commandId: string }) =>
        tool === "group" && command.url === second
          ? {
              status: "already_completed",
              commandId: command.commandId,
              observation: {
                url: second,
                finalUrl: second,
                origin: new URL(second).origin,
                title: "First detail",
                kind: "order",
                links: [],
                images: [],
                tables: [],
                text: "Synthetic",
                identifiers: {},
                challenge: { detected: false },
              },
            }
          : {
              status: "refused",
              reason: "Unavailable",
            },
    );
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
              mode: "repair",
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
                    {
                      href: third,
                      ref: "more",
                      label: "Details",
                      kind: "other",
                    },
                    {
                      href: third + "/missing",
                      ref: "absent",
                      label: "Details",
                      kind: "other",
                    },
                  ],
                  images: [],
                  tables: [],
                  text: "Alpha Details\n---\nBeta Details",
                  positions: [
                    { offset: "Alpha ".length, ref: "details" },
                    {
                      offset: "Alpha Details\n---\nBeta ".length,
                      ref: "more",
                    },
                  ],
                  identifiers: {},
                  challenge: { detected: false },
                }),
              },
              investigation: fromPartial({
                receiptProductRepair: {
                  purchaseShortcode: "PUR-TEST1",
                  lines: [
                    {
                      expenseShortcode: "EXP-TEST1",
                      title: "Synthetic accepted item",
                    },
                  ],
                },
              }),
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
          fauxToolCall(
            tool === "group" ? "browser_follow" : tool,
            tool === "browser_read"
              ? { url: second, reason: "Check listing" }
              : {
                  pageRef: "p1",
                  linkRef:
                    tool === "group"
                      ? ["details", "details", "more"]
                      : "details",
                  reason: "Check listing",
                },
          ),
          { stopReason: "toolUse" },
        );
      },
      (req) => {
        seen.push(JSON.stringify(req.messages));
        return fauxAssistantMessage("Done");
      },
      (req) => {
        seen.push(JSON.stringify(req.messages));
        return fauxAssistantMessage(
          tool === "group"
            ? fauxToolCall("browser_follow", {
                pageRef: "p1",
                linkRef: ["details", "more"],
                reason: "Check after resume",
              })
            : fauxToolCall("browser_read", {
                url: second,
                reason: "Check after resume",
              }),
          { stopReason: "toolUse" },
        );
      },
      () => fauxAssistantMessage("Done"),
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
      const photos = [
        { type: "text" as const, text: "Inspect listings" },
        { type: "image" as const, mimeType: "image/jpeg", data: "cGhvdG8=" },
      ];
      const run = async (content: string | typeof photos) =>
        (
          await (
            await root.submit({ type: "input", content }, context)
          ).wait(context)
        ).status;
      expect(
        await run(variant === "photos" ? photos : "Inspect listings"),
      ).toBe("done");
      for (const turn of seen.slice(0, 2)) {
        expect(turn.match(/cGhvdG8=/g) ?? []).toHaveLength(
          variant === "photos" ? 1 : 0,
        );
        expect(turn).toContain("Inspect listings");
      }
      expect(reads).toEqual(["first"]);
      const messages = JSON.parse(seen[0]!) as {
        role: string;
        content: string | { type: string; text?: string }[];
      }[];
      const request = messages.find(({ role }) => role === "user");
      if (!request) throw Error("Missing synthetic inspection request");
      const encoded =
        typeof request.content === "string"
          ? request.content
          : request.content.find(({ text }) =>
              text?.startsWith('{"savedEvidence":'),
            )?.text;
      if (!encoded) throw Error("Missing scoped inspection evidence");
      const { savedEvidence } = JSON.parse(encoded);
      expect(savedEvidence).toMatchObject({
        investigation: {
          receiptProductRepair: {
            lines: [expect.objectContaining({ expenseShortcode: "EXP-TEST1" })],
          },
        },
        initialPage: {
          title: "Tab marker",
          text: expect.stringContaining("Alpha [details] Details"),
          otherLinks: "[absent Details]",
        },
      });
      expect(savedEvidence.initialPage.text).toContain("Beta [more] Details");
      expect(encoded).not.toContain("internal-seed-id");
      expect(enqueue.mock.calls.map(([call]) => call.url)).toEqual(
        tool === "group" ? [second, third] : [second],
      );
      for (const [call] of enqueue.mock.calls)
        expect(call).toMatchObject({ kind: "follow" });
      expect(seen[1]?.includes("First detail")).toBe(tool === "group");
      expect(seen[1]?.includes("stoppedAt")).toBe(tool === "group");
      expect(seen[0]).toContain("private fixture marker");
      expect(seen[1]).toContain("private fixture marker");
      expect(enqueue.mock.calls[0]?.[0].preferStart).toBe(
        tool === "browser_read" ? true : undefined,
      );
      const state = projectBrowserLiveState(
        await pi.snapshot(BrowserInvestigationDoc, root.id, context),
      );
      expect(state?.purchaseShortcode).toEqual("PUR-TEST1");
      expect(JSON.stringify(state)).not.toContain("private fixture marker");
      generation = "second";
      expect(await run("Resume")).toBe("done");
      expect(seen[2]).not.toContain("private fixture marker");
      expect(seen[2]).not.toContain("Synthetic accepted item");
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining(
          tool === "group"
            ? { url: third, kind: "follow" }
            : { url: second, kind: "read" },
        ),
      );
      expect(reads).toEqual(["first"]);
    } finally {
      await pi.close(context);
    }
  },
);

it("retries a rejected browser report with a new proposal ID", async () => {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const error = "Finding other references a sourceUrl outside this Purchase";
  const save = vi
    .fn(async ({ proposalId }: { proposalId: string }) => ({
      proposalId,
      status: "findings_only",
    }))
    .mockRejectedValueOnce(new Error(error));
  const checkpoint = vi.fn();
  const extension = browserRepairExtension({
    checkpoint,
    services: () => fromPartial({ saveBrowserRepairProposal: save }),
    generationFor: async () => "fixture",
    loadContext: vi.fn(),
  });
  registry.install(extension);
  expect(
    extension.tools?.find(({ name }) => name === "propose_purchase_repair")
      ?.parameters,
  ).toMatchObject({
    required: ["summary", "findings"],
    additionalProperties: false,
  });
  const finding = (id: string) => ({
    id,
    severity: "warning",
    title: "Another photo",
    detail: "The listing shows a better photo.",
  });
  const propose = (ids: string[], extra = {}) =>
    fauxAssistantMessage(
      fauxToolCall("propose_purchase_repair", {
        summary: "Reviewed",
        findings: ids.map(finding),
        ...extra,
      }),
      { stopReason: "toolUse" },
    );
  const feedback = vi.fn();
  faux.setResponses([
    () => propose(["own"], { actions: [] }),
    () => propose(["own", "other"]),
    (req) => {
      feedback(req.messages.at(-1));
      return propose(["own"]);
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
    const input = await root.submit(
      { type: "input", content: "Review" },
      context,
    );
    expect((await input.wait(context)).status).toBe("done");
    expect(feedback).toHaveBeenCalledWith(
      expect.objectContaining({ role: "toolResult", isError: true }),
    );
    expect(JSON.stringify(feedback.mock.calls)).toContain(error);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[0]![0].proposalId).not.toBe(
      save.mock.calls[1]![0].proposalId,
    );
    expect(checkpoint.mock.calls.map(([name]) => name)).toEqual([
      "proposal.save",
      "proposal.save",
      "proposal.saved",
      "proposal.committed",
    ]);
    expect(save.mock.calls[1]![0]).toMatchObject({
      proposal: { findings: [finding("own")] },
    });
  } finally {
    await pi.close(context);
  }
});

it("wakes a Run parked on an older proposal without applying it", async () => {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const approval = defineSignal({
    name: "cubby.browser.member_approval",
    version: 1,
    schema: { type: "object" } as const,
  });
  const olderId = crypto.randomUUID();
  const parked = Promise.withResolvers<string>();
  registry.install(
    defineExtension({
      name: "cubby.browser_repair",
      tools: [
        defineTool({
          name: "propose_purchase_repair",
          description: "Older version",
          parameters: { type: "object" },
          replay: "safe",
          execute: async (_args, api) => {
            parked.resolve(String(api.taskId));
            return {
              kind: "sleep",
              signals: [approval.key(olderId)],
              until: api.now() + 60_000,
              checkpoint: { proposalId: olderId },
            };
          },
        }),
      ],
    }),
  );
  const report = (extra = {}) =>
    fauxAssistantMessage(
      fauxToolCall("propose_purchase_repair", {
        summary: "Check parcel",
        findings: [],
        ...extra,
      }),
      { stopReason: "toolUse" },
    );
  const feedback = vi.fn();
  faux.setResponses([
    () => report({ actions: [{ id: "cups", kind: "link_expense_product" }] }),
    (req) => {
      feedback(req.messages.findLast(({ role }) => role === "toolResult"));
      return report();
    },
  ]);
  const save = vi.fn(async ({ proposalId }: { proposalId: string }) => ({
    proposalId,
    status: "findings_only",
  }));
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
    const piTaskId = await parked.promise;
    // The new version takes the older one's place while the Run waits.
    registry.install(
      browserRepairExtension({
        services: () => fromPartial({ saveBrowserRepairProposal: save }),
        generationFor: async () => "fixture",
        loadContext: vi.fn(),
      }),
    );
    await pi.commit(
      (tx) =>
        tx.signal(Number(piTaskId) as TaskId, approval, olderId, {
          proposalId: olderId,
          decision: "approved",
          approvedActionIds: ["cups"],
        }),
      context,
    );
    expect((await submission.wait(context)).status).toBe("done");
    expect(feedback).toHaveBeenCalledWith(
      expect.objectContaining({ role: "toolResult", isError: true }),
    );
    expect(save.mock.calls.map(([sent]) => sent)).toEqual([
      expect.objectContaining({
        proposal: { summary: "Check parcel", findings: [] },
      }),
    ]);
  } finally {
    await pi.close(context);
  }
});

it("shows the larger page budget only for account reconciliation", () => {
  const doc = fromPartial<BrowserInvestigationDocState>({
    pageOrder: [],
    pages: {},
  });
  const limit = () => projectBrowserLiveState(doc)?.maxObservations;
  expect(limit()).toBe(8);
  for (const mode of ["fill_gaps", "refresh_all"] as const) {
    recordSavedEvidence(
      doc,
      fromPartial({ targetKind: "vendor_account", reconciliation: { mode } }),
    );
    expect(limit()).toBe(64);
    recordSavedEvidence(
      doc,
      fromPartial({ targetKind: "purchase", reconciliation: { mode } }),
    );
    expect(limit()).toBe(8);
  }
  recordSavedEvidence(doc, fromPartial({ targetKind: "vendor_account" }));
  expect(limit()).toBe(8);
});

it("counts a continuous prefix of saved evidence across retries and lookups", () => {
  const doc = fromPartial<BrowserInvestigationDocState>({
    pageOrder: [],
    pages: {},
  });
  const revision = "a".repeat(64);
  const cursor = { revision: "b".repeat(64), offset: 3 };
  const first = fromPartial<Parameters<typeof recordAccountPage>[1]>({
    vendorAccount: {
      accountRevision: revision,
      purchaseOffset: 0,
      totalPurchases: 3,
      purchases: [{}, {}],
      nextAfterPurchase: "PUR-2345",
    },
  });
  const last = fromPartial<Parameters<typeof recordAccountPage>[1]>({
    vendorAccount: {
      accountRevision: revision,
      purchaseOffset: 2,
      totalPurchases: 3,
      purchases: [{}],
      nextAfterPurchase: null,
    },
  });
  const progress = () => projectBrowserLiveState(doc)?.savedOrders;
  const next = { afterPurchase: "PUR-2345", accountRevision: revision };
  recordAccountPage(doc, last, next);
  expect(progress()).toBeUndefined();
  recordAccountPage(doc, { ...first, nextEvidence: cursor });
  recordAccountPage(doc, last, next);
  recordAccountPage(doc, first, { evidenceCursor: { ...cursor, offset: 4 } });
  expect(progress()).toEqual({ loaded: 0, total: 3 });
  const later = { ...cursor, offset: 8 };
  recordAccountPage(
    doc,
    { ...first, nextEvidence: later },
    { evidenceCursor: cursor },
  );
  recordAccountPage(doc, { ...first, nextEvidence: cursor });
  discardRefusedContinuation(
    doc,
    {
      accountRevision: revision,
      evidenceCursor: cursor,
    },
    "evidence",
  );
  expect(doc.accountScan?.evidence).toEqual(later);
  discardRefusedContinuation(
    doc,
    {
      accountRevision: revision,
      evidenceCursor: later,
    },
    "evidence",
  );
  expect(progress()).toBeUndefined();
  recordAccountPage(doc, { ...first, nextEvidence: later });
  recordAccountPage(doc, first, { evidenceCursor: later });
  recordAccountPage(doc, first, { evidenceCursor: cursor });
  recordAccountPage(doc, last, { orderNumbers: ["SYN-1"] });
  discardRefusedContinuation(
    doc,
    { ...next, orderNumbers: ["SYN-1"] },
    "account",
  );
  discardRefusedContinuation(
    doc,
    { ...next, accountRevision: "d".repeat(64) },
    "account",
  );
  expect(progress()).toEqual({ loaded: 2, total: 3 });
  recordAccountPage(doc, { ...last, nextEvidence: later }, next);
  discardRefusedContinuation(
    doc,
    { ...next, evidenceCursor: later },
    "evidence",
  );
  expect(progress()).toEqual({ loaded: 2, total: 3 });
  expect(doc.accountScan?.evidence).toBeNull();
  recordAccountPage(doc, { ...last, nextEvidence: later }, next);
  recordAccountPage(doc, { ...last, nextEvidence: cursor }, next);
  expect(doc.accountScan?.evidence).toEqual(later);
  const refreshed = { ...cursor, revision: "e".repeat(64) };
  recordAccountPage(doc, { ...last, nextEvidence: refreshed }, next);
  expect(doc.accountScan?.evidence).toEqual(refreshed);
  recordAccountPage(doc, last, next);
  recordAccountPage(doc, first);
  expect(progress()).toEqual({ loaded: 3, total: 3 });
  expect(JSON.stringify(projectBrowserLiveState(doc))).not.toContain(revision);
  discardRefusedContinuation(doc, next, "account");
  expect(progress()).toBeUndefined();
  recordAccountPage(doc, {
    ...first,
    vendorAccount: { ...first.vendorAccount!, accountRevision: "c".repeat(64) },
  });
  expect(progress()).toEqual({ loaded: 2, total: 3 });
  doc.accountScan!.loaded = 4;
  expect(progress()).toBeUndefined();
});

it("projects only complete inspection rows and drops evidence on account drift", () => {
  const doc = fromPartial<BrowserInvestigationDocState>({
    pageOrder: [],
    pages: {},
    vendorAccountShortcode: "VACCT-23456",
  });
  const revision = "a".repeat(64);
  const order = {
    shortcode: "PUR-23456",
    orderId: "AB-42",
    statedTotal: 12.75,
    orderUrl: null,
    locatorDetailUrl: null,
    settlementStatus: "unknown" as const,
  };
  const vendorAccount = {
    shortcode: doc.vendorAccountShortcode,
    accountRevision: revision,
    purchaseOffset: 0,
    totalPurchases: 1,
    purchases: [{ ...order, notes: "private investigation notes" }],
  };
  const rows = () => projectBrowserLiveState(doc)?.inspectedOrders;
  recordAccountPage(
    doc,
    fromPartial({
      vendorAccount,
      nextEvidence: { revision: "b".repeat(64), offset: 1 },
    }),
  );
  expect(rows()).toEqual([]);
  recordAccountPage(doc, fromPartial({ vendorAccount }), {
    evidenceCursor: { revision: "b".repeat(64), offset: 1 },
  });
  expect(rows()).toEqual([order]);
  // A historical account scan only has its original read.
  if (!doc.accountScan) throw new Error("expected a completed scan");
  delete doc.accountScan.orders;
  doc.initialRead = {
    generation: "first",
    json: JSON.stringify({ vendorAccount }),
  };
  expect(rows()).toEqual([order]);
  doc.accountScan.revision = "c".repeat(64);
  expect(rows()).toBeUndefined();
});

it("settles a resumed read and reports refusal of an explicit reread", async () => {
  const commandId = crypto.randomUUID();
  const observation = {
    url: first,
    finalUrl: first,
    origin: new URL(first).origin,
    title: "Kettle Listing",
    kind: "product" as const,
    headings: ["Specifications"],
    text: "Intro ".repeat(1500) + "\nSpecifications\nCapacity: 1.2L",
    observedAt: "2026-01-15T12:00:00.000Z",
    truncated: false,
    images: [],
    links: [],
    tables: [],
    identifiers: {},
    challenge: { detected: false },
  };
  const expectedDetails = {
    stage: "analyzing",
    label: "Observed Kettle Listing",
    url: first,
    pageRef: "p1",
  };

  const readBrowserCommand = vi
    .fn()
    .mockResolvedValue({ status: "completed", commandId, observation });
  const enqueueBrowserCommand = vi
    .fn()
    .mockResolvedValue({ status: "refused", reason: "Visit limit" });
  const generation = "fixture";
  const tools = browserRepairExtension({
    services: () => fromPartial({ readBrowserCommand, enqueueBrowserCommand }),
    generationFor: async () => generation,
    loadContext: vi.fn(),
  }).tools;
  const browserRead = tools?.find((tool) => tool.name === "browser_read");
  const reread = tools?.find((tool) => tool.name === "browser_reread");
  if (!browserRead || !reread) throw Error("Missing browser tools");
  const doc = { pageOrder: [], pages: {}, observationsUsed: 0 };
  const detailsSpy = vi.fn();
  const wakeApi = fromPartial<ToolExecutionApi>({
    taskId: 1,
    wake: {
      reason: "signal",
      signal: BrowserCommandSignal.name,
      key: commandId,
    },
    checkpoint: { commandId },
    readSignal: vi.fn().mockResolvedValue({
      kind: "value",
      value: { commandId, status: "completed", observedUrl: first },
    }),
    commit: vi.fn(async (write: (tx: unknown) => Promise<unknown>) =>
      write({ doc: async () => doc }),
    ),
    details: detailsSpy,
  });
  const direct = await browserRead.execute(
    { url: first, reason: "Inspect kettle" },
    wakeApi,
    context,
  );
  expect(detailsSpy).not.toHaveBeenCalled();
  expect(direct).toMatchObject({ details: expectedDetails });
  // A cover is saved from a listing, so a listing names its stored copy too.
  expect(JSON.stringify(direct)).toContain(
    await browserPageReference(commandId),
  );

  readBrowserCommand.mockClear();
  const refused = await reread.execute(
    { pageRef: "p1", reason: "Check capacity" },
    fromPartial<ToolExecutionApi>({
      taskId: 2,
      snapshot: vi.fn().mockResolvedValue(doc),
      memo: vi.fn().mockResolvedValueOnce({ commandId: crypto.randomUUID() }),
    }),
    context,
  );
  expect(readBrowserCommand).not.toHaveBeenCalled();
  expect(enqueueBrowserCommand.mock.calls).toEqual([
    [expect.objectContaining({ kind: "reread", url: first })],
  ]);
  expect(refused).toMatchObject({
    isError: true,
    output: [
      {
        type: "text",
        text: JSON.stringify({ ok: false, refused: "Visit limit" }),
      },
    ],
  });
});

it("normalizes retired proposal statuses stored in older Durable Object docs", () => {
  const makeDoc = (rawStatus: string) =>
    fromPartial<BrowserInvestigationDocState>({
      stage: "completed",
      observationsUsed: 1,
      pageOrder: [],
      pages: {},
      latestProposal: {
        proposalId: "11111111-1111-4111-8111-111111111111",
        taskId: "task-1",
        generation: "legacy",
        status: rawStatus as never,
        proposal: { summary: "Legacy report", findings: [], actions: [] },
        approvedActionIds: null,
        applyResult: null,
      },
    });
  for (const [stored, expected] of [
    ["proposed", "findings_only"],
    ["partially_applied", "applied"],
    ["expired", "findings_only"],
    ["reverted", "reverted"],
  ] as const) {
    const projected = browserLiveStateSchema.parse(
      projectBrowserLiveState(makeDoc(stored)),
    );
    expect(projected.latestProposal?.status).toBe(expected);
  }
});
