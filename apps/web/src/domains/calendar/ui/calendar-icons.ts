import type { CalendarItemKind } from "@cubby/schemas/calendar";

import { ENTITY_ICONS } from "~/entity/generated/entity-icon-data.gen";
import type { Icon } from "~/ui/icon";
import { CalendarIcon } from "~/ui/icons/calendar.gen";

/**
 * The kind→glyph map, in a LEAF module: each kind draws its entity's icon.
 *
 * It lives apart from `calendar-item-row` because the filter manifest needs it
 * too, and that row component pulls in `entityDetailLink` and the router — a
 * graph the specs (and their unit test) have no business loading. Same reason
 * `tradeOptions` sits in its own module rather than in `domains/project/ui/shared`.
 */
export const KIND_ICONS = {
  meal: ENTITY_ICONS.meal,
  task: ENTITY_ICONS.task,
  expense: ENTITY_ICONS.expense,
  purchase: ENTITY_ICONS.expense,
  project: ENTITY_ICONS.project,
  planting: ENTITY_ICONS.planting,
  shipment: ENTITY_ICONS.shipment,
  outing: ENTITY_ICONS.outing,
  event: CalendarIcon,
} satisfies Record<CalendarItemKind, Icon>;
