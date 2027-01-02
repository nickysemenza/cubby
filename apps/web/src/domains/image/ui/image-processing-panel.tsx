import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { imageShortcode } from "@cubby/schemas/identifiers";
import { describeImageIdentificationCoverage } from "@cubby/schemas/image-identification";
import {
  imageProcessingStatusOutput,
  scheduleImageProcessingInput,
  selectImageDescriptionEvidence,
} from "@cubby/schemas/image-processing";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type { DetailHeaderAction } from "~/entity/entity-detail/detail-slots";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { image as imageOperations } from "~/integrations/tanstack-query/generated/domains/image.gen";
import { imageProcessing } from "~/integrations/tanstack-query/generated/domains/imageProcessing.gen";
import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { Image } from "~/ui/domain/image";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { Label } from "~/ui/primitives/label";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Textarea } from "~/ui/primitives/textarea";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Overlay } from "~/ui/surfaces/overlay";
import { Section } from "~/ui/surfaces/section";

import { TRANSPARENCY_CHECKERBOARD_STYLE } from "./image-detail";
import { workStateLabel } from "./image-processing-state";

function ImageAnalysisHistory({
  id,
}: {
  id: ReturnType<typeof imageShortcode.parse>;
}) {
  const analyses = useInfiniteQuery(
    cursorQueryOptions(imageProcessing.analyses, { id, limit: 20 }),
  );
  const pages = analyses.data?.pages ?? [];
  return (
    <Section
      title="Analysis history"
      headingAs="h4"
      compact
      // An unread or failed history has no known count.
      count={pages[0] ? countLabel(pages[0].total, "analysis") : undefined}
    >
      {analyses.isPending ? (
        <LoadingLine align="center" label="Loading analysis history…" />
      ) : analyses.isError ? (
        <QueryError query={analyses} title="analysis history" />
      ) : null}
      {pages
        .flatMap((page) => page.items)
        .map((analysis) => (
          <Disclosure
            key={`${analysis.provider}:${analysis.model}:${analysis.promptRevision}:${analysis.resultSchemaRevision}:${analysis.inputFingerprint}:${analysis.createdAt}`}
            summary={`${analysis.provider} · ${formatInstant(analysis.createdAt, "dateShortTime")}`}
            className="border-b border-border py-2 text-sm"
          >
            <p className="text-xs text-muted-foreground">
              {analysis.model}
              {analysis.preferred ? " · Preferred description" : ""}
            </p>
            <Disclosure trace summary="Technical details" className="mt-2">
              <section
                // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Scrollable technical analysis output must be keyboard-reachable.
                tabIndex={0}
                aria-label="Technical analysis details"
                className="max-h-48 overflow-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-ring"
              >
                <pre className="text-xs whitespace-pre-wrap">
                  {JSON.stringify(analysis, null, 2)}
                </pre>
              </section>
            </Disclosure>
          </Disclosure>
        ))}
      {pages
        .flatMap((page) => page.unparsed)
        .map((analysis) => (
          <Disclosure
            key={`${analysis.createdAt}:${analysis.promptVersion}:${analysis.provider ?? ""}:${analysis.model ?? ""}:${analysis.rawResultJson}`}
            summary={
              <>
                Unparsed result · {analysis.provider ?? "Unknown provider"} ·{" "}
                <ShortcodeProse>{analysis.reason}</ShortcodeProse>
              </>
            }
            className="border-b border-border py-2 text-sm"
          >
            <Disclosure trace summary="Technical details">
              <section
                // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Scrollable unparsed analysis output must be keyboard-reachable.
                tabIndex={0}
                aria-label="Unparsed analysis details"
                className="max-h-48 overflow-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-ring"
              >
                <pre className="text-xs whitespace-pre-wrap">
                  {analysis.rawResultJson}
                </pre>
              </section>
            </Disclosure>
          </Disclosure>
        ))}
      {analyses.hasNextPage ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void analyses.fetchNextPage()}
          disabled={analyses.isFetchingNextPage}
        >
          Load more analysis
        </Button>
      ) : null}
    </Section>
  );
}

function DescriptionSummary({
  status,
  image,
}: {
  status: z.infer<typeof imageProcessingStatusOutput>;
  image: ImageWithEntity;
}) {
  const evidence = selectImageDescriptionEvidence(
    status.analyses,
    status.correction,
    image.sha256,
  );
  const matchesEvidence = (
    analysis: z.infer<typeof imageProcessingStatusOutput>["analyses"][number],
  ) =>
    evidence.analysis !== null &&
    analysis.provider === evidence.analysis.provider &&
    analysis.model === evidence.analysis.model &&
    analysis.createdAt === evidence.analysis.createdAt &&
    analysis.result.description === evidence.description;
  const selected = evidence.analysis
    ? (status.analyses.find(
        (analysis) => analysis.preferred && matchesEvidence(analysis),
      ) ?? status.analyses.find(matchesEvidence))
    : undefined;
  return (
    <section className="space-y-2" aria-label="Selected image description">
      <h4 className="text-sm font-medium">Description</h4>
      {evidence.description ? (
        <>
          <p className="text-sm">
            <ShortcodeProse>{evidence.description}</ShortcodeProse>
          </p>
          <p className="text-xs text-muted-foreground">
            {evidence.authority === "member"
              ? "Confirmed correction"
              : `${evidence.analysis?.provider ?? "Unknown provider"} description${selected?.preferred ? " · Preferred" : " · Available result"}`}
          </p>
        </>
      ) : (
        <EmptyState size="inline">No description available yet.</EmptyState>
      )}
      {status.analyses.length > 0 ? (
        <Disclosure
          summary="Compare Apple and cloud descriptions"
          className="text-sm"
        >
          {status.analyses.map((analysis) => (
            <div
              key={`${analysis.provider}:${analysis.model}:${analysis.promptRevision}:${analysis.resultSchemaRevision}:${analysis.inputFingerprint}:${analysis.createdAt}`}
              className="border-b border-border py-2"
            >
              <p className="text-xs text-muted-foreground">
                {analysis.provider} · {analysis.model}
                {analysis.preferred ? " · Preferred" : ""}
              </p>
              <p>
                <ShortcodeProse>{analysis.result.description}</ShortcodeProse>
              </p>
            </div>
          ))}
        </Disclosure>
      ) : null}
    </section>
  );
}

function IdentificationSummary({ image }: { image: ImageWithEntity }) {
  const attach = useActionMutation({
    mutationFn: imageOperations.attachExisting.mutationOptions,
    success: "Confirmed Product image attachment saved",
  });
  const identification = image.analysisSummary?.identification;
  if (!identification)
    return (
      <section className="space-y-2" aria-label="Product identification">
        <h4 className="text-sm font-medium">Product identification</h4>
        <EmptyState size="inline">
          No current identification result. Queue missing processing to evaluate
          this image.
        </EmptyState>
      </section>
    );
  const coverage = describeImageIdentificationCoverage(identification);
  const reason =
    identification.outcome === "not_single_identity"
      ? "Multiple or unclear identities: no Product identity suggested."
      : (coverage.reason ??
        (identification.outcome === "no_candidates"
          ? "No live Product suggestions are available."
          : "No confident Product match found."));
  return (
    <section className="space-y-2" aria-label="Product identification">
      <h4 className="text-sm font-medium">Product identification</h4>
      <p className="text-xs text-muted-foreground">
        Composition: {identification.subject.replaceAll("_", " ")} · Identity:{" "}
        {(identification.identityScope ?? "unclear").replaceAll("_", " ")}
      </p>
      {coverage.facts || identification.truncated ? (
        <p className="text-xs text-muted-foreground">
          {[
            coverage.facts,
            identification.truncated
              ? `Search limited to ${identification.considered} candidates; other Products were not considered`
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      ) : null}
      {identification.outcome === "suggestions" &&
      identification.candidates.length ? (
        <>
          <RecordList aria-label="Unconfirmed Product suggestions">
            {identification.candidates.map((candidate) => {
              const alreadyAttached = image.associations.some(
                (association) => association.entityId === candidate.productId,
              );
              return (
                <RecordRow
                  key={candidate.productId}
                  primary={
                    <EntityRefLink
                      entity="product"
                      id={candidate.productId}
                      name={candidate.name}
                    />
                  }
                  trailing={`${Math.round(candidate.probability * 100)}% confidence`}
                  actions={
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6"
                      disabled={attach.isPending || alreadyAttached}
                      onClick={() =>
                        attach.mutate({
                          imageId: image.id,
                          targetId: candidate.productId,
                          purpose: "item",
                        })
                      }
                    >
                      {alreadyAttached
                        ? "Already attached"
                        : "Confirm and attach"}
                    </Button>
                  }
                />
              );
            })}
          </RecordList>
          <Description size="xs">
            Suggestions need confirmation. Review the Product, then confirm to
            attach this image as an item photo. Confirmation does not change
            inventory.
          </Description>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">{reason}</p>
      )}
    </section>
  );
}

export function ImageProcessingPanel({ image }: { image: ImageWithEntity }) {
  const id = imageShortcode.parse(image.id);
  const correctionId = useId();
  const status = useImageProcessingStatus(id);
  const transparent = status.data
    ? fieldValueOf(status.data.fields.representations)?.transparent
    : undefined;
  const [editingCorrection, setEditingCorrection] = useState(false);
  const [correction, setCorrection] = useState("");
  const save = useActionMutation({
    mutationFn: imageProcessing.confirmDescription.mutationOptions,
    success: "Description correction saved",
  });
  if (image.status !== "UPLOADED") return null;
  return (
    <section className="space-y-3" aria-label="Image processing">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">
          Image representations and descriptions
        </h3>
        {!editingCorrection && image.sha256 ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="text-xs text-link"
            onClick={() => setEditingCorrection(true)}
          >
            Correct description…
          </Button>
        ) : null}
      </div>
      <DetailAction>
        <ImageProcessingActions image={image} />
      </DetailAction>
      {status.data ? (
        <>
          <p className="text-xs text-muted-foreground">
            Description:{" "}
            {status.data.status.description
              ? workStateLabel(status.data.status.description)
              : "Not processed"}{" "}
            · Background removal:{" "}
            {status.data.status.cutout
              ? workStateLabel(status.data.status.cutout)
              : "Not processed"}
          </p>
          {!transparent ? (
            <p className="text-xs text-muted-foreground">
              Transparent image unavailable
            </p>
          ) : null}
          <DescriptionSummary status={status.data} image={image} />
          <IdentificationSummary image={image} />
          <Disclosure trace summary="Technical analysis history">
            <ImageAnalysisHistory id={id} />
          </Disclosure>
        </>
      ) : status.error ? (
        <QueryError query={status} title="processing status" />
      ) : (
        <LoadingLine align="center" label="Loading processing status…" />
      )}
      {editingCorrection ? (
        <div className="space-y-2">
          <div className="flex items-baseline justify-between gap-2">
            <Label htmlFor={correctionId}>Corrected image description</Label>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {formatCount(correction.length)} / 4,000
            </span>
          </div>
          <Textarea
            id={correctionId}
            value={correction}
            onChange={(event) => setCorrection(event.target.value)}
            placeholder="Confirm a description or correct a model claim"
            maxLength={4000}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={save.isPending || !correction.trim() || !image.sha256}
              onClick={() =>
                save.mutate(
                  {
                    id,
                    contentHash: image.sha256 ?? "",
                    operationId: crypto.randomUUID(),
                    expectedEffectId:
                      status.data?.correction?.owner?.effectId ?? null,
                    description: correction.trim(),
                  },
                  // A refused save keeps the draft; a saved one is now the
                  // Confirmed correction above, so the box closes cleanly.
                  {
                    onSuccess: (_, saved) => {
                      setCorrection((current) =>
                        current.trim() === saved.description ? "" : current,
                      );
                      setEditingCorrection(false);
                    },
                  },
                )
              }
            >
              Save correction
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={save.isPending}
              onClick={() => setEditingCorrection(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

// Processing outcomes ring `imageStatus` over the change socket; no polling.
function useImageProcessingStatus(id: ReturnType<typeof imageShortcode.parse>) {
  return useQuery(imageProcessing.status.queryOptions({ id }));
}

export const ImageDetailActions: DetailHeaderAction<"image"> = ({ record }) => (
  <ImageProcessingActions image={record} />
);

function ImageProcessingActions({ image }: { image: ImageWithEntity }) {
  const id = imageShortcode.parse(image.id);
  const status = useImageProcessingStatus(id);
  const transparent = status.data
    ? fieldValueOf(status.data.fields.representations)?.transparent
    : undefined;
  const [compareOpen, setCompareOpen] = useState(false);
  const schedule = useActionMutation({
    mutationFn: imageProcessing.schedule.mutationOptions,
    success: (result) =>
      result.submissionId ? (
        <Link
          className="underline"
          to="/image-jobs"
          search={{ submissionId: result.submissionId }}
        >
          Image processing queued — view submission
        </Link>
      ) : (
        "Image processing queued"
      ),
  });
  const evaluate = useActionMutation({
    mutationFn: imageProcessing.evaluateAppleDescription.mutationOptions,
    success: "Apple description evaluation queued",
  });
  const retry = useActionMutation({
    mutationFn: imageProcessing.retry.mutationOptions,
    success: "Failed image processing retried",
  });
  const update = useActionMutation({
    mutationFn: imageOperations.update.mutationOptions,
    success: "Image preference saved",
  });
  if (image.status !== "UPLOADED") return null;
  const originalUrl = fieldValueOf(image.fields.url);
  return (
    <>
      <div className="flex flex-wrap gap-2 text-sm">
        {originalUrl ? (
          <a
            className={buttonVariants({ variant: "outline", size: "sm" })}
            href={originalUrl}
            target="_blank"
            rel="noreferrer"
          >
            View original
            <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        ) : (
          <Button type="button" size="sm" variant="outline" disabled>
            View original
          </Button>
        )}
        {transparent ? (
          <a
            className={buttonVariants({ variant: "outline", size: "sm" })}
            href={transparent}
            target="_blank"
            rel="noreferrer"
          >
            View transparent PNG
            <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        ) : null}
        {transparent ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setCompareOpen(true)}
          >
            Compare original and result
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          disabled={update.isPending}
          onClick={() =>
            update.mutate({
              id,
              data: {
                filename: image.filename,
                useOriginal: !image.useOriginal,
              },
            })
          }
        >
          {image.useOriginal ? "Prefer transparent image" : "Use original"}
        </Button>
        {status.data &&
        (status.data.status.description === "failed" ||
          status.data.status.cutout === "failed") ? (
          <Button
            size="sm"
            variant="outline"
            disabled={retry.isPending}
            onClick={() => retry.mutate({ id })}
          >
            Retry failed processing
          </Button>
        ) : null}
        <Link
          className={buttonVariants({ variant: "outline", size: "sm" })}
          to="/image-jobs"
          search={{ imageId: id }}
        >
          View processing jobs
        </Link>
        <Button
          size="sm"
          variant="outline"
          disabled={schedule.isPending}
          onClick={() =>
            schedule.mutate(scheduleImageProcessingInput.parse({ id }))
          }
        >
          Queue missing processing
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={evaluate.isPending}
          onClick={() => evaluate.mutate({ id })}
        >
          Queue Apple description
        </Button>
      </div>
      <Overlay
        open={compareOpen}
        onOpenChange={setCompareOpen}
        size="xl"
        title="Original and processed result"
      >
        <div className="grid gap-4 md:grid-cols-2">
          <figure>
            <figcaption className="mb-2 text-sm font-medium">
              Original
            </figcaption>
            <a href={originalUrl ?? undefined} target="_blank" rel="noreferrer">
              <Image
                src={originalUrl ?? undefined}
                alt={`Original ${image.filename}`}
                displayWidth={640}
                className="max-h-[60dvh] w-full object-contain"
              />
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </figure>
          <figure>
            <figcaption className="mb-2 text-sm font-medium">
              Transparent result
            </figcaption>
            <a
              href={transparent ?? originalUrl ?? undefined}
              target="_blank"
              rel="noreferrer"
            >
              <Image
                src={transparent ?? originalUrl ?? undefined}
                alt={`Processed ${image.filename}`}
                displayWidth={640}
                className="max-h-[60dvh] w-full object-contain"
                style={TRANSPARENCY_CHECKERBOARD_STYLE}
              />
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </figure>
        </div>
      </Overlay>
    </>
  );
}

type ImageWithEntity = DetailRecordOf<"image">;
