/**
 * Low-cardinality client → Worker context for TanStack Start server functions.
 *
 * Headers are untrusted input: only this closed operation/entity vocabulary is
 * admitted to traces.  Keep request input (shortcodes, search strings, and
 * form values) out of this contract.
 */
import {
  type RegisteredOperationKind,
  OPERATIONS,
  type OperationId,
} from "~/lib/generated/operation-registry.gen";

import {
  OPERATION_ENTITY_HEADER,
  OPERATION_HEADER,
  OPERATION_KIND_HEADER,
  OPERATION_TRACE_HEADERS,
  operationTraceAttributes,
  operationTraceName,
  serverFunctionTraceName,
  type OperationHeaders,
  type OperationKind,
  type OperationTraceAttributes,
  type OperationTraceContext,
} from "./operation-observability-format";

export {
  OPERATION_TRACE_HEADERS,
  operationTraceAttributes,
  operationTraceName,
  serverFunctionTraceName,
  type OperationHeaders,
  type OperationId,
  type OperationKind,
  type OperationTraceAttributes,
  type OperationTraceContext,
};

export type ProductDetailPhase =
  (typeof OPERATIONS)["entity.detail"]["productPhases"][number];

export type OperationDefinition<Id extends OperationId = OperationId> = {
  readonly id: Id;
  readonly kind: RegisteredOperationKind<Id>;
  readonly exposure?: "capability" | "view" | "internal";
  readonly entities: readonly string[];
  readonly productPhases: readonly ProductDetailPhase[];
};

const isOperation = (value: string | null): value is OperationId =>
  value !== null && Object.hasOwn(OPERATIONS, value);

export const operationDefinitionFor = (
  operation: string,
): OperationDefinition | undefined =>
  isOperation(operation) ? operationDefinition(operation) : undefined;

const isOperationKind = (
  operation: OperationId,
  value: string | null,
): value is OperationKind =>
  value !== null && OPERATIONS[operation].kind === value;

export const registeredOperationKind = <Id extends OperationId>(
  operation: Id,
): RegisteredOperationKind<Id> => OPERATIONS[operation].kind;

/**
 * Header carrying the browser's bound user id for a persisted mutation attempt,
 * so the server refuses a replay if the browser session cookie switched actors.
 */
export const ATTEMPT_ACTOR_HEADER = "x-cubby-attempt-actor";

/**
 * Whether `executeOperation` records a generic `Idempotency-Key` receipt in
 * `recordSessionOperation` for this operation. Health and coaching mutations
 * enforce domain-level sample identity and must recheck live consent/state
 * instead of replaying a generic session receipt.
 */
export function supportsSessionOperationReceipt(operation: string): boolean {
  const definition = operationDefinitionFor(operation);
  if (definition && definition.kind !== "mutation") return false;
  // The model sees a transient request and optional image. An idempotency
  // header must never cause the session receipt to retain either.
  return (
    operation !== "inventory.styleWardrobe" &&
    !operation.startsWith("health.") &&
    !operation.startsWith("coaching.")
  );
}

export const isOperationEntity = (
  operation: OperationId,
  value: string | null | undefined,
): value is string =>
  value != null &&
  new Set<string>(operationDefinition(operation).entities).has(value);

export const operationDefinition = <Id extends OperationId>(
  operation: Id,
): OperationDefinition<Id> => {
  const registered = OPERATIONS[operation];
  return {
    id: operation,
    kind: registeredOperationKind(operation),
    ...("exposure" in registered ? { exposure: registered.exposure } : {}),
    entities: "entities" in registered ? registered.entities : [],
    productPhases:
      "productPhases" in registered ? registered.productPhases : [],
  } satisfies OperationDefinition<Id>;
};

/**
 * Build the only semantic dimensions a browser Start call may send to tracing.
 * Unknown operations deliberately retain only the local operation id.
 */
export function operationTraceHeaders(options: {
  operation: OperationId;
  kind: OperationKind;
  entity?: string;
}): OperationHeaders {
  if (!isOperation(options.operation)) return {};
  if (!isOperationKind(options.operation, options.kind)) return {};
  const headers: OperationHeaders = {
    [OPERATION_HEADER]: options.operation,
    [OPERATION_KIND_HEADER]: options.kind,
  };
  if (isOperationEntity(options.operation, options.entity)) {
    headers[OPERATION_ENTITY_HEADER] = options.entity;
  }
  return headers;
}

/** Parse only validated low-cardinality dimensions from an inbound request. */
export function readOperationTraceContext(
  headers: Pick<Headers, "get">,
): OperationTraceContext | undefined {
  const operation = headers.get(OPERATION_HEADER);
  if (!isOperation(operation)) return undefined;
  const kind = headers.get(OPERATION_KIND_HEADER);
  if (!isOperationKind(operation, kind)) return undefined;
  const entity = headers.get(OPERATION_ENTITY_HEADER);
  const context: OperationTraceContext = {
    operation,
    kind,
  };
  if (isOperationEntity(operation, entity)) context.entity = entity;
  return context;
}
