/**
 * Needs you answered once per cluster (ADR 0029 section 10). A cluster is
 * every member gap with the same entity, scope kind, gap kind, input and
 * offered action templates (channel, kind, field and label, without the
 * item's own subject or value). A member's cluster answer applies each item's
 * own matching action and, unless it merges, rejects or picks among several
 * choices, is kept as a precedent Decision that Cubby applies to later items
 * of the same cluster in routine windows. Releasing the precedent stops it.
 */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { ASK_BATCH_FIELD } from "./ask-gap";
import { decide, type DecisionWriters } from "./decide";
import { definePass, type Pass, type ScopeRef } from "./define";
import {
  approveByCubby,
  approveDrift,
  NEEDS_YOU_DECIDE,
  type ApprovalOutcome,
} from "./drift";
import { householdWrite } from "./gate";
import { CUBBY_DRIFT_CHECK_INPUT } from "./held-gap";
import { checkPassPageTime } from "./pass";
import type { KernelRegistry } from "./registry";
import { wakeAfterCommit } from "./wake";
import { readNeedsYou } from "./work";

const PRECEDENT_FIELD = "precedent";
const precedentSubject = (clusterKey: string) => `precedent:${clusterKey}`;

/** An offered action without the item it belongs to. */
const actionTemplate = z.object({
  channel: z.enum(["assignment", "veto", "identity", "rejection"]),
  kind: z.enum([
    "set",
    "none",
    "release",
    "veto",
    "same",
    "distinct",
    "reject",
  ]),
  field: z.string().nullable(),
  label: z.string(),
});
export type ActionTemplate = z.infer<typeof actionTemplate>;

/** The cluster key of a member gap; Needs you groups and filters on it. */
export const clusterKeySql = (
  entity: SQL,
  scopeKind: SQL,
  gap: SQL,
) => sql`md5((
  jsonb_build_array(${entity}::text, ${scopeKind}::text, (${gap})->>'kind', (${gap})->>${"input"},
    (SELECT coalesce(jsonb_agg(jsonb_build_array(a->>'channel', a->>'kind', a->>${"field"}, a->>${"label"})
        ORDER BY a->>'channel', a->>'kind', a->>${"field"}, a->>${"label"}), '[]'::jsonb)
      FROM jsonb_array_elements(coalesce((${gap})->'actions', '[]'::jsonb)) a))
  || CASE WHEN (${gap})->'actions' @> '[{"field":"approval"}]'::jsonb
    THEN jsonb_build_array((${gap})->>'holdKind') ELSE '[]'::jsonb END)::text)`;

const matches = (action: KernelGapAction, template: ActionTemplate) =>
  action.channel === template.channel &&
  action.kind === template.kind &&
  action.field === template.field &&
  action.label === template.label;

/**
 * The item's own action for a cluster answer. A pick among several choices
 * (an account, say) is never one answer for many records.
 */
export function clusterAction(
  actions: readonly KernelGapAction[],
  template: ActionTemplate,
): KernelGapAction | null {
  if (actions.length > 2) return null;
  const found = actions.filter((action) => matches(action, template));
  return found.length === 1 ? found[0]! : null;
}

/** A Member hold's approval of one exact Drift proposal. */
const isDriftApproval = (template: { field: string | null }) =>
  template.field === "approval";

/**
 * Whether a cluster answer may stand for later items: never a merge, a
 * rejection or an identity answer, whose evidence differs per pair
 * (ADR 0029 section 9), never a Drift approval, which approves only the
 * exact proposals a member saw, and never a purchaser answer.
 */
export const rememberable = (template: ActionTemplate) =>
  (template.channel === "assignment" || template.channel === "veto") &&
  !isDriftApproval(template) &&
  template.field !== ASK_BATCH_FIELD &&
  // Who bought an order is evidence about that Email alone.
  template.field !== "purchaser";

const driftScope = (subject: string): ScopeRef | null => {
  const match = /^drift:([^:]+):(.+)$/u.exec(subject);
  return match ? { kind: match[1]!, key: match[2]! } : null;
};

/**
 * Apply one offered action: a Drift approval approves its proposal by hash;
 * any other action is recorded as the Decision it names.
 */
export async function applyGapAction(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  action: KernelGapAction,
  writers: (tx: Database) => DecisionWriters = () => ({}),
): Promise<ApprovalOutcome> {
  const scope = action.field === "approval" ? driftScope(action.subject) : null;
  const proposalHash = z
    .object({ proposalHash: z.string() })
    .safeParse(action.value).data?.proposalHash;
  if (scope && proposalHash)
    return approveDrift(db, registry, actor, scope, proposalHash);
  await householdWrite(db, (tx) =>
    decide(
      tx,
      registry,
      actor,
      [
        {
          channel: action.channel,
          kind: action.kind,
          subject: action.subject,
          field: action.field,
          value: action.value ?? null,
        },
      ],
      writers(tx),
    ),
  );
  return "applied";
}

/** Current precedents: the newest set Decision on each precedent subject. */
async function readPrecedents(db: Database) {
  const rows = await repositoryQueries(db).execute<{
    subject: string;
    value: unknown;
  }>(sql`
    SELECT subject, value FROM (
      SELECT DISTINCT ON (subject) subject, kind, value FROM "Decision"
      WHERE subject LIKE 'precedent:%' AND channel = ${"assignment"} AND field = ${PRECEDENT_FIELD}
      ORDER BY subject, at DESC, id DESC
    ) current WHERE kind = ${"set"}`);
  return rows.rows.flatMap((row) => {
    const template = z.object({ action: actionTemplate }).safeParse(row.value)
      .data?.action;
    return template && rememberable(template)
      ? [{ clusterKey: row.subject.slice("precedent:".length), template }]
      : [];
  });
}

/**
 * Record a member's precedent for a cluster; applying it to the current
 * items is the caller's, and to later items this module's routine pass.
 */
export async function recordPrecedent(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  clusterKey: string,
  template: ActionTemplate,
): Promise<void> {
  await householdWrite(db, (tx) =>
    decide(tx, registry, actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: precedentSubject(clusterKey),
        field: PRECEDENT_FIELD,
        value: { action: template },
      },
    ]),
  );
  const pass = registry.passes.get(NEEDS_YOU_DECIDE);
  if (pass) {
    const { startPass } = await import("./pass");
    await startPass(db, pass);
  }
}

const PAGE = 20;

/**
 * Cubby's routine decisions on Needs you: the rewrites its Drift rules leave
 * to it, approved under their money read-back, then later items of clusters
 * a member answered. A precedent applies only Decisions on a column a
 * reconciler owns; it never approves a Drift proposal.
 */
export function needsYouDecidePass(registry: () => KernelRegistry): Pass {
  return definePass({
    name: NEEDS_YOU_DECIDE,
    window: "routine",
    async run(db, _cursor, claim) {
      const current = registry();
      let progressed = 0;
      try {
        const pending = await repositoryQueries(db).execute<{
          kind: string;
          key: string;
          proposalHash: string;
        }>(sql`
          SELECT p."scopeKind" AS kind, p."scopeKey" AS key, p."proposalHash"
          FROM "Drift" p JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
          WHERE s.gaps @> ${JSON.stringify([{ input: CUBBY_DRIFT_CHECK_INPUT }])}::jsonb
          ORDER BY p."scopeKind", p."scopeKey" LIMIT ${PAGE}`);
        for (const row of pending.rows) {
          checkPassPageTime(claim);
          await approveByCubby(
            db,
            current,
            { kind: row.kind, key: row.key },
            row.proposalHash,
          );
          progressed++;
        }
        if (progressed) return { cursor: null, done: false };
        // One round per start: an applied Decision leaves its item queued
        // for a rerun, and a rerun that keeps the gap waits for a later window.
        for (const { clusterKey, template } of await readPrecedents(db)) {
          const items = await readNeedsYou(db, current, {
            cluster: clusterKey,
            limit: PAGE,
          });
          for (const item of items.items) {
            checkPassPageTime(claim);
            const action = clusterAction(item.actions, template);
            if (!action || !kernelApplied(current, action)) continue;
            await applyGapAction(db, current, systemActor(), action);
          }
        }
        return { cursor: null, done: true };
      } finally {
        await wakeAfterCommit(db);
      }
    },
  });
}

/** An action the kernel writes without an entity's authored writer. */
function kernelApplied(registry: KernelRegistry, action: KernelGapAction) {
  if (isDriftApproval(action)) return false;
  if (!action.field) return true;
  const entity = action.subject.slice(0, action.subject.indexOf(":"));
  return [...registry.reconcilers.values()].some((reconciler) =>
    reconciler.writes.some(
      (target) =>
        (target.entity ?? target.name) === entity &&
        target.columns.includes(action.field!),
    ),
  );
}
