import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Badge } from "~/ui/primitives/badge";
import { Section } from "~/ui/surfaces/section";

import { NON_VISUAL_UI_FILES, specimenAnchor, UI_SPECIMENS } from "./catalog";

type CoverageRow = {
  file: string;
  folder: string;
  specimen: { id: string; title: string } | null;
  reason: string | null;
};

const ROWS: readonly CoverageRow[] = [
  ...UI_SPECIMENS.flatMap((specimen) =>
    specimen.files.map((file) => ({
      file,
      folder: file.split("/")[1] ?? "",
      specimen: { id: specimen.id, title: specimen.title },
      reason: null,
    })),
  ),
  ...NON_VISUAL_UI_FILES.map((entry) => ({
    file: entry.file,
    folder: entry.file.split("/")[1] ?? "",
    specimen: null,
    reason: entry.reason,
  })),
].sort((a, b) => a.file.localeCompare(b.file));

const DRAWN = ROWS.filter((row) => row.specimen).length;
const DRAWING_SPECIMENS = UI_SPECIMENS.filter(
  (specimen) => specimen.files.length > 0,
).length;

/**
 * Every registered `ui/` file, where it is drawn or why it has nothing to
 * draw. `catalog-completeness.unit.test.ts` keeps this list equal to the
 * folder, so the count here is the folder's count.
 */
export function CompletenessTable({
  query,
  onJumpToSpecimen,
}: {
  query: string;
  onJumpToSpecimen?: (specimenId: string) => void;
}) {
  const needle = query.trim().toLocaleLowerCase();
  const rows = needle
    ? ROWS.filter((row) =>
        [row.file, row.specimen?.title ?? "", row.reason ?? ""].some((text) =>
          text.toLocaleLowerCase().includes(needle),
        ),
      )
    : ROWS;
  return (
    <Section
      id="ui-completeness"
      title="Completeness"
      headingAs="h2"
      count={formatCount(ROWS.length)}
      caption={
        <span data-testid="ui-catalog-completeness-summary">
          {formatCount(ROWS.length)} registered ui/ files · {formatCount(DRAWN)}{" "}
          drawn by {formatCount(DRAWING_SPECIMENS)} specimens ·{" "}
          {formatCount(NON_VISUAL_UI_FILES.length)} non-visual. The completeness
          unit test fails when a ui/ file is missing here.
        </span>
      }
    >
      <StaticTable
        data-testid="ui-catalog-completeness"
        aria-label="ui/ file coverage"
        rows={rows}
        rowKey={(row) => row.file}
        emptyMessage="No ui/ files match the search."
        columns={[
          {
            id: "file",
            header: "File",
            rowHeader: true,
            cellClassName: "font-mono text-xs break-all",
            cell: (row) => row.file,
          },
          {
            id: "layer",
            header: "Layer",
            cell: (row) => (
              <Badge variant="secondary" size="sm">
                {row.folder}
              </Badge>
            ),
          },
          {
            id: "coverage",
            header: "Coverage",
            cell: (row) =>
              row.specimen ? (
                <a
                  href={`#${specimenAnchor(row.specimen.id)}`}
                  onClick={(event) => {
                    if (!onJumpToSpecimen || !row.specimen) return;
                    event.preventDefault();
                    onJumpToSpecimen(row.specimen.id);
                  }}
                  className="text-link underline-offset-2 hover:underline"
                >
                  {row.specimen.title}
                </a>
              ) : (
                <span className="text-muted-foreground">
                  Non-visual: {row.reason}
                </span>
              ),
          },
        ]}
      />
    </Section>
  );
}
