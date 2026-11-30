import { emailFiltersSchema } from "@cubby/schemas/email";
import {
  emailImportOutcome,
  MAIL_IMPORT_GAP_OUTCOME,
  MAIL_IMPORT_MEMBER_WINDOW_DAYS,
} from "@cubby/schemas/email-fields";
import { decisionChannel, decisionKind } from "@cubby/schemas/kernel/stage";
import { workExecutor } from "@cubby/schemas/work-queue";
import { and, eq, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import { emailReadSnapshot } from "~/server/db/read-snapshot-schema";
import { email } from "~/server/db/schema";
import { emailScaffold } from "~/server/domains/email/repo/email";
import { emailSnapshotOutcomeSql } from "~/server/domains/email/repo/import-outcome";
import {
  gapDeclaration,
  gapPublicationRead,
  recordScope,
  selectWorkGapCandidates,
} from "~/server/generic/work-queue/repo/work-declarations";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";
const declaration = gapDeclaration("email", "dynamic");
const PURCHASER_QUESTION = "purchaser";
/** Needs you's purchaser question, followed by the sender's domain. */
export const PURCHASER_QUESTION_REASON = "Which member bought this order from ";
const { human, agent, automatic } = workExecutor.enum;
const OUTCOME = emailImportOutcome.enum;

/**
 * Each Email a Mail import left unresolved is its own item, routed by who
 * settles its gap: an agent researches it, or the member decides recent mail
 * and explicit handoffs. Other older mail is history an agent works. Gaps Cubby settles by itself (a held
 * source, a transient failure) are no item.
 */
const importGap: WorkSource = {
  id: "email:import-gap",
  family: "email",
  executor: "dynamic",
  entity: "email",
  link: { kind: "record" },
  reasons: [{ key: "email:import-gap", label: "Unresolved mail import" }],
  candidates: async (db, scope) => {
    const outcome = emailSnapshotOutcomeSql;
    return {
      query: selectWorkCandidates(db, importGap, {
        entity: "email",
        id: sql`${email.shortcode}`,
        name: sql`coalesce("Email".subject, 'Email')`,
        owners: sql`ARRAY["Email"."ledgerPartyId"]`,
        exclusiveOwner: sql`"Email"."ledgerPartyId"`,
        date: householdDaySql(sql`"Email"."receivedAt"`),
        executor: sql`CASE WHEN ${outcome} = ${MAIL_IMPORT_GAP_OUTCOME.human} AND (
          "Email"."receivedAt" >= (now() AT TIME ZONE 'UTC') - make_interval(days => ${MAIL_IMPORT_MEMBER_WINDOW_DAYS})
          OR EXISTS (
            SELECT 1 FROM (
              SELECT d.kind, d.at FROM "Decision" d
              WHERE d.subject = 'email:' || "Email".id::text AND d.channel = ${decisionChannel.enum.assignment}
                AND d.slot = 'outcome:' || "Email".checksum
              ORDER BY d.at DESC, d.id DESC LIMIT 1
            ) explicit WHERE explicit.kind = ${decisionKind.enum.set}
              AND NOT EXISTS (
                SELECT 1 FROM "RunOperation" op
                WHERE op.kind = 'target_outcome' AND op.result->'mailOutcome' IS NOT NULL
                  AND op.result #>> '{target,entityId}' = "Email".id::text
                  AND op.result #>> '{mailOutcome,checksum}' = "Email".checksum
                  AND op."completedAt" > explicit.at
              )
          )
        ) THEN ${human} ELSE ${agent} END`,
        // A purchaser question names the sender, so Needs you asks it once
        // per sender and offers one answer per member.
        reason: sql`CASE WHEN EXISTS (
            SELECT 1 FROM "RunOperation" op
            WHERE op.kind = 'target_outcome' AND op.result->'mailOutcome' IS NOT NULL
              AND op.result #>> '{target,entityId}' = "Email".id::text
              AND op.result #>> '{mailOutcome,checksum}' = "Email".checksum
              AND op.result #>> '{mailOutcome,judgment,question}' = ${PURCHASER_QUESTION}
              AND NOT EXISTS (SELECT 1 FROM "RunOperation" newer
                WHERE newer.kind = op.kind
                  AND newer.result #>> '{target,entityId}' = "Email".id::text
                  AND newer."completedAt" > op."completedAt")
          ) THEN ${PURCHASER_QUESTION_REASON} || coalesce(lower(substring("Email".sender from '@([^>[:space:]]+)')), 'an unknown sender')
          ELSE ${importGap.reasons[0]!.label} END`,
        reasonKeys: [importGap.id],
      })
        .from(email)
        .innerJoin(emailReadSnapshot, eq(emailReadSnapshot.entityId, email.id))
        .where(
          and(
            // An unresolved outcome settles its Email `unsettled`.
            eq(email.status, "unsettled"),
            notDeleted(email),
            sql`${outcome} IN (${OUTCOME.needs_research}, ${OUTCOME.needs_member})`,
            recordScope(scope, sql`${email.shortcode}`),
          ),
        ),
    };
  },
};
/** Email quality gaps never need the member; import and preview gaps close
 * through background Mail import. */
export const emailWorkSources: WorkSource[] = [
  {
    ...declaration,
    candidates: async (db, scope) => {
      const readGap = gapPublicationRead({ scope, entity: "email" });
      if (!readGap) return null;
      const baseWhere = await emailScaffold.prepareWhere(
        db,
        emailFiltersSchema.parse(readGap.filters),
      );
      return selectWorkGapCandidates(db, declaration, {
        table: email,
        readGap,
        where: and(baseWhere, recordScope(scope, sql`${email.shortcode}`)),
        columns: {
          entity: "email",
          id: sql`${email.shortcode}`,
          name: sql`coalesce("Email".subject, 'Email')`,
          owners: sql`ARRAY["Email"."ledgerPartyId"]`,
          exclusiveOwner: sql`"Email"."ledgerPartyId"`,
          date: householdDaySql(sql`"Email"."receivedAt"`),
          // Deciding relevance is reversible (a correction re-reads the
          // original), so uncertain or unpublished relevance and a missing
          // original are an agent's; import and preview gaps wait on Mail import.
          executor: sql`CASE
            WHEN ${readGap.missingInputs} THEN ${agent}
            WHEN ${readGap.failed("email_relevance_undecided")} THEN ${agent}
            WHEN ${readGap.failed("email_original_missing")} THEN ${agent}
            ELSE ${automatic} END`,
        },
      });
    },
  },
  importGap,
];
