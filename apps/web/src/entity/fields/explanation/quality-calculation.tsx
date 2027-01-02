import {
  dataCheck,
  dataCheckEssential,
  dataCheckPresentation,
} from "@cubby/schemas/data-quality";
import { displayImagesField } from "@cubby/schemas/display-images";
import type { Entity } from "@cubby/schemas/entity";
import { FIELD_STALE_LABEL } from "@cubby/schemas/field-envelope-presentation";
import type {
  FieldExplanationOutput,
  QualityCheckValue,
} from "@cubby/schemas/field-explanation";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { Suspense, useState, type ReactNode } from "react";

import { CheckOutcome } from "~/entity/display/check-outcome";
import {
  contributionOf,
  type ExplainedCheck,
  segmentsFromBreakdown,
} from "~/entity/display/quality-segments";
import { ExceptionControls } from "~/entity/fields/field-explanation-exception";
import { useEntityMetadata } from "~/entity/metadata";
import { useEntityWebPlugin } from "~/entity/plugin-registry";
import { dataQualityStatusLabel } from "~/lib/data-quality-options";
import { DateDisplay } from "~/ui/data-ink/date-display";
import {
  ContributionLedger,
  ContributionRow,
  SegmentedScoreBar,
} from "~/ui/machinery/score-contribution";
import { Button } from "~/ui/primitives/button";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { NoneValue } from "~/ui/primitives/none-value";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { DecisionValue } from "./decision-chain";
import {
  ExplanationEntityLink,
  ReadableExplanationValue,
} from "./explanation-primitives";
import { ValueSource } from "./value-source";

type Breakdown = NonNullable<FieldExplanationOutput["qualityBreakdown"]>;

const LEDGER_HEADINGS = ["Check", "Current value", "Source", "Points"] as const;

/** Rows share the panel's hairlines instead of sitting in their own box. */
const FLUSH_LEDGER = "rounded-none border-x-0 bg-transparent";

/** Structured values summarize in the row; the open row shows them in full. */
const isStructured = (value: QualityCheckValue["value"]) =>
  value !== null && typeof value === "object";

function CheckValueSummary({
  entity,
  read,
}: {
  entity: Entity;
  read: QualityCheckValue;
}) {
  const { value } = read;
  if (read.references.length > 0)
    return (
      <span className="flex flex-wrap gap-x-1.5">
        {read.references.slice(0, 3).map((reference) => (
          <ExplanationEntityLink
            key={reference.entityId}
            entity={reference.entityKind}
            id={reference.entityId}
            name={reference.name}
          />
        ))}
        {read.references.length > 3
          ? `+${read.references.length - 3} more`
          : null}
      </span>
    );
  const images =
    read.field === "displayImages"
      ? displayImagesField.safeParse(value).data
      : undefined;
  if (images?.length)
    return (
      <span className="inline-flex items-center gap-1.5">
        <img
          src={images[0]?.url}
          alt=""
          loading="lazy"
          className="size-5 shrink-0 rounded-chip object-cover"
        />
        {countLabel(images.length, "image")}
      </span>
    );
  if (value === null || (Array.isArray(value) && value.length === 0))
    return <NoneValue />;
  if (Array.isArray(value)) {
    const scalars = value.every((item) => !isStructured(item));
    return scalars ? (
      <span className="line-clamp-2 break-words">{value.join(", ")}</span>
    ) : (
      countLabel(value.length, "entry")
    );
  }
  if (isStructured(value)) return "Recorded";
  return (
    <span className="line-clamp-2 break-words">
      <DecisionValue entity={entity} field={read.field} value={value} />
    </span>
  );
}

/**
 * How the score was reached: every check with the value it reads now, where
 * that value came from and the points it earns. Open gaps lead. The score can
 * be a cached publication, so the values are labelled as current beside it.
 */
export function QualityCalculation({
  entity,
  entityId,
  anchorFor,
  onClose,
  focusCheck,
  breakdown,
  currentControls,
  currentValues,
  envelope,
  evaluatedAt,
  revision,
  renderFieldWhy,
}: {
  entity: Entity;
  entityId: string;
  anchorFor?: (key: string) => string | undefined;
  onClose?: () => void;
  focusCheck?: string;
  breakdown: Breakdown;
  currentControls?: readonly ExplainedCheck[];
  currentValues?: readonly QualityCheckValue[];
  envelope: FieldExplanationOutput["envelope"];
  evaluatedAt: string;
  revision: number;
  renderFieldWhy: (props: {
    entity: Entity;
    id: string;
    field: string;
    label: string;
    trigger: ReactNode;
  }) => ReactNode;
}) {
  const [filter, setFilter] = useState<"all" | ExplainedCheck["state"]>("all");
  const metadata = useEntityMetadata(entity);
  const plugin = useEntityWebPlugin(entity);
  const {
    score,
    passed,
    missing,
    exempt,
    checks,
    expectedWeight,
    satisfiedWeight,
    scoreHalved,
    scoreCap,
  } = breakdown;
  const counted = passed + missing;
  const totalWeight = expectedWeight > 0 ? expectedWeight : counted;
  const earnedWeight = expectedWeight > 0 ? satisfiedWeight : passed;
  const rawPct =
    totalWeight > 0 ? Math.round((100 * earnedWeight) / totalWeight) : null;
  const tierRank = (check: ExplainedCheck) =>
    check.weight === 3
      ? 0
      : check.weight === 2
        ? 1
        : check.weight === 1
          ? 2
          : 3;
  const rank = (check: ExplainedCheck) =>
    check.check === focusCheck
      ? -1
      : tierRank(check) * 10 +
        (check.state === "gap"
          ? check.kind === "defect"
            ? 0
            : 1
          : check.state === "excepted"
            ? 2
            : 3);
  const ordered = checks.toSorted((a, b) => rank(a) - rank(b));
  const assessed = ordered.filter((check) => check.weight > 0);
  const essentialGaps = assessed.filter((check) => {
    if (check.state !== "gap") return false;
    if (check.tier === "essential" || check.weight === 3) return true;
    const parsedCheck = dataCheck.safeParse(check.check);
    return parsedCheck.success && dataCheckEssential[parsedCheck.data];
  });
  const defects = ordered.filter((check) => check.weight === 0);
  const openDefects = defects.filter((check) => check.state === "gap");
  const visible = assessed.filter(
    (check) => filter === "all" || check.state === filter,
  );
  const tierGroups = [
    {
      key: "essential",
      title: "Essential · 3× weight · halves score if open",
      items: visible.filter(
        (check) => check.tier === "essential" || check.weight === 3,
      ),
    },
    {
      key: "core",
      title: "Core · 2× weight",
      items: visible.filter(
        (check) =>
          check.tier === "core" || (check.tier == null && check.weight === 2),
      ),
    },
    {
      key: "polish",
      title: "Polish · 1× weight",
      items: visible.filter(
        (check) =>
          check.tier === "polish" || (check.tier == null && check.weight === 1),
      ),
    },
  ].filter((group) => group.items.length > 0);
  const [picked, setPicked] = useState<string | null>(focusCheck ?? null);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => {
    const first =
      focusCheck ?? assessed.find((check) => check.state === "gap")?.check;
    return new Set(first ? [first] : []);
  });
  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const pick = (key: string) => {
    setPicked((current) => (current === key ? null : key));
    setFilter("all");
    setOpen((current) => new Set([...current, key]));
  };
  const row = (check: ExplainedCheck) => {
    const read = currentValues?.find((value) => value.check === check.check);
    const Review =
      read?.envelope?.current.controls.kind === "editable"
        ? plugin?.reviewEditors?.[read.field]
        : undefined;
    const parsed = dataCheck.safeParse(check.check);
    const placement = parsed.success
      ? dataCheckPresentation[parsed.data].placement
      : null;
    const field =
      placement && "field" in placement
        ? metadata.fields.fields.find((item) => item.key === placement.field)
        : undefined;
    const anchor = check.state === "gap" ? anchorFor?.(check.check) : undefined;
    const controls =
      currentControls === undefined ||
      currentControls.some((current) => current.check === check.check);
    return (
      <ContributionRow
        key={check.check}
        rowKey={check.check}
        label={<span data-quality-check={check.check}>{check.label}</span>}
        sublabel={check.weight > 0 ? undefined : check.weightLabel}
        value={
          <span className="flex items-center gap-1.5">
            <CheckOutcome
              state={check.state}
              label={check.stateLabel}
              defect={check.kind === "defect"}
              iconOnly={check.state === "satisfied" && !!read}
            />
            {read && (check.state === "satisfied" || read.value !== null) ? (
              <CheckValueSummary entity={entity} read={read} />
            ) : null}
          </span>
        }
        chain={
          read?.envelope ? (
            <span className="text-muted-foreground">
              <ValueSource
                envelope={read.envelope}
                labels={field?.resolution?.labels}
              />
            </span>
          ) : undefined
        }
        contribution={contributionOf(check, breakdown)}
        highlighted={picked === check.check}
        expanded={open.has(check.check)}
        onToggle={() => toggle(check.check)}
      >
        <p className="leading-5 text-muted-foreground">
          {check.state === "gap"
            ? check.description
            : `${check.stateLabel}. ${read?.label ?? check.facet}`}
        </p>
        {read &&
        read.field !== "displayImages" &&
        read.references.length === 0 &&
        isStructured(read.value) ? (
          <div className="max-h-48 overflow-y-auto">
            <ReadableExplanationValue value={read.value} />
            {read.truncated ? (
              <p className="text-muted-foreground">
                This value is shortened here.
              </p>
            ) : null}
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-1">
          {field?.explanation && field.key !== "dataQuality"
            ? renderFieldWhy({
                entity,
                id: entityId,
                field: field.key,
                label: field.label,
                trigger: `How ${field.label.toLowerCase()} is determined`,
              })
            : null}
          {anchor ? (
            <a
              className="rounded-chip px-2 text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={`Fix ${check.label}`}
              href={`#${anchor}`}
              onClick={onClose}
            >
              Fix
            </a>
          ) : null}
          {controls ? (
            <ExceptionControls
              entityId={entityId}
              check={
                currentControls?.find(
                  (current) => current.check === check.check,
                ) ?? check
              }
              counts={breakdown}
            />
          ) : null}
        </div>
        {Review && (
          <Disclosure keepFolded summary={"Edit " + read?.label.toLowerCase()}>
            <Suspense fallback={<LoadingLine label="Loading editor…" />}>
              <Review key={entityId} id={entityId} />
            </Suspense>
          </Disclosure>
        )}
      </ContributionRow>
    );
  };
  const filters = [
    ["all", "All", assessed.length],
    ["gap", "Missing", missing],
    ["satisfied", "Present", passed],
    ["excepted", "Exempt", exempt],
  ] as const;
  const published = envelope.result.kind === "cached" ? envelope.result : null;
  const isHalved = scoreHalved === true || essentialGaps.length > 0;
  const isCappedByWaiver =
    !isHalved &&
    openDefects.length === 0 &&
    (scoreCap === 99 ||
      (breakdown.status === "complete_with_exceptions" && score === 99));
  return (
    <section className="grid gap-2.5">
      <h3 className="sr-only">Score calculation</h3>
      <div
        aria-live="polite"
        className="flex flex-wrap items-baseline gap-x-2.5 tabular-nums"
      >
        <strong
          className={cn(
            "font-mono text-2xl font-normal",
            breakdown.status === "defect"
              ? "text-destructive"
              : isHalved || (score !== null && score < 60)
                ? "text-urgency"
                : breakdown.status === "complete"
                  ? "text-positive"
                  : "text-foreground-strong",
          )}
        >
          {score === null
            ? exempt
              ? "All exempt"
              : "Not assessed"
            : `${score}/100`}
        </strong>
        <span
          className={cn(
            "text-xs font-medium",
            breakdown.status === "defect"
              ? "text-destructive"
              : isHalved
                ? "text-urgency"
                : breakdown.status === "needs_data"
                  ? "text-warning-ink"
                  : "text-muted-foreground",
          )}
        >
          {dataQualityStatusLabel(breakdown.status)}
        </span>
        {published ? (
          <span className="text-xs text-muted-foreground">
            Scored <DateDisplay timestamp={published.computedAt} />
            {published.freshness === "stale" ? ` · ${FIELD_STALE_LABEL}` : null}
          </span>
        ) : null}
      </div>
      {openDefects.length > 0 ? (
        <div
          data-quality-gate="defect"
          className="flex flex-wrap items-center justify-between gap-2 rounded-well border border-destructive/30 bg-destructive-surface px-3 py-2 text-xs text-destructive"
        >
          <span>
            Problem: {openDefects.map((check) => check.label).join(", ")}
          </span>
          <span className="font-mono font-medium">Band → Problem</span>
        </div>
      ) : isHalved && counted > 0 ? (
        <div
          data-quality-gate="halved"
          className="flex flex-wrap items-center justify-between gap-2 rounded-well border border-urgency/30 bg-urgency-surface px-3 py-2 text-xs text-urgency"
        >
          <span>
            Essential check open:{" "}
            {essentialGaps.map((check) => check.label).join(", ")} — score
            halved
          </span>
          {rawPct !== null && score !== null ? (
            <span className="font-mono font-medium tabular-nums">
              {rawPct} × ½ = {score}
            </span>
          ) : null}
        </div>
      ) : isCappedByWaiver ? (
        <div
          data-quality-gate="waiver-cap"
          className="flex flex-wrap items-center justify-between gap-2 rounded-well border border-border bg-well px-3 py-2 text-xs text-foreground"
        >
          <span>Capped at 99: {countLabel(exempt, "accepted exception")}</span>
          <span className="font-mono font-medium text-muted-foreground">
            Max 99
          </span>
        </div>
      ) : null}
      {counted > 0 || exempt > 0 || openDefects.length > 0 ? (
        <SegmentedScoreBar
          segments={segmentsFromBreakdown(breakdown)}
          label="Score by check"
          activeKey={picked}
          onSegmentClick={pick}
        />
      ) : null}
      <fieldset className="flex flex-wrap gap-1" aria-label="Filter checks">
        {filters.map(([state, label, count]) => (
          <Button
            key={state}
            size="xs"
            variant={filter === state ? "secondary" : "ghost"}
            aria-pressed={filter === state}
            onClick={() => setFilter(state)}
          >
            {label} {count}
          </Button>
        ))}
      </fieldset>
      {tierGroups.length > 0 ? (
        <div className="grid gap-2">
          {tierGroups.map((group) => (
            <ContributionLedger
              key={group.key}
              label={group.title}
              headings={LEDGER_HEADINGS}
              summary={
                <>
                  <span>{group.title}</span>
                  <span className="font-mono tabular-nums">
                    {
                      group.items.filter((item) => item.state === "satisfied")
                        .length
                    }
                    /{group.items.length}
                  </span>
                </>
              }
              className={FLUSH_LEDGER}
            >
              <li
                aria-hidden
                className="hidden items-center justify-between bg-well/40 px-3 py-1 text-2xs font-medium text-muted-foreground @xl/ledger:flex"
              >
                <span>{group.title}</span>
                <span className="font-mono tabular-nums">
                  {
                    group.items.filter((item) => item.state === "satisfied")
                      .length
                  }
                  /{group.items.length}
                </span>
              </li>
              {group.items.map(row)}
            </ContributionLedger>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">No checks in this view.</p>
      )}
      <div className="flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground tabular-nums">
        <span>
          {counted > 0
            ? `${passed} of ${counted} passed · ${earnedWeight}/${totalWeight} weighted pts${isHalved ? " · ×½ essential gate" : ""}`
            : breakdown.summary}
          {exempt > 0 ? ` · ${exempt} exempt` : null}
          {` · Rules v${revision}`}
        </span>
        <Link
          className="text-link hover:underline"
          to="/work"
          search={{ tab: "checklists" }}
          onClick={onClose}
        >
          See every check and rule
        </Link>
        <span>
          Values read <DateDisplay timestamp={evaluatedAt} />
        </span>
      </div>
      {defects.length > 0 ? (
        <Disclosure
          defaultOpen={
            openDefects.length > 0 ||
            defects.some((check) => check.check === focusCheck)
          }
          summary={`Problem checks · 0 pts · ${countLabel(defects.length, "gate")}${openDefects.length > 0 ? ` · ${openDefects.length} open` : " · all clean"}`}
        >
          <ContributionLedger
            label="Problem checks"
            headings={LEDGER_HEADINGS}
            className={FLUSH_LEDGER}
          >
            {defects.map(row)}
          </ContributionLedger>
        </Disclosure>
      ) : null}
    </section>
  );
}
