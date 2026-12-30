import { z } from "zod";
import { SHORTCODE_TYPES } from "@cubby/schemas/values/shortcode";
import { capitalize } from "@cubby/schemas/values/text-case";
import { mapRecord } from "@cubby/schemas/values/record";
import type { ShortcodeType as ShortcodeEntity } from "@cubby/schemas/values/shortcode";

export const id = z.uuid().describe("entity identifier");

const brandedId = <Name extends string>(name: Name) => z.uuid().brand(name);

// Branded ID types for type safety.
// Session ids are opaque strings rather than UUIDs, but they still parse at the
// auth/session seam and stay branded through the rest of the application.
export const userId = z.string().min(1).brand("UserId");
export type UserId = z.infer<typeof userId>;

/** Reserved actor for unattended work, including declaration-owned receipt inputs. */
export const SYSTEM_USER_ID = userId.parse("cubby-system");

const expenseAttributionId = brandedId("ExpenseAttributionId");
export type ExpenseAttributionId = z.infer<typeof expenseAttributionId>;

export const mealRecipeId = brandedId("MealRecipeId");
export type MealRecipeId = z.infer<typeof mealRecipeId>;

/** Meal-owned food entry identity, like a MealRecipe occurrence. */
export const mealFoodEntryId = brandedId("MealFoodEntryId");
export type MealFoodEntryId = z.infer<typeof mealFoodEntryId>;

/** Storage-only identity for a portion row; never exposed by meal APIs. */
const mealRecipePortionId = brandedId("MealRecipePortionId");
export type MealRecipePortionId = z.infer<typeof mealRecipePortionId>;

/** The Zod brand an entity's private UUID carries: `product` → `ProductId`. */
type EntityIdBrand<E extends ShortcodeEntity> = `${Capitalize<E>}Id`;

const entityIdBrand = <E extends ShortcodeEntity>(
  entity: E,
): EntityIdBrand<E> => `${capitalize(entity)}Id`;

type EntityIdSchemaMap = {
  [E in ShortcodeEntity]: ReturnType<typeof brandedId<EntityIdBrand<E>>>;
};

/**
 * Every local entity's private UUID schema, keyed by its manifest entity and
 * built from the shortcode registry, so a new entity gets its branded id
 * without a line here. The per-entity `xId` exports below are these entries.
 */
export const ENTITY_ID_SCHEMA =
  // SAFETY: each entry is `brandedId(brand(entity))` for its own key, i.e.
  // exactly `EntityIdSchemaMap[entity]`; `.brand<B>()` is a deferred
  // conditional inside the closure, so the per-key correlation this
  // construction guarantees is asserted here and checked per entity by
  // identifier-fields.unit.test.ts.
  mapRecord(SHORTCODE_TYPES, (entity) =>
    brandedId(entityIdBrand(entity)),
  ) as EntityIdSchemaMap;

/** The branded private UUID for one exact local entity. */
export type EntityId<E extends ShortcodeEntity> = z.infer<
  (typeof ENTITY_ID_SCHEMA)[E]
>;

/** The UUID schema for one entity, preserving its exact branded output. */
export const entityIdSchema = <E extends ShortcodeEntity>(
  entity: E,
): (typeof ENTITY_ID_SCHEMA)[E] => ENTITY_ID_SCHEMA[entity];

export const imageId = ENTITY_ID_SCHEMA.image;
export const productId = ENTITY_ID_SCHEMA.product;
export const locationId = ENTITY_ID_SCHEMA.location;
export const ledgerPartyId = ENTITY_ID_SCHEMA.ledgerParty;
export const expenseId = ENTITY_ID_SCHEMA.expense;
export const vendorId = ENTITY_ID_SCHEMA.vendor;
export const vendorAccountId = ENTITY_ID_SCHEMA.vendorAccount;
export const runEntityId = ENTITY_ID_SCHEMA.run;
export const purchaseId = ENTITY_ID_SCHEMA.purchase;
export const deviceId = ENTITY_ID_SCHEMA.device;
export const deviceInstallId = ENTITY_ID_SCHEMA.deviceInstall;
export const emailId = ENTITY_ID_SCHEMA.email;
export const imageJobId = ENTITY_ID_SCHEMA.imageJob;
export const wishlistItemId = ENTITY_ID_SCHEMA.wishlistItem;
export const priceId = ENTITY_ID_SCHEMA.price;
export const artistId = ENTITY_ID_SCHEMA.artist;
export const placeId = ENTITY_ID_SCHEMA.place;
export const outingId = ENTITY_ID_SCHEMA.outing;

export const outingSetId = brandedId("OutingSetId");
export type OutingSetId = z.infer<typeof outingSetId>;
export const outingAttendanceId = brandedId("OutingAttendanceId");
export type OutingAttendanceId = z.infer<typeof outingAttendanceId>;
export const outingSetAttendanceId = brandedId("OutingSetAttendanceId");
export type OutingSetAttendanceId = z.infer<typeof outingSetAttendanceId>;
export const rankingComparisonId = brandedId("RankingComparisonId");
export type RankingComparisonId = z.infer<typeof rankingComparisonId>;
export const productExperienceId = brandedId("ProductExperienceId");
export type ProductExperienceId = z.infer<typeof productExperienceId>;

export type RecipeId = EntityId<"recipe">;
export type ImageId = EntityId<"image">;
export type IngredientId = EntityId<"ingredient">;
export type ProductCategoryId = EntityId<"productCategory">;
export type ProductId = EntityId<"product">;
export type LocationId = EntityId<"location">;
export type InventoryId = EntityId<"inventory">;
export type CookbookId = EntityId<"cookbook">;
export type MealId = EntityId<"meal">;
export type LedgerPartyId = EntityId<"ledgerParty">;
export type LedgerTransferId = EntityId<"ledgerTransfer">;
export type ProjectId = EntityId<"project">;
export type TaskId = EntityId<"task">;
export type ExpenseId = EntityId<"expense">;
export type SourceTransactionRecordId = EntityId<"sourceTransactionRecord">;
export type ShopOrderId = EntityId<"shopOrder">;
export type TransactionImportId = EntityId<"transactionImport">;
export type FinancialAccountId = EntityId<"financialAccount">;
export type FinancialTransactionId = EntityId<"financialTransaction">;
export type VendorId = EntityId<"vendor">;
export type VendorAccountId = EntityId<"vendorAccount">;
export type RunId = EntityId<"run">;
export type PurchaseId = EntityId<"purchase">;
export type ShipmentId = EntityId<"shipment">;
export type PlantingId = EntityId<"planting">;
export type GardenEntryId = EntityId<"gardenEntry">;
export type DeviceId = EntityId<"device">;
export type DeviceInstallId = EntityId<"deviceInstall">;
export type PlantId = EntityId<"plant">;
export type EmailId = EntityId<"email">;
export type ImageJobId = EntityId<"imageJob">;
export type WishlistItemId = EntityId<"wishlistItem">;
export type PriceId = EntityId<"price">;
export type ArtistId = EntityId<"artist">;
export type PlaceId = EntityId<"place">;
export type OutingId = EntityId<"outing">;

type AnyEntityId = {
  [E in ShortcodeEntity]: EntityId<E>;
}[ShortcodeEntity];

export function nonEmptyTuple<T>(values: readonly T[]): [T, ...T[]] {
  const [first, ...rest] = values;
  if (first === undefined) throw new Error("Expected at least one value");
  return [first, ...rest];
}

/** Parse an untrusted or storage-originated value into one entity's UUID brand. */
export function parseEntityId<E extends ShortcodeEntity>(
  entity: E,
  value: unknown,
): EntityId<E>;
export function parseEntityId(
  entity: ShortcodeEntity,
  value: unknown,
): AnyEntityId {
  return ENTITY_ID_SCHEMA[entity].parse(value);
}

/**
 * An internal private-UUID reference. This is separate from the public/general
 * `{ entityKind, entityId }` wire shape in `entity.ts`, whose string value may
 * be a shortcode or a non-local identifier such as `usda-food`.
 */
export type EntityRef<E extends ShortcodeEntity = ShortcodeEntity> = {
  [K in E]: EntityRefFor<K>;
}[E];

interface EntityRefFor<E extends ShortcodeEntity> {
  entity: E;
  id: EntityId<E>;
}

const entityRefFields = z.object({ entity: z.string(), id: z.string() });
const isEntityIdKind = (entity: string): entity is ShortcodeEntity =>
  Object.hasOwn(ENTITY_ID_SCHEMA, entity);

/** The catalog owns both the discriminator and the schema validating its UUID brand. */
const checkedEntityRef = z.custom<EntityRef>((value) => {
  const pair = entityRefFields.safeParse(value);
  return (
    pair.success &&
    isEntityIdKind(pair.data.entity) &&
    ENTITY_ID_SCHEMA[pair.data.entity].safeParse(pair.data.id).success
  );
});

/**
 * Parse and correlate an internal entity discriminator with its UUID brand.
 */
export function parseEntityRef<E extends ShortcodeEntity>(
  entity: E,
  value: unknown,
): EntityRef<E>;
export function parseEntityRef(
  entity: ShortcodeEntity,
  value: unknown,
): EntityRef {
  // Preserve the selected UUID schema's diagnostics at the input boundary.
  return checkedEntityRef.parse({ entity, id: parseEntityId(entity, value) });
}

// Shortcode schemas re-exported from the shared package (single source of
// truth). Each one already trims, uppercases, validates its prefix, and brands —
// there is deliberately no second "normalized" variant to choose between.
export {
  anyShortcodeSchema,
  cookbookShortcode,
  expenseShortcode,
  transactionImportShortcode,
  financialAccountShortcode,
  financialTransactionShortcode,
  imageShortcode,
  ingredientShortcode,
  inventoryShortcode,
  ledgerPartyShortcode,
  ledgerTransferShortcode,
  locationShortcode,
  mealShortcode,
  productShortcode,
  productCategoryShortcode,
  spendingCategoryShortcode,
  projectShortcode,
  purchaseShortcode,
  parseShortcodeFor,
  recipeShortcode,
  shortcodeSchema,
  shortcode,
  taskShortcode,
  vendorShortcode,
  vendorAccountShortcode,
  runShortcode,
  plantingShortcode,
  gardenEntryShortcode,
  deviceShortcode,
  deviceInstallShortcode,
  plantShortcode,
  emailShortcode,
  wishlistItemShortcode,
  priceShortcode,
  artistShortcode,
  placeShortcode,
  outingShortcode,
} from "@cubby/schemas/values/shortcode";
export { shipmentShortcode } from "@cubby/schemas/values/shortcode";
export type {
  CookbookShortcode,
  ExpenseShortcode,
  FinancialAccountShortcode,
  FinancialTransactionShortcode,
  ImageShortcode,
  IngredientShortcode,
  InventoryShortcode,
  LedgerPartyShortcode,
  LedgerTransferShortcode,
  LocationShortcode,
  MealShortcode,
  ProductShortcode,
  ProductCategoryShortcode,
  SpendingCategoryShortcode,
  ProjectShortcode,
  PurchaseShortcode,
  RecipeShortcode,
  ShortcodeFor,
  TaskShortcode,
  VendorShortcode,
  VendorAccountShortcode,
  RunShortcode,
  DeviceShortcode,
  DeviceInstallShortcode,
  PlantShortcode,
  EmailShortcode,
  WishlistItemShortcode,
  PriceShortcode,
  ArtistShortcode,
  PlaceShortcode,
  OutingShortcode,
} from "@cubby/schemas/values/shortcode";

export type SpendingCategoryId = EntityId<"spendingCategory">;

/** Lowercase 64-character SHA-256 hex digest. */
export const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/u);
