import type { EntityFieldModel } from "@cubby/schemas/entity-fields";

import type { EntityMetadataBundle } from "~/entity/model/metadata-types";

export const loadEntityEditorImages = () => import("./entity-editor-images");
export const loadDialogFieldSuggestionProvider = () =>
  import("./dialog-field-suggestion-provider");
export const loadSelectControls = () => import("./entity-select-controls");
export const loadTagListField = () => import("./tag-list-field");
export const loadReferenceFields = () => import("./entity-reference-fields");
export const loadStructuredFieldRenderer = () =>
  import("./structured-field-renderer");
export const loadDateRangeField = () => import("~/ui/forms/date-span-field");

export function warmLazyModule(loader: () => Promise<unknown>) {
  void loader().catch(() => {
    // SILENT: React's lazy boundary surfaces any load failure when rendered.
  });
}

const STRUCTURED_RENDERERS = new Set([
  "structured-field",
  "unit-mappings",
  "source-aliases",
  "source-refs",
]);

type PreloadFieldModel = EntityFieldModel["fields"][number];

/**
 * Starts loading only the lazy control modules an intent's active field roster
 * actually renders, so dialog-level and field-level lazy chunks load in
 * parallel instead of in a serial Suspense waterfall.
 */
export function preloadEntityFieldExtensions(
  fields: readonly PreloadFieldModel[],
) {
  let select = false;
  let tagList = false;
  let reference = false;
  let structured = false;
  let dateRange = false;
  for (const field of fields) {
    if (field.reference && !field.reference.multiple) {
      reference = true;
      continue;
    }
    const control = field.control;
    if (!control) continue;
    if (
      control.kind === "select" ||
      field.key === "sourceCurrency" ||
      field.key === "sourceStatedTotalMinor" ||
      field.key === "sourceCostMinor"
    ) {
      select = true;
    } else if (control.kind === "dateRange") {
      dateRange = true;
    } else if (control.kind === "specialized") {
      const renderer = control.renderer ?? "";
      if (renderer === "tag-list") tagList = true;
      else if (renderer === "entity-multi-select" || renderer === "vendor-name")
        reference = true;
      else if (STRUCTURED_RENDERERS.has(renderer)) structured = true;
    }
  }
  if (select) warmLazyModule(loadSelectControls);
  if (tagList) warmLazyModule(loadTagListField);
  if (reference) warmLazyModule(loadReferenceFields);
  if (structured) warmLazyModule(loadStructuredFieldRenderer);
  if (dateRange) warmLazyModule(loadDateRangeField);
}

/**
 * Kicks off the lazy chunks for an opening edit dialog from already-loaded
 * entity metadata in parallel with `entity-edit-dialog-content.tsx`.
 */
export function preloadEditDialogModules(
  metadata: EntityMetadataBundle,
  request: { intent: string; fieldScope?: string },
) {
  const slice = metadata.primary;
  if (!slice.editIntents || !slice.fields) return;
  const declaredFields =
    Object.entries(slice.editIntents.fields).find(
      ([intent]) => intent === request.intent,
    )?.[1] ?? [];
  const intentKeys = request.fieldScope
    ? declaredFields.filter((key) => key === request.fieldScope)
    : declaredFields;
  if (intentKeys.length === 0) return;

  const activeFields = slice.fields.fields.filter((field) =>
    intentKeys.includes(field.key),
  );
  preloadEntityFieldExtensions(activeFields);

  if (intentKeys.includes("pendingImageIds")) {
    warmLazyModule(loadEntityEditorImages);
  }
  if (
    activeFields.some(
      (field) => Boolean(field.control?.suggest) || field.resolution !== null,
    )
  ) {
    warmLazyModule(loadDialogFieldSuggestionProvider);
  }
}
