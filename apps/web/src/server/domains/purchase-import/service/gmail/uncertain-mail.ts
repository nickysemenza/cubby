import {
  ledgerPartyId,
  runEntityId,
  type RunId,
} from "@cubby/schemas/identifiers";
import pMap from "p-map";
import { z } from "zod";

import { nextMailCheck } from "~/lib/household-date";
import { readAiFundingStatus } from "~/server/ai/funding";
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
import { gmailOriginalComplete } from "~/server/domains/purchase-import/service/gmail/triage";
import { defineAsk, withAsk, type AskWaiters } from "~/server/kernel/api";
import { WorkDeferredError } from "~/server/kernel/work-errors";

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
  const body = original.mail.bodyText;
  if (
    !body?.trim() ||
    original.mail.bodyHtml ||
    original.attachments.length ||
    Buffer.byteLength(body) > 24_000 ||
    !gmailOriginalComplete(raw, original)
  )
    return null;
  return body;
}

export const uncertainMailAsk = defineAsk({
  feature: uncertainMailFeature.feature,
  promptVersion: uncertainMailFeature.promptVersion,
  producer: "model",
  label: "Classification of an original Email",
  policy: { tier: uncertainMailFeature.tier, outputRevision: "offsets.v1" },
  input: askInput,
  output: retainedMailDecision,
  includedRoute: () => "openai_credit",
  claimLimit: { partition: "uncertain-mail", slots: 4 },
  async admit(db) {
    if (!(await readAiFundingStatus(db)).openaiCredit.availability.usable)
      throw new WorkDeferredError(
        "Waiting for OpenAI credit for uncertain mail classification",
        nextMailCheck(),
        "ai_funding_window",
      );
  },
  async produce({ owner, message }, { db, runId }) {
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
          funding: "openai_credit",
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
    return pMap(
      refs,
      async (message) => ({
        ...message,
        decision: await withAsk(
          db,
          uncertainMailAsk,
          { owner: mailbox, message },
          waiters,
        ),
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
