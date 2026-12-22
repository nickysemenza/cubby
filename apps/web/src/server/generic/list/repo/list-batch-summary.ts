import type { Entity } from "@cubby/schemas/entity";
import type { EntityPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import { entityFieldByKey } from "@cubby/schemas/entity-fields";
import { entitySummary } from "@cubby/schemas/entity-summary";
import type { ListBatch } from "@cubby/schemas/pagination";
import { countLabel } from "@cubby/schemas/values/pluralize";

interface BatchOption {
  readonly value: string;
  readonly label: string;
  readonly phase?: EntityPhase;
  readonly stage?: string;
}

const PHASE_ORDER = ["needs", "active", "finished"] as const;

/** A roster field's options: its select options, else its display options. */
function rosterOptions(
  entity: Entity,
  key: string | undefined,
): readonly BatchOption[] {
  const field = key ? entityFieldByKey(entity, key) : undefined;
  return field?.control?.options ?? field?.display.valueOptions ?? [];
}

/**
 * A batch row's words, which both clients show as they are: "16 Email imports",
 * its members by state, and the state its badge draws. The most urgent phase
 * leads; a state that declares no phase, or that the roster does not name,
 * counts as finished.
 */
export function listBatchSummary(
  entity: Entity,
  by: string,
  batch: Omit<ListBatch, "summary">,
): NonNullable<ListBatch["summary"]> {
  const kind = rosterOptions(entity, by).find(
    ({ value }) => value === batch.value,
  );
  const states = rosterOptions(entity, entitySummary[entity].state?.field);
  const rank = (option: BatchOption) =>
    PHASE_ORDER.indexOf(option.phase ?? "finished");
  const counted = Object.entries(batch.states)
    .filter(([, count]) => count > 0)
    .map(([value, count]) => ({
      count,
      option: states.find((option) => option.value === value) ?? {
        value,
        label: value,
      },
    }))
    .sort(
      (left, right) =>
        rank(left.option) - rank(right.option) ||
        left.option.value.localeCompare(right.option.value),
    );
  return {
    title: countLabel(
      batch.count,
      kind?.label ?? entitySummary[entity].singular,
    ),
    states: counted
      .map(({ option, count }) => `${count} ${option.label.toLowerCase()}`)
      .join(", "),
    leadState: counted[0]?.option.value ?? null,
    failedCount: counted.reduce(
      (sum, { option, count }) => sum + (option.stage === "stuck" ? count : 0),
      0,
    ),
  };
}
