import type { Entity } from "@cubby/schemas/entity";
import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { fieldEnumOptions } from "~/entity/display/enum-field-display";
import { useEntityMetadata } from "~/entity/metadata";
import { EnumPill } from "~/ui/primitives/enum-pill";

/**
 * One stored enum value of a declared field, drawn as its option pill: the
 * declared stage, role, glyph and colour, and the option label unless
 * `children` replaces it. A value the roster forgot reads as itself in slate.
 */
export function FieldEnumValue({
  entity,
  field,
  value,
  icon,
  children,
}: {
  entity: Entity;
  field: string;
  value: string;
  /** A leading mark the option itself does not declare. */
  icon?: ReactNode;
  /** Replaces the option label, e.g. with a count after it. */
  children?: (label: string) => ReactNode;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const option = fieldEnumOptions(queryClient, entity, field).find(
    (candidate) => candidate.value === value,
  );
  const label = option?.label ?? value;
  return (
    <EnumPill
      stage={option?.stage}
      optionRole={option?.role}
      glyph={option?.glyph}
      color={option?.color ?? "var(--slate)"}
      icon={icon ?? option?.icon}
      description={option?.description}
      value={value}
    >
      {children ? children(label) : label}
    </EnumPill>
  );
}
