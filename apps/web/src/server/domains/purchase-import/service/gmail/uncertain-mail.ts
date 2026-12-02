import {
  ledgerPartyId,
  runEntityId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { providerFor } from "@cubby/shared/ai/models";
import pMap from "p-map";
import { z } from "zod";

import { nextMailCheck } from "~/lib/household-date";
import { assertAiBudget, readAiBudget } from "~/server/ai/budget";
import { aiBudgetWindow } from "~/server/ai/budget-window";
import {
  AUTOMATIC_PAID_RETRY_LIMIT_CENTS,
  readOpenAiCreditRefusal,
  readPaidAllowance,
} from "~/server/ai/funding";
import { quoteAiChatRequestUsd } from "~/server/ai/pricing";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import { originalChecksum } from "~/server/domains/purchase-import/repo/gmail/checksum";
import { gmailExecutionPolicy } from "~/server/domains/purchase-import/repo/gmail/execution-policy";
import { normalizeMessage } from "~/server/domains/purchase-import/repo/gmail/normalize";
import { readEmail } from "~/server/domains/purchase-import/repo/gmail/persistence";
import { gmailProviderForUser } from "~/server/domains/purchase-import/repo/gmail/provider";
import { listMemberMailboxes } from "~/server/domains/purchase-import/repo/gmail/targets";
import {
  GmailApiError,
  type GmailMessage,
  type GmailNormalizedMessage,
} from "~/server/domains/purchase-import/repo/gmail/types";
import {
  gmailOriginalComplete,
  unreadableMailImages,
} from "~/server/domains/purchase-import/service/gmail/triage";
import {
  authorizeMailClassificationBatch,
  consumeMailClassificationTicket,
  hasMailClassificationTicket,
} from "~/server/domains/run/repo/paid-send";
import {
  askInputHash,
  defineAsk,
  readAskAnswer,
  withAsk,
  type AskWaiters,
} from "~/server/kernel/api";
import { WorkDeferredError } from "~/server/kernel/work-errors";
import { wasm } from "~/server/wasm";
import { assertWorkflowEffect } from "~/server/workflows/runs/execution";

import {
  decideUncertainMail,
  retainedMailDecision,
  uncertainMailFeature,
  type UncertainMailDecision,
} from "./uncertain-mail-decision";

const ownerSchema = z.object({
  ledgerPartyId,
  mailboxId: z.string().min(1),
});

const messageRefSchema = z.object({
  messageId: z.string().min(1),
  checksum: z.string().regex(/^[a-f0-9]{64}$/u),
});

const batchRefs = z.array(messageRefSchema).min(1).max(32);

const askInput = z.object({
  owner: ownerSchema,
  message: messageRefSchema,
});

const changed = {
  disposition: "exception",
  reason: "original_changed",
} as const satisfies UncertainMailDecision;

const ambiguous = {
  disposition: "exception",
  reason: "ambiguous",
} as const satisfies UncertainMailDecision;

export function uncertainMailBody(
  raw: GmailMessage,
  original: GmailNormalizedMessage,
): string | null {
  if (original.attachments.length || !gmailOriginalComplete(raw, original))
    return null;
  const plain = original.mail.bodyText ?? "";
  const markup = original.mail.bodyHtml;
  // The renderer must read the entire source before we can trust a negative.
  if (markup && Buffer.byteLength(markup) > 200_000) return null;
  const html = markup ? wasm.compact_email_html(markup) : null;
  if (
    html &&
    (html.truncated ||
      html.cues_omitted ||
      html.cue_links_omitted ||
      html.links.some((link) => link.cue) ||
      html.cue_images_omitted ||
      html.images.some((image) => image.cue) ||
      html.tracking_image_labels.length ||
      unreadableMailImages(html, plain))
  )
    return null;
  const rendered = html
    ? [html.preheader, html.text, ...html.structured_data]
        .filter(Boolean)
        .join("\n")
    : "";
  const body = [
    ...new Set([plain, rendered].filter((part) => part.trim())),
  ].join("\n\n");
  return body && Buffer.byteLength(body) <= 24_000 ? body : null;
}

const missingPrice =
  "Waiting for a verified price for the mail classification batch.";

const classificationQuote = () =>
  quoteAiChatRequestUsd({
    model: uncertainMailFeature.model,
    provider: providerFor(uncertainMailFeature.model),
  });

function classificationWait(message: string) {
  return new WorkDeferredError(message, nextMailCheck(), "ai_funding_window");
}

export const uncertainMailAsk = defineAsk({
  feature: uncertainMailFeature.feature,
  promptVersion: uncertainMailFeature.promptVersion,
  producer: "model",
  label: "Classification of an original Email",
  policy: { tier: uncertainMailFeature.tier, outputRevision: "offsets.v1" },
  input: askInput,
  output: retainedMailDecision,
  claimLimit: { partition: "uncertain-mail", slots: 4 },
  async admitRoute(db, _input, { runId, inputHash }) {
    if (!(await readOpenAiCreditRefusal())) return "openai_credit";
    if (
      runId &&
      (await hasMailClassificationTicket(
        db,
        runEntityId.parse(runId),
        inputHash,
      ))
    )
      return null;
    throw classificationWait(
      "Waiting for funding for the mail classification batch.",
    );
  },
  async produce({ owner, message }, { db, runId, ask, includedRoute, signal }) {
    if (!runId) return { output: changed };
    await gmailExecutionPolicy(db, runId, owner);
    const identity = { ...owner, messageId: message.messageId };
    const current = await readEmail(db, identity);
    if (
      current?.deletedAt ||
      (current?.classification && current.classification !== "uncertain") ||
      (current && current.checksum !== message.checksum)
    )
      return { output: changed };

    const mailbox = (await listMemberMailboxes(db)).find(
      (row) =>
        row.ledgerPartyId === owner.ledgerPartyId &&
        row.mailboxId === owner.mailboxId,
    );
    if (!mailbox?.userId) return { output: changed };

    const provider = await gmailProviderForUser(
      db,
      mailbox.userId,
      owner.mailboxId,
    );
    const raw = await provider
      .getMessage(message.messageId)
      .catch((error: unknown) => {
        if (
          error instanceof GmailApiError &&
          (error.status === 404 || error.status === 410)
        )
          return null;
        throw error;
      });
    if (!raw || raw.id !== message.messageId) return { output: changed };
    const original = normalizeMessage(owner.mailboxId, raw);
    if ((await originalChecksum(original)) !== message.checksum)
      return { output: changed };

    const body = uncertainMailBody(raw, original);
    if (!body) return { output: ambiguous };

    return {
      output: await decideUncertainMail(body, (request) =>
        runStructuredFeature(uncertainMailFeature, request, {
          db,
          operation: uncertainMailFeature.feature,
          runId: runEntityId.parse(runId),
          ownAsk: true,
          applicationCache: false,
          funding: includedRoute === "openai_credit" ? "openai_credit" : "paid",
          beforePaidRequest: async (request) => {
            signal.throwIfAborted();
            if (includedRoute !== null)
              throw classificationWait(
                "Waiting for OpenAI credit for uncertain mail classification.",
              );
            const quote = await classificationQuote();
            if (!quote) throw classificationWait(missingPrice);
            const query = z
              .object({ model: z.literal(quote.model) })
              .safeParse(await request.query());
            if (
              !query.success ||
              !(await consumeMailClassificationTicket(
                db,
                runEntityId.parse(runId),
                ask.inputHash,
                quote,
                {
                  fence: assertWorkflowEffect,
                  async checkFunding(tx, allowance) {
                    const matched =
                      allowance &&
                      aiBudgetWindow(
                        new Date(allowance.approvedAt),
                      ).start.getTime() === aiBudgetWindow().start.getTime()
                        ? allowance.usd
                        : 0;
                    const inherited = await readPaidAllowance(
                      tx,
                      runEntityId.parse(runId),
                    );
                    await assertAiBudget(tx, Math.max(matched, inherited ?? 0));
                  },
                },
              ))
            )
              throw classificationWait(
                "Waiting for an unused authorisation for the mail classification batch.",
              );
          },
          entity: current
            ? { entityKind: "email", entityId: current.id }
            : null,
        }),
      ),
    };
  },
});

/** The post-routing consumer supplies one mailbox's undecided references. */
type MessageRef = z.input<typeof messageRefSchema>;

export function classifyUncertainMailFor(
  db: Database,
  waiters: AskWaiters & { runId: RunId },
) {
  return async function classifyUncertainMail(
    owner: z.input<typeof ownerSchema>,
    messageRefs: readonly MessageRef[],
  ) {
    const mailbox = ownerSchema.parse(owner);
    const refs = batchRefs.parse(messageRefs);
    await gmailExecutionPolicy(db, waiters.runId, mailbox);
    const questions = refs.map((message) => ({ owner: mailbox, message }));
    const cached = await pMap(
      questions,
      (question) => readAskAnswer(db, uncertainMailAsk, question),
      { concurrency: 4 },
    );
    const fresh = questions.filter((_, index) => cached[index] === undefined);
    if (fresh.length && (await readOpenAiCreditRefusal())) {
      const quote = await classificationQuote();
      if (!quote) throw classificationWait(missingPrice);
      const hashes = await Promise.all(
        fresh.map((question) => askInputHash(uncertainMailAsk, question)),
      );
      const refusal = await authorizeMailClassificationBatch(
        db,
        waiters.runId,
        hashes,
        quote,
        {
          automaticLimitCents: AUTOMATIC_PAID_RETRY_LIMIT_CENTS,
          fence: assertWorkflowEffect,
          async hasFunding(tx, maxCostUsd) {
            const budget = await readAiBudget(tx);
            return maxCostUsd <= budget.paid.limitUsd - budget.paid.spentUsd;
          },
        },
      );
      if (refusal) throw classificationWait(refusal);
    }
    return pMap(
      questions,
      async (question) => ({
        ...question.message,
        decision: await withAsk(db, uncertainMailAsk, question, waiters),
      }),
      { concurrency: 4 },
    );
  };
}

/** Intake teases apart skip/replay decisions before submitting the model roster. */
export function collectUncertainMail(
  messageIds: readonly string[],
  classify: (
    refs: readonly MessageRef[],
  ) => Promise<{ messageId: string; decision: UncertainMailDecision }[]>,
) {
  const pending = new Set(messageIds);
  const submitted = new Map<string, MessageRef>();
  const completed = Promise.withResolvers<Map<string, UncertainMailDecision>>();
  const arrive = (messageId: string) => {
    if (pending.delete(messageId) && pending.size === 0) {
      if (submitted.size === 0) {
        completed.resolve(new Map());
        return;
      }
      const roster = messageIds.flatMap((id) => {
        const ref = submitted.get(id);
        return ref ? [ref] : [];
      });
      void classify(roster).then(
        (classified) =>
          completed.resolve(
            new Map(
              classified.map(({ messageId: id, decision }) => [id, decision]),
            ),
          ),
        completed.reject,
      );
    }
  };
  return {
    async classify(ref: MessageRef) {
      submitted.set(ref.messageId, ref);
      arrive(ref.messageId);
      const decision = (await completed.promise).get(ref.messageId);
      if (!decision)
        throw new Error("Classification omitted an admitted Email");
      return decision;
    },
    finish: arrive,
  };
}
