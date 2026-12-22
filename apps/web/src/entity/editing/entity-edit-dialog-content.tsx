import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  lazy,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import { toast } from "sonner";
import { z } from "zod";

import { readRecordField } from "~/entity/entity-references";
import { entityMetadata } from "~/entity/metadata";
import { suggestTargetsFor } from "~/entity/suggestions/suggestion-targets";
import type { UnparsedError } from "~/lib/error-utils";
import { useNavigationGuard } from "~/lib/hooks/use-navigation-guard";
import { toastMutationWarnings } from "~/lib/recompute-summary";
import { FormWrapper } from "~/ui/forms/form-utils";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Popover, PopoverContent } from "~/ui/primitives/popover";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Overlay } from "~/ui/surfaces/overlay";

import {
  loadDialogFieldSuggestionProvider,
  loadEntityEditorImages,
  preloadEntityFieldExtensions,
  warmLazyModule,
} from "./dialog-lazy-loaders";
import { editorSpreads } from "./editor-columns";
import { getEntityEditorPresentation } from "./editor-presentations";
import type { EntityEditDialogProps } from "./entity-edit-dialog";
import {
  EntityEditFieldScopeProvider,
  EntityIntentFieldsCore as EntityIntentFields,
} from "./entity-primitive-fields-core";
import { useHostedDraft } from "./hosted-draft";
import { isResolvedEntityEdit, resolveEntityEdit } from "./kernel";
import type {
  EditableEntity,
  EntityEditRecord,
  RuntimeEntityEditRequest,
} from "./types";
import {
  entityEditBannerIssues,
  useEntityEditSession,
} from "./use-entity-edit-session";
import { entityEditValueBagSchema } from "./value-schema";

const NO_FIELDS: readonly string[] = [];

const LazyEntityEditorImages = lazy(() =>
  loadEntityEditorImages().then((module) => ({
    default: module.EntityEditorImages,
  })),
);

const LazyDialogFieldSuggestionProvider = lazy(() =>
  loadDialogFieldSuggestionProvider().then((module) => ({
    default: module.DialogFieldSuggestionProvider,
  })),
);

/** The record's own title — which record an update dialog edits. */
function recordIdentityLine(
  queryClient: QueryClient,
  entity: EditableEntity,
  record: EntityEditRecord | undefined,
): string {
  if (!record) return "";
  return (
    readRecordField(
      record,
      entityMetadata(queryClient, entity).summary.titleField,
      z.string().nullish().catch(null),
    ) ?? ""
  );
}

/** An update dialog names its record first; a presentation's own note (a
 * list-replacement warning, say) follows on its own line. */
function dialogDescription(identity: string, note: ReactNode): ReactNode {
  if (!identity) return note;
  return (
    <>
      {identity}
      {note ? <span className="block">{note}</span> : null}
    </>
  );
}

export function EntityEditDialogContent<E extends EditableEntity>({
  open,
  onOpenChange,
  request,
  onSuccess,
  onSubmitted,
  mutationPort,
  onSubmitOverride,
  evidence,
  baseline,
  anchor,
}: EntityEditDialogProps<E> & { baseline?: EntityEditRecord }) {
  const queryClient = useQueryClient();
  const sessionRequest = useMemo<RuntimeEntityEditRequest<E>>(
    () => ({
      ...request,
      record: baseline ?? request.record,
      surface: "dialog",
    }),
    [request, baseline],
  );
  const session = useEntityEditSession(sessionRequest, { mutationPort });
  const resetSession = session.reset;
  const presentation = useMemo(
    () => getEntityEditorPresentation<E>(queryClient, request),
    [queryClient, request],
  );
  const context = request.context ?? {};
  const record = baseline ?? request.record;
  const resolved = useMemo(
    () => resolveEntityEdit(queryClient, sessionRequest),
    [queryClient, sessionRequest],
  );
  const intentFields = useMemo(
    () =>
      isResolvedEntityEdit(resolved)
        ? resolved.fields.map((field) => field.id)
        : NO_FIELDS,
    [resolved],
  );
  // An intent whose active field roster includes `pendingImageIds` gets the
  // generic photo-capture field below the presentation's own fields; no
  // per-entity Fields component knows about images. An update roster that
  // also carries `removeImageIds` / `imageOrder` lets the existing gallery be
  // trimmed / reordered; the `imageOrder` field is seeded from the selected image field
  // and only reaches the payload when the order changed (`definitions.ts`).
  // A roster with `pendingImagePurposes` (attachment roles) sends the role
  // of each pending image and any role correction on an existing one.
  const showPendingImageUpload = intentFields.includes("pendingImageIds");
  const showImageRemoval =
    request.operation === "update" && intentFields.includes("removeImageIds");
  const showImageReorder =
    request.operation === "update" && intentFields.includes("imageOrder");
  const showImagePurposes = intentFields.includes("pendingImagePurposes");
  // SAFETY: `EditableEntity` (this dialog's `E`) excludes only
  // image/usda-food/cookbook, and every entity with the standard
  // create/update editing surface carries a shortcode prefix.
  const suggestionEntity = request.entity as ShortcodeEntity;
  const activeFieldModels = useMemo(
    () =>
      entityMetadata(queryClient, request.entity).fields.fields.filter(
        (field) => intentFields.includes(field.key),
      ),
    [queryClient, request.entity, intentFields],
  );
  const needsSuggestions = useMemo(() => {
    if (
      suggestTargetsFor(queryClient, suggestionEntity, intentFields).targets
        .length > 0
    ) {
      return true;
    }
    return activeFieldModels.some((field) => field.resolution !== null);
  }, [queryClient, suggestionEntity, intentFields, activeFieldModels]);
  // Kick off only the lazy modules this intent actually uses in parallel so a
  // suspending suggestion provider never serializes field-control loads.
  preloadEntityFieldExtensions(activeFieldModels);
  if (needsSuggestions) warmLazyModule(loadDialogFieldSuggestionProvider);
  if (showPendingImageUpload) warmLazyModule(loadEntityEditorImages);
  // A failure after the submit itself succeeded (the shell's own invariant,
  // a caller's `onSuccess`) still has to be seen; it joins the banner.
  const formId = useId();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const pending = isSubmitting || session.isPending;
  const [shellError, setShellError] = useState<string | null>(null);
  const error = [
    ...entityEditBannerIssues(session.form.control, session.issues),
    ...(shellError ? [shellError] : []),
  ];

  useEffect(() => {
    if (open) {
      resetSession();
      setShellError(null);
    }
  }, [open, resetSession]);

  const close = () => {
    resetSession();
    onOpenChange(false);
  };

  const anchored = anchor !== undefined;
  const title = presentation.title({ context, record });
  const [discarding, setDiscarding] = useState(false);
  const changedFields = Object.keys(session.form.formState.dirtyFields);
  const dirty = changedFields.length > 0;
  useHostedDraft({
    open,
    dirty,
    request: sessionRequest,
    form: session.form,
    fieldLabel: (key) =>
      entityMetadata(queryClient, request.entity).fields.fields.find(
        (field) => field.key === key,
      )?.label ?? key,
  });
  const changedLabels =
    dirty && request.operation === "update"
      ? entityMetadata(queryClient, request.entity)
          .fields.fields.filter((field) => changedFields.includes(field.key))
          .map((field) => field.label)
      : [];
  const changes =
    changedLabels.length > 0 ? (
      <span className="text-xs text-muted-foreground tabular-nums">
        Unsaved · {changedLabels.join(", ")}
      </span>
    ) : undefined;
  const guard = useNavigationGuard(open && dirty && !pending && !anchored);
  const requestOpenChange = (next: boolean) => {
    if (!next && pending) return;
    if (!next && dirty && !anchored) {
      setDiscarding(true);
      return;
    }
    if (!next) session.reset();
    onOpenChange(next);
  };
  // A presentation with its own fields, and a one-field popover, place their
  // controls themselves; everything else is the shared ledger.
  const ledger =
    !anchored && Boolean(request.fieldScope || !presentation.Fields);
  const spread =
    ledger &&
    !request.fieldScope &&
    editorSpreads(
      entityMetadata(queryClient, request.entity).summary.edit.sections,
      intentFields,
    );
  const media = showPendingImageUpload ? (
    <LazyEntityEditorImages
      entity={request.entity}
      operation={request.operation}
      presentation={presentation}
      session={session}
      record={record}
      withRemoval={showImageRemoval}
      withReorder={showImageReorder}
      withPurposes={showImagePurposes}
    />
  ) : null;
  const fieldsNode = (
    <EntityEditFieldScopeProvider fieldScope={request.fieldScope}>
      {request.fieldScope || !presentation.Fields ? (
        <EntityIntentFields
          columns={ledger ? { spread, media } : undefined}
          entity={request.entity}
          intent={request.intent}
          mode={request.operation === "create" ? "create" : "edit"}
          record={record}
        />
      ) : (
        <presentation.Fields
          form={session.form}
          context={context}
          record={record}
        />
      )}
      {ledger ? null : media}
    </EntityEditFieldScopeProvider>
  );
  const form = (
    <FormWrapper
      form={session.form}
      id={formId}
      hideActions={!anchored}
      onSubmittingChange={setIsSubmitting}
      onSubmit={async () => {
        setShellError(null);
        if (onSubmitOverride) {
          try {
            if (!(await session.form.trigger())) return;
            await onSubmitOverride(
              entityEditValueBagSchema.parse(session.form.getValues()),
            );
            close();
          } catch (error) {
            setShellError(getErrorMessage(error));
          }
          return;
        }
        await session
          .submit()
          .then(async (result) => {
            if (!result.ok) return;
            await onSubmitted?.();
            if (!result.changed) {
              close();
              return;
            }
            if (!result.result) {
              throw new Error(
                `${request.entity} ${request.operation} returned no entity result.`,
              );
            }
            toast.success(presentation.successMessage(result.result));
            toastMutationWarnings(result.result.sideEffects);
            // Success before close: a create-from-picker caller resolves its
            // pending selection in `onSuccess`, and closing first rejects
            // that pending selection as a cancel.
            try {
              await onSuccess?.(result.result);
            } catch (error) {
              showErrorToast(error, "Saved, but follow-up work failed");
            }
            close();
          })
          .catch((error: UnparsedError) =>
            setShellError(getErrorMessage(error)),
          );
      }}
      isPending={pending}
      error={error}
      onCancel={() => {
        if (!pending) close();
      }}
      submitButtonText={presentation.submitLabel ?? "Create"}
      footerMode={anchored ? "inline" : "dialog"}
      fieldLayout={ledger ? undefined : "ledger"}
    >
      {evidence}
      {needsSuggestions ? (
        <LazyDialogFieldSuggestionProvider
          entity={suggestionEntity}
          mode={request.operation === "create" ? "create" : "edit"}
          fieldKeys={intentFields}
          record={record}
          scopeKey={JSON.stringify([
            request.entity,
            request.operation,
            request.intent,
            "dialog",
          ])}
        >
          {fieldsNode}
        </LazyDialogFieldSuggestionProvider>
      ) : (
        fieldsNode
      )}
    </FormWrapper>
  );
  // One field edited in place: the editor opens beside its row, and the page
  // stays readable and scrollable behind it.
  if (anchored)
    return (
      <Popover open={open} onOpenChange={requestOpenChange}>
        <PopoverContent
          anchor={anchor}
          side="left"
          align="start"
          aria-label={typeof title === "string" ? title : undefined}
          className="max-h-[min(36rem,var(--available-height))] w-[min(24rem,calc(100vw-1rem))] overflow-y-auto"
        >
          {form}
        </PopoverContent>
      </Popover>
    );
  return (
    <>
      <Overlay
        open={open}
        onOpenChange={requestOpenChange}
        title={title}
        description={dialogDescription(
          request.operation === "update"
            ? recordIdentityLine(queryClient, request.entity, record)
            : "",
          presentation.description({ context, record }),
        )}
        size={
          request.fieldScope
            ? "md"
            : spread
              ? "2xl"
              : (presentation.size ?? (intentFields.length > 6 ? "lg" : "md"))
        }
        summary={changes}
        bodyMode="form"
        pending={pending}
        primary={{
          label: presentation.submitLabel ?? "Create",
          pendingLabel:
            request.operation === "create" ? "Creating…" : "Saving…",
          form: formId,
        }}
        onCancel={() => requestOpenChange(false)}
      >
        {form}
      </Overlay>
      <ConfirmDialog
        title="Discard unsaved edits?"
        description="Your changes will be lost."
        irreversible
        action="Discard edits"
        cancel="Keep editing"
        open={(discarding || guard.held) && open}
        onOpenChange={(next) => {
          setDiscarding(next);
          if (!next && guard.held) guard.stay();
        }}
        onConfirm={() => {
          if (guard.held) guard.leave();
          else close();
        }}
      />
    </>
  );
}
