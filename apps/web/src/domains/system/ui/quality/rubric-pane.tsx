import {
  type DataCheck,
  dataCheckLabel,
  dataCheckMessage,
  dataCheckPresentation,
  dataChecksByEntity,
  dataCheckTier,
  dataCheckWeight,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import type {
  QualityRubric,
  QualityRuleSegment,
} from "@cubby/schemas/quality-rubric";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { Fragment } from "react";

import { CheckOutcome } from "~/entity/display/check-outcome";
import {
  entityPluralLabel,
  EntityIcon,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { entityListHref } from "~/entity/entity-list-href";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { isPickerEntity, Picker as RecordPicker } from "~/entity/picker/picker";
import { referenceEntitySearch } from "~/entity/picker/reference-entity-search";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatCount, formatPercent } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import type { PickerEntity } from "~/ui/forms/combobox-types";
import { Picker } from "~/ui/forms/picker";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { CodeLink, MONO, NUM_HEAD, type QualityData } from "./shared";

type Breakdown = NonNullable<QualityRubric["record"]>;
type CheckCounts =
  | QualityData["entityScorecard"][number]["checkCounts"]
  | undefined;
type RubricCheck = QualityRubric["rules"][number] & {
  key: DataCheck;
  /** The record's result; absent when the check does not apply to it. */
  result?: Breakdown["checks"][number];
};
type RubricRow =
  | { tier: (typeof TIERS)[number] }
  | { tier?: undefined; check: RubricCheck };

const TIERS = [
  {
    key: "essential",
    title: "Essential",
    note: "3 points each; halves the score while open",
  },
  { key: "core", title: "Core", note: "2 points each" },
  { key: "polish", title: "Polish", note: "1 point each" },
  {
    key: null,
    title: "Gates",
    note: "No points; an open one marks the record as a defect",
  },
] as const;

const byLabel = scoredEntities.toSorted((a, b) =>
  entityPluralLabel(a).localeCompare(entityPluralLabel(b)),
);

function TypeNav({
  entity,
  onChange,
}: {
  entity: ScoredEntity;
  onChange: (entity: ScoredEntity) => void;
}) {
  return (
    <>
      <nav aria-label="Record types" className="max-lg:hidden">
        <ul className="grid">
          {byLabel.map((type) => (
            <li key={type}>
              <Link
                to="/system/quality"
                search={{ view: "rubric", entity: type }}
                aria-current={type === entity ? "page" : undefined}
                title={entityPluralLabel(type)}
                className={cn(
                  "flex items-center gap-2 rounded-control px-2 py-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  type === entity ? "bg-fill-2 font-medium" : "hover:bg-fill-1",
                )}
              >
                <EntityIcon
                  entity={type}
                  className="size-4 text-muted-foreground"
                />
                <span className="min-w-0 flex-1 truncate">
                  {entityPluralLabel(type)}
                </span>
                <span className={cn(MONO, "text-xs text-muted-foreground")}>
                  {dataChecksByEntity[type].options.length}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <Picker
        className="w-full lg:hidden"
        label="Record type"
        options={byLabel.map((type) => ({
          value: type,
          label: entityPluralLabel(type),
        }))}
        value={entity}
        onValueChange={(value) => {
          const next = scoredEntities.find((type) => type === value);
          if (next) onChange(next);
        }}
      />
    </>
  );
}

function RecordField({
  entity,
  SearchProvider,
  record,
  onChange,
}: {
  entity: PickerEntity;
  SearchProvider: ReturnType<typeof referenceEntitySearch>;
  record: string | undefined;
  onChange: (record: string | undefined) => void;
}) {
  return (
    <SearchProvider>
      {({ onCreateNew: _onCreateNew, ...search }) => (
        <RecordPicker
          {...search}
          entity={entity}
          label="Check a record"
          placeholder="Check a record"
          clearable
          className="w-full max-sm:my-2 sm:w-72"
          value={record ? { id: record, name: record } : null}
          setValue={(item) => onChange(item?.id)}
        />
      )}
    </SearchProvider>
  );
}

/** One side of a rule, printed from the condition the server evaluates. */
function Rule({
  label,
  segments,
}: {
  label: string;
  segments: readonly QualityRuleSegment[];
}) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">
        {segments.map((segment, index) => {
          // Printed with the fact it opens, so a line never ends on a bracket.
          if (segment.text === "(") return null;
          const before = segments.slice(0, index);
          const opening =
            before.length -
            1 -
            before.findLastIndex(({ text }) => text !== "(");
          const [first, ...rest] = segment.text.split(" ");
          return (
            // The server prints segments in a fixed order.
            // eslint-disable-next-line react/no-array-index-key
            <Fragment key={index}>
              {index > opening && segment.text !== ")" ? " " : null}
              <span
                className={cn(
                  (segment.kind === "join" || segment.holds === false) &&
                    "text-muted-foreground",
                )}
              >
                <span className="whitespace-nowrap">
                  {"(".repeat(opening)}
                  {segment.holds === null ? null : segment.holds ? (
                    <CheckIcon
                      aria-label="True:"
                      className="mr-0.5 inline size-3 text-positive"
                    />
                  ) : (
                    <CloseIcon
                      aria-label="False:"
                      className="mr-0.5 inline size-3"
                    />
                  )}
                  {first}
                </span>
                {rest.length > 0 ? ` ${rest.join(" ")}` : null}
              </span>
            </Fragment>
          );
        })}
      </dd>
    </>
  );
}

function Requirement({ check }: { check: RubricCheck }) {
  const { result } = check;
  return (
    <div className="grid gap-1 py-1 font-normal whitespace-normal">
      <span className="font-medium text-foreground">
        {dataCheckPresentation[check.key].satisfiedLabel ??
          dataCheckLabel[check.key]}
      </span>
      {result?.state === "gap" ? (
        <span className="text-xs text-warning-ink">
          {dataCheckMessage[check.key]}
        </span>
      ) : null}
      <dl className="grid gap-x-2 gap-y-0.5 text-xs sm:grid-cols-[3.25rem_minmax(0,1fr)]">
        {check.when ? <Rule label="Applies" segments={check.when} /> : null}
        <Rule label="Passes" segments={check.pass} />
      </dl>
    </div>
  );
}

function Result({ result }: { result: RubricCheck["result"] }) {
  return result ? (
    <CheckOutcome
      state={result.state}
      label={result.stateLabel}
      defect={result.kind === "defect" && result.state === "gap"}
    />
  ) : (
    <span className="whitespace-nowrap">
      <CheckOutcome state="not_applicable" label="Does not apply" />
    </span>
  );
}

function points(check: RubricCheck, evaluated: boolean) {
  const weight = dataCheckWeight[check.key];
  if (!evaluated) return weight || "Gate";
  if (!weight || !check.result || check.result.state === "excepted") return "";
  return `${check.result.state === "satisfied" ? weight : 0}/${weight}`;
}

/** Records with this check open, linked to the list that holds them. */
function OpenCount({
  entity,
  check,
  counts,
}: {
  entity: ScoredEntity;
  check: DataCheck;
  counts: { open: number; applicable: number } | undefined;
}) {
  const queryClient = useQueryClient();
  const metadata = useQuery(entityMetadataQueryOptions(entity));
  if (!counts || counts.applicable === 0)
    return <span className="text-muted-foreground">—</span>;
  const open = formatCount(counts.open);
  return (
    <span title={`${open} of ${formatCount(counts.applicable)} records`}>
      {counts.open > 0 && metadata.data && isBrowserRoutedEntity(entity) ? (
        <Link
          className="text-link hover:underline"
          to={entityListHref(queryClient, entity, {
            filters: [{ id: "dataGaps", value: [check] }],
          })}
        >
          {open}
        </Link>
      ) : (
        open
      )}
      <span className="ml-2 inline-block w-9 text-muted-foreground">
        {formatPercent(counts.open / counts.applicable)}
      </span>
    </span>
  );
}

function ScoreLine({
  breakdown,
  code,
  notApplicable,
}: {
  breakdown: Breakdown;
  code: string;
  notApplicable: number;
}) {
  const defects = breakdown.checks.filter(
    (check) => check.kind === "defect" && check.state === "gap",
  ).length;
  const facts = [
    breakdown.expectedWeight > 0
      ? `${breakdown.satisfiedWeight} of ${countLabel(breakdown.expectedWeight, "point")}${breakdown.scoreHalved ? ", halved by an open essential check" : ""}`
      : null,
    breakdown.exempt > 0 ? `${breakdown.exempt} exempt` : null,
    defects > 0 ? countLabel(defects, "open gate") : null,
    notApplicable > 0
      ? `${countLabel(notApplicable, "check")} ${notApplicable === 1 ? "does" : "do"} not apply`
      : null,
  ].filter(Boolean);
  return (
    <div
      aria-live="polite"
      className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm"
    >
      <strong className="font-mono text-2xl font-normal text-foreground-strong tabular-nums">
        {breakdown.score === null ? "Not scored" : `${breakdown.score}/100`}
      </strong>
      <CodeLink code={code} />
      <span className="text-muted-foreground">{facts.join(" · ")}</span>
    </div>
  );
}

function rubricRows({ rules, record }: QualityRubric, entity: ScoredEntity) {
  const keys = dataChecksByEntity[entity].options;
  const checks = rules.flatMap((rule): RubricCheck[] => {
    const key = keys.find((candidate) => candidate === rule.key);
    return key
      ? [
          {
            ...rule,
            key,
            result: record?.checks.find((check) => check.check === key),
          },
        ]
      : [];
  });
  return TIERS.flatMap((tier): RubricRow[] => {
    const members = checks.filter(
      (check) => (dataCheckTier[check.key] ?? null) === tier.key,
    );
    return members.length > 0
      ? [{ tier }, ...members.map((check) => ({ check }))]
      : [];
  });
}

function RubricTable({
  entity,
  rubric,
  counts,
}: {
  entity: ScoredEntity;
  rubric: QualityRubric;
  counts: CheckCounts;
}) {
  const evaluated = rubric.record !== null;
  const columnCount = 2 + (evaluated ? 1 : 0) + (counts ? 1 : 0);
  return (
    <StaticTable<RubricRow>
      aria-label={`${entityPluralLabel(entity)} quality checks`}
      rows={rubricRows(rubric, entity)}
      rowKey={(row) => (row.tier ? row.tier.title : row.check.key)}
      rowClassName={(row) =>
        row.tier
          ? "bg-well hover:bg-well"
          : evaluated && !row.check.result
            ? "opacity-70"
            : undefined
      }
      cellClassName="align-top"
      columns={[
        {
          id: "requirement",
          header: "Requirement",
          rowHeader: true,
          cellProps: (row) =>
            row.tier ? { colSpan: columnCount, className: "align-middle" } : {},
          cell: (row) =>
            row.tier ? (
              <span className="text-xs whitespace-normal">
                {row.tier.title}
                <span className="font-normal text-muted-foreground">
                  {" · "}
                  {row.tier.note}
                </span>
              </span>
            ) : (
              <Requirement check={row.check} />
            ),
        },
        {
          id: "result",
          header: "Result",
          hidden: !evaluated,
          cellClassName: "pt-2.5",
          cellProps: (row) => (row.tier ? null : {}),
          cell: (row) =>
            row.tier ? null : <Result result={row.check.result} />,
        },
        {
          id: "points",
          header: "Points",
          numeric: true,
          cellClassName: "pt-2.5",
          cellProps: (row) => (row.tier ? null : {}),
          cell: (row) => (row.tier ? null : points(row.check, evaluated)),
        },
        {
          id: "open",
          header: "Open on",
          hidden: !counts,
          headClassName: cn(NUM_HEAD, "max-sm:hidden"),
          cellClassName: "pt-2.5 text-right whitespace-nowrap max-sm:hidden",
          numeric: true,
          cellProps: (row) => (row.tier ? null : {}),
          cell: (row) =>
            row.tier ? null : (
              <OpenCount
                entity={entity}
                check={row.check.key}
                counts={counts?.[row.check.key]}
              />
            ),
        },
      ]}
    />
  );
}

/**
 * Every quality check of a record type as the server evaluates it, and, with a
 * record, that record's live result against each one.
 */
export function RubricPane({
  entity = "product",
  record,
  scorecard,
}: {
  entity?: ScoredEntity;
  record?: string;
  /** The retained snapshot's counts; the rubric itself never waits on them. */
  scorecard?: QualityData["entityScorecard"];
}) {
  const navigate = useNavigate();
  const show = (selection: { entity: ScoredEntity; record?: string }) =>
    void navigate({
      to: "/system/quality",
      search: { view: "rubric", ...selection },
    });
  const rubric = useQuery({
    ...observability.qualityRubric.queryOptions({ entity, record }),
    // Keep the rules on screen while another record of the type loads, without
    // showing the prior record's evaluation or fact truth marks.
    placeholderData: (previous) =>
      previous?.rules.length &&
      previous.rules.every((rule) =>
        dataChecksByEntity[entity].options.some((key) => key === rule.key),
      )
        ? {
            ...previous,
            record: null,
            rules: previous.rules.map((rule) => ({
              ...rule,
              when:
                rule.when?.map((segment) => ({ ...segment, holds: null })) ??
                null,
              pass: rule.pass.map((segment) => ({ ...segment, holds: null })),
            })),
          }
        : undefined,
  });
  const breakdown = rubric.data?.record;
  return (
    <div className="grid gap-4 lg:grid-cols-[13rem_minmax(0,1fr)] lg:gap-6">
      <TypeNav entity={entity} onChange={(next) => show({ entity: next })} />
      <Section
        headingAs="h2"
        title={entityPluralLabel(entity)}
        count={dataChecksByEntity[entity].options.length}
        caption="Each rule is printed from the condition Cubby evaluates."
        actions={
          isPickerEntity(entity) ? (
            <RecordField
              key={entity}
              entity={entity}
              SearchProvider={referenceEntitySearch(entity, {
                allowGroupOnly: true,
              })}
              record={record}
              onChange={(next) => show({ entity, record: next })}
            />
          ) : undefined
        }
      >
        {rubric.isError ? (
          <QueryError query={rubric} title="quality checks" />
        ) : !rubric.data ? (
          <Stack gap="xs" aria-busy="true" aria-label="Loading quality checks">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-2/3" />
          </Stack>
        ) : (
          <Stack gap="sm" aria-busy={rubric.isPlaceholderData || undefined}>
            {record && !rubric.isPlaceholderData ? (
              breakdown ? (
                <ScoreLine
                  breakdown={breakdown}
                  code={record}
                  notApplicable={
                    rubric.data.rules.length - breakdown.checks.length
                  }
                />
              ) : (
                <output className="text-sm text-warning-ink">
                  That record is not in this list. Choose another to check it.
                </output>
              )
            ) : null}
            <RubricTable
              entity={entity}
              rubric={rubric.data}
              counts={
                scorecard?.find((row) => row.entityType === entity)?.checkCounts
              }
            />
          </Stack>
        )}
      </Section>
    </div>
  );
}
