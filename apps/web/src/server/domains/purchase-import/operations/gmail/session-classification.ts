import type { ActorContext } from "@cubby/schemas/context";
import { emailShortcode, ledgerPartyId } from "@cubby/schemas/identifiers";
import type {
  mailClassificationQueueInput,
  mailClassificationQueueOut,
  sessionMailClassificationInput,
} from "@cubby/schemas/mailbox-research";
import { ACTIVE_RUN_STATUSES } from "@cubby/shared/client-constants";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, isTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { account, email, ledgerParty, run } from "~/server/db/schema";
import { emailAcceptedAssociationSql } from "~/server/domains/email/repo/email";
import { emailMemberClassificationSql } from "~/server/domains/email/repo/email-sql";
import { writeEmailStateWhere } from "~/server/domains/email/repo/email-state-mutations";
import { gmailProviderForUser } from "~/server/domains/purchase-import/repo/gmail/provider";
import { exactMemberEmail } from "~/server/domains/purchase-import/repo/gmail/real-time";
import { newestUnresolvedOutcome } from "~/server/domains/purchase-import/repo/mail-import-run";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/server/domains/purchase-import/repo/mail-source-identity";
import { ingestGmailMessages } from "~/server/domains/purchase-import/service/gmail/ingest";
import { uncertainMailAsk } from "~/server/domains/purchase-import/service/gmail/uncertain-mail";
import { assertMemberSessionAssignment } from "~/server/domains/run/repo/member-session";
import {
  insertOperation,
  readOperation,
} from "~/server/domains/run/repo/run-operation";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { retireObsoleteAsks } from "~/server/kernel/api";

const classificationPending = () => sql`
  ${email.provider} = 'gmail' AND ${notDeleted(email)}
  AND ${email.status} NOT IN (${"deleted"}, ${"excluded"}, ${"researching"})
  AND (${email.classification} IS NULL OR ${email.classification} = ${"uncertain"})
  AND ${email.classificationStage} IS DISTINCT FROM ${"resolution"}
  AND ${email.classificationVersion} IS DISTINCT FROM ${HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION}
  AND (${emailMemberClassificationSql()}) IS NULL`;

const heldByActiveImport = () => sql`EXISTS (
    SELECT 1 FROM "Run" holder WHERE holder.id = ${email.runId}
      AND holder.purpose <> ${"mail_discovery"} AND ${notDeleted("holder")}
      AND holder."retiredAt" IS NULL
      AND holder.status IN (${sql.join(
        ACTIVE_RUN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
  )`;

const classificationAssignable = () =>
  and(
    classificationPending(),
    sql`NOT ${heldByActiveImport()}`,
    sql`NOT ${emailAcceptedAssociationSql()}`,
  );

function ownedPendingMail(db: Database, actor: ActorContext) {
  return getDb(db)
    .select({
      id: email.shortcode,
      mailboxId: email.mailboxId,
      messageId: email.messageId,
      classification: email.classification,
      held: sql<boolean>`${heldByActiveImport()}`,
    })
    .from(email)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, email.ledgerPartyId),
        eq(ledgerParty.userId, actor.userId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .innerJoin(
      account,
      and(
        eq(account.userId, actor.userId),
        eq(account.providerId, "google"),
        eq(account.accountId, email.mailboxId),
      ),
    );
}

export async function mailClassificationQueue(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof mailClassificationQueueInput>,
): Promise<z.output<typeof mailClassificationQueueOut>> {
  const rows = await ownedPendingMail(db, actor)
    .where(
      and(
        classificationAssignable(),
        input.cursor ? gt(email.shortcode, input.cursor) : undefined,
      ),
    )
    .orderBy(email.shortcode)
    .limit(input.pageSize + 1);
  return {
    items: rows.slice(0, input.pageSize).map((row) => ({
      mailboxId: row.mailboxId,
      messageId: row.messageId,
      id: emailShortcode.parse(row.id),
      classification:
        row.classification === "uncertain" ? row.classification : null,
    })),
    nextCursor:
      rows.length > input.pageSize
        ? emailShortcode.parse(rows[input.pageSize - 1]?.id)
        : null,
  };
}

export async function hasMailClassificationWork(
  db: Database,
  actor: ActorContext,
  record: string,
  partyId: string,
) {
  if (!emailShortcode.safeParse(record).success) return false;
  const [row] = await ownedPendingMail(db, actor)
    .where(
      and(
        classificationAssignable(),
        eq(email.shortcode, record),
        eq(email.ledgerPartyId, ledgerPartyId.parse(partyId)),
      ),
    )
    .limit(1);
  return !!row;
}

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
  const q = getDb(db);
  const runId = await resolveOrThrow(db, "run", input.run);
  const [session] = await q
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        eq(run.id, runId),
        eq(run.actorUserId, actor.userId),
        eq(run.purpose, "member_session"),
        isNull(run.retiredAt),
        notDeleted(run),
      ),
    );
  if (!session || actor.runId)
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
  const [candidate] = await ownedPendingMail(db, actor)
    .where(and(classificationPending(), eq(email.shortcode, input.id)))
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
  const { email: source } = await exactMemberEmail(db, candidate, actor);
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
  if (result.saved.length || result.unrelated.length) return output;
  if ((await readOperation(q, key))?.inputFingerprint === fingerprint)
    return output;
  throw createAppError(
    "MAIL_EVIDENCE_STALE",
    "Gmail no longer exposes the original, or its Email changed before publication. Read it again before classifying.",
  );
}
