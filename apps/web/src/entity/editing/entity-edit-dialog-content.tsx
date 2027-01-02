import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  onlineManager,
  type QueryClient,
  useQueryClient,
} from "@tanstack/react-query";
import {
  lazy,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { z } from "zod";

import { readRecordField } from "~/entity/entity-references";
import { entityMetadata } from "~/entity/metadata";
import { getAppErrorDetails, type UnparsedError } from "~/lib/error-utils";
import { useNavigationGuard } from "~/lib/hooks/use-navigation-guard";
import { toastMutationWarnings } from "~/lib/recompute-summary";
import { firstInvalidControl, FormWrapper } from "~/ui/forms/form-utils";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Popover, PopoverContent } from "~/ui/primitives/popover";
import { Spinner } from "~/ui/primitives/spinner";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Overlay } from "~/ui/surfaces/overlay";

import {
  loadDialogFieldSuggestionProvider,
  loadEntityEditorImages,
} from "./dialog-lazy-loaders";
import { useDockedEditorHost } from "./docked-editor-guard";
import { DraftMediaReviewPanel, DraftReviewPanel } from "./draft-review";
import { editorSpreads } from "./editor-columns";
import { getEntityEditorPresentation } from "./editor-presentations";
import type { EntityEditDialogProps } from "./entity-edit-dialog";
import {
  EntityEditFieldScopeProvider,
  EntityIntentFieldsCore as EntityIntentFields,
} from "./entity-primitive-fields-core";
import { fieldEditConsequence } from "./field-edit-policy";
import { discardHostedDraft } from "./hosted-draft";
import type { EditableEntity, EntityEditRecord } from "./types";
import { useDialogEditDraft } from "./use-dialog-edit-draft";
import { entityEditBannerIssues } from "./use-entity-edit-session";
import { entityEditValueBagSchema } from "./value-schema";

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

function hasOverlayAboveDockedEditor(host: HTMLElement | null): boolean {
  if (
    document.querySelector(
      '[role="alertdialog"], [data-combobox-popup], [data-slot="popover-content"], [role="menu"]',
    )
  ) {
    return true;
  }
  for (const dialog of document.querySelectorAll(
    '[role="dialog"], dialog[open]',
  )) {
    // A sheet hosting this docked editor (e.g. phone sheet or NestedSheet)
    // contains `host`; any other open dialog (⌘K, picker create dialog, etc.)
    // sits above the editor and owns Escape first.
    if (!host || !dialog.contains(host)) return true;
  }
  return false;
}

/**
 * Keeps docked-editor dismissal and hotkeys scoped inside the inspector:
 * Escape cancels/guards the editor instead of closing the enclosing panel
 * unless another dialog/overlay sits above it, and row-stepping keys (J/K/M)
 * stay blocked while editing.
 */
function useDockedEditorKeys(
  enabled: boolean,
  hostRef: RefObject<HTMLElement | null>,
  onRequestClose: () => void,
) {
  const onRequestCloseRef = useRef(onRequestClose);
  onRequestCloseRef.current = onRequestClose;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (hasOverlayAboveDockedEditor(hostRef.current)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onRequestCloseRef.current();
        return;
      }
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        ["j", "J", "k", "K", "m", "M"].includes(event.key)
      ) {
        const target = event.target;
        const inField =
          target instanceof HTMLElement &&
          (target.isContentEditable ||
            target.closest(
              "input, textarea, select, [role=combobox], [role=listbox]",
            ) !== null);
        if (!inField) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, hostRef]);
}

function EditChangeSummary({
  details,
}: {
  details: readonly {
    key: string;
    label: string;
    consequence: string | null;
  }[];
}) {
  if (details.length === 0) return null;
  const consequences = [
    ...new Set(
      details.flatMap((detail) =>
        detail.consequence ? [detail.consequence] : [],
      ),
    ),
  ];
  const needsExplicitReview = details.length > 1 || consequences.length > 0;
  if (!needsExplicitReview) {
    return (
      <span className="text-xs text-muted-foreground tabular-nums">
        Unsaved · {details.map((detail) => detail.label).join(", ")}
      </span>
    );
  }
  return (
    <output
      data-slot="edit-change-review"
      aria-live="polite"
      className="block space-y-1 rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs"
    >
      <p className="font-medium text-foreground">
        {details.length > 1
          ? `Review ${countLabel(details.length, "change")} before saving`
          : "Review consequential change before saving"}
      </p>
      <p className="text-muted-foreground tabular-nums">
        Fields: {details.map((detail) => detail.label).join(", ")}
      </p>
      {consequences.map((note) => (
        <p key={note} className="text-muted-foreground">
          {note}
        </p>
      ))}
    </output>
  );
}

/** Restore focus inside the editor once the failed submit releases the fields. */
function recoverEditorFailureFocus(host: HTMLElement | null) {
  requestAnimationFrame(() => {
    if (!host) return;
    const review = host.querySelector<HTMLElement>(
      "[data-draft-review-action]",
    );
    if (review) {
      review.focus();
      return;
    }
    const invalid = firstInvalidControl(host);
    if (invalid) {
      invalid.focus({ preventScroll: true });
      return;
    }
    const active = document.activeElement;
    if (active instanceof HTMLElement && host.contains(active)) return;
    const alert = host.querySelector<HTMLElement>(
      '[data-slot="action-failure"], [role="alert"]',
    );
    if (alert) {
      if (!alert.hasAttribute("tabindex")) alert.setAttribute("tabindex", "-1");
      alert.focus({ preventScroll: true });
      return;
    }
    host
      .querySelector<HTMLElement>(
        'input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled]), [role="combobox"]',
      )
      ?.focus({ preventScroll: true });
  });
}

function DockedEditorFrame({
  sectionRef,
  title,
  descriptionNote,
  pending,
  mediaPending,
  formId,
  submitLabel,
  pendingLabel,
  formHostRef,
  form,
  changes,
  onCancel,
  discardDialog,
}: {
  sectionRef: RefObject<HTMLElement | null>;
  title: string;
  descriptionNote: string;
  pending: boolean;
  mediaPending: boolean;
  formId: string;
  submitLabel: string;
  pendingLabel: string;
  formHostRef: RefObject<HTMLDivElement | null>;
  form: ReactNode;
  changes: ReactNode;
  onCancel: () => void;
  discardDialog: ReactNode;
}) {
  return (
    <>
      <section
        ref={sectionRef}
        aria-label={title}
        data-docked-editor=""
        aria-busy={pending || undefined}
        className="flex min-w-0 flex-col gap-3"
      >
        <div className="space-y-0.5 border-b border-hairline-soft pb-2">
          <h3 className="text-sm font-semibold text-foreground-strong">
            {title}
          </h3>
          {descriptionNote ? (
            <p className="text-xs text-muted-foreground">{descriptionNote}</p>
          ) : null}
        </div>
        <div ref={formHostRef} className="min-w-0 space-y-3">
          {form}
          {changes}
        </div>
        <div
          data-slot="docked-editor-actions"
          className="sticky bottom-0 z-10 -mx-4 flex items-center justify-end gap-2 border-t border-hairline-soft bg-sheet px-4 py-2"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCancel}
            disabled={pending}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            size="sm"
            disabled={pending || mediaPending}
          >
            {pending ? <Spinner size="sm" aria-hidden="true" /> : null}
            {pending ? pendingLabel : submitLabel}
          </Button>
        </div>
      </section>
      {discardDialog}
    </>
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
  baselineSurface,
  anchor,
  presentation: surfacePresentation = "dialog",
}: EntityEditDialogProps<E> & { baseline?: EntityEditRecord }) {
  const queryClient = useQueryClient();
  const presentation = useMemo(
    () => getEntityEditorPresentation<E>(queryClient, request),
    [queryClient, request],
  );
  const anchored = anchor !== undefined;
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [imagesPending, setImagesPending] = useState(false);
  const [documentsPending, setDocumentsPending] = useState(false);
  const [customSaveBlocked, setCustomSaveBlocked] = useState(false);
  const mediaPending = imagesPending || documentsPending;
  const [shellError, setShellError] = useState<unknown>(null);
  const mounted = useRef(false);
  const formHostRef = useRef<HTMLDivElement>(null);
  const recoverFailureFocus = () =>
    recoverEditorFailureFocus(formHostRef.current);
  const {
    session,
    record,
    draftKey,
    changedFields,
    dirty,
    pending,
    saveBlocked,
    reviewPanel,
    mediaReview,
    photoIdOwners,
    photoReset,
    showPhotoControls,
    fieldsInert,
    intentFields,
    renderedFields,
    unsupported,
    needsSuggestions,
    suggestionEntity,
    showPendingImageUpload,
    showImageRemoval,
    showImageReorder,
    showImagePurposes,
  } = useDialogEditDraft<E>({
    queryClient,
    request,
    baseline,
    baselineSurface,
    mutationPort,
    onSubmitOverride,
    customFields: Boolean(presentation.Fields),
    open,
    mediaPending,
    isSubmitting,
    mounted,
    onReviewApplied: () => setShellError(null),
    onReviewDismissed: recoverFailureFocus,
  });
  const resetSession = session.reset;
  const reviewRequired = Boolean(reviewPanel ?? mediaReview);
  const effectiveSaveBlocked = saveBlocked || customSaveBlocked;
  const context = request.context ?? {};
  const formId = useId();
  const handlesPurchaseConflict =
    request.entity === "financialTransaction" &&
    request.operation === "create" &&
    getAppErrorDetails(session.error).reason === "RECORD_EDIT_STALE";
  const error = [
    ...(handlesPurchaseConflict
      ? []
      : entityEditBannerIssues(session.form.control, session.issues)),
    ...(unsupported.length > 0
      ? [
          `This version of Cubby cannot edit these fields: ${unsupported.join(", ")}.`,
        ]
      : []),
    ...(shellError != null ? [getErrorMessage(shellError)] : []),
  ];
  const errorCause = shellError ?? (handlesPurchaseConflict ? null : session.error);

  useEffect(() => {
    if (open) {
      setShellError(null);
      setCustomSaveBlocked(false);
    }
  }, [open, resetSession]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const close = () => {
    if (!mounted.current) return;
    setShellError(null);
    setCustomSaveBlocked(false);
    setDiscarding(false);
    resetSession();
    discardHostedDraft(draftKey);
    onOpenChange(false);
  };

  const docked = !anchored && surfacePresentation === "docked";
  const dockedHost = useDockedEditorHost();
  const dockedSectionRef = useRef<HTMLElement | null>(null);
  const pendingExternalDiscardRef = useRef<(() => void) | null>(null);
  const title = presentation.title({ context, record });
  const descriptionNote = presentation.description({ context, record });
  const [discarding, setDiscarding] = useState(false);
  const changedFieldDetails =
    dirty && request.operation === "update"
      ? entityMetadata(queryClient, request.entity)
          .fields.fields.filter((field) => changedFields.includes(field.key))
          .map((field) => ({
            key: field.key,
            label: field.label,
            consequence: fieldEditConsequence(request.entity, field),
          }))
      : [];
  const changes =
    changedFieldDetails.length > 0 ? (
      <EditChangeSummary details={changedFieldDetails} />
    ) : undefined;
  const guard = useNavigationGuard(open && dirty && !pending);
  const requestOpenChange = (next: boolean) => {
    if (!next && pending) return;
    if (!next && dirty) {
      pendingExternalDiscardRef.current = null;
      setDiscarding(true);
      return;
    }
    if (!next) session.reset();
    onOpenChange(next);
  };
  const guardStateRef = useRef({ dirty, pending });
  guardStateRef.current = { dirty, pending };
  useEffect(() => {
    if (!docked || !open || !dockedHost) return;
    return dockedHost.registerGuard((onDiscard) => {
      if (guardStateRef.current.pending) return false;
      if (!guardStateRef.current.dirty) return true;
      pendingExternalDiscardRef.current = onDiscard;
      setDiscarding(true);
      return false;
    });
  }, [docked, dockedHost, open]);
  useDockedEditorKeys(docked && open, dockedSectionRef, () =>
    requestOpenChange(false),
  );
  // A presentation with its own fields, and docked/popover editors, place
  // controls in a single responsive column; full dialogs use the shared ledger.
  const ledger =
    !anchored && !docked && Boolean(request.fieldScope || !presentation.Fields);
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
      photoIdOwners={photoIdOwners}
      photoReset={photoReset}
      showPhotoControls={showPhotoControls}
      onImagesPendingChange={setImagesPending}
      onDocumentsPendingChange={setDocumentsPending}
    />
  ) : null;
  const fieldsNode = (
    <EntityEditFieldScopeProvider fieldScope={request.fieldScope}>
      {request.fieldScope || !presentation.Fields ? (
        <EntityIntentFields
          columns={ledger ? { spread, media } : undefined}
          entity={request.entity}
          intent={request.intent}
          resolvedFieldIds={renderedFields}
          mode={request.operation === "create" ? "create" : "edit"}
          record={record}
        />
      ) : (
        <presentation.Fields
          form={session.form}
          context={context}
          record={record}
          error={session.error}
          onConflictResolved={() => {
            session.clearErrors();
            setShellError(null);
          }}
          onSaveBlockedChange={setCustomSaveBlocked}
        />
      )}
      {ledger ? null : media}
    </EntityEditFieldScopeProvider>
  );
  const form = (
    <FormWrapper
      form={session.form}
      id={formId}
      hideActions={!anchored || reviewRequired}
      onSubmittingChange={setIsSubmitting}
      onSubmit={async () => {
        if (effectiveSaveBlocked) return;
        if (!mutationPort && !onlineManager.isOnline()) {
          setShellError(
            new Error("Reconnect to save. Your draft is still here."),
          );
          recoverFailureFocus();
          return;
        }
        setShellError(null);
        if (onSubmitOverride) {
          try {
            if (!(await session.form.trigger())) return;
            await onSubmitOverride(
              entityEditValueBagSchema.parse(session.form.getValues()),
            );
            close();
          } catch (error) {
            setShellError(error);
            recoverFailureFocus();
          }
          return;
        }
        await session
          .submit()
          .then(async (result) => {
            if (!result.ok) {
              recoverFailureFocus();
              return;
            }
            if (!mounted.current) return;
            try {
              await onSubmitted?.();
            } catch (error) {
              showErrorToast(error, "Saved, but follow-up work failed");
            }
            if (!mounted.current) return;
            if (result.changed) {
              try {
                if (!result.result) {
                  throw new Error(
                    `${request.entity} ${request.operation} returned no entity result.`,
                  );
                }
                toast.success(presentation.successMessage(result.result));
                toastMutationWarnings(result.result.sideEffects);
                // A picker resolves its pending selection before closing.
                await onSuccess?.(result.result);
              } catch (error) {
                showErrorToast(error, "Saved, but follow-up work failed");
              }
            }
            close();
          })
          .catch((error: UnparsedError) => {
            setShellError(error);
            recoverFailureFocus();
          });
      }}
      isPending={pending || (anchored && mediaPending)}
      error={error}
      errorCause={errorCause}
      onCancel={() => requestOpenChange(false)}
      submitButtonText={presentation.submitLabel ?? "Create"}
      footerMode={anchored || docked ? "inline" : "dialog"}
      fieldLayout={ledger ? undefined : "ledger"}
    >
      {evidence}
      {reviewPanel && <DraftReviewPanel {...reviewPanel} />}
      {mediaReview && <DraftMediaReviewPanel {...mediaReview} />}
      <div inert={fieldsInert || pending} className="contents">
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
              docked ? "docked" : "dialog",
            ])}
          >
            {fieldsNode}
          </LazyDialogFieldSuggestionProvider>
        ) : (
          fieldsNode
        )}
      </div>
    </FormWrapper>
  );
  const discardDialog = (
    <ConfirmDialog
      title="Discard unsaved edits?"
      description="Your changes will be lost."
      irreversible
      action="Discard edits"
      cancel="Keep editing"
      open={(discarding || guard.held) && open}
      onOpenChange={(next) => {
        setDiscarding(next);
        if (!next) {
          pendingExternalDiscardRef.current = null;
          if (guard.held) guard.stay();
        }
      }}
      onConfirm={() => {
        const externalAction = pendingExternalDiscardRef.current;
        pendingExternalDiscardRef.current = null;
        if (externalAction) {
          resetSession();
          discardHostedDraft(draftKey);
          setDiscarding(false);
          externalAction();
        } else {
          if (guard.held) guard.leave();
          close();
        }
      }}
    />
  );
  // One field edited in place: the editor opens beside its row, and the page
  // stays readable and scrollable behind it.
  if (anchored)
    return (
      <>
        <Popover open={open} onOpenChange={requestOpenChange}>
          <PopoverContent
            anchor={anchor}
            side="left"
            align="start"
            aria-label={title}
            className="max-h-[min(36rem,var(--available-height))] w-[min(24rem,calc(100vw-1rem))] space-y-2 overflow-y-auto"
          >
            <div ref={formHostRef} className="space-y-2">
              {changes}
              {form}
              {reviewRequired && (
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => requestOpenChange(false)}
                  >
                    Cancel
                  </Button>
                </div>
              )}
            </div>
          </PopoverContent>
        </Popover>
        {discardDialog}
      </>
    );
  const submitLabel = presentation.submitLabel ?? "Create";
  const pendingLabel = request.operation === "create" ? "Creating…" : "Saving…";
  // Docked inside the responsive record inspector: keeps list context visible
  // alongside the form while retaining explicit save, change review and draft recovery.
  if (docked)
    return (
      <DockedEditorFrame
        sectionRef={dockedSectionRef}
        title={title}
        descriptionNote={descriptionNote}
        pending={pending}
        mediaPending={effectiveSaveBlocked}
        formId={formId}
        submitLabel={submitLabel}
        pendingLabel={pendingLabel}
        formHostRef={formHostRef}
        form={form}
        changes={changes}
        onCancel={() => requestOpenChange(false)}
        discardDialog={discardDialog}
      />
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
          descriptionNote,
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
          label: submitLabel,
          disabled: effectiveSaveBlocked,
          pendingLabel,
          form: formId,
        }}
        onCancel={() => requestOpenChange(false)}
      >
        <div ref={formHostRef} className="flex min-h-0 flex-1 flex-col">
          {form}
        </div>
      </Overlay>
      {discardDialog}
    </>
  );
}
