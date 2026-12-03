import type { ActorContext } from "@cubby/schemas/context";
import type { sessionMailClassificationInput } from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/shared/sha256";
import { createLogger } from "@cubby/worker-tracing";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, isTransaction, runAfterCommit } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  checkPiWriteScope,
  hasPiWriteScope,
  setPiWriteBudget,
} from "~/server/db/pi-write-context";
import { email, run } from "~/server/db/schema";
import { writeEmailStateWhere } from "~/server/domains/email/repo/email-state-mutations";
import { gmailProviderForUser } from "~/server/domains/purchase-import/repo/gmail/provider";
import { exactMemberEmail } from "~/server/domains/purchase-import/repo/gmail/real-time";
import {
  classificationPending,
  cohortMailClassificationAvailable,
  hasMailClassificationWork,
  heldByActiveImport,
  ownedPendingMail,
} from "~/server/domains/purchase-import/repo/gmail/session-classification-read";
import { newestUnresolvedOutcome } from "~/server/domains/purchase-import/repo/mail-import-run";
import { ingestGmailMessages } from "~/server/domains/purchase-import/service/gmail/ingest";
import { uncertainMailAsk } from "~/server/domains/purchase-import/service/gmail/uncertain-mail";
import { readAutomaticAiStop } from "~/server/domains/run/repo/automatic-ai-stop";
import { assertMemberSessionAssignment } from "~/server/domains/run/repo/member-session";
import {
  insertOperation,
  readOperation,
} from "~/server/domains/run/repo/run-operation";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { retireObsoleteAsks } from "~/server/kernel/api";

type ClassificationInput = z.output<typeof sessionMailClassificationInput>;

export async function classifySessionMail(
  db: Database,
  actor: ActorContext,
  input: ClassificationInput,
): Promise<Pick<ClassificationInput, "id" | "classification">> {
  if (isTransaction(getDb(db)))
    throw new Error(
      "Classification preparation requires a root database outside the application transaction.",
    );
  const pi = actor.agentId?.startsWith("pi:") === true;
  if (
    pi &&
    (!actor.runId || !hasPiWriteScope() || input.classification !== "related")
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Pi may classify a leased Email as related using verified original evidence.",
    );
  const q = getDb(db);
  const runId = await resolveOrThrow(db, "run", input.run);
  const [session] = await q
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        eq(run.id, runId),
        eq(run.actorUserId, actor.userId),
        eq(run.purpose, pi ? "agent_work" : "member_session"),
        isNull(run.retiredAt),
        notDeleted(run),
      ),
    );
  if (!session || (pi ? actor.runId !== runId : !!actor.runId))
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Classification requires your own Member session.",
    );
  const key = {
    runId,
    operationId: `mail-classification:${input.id}:${input.checksum}`,
  };
  const fingerprint = await sha256Hex(JSON.stringify(input));
  const output = { id: input.id, classification: input.classification };
  const replay = await readOperation(q, key);
  if (replay) {
    if (replay.inputFingerprint === fingerprint && replay.state === "completed")
      return output;
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "This session already classified the original differently.",
    );
  }
  if (pi) {
    if (await readAutomaticAiStop(db))
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Automatic AI work is stopped.",
      );
    await checkPiWriteScope(db);
  }
  const [candidate] = await ownedPendingMail(db, actor)
    .where(
      and(
        classificationPending(),
        eq(email.shortcode, input.id),
        pi ? cohortMailClassificationAvailable() : undefined,
      ),
    )
    .limit(1);
  if (!candidate)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "This Email no longer awaits classification.",
    );
  if (candidate.held)
    throw createAppError(
      "MAIL_SOURCE_HELD_BY_RUN",
      "An active import holds this Email. Retry when that import finishes.",
    );
  const source = pi
    ? { ...candidate, id: candidate.emailId }
    : (await exactMemberEmail(db, candidate, actor)).email;
  await assertMemberSessionAssignment(db, actor, runId, "email", source.id);
  const provider = await gmailProviderForUser(
    db,
    actor.userId,
    source.mailboxId,
  );
  const result = await ingestGmailMessages(db, provider, {
    ledgerPartyId: source.ledgerPartyId,
    mailboxId: source.mailboxId,
    messageIds: [source.messageId],
    sessionClassification: {
      runId,
      checksum: input.checksum,
      ...(pi && { confirmation: input.reason }),
      decision: {
        classification: input.classification,
        stage: "model",
        reason: input.reason,
      },
      publish: async (tx, current) => {
        if (pi) {
          await setPiWriteBudget(tx);
          if (await readAutomaticAiStop(tx, true))
            throw createAppError(
              "RUN_CONTROL_REFUSED",
              "Automatic AI work is stopped.",
            );
          await checkPiWriteScope(tx);
        }
        const [holder] = await getDb(tx)
          .select({ held: sql<boolean>`${heldByActiveImport()}` })
          .from(email)
          .where(eq(email.id, current.id));
        if (holder?.held)
          throw createAppError(
            "MAIL_SOURCE_HELD_BY_RUN",
            "An active import holds this Email. Retry when that import finishes.",
          );
        if (
          current.id !== source.id ||
          !(await hasMailClassificationWork(
            tx,
            actor,
            input.id,
            source.ledgerPartyId,
          ))
        )
          throw createAppError(
            "MAIL_EVIDENCE_STALE",
            "The Email's routing or accepted evidence changed.",
          );
        await assertMemberSessionAssignment(
          tx,
          actor,
          runId,
          "email",
          current.id,
        );
        if (current.checksum === null)
          await writeEmailStateWhere(
            tx,
            { checksum: input.checksum },
            eq(email.id, current.id),
          );
        if (input.classification === "related" && current.runId)
          await writeEmailStateWhere(
            tx,
            { runId: null },
            and(
              eq(email.id, current.id),
              sql`EXISTS (SELECT 1 FROM ${run} WHERE ${run.id} = ${current.runId}::uuid
                AND ${run.purpose} = ${"mail_import"} AND ${run.status} = ${"completed"} AND ${notDeleted("Run")}
                AND (${email.status} = ${"unsettled"} OR (${email.status} = ${"pending"} AND EXISTS (${newestUnresolvedOutcome}))))`,
            ),
          );
        await retireObsoleteAsks(
          tx,
          uncertainMailAsk.feature,
          sql`
          a.input->'input'->'owner'->>'ledgerPartyId' = ${current.ledgerPartyId}
          AND a.input->'input'->'owner'->>'mailboxId' = ${current.mailboxId}
          AND a.input->'input'->'message'->>'messageId' = ${current.messageId}`,
        );
        await insertOperation(getDb(tx), {
          ...key,
          kind: "member_session_evidence",
          state: "completed",
          inputFingerprint: fingerprint,
          result: {
            ...output,
            target: {
              entityKind: "email",
              entityId: current.id,
              state: "completed",
            },
          },
        });
      },
    },
  });
  if (result.saved.length || result.unrelated.length) {
    if (pi)
      await runAfterCommit(db, async (committed) => {
        const { settleCohortReceipts } =
          await import("~/server/domains/run/operations/agent-work");
        try {
          await settleCohortReceipts(committed, runId);
        } catch (error) {
          createLogger("agent-work").warn(
            "Email classification awaits cohort completion",
            { error, runId },
          );
        }
      });
    return output;
  }
  if ((await readOperation(q, key))?.inputFingerprint === fingerprint)
    return output;
  throw createAppError(
    "MAIL_EVIDENCE_STALE",
    "Gmail no longer exposes the original, or its Email changed before publication. Read it again before classifying.",
  );
}
