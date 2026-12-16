import { createFileRoute } from "@tanstack/react-router";

async function handler({ request }: { request: Request }) {
  const { handleMemberResearchPickup } =
    await import("~/server/domains/run/operations/research-pickup-member");
  return handleMemberResearchPickup(request);
}

export const Route = createFileRoute("/api/research-pickup/member")({
  server: { handlers: { GET: handler, POST: handler } },
});
