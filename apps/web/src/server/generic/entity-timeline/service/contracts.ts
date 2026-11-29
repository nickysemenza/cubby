import type { EntityTimelineOut } from "@cubby/schemas/entity-timeline";

import type {
  ParsedEntityTimelineInputByEntity,
  TimelineEntity,
} from "~/entity/generated/entity-timelines.gen";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import type { executeEntityAs } from "~/server/entity-kernel/execute";

/**
 * A custom `resources.<entity>.timeline` implementation, bound through
 * `extensions.ports.timeline` (`ENTITY_TIMELINE_BINDINGS`). Default-timeline
 * entities are served by the shared implementation instead.
 */
export type EntityTimelineImplementation<
  E extends TimelineEntity = TimelineEntity,
> = (
  context: EntityKernelContext,
  input: ParsedEntityTimelineInputByEntity[E],
  read: typeof executeEntityAs,
) => Promise<EntityTimelineOut>;
