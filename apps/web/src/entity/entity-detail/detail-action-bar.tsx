import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import { slotActionsOf } from "@cubby/schemas/entity-report";
import type { ReportSlot } from "@cubby/schemas/entity-report";
import {
  createContext,
  useContext,
  Suspense,
  type ReactNode,
  type LazyExoticComponent,
} from "react";

import { featureRegistry } from "~/entity/feature-registry";
import { useEntityMetadata } from "~/entity/metadata";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import type { DetailSlotComponent } from "./detail-slots";
import { ReportVerb } from "./report-verb";

const DetailActionContext = createContext(false);

/** Section controls are supplied once by the header, independent of the selected tab. */
export function DetailActionProvider({ children }: { children: ReactNode }) {
  return (
    <DetailActionContext.Provider value={true}>
      {children}
    </DetailActionContext.Provider>
  );
}

/** Standalone slot consumers retain their local controls. */
export function DetailAction({ children }: { children: ReactNode }) {
  return useContext(DetailActionContext) ? null : children;
}

/** Each entity's own header controls, lazy; `features/registry.tsx` fills it. */
export type HeaderActionTable = Partial<{
  [E in GenericDetailEntity]: LazyExoticComponent<DetailSlotComponent<E>>;
}>;

export function DetailActionTarget<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  // SAFETY: declarations pair each component with its entity; this render passes the
  // record loaded for that same entity, matching the detail-slot registry boundary.
  const Custom = featureRegistry().headerActions[entity] as
    | LazyExoticComponent<DetailSlotComponent<never>>
    | undefined;
  // SAFETY: the typed registry correlates each component with this entity's detail record.
  const customRecord = record as never;
  return (
    <DetailActionContext.Provider value={false}>
      <div
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- action button group, not a form fieldset
        role="group"
        aria-label="Entity actions"
        className="flex min-w-0 flex-wrap items-center gap-2 empty:hidden in-[[data-slot=popover-content]]:flex-col in-[[data-slot=popover-content]]:items-stretch"
      >
        <Suspense fallback={null}>
          {Custom ? <Custom record={customRecord} /> : null}
          <ReportCollectionActions entity={entity} record={record} />
        </Suspense>
      </div>
    </DetailActionContext.Provider>
  );
}

function ReportCollectionActions<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const presentation: CompiledEntityPresentation =
    useEntityMetadata(entity).summary;
  const actions = new Set(
    presentation.detail.sections.flatMap((section) =>
      section.kind === "slot" ? slotActionsOf(`${entity}.${section.id}`) : [],
    ),
  );
  return (
    <>
      {[...actions].map((action) => (
        <ReportVerb key={action} action={action} record={record} />
      ))}
    </>
  );
}

/** Explicit row exceptions: an attempt is diagnostic context for its owning Run. */
export type ReportDetailActionPlacement = {
  rows?: readonly string[];
  commands?: boolean;
  verbs?: boolean;
};
type ReportDetailActionRegistry = Partial<
  Record<ReportSlot, ReportDetailActionPlacement>
>;
const reportDetailActions = {
  "purchase.financial-settlement": { verbs: true },
  "purchase.reconciliation": { verbs: true },
  "expense.settlement": { verbs: true },
  "run.live-progress": { rows: ["workflow"] },
} satisfies ReportDetailActionRegistry;

export function reportDetailActionsFor(
  slot: ReportSlot,
): ReportDetailActionPlacement | undefined {
  return Object.entries(reportDetailActions).find(([key]) => key === slot)?.[1];
}
