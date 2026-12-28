import type { Entity } from "@cubby/schemas/entity";
import type {
  BrowserRoutedEntity,
  RecordSectionId,
} from "@cubby/schemas/entity-manifest";

import { browserEntityDetailLink } from "~/entity/entity-identity";

/** With several possible entities, only the sections all of them have. */
type SharedSectionId<E extends Entity> = (
  E extends Entity ? (section: RecordSectionId<E>) => void : never
) extends (section: infer Id) => void
  ? Id
  : never;

/**
 * A link to one section of a record, wherever the page puts it. Section ids
 * come from the resolved pages, so a renamed or deleted section fails to
 * compile here. `planDetailPage().linkTargets` says what to open on arrival.
 */
export const recordSectionLink = <const E extends BrowserRoutedEntity>(
  entity: E,
  id: string,
  section: SharedSectionId<E> & string,
) => ({ ...browserEntityDetailLink(entity, id), hash: section });
