import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { QueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useMemo, useState } from "react";

import { entityMetadata } from "~/entity/metadata";
import { hasEditorRevision } from "~/entity/model/read-presentation";
import { suggestTargetsFor } from "~/entity/suggestions/suggestion-targets";
import { getAppErrorDetails } from "~/lib/error-utils";

import {
  loadDialogFieldSuggestionProvider,
  loadEntityEditorImages,
  preloadEntityFieldExtensions,
  warmLazyModule,
} from "./dialog-lazy-loaders";
import { type DraftReview, readDraftReview } from "./draft-review";
import { dialogSessionRequest } from "./editor-requests";
import type { EntityEditDialogProps } from "./entity-edit-dialog";
import { useEntityFieldExtensions } from "./entity-field-extensions";
import { unsupportedSpecializedFields } from "./entity-primitive-fields-core";
import {
  hostedDraftKey,
  readHostedDraft,
  useHostedDraft,
} from "./hosted-draft";
import { isResolvedEntityEdit, resolveEntityEdit } from "./kernel";
import {
  hasLivePhotoEdits,
  isMediaDraftField,
  resetLivePhotoEdits,
  usePhotoIdOwners,
} from "./media-draft";
import type {
  EditableEntity,
  EntityEditRecord,
  RuntimeEntityEditRequest,
} from "./types";
import { useEntityEditSession } from "./use-entity-edit-session";
import {
  entityEditValueBagSchema,
  type EntityEditValueBag,
} from "./value-schema";

const NO_FIELDS: readonly string[] = [];

/** Resolve the form roster and preload the controls this editor will mount. */
function useDialogFieldRoster<E extends EditableEntity>({
  queryClient,
  request,
  sessionRequest,
  mutationPort,
  rebasedValues,
  onlyDirtyFields,
}: Pick<EntityEditDialogProps<E>, "request" | "mutationPort"> & {
  queryClient: QueryClient;
  sessionRequest: RuntimeEntityEditRequest<E>;
  rebasedValues?: EntityEditValueBag;
  onlyDirtyFields?: boolean;
}) {
  const session = useEntityEditSession(sessionRequest, {
    mutationPort,
    rebasedValues,
    onlyDirtyFields,
  });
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
  const updateFields =
    request.operation === "update" ? intentFields : NO_FIELDS;
  const showImageRemoval = updateFields.includes("removeImageIds");
  const showImageReorder = updateFields.includes("imageOrder");
  const showImagePurposes = intentFields.includes("pendingImagePurposes");
  // SAFETY: every entity with a standard create or update editor has a shortcode.
  const suggestionEntity = request.entity as ShortcodeEntity;
  const activeFieldModels = useMemo(
    () =>
      entityMetadata(queryClient, request.entity).fields.fields.filter(
        (field) => intentFields.includes(field.key),
      ),
    [queryClient, request.entity, intentFields],
  );
  const extensions = useEntityFieldExtensions();
  const presented = sessionRequest.presentedIntents !== undefined;
  const unsupported = useMemo(
    () =>
      presented
        ? unsupportedSpecializedFields(
            request.entity,
            activeFieldModels,
            extensions,
          )
        : NO_FIELDS,
    [presented, request.entity, activeFieldModels, extensions],
  );
  const renderedFields = useMemo(
    () =>
      unsupported.length === 0
        ? intentFields
        : intentFields.filter((id) => !unsupported.includes(id)),
    [intentFields, unsupported],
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
  return {
    session,
    extensions,
    intentFields,
    renderedFields,
    presented,
    unsupported,
    needsSuggestions,
    suggestionEntity,
    showPendingImageUpload,
    showImageRemoval,
    showImageReorder,
    showImagePurposes,
  };
}

/** Owns the pinned baseline, its form roster, and recovery of held or stale drafts. */
export function useDialogEditDraft<E extends EditableEntity>({
  queryClient,
  request,
  baseline,
  baselineSurface,
  mutationPort,
  onSubmitOverride,
  customFields,
  open,
  mediaPending,
  isSubmitting,
  mounted,
  onReviewApplied,
  onReviewDismissed,
}: Pick<
  EntityEditDialogProps<E>,
  "request" | "baselineSurface" | "mutationPort" | "onSubmitOverride" | "open"
> & {
  queryClient: QueryClient;
  baseline?: EntityEditRecord;
  customFields: boolean;
  mediaPending: boolean;
  isSubmitting: boolean;
  mounted: RefObject<boolean>;
  onReviewApplied: () => void;
  onReviewDismissed: () => void;
}) {
  const openingRecord = baseline ?? request.record;
  const draftKey = hostedDraftKey({ ...request, record: openingRecord });
  const restoredDraft = useMemo(() => {
    const stored = draftKey === null ? null : readHostedDraft(draftKey, {});
    if (!stored) return null;
    const values = Object.entries(stored.values);
    return {
      revision: stored.revision,
      hasMedia: values.some(([field]) => isMediaDraftField(field)),
      formValues: Object.fromEntries(
        values.filter(([field]) => !isMediaDraftField(field)),
      ),
    };
  }, [draftKey]);
  const [discardedSavedMedia, setDiscardedSavedMedia] = useState(false);
  const hasSavedMedia =
    !discardedSavedMedia && restoredDraft?.hasMedia === true;
  const restoredFormFields = Object.keys(restoredDraft?.formValues ?? {});
  const photoIdOwners = usePhotoIdOwners();
  const [photoReset, setPhotoReset] = useState(0);
  const [review, setReview] = useState<DraftReview | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [appliedReview, setAppliedReview] = useState<DraftReview | null>(null);
  const record = appliedReview?.record ?? openingRecord;
  const useNegotiated = !mutationPort && !onSubmitOverride && !customFields;
  const sessionRequest = useMemo(
    () =>
      dialogSessionRequest(
        appliedReview ? { ...request, seed: undefined } : request,
        record,
        useNegotiated,
      ),
    [appliedReview, request, record, useNegotiated],
  );
  const { extensions, ...roster } = useDialogFieldRoster<E>({
    queryClient,
    request,
    sessionRequest,
    mutationPort,
    rebasedValues: appliedReview?.draft,
    onlyDirtyFields: useNegotiated && Boolean(restoredDraft),
  });
  const { session, renderedFields, unsupported } = roster;
  const pending = isSubmitting || session.isPending;
  const resetSession = session.reset;
  // Reset before hosted storage restores values into the opening form.
  useEffect(() => {
    if (open) resetSession();
  }, [open, resetSession]);

  const changedFields = Object.keys(session.form.formState.dirtyFields);
  const fieldLabel = (key: string) =>
    entityMetadata(queryClient, request.entity).fields.fields.find(
      (field) => field.key === key,
    )?.label ?? key;
  const canReview =
    useNegotiated && request.operation === "update" && Boolean(record);
  const requiresRevision = canReview && hasEditorRevision(request.entity);
  const revision = sessionRequest.expectedRevision;
  const heldDraft =
    !appliedReview &&
    restoredDraft &&
    restoredFormFields.length > 0 &&
    (restoredDraft.revision !== revision ||
      (revision === undefined && requiresRevision) ||
      unsupported.length > 0 ||
      restoredFormFields.some((key) => !renderedFields.includes(key)))
      ? restoredDraft.formValues
      : null;
  const stale =
    canReview &&
    getAppErrorDetails(session.error).reason === "RECORD_EDIT_STALE";
  const needsReview = Boolean(heldDraft) || stale;
  const stalePhotos = stale && hasLivePhotoEdits(photoIdOwners, changedFields);
  const mediaReviewNeeded = hasSavedMedia || stalePhotos;
  const saveBlocked =
    mediaPending || unsupported.length > 0 || needsReview || mediaReviewNeeded;
  const dirty =
    changedFields.length > 0 ||
    mediaPending ||
    Boolean(heldDraft) ||
    hasSavedMedia;
  const discardSavedMedia = useHostedDraft({
    open,
    dirty,
    request: sessionRequest,
    form: session.form,
    availableFields: renderedFields,
    fieldLabel,
    hold: Boolean(heldDraft),
    rebasedValues: appliedReview?.draft,
  });
  const mediaReview = mediaReviewNeeded
    ? {
        saved: hasSavedMedia,
        disabled: pending || mediaPending,
        onDiscard: () => {
          if (hasSavedMedia) {
            discardSavedMedia();
            setDiscardedSavedMedia(true);
          } else {
            resetLivePhotoEdits(session.form, photoIdOwners);
            setPhotoReset((reset) => reset + 1);
          }
          onReviewDismissed();
        },
      }
    : null;
  const loadReview = async () => {
    if (!record || reviewLoading || pending || mediaPending) return;
    setReviewLoading(true);
    setReviewError(null);
    try {
      const draft =
        heldDraft ??
        entityEditValueBagSchema.parse(
          Object.fromEntries(
            changedFields.map((field) => [
              field,
              session.form.getValues(field),
            ]),
          ),
        );
      const next = await readDraftReview({
        queryClient,
        request,
        record,
        baselineSurface,
        draft,
        extensions,
        fieldLabel,
      });
      if (mounted.current) setReview(next);
    } catch (error) {
      if (mounted.current) setReviewError(getErrorMessage(error));
    } finally {
      if (mounted.current) setReviewLoading(false);
    }
  };
  const reviewPanel =
    needsReview && !mediaReviewNeeded
      ? {
          review,
          loading: reviewLoading,
          error: reviewError,
          canRead: canReview,
          fieldLabel,
          onLoad: () => void loadReview(),
          onApply: (accepted: DraftReview) => {
            setAppliedReview(accepted);
            setReview(null);
            onReviewApplied();
            onReviewDismissed();
          },
          onCancel: () => {
            setReview(null);
            onReviewDismissed();
          },
        }
      : null;
  return {
    ...roster,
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
    showPhotoControls: !hasSavedMedia && (!needsReview || stalePhotos),
    fieldsInert: Boolean(heldDraft) || reviewLoading || Boolean(review),
  };
}
