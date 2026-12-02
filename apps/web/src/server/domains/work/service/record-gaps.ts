/**
 * The Member session worklist (ADR 0031): the Work queue's agent rows over
 * every entity, each gap named by its field and annotated with Cubby's own
 * owed field Ask, so a session never researches what it cannot settle and
 * sees where the Worker is already asking.
 */
import { dataCheck, dataCheckPresentation } from "@cubby/schemas/data-quality";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { RecordGapsPage } from "@cubby/schemas/kernel/work";
import { workQueueInput } from "@cubby/schemas/work-queue";

import type { Database } from "~/server/db/database";
import { readOwedFieldAsks } from "~/server/domains/work/repo/record-gap-asks";

import { readWorkQueue } from "./work-queue-read";

type RecordGapsInput = {
  entity?: readonly ShortcodeEntity[];
  order: "valuable" | "oldest";
  workClass?: "agent_work" | "evidence_wait";
  pageIndex: number;
  pageSize: number;
};

const ORDER = {
  valuable: [
    { orderBy: "amount", direction: "desc" },
    { orderBy: "date", direction: "asc" },
  ],
  oldest: [{ orderBy: "date", direction: "asc" }],
} as const;

const placedField = (check: string): string | null => {
  const parsed = dataCheck.safeParse(check);
  if (!parsed.success) return null;
  const placement = dataCheckPresentation[parsed.data].placement;
  return "field" in placement ? placement.field : null;
};

const fieldLabel = (entity: ShortcodeEntity, field: string) =>
  entityFieldModels[entity].fields.find((model) => model.key === field)
    ?.label ?? field;

export async function readRecordGaps(
  db: Database,
  memberPartyId: LedgerPartyId | null,
  input: RecordGapsInput,
): Promise<RecordGapsPage> {
  const queue = await readWorkQueue(db, {
    input: workQueueInput.parse({
      view: input.workClass === "evidence_wait" ? "external" : "agent",
      sort: ORDER[input.order],
      pageIndex: input.pageIndex,
      pageSize: input.pageSize,
      ...(input.entity ? { entity: [...input.entity] } : {}),
    }),
    memberPartyId,
    memberOnly: true,
  });
  const listed = queue.items.flatMap((row) =>
    row.entity && row.id ? [{ ...row, entity: row.entity, id: row.id }] : [],
  );
  // Email and Product gaps come from their owners. Recheck other scored
  // records against current evidence before offering their checks.
  const { liveFailingChecks } =
    await import("~/server/generic/data-quality/repo/stored");
  const live = await liveFailingChecks(
    db,
    listed
      .filter(
        (row) =>
          row.entity !== "email" &&
          row.entity !== "product" &&
          row.gaps.length > 0,
      )
      .map((row) => ({ entity: row.entity, shortcode: row.id })),
  );
  const rows = listed.flatMap((row) => {
    const failing = live.get(row.id);
    if (!failing) return [row];
    const gaps = row.gaps.filter(
      (gap) =>
        !dataCheck.safeParse(gap.check).success || failing.has(gap.check),
    );
    return gaps.length || !row.gaps.length ? [{ ...row, gaps }] : [];
  });
  const owed = await readOwedFieldAsks(
    db,
    rows.map((row) => row.id),
  );
  return {
    ...(queue.meta.totalCount === undefined
      ? { partialReason: "incomplete_sources" as const }
      : { totalCount: queue.meta.totalCount }),
    meta: { hasNextPage: queue.meta.hasNextPage },
    coverage: {
      incompleteProjectIds: queue.meta.incompleteProjectIds,
      incompleteDiagnosticSources: queue.meta.incompleteDiagnosticSources,
      incompleteSources: queue.meta.incompleteSources,
    },
    items: rows.map((row) => {
      const asks = new Map(
        owed
          .filter((ask) => ask.shortcode === row.id)
          .map((ask) => [ask.field, ask.state]),
      );
      const checks = row.gaps.map((gap) => {
        const field = placedField(gap.check);
        return {
          check: gap.check,
          field,
          label: gap.message,
          ask: (field && asks.get(field)) || null,
        };
      });
      const named = new Set(checks.map((gap) => gap.field));
      return {
        entity: row.entity,
        shortcode: row.id,
        name: row.name,
        reason: row.reason,
        cause: row.cause ?? null,
        gaps: [
          ...checks,
          ...[...asks]
            .filter(([field]) => !named.has(field))
            .map(([field, state]) => ({
              check: null,
              field,
              label: fieldLabel(row.entity, field),
              ask: state,
            })),
        ],
        date: row.date,
        amount: row.amount,
      };
    }),
  };
}
