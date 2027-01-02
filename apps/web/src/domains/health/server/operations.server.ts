import { healthContract } from "~/domains/health/health.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import {
  buildHealthProvenancePresentation,
  buildHealthStatusPresentation,
} from "./health-presentation";
import {
  archiveMember,
  browseHealth,
  browseOverlappingHealth,
  connectHealth,
  disconnectHealth,
  healthDetail,
  healthStatus,
  healthSeries,
  uploadHealth,
} from "./repo/archive";

async function acknowledge(write: Promise<void>) {
  await write;
  return { accepted: true };
}
export const healthHandlers = implementOperationDomain(healthContract, {
  status: async (context, input) => {
    const status = await healthStatus(context, input.member);
    return {
      ...status,
      presentation: buildHealthStatusPresentation(status),
    };
  },
  series: async (context, input) =>
    healthSeries(
      context.db,
      (await archiveMember(context, input.member)).id,
      input,
    ),
  browse: async (context, input) => {
    const { id } = await archiveMember(context, input.member);
    return input.overlapLabels
      ? browseOverlappingHealth(context.db, id, {
          ...input,
          labels: input.overlapLabels,
        })
      : browseHealth(context.db, id, input);
  },
  detail: async (context, input) => {
    const detail = await healthDetail(
      context.db,
      (await archiveMember(context, input.member)).id,
      input,
    );
    return {
      ...detail,
      presentation: buildHealthProvenancePresentation(detail.data),
    };
  },
  connect: (context, input) => acknowledge(connectHealth(context, input)),
  disconnect: (context, input) =>
    acknowledge(disconnectHealth(context, input.erase)),
  progress: (context, input) => acknowledge(uploadHealth(context, input)),
  ingest: (context, input) => acknowledge(uploadHealth(context, input)),
  stage: (context, input) => acknowledge(uploadHealth(context, input)),
});
