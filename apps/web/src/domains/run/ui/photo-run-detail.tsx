import type { ImageShortcode } from "@cubby/schemas/identifiers";
import type { PhotoRunReview } from "@cubby/schemas/photo-import-run";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, type ReactNode } from "react";

import { operationCommandRequest } from "~/contracts/define";
import { imageProcessingContract } from "~/domains/image-processing/image-processing.contract";
import { photoImportContract } from "~/domains/photo-import/photo-import.contract";
import type { RunDetail } from "~/domains/run/run.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import { useWorkflowCommand } from "~/entity/hooks/use-workflow-command";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { photoImport } from "~/integrations/tanstack-query/generated/domains/photoImport.gen";
import { copyText } from "~/lib/clipboard";
import { settleConcurrently } from "~/lib/concurrency-limiter";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice, QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { ProgressMeter, countedProgress } from "~/ui/primitives/progress-meter";
import { StatusText } from "~/ui/primitives/status-text";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { runHasAgent } from "./agent-observation";
import { PhotoGroupReview, usePhotoRunReview } from "./photo-group-review";
import { RunLink, useRun } from "./run-lineage";

function PhotoRunProgress({
  run,
  review,
  children,
}: {
  run: RunDetail;
  review?: PhotoRunReview;
  children?: ReactNode;
}) {
  const photos = run.targets.filter((target) => target.targetType === "image");
  // An ended Run that never received a photo has no progress to report.
  if (
    photos.length === 0 &&
    !ACTIVE_RUN_STATUSES.some((status) => status === run.status)
  )
    return children;
  const settled = photos.filter(
    (target) => target.state === "completed" || target.state === "skipped",
  ).length;
  const readyGroups =
    review?.review.proposals.filter((proposal) => proposal.state === "proposed")
      .length ?? 0;
  const imageWork = review?.images ?? [];
  const deviceDone = imageWork.filter(
    (photo) => photo.localAnalysisReady,
  ).length;
  const deviceFailed = imageWork.filter(
    (photo) => photo.deviceWorkState === "failed",
  ).length;
  const described = imageWork.filter(
    (photo) => photo.describe === "ready" || photo.describe === "skipped",
  ).length;
  const cutoutsSettled = imageWork.filter(
    (photo) => photo.cutout === "ready" || photo.cutout === "skipped",
  ).length;
  const describing =
    run.status === "running" &&
    photos.length > 0 &&
    described < photos.length &&
    !run.dispatch?.eventId &&
    readyGroups === 0;
  const grouping =
    Boolean(run.dispatch?.eventId) &&
    readyGroups === 0 &&
    run.status === "running";
  const phase = review?.lifecycle?.phase;
  const uploading = phase === "waiting_for_upload";
  const handoffReady = phase === "ready_for_handoff";
  const total = uploading
    ? (review?.lifecycle?.plannedImageCount ?? photos.length)
    : photos.length;
  const readyReviewTitle = `${countLabel(readyGroups, "item group")} ready for your review`;
  const lifecycleTitle = phase
    ? {
        waiting_for_upload: "Waiting for the remaining uploads",
        describing: "Preparing photo descriptions",
        needs_attention: "Photo import needs attention",
        grouping: "Cubby is preparing item groups",
        ready_for_handoff: "Ready for Claude/Codex",
        ready_for_review: readyReviewTitle,
        completed: "Review complete",
      }[phase]
    : undefined;
  const stage =
    lifecycleTitle ??
    (photos.length === 0
      ? "Waiting for photos to upload"
      : run.status === "completed"
        ? "Review complete"
        : readyGroups > 0
          ? readyReviewTitle
          : run.status === "needs_review"
            ? "Agent stopped; group photos for review"
            : run.dispatch?.eventId
              ? "Agent is preparing item groups"
              : describing
                ? "Preparing photo descriptions"
                : "Photos uploaded; ready to group");
  return (
    <Section headingAs="h2" title="Progress">
      <div className="grid gap-3">
        <p className="text-sm font-medium">{stage}</p>
        <ProgressMeter
          value={countedProgress({
            done:
              (uploading
                ? review?.lifecycle?.finalizedImageCount
                : describing || handoffReady
                  ? described
                  : settled) ?? 0,
            total: grouping ? null : total,
            unit: "photos",
          })}
          label={
            uploading
              ? `${review?.lifecycle?.finalizedImageCount ?? 0} of ${total} photos received`
              : grouping
                ? "Grouping the uploaded photos…"
                : handoffReady
                  ? `${photos.length} photos ready for your Claude/Codex session`
                  : describing
                    ? `${described} of ${photos.length} descriptions ready`
                    : `${settled} of ${photos.length} photos settled`
          }
        />
        {imageWork.length ? (
          <Disclosure trace summary="Processing details">
            <div
              className="flex flex-wrap gap-x-5 gap-y-2 border-t border-border pt-3"
              aria-live="polite"
            >
              {[
                { label: "Device analysis", done: deviceDone, optional: true },
                {
                  label: "Cloud description",
                  done: described,
                  optional: false,
                },
                { label: "Subject lift", done: cutoutsSettled, optional: true },
              ].map((work) => (
                <div key={work.label} className="flex items-baseline gap-2">
                  <p className="text-2xs text-muted-foreground">
                    {work.label}
                    {work.optional ? " · optional" : ""}
                  </p>
                  <p className="font-mono text-xs font-normal tabular-nums">
                    {work.done} / {imageWork.length}
                  </p>
                </div>
              ))}
            </div>
          </Disclosure>
        ) : null}
        {deviceFailed > 0 ? (
          <StatusText tone="destructive">
            {countLabel(deviceFailed, "photo")} failed on-device processing.
            Retry from the Cubby app.
          </StatusText>
        ) : null}
        {children}
      </div>
    </Section>
  );
}

/**
 * Grouping accepts the Apple description, so the Run says how many photos
 * still lack their cloud one (it may be waiting for AI funding).
 */
function descriptionsInFlight(review: PhotoRunReview | undefined) {
  return Boolean(
    review?.images.some(
      (image) =>
        image.targetState === "pending" &&
        (image.describe === "pending" ||
          image.describe === "leased" ||
          image.describe === "waiting_for_device"),
    ),
  );
}

function groupingHint(pending: number, analyzing: boolean, external: boolean) {
  if (!pending) return "Upload and finalize photos in the Cubby app first.";
  if (analyzing)
    return external
      ? "Photos are processing. Your Claude/Codex handoff will be ready once descriptions finish."
      : "Photos are processing. Grouping starts once descriptions are ready.";
  return "The agent proposes items; you approve each one before anything is created.";
}

/** The photo-inventory counterpart of the purchase-agent run workflow: the
 * agent's proposed item groups to review and every run photo, rather than an
 * agent transcript. */
export function PhotoImportRunView({ run }: { run: RunDetail }) {
  // Retry/restart copies the photos, but proposals belong to the successor.
  // Mounting the predecessor's review would label those photos ungrouped.
  return run.successorRunPublicId ? (
    <PhotoRunContinuation runId={run.successorRunPublicId} />
  ) : (
    <CurrentPhotoImportRunView run={run} />
  );
}

function PhotoRunContinuation({ runId }: { runId: RunDetail["publicId"] }) {
  const successor = useRun(runId);
  return (
    <Section headingAs="h2" title="Photo grouping">
      <RunLink
        label="Grouping continued in"
        publicId={runId}
        status={successor.data?.status}
      />
      {successor.isError ? (
        <QueryError query={successor} title="the continued Run" />
      ) : successor.data ? (
        successor.data.successorRunPublicId ? (
          <RunLink
            label="Continued again in"
            publicId={successor.data.successorRunPublicId}
          />
        ) : (
          <ContinuedPhotoGroups run={successor.data} />
        )
      ) : (
        <LoadingLine label="Loading continued Run…" />
      )}
    </Section>
  );
}

function ContinuedPhotoGroups({ run }: { run: RunDetail }) {
  const review = usePhotoRunReview(run.publicId, run.status, runHasAgent(run));
  if (review.isError) return <QueryError query={review} title="photo groups" />;
  if (!review.data) return <LoadingLine label="Loading photo groups…" />;
  const pending = review.data.review.proposals.filter(
    (proposal) => proposal.state === "proposed",
  ).length;
  return (
    <StatusText>
      {pending > 0
        ? `${countLabel(pending, "group")} awaiting approval`
        : "Open the continued Run to see its photos and grouping progress."}
    </StatusText>
  );
}

function photoGroupingCounts(
  run: RunDetail,
  reviewData: ReturnType<typeof usePhotoRunReview>["data"],
) {
  return {
    pending: run.targets.filter(
      (target) => target.targetType === "image" && target.state === "pending",
    ).length,
    hasProposals: Boolean(
      reviewData?.review.proposals.some(
        (proposal) => proposal.state === "proposed",
      ),
    ),
  };
}

function CurrentPhotoImportRunView({ run }: { run: RunDetail }) {
  const review = usePhotoRunReview(run.publicId, run.status, runHasAgent(run));
  const { pending, hasProposals } = photoGroupingCounts(run, review.data);
  const analyzing = descriptionsInFlight(review.data);
  const exclude = useWorkflowCommand();
  const finishUploads = useWorkflowCommand();
  const { mutateAsync: retryImage } = useWorkflowCommand();
  const retry = useMutation({
    mutationFn: async (ids: ImageShortcode[]) => {
      const outcomes = await settleConcurrently(ids, 4, (id) =>
        retryImage(
          operationCommandRequest(imageProcessingContract, "retry", { id }),
        ),
      );
      const errors = outcomes.flatMap((outcome, index) =>
        outcome.ok ? [] : [`${ids[index]}: ${outcome.message}`],
      );
      if (errors.length) throw new Error(errors.join("\n"));
    },
    // Retry invalidates Image tags only; the Run snapshot owns visible per-image work.
    onSettled: () => review.refetch(),
  });
  const failed = review.data?.lifecycle?.failedImageIds ?? [];
  const ownerName =
    run.actor?.ledgerParty?.name ?? run.actor?.name ?? undefined;
  const groupingActive =
    run.status === "running" &&
    Boolean(run.dispatch?.eventId) &&
    !run.latestProgress?.awaitingApproval &&
    review.data?.lifecycle?.phase !== "ready_for_review";
  return (
    <Stack gap="lg">
      <PhotoGroupReview
        key={run.publicId}
        runId={run.publicId}
        query={review}
        hasAgent={runHasAgent(run)}
        ownerName={ownerName}
        groupingActive={groupingActive}
      />
      <PhotoRunProgress run={run} review={review.data}>
        {review.data?.lifecycle.phase === "waiting_for_upload" ? (
          <Stack gap="sm">
            <StatusText tone="muted">
              If an interrupted upload cannot resume, finish with the photos
              already received. Remaining photos will not be added to this run.
            </StatusText>
            <Button
              variant="outline"
              disabled={finishUploads.isPending}
              onClick={() =>
                finishUploads.mutate(
                  operationCommandRequest(photoImportContract, "sealBatch", {
                    runId: run.publicId,
                  }),
                )
              }
            >
              Finish with uploaded photos
            </Button>
          </Stack>
        ) : null}
        {/* A failed Run already leads with its error; repeat only the fix. */}
        {review.data?.lifecycle.dispatchError &&
        (!run.failureCode ||
          review.data.lifecycle.dispatchError.includes(
            "Connect the Cubby agent",
          )) ? (
          <StatusText tone="destructive">
            {review.data.lifecycle.dispatchError}{" "}
            {review.data.lifecycle.dispatchError.includes(
              "Connect the Cubby agent",
            ) ? (
              <a
                href="/api/import/agent/oauth/start"
                className="text-link underline"
              >
                Connect the Cubby agent
              </a>
            ) : null}
          </StatusText>
        ) : null}
        {failed.length > 0 ? (
          <Stack gap="sm">
            <StatusText tone="destructive">
              {countLabel(failed.length, "photo")}{" "}
              {failed.length === 1 ? "needs" : "need"} a description retry.
              Successful photos are retained.
            </StatusText>
            <ul className="space-y-1 text-xs">
              {failed.map((id) => (
                <li key={id} className="flex flex-wrap items-baseline gap-2">
                  <EntityRefLink entity="image" id={id} />
                  <span>
                    {review.data?.images.find((image) => image.id === id)
                      ?.describeReason ?? "Cloud description failed"}
                  </span>
                </li>
              ))}
            </ul>
            <Row gap="sm" wrap>
              <Button
                variant="outline"
                disabled={retry.isPending || exclude.isPending}
                onClick={() => retry.mutate(failed)}
              >
                Retry failed descriptions
              </Button>
              <Button
                variant="outline"
                disabled={retry.isPending || exclude.isPending}
                onClick={() =>
                  exclude.mutate(
                    operationCommandRequest(
                      photoImportContract,
                      "excludeFailed",
                      { runId: run.publicId, imageIds: failed },
                    ),
                  )
                }
              >
                Continue without failed photos
              </Button>
            </Row>
            {retry.isError ? (
              <ActionFailureNotice
                title="Couldn't retry failed descriptions"
                error={retry.error}
              />
            ) : null}
          </Stack>
        ) : null}
        {run.status === "running" &&
        (review.data?.lifecycle.processor === "external" ||
          Boolean(review.data?.lifecycle.dispatchError) ||
          (!run.dispatch?.eventId && !hasProposals)) ? (
          <div className="flex flex-wrap items-center gap-3 border-t border-border pt-3">
            <DetailAction>
              <PhotoRunGroupingControl run={run} review={review} />
            </DetailAction>
            <p className="text-sm text-muted-foreground">
              {groupingHint(
                pending,
                analyzing,
                review.data?.lifecycle.processor === "external",
              )}
            </p>
          </div>
        ) : null}
        {run.status === "running" && run.dispatch?.eventId ? (
          <StatusText tone="muted">
            {run.latestProgress?.awaitingApproval ? (
              "Review each proposed item. Products and Inventory are created when you approve a group."
            ) : (
              <ShortcodeProse>
                {run.latestProgress?.detail ??
                  "The agent is reading the uploaded photos and preparing item groups."}
              </ShortcodeProse>
            )}
          </StatusText>
        ) : null}
      </PhotoRunProgress>
    </Stack>
  );
}

export function PhotoRunGroupingAction({ run }: { run: RunDetail }) {
  const review = usePhotoRunReview(run.publicId, run.status, runHasAgent(run));
  return <PhotoRunGroupingControl run={run} review={review} />;
}

function PhotoRunGroupingControl({
  run,
  review,
}: {
  run: RunDetail;
  review: ReturnType<typeof usePhotoRunReview>;
}) {
  const autoStartAttempted = useRef(false);
  const start = useMutation(photoImport.startGrouping.mutationOptions());
  const copy = useMutation({
    mutationFn: async () => {
      const copied = await copyText(
        `Use the photo-inventory-import skill to group pending photos in ${run.publicId}. Read photo context and existing Product candidates, propose item groups for my review, and stop before approval.`,
      );
      if (!copied) throw new Error("Copy failed");
    },
  });
  const { pending, hasProposals } = photoGroupingCounts(run, review.data);
  const analyzing = descriptionsInFlight(review.data);
  useEffect(() => {
    if (
      review.data?.lifecycle?.processor != null ||
      autoStartAttempted.current ||
      new URLSearchParams(window.location.search).get("startGrouping") !==
        "1" ||
      run.status !== "running" ||
      run.dispatch?.eventId ||
      !pending ||
      !review.isSuccess ||
      analyzing ||
      hasProposals
    )
      return;
    autoStartAttempted.current = true;
    start.mutate({ runId: run.publicId });
  }, [
    run.publicId,
    run.status,
    run.dispatch?.eventId,
    pending,
    review.isSuccess,
    review.data?.lifecycle?.processor,
    analyzing,
    hasProposals,
    start,
  ]);
  if (run.status !== "running") return null;
  if (review.data?.lifecycle?.processor === "external")
    return (
      <Stack gap="xs">
        <Button
          variant="outline"
          disabled={
            !pending ||
            review.data.lifecycle.openBatchCount > 0 ||
            analyzing ||
            review.data.lifecycle.failedImageIds.length > 0 ||
            copy.isPending
          }
          onClick={() => copy.mutate()}
        >
          {copy.isSuccess
            ? "Import prompt copied"
            : "Copy prompt for Claude/Codex"}
        </Button>
        {copy.isError ? (
          <ActionFailureNotice
            title="Couldn't copy the prompt"
            error={copy.error}
            onRetry={() => copy.mutate()}
          />
        ) : null}
      </Stack>
    );
  if (
    (run.dispatch?.eventId && !review.data?.lifecycle.dispatchError) ||
    hasProposals
  )
    return null;
  if (
    review.data?.lifecycle?.processor === "cubby" &&
    !review.data.lifecycle.dispatchError
  )
    return (
      <StatusText tone="muted">
        Cubby starts grouping automatically after uploads and required
        descriptions finish.
      </StatusText>
    );
  return (
    <>
      <Button
        type="button"
        disabled={!review.isSuccess || !pending || analyzing || start.isPending}
        onClick={() => start.mutate({ runId: run.publicId })}
      >
        {start.isPending ? "Starting agent…" : "Start grouping"}
      </Button>
      {start.isError ? (
        <>
          <ActionFailureNotice
            title="Couldn't start grouping"
            error={start.error}
          />
          {start.error.message.includes("Connect the Cubby agent") ? (
            <a
              href="/api/import/agent/oauth/start"
              className="text-sm text-link underline"
            >
              Connect agent
            </a>
          ) : null}
        </>
      ) : null}
    </>
  );
}
