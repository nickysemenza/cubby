import type { ActorContext } from "@cubby/schemas/context";
import type { sessionMailClassificationInput } from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, isTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { email, run } from "~/server/db/schema";
import { writeEmailStateWhere } from "~/server/domains/email/repo/email-state-mutations";
import { gmailProviderForUser } from "~/server/domains/purchase-import/repo/gmail/provider";
import { exactMemberEmail } from "~/server/domains/purchase-import/repo/gmail/real-time";
import {
  classificationPending,
  hasMailClassificationWork,
  heldByActiveImport,
  ownedPendingMail,
} from "~/server/domains/purchase-import/repo/gmail/session-classification-read";
import { newestUnresolvedOutcome } from "~/server/domains/purchase-import/repo/mail-import-run";
import { ingestGmailMessages } from "~/server/domains/purchase-import/service/gmail/ingest";
import { uncertainMailAsk } from "~/server/domains/purchase-import/service/gmail/uncertain-mail";
import { verifyMemberSessionRun } from "~/server/domains/run/repo/member-session";
import {
  insertOperation,
  readOperation,
} from "~/server/domains/run/repo/run-operation";
import { sessionReceiptRun } from "~/server/domains/run/repo/session-operation";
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
  if (actor.runId)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Classification requires your own Member session.",
    );
  const q = getDb(db);
  const runId = input.run
    ? await (async () => {
        const id = await resolveOrThrow(db, "run", input.run!);
        await verifyMemberSessionRun(db, actor, id);
        return id;
      })()
    : await sessionReceiptRun(db, actor);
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
  const [candidate] = await ownedPendingMail(
    db,
    actor,
    and(classificationPending(), eq(email.shortcode, input.id)),
  ).limit(1);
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
  const { email: source } = await exactMemberEmail(db, candidate, actor);
  const provider = await gmailProviderForUser(
    db,
    actor.userId,
    source.mailboxId,
  );
  await ingestGmailMessages(db, provider, {
    ledgerPartyId: source.ledgerPartyId,
    mailboxId: source.mailboxId,
    messageIds: [source.messageId],
    sessionClassification: {
      runId,
      checksum: input.checksum,
      decision: {
        classification: input.classification,
        stage: "model",
        reason: input.reason,
      },
      publish: async (tx, current) => {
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
  const receipt = await readOperation(q, key);
  if (
    receipt?.state === "completed" &&
    receipt.inputFingerprint === fingerprint
  ) {
    return output;
  }
  throw createAppError(
    "MAIL_EVIDENCE_STALE",
    "Gmail no longer exposes the original, or its Email changed before publication. Read it again before classifying.",
  );
}
