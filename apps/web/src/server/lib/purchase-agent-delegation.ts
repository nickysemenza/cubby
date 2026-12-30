import { signJWT, verifyJWT } from "better-auth/crypto";
import { z } from "zod";

import { MCP_RESOURCE, OAUTH_ISSUER } from "~/lib/auth-constants";

/**
 * The purchase agent's run-bound bearer token. Every MCP request checks its
 * token against this first, so it loads no repository or table.
 */

export const PURCHASE_AGENT_OAUTH_CLIENT_ID = "cubby-purchase-agent";
const DELEGATION_TTL_SECONDS = 5 * 60;

const delegationClaims = z.object({
  typ: z.literal("purchase-agent-delegation"),
  sub: z.string().min(1),
  azp: z.literal(PURCHASE_AGENT_OAUTH_CLIENT_ID),
  aud: z.literal(MCP_RESOURCE),
  iss: z.literal(`${OAUTH_ISSUER}/purchase-agent`),
  run_id: z.string().uuid(),
  grant_id: z.string().min(1),
  /** The coordinator generation of the tool call this bearer was minted for. */
  generation: z.string().min(1).optional(),
  pass_token: z.uuid(),
  model: z.string().min(1),
  iat: z.number(),
  exp: z.number(),
});

export type PurchaseAgentDelegationClaims = z.infer<typeof delegationClaims>;

export async function issuePurchaseAgentDelegation(input: {
  runId: string;
  userId: string;
  grantId: string;
  generation?: string | undefined;
  model: string;
  passToken: string;
  secret: string;
}) {
  return await signJWT(
    {
      typ: "purchase-agent-delegation",
      sub: input.userId,
      azp: PURCHASE_AGENT_OAUTH_CLIENT_ID,
      aud: MCP_RESOURCE,
      iss: `${OAUTH_ISSUER}/purchase-agent`,
      run_id: input.runId,
      grant_id: input.grantId,
      pass_token: input.passToken,
      model: input.model,
      ...(input.generation ? { generation: input.generation } : {}),
    },
    input.secret,
    DELEGATION_TTL_SECONDS,
  );
}

export async function verifyPurchaseAgentDelegation(
  token: string,
  secret: string,
): Promise<PurchaseAgentDelegationClaims | null> {
  const claims = await verifyJWT(token, secret);
  const parsed = delegationClaims.safeParse(claims);
  return parsed.success ? parsed.data : null;
}
