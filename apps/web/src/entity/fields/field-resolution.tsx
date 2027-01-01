import { entitySchema } from "@cubby/schemas/entity";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import {
  fieldEnvelopeFor,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import {
  FIELD_RESET_LABEL,
  fieldAssignmentActions,
  fieldMatchesReset,
} from "@cubby/schemas/field-envelope-presentation";
import { expenseShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { canEditListRow } from "~/entity/actions/server-action-state";
import { parseEntityEditUpdateInput } from "~/entity/editing/mutation-data";
import { useEntityCommands } from "~/entity/editing/use-entity-commands";
import { entityDetailLink, isBrowserRoutedEntity } from "~/entity/entities";
import type { StandardEntity } from "~/entity/entity-contracts";
import { generatedBrowserCrudEntities } from "~/entity/generated/entity-routes.gen";
import { entityMetadata } from "~/entity/metadata";
import { fieldEnvelopeAtPath } from "~/entity/read-path";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { spendingClassification } from "~/integrations/tanstack-query/generated/domains/spendingClassification.gen";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import type { BulkAction } from "~/ui/data-ink/table/bulk-actions.types";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";

const BULK_CHECK_CONCURRENCY = 4;

const resolutionPatchSchema = z.record(z.string(), z.json());
type ResolutionPatch = z.output<typeof resolutionPatchSchema>;

type RedundantResetCandidateField = EntityFieldModel["fields"][number] & {
  resolution: NonNullable<EntityFieldModel["fields"][number]["resolution"]>;
};

function redundantResetCandidates(
  queryClient: QueryClient,
  entity: StandardEntity,
  record: unknown,
): RedundantResetCandidateField[] {
  return entityMetadata(queryClient, entity).fields.fields.filter(
    (field): field is RedundantResetCandidateField => {
      const envelope = fieldEnvelopeFor(record, field.readKey ?? field.key);
      return (
        field.resolution?.redundancy === "eligible" &&
        envelope?.current.assignment?.kind === "value" &&
        envelope.current.controls.kind === "editable" &&
        envelope.current.controls.reset.kind === "available"
      );
    },
  );
}

function redundantResetPatch(
  envelope: ReadableFieldEnvelope,
  policy: NonNullable<EntityFieldModel["fields"][number]["resolution"]>,
): ResolutionPatch | null {
  return fieldMatchesReset(envelope, policy.labels)
    ? resolutionPatchSchema.parse(policy.reset)
    : null;
}

/** Check the whole selection before any writes. Expense categories use the
 * historical review so shared adjustments and undo cover the same group. */
export function useRedundantOverrideBulkActions<TData extends { id: string }>(
  entity: StandardEntity | undefined,
  confirm: (summary: string) => Promise<boolean>,
  listActions?: readonly string[],
): BulkAction<TData>[] {
  const commands = useEntityCommands(entity ?? "product");
  const { mutateAsync: apply } = useMutation(
    spendingClassification.apply.mutationOptions(),
  );
  const { mutate: undo } = useMutation({
    ...spendingClassification.apply.mutationOptions(),
    meta: { classificationUndo: true },
  });
  const queryClient = useQueryClient();
  return useMemo(() => {
    if (
      !entity ||
      (listActions !== undefined && !listActions.includes("edit")) ||
      !entityMetadata(queryClient, entity).fields.fields.some(
        (field) => field.resolution?.redundancy === "eligible",
      )
    )
      return [];
    // Keep category reviews separate from other edits to the same expense.
    // Any later edit invalidates the historical undo fingerprint.
    const action = (categoryOnly: boolean): BulkAction<TData> => {
      const eligible = (record: TData) =>
        canEditListRow(listActions, record)
          ? redundantResetCandidates(queryClient, entity, record).filter(
              (field) =>
                (entity === "expense" && field.key === "spendingCategoryId") ===
                categoryOnly,
            )
          : [];
      return {
        id: categoryOnly ? "use-inherited-categories" : "use-inherited-values",
        label: categoryOnly ? "Use inherited categories" : FIELD_RESET_LABEL,
        icon: <ResetIcon />,
        availability: (rows) =>
          rows.some((row) => eligible(row.original).length)
            ? { status: "available" }
            : { status: "hidden" },
        onExecute: async (rows) => {
          const candidates = rows.flatMap(({ original }) =>
            eligible(original).map((field) => ({ id: original.id, field })),
          );
          const checks = await mapConcurrently(
            candidates,
            BULK_CHECK_CONCURRENCY,
            async ({ id, field }) => {
              const { envelope } = await queryClient.fetchQuery({
                ...fieldExplanation.explain.queryOptions({
                  entityKind: entity,
                  entityId: id,
                  field: field.key,
                  surface: "detail",
                }),
                staleTime: 0,
              });
              const patch = redundantResetPatch(envelope, field.resolution);
              return patch && { id, field, patch };
            },
          );
          const patches = new Map<string, ResolutionPatch>();
          const expenseIds = [];
          const labels = new Set<string>();
          for (const check of checks) {
            if (!check) continue;
            const { id, field, patch } = check;
            labels.add(field.display.columnLabel ?? field.key);
            if (categoryOnly) {
              expenseIds.push(expenseShortcode.parse(id));
            } else {
              patches.set(id, { ...patches.get(id), ...patch });
            }
          }
          if (!labels.size) {
            toast.info("No overrides match their inherited values.");
            return { success: false };
          }
          const review = expenseIds.length
            ? await spendingClassification.preview.call({
                request: {
                  action: "expenses",
                  expenseIds,
                  spendingCategoryId: null,
                },
              })
            : null;
          if (review?.changedExpenseCount) {
            toast.error(
              "Resetting these categories together would change spending. Review them in Categories.",
            );
            return { success: false };
          }
          const count = new Set([...patches.keys(), ...expenseIds]).size;
          const summary = `Use inherited values for ${[...labels].join(", ")} on ${count} ${count === 1 ? "record" : "records"} where they match the current values.`;
          if (
            !(await confirm(
              review ? summary + " No spending allocations change." : summary,
            ))
          )
            return { success: false };
          if (review) {
            const { undo: inverse } = await apply({
              request: review.request,
              fingerprint: review.fingerprint,
            });
            toast.success("Expense categories now follow inherited values.", {
              action: inverse
                ? {
                    label: "Undo",
                    onClick: () =>
                      undo(inverse, {
                        onError: (error) => showErrorToast(error),
                      }),
                  }
                : undefined,
            });
          }
          const updates = await mapConcurrently(
            [...patches],
            BULK_CHECK_CONCURRENCY,
            async ([id, patch]) => ({
              operation: "update" as const,
              intent: "full" as const,
              id,
              data: await parseEntityEditUpdateInput(entity, patch),
            }),
          );
          const saved = new Set<string>();
          for (const update of updates) {
            try {
              await commands.submit(update);
              saved.add(update.id);
            } catch (error) {
              showErrorToast(
                error,
                `Reset confirmed for ${saved.size} of ${updates.length} records. ${getErrorMessage(error)}. Review the remaining selection before retrying.`,
              );
              return {
                success: false,
                succeededIds: rows
                  .filter((row) => saved.has(row.original.id))
                  .map((row) => row.id),
              };
            }
          }
          return { success: true };
        },
      };
    };
    return entity === "expense"
      ? [action(true), action(false)]
      : [action(false)];
  }, [apply, commands, confirm, entity, queryClient, undo, listActions]);
}

export function fieldResolutionFor(
  record: unknown,
  field: string,
  path?: string,
): ReadableFieldEnvelope | null {
  return (
    fieldEnvelopeFor(record, field) ??
    fieldEnvelopeFor(record, `${field}Id`) ??
    (path ? fieldEnvelopeAtPath(record, path) : undefined) ??
    null
  );
}

/** The manifest's resolution policy for a field, when it declares one. */
export function resolutionPolicyFor(
  queryClient: QueryClient,
  entity: string,
  field: string,
): EntityFieldModel["fields"][number]["resolution"] {
  const parsed = entitySchema.safeParse(entity);
  if (!parsed.success) return null;
  return (
    entityMetadata(queryClient, parsed.data).fields.fields.find(
      (candidate) => candidate.key === field,
    )?.resolution ?? null
  );
}

/** The shared marker for a value that is inherited, not set here: always
 * visible before the value in its 12px slot. */
export function InheritedMarker({ title }: { title?: string }) {
  return (
    <span
      className="inline-flex w-3 shrink-0 text-muted-foreground"
      title={title ?? "Inherited"}
      data-slot="inherited-marker"
      aria-label="Inherited"
    >
      ↳
    </span>
  );
}

/** Caption actions read as inline text links, not 24px buttons. */
export const resolutionActionClassName =
  "h-auto min-w-0 p-0 text-xs underline decoration-border underline-offset-4 hover:decoration-current";

/** Let Cubby decide / set to none / confirm links for a record addressed by
 * entity and shortcode (the explanation popover has no row record). */
export function FieldResolutionEntityActions({
  entity: candidateEntity,
  id,
  field,
  resolution,
}: {
  entity: string;
  id: string;
  field: string;
  resolution: ReadableFieldEnvelope;
}) {
  const queryClient = useQueryClient();
  const entity = generatedBrowserCrudEntities.find(
    (candidate) => candidate === candidateEntity,
  );
  if (!entity) return null;
  const policy = resolutionPolicyFor(queryClient, entity, field);
  const actions = fieldAssignmentActions(resolution, policy, field).map(
    (action) => ({
      ...action,
      patch: resolutionPatchSchema.parse(action.patch),
    }),
  );
  if (actions.length === 0) return null;
  return (
    <BoundFieldResolutionActions entity={entity} id={id} actions={actions} />
  );
}

function BoundFieldResolutionActions({
  entity,
  id,
  actions,
}: {
  entity: StandardEntity;
  id: string;
  actions: ReadonlyArray<{ label: string; patch: ResolutionPatch }>;
}) {
  const commands = useEntityCommands(entity);
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (patch: ResolutionPatch) => {
    setPending(true);
    setError(null);
    try {
      const execution = await commands.submit({
        operation: "update",
        intent: "full",
        id,
        data: await parseEntityEditUpdateInput(entity, patch),
      });
      // An ownership change can fold the record into the one already in its
      // slot; a detail page then follows the survivor.
      const survivor = "id" in execution ? execution.id : undefined;
      if (
        survivor &&
        survivor !== id &&
        isBrowserRoutedEntity(entity) &&
        pathname.endsWith(`/${id}`)
      )
        await navigate(entityDetailLink(entity, survivor));
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setPending(false);
    }
  };
  return (
    <>
      {actions.map((action) => (
        <Button
          key={action.label}
          type="button"
          variant="link"
          size="xs"
          className={resolutionActionClassName}
          disabled={pending}
          onClick={(event) => {
            event.stopPropagation();
            void submit(action.patch);
          }}
        >
          {action.label}
        </Button>
      ))}
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </>
  );
}
