import { locationContentsValuationReport } from "~/domains/location/server/repo/report-location";
import {
  identityBuilder,
  reportDependency,
} from "~/server/generic/entity-report/repo/dependency";
import { locationId } from "~/server/generic/entity-report/repo/record-dependencies";
import { locationAiDescriptionReport } from "~/server/generic/entity-report/repo/records";

export const reportBindings = {
  "location.contents-valuation": reportDependency(async (execution) =>
    locationContentsValuationReport(
      execution.request.db,
      await execution.read(locationId),
    ),
  ),
  "location.ai-description": identityBuilder(
    locationId,
    locationAiDescriptionReport,
  ),
};
