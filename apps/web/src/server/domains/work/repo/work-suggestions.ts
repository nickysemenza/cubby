import { shortcodeEntities } from "@cubby/schemas/entity-manifest";
import { and, getTableName, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { entityIdentity } from "~/server/db/schema";
import { workAcceptedOrderOwners } from "~/server/domains/purchase/repo/work-owners";
import { workRecordFactsFor } from "~/server/domains/work/repo/record-facts";
import { workSourceAuthority } from "~/server/domains/work/repo/record-owners";
import { labelSql } from "~/server/generic/entity-graph/repo/record-label";
import { SHORTCODE_TABLE } from "~/server/generic/shortcode/repo/shortcode-tables";
import {
  pendingSuggestionRecordsSql,
  UNAPPLIED_CORRECTION_REASON,
} from "~/server/generic/suggestions/repo/suggestion-work-tokens";
import { recordScope } from "~/server/generic/work-queue/repo/work-declarations";
import {
  admittedReasons,
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const source: WorkSource = {
  id: "pending-suggestions",
  family: "suggestion",
  executor: "human",
  entity: null,
  mixedRecordSource: true,
  link: { kind: "suggestions" },
  admittedReasonsOnly: true,
  reasons: Object.entries({
    field: "Pending field suggestions",
    transfer_pair: "Pending transfer pairs",
    [UNAPPLIED_CORRECTION_REASON]: "Unapplied member correction",
  }).map(([family, label]) => ({ key: `suggestions:${family}`, label })),
  candidates: async (db, scope) => {
    const entityFilter = and(
      scope.entityFilter,
      scope.record ? sql`refs.entity = ${scope.record.entity}` : undefined,
    );
    const liveIdentity = sql`${notDeleted(alias(entityIdentity, "work_identity"))} AND work_identity."mergedIntoId" IS NULL`;
    const queries = await Promise.all(
      shortcodeEntities
        .filter((entity) => !scope.record || scope.record.entity === entity)
        .map(async (entity) => {
          const table = SHORTCODE_TABLE[entity];
          const query = selectWorkCandidates(db, source, {
            entity,
            id: sql`${table.shortcode}`,
            name: await labelSql(entity, `"${getTableName(table)}"`),
            reason: "Pending suggestions",
            reasonKeys: sql`pending.reason_keys`,
            ...workSourceAuthority(entity, outer(table.id)),
            ...workRecordFactsFor(entity),
          })
            .from(table)
            .innerJoin(
              sql`work_pending_records pending`,
              sql`pending.entity = ${entity} AND pending.record_id = ${table.id}`,
            )
            .where(
              and(
                "deletedAt" in table ? notDeleted(table) : undefined,
                recordScope(scope, sql`${table.shortcode}`),
              ),
            );
          return sql`${query}`;
        }),
    );
    return {
      query: sql.join(
        queries.map((query) => sql`(${query})`),
        sql` UNION ALL `,
      ),
      ctes: [
        workAcceptedOrderOwners,
        {
          name: "work_suggestion_refs",
          sql: sql`SELECT family, entity, token,
            CASE WHEN token ~ ${UUID_PATTERN} THEN token::uuid END AS record_uuid
            FROM (${pendingSuggestionRecordsSql(
              undefined,
              new Set(
                admittedReasons(scope, source.reasons).map((reason) =>
                  reason.key.slice("suggestions:".length),
                ),
              ),
              scope.record?.entityId
                ? {
                    entity: scope.record.entity,
                    shortcode: scope.record.id,
                    uuid: scope.record.entityId,
                  }
                : undefined,
            )}) refs ${entityFilter ? sql`WHERE ${entityFilter}` : sql``}`,
        },
        {
          name: "work_pending_records",
          // Resolve UUID references through the identity key on broad reads.
          sql: sql`SELECT entity, record_id,
            array_agg(DISTINCT ('suggestions:' || family) ORDER BY ('suggestions:' || family)) AS reason_keys
          FROM (
            SELECT refs.family, work_identity.kind AS entity, work_identity.id AS record_id
            FROM work_suggestion_refs refs
            JOIN LATERAL (
              SELECT work_identity.kind, work_identity.id FROM "Entity" work_identity
              WHERE work_identity.kind = refs.entity AND work_identity.id = refs.record_uuid
                AND ${liveIdentity}
              OFFSET 0
            ) work_identity ON true
            UNION ALL
            SELECT refs.family, work_identity.kind, work_identity.id
            FROM work_suggestion_refs refs
            JOIN "Entity" work_identity ON work_identity.kind = refs.entity AND work_identity.shortcode = refs.token
            WHERE refs.record_uuid IS NULL AND ${liveIdentity}
          ) identities
          GROUP BY entity, record_id`,
        },
      ],
    };
  },
};
export const pendingSuggestionsWorkSource = source;
