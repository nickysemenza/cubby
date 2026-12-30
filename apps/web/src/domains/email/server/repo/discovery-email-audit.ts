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

type DiscoveryOwner = Pick<
  typeof run.$inferSelect,
  "id" | "purpose" | "ledgerPartyId" | "actorLedgerPartyShortcode"
>;
type ReceiptEmail = Pick<
  typeof email.$inferSelect,
  "id" | "shortcode" | "checksum" | "ledgerPartyId" | "mailboxId"
>;

function assertReceiptScope(
  owner: DiscoveryOwner,
  handled: ReceiptEmail,
  mailboxId: string,
) {
  if (
    handled.ledgerPartyId !== owner.ledgerPartyId ||
    handled.mailboxId !== mailboxId
  )
    throw new Error("Discovery receipt is outside its member/mailbox scope");
}

function discoveryReceiptRow(
  owner: DiscoveryOwner,
  handled: ReceiptEmail,
  mailboxId: string,
  details: Pick<
    z.input<typeof discoveryEmailReceipt>,
    "handledAt" | "observationId" | "outcome" | "classification" | "stage"
  >,
) {
  const receipt = discoveryEmailReceipt.parse({
    ...details,
    id: handled.shortcode,
    emailId: handled.id,
    sourceChecksum: handled.checksum,
    ownershipAtExecution: {
      memberId: owner.actorLedgerPartyShortcode,
      mailboxId,
    },
  });
  return {
    runId: owner.id,
    emailId: handled.id,
    key: `${owner.id}:${handled.id}:${handled.checksum ?? "missing"}:${receipt.outcome}`,
    receipt,
  };
}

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
    run?: DiscoveryOwner;
    /** The `observationId` row, when the caller wrote it in this transaction. */
    observation?: Pick<
      typeof emailClassificationObservation.$inferSelect,
      "id" | "classification" | "stage"
    > | null;
    /** The Email row, when the caller already loaded or wrote it in this transaction. */
    email?: typeof email.$inferSelect | null;
  },
) {
  if (!input.runId) return;
  const [owner] =
    input.run?.id === input.runId
      ? [input.run]
      : await getDb(db)
          .select({
            id: run.id,
            purpose: run.purpose,
            ledgerPartyId: run.ledgerPartyId,
            actorLedgerPartyShortcode: run.actorLedgerPartyShortcode,
          })
          .from(run)
          .where(eq(run.id, runEntityId.parse(input.runId)));
  if (owner?.purpose !== "mail_discovery") return;
  if (owner.ledgerPartyId !== input.ledgerPartyId)
    throw new Error("Discovery handling ownership changed");
  const current =
    input.email !== undefined
      ? input.email
      : (
          await getDb(db)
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
            .limit(1)
        )[0];
  const handled = current ?? input.expected;
  if (!handled) return;
  assertReceiptScope(owner, handled, input.mailboxId);
  const [observation] = !input.observationId
    ? []
    : input.observation?.id === input.observationId
      ? [input.observation]
      : await getDb(db)
          .select()
          .from(emailClassificationObservation)
          .where(eq(emailClassificationObservation.id, input.observationId));
  const row = discoveryReceiptRow(owner, handled, input.mailboxId, {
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
  });
  await getDb(db).insert(mailHandlingReceipt).values(row).onConflictDoNothing();
}

/** Set-based discovery receipt insert for batched history-acquisition writes. */
export async function recordDiscoveryEmailReceiptsBatch(
  db: Database,
  owner: DiscoveryOwner,
  mailboxId: string,
  entries: readonly {
    email: ReceiptEmail;
    observation: Pick<
      typeof emailClassificationObservation.$inferSelect,
      "id" | "classification" | "stage"
    >;
  }[],
) {
  if (owner.purpose !== "mail_discovery" || !entries.length) return;
  const handledAt = new Date().toISOString();
  const rows = entries.map(({ email: handled, observation }) => {
    assertReceiptScope(owner, handled, mailboxId);
    return discoveryReceiptRow(owner, handled, mailboxId, {
      handledAt,
      observationId: observation.id,
      outcome: "classified",
      classification: observation.classification,
      stage: observation.stage,
    });
  });
  await getDb(db)
    .insert(mailHandlingReceipt)
    .values(rows)
    .onConflictDoNothing();
}

/** Historical observations prove only their own membership; Run/Email processing links prove none. */
export async function readDiscoveryEmailAudit(
  db: Database,
  owner: typeof run.$inferSelect,
  mailboxId: string,
  complete: boolean,
  page: { cursor: number; limit: number },
) {
  const evidence = sql`(
    SELECT id AS key, receipt AS evidence FROM "MailHandlingReceipt" WHERE "runId" = ${owner.id}::uuid
  ) AS audit`;
  const [counted, selected] = await Promise.all([
    getDb(db).execute(sql`SELECT count(*)::int AS count FROM ${evidence}`),
    getDb(db).execute(
      sql`SELECT evidence FROM ${evidence} ORDER BY evidence->>'handledAt', key LIMIT ${page.limit} OFFSET ${page.cursor}`,
    ),
  ]);
  const summary = z
    .object({
      rows: z.array(z.object({ count: z.number() })),
    })
    .parse(counted).rows[0];
  const count = summary?.count ?? 0;
  const receipts = z
    .object({ rows: z.array(z.object({ evidence: discoveryEmailReceipt })) })
    .parse(selected)
    .rows.map((row) => row.evidence);
  const current = receipts.length
    ? await getDb(db)
        .select()
        .from(email)
        .where(
          inArray(
            email.id,
            receipts.map((receipt) => receipt.emailId),
          ),
        )
    : [];
  const currentById = new Map(current.map((row) => [row.id, row]));
  return discoveryEmailAuditPage.parse({
    // Only the completed owning Run establishes full roster coverage.
    coverage: complete ? "complete" : "incomplete",
    total: count,
    nextCursor:
      page.cursor + receipts.length < count
        ? page.cursor + receipts.length
        : null,
    items: receipts.map(({ emailId, observationId, ...receipt }) => {
      const row = currentById.get(emailId);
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
