import { countLabel } from "@cubby/shared/pluralize";

import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";

export function OrphanedClientMaintenance({
  count,
  error,
  isCleaning,
  onCleanup,
  onRetry,
}: {
  count: number | undefined;
  error: unknown;
  isCleaning: boolean;
  onCleanup: () => void;
  onRetry: () => void;
}) {
  if (error) {
    return (
      <Stack gap="sm">
        <ErrorDisplay error={error} />
        <div>
          <Button variant="outline" onClick={onRetry}>
            Retry abandoned registrations
          </Button>
        </div>
      </Stack>
    );
  }

  if (!count) return null;

  return (
    <Row align="center" gap="sm" wrap>
      <span className="text-xs text-muted-foreground">
        {countLabel(count, "abandoned registration")} — connect attempts that
        never reached the consent screen.
      </span>
      <Button
        variant="outline"
        size="sm"
        disabled={isCleaning}
        onClick={onCleanup}
      >
        {isCleaning ? "Cleaning up…" : "Clean up"}
      </Button>
    </Row>
  );
}
