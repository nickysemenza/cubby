import { importRunMember } from "~/server/http/import-run-member";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

async function handler(input: {
  request: Request;
  params: { publicId: string; _splat?: string };
}) {
  const member = await importRunMember(input.request);
  if (member instanceof Response) return member;
  const { context, party } = member;
  if (!party)
    return Response.json(
      { error: "Member identity is required" },
      { status: 403 },
    );
  // Loaded on request: the proxy reaches run-control and the AI SDK stack.
  const { proxyPurchaseAgentRequest } =
    await import("~/domains/purchase-import/server/service/agent-proxy");
  return await proxyPurchaseAgentRequest({
    request: input.request,
    publicId: input.params.publicId,
    suffix: input.params._splat ?? "",
    context,
    party,
  });
}

export const handlers: ServerRouteHandlers<"/api/import/runs/$publicId/agent/$"> =
  { GET: handler, HEAD: handler, POST: handler };
