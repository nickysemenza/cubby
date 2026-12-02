import { runEntityId, parseEntityId } from "@cubby/schemas/identifiers";
import {
  discoveryEmailReceipt,
  discoveryEmailAuditPage,
} from "@cubby/schemas/mailbox-research";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { type Database } from "~/server/db/database";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  email,
  emailClassificationObservation,
  mailHandlingReceipt,
  run,
} from "~/server/db/retained-tables";
import { jsonCursor } from "~/server/lib/json-cursor";

/** A handling receipt shares the durable ledger; a reused verdict does not create a prediction. */
export async function recordDiscoveryEmailReceipt(
  db: Database,
  input: {
    runId?: string;
    mailboxId: string;
    messageId: string;
    ledgerPartyId: string;
    expected?: typeof email.$inferSelect | null;
    observationId?: string | null;
    outcome?: z.infer<typeof discoveryEmailReceipt>["outcome"];
    /** The `runId` row, when the caller holds it locked in this transaction. */
    run?: typeof run.$inferSelect;
    /** The `observationId` row, when the caller wrote it in this transaction. */
    observation?: Pick<
      typeof emailClassificationObservation.$inferSelect,
      "id" | "classification" | "stage"
    > | null;
  },
) {
  if (!input.runId) return;
  const [owner] =
    input.run?.id === input.runId
      ? [input.run]
      : await getDb(db)
          .select()
          .from(run)
          .where(eq(run.id, runEntityId.parse(input.runId)));
  if (owner?.purpose !== "mail_discovery") return;
  if (owner.ledgerPartyId !== input.ledgerPartyId)
    throw new Error("Discovery handling ownership changed");
  const [current] = await getDb(db)
    .select()
    .from(email)
    .where(
      and(
        eq(
          email.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        // The full mailbox identity makes this a point lookup on the unique key.
        eq(email.provider, "gmail"),
        eq(email.mailboxId, input.mailboxId),
        eq(email.messageId, input.messageId),
      ),
    )
    .limit(1);
  const handled = current ?? input.expected;
  if (!handled) return;
  if (
    handled.ledgerPartyId !== owner.ledgerPartyId ||
    handled.mailboxId !== input.mailboxId
  )
    throw new Error("Discovery receipt is outside its member/mailbox scope");
  const [observation] = !input.observationId
    ? []
    : input.observation?.id === input.observationId
      ? [input.observation]
      : await getDb(db)
          .select()
          .from(emailClassificationObservation)
          .where(eq(emailClassificationObservation.id, input.observationId));
  const receipt = discoveryEmailReceipt.parse({
    id: handled.shortcode,
    emailId: handled.id,
    sourceChecksum: handled.checksum,
    handledAt: new Date().toISOString(),
    observationId: observation?.id ?? null,
    outcome:
      input.outcome ??
      (handled.status === "deleted"
        ? "removed"
        : handled.status === "excluded"
          ? "excluded"
          : observation
            ? "classified"
            : "reused"),
    classification:
      input.outcome === "changed"
        ? null
        : (observation?.classification ?? handled.classification),
    stage:
      input.outcome === "changed"
        ? null
        : (observation?.stage ?? handled.classificationStage),
    ownershipAtExecution: {
      memberId: owner.actorLedgerPartyShortcode,
      mailboxId: input.mailboxId,
    },
  });
  await getDb(db)
    .insert(mailHandlingReceipt)
    .values({
      runId: owner.id,
      emailId: handled.id,
      key: `${owner.id}:${handled.id}:${handled.checksum ?? "missing"}:${receipt.outcome}`,
      receipt,
    })
    .onConflictDoNothing();
}

const auditPosition = z.object({ at: z.iso.datetime(), key: z.uuid() });
const auditCursor = jsonCursor(
  z.object({ run: z.string(), after: auditPosition, through: auditPosition }),
  { prefix: "audit1.", invalid: "Invalid discovery receipt cursor" },
);

/** Historical observations prove only their own membership; Run/Email processing links prove none. */
export async function readDiscoveryEmailAudit(
  db: Database,
  owner: Pick<typeof run.$inferSelect, "id" | "ledgerPartyId">,
  mailboxId: string,
  complete: boolean,
  page: { cursor?: string; limit: number },
) {
  const evidence = sql`(
    SELECT id AS key, receipt AS evidence FROM "MailHandlingReceipt" WHERE "runId" = ${owner.id}::uuid
  ) AS audit`;
  const position = page.cursor ? auditCursor.decode(page.cursor) : null;
  if (position && position.run !== owner.id)
    throw new Error("Receipt cursor belongs to another Run");
  const key = sql`(evidence->>'handledAt', key)`;
  const bound = (at: z.infer<typeof auditPosition>) =>
    sql`(${at.at}::text,${at.key}::uuid)`;
  const count =
    (
      await getDb(db).execute<{
        count: number;
      }>(sql`SELECT count(*)::int AS count FROM ${evidence}
    ${position ? sql`WHERE ${key} <= ${bound(position.through)}` : sql``}`)
    ).rows[0]?.count ?? 0;
  const through =
    position?.through ??
    (page.limit && count
      ? (
          await getDb(db).execute<z.infer<typeof auditPosition>>(sql`
    SELECT evidence->>'handledAt' AS at, key FROM ${evidence} ORDER BY ${key} DESC LIMIT 1`)
        ).rows[0]
      : null);
  const selected =
    through && page.limit
      ? (
          await getDb(db).execute<{
            key: string;
            evidence: unknown;
          }>(sql`SELECT key, evidence FROM ${evidence}
    WHERE ${key} <= ${bound(through)} ${position ? sql`AND ${key} > ${bound(position.after)}` : sql``}
    ORDER BY ${key} LIMIT ${page.limit + 1}`)
        ).rows
      : [];
  const values = z
    .array(z.object({ key: z.uuid(), evidence: discoveryEmailReceipt }))
    .parse(selected);
  const more = values.length > page.limit;
  if (more) values.pop();
  const receipts = values.map((value) => value.evidence);
  const last = values.at(-1);
  const current = receipts.length
    ? await getDb(db)
        .select({
          id: email.id,
          ledgerPartyId: email.ledgerPartyId,
          mailboxId: email.mailboxId,
          deletedAt: email.deletedAt,
          classification: email.classification,
          classificationStage: email.classificationStage,
          status: email.status,
          checksum: email.checksum,
        })
        .from(email)
        .where(
          inArray(
            email.id,
            receipts.map((receipt) => receipt.emailId),
          ),
        )
    : [];
  const byId = new Map(current.map((item) => [item.id, item]));
  return discoveryEmailAuditPage.parse({
    // Only the completed owning Run establishes full roster coverage.
    coverage: complete ? "complete" : "incomplete",
    total: count,
    nextCursor:
      more && last && through
        ? auditCursor.encode({
            run: owner.id,
            through,
            after: { at: last.evidence.handledAt, key: last.key },
          })
        : null,
    items: receipts.map(({ emailId, observationId, ...receipt }) => {
      const row = byId.get(emailId);
      const owned =
        row?.ledgerPartyId === owner.ledgerPartyId &&
        row.mailboxId === mailboxId;
      return {
        ...receipt,
        evidence: observationId ? "observation" : "receipt",
        current:
          owned && !row.deletedAt
            ? {
                classification: row.classification,
                stage: row.classificationStage,
                status: row.status,
                checksum: row.checksum,
              }
            : null,
        currentAvailability:
          !row || row.deletedAt
            ? "removed"
            : owned
              ? "available"
              : "ownership_changed",
      };
    }),
  });
}
