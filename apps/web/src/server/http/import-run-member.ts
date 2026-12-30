import { sessionRequestContext } from "./session-request-context";

export async function importRunMember(request: Request) {
  const context = await sessionRequestContext(request.headers);
  if (!context) {
    return Response.json(
      { error: "Sign in required" },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  const party = await context.currentParty();
  if (!party)
    return Response.json(
      { error: "Member identity is required" },
      { status: 403, headers: { "Cache-Control": "private, no-store" } },
    );
  return { context, party };
}
