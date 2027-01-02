import type {
  EntityReportOut,
  ReportBlock,
} from "@cubby/schemas/entity-report";

import { formatCurrency } from "~/lib/number-format";

const NAMES = 3;

type Stats = Extract<ReportBlock, { kind: "stats" }>;

const figureText = (figure: Stats["figures"][number]) =>
  figure.text ??
  (figure.value === null
    ? "—"
    : figure.format === "money"
      ? formatCurrency(figure.value)
      : String(figure.value));

type Line = { digest: string; figure?: string; context?: string };

function tableLine(
  block: Extract<ReportBlock, { kind: "table" }>,
): Line | undefined {
  if (!block.rows.length)
    return block.empty
      ? { digest: block.empty, figure: "0", context: block.empty }
      : undefined;
  const rows = `${block.rows.length}${block.truncated ? "+" : ""}`;
  return {
    digest: `${rows} ${block.rows.length === 1 ? "row" : "rows"}`,
    figure: rows,
    context: block.rows.length === 1 ? "row" : "rows",
  };
}

function checklistLine(
  block: Extract<ReportBlock, { kind: "checklist" }>,
): Line | undefined {
  if (block.summary) return { digest: block.summary };
  if (!block.items.length)
    return block.empty ? { digest: block.empty } : undefined;
  const passed = block.items.filter((item) => item.state === "pass").length;
  const figure = `${passed}/${block.items.length}`;
  return { digest: `${figure} checked`, figure, context: "checked" };
}

/** One block in words, or undefined when it has no line worth reading. */
function blockLine(block: ReportBlock): Line | undefined {
  switch (block.kind) {
    case "stats": {
      const [lead, ...rest] = block.figures;
      if (!lead) return undefined;
      const words = (figure: Stats["figures"][number]) =>
        `${figure.label} ${figureText(figure)}`;
      return {
        digest: block.figures.slice(0, NAMES).map(words).join(" · "),
        figure: figureText(lead),
        context: rest.length
          ? rest
              .slice(0, NAMES - 1)
              .map(words)
              .join(" · ")
          : lead.label,
      };
    }
    case "records": {
      const count = block.totalCount ?? block.rows.length;
      if (count === 0)
        return block.empty
          ? { digest: block.empty, figure: "0", context: block.empty }
          : undefined;
      const names = `${block.rows
        .slice(0, NAMES)
        .map((row) => row.title)
        .join(", ")}${count > Math.min(NAMES, block.rows.length) ? "…" : ""}`;
      return {
        digest: [
          `${count} · ${names}`,
          ...(block.footer ? [block.footer] : []),
        ].join(" · "),
        figure: String(count),
        context: names,
      };
    }
    case "progress":
      return block.summary
        ? {
            digest: block.summary,
            ...(block.total
              ? {
                  figure: `${Math.round((block.processed / block.total) * 100)}%`,
                  context: block.summary,
                }
              : {}),
          }
        : undefined;
    case "note":
      return block.text ? { digest: block.text } : undefined;
    case "table":
      return tableLine(block);
    case "chart":
      return block.caption ? { digest: block.caption } : undefined;
    case "schedule":
      return block.rows.length
        ? {
            digest: `${block.rows.length} scheduled`,
            figure: String(block.rows.length),
            context: "scheduled",
          }
        : undefined;
    case "checklist":
      return checklistLine(block);
  }
}

/**
 * The lines a folded report stands on, composed once from its blocks for every
 * client: a builder's own wins, else the first block that reads well in one
 * line (its leading figures, a record count with the first names, a progress
 * summary or a note). `digest` is the whole line; `figure` and `context` split
 * it for a glance cell.
 */
export function withDigest(report: EntityReportOut): EntityReportOut {
  if (report.digest !== undefined && report.figure !== undefined) return report;
  for (const block of report.blocks) {
    const line = blockLine(block);
    if (!line) continue;
    const digest = report.digest ?? line.digest;
    const figure = report.figure ?? line.figure;
    const rawContext = report.context ?? line.context;
    const context =
      figure === undefined && rawContext === digest ? undefined : rawContext;
    return {
      ...report,
      digest,
      figure,
      context,
    };
  }
  if (
    report.figure === undefined &&
    report.digest !== undefined &&
    report.context === report.digest
  ) {
    return { ...report, context: undefined };
  }
  return report;
}
