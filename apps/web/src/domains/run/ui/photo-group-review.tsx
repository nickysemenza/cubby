import { listPresentationLabel } from "@cubby/schemas/entity-definitions/definition-constants";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  ImageShortcode,
  LocationShortcode,
  ProductShortcode,
  RunShortcode,
} from "@cubby/schemas/identifiers";
import {
  parseShortcodeFor,
  productCategoryShortcode,
} from "@cubby/schemas/identifiers";
import type { ProductImagePurpose } from "@cubby/schemas/image-summary";
import type {
  PhotoGroupApprovalResult,
  PhotoGroupProposal,
  PhotoGroupProposalGroup,
  PhotoGroupReview as PhotoGroupDecision,
  PhotoGroupRevisions,
  PhotoFieldCrossCheck,
  PhotoRunImage,
  PhotoRunReview,
  ReviewPhotoGroupsAction,
  ReviewPhotoGroupsOutput,
} from "@cubby/schemas/photo-import-run";
import {
  photoRunReviewResponse,
  reviewPhotoGroupsOutput,
  type PhotoRunDefaults,
} from "@cubby/schemas/photo-import-run";
import { combineLegacySize } from "@cubby/schemas/size";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { brandNameKey } from "@cubby/schemas/vendor";
import type { QueryClient } from "@tanstack/react-query";
import {
  skipToken,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { cn } from "cn";
import {
  Fragment,
  createContext,
  useCallback,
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
import {
  LocationDestinationPicker,
  refuseSourceLocations,
} from "~/domains/location/ui/location-move-dialog";
import { photoImportContract } from "~/domains/photo-import/photo-import.contract";
import { ProductVariantEvidence } from "~/domains/product/ui/product-variant-evidence";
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
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import {
  DisplayLayout,
  DisplayMenu,
  ListDisplaySectionsContext,
} from "~/entity/table/display-menu";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { photoImport } from "~/integrations/tanstack-query/generated/domains/photoImport.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { createRequestBatcher } from "~/integrations/tanstack-query/request-batcher";
import { Facts } from "~/ui/domain/facts";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import type { Icon } from "~/ui/icon";
import { AddIcon } from "~/ui/icons/add.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { GridIcon } from "~/ui/icons/grid.gen";
import { ItemIcon } from "~/ui/icons/item.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { MergeIcon } from "~/ui/icons/merge.gen";
import { PackageFormIcon } from "~/ui/icons/package-form.gen";
import { SplitIcon } from "~/ui/icons/split.gen";
import { TableIcon } from "~/ui/icons/table.gen";
import { TagsIcon } from "~/ui/icons/tags.gen";
import { TransferIcon } from "~/ui/icons/transfer.gen";
import { UnsortedIcon } from "~/ui/icons/unsorted.gen";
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
import { InlineLoadFailure, QueryError } from "~/ui/primitives/error-display";
import { InlineTextDiff } from "~/ui/primitives/inline-text-diff";
import { Input } from "~/ui/primitives/input";
import { Kbd } from "~/ui/primitives/kbd";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { StatusText } from "~/ui/primitives/status-text";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { MoreMenuTrigger } from "~/ui/surfaces/more-menu-trigger";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  photoReviewPollInterval,
  useAgentReviewSync,
} from "./agent-observation";
import { ExpenseLinkReview } from "./photo-expense-link";
import { PhotoRegroupDialog } from "./photo-regroup-dialog";
import {
  FieldCrossChecks,
  FieldMark,
  GroupEvidence,
  LabelPhotoText,
  PurchaseLineRow,
  SelectedProductEvidence,
} from "./photo-review-evidence";
import {
  PHOTO_APPAREL_FIELDS,
  PhotoReviewDraftSession,
  awaitingDescriptions,
  brandChoice,
  buildExpectedRevisions,
  bulkApprovalNotice,
  followOwnSaves,
  isStaleGroup,
  isStaleRevisionError,
  mergeGroups,
  moveImage,
  proposalDisplayName as proposalName,
  reviewOutcomeToasts,
  setAsideImage,
  toGroupInput,
  type ImagesById,
  type MergeStockMode,
  type PhotoApparelFieldKey,
  type ProposalEdit,
  type RegroupAction,
} from "./photo-review-model";
import {
  PhotoReviewEmpty,
  PhotoReviewScopeControls,
  usePhotoReviewScope,
} from "./photo-review-scope";
import {
  PhotoApprovalStatus,
  PhotoReviewActionBar,
  PhotoReviewDetailNav,
  PhotoReviewShelf,
  representativePhoto as coverPhoto,
} from "./photo-review-shelf";
import { PhotoReviewTable } from "./photo-review-table";
import {
  editPhotoTableGroup,
  PHOTO_REVIEW_BATCH_SIZE,
  PartialPhotoSave,
  type PhotoTableEdit,
} from "./photo-review-table-edit";
import { loadPhotoRunCandidateChunks } from "./photo-run-candidates";
import { PhotoTable, PhotoThumb, photoTile } from "./photo-run-photos";

type ReviewSubmission = ReviewPhotoGroupsAction & {
  onSaved?: () => void;
};

function reviewRequest(runId: RunShortcode, action: ReviewSubmission) {
  if (action.action === "save")
    return operationCommandRequest(photoImportContract, "saveGroups", {
      runId,
      groups: action.groups,
      removeGroupKeys: action.removeGroupKeys,
      // An empty list still counts: the server refuses a new group whose key is taken.
      expectedRevisions: action.expectedRevisions ?? [],
      extraViewMerges: action.extraViewMerges,
    });
  if (action.action === "approve")
    return operationCommandRequest(photoImportContract, "approveGroups", {
      runId,
      groupKeys: action.groupKeys,
      expectedRevisions: action.expectedRevisions,
    });
  const discard = {
    runId,
    groupKey: action.groupKey,
    expectedRevision: action.expectedRevision,
  };
  return operationCommandRequest(photoImportContract, "discardGroup", discard);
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

function useReviewAction(
  runId: RunShortcode,
  session: PhotoReviewDraftSession,
) {
  const queryClient = useQueryClient();
  // The mutation scope runs one action at a time, so this is the one in flight.
  const submitted = useRef<PhotoGroupRevisions>([]);
  const { mutateAsync: execute } = useWorkflowCommand({
    onResult: ({ result }) => {
      const data = reviewPhotoGroupsOutput.parse(result);
      if (!data.saveConflicts)
        session.recordOwnSave(submitted.current, data.proposals);
      publishPhotoReview(queryClient, runId, data);
    },
  });
  return useMutation({
    // The outer scope includes snapshot patch, active refresh, inactive eviction and draft rebase.
    // Giving the nested operation this same scope would deadlock.
    scope: { id: `photo-run-review-${runId}` },
    mutationFn: async (action: ReviewSubmission) => {
      submitted.current =
        action.action === "save" ? (action.expectedRevisions ?? []) : [];
      const { result } = await execute(reviewRequest(runId, action));
      return reviewPhotoGroupsOutput.parse(result);
    },
    onSuccess: (data, action) => {
      if (data.saveConflicts || action.action === "approve") return;
      action.onSaved?.();
      for (const { tone, title, description } of reviewOutcomeToasts(data))
        toast[tone](title, description ? { description } : undefined);
    },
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

const hasPendingDescriptions = (images: readonly PhotoRunImage[]) =>
  images.some(
    (image) =>
      image.targetState === "pending" &&
      (image.describe === "pending" ||
        image.describe === "leased" ||
        image.describe === "waiting_for_device"),
  );

const shouldShowPhotoTable = (
  images: readonly PhotoRunImage[],
  review: PhotoRunReview["review"],
) =>
  !(
    review.proposals.length === 0 &&
    review.unassignedImageIds.length === images.length
  );

function PhotoInventoryFooter({
  images,
  review,
  groupByImage,
}: {
  images: readonly PhotoRunImage[];
  review: PhotoRunReview["review"];
  groupByImage: ReadonlyMap<string, string>;
}) {
  if (images.length === 0) {
    return (
      <StatusText tone="muted">
        No photos have been uploaded for this batch.
      </StatusText>
    );
  }
  if (!shouldShowPhotoTable(images, review)) return null;
  return <PhotoTable images={images} groupByImage={groupByImage} />;
}

const emptyReviewCopy = (
  runStatus: string,
  hasAgent: boolean,
  analyzing: boolean,
) => {
  if (runStatus === "needs_review")
    return {
      title: "The agent stopped before proposing groups.",
      detail: "Use a photo’s menu below to start a group for review.",
    };
  if (!hasAgent)
    return analyzing
      ? {
          title: "Waiting for photo descriptions.",
          detail:
            "Photos are still being described. You can also use a photo’s menu below to start a group yourself.",
        }
      : {
          title: "Grouping has not started.",
          detail: "Select Start grouping below to propose item groups.",
        };
  return {
    title: "Waiting for an agent to propose groups.",
    detail:
      "The agent is preparing item groups. They will appear here for review before products are created.",
  };
};

const PHOTO_PURPOSE_SORT_RANK: Record<ProductImagePurpose, number> = {
  item: 0,
  packaging: 1,
  label: 2,
};

const PHOTO_PURPOSE_OPTIONS: readonly {
  value: ProductImagePurpose;
  label: string;
  icon: Icon;
}[] = [
  { value: "item", label: "item", icon: ItemIcon },
  { value: "packaging", label: "packaging", icon: PackageFormIcon },
  { value: "label", label: "label", icon: TagsIcon },
];

function ImageMenu({
  imageId,
  groupKey,
  purpose,
  proposals,
  save,
  onRegroup,
  disabled,
}: {
  imageId: ImageShortcode;
  groupKey: string | null;
  purpose: ProductImagePurpose | null;
  proposals: readonly PhotoGroupProposal[];
  save: Save;
  onRegroup: (action: RegroupAction) => void;
  disabled: boolean;
}) {
  const targets = proposals.filter(
    (proposal) =>
      proposal.state === "proposed" && proposal.groupKey !== groupKey,
  );
  const owner = proposals.find((proposal) => proposal.groupKey === groupKey);
  const setPurpose = (next: ProductImagePurpose) => {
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
      <DropdownMenuContent align="end" className="w-60">
        {groupKey ? (
          <>
            {PHOTO_PURPOSE_OPTIONS.filter(
              (option) => option.value !== purpose,
            ).map((option) => (
              <DropdownMenuItem
                key={option.value}
                onClick={() => setPurpose(option.value)}
              >
                <option.icon aria-hidden />
                Mark as {option.label} photo
              </DropdownMenuItem>
            ))}
            <DropdownMenuItem
              onClick={() =>
                onRegroup({
                  kind: "set_aside",
                  imageId,
                  fromGroupKey: groupKey,
                })
              }
            >
              <UnsortedIcon aria-hidden />
              Set aside for later
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuItem
          onClick={() => {
            if (groupKey) {
              onRegroup({ kind: "split", imageId, fromGroupKey: groupKey });
            } else {
              void save(() => moveImage(proposals, imageId, null));
            }
          }}
        >
          {groupKey ? <SplitIcon aria-hidden /> : <AddIcon aria-hidden />}
          {groupKey ? "Split into a new group" : "Start a new group"}
        </DropdownMenuItem>
        {targets.length ? (
          groupKey ? (
            <DropdownMenuGroup>
              <DropdownMenuLabel>Move to</DropdownMenuLabel>
              {targets.map((target) => (
                <DropdownMenuItem
                  key={target.groupKey}
                  onClick={() =>
                    onRegroup({
                      kind: "move",
                      imageId,
                      fromGroupKey: groupKey,
                      toGroupKey: target.groupKey,
                    })
                  }
                >
                  <TransferIcon aria-hidden />
                  <span className="truncate">{proposalName(target)}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          ) : (
            (
              [
                {
                  purpose: "label",
                  label: "Attach as label to",
                  icon: TagsIcon,
                },
                {
                  purpose: "item",
                  label: "Attach as item photo to",
                  icon: ItemIcon,
                },
                {
                  purpose: "packaging",
                  label: "Attach as packaging photo to",
                  icon: PackageFormIcon,
                },
              ] as const
            ).map(({ purpose, label, icon: PurposeIcon }, index) => (
              <Fragment key={purpose}>
                {index > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{label}</DropdownMenuLabel>
                  {targets.map((target) => (
                    <DropdownMenuItem
                      key={`${purpose}-${target.groupKey}`}
                      onClick={() =>
                        onRegroup({
                          kind: "move",
                          imageId,
                          fromGroupKey: null,
                          toGroupKey: target.groupKey,
                          purpose,
                        })
                      }
                    >
                      <PurposeIcon aria-hidden />
                      <span className="truncate">{proposalName(target)}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </Fragment>
            ))
          )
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
  onRegroup,
  editable,
  busy,
}: {
  proposal: PhotoGroupProposal;
  proposals: readonly PhotoGroupProposal[];
  imagesById: ImagesById;
  save: Save;
  onRegroup: (action: RegroupAction) => void;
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
    { purpose: ProductImagePurpose | null; reason?: string }
  >([
    ...proposal.images
      .slice()
      .sort(
        (a, b) =>
          PHOTO_PURPOSE_SORT_RANK[a.purpose] -
          PHOTO_PURPOSE_SORT_RANK[b.purpose],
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
        className="grid-cols-2 [&>div:only-child]:col-span-2"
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
                  : purpose === "packaging"
                    ? "Packaging"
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
                    onRegroup={onRegroup}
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

const HoldFoldOpen = createContext<
  ((inputId: string, held: boolean) => void) | null
>(null);

/**
 * Optional corrections, folded until wanted. An unsaved edit inside holds the
 * fold open: a rejected save must stay visible, and approval focuses the field.
 */
function CorrectionFold({
  summary,
  meta,
  defaultOpen = false,
  children,
}: {
  summary: string;
  meta?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  // Latched, so settling the reason it opened never closes it mid-edit.
  if (defaultOpen && chosen === null) setChosen(true);
  const [held, setHeld] = useState<ReadonlySet<string>>(() => new Set());
  const holdParent = useContext(HoldFoldOpen);
  const hold = useCallback(
    (inputId: string, next: boolean) => {
      holdParent?.(inputId, next);
      setHeld((current) => {
        if (current.has(inputId) === next) return current;
        const updated = new Set(current);
        if (next) updated.add(inputId);
        else updated.delete(inputId);
        return updated;
      });
    },
    [holdParent],
  );
  return (
    <Disclosure
      summary={summary}
      meta={meta}
      open={held.size > 0 || chosen === true}
      onOpenChange={setChosen}
      keepFolded
      keepMounted
    >
      <HoldFoldOpen value={hold}>{children}</HoldFoldOpen>
    </Disclosure>
  );
}

function commitInputValidationError(
  type: "text" | "number",
  required: boolean,
  trimmedDraft: string,
): string | null {
  if (type === "number" && !/^[1-9]\d*$/.test(trimmedDraft)) {
    return "Enter a whole number greater than 0.";
  }
  if (required && !trimmedDraft) {
    return "Enter a value before approving.";
  }
  return null;
}

function CommitInputComparison({
  comparison,
  actions,
}: {
  comparison: PhotoFieldCrossCheck;
  actions?: ReactNode;
}) {
  const note =
    comparison.mark === "agree"
      ? "Matches label"
      : comparison.labelValue
        ? `Label: ${comparison.labelValue}`
        : "Label differs";
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-muted-foreground">
        <FieldMark check={comparison} /> {note}
      </p>
      {actions ? (
        <Row gap="xs" wrap>
          {actions}
        </Row>
      ) : null}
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
  crossCheck?: PhotoFieldCrossCheck;
  actions?: ReactNode;
}) {
  const inputId = useId();
  const { session, state } = usePhotoDraft();
  const groupKey = useContext(PhotoDraftGroup);
  const revision = useContext(PhotoProposalsContext).find(
    (proposal) => proposal.groupKey === groupKey,
  )?.updatedAt;
  const entry = state.drafts.get(inputId);
  const hasDraft = entry !== undefined;
  const draft = entry?.value ?? value;
  useEffect(
    () => session.acknowledge(inputId, value),
    [session, inputId, value],
  );
  useEffect(() => () => session.forget(inputId), [session, inputId]);
  const holdFoldOpen = useContext(HoldFoldOpen);
  useEffect(() => {
    holdFoldOpen?.(inputId, hasDraft);
    return () => holdFoldOpen?.(inputId, false);
  }, [holdFoldOpen, inputId, hasDraft]);
  // Someone else saved this group since the edit started. Leaving the field must
  // not write over what the reviewer has not seen; they choose below.
  const savedChangedUnderDraft =
    entry?.revision !== undefined &&
    followOwnSaves(state.ownSaves, {
      groupKey,
      updatedAt: entry.revision,
    }) !== revision;
  const comparison =
    crossCheck && (crossCheck.labelValue || crossCheck.mark !== "unknown")
      ? crossCheck
      : null;
  const trimmedDraft = draft.trim();
  const validationError = commitInputValidationError(
    type,
    required,
    trimmedDraft,
  );
  const commit = () => {
    if (validationError || trimmedDraft === value.trim()) return;
    void onCommit(trimmedDraft, () =>
      flushSync(() => session.acknowledge(inputId, trimmedDraft)),
    );
  };
  return (
    <div
      data-photo-field
      className={`min-w-0 gap-1 text-xs ${comparison ? "grid grid-cols-1 sm:grid-cols-[6rem_minmax(0,1fr)] sm:gap-2" : "flex flex-col"} ${className ?? ""}`}
    >
      <label htmlFor={inputId} className="text-muted-foreground">
        {label}
      </label>
      <div
        className={
          comparison
            ? "grid grid-cols-1 items-center gap-2 sm:grid-cols-2"
            : undefined
        }
      >
        <Input
          id={inputId}
          data-photo-unsaved={hasDraft || undefined}
          // Text with a numeric keyboard: the draft is validated as a
          // positive whole number below, so partial entry stays visible.
          inputMode={type === "number" ? "numeric" : undefined}
          aria-invalid={Boolean(validationError)}
          aria-describedby={validationError ? `${inputId}-error` : undefined}
          value={draft}
          disabled={disabled}
          onChange={(event) =>
            session.edit(inputId, groupKey, event.target.value, value, revision)
          }
          onBlur={() => {
            if (!savedChangedUnderDraft) commit();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        {comparison ? (
          <CommitInputComparison comparison={comparison} actions={actions} />
        ) : null}
      </div>
      {savedChangedUnderDraft ? (
        <Row gap="xs" align="center" wrap className="text-warning-ink">
          <span>Latest saved: {value || "Empty"}</span>
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => session.forget(inputId)}
          >
            Use latest
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => {
              session.rebase(inputId, revision);
              commit();
            }}
          >
            Keep my edit
          </Button>
        </Row>
      ) : null}
      {validationError ? (
        <StatusText id={`${inputId}-error`} tone="destructive">
          {validationError}
        </StatusText>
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
        if (input.expectedRevision)
          session.recordOwnSave(
            [{ groupKey: input.groupKey, updatedAt: input.expectedRevision }],
            data.proposals,
          );
        publishPhotoReview(queryClient, runId, data);
      }),
    onSuccess: async (_data, input) => {
      session.acknowledge(replyId, input.reply ?? "");
      void invalidateOperationTags(queryClient, ripple.runOnly);
    },
    onError: (error) => showErrorToast(error),
  });
  const rawConcern = proposal.review?.unresolvedReason;
  const concern =
    rawConcern &&
    rawConcern !== "Confirm the observed identity before applying this group"
      ? rawConcern
      : null;
  const sizeConflict = proposal.sizeConflict ?? null;
  useEffect(() => {
    if (!concern && !sizeConflict) session.forget(replyId);
  }, [session, replyId, concern, sizeConflict]);
  if (!concern && !sizeConflict) return null;
  return (
    <Stack
      gap="xs"
      className="rounded-md border border-border bg-warning-surface/40 p-2.5"
    >
      {sizeConflict ? (
        <p className="text-xs font-medium text-warning-ink">
          Size conflict: {sizeConflict}
        </p>
      ) : null}
      {concern ? (
        <p className="text-sm">
          <span className="font-medium">Agent's concern:</span>{" "}
          <ShortcodeProse>{concern}</ShortcodeProse>
        </p>
      ) : null}
      <label
        htmlFor={replyId}
        className="flex flex-col gap-1 text-xs text-muted-foreground"
      >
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
        className="min-h-11 self-start sm:min-h-0"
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

const PRODUCT_REVIEW_FIELD_KEYS = [
  "name",
  "brandId",
  "model",
  ...PHOTO_APPAREL_FIELDS,
  "notes",
  "tags",
] as const;

const isApparelFieldKey = (
  key: (typeof PRODUCT_REVIEW_FIELD_KEYS)[number],
): key is PhotoApparelFieldKey =>
  (PHOTO_APPAREL_FIELDS as readonly string[]).includes(key);

const APPAREL_FIELD_FALLBACK_LABEL: Record<PhotoApparelFieldKey, string> = {
  color: "Color",
  size: "Size",
  fit: "Fit",
  materialComposition: "Material composition",
  careInstructions: "Care instructions",
};

const productReviewFieldsFor = (queryClient: QueryClient) =>
  PRODUCT_REVIEW_FIELD_KEYS.map((key) => ({
    key,
    presentation: entityFieldPresentation(queryClient, "product", key, "edit"),
  })).filter(({ presentation }) => presentation.editable);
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

function existingProductApparel(
  product: ReturnType<typeof useSelectedPhotoProduct>["data"],
): Record<PhotoApparelFieldKey, string | null> {
  return {
    color: product?.color ?? null,
    size: product?.size ?? null,
    fit: product?.fit ?? null,
    materialComposition: product?.materialComposition ?? null,
    careInstructions: product?.careInstructions ?? null,
  };
}

function ExistingProductChanges({
  proposal,
  current,
  currentApparel,
  save,
  busy,
}: {
  proposal: PhotoGroupProposal;
  current: ReturnType<typeof useSelectedPhotoProduct>;
  currentApparel: Record<PhotoApparelFieldKey, string | null>;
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
    <section aria-label="Proposed Product changes" className="text-xs">
      <Description className="mb-2">
        Only selected fields change when you attach the photos. Added text is
        green; removed text is red and struck through.
      </Description>
      {current.isError ? (
        <QueryError query={current} title="the current Product" />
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
                  : isApparelFieldKey(field)
                    ? (currentApparel[field] ?? "")
                    : (product[field] ?? "");
            const change = changes[field];
            const after =
              field === "brandId"
                ? (changes.brandCreate?.name ?? selectedBrand?.name ?? "")
                : field === "size"
                  ? (combineLegacySize(changes.size, changes.sizeSystem) ?? "")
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
                    if (!checked) {
                      delete next[field];
                      if (field === "brandId") delete next.brandCreate;
                      if (field === "size") delete next.sizeSystem;
                    } else if (field === "tags")
                      next.tags = tags?.kind === "value" ? tags.value : [];
                    else if (field === "brandId")
                      next.brandId =
                        brand?.kind === "value" ? brand.value : null;
                    else if (field === "name") next.name = before;
                    else next[field] = before || null;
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
                        onCommit={(value, onSaved) => {
                          const nextChanges = {
                            ...changes,
                            [field]:
                              field === "tags"
                                ? splitTags(value)
                                : value || (field === "name" ? "" : null),
                          };
                          if (field === "size") delete nextChanges.sizeSystem;
                          return saveChanges(nextChanges, onSaved);
                        }}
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
        <LoadingLine label="Loading current Product…" />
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
  const switchedProduct =
    next.kind !== "existing" ||
    product.kind !== "existing" ||
    next.existingId !== product.existing?.id;
  if (input.inventory && switchedProduct) {
    input.inventory = {
      ...input.inventory,
      // A move's quantity is the old entry's whole count, not copies seen here.
      quantity: input.inventory.mode === "move" ? 1 : input.inventory.quantity,
      mode: "create",
      existingEntryId: undefined,
      anotherCopy: undefined,
    };
  }
  const review = reviewDecision(proposal);
  return {
    ...input,
    review: {
      ...review,
      observedName:
        next.kind === "create" ? next.create.name : review.observedName,
      productChanges: !switchedProduct ? review.productChanges : undefined,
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
                keepFolded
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
      <CorrectionFold summary="Brand not listed?">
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
      </CorrectionFold>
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
  // Choosing "Existing" only asks which one; nothing saves until a pick.
  const [choosing, setChoosing] = useState(false);
  const existing = product.kind === "existing" || choosing;
  return (
    <Stack gap="sm">
      <Picker
        mode="segmented"
        label="Product choice"
        value={existing ? "existing" : "create"}
        disabled={busy}
        options={[
          { value: "existing", label: "Existing" },
          { value: "create", label: "New" },
        ]}
        onValueChange={(kind) => {
          setChoosing(kind === "existing" && product.kind !== "existing");
          if (kind === "create" && product.kind !== "create")
            void saveProduct(observedCreateDraft(proposal));
        }}
      />
      {existing ? (
        <EntityReferencePicker
          entity="product"
          label="existing product"
          value={null}
          setValue={(item) => {
            if (item)
              void saveProduct({
                kind: "existing",
                existingId: item.id,
              }).then((saved) => {
                if (saved) setChoosing(false);
              });
          }}
          disabled={busy}
          placeholder="Choose an existing product"
        />
      ) : null}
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
  match,
  onShowEvidence,
}: {
  runId: string;
  proposal: PhotoGroupProposal;
  currentProduct: ReturnType<typeof useSelectedPhotoProduct>;
  save: Save;
  saveProduct: SaveProduct;
  busy: boolean;
  labelText: string;
  /** A match question worth answering before the draft's own fields. */
  match: ReactNode;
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
  const currentApparel = existingProductApparel(currentProduct.data);
  const createFields = product.kind === "create" ? product.create : null;
  const renderCreateField = (
    field: "brandId" | "model" | "notes" | "tags" | PhotoApparelFieldKey,
  ) => {
    if (product.kind !== "create" || !createFields) return null;
    if (field === "brandId")
      return (
        <PhotoBrandControl
          proposal={proposal}
          label="Brand"
          value={createFields.brandId}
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
    if (!presentation.editable && !isApparelFieldKey(field)) return null;
    const value =
      field === "size"
        ? combineLegacySize(createFields.size, createFields.sizeSystem)
        : createFields[field];
    const label =
      field === "notes"
        ? "Product notes"
        : field === "tags"
          ? "Tags (comma separated)"
          : presentation.label ||
            (isApparelFieldKey(field)
              ? APPAREL_FIELD_FALLBACK_LABEL[field]
              : field);
    return (
      <CommitInput
        label={label}
        value={Array.isArray(value) ? value.join(", ") : (value ?? "")}
        crossCheck={
          field === "model" || field === "size" || field === "color"
            ? checks.find((check) => check.field === field)
            : undefined
        }
        className={
          field === "materialComposition" || field === "careInstructions"
            ? "sm:col-span-2"
            : undefined
        }
        disabled={busy}
        onCommit={(next, onSaved) => {
          const nextCreate = {
            ...createFields,
            [field]: field === "tags" ? splitTags(next) : next || null,
          };
          if (field === "size") delete nextCreate.sizeSystem;
          return saveProduct({ kind: "create", create: nextCreate }, onSaved);
        }}
      />
    );
  };
  const selectedChangeCount = photoProductChangeCount(
    proposal.review?.productChanges,
  );
  const draftDetails = createFields
    ? [
        createFields.model,
        ...PHOTO_APPAREL_FIELDS.map((key) => createFields[key]),
        createFields.notes,
        ...(createFields.tags ?? []),
      ].flatMap((value) => value?.trim() || [])
    : [];
  const labelDisagrees = checks.some(
    (check) =>
      check.mark === "disagree-or-missing" &&
      (check.field === "model" ||
        check.field === "size" ||
        check.field === "color"),
  );
  const observedFacts = (() => {
    const observed = proposal.review?.observedIdentity;
    // Without the Product there is nothing to compare against yet.
    if (!observed || !currentProduct.data) return [];
    const entries: {
      key: PhotoApparelFieldKey;
      label: string;
      value: string;
    }[] = [];
    for (const key of PHOTO_APPAREL_FIELDS) {
      const value = observed[key];
      if (
        typeof value === "string" &&
        value.trim() &&
        value.trim().toLowerCase() !==
          (currentApparel[key] ?? "").trim().toLowerCase()
      ) {
        entries.push({
          key,
          label: APPAREL_FIELD_FALLBACK_LABEL[key],
          value: value.trim(),
        });
      }
    }
    return entries;
  })();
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
      {match}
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
            {renderCreateField("brandId")}
          </Stack>
          <CorrectionFold
            summary="More details"
            // Approval saves these values, so the fold still names them.
            meta={
              <span className="line-clamp-2">
                {draftDetails.join(" · ") || "Size, color, material, notes"}
              </span>
            }
            defaultOpen={Boolean(proposal.sizeConflict) || labelDisagrees}
          >
            <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
              {renderCreateField("size")}
              {renderCreateField("color")}
              {renderCreateField("model")}
              {renderCreateField("fit")}
              {renderCreateField("materialComposition")}
              {renderCreateField("careInstructions")}
              {renderCreateField("notes")}
              {renderCreateField("tags")}
            </div>
          </CorrectionFold>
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
            structuredApparel={{
              size: currentApparel.size,
              color: currentApparel.color,
            }}
            unavailable={currentProduct.isError}
            identifiers={productIdentifiers}
          />
          {observedFacts.length > 0 ? (
            <section
              aria-label="Observed from photos"
              className="space-y-1 rounded-md border border-border bg-muted/40 p-2 text-xs"
            >
              <p className="font-medium text-foreground">
                Observed from photos
              </p>
              <div className="space-y-1">
                {observedFacts.map((fact) => {
                  const currentChanges = proposal.review?.productChanges ?? {};
                  const alreadyProposed =
                    Object.hasOwn(currentChanges, fact.key) &&
                    currentChanges[fact.key] === fact.value;
                  return (
                    <Row
                      key={fact.key}
                      justify="between"
                      align="center"
                      gap="xs"
                      wrap
                    >
                      <span>
                        <span className="text-muted-foreground">
                          {fact.label}:{" "}
                        </span>
                        <span>{fact.value}</span>
                      </span>
                      {!alreadyProposed ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void saveGroup(() =>
                              withReview(proposal, {
                                productChanges: {
                                  ...currentChanges,
                                  [fact.key]: fact.value,
                                },
                              }),
                            )
                          }
                        >
                          Propose change
                        </Button>
                      ) : null}
                    </Row>
                  );
                })}
              </div>
            </section>
          ) : null}
          {currentProduct.isError ? (
            <QueryError query={currentProduct} title="the current Product" />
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
              <LoadingLine label="Loading Product evidence…" />
            ) : null
          ) : (
            <StatusText tone="warning">Choose a live Product.</StatusText>
          )}
          <Row gap="sm" wrap>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || reject.isPending || !product.existing}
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
          </Row>
          <CorrectionFold
            summary="Product changes"
            meta={
              selectedChangeCount
                ? countLabel(selectedChangeCount, "selected field")
                : null
            }
            // Selected changes apply on approval, so they start in view.
            defaultOpen={selectedChangeCount > 0}
          >
            <ExistingProductChanges
              proposal={proposal}
              current={currentProduct}
              currentApparel={currentApparel}
              save={saveGroup}
              busy={busy}
            />
          </CorrectionFold>
        </>
      )}
      {proposal.evidence ? (
        <Disclosure
          summary="Why the agent proposed this"
          className="text-xs"
          keepFolded
        >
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

function usePhotoMatch(proposal: PhotoGroupProposal) {
  const suggestions = usePhotoCandidates();
  const group = suggestions.data.groups.find(
    (item) => item.groupKey === proposal.groupKey,
  );
  const closest = group?.candidates[0];
  return {
    suggestions,
    group,
    closest,
    failed: suggestions.isError || group?.status === "failed",
    strongDuplicate:
      proposal.product.kind === "create" &&
      closest?.duplicateStrength === "strong",
  };
}

/**
 * Only a likely duplicate or a failed check interrupts the draft. Each save
 * rechecks matches, so the notice keeps its place until the new answer lands.
 */
function useMatchNeedsAnswer(proposal: PhotoGroupProposal) {
  const { failed, group, strongDuplicate } = usePhotoMatch(proposal);
  const [needsAnswer, setNeedsAnswer] = useState(false);
  const next = failed || strongDuplicate;
  if ((failed || group) && next !== needsAnswer) setNeedsAnswer(next);
  return needsAnswer;
}

/** Every way to change the match, in one place, with the check's outcome. */
function ProductMatchFold({
  proposal,
  saveProduct,
  busy,
  children,
}: {
  proposal: PhotoGroupProposal;
  saveProduct: SaveProduct;
  busy: boolean;
  children: ReactNode;
}) {
  const { failed, group } = usePhotoMatch(proposal);
  const outcome = !group
    ? "Checking…"
    : group.candidates.length
      ? `${group.candidates.length} to compare`
      : "No matches found";
  return (
    <Disclosure
      summary="Choose a different Product"
      meta={failed ? null : outcome}
      keepFolded
    >
      <Stack gap="sm">
        <ProductChoiceControl
          proposal={proposal}
          saveProduct={saveProduct}
          busy={busy}
        />
        {children}
      </Stack>
    </Disclosure>
  );
}

function PhotoProductSuggestions({
  proposal,
  onPick,
  busy,
  settled = false,
  listed = false,
}: {
  proposal: PhotoGroupProposal;
  onPick?: (id: ProductShortcode) => void;
  busy?: boolean;
  settled?: boolean;
  /** Already inside an opened fold: show the list without a second toggle. */
  listed?: boolean;
}) {
  const { suggestions, group, closest, failed, strongDuplicate } =
    usePhotoMatch(proposal);
  const [comparing, setOpen] = useState(false);
  const open = listed || comparing;
  // The stored error is a server diagnostic (it can carry SQL); only Retry helps.
  if (failed)
    return (
      <InlineLoadFailure
        title="matching Products"
        error="Couldn't check for matching Products."
        isRetrying={suggestions.isFetching}
        onRetry={() => void suggestions.refetch(proposal.groupKey)}
      />
    );
  const selectedClosest =
    proposal.product.kind === "existing" &&
    closest !== undefined &&
    closest.id === proposal.product.existing?.id;
  if (selectedClosest && !open) return null;
  return (
    <Stack gap="xs">
      {selectedClosest ? null : !group ? (
        <LoadingLine label="Checking existing Products…" />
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
      ) : closest && listed ? null : closest ? (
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
                !onPick || (settled && proposal.committedProduct) ? null : (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onPick(candidate.id)}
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
                        value:
                          candidate.quantity?.onHandUnitsLabel ?? "Not counted",
                      },
                      {
                        label: "Expected",
                        value:
                          candidate.quantity?.quantityLedger.label ?? "Unknown",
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

type ExistingStockEntry = NonNullable<
  NonNullable<
    ReturnType<typeof useSelectedPhotoProduct>["data"]
  >["inventoryEntries"]
>[number];

type StockChoiceValue =
  | PhotoGroupDecision["stockIntent"]
  | "move"
  | "another_copy";

function ExistingStockBanner({
  entries,
  pickerValue,
  busy,
  moveBlockedReason,
  receiveBlockedReason,
  onChoose,
}: {
  entries: readonly ExistingStockEntry[];
  /** Null until someone decides what this Product's existing stock means. */
  pickerValue: StockChoiceValue | null;
  busy: boolean;
  moveBlockedReason: string | undefined;
  receiveBlockedReason: string | undefined;
  onChoose: (choice: StockChoiceValue) => void;
}) {
  return (
    <div
      aria-label="Existing stock choices"
      className="mb-3 space-y-2 rounded-md border border-border bg-muted/40 p-2.5 text-xs"
    >
      <p className="font-medium text-foreground">
        Stock already exists for this Product
      </p>
      {entries.length > 0 ? (
        <p className="text-muted-foreground">
          Currently on hand:{" "}
          {entries
            .map((entry) => {
              const amount = fieldValueOf(entry.fields.amount);
              return `${amount ? `${amount.value} ${amount.unit}` : "stocked"} at ${entry.location.name}`;
            })
            .join(" · ")}
        </p>
      ) : null}
      <Row gap="xs" wrap>
        <Button
          size="sm"
          variant={pickerValue === "evidence" ? "default" : "outline"}
          disabled={busy}
          onClick={() => onChoose("evidence")}
        >
          Already counted · attach photos
        </Button>
        <Button
          size="sm"
          variant={pickerValue === "move" ? "default" : "outline"}
          disabled={busy || Boolean(moveBlockedReason)}
          onClick={() => onChoose("move")}
        >
          Move whole stock
        </Button>
        <Button
          size="sm"
          variant={pickerValue === "another_copy" ? "default" : "outline"}
          disabled={busy || Boolean(receiveBlockedReason)}
          onClick={() => onChoose("another_copy")}
        >
          Another copy
        </Button>
      </Row>
    </div>
  );
}

function StagedMoveControls({
  draftId,
  entries,
  moveSourceEntry,
  inventory,
  selectedLocation,
  moveSourceLocationIds,
  moveWholeQuantity,
  busy,
  onPickSource,
  onStageMove,
  onCancel,
}: {
  draftId: string;
  entries: readonly ExistingStockEntry[];
  moveSourceEntry: ExistingStockEntry | null;
  inventory: PhotoGroupProposal["inventory"];
  selectedLocation: RunLocation | null;
  moveSourceLocationIds: readonly LocationShortcode[];
  moveWholeQuantity: number;
  busy: boolean;
  onPickSource: (entry: ExistingStockEntry) => void;
  onStageMove: (locationId: LocationShortcode) => void;
  onCancel: () => void;
}) {
  return (
    <Stack id={draftId} tabIndex={-1} gap="sm" className="text-xs">
      {entries.length > 1 ? (
        <div className="space-y-1">
          <span className="text-muted-foreground">Stock entry to move</span>
          <Row gap="xs" wrap>
            {entries.map((entry) => {
              const amount = fieldValueOf(entry.fields.amount);
              const active = moveSourceEntry?.id === entry.id;
              return (
                <Button
                  key={entry.id}
                  size="sm"
                  variant={active ? "default" : "outline"}
                  disabled={busy}
                  onClick={() => onPickSource(entry)}
                >
                  {amount ? amount.value : 1} at {entry.location.name}
                </Button>
              );
            })}
          </Row>
        </div>
      ) : null}
      <LocationDestinationPicker
        label="Move to location"
        value={inventory?.mode === "move" ? selectedLocation : null}
        setValue={(item) => {
          if (!busy && item) onStageMove(item.id);
        }}
        disabledReason={refuseSourceLocations(moveSourceLocationIds)}
      />
      {inventory?.mode === "move" && inventory.locationId ? (
        <p className="text-muted-foreground">
          Staged move: moves all {inventory.quantity}
          {moveSourceEntry
            ? ` from ${moveSourceEntry.location.name}`
            : ""} to{" "}
          <EntityRefLink
            entity="location"
            id={inventory.locationId}
            name={inventory.locationName ?? undefined}
          />{" "}
          on approval. Live stock stays unchanged until you approve.
        </p>
      ) : (
        <StatusText tone="warning">
          Choose a destination location to stage moving all {moveWholeQuantity}{" "}
          on approval.
        </StatusText>
      )}
      <Button
        variant="ghost"
        size="sm"
        className="self-start"
        disabled={busy}
        onClick={onCancel}
      >
        Cancel staged move
      </Button>
    </Stack>
  );
}

function findEachStockEntryAt(
  entries: readonly ExistingStockEntry[],
  locationId: string,
) {
  return entries.find(
    (entry) =>
      entry.location.id === locationId &&
      fieldValueOf(entry.fields.amount)?.unit === "each",
  );
}

function ReceiveStockControls({
  proposal,
  existingStockEntries,
  inventory,
  quantity,
  selectedLocation,
  existingAmount,
  existingEntryData,
  anotherCopy,
  onLocationCleared,
  entryErrorId,
  entryError,
  busy,
  save,
  saveStock,
  setOwner,
}: {
  proposal: PhotoGroupProposal;
  existingStockEntries: readonly ExistingStockEntry[];
  inventory: PhotoGroupProposal["inventory"];
  quantity: number;
  selectedLocation: RunLocation | null;
  existingAmount: { value: number } | null;
  existingEntryData: ReturnType<typeof useQuery>["data"];
  /** The member's explicit choice; no control here may make it for them. */
  anotherCopy: boolean;
  onLocationCleared: () => void;
  entryErrorId: string;
  entryError: string | undefined;
  busy: boolean;
  save: SaveGroup;
  saveStock: SaveGroup;
  setOwner: (
    ownerPartyId: NonNullable<
      PhotoGroupProposalGroup["inventory"]
    >["ownerPartyId"],
  ) => void;
}) {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata("inventory");
  const { session } = usePhotoDraft();
  const ownerField = metadata.fields.fields.find(
    (field) => field.key === "ownerLedgerPartyId",
  );
  const copyChoice = anotherCopy ? { anotherCopy: true } : {};
  const copySuffix = anotherCopy ? " (another copy)" : "";
  const entryOwner =
    existingEntryData && ownerField
      ? compactFieldText(
          queryClient,
          "inventory",
          existingEntryData as never,
          ownerField,
        )
      : null;
  const ownerLabel =
    inventory?.ownershipMode === "explicit" && inventory.ownerPartyId === null
      ? "Household"
      : inventory?.ownershipMode === "inherit"
        ? (entryOwner ?? "Inherited from acquisition evidence")
        : inventory?.ownerPartyId
          ? "Selected owner"
          : inventory?.existingEntryId
            ? `Same as the chosen entry${entryOwner ? ` (${entryOwner})` : ""}`
            : "Run member";

  return (
    <Stack gap="sm">
      <Row gap="sm" align="end" className="min-w-0">
        <div className="flex min-w-0 flex-1 flex-col gap-1 text-xs">
          <span className="text-muted-foreground">Receive into</span>
          <EntityReferencePicker
            entity="location"
            label="location"
            value={selectedLocation}
            setValue={(item) => {
              if (!item) onLocationCleared();
              void saveStock(() => {
                if (!item) {
                  return withReview(
                    proposal,
                    { stockIntent: "receive" },
                    { inventory: undefined },
                  );
                }
                const entryHere = findEachStockEntryAt(
                  existingStockEntries,
                  item.id,
                );
                return withReview(
                  proposal,
                  { stockIntent: "receive" },
                  {
                    // Adding to an entry keeps that entry's owner.
                    inventory: entryHere
                      ? {
                          locationId: item.id,
                          quantity,
                          mode: "add",
                          existingEntryId: entryHere.id,
                          ...copyChoice,
                        }
                      : {
                          ownershipMode: inventory?.ownershipMode,
                          ownerPartyId: inventory?.ownerPartyId,
                          locationId: item.id,
                          quantity,
                          mode: "create",
                          existingEntryId: undefined,
                          ...copyChoice,
                        },
                  },
                );
              });
            }}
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
              ? `Add ${quantity}${copySuffix} to ${existingAmount.value} at ${inventory.locationName}: ${existingAmount.value + quantity} after applying.`
              : `Add ${quantity}${copySuffix} to the explicitly selected entry at ${inventory.locationName}.`
            : `Create a count of ${quantity}${copySuffix} at ${inventory.locationName}.`}
        </p>
      ) : null}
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
              if (!entry) throw new Error("Inventory entry no longer exists");
              if (
                fieldValueOf(entry.fields.amount)?.unit !== "each" ||
                entry.placement !== "stock"
              )
                throw new Error("Choose stock counted in whole items");
              const owner = entry.fields.ownerLedgerPartyId.current.assignment;
              return withReview(
                proposal,
                { stockIntent: "receive" },
                {
                  inventory: {
                    locationId: entry.location.id,
                    quantity,
                    mode: "add",
                    existingEntryId: entry.id,
                    ...copyChoice,
                    ownershipMode:
                      owner?.kind === "inherit" ? "inherit" : "explicit",
                    ownerPartyId: owner?.kind === "value" ? owner.value : null,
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
          <p className="text-xs text-muted-foreground">Owner: {ownerLabel}</p>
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
  );
}

/**
 * Whether the member explicitly chose Another copy for `destination`.
 * Inventory cannot be saved without a location, so the choice waits here until
 * one is picked. Once saved, only the draft counts.
 */
function useAnotherCopyChoice(
  inventory: PhotoGroupProposal["inventory"],
  hasExistingStock: boolean,
  destination: string | null | undefined,
) {
  const [copyChosen, setCopyChosen] = useState(false);
  useEffect(() => setCopyChosen(false), [destination]);
  const anotherCopy = inventory
    ? inventory.anotherCopy === true
    : hasExistingStock && copyChosen;
  return { anotherCopy, setCopyChosen };
}

/**
 * The saved draft still holds the previous decision until a move has its
 * destination, so an unfinished one is a session draft that holds approval like
 * any unsaved field. The draft's value is the entry to move; dropping it closes
 * the move, so the controls and the hold cannot disagree.
 */
function useMoveDraft(
  { groupKey, inventory }: PhotoGroupProposal,
  destination: string | null | undefined,
) {
  const { session, state } = usePhotoDraft();
  const draftId = useId();
  const stagedMove = inventory?.mode === "move";
  const savedEntryId = stagedMove ? (inventory.existingEntryId ?? "") : "";
  // A newly saved stock decision or Product replaces an unfinished move.
  useEffect(
    () => () => session.forget(draftId),
    [
      session,
      draftId,
      inventory?.mode,
      inventory?.existingEntryId,
      destination,
    ],
  );
  const draft = state.drafts.get(draftId)?.value;
  return {
    draftId,
    stagingMove: stagedMove || draft !== undefined,
    entryId: draft ?? inventory?.existingEntryId,
    start: (entryId: string) =>
      session.edit(draftId, groupKey, entryId, savedEntryId),
    close: () => session.forget(draftId),
  };
}

function InventoryFields({
  proposal,
  currentProduct,
  save,
  busy,
  runLocation,
  receiveBlockedReason,
  stockAlreadyCounted,
}: {
  proposal: PhotoGroupProposal;
  currentProduct: ReturnType<typeof useSelectedPhotoProduct>;
  save: SaveGroup;
  busy: boolean;
  runLocation: Pick<RunLocation, "id"> | null;
  receiveBlockedReason: string | undefined;
  stockAlreadyCounted: boolean;
}) {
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
  const existingAmount = existingEntry.data
    ? fieldValueOf(existingEntry.data.fields.amount)
    : null;
  const destination =
    proposal.product.kind === "existing" ? proposal.product.existing?.id : null;
  const existingStockEntries = useMemo(
    () =>
      (currentProduct.data?.inventoryEntries ?? []).filter(
        (entry) => entry.placement === "stock",
      ),
    [currentProduct.data?.inventoryEntries],
  );
  const hasExistingStock =
    proposal.product.kind === "existing" &&
    (stockAlreadyCounted || existingStockEntries.length > 0);
  const { anotherCopy, setCopyChosen } = useAnotherCopyChoice(
    inventory,
    hasExistingStock,
    destination,
  );
  const stockUndecided = hasExistingStock && !anotherCopy;
  const moveDraft = useMoveDraft(proposal, destination);
  const { stagingMove } = moveDraft;

  useEffect(
    () => session.forget(entryErrorId),
    [session, entryErrorId, destination],
  );
  useEffect(() => () => session.forget(entryErrorId), [session, entryErrorId]);
  const saveStock: SaveGroup = (build, onSaved) =>
    save(build, onSaved).then((success) => {
      if (success) session.forget(entryErrorId);
      return success;
    });
  const review = reviewDecision(proposal);

  const moveSourceEntry =
    existingStockEntries.find((entry) => entry.id === moveDraft.entryId) ??
    existingStockEntries[0] ??
    null;
  const moveSourceAmount = moveSourceEntry
    ? fieldValueOf(moveSourceEntry.fields.amount)
    : existingAmount;
  const moveWholeQuantity = Math.max(
    1,
    Math.round(moveSourceAmount?.value ?? inventory?.quantity ?? 1),
  );
  const moveBlockedLocationIds: LocationShortcode[] =
    existingStockEntries.length > 0
      ? existingStockEntries.map((entry) => entry.location.id)
      : existingEntry.data
        ? [existingEntry.data.location.id]
        : [];
  const moveBlockedReason =
    !existingStockEntries.length && !inventory?.existingEntryId
      ? "No existing stock entry available to move."
      : undefined;

  const pickerValue: StockChoiceValue | null = stagingMove
    ? "move"
    : review.stockIntent === "receive" && hasExistingStock
      ? anotherCopy
        ? "another_copy"
        : null
      : review.stockIntent;

  const chooseStockDecision = (choice: StockChoiceValue) => {
    if (choice === "move") {
      const entryId = moveSourceEntry?.id ?? inventory?.existingEntryId;
      if (!moveBlockedReason && entryId) moveDraft.start(entryId);
      return;
    }
    moveDraft.close();
    setCopyChosen(false);
    if (choice === "evidence") {
      void saveStock(() =>
        withReview(proposal, { stockIntent: choice }, { inventory: undefined }),
      );
      return;
    }
    if (receiveBlockedReason) return;
    const isAnotherCopy = choice === "another_copy";
    void saveStock(() => {
      const current = toGroupInput(proposal).inventory;
      const entryAtCurrentLocation =
        current && current.mode !== "move"
          ? findEachStockEntryAt(existingStockEntries, current.locationId)
          : undefined;
      const entryAtRunLocation = runLocation
        ? findEachStockEntryAt(existingStockEntries, runLocation.id)
        : undefined;
      const baseInventory =
        current && current.mode !== "move"
          ? current.mode !== "add" && entryAtCurrentLocation
            ? {
                ...current,
                // Adding to an entry keeps that entry's owner.
                ownershipMode: undefined,
                ownerPartyId: undefined,
                mode: "add" as const,
                existingEntryId: entryAtCurrentLocation.id,
                ...(isAnotherCopy ? { anotherCopy: true } : {}),
              }
            : { ...current, ...(isAnotherCopy ? { anotherCopy: true } : {}) }
          : runLocation
            ? entryAtRunLocation
              ? {
                  locationId: runLocation.id,
                  quantity: 1,
                  mode: "add" as const,
                  existingEntryId: entryAtRunLocation.id,
                  ...(isAnotherCopy ? { anotherCopy: true } : {}),
                }
              : {
                  locationId: runLocation.id,
                  quantity: 1,
                  mode: "create" as const,
                  ...(isAnotherCopy ? { anotherCopy: true } : {}),
                }
            : undefined;
      return withReview(
        proposal,
        { stockIntent: "receive" },
        { inventory: baseInventory },
      );
    }).then((success) => {
      if (success) setCopyChosen(isAnotherCopy);
    });
  };

  const stageMoveToLocation = (
    targetLocationId: LocationShortcode,
    sourceEntry = moveSourceEntry,
  ) => {
    const entryId = sourceEntry?.id ?? inventory?.existingEntryId;
    if (!entryId) return;
    const qty = Math.max(
      1,
      Math.round(
        (sourceEntry ? fieldValueOf(sourceEntry.fields.amount)?.value : null) ??
          moveWholeQuantity,
      ),
    );
    void saveStock(
      () =>
        withReview(
          proposal,
          { stockIntent: "receive" },
          {
            inventory: {
              locationId: targetLocationId,
              quantity: qty,
              mode: "move",
              existingEntryId: entryId,
            },
          },
        ),
      moveDraft.close,
    );
  };

  const setOwner = (
    ownerPartyId: NonNullable<
      PhotoGroupProposalGroup["inventory"]
    >["ownerPartyId"],
  ) =>
    saveStock(() => {
      const current = toGroupInput(proposal).inventory!;
      return withReview(proposal, undefined, {
        inventory: {
          ...current,
          ownershipMode: "explicit",
          ownerPartyId,
          mode: current.mode === "move" ? "move" : "create",
          existingEntryId:
            current.mode === "move" ? current.existingEntryId : undefined,
        },
      });
    });

  const selectedLocation =
    inventory?.locationId && inventory.locationName
      ? { id: inventory.locationId, name: inventory.locationName }
      : null;

  const pickerOptions = hasExistingStock
    ? [
        { value: "evidence", label: "Already counted · no stock change" },
        {
          value: "move",
          label: "Move whole stock to another location",
          disabledReason: moveBlockedReason,
        },
        {
          value: "another_copy",
          label: "Yes, add to inventory (another copy)",
          disabledReason: receiveBlockedReason,
        },
      ]
    : [
        {
          value: "evidence",
          label: "Just a reference photo · no stock change",
        },
        {
          value: "receive",
          label: "Yes, add to inventory",
          disabledReason: receiveBlockedReason,
        },
      ];

  return (
    <div className="border-t border-border pt-3">
      {hasExistingStock ? (
        <ExistingStockBanner
          entries={existingStockEntries}
          pickerValue={pickerValue}
          busy={busy}
          moveBlockedReason={moveBlockedReason}
          receiveBlockedReason={receiveBlockedReason}
          onChoose={chooseStockDecision}
        />
      ) : null}
      <div className="mb-2 flex flex-col gap-1 text-xs">
        Inventory
        <Picker
          mode="choose"
          label="stock decision"
          placeholder="Choose a stock decision"
          value={pickerValue}
          disabled={busy}
          options={pickerOptions}
          onValueChange={(intent) => {
            if (
              intent === "evidence" ||
              intent === "receive" ||
              intent === "move" ||
              intent === "another_copy"
            )
              chooseStockDecision(intent);
          }}
        />
      </div>
      {stagingMove ? (
        <StagedMoveControls
          draftId={moveDraft.draftId}
          entries={existingStockEntries}
          moveSourceEntry={moveSourceEntry}
          inventory={inventory}
          selectedLocation={selectedLocation}
          moveSourceLocationIds={moveBlockedLocationIds}
          moveWholeQuantity={moveWholeQuantity}
          busy={busy}
          onPickSource={(entry) => {
            moveDraft.start(entry.id);
            if (
              inventory?.mode === "move" &&
              inventory.locationId &&
              inventory.locationId !== entry.location.id
            ) {
              stageMoveToLocation(inventory.locationId, entry);
            }
          }}
          onStageMove={(locationId) => stageMoveToLocation(locationId)}
          onCancel={() => chooseStockDecision("evidence")}
        />
      ) : review.stockIntent === "receive" &&
        !receiveBlockedReason &&
        stockUndecided ? (
        <StatusText tone="warning">
          Choose already counted, move, or another copy before receiving stock.
        </StatusText>
      ) : review.stockIntent === "receive" && !receiveBlockedReason ? (
        <ReceiveStockControls
          proposal={proposal}
          existingStockEntries={existingStockEntries}
          inventory={inventory}
          quantity={quantity}
          selectedLocation={selectedLocation}
          existingAmount={existingAmount}
          existingEntryData={existingEntry.data}
          anotherCopy={anotherCopy}
          onLocationCleared={() => setCopyChosen(anotherCopy)}
          entryErrorId={entryErrorId}
          entryError={entryError}
          busy={busy}
          save={save}
          saveStock={saveStock}
          setOwner={setOwner}
        />
      ) : (
        <Description size="xs">
          Attach photos with no Inventory write. Historical photos do not record
          a sale.
        </Description>
      )}
    </div>
  );
}

function ProposalKindBadge({
  kind,
}: {
  kind: PhotoGroupProposal["product"]["kind"];
}) {
  return (
    <Badge
      variant="secondary"
      className={
        kind === "create"
          ? "bg-action-create-surface text-action-create"
          : "bg-action-link-surface text-action-link"
      }
    >
      {kind === "create" ? (
        <>
          <AddIcon aria-hidden="true" className="size-3" /> New
        </>
      ) : (
        <>
          <LinkIcon aria-hidden="true" className="size-3" /> Attach
        </>
      )}
    </Badge>
  );
}

function approveButtonLabel({
  proposal,
  inventoryQuantity,
  isStagedMove,
  changeCount,
}: {
  proposal: PhotoGroupProposal;
  inventoryQuantity: number | null;
  isStagedMove: boolean;
  changeCount: number;
}): string {
  if (proposal.product.kind === "create") {
    return inventoryQuantity !== null
      ? `Create product and add ${countLabel(inventoryQuantity, "unit")}`
      : "Create product and attach photos";
  }
  if (inventoryQuantity !== null) {
    const verb = changeCount ? "Update product" : "Attach photos";
    const action = isStagedMove ? "move" : "add";
    return `${verb} and ${action} ${countLabel(inventoryQuantity, "unit")}`;
  }
  return `Apply and attach ${countLabel(proposal.images.length, "photo")}`;
}

function ProposalCard({
  runId,
  runStatus,
  proposal,
  proposals,
  defaults,
  imagesById,
  busy,
  approvalPaused,
  save,
  onRegroup,
  action,
  approve,
  discard,
}: {
  runId: string;
  runStatus: string;
  proposal: PhotoGroupProposal;
  proposals: readonly PhotoGroupProposal[];
  defaults: PhotoRunDefaults | null | undefined;
  imagesById: ImagesById;
  busy: boolean;
  approvalPaused: boolean;
  save: Save;
  onRegroup: (action: RegroupAction) => void;
  action: ReturnType<typeof useReviewAction>;
  approve: (groupKey: string) => Promise<void>;
  discard: (proposal: PhotoGroupProposal) => void;
}) {
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const matchNeedsAnswer = useMatchNeedsAnswer(proposal);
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
  const suggestions = (listed = false) => (
    <PhotoProductSuggestions
      proposal={proposal}
      busy={busy}
      listed={listed}
      onPick={(existingId) =>
        void saveProduct({ kind: "existing", existingId })
      }
    />
  );
  const inventoryView = proposal.inventory;
  const isStagedMove = inventoryView?.mode === "move";
  return (
    <Section
      data-photo-group={proposal.groupKey}
      className="max-sm:[&>[data-slot=section-heading]>div:first-child]:basis-full"
      headingAs="h3"
      title={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 break-words">{proposalName(proposal)}</span>
          <ProposalKindBadge kind={proposal.product.kind} />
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
                <MergeIcon />
                Combine photo groups…
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Move every photo into</DropdownMenuLabel>
                  {mergeTargets.map((target) => (
                    <DropdownMenuItem
                      key={target.groupKey}
                      onClick={() =>
                        onRegroup({
                          kind: "merge",
                          fromGroupKey: proposal.groupKey,
                          intoGroupKey: target.groupKey,
                        })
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
            onClick={() => discard(proposal)}
          >
            <DeleteIcon />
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
          !approvalPaused &&
          !proposal.blockedReason &&
          !stale
        ) {
          event.preventDefault();
          void approve(proposal.groupKey);
        }
      }}
    >
      <div className="@container/photo-editor">
        <div className="grid min-w-0 gap-4 @xl/photo-editor:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <div className="min-w-0 space-y-3">
            <GroupPhotos
              proposal={proposal}
              proposals={proposals}
              imagesById={imagesById}
              save={save}
              onRegroup={onRegroup}
              editable
              busy={busy}
            />
            <LabelPhotoText proposal={proposal} imagesById={imagesById} />
            <div id={`photo-evidence-${proposal.groupKey}`}>
              <Disclosure
                keepFolded
                summary="Photo evidence"
                open={evidenceOpen}
                onOpenChange={setEvidenceOpen}
              >
                <GroupEvidence proposal={proposal} imagesById={imagesById} />
              </Disclosure>
            </div>
          </div>
          <div className="min-w-0 space-y-4">
            <section aria-label="Product details" className="min-w-0">
              <ProductPanel
                runId={runId}
                proposal={proposal}
                currentProduct={currentProduct}
                save={save}
                saveProduct={saveProduct}
                busy={busy}
                match={matchNeedsAnswer ? suggestions() : null}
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
            <ProductMatchFold
              proposal={proposal}
              saveProduct={saveProduct}
              busy={busy}
            >
              {matchNeedsAnswer ? null : suggestions(true)}
            </ProductMatchFold>
            <section aria-label="Inventory decision">
              <InventoryFields
                proposal={proposal}
                currentProduct={currentProduct}
                save={saveGroup}
                busy={busy}
                // The server fills the run default too, but cannot know the
                // member chose another copy, so send both together.
                runLocation={
                  usualRunLocation(proposals) ??
                  (defaults?.locationId ? { id: defaults.locationId } : null)
                }
                receiveBlockedReason={receiveBlockedReason}
                stockAlreadyCounted={stockAlreadyCounted}
              />
            </section>
          </div>
        </div>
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
            disabled={busy || approvalPaused}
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
            {inventoryView?.locationId
              ? isStagedMove
                ? ` and moves ${countLabel(inventoryView.quantity, "unit")} to ${inventoryView.locationName}`
                : ` and adds ${countLabel(inventoryView.quantity, "unit")}${inventoryView.anotherCopy ? " (another copy)" : ""} at ${inventoryView.locationName}`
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
            aria-keyshortcuts="Meta+Enter Control+Enter"
            disabled={
              approving ||
              approvalPaused ||
              (action.isPending && action.variables?.action !== "save") ||
              stale ||
              descriptionsPending.length > 0 ||
              Boolean(proposal.blockedReason || proposal.sizeConflict)
            }
            onClick={() => void approve(proposal.groupKey)}
          >
            <CheckIcon />
            {approveButtonLabel({
              proposal,
              inventoryQuantity: inventoryView?.quantity ?? null,
              isStagedMove,
              changeCount,
            })}
            <Kbd
              aria-hidden="true"
              className="border-primary-foreground/35 bg-primary-hover text-primary-foreground"
            >
              Ctrl/⌘ Enter
            </Kbd>
          </Button>
        </div>
      </div>
    </Section>
  );
}

const STOCK_OUTCOME = {
  evidence: "Reference photo only · no stock change",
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
              {proposal.inventory?.mode === "move" ? "Moved" : "Received"}{" "}
              {proposal.inventory?.quantity ?? 0}{" "}
              {proposal.inventory?.mode === "move" ? "to" : "at"}{" "}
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
          keepFolded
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
                  <Disclosure
                    trace
                    summary="Review provenance"
                    meta="Suggestion ID"
                  >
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
  ownerName,
  disabled,
  compact = false,
  onChange,
}: {
  defaults?: PhotoRunDefaults | null;
  ownerName?: string | null;
  disabled: boolean;
  compact?: boolean;
  onChange: (defaults: PhotoRunDefaults) => void;
}) {
  defaults ??= { stockIntent: "receive", locationId: null };
  const [selected] = useSelectedPickerItems(
    "location",
    defaults.locationId ? [defaults.locationId] : [],
    [],
  );
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1",
        !compact && "border-b border-border pb-3",
      )}
    >
      <div className={cn("min-w-0", !compact && "flex-1 basis-48")}>
        <Row gap="xs" align="center" wrap>
          <p className="text-sm font-medium">
            {defaults.stockIntent === "receive"
              ? compact
                ? "Receive into"
                : "Owned items"
              : "Reference photos"}
          </p>
          {ownerName ? (
            <Badge variant="secondary" size="sm">
              Owner: {ownerName}
            </Badge>
          ) : null}
        </Row>
        {!compact ? (
          <p className="text-xs text-muted-foreground">
            {defaults.stockIntent === "receive"
              ? "Choose a storage location once. Item-specific choices stay unchanged."
              : "Photos attach without adding stock. Change Inventory on an item to make an exception."}
          </p>
        ) : null}
      </div>
      {defaults.stockIntent === "receive" ? (
        <div className={compact ? "w-48" : "w-full sm:w-64"}>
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
                ...defaults,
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

function photoDecisionStatus(
  action: ReturnType<typeof useReviewAction>,
  layout: PhotoLayout,
  activeKey: string | null,
  hasGroups: boolean,
): string {
  if (!hasGroups) return "";
  if (action.variables?.action === "approve" || action.data?.saveConflicts)
    return "";
  const saving = action.variables?.action === "save";
  if (action.isPending)
    return saving ? "Saving changes…" : "Applying decision…";
  if (action.isError)
    return `${saving ? "Changes were not saved" : "Decision was not applied"}: ${action.error.message}`;
  if (action.isSuccess)
    return saving
      ? "Proposal saved · records change only on approval"
      : "Decision applied";
  return layout === "table" && activeKey === null
    ? "Edits save to proposals. Approve to apply them."
    : "Proposal edits save when you leave a field. Approve to apply them.";
}

/** A regroup dialog keeps the drafts it opened on, not what later refreshes bring. */
function useHeldRegroup(
  live: readonly PhotoGroupProposal[],
  ownSaves: ReadonlyMap<string, string>,
) {
  const [held, setHeld] = useState<{
    action: RegroupAction;
    proposals: readonly PhotoGroupProposal[];
  } | null>(null);
  return {
    action: held?.action ?? null,
    proposals: (held?.proposals ?? NO_PROPOSALS).map((row) => {
      const current = live.find((item) => item.groupKey === row.groupKey);
      return current?.updatedAt === followOwnSaves(ownSaves, row)
        ? current
        : row;
    }),
    open: (action: RegroupAction) => setHeld({ action, proposals: live }),
    close: () => setHeld(null),
  };
}

type StaleConflict = { message: string; groupKeys: string[] };

type PhotoApprovalBatch = {
  remaining: PhotoGroupRevisions;
  results: PhotoGroupApprovalResult[];
  names: ReadonlyMap<string, string>;
  pauseReason: string | null;
  stopped: boolean;
};

function usePhotoApproval(
  action: ReturnType<typeof useReviewAction>,
  session: PhotoReviewDraftSession,
) {
  const [approvalBatch, setApprovalBatch] = useState<PhotoApprovalBatch | null>(
    null,
  );
  const reviewMounted = useRef(false);
  useEffect(() => {
    reviewMounted.current = true;
    return () => {
      reviewMounted.current = false;
    };
  }, []);

  const continueApproval = async (batch: PhotoApprovalBatch) => {
    let current: PhotoApprovalBatch = { ...batch, pauseReason: null };
    setApprovalBatch(current);
    while (current.remaining.length && reviewMounted.current) {
      const revisions = current.remaining.slice(0, PHOTO_REVIEW_BATCH_SIZE);
      const keys = revisions.map(({ groupKey }) => groupKey);
      try {
        const response = await action.mutateAsync({
          action: "approve",
          groupKeys: keys,
          expectedRevisions: revisions,
        });
        if (!reviewMounted.current) return;
        const returnedKeys = new Set(
          response.results.map(({ groupKey }) => groupKey),
        );
        if (
          response.results.length !== keys.length ||
          keys.some((key) => !returnedKeys.has(key))
        )
          throw new Error(
            "Cubby did not return a result for every requested item.",
          );

        const outcomes = response.results.filter(
          ({ outcome }) => outcome !== "deferred",
        );
        const finished = new Set(outcomes.map(({ groupKey }) => groupKey));
        if (finished.size === 0) {
          setApprovalBatch({
            ...current,
            pauseReason: "Cubby couldn't make progress on this request.",
          });
          return;
        }
        session.settleSelection(
          [...finished],
          outcomes.flatMap(({ groupKey, outcome }) =>
            outcome === "failed" ||
            outcome === "conflict" ||
            outcome === "stale"
              ? [groupKey]
              : [],
          ),
        );
        current = {
          names: current.names,
          pauseReason: null,
          stopped: false,
          remaining: current.remaining.filter(
            ({ groupKey }) => !finished.has(groupKey),
          ),
          results: current.results.concat(outcomes),
        };
        setApprovalBatch(current);
      } catch (error) {
        if (!reviewMounted.current) return;
        setApprovalBatch({
          ...current,
          pauseReason: getErrorMessage(error),
        });
        return;
      }
    }
  };

  const approvalPaused = Boolean(approvalBatch?.pauseReason);
  const resumeApproval = () => {
    if (approvalBatch && approvalPaused)
      void session.approve(
        approvalBatch.remaining.map(({ groupKey }) => groupKey),
        () => continueApproval(approvalBatch),
      );
  };

  const stopApproval = () => {
    if (approvalBatch)
      setApprovalBatch({ ...approvalBatch, pauseReason: null, stopped: true });
  };
  const approvalStatus = approvalBatch ? (
    <PhotoApprovalStatus
      remaining={approvalBatch.remaining.length}
      results={approvalBatch.results}
      names={approvalBatch.names}
      paused={approvalPaused}
      pauseReason={approvalBatch.pauseReason}
      stopped={approvalBatch.stopped}
      onResume={resumeApproval}
      onStop={stopApproval}
    />
  ) : null;
  return { approvalStatus, approvalPaused, continueApproval };
}

function StaleReviewNotice({
  conflict,
  session,
  query,
  onSettled,
}: {
  conflict: StaleConflict;
  session: PhotoReviewDraftSession;
  query: ReturnType<typeof usePhotoRunReview>;
  onSettled: () => void;
}) {
  const hasUnsavedDrafts = conflict.groupKeys.some((key) =>
    session.hasDraftsForGroup(key),
  );
  const reload = () =>
    void query.refetch().then((result) => {
      if (result.isSuccess) onSettled();
    });
  return (
    <Panel tone="warning" role="alert" className="space-y-2 text-xs">
      <p className="font-medium text-foreground">
        Saved review changed elsewhere
      </p>
      <p className="text-muted-foreground">
        {conflict.message}
        {hasUnsavedDrafts
          ? " Your unsaved edits are still in the form so you can compare them after reloading."
          : null}
      </p>
      <Row gap="xs" wrap>
        <Button
          size="sm"
          variant="outline"
          disabled={query.isFetching}
          onClick={reload}
        >
          {query.isFetching ? "Reloading…" : "Reload latest"}
        </Button>
        {hasUnsavedDrafts ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={query.isFetching}
            onClick={() => {
              for (const key of conflict.groupKeys) session.forgetGroup(key);
              reload();
            }}
          >
            Discard unsaved edits
          </Button>
        ) : null}
      </Row>
    </Panel>
  );
}

type PhotoLayout = "shelf" | "table";
const photoLayoutChoices = [
  {
    value: "shelf",
    label: listPresentationLabel("shelf") ?? "Cards",
    icon: GridIcon,
  },
  {
    value: "table",
    label: listPresentationLabel("table") ?? "List",
    icon: TableIcon,
  },
];

function PhotoReviewLayoutControl({
  layout,
  onLayoutChange,
}: {
  layout: PhotoLayout;
  onLayoutChange: (layout: PhotoLayout) => void;
}) {
  return (
    <DisplayLayout
      label="Photo review"
      options={photoLayoutChoices}
      selected={layout}
      onValueChange={(value) => {
        if (value === "shelf" || value === "table") onLayoutChange(value);
      }}
    />
  );
}

function PhotoReviewListControls({
  hasGroups,
  scope,
  layout,
  active,
  layoutControl,
}: {
  hasGroups: boolean;
  scope: ReturnType<typeof usePhotoReviewScope>;
  layout: PhotoLayout;
  active: boolean;
  layoutControl: ReactNode;
}) {
  if (!hasGroups) return null;
  const displayHere =
    scope.admitted.length > 0 &&
    !active &&
    (layout === "shelf" || !scope.visible.length);
  return (
    <Row justify="between" align="center" gap="sm" wrap>
      <PhotoReviewScopeControls review={scope} />
      {displayHere ? (
        <DisplayMenu customized={layout === "table"}>
          {layoutControl}
        </DisplayMenu>
      ) : null}
    </Row>
  );
}

function PhotoReviewBrowse({
  scope,
  layout,
  layoutControl,
  activeGroupKey,
  ...tableProps
}: Omit<Parameters<typeof PhotoReviewTable>[0], "proposals"> & {
  scope: ReturnType<typeof usePhotoReviewScope>;
  layout: PhotoLayout;
  layoutControl: ReactNode;
  activeGroupKey: string | null;
}) {
  if (layout === "table")
    return scope.visible.length ? (
      <ListDisplaySectionsContext value={layoutControl}>
        <PhotoReviewTable {...tableProps} proposals={scope.visible} />
      </ListDisplaySectionsContext>
    ) : null;
  return (
    <PhotoReviewShelf
      exceptions={scope.visibleExceptions}
      ready={scope.visibleReady}
      settled={scope.visibleSettled}
      imagesById={tableProps.imagesById}
      runStatus={tableProps.runStatus}
      selected={tableProps.selected}
      activeGroupKey={activeGroupKey}
      busy={tableProps.busy}
      onOpen={tableProps.onOpen}
      onToggleSelect={(key, checked) => {
        const current = [...tableProps.selected];
        tableProps.onSelect(
          checked ? [...current, key] : current.filter((item) => item !== key),
        );
      }}
    />
  );
}

function PhotoReviewSurface({
  caption,
  layout,
  active,
  listControls,
  destination,
  status,
  emptyScope,
  browse,
  approvalBar,
  setLayout,
}: {
  caption: string;
  layout: PhotoLayout;
  active: boolean;
  listControls: ReactNode;
  destination: (compact: boolean) => ReactNode;
  status: ReactNode;
  emptyScope: ReactNode;
  browse: ReactNode;
  approvalBar: ReactNode;
  setLayout: (layout: PhotoLayout) => void;
}) {
  const table = layout === "table";
  return (
    <>
      {(!table || active) && (
        <Section headingAs="h2" title="Photo review" caption={caption}>
          {listControls}
          {destination(false)}
          {status}
        </Section>
      )}
      {table ? (
        <Overlay
          open={!active}
          onOpenChange={(open) => {
            if (!open) setLayout("shelf");
          }}
          title="Photo review"
          description={caption}
          size="viewport"
          bodyMode="form"
          className="overflow-hidden"
          keepMounted
        >
          <div className="shrink-0 space-y-1 border-b border-hairline-soft px-3 py-1.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              {listControls}
              {destination(true)}
            </div>
            {status}
          </div>
          {emptyScope}
          {browse}
          {approvalBar}
        </Overlay>
      ) : (
        <>
          {emptyScope}
          <div hidden={active}>{browse}</div>
          {approvalBar}
        </>
      )}
    </>
  );
}

/** Only counts that say something; a fresh batch has no groups to tally. */
function photoReviewCaption(
  photos: number,
  counts: Readonly<Record<string, number>>,
) {
  return [
    countLabel(photos, "photo"),
    ...Object.entries(counts).flatMap(([label, count]) =>
      count > 0 ? [`${count} ${label}`] : [],
    ),
  ].join(" · ");
}

export function PhotoGroupReview({
  runId,
  query,
  hasAgent,
  ownerName,
  groupingActive = false,
}: {
  runId: RunShortcode;
  hasAgent: boolean;
  ownerName?: string | null;
  groupingActive?: boolean;
  query: ReturnType<typeof usePhotoRunReview>;
}) {
  const [session] = useState(() => new PhotoReviewDraftSession());
  const proposals = query.data?.review.proposals;
  const images = query.data?.images ?? NO_IMAGES;
  const imagesById: ImagesById = useMemo(
    () => new Map(images.map((image) => [image.id, image])),
    [images],
  );
  const runStatus = query.data?.review.runStatus ?? "running";
  const reviewView = usePhotoReviewScope({
    proposals,
    imagesById,
    runStatus,
  });
  const {
    admitted,
    visible: visibleProposals,
    visibleReady,
    selectable,
  } = reviewView;
  const draft = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  useEffect(
    () =>
      session.retainSelection(
        visibleProposals
          .filter((item) => item.state === "proposed")
          .map((item) => item.groupKey),
      ),
    [session, visibleProposals, draft.selected],
  );
  const queryClient = useQueryClient();
  const [layout, setLayout] = useState<PhotoLayout>("shelf");
  const [openGroupKey, setOpenGroupKey] = useState<string | null>(null);
  const lastOpenedRef = useRef<string | null>(null);
  const regroup = useHeldRegroup(proposals ?? NO_PROPOSALS, draft.ownSaves);
  const [staleConflict, setStaleConflict] = useState<StaleConflict | null>(
    null,
  );

  const activeKey =
    openGroupKey &&
    admitted.some((proposal) => proposal.groupKey === openGroupKey)
      ? openGroupKey
      : null;

  const tableReturn = useRef<{ pane: HTMLElement; top: number } | null>(null);
  const openGroup = (groupKey: string) => {
    if (layout === "table" && !activeKey) {
      const pane = document
        .getElementById(`photo-item-${groupKey}`)
        ?.closest<HTMLElement>("section[aria-label]");
      tableReturn.current = pane ? { pane, top: pane.scrollTop } : null;
    }
    lastOpenedRef.current = groupKey;
    setOpenGroupKey(groupKey);
    revealAfterCommit("photo-review-detail-top", "nearest");
  };

  // The kept-mounted dialog can still be hidden on the first frame after
  // Back. Restore the offset once its scroll pane has a viewport again.
  useEffect(() => {
    const position = tableReturn.current;
    if (activeKey || !position || layout !== "table") return;
    const { pane, top } = position;
    const observer = new ResizeObserver(() => {
      if (!pane.clientHeight) return;
      observer.disconnect();
      tableReturn.current = null;
      pane.scrollTop = top;
      const key = lastOpenedRef.current;
      if (key) revealAfterCommit(`photo-item-${key}`, "nearest", true);
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [activeKey, layout]);

  const backToShelf = () => {
    const returnKey = openGroupKey ?? lastOpenedRef.current;
    setOpenGroupKey(null);
    if (layout === "table" && tableReturn.current) return;
    if (returnKey)
      revealAfterCommit(`photo-item-${returnKey}`, "nearest", true);
  };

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
  const action = useReviewAction(runId, session);
  const { approvalStatus, approvalPaused, continueApproval } = usePhotoApproval(
    action,
    session,
  );
  const defaultsCommand = useWorkflowCommand({
    onResult: ({ result }) => {
      queryClient.setQueryData(
        photoImport.review.queryKey({ runId }),
        photoRunReviewResponse.parse(result),
      );
    },
  });

  const offerReloadIfStale = (error: unknown, groupKeys: string[]) => {
    if (!isStaleRevisionError(error)) return false;
    setStaleConflict({
      message:
        error instanceof Error
          ? error.message
          : "This photo group changed elsewhere; reload before saving again.",
      groupKeys,
    });
    return true;
  };

  const discard = ({ groupKey, updatedAt }: PhotoGroupProposal) =>
    action.mutate(
      { action: "discard", groupKey, expectedRevision: updatedAt },
      { onError: (error) => void offerReloadIfStale(error, [groupKey]) },
    );

  /** `seen` is what the edit was built from, so a refresh in between is refused. */
  const saveAgainst = async (
    seen: readonly PhotoGroupProposal[],
    build: Parameters<Save>[0],
    onSaved?: () => void,
  ) => {
    let touchedKeys: string[] = [];
    let saved = false;
    let mutated = false;
    try {
      await session.save(async () => {
        const edit = await build();
        touchedKeys = [
          ...new Set([
            ...edit.groups.map((group) => group.groupKey),
            ...edit.removeGroupKeys,
          ]),
        ];
        const expectedRevisions = buildExpectedRevisions(seen, edit);
        mutated = true;
        const result = await action.mutateAsync({
          action: "save",
          ...edit,
          expectedRevisions,
          onSaved,
        });
        if (result.saveConflicts) {
          setStaleConflict({
            message: `${countLabel(result.saveConflicts.length, "group")} changed while you were editing. Review the latest groups before trying again.`,
            groupKeys: touchedKeys,
          });
          regroup.close();
          return;
        }
        reviewView.admit(edit.groups.map((group) => group.groupKey));
        setStaleConflict((conflict) =>
          conflict?.groupKeys.some((key) => !touchedKeys.includes(key))
            ? conflict
            : null,
        );
        saved = true;
      });
      return saved;
    } catch (error) {
      if (offerReloadIfStale(error, touchedKeys))
        // A held regroup can only be refused again; reopen it after reloading.
        regroup.close();
      // Workflow command failures already toast once inside `useWorkflowCommand`.
      if (!mutated) showErrorToast(error);
      return false;
    }
  };
  const save: Save = (build, onSaved) =>
    saveAgainst(proposals ?? NO_PROPOSALS, build, onSaved);

  const saveTable = async (
    seen: readonly PhotoGroupProposal[],
    edit: PhotoTableEdit,
  ) => {
    await session.flushSaves();
    const current = queryClient.getQueryData<PhotoRunReview>(
      photoImport.review.queryKey({ runId }),
    );
    const latest = new Map(
      current?.review.proposals.map((entry) => [entry.groupKey, entry]),
    );
    const currentImages = new Map(
      current?.images.map((image) => [image.id, image]),
    );
    for (const entry of seen) {
      const saved = latest.get(entry.groupKey);
      if (
        !saved ||
        saved.state !== "proposed" ||
        saved.updatedAt !== entry.updatedAt
      )
        throw new Error(
          "A selected proposal changed. Review the latest values and reopen the editor.",
        );
      if (isStaleGroup(saved, currentImages, current?.review.runStatus ?? ""))
        throw new Error(
          "Photos changed. Open the item review before editing this proposal.",
        );
    }
    const keys = new Set(seen.map(({ groupKey }) => groupKey));
    if (
      [...session.getSnapshot().drafts.values()].some(({ groupKey }) =>
        keys.has(groupKey),
      )
    )
      throw new Error(
        "Save or clear the unfinished item edits before editing these proposals.",
      );
    const inputs = seen.map((entry) => editPhotoTableGroup(entry, edit));
    let saved = 0;
    await session.save(async () => {
      for (
        let offset = 0;
        offset < inputs.length;
        offset += PHOTO_REVIEW_BATCH_SIZE
      ) {
        const batch = inputs.slice(offset, offset + PHOTO_REVIEW_BATCH_SIZE);
        if (!(await saveAgainst(seen, () => groupEdit(...batch)))) {
          if (saved > 0)
            session.settleSelection(
              inputs.slice(0, saved).map(({ groupKey }) => groupKey),
              [],
            );
          throw new PartialPhotoSave(saved, inputs.length);
        }
        saved += batch.length;
      }
    });
  };

  const confirmRegroup = async (mergeStockMode?: MergeStockMode) => {
    const current = regroup.action;
    if (!current) return;
    const ok = await saveAgainst(regroup.proposals, () => {
      if (current.kind === "merge") {
        return mergeGroups(
          regroup.proposals,
          current.fromGroupKey,
          current.intoGroupKey,
          { stockMode: mergeStockMode },
        );
      }
      if (current.kind === "set_aside") {
        return setAsideImage(regroup.proposals, current.imageId);
      }
      if (current.kind === "split") {
        return moveImage(regroup.proposals, current.imageId, null);
      }
      return moveImage(regroup.proposals, current.imageId, current.toGroupKey, {
        purpose: current.purpose,
      });
    });
    if (ok) {
      regroup.close();
      if (current.kind === "merge" && openGroupKey === current.fromGroupKey) {
        openGroup(current.intoGroupKey);
      }
    }
  };

  const approve = (groupKeys: string[]) =>
    groupKeys.length === 0 || approvalPaused
      ? Promise.resolve()
      : session.approve(groupKeys, async () => {
          // Capture what the reviewer saw. The save barrier may also receive
          // another reviewer's changes, which this action cannot approve.
          const selected = new Set(groupKeys);
          const reviewed = new Map(
            (proposals ?? NO_PROPOSALS)
              .filter(({ groupKey }) => selected.has(groupKey))
              .map((proposal) => [proposal.groupKey, proposal]),
          );
          try {
            if (document.activeElement instanceof HTMLElement)
              document.activeElement.blur();
            await session.flushSaves();
            await Promise.resolve();
            const unsaved = [...session.getSnapshot().drafts].find(
              ([, field]) => selected.has(field.groupKey),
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
            if (reviewed.size !== selected.size)
              throw new Error(
                "Photo group review changed; reload before approving",
              );
            const { ownSaves } = session.getSnapshot();
            const remaining = [...selected].map((groupKey) => ({
              groupKey,
              updatedAt: followOwnSaves(ownSaves, reviewed.get(groupKey)!),
            }));
            await continueApproval({
              remaining,
              results: [],
              names: new Map(
                [...reviewed].map(([key, proposal]) => [
                  key,
                  proposalName(proposal),
                ]),
              ),
              pauseReason: null,
              stopped: false,
            });
          } catch (error) {
            offerReloadIfStale(error, groupKeys);
            showErrorToast(error);
          }
        });

  if (query.isLoading && !query.data)
    return <LoadingLine label="Loading proposed groups…" />;
  if (query.isError && !query.data)
    return <QueryError query={query} title="proposed groups" />;
  if (!query.data) return null;

  const { review } = query.data;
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
          : emptyReviewCopy(
              review.runStatus,
              hasAgent,
              hasPendingDescriptions(images),
            );

  const proposed = review.proposals.filter(
    (proposal) => proposal.state === "proposed",
  );
  const settled = review.proposals.filter(
    (proposal) => proposal.state !== "proposed",
  );
  const isCommittedResult = (
    proposal: PhotoGroupProposal,
  ): proposal is PhotoGroupProposal & {
    committedProduct: NonNullable<PhotoGroupProposal["committedProduct"]>;
  } => proposal.state === "committed" && proposal.committedProduct !== null;
  const results = review.proposals.filter(isCommittedResult);
  const productsById = new Map<string, (typeof results)[number]>();
  for (const proposal of results) {
    const previous = productsById.get(proposal.committedProduct.id);
    if (!previous || proposal.product.kind === "create")
      productsById.set(proposal.committedProduct.id, proposal);
  }
  const resultProducts = [...productsById.values()];
  const visibleSelected = visibleProposals.filter((proposal) =>
    draft.selected.has(proposal.groupKey),
  );
  const selectableKeys = new Set(selectable.map(({ groupKey }) => groupKey));
  const selectedBatch = visibleSelected.filter(({ groupKey }) =>
    selectableKeys.has(groupKey),
  );
  const selecting = draft.selected.size > 0 || draft.selectionEmptied;
  const applyingBatch = selecting ? selectedBatch : visibleReady;
  const bulkNotice = bulkApprovalNotice({
    lifecyclePhase: query.data.lifecycle.phase,
    unassignedCount: review.unassignedImageIds.length,
    groupingActive,
  });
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
  const layoutControl = (
    <PhotoReviewLayoutControl layout={layout} onLayoutChange={setLayout} />
  );
  const reviewCaption = photoReviewCaption(images.length, {
    "to review": proposed.length,
    "need attention": reviewView.attentionCount,
    ready: reviewView.ready.length,
    settled: settled.length,
    "not in a group": review.unassignedImageIds.length,
  });
  const hasGroups = review.proposals.length > 0;
  const listControls = (
    <PhotoReviewListControls
      hasGroups={hasGroups}
      scope={reviewView}
      layout={layout}
      active={activeKey !== null}
      layoutControl={layoutControl}
    />
  );
  const destination = (compact: boolean) =>
    proposed.length > 0 ? (
      <PhotoRunDestination
        defaults={query.data.defaults}
        ownerName={ownerName}
        disabled={busy}
        compact={compact}
        onChange={(defaults) =>
          defaultsCommand.mutate(
            operationCommandRequest(photoImportContract, "setDefaults", {
              runId,
              defaults,
            }),
          )
        }
      />
    ) : null;
  const showApprovalBar = proposed.length > 0 && activeKey === null;
  const reviewStatus = (
    <>
      <output className="text-xs text-muted-foreground">
        {photoDecisionStatus(action, layout, activeKey, hasGroups)}
      </output>
      {!showApprovalBar && approvalStatus}
      {staleConflict ? (
        <StaleReviewNotice
          conflict={staleConflict}
          session={session}
          query={query}
          onSettled={() => setStaleConflict(null)}
        />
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
              <p className="text-xs text-muted-foreground">
                {emptyCopy.detail}
              </p>
            ) : null}
          </Stack>
        )
      ) : null}
    </>
  );
  const emptyScope = (
    <PhotoReviewEmpty
      total={review.proposals.length}
      visible={visibleProposals.length}
      onShowAll={reviewView.showAll}
    />
  );
  const browse = (
    <PhotoReviewBrowse
      scope={reviewView}
      layout={layout}
      layoutControl={layoutControl}
      activeGroupKey={lastOpenedRef.current}
      imagesById={imagesById}
      runStatus={review.runStatus}
      runLocationId={query.data.defaults?.locationId}
      ownerName={ownerName}
      busy={busy}
      selected={draft.selected}
      onOpen={openGroup}
      onSelect={(keys) => session.select(keys)}
      save={saveTable}
    />
  );
  const approvalBar = showApprovalBar ? (
    <PhotoReviewActionBar
      readyCount={reviewView.ready.length}
      heldCount={reviewView.attentionCount}
      selectedCount={visibleSelected.length}
      table={layout === "table"}
      selecting={selecting}
      applyingBatch={applyingBatch}
      selectableReadyCount={visibleReady.length}
      approvingCount={draft.approving ? draft.approving.length : null}
      approvalStatus={approvalStatus}
      approvalPaused={approvalPaused}
      busy={busy}
      defaultsPending={defaultsCommand.isPending}
      actionPendingNonSave={
        action.isPending && action.variables?.action !== "save"
      }
      bulkNotice={bulkNotice}
      onSelectAllReady={() =>
        session.select(visibleReady.map((proposal) => proposal.groupKey))
      }
      onClearSelection={() => session.select([])}
      onApproveBatch={() =>
        void approve(applyingBatch.map((proposal) => proposal.groupKey))
      }
    />
  ) : null;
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
                    const received = results.flatMap((result) =>
                      result.committedProduct.id === product.id &&
                      result.committedInventoryId
                        ? [
                            <EntityRefLink
                              key={result.groupKey}
                              entity="inventory"
                              data={{
                                id: result.committedInventoryId,
                                name: `${result.inventory?.quantity ?? 0} ${result.inventory?.mode === "move" ? "moved" : "received"}`,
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
            {hasGroups || images.length > 0 ? (
              <PhotoReviewSurface
                caption={reviewCaption}
                layout={layout}
                active={activeKey !== null}
                listControls={listControls}
                destination={destination}
                status={reviewStatus}
                emptyScope={emptyScope}
                browse={browse}
                approvalBar={approvalBar}
                setLayout={setLayout}
              />
            ) : null}
            {admitted.length > 0 ? (
              <div className="min-w-0 space-y-4" hidden={activeKey === null}>
                {activeKey !== null ? (
                  <div id="photo-review-detail-top" className="scroll-mt-20">
                    <PhotoReviewDetailNav
                      items={
                        visibleProposals.some(
                          (item) => item.groupKey === activeKey,
                        )
                          ? visibleProposals
                          : admitted
                      }
                      activeGroupKey={activeKey}
                      imagesById={imagesById}
                      classifications={reviewView.classifications}
                      onBack={backToShelf}
                      onSelect={openGroup}
                    />
                  </div>
                ) : null}
                <div className="min-w-0">
                  {/* Hidden editors stay mounted so Shelf ↔ Detail switching preserves unsaved drafts. */}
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
                              defaults={query.data.defaults}
                              imagesById={imagesById}
                              busy={busy}
                              approvalPaused={approvalPaused}
                              save={save}
                              onRegroup={regroup.open}
                              action={action}
                              approve={(groupKey) => approve([groupKey])}
                              discard={discard}
                            />
                          </DeferredPhotoGroup>
                        </PhotoDraftGroup>
                      ) : (
                        <Section
                          headingAs="h3"
                          className="min-w-0 border-t border-border pt-3"
                          disclosure={{ defaultOpen: true }}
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
                caption="Loose labels and ungrouped photos wait here until you attach them to a group or start a new group."
              >
                <PhotoGrid
                  imageUrl={(image) => image.url}
                  images={review.unassignedImageIds.flatMap((id) =>
                    photoTile(imagesById.get(id)),
                  )}
                  renderOverlay={(tile) => {
                    const photo = imagesById.get(tile.id);
                    const snippet = photo?.recognizedText
                      ?.split(/\n+/)
                      .map((line) => line.trim())
                      .filter(Boolean)
                      .slice(0, 2)
                      .join(" · ");
                    return (
                      <>
                        {snippet ? (
                          <Badge
                            variant="outline"
                            size="sm"
                            title={photo?.recognizedText ?? undefined}
                            className="absolute bottom-1 left-1 z-10 max-w-[calc(100%-0.5rem)] truncate bg-card/95 font-mono"
                          >
                            {snippet}
                          </Badge>
                        ) : null}
                        <div className="absolute top-1 right-1 z-20">
                          <ImageMenu
                            imageId={tile.id}
                            groupKey={null}
                            purpose={null}
                            proposals={review.proposals}
                            save={save}
                            onRegroup={regroup.open}
                            disabled={busy}
                          />
                        </div>
                      </>
                    );
                  }}
                />
              </Section>
            ) : null}

            <PhotoInventoryFooter
              images={images}
              review={review}
              groupByImage={groupByImage}
            />
          </Stack>
          <PhotoRegroupDialog
            action={regroup.action}
            proposals={regroup.proposals}
            imagesById={imagesById}
            defaults={query.data.defaults}
            pending={busy}
            onClose={regroup.close}
            onConfirm={(mergeStockMode) => {
              void confirmRegroup(mergeStockMode);
            }}
          />
        </PhotoCandidatesContext>
      </PhotoProposalsContext>
    </PhotoDraftContext>
  );
}
