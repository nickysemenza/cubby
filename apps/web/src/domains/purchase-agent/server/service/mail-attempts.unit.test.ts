import { EXTRACT_ORDER_TOOL } from "@cubby/schemas/import-run-agent";
import { describe, expect, it } from "vite-plus/test";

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
});
