import { imageProcessingJobStateOptions } from "@cubby/schemas/compiler/activity-fields";
import type { ImageProcessingJobState } from "@cubby/schemas/image-processing";
import type { PhotoRunImage } from "@cubby/schemas/photo-import-run";
import { CheckCircleIcon } from "@phosphor-icons/react/dist/csr/CheckCircle";
import { ClockIcon } from "@phosphor-icons/react/dist/csr/Clock";

import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import {
  RUN_TARGET_STATE_LABEL,
  RUN_TARGET_STATE_STAGE,
} from "~/features/run/run-target-state";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Image } from "~/ui/domain/image";
import { StateBadge } from "~/ui/domain/state-badge";
import { Badge } from "~/ui/primitives/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/ui/primitives/tooltip";
import { Panel } from "~/ui/surfaces/panel";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

/** A run photo as a `PhotoGrid` tile; a photo deleted since has no tile. */
export const photoTile = (image: PhotoRunImage | undefined) =>
  image
    ? {
        id: image.id,
        url: image.originalUrl,
        filename: image.description ?? image.id,
      }
    : [];

export function PhotoThumb({
  image,
  size,
  dimmed,
}: {
  image: PhotoRunImage | undefined;
  size: number;
  dimmed?: boolean;
}) {
  return (
    <Image
      src={image?.originalUrl}
      alt={image?.description ?? image?.id ?? "Run photo"}
      displayWidth={size}
      style={{ width: size, height: size }}
      className={`rounded-md border border-border object-cover ${dimmed ? "opacity-50 grayscale" : ""}`}
    />
  );
}

function ProcessingBadge({
  label,
  state,
  reason,
}: {
  label: string;
  state: ImageProcessingJobState | null;
  reason?: string | null;
}) {
  if (!state)
    return (
      <span className="text-2xs text-muted-foreground">
        <ClockIcon className="mr-1 inline size-3" aria-hidden="true" />
        {label}: not queued
      </span>
    );
  const explanation =
    reason === "not_suitable"
      ? "The image was already transparent, or a previous eligibility policy skipped subject lift."
      : reason === "Image is attached only as label evidence"
        ? "The previous label-only policy skipped subject lift. Queue missing processing to retry."
        : reason;
  const option = imageProcessingJobStateOptions.find(
    (candidate) => candidate.value === state,
  )!;
  const badge = (
    <StateBadge
      option={{ label: `${label}: ${option.label}`, stage: option.stage }}
      phase="active"
    />
  );
  if (!explanation) return badge;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className="inline-flex w-fit cursor-help" />}
        tabIndex={0}
        aria-label={`${label}: ${option.label}. ${explanation}`}
      >
        {badge}
      </TooltipTrigger>
      <TooltipContent>{explanation}</TooltipContent>
    </Tooltip>
  );
}

export function PhotoTable({
  images,
  groupByImage,
}: {
  images: readonly PhotoRunImage[];
  groupByImage: ReadonlyMap<string, string>;
}) {
  return (
    <Section
      headingAs="h2"
      aria-label="Run photos"
      title="Photos"
      disclosure={{}}
      count={images.length}
    >
      {/* Bounded region: a 1,000-photo run scrolls here, not the page. */}
      <Panel tone="default" flush className="max-h-[70vh] overflow-auto">
        <StaticTable
          rows={images}
          rowKey={(photo) => photo.id}
          headClassName="sticky top-0 z-10 bg-card"
          columns={[
            {
              id: "column-0",
              header: "#",
              headClassName: "w-10",
              cellClassName:
                "font-mono text-2xs text-muted-foreground tabular-nums",
              cell: (photo) => photo.position ?? "—",
            },
            {
              id: "column-1",
              header: "Original",
              cell: (photo) => (
                <a
                  href={`/images/${encodeURIComponent(photo.id)}`}
                  aria-label={`Open photo ${photo.id}`}
                >
                  <PhotoThumb image={photo} size={48} />
                </a>
              ),
            },
            {
              id: "column-2",
              header: "Cutout",
              cell: (photo) =>
                photo.cutoutUrl ? (
                  <Image
                    src={photo.cutoutUrl}
                    alt={`Cutout of ${photo.id}`}
                    displayWidth={48}
                    className="size-12 rounded-md border border-border bg-muted object-contain"
                  />
                ) : (
                  <span className="text-2xs text-muted-foreground">None</span>
                ),
            },
            {
              id: "column-3",
              header: "Import",
              cell: (photo) => (
                <Stack gap="tight">
                  <StateBadge
                    option={{
                      label: RUN_TARGET_STATE_LABEL[photo.targetState],
                      stage: RUN_TARGET_STATE_STAGE[photo.targetState],
                    }}
                    phase="active"
                  />
                  {groupByImage.get(photo.id) ? (
                    <span className="max-w-40 truncate font-mono text-2xs text-muted-foreground">
                      {groupByImage.get(photo.id)}
                    </span>
                  ) : null}
                </Stack>
              ),
            },
            {
              id: "column-4",
              header: "Analysis",
              cell: (photo) => (
                <Stack gap="tight">
                  <Badge
                    variant={
                      photo.localAnalysisReady ? "positive" : "secondary"
                    }
                    title={
                      photo.localAnalysisReady
                        ? "Device Vision analysis received"
                        : "Optional device Vision analysis has not arrived"
                    }
                  >
                    {photo.localAnalysisReady ? (
                      <CheckCircleIcon className="size-3" aria-hidden="true" />
                    ) : (
                      <ClockIcon className="size-3" aria-hidden="true" />
                    )}
                    Device: {photo.localAnalysisReady ? "Done" : "Not received"}
                  </Badge>
                  <ProcessingBadge
                    label="Cutout"
                    state={photo.cutout}
                    reason={photo.cutoutReason}
                  />
                  <ProcessingBadge
                    label="AI description"
                    state={photo.describe}
                    reason={photo.describeReason}
                  />
                  {photo.describeReason ? (
                    <span className="max-w-56 text-2xs break-words text-destructive">
                      {photo.describeReason}
                    </span>
                  ) : null}
                </Stack>
              ),
            },
            {
              id: "column-5",
              header: "Description",
              cellClassName: "max-w-96 whitespace-normal",
              cell: (photo) => {
                const snippet =
                  photo.description ??
                  photo.recognizedText?.split("\n")[0] ??
                  null;
                return snippet ? (
                  <p
                    className="line-clamp-2 text-xs text-muted-foreground"
                    title={snippet}
                  >
                    <ShortcodeProse>{snippet}</ShortcodeProse>
                  </p>
                ) : (
                  <span className="text-2xs text-muted-foreground">
                    Not described yet
                  </span>
                );
              },
            },
          ]}
        />
      </Panel>
    </Section>
  );
}
