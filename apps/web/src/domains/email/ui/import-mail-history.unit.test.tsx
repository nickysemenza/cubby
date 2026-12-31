import type { MailImportStatus } from "@cubby/schemas/mail-import-settings";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { VendorMailHistory } from "./import-mail-history";

const emptySearch = { completed: 0, total: 0 };
const mailboxStatus = {
  historicalEnabled: false,
  mailboxes: [
    {
      mailboxId: "synthetic-mailbox",
      label: "Example Inbox",
      enabled: false,
      householdReceiptLookup: false,
      searches: {
        vendors: emptySearch,
        charges: emptySearch,
        senders: emptySearch,
        inProgress: null,
        nextPending: [],
      },
      searchDays: [],
      lastSearchAt: null,
      lastCheckedAt: null,
    },
  ],
} satisfies MailImportStatus;

it("allows another import after reopening a completed request", async () => {
  const harness = createBrowserTestHarness();
  const run = "RUN-AAA2";
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === purchaseImport.mailImport.id)
      return { ok: true, data: mailboxStatus };
    if (operation === purchaseImport.controlledMailImport.id)
      return { ok: true, data: { run, state: "queued" } };
    if (operation === "entity.list")
      return {
        ok: true,
        data: {
          items: [{ id: run, fields: {} }],
          selectedFields: (input as { fields?: string[] }).fields ?? [],
          meta: {
            totalCount: 1,
            pageIndex: 0,
            pageSize: 1,
            hasNextPage: false,
          },
        },
      };
    throw new Error(`Unexpected operation: ${operation}`);
  });
  try {
    render(<VendorMailHistory record={{ id: "VEN-AAA2" } as never} />, {
      wrapper: harness.wrapper,
    });
    const opener = () =>
      screen.getByRole("button", { name: "Import mail history" });
    const dialog = () => within(screen.getByRole("dialog"));
    const start = () => dialog().findByRole("button", { name: "Start import" });
    fireEvent.click(opener());
    await screen.findByText("Example Inbox");
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Automatic imports keep running.",
    );
    fireEvent.click(await start());
    await dialog().findByText("Untitled run");
    fireEvent.click(dialog().getByRole("button", { name: "Close" }));
    fireEvent.click(opener());
    expect(await start()).toBeEnabled();
    expect(dialog().queryByText("Untitled run")).toBeNull();
  } finally {
    restore();
    harness.dispose();
  }
});
