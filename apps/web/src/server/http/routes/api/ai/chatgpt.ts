import { chatGptStatus, chatGptModel } from "@cubby/schemas/chatgpt";
import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { z } from "zod";

import { resolveTargetMemberParty } from "~/domains/ledger-party/server/repo/target-member";
import { requireChatGptPlan } from "~/server/ai/chatgpt/client";
import type { ChatGptPlanRpc } from "~/server/ai/chatgpt/rpc";
import { API_AUTH, isChallenge } from "~/server/http/authenticate";
import { authenticate } from "~/server/http/member-authenticate";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

async function handle(
  request: Request,
  action: (
    plan: ChatGptPlanRpc,
  ) => Promise<
    | z.infer<typeof chatGptStatus>
    | z.infer<typeof chatGptModel>[]
    | { disconnected: boolean }
  >,
  authorize = false,
) {
  try {
    const authenticated = await authenticate(request, API_AUTH);
    if (isChallenge(authenticated))
      return Response.json(
        { error: authenticated.message },
        { status: authenticated.status },
      );
    const headers = new Headers(authenticated.responseHeaders);
    headers.set("Cache-Control", "private, no-store");
    const rawMember = new URL(request.url).searchParams.get("member");
    const ledgerPartyId = rawMember
      ? (
          await resolveTargetMemberParty(
            authenticated.context,
            ledgerPartyShortcode.parse(rawMember),
          )
        ).party.id
      : (await authenticated.context.currentParty())?.id;
    return Response.json(
      await action(await requireChatGptPlan(ledgerPartyId, authorize)),
      { headers },
    );
  } catch (error) {
    return Response.json(
      { error: getErrorMessage(error) },
      { status: 400, headers: { "Cache-Control": "private, no-store" } },
    );
  }
}

export const handlers: ServerRouteHandlers<"/api/ai/chatgpt"> = {
  GET: ({ request }) =>
    handle(request, (plan) => {
      const params = new URL(request.url).searchParams;
      return params.has("models") ? plan.models() : plan.status();
    }),
  PATCH: ({ request }) => handle(request, (plan) => plan.dismissWelcome()),
  DELETE: ({ request }) =>
    handle(
      request,
      async (plan) => {
        await plan.disconnect();
        return { disconnected: true };
      },
      true,
    ),
};
