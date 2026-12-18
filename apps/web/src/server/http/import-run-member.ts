import { createRequestContext, requireActor } from "./request-context";

export async function importRunMember(request: Request) {
  const session = await createRequestContext({ headers: request.headers });
  if (!session.auth.userId) {
    return Response.json(
      { error: "Sign in required" },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  const context = requireActor(session);
  const party = await context.currentParty();
  if (!party)
    return Response.json(
      { error: "Member identity is required" },
      { status: 403, headers: { "Cache-Control": "private, no-store" } },
    );
  return { context, party };
}
