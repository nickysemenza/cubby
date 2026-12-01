import { isAuditableEntity } from "@cubby/schemas/entity-manifest";
import { ClockIcon } from "@phosphor-icons/react/dist/csr/Clock";
import type { FC, ReactNode } from "react";
import { z } from "zod";

import { usePageDetailContext } from "~/entity/page/page";
import { useDebug } from "~/ui/hooks/use-debug";
import { Section } from "~/ui/layout/section";

import type { IndexedSection } from "../../ui/data-table/indexed-sections";
import { RecordWorkspace } from "../../ui/data-table/record-workspace";
import JsonRenderer from "../../ui/text/json-renderer";
import { AuditLogList } from "../audit-log/audit-log-list";

/** The Activity section's id, and so its fragment. */
const ACTIVITY_SECTION_ID = "history";

const detailRecordSchema = z
  .object({
    id: z.string().optional(),
    fdc_id: z.number().nullish(),
  })
  .passthrough();

export interface DetailSection extends IndexedSection {
  /**
   * `standalone` starts open between the lead and Relations; `card` is one
   * closed line in Evidence. There is deliberately no automatic default.
   */
  group: "card" | "standalone";
  /** A relation lists records: it leads or joins the Relations band. */
  relation?: boolean;
  /** False for a section every record carries: it never leads. */
  declared?: boolean;
}

/** Where a record type's open and closed sections are remembered. */
export const recordSectionsStorageKey = (entity: string) =>
  `cubby.record-sections.${entity}`;

const knownEmpty = (section: DetailSection) =>
  section.knownEmpty === true || section.empty === true || section.count === 0;

/**
 * A record's sections in their bands. The lead is the first declared section
 * that is not known to be empty, else the first declared one. Of the rest, a
 * relation joins Relations, a `standalone` section stays open under the lead,
 * and every other section is a line in Evidence. The section with the
 * Activity id is the last band.
 */
export function buildDetailSections(sections: readonly DetailSection[]) {
  const activity = sections.find(
    (section) => section.id === ACTIVITY_SECTION_ID,
  );
  const body = sections.filter((section) => section !== activity);
  const declared = body.filter((section) => section.declared !== false);
  const lead =
    declared.find((section) => !knownEmpty(section) && !section.countPending) ??
    declared[0];
  const rest = body.filter((section) => section !== lead);
  return {
    lead,
    standalone: rest.filter(
      (section) => section.group === "standalone" && !section.relation,
    ),
    relations: rest.filter((section) => section.relation),
    evidence: rest.filter(
      (section) => section.group !== "standalone" && !section.relation,
    ),
    activity,
  };
}

interface DetailSectionsProps {
  sections: DetailSection[];
  rawData: unknown;
  /** The record's key figures, across the full width. */
  glance?: ReactNode;
  /** What waits on the member. */
  needs?: ReactNode;
  /** Every singular fact: the Properties rail. */
  properties?: ReactNode;
  /** The record's prose. */
  notes?: ReactNode;
  /** The Relations band's body. */
  relations?: ReactNode;
  /** The record's cover, title and state on the sticky line. */
  compact?: ReactNode;
  /** Sections with something waiting on the member: they start open. */
  attention?: ReadonlySet<string>;
  /** Where the member's open and closed sections are remembered. */
  storageKey?: string;
  /**
   * False beside a list or inside another record's page: the sheet never
   * takes on the enclosing page's identity, history or keys.
   */
  page?: boolean;
}

/**
 * A record's sheet from its sections, with the change history as Activity
 * when the page brings none. Inside a record page it draws the page's identity
 * row and takes its keys; beside a list it is the same sheet at the panel's
 * width.
 */
export const DetailSections: FC<DetailSectionsProps> = ({
  sections,
  rawData,
  glance,
  needs,
  properties,
  notes,
  relations,
  compact,
  attention,
  storageKey,
  page = true,
}) => {
  const { isDebugEnabled } = useDebug();
  const enclosing = usePageDetailContext();
  const pageDetail = page ? enclosing : undefined;
  const parsed = pageDetail ? detailRecordSchema.safeParse(rawData) : undefined;
  const record = parsed?.success ? parsed.data : undefined;
  const sourceId =
    record?.id ??
    (pageDetail?.entity === "usda-food" && record?.fdc_id != null
      ? String(record.fdc_id)
      : undefined);
  const ids = sections.map((section) => section.id);
  if (new Set(ids).size !== ids.length)
    throw new Error("Detail section ids must be unique within a record page");
  const history: DetailSection[] =
    pageDetail &&
    sourceId &&
    isAuditableEntity(pageDetail.entity) &&
    !ids.includes(ACTIVITY_SECTION_ID)
      ? [
          {
            id: ACTIVITY_SECTION_ID,
            title: "Activity",
            icon: ClockIcon,
            group: "card",
            declared: false,
            content: (
              <AuditLogList
                entityKind={pageDetail.entity}
                entityId={sourceId}
                showEntityLink={false}
              />
            ),
          },
        ]
      : [];
  const built = buildDetailSections([...sections, ...history]);
  return (
    <RecordWorkspace
      title={pageDetail?.identity}
      compact={compact}
      glance={glance}
      needs={needs}
      lead={built.lead}
      standalone={built.standalone}
      notes={notes}
      relations={relations}
      relationSections={built.relations}
      evidence={built.evidence}
      activity={built.activity}
      properties={properties}
      attention={attention}
      storageKey={
        storageKey ??
        (pageDetail ? recordSectionsStorageKey(pageDetail.entity) : undefined)
      }
      keys={pageDetail !== undefined}
      footer={
        isDebugEnabled && (
          <Section headingAs="h2" title="Raw details" className="record-band">
            <JsonRenderer input={rawData} pretty />
          </Section>
        )
      }
    />
  );
};
