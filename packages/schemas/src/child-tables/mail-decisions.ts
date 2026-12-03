import { defineChildTable } from "../entity-definitions/child-definition.js";

/**
 * Mail decisions owned by the Email/import domain (ADR 0011). A decision is the
 * current link or dismissal of one order event for one Purchase; a review is an
 * append-only record of who judged what. Neither references the removable Email
 * or Purchase: both survive their target's lifecycle as retained evidence.
 */
export const mailDecisionChildren = [
  defineChildTable({
    name: "EmailReview",
    exportName: "emailReview",
    columns: [
      {
        key: "id",
        kind: "uuid",
        primaryKey: true,
        default: { sql: "gen_random_uuid()" },
      },
      {
        key: "family",
        kind: "text",
        notNull: true,
        type: 'EmailEvidenceKind | "recommendation"',
      },
      /** The reviewed handle: an observation, decision, or outcome id. */
      { key: "subjectId", kind: "uuid", notNull: true },
      { key: "emailId", kind: "uuid" },
      { key: "originalId", kind: "uuid" },
      { key: "checksum", kind: "text" },
      {
        key: "classification",
        kind: "text",
        type: "MailboxClassification",
      },
      { key: "operationId", kind: "text", notNull: true },
      { key: "verdict", kind: "text", notNull: true },
      /** Keeps `present`, so an explicit JSON null differs from no correction. */
      {
        key: "correction",
        kind: "jsonb",
        notNull: true,
        type: "SuggestionCorrection",
      },
      { key: "reason", kind: "text" },
      { key: "evidence", kind: "jsonb" },
      { key: "intent", kind: "text", notNull: true },
      { key: "authority", kind: "text", notNull: true },
      { key: "actorUserId", kind: "text" },
      { key: "subject", kind: "jsonb", notNull: true },
      { key: "receipt", kind: "jsonb" },
      { key: "metadata", kind: "jsonb" },
      {
        key: "createdAt",
        kind: "timestamp",
        notNull: true,
        default: { now: true },
      },
    ],
    types: [
      {
        module: "@cubby/schemas/suggestion",
        exports: ["SuggestionCorrection"],
      },
      {
        module: "@cubby/schemas/email-decision-review",
        exports: ["EmailEvidenceKind"],
      },
      {
        module: "@cubby/schemas/mailbox-research",
        exports: ["MailboxClassification"],
      },
    ],
    indexes: [
      {
        name: "EmailReview_operation_key",
        unique: true,
        on: ["subjectId", "operationId"],
      },
      {
        name: "EmailReview_email_idx",
        on: ["emailId", { column: "createdAt", desc: true }],
      },
      {
        name: "EmailReview_original_idx",
        on: ["originalId"],
        where: "{emailId} IS NULL",
      },
    ],
    checks: [
      {
        name: "EmailReview_family_check",
        sql: "{family} IN ('email_relevance', 'email_link', 'mail_import_outcome', 'recommendation')",
      },
      {
        name: "EmailReview_verdict_check",
        sql: "{verdict} IN ('correct', 'wrong', 'uncertain', 'dismissed', 'ungraded')",
      },
      {
        name: "EmailReview_authority_check",
        sql: "{authority} IN ('member', 'automatic', 'unknown', 'system')",
      },
      {
        name: "EmailReview_classification_check",
        sql: "{classification} IN ('related', 'unrelated', 'uncertain')",
      },
    ],
  }),
];
