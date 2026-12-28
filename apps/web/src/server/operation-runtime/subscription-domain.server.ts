import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import type { z } from "zod";

import type {
  OperationContract,
  SubscriptionMemberName,
} from "~/contracts/define";
import type { OperationIdOfKind } from "~/lib/generated/operation-registry.gen";
import type { OperationWireValue } from "~/lib/operation-result";
import {
  type AuthenticatedOperationContext,
  resolveOperation,
  type OperationRequest,
} from "~/server/operation-runtime/operation.server";
import {
  workflowStream,
  type WorkflowStream,
} from "~/server/operation-runtime/workflow-stream.server";

type SubscriptionDomainDescriptor = {
  readonly id: OperationIdOfKind<"subscription">;
  readonly definition: {
    readonly kind: "subscription";
    readonly input: ParseableSchema;
    readonly event: ParseableSchema;
  };
};

type DeclaredSubscriptionInput<
  Descriptor extends SubscriptionDomainDescriptor,
> = z.output<Descriptor["definition"]["input"]>;

type SubscriptionRun<Descriptor extends SubscriptionDomainDescriptor> = (
  context: AuthenticatedOperationContext,
  input: DeclaredSubscriptionInput<Descriptor>,
  /** Aborts when the browser drops the stream; pass it into workflows. */
  signal: AbortSignal,
) =>
  | AsyncIterable<z.input<Descriptor["definition"]["event"]>>
  | Promise<AsyncIterable<z.input<Descriptor["definition"]["event"]>>>;

/** Same call shape as a unary handler; the endpoint already authenticated. */
export type WorkflowStreamHandler = (options: {
  data: OperationWireValue;
  request: OperationRequest;
}) => Promise<WorkflowStream>;

type SubscriptionDescriptorOf<
  Contract extends OperationContract,
  Member extends keyof Contract["ops"],
> = {
  readonly id: OperationIdOfKind<"subscription">;
  readonly definition: Extract<
    Contract["ops"][Member],
    { kind: "subscription" }
  >;
};

type SubscriptionImplementationMap<Contract extends OperationContract> = {
  streams: {
    readonly [
      Member in SubscriptionMemberName<Contract["ops"]>
    ]: WorkflowStreamHandler;
  };
};

function declaredInputSchema<Descriptor extends SubscriptionDomainDescriptor>(
  descriptor: Descriptor,
): ParseableSchema<DeclaredSubscriptionInput<Descriptor>>;
function declaredInputSchema(descriptor: SubscriptionDomainDescriptor) {
  return descriptor.definition.input;
}

function declaredEventSchema<Descriptor extends SubscriptionDomainDescriptor>(
  descriptor: Descriptor,
): ParseableSchema<z.output<Descriptor["definition"]["event"]>>;
function declaredEventSchema(descriptor: SubscriptionDomainDescriptor) {
  return descriptor.definition.event;
}

function streamHandlerFor<Descriptor extends SubscriptionDomainDescriptor>(
  descriptor: Descriptor,
  run: SubscriptionRun<Descriptor>,
): WorkflowStreamHandler {
  const inputSchema = declaredInputSchema(descriptor);
  const eventSchema = declaredEventSchema(descriptor);
  return async (options) =>
    workflowStream({
      request: options.request,
      input: options.data,
      operation: descriptor.id,
      inputSchema,
      eventSchema,
      run,
    });
}

/**
 * Implement the `subscription` members of a contract; query/mutation members
 * of the same contract belong to `implementOperationDomain`.
 */
export function implementSubscriptionDomain<Contract extends OperationContract>(
  contract: Contract,
  handlers: {
    [Member in SubscriptionMemberName<Contract["ops"]>]: SubscriptionRun<
      SubscriptionDescriptorOf<Contract, Member>
    >;
  },
): SubscriptionImplementationMap<Contract>;
export function implementSubscriptionDomain(
  contract: OperationContract,
  handlers: Record<string, SubscriptionRun<SubscriptionDomainDescriptor>>,
) {
  const streams: Record<string, WorkflowStreamHandler> = {};
  for (const [member, definition] of Object.entries(contract.ops)) {
    if (definition.kind !== "subscription") continue;
    const resolved = resolveOperation(`${contract.domain}.${member}`, {
      kinds: ["subscription"],
      exposure: "internal",
    });
    if (!resolved.ok) throw new Error(resolved.error.message);
    const { id } = resolved.definition;
    const run = handlers[member];
    if (!run) throw new Error(`Missing handler for ${id}`);
    streams[member] = streamHandlerFor({ id, definition }, run);
  }
  return { streams };
}
