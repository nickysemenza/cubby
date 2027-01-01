import { type inventoryDetailOut as inventoryWithLocationAndProductOut } from "@cubby/schemas/entities/inventory";
import { type LocationDetailOut as InfLocation } from "@cubby/schemas/entities/location";
import { EXPENSE_DISPOSITION_COST_TYPE } from "@cubby/schemas/expense-fields";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  LocationShortcode,
  ProductShortcode,
  ProjectShortcode,
} from "@cubby/schemas/identifiers";
import type { MealType } from "@cubby/schemas/meal-classification";
import type { TaskStatus, Trade } from "@cubby/schemas/project";
import type { QueryClient } from "@tanstack/react-query";
import type { z } from "zod";

import type { EntityEditDialogRequest } from "~/entity/editing/entity-edit-dialog";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { entityMetadata } from "~/entity/metadata";
import { negotiatedDetail } from "~/entity/presentation/negotiated-detail";

import { readReferenceField } from "../entity-references";
import { hostedDraftKey, readHostedDraft } from "./hosted-draft";
import type { EntityEditDraft } from "./intent-types";
import type {
  EditableEntity,
  EntityEditRecord,
  EntityEditRequest,
  RuntimeEntityEditRequest,
} from "./types";
import type { EntityEditValueBag } from "./value-schema";

type DialogRequest<E extends EditableEntity> = Omit<
  EntityEditRequest<E, "create">,
  "surface"
> & { intent: "capture" };
type MutableDraft<E extends EditableEntity> = {
  -readonly [K in keyof EntityEditDraft<E>]?: EntityEditDraft<E>[K];
};

/**
 * A create-intent "capture" dialog request with no fields beyond an optional
 * seed — the request every entity with no bespoke capture logic needs, and
 * what the generated list routes open. Entities whose capture request
 * derives fields from its input (context, defaulted seed values) keep their
 * own hand-written builder below instead of folding into this one.
 */
export function captureRequest<E extends EditableEntity>(
  entity: E,
  seed?: MutableDraft<E>,
): DialogRequest<E> {
  // SAFETY: `DialogRequest<E>`'s `intent` is `EntityEditIntent<E, "create">`,
  // a per-entity lookup the compiler can't verify includes `"capture"` for an
  // opaque generic `E`; every caller below only ever instantiates this with
  // an entity whose editing registry declares `"capture"` as a valid create
  // intent: the hand-written builders below, and the generated list routes,
  // whose `route.create: "dialog"` the entity compiler checks against
  // `model.intents.create`.
  const request = {
    entity,
    operation: "create",
    intent: "capture",
  } as DialogRequest<E>;
  if (seed !== undefined) request.seed = seed;
  return request;
}

/**
 * A list section's add row: the entity's `capture` request seeded with the
 * section's exact group values (and an optional title). The caller proves
 * each key is a `capture` field holding a declared option or a target
 * shortcode; the editor validates the values before anything is written.
 */
export function groupCaptureRequest(
  entity: EditableEntity,
  seed: Readonly<Record<string, string>>,
): EntityEditDialogRequest {
  // SAFETY: see above; the erased seed is checked field by field by the
  // entity's registry when the editor opens, as `detailEditRequest` relies on.
  return {
    entity,
    operation: "create",
    intent: "capture",
    seed: { ...seed },
  } as EntityEditDialogRequest;
}

export const mealCaptureRequest = (input?: {
  date?: string;
  name?: string;
  mealType?: MealType;
}): DialogRequest<"meal"> => {
  const seed: MutableDraft<"meal"> = {};
  if (input?.date) seed.date = input.date;
  if (input?.name) seed.name = input.name;
  if (input?.mealType) seed.mealType = input.mealType;
  return {
    entity: "meal",
    operation: "create",
    intent: "capture",
    seed: Object.keys(seed).length > 0 ? seed : undefined,
  };
};

/** Stock received at a place: the Inventory capture editor, pre-filled. */
export const inventoryCaptureRequest = (input: {
  productId?: ProductShortcode | null;
  locationId?: LocationShortcode | null;
  amount?: { value: number; unit: string };
}): DialogRequest<"inventory"> => {
  const seed: MutableDraft<"inventory"> = {};
  if (input.productId) seed.productId = input.productId;
  if (input.locationId) seed.locationId = input.locationId;
  if (input.amount) seed.amount = input.amount;
  return { entity: "inventory", operation: "create", intent: "capture", seed };
};

export const taskCaptureRequest = (input?: {
  status?: TaskStatus;
  projectId?: ProjectShortcode | null;
  trade?: Trade;
  date?: string;
  completedOn?: string | null;
  name?: string;
  subjectProductId?: ProductShortcode | null;
}): DialogRequest<"task"> => {
  const seed: MutableDraft<"task"> = {};
  if (input?.status) seed.status = input.status;
  if (input?.projectId !== undefined) seed.projectId = input.projectId;
  if (input?.trade) seed.trade = input.trade;
  if (input?.date) seed.due = { start: input.date, end: null };
  if (input?.completedOn !== undefined) seed.completedOn = input.completedOn;
  if (input?.name) seed.name = input.name;
  if (input?.subjectProductId !== undefined) {
    seed.subjectProductId = input.subjectProductId;
  }
  return {
    entity: "task",
    operation: "create",
    intent: "capture",
    seed,
  };
};

export const expenseCaptureRequest = (input?: {
  projectId?: ProjectShortcode | null;
  productId?: ProductShortcode | null;
  date?: string;
  future?: boolean;
  disposition?: boolean;
  beneficiaries?: EntityEditDraft<"expense">["beneficiaries"];
}): DialogRequest<"expense"> => {
  const seed: MutableDraft<"expense"> = {};
  if (input?.projectId !== undefined) seed.projectId = input.projectId;
  if (input?.productId !== undefined) seed.productId = input.productId;
  if (input?.date) seed.date = input.date;
  if (input?.future !== undefined) seed.future = input.future;
  if (input?.beneficiaries !== undefined)
    seed.beneficiaries = input.beneficiaries;
  if (input?.disposition) {
    seed.projectId = null;
    seed.costType = EXPENSE_DISPOSITION_COST_TYPE;
  }
  return {
    entity: "expense",
    operation: "create",
    intent: "capture",
    context: { disposition: input?.disposition === true },
    seed,
  };
};

/**
 * The "full" create request used by the USDA food detail page to seed
 * identity and ingredient links. The list's `capture` intent also exposes
 * the whole Product editor.
 */
export const productCreateRequest = (input?: {
  name?: string;
  brandId?: EntityEditDraft<"product">["brandId"];
  barcode?: string | null;
  fdcId?: number | null;
  ingredientId?: EntityEditDraft<"product">["ingredientId"];
}): Omit<EntityEditRequest<"product", "create", "full">, "surface"> & {
  intent: "full";
} => {
  const seed: MutableDraft<"product"> = {};
  if (input?.name) seed.name = input.name;
  if (input?.brandId !== undefined) seed.brandId = input.brandId;
  if (input?.barcode !== undefined) seed.barcode = input.barcode;
  if (input?.fdcId !== undefined) seed.fdc_id = input.fdcId;
  if (input?.ingredientId !== undefined) seed.ingredientId = input.ingredientId;
  return { entity: "product", operation: "create", intent: "full", seed };
};

export const projectCaptureRequest = (input?: {
  parentProjectId?: ProjectShortcode | null;
  date?: string;
  /** The last day, for a project drawn across a range of days. */
  endDate?: string;
}): DialogRequest<"project"> => {
  const seed: MutableDraft<"project"> = {};
  if (input?.parentProjectId) seed.parentProjectId = input.parentProjectId;
  if (input?.date)
    seed.dates = {
      start: input.date,
      end: input.endDate && input.endDate !== input.date ? input.endDate : null,
    };
  return {
    entity: "project",
    operation: "create",
    intent: "capture",
    context: { parentProjectId: input?.parentProjectId ?? null },
    seed,
  };
};

type UpdateRequest<E extends EditableEntity> = Omit<
  EntityEditRequest<E, "update">,
  "surface" | "intent"
> & {
  intent: "full";
  recordSeed?: (record: EntityEditRecord) => EntityEditValueBag;
};

/** Resolve the request against the record admitted by the dialog's baseline read. */
export function dialogSessionRequest<E extends EditableEntity>(
  request: EntityEditDialogRequest<E>,
  record: EntityEditRecord | undefined,
  useNegotiated = true,
): RuntimeEntityEditRequest<E> {
  const { recordSeed, ...input } = request;
  const presentation =
    useNegotiated && input.operation === "update"
      ? negotiatedDetail(record)
      : undefined;
  const draftKey =
    presentation?.revision && hostedDraftKey({ ...input, record });
  const expectedRevision =
    (draftKey ? readHostedDraft(draftKey, {})?.revision : undefined) ??
    presentation?.revision;
  return {
    ...input,
    record,
    expectedRevision,
    presentedIntents:
      presentation && !presentation.actions.includes("edit")
        ? {}
        : presentation?.editor?.intents,
    seed:
      record && recordSeed
        ? { ...recordSeed(record), ...input.seed }
        : input.seed,
    surface: "dialog",
  };
}

/** The dialog supplies the detail projection for this entity and record ID. */
function projectedUpdate<E extends EditableEntity, R extends EntityEditRecord>(
  entity: E,
  record: R,
  project: (record: R) => EntityEditValueBag,
): UpdateRequest<E> {
  return {
    entity,
    operation: "update",
    intent: "full",
    record,
    recordSeed: (baseline) => project(baseline as R),
  };
}

const financialAccountEditRequest = (record: FinancialAccountOut) =>
  projectedUpdate("financialAccount", record, (account) => ({
    name: account.name,
    sourceAliases: account.sourceAliases,
    notes: account.notes ?? null,
  }));

export const financialTransactionEditRequest = (
  record: FinancialTransactionOut,
) =>
  projectedUpdate("financialTransaction", record, (transaction) => ({
    accountId: transaction.accountId,
    purchaseId: transaction.purchaseId ?? null,
    kind: transaction.kind,
    status: transaction.status,
    amount: transaction.amount,
    transactionDate: transaction.transactionDate ?? "",
    postedDate: transaction.postedDate ?? "",
    merchant: fieldValueOf(transaction.fields.merchant) ?? "",
    rawDescription: transaction.rawDescription ?? "",
    sourceCategory: transaction.sourceCategory ?? "",
    sourceRefs: fieldValueOf(transaction.fields.sourceRefs) ?? [],
    notes: transaction.notes ?? "",
  }));

const inventoryEditRequest = (
  record: z.infer<typeof inventoryWithLocationAndProductOut>,
) =>
  projectedUpdate("inventory", record, (item) => ({
    productId: item.product.id,
    locationId: item.location.id,
  }));

const locationEditRequest = (record: InfLocation) =>
  projectedUpdate("location", record, (location) => ({
    productId: fieldValueOf(location.fields.product)?.id ?? null,
    parentId: location.parent?.id ?? null,
  }));

/**
 * The per-entity update requests whose seed cannot be read off the record
 * by field key: a projection that nests a reference under another key, or
 * an editor field folded from several record fields.
 */
const bespokeEditRequests = {
  financialAccount: financialAccountEditRequest,
  financialTransaction: financialTransactionEditRequest,
  inventory: inventoryEditRequest,
  location: locationEditRequest,
} as const;

type BespokeEditRequest = (record: never) => UpdateRequest<EditableEntity>;

const bespokeEditRequestFor = (
  entity: EditableEntity,
): BespokeEditRequest | undefined =>
  Object.hasOwn(bespokeEditRequests, entity)
    ? // SAFETY: `hasOwn` proves `entity` is one of the map's own keys.
      bespokeEditRequests[entity as keyof typeof bespokeEditRequests]
    : undefined;

/**
 * The generic `update:full` request for a detail record. Single reference
 * fields are seeded from wherever the projection carries them
 * (`readReferenceField`: `<key>`, `<key minus Id>.id`), so a nested relation
 * object needs no per-entity seed; a bespoke builder above still wins.
 */
export function detailEditRequest<E extends EditableEntity>(
  queryClient: QueryClient,
  entity: E,
  record: { id: string },
  fieldScope?: string,
): UpdateRequest<E> {
  const bespoke = bespokeEditRequestFor(entity);
  if (bespoke !== undefined) {
    // SAFETY: `bespokeEditRequestFor(entity)` is the builder for exactly
    // this entity, so its request is this entity's own `update:full` and
    // `record` is the detail record it was typed against.
    const built = bespoke(record as never) as UpdateRequest<E>;
    if (fieldScope) built.fieldScope = fieldScope;
    return built;
  }
  const request = projectedUpdate(entity, record, (baseline) => {
    const seed: EntityEditValueBag = {};
    for (const field of entityMetadata(queryClient, entity).fields.fields) {
      if (field.reference === null || field.reference.multiple) continue;
      const reference = readReferenceField(baseline, field);
      if (reference === null) continue;
      seed[field.key] = reference.items[0]?.id ?? null;
    }
    return seed;
  });
  if (fieldScope) request.fieldScope = fieldScope;
  return request;
}

type FinancialAccountOut = DetailRecordOf<"financialAccount">;
type FinancialTransactionOut = Pick<
  DetailRecordOf<"financialTransaction">,
  | "id"
  | "accountId"
  | "purchaseId"
  | "kind"
  | "status"
  | "amount"
  | "transactionDate"
  | "postedDate"
  | "rawDescription"
  | "sourceCategory"
  | "fields"
  | "notes"
>;
