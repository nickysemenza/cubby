import { emailFiltersSchema } from "@cubby/schemas/email";
import {
  gapWorkClass,
  kernelGapKind,
  memberHoldKind,
} from "@cubby/schemas/kernel/stage";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import { workExecutor } from "@cubby/schemas/work-queue";
import { and, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import { openScopeWorkWhere } from "~/server/db/kernel-schema";
import { email } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { emailScaffold } from "~/server/domains/email/repo/email";
import {
  EMAIL_IMPORT_RESEARCH,
  PURCHASE_LINK_QUESTION_REASON,
  PURCHASER_QUESTION_REASON,
} from "~/server/domains/email/repo/import-question-policy";
import {
  gapDeclaration,
  gapPublicationRead,
  recordScope,
  selectWorkGapCandidates,
  selectPublishedQualityWork,
} from "~/server/generic/work-queue/repo/work-declarations";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

const declaration = gapDeclaration("email", "dynamic");
const { human, agent, automatic } = workExecutor.enum;

/** A typed purchaser or Purchase-link question offers an identity decision. */
const importGap: WorkSource = {
  id: "email:import-gap",
  preserveReason: true,
  family: "email",
  executor: "dynamic",
  executors: ["agent", "human"],
  causeIdentity: {
    reconciler: "emailState",
    gapKind: kernelGapKind.enum.decision,
  },
  entity: "email",
  link: { kind: "record" },
  reasons: [{ key: "email:import-gap", label: EMAIL_IMPORT_RESEARCH }],
  candidates: async (db, scope) => {
    const reason = sql`mail_gap.gap->>'input'`;
    const hold = sql`mail_gap.gap->>'workClass' = ${gapWorkClass.enum.member_hold}`;
    return {
      query: selectWorkCandidates(db, importGap, {
        entity: "email",
        id: sql`${email.shortcode}`,
        name: sql`coalesce("Email".subject, 'Email')`,
        owners: sql`ARRAY["Email"."ledgerPartyId"]`,
        exclusiveOwner: sql`"Email"."ledgerPartyId"`,
        date: householdDaySql(sql`"Email"."receivedAt"`),
        executor: sql`CASE WHEN ${hold} THEN ${human} ELSE ${agent} END`,
        reason,
        cause: sql`jsonb_build_object(
          'reconciler', 'emailState'::text, 'gapKind', ${kernelGapKind.enum.decision}::text,
          'workClass', CASE WHEN ${hold} THEN ${gapWorkClass.enum.member_hold}::text ELSE ${gapWorkClass.enum.agent_work}::text END,
          'holdKind', CASE WHEN ${hold} THEN ${memberHoldKind.enum.identity_ambiguity}::text END,
          'since', mail_gap.gap->>'since'
        )`,
        reasonKeys: [importGap.id],
      })
        .from(sql`"ScopeState" state`)
        .innerJoin(
          sql`LATERAL (
          SELECT id, shortcode, subject, "ledgerPartyId", "receivedAt"
          FROM ${email} WHERE ${email.id} = CASE WHEN pg_input_is_valid(state."scopeKey", ${"uuid"}) THEN state."scopeKey"::uuid END
            AND ${notDeleted(email)} AND ${email.status} = ${sqlEnumConstant(emailStatus, "unsettled")}
            AND ${recordScope(scope, sql`${email.shortcode}`) ?? sql`true`}
          OFFSET 0
        ) "Email"`,
          sql`true`,
        )
        .crossJoinLateral(sql`jsonb_array_elements(state.gaps) mail_gap(gap)`)
        .where(sql`state."scopeKind" = 'emailState'
          AND ${openScopeWorkWhere(sql`state.gaps`, sql`state."mergedIntoKey"`)}
          AND (${reason} IS DISTINCT FROM ${EMAIL_IMPORT_RESEARCH} OR NOT EXISTS (
            SELECT FROM jsonb_array_elements(state.gaps) wait(gap)
            WHERE wait.gap->>'kind' = ${kernelGapKind.enum.evidence}
              AND starts_with(wait.gap->>'actor', 'source:')
          ))
          AND (mail_gap.gap->>'cohort' = 'email:import-gap' OR
            (${hold} AND (${reason} = ${PURCHASE_LINK_QUESTION_REASON}
              OR starts_with(${reason}, ${PURCHASER_QUESTION_REASON}))))`),
    };
  },
};
/** Email quality gaps never need the member; import and preview gaps close
 * through background Mail import. */
export const emailWorkSources: WorkSource[] = [
  {
    ...declaration,
    executors: ["agent", "automatic"],
    candidates: async (db, scope) => {
      if (!scope.record)
        return selectPublishedQualityWork(db, "email", declaration, email, {
          entity: "email",
          id: sql`${email.shortcode}`,
          name: sql`coalesce("Email".subject, 'Email')`,
          owners: sql`ARRAY["Email"."ledgerPartyId"]`,
          exclusiveOwner: sql`"Email"."ledgerPartyId"`,
          date: householdDaySql(sql`"Email"."receivedAt"`),
        });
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
