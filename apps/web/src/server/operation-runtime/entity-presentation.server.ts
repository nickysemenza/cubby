import type { EntityActionState } from "@cubby/schemas/action-availability";
import type { ActorContext } from "@cubby/schemas/context";
import type { Entity } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { runWaitingOn } from "@cubby/schemas/execution";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { evaluateSectionWhen } from "@cubby/schemas/record-page";
import {
  computeProgressPresentation,
  computeRecordState,
  declaredStateOptionSchema,
  rawProgressValueSchema,
  type ProgressPresentation,
  type RecordStatePresentation,
} from "@cubby/schemas/record-state";
import { z } from "zod";

import { webListWorkflows } from "~/entity/actions/action-read-fields";
import { projectDetailPlacement } from "~/entity/entity-detail/plan/plan-detail-page";
import type {
  DetailPresentation,
  ListPresentation,
  PresentationRequest,
} from "~/entity/model/read-presentation";
import type { EntityKernelEntity } from "~/server/entity-kernel/contracts";
import { editorRevision } from "~/server/entity-kernel/editor-revision";
import { entityMetadataLoaders } from "~/server/entity-kernel/metadata/loaders";
import { isDirectMember } from "~/server/lib/member-actor";

import { nativeEditorFields } from "./native-editor-fields.server";

const recordObjectSchema = z.record(z.string(), z.unknown());

function readRowFieldValue(row: unknown, key: string): unknown {
  const parsed = recordObjectSchema.safeParse(row);
  if (!parsed.success) return undefined;
  const fields = recordObjectSchema.safeParse(parsed.data.fields);
  if (fields.success && key in fields.data) {
    const raw = fields.data[key];
    if (raw && typeof raw === "object" && "current" in raw && "result" in raw) {
      return fieldValueOf(raw as Parameters<typeof fieldValueOf>[0]);
    }
    return raw;
  }
  return parsed.data[key];
}

function readRowString(row: unknown, key: string): string | null {
  const value = readRowFieldValue(row, key);
  return typeof value === "string" && value.trim() ? value : null;
}

/** Server-computed `presentation.state` for one entity row, null when undeclared or unset. */
export function computeEntityRecordState(
  entity: Entity,
  row: unknown,
): RecordStatePresentation | null {
  const spec = entitySummary[entity].state;
  if (!spec) return null;
  const value = readRowString(row, spec.field);
  if (!value) return null;
  const field = entityFieldModels[entity].fields.find(
    (candidate) => candidate.key === spec.field,
  );
  const rawOptions =
    field?.control?.options ?? field?.display.valueOptions ?? [];
  const parsedOptions = z
    .array(declaredStateOptionSchema)
    .safeParse(rawOptions);
  const option = parsedOptions.success
    ? (parsedOptions.data.find((candidate) => candidate.value === value) ?? {
        value,
        label: value,
      })
    : { value, label: value };
  const reason = spec.reason ? readRowString(row, spec.reason) : null;
  const rawWait = spec.wait ? readRowFieldValue(row, spec.wait) : null;
  const wait = runWaitingOn.safeParse(rawWait);
  const stalled = spec.stalled
    ? readRowFieldValue(row, spec.stalled) === true
    : false;
  return computeRecordState({
    option,
    reason,
    waitReason: wait.success ? wait.data.reason : null,
    waitLabel: wait.success ? wait.data.label : null,
    jobs: wait.success ? wait.data.jobs : null,
    stalled,
  });
}

/** Server-computed `presentation.progress` for one entity row, null when undeclared or unset. */
function computeEntityRecordProgress(
  entity: Entity,
  row: unknown,
): ProgressPresentation | null {
  const spec = entitySummary[entity].progress;
  if (!spec) return null;
  const raw = readRowFieldValue(row, spec.field);
  const parsed = rawProgressValueSchema.safeParse(raw);
  return parsed.success ? computeProgressPresentation(parsed.data) : null;
}

/** Per-row `recordStates` keyed by row `id` for a list page whose entity declares state. */
export function computeEntityListRecordStates(
  entity: Entity,
  rows: readonly unknown[],
): Record<string, RecordStatePresentation> | undefined {
  if (!entitySummary[entity].state) return undefined;
  const states: Record<string, RecordStatePresentation> = {};
  let count = 0;
  for (const row of rows) {
    const id = readRowString(row, "id");
    if (!id) continue;
    const state = computeEntityRecordState(entity, row);
    if (state) {
      states[id] = state;
      count += 1;
    }
  }
  return count > 0 ? states : undefined;
}

/** Project static placement and server-evaluated `when` applicability. Read state stays on each client. */
export function detailPlacement(
  entity: Entity,
  surface: PresentationRequest["surface"],
  allowed: ReadonlySet<string>,
  detail: unknown,
): Pick<DetailPresentation, "actions" | "sections"> {
  return projectDetailPlacement({
    page: entitySummary[entity].page,
    surface,
    // The subtree filter only changes the view. It has no mutation action state.
    can: (id: string) => id === "include-descendants" || allowed.has(id),
    applies: (_id, section) => evaluateSectionWhen(section.when, detail),
  });
}

export async function entityDetailPresentation(
  entity: EntityKernelEntity,
  request: PresentationRequest,
  actor: ActorContext,
  actions: readonly EntityActionState[],
  detail: unknown,
): Promise<DetailPresentation> {
  const allowed = new Set(
    isDirectMember(actor)
      ? actions.filter(({ enabled }) => enabled).map(({ id }) => id)
      : [],
  );
  const placement = detailPlacement(entity, request.surface, allowed, detail);
  const editor = placement.actions.includes("edit")
    ? await detailEditor(entity, request.surface)
    : undefined;
  const recordState = computeEntityRecordState(entity, detail);
  const recordProgress = computeEntityRecordProgress(entity, detail);
  return {
    ...request,
    ...placement,
    ...(recordState !== null && { recordState }),
    ...(recordProgress !== null && { recordProgress }),
    ...(editor && {
      revision: await editorRevision(
        entity,
        detail,
        request.surface === "native",
      ),
      editor,
    }),
  };
}

async function detailEditor(
  entity: EntityKernelEntity,
  surface: PresentationRequest["surface"],
): Promise<DetailPresentation["editor"]> {
  if (surface === "native") {
    const fields = await nativeEditorFields(entity, "update");
    return fields ? { intents: { full: fields } } : undefined;
  }
  const { editIntents } = await entityMetadataLoaders[entity]();
  if (!editIntents?.update.length) return undefined;
  return {
    intents: Object.fromEntries(
      editIntents.update.map((id) => [id, [...(editIntents.fields[id] ?? [])]]),
    ),
  };
}

export async function entityListPresentation(
  entity: Entity,
  request: PresentationRequest,
  actor: ActorContext,
  includeActions: boolean,
): Promise<ListPresentation> {
  const { list, page } = entitySummary[entity];
  const model = entityFieldModels[entity];
  const { fields } = model;
  const columns = fields
    .filter(({ display }) => display.list)
    .sort(
      (a, b) =>
        (a.display.listOrder ?? Infinity) - (b.display.listOrder ?? Infinity),
    );
  const columnId = ({ key, display }: (typeof fields)[number]) =>
    display.columnId ?? key;
  const embedded =
    request.surface === "inspector" ? list.embeddedColumns : null;
  const mobileFields = fields.toSorted(
    (a, b) =>
      (a.display.mobile?.priority ?? Infinity) -
      (b.display.mobile?.priority ?? Infinity),
  );
  const mobileColumns = (slot: keyof ListPresentation["mobile"]) =>
    mobileFields
      .filter(({ display }) => display.mobile?.slot === slot)
      .map(columnId);
  const actions =
    includeActions && isDirectMember(actor)
      ? [
          ...new Set([
            ...(entityKernelFacts[entity].kernelActions.includes("create")
              ? ["create"]
              : []),
            ...(page.actions.includes("edit") ? ["edit"] : []),
            ...list.actions,
            ...(request.surface === "page"
              ? (webListWorkflows[entity]?.actions ?? [])
              : []),
          ]),
        ]
      : [];
  const createFields =
    request.surface === "native" && actions.includes("create")
      ? await nativeEditorFields(entity, "create")
      : undefined;
  return {
    ...request,
    columns: embedded ? [...embedded] : columns.map(columnId),
    hiddenColumns: embedded
      ? []
      : columns.filter(({ display }) => display.listHidden).map(columnId),
    mobile: {
      title: mobileColumns("title"),
      subtitle: mobileColumns("subtitle"),
      meta: mobileColumns("meta"),
      trailing: mobileColumns("trailing"),
    },
    actions,
    ...(createFields && { createFields }),
  };
}
