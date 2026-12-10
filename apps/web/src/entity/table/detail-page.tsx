import type { FC, ReactNode } from "react";

import { usePageDetailContext } from "~/entity/page/page";
import { useDebug } from "~/lib/hooks/use-debug";
import type { IndexedSection } from "~/ui/data-ink/table/indexed-sections";
import { RecordWorkspace } from "~/ui/data-ink/table/record-workspace";
import JsonRenderer from "~/ui/primitives/json-renderer";

interface DetailSectionsProps {
  /** Leading standalone workspace bands declared ahead of fact bands. */
  leadingSections?: IndexedSection[];
  /** The record's fact bands, in declared order. */
  facts?: IndexedSection[];
  /** Every other band, in reading order. */
  sections: IndexedSection[];
  rawData: unknown;
  /** The record's key figures. */
  figures?: ReactNode;
  /** What waits on the member. */
  needs?: ReactNode;
  /** The machinery column: state, inputs, quality, provenance, activity. */
  machinery?: ReactNode;
  /** The narrow pane's one-line machinery status. */
  strip?: ReactNode;
  /** The record's cover, title and state on the sticky line. */
  compact?: ReactNode;
  /** The stateful record's lifecycle, under its identity on its own page. */
  lifecycle?: ReactNode;
  /** The record's timeline: the dossier's Activity tab on its own page. */
  activity?: ReactNode;
  /**
   * False beside a list or inside another record's page: the sheet never
   * takes on the enclosing page's identity or keys.
   */
  page?: boolean;
}

/**
 * A record's sheet from its bands. Inside a record page it draws the page's
 * identity row and takes its keys; beside a list it is the same sheet at the
 * panel's width.
 */
export const DetailSections: FC<DetailSectionsProps> = ({
  leadingSections = [],
  facts = [],
  sections,
  rawData,
  figures,
  needs,
  machinery,
  strip,
  compact,
  lifecycle,
  activity,
  page = true,
}) => {
  const { isDebugEnabled } = useDebug();
  const enclosing = usePageDetailContext();
  const pageDetail = page ? enclosing : undefined;
  const ids = [...leadingSections, ...facts, ...sections].map(
    (section) => section.id,
  );
  if (new Set(ids).size !== ids.length)
    throw new Error("Detail section ids must be unique within a record page");
  return (
    <RecordWorkspace
      title={pageDetail?.identity}
      compact={compact}
      figures={figures}
      needs={needs}
      leadingSections={leadingSections}
      facts={facts}
      sections={sections}
      machinery={machinery}
      strip={strip}
      keys={pageDetail !== undefined}
      tabs={pageDetail !== undefined}
      lifecycle={pageDetail ? lifecycle : undefined}
      activity={activity}
      footer={
        isDebugEnabled ? (
          <>
            <h2 className="text-xs font-semibold text-muted-foreground">
              Raw details
            </h2>
            <JsonRenderer input={rawData} pretty />
          </>
        ) : undefined
      }
    />
  );
};
