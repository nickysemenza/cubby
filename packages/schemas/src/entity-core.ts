import { z } from "zod";
import { ENTITY_KEYS } from "@cubby/schemas/values/entity-identities";
import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";

/** Identity keys load independently of declarations, which themselves use Entity. */
export const entitySchema = withNativeMeta(z.enum(ENTITY_KEYS), {
  swiftType: "CubbyAPISupport.EntityKey",
});
export type Entity = z.infer<typeof entitySchema>;

const entityRefFields = {
  entityKind: entitySchema,
  entityId: z.string(),
};

/**
 * General/public reference shape. `entityId` is intentionally a string: it can
 * carry a public shortcode and the roster includes non-local `usda-food`.
 * Internal UUID-only references use the correlated `EntityRef` from
 * `@cubby/schemas/identifiers` instead.
 */
export const entityRefSchema = z.object(entityRefFields);
export type EntityRef = z.infer<typeof entityRefSchema>;
