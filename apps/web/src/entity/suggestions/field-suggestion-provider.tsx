import type {
  FieldSuggestion,
  FieldSuggestionOutcome,
} from "@cubby/schemas/ai";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  isPurchaseAdjustmentExpense,
  resolveExpenseLineKind,
} from "@cubby/schemas/expense-line-kind";
import {
  fieldEnvelope,
  fieldValueOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import { useQueryClient } from "@tanstack/react-query";

import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
type FieldResolutions = Record<string, ReadableFieldEnvelope>;
import { useDebouncedValue } from "@tanstack/react-pacer";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type FieldValues,
  type Path,
  type PathValue,
  useFormContext,
  useFormState,
  type UseFormReturn,
  useWatch,
} from "react-hook-form";
import { z } from "zod";

import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";

import {
  basisValueOf,
  type EntitySuggestionsOperations,
  type FieldSuggestionSource,
  FIELD_SUGGEST_DEBOUNCE_MS,
  financeSuggestionEntityId,
  savedRecordShortcode,
  isBasisSufficient,
  useEntitySuggestionsQuery,
} from "./field-suggestion";
import {
  actionableSuggestion,
  SuggestionVisitProvider,
} from "./suggestion-review";
import { suggestionContextKeys, suggestTargetsFor } from "./suggestion-targets";
import { useFinanceCategoryApply } from "./use-finance-category-apply";

export interface FieldSuggestionContextValue {
  readonly requestSuggestions?: () => Promise<void>;
  readonly questionKey: string;
  readonly entity: ShortcodeEntity;
  readonly mode: "create" | "edit";
  readonly entityId?: string;
  readonly editorScope?: string;
  readonly suggestions: Record<string, FieldSuggestion | null>;
  readonly isFetching: boolean;
  /** Saved evidence stays inspectable even when draft dependencies change. */
  readonly recordId?: string;
  readonly savedResolutions: FieldResolutions;
  readonly resolutionFor: (field: string) => ReadableFieldEnvelope | null;
  readonly outcomeFor: (field: string) => FieldSuggestionOutcome | null;
  /** The field's own current value, as `useEntitySuggestionsQuery` would see
   * it — what the always-visible mark compares a proposal against. */
  readonly currentValueFor: (field: string) => string | null;
  /** Records that `field`'s current value is this provider's own write, still
   * untouched — the next basis snapshot sends `null` for it instead of
   * parroting it back (see the module doc comment). */
  markAutoFilled: (field: string, value: string) => void;
  /** Called once the field is dirtied — by a manual edit or `apply()` — so its
   * real value rejoins the basis. */
  clearAutoFilled: (field: string) => void;
  /** Whether `field` currently holds this provider's own untouched write. */
  isAutoFilled: (field: string, value: string | null) => boolean;
  readonly applyFinanceCategory: ReturnType<
    typeof useFinanceCategoryApply
  >["apply"];
}

interface FinanceEditorIdentity {
  readonly entity: ShortcodeEntity;
  readonly mode: "create" | "edit";
  readonly entityId?: string;
  readonly editorScope?: string;
}

export function sameFinanceEditor(
  current: FinanceEditorIdentity | null,
  expected: FinanceEditorIdentity,
) {
  return (
    current?.entityId === expected.entityId &&
    current?.entity === expected.entity &&
    current?.mode === expected.mode &&
    current?.editorScope === expected.editorScope
  );
}

/**
 * Resets a field's default value to what the finance-category RPC persisted,
 * while keeping any newer unsaved draft the user typed while the request was
 * in flight. Shared between single-field and batch finance applies.
 */
export function resetAppliedFinanceField<TFieldValues extends FieldValues>({
  form,
  name,
  previousDraft,
  savedDefaultValue,
  clearAutoFilled,
}: {
  form: Pick<
    UseFormReturn<TFieldValues>,
    "getValues" | "resetField" | "setValue"
  >;
  name: Path<TFieldValues>;
  previousDraft: unknown;
  savedDefaultValue: PathValue<TFieldValues, Path<TFieldValues>>;
  clearAutoFilled: () => void;
}) {
  const latestDraft = form.getValues(name);
  const changedDuringApply =
    basisValueOf(latestDraft) !== basisValueOf(previousDraft);
  form.resetField(name, { defaultValue: savedDefaultValue });
  if (changedDuringApply) {
    // Keep the newer draft against the category actually saved by the RPC.
    form.setValue(name, latestDraft, {
      shouldDirty: true,
      shouldTouch: true,
    });
  }
  clearAutoFilled();
}

const FieldSuggestionContext =
  createContext<FieldSuggestionContextValue | null>(null);
const resolutionRecordSchema = z.looseObject({
  fields: z
    .record(z.string(), fieldEnvelope(z.unknown(), z.unknown()))
    .optional(),
});

function resolutionModeField(entity: ShortcodeEntity, field: string) {
  if (entity === "task" && field === "projectId") return "projectMode";
  if (entity === "project" && field === "locations") return "locationsMode";
  return null;
}

/** An adjustment line follows its principals for Project, and for trade and
 * cost type unless it names its own trade: there is nothing to suggest. */
function isAllocatedExpenseShare(
  entity: ShortcodeEntity,
  field: string,
  basis: FieldSuggestionSource["basis"],
) {
  if (
    entity !== "expense" ||
    !isPurchaseAdjustmentExpense({ lineKind: resolveExpenseLineKind(basis) })
  )
    return false;
  if (field === "projectId") return true;
  return (
    (field === "trade" || field === "costType") &&
    basisValueOf(basis.trade) === null
  );
}

function isUntouchedUnresolved(args: {
  mode: "create" | "edit";
  entity: ShortcodeEntity;
  field: string;
  value: string | null;
  manuallyChanged: boolean;
  autoFilled: boolean;
  resolution: ReadableFieldEnvelope | undefined;
  basis: FieldSuggestionSource["basis"];
}) {
  const explicitNone =
    args.mode === "create" &&
    args.value === null &&
    args.entity === "task" &&
    args.field === "projectId" &&
    args.basis.projectMode === "explicit";
  return (
    args.mode === "create" &&
    !args.manuallyChanged &&
    !explicitNone &&
    (args.value === null || args.autoFilled) &&
    (args.resolution === undefined ||
      (args.resolution.current.assignment?.kind === "inherit" &&
        fieldValueOf(args.resolution) === null))
  );
}

/** `null` when no `FieldSuggestionProvider` is mounted — every consumer
 * (`useAutoFieldSuggestion`, `AutoSuggestSlot`) treats that as a no-op, not
 * an error, so a field's suggest wiring works whether or not its surface has
 * opted into the provider yet. */
export function useFieldSuggestionContext(): FieldSuggestionContextValue | null {
  return useContext(FieldSuggestionContext);
}

/**
 * One suggestion pipeline per mounted form, owning the RHF watch → debounce →
 * query pipeline every suggestable field reads from. It can issue two batches:
 * untouched empty create targets use `suggested`, while populated targets ask
 * for `provided` alternatives.
 *
 * **Why batched requests, not one per field**: a per-field query cascades (the
 * expense capture dialog alone would fire ~8 calls per settled name).
 * The server evaluates each target independently from the same draft.
 *
 * **Why the client never re-keys on its own writes**: once a target is
 * silently auto-filled, its watched value in the form IS the suggestion —
 * sending that back as basis would have the client parrot its own guess
 * when another field changes.
 * `autoFilledRef` tracks which targets are in that state; `markAutoFilled`/
 * `clearAutoFilled` (called by `useAutoFieldSuggestion`, the field-level half
 * of this system) keep it in sync with each field's real dirty state.
 */
export function FieldSuggestionProvider({
  entity,
  mode,
  paths,
  staticBasis,
  disabled = false,
  operations,
  fieldKeys,
  record,
  scopeKey,
  children,
}: {
  entity: ShortcodeEntity;
  mode: "create" | "edit";
  /** Maps a basis field key to its RHF path, when the form field's path
   * differs from the bare manifest key (e.g. a nested or renamed field). */
  paths?: Readonly<Record<string, string>>;
  /** Basis values that are fixed for this mount rather than read from the
   * form (e.g. `{ productId }` in the add-to-inventory dialog) — these keys
   * are not watched. */
  staticBasis?: Readonly<Record<string, string | null>>;
  disabled?: boolean;
  operations?: EntitySuggestionsOperations;
  /** Restrict targets to this roster of field keys — the mounted intent's
   * field list. Omit to offer every `control.suggest` field the entity's
   * manifest declares, whether or not this form actually renders each one
   * (each requested target can incur a separate model decision). */
  fieldKeys?: readonly string[];
  /** Existing read projection. Its field resolutions preserve raw inheritance
   * intent while edit-mode suggestions are reviewed as explicit alternatives. */
  record?: unknown;
  scopeKey?: string;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const form = useFormContext();
  const [batchFailure, setBatchFailure] = useState<unknown>(null);
  const persistedEntityId =
    mode === "edit" ? financeSuggestionEntityId(entity, record) : undefined;
  const financeApply = useFinanceCategoryApply(operations);
  const recordResolutions = useMemo(() => {
    const parsed = resolutionRecordSchema.safeParse(record);
    return parsed.success ? (parsed.data.fields ?? {}) : {};
  }, [record]);
  const targets = useMemo(() => {
    const declared = suggestTargetsFor(queryClient, entity, fieldKeys);
    // Prune proposals remove array entries and need their own review controls.
    const filtered = declared.targets.filter(
      (target) => target.mode !== "prune",
    );
    const basisKeys = new Set(filtered.flatMap((target) => target.basis));
    return { targets: filtered, basisKeys: [...basisKeys] };
  }, [queryClient, entity, fieldKeys]);

  const watchedKeys = useMemo(
    () =>
      suggestionContextKeys(entity, targets).filter(
        (key) => !(staticBasis && Object.hasOwn(staticBasis, key)),
      ),
    [entity, targets, staticBasis],
  );
  const watchedPaths = useMemo(
    () => watchedKeys.map((key) => paths?.[key] ?? key),
    [watchedKeys, paths],
  );

  const watchedValues: unknown[] = useWatch({
    control: form.control,
    name: watchedPaths,
  });
  const targetPaths = useMemo(
    () => targets.targets.map((target) => paths?.[target.key] ?? target.key),
    [targets.targets, paths],
  );
  const targetValues: unknown[] = useWatch({
    control: form.control,
    name: targetPaths,
  });
  const financeReviewBasisPaths = useMemo(
    () =>
      ["purchaseId", "productId", "vendorId"].map((key) => paths?.[key] ?? key),
    [paths],
  );
  const targetFormState = useFormState({
    control: form.control,
    name: [...targetPaths, ...watchedPaths, ...financeReviewBasisPaths],
  });
  const currentRecordResolutions = useMemo<FieldResolutions>(() => {
    const current: FieldResolutions = {};
    for (const [field, resolution] of Object.entries(recordResolutions)) {
      const path = paths?.[field] ?? field;
      const fieldState = form.getFieldState(path, targetFormState);
      const modeField = resolutionModeField(entity, field);
      const modeState = modeField
        ? form.getFieldState(paths?.[modeField] ?? modeField, targetFormState)
        : null;
      if (
        fieldState.isDirty ||
        fieldState.isTouched ||
        modeState?.isDirty ||
        modeState?.isTouched
      )
        continue;
      current[field] = resolution;
    }
    return current;
  }, [entity, form, paths, recordResolutions, targetFormState]);

  const autoFilledRef = useRef(new Map<string, string>());

  const markAutoFilled = useCallback((field: string, value: string) => {
    autoFilledRef.current.set(field, value);
  }, []);
  const clearAutoFilled = useCallback((field: string) => {
    autoFilledRef.current.delete(field);
  }, []);
  const isAutoFilled = useCallback(
    (field: string, value: string | null) =>
      autoFilledRef.current.get(field) === value,
    [],
  );
  const rawBasis = useMemo(() => {
    const snapshot: FieldSuggestionSource["basis"] = {};
    if (staticBasis) Object.assign(snapshot, staticBasis);
    watchedKeys.forEach((key, index) => {
      snapshot[key] = basisValueOf(watchedValues[index]);
    });
    for (const field of autoFilledRef.current.keys()) {
      snapshot[field] = null;
      const modeField = resolutionModeField(entity, field);
      if (modeField) snapshot[modeField] = "inherit";
    }
    snapshot.__draftFields = JSON.stringify(
      watchedKeys
        .filter(
          (key) =>
            form.getFieldState(paths?.[key] ?? key, targetFormState).isDirty,
        )
        .sort(),
    );
    return snapshot;
    // `autoFilledRef` is a ref: its mutations don't participate in React's
    // dependency comparison, but every mutation happens synchronously inside
    // an effect that also touches `watchedValues` (the auto-fill write
    // itself), so this recomputes whenever the ref could have changed.
  }, [
    entity,
    watchedKeys,
    watchedValues,
    staticBasis,
    form,
    paths,
    targetFormState,
  ]);
  const rawBasisKey = JSON.stringify(rawBasis);
  const [resolutionSnapshot, setResolutionSnapshot] = useState<{
    basisKey: string;
    resolutions: FieldResolutions;
  } | null>(null);
  const authoritativeResolutions = useMemo<FieldResolutions>(() => {
    // A dependency edit invalidates displayed provenance. Untouched stored
    // intent still travels separately so the server can resolve the draft.
    const changedDependencies = watchedPaths.some((path) => {
      const state = form.getFieldState(path, targetFormState);
      return state.isDirty || state.isTouched;
    });
    const resolutions = changedDependencies
      ? {}
      : { ...currentRecordResolutions };
    if (resolutionSnapshot?.basisKey === rawBasisKey) {
      Object.assign(resolutions, resolutionSnapshot.resolutions);
    }
    return resolutions;
  }, [
    currentRecordResolutions,
    resolutionSnapshot,
    rawBasisKey,
    form,
    watchedPaths,
    targetFormState,
  ]);
  const basis = useMemo<FieldSuggestionSource["basis"]>(() => {
    const storedContext = {
      ...currentRecordResolutions,
      ...authoritativeResolutions,
    };
    if (Object.keys(storedContext).length === 0) return rawBasis;
    return {
      ...rawBasis,
      __resolutionContext: JSON.stringify(storedContext),
    };
  }, [rawBasis, authoritativeResolutions, currentRecordResolutions]);

  const [debouncedBasis] = useDebouncedValue(basis, {
    wait: FIELD_SUGGEST_DEBOUNCE_MS,
  });

  const sufficient = isBasisSufficient(
    queryClient,
    entity,
    targets,
    debouncedBasis,
    persistedEntityId,
  );
  const basisSettled = JSON.stringify(basis) === JSON.stringify(debouncedBasis);
  const { suggestedTargets, alternativeTargets } = useMemo(() => {
    const suggestedTargets: string[] = [];
    const alternativeTargets: string[] = [];
    targets.targets.forEach((target, index) => {
      if (
        persistedEntityId &&
        target.financeReview === "finance" &&
        financeReviewBasisPaths.some(
          (path) => form.getFieldState(path, targetFormState).isDirty,
        )
      )
        return;
      if (isAllocatedExpenseShare(entity, target.key, basis)) {
        return;
      }
      const value = basisValueOf(targetValues[index]);
      const state = form.getFieldState(targetPaths[index]!, targetFormState);
      const manuallyChanged = state.isDirty || state.isTouched;
      const resolution = authoritativeResolutions[target.key];
      const untouchedUnresolved = isUntouchedUnresolved({
        mode,
        entity,
        field: target.key,
        value,
        manuallyChanged,
        autoFilled: autoFilledRef.current.has(target.key),
        resolution,
        basis,
      });
      (untouchedUnresolved ? suggestedTargets : alternativeTargets).push(
        target.key,
      );
    });
    return { suggestedTargets, alternativeTargets };
  }, [
    mode,
    entity,
    targets.targets,
    targetValues,
    targetPaths,
    targetFormState,
    form,
    basis,
    authoritativeResolutions,
    persistedEntityId,
    financeReviewBasisPaths,
  ]);
  const suggestedSource = useMemo(
    () =>
      suggestedTargets.length > 0 && sufficient && basisSettled
        ? {
            entityId: persistedEntityId,
            basisMode: "suggested" as const,
            entity,
            targets: suggestedTargets,
            basis: debouncedBasis,
          }
        : null,
    [
      entity,
      suggestedTargets,
      sufficient,
      basisSettled,
      debouncedBasis,
      persistedEntityId,
    ],
  );
  const alternativeSource = useMemo(
    () =>
      alternativeTargets.length > 0 && sufficient && basisSettled
        ? {
            entityId: persistedEntityId,
            basisMode: "provided" as const,
            entity,
            targets: alternativeTargets,
            basis: debouncedBasis,
          }
        : null,
    [
      entity,
      alternativeTargets,
      sufficient,
      basisSettled,
      debouncedBasis,
      persistedEntityId,
    ],
  );

  const suggestedQuery = useEntitySuggestionsQuery({
    source: suggestedSource,
    enabled: !disabled,
    operations,
  });
  const alternativeQuery = useEntitySuggestionsQuery({
    source: alternativeSource,
    enabled: !disabled,
    operations,
  });
  useEffect(() => {
    if (
      !basisSettled ||
      suggestedQuery.isFetching ||
      alternativeQuery.isFetching
    )
      return;
    const returned = {
      ...suggestedQuery.fields,
      ...alternativeQuery.fields,
    };
    if (Object.keys(returned).length === 0) return;
    setResolutionSnapshot((previous) => {
      const resolutions = { ...returned };
      if (previous?.basisKey === rawBasisKey) {
        Object.assign(resolutions, previous.resolutions, returned);
      }
      const next = {
        basisKey: rawBasisKey,
        resolutions,
      };
      return JSON.stringify(previous) === JSON.stringify(next)
        ? previous
        : next;
    });
  }, [
    suggestedQuery.fields,
    alternativeQuery.fields,
    rawBasisKey,
    basisSettled,
    suggestedQuery.isFetching,
    alternativeQuery.isFetching,
  ]);
  const suggestions = useMemo(
    () => ({
      ...suggestedQuery.suggestions,
      ...alternativeQuery.suggestions,
    }),
    [suggestedQuery.suggestions, alternativeQuery.suggestions],
  );
  const outcomes = useMemo(
    () => ({
      ...suggestedQuery.outcomes,
      ...alternativeQuery.outcomes,
    }),
    [suggestedQuery.outcomes, alternativeQuery.outcomes],
  );
  // What the mark compares a proposal against — the same values the form
  // itself sends as `targetValues`, zipped back onto each target's key.
  const currentValuesByField = useMemo(() => {
    const map: Record<string, string | null> = {};
    targets.targets.forEach((target, index) => {
      map[target.key] = basisValueOf(targetValues[index]);
    });
    return map;
  }, [targets.targets, targetValues]);
  const liveResolutions = useMemo<FieldResolutions>(
    () => ({
      ...authoritativeResolutions,
      ...suggestedQuery.fields,
      ...alternativeQuery.fields,
    }),
    [authoritativeResolutions, suggestedQuery.fields, alternativeQuery.fields],
  );
  const isFetching = suggestedQuery.isFetching || alternativeQuery.isFetching;

  const applyFinanceCategory = financeApply.apply;
  const refetchSuggested = suggestedQuery.refetch;
  const refetchAlternatives = alternativeQuery.refetch;
  const refreshSuggestions = useCallback(async () => {
    if (disabled) return;
    await Promise.all([
      suggestedSource ? refetchSuggested() : undefined,
      alternativeSource ? refetchAlternatives() : undefined,
    ]);
  }, [
    disabled,
    suggestedSource,
    alternativeSource,
    refetchSuggested,
    refetchAlternatives,
  ]);
  const value = useMemo<FieldSuggestionContextValue>(
    () => ({
      requestSuggestions: refreshSuggestions,
      questionKey: JSON.stringify([suggestedSource, alternativeSource]),
      entity,
      mode,
      entityId: persistedEntityId,
      editorScope: scopeKey ?? persistedEntityId,
      suggestions: basisSettled ? suggestions : {},
      isFetching: isFetching || !basisSettled,
      recordId:
        mode === "edit" ? savedRecordShortcode(entity, record) : undefined,
      savedResolutions: recordResolutions,
      resolutionFor: (field) => liveResolutions[field] ?? null,
      // A mark never claims "agrees"/"leaning" against a basis it wasn't
      // asked about — gated the same way `suggestions` is above.
      outcomeFor: (field) => (basisSettled ? (outcomes[field] ?? null) : null),
      currentValueFor: (field) => currentValuesByField[field] ?? null,
      markAutoFilled,
      clearAutoFilled,
      isAutoFilled,
      applyFinanceCategory: async (suggestion) => {
        try {
          return await applyFinanceCategory(suggestion);
        } catch (error) {
          await refreshSuggestions();
          throw error;
        }
      },
    }),
    [
      suggestedSource,
      alternativeSource,
      basisSettled,
      entity,
      mode,
      persistedEntityId,
      scopeKey,
      suggestions,
      outcomes,
      currentValuesByField,
      isFetching,
      liveResolutions,
      recordResolutions,
      record,
      markAutoFilled,
      clearAutoFilled,
      isAutoFilled,
      applyFinanceCategory,
      refreshSuggestions,
    ],
  );

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const activeEditorRef = useRef({
    entity,
    mode,
    entityId: persistedEntityId,
    editorScope: scopeKey ?? persistedEntityId,
  });
  activeEditorRef.current = {
    entity,
    mode,
    entityId: persistedEntityId,
    editorScope: scopeKey ?? persistedEntityId,
  };

  const batch = Object.entries(value.suggestions).flatMap(([key, proposal]) =>
    proposal?.financeReview &&
    actionableSuggestion(proposal, value.currentValueFor(key))
      ? [{ key, proposal }]
      : [],
  );
  const sameReview =
    batch.length > 1 &&
    batch.every(
      ({ proposal }) =>
        proposal.financeReview?.fingerprint ===
        batch[0]?.proposal.financeReview?.fingerprint,
    );
  const applyBatch = async () => {
    const openingEditor = activeEditorRef.current;
    const isSameEditor = () =>
      mountedRef.current &&
      sameFinanceEditor(activeEditorRef.current, openingEditor);
    setBatchFailure(null);
    const drafts = new Map(
      batch.map(({ key }) => [key, form.getValues(paths?.[key] ?? key)]),
    );
    try {
      await financeApply.applyMany(batch.map(({ proposal }) => proposal));
      if (!isSameEditor()) return;
      for (const { key, proposal } of batch) {
        const path = paths?.[key] ?? key;
        const field = entityMetadata(queryClient, entity).fields.fields.find(
          (item) => item.key === key,
        );
        resetAppliedFinanceField({
          form,
          name: path,
          previousDraft: drafts.get(key),
          savedDefaultValue: field?.reference
            ? {
                id: proposal.value,
                name: proposal.label ?? proposal.value,
                shortcode: proposal.value,
              }
            : proposal.value,
          clearAutoFilled: () => clearAutoFilled(key),
        });
      }
      await refreshSuggestions();
    } catch (error) {
      if (!isSameEditor()) return;
      setBatchFailure(error);
    }
  };

  return (
    <SuggestionVisitProvider>
      <FieldSuggestionContext.Provider value={value}>
        {children}
        {sameReview && (
          <div className="space-y-2">
            <p>
              {batch
                .map(({ proposal }) => proposal.label ?? proposal.value)
                .join(" · ")}
            </p>
            <Button
              type="button"
              disabled={financeApply.isPending || value.isFetching}
              onClick={applyBatch}
            >
              Apply {batch.length} reviewed suggestions
            </Button>
          </div>
        )}
        {batchFailure != null && <InlineLoadFailure error={batchFailure} />}
      </FieldSuggestionContext.Provider>
    </SuggestionVisitProvider>
  );
}
