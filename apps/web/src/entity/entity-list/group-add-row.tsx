import { generatedEntityEditIntents } from "@cubby/schemas/entity-edit-intents";
import type { GeneratedGroupChoice } from "@cubby/schemas/entity-list-fields";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type { ListGroupBy, ListGroupSummary } from "@cubby/schemas/pagination";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useCallback, useMemo, useState } from "react";

import { groupCaptureRequest } from "~/entity/editing/editor-requests";
import {
  EntityEditDialog,
  type EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import type { EditableEntity } from "~/entity/editing/types";
import { entities } from "~/entity/entities";
import { AddIcon } from "~/ui/icons/add.gen";

type CaptureEntity = keyof typeof generatedEntityEditIntents;

/** The `capture` create fields of an entity whose list creates in a dialog. */
function captureFields(entity: BrowserRoutedEntity): readonly string[] | null {
  const routes = entities[entity].routes;
  if (!("create" in routes) || routes.create !== "dialog") return null;
  if (!Object.hasOwn(generatedEntityEditIntents, entity)) return null;
  // SAFETY: `hasOwn` proves `entity` is a key of the generated intent catalog.
  const intents = generatedEntityEditIntents[entity as CaptureEntity];
  const create: readonly string[] = intents.create;
  if (!create.includes("capture")) return null;
  const fields: Readonly<Record<string, readonly string[]>> = intents.fields;
  return fields.capture ?? null;
}

/**
 * The capture field one grouping dimension seeds, or null when its value is
 * not one exact field value: a multi-valued, dated, bucketed or levelled
 * dimension, a derived or multi-hop value, or a field the editor lacks.
 */
function seedFieldFor(
  choice: GeneratedGroupChoice | undefined,
  dimension: ListGroupBy | undefined,
  fields: readonly string[],
): { key: string; value: (raw: string) => string | null } | null {
  if (!choice || !dimension || choice.multiple || choice.dateKind) return null;
  if (dimension.bucket || dimension.level !== undefined) return null;
  const value = choice.value;
  if (value?.kind === "column") {
    const options = value.options;
    if (!options) return null;
    const key = [choice.key, value.column].find((candidate) =>
      fields.includes(candidate),
    );
    if (!key) return null;
    return {
      key,
      value: (raw) =>
        options.some((option) => option.value === raw) ? raw : null,
    };
  }
  if (value?.kind === "record") {
    const [step, ...rest] = value.steps;
    if (!step || rest.length > 0 || step.direction !== "outgoing") return null;
    const key = step.edge.split(".").at(-1);
    if (!key || !fields.includes(key)) return null;
    return {
      key,
      value: (raw) => {
        const parsed = parseShortcode(raw);
        return parsed?.type === value.target ? parsed.shortcode : null;
      },
    };
  }
  return null;
}

/** One section's seed, or null unless every dimension of its path seeds. */
function groupCaptureSeed(
  fields: readonly string[],
  grouping: readonly GeneratedGroupChoice[],
  groupBy: readonly ListGroupBy[],
  path: readonly string[],
): Record<string, string> | null {
  const seed: Record<string, string> = {};
  for (const [depth, raw] of path.entries()) {
    if (raw === FILTER_NONE) return null;
    const dimension = groupBy[depth];
    const field = seedFieldFor(
      grouping.find((choice) => choice.key === dimension?.key),
      dimension,
      fields,
    );
    const seeded = field?.value(raw);
    if (!field || !seeded) return null;
    seed[field.key] = seeded;
  }
  return Object.keys(seed).length > 0 ? seed : null;
}

function AddRow({
  label,
  nameable,
  onAdd,
}: {
  label: string;
  /** The editor takes the record's title, so the row can carry one. */
  nameable: boolean;
  onAdd: (name: string | undefined) => void;
}) {
  const [name, setName] = useState("");
  if (!nameable)
    return (
      <button
        type="button"
        onClick={() => onAdd(undefined)}
        className="flex h-full w-full items-center gap-2 px-4 text-start text-xs text-muted-foreground hover:bg-muted/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
      >
        <AddIcon className="size-3.5" />
        Add to {label}
      </button>
    );
  return (
    <form
      className="flex h-full items-center gap-2 px-4 text-xs"
      onSubmit={(event) => {
        event.preventDefault();
        onAdd(name.trim() || undefined);
        setName("");
      }}
    >
      <AddIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <input
        value={name}
        onChange={(event) => setName(event.target.value)}
        // The grid owns arrows and letters; typing here is the row's own.
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            if (name) setName("");
            else event.currentTarget.blur();
          }
          event.stopPropagation();
        }}
        placeholder={`Add to ${label}… type a name, press Enter`}
        aria-label={`Add to ${label}`}
        className="h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
      />
    </form>
  );
}

/**
 * Add rows atop a grouped list's sections. A section gets one only when its
 * group values are exact seeds for the entity's `capture` editor; the row
 * opens that editor seeded, and nothing is written until the member saves.
 */
export function useGroupAddRows({
  entity,
  grouping,
  groupBy,
}: {
  entity: BrowserRoutedEntity;
  grouping: readonly GeneratedGroupChoice[];
  groupBy: readonly ListGroupBy[] | undefined;
}) {
  const [request, setRequest] = useState<EntityEditDialogRequest | null>(null);
  const fields = captureFields(entity);
  const titleField = entityRoster[entity].titleField;
  const nameable = Boolean(titleField && fields?.includes(titleField));
  const open = useCallback(
    (seed: Record<string, string>, name: string | undefined) => {
      const draft = name && titleField ? { ...seed, [titleField]: name } : seed;
      // SAFETY: `captureFields` found this entity in the edit-intent
      // catalog with a `capture` create intent, so it is editable.
      setRequest(groupCaptureRequest(entity as EditableEntity, draft));
    },
    [entity, titleField],
  );
  const addRow = useMemo(() => {
    if (!fields || !groupBy?.length) return undefined;
    return (group: ListGroupSummary) => {
      const seed = groupCaptureSeed(fields, grouping, groupBy, group.path);
      if (!seed) return null;
      return (
        <AddRow
          label={group.label}
          nameable={nameable}
          onAdd={(name) => open(seed, name)}
        />
      );
    };
  }, [fields, grouping, groupBy, nameable, open]);
  return {
    addRow,
    dialog: request ? (
      <EntityEditDialog
        open
        onOpenChange={(next) => {
          if (!next) setRequest(null);
        }}
        request={request}
      />
    ) : null,
  };
}
