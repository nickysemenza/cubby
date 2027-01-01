import { z } from "zod";
import type { ShortcodeEntity } from "./entity-manifest";
import { shortcodeSchema } from "./identifiers";

/** Maximum unique record ids accepted by bulk delete and bulk update commands. */
export const ENTITY_BULK_MUTATION_MAX_IDS = 500;

/** An opaque revision from the server's editor presentation. */
export const editorRevisionSchema = z.string().min(1).max(160);

/** Canonical saved scalars only; expanded records are a separate read. */
export const entityMutationItem = z
  .object({ id: z.string() })
  .catchall(z.json());
export const entityMutationAppliedFields = z.array(z.string());

export function entityMutationItemFor<E extends ShortcodeEntity>(entity: E) {
  return entityMutationItem.extend({ id: shortcodeSchema(entity) });
}
