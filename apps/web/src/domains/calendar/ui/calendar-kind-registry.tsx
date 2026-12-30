import type {
  CalendarCardIcon,
  CalendarCardText,
  EntityCalendarItem,
  EntityCalendarItemKind,
} from "@cubby/schemas/calendar";
import { calendarItemEvent } from "@cubby/schemas/calendar-kind-spec";
import { metadata as outingMetadata } from "@cubby/schemas/compiler/generated/entity-metadata/outing";
import type { DisplayImageSummary } from "@cubby/schemas/display-images";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProjectStatus } from "@cubby/schemas/project-fields";
import { selectControlOptions } from "@cubby/schemas/select-control-options";
import type { TaskStatus } from "@cubby/schemas/task-fields";

import { mealTypeIcon } from "~/domains/meal/ui/meal-options";
import {
  expenseCaptureRequest,
  mealCaptureRequest,
  projectCaptureRequest,
  taskCaptureRequest,
} from "~/entity/editing/editor-requests";
import type { EntityEditDialogRequest } from "~/entity/editing/entity-edit-dialog";
import { OptionGlyph, optionGlyphName } from "~/ui/domain/option-glyph";
import type { Icon } from "~/ui/icon";
import { CheckIcon } from "~/ui/icons/check.gen";
import { InProgressIcon } from "~/ui/icons/in-progress.gen";
import { IncompleteIcon } from "~/ui/icons/incomplete.gen";
import { NotStartedIcon } from "~/ui/icons/not-started.gen";
import { PausedIcon } from "~/ui/icons/paused.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";

import { KIND_ICONS } from "./calendar-icons";

type ItemOf<K extends EntityCalendarItemKind> = Extract<
  EntityCalendarItem,
  { kind: K }
>;

type CalendarKindOption = { label: string; glyph?: string; color?: string };

/**
 * How a kind draws around its words: the glyph, the record's picture, a kind
 * tag and a carrier logo. The words themselves come from the server
 * (`CalendarCardText`), so no wording lives here.
 */
type CalendarCardMarks = {
  /** The glyph shown when the record has no image, or always when `image` is false. */
  mark: Icon;
  /** Spoken with the mark when it carries meaning, such as a task's status. */
  markLabel?: string;
  /** Whether the record's display image replaces the glyph. */
  image: boolean;
  kindOption?: CalendarKindOption;
  /** Render `context` in SF Mono tabular numerals (e.g. tail-truncated tracking numbers). */
  contextMono?: boolean;
  /** Optional tiny brand mark shown beside `context` (e.g. carrier logo on shipments). */
  contextMark?: {
    entity: "vendor";
    name: string;
    image: DisplayImageSummary | null;
  } | null;
};

/**
 * One event's card. Line 1 is the mark and the title, which wraps rather than
 * truncates; line 2 is context beside the money, which never truncates; line 3
 * is any record gap, then detail, then the record's people. Empty lines are
 * dropped.
 */
type CalendarCard = CalendarCardMarks &
  Omit<CalendarCardText, "money"> & {
    money:
      | (Pick<NonNullable<CalendarCardText["money"]>, "text" | "tone"> & {
          icon?: Icon;
        })
      | null;
  };

const NO_TEXT: CalendarCardText = {
  statusLabel: null,
  money: null,
  context: null,
  contextFull: null,
  detail: null,
  gap: null,
  tentative: null,
};

const MONEY_ICONS = {
  delivered: CheckIcon,
  warning: WarningIcon,
} satisfies Record<CalendarCardIcon, Icon>;

// A kind's colour, dash and priority are data in
// `@cubby/schemas/calendar-kind-spec`, shared with the Apple client.
// `satisfies` makes a newly-added CalendarItem arm a compile-time registry
// decision rather than an accidental generic card.
type CalendarKindSpec<K extends EntityCalendarItemKind> = {
  marks: (item: ItemOf<K>) => CalendarCardMarks;
};

const STATUS_MARKS = {
  not_started: IncompleteIcon,
  planning: NotStartedIcon,
  later: NotStartedIcon,
  in_progress: InProgressIcon,
  blocked: PausedIcon,
  done: SuccessIcon,
} satisfies Record<TaskStatus | ProjectStatus, Icon>;

export function CalendarKindGlyph({
  card,
  color,
  className,
}: {
  card: Pick<CalendarCardMarks, "mark" | "markLabel" | "kindOption">;
  color?: string;
  className: string;
}) {
  const glyph = optionGlyphName(card.kindOption?.glyph);
  if (glyph) {
    return (
      <OptionGlyph
        name={glyph}
        color={card.kindOption?.color}
        className={className}
      />
    );
  }
  const Mark = card.mark;
  return (
    <Mark
      className={className}
      style={{ color }}
      role={card.markLabel ? "img" : undefined}
      aria-label={card.markLabel}
      aria-hidden={card.markLabel ? undefined : true}
    />
  );
}

const outingKindOptions =
  outingMetadata.fields.fields.find((field) => field.key === "kind")?.control
    ?.options ?? [];

function projectKindOption(
  item: ItemOf<"project">,
): CalendarKindOption | undefined {
  const kind = fieldValueOf(item.source.fields.kind);
  const option = selectControlOptions.projectKind.find(
    ({ value }) => value === kind,
  );
  return option && { ...option, color: `var(--brand-${option.color})` };
}

const calendarKindRegistry = {
  meal: {
    marks: (item) => ({
      mark: mealTypeIcon(fieldValueOf(item.source.fields.mealType)),
      image: true,
    }),
  },
  task: {
    marks: (item) => ({
      mark: STATUS_MARKS[item.status],
      markLabel: item.card?.statusLabel ?? undefined,
      image: false,
    }),
  },
  expense: {
    marks: () => ({ mark: KIND_ICONS.expense, image: true }),
  },
  purchase: {
    marks: () => ({ mark: KIND_ICONS.purchase, image: true }),
  },
  project: {
    marks: (item) => ({
      mark: KIND_ICONS.project,
      kindOption: projectKindOption(item),
      image: true,
    }),
  },
  planting: {
    marks: () => ({ mark: KIND_ICONS.planting, image: true }),
  },
  shipment: {
    marks: (item) => ({
      mark: KIND_ICONS.shipment,
      image: true,
      contextMono: Boolean(item.trackingNumber),
      contextMark:
        item.carrierId && item.carrierName
          ? {
              entity: "vendor",
              name: item.carrierName,
              image: item.carrierImage,
            }
          : null,
    }),
  },
  outing: {
    marks: (item) => ({
      mark: KIND_ICONS.outing,
      kindOption: outingKindOptions.find(
        ({ value }) => value === item.outingKind,
      ),
      image: false,
    }),
  },
} satisfies {
  [K in EntityCalendarItemKind]: CalendarKindSpec<K>;
};

function calendarItemMarks(item: EntityCalendarItem): CalendarCardMarks {
  switch (item.kind) {
    case "meal":
      return calendarKindRegistry.meal.marks(item);
    case "task":
      return calendarKindRegistry.task.marks(item);
    case "expense":
      return calendarKindRegistry.expense.marks();
    case "purchase":
      return calendarKindRegistry.purchase.marks();
    case "project":
      return calendarKindRegistry.project.marks(item);
    case "planting":
      return calendarKindRegistry.planting.marks();
    case "shipment":
      return calendarKindRegistry.shipment.marks(item);
    case "outing":
      return calendarKindRegistry.outing.marks(item);
  }
}

/** Entity items only: Google Calendar events have no entity card yet. */
function calendarItemPresentation(item: EntityCalendarItem, today: string) {
  const text = item.card ?? NO_TEXT;
  const card: CalendarCard = {
    ...text,
    ...calendarItemMarks(item),
    money: text.money && {
      text: text.money.text,
      tone: text.money.tone,
      icon: text.money.icon ? MONEY_ICONS[text.money.icon] : undefined,
    },
  };
  return {
    card,
    /** Line 2 and line 3 as one string, for headers that show a single line. */
    metadata: [card.context, card.detail].filter(Boolean).join(" · "),
    event: calendarItemEventStyle(item, today),
  };
}

export function calendarItemEventStyle(
  item: EntityCalendarItem,
  today: string,
) {
  const event = calendarItemEvent(item, today);
  return {
    color: `var(--brand-${event.colorToken})`,
    dashed: event.dashed,
    priority: event.priority,
  };
}

export const CALENDAR_CREATABLE_KINDS = [
  "meal",
  "task",
  "expense",
  "project",
] as const;
export type CalendarCreatableKind = (typeof CALENDAR_CREATABLE_KINDS)[number];

const createRequest = {
  meal: (date) => mealCaptureRequest({ date }),
  task: (date) => taskCaptureRequest({ date }),
  expense: (date) => expenseCaptureRequest({ date, future: true }),
  project: (date) => projectCaptureRequest({ date }),
} satisfies Record<
  CalendarCreatableKind,
  (date?: string) => EntityEditDialogRequest
>;

function calendarItemCreateRequest(kind: CalendarCreatableKind, date?: string) {
  return createRequest[kind](date);
}

export { calendarItemCreateRequest, calendarItemPresentation };
