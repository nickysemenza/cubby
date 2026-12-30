import type { APIRequestContext } from "@playwright/test";
import type { z } from "zod";

import type { entityKernelObject } from "~/contracts/entity-kernel-wire";
import { browserOperationPath } from "~/lib/browser-operation-path";

type RequestOptions = Parameters<APIRequestContext["post"]>[1];
/** The kernel's loose wire body; the server parses it with the entity's schema. */
type KernelInput = z.input<typeof entityKernelObject>;

const requestOrigins = new WeakMap<APIRequestContext, Promise<string>>();

export function resolveRequestOrigin(
  request: APIRequestContext,
): Promise<string> {
  let origin = requestOrigins.get(request);
  if (!origin) {
    origin = request
      .get("/api/auth/get-session")
      .then((response) => new URL(response.url()).origin)
      .catch((error: unknown) => {
        requestOrigins.delete(request);
        throw error;
      });
    requestOrigins.set(request, origin);
  }
  return origin;
}

/** Uses the same authenticated request context as the browser fixtures. */
export function entityApi(request: APIRequestContext) {
  const post = async (
    operation: string,
    data: unknown,
    options?: RequestOptions,
  ) => {
    const headers =
      options?.headers === undefined
        ? { Origin: await resolveRequestOrigin(request) }
        : options.headers;
    const operationId = `entity.${operation}`;
    const response = await request.post(browserOperationPath(operationId), {
      ...options,
      headers,
      data: { operation: operationId, input: data },
    });
    const envelope: unknown = await response.json();
    const body =
      typeof envelope === "object" && envelope !== null && "ok" in envelope
        ? envelope.ok === true && "data" in envelope
          ? envelope.data
          : "error" in envelope
            ? envelope.error
            : envelope
        : envelope;
    return Object.assign(response, {
      parsedBody: body,
      json: async () => body,
    });
  };
  return {
    get: (entity: string, shortcode: string, options?: RequestOptions) =>
      post("detail", { entity, shortcode }, options),
    list: (entity: string, input: KernelInput = {}, options?: RequestOptions) =>
      post("list", { filters: {}, ...input, entity }, options),
    create: (entity: string, data: unknown, options?: RequestOptions) =>
      post("mutate", { action: "create", entity, data }, options),
    update: (
      entity: string,
      id: string,
      data: unknown,
      options?: RequestOptions,
    ) => post("mutate", { action: "update", entity, id, data }, options),
    remove: (entity: string, id: string, options?: RequestOptions) =>
      post("mutate", { action: "delete", entity, ids: [id] }, options),
    timeline: (
      entity: string,
      input: KernelInput = {},
      options?: RequestOptions,
    ) =>
      post(
        "timeline",
        { filters: {}, window: {}, pagination: {}, ...input, entity },
        options,
      ),
  };
}
