import { EXPENSE_DISPOSITION_EDITOR } from "@cubby/schemas/expense-fields";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  type ComponentProps,
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useId,
} from "react";
import { type FieldValues, type UseFormReturn } from "react-hook-form";
import { z } from "zod";

import type { PendingImage } from "~/entity/entity-media/pending-image-upload";
import { entityMetadata } from "~/entity/metadata";
import { getEntityWebPlugin } from "~/entity/plugin-registry";
import { formatDateSpan } from "~/lib/date-span";
import type { Overlay } from "~/ui/surfaces/overlay";

import {
  EntityIntentFieldsCore as EntityIntentFields,
  EntityPrimitiveFieldsCore as EntityPrimitiveFields,
  type PrimitiveFieldModel,
  renderIntentFieldCore as renderIntentField,
  requiredFieldModel,
} from "./entity-primitive-fields-core";
import type { EntityEditResultFor } from "./intent-types";
import type {
  EntityEditContext,
  EntityEditOperation,
  EntityEditRecord,
  EditableEntity,
} from "./types";

const LazyIngredientDuplicateNameHint = lazy(() =>
  import("./ingredient-duplicate-name-hint").then((module) => ({
    default: module.IngredientDuplicateNameHint,
  })),
);

type EntityEditorForm = UseFormReturn<FieldValues>;

export interface EntityEditorFieldsProps {
  form: EntityEditorForm;
  context: EntityEditContext;
  record?: EntityEditRecord;
}

/**
 * What the dialog shell's image block knows when it asks a presentation's
 * `media` hook. A presentation types its hook as
 * `EntityEditorPresentation<E>["media"]`.
 */
export interface EntityEditorMediaInput {
  form: EntityEditorForm;
  record?: EntityEditRecord;
  /** Uploaded-but-unattached images of this session, in gallery order. */
  pendingImages: readonly PendingImage[];
  /** The selected image field — the gallery the shell already shows. */
  existingImages: readonly PendingImage[];
}

export interface EntityEditorMediaOutput {
  /** Rendered directly under the image block (e.g. an identify-from-photo button). */
  actions?: ReactNode;
  /**
   * Further attached images that live outside the selected image field (a second
   * image collection such as label photos), merged into the gallery's
   * existing images and deduplicated by id.
   */
  extraExistingImages?: readonly PendingImage[];
  /** Rendered after the image block (e.g. a document/manual dropzone). */
  documents?: ReactNode;
}

export type EntityEditorMediaHook = (
  input: EntityEditorMediaInput,
) => EntityEditorMediaOutput;

export interface EntityEditorPresentation<E extends EditableEntity> {
  title(input: {
    context: EntityEditContext;
    record?: EntityEditRecord;
  }): string;
  description(input: {
    context: EntityEditContext;
    record?: EntityEditRecord;
  }): string;
  submitLabel?: string;
  size?: ComponentProps<typeof Overlay>["size"];
  Fields?: ComponentType<EntityEditorFieldsProps>;
  /**
   * Per-entity extension of the shell's generic image block, consulted only
   * when the intent roster mounts that block (`pendingImageIds`). Called
   * during render from a component whose identity is fixed for the dialog's
   * lifetime, so it may use React hooks. The shell owns the pending list and
   * the `pendingImageIds`/`pendingImagePurposes`/`removeImageIds`/
   * `imageOrder` form values; the hook only adds to what is drawn.
   */
  media?: EntityEditorMediaHook;
  successMessage(result: EntityEditResultFor<E>): string;
}

const resultName = (
  result: EntityEditResultFor<EditableEntity>,
  fallback: string,
) => {
  const parsed = z
    .object({ name: z.string().nullable().optional() })
    .parse(result);
  return parsed.name || fallback;
};

function IngredientCaptureFields(props: EntityEditorFieldsProps) {
  return (
    <>
      <EntityIntentFields entity="ingredient" intent="capture" />
      <Suspense fallback={null}>
        <LazyIngredientDuplicateNameHint {...props} />
      </Suspense>
    </>
  );
}

/**
 * The account's identity (an explicit kind, no default) and dated card numbers are the generic
 * structured-value editor over their declared schemas. The provider organization and
 * evidence aliases keep their own fields for every account kind.
 */
function FinancialAccountFields({ form, record }: EntityEditorFieldsProps) {
  const queryClient = useQueryClient();
  const financialAccountFieldModels = {
    network: requiredFieldModel(queryClient, "financialAccount", "network"),
    identity: requiredFieldModel(queryClient, "financialAccount", "identity"),
    cardNumbers: requiredFieldModel(
      queryClient,
      "financialAccount",
      "cardNumbers",
    ),
    providerVendorId: requiredFieldModel(
      queryClient,
      "financialAccount",
      "providerVendorId",
    ),
    sourceAliases: requiredFieldModel(
      queryClient,
      "financialAccount",
      "sourceAliases",
    ),
  };

  const mode = record ? "edit" : "create";
  const idPrefix = useId();
  const kind = z
    .string()
    .nullish()
    .catch(null)
    .parse(form.watch("identity.kind"));
  const render = (field: PrimitiveFieldModel) =>
    renderIntentField({
      queryClient,
      entity: "financialAccount",
      field,
      form,
      idPrefix,
      mode,
      record,
      scopedValueRecord: {},
    });
  return (
    <>
      <EntityPrimitiveFields
        entity="financialAccount"
        mode={mode}
        section="main"
        exclude={["network"]}
        options={{
          name: { focusOnMount: true },
          notes: { placeholder: "Optional evidence" },
        }}
      />
      {render(financialAccountFieldModels.identity)}
      {kind === "credit_card" ? (
        <>{render(financialAccountFieldModels.network)}</>
      ) : null}
      {render(financialAccountFieldModels.cardNumbers)}
      {render(financialAccountFieldModels.providerVendorId)}
      {render(financialAccountFieldModels.sourceAliases)}
    </>
  );
}

function FinancialTransactionFields(props: EntityEditorFieldsProps) {
  const EditorFields = getEntityWebPlugin("financialTransaction")?.editorFields;
  return EditorFields ? <EditorFields {...props} /> : null;
}

const presentations = {
  "meal:create:capture": {
    title: () => "New Meal",
    description: () =>
      "Plan a meal onto the calendar — add recipes once it's created.",
    successMessage: (result) => {
      if (typeof result.name === "string" && result.name)
        return `Added "${result.name}"`;
      return typeof result.date === "string"
        ? `Added meal for ${formatDateSpan(result.date, null)}`
        : "Added meal";
    },
  },
  "task:create:capture": {
    title: () => "New Task",
    description: () =>
      "Add a step to work through — optionally attach it to a project or product.",
    successMessage: (result) => `Added "${resultName(result, "task")}"`,
  },
  "expense:create:capture": {
    title: ({ context }) =>
      context.disposition === true
        ? EXPENSE_DISPOSITION_EDITOR.title
        : "New Expense",
    description: ({ context }) =>
      context.disposition === true
        ? EXPENSE_DISPOSITION_EDITOR.description
        : "Log what you bought (or plan to) — the fastest way to keep a project's cost honest.",
    successMessage: (result) => `Logged "${resultName(result, "expense")}"`,
  },
  "expense:update:settle": {
    title: () => "Mark purchased",
    description: () =>
      "Log the final cost and date — this moves the expense off the Planned list.",
    submitLabel: "Mark purchased",
    successMessage: (result) =>
      `Marked "${resultName(result, "expense")}" purchased`,
  },
  "project:create:capture": {
    title: ({ context }) =>
      context.parentProjectId ? "New Sub-project" : "New Project",
    description: () =>
      "Start tracking a household undertaking — tasks and expenses attach to it afterward.",
    successMessage: (result) => `Added "${resultName(result, "project")}"`,
  },
  "vendor:create:capture": {
    title: () => "New Vendor",
    description: () =>
      "A place money goes. Purchases attach to it afterward; all spend lives on their expenses.",
    successMessage: (result) => `Added "${resultName(result, "vendor")}"`,
  },
  "purchase:create:capture": {
    title: () => "New Purchase",
    description: () =>
      "One vendor order or receipt event. Its Expenses are the categorized spend lines added afterward, and every dollar lives on them.",
    successMessage: (result) =>
      `Logged purchase ${typeof result.orderId === "string" && result.orderId ? result.orderId : result.id}`,
  },
  "product:create:full": {
    title: () => "New product",
    description: () =>
      "Add the thing you own to track what you have and what it's worth. Scan a barcode or add one by hand.",
    size: "lg",
    media: (input) => getEntityWebPlugin("product")?.editorMedia?.(input) ?? {},
    successMessage: (result) => `Added "${resultName(result, "product")}"`,
  },
  "product:update:full": {
    title: () => "Edit product",
    // The dialog shell names the record; there is no extra note.
    description: () => "",
    submitLabel: "Save changes",
    size: "lg",
    media: (input) => getEntityWebPlugin("product")?.editorMedia?.(input) ?? {},
    successMessage: () => "Product updated",
  },
  "financialAccount:create:capture": {
    title: () => "New Account",
    description: () =>
      "A settlement account, not a source of spend. Use its source aliases as evidence from statements and receipts.",
    Fields: FinancialAccountFields,
    successMessage: () => "Account created",
  },
  "financialAccount:update:full": {
    title: () => "Edit Account",
    description: () =>
      "Aliases replace the complete evidence list. Keep every source row you still need.",
    submitLabel: "Save changes",
    Fields: FinancialAccountFields,
    successMessage: () => "Account updated",
  },
  "financialTransaction:create:capture": {
    title: () => "New Transaction",
    description: () =>
      "Settlement evidence only. Amounts never change expense spend or project budgets.",
    size: "xl",
    Fields: FinancialTransactionFields,
    successMessage: () => "Transaction created",
  },
  "financialTransaction:update:full": {
    title: () => "Edit Transaction",
    description: () =>
      "References replace the complete evidence list. Preserve previous statement references when appending new evidence.",
    submitLabel: "Save transaction",
    size: "xl",
    Fields: FinancialTransactionFields,
    successMessage: () => "Transaction updated",
  },
  "ingredient:create:capture": {
    title: () => "New Ingredient",
    description: () =>
      "A canonical cooking ingredient — products and recipes link to it afterward.",
    Fields: IngredientCaptureFields,
    successMessage: (result) => `Added "${resultName(result, "ingredient")}"`,
  },
  "ingredient:update:full": {
    title: () => "Edit Ingredient",
    description: () => "Aliases replace the complete alternate-name list.",
    submitLabel: "Save changes",
    successMessage: () => "Ingredient updated",
  },
  "inventory:create:capture": {
    title: () => "Add to Inventory",
    description: () => "Record an approximate quantity at a physical location.",
    successMessage: () => "Added to inventory",
  },
  "inventory:update:full": {
    title: () => "Edit Inventory Item",
    description: () =>
      "Move it, correct the quantity, or flip it between stock and installed.",
    submitLabel: "Save changes",
    successMessage: () => "Inventory item updated",
  },
  "location:create:capture": {
    title: () => "Create New Location",
    description: () =>
      "Alternate names, tags, and photos can be added afterward from the location's own page.",
    successMessage: (result) => `Added "${resultName(result, "location")}"`,
  },
  "location:update:full": {
    title: () => "Edit Location",
    description: () => "Aliases and tags each replace their complete list.",
    submitLabel: "Save changes",
    size: "lg",
    successMessage: () => "Location updated",
  },
} satisfies {
  [
    K in `${EditableEntity}:${EntityEditOperation}:${string}`
  ]?: K extends `${infer E extends EditableEntity}:${string}`
    ? EntityEditorPresentation<E>
    : never;
};

function genericPresentation<E extends EditableEntity>(
  queryClient: QueryClient,
  input: {
    entity: E;
    operation: EntityEditOperation;
    intent: string;
  },
): EntityEditorPresentation<E> {
  const { singular } = entityMetadata(queryClient, input.entity).summary;
  const isUpdate = input.operation === "update";
  return {
    title: () => (isUpdate ? `Edit ${singular}` : `New ${singular}`),
    description: () => "",
    submitLabel: isUpdate ? "Save changes" : "Create",
    successMessage: () =>
      isUpdate ? `${singular} updated` : `${singular} created`,
  };
}

export function getEntityEditorPresentation<E extends EditableEntity>(
  queryClient: QueryClient,
  input: {
    entity: E;
    operation: EntityEditOperation;
    intent: string;
  },
): EntityEditorPresentation<E> {
  const key = `${input.entity}:${input.operation}:${input.intent}`;
  const presentation = Object.entries(presentations).find(
    ([candidate]) => candidate === key,
  )?.[1];
  if (presentation === undefined) {
    return genericPresentation(queryClient, input);
  }
  // SAFETY: `presentations` is keyed `${entity}:${operation}:${intent}` and
  // each value is typed against that key's entity; the string match above
  // recovers the entry for this call's entity.
  return presentation as EntityEditorPresentation<E>;
}
