import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { MailImportSettings } from "@cubby/schemas/mail-import-settings";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
import { runStatusLabel } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";

import type { SourcePauseReview } from "~/contracts/source-pause-schemas";
import { historyDeferredEmailSql } from "~/server/db/computed/mail-history";
import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { email, orderMail, run } from "~/server/db/schema";

import {
  firstAdmissionEligibleSql,
  readyOrderMailJoin,
} from "./mail-import-run";

export async function reviewMailSource(
  db: Database,
  owner: LedgerPartyId,
  settings: MailImportSettings,
  connections: readonly { mailboxId: string; connectionId: string }[],
  mailboxId: string | null,
) {
  const history = mailboxId === null;
  const affectedMailboxes = history
    ? connections.filter((row) =>
        settings.enabledMailboxes.includes(row.mailboxId),
      )
    : connections.filter((row) => row.mailboxId === mailboxId);
  const mailboxIds = affectedMailboxes.map((row) => row.mailboxId);
  const [active, affected] = await Promise.all([
    getDb(db)
      .select({
        id: run.shortcode,
        status: run.status,
        input: run.input,
        progress: run.progress,
      })
      .from(run)
      .where(
        and(
          eq(run.ledgerPartyId, owner),
          eq(run.purpose, "mail_discovery"),
          notDeleted(run),
          isNull(run.retiredAt),
          inArray(run.status, [
            "running",
            "paused",
            "paused_auth",
            "paused_offline",
          ]),
          inArray(sql`${run.input}->>'mailboxId'`, mailboxIds),
        ),
      )
      .orderBy(run.shortcode),
    getDb(db)
      .select({
        id: email.shortcode,
        label: email.subject,
        status: email.status,
        total: sql<number>`count(*) OVER ()::int`,
        // The review shows a bounded list, while confirmation checks every
        // affected record, including changes beyond the displayed sample.
        fingerprint: sql<string>`encode(sha256(convert_to(
          string_agg(jsonb_build_array(${email.id}, ${email.updatedAt}, ${email.status}, ${email.subject})::text, ',')
            OVER (ORDER BY ${email.id} ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING),
          'UTF8'
        )), 'hex')`,
      })
      .from(email)
      .leftJoin(orderMail, readyOrderMailJoin)
      .leftJoin(run, eq(run.id, email.runId))
      .where(
        and(
          eq(email.ledgerPartyId, owner),
          eq(email.provider, "gmail"),
          inArray(email.mailboxId, mailboxIds),
          history
            ? historyDeferredEmailSql()
            : or(
                historyDeferredEmailSql(),
                firstAdmissionEligibleSql({ pendingOnly: false }),
              ),
        ),
      )
      .orderBy(email.id)
      .limit(100),
  ]);
  const scans: SourcePauseReview["scans"] = active.flatMap(
    ({ id, status, input, progress }) => {
      const source = mailboxDiscoveryInput.safeParse(input).data;
      const checkpoint = mailboxDiscoveryProgress.safeParse(progress).data;
      const scope = checkpoint?.discoveryScope;
      const scoped = source?.controlled || source?.backfillStep;
      const newMail = scope?.kind === "mailbox" && scope.mode === "new_mail";
      if (history && (scoped || newMail)) return [];
      return [
        {
          id,
          label: scoped
            ? "Selected Mail search"
            : newMail
              ? "New mail scan"
              : "Mail history or targeted search",
          status: runStatusLabel(status),
          retryAt: checkpoint?.deferredUntil ?? null,
        },
      ];
    },
  );
  const enabled = history
    ? settings.historyEnabledAt !== null
    : settings.enabledMailboxes.includes(mailboxId);
  const control = history
    ? settings.historyControl
    : settings.mailboxControls?.[mailboxId];
  scans.push({
    id: null,
    label: history
      ? "Next scheduled mailbox history searches"
      : "Next scheduled mailbox scans",
    status: enabled ? "Pauses" : "Off",
    retryAt: null,
  });
  return {
    revision: await sha256Hex(
      JSON.stringify([
        owner,
        mailboxId,
        affectedMailboxes,
        enabled,
        control,
        scans,
        affected[0]?.fingerprint,
      ]),
    ),
    scans,
    records: affected.map(({ id, label, status }) => ({
      id,
      label: label ?? "Email without a subject",
      status,
      retryAt: null,
    })),
    recordCount: affected[0]?.total ?? 0,
    effects: history
      ? [
          "Pauses automatic history searches across the household. The listed records are from the selected member’s connected mailboxes.",
          "New mail, selected imports and separately allowed household receipt lookups keep their current settings. Pages already admitted may finish.",
        ]
      : [
          "Pauses new scheduled scans and automatic purchase imports for this mailbox.",
          "Admitted work, selected imports and separately allowed household receipt lookups can continue.",
        ],
    resumeEffects: [
      "Scheduled work can continue from its saved position. Accepted evidence and retry deadlines stay in place.",
    ],
  };
}
