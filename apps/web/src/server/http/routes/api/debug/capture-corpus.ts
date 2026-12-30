import { sha256Hex } from "@cubby/schemas/values/sha256";

import { corpusId } from "~/domains/system/corpus";
import { getCaptureCorpus } from "~/server/cf-env";
import { BROWSER_AUTH, isChallenge } from "~/server/http/authenticate";
import { authenticate } from "~/server/http/member-authenticate";
import type { ServerRouteHandlers } from "~/server/http/routes/route-types";

const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
const unavailable = (status: number) => new Response(null, { status, headers });

export const handlers: ServerRouteHandlers<"/api/debug/capture-corpus"> = {
  GET: async ({ request }) => {
    const actor = await authenticate(request, BROWSER_AUTH);
    if (isChallenge(actor)) return unavailable(actor.status);
    return readCorpus(
      request,
      actor.session && !actor.delegation
        ? actor.context.actorContext.userId
        : null,
      getCaptureCorpus(),
    );
  },
};

interface CorpusStore {
  get(name: string): Promise<
    Disposable & {
      log(options: {
        ref: string;
        limit: number;
      }): Promise<readonly { hash: string }[]>;
      readFile(options: {
        ref: string;
        path: string;
      }): Promise<{ text(): Promise<string> } | null>;
    }
  >;
}

export async function readCorpus(
  request: Request,
  user: string | null,
  binding: CorpusStore | undefined,
) {
  if (!user) return unavailable(403);
  const params = new URL(request.url).searchParams;
  const id = params.get("id");
  if (id !== null && !corpusId.safeParse(id).success) return unavailable(400);

  if (!binding) return unavailable(503);
  const owner = await sha256Hex(user);
  try {
    using repo = await binding.get("pages");
    const [head] = await repo.log({ ref: "main", limit: 1 });
    if (!head) return unavailable(404);
    if (id && params.get("revision") !== head.hash) return unavailable(409);
    const file = await repo.readFile({
      ref: head.hash,
      path: owner + "/" + (id ?? "index") + ".json",
    });
    if (!file) return unavailable(404);
    const content: unknown = JSON.parse(await file.text());
    return Response.json(
      id ? content : { revision: head.hash, cases: content },
      { headers },
    );
  } catch {
    return unavailable(503);
  }
}
