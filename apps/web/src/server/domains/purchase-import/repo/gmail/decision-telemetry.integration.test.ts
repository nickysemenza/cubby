/** Failures: selected Jev/Clef or relevance identity is lost, metadata leaks
 * between concurrent messages, rules claim a paid model, or known telemetry
 * is deduplicated against a historical unknown prediction. */
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as choices from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import {
  MAILBOX_TRIAGE_FEATURE,
  MAILBOX_RELEVANCE_FEATURE,
} from "~/server/ai/policy/features";
import * as structured from "~/server/ai/run-feature";
import { getDb, withHouseholdWriteDatabase } from "~/server/db/helpers/core";
import {
  emailClassificationObservation,
  email as emailTable,
  purchase,
  runFinding,
} from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";

import { syntheticMailImportRun } from "../../service/gmail/execution.fixtures";
import { ingestGmailMessages } from "../../service/gmail/ingest";
import { normalizeMessage } from "./normalize";
import { recordEmailClassificationObservation } from "./observations";
import {
  senderRoutingInput,
  listSenderTemplateRules,
  removeSenderTemplateRule,
} from "./sender-template-routing";
import type { GmailProvider } from "./types";
const storage = {
  put: async () => undefined,
  get: async () => new Uint8Array(),
  delete: async () => undefined,
};
const result = (selectedIndex: number) => ({
  selectedIndex,
  confidence: "high" as const,
  probability: 0.95,
  ranked: [],
});
describe("persisted production Gmail decision telemetry", () => {
  const ctx = withTestDb();
  afterEach(() => vi.restoreAllMocks());
  async function fixture(importPolicy = false) {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic decision member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const mailboxId = "synthetic-telemetry-mailbox";
    const runId = importPolicy
      ? await syntheticMailImportRun(ctx.db, ctx.actor, {
          ledgerPartyId: party.id,
          mailboxId,
        })
      : await ensureRun(ctx.db, ctx.actor, {
          purpose: "mail_discovery",
          status: "running",
          trigger: "manual",
          input: {
            mailboxId,
            scopedQueries: [],
            executionPolicy: "classification_only",
          },
        });
    const provider: GmailProvider = {
      getMessage: async (id) => ({
        id,
        payload: {
          mimeType: "text/plain",
          body: {
            data: Buffer.from(`Synthetic evidence ${id}`).toString("base64url"),
          },
        },
      }),
      getAttachment: async () => ({}),
      getProfile: async () => ({ historyId: "1" }),
      listHistory: async () => ({}),
      listMessages: async () => ({}),
    };
    return {
      party,
      runId,
      provider,
      input: { ledgerPartyId: party.id, mailboxId, runId, storage },
    };
  }
  it.each(["typesafe/jev", "@cf/cloudflare/clef"] as const)(
    "persists actual selected %s and prompt/operation through production ingestion",
    async (model) => {
      const f = await fixture();
      vi.spyOn(choices, "decisionModelFor").mockReturnValue(model);
      const runner = vi
        .spyOn(choices, "runDecisionChoice")
        .mockResolvedValue(result(1));
      await ingestGmailMessages(ctx.db, f.provider, {
        ...f.input,
        messageIds: ["selected-model"],
      });
      const [observation] = await getDb(ctx.db)
        .select()
        .from(emailClassificationObservation);
      expect(observation).toMatchObject({
        model,
        promptVersion: MAILBOX_TRIAGE_FEATURE.promptVersion,
        operation: "mailbox-triage",
        runId: f.runId,
        stage: "decision",
        classification: "unrelated",
        usageId: null,
      });
      expect(runner).toHaveBeenCalledWith(
        expect.objectContaining({
          decisionModel: undefined,
          usage: expect.objectContaining({
            runId: f.runId,
            operation: "mailbox-triage",
          }),
        }),
      );
    },
  );
  it.each([false, true])(
    "persists relevance fallback with import policy %s",
    async (importPolicy) => {
      const f = await fixture(importPolicy);
      vi.spyOn(choices, "decisionModelFor").mockReturnValue(
        "@cf/cloudflare/clef",
      );
      vi.spyOn(choices, "runDecisionChoice").mockResolvedValue(result(2));
      const relevance = vi
        .spyOn(structured, "runStructuredFeature")
        .mockResolvedValue({
          classification: "unrelated",
          reason: "Synthetic relevance verdict",
        });
      await ingestGmailMessages(ctx.db, f.provider, {
        ...f.input,
        messageIds: ["relevance-model"],
      });
      expect(relevance).toHaveBeenCalledWith(
        MAILBOX_RELEVANCE_FEATURE,
        expect.anything(),
        expect.objectContaining({
          runId: f.runId,
          operation: "mailbox-relevance",
        }),
      );
      expect(
        await getDb(ctx.db).select().from(emailClassificationObservation),
      ).toMatchObject([
        {
          model: MAILBOX_RELEVANCE_FEATURE.model,
          promptVersion: MAILBOX_RELEVANCE_FEATURE.promptVersion,
          operation: "mailbox-relevance",
          stage: "model",
          classification: "unrelated",
        },
      ]);
    },
  );
  it("queues member-search classification without fabricating model telemetry", async () => {
    const f = await fixture();
    const runner = vi.spyOn(choices, "runDecisionChoice");
    const relevance = vi.spyOn(structured, "runStructuredFeature");
    await ingestGmailMessages(ctx.db, f.provider, {
      ...f.input,
      runId: undefined,
      searchActor: ctx.actor,
      messageIds: ["member-rule"],
    });
    expect(runner).not.toHaveBeenCalled();
    expect(relevance).not.toHaveBeenCalled();
    const observations = await getDb(ctx.db)
      .select()
      .from(emailClassificationObservation);
    expect(observations).toHaveLength(0);
  });
  it("isolates actual model metadata while concurrent message decisions complete in reverse order", async () => {
    const f = await fixture();
    vi.spyOn(choices, "decisionModelFor").mockImplementation((args) =>
      JSON.stringify(args).includes("first-message")
        ? "typesafe/jev"
        : "@cf/cloudflare/clef",
    );
    let release: () => void = () => undefined;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = vi
      .spyOn(choices, "runDecisionChoice")
      .mockImplementation(async (args) => {
        if (args.subject.includes("first-message")) await delayed;
        else release();
        return result(1);
      });
    await Promise.all([
      ingestGmailMessages(ctx.db, f.provider, {
        ...f.input,
        messageIds: ["first-message"],
      }),
      ingestGmailMessages(ctx.db, f.provider, {
        ...f.input,
        messageIds: ["second-message"],
      }),
    ]);
    const rows = await getDb(ctx.db)
      .select({
        messageId: emailTable.messageId,
        model: emailClassificationObservation.model,
      })
      .from(emailClassificationObservation)
      .innerJoin(
        emailTable,
        eq(emailTable.id, emailClassificationObservation.emailId),
      );
    for (const call of runner.mock.calls) {
      const id = call[0].subject.includes("first-message")
        ? "first-message"
        : "second-message";
      expect(rows.find((row) => row.messageId === id)?.model).toBe(
        id === "first-message" ? "typesafe/jev" : "@cf/cloudflare/clef",
      );
    }
  });
  it("uses authenticated sender outcomes, retains mail, and retires disagreeing or removed rules", async () => {
    const f = await fixture();
    const normal = vi.fn(async () => "unrelated" as const);
    let subject = "Synthetic digest";
    let authenticated = true;
    let step = 0;
    const message = (id: string, day: number) => ({
      id,
      internalDate: String(Date.UTC(2026, 7, 1 + day)),
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "From", value: "Synthetic Sender <digest@example.test>" },
          { name: "Reply-To", value: "ignored@reply.example.test" },
          { name: "Subject", value: `${subject} ${day + 1}` },
          {
            name: "Received",
            value: "from source.example.test by mx.google.com with ESMTPS",
          },
          {
            name: "Authentication-Results",
            value: `mx.google.com; dkim=pass; dmarc=${authenticated ? "pass" : "fail"} header.from=example.test`,
          },
        ],
        body: {
          data: Buffer.from(`Synthetic bulletin ${day}.

General information
End of bulletin`).toString("base64url"),
        },
      },
    });
    const provider = {
      ...f.provider,
      getMessage: async (id: string) => message(id, step),
    };
    const ingest = async (
      id: string,
      triage: Parameters<typeof ingestGmailMessages>[2]["triage"] = normal,
    ) => {
      const outcome = await ingestGmailMessages(ctx.db, provider, {
        ...f.input,
        messageIds: [id],
        triage,
        relevance: async () => ({ classification: "uncertain" }),
      });
      step += 1;
      return outcome;
    };
    const identity = async (sampled: boolean) => {
      for (let attempt = 0; attempt < 1000; attempt += 1) {
        const id = `synthetic-${step}-${attempt}`;
        const evidence = await senderRoutingInput(
          f.party.id,
          normalizeMessage(f.input.mailboxId, message(id, step)),
        );
        if (evidence?.sampled === sampled) return id;
      }
      throw new Error("Could not choose a synthetic sample");
    };
    for (let i = 0; i < 5; i += 1) await ingest(`training-${i}`);
    expect(normal).toHaveBeenCalledTimes(5);

    const fast = await identity(false);
    expect((await ingest(fast)).unrelated).toEqual([fast]);
    expect(normal).toHaveBeenCalledTimes(5);
    const [row] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.messageId, fast));
    expect(row).toMatchObject({
      classification: "unrelated",
      classificationReason:
        "Decided from this sender’s last 5 identical outcomes",
      orderMailId: expect.any(String),
    });
    const [rule] = await listSenderTemplateRules(ctx.db, f.party.id);
    expect(rule).toMatchObject({ count: 5 });
    const otherMailboxOwner = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other mailbox owner",
      kind: "member",
    });
    expect(await listSenderTemplateRules(ctx.db, otherMailboxOwner.id)).toEqual(
      [],
    );

    authenticated = false;
    await ingest("failed-authentication");
    authenticated = true;
    const comparison = await identity(true);
    const disagrees = vi.fn(async () => "related" as const);
    await ingest(comparison, disagrees);
    expect(disagrees).toHaveBeenCalledOnce();
    expect(await listSenderTemplateRules(ctx.db, f.party.id)).toEqual([]);
    expect(await getDb(ctx.db).select().from(runFinding)).toEqual([
      expect.objectContaining({
        summary: expect.stringContaining("disagreed"),
      }),
    ]);
    await ingest(await identity(false));
    expect(normal).toHaveBeenCalledTimes(7);
    expect(await getDb(ctx.db).select().from(purchase)).toHaveLength(0);

    subject = "Synthetic second digest";
    for (let i = 0; i < 5; i += 1) await ingest(`second-training-${i}`);
    const usable = await identity(false);
    await ingest(usable);
    const [second] = await listSenderTemplateRules(ctx.db, f.party.id);
    if (!second) throw new Error("Missing second sender rule");
    expect(
      await withHouseholdWriteDatabase(ctx.db, (tx) =>
        removeSenderTemplateRule(tx, f.party.id, ctx.actor, second),
      ),
    ).toBe(true);
    await ingest(await identity(false));
    expect(normal).toHaveBeenCalledTimes(13);
    expect(await listSenderTemplateRules(ctx.db, f.party.id)).toEqual([]);
  });
  it("appends known metadata after historical unknown and deduplicates only exact prompt/model/operation", async () => {
    const f = await fixture();
    const email = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: f.party.id,
      mailboxId: f.input.mailboxId,
      messageId: "historical-prediction",
      status: "pending",
      checksum: "a".repeat(64),
    });
    const prediction = {
      emailId: email.id,
      runId: f.runId,
      checksum: email.checksum,
      classification: "unrelated" as const,
      stage: "decision" as const,
      reason: "Synthetic unchanged verdict",
      classificationVersion: "synthetic-version",
    };
    await recordEmailClassificationObservation(ctx.db, prediction);
    const known = {
      ...prediction,
      model: "typesafe/jev",
      promptVersion: "synthetic-prompt-v1",
      operation: "mailbox-triage" as const,
    };
    await recordEmailClassificationObservation(ctx.db, known);
    await recordEmailClassificationObservation(ctx.db, known);
    await recordEmailClassificationObservation(ctx.db, {
      ...known,
      promptVersion: "synthetic-prompt-v2",
    });
    const rows = await getDb(ctx.db)
      .select()
      .from(emailClassificationObservation)
      .where(
        and(
          eq(emailClassificationObservation.emailId, email.id),
          eq(emailClassificationObservation.runId, f.runId),
        ),
      );
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: null,
          promptVersion: null,
          operation: null,
        }),
        expect.objectContaining({
          model: "typesafe/jev",
          promptVersion: "synthetic-prompt-v1",
          operation: "mailbox-triage",
        }),
        expect.objectContaining({ promptVersion: "synthetic-prompt-v2" }),
      ]),
    );
  });
});
