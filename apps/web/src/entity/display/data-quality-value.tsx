import { dataQuality, scoredEntities } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import {
  fieldValueOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import pluralize from "pluralize";
import type { ReactElement } from "react";
import { z } from "zod";

import { WhyValue } from "~/entity/fields/explanation/why-value";
import { dataQualityStatusLabel } from "~/lib/data-quality-options";
import { useDenseCell } from "~/ui/data-ink/stacked-value";
import { useTightCell } from "~/ui/data-ink/table/cell-fit";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { FailureIcon } from "~/ui/icons/failure.gen";
import { NotStartedIcon } from "~/ui/icons/not-started.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { VerifiedIcon } from "~/ui/icons/verified.gen";
import { SegmentedScoreBar } from "~/ui/machinery/score-contribution";
import { FieldValueMark } from "~/ui/machinery/value-mark";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import type { GlanceQuality } from "./quality-glance";
import { segmentsFromQuality } from "./quality-segments";

function QualityTip({
  enabled,
  content,
  children,
}: {
  enabled: boolean;
  content: string;
  children: ReactElement;
}) {
  return enabled ? (
    <LazyTooltip content={content}>{children}</LazyTooltip>
  ) : (
    children
  );
}

/** The number carries the status by itself in a tight table. */
function scoreTone(quality: GlanceQuality) {
  if (quality.status === "defect") return "text-destructive";
  if (quality.halved || (quality.score != null && quality.score < 60))
    return "text-urgency";
  if (quality.status === "needs_data") return "text-warning-ink";
  if (quality.status === "complete_with_exceptions")
    return "text-muted-foreground";
  return quality.status === "complete" ? "text-positive" : "text-foreground";
}

/**
 * Quality reads as a compact icon in dense cells and cards (with a gap count
 * only when items are missing or broken), keeping the full status in a tooltip
 * and screen-reader label. Detail views keep the readable status text.
 */
export function DataQualityValue({
  quality,
  scored = true,
  compact,
  tooltip = true,
}: {
  quality?: GlanceQuality;
  scored?: boolean;
  /** Force compact icon-only presentation outside a table cell (e.g. shelf cards). */
  compact?: boolean;
  /** Off when the host shows its own peek; the spoken label stays. */
  tooltip?: boolean;
}) {
  const dense = useDenseCell(compact);
  const tight = useTightCell();
  if (!quality)
    return (
      <span
        className="text-muted-foreground/60"
        title={scored ? "Quality unavailable" : "Quality not assessed"}
        aria-label={scored ? "Quality unavailable" : "Quality not assessed"}
      >
        —
      </span>
    );
  const label = dataQualityStatusLabel(quality.status);
  if (
    quality.passed !== undefined &&
    (quality.score != null || quality.exempt)
  ) {
    const summary =
      quality.score == null
        ? "All exempt"
        : `${quality.score}/100 · ${quality.passed} of ${quality.passed + quality.missing}`;
    const description = [
      summary,
      quality.halved && "halved by essential check",
      quality.exempt && `${quality.exempt} exempt`,
      label,
    ]
      .filter(Boolean)
      .join(" · ");
    const defect = quality.status === "defect";
    const halved = quality.halved === true;
    const warning = quality.status === "needs_data";
    const exemptCapped = quality.status === "complete_with_exceptions";
    const segments =
      quality.gaps && quality.exceptions
        ? segmentsFromQuality({
            passed: quality.passed,
            earnedWeight: quality.earnedWeight,
            gaps: quality.gaps,
            exceptions: quality.exceptions,
          })
        : null;
    const Icon = defect
      ? FailureIcon
      : warning
        ? ErrorIcon
        : quality.exempt
          ? VerifiedIcon
          : SuccessIcon;
    return (
      <QualityTip enabled={tooltip} content={description}>
        <span
          data-quality-status={quality.status}
          // The number alone: its tone still says a check failed.
          data-tight-form={tight ? "" : undefined}
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5 text-xs tabular-nums",
            defect
              ? "text-destructive"
              : halved
                ? "text-urgency"
                : warning
                  ? "text-warning-ink"
                  : "text-muted-foreground",
          )}
        >
          {!segments && !tight ? (
            <Icon aria-hidden className="size-3.5 shrink-0" />
          ) : null}
          <span
            aria-hidden
            data-quality-score-cell
            className={cn(
              "min-w-6 text-right font-mono font-medium",
              scoreTone(quality),
            )}
          >
            {quality.score != null ? quality.score : "—"}
          </span>
          {segments && !tight ? (
            <span aria-hidden className="inline-flex w-14 shrink-0">
              <SegmentedScoreBar
                variant="mini"
                segments={segments}
                label={description}
              />
            </span>
          ) : null}
          {tight ? null : defect ? (
            <span
              aria-hidden
              className="rounded-chip bg-destructive-surface px-1 py-0.5 text-2xs leading-none font-medium text-destructive"
            >
              Problem
            </span>
          ) : halved ? (
            <span
              aria-hidden
              className="rounded-chip bg-urgency-surface px-1 py-0.5 font-mono text-2xs leading-none font-medium text-urgency"
            >
              ×½
            </span>
          ) : exemptCapped ? (
            <span
              aria-hidden
              className="rounded-chip bg-well px-1 py-0.5 text-2xs leading-none font-medium text-muted-foreground"
            >
              exc
            </span>
          ) : !dense && !segments ? (
            <span aria-hidden>{summary}</span>
          ) : null}
          <span className="sr-only">{description}</span>
        </span>
      </QualityTip>
    );
  }
  if (quality.status === "not_assessed") {
    if (dense) {
      return (
        <QualityTip enabled={tooltip} content={`${label} · Not assessed yet`}>
          <span
            data-quality-status={quality.status}
            className="inline-flex items-center text-muted-foreground/60"
          >
            <NotStartedIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="sr-only">{label}</span>
          </span>
        </QualityTip>
      );
    }
    return (
      <span
        data-quality-status={quality.status}
        className="inline-flex items-center gap-1 text-xs text-muted-foreground"
        title={label}
      >
        <NotStartedIcon aria-hidden className="size-3.5 shrink-0" />
        {label}
      </span>
    );
  }
  if (quality.missing === 0) {
    const isExcepted = quality.status === "complete_with_exceptions";
    // Some reads carry the status without its gap count.
    const [Icon, tone] =
      quality.status === "defect"
        ? [FailureIcon, "text-destructive"]
        : quality.status === "needs_data"
          ? [ErrorIcon, "text-warning-ink"]
          : isExcepted
            ? [VerifiedIcon, "text-muted-foreground"]
            : [SuccessIcon, "text-positive/85"];
    if (dense) {
      return (
        <QualityTip enabled={tooltip} content={label}>
          <span
            data-quality-status={quality.status}
            className={cn("inline-flex items-center", tone)}
          >
            <Icon aria-hidden className="size-3.5 shrink-0" />
            <span className="sr-only">{label}</span>
          </span>
        </QualityTip>
      );
    }
    return (
      <span
        data-quality-status={quality.status}
        className={cn("inline-flex items-center gap-1", tone)}
        title={label}
      >
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span className="text-muted-foreground">{label}</span>
      </span>
    );
  }
  const isDefect = quality.status === "defect";
  const Icon = isDefect ? FailureIcon : ErrorIcon;
  const detailText = `${label} · ${countLabel(quality.missing, isDefect ? "issue" : "gap")}`;
  return (
    <QualityTip enabled={tooltip} content={detailText}>
      <span
        data-quality-status={quality.status}
        className={cn(
          "inline-flex items-center gap-1 font-mono text-xs tabular-nums",
          isDefect ? "text-destructive" : "text-warning-ink",
        )}
      >
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span>{quality.missing}</span>
        {dense ? null : (
          <span className="font-sans">
            {pluralize(isDefect ? "issue" : "gap", quality.missing)}
          </span>
        )}
        <span className="sr-only">, {label}</span>
      </span>
    </QualityTip>
  );
}

/** Card and specialist lists share the value and lazy explanation.
 * Missing-result marks never hide the explanation trigger. */
export function EntityQualityFact({
  entity,
  id,
  envelope,
  compact,
}: {
  entity: Entity;
  id: string;
  envelope?: ReadableFieldEnvelope;
  /** Icon only, for a row whose column already names the fact. */
  compact?: boolean;
}) {
  const quality = envelope
    ? dataQuality.safeParse(fieldValueOf(envelope)).data
    : undefined;
  return (
    <div className="flex items-center gap-1.5 text-xs">
      <FieldValueMark envelope={envelope}>
        <DataQualityValue
          quality={quality}
          compact={compact}
          scored={z.enum(scoredEntities).safeParse(entity).success}
        />
      </FieldValueMark>
      <WhyValue
        entity={entity}
        id={id}
        field="dataQuality"
        label="Data quality"
        surface="list"
        resolution={envelope}
      />
    </div>
  );
}
