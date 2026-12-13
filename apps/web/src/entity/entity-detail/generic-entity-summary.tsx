import type { DetailSummaryLayout } from "@cubby/schemas/entity-definitions/definition-constants";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import {
  onDetailSurface,
  type DetailSummarySlot,
} from "@cubby/schemas/entity-detail-summary";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import { entityAttachmentRead } from "@cubby/schemas/entity-read-media";
import { imageOut, partitionEntityFiles } from "@cubby/schemas/image";
import { publicOriginalImageUrl } from "@cubby/schemas/image-summary";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { z } from "zod";

import { detailFieldRenderersFor } from "~/entity/display/detail-field-renderers";
import { renderDetailFieldValue } from "~/entity/display/entity-display";
import {
  fieldOptions,
  readRecordState,
} from "~/entity/display/list-renderers/generic-state";
import { readRecordField } from "~/entity/entity-references";
import { entityMetadata } from "~/entity/metadata";
import { rowDisplayImages } from "~/entity/model/row-display-cover";
import { MarkdownText } from "~/entity/prose/markdown";
import { readPathValue } from "~/entity/read-path";
import { formatCalendarDay, formatInstant } from "~/lib/date-format";
import { householdLocalDate } from "~/lib/household-date";
import { useHouseholdToday } from "~/lib/use-household-today";
import { StateBadge } from "~/ui/domain/state-badge";
import {
  CompactPhotoGrid,
  FullRecordBridgeFooter,
  HeroFigureStrip,
  MilestoneArc,
  type MilestoneNode,
  NarrativeBlock,
  ReceiptLedger,
  type ReceiptLine,
  type ReceiptStamp,
  type SummaryFigure,
  SummaryMasthead,
  type SummaryMetaItem,
  type SummaryPhoto,
} from "~/ui/domain/summary-blocks";
import { LifecycleStepper } from "~/ui/machinery/lifecycle-stepper";
import { Disclosure } from "~/ui/surfaces/disclosure";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { SummarySlotBody } from "./detail-summary";
import { fieldRecorded } from "./entity-record-fields";
import { aiSummaryOf, headerLinesOf, recordStateOf } from "./record-header";
import type { EntitySummaryProps } from "./summary-contract";

type Field = EntityFieldModel["fields"][number];
type ReportishSlot = Extract<DetailSummarySlot, { kind: "report" | "records" }>;
type Presentation = CompiledEntityPresentation & { singular: string };

const presentationOf = (
  queryClient: QueryClient,
  entity: GenericDetailEntity,
): Presentation => entityMetadata(queryClient, entity).summary;

/** The record's own bookkeeping never reads as a key fact. */
const SYSTEM_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "createdAt",
  "updatedAt",
  "deletedAt",
  "shortcode",
  "dataQuality",
  "dataGaps",
]);

const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}$/u;

/** The images and documents a detail record carries, each with a public URL. */
export function detailFiles<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
) {
  const attachments = partitionEntityFiles(
    readRecordField(
      record,
      "attachments",
      z.array(entityAttachmentRead).optional(),
    ) ?? [],
  );
  // Product's domain gallery excludes confirmed labels; the universal
  // attachment list remains complete for documents and write preconditions.
  // An empty outcome has no local gallery; the canonical cover can still apply.
  const images =
    entity === "product"
      ? partitionEntityFiles(
          readRecordField(record, "images", z.array(imageOut).nullish()) ?? [],
        ).images
      : attachments.images;
  const toDisplayFile = (image: z.output<typeof imageOut>) => {
    const url = publicOriginalImageUrl(image);
    return url ? [{ ...image, url }] : [];
  };
  return {
    images: images.flatMap(toDisplayFile),
    documents: attachments.documents.flatMap(toDisplayFile),
  };
}

/**
 * The record's lifecycle from its declared `presentation.state`: the state
 * field's options in declared order, a failure (Stuck) or closed outcome
 * only when it is where the record stands. Null for a record without a
 * declared state or with fewer than three steps to show.
 */
export function RecordLifecycle<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const queryClient = useQueryClient();
  const state = readRecordState(queryClient, entity, record);
  const declared = presentationOf(queryClient, entity).state;
  if (!state || !declared) return null;
  const steps = fieldOptions(queryClient, entity, declared.field).filter(
    (option) =>
      option.value === state.option.value ||
      (option.stage !== "stuck" && option.closed !== true),
  );
  const current = steps.findIndex(
    (option) => option.value === state.option.value,
  );
  if (steps.length < 3 || current === -1) return null;
  return (
    <LifecycleStepper
      label={`${presentationOf(queryClient, entity).singular} lifecycle`}
      steps={steps.map((option) => ({ id: option.value, label: option.label }))}
      current={current}
      failed={state.failed}
      finished={state.phase === "finished"}
    />
  );
}

/** A labelled value the Summary draws: a figure, a meta item or a fact. */
interface SummaryFact {
  key: string;
  label: string;
  value: ReactNode;
  figure: boolean;
}

/** Money and counts read as figures; everything else as a fact. */
const isFigureField = (field: Field) =>
  field.kind === "number" || field.display.format === "currency";

/**
 * Everything the Summary reads from the record, once: the declared glance
 * split into figures and meta, the report and records cells, key facts from
 * the declared fields sections, recorded prose, the AI summary and photos.
 * Nothing is computed that the record does not carry.
 */
function useSummaryModel<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
) {
  const queryClient = useQueryClient();
  const presentation = presentationOf(queryClient, entity);
  const { detail, titleField, singular, state, kind } = presentation;
  const model: readonly Field[] = entityMetadata(queryClient, entity).fields
    .fields;
  const fieldOf = (key: string) =>
    model.find((candidate) => candidate.key === key);
  const renderers = detailFieldRenderersFor(queryClient, entity) ?? {};
  const valueOf = (field: Field): ReactNode => {
    const render = renderers[field.key];
    return render
      ? // SAFETY: `detailFieldRenderersFor` hands back this entity's own
        // renderers, each typed against the record this page received.
        render(record as never, queryClient).value
      : renderDetailFieldValue(queryClient, entity, record, field);
  };
  const title =
    readRecordField(record, titleField, z.string().catch("")) || record.id;

  const glance = detail.summary.filter((slot) => onDetailSurface(slot, "web"));
  const glanceFacts = glance.flatMap((slot): SummaryFact[] => {
    if (slot.kind !== "fields") return [];
    const field = fieldOf(slot.fields[0] ?? "");
    if (!field || !fieldRecorded(entity, record, field)) return [];
    return [
      {
        key: field.key,
        label: slot.title,
        value: valueOf(field),
        figure: isFigureField(field),
      },
    ];
  });
  const lines = headerLinesOf(queryClient, entity, record).map(
    (line): SummaryFact => ({ key: `line:${line.label}`, ...line }),
  );
  const figureFacts = [...glanceFacts, ...lines].filter((fact) => fact.figure);
  const metaFacts = [...glanceFacts, ...lines].filter((fact) => !fact.figure);
  const reports = glance.filter(
    (slot): slot is ReportishSlot =>
      slot.kind === "report" || slot.kind === "records",
  );
  const reportSlots = reports.flatMap((slot) =>
    slot.kind === "report" ? [slot.slot] : [],
  );

  // The identity, glance and lines already state these.
  const placed = new Set<string>([
    titleField,
    ...SYSTEM_FIELDS,
    ...glanceFacts.map((fact) => fact.key),
    ...detail.lines.map((line) => line.field),
    ...[
      detail.aiSummary,
      detail.side?.needs,
      detail.hero.when?.field,
      detail.hero.chip,
      state?.field,
      state?.reason,
      state?.wait,
      state?.stalled,
      kind?.field,
    ].filter((key): key is string => typeof key === "string"),
  ]);
  const prose = (field: Field) => field.control?.kind === "textarea";
  const facts: SummaryFact[] = [];
  const notes: { key: string; label: string; text: string }[] = [];
  for (const section of detail.sections) {
    if (section.kind !== "fields" || !onDetailSurface(section, "web")) continue;
    for (const key of section.fields) {
      if (placed.has(key)) continue;
      placed.add(key);
      const field = fieldOf(key);
      if (!field || !field.display.detail) continue;
      if (!fieldRecorded(entity, record, field)) continue;
      if (prose(field)) {
        const text = readPathValue(
          record,
          field.display.readPath ?? field.readKey ?? field.key,
        );
        if (typeof text === "string" && text.trim() !== "")
          notes.push({ key, label: field.label, text });
        continue;
      }
      // A structured value without its own renderer would print raw JSON.
      if (field.kind === "json" && renderers[key] === undefined) continue;
      facts.push({
        key,
        label: field.label,
        value: valueOf(field),
        figure: isFigureField(field),
      });
    }
  }

  const { images } = detailFiles(entity, record);
  const photos: SummaryPhoto[] = (
    images.length > 0
      ? images.map((image) => ({ id: image.id, url: image.url, caption: null }))
      : rowDisplayImages(record).map((image) => ({
          id: image.id,
          url: image.url,
          caption: image.caption ?? null,
        }))
  ).map((image, index) => ({
    id: image.id,
    url: image.url,
    alt: image.caption ?? `${title}, photo ${index + 1}`,
    caption: image.caption ?? undefined,
  }));

  const recordState = recordStateOf(queryClient, entity, record);
  const ai = aiSummaryOf(queryClient, entity, record);

  // Every recorded calendar day the record carries, for the season arc.
  const dates = model.flatMap(
    (field): { key: string; label: string; day: string }[] => {
      if (SYSTEM_FIELDS.has(field.key)) return [];
      const raw = readPathValue(
        record,
        field.display.readPath ?? field.readKey ?? field.key,
      );
      if (field.kind === "date")
        return typeof raw === "string" && PLAIN_DATE.test(raw)
          ? [{ key: field.key, label: field.label, day: raw }]
          : [];
      if (field.kind === "dateRange" && field.dateRange) {
        const range = z
          .object({ start: z.string().nullish(), end: z.string().nullish() })
          .safeParse(raw);
        if (!range.success) return [];
        const { start, end } = field.dateRange;
        return [
          { key: start, day: range.data.start },
          { key: end, day: range.data.end },
        ].flatMap((edge) =>
          typeof edge.day === "string" && PLAIN_DATE.test(edge.day)
            ? [
                {
                  key: edge.key,
                  label: fieldOf(edge.key)?.label ?? field.label,
                  day: edge.day,
                },
              ]
            : [],
        );
      }
      return [];
    },
  );

  return {
    title,
    singular,
    figures: figureFacts,
    meta: metaFacts,
    reports,
    reportSlots,
    facts,
    notes,
    photos,
    recordState,
    ai,
    dates,
  };
}

type SummaryModel = ReturnType<typeof useSummaryModel>;

/** Whole days since the epoch for a plain `YYYY-MM-DD` day, zone-free. */
function dayNumber(day: string) {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return Date.UTC(year, month - 1, date) / 86_400_000;
}

/**
 * The record's recorded days in order as a season arc: days on or before
 * today are done, the latest of them current while later days wait, and
 * Today sits between the days around it. Null under two distinct days.
 */
function SeasonArc({ dates }: { dates: SummaryModel["dates"] }) {
  const today = useHouseholdToday() ?? householdLocalDate();
  const seen = new Set<string>();
  const ordered = [...dates]
    .sort((a, b) => a.day.localeCompare(b.day))
    .filter((date) => {
      const id = `${date.label}:${date.day}`;
      if (seen.has(id) || seen.has(date.key)) return false;
      seen.add(id);
      seen.add(date.key);
      return true;
    });
  if (ordered.length < 2) return null;
  const past = ordered.filter((date) => date.day <= today).length;
  const nodes: MilestoneNode[] = ordered.map((date, index) => ({
    id: date.key,
    label: date.label,
    detail: formatCalendarDay(date.day, "monthDay"),
    state:
      index >= past
        ? "upcoming"
        : index === past - 1 && past < ordered.length
          ? "active"
          : "completed",
  }));
  const before = ordered[past - 1];
  const after = ordered[past];
  const at =
    before === undefined
      ? 0
      : after === undefined
        ? ordered.length - 1
        : past -
          1 +
          (dayNumber(today) - dayNumber(before.day)) /
            Math.max(dayNumber(after.day) - dayNumber(before.day), 1);
  return <MilestoneArc label="Season" nodes={nodes} today={{ at }} />;
}

const EYEBROW: Record<DetailSummaryLayout, string | null> = {
  editorial: "Profile",
  passport: "Spec sheet",
  receipt: "Receipt",
  atlas: "Atlas",
  fieldNote: "Field note",
  shelf: "On the shelf",
  dossierBrief: "Brief",
  recipe: null,
  project: null,
  meal: null,
};

const toLines = (facts: readonly SummaryFact[]): ReceiptLine[] =>
  facts.map((fact) => ({
    id: fact.key,
    label: fact.label,
    value: fact.figure ? (
      fact.value
    ) : (
      <span className="font-sans">{fact.value}</span>
    ),
  }));

const toFigure = (fact: SummaryFact): SummaryFigure => ({
  id: fact.key,
  label: fact.label,
  value: fact.value,
});

const toMeta = (facts: readonly SummaryFact[]): SummaryMetaItem[] =>
  facts.map((fact) => ({
    id: fact.key,
    label: fact.label,
    value: fact.value,
    figure: fact.figure,
  }));

/** The record's state as a quiet stamp on a receipt. */
function stampOf(state: SummaryModel["recordState"]): ReceiptStamp | undefined {
  if (!state) return undefined;
  return {
    label: state.option.label,
    tone: state.failed
      ? "destructive"
      : state.stalled
        ? "warning"
        : state.phase === "finished"
          ? "positive"
          : "secondary",
  };
}

/** The declared report and records cells, two to a row on a wide pane. */
function SummaryReports({
  entity,
  id,
  model,
  columns = 2,
}: {
  entity: GenericDetailEntity;
  id: string;
  model: SummaryModel;
  columns?: 1 | 2;
}) {
  if (model.reports.length === 0) return null;
  return (
    <div
      className={
        columns === 2 && model.reports.length > 1
          ? "grid min-w-0 gap-x-8 gap-y-6 md:grid-cols-2"
          : "grid min-w-0 gap-y-6"
      }
    >
      {model.reports.map((slot) => (
        <SummarySlotBody
          key={slot.id}
          section
          entity={entity}
          id={id}
          slot={slot}
          reportSlots={model.reportSlots}
        />
      ))}
    </div>
  );
}

function SummaryNotes({
  model,
  dropCap = false,
}: {
  model: SummaryModel;
  dropCap?: boolean;
}) {
  return model.notes.map((note, index) => (
    <NarrativeBlock
      key={note.key}
      title={note.label}
      dropCap={dropCap && index === 0}
    >
      <MarkdownText className="text-base/relaxed">{note.text}</MarkdownText>
    </NarrativeBlock>
  ));
}

function SummaryAi({
  model,
  dropCap = false,
}: {
  model: SummaryModel;
  dropCap?: boolean;
}) {
  if (!model.ai) return null;
  return (
    <NarrativeBlock
      title="Summary"
      attribution={
        model.ai.writtenAt
          ? `By Cubby · ${formatInstant(model.ai.writtenAt, "monthDay")}`
          : "By Cubby"
      }
      dropCap={dropCap}
    >
      <p className="whitespace-pre-line">{model.ai.text}</p>
    </NarrativeBlock>
  );
}

function KeyFacts({
  model,
  title = "Key facts",
  limit = 8,
}: {
  model: SummaryModel;
  title?: string;
  limit?: number;
}) {
  const facts = [...model.facts, ...model.figures.slice(4)];
  if (facts.length === 0) return null;
  return (
    <>
      <ReceiptLedger
        variant="spec"
        title={title}
        lines={toLines(facts.slice(0, limit))}
      />
      {facts.length > limit ? (
        <Disclosure
          keepFolded
          summary={`${facts.length - limit} more ${facts.length - limit === 1 ? "field" : "fields"}`}
        >
          <ReceiptLedger
            variant="spec"
            title="More fields"
            lines={toLines(facts.slice(limit))}
          />
        </Disclosure>
      ) : null}
    </>
  );
}

/**
 * The curated Summary every entity without a specialized one gets: the
 * shared blocks composed from the record's declared glance, fields, prose,
 * photos and report cells, arranged by the entity's declared `summaryLayout`.
 * Every block hides when the record has nothing for it.
 */
export function GenericEntitySummary<E extends GenericDetailEntity>({
  entity,
  record,
  layout,
  onOpenFullRecord,
  fullRecordLinks,
}: EntitySummaryProps<E>) {
  const model = useSummaryModel(entity, record);
  const [heroFact, ...restFacts] = model.figures;
  const hero = heroFact ? toFigure(heroFact) : undefined;
  const secondary = restFacts.slice(0, 3).map(toFigure);
  const eyebrow = EYEBROW[layout];
  const badges = model.recordState ? (
    <StateBadge
      option={model.recordState.option}
      phase={model.recordState.phase}
      reason={model.recordState.reason}
      wait={model.recordState.wait}
      stalled={model.recordState.stalled}
    />
  ) : null;
  const masthead = (
    <SummaryMasthead
      eyebrow={eyebrow ? `${model.singular} · ${eyebrow}` : model.singular}
      badges={layout === "receipt" ? null : badges}
      meta={toMeta(model.meta)}
    />
  );
  const photos = model.photos.map((photo) => ({
    ...photo,
    onClick: () => onOpenFullRecord("images"),
  }));
  const figures = <HeroFigureStrip hero={hero} secondary={secondary} />;
  const lifecycle = <RecordLifecycle entity={entity} record={record} />;
  const reports = (
    <SummaryReports entity={entity} id={record.id} model={model} />
  );
  const footer = (
    <FullRecordBridgeFooter
      items={fullRecordLinks}
      onOpenFullRecord={onOpenFullRecord}
    />
  );

  const body = (() => {
    switch (layout) {
      case "passport":
        return (
          <>
            <div
              className={
                photos.length > 0
                  ? "grid min-w-0 gap-6 md:grid-cols-[minmax(0,17rem)_minmax(0,1fr)]"
                  : "grid min-w-0 gap-6"
              }
            >
              <CompactPhotoGrid images={photos} />
              <div className="flex min-w-0 flex-col gap-5">
                {masthead}
                {figures}
                <KeyFacts model={model} title="Specifications" limit={10} />
              </div>
            </div>
            {lifecycle}
            {reports}
            <SummaryNotes model={model} />
            <SummaryAi model={model} />
          </>
        );
      case "receipt":
        return (
          <>
            {masthead}
            <div
              className={
                photos.length > 0
                  ? "grid min-w-0 gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,14rem)]"
                  : "grid min-w-0 gap-6"
              }
            >
              <ReceiptLedger
                title={model.singular}
                lines={toLines(
                  [...model.facts, ...model.figures.slice(4)].slice(0, 10),
                )}
                subtotals={restFacts.slice(0, 3).map((fact) => ({
                  id: fact.key,
                  label: fact.label,
                  value: fact.value,
                }))}
                total={
                  heroFact
                    ? { label: heroFact.label, value: heroFact.value }
                    : undefined
                }
                stamp={stampOf(model.recordState)}
                className="max-w-xl"
              />
              <CompactPhotoGrid images={photos} />
            </div>
            {lifecycle}
            {reports}
            <SummaryNotes model={model} />
            <SummaryAi model={model} />
          </>
        );
      case "shelf":
        return (
          <>
            <div
              className={
                photos.length > 0
                  ? "grid min-w-0 gap-6 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]"
                  : "grid min-w-0 gap-6"
              }
            >
              <CompactPhotoGrid images={photos} layout="cover" />
              <div className="flex min-w-0 flex-col gap-5">
                {masthead}
                {figures}
                <SummaryAi model={model} dropCap />
                <KeyFacts model={model} />
              </div>
            </div>
            <SummaryNotes model={model} />
            {reports}
          </>
        );
      case "fieldNote":
        return (
          <>
            {masthead}
            {model.dates.length >= 2 ? (
              <SeasonArc dates={model.dates} />
            ) : (
              lifecycle
            )}
            {figures}
            <CompactPhotoGrid images={photos} />
            <SummaryNotes model={model} dropCap />
            <div className="grid min-w-0 gap-x-8 gap-y-6 md:grid-cols-2">
              <KeyFacts model={model} title="Details" />
              <SummaryReports
                entity={entity}
                id={record.id}
                model={model}
                columns={1}
              />
            </div>
            <SummaryAi model={model} />
          </>
        );
      case "atlas":
        return (
          <>
            {masthead}
            <CompactPhotoGrid images={photos} />
            {figures}
            {reports}
            <KeyFacts model={model} />
            <SummaryNotes model={model} />
            <SummaryAi model={model} />
          </>
        );
      case "editorial":
        return (
          <>
            {masthead}
            {figures}
            <SummaryAi model={model} dropCap />
            <SummaryNotes model={model} dropCap={!model.ai} />
            {lifecycle}
            {reports}
            <KeyFacts model={model} />
            <CompactPhotoGrid images={photos} />
          </>
        );
      case "dossierBrief":
      case "recipe":
      case "project":
      case "meal":
        return (
          <>
            {masthead}
            {figures}
            {lifecycle}
            <div className="grid min-w-0 gap-x-8 gap-y-6 md:grid-cols-2">
              <KeyFacts model={model} />
              <SummaryAi model={model} />
            </div>
            {reports}
            <SummaryNotes model={model} />
            <CompactPhotoGrid images={photos} />
          </>
        );
    }
  })();

  return (
    <article
      aria-label={`${model.singular} summary`}
      data-summary-layout={layout}
      className="flex min-w-0 flex-col gap-3.5 px-4 pt-3.5 pb-4 sm:gap-4.5 sm:px-5 sm:pt-4 sm:pb-5 [&_.text-hero]:text-xl [&>div:empty]:hidden"
    >
      {body}
      {footer}
    </article>
  );
}
