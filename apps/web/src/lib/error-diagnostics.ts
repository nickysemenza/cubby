import { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";
import { z } from "zod";

const errorCauseSchema = z.object({
  name: z.string(),
  message: z.string(),
  stack: z.string().optional(),
  code: z.string().optional(),
  status: z.number().optional(),
});

const httpFailureSchema = z.object({
  url: z.string(),
  status: z.number().optional(),
  statusText: z.string().optional(),
  contentType: z.string().optional(),
  body: z.string().optional(),
  elapsedMs: z.number(),
});

export const errorDiagnosticsSchema = z.object({
  origin: z.literal("server"),
  operation: z.string(),
  entity: z.string().optional(),
  module: z.string().optional(),
  stage: z.enum(["context", "input", "run", "output", "dispatch", "http"]),
  causes: z.array(errorCauseSchema),
  http: httpFailureSchema.optional(),
  truncated: z.boolean().optional(),
  batchIndex: z.number().int().nonnegative().optional(),
  sentryEventId: z.string().optional(),
  sentryUrl: z
    .string()
    .regex(/^https:\/\/nicky-semenza\.sentry\.io\/issues\/\?query=/u)
    .optional(),
  cfRayId: z.string().optional(),
  cloudflareUrl: z
    .literal(
      "https://dash.cloudflare.com/?to=/:account/workers-and-pages/observability",
    )
    .optional(),
});

export type ErrorDiagnostics = z.infer<typeof errorDiagnosticsSchema>;

export const sentryEventUrl = (eventId: string): string =>
  `https://nicky-semenza.sentry.io/issues/?query=${encodeURIComponent(eventId)}`;

export const savedSentryEventId = (message: string): string | null =>
  /(?:^|\n)Sentry event: ([a-f\d]{32})(?:\n|$)/iu.exec(message)?.[1] ?? null;

export const CLOUDFLARE_OBSERVABILITY_URL =
  "https://dash.cloudflare.com/?to=/:account/workers-and-pages/observability";

export { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";

const SCRUBBED_CAUSE_DEPTH = 6;
/** Driver diagnostics (Postgres SQLSTATE and friends) copied when primitive. */
const SCRUBBED_DIAGNOSTIC_FIELDS = [
  "code",
  "status",
  "statusCode",
  "severity",
  "detail",
  "hint",
  "constraint",
  "routine",
  "table",
  "column",
  "schema",
] as const;

function readProperty(error: Error, key: string): unknown {
  try {
    return Reflect.get(error, key);
  } catch {
    // SILENT: a throwing getter carries no diagnostic worth failing the capture for.
    return undefined;
  }
}

function scrubbedCopy(error: unknown, depth: number, seen: WeakSet<Error>) {
  const copy = new Error(
    scrubErrorMessage(error instanceof Error ? error.message : String(error)),
  );
  if (!(error instanceof Error)) return copy;
  seen.add(error);
  copy.name = scrubErrorMessage(error.name);
  for (const field of SCRUBBED_DIAGNOSTIC_FIELDS) {
    const value = readProperty(error, field);
    if (typeof value === "string")
      Object.assign(copy, { [field]: scrubErrorMessage(value) });
    else if (typeof value === "number" && Number.isFinite(value))
      Object.assign(copy, { [field]: value });
  }
  const cause = readProperty(error, "cause");
  if (depth >= SCRUBBED_CAUSE_DEPTH) return copy;
  if (cause instanceof Error ? !seen.has(cause) : typeof cause === "string")
    copy.cause = scrubbedCopy(cause, depth + 1, seen);
  return copy;
}

/**
 * A capturable copy of an error and its `cause` chain carrying only scrubbed
 * names, messages and primitive driver diagnostics (`code`, `detail`, …):
 * never a response, request, headers or other property that could hold
 * credentials. Non-Error object causes are dropped.
 */
export function scrubbedError<TError>(error: TError): Error {
  return scrubbedCopy(error, 0, new WeakSet());
}

const errorNodeSchema = z.object({
  name: z.string().optional().catch(undefined),
  message: z.string().optional().catch(undefined),
  stack: z.string().optional().catch(undefined),
  code: z.union([z.string(), z.number()]).optional().catch(undefined),
  status: z.number().optional().catch(undefined),
  statusCode: z.number().optional().catch(undefined),
  cause: z.unknown().optional(),
  originalError: z.unknown().optional(),
  errors: z.array(z.unknown()).optional().catch(undefined),
});

const thrownPrimitiveSchema = z.union([z.string(), z.number(), z.boolean()]);

function errorCause(
  node: z.infer<typeof errorNodeSchema>,
  includeStacks: boolean,
): z.infer<typeof errorCauseSchema> {
  const result: z.infer<typeof errorCauseSchema> = {
    name: scrubErrorMessage(node.name ?? "Error"),
    message: scrubErrorMessage(node.message ?? "Operation failed"),
  };
  if (node.code !== undefined)
    result.code = scrubErrorMessage(String(node.code));
  if (includeStacks && node.stack) result.stack = scrubErrorMessage(node.stack);
  const status = node.status ?? node.statusCode;
  if (status !== undefined) result.status = status;
  return result;
}

function readErrorNode<TError>(error: TError) {
  try {
    return errorNodeSchema.safeParse(error);
  } catch {
    return errorNodeSchema.safeParse({
      name: "Error",
      message: "Could not inspect thrown error",
    });
  }
}

const childErrors = (
  node: z.infer<typeof errorNodeSchema>,
  aggregateLimit?: number,
): unknown[] => [
  ...(node.cause === undefined ? [] : [node.cause]),
  ...(node.originalError === undefined ? [] : [node.originalError]),
  ...(aggregateLimit === undefined
    ? (node.errors ?? [])
    : (node.errors?.slice(0, aggregateLimit) ?? [])),
];

/** Preserve typed control errors through provider wrappers and bounded aggregate causes. */
export function findErrorCause<TError, T>(
  error: TError,
  matches: (value: unknown) => value is T,
): T | undefined {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length && seen.size < 24) {
    const current = pending.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    if (matches(current)) return current;
    const parsed = readErrorNode(current);
    if (parsed.success) pending.push(...childErrors(parsed.data, 8));
  }
  return undefined;
}

export function describeErrorCauses<TError>(
  error: TError,
  options: { includeStacks?: boolean } = {},
): Pick<ErrorDiagnostics, "causes" | "truncated"> {
  const result: Pick<ErrorDiagnostics, "causes" | "truncated"> = { causes: [] };
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  for (let index = 0; index < pending.length; index++) {
    const current = pending[index];
    if (seen.has(current)) {
      result.truncated = true;
      continue;
    }
    seen.add(current);
    const parsed = readErrorNode(current);
    if (!parsed.success) {
      const primitive = thrownPrimitiveSchema.safeParse(current);
      result.causes.push({
        name: "Error",
        message: scrubErrorMessage(
          primitive.success
            ? String(primitive.data)
            : "An unknown value was thrown",
        ),
      });
      continue;
    }
    const node = parsed.data;
    if (node.message || node.code)
      result.causes.push(errorCause(node, options.includeStacks ?? false));
    for (const child of childErrors(node)) pending.push(child);
  }
  return result;
}
