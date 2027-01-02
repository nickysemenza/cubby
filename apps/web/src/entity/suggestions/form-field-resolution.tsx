import type { Entity } from "@cubby/schemas/entity";
import {
  type ReadableFieldEnvelope,
  fieldDecisionOf,
  fieldValueOf,
} from "@cubby/schemas/field-envelope";
import {
  FIELD_RESET_LABEL,
  fieldAssignmentActions,
  fieldSetNoneLabel,
  fieldLabelledDefault,
} from "@cubby/schemas/field-envelope-presentation";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type FieldValues,
  type Path,
  type PathValue,
  type UseFormReturn,
  useFormState,
  useFormContext,
  useWatch,
} from "react-hook-form";
import { z } from "zod";

import { ProjectSiteList } from "~/entity/components/project-sites";
import { entityDetailFor } from "~/entity/entity-detail";
import { readRecordField } from "~/entity/entity-references";
import {
  DecisionValue,
  FieldChain,
} from "~/entity/fields/explanation/decision-chain";
import { ExplanationEntityLink } from "~/entity/fields/explanation/explanation-primitives";
import { ResolutionEvidence } from "~/entity/fields/explanation/resolution-evidence";
import {
  WhyValue,
  ExplanationTechnicalDetails,
} from "~/entity/fields/explanation/why-value";
import {
  resolutionActionClassName,
  resolutionPolicyFor,
} from "~/entity/fields/field-resolution";
import { useEntityMetadata } from "~/entity/metadata";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";

import { useFieldSuggestionContext } from "./field-suggestion-provider";

const patchSchema = z.record(z.string(), z.json());

/** Form-local inheritance controls. Resolution policies remain manifest data;
 * this component only translates their reset/none patches into dirty RHF
 * writes so create and edit submit through the ordinary intent mutation. */
export function FormFieldResolution<TValues extends FieldValues>({
  form,
  field,
  entity,
}: {
  form: UseFormReturn<TValues>;
  field: string;
  entity?: Entity;
}) {
  const context = useFieldSuggestionContext();
  const resolvedEntity = entity ?? context?.entity;
  return resolvedEntity ? (
    <BoundFormFieldResolution
      form={form}
      field={field}
      entity={resolvedEntity}
    />
  ) : null;
}

function BoundFormFieldResolution<TValues extends FieldValues>({
  form,
  field,
  entity: resolvedEntity,
}: {
  form: UseFormReturn<TValues>;
  field: string;
  entity: Entity;
}) {
  const context = useFieldSuggestionContext();
  const metadata = useEntityMetadata(resolvedEntity);
  const [open, setOpen] = useState(false);
  const policy = useMemo(
    () =>
      metadata.fields.fields.find((candidate) => candidate.key === field)
        ?.resolution,
    [metadata, field],
  );
  // SAFETY: `field` comes from the mounted entity's declared form field model.
  const name = field as Path<TValues>;
  const value: unknown = useWatch({ control: form.control, name });
  const formState = useFormState({ control: form.control });
  const recordId = context?.recordId;
  const modeKey = Object.entries(policy?.reset ?? {}).find(
    ([, v]) => v === "inherit",
  )?.[0];
  // SAFETY: declared inheritance modes are sibling fields in this form.
  const mode = useWatch({
    control: form.control,
    name: (modeKey ?? field) as Path<TValues>,
    disabled: !modeKey,
  });
  const draft = formState.isDirty;
  const changed = form.getFieldState(name, formState);
  const sites = context?.entity === "project" && field === "locations";
  const savedMode = modeKey ? formState.defaultValues?.[modeKey] : undefined;
  const previousValue = useRef(JSON.stringify(value));
  const actionValue = useRef<string | undefined>(undefined);

  const nonePatch = useMemo(
    () => (policy?.none ? patchSchema.parse(policy.none) : null),
    [policy],
  );

  useEffect(() => {
    const serialized = JSON.stringify(value);
    if (serialized === previousValue.current) return;
    previousValue.current = serialized;
    const applied = actionValue.current;
    actionValue.current = undefined;
    if (applied === serialized) return;
    if (!(changed.isDirty || changed.isTouched) || !nonePatch) return;
    // Removing an added site restores the saved mode, including deliberate
    // None. Never turn an inherited list into a local empty override by accident.
    const emptySites = sites && Array.isArray(value) && value.length === 0;
    if (emptySites && formState.defaultValues?.[field] == null) {
      actionValue.current = JSON.stringify(null);
      form.resetField(name);
    }
    for (const [key, next] of Object.entries(
      emptySites && savedMode !== "explicit"
        ? (policy?.reset ?? {})
        : nonePatch,
    )) {
      if (key === field) continue;
      // SAFETY: the declaration-owned resolution patch is parsed above and
      // names fields in the same generated intent as this form.
      form.setValue(
        key as Path<TValues>,
        next as PathValue<TValues, Path<TValues>>,
        { shouldDirty: true },
      );
    }
  }, [
    changed.isDirty,
    changed.isTouched,
    field,
    form,
    nonePatch,
    value,
    sites,
    savedMode,
    policy,
    formState.defaultValues,
    name,
  ]);

  const explanation = useSavedExplanation(
    resolvedEntity,
    recordId,
    field,
    open,
  );
  if (!policy) return null;
  const saved = explanation.data?.envelope ?? context?.savedResolutions[field];
  const live = context?.resolutionFor(field);
  const resolution = saved ?? live;
  const inherited = modeKey
    ? mode === "inherit"
    : policy.reset[field] === null && !policy.none
      ? value == null
      : !changed.isDirty && resolution?.current.assignment?.kind === "inherit";
  const applyPatch = (input: unknown) => {
    const patch = patchSchema.parse(input);
    if (Object.hasOwn(patch, field)) {
      actionValue.current = JSON.stringify(patch[field]);
    }
    context?.clearAutoFilled(field);
    for (const [key, next] of Object.entries(patch)) {
      // SAFETY: the declaration-owned resolution patch is parsed above and
      // names fields in the same generated intent as this form.
      form.setValue(
        key as Path<TValues>,
        next as PathValue<TValues, Path<TValues>>,
        { shouldDirty: true, shouldTouch: true },
      );
    }
  };
  const actions = resolution
    ? fieldAssignmentActions(resolution, policy, field)
    : context?.mode === "edit"
      ? []
      : createActions(policy);
  const original = context?.savedResolutions[field]?.current.assignment?.kind;
  const showRestore =
    original === "inherit"
      ? !inherited
      : original === "none" && (inherited || changed.isDirty);
  const restore = () => {
    // Restore the actual empty baseline, including null vs [], for a clean undo.
    actionValue.current = JSON.stringify(formState.defaultValues?.[field]);
    form.resetField(name);
    // SAFETY: sibling mode from the same declaration as the field.
    if (modeKey)
      form.setValue(
        modeKey as Path<TValues>,
        savedMode as PathValue<TValues, Path<TValues>>,
        { shouldDirty: true },
      );
  };
  const draftActions = (
    <>
      {showRestore && (
        <Button type="button" variant="link" size="xs" onClick={restore}>
          {original === "none"
            ? "Restore none"
            : sites
              ? "Use parent sites"
              : "Undo override"}
        </Button>
      )}
      {actions
        .filter((action) => action.kind !== "keep-value" || !changed.isDirty)
        .filter(
          (action) =>
            !sites ||
            (action.kind === "set-none"
              ? inherited || (Array.isArray(value) && value.length > 0)
              : !inherited),
        )
        .map((action) => (
          <Button
            key={action.kind}
            type="button"
            size="xs"
            variant="link"
            className={resolutionActionClassName}
            onClick={() => applyPatch(action.patch)}
          >
            {sites && action.kind === "use-inherited"
              ? "Use parent sites"
              : action.label}
          </Button>
        ))}
    </>
  );
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={<Button type="button" variant="link" size="xs" />}
        >
          Why this value
        </PopoverTrigger>
        <PopoverContent className="max-h-[85dvh] w-[min(25rem,calc(100dvw-1rem))] overflow-y-auto">
          <PopoverTitle>Why this value</PopoverTitle>
          <div className="grid gap-2 pt-2">
            <h3 className="text-xs font-medium">
              {draft ? "Draft choice" : "Your choice"}
            </h3>
            {sites ? (
              <ProjectSites inherited={inherited} value={value} explain />
            ) : inherited ? (
              <span>Inherit</span>
            ) : (
              <DecisionValue
                entity={resolvedEntity}
                field={field}
                value={value ?? null}
              />
            )}
            <div className="flex flex-wrap gap-2">{draftActions}</div>
            {recordId && (
              <>
                <h3 className="text-xs font-medium">Saved decision</h3>
                {draft && (
                  <Description size="xs">
                    This chain reflects the saved record. Changes in this draft
                    may change the result.
                  </Description>
                )}
                {!explanation.data?.resolutionEvidence && (
                  <FieldChain
                    readOnly
                    entity={resolvedEntity}
                    id={recordId}
                    field={field}
                    envelope={saved ?? null}
                    data={explanation.data}
                  />
                )}
              </>
            )}
            {explanation.data && (
              <>
                <ResolutionEvidence
                  evidence={explanation.data.resolutionEvidence}
                  renderFieldWhy={(props) => <WhyValue {...props} />}
                />
                <ExplanationTechnicalDetails data={explanation.data} />
              </>
            )}
            {!recordId && (
              <Description size="xs">
                The full decision chain is available after saving.
              </Description>
            )}
            {explanation.isFetching && (
              <LoadingLine label="Loading saved evidence…" />
            )}
            {explanation.error && (
              <InlineLoadFailure
                error={explanation.error}
                title="saved evidence"
                isRetrying={explanation.isFetching}
                onRetry={() => void explanation.refetch()}
              />
            )}
          </div>
        </PopoverContent>
      </Popover>
      {sites ? (
        <div
          data-slot="field-source"
          className="grid min-w-0 gap-1 text-xs text-muted-foreground"
        >
          <ProjectSites
            inherited={inherited}
            value={value}
            changeHere={(effective) =>
              applyPatch({ ...nonePatch, [field]: effective })
            }
          />
          <div className="flex flex-wrap gap-x-2">{draftActions}</div>
        </div>
      ) : (
        <SourceLine
          resolution={resolution}
          entity={resolvedEntity}
          field={field}
          inherited={inherited}
          showSaved={draft && !live}
          showDefault={!modeKey && !changed.isDirty}
        />
      )}
    </>
  );
}

function useSavedExplanation(
  resolvedEntity: Entity,
  recordId: string | undefined,
  field: string,
  open: boolean,
) {
  const explanationQueries: ReturnType<
    typeof fieldExplanation.explain.queryOptions
  >[] = recordId
    ? [
        {
          ...fieldExplanation.explain.queryOptions({
            entityKind: resolvedEntity,
            entityId: recordId,
            field,
            surface: "detail",
          }),
          enabled: open,
          staleTime: 0,
          refetchOnMount: "always" as const,
        },
      ]
    : [];
  return useQueries({
    queries: explanationQueries,
    combine: (results) => ({
      data: results[0]?.data,
      isFetching: results[0]?.isFetching ?? false,
      error: results[0]?.error ?? null,
      refetch: () => results[0]?.refetch(),
    }),
  });
}

function SourceLine({
  resolution,
  entity: resolvedEntity,
  field,
  inherited,
  showSaved,
  showDefault,
}: {
  resolution: ReadableFieldEnvelope | null | undefined;
  entity: Entity;
  field: string;
  inherited: boolean;
  showSaved: boolean;
  showDefault: boolean;
}) {
  const labels = resolutionPolicyFor(
    useQueryClient(),
    resolvedEntity,
    field,
  )?.labels;
  const controls = resolution?.current.controls;
  const reset =
    controls?.kind === "editable" &&
    controls.reset.kind === "available" &&
    controls.reset.preview.kind === "ready"
      ? controls.reset.preview.result
      : null;
  const preview = inherited && reset ? { result: reset } : resolution;
  const provenance = preview ? fieldDecisionOf(preview)?.provenance : null;
  const source =
    provenance?.kind === "inherited" || provenance?.kind === "default"
      ? provenance.source
      : null;
  const effective = preview ? fieldValueOf(preview) : null;
  const showSource = source && (inherited || showDefault);
  if (!showSource && (!reset || inherited)) return null;
  return (
    <div
      data-slot="field-source"
      className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground"
    >
      {showSource && (
        <>
          {showSaved && <span>Saved source</span>}
          <DecisionValue
            entity={resolvedEntity}
            field={field}
            value={effective}
          />
          <span>
            From{" "}
            <ExplanationEntityLink
              entity={source.entityKind}
              id={source.entityId}
              name={source.name ?? undefined}
            />
          </span>
        </>
      )}
      {!inherited && reset && (
        <span>
          With inheritance ·{" "}
          <DecisionValue
            entity={resolvedEntity}
            field={field}
            value={fieldValueOf({ result: reset })}
          />{" "}
          {fieldLabelledDefault({ result: reset }, labels)}
        </span>
      )}
    </div>
  );
}

/** The parent's published result already includes its ancestors. Reuse the
 * picker's detail cache so a draft can change parents without changing them. */
function ProjectSites({
  inherited,
  value,
  explain,
  changeHere,
}: {
  inherited: boolean;
  value: unknown;
  explain?: boolean;
  changeHere?: (names: string[]) => void;
}) {
  const { control } = useFormContext();
  const { defaultValues } = useFormState({ control });
  const context = useFieldSuggestionContext();
  const saved = context?.savedResolutions.locations;
  const parentId = z
    .string()
    .catch("")
    .parse(useWatch({ control, name: "parentProjectId" }));
  const parent = useQuery(
    entityDetailFor("project").queryOptions(parentId, {
      enabled: Boolean(parentId),
    }),
  );
  const names = parent.data
    ? readRecordField(parent.data, "locations", z.array(z.string()).nullish())
    : null;
  const own =
    Array.isArray(value) && value.length > 0 ? (
      <ProjectSiteList names={value} />
    ) : null;
  const fromParent = !parentId ? (
    "No parent project"
  ) : parent.isPending ? (
    <LoadingLine label="Loading parent sites…" />
  ) : !parent.data ? (
    "Parent sites unavailable"
  ) : names?.length ? (
    <ProjectSiteList names={names} />
  ) : (
    "No inherited sites"
  );
  const parentLink = parentId && (
    <ExplanationEntityLink
      entity="project"
      id={parentId}
      name={
        parent.data
          ? readRecordField(parent.data, "name", z.string().nullish())
          : undefined
      }
    />
  );
  // Removing the parent materializes its effective list unless Sites was
  // edited too. Reflect the repository's detach behavior in the preview.
  if (
    !parentId &&
    defaultValues?.parentProjectId &&
    inherited &&
    saved?.current.assignment?.kind === "inherit"
  ) {
    const kept = z.array(z.string()).catch([]).parse(fieldValueOf(saved));
    return (
      <div className="grid gap-1">
        <span>Parent removed · Keeps the previously inherited sites here</span>
        <span>
          After save ·{" "}
          {kept.length ? <ProjectSiteList names={kept} /> : "No sites"}
        </span>
      </div>
    );
  }
  if (explain)
    return (
      <div className="grid gap-1 text-sm wrap-anywhere">
        <div>
          Parent {parentLink} · {fromParent}
        </div>
        <div>
          This project · {inherited ? "Inherit" : (own ?? "Explicitly none")}
        </div>
        <strong>
          After save ·{" "}
          {inherited
            ? parentId
              ? fromParent
              : "No sites"
            : (own ?? "No sites")}
        </strong>
      </div>
    );
  return (
    <div className="flex flex-wrap items-center gap-x-2 wrap-anywhere">
      {!inherited && (
        <span>{own ? "Set here" : "None, even if the parent has sites"}</span>
      )}
      {(inherited || parentId) && (
        <span>
          {inherited ? "" : "With inheritance · "}
          {fromParent} {parentId && <>from {parentLink}</>}
        </span>
      )}
      {inherited && names && names.length > 0 && (
        <Button
          type="button"
          variant="link"
          size="xs"
          onClick={() => changeHere?.(names)}
        >
          Change here
        </Button>
      )}
    </div>
  );
}

function createActions(
  policy: NonNullable<Parameters<typeof fieldAssignmentActions>[1]>,
) {
  const actions: ReturnType<typeof fieldAssignmentActions> = [];
  if (Object.keys(policy.reset).length)
    actions.push({
      kind: "use-inherited",
      label: FIELD_RESET_LABEL,
      patch: policy.reset,
    });
  if (policy.none)
    actions.push({
      kind: "set-none",
      label: fieldSetNoneLabel(policy),
      patch: policy.none,
    });
  return actions;
}
