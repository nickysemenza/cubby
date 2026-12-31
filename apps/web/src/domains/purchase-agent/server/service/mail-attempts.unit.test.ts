import {
  extractedOrderInput,
  extractionProposalIdentity,
} from "@cubby/schemas/extracted-order";
import type {
  mailAttemptInput,
  mailAttemptResult,
} from "@cubby/schemas/purchase-agent-services";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import type { MailCommit, McpCallResult } from "./cubby-mcp";
import {
  claimImportTool,
  mailAttempts,
  mailClaimTools,
  mailExtraction,
} from "./mail-attempts";

const PREPARE = {
  name: "mcp__cubby__purchase_import",
  arguments: { action: "prepare", input: { orders: [] } },
};

// A stale claim must never authorize extraction for the next source.
describe("Mail extraction attempts", () => {
  it("forgets the last Email's discoveries and keeps an explicit tool list", () => {
    const loaded = "mcp__cubby__entity_read";
    const previous = { add: [loaded, "kept"], remove: ["unrelated"] };
    expect(mailClaimTools(previous, new Set([loaded]))).toEqual({
      add: ["kept"],
      remove: ["unrelated"],
    });
    expect(mailClaimTools(["kept", loaded], new Set([loaded]))).toEqual([
      "kept",
    ]);
  });

  it("keeps an open Purchase-link question out of extraction until the next claim", () => {
    const data = new Map<string, string>();
    const budget = mailAttempts({
      read: (key) => data.get(key),
      write: (key, value) => {
        data.set(key, value);
      },
    });
    const claim = {
      kind: "email",
      email: {
        mailboxId: "synthetic",
        messageId: "original",
        checksum: "c".repeat(64),
      },
      read: {
        checksum: "c".repeat(64),
        boundToRun: true,
        attachments: [],
        content: {
          bodyText: "Synthetic receipt",
          truncated: false,
          nextByteOffset: null,
          bodyShortened: false,
          headersOmitted: false,
          linksOmitted: 0,
          imagesOmitted: 0,
          structuredDataOmitted: 0,
        },
      },
    };
    const held = { ...claim, known: { pendingQuestion: "purchase_link" } };
    expect(claimImportTool(held)).toBe("purchase_import.mail_resolve");
    budget.observeClaim(held);
    expect(budget.ordinaryEvidence()).toBeUndefined();
    expect(budget.extractionBlock(PREPARE)).toContain("mail_resolve");
    const changed = { ...claim, known: { waitingOn: { kind: "order" } } };
    budget.observeClaim(changed);
    expect(claimImportTool(changed)).toBe("purchase_import.prepare");
    expect(budget.extractionBlock(PREPARE)).toBeUndefined();
    expect(budget.ordinaryEvidence()?.text).toBe("Synthetic receipt");
  });

  it("requires a current checksum-bound claim and clears it when no readable work remains", () => {
    const data = new Map<string, string>();
    const store = {
      read: (key: string) => data.get(key),
      write: (key: string, value: string) => {
        data.set(key, value);
      },
    };
    const budget = mailAttempts(store);

    budget.observeClaim({
      kind: "email",
      email: { mailboxId: "synthetic-mailbox", messageId: "synthetic-message" },
      read: { checksum: "c".repeat(64) },
    });

    budget.observeClaim({
      kind: "email",
      email: { mailboxId: "synthetic-mailbox", messageId: "synthetic-message" },
      read: {
        checksum: "c".repeat(64),
        boundToRun: true,
        attachments: [],
        content: {
          bodyText: "Synthetic retained original",
          truncated: false,
          nextByteOffset: null,
          bodyShortened: false,
          headersOmitted: false,
          linksOmitted: 0,
          imagesOmitted: 0,
          structuredDataOmitted: 0,
        },
      },
    });
    expect(budget.ordinaryEvidence()).toMatchObject({
      checksum: "c".repeat(64),
    });
    expect(budget.extractionBlock(prepare([ready(candidate)]))).toContain(
      "was not found in the Email",
    );
    budget.observeClaim({
      kind: "email",
      evidenceVersion: "synthetic-version",
      email: {
        mailboxId: "synthetic-mailbox",
        messageId: "synthetic-message",
        checksum: "c".repeat(64),
      },
      read: {
        checksum: "c".repeat(64),
        boundToRun: true,
        attachments: [],
        content: {
          bodyText: "Synthetic priced receipt with omitted decorative links",
          truncated: false,
          nextByteOffset: null,
          bodyShortened: false,
          headersOmitted: false,
          linksOmitted: 1,
          imagesOmitted: 0,
          structuredDataOmitted: 0,
        },
      },
    });
    expect(budget.source()?.evidenceVersion).toBe("synthetic-version");
    expect(budget.ordinaryEvidence()).toBeUndefined();
    // An incomplete read cannot prove a quote wrong.
    expect(budget.extractionBlock(prepare([ready(candidate)]))).toBeUndefined();
    budget.observeClaim({
      kind: "email",
      email: {
        mailboxId: "synthetic-mailbox",
        messageId: "synthetic-message",
        checksum: "c".repeat(64),
      },
      read: null,
    });
    expect(budget.ordinaryEvidence()).toBeUndefined();

    budget.observeClaim({ kind: "none" });
    expect(budget.source()).toBeUndefined();
  });

  describe("source of a call", () => {
    const json = z.record(z.string(), z.json());
    const checksum = "c".repeat(64);
    const mail = { mailboxId: "synthetic", messageId: "original", checksum };
    const claimOf = (messageId: string) => ({
      kind: "email",
      email: { ...mail, messageId },
    });
    const writer = (action: string, input: object): ToolCall => ({
      type: "toolCall",
      id: "call-1",
      name: "mcp__cubby__purchase_import",
      arguments: json.parse({ action, input }),
    });
    const claimed = () => {
      const data = new Map<string, string>();
      const budget = mailAttempts({
        read: (key) => data.get(key),
        write: (key, value) => {
          data.set(key, value);
        },
      });
      budget.observeClaim(claimOf("original"));
      return budget;
    };
    const run = (call: ToolCall) => {
      const budget = claimed();
      budget.bindCall(call);
      return budget.claimedCall(call);
    };

    it("takes it from the claim, also when the model copies a checksum wrong", () => {
      const disposition = { kind: "unresolved" };
      const short = { ...mail, checksum: "c".repeat(60) };
      for (const source of [{}, short])
        expect(
          run(writer("mail_resolve", { ...source, disposition }))?.arguments,
        ).toEqual({ action: "mail_resolve", input: { ...mail, disposition } });
      const externalKey = "gmail:synthetic:original";
      const copied = { kind: "mail_message", externalKey, checksum: "cc" };
      for (const source of [{}, { source: copied }])
        expect(
          run(writer("prepare", { orders: [{ ...source, lineIds: [] }] }))
            ?.arguments,
        ).toEqual({
          action: "prepare",
          input: {
            orders: [
              {
                source: { kind: "mail_message", externalKey, checksum },
                evidenceChecksum: checksum,
                lineIds: [],
              },
            ],
          },
        });
    });

    it("refuses a call that names another mailbox or message", () => {
      const { mailboxId, messageId } = mail;
      const foreign = [
        { ...mail, mailboxId: "another" },
        { ...mail, messageId: "another" },
        { mailboxId: "another" },
        { messageId: "another" },
        { mailboxId: "another", messageId, checksum: "c".repeat(60) },
        { mailboxId, messageId: null },
      ];
      const order = { source: { kind: "mail_message" }, lineIds: [] };
      const orders = (source: unknown) => ({ orders: [order, { source }] });
      const calls = [
        ...foreign.flatMap((other) => [
          writer("mail_resolve", other),
          writer("prepare", orders(other)),
        ]),
        ...["gmail:another:original", "gmail:synthetic:another"].flatMap(
          (externalKey) => [
            writer("prepare", orders({ externalKey, checksum })),
            writer("prepare", orders(externalKey)),
          ],
        ),
      ];
      const block = expect.stringContaining("names a different Email");
      expect(calls.map(run)).toEqual(calls.map(() => ({ block })));
    });

    it("accepts the claimed mailbox and message with spaces around them", () => {
      const padded = { mailboxId: " synthetic", messageId: "original " };
      expect(
        run(writer("prepare", { orders: [{ source: padded }] }))?.arguments,
      ).toMatchObject({
        input: {
          orders: [
            { source: { externalKey: "gmail:synthetic:original", checksum } },
          ],
        },
      });
      expect(run(writer("mail_resolve", padded))?.arguments).toEqual({
        action: "mail_resolve",
        input: mail,
      });
    });

    it("refuses a call written for a claim that has moved or was lost", () => {
      const call = writer("mail_resolve", { disposition: {} });
      const next = claimed();
      next.bindCall(call);
      next.observeClaim(claimOf("next"));
      expect(next.claimedCall(call)?.block).toContain("changed");
      next.observeClaim({ kind: "none" });
      expect(next.claimedCall(call)?.block).toContain("changed");
      expect(claimed().claimedCall(call)?.block).toContain("changed");
    });
  });
});

const checksum = "a".repeat(64);
const evidence = {
  mailboxId: "synthetic",
  messageId: "original",
  checksum,
  evidenceVersion: "v1",
};
const text =
  "Order SYN-100 on 2026-09-20. Synthetic mug 1 x $12.00. Total $12.00.";
const candidate = {
  orderId: "SYN-100",
  orderedAt: "2026-09-20",
  merchant: "Synthetic Shop",
  currency: "USD",
  printedGrandTotal: 12,
  sourceReferences: {
    orderId: "Order SYN-100",
    orderedAt: "2026-09-20",
    printedGrandTotal: "Total $12.00",
  },
  lines: [
    {
      title: "Synthetic mug",
      amount: 12,
      quantity: 1,
      lineKind: "principal",
      quote: "Synthetic mug 1 x $12.00",
    },
  ],
  payments: [],
};
/** The same facts as an Email attempt stored them before inline quotes. */
const stored = {
  ...candidate,
  sourceReferences: {
    ...candidate.sourceReferences,
    lines: ["Synthetic mug 1 x $12.00"],
    payments: [],
  },
  lines: candidate.lines.map(({ quote: _quote, ...line }) => line),
};
const vendor = { name: "Synthetic Shop" };
const ready = (value: object) => ({
  vendor,
  extraction: { status: "ready", candidate: value },
});
const prepare = (orders: object[], id = "call-1"): ToolCall => ({
  type: "toolCall",
  id,
  name: "mcp__cubby__purchase_import",
  arguments: z
    .record(z.string(), z.json())
    .parse({ action: "prepare", input: { orders } }),
});
const completeClaim = {
  kind: "email",
  evidenceVersion: evidence.evidenceVersion,
  email: {
    mailboxId: evidence.mailboxId,
    messageId: evidence.messageId,
    checksum,
  },
  read: {
    checksum,
    boundToRun: true,
    attachments: [],
    content: {
      bodyText: text,
      truncated: false,
      nextByteOffset: null,
      bodyShortened: false,
      headersOmitted: false,
      linksOmitted: 0,
      imagesOmitted: 0,
      structuredDataOmitted: 0,
    },
  },
};

describe("what one preparation submits", () => {
  const identity = async (orders: object[], id?: string) =>
    (await mailExtraction(prepare(orders, id), evidence)).identity;

  it("keeps the digest and proposal of a retained Email attempt", async () => {
    const mail = {
      mailboxId: evidence.mailboxId,
      messageId: evidence.messageId,
      checksum,
    };
    const made = await mailExtraction(prepare([ready(candidate)]), evidence);
    const proposal = extractedOrderInput.parse({
      source: { kind: "mail", ...mail },
      ...ready(stored),
      products: [null],
    });
    expect(made.publicationPossible).toBe(true);
    expect(made.proposal).toEqual(proposal);
    expect(made.identity).toBe(await extractionProposalIdentity(proposal));
    // This digest addresses stored attempts, so its bytes cannot change.
    const { source: _source, ...fields } = proposal;
    expect(made.identity).toBe(
      await sha256Hex(JSON.stringify({ mail, ...fields })),
    );
  });

  it("accepts a deterministic extract without Email excerpts", () => {
    const { sourceReferences: _references, ...facts } = stored;
    const extract = (source: object) =>
      extractedOrderInput.safeParse({
        source,
        ...ready(facts),
        products: [null],
      }).success;
    for (const kind of ["receipt_photo", "vendor_export"])
      expect(extract({ kind, externalKey: "synthetic", checksum })).toBe(true);
    expect(
      extract({
        kind: "mail",
        mailboxId: "synthetic",
        messageId: "original",
        checksum,
      }),
    ).toBe(false);
  });

  it("identifies an extraction by its facts, not its spelling", async () => {
    const review = (detail: string, amount = 10) => ({
      vendor,
      extraction: {
        status: "needs_review",
        reason: "open_total",
        detail,
        candidate: {
          ...candidate,
          lines: candidate.lines.map((line) => ({ ...line, amount })),
        },
      },
    });
    expect(await identity([ready(stored)])).toBe(
      await identity([ready(candidate)], "call-2"),
    );
    const first = await identity([review("One item has no price.")]);
    expect(await identity([review("The mug lid is unpriced.")])).toBe(first);
    expect(await identity([review("One item has no price.", 9)])).not.toBe(
      first,
    );
  });

  it("identifies several orders together and keeps them in order for replay", async () => {
    const other = ready({ ...candidate, orderId: "SYN-101" });
    const both = [ready(candidate), other];
    const made = await mailExtraction(prepare(both), evidence);
    expect(made.publicationPossible).toBe(true);
    const { mailboxId, messageId } = evidence;
    expect(made.proposal).toEqual({
      source: { kind: "mail", mailboxId, messageId, checksum },
      orders: [ready(stored), ready({ ...stored, orderId: "SYN-101" })],
    });
    expect(await identity(both, "call-2")).toBe(made.identity);
    expect(await identity([other, other])).not.toBe(made.identity);
  });

  it("gives each malformed preparation its own attempt", async () => {
    for (const orders of [
      [],
      [{ vendor, extraction: { status: "ready" } }],
      [ready(candidate), { vendor }],
    ])
      expect(await mailExtraction(prepare(orders, "call-9"), evidence)).toEqual(
        {
          identity: "call-9",
          publicationPossible: false,
        },
      );
  });
});

describe("quotes of a complete Email", () => {
  const block = (...orders: object[]) =>
    claimedAttempts().extractionBlock(prepare(orders));

  it("accepts literal quotes in either spelling", () => {
    expect(block(ready(candidate))).toBeUndefined();
    expect(block(ready(stored))).toBeUndefined();
  });

  it("names a missing, miscounted or invented quote without an attempt", () => {
    const { sourceReferences: _references, ...unquoted } = stored;
    expect(block(ready(unquoted))).toContain("sourceReferences");
    expect(
      block(
        ready({
          ...stored,
          sourceReferences: {
            ...stored.sourceReferences,
            lines: [],
            payments: ["Total $12.00"],
          },
        }),
      ),
    ).toMatch(
      /lines.*expected 1.*received 0.*payments.*expected 0.*received 1/u,
    );
    expect(
      block(
        ready({
          ...candidate,
          payments: [{ amount: 12, quote: "Paid by card" }],
        }),
      ),
    ).toContain("payments[0].quote");
    for (const printedGrandTotal of ["Invented total $12.00", "  \n "]) {
      const invented = ready({
        ...stored,
        sourceReferences: { ...stored.sourceReferences, printedGrandTotal },
      });
      expect(block(invented)).toContain("no attempt was charged");
      // Every order of the Email is checked.
      expect(block(ready(candidate), invented)).toContain("printedGrandTotal");
    }
  });

  it("prepares a total above its priced items only as an open total", () => {
    const review = (reason: string, amount: number | null, quote?: string) => ({
      vendor,
      extraction: {
        status: "needs_review",
        reason,
        detail: "Synthetic items leave part of the total open.",
        candidate: {
          ...candidate,
          lines: candidate.lines.map((line) => ({
            ...line,
            amount,
            quote: quote ?? line.quote,
          })),
        },
      },
    });
    for (const [reason, amount] of [
      ["open_total", 10],
      ["unpriced_itemization", null],
    ] as const) {
      expect(block(review(reason, amount))).toBeUndefined();
      // The extraction parsed, so its quotes were checked.
      expect(block(review(reason, amount, "Invented mug"))).toContain(
        "lines[0].quote",
      );
    }
    expect(block(review("sum_mismatch", 10))).toContain("precise evidence gap");
    expect(
      block({
        vendor,
        extraction: {
          status: "unreadable",
          detail: "Synthetic gap",
          candidate,
        },
      }),
    ).toContain("precise evidence gap");
  });

  it("blocks a mail prepare call that quotes a product only in a recommendation section", () => {
    const attempts = claimedAttempts();
    attempts.observeClaim({
      ...completeClaim,
      read: {
        ...completeClaim.read,
        content: {
          ...completeClaim.read.content,
          bodyText: [
            "Order SYN-100 on 2026-09-20",
            "Synthetic mug 1 x $12.00",
            "Total $12.00",
            "",
            "You may also like",
            "Synthetic keychain $9.00",
          ].join("\n"),
        },
      },
    });
    const withAd = prepare([
      ready({
        ...candidate,
        lines: [
          ...candidate.lines,
          {
            title: "Synthetic keychain",
            amount: 9,
            quantity: 1,
            lineKind: "principal",
            quote: "Synthetic keychain $9.00",
          },
        ],
      }),
    ]);
    expect(attempts.extractionBlock(withAd)).toMatch(
      /lines\[1\]\.quote appears only in a recommendation or promotional section \(under "You may also like"\)/u,
    );
    expect(
      attempts.extractionBlock(prepare([ready(candidate)])),
    ).toBeUndefined();
  });
});

function claimedAttempts() {
  const data = new Map<string, string>();
  const attempts = mailAttempts({
    read: (key) => data.get(key),
    write: (key, value) => {
      data.set(key, value);
    },
  });
  attempts.observeClaim(completeClaim);
  return attempts;
}

describe("publishing a prepared order", () => {
  const commitOf = (productId = "PRD-2222"): MailCommit => ({
    input: {
      prepareOperationId: "prepare-1",
      resolutions: [
        {
          stableLineId: "line-1",
          resolution: { kind: "existing", productId },
        },
      ],
    },
    _runExecution: { operationId: `commit-${productId}`, generation: "gen2" },
  });
  const published: McpCallResult = {
    content: [],
    structuredContent: {
      runId: "RUN-2222",
      operationId: "commit-PRD-2222",
      status: "running",
      items: [
        {
          stableOrderId: "order-1",
          outcome: "created",
          purchaseId: "PUR-2222",
          findingCount: 0,
        },
      ],
    },
  };
  const refused = (reason: string): McpCallResult => ({
    content: [],
    isError: true,
    _meta: { "cubby/error": { message: "Synthetic refusal", reason } },
  });
  const preparedOrder = (stableOrderId: string) => ({
    stableOrderId,
    lines: [{ stableLineId: "line-1" }],
  });
  /** One admitted preparation, with its later ledger actions. */
  async function setup(
    submitted = [ready(candidate)],
    orders = [preparedOrder("order-1")],
  ) {
    const attempts = claimedAttempts();
    const actions: string[] = [];
    const record = vi.fn(
      async (
        attempt: z.input<typeof mailAttemptInput>,
      ): Promise<z.infer<typeof mailAttemptResult>> => {
        actions.push(attempt.action);
        return { kind: "admitted" };
      },
    );
    const settlePreparation = (id: string, operationId = "prepare-1") =>
      attempts.settlePreparation(
        { id },
        { isError: false, structuredOutput: { operationId, orders } },
        "gen1",
        record,
      );
    const call = prepare(submitted);
    const attempt = {
      source: evidence,
      generation: "gen1",
      ...(await mailExtraction(call, evidence)),
      invocation: call.id,
      stage: "primary" as const,
      action: "admit" as const,
    };
    attempts.reserve(call, attempt);
    await settlePreparation(call.id);
    expect(actions.splice(0)).toEqual(["complete"]);
    record.mockClear();
    return { attempts, actions, record, attempt, settlePreparation };
  }

  it("marks the attempt pending before the writer and settles it after", async () => {
    const { attempts, actions, record, attempt } = await setup();
    const response = await attempts.publish(
      commitOf(),
      async () => {
        expect(actions).toEqual(["pending"]);
        return published;
      },
      record,
    );
    expect(response).toBe(published);
    expect(actions).toEqual(["pending", "complete"]);
    // The successor can replay the proposal this receipt keeps.
    expect(record).toHaveBeenLastCalledWith({
      ...attempt,
      generation: "gen2",
      action: "complete",
      commit: {
        operationId: "commit-PRD-2222",
        decisions: {
          defaults: {},
          resolutions: [
            {
              order: 1,
              line: 1,
              resolution: { kind: "existing", productId: "PRD-2222" },
            },
          ],
        },
      },
    });
  });

  it("names an earlier Run's unknown decisions by this preparation's IDs", async () => {
    const { attempts, record } = await setup();
    const resolution = { kind: "existing", productId: "PRD-2222" };
    record.mockResolvedValueOnce({
      kind: "pending",
      decisions: {
        defaults: { defaultTrade: "crafts" },
        resolutions: [{ order: 1, line: 1, resolution }],
      },
    });
    const write = vi.fn(async () => published);
    const repeat = JSON.stringify({
      action: "commit",
      input: {
        prepareOperationId: "prepare-1",
        defaultTrade: "crafts",
        resolutions: [{ stableLineId: "line-1", resolution }],
      },
    });
    await expect(
      attempts.publish(commitOf("PRD-3333"), write, record),
    ).rejects.toThrow(repeat);
    expect(write).not.toHaveBeenCalled();
    // The refusal fenced nothing here, so the earlier decisions can run.
    expect(await attempts.publish(commitOf(), write, record)).toBe(published);
  });

  it("fences a commit of several orders by order and line", async () => {
    const { attempts, actions, record } = await setup(
      [ready(candidate), ready({ ...candidate, orderId: "SYN-101" })],
      [preparedOrder("order-a"), preparedOrder("order-b")],
    );
    const several = (first: string): MailCommit => ({
      ...commitOf(),
      input: {
        prepareOperationId: "prepare-1",
        resolutions: [
          ["order-b", "PRD-3333"],
          ["order-a", first],
        ].map(([stableOrderId, productId]) => ({
          stableOrderId,
          stableLineId: "line-1",
          resolution: { kind: "existing", productId },
        })),
      },
    });
    const lost = async (): Promise<McpCallResult> => {
      expect(actions).toEqual(["pending"]);
      throw Error("Synthetic outage");
    };
    await expect(
      attempts.publish(several("PRD-2222"), lost, record),
    ).rejects.toThrow("Synthetic outage");
    expect(record.mock.lastCall?.[0]).toMatchObject({
      proposal: { orders: [{}, {}] },
      commit: {
        decisions: {
          resolutions: [
            { order: 1, line: 1, resolution: { productId: "PRD-2222" } },
            { order: 2, line: 1, resolution: { productId: "PRD-3333" } },
          ],
        },
      },
    });
    const write = vi.fn(async () => published);
    await expect(
      attempts.publish(several("PRD-4444"), write, record),
    ).rejects.toThrow("outcome is unknown");
    expect(write).not.toHaveBeenCalled();
  });

  it("replays one lost response with the same write", async () => {
    const { attempts, actions, record } = await setup();
    const write = vi
      .fn(async () => published)
      .mockRejectedValueOnce(Error("Synthetic response lost after commit"));
    expect(await attempts.publish(commitOf(), write, record)).toBe(published);
    expect(write).toHaveBeenCalledTimes(2);
    expect(actions).toEqual(["pending", "complete"]);
  });

  it("does not repeat an outcome the server recorded as uncertain", async () => {
    const { attempts, actions, record } = await setup();
    const uncertain = refused("RUN_OPERATION_OUTCOME_UNCERTAIN");
    const write = vi.fn(async () => uncertain);
    expect(await attempts.publish(commitOf(), write, record)).toBe(uncertain);
    expect(write).toHaveBeenCalledOnce();
    expect(actions).toEqual(["pending"]);
  });

  it("holds a changed commit until the exact one reports its outcome", async () => {
    const { attempts, actions, record, settlePreparation } = await setup();
    const lost = vi.fn(async (): Promise<McpCallResult> => {
      throw Error("Synthetic outage");
    });
    await expect(attempts.publish(commitOf(), lost, record)).rejects.toThrow(
      "Synthetic outage",
    );
    expect(lost).toHaveBeenCalledTimes(2);
    expect(actions).toEqual(["pending"]);

    const write = vi.fn(async () => published);
    await expect(
      attempts.publish(commitOf("PRD-3333"), write, record),
    ).rejects.toThrow(/outcome is unknown.*commit-PRD-2222/u);
    expect(write).not.toHaveBeenCalled();
    // Preparing again cannot settle the unknown commit either.
    await settlePreparation("call-1");
    expect(actions).toEqual(["pending"]);

    await attempts.publish(commitOf(), write, record);
    expect(actions).toEqual(["pending", "pending", "complete"]);
    await attempts.publish(commitOf("PRD-3333"), write, record);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("treats an unreadable success as unknown", async () => {
    const { attempts, actions, record } = await setup();
    const write = vi.fn(async () => ({ content: [], structuredContent: {} }));
    await attempts.publish(commitOf(), write, record);
    expect(write).toHaveBeenCalledTimes(2);
    expect(actions).toEqual(["pending"]);
  });

  it("keeps the extraction after a stale or refused decision", async () => {
    const { attempts, actions, record, attempt, settlePreparation } =
      await setup();
    const stale = refused("PURCHASE_IMPORT_PREPARATION_STALE");
    const write = vi.fn(async () => stale);
    expect(await attempts.publish(commitOf(), write, record)).toBe(stale);
    expect(write).toHaveBeenCalledOnce();
    expect(actions.splice(0)).toEqual(["pending", "complete"]);
    // The fresh preparation of the same facts carries the same attempt.
    attempts.reserve({ id: "call-2" }, { ...attempt, invocation: "call-2" });
    await settlePreparation("call-2", "prepare-2");
    const fresh = commitOf("PRD-3333");
    fresh.input.prepareOperationId = "prepare-2";
    await attempts.publish(fresh, async () => published, record);
    expect(actions).toEqual(["complete", "pending", "complete"]);
  });

  it("requires a recorded preparation before publishing a mail commitment", async () => {
    const { attempts, record } = await setup();
    const unprepared = commitOf();
    unprepared.input.prepareOperationId = "never-prepared";
    const write = vi.fn(async () => published);
    await expect(attempts.publish(unprepared, write, record)).rejects.toThrow(
      "prepare",
    );
    expect(write).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("releases a refused preparation and ignores a call it never admitted", async () => {
    const { attempts, actions, record, attempt } = await setup();
    const blocked = {
      isError: true,
      diagnostics: [
        { severity: "error" as const, code: "blocked", message: "Synthetic" },
      ],
    };
    await attempts.settlePreparation({ id: "other" }, blocked, "gen1", record);
    expect(actions).toEqual([]);
    attempts.reserve({ id: "call-3" }, { ...attempt, invocation: "call-3" });
    await attempts.settlePreparation({ id: "call-3" }, blocked, "gen1", record);
    expect(actions).toEqual(["refused"]);
  });
});
