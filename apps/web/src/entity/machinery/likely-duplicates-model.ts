import {
  LIKELY_DUPLICATES_CLUSTER_KEY,
  type DuplicateCauseRef,
  type DuplicateMember,
  type DuplicateRow,
  type DuplicatesListOutput,
  type DuplicateTypeGroup,
  type KeepSeparateDuplicatesOutput,
  type KeepSeparateSkippedRow,
} from "@cubby/schemas/duplicates";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { formatCount } from "~/lib/number-format";

export { LIKELY_DUPLICATES_CLUSTER_KEY };

const KEEP_SEPARATE_BATCH_SIZE = 100;

export const isLikelyDuplicatesCluster = (
  clusterKey: string | null | undefined,
): boolean => clusterKey === LIKELY_DUPLICATES_CLUSTER_KEY;

export type FactCell =
  | { readonly kind: "same"; readonly value: string }
  | {
      readonly kind: "diff";
      readonly lines: readonly {
        readonly id: string;
        readonly memberLabel: string;
        readonly value: string;
      }[];
    };

export type DuplicateTableSection = {
  readonly entity: ShortcodeEntity;
  readonly label: string;
  readonly ownCount: number;
  readonly nestedCount: number;
  readonly factColumns: readonly {
    readonly key: string;
    readonly label: string;
  }[];
  readonly rows: readonly {
    readonly row: DuplicateRow;
    readonly depth: number;
    readonly orphanCause: DuplicateCauseRef | null;
    readonly parentLabel: string | null;
    readonly sameFactSchemaAsTable: boolean;
  }[];
};

/** Members in display order: target first for a group, stored order for a pair. */
export function orderedMembers(row: DuplicateRow): readonly DuplicateMember[] {
  if (row.kind !== "group") return row.members;
  const targetIndex = row.members.findIndex((m) => m.role === "target");
  if (targetIndex <= 0) return row.members;
  return [
    row.members[targetIndex]!,
    ...row.members.slice(0, targetIndex),
    ...row.members.slice(targetIndex + 1),
  ];
}

const memberLabel = (m: DuplicateMember) => {
  const name = m.label?.trim();
  return name ? `${name} (${m.id})` : m.id;
};

export function describeDuplicateRow(row: DuplicateRow): string {
  const [first, ...rest] = orderedMembers(row);
  return `${entityRoster[row.entity].singular}: ${memberLabel(first!)} and ${rest.map(memberLabel).join(", ")}`;
}

export function collectDeclaredFacts(rows: readonly DuplicateRow[]) {
  const cols: { key: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const member of row.members) {
      for (const { key, label } of member.facts) {
        if (!seen.has(key)) {
          seen.add(key);
          cols.push({ key, label });
        }
      }
    }
  }
  return cols;
}

/** Shared value once; differing values one per member line in Records order. */
export function presentRowFact(row: DuplicateRow, factKey: string): FactCell {
  const lines = orderedMembers(row).map((member) => ({
    id: member.id,
    memberLabel: memberLabel(member),
    value: member.facts.find((f) => f.key === factKey)?.value.trim() || "—",
  }));
  const first = lines[0]?.value ?? "—";
  return lines.every((line) => line.value === first)
    ? { kind: "same", value: first }
    : { kind: "diff", lines };
}

function pairKeyOf(row: DuplicateRow): string | null {
  if (row.kind !== "pair" || row.members.length !== 2) return null;
  const [a, b] = row.members;
  return a!.id <= b!.id ? `${a!.id}|${b!.id}` : `${b!.id}|${a!.id}`;
}

function nestSectionGroups(
  groups: readonly DuplicateTypeGroup[],
  pickRows: (group: DuplicateTypeGroup) => readonly DuplicateRow[],
  appliedIds: ReadonlySet<string>,
) {
  const visible = groups.map((group) => ({
    group,
    rows: pickRows(group).filter((row) => !appliedIds.has(row.id)),
  }));
  const allRows = visible.flatMap((v) => v.rows);
  const byId = new Map(allRows.map((row) => [row.id, row]));
  const byPair = new Map<string, DuplicateRow>();
  for (const row of allRows) {
    const pk = pairKeyOf(row);
    if (pk) byPair.set(`${row.entity}::${pk}`, row);
  }

  const parentById = new Map<string, string>();
  const childrenByParent = new Map<string, DuplicateRow[]>();
  for (const row of allRows) {
    const { cause } = row;
    if (!cause) continue;
    const parent =
      (cause.questionId ? byId.get(cause.questionId) : undefined) ??
      byPair.get(`${cause.entity}::${cause.pairKey}`);
    if (!parent || parent.id === row.id) continue;
    parentById.set(row.id, parent.id);
    const siblings = childrenByParent.get(parent.id) ?? [];
    siblings.push(row);
    childrenByParent.set(parent.id, siblings);
  }

  const sections: DuplicateTableSection[] = [];
  for (const { group, rows } of visible) {
    const topLevel = rows.filter((row) => !parentById.has(row.id));
    if (topLevel.length === 0) continue;
    const factColumns = collectDeclaredFacts(topLevel);
    const colKeys = new Set(factColumns.map((c) => c.key));
    const displayRows: DuplicateTableSection["rows"][number][] = [];
    let nestedCount = 0;

    const visit = (
      row: DuplicateRow,
      depth: number,
      parent: DuplicateRow | null,
    ) => {
      if (depth > 0) nestedCount += 1;
      displayRows.push({
        row,
        depth,
        orphanCause: depth === 0 && row.cause ? row.cause : null,
        parentLabel: parent ? describeDuplicateRow(parent) : null,
        sameFactSchemaAsTable:
          depth === 0 ||
          collectDeclaredFacts([row]).every((f) => colKeys.has(f.key)),
      });
      for (const child of childrenByParent.get(row.id) ?? []) {
        visit(child, depth + 1, row);
      }
    };

    for (const row of topLevel) visit(row, 0, null);
    sections.push({
      entity: group.entity,
      label: group.label,
      ownCount: topLevel.length,
      nestedCount,
      factColumns,
      rows: displayRows,
    });
  }

  return { sections, rows: allRows };
}

export function buildDuplicateListLayout(
  groups: readonly DuplicateTypeGroup[],
  appliedIds: ReadonlySet<string> = new Set(),
) {
  const listed = nestSectionGroups(groups, (g) => g.rows, appliedIds);
  const possible = nestSectionGroups(groups, (g) => g.possibleRows, appliedIds);
  return {
    listedSections: listed.sections,
    possibleSections: possible.sections,
    listedRows: listed.rows,
    possibleRows: possible.rows,
    listedCount: listed.rows.length,
    possibleCount: possible.rows.length,
  };
}

export function reconcileSelectionByDigest(
  selected: ReadonlyMap<string, string>,
  listedRows: readonly DuplicateRow[],
): Map<string, string> {
  if (selected.size === 0) return new Map();
  const digestById = new Map(listedRows.map((r) => [r.id, r.digest]));
  const next = new Map<string, string>();
  for (const [id, digest] of selected) {
    if (digestById.get(id) === digest) next.set(id, digest);
  }
  return next;
}

export function toggleRowsSelection(
  selected: ReadonlyMap<string, string>,
  rows: readonly DuplicateRow[],
  checked: boolean,
): Map<string, string> {
  const next = new Map(selected);
  for (const row of rows) {
    if (checked) next.set(row.id, row.digest);
    else next.delete(row.id);
  }
  return next;
}

/**
 * Send keep-separate calls in chunks up to `batchSize` (server cap: 100).
 * A failure part-way preserves earlier applied and skipped results alongside the error.
 */
export async function runKeepSeparateBatched(
  questionIds: readonly string[],
  runBatch: (
    ids: readonly string[],
  ) => Promise<KeepSeparateDuplicatesOutput> | KeepSeparateDuplicatesOutput,
  batchSize = KEEP_SEPARATE_BATCH_SIZE,
): Promise<{
  readonly outcome: KeepSeparateDuplicatesOutput;
  readonly error: unknown;
}> {
  const uniqueIds = [...new Set(questionIds)];
  const appliedIds: string[] = [];
  const skipped: KeepSeparateSkippedRow[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += batchSize) {
    try {
      const result = await runBatch(
        uniqueIds.slice(offset, offset + batchSize),
      );
      appliedIds.push(...result.appliedIds);
      skipped.push(...result.skipped);
    } catch (error) {
      return { outcome: { appliedIds, skipped }, error };
    }
  }
  return { outcome: { appliedIds, skipped }, error: null };
}

export function applyKeepSeparateOutcome(
  current: {
    readonly appliedIds: ReadonlySet<string>;
    readonly skippedById: ReadonlyMap<string, KeepSeparateSkippedRow>;
    readonly selected: ReadonlyMap<string, string>;
  },
  outcome: KeepSeparateDuplicatesOutput,
) {
  const appliedIds = new Set(current.appliedIds);
  const skippedById = new Map(current.skippedById);
  const selected = new Map(current.selected);

  for (const id of outcome.appliedIds) {
    appliedIds.add(id);
    skippedById.delete(id);
    selected.delete(id);
  }
  for (const skipped of outcome.skipped) {
    selected.delete(skipped.questionId);
    skippedById.set(skipped.questionId, skipped);
  }

  const applied = outcome.appliedIds.length;
  const skipped = outcome.skipped.length;
  const notice =
    applied > 0 && skipped > 0
      ? `Kept ${formatCount(applied)} separate · ${formatCount(skipped)} skipped.`
      : applied > 0
        ? `Kept ${formatCount(applied)} separate.`
        : skipped > 0
          ? `${countLabel(skipped, "row", { formatted: true })} skipped.`
          : null;

  return { appliedIds, skippedById, selected, notice };
}

export function duplicateRowToCompareQuestion(
  row: DuplicateRow,
): NeedsYouQuestionWire {
  const [primary, ...others] = orderedMembers(row);
  const toRef = (m: DuplicateMember) => ({
    entity: m.entity,
    id: m.id,
    label: m.label,
  });
  const isPair = row.kind === "pair" && others.length === 1;
  return {
    id: row.id,
    kind: "duplicate_or_conflict",
    clusterKey: LIKELY_DUPLICATES_CLUSTER_KEY,
    clusterCount: 1,
    prompt: "Compare records",
    createdAt: row.createdAt,
    urgency: "missing_fact",
    primaryRef: toRef(primary!),
    secondaryRef: isPair ? toRef(others[0]!) : null,
    ...(isPair ? {} : { candidateRefs: others.map(toRef) }),
    actions: [
      {
        id: "keep_separate",
        kind: "keep_distinct",
        label: "Keep separate",
        standing: false,
      },
    ],
  };
}

export function filterDuplicatesListByDomain(
  data: DuplicatesListOutput | undefined,
  domain: string | undefined,
): DuplicatesListOutput | undefined {
  if (!data || !domain) return data;
  const groups = data.groups.filter(
    (g) => entityRoster[g.entity].domain === domain,
  );
  return {
    totalCount: groups.reduce((sum, g) => sum + g.count, 0),
    possibleCount: groups.reduce((sum, g) => sum + g.possibleRows.length, 0),
    groups,
  };
}
