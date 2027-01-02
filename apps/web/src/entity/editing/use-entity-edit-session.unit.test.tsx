import { financialAccountFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/financialAccount";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import type { EntityMutationTransport } from "~/entity/entity-mutation-command";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { mock } from "~/lib/test/mock-schema";
import { entityBrowserMutationResultSchema } from "~/server/entity-kernel/contracts";

import { createEntityMutationPort } from "./use-entity-commands";
import { useEntityEditSession } from "./use-entity-edit-session";

const financialAccountOut = financialAccountFieldEnvelopeSchemas.output;

function financialAccountMutationPort() {
  const item = mock(financialAccountOut, {
    seed: 41,
    overrides: {
      id: "FAC-4K7M",
      name: "Renamed card",

      sourceAliases: [
        { source: "statement", alias: "Primary card", externalAccountId: null },
      ],
      notes: null,
    },
  });
  const transport = vi.fn(async () =>
    entityBrowserMutationResultSchema.parse({
      action: "update",
      entity: "financialAccount",
      item,
      sideEffects: {},
    }),
  );
  const mutation = entityMutation.mutate.withTransport(transport);
  const entityTransport: EntityMutationTransport = {
    execute: async (command) =>
      await mutation.forEntity(command.entity).call(command),
  };
  return { mutationPort: createEntityMutationPort(entityTransport), transport };
}

const request = (name = "saved") => ({
  entity: "task" as const,
  operation: "update" as const,
  intent: "schedule" as const,
  surface: "calendar" as const,
  record: {
    id: "TSK-4K7M",
    name,
    status: "not_started" as const,
    due: { start: "2026-08-20", end: null },
  },
});

describe("useEntityEditSession", () => {
  it("preserves sibling drafts through a same-record refresh and resets when changing records", () => {
    const harness = createBrowserTestHarness();
    const { result, rerender } = renderHook(
      ({ name, id, due }) =>
        useEntityEditSession({
          ...request(name),
          record: { ...request(name).record, id, due },
        }),
      {
        initialProps: {
          name: "saved",
          id: "TSK-4K7M",
          due: { start: "2026-08-20", end: null },
        },
        wrapper: harness.wrapper,
      },
    );
    act(() => {
      result.current.form.register("due");
      result.current.set("name", "draft name");
    });
    rerender({
      name: "server refresh",
      id: "TSK-4K7M",
      due: { start: "2026-08-22", end: null },
    });
    expect(result.current.form.getValues("name")).toBe("draft name");
    expect(result.current.form.getValues("due")).toEqual({
      start: "2026-08-22",
      end: null,
    });
    // An explicitly saved field acknowledges only its new persisted baseline.
    act(() =>
      result.current.form.resetField("due", {
        defaultValue: { start: "2026-08-23", end: null },
      }),
    );
    act(() =>
      result.current.form.setValue(
        "due",
        { start: "2026-08-25", end: "2026-08-27" },
        { shouldDirty: true },
      ),
    );
    expect(result.current.form.getValues("due")).toEqual({
      start: "2026-08-25",
      end: "2026-08-27",
    });
    act(() => result.current.reset());
    expect(result.current.form.getValues("name")).toBe("server refresh");
    expect(result.current.form.getValues("due")).toEqual({
      start: "2026-08-23",
      end: null,
    });
    act(() => result.current.set("name", "another draft"));
    rerender({
      name: "other saved task",
      id: "TSK-8K7M",
      due: { start: "2026-08-24", end: null },
    });
    expect(result.current.form.getValues("name")).toBe("other saved task");
    expect(result.current.form.getValues("due")).toEqual({
      start: "2026-08-24",
      end: null,
    });
    harness.dispose();
  });

  it("does not report an untouched array field as changed after RHF clones it", async () => {
    const harness = createBrowserTestHarness();
    const { mutationPort, transport } = financialAccountMutationPort();
    const sourceAliases = [
      { source: "statement", alias: "Primary card", externalAccountId: null },
    ];
    const { result } = renderHook(
      () =>
        useEntityEditSession(
          {
            entity: "financialAccount",
            operation: "update",
            intent: "full",
            surface: "dialog",
            record: {
              id: "FAC-4K7M",
              name: "Household card",
              identity: { kind: "cash" },
              network: null,
              cardNumbers: [],
              primaryCardholderId: null,
              authorizedUsers: [],
              fundingPeriods: [],
              providerVendorId: null,

              sourceAliases,
              notes: null,
            },
          },
          { mutationPort },
        ),
      { wrapper: harness.wrapper },
    );

    const unchanged = await act(() => result.current.submit());
    expect(unchanged).toMatchObject({ ok: true, changed: false });
    expect(transport).not.toHaveBeenCalled();

    act(() => result.current.set("name", "Renamed card"));
    await act(() => result.current.submit());

    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          action: "update",
          entity: "financialAccount",
          id: "FAC-4K7M",
          data: { name: "Renamed card" },
        },
      }),
    );
    harness.dispose();
  });

  // Regression: a nested path (`cardNumbers.0.last4`) used to fall through to
  // `root.server`, which no edit surface renders, so Save failed silently.
  it("puts a nested validation issue on its own control", async () => {
    const harness = createBrowserTestHarness();
    const { mutationPort, transport } = financialAccountMutationPort();
    const { result } = renderHook(
      () =>
        useEntityEditSession(
          {
            entity: "financialAccount",
            operation: "update",
            intent: "full",
            surface: "dialog",
            record: {
              id: "FAC-4K7M",
              name: "Household card",
              identity: { kind: "cash" },
              network: null,
              cardNumbers: [],
              providerVendorId: null,

              sourceAliases: [],
              notes: null,
            },
          },
          { mutationPort },
        ),
      { wrapper: harness.wrapper },
    );

    act(() =>
      result.current.set("cardNumbers", [
        {
          last4: "12",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ]),
    );
    const outcome = await act(() => result.current.submit());

    expect(outcome).toMatchObject({ ok: false });
    expect(transport).not.toHaveBeenCalled();
    const { errors } = result.current.form.formState;
    expect(errors.root?.server).toBeUndefined();
    expect(
      result.current.form.getFieldState("cardNumbers.0.last4").error,
    ).toBeDefined();
    harness.dispose();
  });

  it("keeps isPending true when an earlier overlapping submit finishes before a newer submit", async () => {
    const harness = createBrowserTestHarness();
    const item = mock(financialAccountOut, {
      seed: 42,
      overrides: {
        id: "FAC-4K7M",
        name: "Renamed card",
        sourceAliases: [],
        notes: null,
      },
    });
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    let calls = 0;
    const transport = vi.fn(async () => {
      calls += 1;
      const result = calls === 1 ? await first.promise : await second.promise;
      return entityBrowserMutationResultSchema.parse(result);
    });
    const mutation = entityMutation.mutate.withTransport(transport);
    const entityTransport: EntityMutationTransport = {
      execute: async (command) =>
        await mutation.forEntity(command.entity).call(command),
    };
    const mutationPort = createEntityMutationPort(entityTransport);

    const { result } = renderHook(
      () =>
        useEntityEditSession(
          {
            entity: "financialAccount",
            operation: "update",
            intent: "full",
            surface: "dialog",
            record: {
              id: "FAC-4K7M",
              name: "Household card",
              identity: { kind: "cash" },
              network: null,
              cardNumbers: [],
              primaryCardholderId: null,
              authorizedUsers: [],
              fundingPeriods: [],
              providerVendorId: null,
              sourceAliases: [],
              notes: null,
            },
          },
          { mutationPort },
        ),
      { wrapper: harness.wrapper },
    );

    act(() => result.current.set("name", "First edit"));
    let firstSubmit!: Promise<unknown>;
    act(() => {
      firstSubmit = result.current.submit();
    });
    expect(result.current.isPending).toBe(true);

    act(() => result.current.set("name", "Second edit"));
    let secondSubmit!: Promise<unknown>;
    act(() => {
      secondSubmit = result.current.submit();
    });
    expect(result.current.isPending).toBe(true);
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));

    await act(async () => {
      first.resolve({
        action: "update",
        entity: "financialAccount",
        item,
        sideEffects: {},
      });
      await firstSubmit;
    });
    expect(result.current.isPending).toBe(true);

    await act(async () => {
      second.resolve({
        action: "update",
        entity: "financialAccount",
        item,
        sideEffects: {},
      });
      await secondSubmit;
    });
    expect(result.current.isPending).toBe(false);
    harness.dispose();
  });
});
