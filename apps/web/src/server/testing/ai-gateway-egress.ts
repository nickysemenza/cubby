import { fromPartial } from "@total-typescript/shoehorn";

import {
  gatewayEgressInput,
  type AiGatewayEgressRpc,
} from "~/server/ai/gateway-egress-contract";
import { aiGatewayId, CF_ACCOUNT_ID } from "~/server/ai/gateway-metadata";
import { runProviderGateway } from "~/server/ai/gateway-request";

/** The egress object's shared daily Workers AI neuron ledger, in memory and without pruning. */
export function memoryWorkersAiClaims(): AiGatewayEgressRpc["claimWorkersAiNeurons"] {
  const days = new Map<string, number>();
  const claims = new Map<string, number>();
  return async (day, eventId, neurons) => {
    const claimed = claims.get(eventId);
    if (claimed !== undefined) return { priorNeurons: claimed };
    const priorNeurons = days.get(day) ?? 0;
    const micro = Math.max(0, Math.round(neurons * 1_000_000)) / 1_000_000;
    days.set(day, priorNeurons + micro);
    claims.set(eventId, priorNeurons);
    return { priorNeurons };
  };
}

/**
 * The `AI_GATEWAY_EGRESS` binding every runtime has, running its Durable
 * Object's provider transport in-process so the physical `fetch` stays the
 * observed seam. Holds and the plan budget are not modeled.
 */
export const gatewayEgressEnv = (
  token = "synthetic-gateway-token",
  claimWorkersAiNeurons = memoryWorkersAiClaims(),
) => ({
  AI_GATEWAY_EGRESS: {
    getByName: () =>
      fromPartial<ReturnType<Env["AI_GATEWAY_EGRESS"]["getByName"]>>({
        claimWorkersAiNeurons,
        fundingRefusals: async () => ({}),
        fetch: async (request: Request) => {
          const input = gatewayEgressInput.parse(await request.json());
          return runProviderGateway({
            accountId: CF_ACCOUNT_ID,
            gatewayId: aiGatewayId(input.controls.metadata.environment),
            token,
            provider: input.provider,
            controls: input.controls,
            request: {
              endpoint: input.endpoint,
              input: new URL(`https://gateway.internal/${input.endpoint}`),
              init: { method: "POST" },
              headers: new Headers(input.headers),
              signal: request.signal,
              query: async () => input.query,
            },
          });
        },
      }),
  },
});
