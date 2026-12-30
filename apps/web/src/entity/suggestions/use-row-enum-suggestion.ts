import type { FieldSuggestion } from "@cubby/schemas/ai";
import { useDebouncedValue } from "@tanstack/react-pacer";
import type { UseQueryOptions } from "@tanstack/react-query";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import {
  type FieldValues,
  type Path,
  type PathValue,
  type UseFormReturn,
} from "react-hook-form";

import { FIELD_SUGGEST_DEBOUNCE_MS } from "./field-suggestion";

/** Placeholder key for a row that is not askable yet (see `opts`); never fetched. */
const IDLE_QUERY_KEY = ["row-enum-suggestion", "idle"] as const;

export interface UseRowEnumSuggestionResult {
  suggestion: FieldSuggestion | null;
  isPending: boolean;
  questionKey: string;
  /** The row's current value already equals the suggestion. */
  applied: boolean;
  /** Applies only on an explicit choice. */
  apply: () => void;
}

/**
 * The generic "ask about one enum cell inside an array-editor row" pipeline
 * behind `ExternalIdKindSuggestion` — and, per its own module doc, any
 * future per-row enum a bulk editor grows. Distinct from
 * `useAutoFieldSuggestion` (`FieldSuggestionProvider`'s per-form batch
 * pipeline): a row has no entity-wide provider to share, so this hook owns
 * its own debounce → query → review loop directly against one
 * `ai.*.queryOptions` factory.
 */
export function useRowEnumSuggestion<
  TFieldValues extends FieldValues,
  TBasis,
  // Inferred from `queryOptions`'s actual return type (the operation
  // catalog brands each descriptor's query key on its input shape) rather
  // than fixed to `readonly unknown[]` here, which `useQuery` rejects as an
  // unrelated, wider key type.
  TQueryKey extends readonly unknown[],
>({
  queryOptions,
  basis,
  enabled = true,
  form,
  path,
}: {
  /** Builds this row's query options from the (debounced) basis — typically
   * `ai.<operation>.queryOptions(basis)`. */
  queryOptions: (
    basis: TBasis,
  ) => UseQueryOptions<
    FieldSuggestion | null,
    Error,
    FieldSuggestion | null,
    TQueryKey
  >;
  basis: TBasis;
  enabled?: boolean;
  form: UseFormReturn<TFieldValues>;
  path: Path<TFieldValues>;
}): UseRowEnumSuggestionResult {
  const [debouncedBasis] = useDebouncedValue(basis, {
    wait: FIELD_SUGGEST_DEBOUNCE_MS,
  });
  const questionKey = JSON.stringify(basis);
  const settled = questionKey === JSON.stringify(debouncedBasis);
  // Build the real options only once the row is askable: the operation's
  // `queryOptions` validates its input eagerly, so a not-yet-fillable row
  // (blank source, one-character identifier) would throw out of render
  // before `enabled: false` ever mattered — the crash that took down the
  // whole product dialog on "Add external ID".
  const askable = enabled && settled;
  const opts = askable ? queryOptions(debouncedBasis) : null;
  const innerFn =
    opts?.queryFn !== undefined && opts.queryFn !== skipToken
      ? opts.queryFn
      : null;
  // Our own (unbranded) key type so the idle placeholder and the caller's
  // branded key share one `useQuery` call; the caller's `queryFn` still
  // receives its own key through the context it was written for. The
  // caller's other options (stale/gc policy, persister) are typed against
  // its branded key and are not carried over — the row hint is a transient
  // ask and the answer is already cached at the AI gateway by request body.
  const query = useQuery<
    FieldSuggestion | null,
    Error,
    FieldSuggestion | null,
    readonly unknown[]
  >({
    queryKey: opts?.queryKey ?? IDLE_QUERY_KEY,
    queryFn:
      opts && innerFn
        ? (context) => innerFn({ ...context, queryKey: opts.queryKey })
        : skipToken,
    enabled: askable,
    retry: false,
    meta: { ...opts?.meta, silentErrors: true },
  });
  const suggestion = settled ? (query.data ?? null) : null;

  const applied =
    suggestion?.value != null && form.getValues(path) === suggestion.value;

  const apply = useCallback(() => {
    if (!suggestion?.value) return;
    // SAFETY: the caller binds this path to the same enum as the suggestion.
    form.setValue(
      path,
      suggestion.value as PathValue<TFieldValues, Path<TFieldValues>>,
      { shouldDirty: true, shouldTouch: true },
    );
  }, [suggestion, form, path]);

  return {
    suggestion,
    isPending: query.isFetching,
    questionKey,
    applied,
    apply,
  };
}
