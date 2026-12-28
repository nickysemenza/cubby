import type { ReportBlock } from "@cubby/schemas/entity-report";
import { type ReactNode, Suspense, useState } from "react";

import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { Image } from "~/ui/domain/image";
import { RecordDetail } from "~/ui/domain/record-list";
import { CountedSearch } from "~/ui/forms/search-field";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  DetailAction,
  type ReportDetailActionPlacement,
} from "./detail-action-bar";
import {
  ledgerDay,
  type LedgerContext,
  RecordLedger,
  RowLinks,
} from "./records-ledger";
import { useChoiceAnswers, ChoiceFormFooter } from "./report-choices";
import { CommandButton, useReportCommands } from "./report-commands";
import { sectionActionsFor } from "./section-actions";

export type RecordsBlock = Extract<ReportBlock, { kind: "records" }>;

function RowActionPlacement({
  inDetailBar,
  children,
}: {
  inDetailBar: boolean;
  children: ReactNode;
}) {
  return inDetailBar ? <DetailAction>{children}</DetailAction> : children;
}

function RecordFilmstrip({
  block,
  context,
}: {
  block: RecordsBlock;
  context: LedgerContext;
}) {
  // By position: `key` is optional, and keyless captures must stay selectable.
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [offset, setOffset] = useState(0);
  const selected = block.rows[selectedIndex] ?? block.rows[0];
  const start = Math.min(
    offset,
    Math.max(0, Math.floor((block.rows.length - 1) / 8) * 8),
  );
  if (!selected) return null;
  return (
    <Stack gap="sm" className="min-w-0">
      <Row gap="sm" className="flex-wrap">
        {block.rows.slice(start, start + 8).map((row, index) => (
          <Button
            key={row.key ?? start + index}
            variant={row === selected ? "secondary" : "outline"}
            aria-label={`View ${row.title}`}
            aria-pressed={row === selected}
            onClick={() => setSelectedIndex(start + index)}
          >
            {row.imageUrl ? (
              <Image
                src={row.imageUrl}
                alt=""
                displayWidth={48}
                // Inside the button's own height, never past its border.
                className="-ml-1 size-6 shrink-0 rounded-sm object-cover"
              />
            ) : null}
            {row.title}
          </Button>
        ))}
      </Row>
      <Row gap="sm">
        <Button
          variant="outline"
          disabled={start === 0}
          onClick={() => setOffset(start - 8)}
        >
          Previous captures
        </Button>
        <span className="text-sm text-muted-foreground">
          {start + 1}–{Math.min(start + 8, block.rows.length)} of{" "}
          {block.rows.length}
        </span>
        <Button
          variant="outline"
          disabled={start + 8 >= block.rows.length}
          onClick={() => setOffset(start + 8)}
        >
          Next captures
        </Button>
      </Row>
      <div className="@container min-w-0">
        <section
          aria-label="Selected record"
          className="grid min-w-0 gap-4 @2xl:grid-cols-2"
        >
          {selected.imageUrl ? (
            <a
              href={selected.imageUrl}
              target="_blank"
              rel="noreferrer"
              className="min-w-0"
            >
              <Image
                src={selected.imageUrl}
                alt={selected.title}
                displayWidth={800}
                className="max-h-[32rem] w-full rounded-md border border-border object-contain"
              />
            </a>
          ) : null}
          <RecordLedger
            rows={[{ ...selected, imageUrl: undefined }]}
            context={{ ...context, choices: null, record: undefined }}
          />
        </section>
      </div>
    </Stack>
  );
}

/** The block's rows in its presentation, or its empty copy. */
function RecordsRows({
  block,
  context,
  limit,
}: {
  block: RecordsBlock;
  context: LedgerContext;
  /** Only the first rows, without a search over them; the rest is behind View all. */
  limit: number | null;
}) {
  const [search, setSearch] = useState("");
  if (block.presentation === "filmstrip")
    return <RecordFilmstrip block={block} context={context} />;
  if (block.rows.length === 0)
    return block.empty ? <Description>{block.empty}</Description> : null;
  // Choice sets must remain complete while the member submits answers.
  // Short event timelines (e.g., package scans, pipeline stages) should scan
  // cleanly without a search bar interrupting the flow.
  const recipes = block.rows.every((row) => row.entity === "recipe");
  const searchThreshold = block.presentation === "timeline" ? 25 : 8;
  const searchable =
    limit === null &&
    block.rows.length >= searchThreshold &&
    !block.rows.some((row) => row.choice);
  const needle = searchable ? search.trim().toLocaleLowerCase() : "";
  const rows = needle
    ? block.rows.filter((row) =>
        [row.title, ...(row.lines ?? []).map((line) => line.text)].some(
          (text) => text?.toLocaleLowerCase().includes(needle),
        ),
      )
    : block.rows.slice(0, limit ?? undefined);
  return (
    <>
      {searchable && (
        <CountedSearch
          label={
            recipes
              ? "Search recipes and lines"
              : "Search " + (block.title ?? "records")
          }
          value={search}
          onChange={setSearch}
          shown={
            recipes ? new Set(rows.map((row) => row.id)).size : rows.length
          }
          total={
            recipes
              ? new Set(block.rows.map((row) => row.id)).size
              : block.rows.length
          }
        />
      )}
      {rows.length === 0 ? (
        <Description>No matches</Description>
      ) : (
        <RecordLedger
          rows={rows}
          context={context}
          timeline={block.presentation === "timeline"}
          dayHeading={!block.title}
        />
      )}
    </>
  );
}

/** The block's eyebrow with the day its timed rows share; an empty block shows only its copy. */
function RecordsHeader({
  title,
  day,
}: {
  title: string | undefined;
  day: string | null;
}) {
  if (!title) return null;
  return (
    <Eyebrow>
      {title}
      {day ? (
        <>
          {" "}
          · <DateDisplay start={day} />
        </>
      ) : null}
    </Eyebrow>
  );
}

/**
 * The `records` report block: the server's rows, each opening the record it names, with the
 * row verbs the server offered. `record` is the loaded detail record those verbs act on; the
 * slot's own verbs are shown by `EntityReportSlot`, so they survive a loading or failed report.
 */
export function RecordsBlockView({
  block,
  detailActions,
  record,
  entity,
  list,
  limit = null,
}: {
  detailActions?: ReportDetailActionPlacement;
  block: RecordsBlock;
  record?: object;
  /** The record's entity, for the finance verbs the block offers (`block.verbs`). */
  entity?: string;
  /** Replaces the generic rows and footer (a sortable table, thumbnails). */
  list?: ReactNode;
  /** Rows to draw when the section holds the rest back. */
  limit?: number | null;
}) {
  const commands = useReportCommands();
  const choices = useChoiceAnswers();
  const { form } = block;
  const choicesLocked = commands.pending || commands.committed;
  const verbs = block.verbs ?? [];
  const available =
    entity === undefined || record === undefined
      ? {}
      : sectionActionsFor(entity);
  // SAFETY: the verb registry is keyed by this entity, so it takes this entity's record.
  const erasedRecord = record as never;
  const context: LedgerContext = {
    commands,
    day: ledgerDay(block.rows),
    marks:
      block.presentation === "timeline" ||
      block.rows.some((row) => row.state !== undefined),
    large: block.thumbnail === "large",
    choices: form ? choices : null,
    choicesLocked,
    record,
    detailRows: detailActions?.rows,
  };
  const blockCommands = (block.commands ?? []).map((command) => (
    <CommandButton key={command.id} command={command} commands={commands} />
  ));
  const content = (
    <Stack as="section" aria-label={block.title} gap="sm" className="w-full">
      <RecordsHeader
        title={block.rows.length > 0 ? block.title : undefined}
        day={context.day}
      />
      {list ?? <RecordsRows block={block} context={context} limit={limit} />}
      {block.footer && list === undefined ? (
        <p className="border-t border-border pt-2 text-sm text-muted-foreground">
          <ShortcodeProse>{block.footer}</ShortcodeProse>
        </p>
      ) : null}
      {block.links?.length ? (
        <Row gap="sm" className="flex-wrap">
          {block.links.map((link) => (
            <a
              key={link.href}
              href={link.href}
              className="text-sm underline underline-offset-2"
            >
              {link.label}
            </a>
          ))}
        </Row>
      ) : null}
      {form ? (
        <ChoiceFormFooter
          form={form}
          rowChoices={block.rows.flatMap((row) =>
            row.choice ? [row.choice] : [],
          )}
          state={choices}
          pending={commands.pending}
          done={commands.committed}
          onRun={() =>
            commands.commit(
              form.command.request,
              choices.answers,
              choices.operationId,
            )
          }
        />
      ) : null}
      {blockCommands.length > 0 ? (
        // The detail page's action bar carries them instead, when it has them.
        <RowActionPlacement inDetailBar={detailActions?.commands ?? false}>
          <Row wrap gap="sm">
            {blockCommands}
          </Row>
        </RowActionPlacement>
      ) : null}
      {verbs.length > 0 ? (
        <Row gap="sm" wrap align="center" aria-live="polite">
          {verbs.map((verb) => {
            const Verb = available[verb.id];
            return Verb ? (
              <Suspense
                key={verb.id}
                fallback={<Skeleton className="h-8 w-24" />}
              >
                <RowActionPlacement inDetailBar={detailActions?.verbs ?? false}>
                  <Verb record={erasedRecord} action={verb} />
                </RowActionPlacement>
              </Suspense>
            ) : null;
          })}
        </Row>
      ) : null}
      {verbs.map((verb) =>
        verb.disabledReason ? (
          <Description key={verb.id} size="xs">
            {verb.label}: {verb.disabledReason}
          </Description>
        ) : null,
      )}
    </Stack>
  );
  return block.disclosureLabel ? (
    <RecordDetail summary={block.disclosureLabel} keepFolded>
      {content}
    </RecordDetail>
  ) : (
    content
  );
}

export function RecordsDetailActions({
  block,
  detailActions,
  entity,
  record,
}: {
  block: RecordsBlock;
  detailActions?: ReportDetailActionPlacement;
  entity?: string;
  record?: object;
}) {
  const commands = useReportCommands();
  const available = entity === undefined ? {} : sectionActionsFor(entity);
  // SAFETY: the action registry correlates this entity with its loaded record.
  const erasedRecord = record as never;
  return (
    <>
      {block.rows
        .filter(
          (row) =>
            row.key !== undefined && detailActions?.rows?.includes(row.key),
        )
        .map((row) => (
          <RowLinks key={row.key} row={row} commands={commands} />
        ))}
      {detailActions?.verbs && record
        ? (block.verbs ?? []).map((verb) => {
            const Verb = available[verb.id];
            return Verb ? (
              <Suspense key={verb.id} fallback={null}>
                <span title={verb.disabledReason ?? undefined}>
                  <Verb record={erasedRecord} action={verb} />
                </span>
              </Suspense>
            ) : null;
          })
        : null}
      {detailActions?.commands
        ? (block.commands ?? []).map((command) => (
            <CommandButton
              key={command.id}
              command={command}
              commands={commands}
            />
          ))
        : null}
    </>
  );
}
