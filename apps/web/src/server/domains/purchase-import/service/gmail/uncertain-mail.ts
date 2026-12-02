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
import { GmailApiError } from "~/server/domains/purchase-import/repo/gmail/types";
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

const batchRefs = z.array(messageRefSchema).min(8).max(32);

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
    await gmailExecutionPolicy(db, runId ?? undefined, owner);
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

    const body = original.mail.bodyText;
    if (
      !body?.trim() ||
      original.mail.bodyHtml ||
      original.attachments.length ||
      Buffer.byteLength(body) > 24_000 ||
      !gmailOriginalComplete(raw, original)
    )
      return { output: ambiguous };

    return {
      output: await decideUncertainMail(body, (request) =>
        runStructuredFeature(uncertainMailFeature, request, {
          db,
          operation: uncertainMailFeature.feature,
          runId: runId ? runEntityId.parse(runId) : undefined,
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
export function classifyUncertainMailFor(
  db: Database,
  waiters: AskWaiters & { runId: RunId },
) {
  return async function classifyUncertainMail(
    owner: z.input<typeof ownerSchema>,
    messageRefs: readonly z.input<typeof messageRefSchema>[],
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
