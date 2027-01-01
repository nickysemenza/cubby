import { isEqual } from "es-toolkit";
import { useEffect, useEffectEvent, useRef } from "react";
import type { FieldValues, UseFormReturn } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import {
  getMutationAttemptActorScope,
  isKnownActorScope,
} from "~/integrations/tanstack-query/mutation-attempt";
import { postNativeWorkspaceMessage } from "~/lib/native-workspace/bridge";
import { isHostedRecords } from "~/lib/native-workspace/records";

import { isMediaDraftField } from "./media-draft";
import {
  entityEditValueBagSchema,
  type EntityEditValueBag,
} from "./value-schema";

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** JSON has no Date or undefined; an entry with neither key is a cleared field. */
const storedValue = z.object({
  json: z.json().optional(),
  date: z.iso.datetime().optional(),
});
type StoredValue = z.infer<typeof storedValue>;
/** `base` is what the record held when the edit began. */
const storedDraft = z.object({
  savedAt: z.number(),
  revision: z.string().optional(),
  values: z.record(
    z.string(),
    z.object({ value: storedValue, base: storedValue }),
  ),
});

/** Null for a File or Blob, which is outside the editor's value schema. */
function toStored(value: unknown) {
  const parsed = entityEditValueBagSchema.safeParse({ value });
  if (!parsed.success) return null;
  const kept = parsed.data.value;
  if (kept instanceof Date) return { date: kept.toISOString() };
  return kept === undefined ? {} : { json: kept };
}

function writeStoredDraft(key: string, draft: z.infer<typeof storedDraft>) {
  if (Object.keys(draft.values).length === 0) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(draft));
}

function discardStoredMedia(key: string) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return;
    const draft = storedDraft.parse(JSON.parse(raw));
    writeStoredDraft(key, {
      ...draft,
      values: Object.fromEntries(
        Object.entries(draft.values).filter(
          ([field]) => !isMediaDraftField(field),
        ),
      ),
    });
  } catch {
    // SILENT: storage may be blocked or corrupt.
  }
}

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
  return `cubby.hosted-draft:${user}:${request.entity}:${record.data.id}:${request.intent}`;
}

type HostedDraft = {
  values: EntityEditValueBag;
  revision?: string;
  /** What each edit was based on, where the record has since changed. */
  outdated: Map<string, StoredValue>;
};

export function readHostedDraft(
  key: string,
  baseline: FieldValues,
): HostedDraft | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const draft = storedDraft.safeParse(JSON.parse(raw));
    if (!draft.success || Date.now() - draft.data.savedAt > MAX_AGE_MS) {
      localStorage.removeItem(key);
      return null;
    }
    const fields = Object.entries(draft.data.values);
    return {
      revision: draft.data.revision,
      values: Object.fromEntries(
        fields.map(([field, { value }]) => [
          field,
          value.date === undefined ? value.json : new Date(value.date),
        ]),
      ),
      outdated: new Map(
        fields.flatMap(([field, { base }]) =>
          isEqual(base, toStored(baseline[field]) ?? {}) ? [] : [[field, base]],
        ),
      ),
    };
  } catch {
    // SILENT: blocked or corrupt storage behaves as no draft.
    return null;
  }
}

/** Keeps the values that differ from the baseline; none left removes the draft.
 * An outdated field keeps its older base, so every restore warns again. */
export function saveHostedDraft(
  key: string,
  values: FieldValues,
  baseline: FieldValues,
  outdated?: HostedDraft["outdated"],
  revision?: string,
) {
  const dirty = Object.entries(values).flatMap(([field, value]) => {
    if (isEqual(value, baseline[field])) return [];
    const stored = toStored(value);
    if (stored === null) return [];
    const base = outdated?.get(field) ?? toStored(baseline[field]) ?? {};
    return [[field, { value: stored, base }]];
  });
  try {
    writeStoredDraft(key, {
      savedAt: Date.now(),
      revision,
      values: Object.fromEntries(dirty),
    });
  } catch {
    // SILENT: the open editor still holds the edits when storage is full or blocked.
  }
}

export function discardHostedDraft(key: string | null) {
  if (key === null) return;
  try {
    localStorage.removeItem(key);
  } catch {
    // SILENT: storage may be blocked by the browser.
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
  availableFields,
  fieldLabel = (field) => field,
  hold = false,
  rebasedValues,
}: {
  open: boolean;
  dirty: boolean;
  request: DraftRequest & { expectedRevision?: string };
  form: UseFormReturn<FieldValues>;
  availableFields?: readonly string[];
  fieldLabel?: (field: string) => string;
  hold?: boolean;
  rebasedValues?: EntityEditValueBag;
}) {
  const warnOutdated = useEffectEvent((fields: string[]) => {
    toast.warning(
      `${fields.map(fieldLabel).join(", ")} changed since you started this edit. Saving replaces the newer value.`,
      { duration: Number.POSITIVE_INFINITY },
    );
  });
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
  const resetMedia = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (key === null) return;
    const baseline = form.formState.defaultValues ?? {};
    const draft = rebasedValues ? null : readHostedDraft(key, baseline);
    const outdated = draft?.outdated ?? new Map<string, StoredValue>();
    const storedFields = Object.entries(draft?.values ?? {});
    const draftFields = storedFields.filter(
      ([field]) => !isMediaDraftField(field),
    );
    // The controls have no previews or edit state for stored instructions.
    // Keep them in storage until the member discards them explicitly.
    let savedMedia = storedFields.filter(([field]) => isMediaDraftField(field));
    const canRestore = (field: string) =>
      Object.hasOwn(baseline, field) &&
      (availableFields === undefined || availableFields.includes(field));
    for (const [field, value] of draftFields)
      if (canRestore(field)) form.setValue(field, value, { shouldDirty: true });
    // Keep the whole stored draft while the record version or field roster
    // needs review. Watching an incomplete form would write a partial draft.
    if (
      hold ||
      (draftFields.length > 0 &&
        draft?.revision !== request.expectedRevision) ||
      draftFields.some(([field]) => !canRestore(field))
    ) {
      resetMedia.current = () => discardStoredMedia(key);
      return () => {
        resetMedia.current = null;
      };
    }
    // A save or confirmed discard resets the form, which empties the draft.
    // Mounting a structured control can normalize a value nobody edited, so
    // the form's own dirty state decides what is kept.
    const persist = (values: FieldValues) => {
      for (const field of outdated.keys())
        if (!form.getFieldState(field).isDirty && !isMediaDraftField(field))
          outdated.delete(field);
      const edits = Object.fromEntries(
        Object.entries(values).filter(
          ([field]) => form.getFieldState(field).isDirty,
        ),
      );
      for (const [field, value] of savedMedia) {
        const live = edits[field];
        // A live document upload or removal can share a field with saved media.
        edits[field] =
          Array.isArray(value) && Array.isArray(live)
            ? [...new Set([...value, ...live])]
            : value;
      }
      saveHostedDraft(
        key,
        edits,
        form.formState.defaultValues ?? {},
        outdated,
        request.expectedRevision,
      );
    };
    resetMedia.current = () => {
      for (const [field] of savedMedia) outdated.delete(field);
      savedMedia = [];
      persist(form.getValues());
    };
    if (draft || rebasedValues) persist(form.getValues());
    const outdatedFields = [...outdated.keys()].filter(
      (field) => !isMediaDraftField(field),
    );
    if (request.expectedRevision === undefined && outdatedFields.length > 0)
      warnOutdated(outdatedFields);
    const subscription = form.watch(persist);
    return () => {
      resetMedia.current = null;
      subscription.unsubscribe();
    };
  }, [
    key,
    form,
    request.expectedRevision,
    availableFields,
    hold,
    rebasedValues,
  ]);

  return () => resetMedia.current?.();
}
