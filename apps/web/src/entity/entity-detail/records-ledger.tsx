import type {
  ReportCommand,
  ReportRecordRow,
  ReportTime,
} from "@cubby/schemas/entity-report";
import { cn } from "cn";
import { type ReactNode, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EventSources } from "~/entity/components/event-sources";
import { FilterRefLink } from "~/entity/components/ref-link/leaf";
import {
  ReportRefLink,
  routedEntity,
} from "~/entity/components/report-ref-link";
import { entities } from "~/entity/entities";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import {
  formatCalendarDay,
  formatLocalWallTime,
  localWallTimeDay,
} from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { householdLocalDate } from "~/lib/household-date";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { Image } from "~/ui/domain/image";
import {
  RecordDetail,
  RecordDot,
  type RecordDotEmphasis,
  RecordGroup,
  RecordHeading,
  RecordList,
  RecordRow,
} from "~/ui/domain/record-list";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { LazyTooltip } from "~/ui/primitives/tooltip";

/** Cloudflare mark from Simple Icons (CC0), rendered in the control's ink. */
function CloudflareIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M16.5088 16.8447c.1475-.5068.0908-.9707-.1553-1.3154-.2246-.3164-.6045-.499-1.0615-.5205l-8.6592-.1123a.1559.1559 0 0 1-.1333-.0713c-.0283-.042-.0351-.0986-.021-.1553.0278-.084.1123-.1484.2036-.1562l8.7359-.1123c1.0351-.0489 2.1601-.8868 2.5537-1.9136l.499-1.3013c.0215-.0561.0293-.1128.0147-.168-.5625-2.5463-2.835-4.4453-5.5499-4.4453-2.5039 0-4.6284 1.6177-5.3876 3.8614-.4927-.3658-1.1187-.5625-1.794-.499-1.2026.119-2.1665 1.083-2.2861 2.2856-.0283.31-.0069.6128.0635.894C1.5683 13.171 0 14.7754 0 16.752c0 .1748.0142.3515.0352.5273.0141.083.0844.1475.1689.1475h15.9814c.0909 0 .1758-.0645.2032-.1553l.12-.4268zm2.7568-5.5634c-.0771 0-.1611 0-.2383.0112-.0566 0-.1054.0415-.127.0976l-.3378 1.1744c-.1475.5068-.0918.9707.1543 1.3164.2256.3164.6055.498 1.0625.5195l1.8437.1133c.0557 0 .1055.0263.1329.0703.0283.043.0351.1074.0214.1562-.0283.084-.1132.1485-.204.1553l-1.921.1123c-1.041.0488-2.1582.8867-2.5527 1.914l-.1406.3585c-.0283.0713.0215.1416.0986.1416h6.5977c.0771 0 .1474-.0489.169-.126.1122-.4082.1757-.837.1757-1.2803 0-2.6025-2.125-4.727-4.7344-4.727" />
    </svg>
  );
}

import { DetailAction } from "./detail-action-bar";
import { type ChoiceAnswerState, ChoiceControl } from "./report-choices";
import { CommandButton, type ReportCommands } from "./report-commands";
import { ReportVerb } from "./report-verb";

export const TONE_TEXT = {
  positive: "text-positive",
  warning: "text-warning-ink",
  destructive: "text-destructive",
  muted: "text-muted-foreground",
} as const;

const BADGE_VARIANT = {
  positive: "positive",
  warning: "warning",
  destructive: "destructive",
  muted: "outline",
} as const;

const STATE_VARIANT = {
  done: "positive",
  running: "secondary",
  warning: "warning",
  failed: "destructive",
  skipped: "outline",
  not_reached: "outline",
} as const;

/** Stable keys for rows that may repeat (a recipe appears once per section it uses). */
const rowKeys = (rows: readonly ReportRecordRow[]) => {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    if (row.key !== undefined && row.commands !== undefined) return row.key;
    const base = `${row.entity ?? ""}:${row.id ?? ""}:${row.title}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return `${base}#${occurrence}`;
  });
};

/** The row's calendar day (`YYYY-MM-DD`) in household or local calendar space, if dated. */
export function rowCalendarDay(row: ReportRecordRow): string | null {
  if (row.time) {
    switch (row.time.kind) {
      case "instant": {
        const ms = Date.parse(row.time.value);
        return Number.isFinite(ms) ? householdLocalDate(new Date(ms)) : null;
      }
      case "date":
        return row.time.value;
      case "local":
        return localWallTimeDay(row.time.value);
      case "unknown":
        return null;
    }
  }
  if (row.at && !Number.isNaN(new Date(row.at).getTime())) {
    return householdLocalDate(new Date(row.at));
  }
  return null;
}

/** A shared household day for the records heading; null when rows span days. */
export function ledgerDay(rows: readonly ReportRecordRow[]) {
  const days = new Set(
    rows.flatMap((row) => {
      const day = rowCalendarDay(row);
      return day ? [day] : [];
    }),
  );
  return days.size === 1 ? [...days][0]! : null;
}

/** Failures and warnings wrap in full: a raw diagnostic is never clipped behind a tooltip. */
const isLoud = (row: ReportRecordRow) =>
  row.state?.kind === "failed" ||
  row.state?.kind === "warning" ||
  [
    ...(row.badges ?? []).map((badge) => badge.tone),
    ...(row.lines ?? []).map((line) => line.tone),
  ].some((tone) => tone === "destructive" || tone === "warning");

/** A whole line that is a machine code (`source_too_large`) reads as one, in mono. */
const isCode = (text: string) => /^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(text);

/**
 * The row's lines, one under another: an untoned line is its result, the rest evidence. On a wide
 * row each quiet line clips with its whole text as its tooltip; failures and warnings wrap in full.
 */
function ReportRowText({ row }: { row: ReportRecordRow }) {
  const clip = !isLoud(row);
  return (
    <span className="block min-w-0 text-xs/5 break-words">
      {(row.lines ?? []).map((line) => (
        <span
          key={`${line.tone ?? ""}:${line.text}:${line.ref?.id ?? line.url ?? ""}`}
          className={cn(
            "block",
            line.tone ? TONE_TEXT[line.tone] : "text-foreground",
            clip ? "@min-[32rem]/ledger:truncate" : "whitespace-pre-line",
          )}
          title={clip ? line.text : undefined}
        >
          {line.ref ? (
            <ReportRefLink reference={line.ref} text={line.text} />
          ) : line.url ? (
            <a href={line.url} target="_blank" rel="noreferrer">
              {line.text}
              <ExternalLinkIcon aria-hidden className="inline size-3" />
            </a>
          ) : isCode(line.text) ? (
            <code className="font-mono text-2xs">{line.text}</code>
          ) : (
            <ShortcodeProse>{line.text}</ShortcodeProse>
          )}
        </span>
      ))}
    </span>
  );
}

/** A row's title, as the chip of the record it opens, or its list link when it names no record. */
function RowTitle({
  row,
  prominent = false,
}: {
  row: ReportRecordRow;
  prominent?: boolean;
}) {
  const entity = routedEntity(row.entity);
  if (entity !== null && row.id !== null)
    return <EntityRefLink entity={entity} id={row.id} name={row.title} />;
  if (row.title === "") return null;
  const listEntity = routedEntity(row.listLink?.entity ?? null);
  if (row.entity === null && row.id === null && row.listLink && listEntity) {
    return (
      <FilterRefLink
        display="value"
        to={entities[listEntity].routes.list}
        // SAFETY: the server names the list's own URL keys.
        search={row.listLink.filters as never}
        label={row.title}
        className={cn(
          "whitespace-pre-line",
          prominent ? "font-semibold" : "font-medium",
        )}
      >
        <ShortcodeProse>{row.title}</ShortcodeProse>
      </FilterRefLink>
    );
  }
  return (
    <span
      className={cn(
        "whitespace-pre-line",
        prominent ? "font-semibold text-foreground" : "font-medium",
      )}
    >
      <ShortcodeProse>{row.title}</ShortcodeProse>
    </span>
  );
}

/** Render precision without converting a local wall time or calendar day to an instant. */
export function ReportTimeDisplay({
  time,
  clockOnly = false,
}: {
  time: ReportTime;
  /** Omit the calendar date when the surrounding group heading already prints it. */
  clockOnly?: boolean;
}) {
  // oxlint-disable-next-line react/purity -- server and pre-subscription fallback until the shared display clock ticks
  const now = useDisplayNow() ?? Date.now();
  const currentYear = householdLocalDate(new Date(now)).slice(0, 4);
  switch (time.kind) {
    case "instant":
      return (
        <DateDisplay
          timestamp={time.value}
          stacked={false}
          clock={clockOnly ? "time" : "day"}
        />
      );
    case "date": {
      const sameYear = time.value.startsWith(currentYear);
      const label = clockOnly
        ? "Date only"
        : formatCalendarDay(time.value, sameYear ? "monthDay" : "dateShort");
      return (
        <LazyTooltip
          content={
            <>
              <p>{formatCalendarDay(time.value, "dateShort")}</p>
              <p className="opacity-70">Date only (no clock time reported)</p>
            </>
          }
        >
          <span className="cursor-default tabular-nums">{label}</span>
        </LazyTooltip>
      );
    }
    case "local": {
      const formatted = formatLocalWallTime(time.value, {
        omitDate: clockOnly,
        currentYear,
      });
      const zoneHint = time.timezone ?? "local";
      return (
        <LazyTooltip
          content={
            <>
              <p className="font-mono">{time.value}</p>
              <p className="opacity-70">
                {time.timezone
                  ? `Local time (${time.timezone})`
                  : "Local wall-clock time (timezone not reported)"}
              </p>
            </>
          }
        >
          <span className="inline-flex cursor-default items-baseline gap-1 tabular-nums">
            <span>{formatted}</span>
            <span className="text-2xs text-muted-foreground/75">
              {zoneHint}
            </span>
          </span>
        </LazyTooltip>
      );
    }
    case "unknown":
      return (
        <span>
          Time unknown
          {time.receiptAt ? (
            <>
              {" "}
              · Received{" "}
              <DateDisplay
                timestamp={time.receiptAt}
                stacked={false}
                clock="day"
              />
            </>
          ) : null}
        </span>
      );
  }
}

const hasTrailing = (row: ReportRecordRow) =>
  Boolean(row.trailing || row.at || row.time || row.sources?.length);

/** Who reported the row, its figure (linked to the list it summarises) and time, on one right edge. */
function RowTrailing({
  row,
  sharedDay,
}: {
  row: ReportRecordRow;
  sharedDay: boolean;
}) {
  const listEntity = routedEntity(row.listLink?.entity ?? null);
  const titleOwnsListLink =
    row.entity === null &&
    row.id === null &&
    row.title !== "" &&
    Boolean(row.listLink && listEntity);
  const figure = (
    <>
      {row.trailing && row.listLink && listEntity && !titleOwnsListLink ? (
        <FilterRefLink
          display="value"
          to={entities[listEntity].routes.list}
          // SAFETY: the server names the list's own URL keys.
          search={row.listLink.filters as never}
          label={`Show all ${row.trailing} from ${row.title}`}
        >
          {row.trailing}
        </FilterRefLink>
      ) : row.trailing ? (
        <span className="text-foreground">{row.trailing}</span>
      ) : null}
      {row.trailing && (row.time || row.at) ? " " : null}
      {row.time ? (
        <ReportTimeDisplay time={row.time} clockOnly={sharedDay} />
      ) : row.at ? (
        <DateDisplay timestamp={row.at} clock={sharedDay ? "time" : "day"} />
      ) : null}
    </>
  );
  if (!row.sources?.length) return figure;
  return (
    // Narrow panes move the source and time under the title, which would otherwise wrap to a word a line.
    <span
      data-ledger-wrap
      className="inline-flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1"
    >
      <EventSources sources={row.sources} />
      <span>{figure}</span>
    </span>
  );
}

/** A row's link out and the commands that need no input: quiet, inside the row's height. */
export function RowLinks({
  row,
  commands,
  open,
  onOpen,
}: {
  row: ReportRecordRow;
  commands: ReportCommands;
  open?: string | null;
  onOpen?: (id: string | null) => void;
}) {
  const items: ReactNode[] = (row.commands ?? []).map(
    (command: ReportCommand) =>
      command.inputs?.length && onOpen ? (
        <Button
          key={command.id}
          variant="ghost"
          size="sm"
          className="h-6"
          aria-expanded={open === command.id}
          onClick={() => onOpen(open === command.id ? null : command.id)}
        >
          {command.label}…
        </Button>
      ) : (
        <CommandButton
          key={command.id}
          command={command}
          commands={commands}
          quiet
        />
      ),
  );
  if (row.externalLink)
    items.push(
      <a
        key="external"
        href={row.externalLink.url}
        title={row.externalLink.hint}
        target="_blank"
        rel="noreferrer"
        className={buttonVariants({
          variant: "ghost",
          size: "sm",
          className: "h-6",
        })}
      >
        {row.externalLink.label === "Open in Cloudflare" ? (
          <CloudflareIcon />
        ) : null}
        {row.externalLink.label}
        <ExternalLinkIcon aria-hidden data-icon="inline-end" />
      </a>,
    );
  return items.length > 0 ? <>{items}</> : null;
}

/** What every row of one block shares: how it leads, and what its verbs and choices act on. */
export interface LedgerContext {
  commands: ReportCommands;
  /** The block's day when every timed row shares it; such rows print only their time. */
  day: string | null;
  /** Some row has a state, so every row keeps the mark column. */
  marks: boolean;
  large: boolean;
  choices: ChoiceAnswerState | null;
  choicesLocked: boolean;
  /** The loaded record the row verbs act on. */
  record: object | undefined;
  /** Rows whose commands the detail page's action bar carries instead. */
  detailRows: readonly string[] | undefined;
}

function ReportRecordLine({
  row,
  context,
  timeline = false,
  groupedDay = false,
  emphasis,
  prominent = false,
}: {
  row: ReportRecordRow;
  context: LedgerContext;
  timeline?: boolean;
  groupedDay?: boolean;
  emphasis?: RecordDotEmphasis | undefined;
  prominent?: boolean;
}) {
  // A command that needs input opens beneath its row instead of standing open on every row.
  const [open, setOpen] = useState<string | null>(null);
  const opened = (row.commands ?? []).find((command) => command.id === open);
  const { choice } = row;
  const inDetailBar =
    row.key !== undefined && (context.detailRows?.includes(row.key) ?? false);
  const links = (
    <RowLinks
      row={row}
      commands={context.commands}
      open={open}
      onOpen={setOpen}
    />
  );
  const { record } = context;
  const verbs =
    record === undefined
      ? []
      : (row.actions ?? []).map((action) => (
          <ReportVerb key={action} action={action} record={record} row={row} />
        ));
  const hasLinks = Boolean(row.commands?.length || row.externalLink);
  // Several lines, or a loud line that wraps in full, read as a block beneath
  // the row; one quiet line stays inline evidence.
  const lineCount = row.lines?.length ?? 0;
  const blockText = lineCount > 1 || (lineCount === 1 && isLoud(row));
  // The repeat folder emits this count and label together for per-event prose.
  const eventCount = row.detail?.label.match(/^(\d+) events$/)?.[1];
  const foldedEvents =
    eventCount !== undefined && row.trailing === `×${eventCount}`;
  return (
    <RecordRow
      stacked={timeline}
      leading={
        row.imageUrl ? (
          <a href={row.imageUrl} target="_blank" rel="noreferrer">
            <Image
              src={row.imageUrl}
              alt={row.title}
              displayWidth={context.large ? 240 : 96}
              className={cn(
                "rounded-md border border-border object-contain",
                context.large ? "h-40 w-32" : "size-12",
              )}
            />
          </a>
        ) : context.marks ? (
          <RecordDot
            state={row.state?.kind}
            emphasis={emphasis}
            label={row.state?.label}
            spoken={row.state?.kind === "done"}
          />
        ) : undefined
      }
      primary={
        // min-w-0 lets a long record chip shrink to the row instead of pushing past it.
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-1">
          <RowTitle row={row} prominent={prominent} />
          {/* A done mark needs no word; any other state also says what it is. */}
          {row.state && row.state.kind !== "done" ? (
            <Badge variant={STATE_VARIANT[row.state.kind]}>
              {row.state.label}
            </Badge>
          ) : null}
          {(row.badges ?? [])
            .filter(
              (badge) =>
                !(
                  row.state &&
                  row.state.kind !== "done" &&
                  badge.label.toLowerCase() === row.state.label.toLowerCase()
                ),
            )
            .map((badge) => (
              <Badge
                key={badge.label}
                variant={badge.tone ? BADGE_VARIANT[badge.tone] : "secondary"}
              >
                {badge.label}
              </Badge>
            ))}
        </span>
      }
      clip={false}
      secondary={
        lineCount === 1 && !blockText ? <ReportRowText row={row} /> : null
      }
      trailing={
        hasTrailing(row) ? (
          <RowTrailing
            row={row}
            sharedDay={groupedDay || context.day !== null}
          />
        ) : null
      }
      actions={
        hasLinks || verbs.length > 0 ? (
          // Phone rows put commands under the text, aligned with it; wide rows end the line.
          <span className="-ml-2 flex flex-wrap justify-start gap-0.5 @min-[32rem]/ledger:ml-0 @min-[32rem]/ledger:justify-end">
            {inDetailBar ? <DetailAction>{links}</DetailAction> : links}
            {verbs}
          </span>
        ) : null
      }
      detail={
        blockText || opened || row.detail || (choice && context.choices) ? (
          <>
            {blockText ? <ReportRowText row={row} /> : null}
            {opened ? (
              <div className="flex flex-wrap items-center gap-2">
                <CommandButton
                  command={opened}
                  commands={context.commands}
                  compact
                />
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground"
                  onClick={() => setOpen(null)}
                >
                  Cancel
                </Button>
              </div>
            ) : null}
            {choice && context.choices ? (
              <ChoiceControl
                choice={choice}
                answer={context.choices.answers[choice.id]}
                disabled={context.choicesLocked}
                onAnswer={(next) => context.choices?.answer(choice.id, next)}
              />
            ) : null}
            {row.detail ? (
              <RecordDetail summary={row.detail.label}>
                <pre
                  className="max-h-80 overflow-auto bg-muted/30 p-2 font-mono wrap-anywhere whitespace-pre-wrap"
                  title={foldedEvents ? row.detail.text : undefined}
                >
                  {foldedEvents ? (
                    <ShortcodeProse>{row.detail.text}</ShortcodeProse>
                  ) : (
                    row.detail.text
                  )}
                </pre>
              </RecordDetail>
            ) : null}
          </>
        ) : null
      }
    />
  );
}

type DayGroup = {
  day: string | null;
  entries: Array<{ row: ReportRecordRow; key: string; index: number }>;
};

function groupTimelineByDay(
  rows: readonly ReportRecordRow[],
  keys: readonly string[],
): { groups: DayGroup[]; descending: boolean } | null {
  const dated = rows.map(rowCalendarDay);
  const distinctDays = new Set(dated.filter((d): d is string => d !== null));
  if (distinctDays.size < 2) return null;
  const groups: DayGroup[] = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    const day = dated[index] ?? null;
    const last = groups.at(-1);
    if (last && last.day === day) {
      last.entries.push({ row, key: keys[index]!, index });
    } else {
      groups.push({ day, entries: [{ row, key: keys[index]!, index }] });
    }
  }
  const firstDay = dated.find((d): d is string => d !== null);
  const lastDay = [...dated].reverse().find((d): d is string => d !== null);
  const descending = Boolean(firstDay && lastDay && firstDay > lastDay);
  return { groups, descending };
}

/**
 * Every `records` block's rows: one aligned line per row (mark or thumbnail, title and badges,
 * text, figure and time, commands), each column as narrow as its content. A `timeline` block draws
 * a rail through its ordered stages, automatically grouping multi-day dated timelines under quiet
 * day headings so each row prints only its clock time. Rows that share `day` print only their time;
 * an untitled block prints that day as its first line (a titled block prints it in its heading).
 */
export function RecordLedger({
  rows,
  context,
  timeline = false,
  dayHeading = false,
  emphasisFor,
}: {
  rows: readonly ReportRecordRow[];
  context: LedgerContext;
  timeline?: boolean;
  dayHeading?: boolean;
  /** Optional per-row timeline mark emphasis (e.g., latest active scan vs milestone vs routine). */
  emphasisFor?: (
    row: ReportRecordRow,
    index: number,
  ) => RecordDotEmphasis | undefined;
}) {
  // oxlint-disable-next-line react/purity -- server and pre-subscription fallback until the shared display clock ticks
  const now = useDisplayNow() ?? Date.now();
  const currentYear = householdLocalDate(new Date(now)).slice(0, 4);
  const formatDayHeading = (day: string) =>
    formatCalendarDay(
      day,
      day.startsWith(currentYear) ? "weekdayMonthDay" : "dateShort",
    );
  const keys = rowKeys(rows);
  const grouped = timeline ? groupTimelineByDay(rows, keys) : null;
  if (grouped) {
    return (
      <RecordList variant="timeline">
        {grouped.groups.map((group, groupIndex) => {
          const label = group.day ? formatDayHeading(group.day) : "Undated";
          return (
            <RecordGroup
              key={`${group.day ?? "undated"}:${group.entries[0]?.key ?? ""}`}
              label={label}
              trailing={
                groupIndex === 0 && grouped.descending
                  ? "Newest first"
                  : undefined
              }
            >
              {group.entries.map(({ row, key, index }) => (
                <ReportRecordLine
                  key={key}
                  row={row}
                  context={context}
                  timeline
                  groupedDay={group.day !== null}
                  emphasis={emphasisFor?.(row, index)}
                  prominent={grouped.descending && index === 0}
                />
              ))}
            </RecordGroup>
          );
        })}
      </RecordList>
    );
  }
  return (
    <RecordList variant={timeline ? "timeline" : "plain"}>
      {context.day && dayHeading ? (
        <RecordHeading label={formatDayHeading(context.day)} />
      ) : null}
      {rows.map((row, index) => (
        <ReportRecordLine
          key={keys[index]}
          row={row}
          context={context}
          timeline={timeline}
          emphasis={emphasisFor?.(row, index)}
        />
      ))}
    </RecordList>
  );
}
