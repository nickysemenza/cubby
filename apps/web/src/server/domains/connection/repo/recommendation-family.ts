import { recommendationSuggestionRow } from "@cubby/schemas/suggestion-list";
import { suggestionReviewFamilies } from "@cubby/schemas/suggestion-review-family";
import { sql } from "drizzle-orm";

import { getDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { connectionCandidateEvidence } from "~/server/db/retained-tables";
import type { SuggestionFamilyDeclaration } from "~/server/generic/suggestions/repo/suggestion-family-declaration";
import {
  connectionActions,
  connectionImpact,
  connectionStrength,
  keyBase,
} from "~/server/generic/suggestions/repo/suggestion-presentation";
import { declareAffectedRecords } from "~/server/generic/suggestions/repo/suggestion-record-discovery";

import {
  readStoredConnectionProposals,
  labelConnectionProposals,
} from "./entity-connections";

export const recommendationFamily: SuggestionFamilyDeclaration<"recommendation"> =
  {
    family: "recommendation",
    ...suggestionReviewFamilies.recommendation,
    keys: async (db, query) => {
      if (query.filters.status !== "pending" || query.filters.runId) return [];
      const rows = await readStoredConnectionProposals(db, {
        ids: query.suggestionIds,
        entity: query.filters.recordEntity,
        records: query.records,
        labels: false,
      });
      if (!rows.length) return [];
      const evidence = connectionCandidateEvidence;
      const recorded = new Map(
        (
          await getDb(db)
            .select({ id: evidence.id, createdAt: evidence.createdAt })
            .from(evidence)
            .where(
              sql`${evidence.id} = ANY(${uuidArrayParam(rows.map((row) => row.review.suggestionId))})`,
            )
        ).map((row) => [row.id, row.createdAt]),
      );
      return rows.flatMap((row) => {
        const createdAt = recorded.get(row.review.suggestionId);
        return createdAt
          ? [
              {
                family: "recommendation",
                suggestionId: row.review.suggestionId,
                status: "pending",
                fingerprint: row.fingerprint,
                preparedConnection: row,
                strength: connectionStrength(row.evidence),
                impact: connectionImpact[row.relation],
                createdAt,
                matchedRules: [],
                automaticRule: null,
                columns: {
                  relation: row.relation,
                  source: row.source.entityId,
                  target: row.target.entityId,
                  entityKind: [row.source.entityKind, row.target.entityKind],
                },
              },
            ]
          : [];
      });
    },
    rows: async (db, keys) => {
      const rows = await labelConnectionProposals(
        db,
        keys.map((key) => {
          if (!key.preparedConnection)
            throw new Error(
              "Connection review key is missing its current proposal",
            );
          return key.preparedConnection;
        }),
      );
      const byId = new Map(keys.map((key) => [key.suggestionId, key]));
      return new Map(
        rows.flatMap((row) => {
          const key = byId.get(row.review.suggestionId);
          const source = {
              entity: row.source.entityKind,
              id: row.source.entityId,
            },
            target = { entity: row.target.entityKind, id: row.target.entityId };
          return key
            ? [
                [
                  key.suggestionId,
                  recommendationSuggestionRow.parse({
                    ...keyBase(key),
                    family: "recommendation",
                    record: source,
                    other: target,
                    summary: [
                      { kind: "record", ref: source },
                      { kind: "text", text: row.label },
                      { kind: "record", ref: target },
                    ],
                    actions: connectionActions(row),
                    evidence: row,
                  }),
                ],
              ]
            : [];
        }),
      );
    },
    outcomes: async () => ({
      applied: 0,
      rejected: 0,
      superseded: 0,
      resolved: 0,
      fields: [],
    }),
    ...declareAffectedRecords({
      roles: ["source", "target"],
      forward: () => sql`'[]'::jsonb`,
      references: [],
    }),
    actionable: sql`false`,
  };
