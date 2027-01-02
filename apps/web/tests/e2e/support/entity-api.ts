import type { APIRequestContext, APIResponse } from "@playwright/test";
import type { z } from "zod";

import { browserOperationPath } from "#web/src/lib/browser-operation-path.ts";
import type { entityKernelObject } from "~/contracts/entity-kernel-wire";

type RequestOptions = Parameters<APIRequestContext["post"]>[1];
/** The kernel's loose wire body; the server parses it with the entity's schema. */
type KernelInput = z.input<typeof entityKernelObject>;

const requestOrigins = new WeakMap<APIRequestContext, Promise<string>>();

function resolveRequestOrigin(request: APIRequestContext): Promise<string> {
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

/** Shared POST helper for browser-dispatched operations with optional surface header. */
export async function postBrowserOperation(
  request: APIRequestContext,
  operation: string,
  input: unknown,
  {
    surface,
    options,
  }: {
    surface?: "browser";
    options?: RequestOptions;
  } = {},
): Promise<{ response: APIResponse; envelope: unknown }> {
  const headers =
    options?.headers !== undefined
      ? options.headers
      : {
          Origin: await resolveRequestOrigin(request),
          ...(surface
            ? {
                "Content-Type": "application/json",
                "x-cubby-surface": surface,
              }
            : {}),
        };
  const response = await request.post(browserOperationPath(operation), {
    ...options,
    headers,
    data: surface ? JSON.stringify({ operation, input }) : { operation, input },
  });
  const envelope: unknown = await response.json();
  return { response, envelope };
}

function unwrapEntityEnvelope(envelope: unknown): unknown {
  if (typeof envelope === "object" && envelope !== null && "ok" in envelope) {
    if (envelope.ok === true && "data" in envelope) return envelope.data;
    if ("error" in envelope) return envelope.error;
  }
  return envelope;
}

/** Uses the same authenticated request context as the browser fixtures. */
export function entityApi(request: APIRequestContext) {
  const post = async (
    operation: string,
    data: unknown,
    options?: RequestOptions,
  ) => {
    const { response, envelope } = await postBrowserOperation(
      request,
      `entity.${operation}`,
      data,
      { options },
    );
    const body = unwrapEntityEnvelope(envelope);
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
