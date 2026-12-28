import { loadWardrobeCare } from "~/domains/inventory/server/repo/wardrobe-care";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

export const reportBindings = {
  "inventory.operator": reportBuilder(async (db, code) => {
    const id = await resolveLiveShortcode(db, code, "inventory");
    if (!id) return [];
    const care = (await loadWardrobeCare(db, [id])).get(id);
    if (!care) return [];
    return [
      {
        kind: "stats",
        title: "Garment care",
        figures: [
          {
            label: "Needs tailoring",
            value: care.tailoringCount,
            format: "count",
          },
          { label: "To discard", value: care.discardCount, format: "count" },
          { label: "Both markers", value: care.bothCount, format: "count" },
        ],
      },
    ];
  }),
};
