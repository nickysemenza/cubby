import { memberPiContract } from "~/domains/member-pi/member-pi.contract";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import { requirePiSession } from "../repo/session-store";
import { productionMemberPiPorts } from "../service/model";
import {
  decidePiChange,
  endPiSession,
  inProcessTools,
  readPiSession,
  sendPiMessage,
  startPiSession,
  undoPiChange,
} from "../service/session";

/** A member's own session controls; a Pi principal never reaches these (view exposure). */
async function member(context: AuthenticatedRequestContext) {
  const party = await context.currentParty();
  if (!party)
    throw new Error("This login is not linked to a member ledger party yet.");
  if (context.actorContext.agentId?.startsWith("member-pi:"))
    throw new Error("A Pi session cannot control Pi sessions.");
  return context;
}

export const memberPiHandlers = implementOperationDomain(memberPiContract, {
  start: async (context, input) =>
    startPiSession(
      (await member(context)).db,
      context.actorContext,
      input.records,
    ),
  read: (context, input) =>
    readPiSession(context.db, context.actorContext, input.run),
  send: async (context, input) => {
    await member(context);
    const session = await requirePiSession(
      context.db,
      context.actorContext,
      input.run,
      { running: true },
    );
    return sendPiMessage(
      context,
      input.run,
      input.message,
      productionMemberPiPorts(context.db, session.runId),
    );
  },
  decide: async (context, input) =>
    decidePiChange(await member(context), input, { tools: inProcessTools }),
  undo: async (context, input) =>
    undoPiChange(await member(context), input, { tools: inProcessTools }),
  end: async (context, input) =>
    endPiSession((await member(context)).db, context.actorContext, input.run),
});
