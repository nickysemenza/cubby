/** Authored field Decisions use the same entity writer as an ordinary edit. */
import { parseEntityRef } from "@cubby/schemas/identifiers";

import { fieldReviewPlan } from "~/server/ai/fields/repo/plan";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { createAppError } from "~/server/errors/app-error";
import { lookupShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { DecisionWriters } from "~/server/kernel/decide";

export const authoredFieldWriter =
  (context: EntityKernelContext): NonNullable<DecisionWriters["field"]> =>
  async (db, record, decision) => {
    const target = fieldReviewPlan(record.entity, decision.field);
    // A member's assignment on its own record names any field; only
    // fields an ordinary edit writes can take one.
    if (!target)
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        `${record.entity} has no editable field ${decision.field} to decide.`,
      );
    const codes = await lookupShortcodes(db, [
      parseEntityRef(target.entity.entity, record.id),
    ]);
    let value = decision.kind === "set" ? decision.value : null;
    if (target.field.reference && typeof value === "string") {
      const refs = await lookupShortcodes(db, [
        parseEntityRef(target.field.reference, value),
      ]);
      value = refs.get(`${target.field.reference}:${value}`) ?? value;
    }
    await executeEntity(
      { ...context, db },
      entityCommandSchema.parse({
        action: "update",
        entity: target.entity.entity,
        id: codes.get(`${target.entity.entity}:${record.id}`),
        data: { [decision.field]: value },
      }),
    );
  };
