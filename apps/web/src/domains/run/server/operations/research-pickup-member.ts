import { buildActorContext } from "@cubby/schemas/context";
import {
  productShortcode,
  runShortcode,
  userId,
} from "@cubby/schemas/identifiers";
import { z } from "zod";

import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import {
  configuredPublicManualRunner,
  pickupJson,
  readPickupRequest,
} from "~/domains/run/server/operations/research-pickup-handler";
import { publicManualIdentity } from "~/lib/public-manual-pickup";
import { getAppOrigin } from "~/server/cf-env";
import { db } from "~/server/db";
import { getAuth } from "~/server/http/auth";

import {
  handBackPublicManualPickup,
  previewPublicManualTarget,
  queuePublicManualPickup,
  readPublicManualPickup,
  setPublicManualPickup,
} from "../repo/research-pickup";

const memberAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("set_enabled"), enabled: z.boolean() }),
  z.strictObject({
    action: z.literal("queue"),
    product: productShortcode,
    identity: publicManualIdentity,
  }),
  z.strictObject({ action: z.literal("hand_back"), run: runShortcode }),
]);

export async function handleMemberResearchPickup(request: Request) {
  if (request.method !== "GET" && request.method !== "POST")
    return pickupJson({ error: "method_not_allowed" }, 405);
  // This UI route takes only the member's browser session. Its writes require
  // our origin and JSON, independent of Better Auth's own endpoint CSRF gates.
  if (request.headers.has("authorization"))
    return pickupJson({ error: "unauthorized" }, 401);
  if (
    request.method === "POST" &&
    request.headers.get("origin") !==
      new URL(getAppOrigin() ?? request.url).origin
  )
    return pickupJson({ error: "forbidden" }, 403);
  const session = await getAuth().api.getSession({
    headers: request.headers,
    query: { disableRefresh: true },
  });
  if (!session?.user.id) return pickupJson({ error: "unauthorized" }, 401);
  const member = userId.parse(session.user.id);
  if (!(await currentMemberLedgerParty(db, { userId: member })))
    return pickupJson({ error: "forbidden" }, 403);
  const runner = configuredPublicManualRunner();
  if (request.method === "GET") {
    const selected = new URL(request.url).searchParams.get("product");
    if (selected === null)
      return pickupJson(await readPublicManualPickup(db, member, runner));
    const product = productShortcode.safeParse(selected);
    if (!product.success) return pickupJson({ error: "invalid_request" }, 400);
    return pickupJson({
      identity: await previewPublicManualTarget(db, product.data),
    });
  }
  const parsed = memberAction.safeParse(await readPickupRequest(request));
  if (!parsed.success) return pickupJson({ error: "invalid_request" }, 400);
  const action = parsed.data;
  let saved: boolean;
  switch (action.action) {
    case "set_enabled":
      saved = await setPublicManualPickup(db, member, runner, action.enabled);
      break;
    case "queue":
      saved =
        runner !== null &&
        (await queuePublicManualPickup(
          db,
          buildActorContext(member, "web"),
          runner,
          action.product,
          action.identity,
        ));
      break;
    case "hand_back":
      saved = await handBackPublicManualPickup(db, member, action.run);
      break;
  }
  return saved
    ? pickupJson({ saved: true })
    : pickupJson({ error: "unavailable" }, 409);
}
