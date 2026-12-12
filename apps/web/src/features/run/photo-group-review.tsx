import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  ImageShortcode,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import {
  parseShortcodeFor,
  productCategoryShortcode,
} from "@cubby/schemas/identifiers";
import type { ImageProcessingJobState } from "@cubby/schemas/image-processing";
import type {
  PhotoGroupReview as PhotoGroupDecision,
  PhotoGroupProposal,
  PhotoFieldCrossCheck,
  PhotoGroupProposalGroup,
  PhotoRunImage,
  ReviewPhotoGroupsAction,
  ReviewPhotoGroupsOutput,
} from "@cubby/schemas/photo-import-run";
import {
  reviewPhotoGroupsOutput,
  photoRunReviewResponse,
  type PhotoRunDefaults,
} from "@cubby/schemas/photo-import-run";
import { brandNameKey } from "@cubby/schemas/vendor";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowsMergeIcon } from "@phosphor-icons/react/dist/csr/ArrowsMerge";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { TrashIcon } from "@phosphor-icons/react/dist/csr/Trash";
import type { QueryClient } from "@tanstack/react-query";
import {
  skipToken,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  createContext,
  useContext,
  useSyncExternalStore,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";

import { operationCommandRequest } from "~/contracts/define";
import { photoImportContract } from "~/contracts/photo-import.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ProductExternalIds } from "~/entity/components/product-external-ids";
import { entityFieldPresentation } from "~/entity/editing/entity-field-presentation";
import { entityDetailFor } from "~/entity/entity-detail";
import { PhotoGrid } from "~/entity/entity-media/photo-grid";
import { PhotoViewer } from "~/entity/entity-media/photo-viewer";
import { compactFieldText } from "~/entity/fields/field-text";
import { useWorkflowCommand } from "~/entity/hooks/use-workflow-command";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { Picker } from "~/entity/picker/picker";
import { referenceEntitySearch } from "~/entity/picker/reference-entity-search";
import { useSelectedPickerItems } from "~/entity/picker/selected-items";
import { CategoryLabel } from "~/entity/presentation/category-label";
import { ProductVariantEvidence } from "~/features/product/product-variant-evidence";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { photoImport } from "~/integrations/tanstack-query/generated/domains/photoImport.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { createRequestBatcher } from "~/integrations/tanstack-query/request-batcher";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { Facts } from "~/ui/domain/facts";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { Picker as SuggestPicker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { InlineTextDiff } from "~/ui/primitives/inline-text-diff";
import { Input } from "~/ui/primitives/input";
import { Kbd } from "~/ui/primitives/kbd";
import { InlineLoadFailure } from "~/ui/primitives/load-failure";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { StatusText } from "~/ui/primitives/status-text";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { MoreMenuTrigger } from "~/ui/surfaces/more-menu-trigger";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  photoReviewPollInterval,
  useAgentReviewSync,
} from "./agent-observation";
import { ExpenseLinkReview } from "./photo-expense-link";
import {
  FieldCrossChecks,
  FieldMark,
  GroupEvidence,
  PurchaseLineRow,
  SelectedProductEvidence,
} from "./photo-review-evidence";
import {
  PhotoReviewDraftSession,
  mergeGroups,
  moveImage,
  reviewOutcomeToasts,
  toGroupInput,
  type ImagesById,
  type ProposalEdit,
} from "./photo-review-model";
import {
  PhotoReviewEmpty,
  PhotoReviewScopeControls,
  usePhotoReviewScope,
} from "./photo-review-scope";
import { loadPhotoRunCandidateChunks } from "./photo-run-candidates";
import { PhotoTable, PhotoThumb, photoTile } from "./photo-run-photos";

type ReviewSubmission = ReviewPhotoGroupsAction & { onSaved?: () => void };

function reviewRequest(runId: string, action: ReviewPhotoGroupsAction) {
  if (action.action === "save")
    return operationCommandRequest(photoImportContract, "saveGroups", {
      runId,
      groups: action.groups,
      removeGroupKeys: action.removeGroupKeys,
    });
  if (action.action === "approve")
    return operationCommandRequest(photoImportContract, "approveGroups", {
      runId,
      groupKeys: action.groupKeys,
      expectedRevisions: action.expectedRevisions,
    });
  return operationCommandRequest(photoImportContract, "discardGroup", {
    runId,
    groupKey: action.groupKey,
  });
}

function usePhotoRunCandidates(
  runId: string,
  proposals: readonly PhotoGroupProposal[],
  images: readonly PhotoRunImage[] = NO_IMAGES,
) {
  const evidenceById = useMemo(
    () =>
      new Map(
        images.map(({ id, description, recognizedText }) => [
          id,
          { id, description, recognizedText },
        ]),
      ),
    [images],
  );
  const loader = useMemo(
    () =>
      createRequestBatcher<string, PhotoCandidateGroup>(
        async (keys, signal) => {
          const result = await loadPhotoRunCandidateChunks(keys, (groupKeys) =>
            photoImport.candidatesBatch.call(
              { runId, groupKeys },
              { signal, batch: false },
            ),
          );
          return {
            results: keys.map((key) => {
              const group = result.groups.find((item) => item.groupKey === key);
              return group
                ? { ok: true as const, value: group }
                : {
                    ok: false as const,
                    message: "Photo candidate group was not returned",
                  };
            }),
          };
        },
        { max: 6 },
      ),
    [runId],
  );
  return useQueries({
    queries: proposals.map((proposal) => {
      const options = photoImport.candidatesBatch.queryOptions({
        runId,
        groupKeys: [proposal.groupKey],
      });
      return {
        ...photoImport.candidatesBatch.policy({ runId }).freshness,
        meta: options.meta,
        // Run progress is not candidate input; saved edits and this group's evidence are.
        queryKey: [
          ...options.queryKey,
          proposal.updatedAt,
          proposal.images.map(({ id }) => evidenceById.get(id) ?? { id }),
        ],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          loader.load(proposal.groupKey, signal),
        staleTime: Infinity,
      };
    }),
    combine: (results) => combinePhotoCandidates(results, proposals),
  });
}

type PhotoCandidateGroup = Awaited<
  ReturnType<typeof loadPhotoRunCandidateChunks>
>["groups"][number];

function combinePhotoCandidates(
  results: UseQueryResult<PhotoCandidateGroup>[],
  proposals: readonly PhotoGroupProposal[],
) {
  return {
    data: {
      groups: results.flatMap((result) => (result.data ? [result.data] : [])),
    },
    isError: results.some((result) => result.isError),
    error: results.find((result) => result.error)?.error,
    isFetching: results.some((result) => result.isFetching),
    refetch: (groupKey: string) =>
      Promise.all(
        results
          .filter((_, index) => proposals[index]?.groupKey === groupKey)
          .map((result) => result.refetch()),
      ),
  };
}

const PhotoCandidatesContext = createContext<ReturnType<
  typeof usePhotoRunCandidates
> | null>(null);
function usePhotoCandidates() {
  const candidates = useContext(PhotoCandidatesContext);
  if (!candidates) throw new Error("Photo candidates require the Run review");
  return candidates;
}
const PhotoDraftContext = createContext<PhotoReviewDraftSession | null>(null);
const PhotoDraftGroup = createContext("");
function usePhotoDraft() {
  const session = useContext(PhotoDraftContext);
  if (!session) throw new Error("Photo edits require the Run draft session");
  const state = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  return { session, state };
}
const NO_PROPOSALS: readonly PhotoGroupProposal[] = [];
const NO_IMAGES: readonly PhotoRunImage[] = [];
const PhotoProposalsContext = createContext(NO_PROPOSALS);

/**
 * Photos and proposals follow the run while it is live. A run with an agent
 * refreshes from the shared agent stream (see `useAgentReviewSync`) and polls
 * only as a safety net; one without an agent polls every 3s.
 */
export function usePhotoRunReview(
  runId: string,
  runStatus: string,
  hasAgent: boolean,
) {
  const agentLive = useAgentReviewSync(
    runId,
    hasAgent && runStatus === "running",
  );
  return useQuery({
    ...photoImport.review.queryOptions({ runId }),
    refetchInterval: (query) =>
      photoReviewPollInterval({
        runStatus,
        agentLive,
        data: query.state.data,
      }),
  });
}

function publishPhotoReview(
  queryClient: ReturnType<typeof useQueryClient>,
  runId: string,
  data: ReviewPhotoGroupsOutput,
) {
  queryClient.setQueryData(photoImport.review.queryKey({ runId }), (old) =>
    old
      ? {
          ...old,
          review: {
            runId: data.runId,
            runStatus: data.runStatus,
            proposals: data.proposals,
            unassignedImageIds: data.unassignedImageIds,
          },
        }
      : old,
  );
}

function useReviewAction(runId: string) {
  const queryClient = useQueryClient();
  const { mutateAsync: execute } = useWorkflowCommand({
    onResult: ({ result }) => {
      const data = reviewPhotoGroupsOutput.parse(result);
      publishPhotoReview(queryClient, runId, data);
    },
  });
  return useMutation({
    // The outer scope includes snapshot patch, active refresh, inactive eviction and draft rebase.
    // Giving the nested operation this same scope would deadlock.
    scope: { id: `photo-run-review-${runId}` },
    mutationFn: async (action: ReviewSubmission) => {
      const { result } = await execute(reviewRequest(runId, action));
      return reviewPhotoGroupsOutput.parse(result);
    },
    onSuccess: (data, action) => {
      action.onSaved?.();
      for (const { tone, title, description } of reviewOutcomeToasts(data))
        toast[tone](title, description ? { description } : undefined);
    },
    onError: (error) => showErrorToast(error),
  });
}

/** Takes a builder so an edit that cannot be expressed (see `toGroupInput`) surfaces as a toast instead of an uncaught handler error. */
type Save = (
  build: () => ProposalEdit | Promise<ProposalEdit>,
  onSaved?: () => void,
) => Promise<boolean>;
type SaveGroup = (
  build: () => PhotoGroupProposalGroup | Promise<PhotoGroupProposalGroup>,
  onSaved?: () => void,
) => Promise<boolean>;
type ProductChoice = PhotoGroupProposalGroup["product"];
type SaveProduct = (
  next: ProductChoice,
  onSaved?: () => void,
) => Promise<boolean>;
const WithProductCategorySearch = referenceEntitySearch("productCategory");
const WithBrandSearch = referenceEntitySearch("vendor");

const groupEdit = (...groups: PhotoGroupProposalGroup[]): ProposalEdit => ({
  groups,
  removeGroupKeys: [],
});
const groupSaver =
  (save: Save): SaveGroup =>
  (build, onSaved) =>
    save(async () => groupEdit(await build()), onSaved);

/** The proposal's group input with its review decision patched. */
function withReview(
  proposal: PhotoGroupProposal,
  patch: Partial<PhotoGroupDecision> = {},
  replace?: Parameters<typeof toGroupInput>[1],
): PhotoGroupProposalGroup {
  return {
    ...toGroupInput(proposal, replace),
    review: { ...reviewDecision(proposal), ...patch },
  };
}

/** Scrolls to an element the next commit renders, optionally focusing it. */
const revealAfterCommit = (
  id: string,
  block: ScrollLogicalPosition,
  focus = false,
) =>
  requestAnimationFrame(() => {
    const target = document.getElementById(id);
    target?.scrollIntoView({ block });
    if (focus) target?.focus({ preventScroll: true });
  });

const splitTags = (value: string) =>
  value
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);

/** The brand choice the proposal carries: its new Product, or its changes. */
const brandChoice = (proposal: PhotoGroupProposal) =>
  proposal.product.kind === "create"
    ? proposal.product.create
    : proposal.review?.productChanges;

/** The item photo that stands for a group in lists. */
const coverPhoto = (proposal: PhotoGroupProposal, imagesById: ImagesById) =>
  imagesById.get(
    proposal.images.find((image) => image.purpose === "item")?.id ??
      proposal.images[0]?.id ??
      "",
  );

function PhotoCategoryPicker({
  label,
  value,
  onChange,
  disabled,
  placeholder,
}: {
  label: string;
  value: string | null | undefined;
  onChange: (
    categoryId: ReturnType<typeof productCategoryShortcode.parse> | null,
  ) => void;
  disabled: boolean;
  placeholder?: string;
}) {
  return (
    <WithProductCategorySearch>
      {({ items, ...search }) => (
        <Picker
          {...search}
          entity="productCategory"
          label={label}
          items={items}
          value={items.find((item) => item.id === value) ?? null}
          setValue={(item) =>
            onChange(item ? productCategoryShortcode.parse(item.id) : null)
          }
          disabled={disabled}
          placeholder={placeholder}
          clearable
        />
      )}
    </WithProductCategorySearch>
  );
}

const isStaleGroup = (
  proposal: PhotoGroupProposal,
  imagesById: ImagesById,
  runStatus: string,
) =>
  proposal.missingImageCount > 0 ||
  [...proposal.images, ...proposal.skip].some((entry) => {
    const photo = imagesById.get(entry.id);
    return (
      photo !== undefined &&
      photo.targetState !== "pending" &&
      !(runStatus === "needs_review" && photo.targetState === "unresolved")
    );
  });

const proposalName = (proposal: PhotoGroupProposal): string =>
  proposal.product.kind === "create"
    ? proposal.product.create.name
    : (proposal.product.existing?.name ?? "Deleted product — pick another");

const emptyReviewCopy = (runStatus: string, hasAgent: boolean) => {
  if (runStatus === "needs_review")
    return {
      title: "The agent stopped before proposing groups.",
      detail: "Use a photo’s menu below to start a group for review.",
    };
  if (!hasAgent)
    return {
      title: "Grouping has not started.",
      detail: "Select Start grouping once photo descriptions are ready.",
    };
  return {
    title: "Waiting for an agent to propose groups.",
    detail:
      "The agent is preparing item groups. They will appear here for review before products are created.",
  };
};

function ImageMenu({
  imageId,
  groupKey,
  purpose,
  proposals,
  save,
  disabled,
}: {
  imageId: ImageShortcode;
  groupKey: string | null;
  purpose: "item" | "label" | null;
  proposals: readonly PhotoGroupProposal[];
  save: Save;
  disabled: boolean;
}) {
  const targets = proposals.filter(
    (proposal) =>
      proposal.state === "proposed" && proposal.groupKey !== groupKey,
  );
  const owner = proposals.find((proposal) => proposal.groupKey === groupKey);
  const setPurpose = (next: "item" | "label") => {
    if (!owner) return;
    void save(() => {
      const input = toGroupInput(owner);
      return groupEdit({
        ...input,
        images:
          purpose === null
            ? [...input.images, { id: imageId, purpose: next }]
            : input.images.map((image) =>
                image.id === imageId ? { ...image, purpose: next } : image,
              ),
        skip:
          purpose === null
            ? input.skip?.filter((image) => image.id !== imageId)
            : input.skip,
      });
    });
  };
  return (
    <DropdownMenu>
      <MoreMenuTrigger
        disabled={disabled}
        size="icon-xs"
        aria-label={`Photo ${imageId} actions`}
      />
      <DropdownMenuContent align="end" className="w-56">
        {groupKey ? (
          <>
            <DropdownMenuItem
              onClick={() => setPurpose(purpose === "item" ? "label" : "item")}
            >
              Mark as {purpose === "item" ? "label" : "item"} photo
            </DropdownMenuItem>
            {purpose === null ? (
              <DropdownMenuItem onClick={() => setPurpose("label")}>
                Mark as label photo
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuItem
          onClick={() => save(() => moveImage(proposals, imageId, null))}
        >
          {groupKey ? "Split into a new group" : "Start a new group"}
        </DropdownMenuItem>
        {targets.length ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel>Move to</DropdownMenuLabel>
            {targets.map((target) => (
              <DropdownMenuItem
                key={target.groupKey}
                onClick={() =>
                  save(() => moveImage(proposals, imageId, target.groupKey))
                }
              >
                <span className="truncate">{proposalName(target)}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function GroupPhotos({
  proposal,
  proposals,
  imagesById,
  save,
  editable,
  busy,
}: {
  proposal: PhotoGroupProposal;
  proposals: readonly PhotoGroupProposal[];
  imagesById: ImagesById;
  save: Save;
  editable: boolean;
  busy: boolean;
}) {
  const [viewing, setViewing] = useState<number | null>(null);
  const labelPhotos = proposal.images
    .filter((entry) => entry.purpose === "label")
    .map((entry) => imagesById.get(entry.id));
  const labelAnalysis = labelPhotos.some(
    (photo) => photo?.describe === "failed",
  )
    ? "Text analysis failed"
    : labelPhotos.some((photo) => photo?.describe === "skipped")
      ? "Text analysis skipped"
      : labelPhotos.some((photo) => photo?.describe !== "ready")
        ? "Text analysis incomplete"
        : "Unreadable";
  // A skipped photo keeps its reason on hover and stays dimmed.
  const entries = new Map<
    string,
    { purpose: "item" | "label" | null; reason?: string }
  >([
    ...proposal.images
      .slice()
      .sort(
        (a, b) => Number(b.purpose === "item") - Number(a.purpose === "item"),
      )
      .map((entry) => [entry.id, { purpose: entry.purpose }] as const),
    ...proposal.skip.map(
      (entry) => [entry.id, { purpose: null, reason: entry.reason }] as const,
    ),
  ]);
  const tiles = [...entries.keys()].flatMap((id) =>
    photoTile(imagesById.get(id)),
  );
  return (
    <div className="min-w-0 space-y-2">
      <PhotoGrid
        imageUrl={(image) => image.url}
        className="grid-cols-2 sm:grid-cols-3 md:grid-cols-3 [&>div:first-child]:col-span-2"
        images={tiles}
        tileClassName="max-sm:max-h-48"
        fit="contain"
        onSelect={(_image, index) => setViewing(index)}
        renderOverlay={(tile) => {
          const { purpose = null, reason } = entries.get(tile.id) ?? {};
          return (
            <>
              {purpose === null ? (
                <div
                  className="absolute inset-0 bg-background/50"
                  title={reason}
                />
              ) : null}
              <Badge
                variant={
                  purpose === "item"
                    ? "default"
                    : purpose === "label"
                      ? "outline"
                      : "secondary"
                }
                className="absolute bottom-1 left-1 bg-card"
              >
                {purpose === "item"
                  ? "Item"
                  : purpose === "label"
                    ? "Label"
                    : "Skipped"}
              </Badge>
              {editable ? (
                <div className="absolute top-1 right-1 z-20">
                  <ImageMenu
                    imageId={tile.id}
                    groupKey={proposal.groupKey}
                    purpose={purpose}
                    proposals={proposals}
                    save={save}
                    disabled={busy}
                  />
                </div>
              ) : null}
            </>
          );
        }}
      />
      <PhotoViewer
        imageUrl={(image) => image.url}
        images={tiles}
        index={viewing}
        onIndexChange={setViewing}
        onOpenChange={(open) => {
          if (!open) setViewing(null);
        }}
        detailLink={(image) => ({ shortcode: image.id })}
      />
      {labelPhotos.length > 0 &&
      !labelPhotos.some((photo) => photo?.recognizedText?.trim()) ? (
        <p className="text-xs text-muted-foreground">
          Label photo · {labelAnalysis}
        </p>
      ) : null}
      {proposal.skip.length > 0 ? (
        <p
          className="text-xs text-muted-foreground"
          title={proposal.skip.map((entry) => entry.reason).join(" · ")}
        >
          {countLabel(proposal.skip.length, "skipped photo")} ·{" "}
          {proposal.skip.map((entry) => entry.reason).join(" · ")}
        </p>
      ) : null}
      {[...entries.keys()].map((id) => {
        const photo = imagesById.get(id);
        const failures = photo
          ? (
              [
                [
                  photo.describe,
                  "Description failed",
                  photo.describeReason,
                  "text-destructive",
                ],
                [
                  photo.cutout,
                  "Optional cutout failed",
                  photo.cutoutReason,
                  "text-muted-foreground",
                ],
              ] as const
            ).filter(([state]) => state === "failed")
          : [];
        if (!failures.length) return null;
        return (
          <div key={id} className="border-t border-border pt-2 text-xs">
            {failures.map(([, title, reason, tone]) => (
              <p key={title} className={tone}>
                {title}: {reason || "No reason available"}.{" "}
                <a
                  className="underline"
                  href={`/images/${encodeURIComponent(id)}`}
                >
                  Open photo to retry
                </a>
              </p>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** A text field that saves when it loses focus (or on Enter) and only when changed. */
function CommitInput({
  label,
  value,
  onCommit,
  disabled,
  type = "text",
  required = false,
  className,
  options,
  optionsLoading,
  crossCheck,
  actions,
}: {
  label: string;
  value: string;
  onCommit: (next: string, onSaved: () => void) => void | Promise<boolean>;
  disabled: boolean;
  type?: "text" | "number";
  required?: boolean;
  className?: string;
  options?: readonly { value: string; count: number }[];
  optionsLoading?: boolean;
  crossCheck?: PhotoFieldCrossCheck;
  actions?: ReactNode;
}) {
  const inputId = useId();
  const hintId = useId();
  const { session, state } = usePhotoDraft();
  const groupKey = useContext(PhotoDraftGroup);
  const draft = state.drafts.get(inputId)?.value ?? value;
  useEffect(
    () => session.acknowledge(inputId, value),
    [session, inputId, value],
  );
  useEffect(() => () => session.forget(inputId), [session, inputId]);
  const commit = () => {
    if (
      (type === "number" && !/^[1-9]\d*$/.test(draft.trim())) ||
      (required && !draft.trim())
    )
      return;
    const next = draft.trim();
    if (next === value.trim()) return;
    void onCommit(next, () =>
      flushSync(() => session.acknowledge(inputId, next)),
    );
  };
  return (
    <div
      data-photo-field
      className={`min-w-0 gap-1 text-xs ${crossCheck ? "grid grid-cols-1 sm:grid-cols-[6rem_minmax(0,1fr)] sm:gap-2" : "flex flex-col"} ${className ?? ""}`}
    >
      <label htmlFor={inputId} className="text-muted-foreground">
        {label}
      </label>
      <div
        className={
          crossCheck
            ? "grid grid-cols-1 items-center gap-2 sm:grid-cols-2"
            : undefined
        }
      >
        {options ? (
          <SuggestPicker
            mode="suggest"
            inputId={inputId}
            data-photo-unsaved={state.drafts.has(inputId) || undefined}
            aria-describedby={hintId}
            aria-invalid={required && !draft.trim()}
            value={draft}
            options={options.map((option) => ({
              value: option.value,
              label: option.value,
            }))}
            disabled={disabled}
            onValueChange={(next) =>
              session.edit(inputId, groupKey, next, value)
            }
            onBlur={commit}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                event.currentTarget.getAttribute("aria-expanded") !== "true"
              )
                event.currentTarget.blur();
            }}
          />
        ) : (
          <Input
            id={inputId}
            data-photo-unsaved={state.drafts.has(inputId) || undefined}
            aria-describedby={options ? hintId : undefined}
            // Text with a numeric keyboard: the draft is validated as a
            // positive whole number below, so partial entry stays visible.
            inputMode={type === "number" ? "numeric" : undefined}
            aria-invalid={
              (type === "number" && !/^[1-9]\d*$/.test(draft)) ||
              (required && !draft.trim())
            }
            value={draft}
            disabled={disabled}
            onChange={(event) =>
              session.edit(inputId, groupKey, event.target.value, value)
            }
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
          />
        )}
        {crossCheck &&
        (crossCheck.labelValue || crossCheck.mark !== "unknown") ? (
          <div className="min-w-0 space-y-1">
            <p className="text-muted-foreground">
              <FieldMark check={crossCheck} />{" "}
              {crossCheck.mark === "agree"
                ? "Matches label"
                : crossCheck.labelValue
                  ? `Label: ${crossCheck.labelValue}`
                  : crossCheck.mark === "unknown"
                    ? "Not shown on label"
                    : "Label differs"}
            </p>
            {actions ? (
              <Row gap="xs" wrap>
                {actions}
              </Row>
            ) : null}
          </div>
        ) : null}
      </div>
      {type === "number" && !/^[1-9]\d*$/.test(draft) && (
        <StatusText tone="destructive">
          Enter a whole number greater than 0.
        </StatusText>
      )}
      {options ? (
        <>
          <span id={hintId} className="text-muted-foreground sm:col-start-2">
            {optionsLoading
              ? "Checking existing brands…"
              : draft.trim()
                ? (() => {
                    const match = options.find(
                      (option) =>
                        option.value.toLocaleLowerCase() ===
                        draft.trim().toLocaleLowerCase(),
                    );
                    return match
                      ? `Existing name · used on ${countLabel(match.count, "product")}`
                      : "New brand · saved on this Product";
                  })()
                : "Choose an existing brand or enter one."}
          </span>
        </>
      ) : null}
    </div>
  );
}

function reviewDecision(proposal: PhotoGroupProposal): PhotoGroupDecision {
  return (
    proposal.review ?? {
      observedName: proposalName(proposal),
      unresolvedReason: null,
      stockIntent: proposal.inventory ? "receive" : "evidence",
    }
  );
}

function IdentityDecision({
  runId,
  proposal,
  busy,
}: {
  runId: string;
  proposal: PhotoGroupProposal;
  busy: boolean;
}) {
  const queryClient = useQueryClient();
  const { session, state } = usePhotoDraft();
  const replyId = useId();
  const reply = state.drafts.get(replyId)?.value ?? "";
  useEffect(() => () => session.forget(replyId), [session, replyId]);
  const resolve = useMutation({
    mutationFn: (
      input: Parameters<typeof photoImport.resolveConcern.call>[0],
    ) =>
      session.save(async () => {
        // Resolution joins the same barrier as field saves before any next edit.
        const data = await photoImport.resolveConcern.call(input);
        publishPhotoReview(queryClient, runId, data);
      }),
    onSuccess: async (_data, input) => {
      session.acknowledge(replyId, input.reply ?? "");
      void invalidateOperationTags(queryClient, ripple.runOnly);
    },
    onError: (error) => showErrorToast(error),
  });
  const concern = proposal.review?.unresolvedReason;
  useEffect(() => {
    if (
      !concern ||
      concern === "Confirm the observed identity before applying this group"
    )
      session.forget(replyId);
  }, [session, replyId, concern]);
  if (
    !concern ||
    concern === "Confirm the observed identity before applying this group"
  )
    return null;
  return (
    <Stack gap="xs">
      <p className="text-xs">Agent's concern: {concern}</p>
      <label htmlFor={replyId} className="flex flex-col gap-1 text-xs">
        Reply (optional)
        <Input
          id={replyId}
          maxLength={500}
          value={reply}
          onChange={(event) =>
            session.edit(replyId, proposal.groupKey, event.target.value, "")
          }
          disabled={busy || resolve.isPending}
        />
      </label>
      <Button
        size="sm"
        variant="outline"
        disabled={busy || resolve.isPending}
        onClick={() =>
          resolve.mutate({
            runId,
            groupKey: proposal.groupKey,
            reply: reply.trim() || undefined,
            expectedRevision: proposal.updatedAt,
          })
        }
      >
        Resolved
      </Button>
    </Stack>
  );
}

function useSelectedPhotoProduct(
  runId: string,
  product: PhotoGroupProposal["product"],
) {
  const input =
    product.kind === "existing" && product.existing
      ? { runId, productId: product.existing.id }
      : null;
  const options = input
    ? photoImport.productEvidence.queryOptions(input)
    : null;
  return useQuery({
    queryKey: options?.queryKey ?? [
      "photo-product-evidence",
      runId,
      "unselected",
    ],
    meta: options?.meta,
    ...(input ? photoImport.productEvidence.policy(input).freshness : {}),
    queryFn: input
      ? ({ signal }) => photoImport.productEvidence.call(input, { signal })
      : skipToken,
  });
}

function FieldChangeToggle({
  checked,
  disabled,
  onChange,
  children,
  label,
}: {
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => Promise<boolean>;
  children: ReactNode;
  label?: string;
}) {
  return (
    <label className="flex items-center gap-2">
      <Checkbox
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => {
          void onChange(next);
        }}
      />
      {children}
    </label>
  );
}

const productReviewFieldsFor = (queryClient: QueryClient) =>
  (["name", "brandId", "model", "notes", "tags"] as const)
    .map((key) => ({
      key,
      presentation: entityFieldPresentation(
        queryClient,
        "product",
        key,
        "edit",
      ),
    }))
    .filter(({ presentation }) => presentation.editable);
const productCategoryPresentation = (queryClient: QueryClient) =>
  entityFieldPresentation(queryClient, "product", "categoryId", "edit");

// A new Brand name and its empty reference describe one Product field change.
function photoProductChangeCount(
  changes: PhotoGroupDecision["productChanges"],
) {
  return new Set(
    Object.keys(changes ?? {}).map((field) =>
      field === "brandCreate" ? "brandId" : field,
    ),
  ).size;
}

function ExistingProductChanges({
  proposal,
  current,
  save,
  busy,
}: {
  proposal: PhotoGroupProposal;
  current: ReturnType<typeof useSelectedPhotoProduct>;
  save: SaveGroup;
  busy: boolean;
}) {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata("product");
  const productReviewFields = productReviewFieldsFor(queryClient);
  const productCategoryField = productCategoryPresentation(queryClient);
  const changes = reviewDecision(proposal).productChanges ?? {};
  const [selectedBrand] = useSelectedPickerItems(
    "vendor",
    changes.brandId ? [changes.brandId] : [],
    [],
  );
  const saveChanges = (next: typeof changes, onSaved?: () => void) =>
    save(() => withReview(proposal, { productChanges: next }), onSaved);
  const product = current.data;
  const categoryChanged = Object.hasOwn(changes, "categoryId");
  return (
    <section
      aria-label="Proposed Product changes"
      className="border-t border-border pt-2 text-xs"
    >
      <h4 className="mb-2 font-medium">
        Product changes ·{" "}
        {countLabel(photoProductChangeCount(changes), "selected field")}
      </h4>
      <Description className="mb-2">
        Only selected fields change when you attach the photos. Added text is
        green; removed text is red and struck through.
      </Description>
      {current.isError ? (
        <InlineLoadFailure
          title="the current Product"
          error={current.error}
          onRetry={() => void current.refetch()}
        />
      ) : null}
      {product ? (
        <Stack gap="sm">
          {productReviewFields.map(({ key: field, presentation }) => {
            const label = presentation.label.toLocaleLowerCase();
            const before =
              field === "tags"
                ? (fieldValueOf(product.fields.tags)?.join(", ") ?? "")
                : field === "brandId"
                  ? (fieldValueOf(product.fields.brandName) ?? "")
                  : (product[field] ?? "");
            const change = changes[field];
            const after =
              field === "brandId"
                ? (changes.brandCreate?.name ?? selectedBrand?.name ?? "")
                : Array.isArray(change)
                  ? change.join(", ")
                  : (change ?? "");
            const selected = Object.hasOwn(changes, field);
            return (
              <Stack key={field} gap="xs">
                <FieldChangeToggle
                  label={`Change ${label}`}
                  checked={selected}
                  disabled={busy}
                  onChange={(checked) => {
                    const next = { ...changes };
                    const tags = product.fields.tags.current.assignment;
                    const brand = product.fields.brandId.current.assignment;
                    if (!checked) delete next[field];
                    else if (field === "tags")
                      next.tags = tags?.kind === "value" ? tags.value : [];
                    else if (field === "brandId")
                      next.brandId =
                        brand?.kind === "value" ? brand.value : null;
                    else next[field] = before;
                    return saveChanges(next);
                  }}
                >
                  Change {label}
                  {!selected ? (
                    <span className="ml-2 font-normal text-muted-foreground">
                      {before || "Not set"}
                    </span>
                  ) : null}
                </FieldChangeToggle>
                {selected ? (
                  <>
                    <div aria-label={`Proposed ${field} change`}>
                      <p className="text-muted-foreground">
                        {after
                          ? before
                            ? `Replace ${field}`
                            : `Set ${field}`
                          : `Clear ${field}`}{" "}
                        · Current → Proposed
                      </p>
                      <InlineTextDiff
                        before={before}
                        after={after}
                        beforeLabel="Current"
                        afterLabel="Proposed"
                        wrap
                      />
                    </div>
                    {field === "brandId" ? (
                      <PhotoBrandControl
                        proposal={proposal}
                        label="New brand"
                        value={changes.brandId}
                        save={save}
                        busy={busy}
                      />
                    ) : (
                      <CommitInput
                        label={`New ${label}`}
                        required={
                          metadata.fields.fields.find(
                            (item) => item.key === field,
                          )?.requiredOnCreate
                        }
                        value={after}
                        disabled={busy}
                        onCommit={(value, onSaved) =>
                          saveChanges(
                            {
                              ...changes,
                              [field]:
                                field === "tags"
                                  ? splitTags(value)
                                  : value || (field === "name" ? "" : null),
                            },
                            onSaved,
                          )
                        }
                      />
                    )}
                  </>
                ) : null}
              </Stack>
            );
          })}
          {productCategoryField.editable ? (
            <FieldChangeToggle
              checked={categoryChanged}
              disabled={busy}
              onChange={(checked) => {
                const next = { ...changes };
                if (checked) next.categoryId = product.category?.id ?? null;
                else delete next.categoryId;
                return saveChanges(next);
              }}
            >
              Change {productCategoryField.label.toLocaleLowerCase()}
              {!categoryChanged ? (
                <CategoryLabel category={product.category ?? null} />
              ) : null}
            </FieldChangeToggle>
          ) : null}
          {categoryChanged ? (
            <>
              <p className="flex flex-wrap items-center gap-1">
                Before: <CategoryLabel category={product.category ?? null} />
              </p>
              <PhotoCategoryPicker
                label="new category"
                value={changes.categoryId}
                disabled={busy}
                onChange={(categoryId) =>
                  saveChanges({ ...changes, categoryId })
                }
              />
            </>
          ) : null}
        </Stack>
      ) : !current.isError ? (
        <p>Loading current Product…</p>
      ) : null}
    </section>
  );
}

function selectPhotoProduct(
  proposal: PhotoGroupProposal,
  next: ProductChoice,
): PhotoGroupProposalGroup {
  const product = proposal.product;
  const input = toGroupInput(proposal, { product: next });
  if (
    input.inventory?.existingEntryId &&
    (next.kind !== "existing" ||
      product.kind !== "existing" ||
      next.existingId !== product.existing?.id)
  )
    input.inventory = {
      ...input.inventory,
      mode: "create",
      existingEntryId: undefined,
    };
  const review = reviewDecision(proposal);
  return {
    ...input,
    review: {
      ...review,
      observedName:
        next.kind === "create" ? next.create.name : review.observedName,
      productChanges:
        next.kind === "existing" &&
        product.kind === "existing" &&
        next.existingId === product.existing?.id
          ? review.productChanges
          : undefined,
    },
  };
}

type PhotoBrandChoice = Extract<ProductChoice, { kind: "create" }>["create"];

function withPhotoBrand(
  proposal: PhotoGroupProposal,
  choice: Pick<PhotoBrandChoice, "brandId" | "brandCreate">,
): PhotoGroupProposalGroup {
  const group = toGroupInput(proposal);
  if (group.product.kind === "create") {
    const {
      brandCreate: _previousCreate,
      brandId: _previousId,
      ...create
    } = group.product.create;
    return {
      ...group,
      product: { kind: "create", create: { ...create, ...choice } },
    };
  }
  const review = reviewDecision(proposal);
  const {
    brandCreate: _previousCreate,
    brandId: _previousId,
    ...changes
  } = review.productChanges ?? {};
  return {
    ...group,
    review: { ...review, productChanges: { ...changes, ...choice } },
  };
}

function PhotoBrandEvidence({
  proposal,
  save,
  busy,
  onShowEvidence,
}: {
  proposal: PhotoGroupProposal;
  save: Save;
  busy: boolean;
  onShowEvidence?: () => void;
}) {
  const proposals = useContext(PhotoProposalsContext);
  const rejected = new Set(
    (proposal.review?.rejectedBrandNames ?? []).map(brandNameKey),
  );
  const evidence = (proposal.brandEvidence ?? []).filter(
    (item) => !rejected.has(brandNameKey(item.name)),
  );
  const chosen = brandChoice(proposal);
  return (
    <section aria-label="Brand evidence" className="space-y-2 text-xs">
      {chosen?.brandCreate ? (
        <p className="font-medium">
          On approval: create brand “{chosen.brandCreate.name}”
        </p>
      ) : null}
      {evidence.map((item) => {
        const [onlyMatch] = item.matches;
        const choice =
          item.matches.length === 1 && onlyMatch
            ? { brandId: onlyMatch.id }
            : item.matches.length === 0
              ? { brandCreate: { name: item.name } }
              : null;
        const matching = proposals.filter(
          (other) =>
            other.state === "proposed" &&
            (other.origin === "coordinator" ||
              other.origin === "external_agent") &&
            !other.blockedReason &&
            other.brandEvidence?.length === 1 &&
            other.product.kind === "create" &&
            !other.product.create.brandId &&
            !other.product.create.brandCreate &&
            !(other.review?.rejectedBrandNames ?? []).some(
              (name) => brandNameKey(name) === brandNameKey(item.name),
            ) &&
            other.brandEvidence?.some(
              (entry) =>
                brandNameKey(entry.name) === brandNameKey(item.name) &&
                entry.matches.length < 2 &&
                (choice?.brandId
                  ? entry.matches[0]?.id === choice.brandId
                  : entry.matches.length === 0),
            ),
        );
        const selected =
          Boolean(
            chosen?.brandCreate &&
            brandNameKey(chosen.brandCreate.name) === brandNameKey(item.name),
          ) || item.matches.some((match) => chosen?.brandId === match.id);
        return (
          <div
            key={item.name}
            className="space-y-1 border-b border-border pb-2 last:border-b-0"
          >
            <Row wrap gap="sm">
              <span>
                Brand:{" "}
                {item.matches.length === 1 && item.matches[0] ? (
                  <EntityRefLink
                    entity="vendor"
                    id={item.matches[0].id}
                    name={item.matches[0].name}
                  />
                ) : (
                  <strong>{item.name}</strong>
                )}
              </span>
              <Button size="sm" variant="ghost" onClick={onShowEvidence}>
                Read from {countLabel(item.imageIds.length, "photo")}
              </Button>
              {selected ? (
                <span className="text-muted-foreground">
                  In proposal · applies on approval
                </span>
              ) : choice ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void save(() => groupEdit(withPhotoBrand(proposal, choice)))
                  }
                >
                  {choice.brandId ? "Use brand" : "Propose new brand"}
                </Button>
              ) : (
                item.matches.map((match) => (
                  <Button
                    key={match.id}
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void save(() =>
                        groupEdit(
                          withPhotoBrand(proposal, { brandId: match.id }),
                        ),
                      )
                    }
                  >
                    Use {match.name}
                  </Button>
                ))
              )}
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void save(() => {
                    const group = selected
                      ? withPhotoBrand(proposal, {})
                      : toGroupInput(proposal);
                    return groupEdit({
                      ...group,
                      review: {
                        ...(group.review ?? reviewDecision(proposal)),
                        rejectedBrandNames: [
                          ...(proposal.review?.rejectedBrandNames ?? []),
                          item.name,
                        ],
                      },
                    });
                  })
                }
              >
                Reject brand proposal
              </Button>
            </Row>
            {choice && matching.length > 1 ? (
              <Disclosure
                summary={`Use ${item.name} for ${matching.length} matching items`}
              >
                <Description className="mb-2">
                  Only untouched new Products with matching photo evidence and
                  no selected brand. Member-reviewed choices stay unchanged.
                </Description>
                <RecordList aria-label="Matching brand proposals">
                  {matching.map((other) => (
                    <RecordRow
                      key={other.groupKey}
                      primary={proposalName(other)}
                    />
                  ))}
                </RecordList>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void save(() =>
                      groupEdit(
                        ...matching.map((other) =>
                          withPhotoBrand(other, choice),
                        ),
                      ),
                    )
                  }
                >
                  Update {matching.length} proposals
                </Button>
              </Disclosure>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

function PhotoBrandControl({
  proposal,
  value,
  label,
  save,
  busy,
}: {
  proposal: PhotoGroupProposal;
  value: string | null | undefined;
  label: string;
  save: SaveGroup;
  busy: boolean;
}) {
  const chosen = brandChoice(proposal);
  const [selected] = useSelectedPickerItems("vendor", value ? [value] : [], []);
  return (
    <Stack gap="xs">
      <span className="text-muted-foreground">{label}</span>
      {selected ? (
        <EntityRefLink entity="vendor" id={selected.id} name={selected.name} />
      ) : null}
      <WithBrandSearch>
        {(search) => (
          <Picker
            {...search}
            entity="vendor"
            label={label}
            placeholder="Choose a brand"
            clearable
            value={selected ?? null}
            setValue={(item) =>
              void save(() =>
                withPhotoBrand(proposal, {
                  brandId: item ? parseShortcodeFor("vendor", item.id) : null,
                }),
              )
            }
            disabled={busy}
          />
        )}
      </WithBrandSearch>
      <Disclosure summary="Brand not listed?" keepMounted>
        <CommitInput
          label="New brand name"
          value={chosen?.brandCreate?.name ?? ""}
          disabled={busy}
          onCommit={(name, onSaved) =>
            save(
              () =>
                withPhotoBrand(
                  proposal,
                  name ? { brandId: null, brandCreate: { name } } : {},
                ),
              onSaved,
            )
          }
        />
        <Description className="mt-1">
          Propose a brand now; create it only when you approve this item. An
          exact existing name is reused.
        </Description>
      </Disclosure>
    </Stack>
  );
}

const PROVEN_BASIS_LABEL = {
  gtin: "Barcode (GTIN)",
  exact_variant_id: "Exact identifier",
  brand_model_color_size: "Brand + Model + Color + Size",
} as const;

function ProvenBadge({
  basis,
}: {
  basis: keyof typeof PROVEN_BASIS_LABEL | null | undefined;
}) {
  return (
    <Badge variant="positive">
      {basis ? `Proven · ${PROVEN_BASIS_LABEL[basis]}` : "Proven"}
    </Badge>
  );
}

/** A new-Product draft that keeps everything the photos showed before a proven pre-bind. */
function observedCreateDraft(
  proposal: PhotoGroupProposal,
): Extract<ProductChoice, { kind: "create" }> {
  const observed = proposal.review?.observedIdentity;
  return {
    kind: "create",
    create: {
      ...observed,
      name:
        observed?.name ??
        proposal.review?.observedName ??
        (proposal.product.kind === "existing"
          ? proposal.product.existing?.name
          : undefined) ??
        proposalName(proposal),
    },
  };
}

function ProductChoiceControl({
  proposal,
  saveProduct,
  busy,
}: {
  proposal: PhotoGroupProposal;
  saveProduct: SaveProduct;
  busy: boolean;
}) {
  const product = proposal.product;
  return (
    <Stack gap="sm">
      <Picker
        mode="segmented"
        label="Product choice"
        value={product.kind}
        disabled={busy}
        options={[
          { value: "existing", label: "Existing" },
          { value: "create", label: "New" },
        ]}
        onValueChange={(kind) => {
          if (kind === "create" && product.kind !== "create")
            void saveProduct(observedCreateDraft(proposal));
        }}
      />
      <EntityReferencePicker
        entity="product"
        label="existing product"
        value={null}
        setValue={(item) => {
          if (item) void saveProduct({ kind: "existing", existingId: item.id });
        }}
        disabled={busy}
        placeholder="Choose an existing product"
      />
    </Stack>
  );
}

function ProductPanel({
  runId,
  proposal,
  currentProduct,
  save,
  saveProduct,
  busy,
  labelText,
  onShowEvidence,
}: {
  runId: string;
  proposal: PhotoGroupProposal;
  currentProduct: ReturnType<typeof useSelectedPhotoProduct>;
  save: Save;
  saveProduct: SaveProduct;
  busy: boolean;
  labelText: string;
  onShowEvidence?: () => void;
}) {
  const saveGroup = groupSaver(save);
  const product = proposal.product;
  const batch = usePhotoCandidates();
  const candidates = batch.data?.groups.find(
    (group) => group.groupKey === proposal.groupKey,
  );
  const inferred =
    product.kind === "existing" &&
    candidates?.selectedComparison?.id === product.existing?.id
      ? (candidates?.selectedComparison?.crossCheck ?? [])
      : [];
  const checks = (proposal.crossCheck ?? []).map((check) =>
    check.source === "model" &&
    (check.field === "color" || check.field === "size")
      ? (inferred.find(
          (candidate) =>
            candidate.source === "model" && candidate.field === check.field,
        ) ?? check)
      : check,
  );
  const queryClient = useQueryClient();
  useEntityMetadata("product");
  const renderCreateField = (field: "brandId" | "model" | "notes" | "tags") => {
    if (product.kind !== "create") return null;
    if (field === "brandId")
      return (
        <PhotoBrandControl
          proposal={proposal}
          label="Brand"
          value={product.create.brandId}
          save={saveGroup}
          busy={busy}
        />
      );
    const presentation = entityFieldPresentation(
      queryClient,
      "product",
      field,
      "create",
    );
    if (!presentation.editable) return null;
    const value = product.create[field];
    return (
      <CommitInput
        label={
          field === "notes"
            ? "Product notes"
            : field === "tags"
              ? "Tags (comma separated)"
              : presentation.label
        }
        value={Array.isArray(value) ? value.join(", ") : (value ?? "")}
        crossCheck={
          field === "model"
            ? checks.find((check) => check.field === field)
            : undefined
        }
        className={field === "model" ? "flex-1" : undefined}
        disabled={busy}
        onCommit={(next, onSaved) =>
          saveProduct(
            {
              kind: "create",
              create: {
                ...product.create,
                [field]: field === "tags" ? splitTags(next) : next || null,
              },
            },
            onSaved,
          )
        }
      />
    );
  };
  const productIdentifiers = currentProduct.data ? (
    currentProduct.data.externalIds.length ? (
      <ProductExternalIds identifiers={currentProduct.data.externalIds} />
    ) : (
      "Not recorded"
    )
  ) : currentProduct.isError ? (
    "Current product unavailable"
  ) : (
    "Loading identifier types…"
  );
  const reject = useMutation({
    mutationFn: (
      input: Parameters<typeof photoImport.rejectCandidate.call>[0],
    ) => photoImport.rejectCandidate.call(input),
    onSuccess: async () => {
      await saveProduct(observedCreateDraft(proposal));
      void invalidateOperationTags(queryClient, ripple.runOnly);
      void invalidateOperationTags(queryClient, ripple.recommendations);
    },
    onError: (error) => showErrorToast(error),
  });
  return (
    <Stack gap="sm" className="min-w-0">
      <IdentityDecision runId={runId} proposal={proposal} busy={busy} />
      <PhotoBrandEvidence
        proposal={proposal}
        save={save}
        busy={busy}
        onShowEvidence={onShowEvidence}
      />
      {product.kind === "existing" &&
      !labelText.trim() &&
      !proposal.review?.unresolvedReason ? (
        <Description size="xs">
          No label text — compare the photo with the product
        </Description>
      ) : null}
      {product.kind === "create" ? (
        <>
          <Stack gap="sm">
            <CommitInput
              label="New product name"
              required={
                entityMetadata(queryClient, "product").fields.fields.find(
                  (item) => item.key === "name",
                )?.requiredOnCreate
              }
              crossCheck={checks.find((check) => check.field === "name")}
              actions={[
                ...new Set(
                  checks.flatMap((check) =>
                    check.mark === "disagree-or-missing" &&
                    check.suggestion?.kind === "add_to_name" &&
                    !product.create.name
                      .toLocaleLowerCase()
                      .includes(check.suggestion.value.toLocaleLowerCase())
                      ? [check.suggestion.value]
                      : [],
                  ),
                ),
              ].map((text) => (
                <Button
                  key={text}
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    saveProduct({
                      kind: "create",
                      create: {
                        ...product.create,
                        name: `${product.create.name} ${text}`,
                      },
                    })
                  }
                >
                  Add ‘{text}’ to name
                </Button>
              ))}
              value={product.create.name}
              disabled={busy}
              onCommit={(name, onSaved) =>
                saveProduct(
                  { kind: "create", create: { ...product.create, name } },
                  onSaved,
                )
              }
            />
            <div className="flex min-w-0 flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Category</span>
              <PhotoCategoryPicker
                label="category"
                value={product.create.categoryId}
                disabled={busy}
                placeholder="Choose a category"
                onChange={(categoryId) =>
                  saveProduct({
                    kind: "create",
                    create: { ...product.create, categoryId },
                  })
                }
              />
            </div>
            <Stack gap="sm" className="min-w-0">
              {renderCreateField("brandId")}
              {renderCreateField("model")}
            </Stack>
          </Stack>
          <Disclosure summary="Notes and tags" className="text-xs" keepMounted>
            <Stack gap="xs">
              {renderCreateField("notes")}
              {renderCreateField("tags")}
            </Stack>
          </Disclosure>
        </>
      ) : (
        <>
          {proposal.review?.provenMatch &&
          proposal.review.provenMatch.productId === product.existing?.id ? (
            <Row gap="xs" align="center" wrap>
              <ProvenBadge basis={proposal.review.provenMatch.basis} />
              {proposal.review.provenMatch.matchedIdentifier ? (
                <Description size="xs">
                  {proposal.review.provenMatch.matchedIdentifier}
                </Description>
              ) : null}
            </Row>
          ) : null}
          <FieldCrossChecks
            checks={checks}
            product={currentProduct.data}
            unavailable={currentProduct.isError}
            identifiers={productIdentifiers}
          />
          {currentProduct.isError ? (
            <InlineLoadFailure
              title="the current Product"
              error={currentProduct.error}
              onRetry={() => void currentProduct.refetch()}
            />
          ) : null}
          {product.existing ? (
            currentProduct.data ? (
              <SelectedProductEvidence
                product={currentProduct.data}
                showCover={!labelText.trim()}
                identifiers={
                  currentProduct.data.externalIds.length &&
                  !checks.some(
                    (check) =>
                      check.field === "identifiers" && check.labelValue,
                  )
                    ? productIdentifiers
                    : null
                }
              />
            ) : !currentProduct.isError ? (
              <Description size="xs">Loading Product evidence…</Description>
            ) : null
          ) : (
            <StatusText tone="warning">Choose a live Product.</StatusText>
          )}
          <Row gap="sm" wrap>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || reject.isPending}
              onClick={() => {
                if (product.existing)
                  reject.mutate({
                    runId,
                    groupKey: proposal.groupKey,
                    productId: product.existing.id,
                    operationId: crypto.randomUUID(),
                  });
              }}
            >
              Not this one…
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={batch.isFetching}
              onClick={() => void batch.refetch(proposal.groupKey)}
            >
              {batch.isFetching ? "Refreshing…" : "Refresh"}
            </Button>
          </Row>
          <ExistingProductChanges
            proposal={proposal}
            current={currentProduct}
            save={saveGroup}
            busy={busy}
          />
        </>
      )}
      {proposal.evidence ? (
        <Disclosure summary="Why the agent proposed this" className="text-xs">
          <p className="leading-relaxed whitespace-pre-wrap text-muted-foreground">
            {proposal.evidence}
          </p>
        </Disclosure>
      ) : null}
    </Stack>
  );
}

function SettledPhotoProductSuggestions({
  runId,
  proposal,
  imagesById,
}: {
  runId: string;
  proposal: PhotoGroupProposal;
  imagesById: ImagesById;
}) {
  const proposals = useMemo(() => [proposal], [proposal]);
  const images = useMemo(() => [...imagesById.values()], [imagesById]);
  const candidates = usePhotoRunCandidates(runId, proposals, images);
  return (
    <PhotoCandidatesContext.Provider value={candidates}>
      <PhotoProductSuggestions proposal={proposal} settled />
    </PhotoCandidatesContext.Provider>
  );
}

function PhotoProductSuggestions({
  proposal,
  onPick,
  busy,
  settled = false,
}: {
  proposal: PhotoGroupProposal;
  onPick?: (id: ProductShortcode) => void;
  busy?: boolean;
  settled?: boolean;
}) {
  const suggestions = usePhotoCandidates();
  const group = suggestions.data?.groups.find(
    (item) => item.groupKey === proposal.groupKey,
  );
  const closest = group?.candidates[0];
  const strongDuplicate =
    proposal.product.kind === "create" &&
    closest?.duplicateStrength === "strong";
  const [open, setOpen] = useState(false);
  if (suggestions.isError || group?.status === "failed")
    return (
      <Stack gap="xs">
        <Row gap="xs">
          <span className="text-xs">Couldn't check ·</span>
          <Button
            size="sm"
            variant="ghost"
            disabled={suggestions.isFetching}
            onClick={() => void suggestions.refetch(proposal.groupKey)}
          >
            Retry
          </Button>
        </Row>
        <StatusText tone="destructive">
          {group?.error ?? suggestions.error?.message}
        </StatusText>
      </Stack>
    );
  const selectedClosest =
    proposal.product.kind === "existing" &&
    closest?.id === proposal.product.existing?.id;
  if (selectedClosest && !open) return null;
  return (
    <Stack gap="xs">
      {selectedClosest ? null : !group ? (
        <Description size="xs">Checking existing Products…</Description>
      ) : closest && strongDuplicate ? (
        <Panel
          tone="warning"
          className="text-xs"
          render={<Row gap="xs" align="center" wrap />}
        >
          Possible duplicate:
          <EntityRefLink
            entity="product"
            data={{ id: closest.id, name: closest.name }}
          />
          <Button size="sm" variant="ghost" onClick={() => setOpen(!open)}>
            {open ? "Hide" : "Compare"}
          </Button>
        </Panel>
      ) : closest ? (
        // Weak lexical neighbours are not evidence; offer the list without naming one.
        <Button
          size="sm"
          variant="ghost"
          className="self-start text-xs text-muted-foreground"
          onClick={() => setOpen(!open)}
        >
          {open ? "Hide existing Products" : "Compare existing Products"}
        </Button>
      ) : (
        <EmptyState size="inline">No matching existing Products.</EmptyState>
      )}
      {open ? (
        <Button
          size="sm"
          variant="ghost"
          className="self-start text-xs"
          disabled={suggestions.isFetching}
          onClick={() => void suggestions.refetch(proposal.groupKey)}
        >
          {suggestions.isFetching ? "Refreshing…" : "Refresh"}
        </Button>
      ) : null}
      {open ? (
        <RecordList>
          {group?.candidates.map((candidate) => (
            <RecordRow
              key={candidate.id}
              primary={
                <EntityRefLink
                  entity="product"
                  data={{ id: candidate.id, name: candidate.name }}
                />
              }
              trailing={
                candidate.proofTier === "proven" ? (
                  <ProvenBadge basis={candidate.provenBasis} />
                ) : candidate.match.matchedIdentifiers?.length ? (
                  <Badge variant="secondary">Identifier match</Badge>
                ) : null
              }
              actions={
                settled && proposal.committedProduct ? null : (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onPick?.(candidate.id)}
                  >
                    {proposal.product.kind === "existing" &&
                    proposal.product.existing?.id === candidate.id
                      ? "Selected"
                      : "Choose Product"}
                  </Button>
                )
              }
              detail={
                <Stack gap="xs">
                  <ProductVariantEvidence
                    comparison={candidate.match.variant}
                    firstLabel="Photo"
                    secondLabel="Product"
                  />
                  <Facts
                    layout="inline"
                    className="text-xs"
                    facts={[
                      {
                        label: "Recorded count",
                        value: candidate.quantity?.onHandUnits ?? "Not counted",
                      },
                      {
                        label: "Expected",
                        value:
                          candidate.quantity?.quantityLedger.expectedQuantity ??
                          "Unknown",
                      },
                    ]}
                  />
                  {candidate.purchaseLines?.map((line) => (
                    <PurchaseLineRow key={line.expenseId} line={line} />
                  ))}
                </Stack>
              }
            />
          ))}
        </RecordList>
      ) : null}
      {group?.rejectedCandidates.map((candidate) => (
        <p key={candidate.id} className="text-xs text-muted-foreground">
          {candidate.name} · Rejected
        </p>
      ))}
    </Stack>
  );
}

type RunLocation = {
  id: NonNullable<NonNullable<PhotoGroupProposal["inventory"]>["locationId"]>;
  name: string;
};

/** The Location most of this run's groups receive into, so switching a
 * reference-only group to "add to inventory" lands where its siblings did. */
function usualRunLocation(
  proposals: readonly PhotoGroupProposal[],
): RunLocation | null {
  const counts = new Map<RunLocation["id"], RunLocation & { count: number }>();
  for (const { inventory } of proposals) {
    if (!inventory?.locationId || !inventory.locationName) continue;
    const seen = counts.get(inventory.locationId);
    counts.set(inventory.locationId, {
      id: inventory.locationId,
      name: inventory.locationName,
      count: (seen?.count ?? 0) + 1,
    });
  }
  const [usual] = [...counts.values()].sort((a, b) => b.count - a.count);
  return usual ? { id: usual.id, name: usual.name } : null;
}

function InventoryFields({
  proposal,
  save,
  busy,
  runLocation,
  receiveBlockedReason,
}: {
  proposal: PhotoGroupProposal;
  save: SaveGroup;
  busy: boolean;
  runLocation: RunLocation | null;
  receiveBlockedReason: string | undefined;
}) {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata("inventory");
  const inventory = proposal.inventory;
  const quantity = inventory?.quantity ?? 1;
  const { session, state } = usePhotoDraft();
  const entryErrorId = useId();
  const entryError = state.drafts.get(entryErrorId)?.value;
  const existingEntry = useQuery(
    entityDetailFor("inventory").queryOptions(
      inventory?.existingEntryId ?? "",
      { enabled: Boolean(inventory?.existingEntryId) },
    ),
  );
  const ownerField = metadata.fields.fields.find(
    (field) => field.key === "ownerLedgerPartyId",
  );
  const existingAmount = existingEntry.data
    ? fieldValueOf(existingEntry.data.fields.amount)
    : null;
  const destination =
    proposal.product.kind === "existing" ? proposal.product.existing?.id : null;
  useEffect(
    () => session.forget(entryErrorId),
    [session, entryErrorId, destination],
  );
  useEffect(() => () => session.forget(entryErrorId), [session, entryErrorId]);
  const saveStock: SaveGroup = (build) =>
    save(build).then((success) => {
      if (success) session.forget(entryErrorId);
      return success;
    });
  const review = reviewDecision(proposal);
  const changeIntent = (stockIntent: PhotoGroupDecision["stockIntent"]) =>
    saveStock(() =>
      withReview(
        proposal,
        { stockIntent },
        {
          inventory:
            stockIntent !== "receive"
              ? undefined
              : (toGroupInput(proposal).inventory ??
                (runLocation
                  ? { locationId: runLocation.id, quantity: 1, mode: "create" }
                  : undefined)),
        },
      ),
    );
  const setOwner = (
    ownerPartyId: NonNullable<
      PhotoGroupProposalGroup["inventory"]
    >["ownerPartyId"],
  ) =>
    saveStock(() =>
      withReview(proposal, undefined, {
        inventory: {
          ...toGroupInput(proposal).inventory!,
          ownershipMode: "explicit",
          ownerPartyId,
          mode: "create",
          existingEntryId: undefined,
        },
      }),
    );
  const selected =
    inventory?.locationId && inventory.locationName
      ? { id: inventory.locationId, name: inventory.locationName }
      : null;
  return (
    <div className="border-t border-border pt-3">
      <div className="mb-2 flex flex-col gap-1 text-xs">
        Inventory
        <Picker
          mode="choose"
          label="stock decision"
          value={review.stockIntent}
          disabled={busy}
          options={[
            { value: "evidence", label: "Just a reference photo" },
            { value: "counted", label: "Already counted · no stock change" },
            {
              value: "historical",
              label: "Historical or sold · no stock change",
            },
            {
              value: "receive",
              label: "Yes, add to inventory",
              disabledReason: receiveBlockedReason,
            },
          ]}
          onValueChange={(intent) => {
            if (
              intent === "evidence" ||
              intent === "counted" ||
              intent === "historical" ||
              (intent === "receive" && !receiveBlockedReason)
            )
              void changeIntent(intent);
          }}
        />
      </div>
      {review.stockIntent === "receive" && !receiveBlockedReason ? (
        <Stack gap="sm">
          <Row gap="sm" align="end" className="min-w-0">
            <div className="flex min-w-0 flex-1 flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Receive into</span>
              <EntityReferencePicker
                entity="location"
                label="location"
                value={selected}
                setValue={(item) =>
                  saveStock(() =>
                    withReview(
                      proposal,
                      { stockIntent: "receive" },
                      {
                        inventory: item
                          ? {
                              ownershipMode: inventory?.ownershipMode,
                              ownerPartyId: inventory?.ownerPartyId,
                              locationId: item.id,
                              quantity,
                              mode: "create",
                              existingEntryId: undefined,
                            }
                          : undefined,
                      },
                    ),
                  )
                }
                disabled={busy}
                placeholder="No inventory entry"
                clearable
              />
            </div>
            {inventory?.locationId ? (
              <CommitInput
                label="Qty"
                type="number"
                className="w-20"
                value={String(quantity)}
                disabled={busy}
                onCommit={(next, onSaved) => {
                  const parsed = Number(next);
                  if (Number.isInteger(parsed) && parsed > 0)
                    return save(() => {
                      const input = toGroupInput(proposal);
                      return input.inventory
                        ? {
                            ...input,
                            inventory: { ...input.inventory, quantity: parsed },
                          }
                        : input;
                    }, onSaved);
                }}
              />
            ) : null}
          </Row>
          {inventory?.locationId ? (
            <p className="mt-2 text-xs text-muted-foreground">
              {inventory.mode === "add"
                ? existingAmount
                  ? `Add ${quantity} to ${existingAmount.value} at ${inventory.locationName}: ${existingAmount.value + quantity} after applying.`
                  : `Add ${quantity} to the explicitly selected entry at ${inventory.locationName}.`
                : `Create a count of ${quantity} at ${inventory.locationName}.`}
            </p>
          ) : (
            <Description size="xs" className="mt-2">
              Choose a location to receive stock, or choose a stock decision
              that leaves Inventory unchanged.
            </Description>
          )}
          {proposal.product.kind === "existing" && proposal.product.existing ? (
            <EntityReferencePicker
              entity="inventory"
              label="existing stock entry"
              scope={{ productIdFilter: proposal.product.existing.id }}
              value={
                inventory?.existingEntryId
                  ? { id: inventory.existingEntryId, name: "" }
                  : null
              }
              disabled={busy}
              placeholder="Or choose an existing entry to add to"
              setValue={(item) => {
                if (!item) return;
                session.forget(entryErrorId);
                void save(async () => {
                  const entry = await entityDetailFor("inventory").readFresh(
                    item.id,
                  );
                  if (!entry)
                    throw new Error("Inventory entry no longer exists");
                  if (
                    fieldValueOf(entry.fields.amount)?.unit !== "each" ||
                    entry.placement !== "stock"
                  )
                    throw new Error("Choose stock counted in whole items");
                  const owner =
                    entry.fields.ownerLedgerPartyId.current.assignment;
                  return withReview(
                    proposal,
                    { stockIntent: "receive" },
                    {
                      inventory: {
                        locationId: entry.location.id,
                        quantity,
                        mode: "add",
                        existingEntryId: entry.id,
                        ownershipMode:
                          owner?.kind === "inherit" ? "inherit" : "explicit",
                        ownerPartyId:
                          owner?.kind === "value" ? owner.value : null,
                      },
                    },
                  );
                }).then((success) => {
                  if (!success)
                    session.edit(
                      entryErrorId,
                      proposal.groupKey,
                      "Retry the stock-entry selection before applying",
                      "",
                    );
                });
              }}
            />
          ) : null}
          {entryError ? (
            <StatusText
              id={entryErrorId}
              tabIndex={-1}
              tone="destructive"
              data-photo-unsaved="true"
            >
              {entryError}
            </StatusText>
          ) : null}
          {inventory?.locationId && (inventory.mode === "add" || entryError) ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                saveStock(() => {
                  const input = toGroupInput(proposal);
                  return {
                    ...input,
                    inventory: input.inventory
                      ? {
                          ...input.inventory,
                          mode: "create",
                          existingEntryId: undefined,
                        }
                      : undefined,
                  };
                })
              }
            >
              Create a fresh count here
            </Button>
          ) : null}
          {inventory?.locationId ? (
            <Stack gap="xs">
              <p className="text-xs text-muted-foreground">
                Owner:{" "}
                {inventory.ownershipMode === "explicit" &&
                inventory.ownerPartyId === null
                  ? "Household"
                  : inventory.ownershipMode === "inherit"
                    ? existingEntry.data && ownerField
                      ? (compactFieldText(
                          queryClient,
                          "inventory",
                          existingEntry.data,
                          ownerField,
                        ) ?? "Inherited from acquisition evidence")
                      : "Inherited from acquisition evidence"
                    : inventory.ownerPartyId
                      ? "Selected owner"
                      : "Run member"}
              </p>
              <EntityReferencePicker
                entity="ledgerParty"
                label="stock owner"
                value={
                  inventory.ownerPartyId
                    ? { id: inventory.ownerPartyId, name: "" }
                    : null
                }
                disabled={busy}
                placeholder="Choose an owner"
                setValue={(item) => setOwner(item?.id ?? null)}
                clearable
              />
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => setOwner(null)}
              >
                Use household ownership
              </Button>
            </Stack>
          ) : (
            <StatusText tone="warning">
              Choose a location before receiving stock.
            </StatusText>
          )}
        </Stack>
      ) : (
        <Description size="xs">
          Attach photos with no Inventory write. Historical photos do not record
          a sale.
        </Description>
      )}
    </div>
  );
}

function ProposalCard({
  runId,
  runStatus,
  proposal,
  proposals,
  imagesById,
  busy,
  save,
  action,
  approve,
}: {
  runId: string;
  runStatus: string;
  proposal: PhotoGroupProposal;
  proposals: readonly PhotoGroupProposal[];
  imagesById: ImagesById;
  busy: boolean;
  save: Save;
  action: ReturnType<typeof useReviewAction>;
  approve: (groupKey: string) => Promise<void>;
}) {
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const currentProduct = useSelectedPhotoProduct(runId, proposal.product);
  const stockAlreadyCounted =
    currentProduct.data?.stockReceiptAllowed === false;
  const receiveBlockedReason = stockAlreadyCounted
    ? "This one-of-a-kind item is already counted."
    : proposal.product.kind === "existing" && !currentProduct.data
      ? currentProduct.isError
        ? "Current stock could not be checked."
        : "Checking current stock."
      : undefined;
  const { state } = usePhotoDraft();
  const approving = state.approving !== null;
  const mergeTargets = proposals.filter(
    (other) =>
      other.state === "proposed" && other.groupKey !== proposal.groupKey,
  );
  // Photos deleted or settled outside this review (e.g. a direct commit) make
  // the group unapprovable and undiscardable; removing it is the way out.
  const stale = isStaleGroup(proposal, imagesById, runStatus);
  const descriptionsPending = awaitingDescriptions(proposal, imagesById);
  const saveGroup = groupSaver(save);
  const saveProduct: SaveProduct = (next, onSaved) =>
    saveGroup(() => selectPhotoProduct(proposal, next), onSaved);
  const changeCount = photoProductChangeCount(proposal.review?.productChanges);
  return (
    <Section
      data-photo-group={proposal.groupKey}
      className="max-sm:[&>[data-slot=section-heading]>div:first-child]:basis-full"
      headingAs="h3"
      title={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 break-words">{proposalName(proposal)}</span>
          <Badge
            variant="secondary"
            className={
              proposal.product.kind === "create"
                ? "bg-action-create-surface text-action-create"
                : "bg-action-link-surface text-action-link"
            }
          >
            {proposal.product.kind === "create" ? "＋ New" : "↪ Attach"}
          </Badge>
        </span>
      }
      actions={
        <Row align="center" gap="xs" wrap className="w-full sm:w-auto">
          {mergeTargets.length ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                disabled={busy}
                render={
                  <Button
                    variant="ghost"
                    size="sm"
                    className="min-h-11 sm:min-h-0"
                  />
                }
              >
                <ArrowsMergeIcon />
                Combine photo groups…
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Move every photo into</DropdownMenuLabel>
                  {mergeTargets.map((target) => (
                    <DropdownMenuItem
                      key={target.groupKey}
                      onClick={() =>
                        save(() =>
                          mergeGroups(
                            proposals,
                            proposal.groupKey,
                            target.groupKey,
                          ),
                        )
                      }
                    >
                      <span className="truncate">{proposalName(target)}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {stale ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                save(() => ({
                  groups: [],
                  removeGroupKeys: [proposal.groupKey],
                }))
              }
            >
              Remove group
            </Button>
          ) : null}
          <Button
            variant="destructive"
            size="sm"
            className="min-h-11 sm:min-h-0"
            disabled={busy || stale}
            onClick={() =>
              action.mutate({
                action: "discard",
                groupKey: proposal.groupKey,
              })
            }
          >
            <TrashIcon />
            Discard
          </Button>
        </Row>
      }
      onKeyDown={(event) => {
        if (
          (event.metaKey || event.ctrlKey) &&
          event.key === "Enter" &&
          !busy &&
          !approving &&
          !proposal.blockedReason &&
          !stale
        ) {
          event.preventDefault();
          void approve(proposal.groupKey);
        }
      }}
    >
      <div className="@container/photo-editor">
        <PhotoProductSuggestions
          proposal={proposal}
          busy={busy}
          onPick={(existingId) =>
            void saveProduct({ kind: "existing", existingId })
          }
        />
        <div className="grid min-w-0 gap-4 @xl/photo-editor:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-3">
            <GroupPhotos
              proposal={proposal}
              proposals={proposals}
              imagesById={imagesById}
              save={save}
              editable
              busy={busy}
            />
            <div id={`photo-evidence-${proposal.groupKey}`}>
              <Disclosure
                summary="Photo evidence and label text"
                open={evidenceOpen}
                onOpenChange={setEvidenceOpen}
                keepMounted
              >
                <GroupEvidence proposal={proposal} imagesById={imagesById} />
              </Disclosure>
            </div>
          </div>
          <div className="min-w-0 space-y-4">
            <Disclosure summary="Choose a different Product" keepMounted>
              <ProductChoiceControl
                proposal={proposal}
                saveProduct={saveProduct}
                busy={busy}
              />
            </Disclosure>
            <section aria-label="Product details" className="min-w-0">
              <ProductPanel
                runId={runId}
                proposal={proposal}
                currentProduct={currentProduct}
                save={save}
                saveProduct={saveProduct}
                busy={busy}
                onShowEvidence={() => {
                  setEvidenceOpen(true);
                  revealAfterCommit(
                    `photo-evidence-${proposal.groupKey}`,
                    "nearest",
                  );
                }}
                labelText={proposal.images
                  .map((entry) => imagesById.get(entry.id)?.recognizedText)
                  .filter(Boolean)
                  .join("\n")}
              />
            </section>
            <section
              aria-label="Inventory decision"
              className="border-t border-border pt-3"
            >
              <InventoryFields
                proposal={proposal}
                save={saveGroup}
                busy={busy}
                runLocation={usualRunLocation(proposals)}
                receiveBlockedReason={receiveBlockedReason}
              />
            </section>
          </div>
        </div>
        {proposal.review?.stockIntent === "receive" &&
        (stockAlreadyCounted ||
          currentProduct.data?.inventoryEntries?.length) ? (
          <div className="mt-3 space-y-2 text-xs">
            <p>
              Stock is already recorded for this Product. If these photos show
              that same item, attach them without adding another unit.
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void saveGroup(() =>
                  withReview(
                    proposal,
                    { stockIntent: "counted" },
                    { inventory: undefined },
                  ),
                )
              }
            >
              Already counted · attach photos
            </Button>
          </div>
        ) : null}
        {proposal.missingImageCount ? (
          <StatusText as="p" tone="warning" className="mt-3 text-xs">
            {proposal.missingImageCount === 1
              ? "1 photo in this group was deleted."
              : `${proposal.missingImageCount} photos in this group were deleted.`}
          </StatusText>
        ) : null}
        {stale ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void approve(proposal.groupKey)}
          >
            Recover applied result
          </Button>
        ) : null}
        {stale ? (
          <StatusText as="p" tone="warning" className="mt-3 text-xs">
            This group includes photos that can no longer be reviewed. Remove
            the group to continue.
          </StatusText>
        ) : null}
        {descriptionsPending.length ? (
          <StatusText as="p" tone="warning" className="mt-3 text-xs">
            Approval waits for the AI description of{" "}
            {descriptionsPending.length}{" "}
            {descriptionsPending.length === 1 ? "photo" : "photos"}. Open a
            failed photo to retry its analysis. Device analysis and cutouts can
            continue in the background.
          </StatusText>
        ) : null}
        {proposal.lastError ? (
          <StatusText as="p" tone="destructive" className="mt-3 text-xs">
            Last approval failed: {proposal.lastError}
          </StatusText>
        ) : null}
        {proposal.blockedReason ? (
          <p className="mt-2 text-xs text-muted-foreground">
            {proposal.blockedReason}
          </p>
        ) : null}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
          <p className="max-w-2xl text-xs text-muted-foreground">
            {proposal.product.kind === "create"
              ? `Creates ${proposalName(proposal)} and attaches ${countLabel(proposal.images.length, "photo")}`
              : `Attaches ${countLabel(proposal.images.length, "photo")} to ${proposalName(proposal)}`}
            {proposal.inventory?.locationId
              ? ` and adds ${countLabel(proposal.inventory.quantity, "unit")} at ${proposal.inventory.locationName}`
              : ""}
            .
            {proposal.product.kind === "existing" ? (
              <span className="block font-medium text-foreground">
                {changeCount ? (
                  `${countLabel(changeCount, "product change")} selected`
                ) : (
                  <span>No product details changed</span>
                )}{" "}
                · Add photos to gallery
              </span>
            ) : null}
          </p>
          <Button
            onMouseDown={(event) => event.preventDefault()}
            disabled={
              approving ||
              (action.isPending && action.variables?.action !== "save") ||
              stale ||
              descriptionsPending.length > 0 ||
              Boolean(proposal.blockedReason)
            }
            onClick={() => void approve(proposal.groupKey)}
          >
            <CheckIcon />
            {proposal.product.kind === "create"
              ? proposal.inventory
                ? `Create product and add ${proposal.inventory.quantity}`
                : "Create product and attach photos"
              : proposal.inventory
                ? `${changeCount ? "Update product" : "Attach photos"} and add ${proposal.inventory.quantity}`
                : `Apply and attach ${countLabel(proposal.images.length, "photo")}`}
            <Kbd aria-hidden="true" className="text-xs opacity-70">
              Ctrl/⌘ Enter
            </Kbd>
          </Button>
        </div>
      </div>
    </Section>
  );
}

const DESCRIPTION_BLOCKING = new Set<ImageProcessingJobState>([
  "pending",
  "waiting_for_device",
  "leased",
  "failed",
]);

function awaitingDescriptions(
  proposal: PhotoGroupProposal,
  imagesById: ImagesById,
) {
  return proposal.images.filter((entry) => {
    const state = imagesById.get(entry.id)?.describe;
    return state != null && DESCRIPTION_BLOCKING.has(state);
  });
}
const STOCK_OUTCOME = {
  evidence: "Reference photo only · no stock change",
  counted: "Already counted · no stock change",
  historical: "Historical or sold · no stock change",
  receive: "No stock received",
} satisfies Record<PhotoGroupDecision["stockIntent"], string>;

function SettledGroup({
  runId,
  proposal,
  imagesById,
}: {
  runId: string;
  proposal: PhotoGroupProposal;
  imagesById: ImagesById;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("product");
  const productReviewFields = productReviewFieldsFor(queryClient);
  const productCategoryField = productCategoryPresentation(queryClient);
  const committed = proposal.state === "committed";
  return (
    <Stack gap="sm" className="mt-2">
      <Row gap="sm" align="start" className="min-w-0">
        {proposal.images.length ? (
          <Row gap="xs" className="shrink-0">
            {proposal.images.map((entry) => (
              <PhotoThumb
                key={entry.id}
                image={imagesById.get(entry.id)}
                size={48}
                dimmed={!committed}
              />
            ))}
          </Row>
        ) : null}
        <Stack gap="xs" className="min-w-0 text-xs">
          {proposal.committedProduct ? (
            <span className="text-sm">
              <EntityRefLink
                entity="product"
                data={{
                  id: proposal.committedProduct.id,
                  name: proposal.committedProduct.name,
                }}
              />
            </span>
          ) : null}
          {proposal.committedInventoryId ? (
            <span>
              Received {proposal.inventory?.quantity ?? 0} at{" "}
              <EntityRefLink
                entity="inventory"
                data={{
                  id: proposal.committedInventoryId,
                  name:
                    proposal.inventory?.locationName ||
                    proposal.committedInventoryId,
                }}
              />
            </span>
          ) : (
            <span className="text-muted-foreground">
              {committed
                ? STOCK_OUTCOME[reviewDecision(proposal).stockIntent]
                : "Nothing written"}
            </span>
          )}
        </Stack>
      </Row>
      {committed && proposal.review?.fieldSuggestions?.length ? (
        <Disclosure
          summary={`Applied field reviews · ${proposal.review.fieldSuggestions.length}`}
        >
          <RecordList aria-label="Applied field reviews">
            {proposal.review.fieldSuggestions.map((suggestion) => (
              <RecordRow
                key={suggestion.id}
                primary={
                  productReviewFields.find(
                    (field) => field.key === suggestion.field,
                  )?.presentation.label ??
                  (suggestion.field === "categoryId"
                    ? productCategoryField.label
                    : suggestion.field)
                }
                secondary="Applied with this item approval · saved changes are in Product activity"
                trailing={
                  <Disclosure summary="Review provenance">
                    <code className="text-2xs break-all">{suggestion.id}</code>
                  </Disclosure>
                }
              />
            ))}
          </RecordList>
        </Disclosure>
      ) : null}
      {committed ? (
        <Section
          headingAs="h4"
          disclosure={{}}
          className="border-t border-border pt-2"
          title="Link a purchase line"
        >
          <ExpenseLinkReview runId={runId} proposal={proposal} />
        </Section>
      ) : null}
      {committed && proposal.product.kind === "create" ? (
        <Section
          headingAs="h4"
          disclosure={{}}
          className="border-t border-border pt-2"
          title="Review possible matches"
        >
          <SettledPhotoProductSuggestions
            runId={runId}
            proposal={proposal}
            imagesById={imagesById}
          />
        </Section>
      ) : null}
    </Stack>
  );
}

/** Keep visited panes mounted so switching items preserves drafts and focus targets. */
function DeferredPhotoGroup({
  eager,
  children,
}: {
  eager: boolean;
  children: ReactNode;
}) {
  const [visited, setVisited] = useState(eager);
  useEffect(() => {
    if (eager) setVisited(true);
  }, [eager]);
  return eager || visited ? children : null;
}

function PhotoRunDestination({
  defaults,
  disabled,
  onChange,
}: {
  defaults?: PhotoRunDefaults | null;
  disabled: boolean;
  onChange: (defaults: PhotoRunDefaults) => void;
}) {
  defaults ??= { stockIntent: "receive", locationId: null };
  const current = defaults;
  const [selected] = useSelectedPickerItems(
    "location",
    current.locationId ? [current.locationId] : [],
    [],
  );
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-border pb-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">
          {defaults.stockIntent === "receive"
            ? "Owned items"
            : defaults.stockIntent === "historical"
              ? "Historical photos"
              : "Reference photos"}
        </p>
        <p className="text-xs text-muted-foreground">
          {defaults.stockIntent === "receive"
            ? "Choose a storage location once. Item-specific choices stay unchanged."
            : "Photos attach without adding stock. Change Inventory on an item to make an exception."}
        </p>
      </div>
      {defaults.stockIntent === "receive" ? (
        <div className="w-full sm:w-64">
          <EntityReferencePicker
            entity="location"
            label="Default storage location"
            value={
              selected
                ? {
                    ...selected,
                    id: parseShortcodeFor("location", selected.id),
                  }
                : null
            }
            disabled={disabled}
            placeholder="Choose storage location"
            setValue={(item) =>
              onChange({
                ...current,
                locationId: item
                  ? parseShortcodeFor("location", item.id)
                  : null,
              })
            }
          />
        </div>
      ) : null}
    </div>
  );
}

function photoItemStatus(
  item: PhotoGroupProposal,
  imagesById: ImagesById,
  runStatus: string,
) {
  if (item.state !== "proposed")
    return item.state === "committed" ? "Applied" : "Discarded";
  if (item.blockedReason) return item.blockedReason;
  if (isStaleGroup(item, imagesById, runStatus))
    return "Photos changed · review this group";
  if (awaitingDescriptions(item, imagesById).length)
    return "Waiting for photo descriptions";
  return `${item.product.kind === "create" ? "New Product" : "Existing Product"} · Ready to approve`;
}

function PhotoItemList({
  items,
  activeGroupKey,
  setActiveGroupKey,
  imagesById,
  selected,
  onSelectionChange,
  busy,
  runStatus,
}: {
  items: readonly PhotoGroupProposal[];
  activeGroupKey?: string;
  setActiveGroupKey: (key: string) => void;
  imagesById: ImagesById;
  selected: ReadonlySet<string>;
  onSelectionChange: (keys: Iterable<string>) => void;
  busy: boolean;
  runStatus: string;
}) {
  const isMobile = useIsMobile();
  return (
    <nav
      aria-label="Items to review"
      className="max-h-[60vh] overflow-auto border-y border-border lg:sticky lg:top-4"
    >
      {items.map((item) => (
        <div
          key={item.groupKey}
          className="flex items-start gap-2 border-b border-border last:border-b-0"
        >
          {item.state === "proposed" ? (
            <label
              htmlFor={`photo-select-${item.groupKey}`}
              className="flex w-7 shrink-0 items-center justify-center self-stretch max-md:min-h-11 max-md:w-11"
            >
              <Checkbox
                id={`photo-select-${item.groupKey}`}
                aria-label={`Select ${proposalName(item)} for batch approval`}
                checked={selected.has(item.groupKey)}
                disabled={busy || Boolean(item.blockedReason)}
                onCheckedChange={(checked) =>
                  onSelectionChange(
                    checked
                      ? [...selected, item.groupKey]
                      : [...selected].filter((key) => key !== item.groupKey),
                  )
                }
              />
            </label>
          ) : null}
          <div className="min-w-0 flex-1">
            <button
              type="button"
              id={`photo-item-${item.groupKey}`}
              aria-current={
                activeGroupKey === item.groupKey ? "true" : undefined
              }
              aria-controls={`photo-group-${item.groupKey}`}
              className="flex min-h-11 w-full min-w-0 flex-1 gap-2 p-2 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring aria-current:bg-muted"
              onKeyDown={(event) => {
                if (!(event.target instanceof HTMLButtonElement)) return;
                const index = items.findIndex(
                  (item) => item.groupKey === activeGroupKey,
                );
                const delta =
                  event.key === "ArrowDown" || event.key === "j"
                    ? 1
                    : event.key === "ArrowUp" || event.key === "k"
                      ? -1
                      : 0;
                if (!delta) return;
                event.preventDefault();
                const next =
                  items[Math.max(0, Math.min(items.length - 1, index + delta))];
                if (next) {
                  setActiveGroupKey(next.groupKey);
                  document
                    .getElementById(`photo-item-${next.groupKey}`)
                    ?.focus();
                }
              }}
              onClick={() => {
                setActiveGroupKey(item.groupKey);
                if (isMobile)
                  revealAfterCommit(`photo-group-${item.groupKey}`, "start");
              }}
            >
              <PhotoThumb image={coverPhoto(item, imagesById)} size={40} />
              <span className="min-w-0 space-y-1">
                <span className="block text-sm font-medium break-words">
                  {proposalName(item)}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {photoItemStatus(item, imagesById, runStatus)}
                </span>
                {item.inventory ? (
                  <span className="block text-xs text-muted-foreground">
                    {item.inventory.quantity} ·{" "}
                    {item.inventory.locationName ?? "Choose location"}
                  </span>
                ) : null}
              </span>
            </button>
            {(() => {
              const choice = brandChoice(item);
              return choice?.brandId ? (
                <div className="px-2 pb-2 text-xs">
                  <EntityRefLink entity="vendor" id={choice.brandId} />
                </div>
              ) : choice?.brandCreate ? (
                <p className="px-2 pb-2 text-xs text-muted-foreground">
                  New brand: {choice.brandCreate.name}
                </p>
              ) : null;
            })()}
          </div>
        </div>
      ))}
    </nav>
  );
}

function activePhotoKey(
  items: readonly PhotoGroupProposal[],
  key: string | null,
) {
  return (items.find((item) => item.groupKey === key) ?? items[0])?.groupKey;
}

function photoDecisionStatus(
  action: ReturnType<typeof useReviewAction>,
): string {
  const saving = action.variables?.action === "save";
  if (action.isPending)
    return saving ? "Saving changes…" : "Applying decision…";
  if (action.isError)
    return `${saving ? "Changes were not saved" : "Decision was not applied"}: ${action.error.message}`;
  if (action.isSuccess)
    return saving
      ? "Proposal saved · records change only on approval"
      : "Decision applied";
  return "Proposal edits save when you leave a field. Approve to apply them.";
}

export function PhotoGroupReview({
  runId,
  query,
  hasAgent,
}: {
  runId: string;
  hasAgent: boolean;
  query: ReturnType<typeof usePhotoRunReview>;
}) {
  const [session] = useState(() => new PhotoReviewDraftSession());
  const proposals = query.data?.review.proposals;
  const reviewView = usePhotoReviewScope({ proposals, getName: proposalName });
  const {
    admitted,
    visible: visibleProposals,
    ready,
    filteredReady,
  } = reviewView;
  const draft = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  const queryClient = useQueryClient();
  const [activeGroupKey, setActiveGroupKey] = useState<string | null>(null);
  const activeKey = activePhotoKey(visibleProposals, activeGroupKey);
  // Duplicate candidates are computed on demand for the group the member has
  // open; nothing refreshes them in the background (#3438).
  const candidateProposals = useMemo(
    () =>
      (proposals ?? NO_PROPOSALS).filter(
        (proposal) =>
          proposal.state === "proposed" && proposal.groupKey === activeKey,
      ),
    [proposals, activeKey],
  );
  const candidates = usePhotoRunCandidates(
    runId,
    candidateProposals,
    query.data?.images,
  );
  const action = useReviewAction(runId);
  const defaultsCommand = useWorkflowCommand({
    onResult: ({ result }) => {
      queryClient.setQueryData(
        photoImport.review.queryKey({ runId }),
        photoRunReviewResponse.parse(result),
      );
    },
  });
  const nextAttention = useRef<string | null>(null);
  const save: Save = async (build, onSaved) => {
    try {
      await session.save(async () => {
        const edit = await build();
        await action.mutateAsync({ action: "save", ...edit, onSaved });
      });
      return true;
    } catch (error) {
      showErrorToast(error);
      return false;
    }
  };
  const approve = (groupKeys: string[]) =>
    session.approve(groupKeys, async () => {
      try {
        // Blur joins the focused input to the session's save barrier before revision capture.
        if (document.activeElement instanceof HTMLElement)
          document.activeElement.blur();
        await session.flushSaves();
        await Promise.resolve();
        const unsaved = [...session.getSnapshot().drafts].find(([, field]) =>
          groupKeys.includes(field.groupKey),
        );
        if (unsaved) {
          // Approval's finally re-enables the field before focus can land.
          requestAnimationFrame(() =>
            document.getElementById(unsaved[0])?.focus(),
          );
          throw new Error(
            "Save or correct the edited field before applying this group",
          );
        }
        const latest = queryClient.getQueryData<
          Awaited<ReturnType<typeof photoImport.review.call>>
        >(photoImport.review.queryKey({ runId }));
        const expectedRevisions = (latest?.review.proposals ?? [])
          .filter((proposal) => groupKeys.includes(proposal.groupKey))
          .map(({ groupKey, updatedAt }) => ({ groupKey, updatedAt }));
        if (expectedRevisions.length !== groupKeys.length)
          throw new Error(
            "Photo group review changed; reload before approving",
          );
        const result = await action.mutateAsync({
          action: "approve",
          groupKeys,
          expectedRevisions,
        });
        session.settleSelection(
          groupKeys,
          result.results
            .filter(
              (item) =>
                item.outcome === "failed" || item.outcome === "conflict",
            )
            .map((item) => item.groupKey),
        );
      } catch (error) {
        showErrorToast(error);
      }
    });

  if (query.isLoading && !query.data)
    return <LoadingLine label="Loading proposed groups…" />;
  if (query.isError && !query.data)
    return (
      <InlineLoadFailure
        title="proposed groups"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  if (!query.data) return null;

  const { review, images } = query.data;
  const emptyCopy =
    query.data.lifecycle.phase === "needs_attention"
      ? {
          title: "Some photos need attention before grouping.",
          detail:
            query.data.lifecycle.dispatchError ??
            (query.data.lifecycle.failedImageIds.length
              ? "Retry failed descriptions below, or explicitly continue without those photos. Their originals are retained."
              : "Review the ungrouped photos below and use a photo’s menu to propose a group. Existing approved items are retained."),
        }
      : query.data.lifecycle.processor === "external"
        ? {
            title: "Waiting for your Claude/Codex session to propose groups.",
            detail:
              "Use the grouping control below once descriptions are ready, or use a photo’s menu to create a group yourself.",
          }
        : query.data.lifecycle.processor === "cubby"
          ? {
              title: "Cubby will prepare item groups automatically.",
              detail:
                "Grouping waits for uploads and required descriptions. Proposed items will appear here for your approval.",
            }
          : emptyReviewCopy(review.runStatus, hasAgent);
  const imagesById: ImagesById = new Map(
    images.map((image) => [image.id, image]),
  );
  const proposed = review.proposals.filter(
    (proposal) => proposal.state === "proposed",
  );
  const settled = review.proposals.filter(
    (proposal) => proposal.state !== "proposed",
  );
  const results = review.proposals.filter(
    (proposal) => proposal.state === "committed" && proposal.committedProduct,
  );
  const productsById = new Map<string, (typeof results)[number]>();
  for (const proposal of results) {
    if (!proposal.committedProduct) continue;
    const previous = productsById.get(proposal.committedProduct.id);
    if (!previous || proposal.product.kind === "create")
      productsById.set(proposal.committedProduct.id, proposal);
  }
  const resultProducts = [...productsById.values()];
  const selectedBatch = ready.filter((proposal) =>
    draft.selected.has(proposal.groupKey),
  );
  const applyingBatch = draft.selected.size ? selectedBatch : filteredReady;
  const groupByImage = new Map<string, string>();
  for (const proposal of review.proposals)
    for (const entry of [...proposal.images, ...proposal.skip]) {
      groupByImage.set(entry.id, proposal.groupKey);
    }
  const busy =
    action.isPending ||
    defaultsCommand.isPending ||
    draft.saves.size > 0 ||
    draft.approving !== null;
  // Result links wait through approval's passive detail-cache eviction.
  const approving = draft.approving !== null;

  return (
    <PhotoDraftContext value={session}>
      <PhotoProposalsContext value={review.proposals}>
        <PhotoCandidatesContext value={candidates}>
          <Stack gap="lg">
            {results.length > 0 && !reviewView.attention ? (
              <Section
                headingAs="h2"
                title="Import results"
                inert={approving}
                caption={`${countLabel(resultProducts.filter((proposal) => proposal.product.kind === "create").length, "Product")} created · ${countLabel(resultProducts.filter((proposal) => proposal.product.kind === "existing").length, "existing Product")} matched`}
              >
                <RecordList aria-label="Products from this import">
                  {resultProducts.map((proposal) => {
                    const product = proposal.committedProduct;
                    if (!product) return null;
                    const received = results.flatMap((result) =>
                      result.committedProduct?.id === product.id &&
                      result.committedInventoryId
                        ? [
                            <EntityRefLink
                              key={result.committedInventoryId}
                              entity="inventory"
                              data={{
                                id: result.committedInventoryId,
                                name: `${result.inventory?.quantity ?? 0} received`,
                              }}
                            />,
                          ]
                        : [],
                    );
                    return (
                      <RecordRow
                        key={product.id}
                        leading={
                          <PhotoThumb
                            image={coverPhoto(proposal, imagesById)}
                            size={40}
                          />
                        }
                        primary={
                          <EntityRefLink
                            entity="product"
                            data={product}
                            displayImage={
                              product.coverUrl
                                ? { url: product.coverUrl }
                                : null
                            }
                          />
                        }
                        secondary={
                          proposal.product.kind === "create"
                            ? "Created by this import"
                            : "Matched existing Product"
                        }
                        trailing={
                          <Row gap="sm" wrap>
                            {received.length
                              ? received
                              : "No inventory received"}
                          </Row>
                        }
                      />
                    );
                  })}
                </RecordList>
              </Section>
            ) : null}
            <Section
              headingAs="h2"
              title="Photo review"
              caption={`${proposed.length} to review · ${settled.length} settled · ${review.unassignedImageIds.length} photos not in a group`}
            >
              <PhotoReviewScopeControls review={reviewView} />
              {proposed.length > 0 ? (
                <PhotoRunDestination
                  defaults={query.data.defaults}
                  disabled={busy}
                  onChange={(defaults) =>
                    defaultsCommand.mutate(
                      operationCommandRequest(
                        photoImportContract,
                        "setDefaults",
                        { runId, defaults },
                      ),
                    )
                  }
                />
              ) : null}
              <output className="text-xs text-muted-foreground">
                {photoDecisionStatus(action)}
              </output>
              {visibleProposals.some(
                (group) => group.state === "proposed" && group.blockedReason,
              ) ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    const attention = visibleProposals.filter(
                      (group) =>
                        group.state === "proposed" && group.blockedReason,
                    );
                    const previous = attention.findIndex(
                      (group) => group.groupKey === nextAttention.current,
                    );
                    const unresolved =
                      attention[(previous + 1) % attention.length];
                    nextAttention.current = unresolved?.groupKey ?? null;
                    if (unresolved) {
                      setActiveGroupKey(unresolved.groupKey);
                      revealAfterCommit(
                        `photo-group-${unresolved.groupKey}`,
                        "start",
                        true,
                      );
                    }
                  }}
                >
                  Next item needing a decision
                </Button>
              ) : null}
              {proposed.length > 0 ? (
                <Row
                  align="center"
                  justify="between"
                  gap="sm"
                  className="flex-wrap"
                >
                  <span className="text-xs text-muted-foreground">
                    {applyingBatch.length
                      ? `${draft.selected.size ? "Selected items" : "Ready items in this view"} — On apply: ${countLabel(applyingBatch.filter((group) => group.product.kind === "create").length, "new Product")} · ${countLabel(applyingBatch.filter((group) => group.product.kind === "existing").length, "existing Product")} matched · ${countLabel(
                          applyingBatch.reduce(
                            (sum, group) =>
                              sum + (group.inventory?.quantity ?? 0),
                            0,
                          ),
                          "stock unit",
                        )} to add · ${countLabel(applyingBatch.filter((group) => !group.inventory).length, "group")} with no stock change.`
                      : "No ready items in this scope. Unresolved items stay in review."}
                  </span>
                  <Row gap="sm" wrap>
                    <Button
                      variant="outline"
                      disabled={busy || filteredReady.length === 0}
                      onClick={() =>
                        session.select(
                          filteredReady.map((proposal) => proposal.groupKey),
                        )
                      }
                    >
                      Select all ready items
                    </Button>
                    {draft.selected.size > 0 ? (
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={() => session.select([])}
                      >
                        Clear selection
                      </Button>
                    ) : null}
                    <Button
                      onMouseDown={(event) => event.preventDefault()}
                      disabled={
                        applyingBatch.length === 0 ||
                        defaultsCommand.isPending ||
                        (action.isPending &&
                          action.variables?.action !== "save") ||
                        approving
                      }
                      onClick={() =>
                        void approve(
                          applyingBatch.map((proposal) => proposal.groupKey),
                        )
                      }
                    >
                      <CheckIcon />
                      {approving
                        ? `Approving ${countLabel(draft.approving?.length ?? 0, "item")}…`
                        : `Approve ${countLabel(applyingBatch.length, draft.selected.size ? "selected item" : "ready item")}`}
                    </Button>
                  </Row>
                </Row>
              ) : null}
              {proposed.length === 0 ? (
                settled.length ? (
                  <StatusText tone="muted">
                    Every proposed group has been approved or discarded.
                  </StatusText>
                ) : (
                  <Stack gap="sm" className="items-start">
                    <StatusText tone="muted">{emptyCopy.title}</StatusText>
                    {images.length ? (
                      <>
                        <p className="text-xs text-muted-foreground">
                          {emptyCopy.detail}
                        </p>
                      </>
                    ) : null}
                  </Stack>
                )
              ) : null}
            </Section>
            <PhotoReviewEmpty
              total={review.proposals.length}
              visible={visibleProposals.length}
            />
            {admitted.length > 0 ? (
              <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(14rem,20rem)_minmax(0,1fr)]">
                <PhotoItemList
                  items={visibleProposals}
                  runStatus={review.runStatus}
                  activeGroupKey={activeKey}
                  setActiveGroupKey={setActiveGroupKey}
                  imagesById={imagesById}
                  selected={draft.selected}
                  onSelectionChange={(keys) => session.select(keys)}
                  busy={busy}
                />
                <div className="min-w-0">
                  {/* Hidden editors stay mounted so filtering preserves unsaved drafts. */}
                  {admitted.map((selected) => (
                    <div
                      key={selected.groupKey}
                      hidden={activeKey !== selected.groupKey}
                      id={`photo-group-${selected.groupKey}`}
                      className="scroll-mt-20"
                      data-detail-section
                      tabIndex={-1}
                      inert={selected.state !== "proposed" && approving}
                    >
                      {selected.state === "proposed" ? (
                        <PhotoDraftGroup value={selected.groupKey}>
                          <DeferredPhotoGroup
                            eager={activeKey === selected.groupKey}
                          >
                            <ProposalCard
                              key={selected.groupKey}
                              runId={runId}
                              runStatus={review.runStatus}
                              proposal={selected}
                              proposals={review.proposals}
                              imagesById={imagesById}
                              busy={busy}
                              save={save}
                              action={action}
                              approve={(groupKey) => approve([groupKey])}
                            />
                          </DeferredPhotoGroup>
                        </PhotoDraftGroup>
                      ) : (
                        <Section
                          headingAs="h3"
                          className="min-w-0 border-t border-border pt-3"
                          disclosure={{}}
                          title={
                            <span>
                              {selected.state === "committed"
                                ? "Approved"
                                : "Discarded"}{" "}
                              · {proposalName(selected)}
                            </span>
                          }
                        >
                          <SettledGroup
                            runId={runId}
                            proposal={selected}
                            imagesById={imagesById}
                          />
                        </Section>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {review.unassignedImageIds.length ? (
              <Section
                headingAs="h2"
                aria-label="Not in a group"
                title="Not in a group"
                count={review.unassignedImageIds.length}
              >
                <PhotoGrid
                  imageUrl={(image) => image.url}
                  images={review.unassignedImageIds.flatMap((id) =>
                    photoTile(imagesById.get(id)),
                  )}
                  renderOverlay={(tile) => (
                    <div className="absolute top-1 right-1">
                      <ImageMenu
                        imageId={tile.id}
                        groupKey={null}
                        purpose={null}
                        proposals={review.proposals}
                        save={save}
                        disabled={busy}
                      />
                    </div>
                  )}
                />
              </Section>
            ) : null}

            {images.length ? (
              <PhotoTable images={images} groupByImage={groupByImage} />
            ) : (
              <StatusText tone="muted">
                No photos have been uploaded for this batch.
              </StatusText>
            )}
          </Stack>
        </PhotoCandidatesContext>
      </PhotoProposalsContext>
    </PhotoDraftContext>
  );
}
