import { useDebouncedValue } from "@tanstack/react-pacer";
import type { ColumnFiltersState } from "@tanstack/react-table";
import { useCallback, useEffect, useState } from "react";

import {
  type Filter,
  type FilterBarField,
  filterStateKey,
  normalizeBarFilters,
} from "./filter-bar-core";

/** The pause ⌘K waits for too: longer reads as lag, shorter searches each letter. */
const TYPING_PAUSE_MS = 120;

interface UseFilterBarDraftArgs {
  /** Filters as the owning state (table columns, URL) currently has them. */
  externalFilters: Filter[];
  fields: FilterBarField[];
  /** Write accepted draft state back to the owner. */
  commit: (columnFilters: ColumnFiltersState) => void;
}

/**
 * Live apply for the filter panel and chips: there is no Apply. A pick commits
 * on the interaction; typing commits after `TYPING_PAUSE_MS`. Local edits, the
 * debounce, and the
 * reconciliation that keeps an external change (a saved view, a reset, a URL
 * restore) from being clobbered by an in-flight debounce.
 *
 * Shared by every manifest filter bar, table-backed or URL-backed. The three
 * subtleties below are the reason this is one implementation rather than two.
 */
export function useFilterBarDraft({
  externalFilters,
  fields,
  commit,
}: UseFilterBarDraftArgs) {
  const externalKey = filterStateKey(externalFilters);
  const [state, setState] = useState<{
    draftFilters: Filter[];
    externalKey: string;
    pendingKeys: string[];
  }>(() => ({
    draftFilters: externalFilters,
    externalKey,
    pendingKeys: [],
  }));
  const { draftFilters, pendingKeys } = state;
  const [debouncedDraftFilters] = useDebouncedValue(draftFilters, {
    wait: TYPING_PAUSE_MS,
  });

  const draftKey = filterStateKey(draftFilters);
  const debouncedDraftKey = filterStateKey(debouncedDraftFilters);
  if (externalKey !== state.externalKey) {
    const acknowledged = pendingKeys.indexOf(externalKey);
    // An owner acknowledgement can trail another keystroke. Only an actual
    // external change replaces the draft; unchanged props during a deferred
    // table transition cannot roll it back. State stays render-local when a
    // concurrent render is discarded.
    setState({
      externalKey,
      draftFilters: acknowledged < 0 ? externalFilters : draftFilters,
      pendingKeys: acknowledged < 0 ? [] : pendingKeys.slice(acknowledged + 1),
    });
  }

  const commitDraft = useCallback(
    (nextFilters: Filter[], updateDraft: boolean) => {
      // An empty text filter is real draft UI state but normalizes to no filter.
      // Compare the normalized key so an untouched input stays mounted.
      const { columnFilters: nextColumnFilters, externalKey: nextExternalKey } =
        normalizeBarFilters(nextFilters, fields);
      const shouldCommit =
        pendingKeys.at(-1) !== nextExternalKey &&
        (pendingKeys.length > 0 || nextExternalKey !== externalKey);
      if (!updateDraft && !shouldCommit) return;

      setState((previous) => ({
        ...previous,
        draftFilters: updateDraft ? nextFilters : previous.draftFilters,
        pendingKeys: shouldCommit
          ? [...previous.pendingKeys, nextExternalKey]
          : previous.pendingKeys,
      }));
      if (shouldCommit) commit(nextColumnFilters);
    },
    [commit, externalKey, fields, pendingKeys],
  );

  useEffect(() => {
    // Saved views, reset, and URL restoration can advance the owner while this
    // hook's debounced value still represents its previous draft. Only a
    // debounce that has caught up to the latest local draft may write back.
    if (debouncedDraftKey !== draftKey) return;
    commitDraft(debouncedDraftFilters, false);
  }, [commitDraft, debouncedDraftFilters, debouncedDraftKey, draftKey]);

  const handleChange = (nextFilters: Filter[]) => {
    const previousByField = new Map(
      draftFilters.map((filter) => [filter.field, filter]),
    );
    const nextByField = new Map(
      nextFilters.map((filter) => [filter.field, filter]),
    );
    const changedFields = new Set([
      ...previousByField.keys(),
      ...nextByField.keys(),
    ]);
    // Everything but typing commits on the interaction; only a text or
    // typed-values field waits for the debounce.
    const commitImmediately = [...changedFields].some((fieldKey) => {
      const previous = previousByField.get(fieldKey);
      const next = nextByField.get(fieldKey);
      if (
        JSON.stringify(previous?.values) === JSON.stringify(next?.values) &&
        previous?.operator === next?.operator
      ) {
        return false;
      }
      const field = fields.find((candidate) => candidate.key === fieldKey);
      return !next || (field?.type !== "text" && !field?.freeText);
    });

    if (commitImmediately) {
      commitDraft(nextFilters, true);
    } else {
      setState((previous) => ({ ...previous, draftFilters: nextFilters }));
    }
  };

  return { draftFilters, handleChange };
}
