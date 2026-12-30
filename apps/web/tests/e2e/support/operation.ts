import type { APIRequestContext } from "@playwright/test";
import { browserOperationPath } from "#web/src/lib/browser-operation-path.ts";

import { resolveRequestOrigin } from "./entity-api";

/**
 * Runs browser-only operations through the same dispatch as the app, from a
 * signed-in request context (the dispatch requires a same-origin `Origin`).
 * A refusal is the bare error under its status; `body` is the data or error.
 */
export async function operationCall(
  request: APIRequestContext,
  operation: string,
  input: unknown,
) {
  const response = await request.post(browserOperationPath(operation), {
    headers: {
      Origin: await resolveRequestOrigin(request),
      "Content-Type": "application/json",
      "x-cubby-surface": "browser",
    },
    data: JSON.stringify({ operation, input }),
  });
  const value: { data?: unknown } = await response.json();
  const body = response.ok() ? value.data : value;
  return {
    body,
    status: () => response.status(),
    ok: () => response.ok(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}
