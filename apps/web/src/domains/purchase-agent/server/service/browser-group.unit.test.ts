import { browserPageReference } from "@cubby/schemas/browser-repair";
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
  type ToolExecutionApi,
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
        if (mode === "refusal" && url === third)
          return { status: "refused", reason: "Grant ended" };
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
      for (const [index, url] of parked.entries()) {
        const { commandId, piTaskId } = await firstVisit.promise;
        firstVisit = nextVisit();
        expect(visited).toEqual(parked.slice(0, index + 1));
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
      const expected =
        mode === "full"
          ? approved
          : approved.slice(0, mode === "challenge" ? 2 : 3);
      const stopped = !complete && mode !== "full";
      expect(visited).toEqual(expected);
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
                pageRef: "p" + (i + 1),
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
      expect(transcript.includes("omittedLinks")).toBe(complete);
      expect(transcript.includes("SYN-FIRST")).toBe(complete);
      expect(transcript).not.toContain("SYN-LAST");
      expect(transcript).not.toContain("/long-link-");
      expect(transcript).toContain("Listing 1");
      expect(transcript).not.toContain("Synthetic".repeat(200));
      expect(transcript).toContain(
        mode === "full"
          ? "Listing 8"
          : complete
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
                      textOffset: "Alpha ".length,
                      kind: "other",
                    },
                    {
                      href: third,
                      ref: "more",
                      label: "Details",
                      textOffset: "Alpha Details\n---\nBeta ".length,
                      kind: "other",
                    },
                    {
                      href: third + "/missing",
                      ref: "absent",
                      label: "Details",
                      textOffset: 1,
                      kind: "other",
                    },
                  ],
                  images: [],
                  text: "Alpha Details\n---\nBeta Details",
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
      expect(seen[0]).toContain("Tab marker");
      const presentation = seen[0]!.replaceAll("\\", "");
      expect(presentation).toContain('"precedingText":"Alpha"');
      expect(presentation).toContain('"precedingText":"Beta"');
      expect(presentation.match(/precedingText/g)).toHaveLength(2);
      expect(seen[0]).not.toContain("internal-seed-id");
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

it("retries a rejected cover proposal with a new ID and keeps the valid photo", async () => {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const error = "Staged media IMG-BBBBB: wrong_product";
  const save = vi
    .fn(async ({ proposalId }: { proposalId: string }) => ({
      proposalId,
      status: "findings_only",
      approvedActionIds: null,
      decisionNote: null,
    }))
    .mockRejectedValueOnce(new Error(error));
  const checkpoint = vi.fn();
  registry.install(
    browserRepairExtension({
      checkpoint,
      services: () => fromPartial({ saveBrowserRepairProposal: save }),
      generationFor: async () => "fixture",
      loadContext: vi.fn(),
    }),
  );
  const propose = (...codes: string[]) =>
    fauxAssistantMessage(
      fauxToolCall("propose_purchase_repair", {
        summary: "Review covers",
        findings: [],
        actions: codes.map((id) => ({
          id,
          kind: "attach_product_cover",
          label: "Cup",
          rationale: "Listing",
          productShortcode: "PRD-" + id,
          stagedMediaKey: "IMG-" + id,
        })),
      }),
      { stopReason: "toolUse" },
    );
  const feedback = vi.fn();
  faux.setResponses([
    () => propose("AAAAA", "BBBBB"),
    (req) => {
      feedback(req.messages.at(-1));
      return propose("AAAAA");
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
      { type: "input", content: "Review covers" },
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
      proposal: { actions: [{ stagedMediaKey: "IMG-AAAAA" }] },
    });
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
    const checkpoint = vi.fn();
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
        checkpoint,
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
      expect(checkpoint.mock.calls).toEqual([
        ["proposal.save", { actions: 1, findings: 0 }],
        ["proposal.saved"],
        ["proposal.committed"],
      ]);
      expect(saveBrowserRepairProposal).toHaveBeenCalledOnce();
    } finally {
      await pi.close(context);
    }
  },
);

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

it("settles a resumed read and reuses its authorized section without another visit", async () => {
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
  let generation = "fixture";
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

  const section = (sectionHint?: string) =>
    reread.execute(
      { pageRef: "p1", sectionHint, reason: "Check capacity" },
      fromPartial<ToolExecutionApi>({
        taskId: 2,
        snapshot: vi.fn().mockResolvedValue(doc),
        memo: vi.fn().mockResolvedValueOnce({ commandId: crypto.randomUUID() }),
      }),
      context,
    );
  readBrowserCommand.mockClear();
  const result = await section("Specifications");
  expect(readBrowserCommand).toHaveBeenCalledWith({ commandId });
  expect(JSON.stringify(result)).toContain("Capacity: 1.2L");
  expect(doc.pageOrder).toEqual(["p1"]);
  readBrowserCommand.mockResolvedValueOnce({
    status: "cancelled",
    observation: null,
  });
  expect(await section("Specifications")).toMatchObject({ isError: true });
  expect(enqueueBrowserCommand).not.toHaveBeenCalled();

  await section("Warranty");
  await section();
  generation = "next";
  await section("Specifications");
  expect(readBrowserCommand).toHaveBeenCalledTimes(3);
  expect(enqueueBrowserCommand).toHaveBeenCalledTimes(3);
});
