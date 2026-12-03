import { AsyncLocalStorage } from "node:async_hooks";

import {
  ledgerPartyId,
  runEntityId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  MAIL_HISTORY_FALLBACK_LIMIT,
  type MailboxClassificationDecision,
} from "@cubby/schemas/mailbox-research";
import { providerFor } from "@cubby/shared/ai/models";
import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import { mapConcurrently } from "~/lib/concurrency-limiter";
import { AiBudgetExhaustedError, readAiBudget } from "~/server/ai/budget";
import { aiBudgetWindow, fundingResumeAt } from "~/server/ai/budget-window";
import {
  AUTOMATIC_PAID_RETRY_LIMIT_CENTS,
  readOpenAiCreditRefusal,
  readPaidAllowance,
} from "~/server/ai/funding";
import { linkPricedResponse } from "~/server/ai/priced-cohort";
import { quoteAiChatRequestUsd } from "~/server/ai/pricing";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import {
  readRetainedMail,
  readRetainedMailAttachmentNames,
} from "~/server/domains/mail/repo/retained-mail";
import {
  gmailExecutionPolicy,
  retainedClassificationOwner,
} from "~/server/domains/purchase-import/repo/gmail/execution-policy";
import { readEmail } from "~/server/domains/purchase-import/repo/gmail/persistence";
import { listMemberMailboxes } from "~/server/domains/purchase-import/repo/gmail/targets";
import {
  type GmailMessage,
  type GmailOrderMail,
  type GmailNormalizedMessage,
} from "~/server/domains/purchase-import/repo/gmail/types";
import {
  gmailOriginalComplete,
  unreadableMailImages,
} from "~/server/domains/purchase-import/service/gmail/triage";
import { hasLiveMemberSessionAssignment } from "~/server/domains/run/repo/member-session";
import {
  authorizeMailClassificationBatch,
  consumeMailClassificationTicket,
  hasMailClassificationTicket,
} from "~/server/domains/run/repo/paid-send";
import {
  AskUnknownError,
  AskAbandonedError,
  AskExhaustedError,
  askInputHash,
  defineAsk,
  readAskAnswer,
  withAsk,
  type AskWaiters,
} from "~/server/kernel/api";
import { refusedBeforeSending } from "~/server/kernel/produce-ledger";
import {
  WorkDeferredError,
  WorkEvidenceObsoleteError,
  WorkPausedError,
  WorkRetainedOriginalPendingError,
  WorkRetryableError,
} from "~/server/kernel/work-errors";
import { wasm } from "~/server/wasm";
import { assertWorkflowEffect } from "~/server/workflows/runs/execution";

import { mailRelevanceRule } from "./mail-relevance-rules";
import {
  decideUncertainMail,
  isolatedClassificationException,
  retainedMailDecision,
  uncertainMailFeature,
  unavailableMailClassifierReason,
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

const ambiguous = {
  disposition: "exception",
  reason: "ambiguous",
} as const satisfies UncertainMailDecision;

const originalChanged = {
  disposition: "exception",
  reason: "original_changed",
} as const satisfies UncertainMailDecision;

export function uncertainMailEvidence(
  raw: GmailMessage,
  original: GmailNormalizedMessage,
): { text: string; unavailableEvidence: boolean } | null {
  if (!gmailOriginalComplete(raw, original)) return null;
  return classificationEvidence(
    original.mail,
    original.attachments.map(({ filename }) => filename),
  );
}

type ClassificationEvidence = { text: string; unavailableEvidence: boolean };
const preparedEvidence = new AsyncLocalStorage<{
  owner: z.output<typeof ownerSchema>;
  byOriginal: ReadonlyMap<string, ClassificationEvidence>;
}>();

function classificationEvidence(
  mail: Pick<GmailOrderMail, "bodyText" | "bodyHtml" | "headers">,
  filenames: readonly string[],
): ClassificationEvidence | null {
  const plain = mail.bodyText?.trim();
  const markup = mail.bodyHtml;
  const oversizedHtml = Boolean(markup && Buffer.byteLength(markup) > 200_000);
  const html =
    markup && !oversizedHtml ? wasm.compact_email_html(markup) : null;
  const text = (!html?.truncated && html?.text.trim()) || plain;
  // Labels add context without opening remote URLs or including a second MIME body.
  const labels = [
    html?.preheader,
    ...(html?.links.map(({ text }) => text) ?? []),
    ...(html?.images.map(({ alt }) => alt) ?? []),
    ...(html?.tracking_image_labels ?? []),
    ...(html?.structured_data ?? []),
  ].flatMap((label) => (label?.trim() ? [label.trim()] : []));
  const attachments = filenames.filter(Boolean);
  const body = [
    text || mail.headers.subject,
    ...new Set(labels.filter((label) => !text?.includes(label))),
    attachments.length
      ? `Attachments (contents not included): ${attachments.join(", ")}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");
  if (!body.trim() || Buffer.byteLength(body) > 24_000) return null;
  const unavailableEvidence =
    oversizedHtml ||
    filenames.length > 0 ||
    Boolean(
      html &&
      (html.truncated ||
        unreadableMailImages(html, plain ?? "") ||
        html.cue_links_omitted ||
        html.cue_images_omitted ||
        html.cues_omitted),
    );
  return { text: body, unavailableEvidence };
}

const missingPrice =
  "Waiting for a verified price for the mail classification batch.";

const classificationQuote = () =>
  quoteAiChatRequestUsd({
    model: uncertainMailFeature.model,
    provider: providerFor(uncertainMailFeature.model),
  });

const classificationFundingPolicy = (retryOnly = false) => ({
  automaticLimitCents: AUTOMATIC_PAID_RETRY_LIMIT_CENTS,
  window: () => aiBudgetWindow().start.toISOString(),
  retryOnly,
  fence: assertWorkflowEffect,
  async hasFunding(db: Database, reservedAndRequestedUsd: number) {
    const budget = await readAiBudget(db, new Date(), true);
    return (
      reservedAndRequestedUsd <= budget.paid.limitUsd - budget.paid.spentUsd
    );
  },
});

function classificationWait(message: string) {
  return new WorkDeferredError(message, fundingResumeAt(), "ai_funding_window");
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
  runOwner: "retained_mail",
  stopAfterAutomaticRetry: true,
  async closeTerminalOffers(db, askIds) {
    const { completeFinishedMailOffers } =
      await import("~/server/domains/run/repo/paid-send");
    await completeFinishedMailOffers(db, askIds);
  },
  async admitRoute(db, { owner }, { runId, inputHash }) {
    const ownerRun = await retainedClassificationOwner(
      db,
      owner,
      inputHash,
      runId,
    );
    if (!ownerRun)
      throw new WorkPausedError(
        "Waiting for the classification Run to resume.",
      );
    if (!(await readOpenAiCreditRefusal())) return "openai_credit";
    const policy = classificationFundingPolicy(true);
    const hasTicket = () =>
      hasMailClassificationTicket(db, ownerRun.id, inputHash, policy.window());
    if (await hasTicket()) return null;
    const quote = await classificationQuote();
    if (!quote) throw classificationWait(missingPrice);
    const refusal = await authorizeMailClassificationBatch(
      db,
      ownerRun.id,
      [inputHash],
      quote,
      policy,
    );
    if (refusal) throw classificationWait(refusal);
    if (await hasTicket()) return null;
    throw classificationWait(
      "Waiting for funding for the mail classification batch.",
    );
  },
  async produce(
    { owner, message },
    { db, runId: requester, ask, includedRoute, signal },
  ) {
    const ownerRun = await retainedClassificationOwner(
      db,
      owner,
      ask.inputHash,
      requester,
    );
    if (!ownerRun)
      throw refusedBeforeSending(
        new WorkEvidenceObsoleteError("Classification lost its owning Run."),
      );
    const { id: runId, askCreatedAtMs } = ownerRun;
    const { current, evidence, changed } = await (async () => {
      const identity = { ...owner, messageId: message.messageId };
      const current = await readEmail(db, identity);
      if (
        current?.deletedAt ||
        current?.contentClearedAt ||
        (current?.classification && current.classification !== "uncertain") ||
        (current &&
          (await hasLiveMemberSessionAssignment(db, current.shortcode)))
      )
        throw new WorkEvidenceObsoleteError(
          "The classification original is unavailable or changed.",
        );
      const mailbox = (await listMemberMailboxes(db)).find(
        (row) =>
          row.ledgerPartyId === owner.ledgerPartyId &&
          row.mailboxId === owner.mailboxId,
      );
      if (!mailbox?.userId)
        throw new WorkEvidenceObsoleteError(
          "The classification original is unavailable or changed.",
        );
      const prepared = preparedEvidence.getStore();
      const inline =
        prepared?.owner.ledgerPartyId === owner.ledgerPartyId &&
        prepared.owner.mailboxId === owner.mailboxId
          ? prepared.byOriginal.get(
              JSON.stringify([message.messageId, message.checksum]),
            )
          : undefined;
      if (inline) return { current, evidence: inline };
      const [retained] = await readRetainedMail(db, {
        ledgerPartyIds: [owner.ledgerPartyId],
        mailboxId: owner.mailboxId,
        messageId: message.messageId,
      });
      if (!retained) {
        if (
          current?.checksum &&
          current.checksum !== message.checksum &&
          current.updatedAt.getTime() > askCreatedAtMs
        )
          return { current, evidence: null, changed: true };
        throw new WorkRetainedOriginalPendingError();
      }
      if (retained.rawChecksum !== message.checksum) {
        // Each retained checksum has its own immutable original row.
        if (retained.createdAt.getTime() > askCreatedAtMs)
          return { current, evidence: null, changed: true };
        throw new WorkRetainedOriginalPendingError();
      }
      const filenames = await readRetainedMailAttachmentNames(db, retained.id);
      signal.throwIfAborted();
      return {
        current,
        evidence: classificationEvidence(
          { ...retained.content, headers: { subject: retained.subject ?? "" } },
          filenames,
        ),
      };
    })().catch((error: unknown) => {
      if (
        error instanceof WorkDeferredError ||
        error instanceof WorkEvidenceObsoleteError
      )
        throw refusedBeforeSending(error);
      throw refusedBeforeSending(
        new WorkRetryableError(
          "Could not prepare the original for classification.",
          { cause: error },
        ),
      );
    });
    if (!evidence) return { output: changed ? originalChanged : ambiguous };
    if (!(await retainedClassificationOwner(db, owner, ask.inputHash, runId)))
      throw refusedBeforeSending(
        new WorkEvidenceObsoleteError("Classification lost its owning Run."),
      );
    signal.throwIfAborted();
    return {
      output: await decideUncertainMail(
        evidence.text,
        (request) =>
          runStructuredFeature(uncertainMailFeature, request, {
            db,
            operation: uncertainMailFeature.feature,
            runId: runEntityId.parse(runId),
            ownAsk: true,
            applicationCache: false,
            funding:
              includedRoute === "openai_credit" ? "openai_credit" : "paid",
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
              const owner = runEntityId.parse(runId);
              const basis =
                query.success &&
                (await consumeMailClassificationTicket(
                  db,
                  owner,
                  ask.inputHash,
                  quote,
                  {
                    window: () => aiBudgetWindow().start.toISOString(),
                    fence: assertWorkflowEffect,
                    async checkFunding(tx, allowance, sendUsd) {
                      const matched =
                        allowance &&
                        aiBudgetWindow(
                          new Date(allowance.approvedAt),
                        ).start.getTime() === aiBudgetWindow().start.getTime()
                          ? allowance.usd
                          : 0;
                      const inherited = await readPaidAllowance(tx, owner);
                      const budget = await readAiBudget(tx, new Date(), true);
                      if (
                        budget.paid.spentUsd + sendUsd >
                        budget.paid.limitUsd + Math.max(matched, inherited ?? 0)
                      )
                        throw new AiBudgetExhaustedError(budget);
                    },
                  },
                ));
              if (!basis)
                throw classificationWait(
                  "Waiting for an unused authorisation for the mail classification batch.",
                );
              request.linkPaidUsage = async (logId) => {
                try {
                  await linkPricedResponse(db, basis, owner, logId);
                } catch (error) {
                  createLogger("ai/budget").error(
                    "Failed to correlate paid response; retained the reserved ceiling",
                    { error },
                  );
                }
              };
            },
            entity: current
              ? { entityKind: "email", entityId: current.id }
              : null,
          }),
        evidence.unavailableEvidence,
      ),
    };
  },
});

/** The post-routing consumer supplies one mailbox's undecided references. */
type MessageRef = z.input<typeof messageRefSchema>;
type PreparedMessageRef = MessageRef & { evidence?: ClassificationEvidence };

/** Offers cover the frozen batch before any per-Email producer claims it. */
export async function authorizeUncertainMailFallback(
  db: Database,
  runId: RunId,
  owner: z.input<typeof ownerSchema>,
  current: MessageRef,
  remaining: () => readonly MessageRef[],
) {
  if (!(await readOpenAiCreditRefusal())) return;
  const policy = classificationFundingPolicy();
  const currentHash = await askInputHash(uncertainMailAsk, {
    owner,
    message: current,
  });
  if (
    await hasMailClassificationTicket(db, runId, currentHash, policy.window())
  )
    return;
  const quote = await classificationQuote();
  if (!quote) throw classificationWait(missingPrice);
  const hashes = await mapConcurrently(
    messageRefSchema
      .array()
      .max(MAIL_HISTORY_FALLBACK_LIMIT)
      .parse(remaining()),
    8,
    (message) => askInputHash(uncertainMailAsk, { owner, message }),
  );
  const refusal = await authorizeMailClassificationBatch(
    db,
    runId,
    hashes,
    quote,
    policy,
  );
  if (refusal) throw classificationWait(refusal);
}

export function classifyUncertainMailFor(
  db: Database,
  waiters: AskWaiters & { runId: RunId },
  wholeSelectionPriced = false,
) {
  return async function classifyUncertainMail(
    owner: z.input<typeof ownerSchema>,
    messageRefs: readonly PreparedMessageRef[],
  ) {
    const mailbox = ownerSchema.parse(owner);
    const refs = batchRefs.parse(messageRefs);
    await gmailExecutionPolicy(db, waiters.runId, mailbox);
    const questions = refs.map((message) => ({ owner: mailbox, message }));
    const cached = await mapConcurrently(questions, 4, (question) =>
      readAskAnswer(db, uncertainMailAsk, question),
    );
    const fresh = questions.filter((_, index) => cached[index] === undefined);
    if (
      !wholeSelectionPriced &&
      fresh.length &&
      (await readOpenAiCreditRefusal())
    ) {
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
        classificationFundingPolicy(),
      );
      if (refusal) throw classificationWait(refusal);
    }
    const byOriginal = new Map(
      messageRefs.flatMap(({ messageId, checksum, evidence }) =>
        evidence
          ? [[JSON.stringify([messageId, checksum]), evidence] as const]
          : [],
      ),
    );
    return preparedEvidence.run({ owner: mailbox, byOriginal }, () =>
      mapConcurrently(questions, 4, async (question) => ({
        ...question.message,
        decision: await withAsk(db, uncertainMailAsk, question, {
          ...waiters,
          waitForUnknown: true,
        }).catch((error: unknown): UncertainMailDecision => {
          if (error instanceof WorkEvidenceObsoleteError)
            return originalChanged;
          if (
            error instanceof AskUnknownError ||
            error instanceof AskExhaustedError ||
            error instanceof AskAbandonedError ||
            error instanceof WorkDeferredError ||
            error instanceof WorkRetryableError
          )
            return {
              disposition: "exception",
              reason: "classifier_unavailable",
            };
          throw error;
        }),
      })),
    );
  };
}

export async function classifyIsolatedGmail(
  raw: GmailMessage,
  original: GmailNormalizedMessage,
  ref: MessageRef,
  classify: (message: PreparedMessageRef) => Promise<UncertainMailDecision>,
): Promise<{
  decision: MailboxClassificationDecision;
  literalOrderIds: string[];
}> {
  const complete = gmailOriginalComplete(raw, original);
  const rule = mailRelevanceRule(
    original.mail,
    complete && !original.attachments.length,
  );
  if (rule)
    return {
      decision: { classification: "unrelated", stage: "rule", reason: rule },
      literalOrderIds: [],
    };
  const evidence = uncertainMailEvidence(raw, original);
  const body = evidence?.text;
  const result = evidence ? await classify({ ...ref, evidence }) : null;
  if (body && result?.disposition === "classified")
    return {
      decision: {
        classification: result.relevance,
        stage: "model",
        reason: `Isolated classification: ${result.kind}`,
      },
      literalOrderIds:
        result.relevance === "related"
          ? result.evidence.flatMap((span) =>
              span.kind === "order_id" && span.end <= body.length
                ? [body.slice(span.start, span.end)]
                : [],
            )
          : [],
    };
  const reason = {
    invalid_evidence: isolatedClassificationException(
      "A quote could not be verified against this Email.",
    ),
    classifier_unavailable: unavailableMailClassifierReason,
    original_changed: isolatedClassificationException(
      "The original is unavailable or changed.",
    ),
    ambiguous: isolatedClassificationException(
      "The original did not settle classification.",
    ),
  };
  return {
    decision: {
      classification: "uncertain",
      stage: "model",
      reason:
        result?.disposition === "exception"
          ? reason[result.reason]
          : isolatedClassificationException(
              "Complete readable evidence is unavailable.",
            ),
    },
    literalOrderIds: [],
  };
}

/** Intake teases apart skip/replay decisions before submitting the model roster. */
export function collectUncertainMail(
  messageIds: readonly string[],
  classify: (
    refs: readonly PreparedMessageRef[],
  ) => Promise<{ messageId: string; decision: UncertainMailDecision }[]>,
) {
  const pending = new Set(messageIds);
  const submitted = new Map<string, PreparedMessageRef>();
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
    async classify(ref: PreparedMessageRef) {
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
