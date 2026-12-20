import { AI_FUNDING_SOURCES } from "@cubby/schemas/values/ai/funding";
import { CF_ACCOUNT_ID } from "~/server/ai/gateway-metadata";
import { subscriberCreditSource } from "~/server/ai/gateway-request";
import { localSecret } from "tooling/local-providers/local-secret";
import gateway from "./live-gateway";

export async function sendCreditReplay(
  request: Request,
  route: string,
  turns: { status: number; funding: string }[],
  limit: number,
  send = sendThroughGateway,
) {
  const source = subscriberCreditSource(route, request.headers);
  const funding = source && AI_FUNDING_SOURCES[source].funding;
  if (
    process.env.CI ||
    process.env.CUBBY_BROWSER_REPLAY_CREDIT !== "1" ||
    request.method !== "POST" ||
    turns.length >= limit ||
    !new URL(request.url).pathname.startsWith("/" + route + "/") ||
    !funding ||
    funding !== request.headers.get("x-cubby-inference-funding")
  )
    throw new Error(
      "Replay requires the selected provider’s included credit route",
    );
  const turn = { status: 0, funding };
  turns.push(turn);
  request.headers.set("cf-aig-collect-log-payload", "false");
  const response = await send(request);
  turn.status = response.status;
  return response;
}

async function sendThroughGateway(request: Request) {
  const token = localSecret(["AI_GATEWAY_API_KEY"]);
  if (!token) throw new Error("Missing local gateway credential");
  return gateway.fetch(request, {
    ACCOUNT_ID: CF_ACCOUNT_ID,
    GATEWAY_TOKEN: token,
    GATEWAY_ENVIRONMENT: "development",
  });
}
