import { emailImportAttempts } from "@cubby/schemas/email-fields";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { agentFailureCode } from "@cubby/schemas/purchase-agent-services";
import {
  MAIL_RUN_ROSTER_LIMIT,
  mailResearchRunInput,
  runInputsErased,
  runTargetOutcomeReceipt,
} from "@cubby/schemas/run-fields";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import {
  and,
  eq,
  inArray,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { runPassWorking } from "~/domains/run/server/repo/run-execution";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { requested } from "~/server/db/helpers/requested";
import {
  repositoryQueries,
  type RepositoryQueryInput,
  type RepositoryQueryClient as DrizzleClient,
  type RepositoryQueryTransaction as DrizzleTransaction,
} from "~/server/db/repository-access.boundary";
import { runOperation } from "~/server/db/retained-tables";
import { email as emailTable, run } from "~/server/db/retained-tables";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";

/**
 * Mail import Runs one Email may enter at one evidence revision. Every
 * admission counts (fresh, transfer); a transient end refunds its admission and
 * spends one of {@link MAIL_TRANSIENT_RETRIES_PER_REVISION} instead, so a
 * coordinator failing before it claims anything cannot readmit the same
 * evidence forever, yet an outage does not strand the Email `unsettled`.
 * The revision is what the readmission guard compares: the checksum, plus the
 * Run's `evidenceRevision` (sender mapping, accepted-order fingerprint or
 * retained-source revision) when a recheck admitted it. A new revision
 * restarts the count.
 */
export const MAIL_IMPORT_ATTEMPTS_PER_REVISION = 2;

const ATTEMPT = emailImportAttempts.keyof().enum;

/** The attempt key of an Email at its current checksum under one Run's revision. */
const revisionKeySql = (evidenceRevision?: string) =>
  evidenceRevision
    ? sql`${emailTable.checksum} || ${`:${evidenceRevision}`}::text`
    : sql`${emailTable.checksum}`;

/**
 * Retries one Email may take at one revision after transient coordinator
 * ends (a lost connection, a busy write gate, a runner crash). They reach no
 * verdict on the Email, so they do not spend `count`; this bound alone keeps
 * a coordinator that keeps failing transiently from retrying forever.
 */
export const MAIL_TRANSIENT_RETRIES_PER_REVISION = 3;

/** Backoff before the nth transient retry starts: 1, 4, then 16 minutes. */
export const transientRetryDelaySeconds = (retry: number) =>
  60 * 4 ** Math.min(Math.max(retry - 1, 0), 2);

/** One more admission of the Email under the admitting Run's revision. */
export const countImportAttempt = (evidenceRevision?: string) => {
  const key = revisionKeySql(evidenceRevision);
  return sql`CASE WHEN ${emailTable.importAttempts}->>${ATTEMPT.revision}::text = ${key}
  THEN ${emailTable.importAttempts} || jsonb_build_object(${ATTEMPT.revision}::text, ${key}, ${ATTEMPT.count}::text, coalesce((${emailTable.importAttempts}->>${ATTEMPT.count}::text)::int, 0) + 1)
  ELSE jsonb_build_object(${ATTEMPT.revision}::text, ${key}, ${ATTEMPT.count}::text, 1) END`;
};

const transientRetriesSql = sql`coalesce((${emailTable.importAttempts}->>${ATTEMPT.transient}::text)::int, 0)`;

/** One more transient retry at the admitting Run's revision; `count` stays. */
const transientImportRetry = (evidenceRevision?: string) => {
  const key = revisionKeySql(evidenceRevision);
  return sql`CASE WHEN ${emailTable.importAttempts}->>${ATTEMPT.revision}::text = ${key}
  THEN ${emailTable.importAttempts} || jsonb_build_object(${ATTEMPT.transient}::text, ${transientRetriesSql} + 1)
  ELSE jsonb_build_object(${ATTEMPT.revision}::text, ${key}, ${ATTEMPT.count}::text, 1, ${ATTEMPT.transient}::text, 1) END`;
};

/**
 * A transient end refunds the admission it spent and counts one transient
 * retry instead, so the Email's next admission (a successor or discovery)
 * attempts the same revision without exhausting it.
 */
const refundTransientImportAttempt = sql`CASE WHEN ${emailTable.importAttempts} IS NULL THEN NULL
  ELSE ${emailTable.importAttempts} || jsonb_build_object(
    ${ATTEMPT.count}::text, greatest(coalesce((${emailTable.importAttempts}->>${ATTEMPT.count}::text)::int, 0) - 1, 0),
    ${ATTEMPT.transient}::text, ${transientRetriesSql} + 1) END`;

/** Unattended admission of the unchanged checksum used every attempt. */
export const importAttemptsExhaustedSql = sql`coalesce(${emailTable.importAttempts}->>${ATTEMPT.revision}::text = ${emailTable.checksum}
  AND ((${emailTable.importAttempts}->>${ATTEMPT.count}::text)::int >= ${MAIL_IMPORT_ATTEMPTS_PER_REVISION}
    OR ${transientRetriesSql} >= ${MAIL_TRANSIENT_RETRIES_PER_REVISION}), false)`;

const atRevision = (
  email: Pick<typeof emailTable.$inferSelect, "checksum" | "importAttempts">,
  evidenceRevision?: string,
) =>
  email.importAttempts?.revision ===
  (evidenceRevision ? `${email.checksum}:${evidenceRevision}` : email.checksum);

/** The Email used every attempt at this revision (none: plain admission). */
export const importAttemptsExhausted = (
  email: Pick<typeof emailTable.$inferSelect, "checksum" | "importAttempts">,
  evidenceRevision?: string,
) =>
  atRevision(email, evidenceRevision) &&
  (email.importAttempts!.count >= MAIL_IMPORT_ATTEMPTS_PER_REVISION ||
    (email.importAttempts!.transient ?? 0) >=
      MAIL_TRANSIENT_RETRIES_PER_REVISION);

/** Transient retries the Email already took at this revision. */
export const transientImportRetries = (
  email: Pick<typeof emailTable.$inferSelect, "checksum" | "importAttempts">,
  evidenceRevision?: string,
) =>
  atRevision(email, evidenceRevision)
    ? (email.importAttempts!.transient ?? 0)
    : 0;

/**
 * Failure text of a fault a later attempt can outlive, raised by Cubby's own
 * writes rather than the coordinator's provider: a busy or lapsed household
 * write, a write whose outcome the database could not confirm, and a lost,
 * expired or lock-bound database session. Matched case-insensitively by
 * JavaScript and by PostgreSQL (`~*`) alike.
 */
const TRANSIENT_FAILURE_DETAIL =
  "HouseholdWriteBusyError|QueuedHouseholdGateBusyError|Cubby is applying other changes|ClaimLapsedError|DATABASE_WRITE_(BUSY|OUTCOME_UNCERTAIN|BUDGET_EXCEEDED)|(SQLSTATE|code)[^A-Za-z0-9]{0,3}(08[0-9A-Z]{3}|25P0[34]|40P01|55P03|57P01)|terminating connection|Connection terminated|transaction timeout|lock timeout|deadlock detected";
const transientFailureDetail = new RegExp(TRANSIENT_FAILURE_DETAIL, "iu");

/** A coordinator that exhausted its runner retries ended without any outcome. */
const RUNNER_CRASH_FAILURE = "job_failed";

/**
 * A failed Mail import whose failure a later attempt can outlive: the
 * coordinator's own transient settlement, a runner crash that ended it
 * without an outcome, or a failure detail naming a transient write fault.
 * A member's abort never is.
 */
export function mailRunEndedTransiently(ended: {
  status: string;
  failureCode: string | null;
  dispatchError: string | null;
}): boolean {
  return (
    ended.status === "failed" &&
    (ended.failureCode === agentFailureCode.enum.agent_transient ||
      ended.failureCode === RUNNER_CRASH_FAILURE ||
      (ended.failureCode !== agentFailureCode.enum.agent_aborted &&
        transientFailureDetail.test(ended.dispatchError ?? "")))
  );
}

/** {@link mailRunEndedTransiently} over the `Run` row in scope. */
const mailRunEndedTransientlySql = sql`(${run.status} = ${"failed"} AND (
  ${run.failureCode} IN (${agentFailureCode.enum.agent_transient}, ${RUNNER_CRASH_FAILURE})
  OR (${run.failureCode} IS DISTINCT FROM ${agentFailureCode.enum.agent_aborted}
    AND coalesce(${run.dispatchError}, '') ~* ${TRANSIENT_FAILURE_DETAIL})))`;

/**
 * Automatic admission keeps one order's Emails in one Mail import. Emails are
 * grouped by shared order keys, transitively, so each group is admitted into
 * one Run. A group with any order key a live Mail import already researches
 * waits whole for that Run to end, so no Email of that order is split from
 * it. Groups keep first-appearance order.
 */
export function orderKeyAdmissionGroups<Row extends { id: string }>(
  rows: readonly Row[],
  keysOf: (row: Row) => readonly string[],
  heldKeys: ReadonlySet<string>,
): { deferred: Row[]; groups: Row[][] } {
  const parent = rows.map((_, index) => index);
  const root = (index: number): number => {
    while (parent[index] !== index)
      index = parent[index] = parent[parent[index]!]!;
    return index;
  };
  const owner = new Map<string, number>();
  rows.forEach((row, index) => {
    for (const key of keysOf(row)) {
      const first = owner.get(key);
      if (first === undefined) owner.set(key, index);
      else parent[root(index)] = root(first);
    }
  });
  const held = new Set<number>();
  rows.forEach((row, index) => {
    if (keysOf(row).some((key) => heldKeys.has(key))) held.add(root(index));
  });
  const deferred: Row[] = [];
  const groups = new Map<number, Row[]>();
  rows.forEach((row, index) => {
    const group = root(index);
    if (held.has(group)) deferred.push(row);
    else groups.set(group, [...(groups.get(group) ?? []), row]);
  });
  return { deferred, groups: [...groups.values()] };
}

export const MAIL_SOURCE_TRANSFER_OPERATION = "mail_source_transfer";

export const CLASSIFICATION_RUN_PURPOSES: readonly (typeof run.$inferSelect.purpose)[] =
  ["mail_discovery", "mail_reclassify", "ai_refresh"];

/** Classification stamps and ended Runs without an in-flight executor hold nothing. */
export const mailHolderColumns = {
  shortcode: run.shortcode,
  status: run.status,
  retiredAt: run.retiredAt,
  deletedAt: run.deletedAt,
  live: sql<boolean>`(${and(
    isNull(run.retiredAt),
    isNull(run.deletedAt),
    notInArray(run.purpose, [...CLASSIFICATION_RUN_PURPOSES]),
    or(
      notInArray(run.status, [...ENDED_RUN_STATUSES]),
      runPassWorking(sql`${run.id}`),
    ),
  )})`,
};

export const mailHolderOut = (
  holder:
    | { shortcode: string; status: string; live: boolean }
    | null
    | undefined,
) => (holder?.live ? { run: holder.shortcode, status: holder.status } : null);
export const mailSourceTransferReceipt = z.strictObject({
  toRunId: runEntityId,
  sources: mailResearchRunInput.shape.sources,
});

/**
 * A completed transfer ends this Run's responsibility while retaining its
 * original roster: each transferred source's checksum and destination Run.
 */
export async function readMailSourceTransfersForRuns(
  client: DrizzleClient | DrizzleTransaction,
  runIds: readonly RunId[],
): Promise<Map<RunId, Map<string, { checksum: string; toRunId: RunId }>>> {
  const byRun = new Map<
    RunId,
    Map<string, { checksum: string; toRunId: RunId }>
  >();
  if (!runIds.length) return byRun;
  const rows = await client
    .select({ runId: runOperation.runId, result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        inArray(runOperation.runId, [...runIds]),
        eq(runOperation.kind, MAIL_SOURCE_TRANSFER_OPERATION),
        eq(runOperation.state, "completed"),
      ),
    );
  for (const row of rows) {
    const receipt = mailSourceTransferReceipt.parse(row.result);
    let map = byRun.get(row.runId);
    if (!map) {
      map = new Map();
      byRun.set(row.runId, map);
    }
    for (const source of receipt.sources) {
      map.set(source.orderMailId, {
        checksum: source.checksum,
        toRunId: receipt.toRunId,
      });
    }
  }
  return byRun;
}

export async function readMailSourceTransfers(
  client: DrizzleClient | DrizzleTransaction,
  runId: RunId,
): Promise<Map<string, { checksum: string; toRunId: RunId }>> {
  return (
    (await readMailSourceTransfersForRuns(client, [runId])).get(runId) ??
    new Map()
  );
}

/**
 * The admitted source roster is Run input: admission freezes it and a
 * supporting admission only appends. Current Email status only describes
 * each source's outcome.
 */
export async function readMailRunSources(
  client: DrizzleClient | DrizzleTransaction,
  runId: RunId,
  omitMissing = false,
) {
  return (await readMailRunRoster(client, runId, omitMissing)) ?? [];
}

export const researchingMailSource = (
  source: Awaited<ReturnType<typeof readMailRunSources>>[number],
) =>
  source.owned &&
  source.unchanged &&
  !source.email.deletedAt &&
  source.email.status === "researching";

export async function readMailRunRostersForRuns(
  client: DrizzleClient | DrizzleTransaction,
  runIds: readonly RunId[],
  omitMissing = false,
) {
  const rosters = new Map<
    RunId,
    ReturnType<typeof projectMailRunRoster<typeof emailTable.$inferSelect>>
  >();
  if (!runIds.length) return rosters;
  const owners = await client
    .select({
      id: run.id,
      input: run.input,
      purpose: run.purpose,
      retirementReason: run.retirementReason,
    })
    .from(run)
    .where(inArray(run.id, [...runIds]));
  const frozenByRun = new Map<
    RunId,
    readonly { orderMailId: string; checksum: string }[]
  >();
  const allOrderMailIds = new Set<string>();
  for (const owner of owners) {
    if (owner.purpose !== "mail_import") continue;
    const sources = parseFrozenMailRunSources(owner);
    frozenByRun.set(owner.id, sources);
    for (const source of sources) allOrderMailIds.add(source.orderMailId);
  }
  const messages = allOrderMailIds.size
    ? await client
        .select()
        .from(emailTable)
        .where(
          requested(
            [...allOrderMailIds].map((id) => ({
              entity: "orderMail",
              id,
            })),
          ).match({ entity: "orderMail", id: sql`${emailTable.orderMailId}` }),
        )
    : [];
  for (const [id, frozen] of frozenByRun) {
    rosters.set(
      id,
      frozen.length
        ? projectMailRunRoster(frozen, messages, id, omitMissing)
        : [],
    );
  }
  return rosters;
}

/** A Mail import Run's admitted sources (empty once erased); null for any other Run. */
export async function readMailRunRoster(
  client: DrizzleClient | DrizzleTransaction,
  runId: RunId,
  omitMissing = false,
) {
  return (
    (await readMailRunRostersForRuns(client, [runId], omitMissing)).get(
      runId,
    ) ?? null
  );
}

function parseFrozenMailRunSources(owner: {
  input: unknown;
  retirementReason: string | null;
}) {
  // Erased runs and legacy pre-frozen-roster mail_import rows have null input.
  if (owner.input === null || runInputsErased(owner.retirementReason))
    return [];
  return mailResearchRunInput.parse(owner.input).sources;
}

async function frozenMailRunSources(
  client: DrizzleClient | DrizzleTransaction,
  runId: RunId,
) {
  const [owner] = await client
    .select({
      input: run.input,
      purpose: run.purpose,
      retirementReason: run.retirementReason,
    })
    .from(run)
    .where(eq(run.id, runId));
  if (owner?.purpose !== "mail_import") return null;
  return parseFrozenMailRunSources(owner);
}

function projectMailRunRoster<
  Email extends Pick<
    typeof emailTable.$inferSelect,
    "orderMailId" | "runId" | "checksum"
  >,
>(
  frozen: readonly { orderMailId: string; checksum: string }[],
  messages: readonly Email[],
  runId: RunId,
  omitMissing = false,
) {
  const byOrderMailId = new Map(
    messages.map((email) => [email.orderMailId, email]),
  );
  return frozen.flatMap((source, position) => {
    const email = byOrderMailId.get(source.orderMailId);
    if (!email) {
      if (omitMissing) return [];
      throw new Error("An admitted Email is missing its durable identity.");
    }
    return [
      {
        ...source,
        position,
        email,
        owned: email.runId === runId,
        unchanged: email.checksum === source.checksum,
      },
    ];
  });
}

/** Membership checks need frozen identity and revision, never the Email payload. */
async function readMailRunMembershipProjection(
  client: DrizzleClient | DrizzleTransaction,
  runId: RunId,
) {
  const frozen = await frozenMailRunSources(client, runId);
  if (frozen === null) return null;
  if (frozen.length === 0) return [];
  const messages = await client
    .select({
      id: emailTable.id,
      orderMailId: emailTable.orderMailId,
      runId: emailTable.runId,
      checksum: emailTable.checksum,
      mailboxId: emailTable.mailboxId,
      ledgerPartyId: emailTable.ledgerPartyId,
    })
    .from(emailTable)
    .where(
      requested(
        frozen.map((source) => ({
          entity: "orderMail",
          id: source.orderMailId,
        })),
      ).match({ entity: "orderMail", id: sql`${emailTable.orderMailId}` }),
    );
  return projectMailRunRoster(frozen, messages, runId);
}

export async function assertMailRunMembership(
  client: DrizzleClient | DrizzleTransaction,
  runId: RunId,
  orderMailId: string,
) {
  const source = (await readMailRunMembershipProjection(client, runId))?.find(
    (item) => item.orderMailId === orderMailId,
  );
  if (!source?.owned)
    throw new Error(
      "This Mail import Run did not admit that Email; resolve only its own messages.",
    );
  if (!source.unchanged)
    throw new Error(
      "Admitted Email evidence changed; reconcile it before importing.",
    );
  return source;
}

/**
 * Reading is not writing: under a Mail import Run, Pi may read its member's
 * retained originals from any mailbox the Run admitted, while every mutation
 * still requires roster membership.
 */
export async function assertMailRunReadAuthority(
  client: DrizzleClient | DrizzleTransaction,
  runId: RunId,
  mail: Pick<RetainedMail, "id" | "ledgerPartyId" | "mailboxId">,
) {
  const sources = (await readMailRunMembershipProjection(client, runId)) ?? [];
  const admitted = sources.find((source) => source.orderMailId === mail.id);
  if (admitted?.owned) return { admitted: true };
  const [owner] = await client
    .select({ ledgerPartyId: run.ledgerPartyId })
    .from(run)
    .where(eq(run.id, runId));
  if (
    owner?.ledgerPartyId !== mail.ledgerPartyId ||
    !sources.some((source) => source.email.mailboxId === mail.mailboxId)
  )
    throw new Error(
      "This Mail import Run reads only its member's Emails from the mailboxes it admitted.",
    );
  return { admitted: false };
}

/**
 * Append one supporting original to a running Mail import Run's roster. The
 * caller has already established same-purchase identity and recipient
 * attribution; this enforces ownership, current evidence and the roster bound.
 */
export async function admitSupportingMailSource(
  // Row locks below need the caller's transaction.
  db: RepositoryQueryInput,
  runId: RunId,
  mail: Pick<
    RetainedMail,
    | "id"
    | "ledgerPartyId"
    | "provider"
    | "mailboxId"
    | "messageId"
    | "rawChecksum"
  >,
) {
  const tx = repositoryQueries(db);
  const [owner] = await tx
    .select()
    .from(run)
    .where(eq(run.id, runId))
    .for("update");
  if (
    owner?.purpose !== "mail_import" ||
    owner.deletedAt ||
    owner.ledgerPartyId !== mail.ledgerPartyId
  )
    throw new Error("Only a Mail import Run of this member admits Email.");
  // A member can pause, stop or retire the Run while its coordinator is mid-turn.
  if (owner.status !== "running" || owner.retiredAt)
    throw createAppError(
      "MAIL_SOURCE_ADMISSION_REFUSED",
      `Run ${owner.shortcode} is ${owner.retiredAt ? "retired" : owner.status.replaceAll("_", " ")}; only a running Mail import admits another Email. Stop this turn; the Run's controls resume it.`,
    );
  const roster = mailResearchRunInput.parse(owner.input);
  if (roster.receiptRepair)
    throw createAppError(
      "MAIL_SOURCE_ADMISSION_REFUSED",
      "This Mail Run admits only the receipt its investigation selected.",
    );
  if (roster.sources.some((source) => source.orderMailId === mail.id)) {
    await assertMailRunMembership(tx, runId, mail.id);
    return;
  }
  // Targets fill at most 50 slots, so a full batch still admits the originals
  // its notices need; reaching the backstop means the coordinator is looping.
  if (roster.sources.length >= MAIL_RUN_ROSTER_LIMIT)
    throw createAppError(
      "MAIL_SOURCE_ADMISSION_REFUSED",
      `This Mail import Run already holds ${MAIL_RUN_ROSTER_LIMIT} Emails; resolve the current Email unresolved naming the supporting original.`,
    );
  const [message] = await tx
    .select()
    .from(emailTable)
    .where(
      and(
        eq(emailTable.ledgerPartyId, mail.ledgerPartyId),
        eq(emailTable.provider, mail.provider),
        eq(emailTable.mailboxId, mail.mailboxId),
        eq(emailTable.messageId, mail.messageId),
        eq(emailTable.orderMailId, mail.id),
      ),
    )
    .for("update");
  if (
    !message ||
    message.deletedAt ||
    message.checksum !== mail.rawChecksum ||
    message.classification !== "related" ||
    message.contentClearedAt
  )
    throw createAppError(
      "MAIL_SOURCE_ADMISSION_REFUSED",
      `A supporting original must be an unchanged, related Email with retained content; ${mail.messageId} is ${message ? `${message.deletedAt ? "deleted" : `classified ${message.classification ?? "unclassified"}`}${message.checksum === mail.rawChecksum ? "" : ", changed since read"}${message.contentClearedAt ? ", content cleared" : ""}` : "not a retained Email"}.`,
    );
  if (message.runId) {
    const [holder] = await tx
      .select({ ...mailHolderColumns, ledgerPartyId: run.ledgerPartyId })
      .from(run)
      .where(eq(run.id, runEntityId.parse(message.runId)));
    // Name the holder and the way forward: a coordinator that only hears
    // "refused" escalated to the paid model over an Email it could link.
    if (holder?.live && holder.ledgerPartyId === message.ledgerPartyId)
      throw createAppError(
        "MAIL_SOURCE_HELD_BY_RUN",
        `Another Mail import Run holds ${message.shortcode} (${holder.shortcode}, ${holder.status}); it stays with that Run until that Run settles it or a member resumes or retries it. Settle the current Email without it: link a lifecycle notice to the Purchase it names, or resolve it unresolved naming ${message.shortcode}. Escalating does not change this.`,
      );
    if (holder && !holder.retiredAt && !holder.deletedAt)
      throw createAppError(
        "MAIL_SOURCE_ADMISSION_REFUSED",
        `Email ${message.shortcode} retains a previous Run assignment. Use the member's import or review flow to check and transfer that source.`,
      );
  }
  if (!["pending", "unsettled"].includes(message.status))
    throw createAppError(
      "MAIL_SOURCE_ADMISSION_REFUSED",
      `A supporting original must be an Email no import has settled; ${message.shortcode} is ${message.status}.`,
    );
  await tx
    .update(run)
    .set({
      input: mailResearchRunInput.parse({
        ...roster,
        sources: [
          ...roster.sources,
          { orderMailId: mail.id, checksum: mail.rawChecksum },
        ],
      }),
      updatedAt: new Date(),
    })
    .where(eq(run.id, runId));
  await tx
    .update(emailTable)
    .set({
      runId,
      status: "researching",
      importAttempts: countImportAttempt(roster.evidenceRevision),
      updatedAt: new Date(),
    })
    .where(eq(emailTable.id, message.id));
  await recordChange(db, { kind: "source", categories: ["email"] });
}

/**
 * An explicit member restart transfers the frozen roster's sources the Run
 * still holds, never discovery's pending queue. A source a failed Run already
 * returned to discovery (or another Run since admitted) stays where it is, and
 * the successor's roster drops it.
 */
export async function transferMailRunSources(
  tx: DrizzleTransaction,
  fromRunId: RunId,
  toRunId: RunId,
  selected?: readonly string[],
  /** Evidence recovery alone may transfer an explicitly revalidated new checksum. */
  revisedSources?: ReadonlyMap<string, string>,
  /** A transient retry spends a transient retry, not an admission. */
  options?: { transient?: boolean; exactAdmission?: boolean },
) {
  const sources = (await readMailRunSources(tx, fromRunId)).filter(
    (source) =>
      source.owned && (!selected || selected.includes(source.orderMailId)),
  );
  if (!sources.length)
    throw new Error(
      "This Run no longer holds any of those Emails; Mail discovery or another Run has them.",
    );
  if (
    sources.some(
      (source) =>
        !source.unchanged &&
        (source.email.status !== "pending" ||
          revisedSources?.get(source.orderMailId) !== source.email.checksum),
    )
  )
    throw new Error(
      "Mail restart evidence changed; reconcile the original Run.",
    );
  const [successor] = await tx
    .select({ input: run.input })
    .from(run)
    .where(eq(run.id, toRunId));
  const roster = mailResearchRunInput.parse(successor?.input);
  const assigned = await tx
    .update(emailTable)
    .set({
      runId: toRunId,
      status: "researching",
      // The successor attempts the revision its own input names.
      importAttempts: options?.transient
        ? transientImportRetry(roster.evidenceRevision)
        : countImportAttempt(roster.evidenceRevision),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(emailTable.runId, fromRunId),
        requested(
          sources.map((source) => ({ entity: "email", id: source.email.id })),
        ).match({ entity: "email", id: sql`${emailTable.id}` }),
      ),
    )
    .returning({ id: emailTable.id });
  if (
    assigned.length !== sources.length ||
    (options?.exactAdmission && assigned.length !== selected?.length)
  )
    throw new Error("Mail successor ownership transfer is incomplete.");
  // Admission already froze the complete successor roster, which can include
  // originals from other holders. Only restart/retry trims a copied roster.
  if (!options?.exactAdmission)
    await tx
      .update(run)
      .set({
        input: mailResearchRunInput.parse({
          ...roster,
          sources: roster.sources.filter((source) =>
            sources.some((held) => held.orderMailId === source.orderMailId),
          ),
        }),
        updatedAt: new Date(),
      })
      .where(eq(run.id, toRunId));
  await recordChange(tx, { kind: "source", categories: ["email"] });
}

/**
 * Release a Run's own targetless hold or transient retry within its admission
 * budget. A Run that ended transiently (see {@link mailRunEndedTransiently})
 * also releases the unsettled Emails it never judged: nothing about them
 * failed, and a recheck Run's Emails still wait for their next revision.
 */
export async function releaseRetryableMailRunWaits(
  tx: DrizzleTransaction,
  runId: RunId,
) {
  const [ended] = await tx
    .select({
      status: run.status,
      failureCode: run.failureCode,
      dispatchError: run.dispatchError,
      input: run.input,
    })
    .from(run)
    .where(eq(run.id, runId));
  const endedTransiently = !!ended && mailRunEndedTransiently(ended);
  const unjudgedReleasable =
    endedTransiently &&
    mailResearchRunInput.safeParse(ended.input).data?.evidenceRevision ===
      undefined;
  const judgment = sql`(
    SELECT receipt.result #> '{mailOutcome,judgment}'
    FROM "RunOperation" receipt
    WHERE receipt."runId" = ${runId}::uuid AND receipt.kind = ${"target_outcome"}
      AND receipt.state = ${"completed"}
      AND receipt."targetEntityId" = ${emailTable.id}
      AND receipt.result #>> '{mailOutcome,checksum}' = ${emailTable.checksum}
    ORDER BY receipt."completedAt" DESC NULLS LAST, receipt.id DESC LIMIT 1
  )`;
  // A transient end (the Run's or the Email's own judgment) spends a
  // transient retry instead of an admission; any other wait keeps the budget.
  const transientRelease = sql`(${endedTransiently} OR (${judgment})->>'category' = ${"transient_failure"})`;
  const released = await tx
    .update(emailTable)
    .set({
      runId: null,
      status: "pending",
      importAttempts: sql`CASE WHEN ${transientRelease} THEN ${refundTransientImportAttempt} ELSE ${emailTable.importAttempts} END`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(emailTable.runId, runId),
        eq(emailTable.status, "unsettled"),
        notDeleted(emailTable),
        sql`(CASE WHEN ${transientRelease}
          THEN ${transientRetriesSql} < ${MAIL_TRANSIENT_RETRIES_PER_REVISION}
          ELSE NOT ${importAttemptsExhaustedSql} END)`,
        sql`EXISTS (SELECT 1 FROM (SELECT ${judgment} AS value) latest
        WHERE latest.value->>'category' = ${"transient_failure"}
          OR (latest.value->>'category' = ${"source_held"}
            AND latest.value->>'waitingOn' IS NULL)
          OR (${unjudgedReleasable} AND latest.value IS NULL))`,
      ),
    )
    .returning({ id: emailTable.id });
  // A retry of the same roster must not replay the ended Run's admission key.
  if (released.length)
    await tx.update(run).set({ clientKey: null }).where(eq(run.id, runId));
  return released;
}

/** Restore the status from this Run's exact outcome before releasing its remaining work. */
async function restoreMailOutcomeStatuses(
  tx: DrizzleTransaction,
  runId: RunId,
) {
  return (
    await tx.execute<{ id: typeof emailTable.$inferSelect.id }>(sql`
    WITH latest AS (
      SELECT DISTINCT ON (e.id) e.id, outcome.result #>> '{target,state}' AS state
      FROM "Email" e
      JOIN "RunOperation" outcome ON outcome."runId" = e."runId"
        AND outcome.kind = ${"target_outcome"} AND outcome.state = ${"completed"}
        AND outcome."targetEntityKind" = ${"email"}
        AND outcome."targetEntityId" = e.id
        AND outcome.result #>> '{mailOutcome,checksum}' = e.checksum
      WHERE e."runId" = ${runId}::uuid AND e.status = ${"researching"} AND ${notDeleted("e")}
      ORDER BY e.id, outcome."completedAt" DESC NULLS LAST, outcome.id DESC
    )
    UPDATE "Email" e
    SET status = CASE WHEN latest.state = ${"completed"} THEN ${"completed"}::text ELSE ${"unsettled"}::text END,
      "updatedAt" = now()
    FROM latest WHERE e.id = latest.id AND latest.state IN (${"completed"}, ${"unresolved"})
    RETURNING e.id
  `)
  ).rows;
}

/**
 * A member's cancel stops the Run's work without handing it back to
 * discovery, which would readmit what the member stopped: its researching
 * Emails stay with it as `unsettled`, for its retry or restart, or a new
 * evidence revision.
 */
export async function holdCancelledMailRunSources(
  tx: DrizzleTransaction,
  runId: RunId,
) {
  const restored = await restoreMailOutcomeStatuses(tx, runId);
  const held = await tx
    .update(emailTable)
    .set({ status: "unsettled", updatedAt: new Date() })
    .where(
      and(eq(emailTable.runId, runId), eq(emailTable.status, "researching")),
    )
    .returning({ id: emailTable.id });
  if (restored.length || held.length)
    await recordChange(tx, { kind: "source", categories: ["email"] });
  return [...restored, ...held];
}

/**
 * A Mail import Run that fails or stops for review before
 * settling every Email returns the Emails no coordinator reached to Mail
 * discovery; nothing else would ever admit them again. An Email this Run or an
 * earlier failed Run already claimed, or whose checksum used every admission
 * attempt, stays with this Run as `unsettled`: a
 * message that keeps ending its import unsettled must not spend a coordinator
 * every discovery pass, and must not claim research nothing is doing. Only a
 * new evidence revision (`mail-import-run.ts`), a transient-failure retry or a
 * member's retry admits it again.
 */
export async function releaseUnsettledMailRunSources(
  tx: DrizzleTransaction,
  runId: RunId,
) {
  const restored = await restoreMailOutcomeStatuses(tx, runId);
  restored.push(...(await releaseRetryableMailRunWaits(tx, runId)));
  const held = (await readMailRunSources(tx, runId, true)).filter(
    (source) => source.owned && source.email.status === "researching",
  );
  // A changed or detached original can no longer join its frozen roster. The
  // ended Run retains that unresolved Email for inspection instead of working it.
  const detached = await tx
    .update(emailTable)
    .set({ status: "unsettled", updatedAt: new Date() })
    .where(
      and(
        eq(emailTable.runId, runId),
        eq(emailTable.status, "researching"),
        notDeleted(emailTable),
        held.length
          ? notInArray(
              emailTable.id,
              held.map(({ email }) => email.id),
            )
          : undefined,
      ),
    )
    .returning({ id: emailTable.id });
  restored.push(...detached);
  if (!held.length) return restored;
  const [current] = await tx
    .select({
      startedAt: run.startedAt,
      input: run.input,
      status: run.status,
      failureCode: run.failureCode,
      dispatchError: run.dispatchError,
    })
    .from(run)
    .where(eq(run.id, runId));
  if (!current) throw new Error("Mail import Run was not found");
  const evidenceRevision = mailResearchRunInput.safeParse(current.input).data
    ?.evidenceRevision;
  const earlierFailures = await tx
    .select({
      runId: runOperation.runId,
      kind: runOperation.kind,
      result: attemptEvidence,
    })
    .from(run)
    .innerJoin(runOperation, eq(runOperation.runId, run.id))
    .where(
      and(
        eq(run.purpose, "mail_import"),
        or(
          and(
            eq(run.status, "failed"),
            // Failures a Run reached on its own; a member's cancel is not an attempt.
            inArray(run.failureCode, [...agentFailureCode.options]),
          ),
          eq(run.status, "needs_review"),
        ),
        // A transient end is no verdict on the Email; its admission still counted.
        sql`NOT ${mailRunEndedTransientlySql}`,
        ne(run.id, runId),
        lt(run.startedAt, current.startedAt),
        eq(runOperation.state, "completed"),
        inArray(runOperation.kind, ["target_outcome", "claim_next_work"]),
        sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${run.input}->'sources') source
          WHERE source->>'orderMailId' = ANY(${textArrayParam(held.map((source) => source.orderMailId))}))`,
      ),
    )
    .orderBy(runOperation.startedAt, runOperation.id);
  // A roster is admission, not evidence that its coordinator reached an Email.
  // A later settled outcome supersedes that Run's claim or unresolved outcome.
  const attempts = new Map<
    string,
    { orderMailId: string; unsettled: boolean }
  >();
  for (const row of earlierFailures) {
    if (row.kind === "target_outcome") {
      const receipt = runTargetOutcomeReceipt.safeParse(row.result);
      if (!receipt.success) continue;
      for (const source of held)
        if (
          receipt.data.target.workKey === source.orderMailId ||
          (receipt.data.target.entityKind === "email" &&
            receipt.data.target.entityId === source.email.id)
        )
          attempts.set(`${row.runId}:${source.orderMailId}`, {
            orderMailId: source.orderMailId,
            unsettled: receipt.data.target.state !== "completed",
          });
    } else {
      const claim = claimedMail.safeParse(row.result);
      if (!claim.success) continue;
      for (const source of held)
        if (
          source.email.mailboxId === claim.data.email.mailboxId &&
          source.email.messageId === claim.data.email.messageId
        )
          attempts.set(`${row.runId}:${source.orderMailId}`, {
            orderMailId: source.orderMailId,
            unsettled: true,
          });
    }
  }
  // This Run's own claims count as attempts: its coordinator reached the
  // Email and ended without settling it. A transient end (a lost connection,
  // a busy write gate, a runner crash) reached no verdict on the Email, so it
  // returns to discovery while its admission count allows.
  const ownClaims = mailRunEndedTransiently(current)
    ? []
    : await tx
        .select({ result: attemptEvidence })
        .from(runOperation)
        .where(
          and(
            eq(runOperation.runId, runId),
            eq(runOperation.kind, "claim_next_work"),
            eq(runOperation.state, "completed"),
          ),
        );
  for (const row of ownClaims) {
    const claim = claimedMail.safeParse(row.result);
    if (!claim.success) continue;
    for (const source of held)
      if (
        source.email.mailboxId === claim.data.email.mailboxId &&
        source.email.messageId === claim.data.email.messageId
      )
        attempts.set(`${runId}:${source.orderMailId}`, {
          orderMailId: source.orderMailId,
          unsettled: true,
        });
  }
  const failedBefore = new Set(
    [...attempts.values()]
      .filter((attempt) => attempt.unsettled)
      .map((attempt) => attempt.orderMailId),
  );
  // An Email whose revision used every attempt also stays: returning it would
  // let discovery admit identical evidence again. A recheck Run's Emails were
  // unsettled before it, so they all stay for its next new revision.
  const transientEnd = mailRunEndedTransiently(current);
  const exhausted = new Set(
    held
      .filter(
        (source) =>
          evidenceRevision !== undefined ||
          (transientEnd
            ? transientImportRetries(source.email) >=
              MAIL_TRANSIENT_RETRIES_PER_REVISION
            : importAttemptsExhausted(source.email)),
      )
      .map((source) => source.orderMailId),
  );
  for (const orderMailId of exhausted) failedBefore.add(orderMailId);
  const kept = held.filter((source) => failedBefore.has(source.orderMailId));
  // Both transitions change the Email state owner’s inputs. Return every changed key to its caller.
  const settled = kept.length
    ? await tx
        .update(emailTable)
        .set({ status: "unsettled", updatedAt: new Date() })
        .where(
          and(
            eq(emailTable.runId, runId),
            eq(emailTable.status, "researching"),
            inArray(
              emailTable.id,
              kept.map((source) => source.email.id),
            ),
          ),
        )
        .returning({ id: emailTable.id })
    : [];
  const released = held.filter(
    (source) => !failedBefore.has(source.orderMailId),
  );
  if (!released.length) return [...restored, ...settled];
  // The admission replay key names this Run's source set; readmitting the same
  // released Emails would otherwise replay this ended Run instead of starting one.
  // The revision fence reads `input.evidenceRevision`, which stays.
  await tx.update(run).set({ clientKey: null }).where(eq(run.id, runId));
  const unassigned = await tx
    .update(emailTable)
    .set({
      runId: null,
      status: "pending",
      // A transient end reached no verdict: it spends a transient retry, not an admission.
      ...(transientEnd && { importAttempts: refundTransientImportAttempt }),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(emailTable.runId, runId),
        eq(emailTable.status, "researching"),
        inArray(
          emailTable.id,
          released.map((source) => source.email.id),
        ),
      ),
    )
    .returning({ id: emailTable.id });
  return [...restored, ...settled, ...unassigned];
}

/**
 * The claim identity or target outcome an attempt check reads. A claim's
 * stored result also carries the Email it handed the coordinator; replay
 * keeps that copy, but attempt counting never reads it.
 */
const attemptEvidence = sql<unknown>`CASE WHEN ${runOperation.kind} = ${"claim_next_work"}
  THEN jsonb_build_object(${"kind"}::text, ${runOperation.result}->${"kind"},
    ${"email"}::text, jsonb_build_object(
      ${"mailboxId"}::text, ${runOperation.result}->${"email"}->${"mailboxId"},
      ${"messageId"}::text, ${runOperation.result}->${"email"}->${"messageId"}))
  ELSE jsonb_build_object(${"target"}::text, ${runOperation.result}->${"target"}) END`;
const claimedMail = z.object({
  kind: z.literal("email"),
  email: z.object({ mailboxId: z.string(), messageId: z.string() }),
});
