import { optionPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import { type CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import { progressValueSchema } from "@cubby/schemas/progress";
import type { QueryClient } from "@tanstack/react-query";

import { fieldOptions } from "~/entity/display/list-renderers/generic-state";
import type {
  DetailRecordOf,
  GenericDetailEntity,
} from "~/entity/entity-detail/detail-record";
import { recordStateOf } from "~/entity/entity-detail/record-header";
import { entityMetadata } from "~/entity/metadata";
import { readPathValue } from "~/entity/read-path";
import { StateBadge } from "~/ui/domain/state-badge";
import JsonRenderer from "~/ui/primitives/json-renderer";
import { NoneValue } from "~/ui/primitives/none-value";
import { ProgressMeter } from "~/ui/primitives/progress-meter";

import type { DetailFieldRenderer } from "../entity-display";

type Field = EntityFieldModel["fields"][number];
type DetailRecord = DetailRecordOf<GenericDetailEntity>;
/** The runtime's own detail rows (`SHARED_DETAIL_RENDERERS` in native coverage). */
type SharedDetailRendererId = "state" | "progress" | "json";

const readField = (record: DetailRecord, field: Field) =>
  readPathValue(record, field.display.readPath ?? field.readKey ?? field.key);

/**
 * A state field as `StateBadge` draws it in the header. The declared
 * `presentation.state` field carries its reason, wait and stalled flag; any
 * other field draws its option alone.
 */
function stateRenderer(
  entity: GenericDetailEntity,
  field: Field,
): DetailFieldRenderer<DetailRecord> {
  return (record, queryClient) => {
    const { state }: CompiledEntityPresentation = entityMetadata(
      queryClient,
      entity,
    ).summary;
    if (state?.field === field.key) {
      const declared = recordStateOf(queryClient, entity, record);
      return {
        value: declared ? (
          <StateBadge
            size="header"
            option={declared.option}
            phase={declared.phase}
            reason={declared.reason}
            wait={declared.wait}
            stalled={declared.stalled}
          />
        ) : (
          <NoneValue />
        ),
      };
    }
    const raw = readField(record, field);
    if (typeof raw !== "string") return { value: <NoneValue /> };
    const option = fieldOptions(queryClient, entity, field.key).find(
      (candidate) => candidate.value === raw,
    );
    return {
      value: (
        <StateBadge
          size="header"
          option={{ label: option?.label ?? raw, stage: option?.stage }}
          phase={option ? optionPhase(option) : "active"}
        />
      ),
    };
  };
}

/** A `ProgressValue` field as a full-width `ProgressMeter`, with the declared note. */
function progressRenderer(
  entity: GenericDetailEntity,
  field: Field,
): DetailFieldRenderer<DetailRecord> {
  return (record, queryClient) => {
    const value = progressValueSchema.safeParse(readField(record, field));
    if (!value.success) return { value: <NoneValue /> };
    const { progress }: CompiledEntityPresentation = entityMetadata(
      queryClient,
      entity,
    ).summary;
    const note =
      progress?.field === field.key && progress.note
        ? readPathValue(record, progress.note)
        : undefined;
    return {
      value: (
        <ProgressMeter
          value={value.data}
          variant="block"
          note={typeof note === "string" && note !== "" ? note : undefined}
          className="w-full max-w-80"
        />
      ),
    };
  };
}

/** A stored structure nothing else describes, printed readably where a declaration asks. */
function jsonRenderer(
  _entity: GenericDetailEntity,
  field: Field,
): DetailFieldRenderer<DetailRecord> {
  return (record) => {
    const value = readField(record, field);
    return {
      value:
        value === null || value === undefined ? (
          <NoneValue />
        ) : (
          <div className="max-h-80 max-w-full overflow-auto text-xs">
            <JsonRenderer input={value} />
          </div>
        ),
    };
  };
}

const SHARED = {
  state: stateRenderer,
  progress: progressRenderer,
  json: jsonRenderer,
} satisfies Record<
  SharedDetailRendererId,
  (
    entity: GenericDetailEntity,
    field: Field,
  ) => DetailFieldRenderer<DetailRecord>
>;

export const isSharedDetailRenderer = (
  id: string,
): id is SharedDetailRendererId => Object.hasOwn(SHARED, id);

/**
 * The shared renderer a field gets: a declared shared id, else the
 * field `presentation.state` or `presentation.progress` names.
 */
export function sharedDetailRenderer(
  queryClient: QueryClient,
  entity: GenericDetailEntity,
  field: Field,
): DetailFieldRenderer<DetailRecord> | undefined {
  const declared = field.display.renderer?.detail;
  if (declared !== null && declared !== undefined)
    return isSharedDetailRenderer(declared)
      ? SHARED[declared](entity, field)
      : undefined;
  const { state, progress }: CompiledEntityPresentation = entityMetadata(
    queryClient,
    entity,
  ).summary;
  if (state?.field === field.key) return SHARED.state(entity, field);
  if (progress?.field === field.key) return SHARED.progress(entity, field);
  return undefined;
}
