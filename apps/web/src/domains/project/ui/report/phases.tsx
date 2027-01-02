import { publicImageUrl } from "@cubby/schemas/image-summary";
import type {
  ProjectReportOut,
  ProjectReportOutline,
  ProjectReportPhase,
  ProjectReportPhaseSpend,
} from "@cubby/schemas/project-report";
import {
  projectReportPhase,
  WORKED_BY_LABELS,
  workedBySchema,
  workedByValues,
} from "@cubby/schemas/project-report";
import {
  TRADE_LABELS,
  tradeSchema,
  tradeValues,
} from "@cubby/schemas/task-fields";
import { useId, useState } from "react";

import { dateSpanParts } from "~/lib/date-span";
import { householdLocalDate } from "~/lib/household-date";
import { DateSpanInput } from "~/ui/data-ink/date-span-input";
import { Image } from "~/ui/domain/image";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Textarea } from "~/ui/primitives/textarea";
import { Overlay } from "~/ui/surfaces/overlay";

import { PhaseCosts } from "./phase-costs";
import { WorkedByLabel } from "./report-parts";
import { photosOf, type PhotoById } from "./report-photos";

export function PhaseGrid({
  report,
  outline,
  photos,
  onEdit,
}: {
  report: ProjectReportOut;
  outline: ProjectReportOutline;
  photos: PhotoById;
  onEdit: (phase: ProjectReportPhase) => void;
}) {
  const byKey = new Map(report.phases.map((row) => [row.key, row]));
  const scale = Math.max(
    1,
    ...report.phases.flatMap((row) => [row.net, row.handsOff?.likely ?? 0]),
  );
  return (
    <div className="grid min-w-0 gap-x-8 gap-y-10 @2xl:grid-cols-2">
      {outline.phases.map((phase) => (
        <PhaseCard
          key={phase.key}
          phase={phase}
          allocation={byKey.get(phase.key)}
          scale={scale}
          photos={photos}
          onEdit={() => onEdit(phase)}
        />
      ))}
    </div>
  );
}

function PhaseCard({
  phase,
  allocation,
  scale,
  photos,
  onEdit,
}: {
  phase: ProjectReportPhase;
  allocation: ProjectReportPhaseSpend | undefined;
  scale: number;
  photos: PhotoById;
  onEdit: () => void;
}) {
  const [lead, ...more] = photosOf(photos, phase.imageIds);
  return (
    <article
      data-report-phase={phase.key}
      tabIndex={-1}
      aria-label={phase.name}
      className="flex min-w-0 scroll-mt-[calc(var(--app-chrome-top)+1rem)] break-inside-avoid flex-col gap-3"
    >
      {lead ? (
        <Image
          src={publicImageUrl(lead)}
          alt={`${phase.name} photo`}
          displayWidth={800}
          preview={false}
          fit="cover"
          className="aspect-[3/2] w-full rounded-well"
        />
      ) : null}
      {more.length > 0 ? (
        <div className="flex gap-1.5 overflow-x-auto">
          {more.map((photo, index) => (
            <Image
              key={photo.id}
              src={publicImageUrl(photo)}
              alt={`${phase.name} photo ${index + 2}`}
              displayWidth={160}
              fit="cover"
              className="size-16 shrink-0 rounded-well"
            />
          ))}
        </div>
      ) : null}
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-3">
          <h4 className="font-editorial text-xl font-medium text-balance">
            {phase.name}
          </h4>
          <Button
            variant="ghost"
            size="sm"
            className="print:hidden"
            aria-label={`Edit ${phase.name}`}
            onClick={onEdit}
          >
            Edit
          </Button>
        </div>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <WorkedByLabel value={phase.workedBy} />
          <span>
            {
              dateSpanParts(
                phase.startDate,
                phase.endDate,
                householdLocalDate(),
              ).label
            }
          </span>
        </p>
      </div>
      <p className="max-w-[60ch] text-base text-pretty text-foreground-secondary">
        {phase.description}
      </p>
      {phase.quantities.length > 0 ? (
        <p className="max-w-[60ch] text-sm text-pretty text-muted-foreground">
          {phase.quantities
            .map((row) => `${row.label}: ${row.value}`)
            .join("; ")}
        </p>
      ) : null}
      {allocation ? <PhaseCosts allocation={allocation} scale={scale} /> : null}
    </article>
  );
}

const WORKED_BY_OPTIONS = workedByValues.map((value) => ({
  value,
  label: WORKED_BY_LABELS[value],
}));
const TRADE_OPTIONS = tradeValues.map((value) => ({
  value,
  label: TRADE_LABELS[value],
}));

const quantityText = (phase: ProjectReportPhase) =>
  phase.quantities.map((row) => `${row.label}: ${row.value}`).join("\n");
const parseQuantities = (text: string) =>
  text.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];
    const at = line.indexOf(":");
    return [
      { label: line.slice(0, Math.max(at, 0)), value: line.slice(at + 1) },
    ];
  });

/** Correct one phase. Saving writes the whole outline as a new revision. */
export function PhaseEditor({
  phase,
  canRemove,
  onClose,
  onSave,
  onRemove,
}: {
  phase: ProjectReportPhase;
  canRemove: boolean;
  onClose: () => void;
  onSave: (phase: ProjectReportPhase) => Promise<void>;
  onRemove: () => Promise<void>;
}) {
  const id = useId();
  const [draft, setDraft] = useState(phase);
  const [quantities, setQuantities] = useState(() => quantityText(phase));
  const initialQuantities = quantityText(phase);
  const isDirty =
    draft.name !== phase.name ||
    draft.startDate !== phase.startDate ||
    draft.endDate !== phase.endDate ||
    draft.workedBy !== phase.workedBy ||
    draft.description !== phase.description ||
    draft.trades.join(",") !== phase.trades.join(",") ||
    quantities !== initialQuantities;
  const set = (change: Partial<ProjectReportPhase>) =>
    setDraft((current) => ({ ...current, ...change }));
  return (
    <Overlay
      open
      onOpenChange={(open) => !open && onClose()}
      title="Edit phase"
      description="Dates and trades decide which spend the phase claims."
      primary={{
        label: "Save",
        onClick: async () => {
          const parsed = projectReportPhase.safeParse({
            ...draft,
            quantities: parseQuantities(quantities),
          });
          if (!parsed.success)
            throw new Error(
              parsed.error.issues.some(({ path }) => path[0] === "quantities")
                ? "Write each quantity as a name, a colon and an amount."
                : "Fill in the name, dates and description.",
            );
          await onSave(parsed.data);
        },
      }}
    >
      <FormFieldGroup htmlFor={`${id}-name`} label="Name">
        <Input
          id={`${id}-name`}
          value={draft.name}
          onChange={(event) => set({ name: event.target.value })}
        />
      </FormFieldGroup>
      <FormFieldGroup htmlFor={`${id}-dates`} label="Dates">
        <DateSpanInput
          id={`${id}-dates`}
          label="Dates"
          semantics="period"
          clearable={false}
          start={draft.startDate}
          end={draft.endDate}
          onChange={({ start, end }) => {
            const from = start ?? end;
            if (from) set({ startDate: from, endDate: end ?? from });
          }}
        />
      </FormFieldGroup>
      <FormFieldGroup htmlFor={`${id}-who`} label="Who did the work">
        <Picker
          mode="segmented"
          label="Who did the work"
          options={WORKED_BY_OPTIONS}
          value={draft.workedBy}
          onValueChange={(value) => {
            const next = workedBySchema.safeParse(value);
            if (next.success) set({ workedBy: next.data });
          }}
        />
      </FormFieldGroup>
      <FormFieldGroup htmlFor={`${id}-trades`} label="Trades">
        <Picker
          multiple
          inputId={`${id}-trades`}
          label="Trades"
          options={TRADE_OPTIONS}
          values={draft.trades}
          onValuesChange={(values) =>
            set({ trades: values.map((value) => tradeSchema.parse(value)) })
          }
        />
      </FormFieldGroup>
      <FormFieldGroup htmlFor={`${id}-about`} label="Description">
        <Textarea
          id={`${id}-about`}
          rows={4}
          value={draft.description}
          onChange={(event) => set({ description: event.target.value })}
        />
      </FormFieldGroup>
      <FormFieldGroup
        htmlFor={`${id}-quantities`}
        label="Quantities, one per line"
      >
        <Textarea
          id={`${id}-quantities`}
          rows={3}
          placeholder="Drywall: 25 sheets"
          value={quantities}
          onChange={(event) => setQuantities(event.target.value)}
        />
      </FormFieldGroup>
      {canRemove ? (
        <div className="flex flex-col gap-1.5 border-t border-hairline-soft pt-3">
          <Button
            variant="destructive"
            size="sm"
            className="self-start"
            onClick={() =>
              void onRemove().catch(() => {
                // SILENT: the global MutationCache toasts the refusal.
              })
            }
          >
            Remove this phase
          </Button>
          {isDirty ? (
            <p className="text-xs text-muted-foreground">
              Removing this phase discards your unsaved edits above.
            </p>
          ) : null}
        </div>
      ) : null}
    </Overlay>
  );
}
