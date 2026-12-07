import type { OperationId } from "~/lib/generated/operation-registry.gen";

export const OPERATION_HEADER = "x-cubby-operation";
export const OPERATION_KIND_HEADER = "x-cubby-operation-kind";
export const OPERATION_ENTITY_HEADER = "x-cubby-operation-entity";

/** Per-operation trace headers; a batched request names its operations in its body instead. */
export const OPERATION_TRACE_HEADERS: readonly string[] = [
  OPERATION_HEADER,
  OPERATION_KIND_HEADER,
  OPERATION_ENTITY_HEADER,
];

export type OperationKind = "query" | "mutation" | "subscription";

export type OperationTraceContext = {
  operation: OperationId;
  kind: OperationKind;
  entity?: string;
};

export interface OperationHeaders extends Record<string, string> {}

export interface OperationTraceAttributes extends Record<string, string> {}

export const operationTraceName = (context: OperationTraceContext): string =>
  `start.${context.kind}.${context.operation}`;

/** Distinct outer transport layer; the authoritative operation keeps `start.*`. */
export const serverFunctionTraceName = (
  context: OperationTraceContext,
): string => `server_fn.${context.kind}.${context.operation}`;

export const operationTraceAttributes = (
  context: OperationTraceContext | undefined,
): OperationTraceAttributes => {
  if (!context) return {};
  const attributes: OperationTraceAttributes = {
    "rpc.system": "start",
    "rpc.method": context.operation,
    "rpc.type": context.kind,
  };
  if (context.entity) attributes["cubby.entity"] = context.entity;
  return attributes;
};
