import { isEqual } from "es-toolkit";
import { useEffect } from "react";
import type { FieldValues, UseFormReturn } from "react-hook-form";
import { z } from "zod";

import {
  getMutationAttemptActorScope,
  isKnownActorScope,
} from "~/integrations/tanstack-query/mutation-attempt";
import { postNativeWorkspaceMessage } from "~/lib/native-workspace/bridge";
import { isHostedRecords } from "~/lib/native-workspace/records";

import {
  entityEditValueBagSchema,
  type EntityEditValueBag,
} from "./value-schema";

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** JSON has no Date or undefined; an entry with neither key is a cleared field. */
const storedDraft = z.object({
  savedAt: z.number(),
  values: z.record(
    z.string(),
    z.object({ json: z.json().optional(), date: z.iso.datetime().optional() }),
  ),
});

type DraftRequest = {
  entity: string;
  operation: string;
  intent?: string;
  fieldScope?: string;
  record?: object;
};

const recordId = z.object({ id: z.string() });

/** Only a hosted record's own update editor keeps a draft. */
export function hostedDraftKey(request: DraftRequest): string | null {
  if (
    !isHostedRecords() ||
    request.operation !== "update" ||
    request.fieldScope !== undefined
  )
    return null;
  const user = getMutationAttemptActorScope();
  const record = recordId.safeParse(request.record);
  if (!isKnownActorScope(user) || !record.success) return null;
  return `${recordPrefix(user, request.entity, record.data.id)}${request.intent}`;
}

const recordPrefix = (user: string, entity: string, id: string) =>
  `cubby.hosted-draft:${user}:${entity}:${id}:`;

const deletion = z.object({
  deletedReferences: z.array(z.object({ entity: z.string(), id: z.string() })),
});
/** Editor commands and generated mutations wrap the same delete result. */
const deletionResult = z.union([
  deletion,
  z.object({ result: deletion }).transform(({ result }) => result),
  z.object({ receipt: deletion }).transform(({ receipt }) => receipt),
]);

/** A deleted record's drafts go with it, whichever surface deleted it. */
export function clearDeletedDrafts(result: unknown) {
  const deleted = deletionResult.safeParse(result);
  if (!deleted.success) return;
  const user = getMutationAttemptActorScope();
  const prefixes = deleted.data.deletedReferences.map(({ entity, id }) =>
    recordPrefix(user, entity, id),
  );
  try {
    const keys = Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.key(index),
    );
    for (const key of keys)
      if (key && prefixes.some((prefix) => key.startsWith(prefix)))
        localStorage.removeItem(key);
  } catch {
    // SILENT: blocked storage holds no draft.
  }
}

export function readHostedDraft(key: string | null): EntityEditValueBag | null {
  if (key === null) return null;
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const draft = storedDraft.safeParse(JSON.parse(raw));
    if (!draft.success || Date.now() - draft.data.savedAt > MAX_AGE_MS) {
      localStorage.removeItem(key);
      return null;
    }
    return Object.fromEntries(
      Object.entries(draft.data.values).map(([field, { json, date }]) => [
        field,
        date === undefined ? json : new Date(date),
      ]),
    );
  } catch {
    // SILENT: blocked or corrupt storage behaves as no draft.
    return null;
  }
}

/** Keeps the values that differ from the baseline; none left removes the draft.
 * A File or Blob is outside the editor's value schema, so it is never stored. */
export function saveHostedDraft(
  key: string,
  values: FieldValues,
  baseline: FieldValues,
) {
  const dirty = Object.entries(values).flatMap(([field, value]) => {
    if (isEqual(value, baseline[field])) return [];
    const parsed = entityEditValueBagSchema.safeParse({ [field]: value });
    if (!parsed.success) return [];
    const kept = parsed.data[field];
    return [[field, kept instanceof Date ? { date: kept } : { json: kept }]];
  });
  try {
    if (dirty.length === 0) localStorage.removeItem(key);
    else
      localStorage.setItem(
        key,
        JSON.stringify({
          savedAt: Date.now(),
          values: Object.fromEntries(dirty),
        }),
      );
  } catch {
    // SILENT: the open editor still holds the edits when storage is full or blocked.
  }
}

// Editors nest (a picker can open a create dialog), so native hears only the
// first one becoming dirty and the last one becoming clean.
let dirtyEditors = 0;

/** In a hosted record, tells native about unsaved edits and keeps them through
 * a killed web process. Does nothing in the ordinary web app. */
export function useHostedDraft({
  open,
  dirty,
  request,
  form,
}: {
  open: boolean;
  dirty: boolean;
  request: DraftRequest;
  form: UseFormReturn<FieldValues>;
}) {
  const unsaved = open && dirty;
  useEffect(() => {
    if (!unsaved || !isHostedRecords()) return;
    if (dirtyEditors++ === 0)
      postNativeWorkspaceMessage({ type: "draft", dirty: true });
    return () => {
      if (--dirtyEditors === 0)
        postNativeWorkspaceMessage({ type: "draft", dirty: false });
    };
  }, [unsaved]);

  const key = open ? hostedDraftKey(request) : null;
  useEffect(() => {
    if (key === null) return;
    const baseline = form.formState.defaultValues ?? {};
    for (const [field, value] of Object.entries(readHostedDraft(key) ?? {}))
      if (field in baseline) form.setValue(field, value, { shouldDirty: true });
    // A save or confirmed discard resets the form, which empties the draft.
    // Mounting a structured control can normalize a value nobody edited, so
    // the form's own dirty state decides what is kept.
    const subscription = form.watch((values) =>
      saveHostedDraft(
        key,
        Object.fromEntries(
          Object.entries(values).filter(
            ([field]) => form.getFieldState(field).isDirty,
          ),
        ),
        form.formState.defaultValues ?? {},
      ),
    );
    return () => subscription.unsubscribe();
  }, [key, form]);
}
