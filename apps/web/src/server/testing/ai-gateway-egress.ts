import { aiGatewayId, CF_ACCOUNT_ID } from "@cubby/shared/ai/gateway-metadata";
import { runProviderGateway } from "@cubby/shared/ai/gateway-request";
import { fromPartial } from "@total-typescript/shoehorn";

import {
  gatewayEgressInput,
  type AiGatewayEgressRpc,
} from "~/server/ai/gateway-egress-contract";

/** The egress object's daily Clef token ledger, in memory and without pruning. */
export function memoryWorkersAiClaims(): AiGatewayEgressRpc["claimWorkersAiTokens"] {
  const days = new Map<string, number>();
  const claims = new Map<string, number>();
  return async (day, eventId, tokens) => {
    const claimed = claims.get(eventId);
    if (claimed !== undefined) return { priorTokens: claimed };
    const priorTokens = days.get(day) ?? 0;
    days.set(day, priorTokens + tokens);
    claims.set(eventId, priorTokens);
    return { priorTokens };
  };
}

/**
 * The `AI_GATEWAY_EGRESS` binding every runtime has, running its Durable
 * Object's provider transport in-process so the physical `fetch` stays the
 * observed seam. Holds and the plan budget are not modeled.
 */
export const gatewayEgressEnv = (
  token = "synthetic-gateway-token",
  claimWorkersAiTokens = memoryWorkersAiClaims(),
) => ({
  AI_GATEWAY_EGRESS: {
    getByName: () =>
      fromPartial<ReturnType<Env["AI_GATEWAY_EGRESS"]["getByName"]>>({
        claimWorkersAiTokens,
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
