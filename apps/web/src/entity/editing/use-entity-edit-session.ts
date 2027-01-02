import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useQueryClient } from "@tanstack/react-query";
import { isEqual } from "es-toolkit";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  Control,
  Field,
  FieldValues,
  Path,
  UseFormReturn,
} from "react-hook-form";
import { get, useForm } from "react-hook-form";
import { z } from "zod";

import { displaysFieldError } from "~/entity/editing/displayed-errors";
import type {
  EntityEditValue,
  EntityEditValueBag,
} from "~/entity/editing/value-schema";
import { useEntityMetadata } from "~/entity/metadata";
import type { UnparsedError } from "~/lib/error-utils";

import {
  buildEntityEdit,
  initialEntityEditValues,
  isResolvedEntityEdit,
  resolveEntityEdit,
} from "./kernel";
import type {
  EditableEntity,
  EntityEditAccess,
  EntityEditIssue,
  EntityEditResult,
  EntityMutationPort,
  RuntimeEntityEditRequest,
} from "./types";
import { useEntityCommands } from "./use-entity-commands";
import { entityEditValueBagSchema } from "./value-schema";

type RuntimeEntityEditDraft = FieldValues;

export interface EntityEditSession<E extends EditableEntity> {
  /** Exposed so specialized form adapters can use RHF's native field helpers. */
  readonly form: UseFormReturn<RuntimeEntityEditDraft>;
  readonly access: EntityEditAccess | null;
  readonly isPending: boolean;
  readonly issues: readonly EntityEditIssue[];
  readonly error: unknown;
  set(field: Path<RuntimeEntityEditDraft>, value: EntityEditValue): void;
  clearErrors(): void;
  reset(): void;
  submit(): Promise<EntityEditResult<E>>;
}

interface EntityEditSessionOptions {
  /** A browser-local command adapter for a surface whose remote transport is unavailable. */
  readonly mutationPort?: EntityMutationPort;
  /** Values explicitly reviewed against this request's new record baseline. */
  readonly rebasedValues?: EntityEditValueBag;
  /** A restored draft carries edits only to the fields it changed. */
  readonly onlyDirtyFields?: boolean;
}

/** A top-level draft key or a path inside one (`externalIds.0.kind`), so a
 * nested validation issue lands on its own control instead of the root. */
function isDraftField<T extends object>(
  values: T,
  field: string,
): field is Path<T> {
  return (field.split(".")[0] ?? field) in values;
}

/** Whether a mounted control shows the form error at `field`. */
function hasMountedControl(
  control: Control<RuntimeEntityEditDraft>,
  field: string,
) {
  // RHF's `get` defaults to `unknown`; name the registered-field result.
  const mounted = (path: string) =>
    get<typeof control._fields, Field | undefined>(control._fields, path)?._f
      ?.mount === true;
  return mounted(field) || displaysFieldError(control, field);
}

/**
 * The lines a form's banner carries. A field issue belongs beside its control;
 * one whose path no mounted control shows would otherwise refuse the save
 * silently, so it joins the lifecycle lines under its path.
 */
export function entityEditBannerIssues(
  control: Control<RuntimeEntityEditDraft>,
  issues: readonly EntityEditIssue[],
): string[] {
  return issues.flatMap(({ field, message }) => {
    if (!field) return [message];
    return hasMountedControl(control, field) ? [] : [`${field}: ${message}`];
  });
}

const NO_ISSUES: readonly EntityEditIssue[] = [];

/**
 * A build or submit that *throws* (a create/update input schema rejecting a
 * value the kernel let through, an invariant failure) becomes issues rather
 * than an unhandled rejection the dialog's submit chain would swallow. Raw
 * diagnostics, per the product constraint: a Zod failure keeps every issue's
 * raw message and path, so it lands beside its control or, with no control to
 * show it, in the banner under its path.
 */
function issuesFromThrown(error: UnparsedError): readonly EntityEditIssue[] {
  if (error instanceof z.ZodError) {
    return error.issues.map((issue): EntityEditIssue => {
      const field = issue.path.map(String).join(".");
      return field
        ? { field, message: issue.message, source: "client" }
        : { message: issue.message, source: "client" };
    });
  }
  return [{ message: getErrorMessage(error), source: "client" }];
}

/**
 * Hosts commonly construct a request inline. Preserve an in-progress draft
 * across referentially-new but structurally-identical request objects, while a
 * record, seed, context, intent, or surface change still resets deliberately.
 */
function useStableEntityEditRequest<E extends EditableEntity>(
  request: RuntimeEntityEditRequest<E>,
): RuntimeEntityEditRequest<E> {
  const last = useRef(request);
  if (!isEqual(last.current, request)) last.current = request;
  return last.current;
}

/**
 * Form-state adapter over the declarative editing kernel. It has no UI opinion:
 * page forms, sheets, dialogs, and previews choose their own presentation.
 */
export function useEntityEditSession<E extends EditableEntity>(
  request: RuntimeEntityEditRequest<E>,
  options?: EntityEditSessionOptions,
): EntityEditSession<E> {
  const queryClient = useQueryClient();
  useEntityMetadata(request.entity);
  const stableRequest = useStableEntityEditRequest(request);
  const commands = useEntityCommands(stableRequest.entity, options);
  const resolved = useMemo(
    () => resolveEntityEdit(queryClient, stableRequest),
    [queryClient, stableRequest],
  );
  const initialValues = useMemo(
    () =>
      isResolvedEntityEdit(resolved)
        ? initialEntityEditValues(resolved, stableRequest)
        : {},
    [stableRequest, resolved],
  );
  const form = useForm<RuntimeEntityEditDraft>({
    defaultValues: initialValues,
  });

  const recordIdentity = z
    .object({ id: z.string() })
    .safeParse(stableRequest.record);
  const scope = JSON.stringify({
    ...stableRequest,
    record: recordIdentity.success
      ? recordIdentity.data.id
      : stableRequest.record,
  });
  const previousScope = useRef<string | null>(null);
  const dirtyFields = useRef(form.formState.dirtyFields);
  dirtyFields.current = form.formState.dirtyFields;
  const rebasedValues = options?.rebasedValues;
  const onlyDirtyFields = options?.onlyDirtyFields || Boolean(rebasedValues);
  useEffect(() => {
    // An immediate field save refreshes the same record while sibling drafts
    // remain open. A different record/intent still starts a fresh editor.
    form.reset(initialValues, {
      keepDirtyValues:
        !rebasedValues &&
        previousScope.current === scope &&
        Object.keys(dirtyFields.current).length > 0,
    });
    for (const [field, value] of Object.entries(rebasedValues ?? {}))
      form.setValue(field, value, { shouldDirty: true });
    previousScope.current = scope;
  }, [form, initialValues, scope, rebasedValues]);

  const access = isResolvedEntityEdit(resolved)
    ? resolved.intentDefinition.access({
        surface: stableRequest.surface,
        record: stableRequest.record,
        context: resolved.context,
      })
    : null;
  const [isBuilding, setIsBuilding] = useState(false);
  const [submitIssues, setSubmitIssues] =
    useState<readonly EntityEditIssue[]>(NO_ISSUES);
  const [submitError, setSubmitError] = useState<unknown>(null);
  const issues = isResolvedEntityEdit(resolved)
    ? submitIssues
    : resolved.issues;
  const attemptGeneration = useRef(0);
  const invalidateAttempt = useCallback(() => {
    attemptGeneration.current++;
    setIsBuilding(false);
  }, []);
  useLayoutEffect(() => {
    setSubmitIssues(NO_ISSUES);
    setSubmitError(null);
    return invalidateAttempt;
  }, [scope, invalidateAttempt, rebasedValues]);

  const applyIssues = useCallback(
    (nextIssues: readonly EntityEditIssue[]) => {
      form.clearErrors();
      const values = form.getValues();
      let focusRequested = false;
      for (const nextIssue of nextIssues) {
        const error = {
          type: nextIssue.source,
          message: nextIssue.message,
        };
        if (nextIssue.field && isDraftField(values, nextIssue.field)) {
          form.setError(nextIssue.field, error, {
            shouldFocus: !focusRequested,
          });
          focusRequested = true;
        } else {
          form.setError("root.server", error);
        }
      }
    },
    [form],
  );
  const set = useCallback(
    (field: Path<RuntimeEntityEditDraft>, value: EntityEditValue) => {
      form.setValue(field, value, { shouldDirty: true });
    },
    [form],
  );
  const clearErrors = useCallback(() => {
    setSubmitIssues(NO_ISSUES);
    setSubmitError(null);
    form.clearErrors();
  }, [form]);
  const reset = useCallback(() => {
    invalidateAttempt();
    setSubmitIssues(NO_ISSUES);
    setSubmitError(null);
    form.reset();
  }, [form, invalidateAttempt]);
  const submit = useCallback(async (): Promise<EntityEditResult<E>> => {
    if (!isResolvedEntityEdit(resolved)) {
      applyIssues(resolved.issues);
      return { ok: false, issues: resolved.issues };
    }
    setSubmitIssues(NO_ISSUES);
    setSubmitError(null);
    const generation = ++attemptGeneration.current;
    setIsBuilding(true);
    let result: EntityEditResult<E>;
    let thrown: unknown = null;
    try {
      const values = entityEditValueBagSchema.parse(form.getValues());
      // A recovery may carry defaults from a newer projection, but only the
      // reviewed draft (and edits made after review) can contribute patches.
      const patchFields = onlyDirtyFields
        ? new Set(
            resolved.fields
              .filter(({ id }) => form.getFieldState(id).isDirty)
              .map(({ id }) => id),
          )
        : undefined;
      result = await commands.commit(
        await buildEntityEdit(resolved, stableRequest, values, patchFields),
      );
    } catch (error) {
      thrown = error;
      const issues = issuesFromThrown(error);
      result = { ok: false, issues };
    }
    if (generation === attemptGeneration.current) {
      setIsBuilding(false);
      if (!result.ok) {
        setSubmitIssues(result.issues);
        setSubmitError(thrown);
        applyIssues(result.issues);
      } else {
        form.clearErrors();
      }
    }
    return result;
  }, [applyIssues, commands, form, onlyDirtyFields, resolved, stableRequest]);

  return {
    form,
    access,
    isPending: isBuilding || commands.isPending,
    issues,
    error: submitIssues.length > 0 ? (submitError ?? commands.error) : null,
    set,
    clearErrors,
    reset,
    submit,
  };
}
