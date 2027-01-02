import type { EntityReportOut } from "@cubby/schemas/entity-report";

import { ReportBlocks } from "~/entity/entity-detail/report-slot";
import { formatCount } from "~/lib/number-format";
import { IndexedSections } from "~/ui/data-ink/table/indexed-sections";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";

export type ProjectPortfolioAnalyticsViewProps = {
  data: EntityReportOut | undefined;
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
};

export function ProjectPortfolioAnalyticsView({
  data,
  isLoading,
  error,
  onRetry,
}: ProjectPortfolioAnalyticsViewProps) {
  return (
    <Visualization
      state={visualizationState({
        data,
        isLoading,
        error,
        empty: false,
        onRetry,
      })}
      height={400}
    >
      {data ? (
        <IndexedSections
          groups={[
            {
              id: "detail-group-analytics",
              title: "Portfolio analytics",
              sections: data.blocks.map((block, index) => ({
                id: `portfolio-${index}`,
                title:
                  ("title" in block ? block.title : undefined) ??
                  (data.blocks.length > 1
                    ? `Portfolio section ${formatCount(index + 1)}`
                    : "Portfolio"),
                content: (
                  <ReportBlocks
                    blocks={[
                      "title" in block ? { ...block, title: undefined } : block,
                    ]}
                  />
                ),
              })),
            },
          ]}
        />
      ) : null}
    </Visualization>
  );
}
