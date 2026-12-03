import { entityRefKey } from "@cubby/schemas/entity";
import type {
  ImpactItem,
  PreviewOperation,
  PublicImpactItem,
} from "@cubby/schemas/entity-integrity";
import {
  previewOperationSchema,
  toPublicImpact,
} from "@cubby/schemas/entity-integrity";
import { parseEntityRef } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db";
import { previewGeneratedRelationMutation } from "~/server/generated/entity-relation-bindings.gen";
import {
  generatedEntityRelationItemIds,
  generatedEntityRelationTarget,
  type GeneratedEntityRelationCommand,
} from "~/server/generated/entity-relation-contracts.gen";
import {
  lookupShortcodes,
  resolveLiveShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

/**
 * Transport-neutral attach/detach preview dispatch. Each planner shares the mutation's
 * predicate, but mutations still re-check inside their own transaction.
 */
type Planned = {
  blockers: ImpactItem[];
  changes: ImpactItem[];
  sideEffects?: ImpactItem[];
};

const EMPTY_PLAN: Planned = { blockers: [], changes: [] };

type PreviewPlan = {
  planned: Planned;
  publicIdByEntityId: Map<string, string>;
  unresolved?: string[];
};

export async function previewOperation(
  db: Database,
  command: GeneratedEntityRelationCommand,
  now: Date,
): Promise<PreviewOperation> {
  const codes = generatedEntityRelationItemIds(command);
  const targetEntity = generatedEntityRelationTarget(command);
  const [parentIds, targetIds] = await Promise.all([
    resolveLiveShortcodes(db, [command.id], command.entity),
    resolveLiveShortcodes(db, codes, targetEntity),
  ]);
  const parentId = parentIds.get(command.id);
  const targets = codes.flatMap((code) => {
    const id = targetIds.get(code);
    return id ? [id] : [];
  });
  const unresolved = [
    ...(parentIds.has(command.id) ? [] : [command.id]),
    ...codes.filter((code) => !targetIds.has(code)),
  ];

  let plan: PreviewPlan;
  if (unresolved.length === 0) {
    const planned = await previewGeneratedRelationMutation(
      db,
      command,
      // All requested shortcodes resolved before entering this branch.
      parentId!,
      targets,
    );
    const refs = [
      parseEntityRef(command.entity, parentId!),
      ...targets.map((id) => parseEntityRef(targetEntity, id)),
    ];
    const publicCodes = await lookupShortcodes(db, refs);
    const publicIdByEntityId = new Map(
      refs.flatMap(({ entity, id }) => {
        const code = publicCodes.get(entityRefKey(entity, id));
        return code ? [[id, code] as const] : [];
      }),
    );
    plan = { planned, publicIdByEntityId };
  } else {
    plan = {
      planned: EMPTY_PLAN,
      publicIdByEntityId: new Map(),
      unresolved,
    };
  }

  const { planned, publicIdByEntityId } = plan;
  return previewOperationSchema.parse({
    operation: command.action,
    entity: command.entity,
    relation: command.relation,
    targetCount: command.items.length,
    canProceed: planned.blockers.length === 0 && !plan.unresolved,
    blockers: [
      ...planned.blockers.map((item) => publicImpact(item, publicIdByEntityId)),
      ...(plan.unresolved
        ? [unresolvedBlocker(command.relation, plan.unresolved)]
        : []),
    ],
    changes: planned.changes.map((item) =>
      publicImpact(item, publicIdByEntityId),
    ),
    sideEffects: (planned.sideEffects ?? []).map((item) =>
      publicImpact(item, publicIdByEntityId),
    ),
    generatedAt: now.toISOString(),
  });
}

const unresolvedBlocker = (entity: string, codes: string[]): ImpactItem => ({
  code: "block-unresolved-target",
  effect: "block",
  label: `unknown ${entity}: ${codes.join(", ")}`,
  description: `No live ${entity} matches ${codes.join(", ")}. The code is well-formed, so it was deleted or never existed.`,
  total: codes.length,
  byTargetId: Object.fromEntries(codes.map((code) => [code, 1])),
});

const publicImpact = (
  item: ImpactItem,
  publicIdByEntityId: ReadonlyMap<string, string>,
): PublicImpactItem => toPublicImpact(item, publicIdByEntityId, "drop");
