import { entityActionStates } from "@cubby/schemas/action-availability";
import { z } from "zod";

const rowActions = z.object({ actions: entityActionStates });

/**
 * The server's availability for `verb` on a row (`entity.list` rows and
 * `entity.detail` carry it). Undefined for a row from a read that does not
 * carry it, such as a nested subject; callers treat that as not offered.
 */
export function serverActionState(row: unknown, verb: string) {
  const parsed = rowActions.safeParse(row);
  return parsed.success
    ? parsed.data.actions.find((action) => action.id === verb)
    : undefined;
}

/** A negotiated edit needs the list capability and the row's permission. */
export function canEditListRow(
  actions: readonly string[] | undefined,
  row: unknown,
) {
  return (
    actions === undefined ||
    (actions.includes("edit") &&
      serverActionState(row, "edit")?.enabled === true)
  );
}

/**
 * Why the server refuses `verb` on any of these rows, or null. Negotiated
 * write actions also need an answer for the current row.
 */
export function serverRefusal(
  rows: readonly unknown[],
  verb: string,
  requireAnswer = false,
): string | null {
  for (const row of rows) {
    const state = serverActionState(row, verb);
    if (requireAnswer && state === undefined)
      return "This action has not been confirmed for this record.";
    if (state?.enabled === false)
      return state.reason ?? "Not available for this record.";
  }
  return null;
}
