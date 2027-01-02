import {
  dataCheck,
  type DataCheck,
  dataCheckLabel,
  dataCheckAssessed,
  dataCheckEssential,
  dataCheckPresentation,
  dataChecksByEntity,
  type DataQuality,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { z } from "zod";

import {
  ValueSource,
  valueSourceText,
} from "~/entity/fields/explanation/value-source";
import { fieldResolutionFor } from "~/entity/fields/field-resolution";
import { compactFieldText } from "~/entity/fields/field-text";
import { peekEntityMetadata } from "~/entity/metadata";
import { dataQualityStatusLabel } from "~/lib/data-quality-options";
import { SegmentedScoreBar } from "~/ui/machinery/score-contribution";

import { CheckOutcome } from "./check-outcome";
import { segmentsFromQuality } from "./quality-segments";

export type GlanceQuality = Pick<DataQuality, "status" | "missing"> &
  Partial<
    Pick<
      DataQuality,
      | "score"
      | "passed"
      | "exempt"
      | "earnedWeight"
      | "totalWeight"
      | "halved"
      | "gaps"
      | "exceptions"
    >
  >;

const MAX_ROWS = 8;

const scoredEntity = z.enum(scoredEntities);

/** The value a check's field shows on this row; null when the row omits it. */
function rowFact(
  queryClient: QueryClient,
  entity: Entity,
  record: object | undefined,
  check: DataCheck,
) {
  const placement = dataCheckPresentation[check].placement;
  if (!record || !placement || !("field" in placement)) return null;
  const field = peekEntityMetadata(queryClient, entity)?.fields.fields.find(
    (candidate) => candidate.key === placement.field,
  );
  if (!field) return null;
  const text = compactFieldText(queryClient, entity, record, field);
  const envelope = fieldResolutionFor(record, field.key);
  return text === null && !envelope
    ? null
    : { label: field.label, text, envelope };
}

/**
 * A record's score from what its row already carries: no request. Open gaps
 * and exemptions lead; values the row also holds follow, without a claim
 * about the checks that read them.
 */
export function QualityGlance({
  entity,
  quality,
  record,
  hint,
}: {
  entity: Entity;
  quality: GlanceQuality;
  record?: object;
  hint?: string;
}) {
  const queryClient = useQueryClient();
  const {
    passed = 0,
    missing,
    exempt = 0,
    earnedWeight,
    totalWeight,
    halved,
    gaps = [],
    exceptions = [],
  } = quality;
  const counted = passed + missing;
  const scoreHalved =
    halved === true ||
    gaps.some((gap) => {
      const parsed = dataCheck.safeParse(gap.check);
      return (
        parsed.success &&
        dataCheckAssessed[parsed.data] &&
        dataCheckEssential[parsed.data]
      );
    });
  const flagged = new Map<
    DataCheck,
    { label: string; state: "Missing" | "Problem" | "Exempt" }
  >();
  for (const gap of gaps) {
    const check = dataCheck.safeParse(gap.check);
    if (!check.success) continue;
    flagged.set(check.data, {
      label: dataCheckLabel[check.data],
      state: gap.kind === "defect" ? "Problem" : "Missing",
    });
  }
  for (const exception of exceptions) {
    const check = dataCheck.safeParse(exception.check);
    if (exception.state !== "active" || !check.success) continue;
    flagged.set(check.data, {
      label: dataCheckLabel[check.data],
      state: "Exempt",
    });
  }
  const shown = [...flagged]
    .sort(
      ([a], [b]) => Number(dataCheckAssessed[b]) - Number(dataCheckAssessed[a]),
    )
    .slice(0, MAX_ROWS)
    .map(([check, row]) => ({
      check,
      ...row,
      fact: rowFact(queryClient, entity, record, check),
    }));
  const scored = scoredEntity.safeParse(entity);
  const seenFields = new Set(shown.map((row) => row.fact?.label));
  const others = scored.success
    ? dataChecksByEntity[scored.data].options.flatMap((check) => {
        if (flagged.has(check)) return [];
        const fact = rowFact(queryClient, entity, record, check);
        if (!fact?.text || seenFields.has(fact.label)) return [];
        seenFields.add(fact.label);
        return [{ check, ...fact, text: fact.text }];
      })
    : [];
  return (
    <div data-quality-glance="" className="grid gap-2 text-xs tabular-nums">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <strong className="font-mono text-lg leading-6 font-normal text-foreground-strong">
          {quality.score == null
            ? exempt
              ? "All exempt"
              : "Not assessed"
            : `${quality.score}/100`}
        </strong>
        <span
          className={cn(
            "font-medium",
            quality.status === "defect"
              ? "text-destructive"
              : quality.status === "needs_data"
                ? "text-warning-ink"
                : "text-muted-foreground",
          )}
        >
          {dataQualityStatusLabel(quality.status)}
        </span>
        {counted > 0 ? (
          <span className="text-muted-foreground">
            {passed} of {counted} passed
            {totalWeight != null && earnedWeight != null
              ? ` · ${earnedWeight}/${totalWeight} wt`
              : null}
            {scoreHalved ? " · halved while essential check is open" : null}
          </span>
        ) : null}
      </div>
      <SegmentedScoreBar
        segments={segmentsFromQuality({
          passed,
          earnedWeight,
          gaps,
          exceptions,
        })}
        label="Score by check"
      />
      {shown.length > 0 ? (
        <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] divide-y divide-border border-y border-border">
          {shown.map(({ check, label, state, fact }) => (
            <div
              key={check}
              className="col-span-2 grid grid-cols-subgrid gap-x-3 py-1"
            >
              <dt className="truncate text-foreground" title={label}>
                {label}
              </dt>
              <dd className="min-w-0">
                <CheckOutcome
                  state={state === "Exempt" ? "excepted" : "gap"}
                  label={state}
                  defect={state === "Problem"}
                />
                {!dataCheckAssessed[check] && (
                  <span className="text-muted-foreground">
                    {" "}
                    · Outside score
                  </span>
                )}
                {fact?.text ? (
                  <span className="text-foreground"> · {fact.text}</span>
                ) : null}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {flagged.size > MAX_ROWS ? (
        <p className="text-muted-foreground">
          {flagged.size - MAX_ROWS} more in the inspector
        </p>
      ) : null}
      {others.length > 0 && shown.length < MAX_ROWS ? (
        <QualityRowFactsList facts={others.slice(0, MAX_ROWS - shown.length)} />
      ) : null}
      {hint ? <p className="text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function QualityRowFactsList({
  facts,
}: {
  facts: readonly {
    check: DataCheck;
    label: string;
    text: string;
    envelope: Parameters<typeof valueSourceText>[0];
  }[];
}) {
  return (
    <div className="grid gap-1">
      <p className="text-muted-foreground">On this row</p>
      <dl className="grid grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)_minmax(0,0.9fr)] gap-x-3 gap-y-0.5">
        {facts.map((fact) => (
          <div key={fact.check} className="contents">
            <dt className="truncate text-muted-foreground" title={fact.label}>
              {fact.label}
            </dt>
            <dd className="truncate text-foreground" title={fact.text}>
              {fact.text}
            </dd>
            <dd
              className="truncate text-muted-foreground"
              title={valueSourceText(fact.envelope) ?? undefined}
            >
              <ValueSource envelope={fact.envelope} plain />
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
