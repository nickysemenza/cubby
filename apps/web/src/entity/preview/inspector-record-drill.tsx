import type { Entity } from "@cubby/schemas/entity";
import {
  type MouseEvent as ReactMouseEvent,
  lazy,
  Suspense,
  useMemo,
} from "react";

import { useFloatingInspectorDrill } from "~/ui/surfaces/floating-inspector";

import { LinkedRecordLead, useLinkedRecord } from "./linked-record-context";

const EntityWorkbenchInspector = lazy(() =>
  import("~/entity/entity-detail/entity-workbench-inspector").then(
    (module) => ({ default: module.EntityWorkbenchInspector }),
  ),
);

/** A primary click with no modifier: the one a link may take over. */
const isPlainPrimaryClick = (event: ReactMouseEvent) =>
  event.button === 0 &&
  !event.metaKey &&
  !event.ctrlKey &&
  !event.shiftKey &&
  !event.altKey;

/**
 * Inside a floating inspector, a record link's plain click opens the record
 * as the next crumb (`record › related record`) instead of leaving the page.
 * ⌘/Ctrl-click, Shift-click and middle-click still navigate, and outside an
 * inspector this returns null so links behave as links.
 */
export function useInspectorRecordClick():
  | ((
      event: ReactMouseEvent,
      target: { entity: Entity; id: string; name?: string | null },
    ) => void)
  | null {
  const drill = useFloatingInspectorDrill();
  const linked = useLinkedRecord();
  return useMemo(() => {
    if (!drill) return null;
    return (event, { entity, id, name }) => {
      if (!isPlainPrimaryClick(event)) return;
      event.preventDefault();
      drill.push({
        key: `record:${entity}:${id}`,
        title: name ?? id,
        content: (
          <Suspense
            fallback={
              <output className="block p-4 text-sm text-muted-foreground">
                Loading record…
              </output>
            }
          >
            <EntityWorkbenchInspector
              entity={entity}
              id={id}
              seedName={name ?? undefined}
              onClose={drill.close}
              overviewSupplement={
                linked ? (
                  <div className="border-b border-border px-4 py-2">
                    <LinkedRecordLead id={id} linked={linked} />
                  </div>
                ) : undefined
              }
            />
          </Suspense>
        ),
      });
    };
  }, [drill, linked]);
}
