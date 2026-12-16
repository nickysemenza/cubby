import { createHash, timingSafeEqual } from "node:crypto";

import {
  claimPublicManualPickup,
  returnPublicManualPickup,
} from "~/domains/run/server/repo/research-pickup";
import {
  isApprovedPublicManualEntry,
  parsePublicManualCatalogKey,
} from "~/lib/public-manual-catalog.server";
import {
  publicManualCatalogBase,
  publicManualRequest,
  publicManualToken,
} from "~/lib/public-manual-pickup";
import { getAuthBindings } from "~/server/cf-env";
import { db, type Database } from "~/server/db";

export function configuredPublicManualRunner(env = getAuthBindings()) {
  const token = env?.PUBLIC_MANUAL_RUNNER_TOKEN;
  const catalogBase = publicManualCatalogBase(env?.PUBLIC_MANUAL_CATALOG_BASE);
  if (!token || !publicManualToken.test(token) || !catalogBase) return null;
  const configuredKey = env?.PUBLIC_MANUAL_CATALOG_KEY;
  const key = parsePublicManualCatalogKey(configuredKey);
  if (!key && configuredKey !== "trusted-runner") return null;
  const fingerprint = createHash("sha256")
    .update(token)
    .update("\0")
    .update(catalogBase.href)
    .update("\0")
    .update(key?.export({ type: "spki", format: "der" }) ?? "trusted-runner")
    .digest("hex");
  return { token, fingerprint, catalogBase, key };
}

export function pickupJson(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function readPickupRequest(request: Request): Promise<unknown> {
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim() !==
    "application/json"
  )
    return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(2048);
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done)
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            bytes.subarray(0, size),
          ),
        );
      if (size + part.value.byteLength > bytes.length) {
        await reader.cancel();
        return null;
      }
      bytes.set(part.value, size);
      size += part.value.byteLength;
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

/** Dedicated ingress. This protocol never dispatches MCP methods or uses a member session. */
export async function handleResearchPickup(
  request: Request,
  database: Database = db,
  clock?: () => Date,
) {
  if (request.method !== "POST")
    return pickupJson({ error: "method_not_allowed" }, 405);
  const runner = configuredPublicManualRunner();
  const authorization = request.headers.get("authorization");
  const expected = runner ? `Bearer ${runner.token}` : null;
  if (
    !runner ||
    !expected ||
    !authorization ||
    authorization.length !== expected.length ||
    !timingSafeEqual(
      Buffer.from(authorization, "latin1"),
      Buffer.from(expected),
    )
  ) {
    return pickupJson({ error: "unauthorized" }, 401);
  }
  const parsed = publicManualRequest.safeParse(
    await readPickupRequest(request),
  );
  if (!parsed.success) return pickupJson({ error: "invalid_request" }, 400);
  if (parsed.data.action === "next") {
    if (runner.key ? parsed.data.identity : !parsed.data.identity)
      return pickupJson({ error: "wrong_runner_mode" }, 400);
    const claim = await claimPublicManualPickup(
      database,
      runner,
      clock,
      parsed.data.identity,
    );
    return pickupJson({ claim });
  }
  const { evidence } = parsed.data;
  if (
    evidence &&
    (runner.key
      ? !(
          "signature" in evidence &&
          isApprovedPublicManualEntry(runner.catalogBase, runner.key, evidence)
        )
      : !("pdf" in evidence))
  ) {
    return pickupJson({ error: "unapproved_reference" }, 400);
  }
  const accepted = await returnPublicManualPickup(
    database,
    runner,
    parsed.data,
    clock,
  );
  return accepted
    ? pickupJson({ accepted: true })
    : pickupJson({ error: "claim_unavailable" }, 409);
}
