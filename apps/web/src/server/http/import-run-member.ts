import { authenticate, BROWSER_AUTH, isChallenge } from "./authenticate";

export async function importRunMember(request: Request) {
  const auth = await authenticate(request, BROWSER_AUTH);
  if (isChallenge(auth)) {
    return Response.json(
      { error: auth.message },
      {
        status: auth.status,
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  }
  const party = await auth.context.currentParty();
  if (!party)
    return Response.json(
      { error: "Member identity is required" },
      { status: 403, headers: { "Cache-Control": "private, no-store" } },
    );
  return { context: auth.context, party };
}
