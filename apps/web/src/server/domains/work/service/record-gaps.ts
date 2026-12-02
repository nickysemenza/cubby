/**
 * The Member session worklist (ADR 0031): the Work queue's agent rows over
 * every entity, each gap named by its field and annotated with Cubby's own
 * owed field Ask, so a session never researches what it cannot settle and
 * sees where the Worker is already asking.
 */
import { dataCheck, dataCheckPresentation } from "@cubby/schemas/data-quality";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import type { RecordGapsPage } from "@cubby/schemas/kernel/work";
import { workQueueInput } from "@cubby/schemas/work-queue";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { readOwedFieldAsks } from "~/server/domains/work/repo/record-gap-asks";
import { workReadTransaction } from "~/server/generic/work-queue/repo/work-read-transaction";
import { currentParty } from "~/server/http/request-context";
import { jsonCursor } from "~/server/lib/json-cursor";
import { sha256Text } from "~/server/lib/sha256-text";

import { readWorkQueue } from "./work-queue-read";

type RecordGapsInput = {
  entity?: readonly ShortcodeEntity[];
  order: "valuable" | "oldest";
  workClass?: "agent_work" | "evidence_wait";
  cursor?: string;
  limit: number;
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

const retryPrefix = "gap-retry1.";
const retryCursor = jsonCursor(
  z.object({
    scope: z.string(),
    after: z.string().startsWith("gaps1.").nullable(),
    size: z.union([z.literal(25), z.literal(5), z.literal(1)]),
  }),
  { prefix: retryPrefix, invalid: "Invalid gap retry cursor" },
);

/** A rolled-back slice delivered no keys. Retry its original position at decreasing scan sizes. */
export function readRecordGaps(
  db: Database,
  viewer: UserId,
  input: RecordGapsInput,
) {
  const retry = input.cursor?.startsWith(retryPrefix)
    ? retryCursor.decode(input.cursor)
    : null;
  const scope = sha256Text(
    JSON.stringify([
      viewer,
      [...new Set(input.entity ?? [])].sort(),
      input.order,
      input.workClass,
    ]),
  );
  if (retry && retry.scope !== scope)
    throw new Error("Gap continuation belongs to another selection");
  const after = retry ? (retry.after ?? undefined) : input.cursor;
  const size = retry?.size ?? Math.max(25, Math.min(input.limit, 100));
  let admitted = false;
  return workReadTransaction<RecordGapsPage>(
    db,
    async (tx) => {
      const party = await currentParty(tx, viewer);
      admitted = true;
      const page = await readGapSlice(
        tx,
        party?.id ?? null,
        { ...input, cursor: after },
        size,
      );
      if (retry && page.nextCursor)
        page.nextCursor = retryCursor.encode({
          ...retry,
          after: page.nextCursor,
        });
      return page;
    },
    () => {
      if (!admitted || size === 1) return;
      return {
        items: [],
        coverage: {},
        knownCount: 0,
        partialReason: "time_budget",
        nextCursor: retryCursor.encode({
          scope,
          after: after ?? null,
          size: size > 25 ? 25 : size > 5 ? 5 : 1,
        }),
      };
    },
  );
}

async function readGapSlice(
  db: Database,
  memberPartyId: LedgerPartyId | null,
  input: RecordGapsInput,
  scanSize: number,
): Promise<RecordGapsPage> {
  const queue = await readWorkQueue(db, {
    input: workQueueInput.parse({
      view: input.workClass === "evidence_wait" ? "external" : "agent",
      sort: ORDER[input.order],
      pageSize: input.limit,
      ...(input.entity ? { entity: [...input.entity] } : {}),
    }),
    memberPartyId,
    memberOnly: true,
    gapPage: { order: input.order, cursor: input.cursor, scanSize },
  });
  const rows = queue.items.map((row) => {
    if (!row.entity || !row.id)
      throw new Error("Admitted Work gap has no live record");
    return { ...row, entity: row.entity, id: row.id };
  });
  const owed = await readOwedFieldAsks(
    db,
    rows.map((row) => row.id),
  );
  const byRecord = new Map<string, Map<string, "queued" | "unknown">>();
  for (const ask of owed) {
    const fields =
      byRecord.get(ask.shortcode) ?? new Map<string, "queued" | "unknown">();
    fields.set(ask.field, ask.state);
    byRecord.set(ask.shortcode, fields);
  }
  return {
    nextCursor: queue.meta.nextCursor ?? null,
    ...(queue.meta.partialReason
      ? {
          knownCount: queue.meta.totalCount,
          partialReason: queue.meta.partialReason,
        }
      : { totalCount: queue.meta.totalCount }),
    coverage: {
      incompleteProjectIds: queue.meta.incompleteProjectIds,
      incompleteDiagnosticSources: queue.meta.incompleteDiagnosticSources,
      incompleteSources: queue.meta.incompleteSources,
    },
    items: rows.map((row) => {
      const asks =
        byRecord.get(row.id) ?? new Map<string, "queued" | "unknown">();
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
