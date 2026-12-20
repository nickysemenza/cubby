import { z } from "zod";

export const archivedOrder = z.object({
  order: z.string(),
  date: z.iso.date(),
  totalCents: z.int(),
  lines: z.array(z.string()).min(1),
});
type Order = z.infer<typeof archivedOrder>;

function lineMismatch(
  lines: string[],
  index: number,
  received: string | undefined,
) {
  if (received === undefined) return "missing";
  if (lines.includes(received)) return "sequence or duplicate";
  const expected = lines[index]!;
  const split = expected.lastIndexOf(":");
  if (
    split > 0 &&
    received.lastIndexOf(":") === split &&
    expected.slice(0, split) === received.slice(0, split)
  )
    return "quantity";
  return "SKU or format";
}

// Order batches can arrive in any order. Merchandise rows within each order cannot.
// Report positions and field names only. The runner prints thrown errors verbatim.
export function checkArchivedOrders(expected: Order[], actual: Order[]) {
  const misses: string[] = [];
  for (const [index, key] of expected.entries()) {
    const rows = actual.filter((row) => row.order === key.order);
    const fields: string[] = [];
    if (rows.length !== 1)
      fields.push(rows.length ? "duplicate order" : "missing order");
    else {
      const row = rows[0]!;
      if (key.date !== row.date) fields.push("date");
      if (key.totalCents !== row.totalCents) fields.push("totalCents");
      if (key.lines.length !== row.lines.length) fields.push("line count");
      const first = key.lines.findIndex((line, i) => line !== row.lines[i]);
      if (first >= 0) {
        const reason = lineMismatch(key.lines, first, row.lines[first]);
        fields.push(
          "first differing line " + (first + 1) + " (" + reason + ")",
        );
      }
    }
    if (fields.length)
      misses.push("order " + (index + 1) + " " + fields.join(", "));
  }
  if (misses.length || expected.length !== actual.length)
    throw new Error(
      `Matched ${expected.length - misses.length}/${expected.length} archived orders, returned ${actual.length}. ${misses.join(". ")}`,
    );
}
