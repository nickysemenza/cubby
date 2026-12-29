import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  shortcodeEntities,
  entityRoster,
  suggestionEntities,
} from "@cubby/schemas/entity-roster";
import {
  SWEEP_FAMILY_LABEL,
  type sweepFieldTargets,
} from "@cubby/schemas/run-fields";
import type { SweepStartInput } from "@cubby/schemas/sweep";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  skipToken,
  useQuery,
  useQueryClient,
  useQueries,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState, useMemo, type ReactNode } from "react";
import { z } from "zod";

import { entityMetadataQueryOptions } from "~/entity/metadata";
import { Picker } from "~/entity/picker/picker";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { DropdownMenuItem } from "~/ui/primitives/dropdown-menu";
import { ErrorDisplay, QueryError } from "~/ui/primitives/error-display";
import { Overlay } from "~/ui/surfaces/overlay";

type SweepFieldTarget = z.infer<typeof sweepFieldTargets>[number];
// Undefined filter values drop out, as they would on the wire.
const jsonFilters = z
  .record(z.string(), z.json().optional())
  .transform((filters) =>
    Object.fromEntries(
      Object.entries(filters).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, value]],
      ),
    ),
  );

/** Capability rosters do not load field definitions for unselected entities. */
const DECISION_ENTITY_OPTIONS = suggestionEntities.map((entity) => ({
  value: entity,
  label: entityRoster[entity].singular,
}));

const FAMILY_ROWS = [
  {
    family: "field",
    label: SWEEP_FAMILY_LABEL.field,
    hint: "categories and other decision fields",
  },
] as const;
type Family = (typeof FAMILY_ROWS)[number]["family"];

const FAMILY_NOUN = {
  field: "record",
  reconciliation: "scope",
} satisfies Record<SweepStartInput["families"][number]["family"], string>;

/** The dialog's starting scope; an entity list presets its own fields. */
export type FindSuggestionsPreset = {
  families?: readonly Family[];
  field?: {
    entity: ShortcodeEntity;
    fields?: readonly string[];
    /** The list's current filters, so the Sweep covers what is shown. */
    filters?: SweepFieldTarget["filters"];
  };
};

function FamilyRow({
  checked,
  onChecked,
  label,
  hint,
  children,
}: {
  checked: boolean;
  onChecked: (checked: boolean) => void;
  label: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2 gap-y-1.5 border-b py-2.5 last:border-b-0">
      <Checkbox
        checked={checked}
        onCheckedChange={onChecked}
        aria-label={label}
        className="mt-0.5"
      />
      <div className="text-sm">
        <span className="font-medium">{label}</span>{" "}
        <span className="text-muted-foreground">· {hint}</span>
      </div>
      {checked ? (
        <div className="col-start-2 flex flex-wrap items-center gap-2">
          {children}
        </div>
      ) : null}
    </div>
  );
}

/**
 * An entity list's way into a Sweep of its own decision fields, scoped to
 * the list's current filters; the started Sweep is followed on Suggestions.
 */
/**
 * A list's sweep over its current filters, as an `Actions` menu item. The dialog
 * is separate because it must outlive the menu that opened it.
 */
export function useFindSuggestionsAction({
  entity,
  filters,
}: {
  entity: ShortcodeEntity | null;
  filters: object;
}) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  if (
    entity === null ||
    !suggestionEntities.some((candidate) => candidate === entity)
  )
    return { menuItem: null, dialog: null };
  return {
    menuItem: (
      <DropdownMenuItem onClick={() => setOpen(true)}>
        Find suggestions
      </DropdownMenuItem>
    ),
    dialog: (
      <>
        {open ? (
          <FindSuggestionsDialog
            open
            onOpenChange={setOpen}
            preset={{
              families: ["field"],
              // The list's filter patch as the Sweep's JSON target filters.
              field: { entity, filters: jsonFilters.parse(filters) },
            }}
            onStarted={(runId) =>
              void navigate({
                to: "/work/handled",
                search: { sweep: runId },
              })
            }
          />
        ) : null}
      </>
    ),
  };
}

/**
 * Starts one Sweep over the chosen families and scopes. The estimate reads
 * the filtered record count before anything runs; Start creates the Sweep Run, whose
 * Steps show each family's progress and retry.
 */
export function FindSuggestionsDialog({
  open,
  onOpenChange,
  preset,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preset?: FindSuggestionsPreset;
  onStarted: (runId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [families, setFamilies] = useState<ReadonlySet<Family>>(
    () => new Set(preset?.families ?? FAMILY_ROWS.map((row) => row.family)),
  );
  const [fieldEntity, setFieldEntity] = useState<string | null>(
    preset?.field?.entity ?? null,
  );
  const [fields, setFields] = useState<string[]>([
    ...(preset?.field?.fields ?? []),
  ]);

  const toggle = (family: Family, checked: boolean) =>
    setFamilies((previous) => {
      const next = new Set(previous);
      if (checked) next.add(family);
      else next.delete(family);
      return next;
    });
  const selectedEntity = z.enum(shortcodeEntities).safeParse(fieldEntity).data;
  const metadataQueries = useMemo(
    () => (selectedEntity ? [entityMetadataQueryOptions(selectedEntity)] : []),
    [selectedEntity],
  );
  const metadata = useQueries({
    queries: metadataQueries,
    combine: (results) => ({
      primary: results[0]?.data?.primary,
      isSuccess: results[0]?.isSuccess ?? false,
      isPending: results[0]?.isPending ?? false,
      error: results[0]?.error ?? null,
      refetch: () => results[0]?.refetch(),
    }),
  });
  const metadataSlice = metadata.primary;
  const entityFields = useMemo(
    () =>
      metadataSlice?.fields.fields.flatMap((field) =>
        field.control?.suggest
          ? [{ value: field.key, label: field.label }]
          : [],
      ) ?? [],
    [metadataSlice],
  );
  const fieldsReady =
    !families.has("field") || !selectedEntity || metadata.isSuccess;
  const input: SweepStartInput | null =
    families.size && fieldsReady
      ? {
          families: FAMILY_ROWS.flatMap(
            ({ family }): SweepStartInput["families"] => {
              if (!families.has(family)) return [];
              return [
                {
                  family,
                  ...(fieldEntity
                    ? {
                        targets: [
                          {
                            entity: fieldEntity,
                            fields: fields.length
                              ? fields
                              : entityFields.map((field) => field.value),
                            filters:
                              fieldEntity === preset?.field?.entity
                                ? (preset.field.filters ?? {})
                                : {},
                          },
                        ],
                      }
                    : {}),
                },
              ];
            },
          ),
        }
      : null;
  const estimateOptions =
    open && input ? run.sweepEstimate.queryOptions(input) : undefined;
  const estimateFn = estimateOptions?.queryFn;
  const estimate = useQuery({
    queryKey: estimateOptions?.queryKey ?? ["sweepEstimate", "disabled"],
    queryFn:
      estimateOptions && estimateFn
        ? (context) =>
            estimateFn({ ...context, queryKey: estimateOptions.queryKey })
        : skipToken,
    meta: estimateOptions?.meta,
    staleTime:
      typeof estimateOptions?.staleTime === "function"
        ? undefined
        : estimateOptions?.staleTime,
    gcTime: estimateOptions?.gcTime,
  });

  return (
    <>
      <Overlay
        open={open}
        onOpenChange={onOpenChange}
        title="Find suggestions"
        description="Starts one Sweep. Each family runs as its own step, with its own progress and retry."
        size="md"
        primary={{
          label: "Start Sweep",
          pendingLabel: "Starting…",
          disabled:
            !input ||
            !estimate.data?.families.some((row) => row.records > 0) ||
            estimate.isError,
          onClick: async () => {
            if (!input) return;
            const { runId } = await run.sweep.call(input);
            void invalidateOperationTags(queryClient, ripple.runOnly);
            onOpenChange(false);
            onStarted(runId);
          },
        }}
      >
        <div>
          <FamilyRow
            {...FAMILY_ROWS[0]}
            checked={families.has("field")}
            onChecked={(checked) => toggle("field", checked)}
          >
            <Picker
              mode="choose"
              label="Entity"
              placeholder="All entities"
              className="w-44"
              clearable
              options={DECISION_ENTITY_OPTIONS}
              value={fieldEntity}
              onValueChange={(value) => {
                setFieldEntity(value);
                setFields([]);
              }}
            />
            {fieldEntity ? (
              <Picker
                multiple
                label="Decision fields"
                placeholder="All decision fields"
                className="w-56"
                options={entityFields}
                isLoading={metadata?.isPending}
                values={fields}
                onValuesChange={setFields}
              />
            ) : null}
            {preset?.field?.filters &&
            Object.keys(preset.field.filters).length &&
            fieldEntity === preset.field.entity ? (
              <span className="text-xs text-muted-foreground">
                Limited to the list's current filters
              </span>
            ) : null}
            {metadata?.error ? (
              <QueryError query={metadata} title="decision fields" />
            ) : null}
          </FamilyRow>
        </div>
        <div className="mt-3 rounded-md bg-muted px-3 py-2 text-xs">
          <p className="mb-1 font-medium">
            Estimate
            <span className="font-normal text-muted-foreground">
              {" "}
              before reusing existing answers
            </span>
          </p>
          {estimate.error ? (
            <ErrorDisplay error={estimate.error} title="Sweep estimate" />
          ) : families.size === 0 ? (
            <p className="text-muted-foreground">Choose at least one family.</p>
          ) : !fieldsReady ? (
            <p className="text-muted-foreground">
              {metadata.error
                ? "Decision fields unavailable."
                : "Loading decision fields…"}
            </p>
          ) : estimate.data ? (
            <ul aria-label="Sweep estimate" className="grid grid-cols-3 gap-2">
              {estimate.data.families.map((row) => (
                <li key={row.family} className="tabular-nums">
                  <span className="block font-medium">
                    {SWEEP_FAMILY_LABEL[row.family]}
                  </span>
                  {countLabel(row.records, FAMILY_NOUN[row.family], {
                    formatted: true,
                  })}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">Estimating…</p>
          )}
          <Description className="mt-1.5">
            Each field can ask a separate question. Cubby reuses current answers
            and queues new field questions when included usage runs out.
          </Description>
        </div>
      </Overlay>
    </>
  );
}
