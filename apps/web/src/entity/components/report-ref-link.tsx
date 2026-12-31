import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entities } from "~/entity/entities";

/** A row's declared entity, when the browser has a detail route for it. */
export const routedEntity = (
  entity: string | null,
): BrowserRoutedEntity | null => {
  if (entity === null || !Object.hasOwn(entities, entity)) return null;
  // SAFETY: `entities` is keyed by exactly the browser-routed entities.
  return entity as BrowserRoutedEntity;
};

/** Report references use the same routed identity presentation as record titles. */
export function ReportRefLink({
  reference,
  text,
  bare,
  className,
}: {
  reference: { entity: string; id: string };
  text: string;
  /** Only the linked name, for a row whose title it is. */
  bare?: boolean;
  className?: string;
}) {
  const entity = routedEntity(reference.entity);
  return entity === null ? (
    <span>{text}</span>
  ) : (
    <EntityRefLink
      entity={entity}
      id={reference.id}
      name={text}
      bare={bare}
      className={className}
    />
  );
}
