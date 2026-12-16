import { healthContract } from "~/domains/health/health.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import {
  archiveMember,
  authorizeClient,
  browseHealth,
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
  status: (context, input) => healthStatus(context, input.member),
  series: async (context, input) =>
    healthSeries(
      context.db,
      (await archiveMember(context, input.member)).id,
      input,
    ),
  browse: async (context, input) =>
    browseHealth(
      context.db,
      (await archiveMember(context, input.member)).id,
      input,
    ),
  detail: async (context, input) =>
    healthDetail(
      context.db,
      (await archiveMember(context, input.member)).id,
      input,
    ),
  connect: (context, input) => acknowledge(connectHealth(context, input)),
  disconnect: (context, input) =>
    acknowledge(disconnectHealth(context, input.erase)),
  grant: (context, input) => acknowledge(authorizeClient(context, input)),
  progress: (context, input) => acknowledge(uploadHealth(context, input)),
  ingest: (context, input) => acknowledge(uploadHealth(context, input)),
  stage: (context, input) => acknowledge(uploadHealth(context, input)),
});
