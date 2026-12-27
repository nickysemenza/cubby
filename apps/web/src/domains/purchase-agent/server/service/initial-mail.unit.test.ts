import { expect, it, vi } from "vite-plus/test";

import { initialMailEvidence, withInitialMail } from "./initial-mail";
import { mailAttempts } from "./mail-attempts";
import { renderSignal } from "./signals";

const signal = {
  role: "user" as const,
  timestamp: 1,
  content: renderSignal({
    type: "purchase-import.start_or_resume",
    body: "{}",
  }),
};
const read = {
  boundToRun: true,
  attachments: [],
  checksum: "a".repeat(64),
  content: {
    bodyText: "Fictional receipt",
    truncated: false,
    nextByteOffset: null,
    bodyShortened: false,
    headersOmitted: false,
    linksOmitted: 0,
    imagesOmitted: 0,
    structuredDataOmitted: 0,
  },
};
const work = {
  kind: "email",
  email: { mailboxId: "synthetic", messageId: "first" },
  read,
};

function setup() {
  const data = new Map<string, string>();
  const attempts = mailAttempts({
    read: (key) => data.get(key),
    write: (key, value) => {
      data.set(key, value);
    },
  });
  const args = {
    timings: {},
    requestId: "queue-event",
    generation: "gen1",
    messages: [signal],
    services: {
      loadScope: async () => ({
        purpose: "mail_import" as const,
        agentId: "agent",
        generation: "gen1",
      }),
      claimNextWork: vi.fn(
        async (_ref: { operationId: string }): Promise<object> => work,
      ),
    },
    current: () => true,
    get saved() {
      return data.get("first");
    },
    save: (value: string) => {
      data.set("first", value);
    },
    progress: vi.fn(async () => {}),
    observe: vi.fn((value: object) => {
      attempts.observeClaim(value);
      return !!attempts.source();
    }),
  };
  return { args, attempts };
}

it("keeps the first complete claim on follow-up requests without adding a model turn", async () => {
  const { args, attempts } = setup();
  const first = await initialMailEvidence(args);
  expect(first).toContain("Fictional receipt");
  expect(attempts.ordinaryEvidence()?.messageId).toBe("first");
  const next = [signal, { ...signal, content: "Additional instructions" }];
  expect(args.timings).toEqual({
    mailScopeMs: expect.any(Number),
    mailClaimMs: expect.any(Number),
    mailProgressMs: expect.any(Number),
  });
  const timings = {};
  expect(await initialMailEvidence({ ...args, timings, messages: next })).toBe(
    first,
  );
  expect(timings).toEqual({ mailScopeMs: expect.any(Number) });
  expect(
    await initialMailEvidence({ ...args, generation: "stale" }),
  ).toBeUndefined();
  expect(args.progress).toHaveBeenCalledExactlyOnceWith(
    args.services.claimNextWork.mock.calls[0]?.[0].operationId,
    work,
  );
  const projected = withInitialMail(next, first);
  expect(projected[1]?.content).toContain("purchase_import.prepare");
  expect(projected.at(-1)).toEqual(next[1]);
  expect(args.services.claimNextWork).toHaveBeenCalledOnce();
  args.save("");
  expect(await initialMailEvidence(args)).toBeUndefined();
  expect(args.services.claimNextWork).toHaveBeenCalledOnce();
});

it("binds recovery to one generation and the durable submission", async () => {
  const { args } = setup();
  await initialMailEvidence(args);
  await initialMailEvidence({ ...args, saved: undefined });
  expect(args.services.claimNextWork.mock.calls[0]).toEqual(
    args.services.claimNextWork.mock.calls[1],
  );
  await initialMailEvidence({
    ...args,
    saved: undefined,
    requestId: "another",
  });
  expect(args.services.claimNextWork.mock.calls[2]).not.toEqual(
    args.services.claimNextWork.mock.calls[0],
  );
});

it("rejects changed submissions before or during the claim, stale generations and member text", async () => {
  const { args } = setup();
  for (const variant of [
    { current: () => false },
    { generation: "old" },
    { messages: [{ ...signal, content: "hello" }] },
    { messages: [signal, signal] },
  ]) {
    expect(await initialMailEvidence({ ...args, ...variant })).toBeUndefined();
  }
  expect(args.services.claimNextWork).not.toHaveBeenCalled();
  let active = true;
  args.services.claimNextWork.mockImplementation(async () => {
    active = false;
    return work;
  });
  expect(
    await initialMailEvidence({ ...args, current: () => active }),
  ).toBeUndefined();
  expect(args.observe).not.toHaveBeenCalled();
  expect(args.saved).toBeUndefined();
  const next = setup().args;
  active = true;
  next.progress.mockImplementation(async () => {
    active = false;
  });
  expect(
    await initialMailEvidence({ ...next, current: () => active }),
  ).toBeUndefined();
  expect(next.observe).not.toHaveBeenCalled();
  expect(next.saved).toBeUndefined();
});

it("leaves partial, held and empty claims with the ordinary tool path", async () => {
  for (const result of [
    { kind: "none" },
    { ...work, known: { pendingQuestion: "purchase_link" } },
    {
      ...work,
      read: { ...read, content: { ...read.content, truncated: true } },
    },
  ]) {
    const { args } = setup();
    args.services.claimNextWork.mockResolvedValue(result);
    expect(await initialMailEvidence(args)).toBeUndefined();
    expect(args.observe).not.toHaveBeenCalled();
    expect(args.progress).not.toHaveBeenCalled();
    expect(args.saved).toBe("");
  }
});

it("keeps an unproved seller out of both writers without losing the first Email", async () => {
  const { args, attempts } = setup();
  const orderImportHold =
    "No Vendor authority for this Email. Use mail_resolve.";
  args.services.claimNextWork.mockResolvedValueOnce({
    ...work,
    orderImportHold,
  });
  const initial = await initialMailEvidence(args);
  expect(JSON.parse(initial ?? "null")).toMatchObject({
    importTool: "purchase_import.mail_resolve",
    orderImportHold,
  });
  expect(attempts.source()?.messageId).toBe("first");
  expect(attempts.ordinaryEvidence()).toBeUndefined();
  expect(
    attempts.extractionBlock({
      name: "mcp__cubby__purchase_import",
      arguments: { action: "prepare", input: { orders: [] } },
    }),
  ).toBe(orderImportHold);
  attempts.observeClaim({
    ...work,
    email: { ...work.email, messageId: "next" },
  });
  expect(attempts.ordinaryEvidence()?.messageId).toBe("next");
});
