import { AsyncLocalStorage } from "node:async_hooks";

import {
  ledgerPartyId,
  runEntityId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  MAIL_CLASSIFIER_UNAVAILABLE_REASON,
  type MailboxClassificationDecision,
} from "@cubby/schemas/mailbox-research";
import { z } from "zod";

import { mapConcurrently } from "~/lib/concurrency-limiter";
import { fundingResumeAt } from "~/server/ai/budget-window";
import { withDirectAnswer } from "~/server/ai/direct-answer";
import { readOpenAiCreditRefusal } from "~/server/ai/funding";
import { refusedBeforeSending } from "~/server/ai/produce-ledger";
import type { DirectAnswerProduceSpec } from "~/server/ai/repo/model-answer";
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
import { readRetainedClassificationQuestion } from "~/server/domains/purchase-import/repo/gmail/retained-classification-admission";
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
import {
  WorkDeferredError,
  WorkEvidenceObsoleteError,
  WorkRetainedOriginalPendingError,
  WorkRetryableError,
} from "~/server/errors/work-errors";
import { htmlWasm } from "~/server/wasm-html";

import { mailRelevanceRule } from "./mail-relevance-rules";
import {
  decideUncertainMail,
  isolatedClassificationException,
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

const MAX_HTML_COMPACT_BYTES = 200_000;
const MAX_CLASSIFICATION_EVIDENCE_BYTES = 24_000;

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value) <= maxBytes) return value;
  const buf = Buffer.from(value, "utf8");
  let end = maxBytes;
  // Back off from UTF-8 continuation bytes (10xxxxxx) so we never split a codepoint.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function normalizeClassificationText(value: string): string {
  return value
    .replace(/\r\n?/gu, "\n")
    .replace(/[ \t]+/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function classificationEvidence(
  mail: Pick<GmailOrderMail, "bodyText" | "bodyHtml" | "headers">,
  filenames: readonly string[],
): ClassificationEvidence | null {
  const plain = mail.bodyText ? normalizeClassificationText(mail.bodyText) : "";
  const markup = mail.bodyHtml;
  const oversizedHtml = Boolean(
    markup && Buffer.byteLength(markup) > MAX_HTML_COMPACT_BYTES,
  );
  const compactSource = markup
    ? oversizedHtml
      ? plain
        ? null
        : truncateUtf8Bytes(markup, MAX_HTML_COMPACT_BYTES)
      : markup
    : null;
  const html = compactSource
    ? htmlWasm.compact_email_html(compactSource)
    : null;
  const htmlText = html?.text ? normalizeClassificationText(html.text) : "";
  const text = (!html?.truncated && htmlText) || plain || htmlText;
  // Labels add context without opening remote URLs or including a second MIME body.
  const labels = [
    html?.preheader,
    ...(html?.links.map(({ text }) => text) ?? []),
    ...(html?.images.map(({ alt }) => alt) ?? []),
    ...(html?.tracking_image_labels ?? []),
    ...(html?.structured_data ?? []),
  ].flatMap((label) => (label?.trim() ? [label.trim()] : []));
  const attachments = filenames.filter(Boolean);
  const attachmentLine = attachments.length
    ? `Attachments (contents not included): ${attachments.join(", ")}`
    : null;
  const subjectLine = mail.headers.subject?.trim() || null;
  const primary = text || subjectLine || "";
  const extraLabels = [
    ...new Set(labels.filter((label) => !primary.includes(label))),
  ];
  const rawBody = [primary, ...extraLabels, attachmentLine]
    .filter(Boolean)
    .join("\n")
    .trim();
  if (!rawBody) return null;
  let body = rawBody;
  if (Buffer.byteLength(body) > MAX_CLASSIFICATION_EVIDENCE_BYTES) {
    const suffix = attachmentLine ? `\n${attachmentLine}` : "";
    const budget =
      MAX_CLASSIFICATION_EVIDENCE_BYTES - Buffer.byteLength(suffix);
    const trimmedPrimary = truncateUtf8Bytes(
      [primary, ...extraLabels].filter(Boolean).join("\n"),
      Math.max(0, budget),
    ).trim();
    body = `${trimmedPrimary}${suffix}`.trim();
    if (!body)
      body = truncateUtf8Bytes(
        rawBody,
        MAX_CLASSIFICATION_EVIDENCE_BYTES,
      ).trim();
  }
  if (!body) return null;
  const unavailableEvidence =
    (oversizedHtml && !plain) ||
    filenames.length > 0 ||
    Boolean(
      html &&
      (html.truncated ||
        unreadableMailImages(html, plain) ||
        html.cue_links_omitted ||
        html.cue_images_omitted ||
        html.cues_omitted),
    );
  return { text: body, unavailableEvidence };
}

function classificationWait(message: string) {
  return new WorkDeferredError(message, fundingResumeAt(), "ai_funding_window");
}

export const uncertainMailAsk = {
  feature: uncertainMailFeature.feature,
  promptVersion: uncertainMailFeature.promptVersion,
  producer: "model" as const,
  policy: { tier: uncertainMailFeature.tier, outputRevision: "offsets.v1" },
  input: askInput,
  output: retainedMailDecision,
};

function makeUncertainMailProduceSpec(
  db: Database,
): DirectAnswerProduceSpec<
  z.infer<typeof askInput>,
  z.infer<typeof retainedMailDecision>
> {
  return {
    ...uncertainMailAsk,
    async produce({ owner, message }, { runId: requester }) {
      const ownerRun = await retainedClassificationOwner(
        db,
        owner,
        "",
        requester ?? null,
      );
      if (!ownerRun)
        throw refusedBeforeSending(
          new WorkEvidenceObsoleteError("Classification lost its owning Run."),
        );
      const { id: runId, askCreatedAtMs, retained: retainedRoster } = ownerRun;
      const { current, evidence, changed } = await (async () => {
        const identity = { ...owner, messageId: message.messageId };
        const current = await readEmail(db, identity);
        if (
          current?.deletedAt ||
          current?.contentClearedAt ||
          (current?.classification && current.classification !== "uncertain")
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
          if (retained.createdAt.getTime() > askCreatedAtMs)
            return { current, evidence: null, changed: true };
          throw new WorkRetainedOriginalPendingError();
        }
        const filenames = await readRetainedMailAttachmentNames(
          db,
          retained.id,
        );
        return {
          current,
          evidence: classificationEvidence(
            {
              ...retained.content,
              headers: { subject: retained.subject ?? "" },
            },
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
      if (!(await retainedClassificationOwner(db, owner, "", runId)))
        throw refusedBeforeSending(
          new WorkEvidenceObsoleteError("Classification lost its owning Run."),
        );
      if (
        retainedRoster &&
        (!current ||
          current.checksum !== message.checksum ||
          !(await readRetainedClassificationQuestion(db, current, ""))
            ?.mayRequest)
      )
        throw refusedBeforeSending(
          new WorkEvidenceObsoleteError(
            "The original is no longer eligible for a classifier request.",
          ),
        );
      const includedRoute = (await readOpenAiCreditRefusal())
        ? null
        : ("openai_credit" as const);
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
              ...(includedRoute === "openai_credit" && {
                funding: "openai_credit" as const,
              }),
              beforePaidRequest: async () => {
                if (includedRoute !== null)
                  throw classificationWait(
                    "Waiting for OpenAI credit for uncertain mail classification.",
                  );
              },
              entity: current
                ? { entityKind: "email", entityId: current.id }
                : null,
            }),
          evidence.unavailableEvidence,
        ),
      };
    },
  };
}

export async function runUncertainMailClassification(
  db: Database,
  question: z.infer<typeof askInput>,
  options: { runId: RunId; record?: { entity: string; id: string } },
): Promise<UncertainMailDecision> {
  return withDirectAnswer(db, makeUncertainMailProduceSpec(db), question, {
    runId: options.runId,
    record: options.record,
  });
}

/** The post-routing consumer supplies one mailbox's undecided references. */
type MessageRef = z.input<typeof messageRefSchema>;
type PreparedMessageRef = MessageRef & { evidence?: ClassificationEvidence };

export function classifyUncertainMailFor(
  db: Database,
  waiters: { runId: RunId; record?: { entity: string; id: string } },
) {
  return async function classifyUncertainMail(
    owner: z.input<typeof ownerSchema>,
    messageRefs: readonly PreparedMessageRef[],
  ) {
    const mailbox = ownerSchema.parse(owner);
    const refs = batchRefs.parse(messageRefs);
    await gmailExecutionPolicy(db, waiters.runId, mailbox);
    const questions = refs.map((message) => ({ owner: mailbox, message }));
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
        decision: await runUncertainMailClassification(db, question, {
          runId: waiters.runId,
          record: waiters.record,
        }).catch((error: unknown): UncertainMailDecision => {
          if (error instanceof WorkEvidenceObsoleteError)
            return originalChanged;
          // Transient provider/slot/funding errors must propagate so the run
          // defers and retries instead of stamping dead-end uncertain rows.
          if (
            error instanceof WorkDeferredError ||
            error instanceof WorkRetryableError
          )
            throw error;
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
    classifier_unavailable: MAIL_CLASSIFIER_UNAVAILABLE_REASON,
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
