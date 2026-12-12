import type {
  StructuredField,
  StructuredNode,
  StructuredOption,
  StructuredValueSchema,
} from "@cubby/schemas/structured-value-schema";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import {
  type ComponentProps,
  type ComponentType,
  createContext,
  lazy,
  Suspense,
  useContext,
  useId,
  type ReactNode,
} from "react";
import {
  Controller,
  get,
  useFormState,
  useController,
  useWatch,
  type FieldError,
  type FieldValues,
  type UseFormReturn,
} from "react-hook-form";
import { z } from "zod";

import { ArrayFieldManager } from "~/ui/forms/array-field-manager";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import {
  NullableNumericField,
  PlainDateField,
  UnifiedTextField,
} from "~/ui/forms/form-utils";
import { Picker } from "~/ui/forms/picker";
import { isReferencePickerEntity } from "~/ui/forms/reference-picker-entities";
import { RemoveButton } from "~/ui/forms/remove-button";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";

import {
  collectionEditSchema,
  type CollectionDescriptor,
  type CollectionRow,
} from "./collection-edit";
import { useDisplaysFieldError } from "./displayed-errors";
import type { SearchProviderFor } from "./entity-primitive-fields-core";
import { OptionSelectField } from "./option-select-field";
import type {
  StructuredArrayRowReferenceTitle,
  StructuredReferencePicker,
} from "./structured-reference-field";
import {
  blank,
  blankCase,
  isDrawn,
  pairFields,
  rowReference,
  rowTitle,
} from "./structured-value";

const LazyStructuredReferencePicker = lazy(() =>
  import("./structured-reference-field").then((module) => ({
    default: module.StructuredReferencePicker,
  })),
);

const LazyStructuredArrayRowReferenceTitle = lazy(() =>
  import("./structured-reference-field").then((module) => ({
    default: module.StructuredArrayRowReferenceTitle,
  })),
);

export interface StructuredReferenceRenderers {
  readonly ReferencePicker: ComponentType<
    ComponentProps<typeof StructuredReferencePicker>
  >;
  readonly ArrayRowReferenceTitle: ComponentType<
    ComponentProps<typeof StructuredArrayRowReferenceTitle>
  >;
  readonly wrapInSuspense: boolean;
}

const lazyReferenceRenderers: StructuredReferenceRenderers = {
  ReferencePicker: LazyStructuredReferencePicker,
  ArrayRowReferenceTitle: LazyStructuredArrayRowReferenceTitle,
  wrapInSuspense: true,
};

/**
 * The one structured-value editor, drawn from a field's generated `StructuredValueSchema` (the
 * same description CubbyKit's `StructuredValueEditor` draws), so a new structured field is a
 * declaration, not a form. Every control is an existing form primitive bound to a nested
 * react-hook-form path (`sourceClaims.0.normalizedEvidence.amount`), so a server issue lands on the
 * position it names and an untouched hidden key (a row id, a claim's `sourceKey`) rides along in the
 * form value. Validation stays server-side.
 */
type Form = UseFormReturn<FieldValues>;
type NodeProps = {
  form: Form;
  path: string;
  label: string;
  schema: StructuredValueSchema;
  /** The input schema rejects this key absent; an optional one may be cleared. */
  required: boolean;
  arrayLabels?: { title?: string; add?: string; remove?: string };
  /** A top-level text value's placeholder; nested controls draw none. */
  placeholder?: string;
};

// SAFETY: a nested structured path (`rows.0.unit`) is a runtime string, and the form's
// field-path type cannot express a roster that is only known from the generated schema.
const asPath = (path: string) => path as never;

const singular = (label: string) =>
  label.length > 1 && label.endsWith("s") ? label.slice(0, -1) : label;

/** A label inside a sentence: lowercased, keeping an acronym (`External IDs` -> `external IDs`). */
const inSentence = (label: string) =>
  label
    .split(" ")
    .map((word) =>
      word.length > 1 && /^[A-Z]{2,}s?$/u.test(word)
        ? word
        : word.toLowerCase(),
    )
    .join(" ");

/** Whether a record is being created; a `createOnly` value is locked once it exists. */
const CreatingContext = createContext(true);
const ReferenceSearchContext = createContext<SearchProviderFor | undefined>(
  undefined,
);
const ReferenceRenderersContext = createContext<StructuredReferenceRenderers>(
  lazyReferenceRenderers,
);

export function StructuredValueFieldCore({
  form,
  name,
  label,
  schema,
  creating = true,
  searchProviderFor,
  arrayLabels,
  collection,
  rowHelper,
  rowSummary,
  newRow,
  placeholder,
  referenceRenderers = lazyReferenceRenderers,
}: {
  form: Form;
  name: string;
  label: string;
  schema: StructuredValueSchema;
  placeholder?: string;
  creating?: boolean;
  searchProviderFor?: SearchProviderFor;
  arrayLabels?: NodeProps["arrayLabels"];
  collection?: CollectionDescriptor;
  rowHelper?: (path: string) => ReactNode;
  rowSummary?: (row: CollectionRow) => ReactNode;
  newRow?: (row: CollectionRow) => CollectionRow;
  referenceRenderers?: StructuredReferenceRenderers;
}) {
  return (
    <CreatingContext.Provider value={creating}>
      <ReferenceRenderersContext.Provider value={referenceRenderers}>
        <ReferenceSearchContext.Provider value={searchProviderFor}>
          {collection ? (
            <CollectionEditor
              form={form}
              path={name}
              label={label}
              schema={schema}
              required
              collection={collection}
              rowHelper={rowHelper}
              rowSummary={rowSummary}
              newRow={newRow}
            />
          ) : (
            <NodeEditor
              form={form}
              path={name}
              label={label}
              schema={schema}
              required
              arrayLabels={arrayLabels}
              placeholder={placeholder}
            />
          )}
        </ReferenceSearchContext.Provider>
      </ReferenceRenderersContext.Provider>
    </CreatingContext.Provider>
  );
}

function CollectionEditor({
  collection,
  rowHelper,
  rowSummary,
  newRow,
  ...props
}: NodeProps & {
  collection: CollectionDescriptor;
  rowHelper?: (path: string) => ReactNode;
  rowSummary?: (row: CollectionRow) => ReactNode;
  newRow?: (row: CollectionRow) => CollectionRow;
}) {
  // Rows are one atomic intent value; recursive dirty tracking must not split
  // immutable identities from nullable removal values during a refresh.
  useController({
    control: props.form.control,
    name: `${props.path}.collectionEdit.rows`,
  });
  useDisplaysFieldError(props.form.control, props.path);
  const raw = useWatch({ control: props.form.control, name: props.path });
  const { errors } = useFormState({
    control: props.form.control,
    name: props.path,
  });
  // RHF 7.91's `get` defaults to `unknown`; name the FieldError result.
  const error = z
    .string()
    .safeParse(
      get<typeof errors, FieldError | undefined>(errors, props.path)?.message,
    ).data;
  const parsed = collectionEditSchema.safeParse(raw);
  const rowNoun = inSentence(singular(props.label));
  if (!parsed.success)
    return (
      <p role="alert">
        Load the saved {inSentence(props.label)} before editing them.
      </p>
    );
  if (
    !("array" in props.schema.node) ||
    !("object" in props.schema.node.array.item.node)
  )
    throw new Error(`Collection ${props.path} needs record rows.`);
  const item = props.schema.node.array.item;
  const fields = props.schema.node.array.item.node.object.fields;
  const state = parsed.data.collectionEdit;
  const writeRows = (rows: typeof state.rows) =>
    props.form.setValue(`${props.path}.collectionEdit.rows`, rows, {
      shouldDirty: true,
    });
  const updateRow = (
    index: number,
    patch: Partial<(typeof state.rows)[number]>,
  ) =>
    writeRows(
      state.rows.map((row, rowIndex) =>
        rowIndex === index ? { ...row, ...patch } : row,
      ),
    );
  const summary = (row: CollectionRow) =>
    rowSummary?.(row) ??
    collection.key.map((key) => String(row[key] ?? "")).join(" · ");
  return (
    <fieldset className="min-w-0 space-y-3">
      <legend className="text-xs font-medium">{props.label}</legend>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {state.rows.map((row, index) => {
        const rowPath = `${props.path}.collectionEdit.rows.${index}`;
        const editing = row.baseline === null || row.replacing;
        const noun = `${props.label} ${index + 1}`;
        return (
          <div key={row.localKey} className="space-y-2 border-b pb-3">
            {row.baseline !== null && (
              <div className="text-xs break-all">
                {row.value === null
                  ? "Remove: "
                  : row.replacing
                    ? "Replace: "
                    : "Saved: "}
                {summary(row.baseline)}
              </div>
            )}
            {row.value === null ? (
              <Description size="xs">
                Removal will be applied on Save. If this is primary, the saved
                result selects a survivor.
              </Description>
            ) : (
              <>
                {editing ? (
                  <>
                    {fields
                      .filter((field) => field.key !== collection.primary?.key)
                      .map((field) => (
                        <NodeEditor
                          key={field.key}
                          {...props}
                          path={`${rowPath}.value.${field.key}`}
                          label={field.label}
                          schema={field.schema}
                          required={field.required}
                        />
                      ))}
                    {rowHelper?.(`${rowPath}.value`)}
                    {row.baseline !== null && (
                      <div className="text-xs break-all">
                        With: {summary(row.value)}
                      </div>
                    )}
                  </>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  {row.baseline !== null && !row.replacing && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={`Replace ${noun}`}
                      onClick={() => updateRow(index, { replacing: true })}
                    >
                      Replace
                    </Button>
                  )}
                  {collection.primary && (
                    <>
                      <span className="text-xs text-muted-foreground">
                        {row.primaryIntent
                          ? "Make primary on Save"
                          : row.baseline?.[collection.primary.key] === true
                            ? "Primary"
                            : row.baseline === null
                              ? "Add preserves the saved primary"
                              : "Secondary"}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`Make ${noun} primary`}
                        disabled={row.primaryIntent}
                        onClick={() => {
                          const primary = collection.primary;
                          if (!primary || !row.value) return;
                          writeRows(
                            state.rows.map((other, otherIndex) =>
                              other.value &&
                              primary.scope.every(
                                (key) =>
                                  other.value?.[key] === row.value?.[key],
                              )
                                ? {
                                    ...other,
                                    primaryIntent: otherIndex === index,
                                  }
                                : other,
                            ),
                          );
                        }}
                      >
                        Make primary
                      </Button>
                    </>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove ${noun}`}
                    onClick={() => updateRow(index, { value: null })}
                  >
                    Remove
                  </Button>
                </div>
              </>
            )}
          </div>
        );
      })}
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => {
          const value = z.record(z.string(), z.json()).parse(blank(item, true));
          writeRows([
            ...state.rows,
            {
              localKey: crypto.randomUUID(),
              baseline: null,
              value: newRow?.(value) ?? value,
              primaryIntent: false,
              replacing: false,
            },
          ]);
        }}
      >
        Add {rowNoun}
      </Button>
    </fieldset>
  );
}

/** An amount or any composite value is added and removed as a whole when it may be `null`. */
const addedAsWhole = (node: StructuredNode) =>
  "amount" in node ||
  "object" in node ||
  "array" in node ||
  "map" in node ||
  "variant" in node;

function NodeEditor(props: NodeProps) {
  const { schema } = props;
  if (!isDrawn(schema)) return null;
  const body =
    schema.nullable && addedAsWhole(schema.node) ? (
      <NullableWhole {...props} />
    ) : (
      <NodeBody {...props} />
    );
  return schema.notice === undefined ? (
    body
  ) : (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">{schema.notice}</p>
      {body}
    </div>
  );
}

function NullableWhole(props: NodeProps) {
  const { form, path, label, schema } = props;
  const value = useWatch({ control: form.control, name: path });
  const noun = label ? singular(label).toLowerCase() : "value";
  if (value === null || value === undefined)
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="self-start"
        onClick={() =>
          form.setValue(path, blank(schema, true), {
            shouldDirty: true,
          })
        }
      >
        <PlusIcon className="mr-2 size-3.5" />
        Add {noun}
      </Button>
    );
  return (
    <div className="space-y-2">
      <NodeBody {...props} />
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="self-start"
        onClick={() => form.setValue(path, null, { shouldDirty: true })}
      >
        Remove {noun}
      </Button>
    </div>
  );
}

function NodeBody(props: NodeProps) {
  const { node } = props.schema;
  if ("text" in node)
    return <TextEditor {...props} format={node.text.format} />;
  if ("number" in node)
    return (
      <NullableNumericField
        form={props.form}
        name={asPath(props.path)}
        label={props.label}
        placeholder=""
        step={node.number.integer ? "1" : "any"}
      />
    );
  if ("boolean" in node) return <BooleanEditor {...props} />;
  if ("enum" in node)
    return (
      <OptionSelectField
        form={props.form}
        name={asPath(props.path)}
        label={props.label}
        options={node.enum.options}
        nullable={props.schema.nullable}
      />
    );
  if ("reference" in node)
    return <ReferenceEditor {...props} entity={node.reference.entity} />;
  if ("amount" in node)
    return <AmountEditor {...props} upper={node.amount.upper} />;
  if ("object" in node)
    return <ObjectEditor {...props} fields={node.object.fields} />;
  if ("array" in node) return <ArrayEditor {...props} item={node.array.item} />;
  if ("map" in node)
    return <MapEditor {...props} keys={node.map.keys} item={node.map.value} />;
  if ("variant" in node)
    return (
      <VariantEditor
        {...props}
        discriminator={node.variant.discriminator}
        cases={node.variant.cases}
      />
    );
  return null;
}

function TextEditor({
  form,
  path,
  label,
  schema,
  required,
  placeholder,
  format,
}: NodeProps & { format: string | null }) {
  if (format === "date")
    return (
      <PlainDateField
        form={form}
        name={asPath(path)}
        label={label}
        clearable={schema.nullable || !required}
      />
    );
  return (
    <UnifiedTextField
      form={form}
      name={asPath(path)}
      label={label}
      placeholder={placeholder ?? ""}
      nullable={schema.nullable}
    />
  );
}

function BooleanEditor({ form, path, label }: NodeProps) {
  const controlId = useId();
  return (
    <Controller
      control={form.control}
      name={asPath(path)}
      render={({ field, fieldState }) => (
        <FormFieldGroup
          htmlFor={controlId}
          label={label}
          invalid={fieldState.invalid}
          error={fieldState.error}
        >
          <Row gap="sm" align="start">
            <Checkbox
              id={controlId}
              checked={field.value === true}
              name={field.name}
              onBlur={field.onBlur}
              ref={field.ref}
              onCheckedChange={(checked) => field.onChange(checked)}
              aria-invalid={fieldState.invalid}
            />
          </Row>
        </FormFieldGroup>
      )}
    />
  );
}

function ReferenceEditor({
  form,
  path,
  label,
  schema,
  required,
  entity,
}: NodeProps & { entity: string }) {
  const searchProviderFor = useContext(ReferenceSearchContext);
  const { ReferencePicker, wrapInSuspense } = useContext(
    ReferenceRenderersContext,
  );
  if (!isReferencePickerEntity(entity))
    return (
      <UnifiedTextField
        form={form}
        name={asPath(path)}
        label={label}
        placeholder={`${label} code`}
        nullable={schema.nullable}
      />
    );
  const picker = (
    <ReferencePicker
      form={form}
      path={path}
      label={label}
      entity={entity}
      clearable={schema.nullable || !required}
      searchProviderFor={searchProviderFor}
    />
  );
  return wrapInSuspense ? (
    <Suspense fallback={null}>{picker}</Suspense>
  ) : (
    picker
  );
}

function AmountEditor({
  form,
  path,
  label,
  upper,
}: Pick<NodeProps, "form" | "path" | "label"> & { upper: boolean }) {
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-end gap-2">
      <div className="min-w-24 flex-1">
        <NullableNumericField
          form={form}
          name={asPath(`${path}.value`)}
          label={label}
          placeholder=""
          step="any"
        />
      </div>
      {upper ? (
        <div className="min-w-24 flex-1">
          <NullableNumericField
            form={form}
            name={asPath(`${path}.upperValue`)}
            label={`${label} up to`}
            placeholder=""
            step="any"
          />
        </div>
      ) : null}
      <div className="min-w-24 flex-1">
        <UnifiedTextField
          form={form}
          name={asPath(`${path}.unit`)}
          label={`${label} unit`}
          placeholder=""
        />
      </div>
    </div>
  );
}

function FieldRows({
  form,
  path,
  fields,
}: {
  form: Form;
  path: string;
  fields: readonly StructuredField[];
}) {
  return (
    <>
      {fields
        .filter((field) => isDrawn(field.schema))
        .map((field) => (
          <NodeEditor
            key={field.key}
            form={form}
            path={`${path}.${field.key}`}
            label={field.label}
            schema={field.schema}
            required={field.required}
          />
        ))}
    </>
  );
}

function ObjectEditor({
  form,
  path,
  label,
  schema,
  fields,
}: NodeProps & { fields: readonly StructuredField[] }) {
  const pair = pairFields(schema);
  return (
    <fieldset
      className="min-w-0 flex-1 space-y-3"
      // The field's own fieldset already names the top-level object.
      aria-label={path.includes(".") && label ? label : undefined}
    >
      {pair ? (
        <>
          <PairRow form={form} path={path} pair={pair} />
          <FieldRows
            form={form}
            path={path}
            fields={fields.filter(
              (field) => field.key !== pair[0].key && field.key !== pair[1].key,
            )}
          />
        </>
      ) : (
        <FieldRows form={form} path={path} fields={fields} />
      )}
    </fieldset>
  );
}

/**
 * A `pair` layout's two sides on one line joined by `=` (`1 cup = 120 g`), the dense shape a
 * conversion reads as. Each side is still its own control at its own path.
 */
function PairRow({
  form,
  path,
  pair,
}: {
  form: Form;
  path: string;
  pair: readonly [StructuredField, StructuredField];
}) {
  const [left, right] = pair;
  const side = (field: StructuredField) => (
    <div className="flex min-w-[11rem] flex-1">
      {"amount" in field.schema.node ? (
        <AmountEditor
          form={form}
          path={`${path}.${field.key}`}
          label={field.label}
          upper={field.schema.node.amount.upper}
        />
      ) : (
        <NodeEditor
          form={form}
          path={`${path}.${field.key}`}
          label={field.label}
          schema={field.schema}
          required={field.required}
        />
      )}
    </div>
  );
  return (
    <div className="flex flex-wrap items-end gap-2">
      {side(left)}
      <span aria-hidden className="pb-2 text-muted-foreground">
        =
      </span>
      {side(right)}
    </div>
  );
}

function ArrayEditor({
  form,
  path,
  label,
  item,
  arrayLabels,
}: NodeProps & { item: StructuredValueSchema }) {
  const rowLabel = singular(label);
  const scalar = !("object" in item.node) && !("variant" in item.node);
  return (
    <ArrayFieldManager
      form={form}
      name={path}
      title={arrayLabels?.title ?? (label || "Items")}
      addButtonText={arrayLabels?.add ?? `Add ${inSentence(rowLabel)}`}
      removeButtonLabel={arrayLabels?.remove}
      emptyValue={blank(item, true)}
    >
      {(_row, index) => (
        <div className="min-w-0 flex-1 space-y-3">
          {scalar ? null : (
            <ArrayRowTitle
              form={form}
              path={`${path}.${index}`}
              item={item}
              fallback={`${rowLabel} ${index + 1}`}
            />
          )}
          <NodeEditor
            form={form}
            path={`${path}.${index}`}
            label={scalar ? `${rowLabel} ${index + 1}` : ""}
            schema={item}
            required
          />
        </div>
      )}
    </ArrayFieldManager>
  );
}

/** A composite row is titled by what it holds (a section's title, a line's ingredient, a
 * conversion's `A = B`), so a long list reads without opening each row; an empty row keeps its
 * number. A referenced record titles the row by its name, resolved through the same cached detail
 * read its picker uses, never by its code. */
function ArrayRowTitle({
  form,
  path,
  item,
  fallback,
}: {
  form: Form;
  path: string;
  item: StructuredValueSchema;
  fallback: string;
}) {
  const { ArrayRowReferenceTitle, wrapInSuspense } = useContext(
    ReferenceRenderersContext,
  );
  const value = z
    .json()
    .safeParse(useWatch({ control: form.control, name: path }));
  const reference = value.success ? rowReference(value.data, item) : null;
  const pickable =
    reference !== null && isReferencePickerEntity(reference.entity)
      ? reference.entity
      : undefined;
  const plainHeading = (
    <h4 className="my-0 truncate text-xs font-medium text-muted-foreground">
      {(value.success ? rowTitle(value.data, item) : null) ?? fallback}
    </h4>
  );
  if (!pickable || !reference || !value.success) return plainHeading;
  const titleNode = (
    <ArrayRowReferenceTitle
      entity={pickable}
      referenceId={reference.id}
      value={value.data}
      item={item}
      fallback={fallback}
    />
  );
  return wrapInSuspense ? (
    <Suspense fallback={plainHeading}>{titleNode}</Suspense>
  ) : (
    titleNode
  );
}

const presentKeys = (value: unknown) => {
  const parsed = z.record(z.string(), z.json()).safeParse(value);
  return parsed.success ? Object.keys(parsed.data) : [];
};

function MapEditor({
  form,
  path,
  label,
  keys,
  item,
}: NodeProps & {
  keys: readonly StructuredOption[];
  item: StructuredValueSchema;
}) {
  const value = useWatch({ control: form.control, name: path });
  const present = presentKeys(value);
  const absent = keys.filter((key) => !present.includes(key.value));
  const withEntry = (key: string, entry: ReturnType<typeof blank>) =>
    form.setValue(
      path,
      {
        ...z.record(z.string(), z.json()).catch({}).parse(value),
        [key]: entry,
      },
      { shouldDirty: true },
    );
  const withoutEntry = (key: string) =>
    form.setValue(
      path,
      Object.fromEntries(
        Object.entries(
          z.record(z.string(), z.json()).catch({}).parse(value),
        ).filter(([entry]) => entry !== key),
      ),
      { shouldDirty: true },
    );
  return (
    <div className="space-y-2">
      {label ? (
        <h3 className="my-0 text-xs font-medium text-muted-foreground">
          {label}
        </h3>
      ) : null}
      {keys
        .filter((key) => present.includes(key.value))
        .map((key) => (
          <div key={key.value} className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <NodeEditor
                form={form}
                path={`${path}.${key.value}`}
                label={key.label}
                schema={item}
                required
              />
            </div>
            <RemoveButton
              type="button"
              size="icon-sm"
              className="mb-1"
              aria-label={`Remove ${key.label}`}
              onClick={() => withoutEntry(key.value)}
            />
          </div>
        ))}
      {absent.length > 0 ? (
        <Picker
          mode="choose"
          options={absent}
          value={null}
          label={`Add ${singular(label || "entry").toLowerCase()}`}
          placeholder={`Add ${singular(label || "entry").toLowerCase()}`}
          onValueChange={(key) => {
            if (key !== null) withEntry(key, blank(item, true));
          }}
        />
      ) : null}
    </div>
  );
}

function VariantEditor({
  form,
  path,
  label,
  schema,
  discriminator,
  cases,
}: NodeProps & {
  discriminator: string;
  cases: readonly {
    value: string;
    label: string;
    fields: readonly StructuredField[];
  }[];
}) {
  const controlId = useId();
  const creating = useContext(CreatingContext);
  const value = useWatch({ control: form.control, name: path });
  const tag = z.object({ [discriminator]: z.string() }).safeParse(value);
  const selected = tag.success
    ? cases.find((candidate) => candidate.value === tag.data[discriminator])
    : undefined;
  const { errors } = useFormState({
    control: form.control,
    name: asPath(path),
  });
  useDisplaysFieldError(form.control, path);
  // An unchosen required variant is rejected at the value itself, not at its tag.
  const error =
    get<typeof errors, FieldError | undefined>(errors, path) ??
    get<typeof errors, FieldError | undefined>(
      errors,
      `${path}.${discriminator}`,
    );
  const title = label || discriminator;
  return (
    <div className="space-y-3">
      <FormFieldGroup
        htmlFor={controlId}
        label={title}
        invalid={error !== undefined}
        error={error}
      >
        <Picker
          mode="choose"
          inputId={controlId}
          options={cases}
          disabled={schema.createOnly === true && !creating}
          value={selected?.value ?? null}
          label={title}
          placeholder={`Choose ${title.toLowerCase()}`}
          onValueChange={(chosen) => {
            const next = cases.find((candidate) => candidate.value === chosen);
            if (next === undefined || next === selected) return;
            form.setValue(path, blankCase(discriminator, next), {
              shouldDirty: true,
              shouldTouch: true,
            });
            // A refusal of the unchosen (or previous) case no longer applies to this one.
            form.clearErrors(path);
          }}
        />
      </FormFieldGroup>
      {selected ? (
        <FieldRows form={form} path={path} fields={selected.fields} />
      ) : null}
    </div>
  );
}
