import { useState } from "react";

import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Picker } from "~/ui/forms/picker";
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

const LAYER_OPTIONS = (() => {
  const counts = new Map<string, number>();
  for (const row of ROWS) {
    counts.set(row.folder, (counts.get(row.folder) ?? 0) + 1);
  }
  return [
    { value: "all", label: `All (${formatCount(ROWS.length)})` },
    ...[...counts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([folder, count]) => ({
        value: folder,
        label: `${folder} (${formatCount(count)})`,
      })),
  ] as const;
})();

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
  const [folder, setFolder] = useState("all");
  const needle = query.trim().toLocaleLowerCase();
  const rows = ROWS.filter((row) => {
    if (folder !== "all" && row.folder !== folder) return false;
    if (!needle) return true;
    return [row.file, row.specimen?.title ?? "", row.reason ?? ""].some(
      (text) => text.toLocaleLowerCase().includes(needle),
    );
  });
  return (
    <Section
      id="ui-completeness"
      title="Completeness"
      headingAs="h2"
      count={formatCount(rows.length)}
      caption={
        <span data-testid="ui-catalog-completeness-summary">
          Every ui/ file and where it is drawn: {formatCount(DRAWN)} by{" "}
          {formatCount(DRAWING_SPECIMENS)} specimens,{" "}
          {formatCount(NON_VISUAL_UI_FILES.length)} with nothing to draw.
        </span>
      }
      actions={
        <Picker
          mode="segmented"
          label="Filter completeness by layer"
          options={LAYER_OPTIONS}
          value={folder}
          onValueChange={(next) => setFolder(next ?? "all")}
        />
      }
    >
      <StaticTable
        data-testid="ui-catalog-completeness"
        aria-label="ui/ file coverage"
        containerClassName="max-h-[70dvh] overflow-auto [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-20"
        rows={rows}
        rowKey={(row) => row.file}
        emptyMessage="No ui/ files match the search."
        columns={[
          {
            id: "file",
            header: "File",
            rowHeader: true,
            headClassName: "sticky left-0 z-10 bg-card",
            cellClassName:
              "sticky left-0 z-10 max-w-[min(42vw,24rem)] border-r border-border bg-card font-mono text-xs whitespace-normal [overflow-wrap:anywhere]",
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
                  className="text-link underline decoration-link/40 underline-offset-2 hover:decoration-link"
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
