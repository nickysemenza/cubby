import type { EntityTimelineOut } from "@cubby/schemas/entity-timeline";

import {
  entityTimelineModes,
  type ParsedEntityTimelineInputByEntity,
  type TimelineEntity,
} from "~/entity/generated/entity-timelines.gen";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { loadEntityTimeline } from "~/server/entity-kernel/plugins";

import { defaultTimelinePage } from "../repo/default-timeline";

/** `resources.<entity>.timeline`: the bound custom implementation, else the shared default. */
export async function runEntityTimeline<E extends TimelineEntity>(
  context: EntityKernelContext,
  input: ParsedEntityTimelineInputByEntity[E],
): Promise<EntityTimelineOut> {
  const entity: E = input.entity;
  if (entityTimelineModes[entity] === "custom") {
    const custom = await loadEntityTimeline(entity);
    if (!custom)
      throw new Error(`${entity} declares a custom timeline without a binding`);
    return custom(context, input, executeEntityAs);
  }
  return (await defaultTimelinePage(context, input, executeEntityAs)).out;
}
