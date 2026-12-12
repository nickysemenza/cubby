import type { Entity } from "@cubby/schemas/entity";

import { getEntityWebPlugin } from "~/entity/plugin-registry";

import type { ListSlotComponent } from "./list-slot-types";

export function listSlotFor(
  entity: Entity,
  id: string,
): ListSlotComponent | undefined {
  const disposition = getEntityWebPlugin(entity)?.listSlots?.[id];
  if (!disposition) return undefined;
  if (disposition.kind !== "implemented") {
    throw new Error(`Web list slot ${entity}.${id} is not implemented`);
  }
  return disposition.implementation;
}
