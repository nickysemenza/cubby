import { ledgerPartyId, runEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as retainedMail from "~/domains/mail/server/repo/retained-mail";
import * as executionPolicy from "~/domains/purchase-import/server/repo/gmail/execution-policy";
import * as persistence from "~/domains/purchase-import/server/repo/gmail/persistence";
import * as admission from "~/domains/purchase-import/server/repo/gmail/retained-classification-admission";
import * as targets from "~/domains/purchase-import/server/repo/gmail/targets";
import * as modelAnswer from "~/server/ai/repo/model-answer";
import * as runFeature from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import { WorkEvidenceObsoleteError } from "~/server/errors/work-errors";

import {
  runUncertainMailClassification,
  uncertainMailAsk,
} from "./uncertain-mail";

describe("runUncertainMailClassification retained-roster guard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes the computed inputHash to readRetainedClassificationQuestion to block duplicate requests", async () => {
    const db = fromPartial<Database>({});
    const runId = runEntityId.parse("00000000-0000-4000-8000-0000000000a1");
    const partyId = ledgerPartyId.parse("00000000-0000-4000-8000-0000000000b1");
    const checksum = "a".repeat(64);
    const question = {
      owner: { ledgerPartyId: partyId, mailboxId: "synthetic-mailbox" },
      message: { messageId: "synthetic-msg-1", checksum },
    };
    const expectedHash = await modelAnswer.answerInputHashOf(
      modelAnswer.buildAnswerEnvelope(uncertainMailAsk, question),
    );
    const currentEmail = fromPartial<
      NonNullable<Awaited<ReturnType<typeof persistence.readEmail>>>
    >({
      id: "00000000-0000-4000-8000-0000000000c1",
      checksum,
      deletedAt: null,
      contentClearedAt: null,
      classification: "uncertain",
    });

    vi.spyOn(modelAnswer, "readNewestAnswer").mockResolvedValue(undefined);
    vi.spyOn(executionPolicy, "retainedClassificationOwner").mockResolvedValue({
      id: runId,
      askCreatedAtMs: Date.now(),
      retained: true,
    });
    vi.spyOn(persistence, "readEmail").mockResolvedValue(currentEmail);
    vi.spyOn(targets, "listMemberMailboxes").mockResolvedValue([
      fromPartial({
        ledgerPartyId: partyId,
        mailboxId: "synthetic-mailbox",
        userId: "synthetic-user",
      }),
    ]);
    vi.spyOn(retainedMail, "readRetainedMail").mockResolvedValue([
      fromPartial({
        id: "00000000-0000-4000-8000-0000000000d1",
        rawChecksum: checksum,
        createdAt: new Date(),
        subject: "Synthetic order receipt",
        content: {
          bodyText: "Order #SYN-100 confirmed",
          bodyHtml: null,
          snippet: null,
        },
      }),
    ]);
    vi.spyOn(retainedMail, "readRetainedMailAttachmentNames").mockResolvedValue(
      [],
    );
    const questionSpy = vi
      .spyOn(admission, "readRetainedClassificationQuestion")
      .mockResolvedValue({
        mayRequest: false,
        output: {
          disposition: "classified",
          relevance: "related",
          kind: "order",
          evidence: [],
        },
      });
    const featureSpy = vi.spyOn(runFeature, "runStructuredFeature");

    await expect(
      runUncertainMailClassification(db, question, { runId }),
    ).rejects.toBeInstanceOf(WorkEvidenceObsoleteError);

    expect(questionSpy).toHaveBeenCalledWith(db, currentEmail, expectedHash);
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(featureSpy).not.toHaveBeenCalled();
  });
});
