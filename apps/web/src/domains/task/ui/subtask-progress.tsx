import { formatCount } from "~/lib/number-format";
import { Badge } from "~/ui/primitives/badge";

export function SubtaskProgress({
  done,
  total,
}: {
  done: number;
  total: number;
}) {
  return total > 0 ? (
    <Badge variant="outline" className="tabular-nums">
      {formatCount(done)}/{formatCount(total)}
    </Badge>
  ) : null;
}
