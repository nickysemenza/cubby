import { EXTRACT_ORDER_TOOL } from "@cubby/schemas/import-run-agent";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { importExtractedOrderTool } from "./import-order-tool";
import { claimImportTool, mailAttempts, mailClaimTools } from "./mail-attempts";

// A stale claim must never authorize ordinary extraction for the next source.
describe("Mail extraction attempts", () => {
  it("hides the ordinary writer on omitted links and restores it for the next complete Email", () => {
    const loaded = "mcp__cubby__entity_read";
    const previous = { add: [loaded], remove: ["unrelated"] };
    const exception = mailClaimTools(previous, new Set([loaded]), false);
    expect(exception).toEqual({
      add: [],
      remove: ["unrelated", EXTRACT_ORDER_TOOL],
    });
    expect(mailClaimTools(exception, new Set(), false)).toEqual(exception);
    expect(mailClaimTools(exception, new Set(), true)).toEqual({
      add: [],
      remove: ["unrelated"],
    });
    expect(mailClaimTools(undefined, new Set(), false)).toEqual({
      add: [],
      remove: [EXTRACT_ORDER_TOOL],
    });
  });

  it("keeps an open Purchase-link question out of both extraction paths until the next claim", () => {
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
    for (const name of [EXTRACT_ORDER_TOOL, "mcp__cubby__purchase_import"])
      expect(budget.extractionBlock(name)).toContain("mail_resolve");
    const changed = { ...claim, known: { waitingOn: { kind: "order" } } };
    budget.observeClaim(changed);
    expect(claimImportTool(changed)).toBe(EXTRACT_ORDER_TOOL);
    expect(budget.extractionBlock(EXTRACT_ORDER_TOOL)).toBeUndefined();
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
    expect(budget.extractionBlock(EXTRACT_ORDER_TOOL)).toBeUndefined();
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
    expect(budget.extractionBlock(EXTRACT_ORDER_TOOL)).toContain(
      "consumes no extraction attempt",
    );
    expect(
      budget.extractionBlock("mcp__cubby__purchase_import"),
    ).toBeUndefined();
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
    const extract = (source?: object): ToolCall => ({
      type: "toolCall",
      id: "call-1",
      name: EXTRACT_ORDER_TOOL,
      arguments: json.parse({ ...source, vendorId: "VEN-2222" }),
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
      for (const source of [{}, { source: { kind: "mail", ...short } }])
        expect(run(extract(source))?.arguments).toMatchObject({
          source: { kind: "mail", ...mail },
          vendorId: "VEN-2222",
        });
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
          extract({ source: { kind: "mail", ...other } }),
          writer("mail_resolve", other),
          writer("prepare", orders(other)),
        ]),
        ...["gmail:another:original", "gmail:synthetic:another"].flatMap(
          (externalKey) => [
            extract({ source: externalKey }),
            writer("prepare", orders({ externalKey, checksum })),
            writer("prepare", orders(externalKey)),
            extract({ input: orders({ externalKey }) }),
          ],
        ),
      ];
      const block = expect.stringContaining("names a different Email");
      expect(calls.map(run)).toEqual(calls.map(() => ({ block })));
    });

    it("accepts the claimed mailbox and message with spaces around them", () => {
      const padded = { mailboxId: " synthetic", messageId: "original " };
      expect(
        run(extract({ source: { kind: "mail", ...padded } }))?.arguments,
      ).toMatchObject({ source: { kind: "mail", ...mail } });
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

    it("lets the model omit the source of an extraction", () => {
      const { parameters } = importExtractedOrderTool("run", () => undefined);
      const call = extract();
      const candidate = {
        orderId: null,
        orderedAt: null,
        merchant: null,
        currency: "USD",
        printedGrandTotal: null,
        lines: [],
        payments: [],
        sourceReferences: {
          orderId: null,
          orderedAt: null,
          printedGrandTotal: null,
        },
      };
      call.arguments.extraction = {
        status: "unreadable",
        detail: "Synthetic gap",
        candidate,
      };
      const tool = { name: EXTRACT_ORDER_TOOL, description: "", parameters };
      expect(validateToolArguments(tool, call)).toEqual(call.arguments);
      const stamped = { ...call, arguments: run(call)!.arguments! };
      expect(validateToolArguments(tool, stamped)).toEqual(stamped.arguments);
    });
  });
});
