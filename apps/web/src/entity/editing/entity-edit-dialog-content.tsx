import type { PurchaseShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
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
import {
  type FieldValues,
  type UseFormReturn,
  useWatch,
} from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { readRecordField } from "~/entity/entity-references";
import { entityMetadata } from "~/entity/metadata";
import { getAppErrorDetails } from "~/lib/error-utils";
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
import type { EditableEntity, EntityEditRecord } from "./types";
import { useDialogEditDraft } from "./use-dialog-edit-draft";
import {
  entityEditBannerIssues,
  type EntityEditSession,
} from "./use-entity-edit-session";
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
      className="block space-y-1 rounded-well bg-well px-2.5 py-2 text-xs"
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
function focusEditorFailureTarget(host: HTMLElement | null) {
  if (!host) return;
  const review = host.querySelector<HTMLElement>("[data-draft-review-action]");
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
}

/**
 * Focus the review prompt, first invalid control, error banner, or first input
 * once submitting settles and React has committed the error banner and lifted `inert`.
 */
function useFailureFocusRecovery(
  formHostRef: RefObject<HTMLDivElement | null>,
  pending: boolean,
) {
  const requestedRef = useRef(false);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!requestedRef.current || pending) return;
    requestedRef.current = false;
    focusEditorFailureTarget(formHostRef.current);
  }, [formHostRef, pending, token]);

  return () => {
    requestedRef.current = true;
    setToken((count) => count + 1);
  };
}

function DockedEditorFrame({
  sectionRef,
  title,
  descriptionNote,
  pending,
  saveBlocked,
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
  saveBlocked: boolean;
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
            disabled={pending || saveBlocked}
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

/** Extract the single Purchase linked by a create form (`purchaseId` or single allocation). */
function linkedPurchaseIdForCreate(
  values: Record<string, unknown>,
): PurchaseShortcode | null {
  const direct =
    typeof values.purchaseId === "string" ? values.purchaseId.trim() : "";
  if (direct) {
    const parsed = parseShortcode(direct);
    return parsed?.type === "purchase" ? parsed.shortcode : null;
  }
  if (!Array.isArray(values.allocations) || values.allocations.length !== 1) {
    return null;
  }
  const first: unknown = values.allocations[0];
  if (
    !first ||
    typeof first !== "object" ||
    !("purchaseId" in first) ||
    typeof first.purchaseId !== "string"
  ) {
    return null;
  }
  const parsed = parseShortcode(first.purchaseId.trim());
  return parsed?.type === "purchase" ? parsed.shortcode : null;
}

/** Fail closed when a payment create links a Purchase without a loaded revision for that exact Purchase. */
function purchaseCreateBlockMessage(
  values: Record<string, unknown>,
  hasStaleConflict: boolean,
): string | null {
  const linkedPurchaseId = linkedPurchaseIdForCreate(values);
  if (!linkedPurchaseId) return null;
  if (hasStaleConflict) {
    return "Reload the Purchase before saving. Your entered values are kept.";
  }
  const revision =
    typeof values.expectedPurchaseRevision === "string"
      ? values.expectedPurchaseRevision.trim()
      : "";
  const revisionPurchaseId =
    typeof values.expectedPurchaseRevisionPurchaseId === "string"
      ? values.expectedPurchaseRevisionPurchaseId.trim()
      : "";
  if (!revision || revisionPurchaseId !== linkedPurchaseId) {
    return "Current Purchase state is not loaded yet. Wait or retry before saving; your entered values are kept.";
  }
  return null;
}

/**
 * Synchronous fail-closed guard for manual payment creates linked to a Purchase.
 * Verifies the revision directly against live form values so submit cannot race
 * ahead of child effects or dialog-open resets.
 */
function usePurchaseCreateGuard({
  enabled,
  form,
  sessionError,
}: {
  enabled: boolean;
  form: UseFormReturn<FieldValues>;
  sessionError: unknown;
}) {
  const [
    purchaseId,
    allocations,
    expectedPurchaseRevision,
    revisionPurchaseId,
  ] = useWatch({
    control: form.control,
    disabled: !enabled,
    name: [
      "purchaseId",
      "allocations",
      "expectedPurchaseRevision",
      "expectedPurchaseRevisionPurchaseId",
    ],
  });
  const [guardError, setGuardError] = useState<string | null>(null);
  const handlesPurchaseConflict =
    enabled && getAppErrorDetails(sessionError).reason === "RECORD_EDIT_STALE";
  const blocked =
    enabled &&
    purchaseCreateBlockMessage(
      {
        purchaseId,
        allocations,
        expectedPurchaseRevision,
        expectedPurchaseRevisionPurchaseId: revisionPurchaseId,
      },
      handlesPurchaseConflict,
    ) !== null;

  useEffect(() => {
    if (!enabled || !blocked) setGuardError(null);
  }, [blocked, enabled]);

  const checkBeforeSubmit = (): string | null => {
    if (!enabled) return null;
    const message = purchaseCreateBlockMessage(
      form.getValues(),
      handlesPurchaseConflict,
    );
    setGuardError(message);
    return message;
  };

  return {
    handlesPurchaseConflict,
    blocked,
    guardError,
    clearGuardError: () => setGuardError(null),
    checkBeforeSubmit,
  };
}

function buildEditorErrors<E extends EditableEntity>({
  session,
  handlesPurchaseConflict,
  unsupported,
  guardError,
  shellError,
}: {
  session: EntityEditSession<E>;
  handlesPurchaseConflict: boolean;
  unsupported: readonly string[];
  guardError: string | null;
  shellError: unknown;
}) {
  const error = [
    ...(handlesPurchaseConflict
      ? []
      : entityEditBannerIssues(session.form.control, session.issues)),
    ...(unsupported.length > 0
      ? [
          `This version of Cubby cannot edit these fields: ${unsupported.join(", ")}.`,
        ]
      : []),
    ...(guardError != null ? [guardError] : []),
    ...(shellError != null ? [getErrorMessage(shellError)] : []),
  ];
  const errorCause =
    shellError ?? (handlesPurchaseConflict ? null : session.error);
  return { error, errorCause };
}

function useEditorDiscardGuard({
  open,
  docked,
  dirty,
  pending,
  dockedSectionRef,
  resetSession,
  onOpenChange,
  onClose,
}: {
  open: boolean;
  docked: boolean;
  dirty: boolean;
  pending: boolean;
  dockedSectionRef: RefObject<HTMLElement | null>;
  resetSession: () => void;
  onOpenChange: (open: boolean) => void;
  onClose: () => void;
}) {
  const dockedHost = useDockedEditorHost();
  const pendingExternalDiscardRef = useRef<(() => void) | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const guard = useNavigationGuard(open && dirty && !pending);
  const requestOpenChange = (next: boolean) => {
    if (!next && pending) return;
    if (!next && dirty) {
      pendingExternalDiscardRef.current = null;
      setDiscarding(true);
      return;
    }
    if (!next) resetSession();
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
          setDiscarding(false);
          externalAction();
        } else {
          if (guard.held) guard.leave();
          onClose();
        }
      }}
    />
  );
  return {
    requestOpenChange,
    resetDiscarding: () => setDiscarding(false),
    discardDialog,
  };
}

async function runEntityEditSubmit<E extends EditableEntity>({
  request,
  presentation,
  session,
  mutationPort,
  onSubmitOverride,
  onSubmitted,
  onSuccess,
  effectiveSaveBlocked,
  checkPurchaseGuard,
  mounted,
  setShellError,
  recoverFailureFocus,
  close,
}: {
  request: EntityEditDialogProps<E>["request"];
  presentation: ReturnType<typeof getEntityEditorPresentation<E>>;
  session: EntityEditSession<E>;
  mutationPort: EntityEditDialogProps<E>["mutationPort"];
  onSubmitOverride: EntityEditDialogProps<E>["onSubmitOverride"];
  onSubmitted: EntityEditDialogProps<E>["onSubmitted"];
  onSuccess: EntityEditDialogProps<E>["onSuccess"];
  effectiveSaveBlocked: boolean;
  checkPurchaseGuard: () => string | null;
  mounted: RefObject<boolean>;
  setShellError: (error: unknown) => void;
  recoverFailureFocus: () => void;
  close: () => void;
}) {
  if (checkPurchaseGuard()) {
    recoverFailureFocus();
    return;
  }
  if (effectiveSaveBlocked) return;
  if (!mutationPort && !onlineManager.isOnline()) {
    setShellError(new Error("Reconnect to save. Your draft is still here."));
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
  try {
    const result = await session.submit();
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
            `${String(request.entity)} ${request.operation} returned no entity result.`,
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
  } catch (error) {
    setShellError(error);
    recoverFailureFocus();
  }
}

function AnchoredEditorPopover({
  open,
  anchor,
  title,
  formHostRef,
  changes,
  form,
  formId,
  pending,
  saveBlocked,
  submitLabel,
  pendingLabel,
  reviewRequired,
  onOpenChange,
  discardDialog,
}: {
  open: boolean;
  anchor: EntityEditDialogProps<EditableEntity>["anchor"];
  title: string;
  formHostRef: RefObject<HTMLDivElement | null>;
  changes: ReactNode;
  form: ReactNode;
  formId: string;
  pending: boolean;
  saveBlocked: boolean;
  submitLabel: string;
  pendingLabel: string;
  reviewRequired: boolean;
  onOpenChange: (next: boolean) => void;
  discardDialog: ReactNode;
}) {
  return (
    <>
      <Popover open={open} onOpenChange={onOpenChange}>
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
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              {!reviewRequired ? (
                <Button
                  type="submit"
                  form={formId}
                  disabled={pending || saveBlocked}
                >
                  {pending ? <Spinner size="sm" aria-hidden="true" /> : null}
                  {pending ? pendingLabel : submitLabel}
                </Button>
              ) : null}
            </div>
          </div>
        </PopoverContent>
      </Popover>
      {discardDialog}
    </>
  );
}

function getChangedFieldDetails<E extends EditableEntity>(
  queryClient: ReturnType<typeof useQueryClient>,
  request: EntityEditDialogProps<E>["request"],
  dirty: boolean,
  changedFields: readonly string[],
) {
  if (!dirty || request.operation !== "update") return [];
  return entityMetadata(queryClient, request.entity)
    .fields.fields.filter((field) => changedFields.includes(field.key))
    .map((field) => ({
      key: field.key,
      label: field.label,
      consequence: fieldEditConsequence(request.entity, field),
    }));
}

function resolveEditorDialogSize<E extends EditableEntity>(
  request: EntityEditDialogProps<E>["request"],
  presentation: ReturnType<typeof getEntityEditorPresentation<E>>,
  spread: boolean,
  intentFieldCount: number,
) {
  if (request.fieldScope) return "md";
  if (spread) return "2xl";
  return presentation.size ?? (intentFieldCount > 6 ? "lg" : "md");
}

function EntityEditFieldsBody<E extends EditableEntity>({
  request,
  presentation,
  session,
  context,
  record,
  renderedFields,
  ledger,
  spread,
  media,
  onConflictResolved,
  onSaveBlockedChange,
}: {
  request: EntityEditDialogProps<E>["request"];
  presentation: ReturnType<typeof getEntityEditorPresentation<E>>;
  session: ReturnType<typeof useDialogEditDraft<E>>["session"];
  context: NonNullable<EntityEditDialogProps<E>["request"]["context"]>;
  record: EntityEditRecord | undefined;
  renderedFields: ReturnType<typeof useDialogEditDraft<E>>["renderedFields"];
  ledger: boolean;
  spread: boolean;
  media: ReactNode;
  onConflictResolved: () => void;
  onSaveBlockedChange: (blocked: boolean) => void;
}) {
  return (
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
          onConflictResolved={onConflictResolved}
          onSaveBlockedChange={onSaveBlockedChange}
        />
      )}
      {ledger ? null : media}
    </EntityEditFieldScopeProvider>
  );
}

function resolveSubmitLabels(
  operation: "create" | "update",
  customLabel: string | undefined,
) {
  return {
    submitLabel:
      customLabel ?? (operation === "create" ? "Create" : "Save changes"),
    pendingLabel: operation === "create" ? "Creating…" : "Saving…",
  };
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
  const recoverFailureFocusRef = useRef<() => void>(() => {});
  const recoverFailureFocus = () => recoverFailureFocusRef.current();
  const draft = useDialogEditDraft<E>({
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
  const { session, record, dirty, pending } = draft;
  recoverFailureFocusRef.current = useFailureFocusRecovery(
    formHostRef,
    pending,
  );
  const resetSession = session.reset;
  const purchaseGuard = usePurchaseCreateGuard({
    enabled:
      request.entity === "financialTransaction" &&
      request.operation === "create",
    form: session.form,
    sessionError: session.error,
  });
  const reviewRequired = Boolean(draft.reviewPanel ?? draft.mediaReview);
  const effectiveSaveBlocked =
    draft.saveBlocked || customSaveBlocked || purchaseGuard.blocked;
  const context = request.context ?? {};
  const formId = useId();
  const { error, errorCause } = buildEditorErrors({
    session,
    handlesPurchaseConflict: purchaseGuard.handlesPurchaseConflict,
    unsupported: draft.unsupported,
    guardError: purchaseGuard.guardError,
    shellError,
  });

  useEffect(() => {
    if (open) {
      setShellError(null);
    } else {
      setCustomSaveBlocked(false);
    }
  }, [open]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const docked = !anchored && surfacePresentation === "docked";
  const dockedSectionRef = useRef<HTMLElement | null>(null);
  const close = () => {
    if (!mounted.current) return;
    setShellError(null);
    setCustomSaveBlocked(false);
    purchaseGuard.clearGuardError();
    resetDiscarding();
    resetSession();
    onOpenChange(false);
  };
  const { requestOpenChange, resetDiscarding, discardDialog } =
    useEditorDiscardGuard({
      open,
      docked,
      dirty,
      pending,
      dockedSectionRef,
      resetSession,
      onOpenChange,
      onClose: close,
    });

  const title = presentation.title({ context, record });
  const descriptionNote = presentation.description({ context, record });
  const changedFieldDetails = getChangedFieldDetails(
    queryClient,
    request,
    dirty,
    draft.changedFields,
  );
  const changes =
    changedFieldDetails.length > 0 ? (
      <EditChangeSummary details={changedFieldDetails} />
    ) : undefined;
  // A presentation with its own fields, and docked/popover editors, place
  // controls in a single responsive column; full dialogs use the shared ledger.
  const ledger =
    !anchored && !docked && Boolean(request.fieldScope || !presentation.Fields);
  const spread =
    ledger &&
    !request.fieldScope &&
    editorSpreads(
      entityMetadata(queryClient, request.entity).summary.edit.sections,
      draft.intentFields,
    );
  const media = draft.showPendingImageUpload ? (
    <LazyEntityEditorImages
      entity={request.entity}
      operation={request.operation}
      presentation={presentation}
      session={session}
      record={record}
      withRemoval={draft.showImageRemoval}
      withReorder={draft.showImageReorder}
      withPurposes={draft.showImagePurposes}
      photoIdOwners={draft.photoIdOwners}
      photoReset={draft.photoReset}
      showPhotoControls={draft.showPhotoControls}
      onImagesPendingChange={setImagesPending}
      onDocumentsPendingChange={setDocumentsPending}
    />
  ) : null;
  const fieldsNode = (
    <EntityEditFieldsBody
      request={request}
      presentation={presentation}
      session={session}
      context={context}
      record={record}
      renderedFields={draft.renderedFields}
      ledger={ledger}
      spread={spread}
      media={media}
      onConflictResolved={() => {
        session.clearErrors();
        setShellError(null);
        purchaseGuard.clearGuardError();
      }}
      onSaveBlockedChange={setCustomSaveBlocked}
    />
  );
  const { submitLabel, pendingLabel } = resolveSubmitLabels(
    request.operation,
    presentation.submitLabel,
  );
  const form = (
    <FormWrapper
      form={session.form}
      id={formId}
      hideActions
      onSubmittingChange={setIsSubmitting}
      onSubmit={() =>
        runEntityEditSubmit({
          request,
          presentation,
          session,
          mutationPort,
          onSubmitOverride,
          onSubmitted,
          onSuccess,
          effectiveSaveBlocked,
          checkPurchaseGuard: purchaseGuard.checkBeforeSubmit,
          mounted,
          setShellError,
          recoverFailureFocus,
          close,
        })
      }
      isPending={pending}
      error={error}
      errorCause={errorCause}
      onCancel={() => requestOpenChange(false)}
      submitButtonText={submitLabel}
      footerMode={anchored || docked ? "inline" : "dialog"}
      fieldLayout={ledger ? undefined : "ledger"}
    >
      {evidence}
      {draft.reviewPanel && <DraftReviewPanel {...draft.reviewPanel} />}
      {draft.mediaReview && <DraftMediaReviewPanel {...draft.mediaReview} />}
      <div inert={draft.fieldsInert || pending} className="contents">
        {draft.needsSuggestions ? (
          <LazyDialogFieldSuggestionProvider
            entity={draft.suggestionEntity}
            mode={request.operation === "create" ? "create" : "edit"}
            fieldKeys={draft.intentFields}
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
  // One field edited in place: the editor opens beside its row, and the page
  // stays readable and scrollable behind it.
  if (anchored) {
    return (
      <AnchoredEditorPopover
        open={open}
        anchor={anchor}
        title={title}
        formHostRef={formHostRef}
        changes={changes}
        form={form}
        formId={formId}
        pending={pending}
        saveBlocked={effectiveSaveBlocked}
        submitLabel={submitLabel}
        pendingLabel={pendingLabel}
        reviewRequired={reviewRequired}
        onOpenChange={requestOpenChange}
        discardDialog={discardDialog}
      />
    );
  }
  // Docked inside the responsive record inspector: keeps list context visible
  // alongside the form while retaining explicit save, change review and draft recovery.
  if (docked) {
    return (
      <DockedEditorFrame
        sectionRef={dockedSectionRef}
        title={title}
        descriptionNote={descriptionNote}
        pending={pending}
        saveBlocked={effectiveSaveBlocked}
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
  }
  const dialogSize = resolveEditorDialogSize(
    request,
    presentation,
    spread,
    draft.intentFields.length,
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
        size={dialogSize}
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
