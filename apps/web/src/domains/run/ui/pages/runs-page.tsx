import { systemRunsOverride } from "~/domains/run/ui/run-list-telemetry";
import { listPage } from "~/entity/routing/list-page";

export const RunsPage = listPage({
  entity: "run",
  override: systemRunsOverride,
});
