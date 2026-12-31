import { emailFiltersSchema } from "@cubby/schemas/email";
import { retainedMailClassificationWait } from "@cubby/schemas/mailbox-research";
import { and, sql, type SQL } from "drizzle-orm";

import { emailScaffold } from "~/domains/email/server/repo/email";
import { failedQuoteProofSql } from "~/domains/email/server/repo/email-sql";
import { historyHeldEmailSql } from "~/server/db/computed/mail-history";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { householdDaySql } from "~/server/db/helpers/query";
import { email } from "~/server/db/schema";
import {
  gapDeclaration,
  gapPublicationRead,
  recordScope,
  selectWorkGapCandidates,
  selectPublishedQualityWork,
} from "~/server/generic/work-queue/repo/work-declarations";
import type { WorkSource } from "~/server/generic/work-queue/repo/work-source";

const declaration = gapDeclaration("email", "dynamic");
const relevance = "email_relevance_undecided";
const missingOriginal = "email_original_missing";

const classificationWaitReason = (awaitingRelevance: SQL, fallback: SQL) => sql`
  CASE WHEN ${awaitingRelevance} THEN CASE
    WHEN ${email.classificationReason} = ANY(${textArrayParam(Object.values(retainedMailClassificationWait))}) THEN ${email.classificationReason}
    WHEN ${email.classificationReason} = ${"Isolated classification exception: The original did not settle classification."} THEN ${retainedMailClassificationWait.ambiguous}
    WHEN ${failedQuoteProofSql(sql`${email.classificationReason}`)} THEN ${retainedMailClassificationWait.invalid_evidence}
    ELSE ${"Relevance awaits classifier recovery or member review in the Email classification queue."}
  END ELSE ${fallback} END`;

/** Mail import owns Email quality and reads the retained source under mailbox authority. */
export const emailWorkSources: WorkSource[] = [
  {
    ...declaration,
    preserveReason: true,
    executors: ["external"],
    candidates: async (db, scope) => {
      if (!scope.record)
        return selectPublishedQualityWork(
          db,
          "email",
          declaration,
          email,
          {
            entity: "email",
            executor: sql`${"external"}`,
            id: sql`${email.shortcode}`,
            name: sql`coalesce("Email".subject, 'Email')`,
            owners: sql`ARRAY["Email"."ledgerPartyId"]`,
            exclusiveOwner: sql`"Email"."ledgerPartyId"`,
            date: householdDaySql(sql`"Email"."receivedAt"`),
          },
          {
            eligible: sql`NOT ${historyHeldEmailSql()}`,
            reason: classificationWaitReason(
              sql`${relevance} = ANY(published.keys) AND NOT (${missingOriginal} = ANY(published.keys))`,
              sql`published.reason`,
            ),
          },
        );
      const readGap = gapPublicationRead({ scope, entity: "email" });
      if (!readGap) return null;
      const baseWhere = await emailScaffold.prepareWhere(
        db,
        emailFiltersSchema.parse(readGap.filters),
      );
      return selectWorkGapCandidates(db, declaration, {
        table: email,
        readGap,
        reason: classificationWaitReason(
          sql`${readGap.failed(relevance)} AND NOT ${readGap.failed(missingOriginal)}`,
          sql`${"Waiting for mail import or retained source evidence."}`,
        ),
        where: and(
          baseWhere,
          recordScope(scope, sql`${email.shortcode}`),
          sql`NOT ${historyHeldEmailSql()}`,
        ),
        columns: {
          entity: "email",
          executor: sql`${"external"}`,
          id: sql`${email.shortcode}`,
          name: sql`coalesce("Email".subject, 'Email')`,
          owners: sql`ARRAY["Email"."ledgerPartyId"]`,
          exclusiveOwner: sql`"Email"."ledgerPartyId"`,
          date: householdDaySql(sql`"Email"."receivedAt"`),
        },
      });
    },
  },
];
