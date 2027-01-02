import { productFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/product";
import { productCreateInput } from "@cubby/schemas/entity-contracts/product";
import { publicImpactItemSchema } from "@cubby/schemas/entity-integrity";
import { testShortcode } from "@cubby/schemas/testing";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import type { EntityMutationTransport } from "~/entity/entity-mutation-command";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { UNCERTAIN_SAVE_MESSAGE, getAppErrorDetails } from "~/lib/error-utils";
import { OperationError } from "~/lib/operation-error";
import { mock } from "~/lib/test/mock-schema";
import { entityBrowserMutationResultSchema } from "~/server/entity-kernel/contracts";

import {
  createEntityMutationPort,
  useEntityCommands,
} from "./use-entity-commands";
import { useEntityEditSession } from "./use-entity-edit-session";

const productTopLevelOut = productFieldEnvelopeSchemas.output;

function refusalPort(error: OperationError) {
  const mutation = entityMutation.mutate.withTransport(async () => {
    throw error;
  });
  const transport: EntityMutationTransport = {
    execute: async (command) =>
      await mutation.forEntity(command.entity).call(command),
  };
  return createEntityMutationPort(transport);
}

async function removeAndReadIssues(error: OperationError) {
  const harness = createBrowserTestHarness();
  const { result, unmount } = renderHook(
    () => useEntityCommands("task", { mutationPort: refusalPort(error) }),
    { wrapper: harness.wrapper },
  );
  const outcome = await result.current.remove(["TSK-4K7M"]);
  unmount();
  harness.dispose();
  return outcome.ok ? [] : outcome.issues;
}

describe("useEntityCommands structured refusals", () => {
  it.each(["create", "update"] as const)(
    "retains side effects on a schema-correlated %s result",
    async (operation) => {
      const sideEffects = { warnings: ["Synthetic follow-up warning"] };
      const item = mock(productTopLevelOut, {
        seed: 31,
        overrides: {
          id: testShortcode("product", "PRD-4K7M"),
          externalIds: [],
        },
      });
      const mutation = entityMutation.mutate.withTransport(async () =>
        entityBrowserMutationResultSchema.parse({
          action: operation,
          entity: "product",
          item: { id: item.id, name: item.name },
          appliedFields: ["name"],
          sideEffects,
        }),
      );
      const transport: EntityMutationTransport = {
        execute: async (command) =>
          await mutation.forEntity(command.entity).call(command),
      };
      const port = createEntityMutationPort(transport);

      const input = {
        entity: "product",
        intent: "full",
        data: { name: item.name },
      } as const;
      const execution = await port.execute(
        operation === "create"
          ? { ...input, operation, data: productCreateInput.parse(input.data) }
          : { ...input, operation, id: item.id },
      );

      expect(execution.result).toMatchObject({
        id: item.id,
        sideEffects,
      });
    },
  );

  it("attaches each validation issue to the field the server named", async () => {
    const issues = await removeAndReadIssues(
      new OperationError({
        code: "BAD_REQUEST",
        reason: "INVALID_INPUT",
        message: "data.name: Required",
        validationIssues: [
          { code: "invalid_type", path: ["data", "name"], message: "Required" },
        ],
      }),
    );

    expect(issues).toContainEqual({
      field: "name",
      message: "Required",
      source: "server",
    });
    expect(issues[0]).toEqual({
      message: "data.name: Required",
      source: "server",
    });
  });

  it("reports each lifecycle blocker instead of one flattened sentence", async () => {
    const blocker = publicImpactItemSchema.parse({
      code: "task-has-subtasks",
      effect: "block",
      label: "Subtasks",
      description: "3 subtasks still reference this task.",
      total: 3,
      byTargetId: { "TSK-4K7M": 3 },
    });
    const issues = await removeAndReadIssues(
      new OperationError({
        code: "PRECONDITION_FAILED",
        reason: "DELETE_BLOCKED",
        message: "Task cannot be deleted",
        blockers: [blocker],
      }),
    );

    expect(issues.map((issue) => issue.message)).toEqual([
      "Task cannot be deleted",
      "Subtasks: 3 subtasks still reference this task.",
    ]);
    expect(issues.every((issue) => issue.field === undefined)).toBe(true);
  });

  it("surfaces an authorization refusal as its own message", async () => {
    expect(
      await removeAndReadIssues(
        new OperationError({
          code: "UNAUTHORIZED",
          reason: "NOT_AUTHENTICATED",
          message: "Please sign in to continue",
        }),
      ),
    ).toEqual([{ message: "Please sign in to continue", source: "server" }]);
  });

  it("keeps a redacted unknown failure redacted", async () => {
    expect(
      await removeAndReadIssues(
        new OperationError({
          code: "INTERNAL_SERVER_ERROR",
          reason: "UNKNOWN_ERROR",
          message: "The operation could not be completed",
        }),
      ),
    ).toEqual([
      { message: "The operation could not be completed", source: "server" },
    ]);
  });

  it("explains uncertain-ack failures clearly across transport and receipt errors", async () => {
    const uncertainReceipt = new OperationError({
      code: "CONFLICT",
      reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
      message: "Read back the first operation before retrying.",
    });
    expect(getAppErrorDetails(uncertainReceipt).message).toBe(
      UNCERTAIN_SAVE_MESSAGE,
    );

    for (const error of [
      uncertainReceipt,
      new OperationError({
        code: "NETWORK_ERROR",
        message: "Failed to fetch",
      }),
      new OperationError({
        code: "INVALID_TRANSPORT_RESPONSE",
        message: "entity.mutate returned an invalid response (HTTP 502)",
      }),
      new OperationError({
        code: "INTERNAL_SERVER_ERROR",
        reason: "MCP_TOOL_DEADLINE_EXCEEDED",
        message: "Abandoned after its deadline",
      }),
      new OperationError({
        code: "SERVICE_UNAVAILABLE",
        message: "Service temporarily unavailable",
      }),
    ]) {
      expect(await removeAndReadIssues(error)).toEqual([
        { message: UNCERTAIN_SAVE_MESSAGE, source: "server" },
      ]);
    }
  });

  it("preserves draft values on uncertain ack so the user can retry safely or edit", async () => {
    const harness = createBrowserTestHarness();
    const id = testShortcode("product", "PRD-4K7M");
    const originalRecord = mock(productTopLevelOut, {
      seed: 42,
      overrides: {
        id,
        name: "Original Product",
        externalIds: [],
      },
    });
    const submittedNames: string[] = [];
    let shouldFailUncertain = true;

    const mutation = entityMutation.mutate.withTransport(async ({ input }) => {
      if (input.action === "update" && input.entity === "product") {
        submittedNames.push(input.data.name ?? "");
      }
      if (shouldFailUncertain) {
        throw new OperationError({
          code: "CONFLICT",
          reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
          message: "Read back the first operation before retrying.",
        });
      }
      const nextName =
        input.action === "update" && input.entity === "product"
          ? (input.data.name ?? originalRecord.name)
          : originalRecord.name;
      return entityBrowserMutationResultSchema.parse({
        action: "update",
        entity: "product",
        item: { id, name: nextName },
        appliedFields: ["name"],
        sideEffects: {},
      });
    });
    const transport: EntityMutationTransport = {
      execute: async (command) =>
        await mutation.forEntity(command.entity).call(command),
    };
    const mutationPort = createEntityMutationPort(transport);

    const { result, unmount } = renderHook(
      () =>
        useEntityEditSession(
          {
            entity: "product",
            operation: "update",
            intent: "full",
            surface: "dialog",
            record: originalRecord,
          },
          { mutationPort },
        ),
      { wrapper: harness.wrapper },
    );

    act(() => {
      result.current.set("name", "Draft Edited Name");
    });

    const firstOutcome = await act(async () => await result.current.submit());
    expect(firstOutcome).toEqual({
      ok: false,
      issues: [{ message: UNCERTAIN_SAVE_MESSAGE, source: "server" }],
    });
    // Draft stays intact and dirty — never reset on uncertain ack.
    expect(result.current.form.getValues("name")).toBe("Draft Edited Name");
    expect(result.current.form.formState.dirtyFields).toMatchObject({
      name: true,
    });

    // Safe retry submits the exact same preserved draft.
    shouldFailUncertain = false;
    const retryOutcome = await act(async () => await result.current.submit());
    expect(retryOutcome).toMatchObject({ ok: true, id, changed: true });
    expect(submittedNames).toEqual(["Draft Edited Name", "Draft Edited Name"]);

    unmount();
    harness.dispose();
  });
});
