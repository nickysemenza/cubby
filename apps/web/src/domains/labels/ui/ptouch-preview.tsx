import { getShortcodeUrl } from "@cubby/schemas/values/shortcode";

import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Description } from "~/ui/primitives/description";

import type { LabelItem } from "./sheet-layouts";

export function PtouchPreview({
  items,
}: {
  items: (LabelItem & { copyKey?: string })[];
}) {
  return (
    <StaticTable
      className="table-auto"
      rows={items}
      rowKey={(item) => item.copyKey ?? item.shortcode}
      columns={(col) => [
        col.text("Shortcode", (item) => item.shortcode, {
          cellClassName: "font-mono",
        }),
        {
          id: "column-1",
          header: "Name",
          cellClassName: "whitespace-normal",
          cell: (item) => (
            <>
              {item.name}
              {item.parentName && (
                <Description as="span" size="xs" className="ml-2">
                  {item.parentName}
                </Description>
              )}
            </>
          ),
        },
        col.text("URL", (item) => getShortcodeUrl(item.shortcode), {
          cellClassName: "text-muted-foreground",
        }),
      ]}
    />
  );
}
