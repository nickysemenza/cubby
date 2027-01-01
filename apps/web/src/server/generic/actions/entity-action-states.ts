import {
  actionAvailabilityRuleFor,
  createAvailabilityRuleFor,
  type EntityActionState,
} from "@cubby/schemas/action-availability";
import type { Entity } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entitySummary } from "@cubby/schemas/entity-summary";
import {
  RUN_ROW_COMMANDS,
  runCommand,
  runCommandRefusals,
} from "@cubby/schemas/run-commands";
import { z } from "zod";

import { readPathValue } from "~/entity/read-path";

/**
 * The verbs a record of `entity` offers anywhere: the resolved record page's
 * verbs (`edit`, `delete`, declared hero verbs), then the list verbs
 * (declared, `bulkEdit`, `merge`, `delete`). Capability gating already
 * happened in the manifest compiler, so every id here can apply.
 */
const entityActionIds = (
  entity: Entity,
  additionalActions: readonly string[] = [],
): readonly string[] => {
  const summary = entitySummary[entity];
  return [
    ...new Set<string>([
      ...summary.page.actions,
      ...summary.list.actions,
      ...additionalActions,
    ]),
  ];
};

const present = (value: unknown) =>
  value !== null &&
  value !== undefined &&
  value !== "" &&
  !(Array.isArray(value) && value.length === 0);

const firstKey = (path: string) => path.split(/[.[]/u, 1)[0]!;

/**
 * The action-state port: a Run's read fills `availableCommands` with the
 * commands it accepts from this reader, and `commandRefusals` with the
 * member-facing reason a row verb is missing from it. Rows, bulk selection
 * and the detail read all take a verb's state from here, so none restates a
 * rule; `run.command` checks again inside its write.
 */
const COMMAND_FIELDS = ["availableCommands", "commandRefusals"] as const;
const offeredCommands = z.object({
  availableCommands: z.array(runCommand),
  commandRefusals: runCommandRefusals.nullish(),
});

const readsCommands = (entity: Entity) =>
  entityFieldModels[entity].fields.some(
    ({ key }: { readonly key: string }) => key === COMMAND_FIELDS[0],
  );

/**
 * The row fields the entity's availability rules read. A narrow
 * (`fields`) list read adds them so its rows evaluate the same as a full one.
 */
export const entityActionReadFields = (
  entity: Entity,
  additionalActions?: readonly string[],
): string[] => [
  ...new Set([
    ...entityActionIds(entity, additionalActions).flatMap((id) => {
      const rule = actionAvailabilityRuleFor(id);
      return [rule?.requires?.path, rule?.unlessValue?.path].flatMap((path) =>
        path === undefined ? [] : [firstKey(path)],
      );
    }),
    ...(readsCommands(entity) ? COMMAND_FIELDS : []),
  ]),
];

/** Verb id to its refusal (null: it can run), for verbs that need domain state. */
const domainRefusals = (
  entity: Entity,
  record: unknown,
): Readonly<Record<string, string | null>> => {
  if (!readsCommands(entity)) return {};
  const read = offeredCommands.safeParse({
    availableCommands: readPathValue(record, COMMAND_FIELDS[0]),
    commandRefusals: readPathValue(record, COMMAND_FIELDS[1]),
  }).data;
  // A read that carries no commands offers none; it never means "allowed".
  return Object.fromEntries(
    RUN_ROW_COMMANDS.map((id) => [
      id,
      read?.availableCommands.some((command) => command.id === id)
        ? null
        : (read?.commandRefusals?.[id] ?? "This Run cannot do that now."),
    ]),
  );
};

const ruleReason = (
  rule: ReturnType<typeof actionAvailabilityRuleFor>,
  record: unknown,
): string | null =>
  rule?.requires && !present(readPathValue(record, rule.requires.path))
    ? rule.requires.reason
    : rule?.unlessValue &&
        readPathValue(record, rule.unlessValue.path) === rule.unlessValue.value
      ? rule.unlessValue.reason
      : null;

/**
 * The page's own answer: every roster verb, then whether each related record
 * its sections can add (`create:<entity>`) may be added to this one. A client
 * shows Add only on an explicit yes.
 */
export const recordPageActionStates = (
  entity: Entity,
  record: unknown,
): EntityActionState[] => [
  ...entityActionStates(entity, record),
  ...[
    ...new Set(
      entitySummary[entity].page.sections
        .flatMap(({ empty }) => [empty.keep, ...empty.offer])
        .filter(
          (action): action is string =>
            action !== null && action.startsWith("create:"),
        ),
    ),
  ].map((id) => {
    const reason = ruleReason(createAvailabilityRuleFor(entity, id), record);
    return { id, enabled: reason === null, reason };
  }),
];

/** Every roster verb's state for one public (enveloped) record. */
export const entityActionStates = (
  entity: Entity,
  record: unknown,
  additionalActions?: readonly string[],
): EntityActionState[] => {
  const ported = domainRefusals(entity, record);
  return entityActionIds(entity, additionalActions).map((id) => {
    if (Object.hasOwn(ported, id)) {
      const reason = ported[id] ?? null;
      return { id, enabled: reason === null, reason };
    }
    const reason = ruleReason(actionAvailabilityRuleFor(id), record);
    return { id, enabled: reason === null, reason };
  });
};

/** A page of records with their `actions`; pure, so a page costs no query. */
export const withEntityActionStates = <Row extends object>(
  entity: Entity,
  rows: readonly Row[],
  additionalActions?: readonly string[],
): Array<Row & { actions: EntityActionState[] }> =>
  rows.map((row) => ({
    ...row,
    actions: entityActionStates(entity, row, additionalActions),
  }));
