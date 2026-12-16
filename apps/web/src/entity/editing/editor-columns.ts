import type { CompiledEditSection } from "@cubby/schemas/entity-definitions/definition-constants";

/** Fewer groups than this read faster in one column than across two. */
const MIN_SPREAD_GROUPS = 4;
/** The image block's share of the second column, in field rows. */
const MEDIA_ROWS = 4;

/** Whether an intent's fields fill enough groups to use a wide, two-column editor. */
export function editorSpreads(
  sections: readonly CompiledEditSection[],
  fieldKeys: readonly string[],
): boolean {
  return (
    sections.filter((section) =>
      section.fields.some((key) => fieldKeys.includes(key)),
    ).length >= MIN_SPREAD_GROUPS
  );
}

/**
 * The group that starts the second column. Groups keep their declared order,
 * so reading and Tab order run down the first column, then the second. The
 * caller fixes this once per editor: a later fold must not move a group out
 * from under the person using it.
 */
export function secondColumnStart(
  groups: readonly { id: string; rows: number }[],
  hasMedia: boolean,
): string | undefined {
  const total =
    groups.reduce((sum, group) => sum + group.rows, 0) +
    (hasMedia ? MEDIA_ROWS : 0);
  let before = 0;
  let best: { id: string; height: number } | undefined;
  for (const [index, group] of groups.entries()) {
    const height = Math.max(before, total - before);
    if (index > 0 && (!best || height < best.height))
      best = { id: group.id, height };
    before += group.rows;
  }
  return best?.id;
}
