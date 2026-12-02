import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { WorkQueueInput, WorkQueueRow } from "@cubby/schemas/work-queue";

import type { Database } from "~/server/db";
import { workQueueComposition } from "~/server/domains/work/service/work-queue-composition";
import {
  readWorkCausesWith,
  type WorkQueueComposition,
} from "~/server/generic/work-queue/repo/work-queue";

type FixtureRead = Omit<Parameters<typeof readWorkCausesWith>[2], "input"> & {
  input: WorkQueueInput;
};

/** Drive the same cause summary and record cursors as the web client in journeys. */
export async function readWorkQueueFixtureWith(
  db: Database,
  composition: WorkQueueComposition,
  read: FixtureRead,
) {
  const { pageSize, pageIndex, group: _group, sort, ...filters } = read.input;
  const order = sort?.[0]?.orderBy === "amount" ? "valuable" : "oldest";
  const input = { ...filters, order } as const;
  const causes = [];
  const items: WorkQueueRow[] = [];
  const incompleteSources = [];
  const incompleteProjectIds = new Set<string>();
  const incompleteDiagnosticSources = new Map();
  let cursor: string | null = null;
  let partial = false;
  do {
    const page = await readWorkCausesWith(db, composition, {
      ...read,
      input: { ...input, cursor: cursor ?? undefined },
    });
    causes.push(...page.causes);
    incompleteSources.push(...(page.coverage.incompleteSources ?? []));
    for (const id of page.coverage.incompleteProjectIds ?? [])
      incompleteProjectIds.add(id);
    for (const source of page.coverage.incompleteDiagnosticSources ?? [])
      incompleteDiagnosticSources.set(source.key, source);
    partial ||= Boolean(page.partialReason);
    cursor = page.nextCursor;
  } while (cursor);
  if (pageSize !== 0) {
    for (const cause of causes) {
      do {
        const page = await readWorkCausesWith(db, composition, {
          ...read,
          input: {
            ...input,
            cause: cause.key,
            limit: 100,
            cursor: cursor ?? undefined,
          },
        });
        items.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
    }
  }
  const offset = (pageIndex ?? 0) * (pageSize ?? 100);
  return {
    items: items.slice(offset, offset + (pageSize ?? 100)),
    causes,
    meta: {
      ...(partial
        ? {}
        : {
            totalCount: causes.reduce(
              (count, cause) => count + (cause.count ?? 0),
              0,
            ),
          }),
      incompleteSources,
      incompleteProjectIds: [...incompleteProjectIds],
      incompleteDiagnosticSources: [...incompleteDiagnosticSources.values()],
    },
  };
}

export async function readWorkQueueFixture(db: Database, read: FixtureRead) {
  return readWorkQueueFixtureWith(db, await workQueueComposition(), read);
}

export async function readMemberWorkRecordsFixture(
  db: Database,
  composition: WorkQueueComposition,
  memberPartyId: LedgerPartyId,
) {
  const { items } = await readWorkQueueFixtureWith(db, composition, {
    input: { view: "human" },
    memberPartyId,
    memberOnly: true,
  });
  const seen = new Set<string>();
  return items.flatMap((row) => {
    if (!row.entity || !row.id) return [];
    const id = row.id.toUpperCase();
    const key = [row.entity, id].join(":");
    if (seen.has(key)) return [];
    seen.add(key);
    return [
      {
        entity: row.entity,
        id,
        reason: row.reason,
        since: row.cause?.since ?? null,
      },
    ];
  });
}
