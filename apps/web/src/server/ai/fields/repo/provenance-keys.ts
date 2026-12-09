/**
 * The keys and channel vocabulary field provenance is stored under (ADR
 * 0036). `Decision`s and `Answer`s address a record as `<entity>:<uuid>`,
 * and an AI fill-in's audit row names the `fields` subject, its rule version
 * and the Answer it applied, so Why this value reads it back.
 */
import { z } from "zod";

import type { decision } from "~/server/db/tables/field-provenance";

/** The subject kind a field fill-in's audit provenance names. */
export const FIELDS_SCOPE = "fields";

/** A record's `Decision` subject and `Answer` record key. */
export const recordScopeKey = (entity: string, id: string) => `${entity}:${id}`;

type DecisionRow = typeof decision.$inferSelect;
export type DecisionChannel = DecisionRow["channel"];
export type DecisionKind = DecisionRow["kind"];
type DecisionActorKind = DecisionRow["actorKind"];

export const decisionChannel = z.enum([
  "assignment",
  "veto",
  "identity",
  "rejection",
] as const satisfies readonly DecisionChannel[]);

export const decisionKind = z.enum([
  "set",
  "none",
  "release",
  "veto",
  "same",
  "distinct",
  "reject",
] as const satisfies readonly DecisionKind[]);

export const decisionActorKind = z.enum([
  "member",
  "agent",
  "system",
] as const satisfies readonly DecisionActorKind[]);

/** What decided an automated field write, stored on its audit row. */
export const fieldAuditProvenance = z.object({
  scope: z.object({ kind: z.string(), key: z.string() }),
  version: z.number().int().nonnegative(),
  inputs: z.array(z.json()),
  rule: z.string().optional(),
});
export type FieldAuditProvenance = z.infer<typeof fieldAuditProvenance>;
