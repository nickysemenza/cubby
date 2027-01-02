import { chatGptStatus, chatGptModel } from "@cubby/schemas/chatgpt";
import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { z } from "zod";

import { resolveTargetMemberParty } from "~/domains/ledger-party/server/repo/target-member";
import { requireChatGptPlan } from "~/server/ai/chatgpt/client";
import type { ChatGptPlanRpc } from "~/server/ai/chatgpt/rpc";
import { AppError } from "~/server/errors/app-error";
import {
  API_AUTH,
  authenticate,
  isChallenge,
} from "~/server/http/authenticate";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

const APP_ERROR_STATUS: Partial<Record<AppError["code"], number>> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  UPGRADE_REQUIRED: 426,
  SERVICE_UNAVAILABLE: 503,
};

function errorStatus(error: unknown): number {
  if (error instanceof AppError) {
    return APP_ERROR_STATUS[error.code] ?? 500;
  }
  if (
    error instanceof Error &&
    error.message.includes("unavailable in this runtime")
  ) {
    return 503;
  }
  return 500;
}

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
    let ledgerPartyId: string | undefined;
    if (rawMember) {
      const parsedMember = ledgerPartyShortcode.safeParse(rawMember);
      if (!parsedMember.success) {
        return Response.json(
          { error: getErrorMessage(parsedMember.error) },
          { status: 400, headers },
        );
      }
      ledgerPartyId = (
        await resolveTargetMemberParty(authenticated.context, parsedMember.data)
      ).party.id;
    } else {
      ledgerPartyId = (await authenticated.context.currentParty())?.id;
    }
    return Response.json(
      await action(await requireChatGptPlan(ledgerPartyId, authorize)),
      { headers },
    );
  } catch (error) {
    return Response.json(
      { error: getErrorMessage(error) },
      {
        status: errorStatus(error),
        headers: { "Cache-Control": "private, no-store" },
      },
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
