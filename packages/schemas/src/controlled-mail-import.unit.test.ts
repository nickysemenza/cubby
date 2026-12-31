import { describe, expect, it } from "vite-plus/test";

import { controlledMailImportInput } from "./mail-coverage-control";
import { mailImportSettings } from "./mail-import-settings";

describe("mail import settings written by an earlier Worker", () => {
  const settings = {
    enabledMailboxes: ["b-mailbox"],
    historyEnabledAt: "2026-12-01T00:00:00.000Z",
    householdReceiptLookupConnections: ["synthetic-connection"],
  };

  it("restores only the mailboxes a pause switched off and drops the key", () => {
    expect(
      mailImportSettings.parse({
        ...settings,
        controlledPauses: [
          { mailboxId: "c-mailbox", enabledBefore: false },
          { mailboxId: "b-mailbox", enabledBefore: true },
          { mailboxId: "a-mailbox", enabledBefore: true },
        ],
      }),
    ).toEqual({ ...settings, enabledMailboxes: ["a-mailbox", "b-mailbox"] });
  });

  it("reads its own output unchanged", () => {
    const once = mailImportSettings.parse({
      ...settings,
      controlledPauses: [{ mailboxId: "a-mailbox", enabledBefore: true }],
    });
    expect(mailImportSettings.parse(once)).toEqual(once);
  });
});

describe("controlled mail import input", () => {
  const mailboxId = "synthetic-mailbox";
  const refusal = (input: object) =>
    controlledMailImportInput
      .safeParse({ mailboxId, ...input })
      .error?.issues.map((issue) => issue.message);

  it("accepts one Vendor, several Vendors, or one Vendor with its account", () => {
    for (const input of [
      { vendorId: "VEN-2345" },
      { vendorIds: ["VEN-2345", "VEN-6789"] },
      { vendorIds: ["VEN-2345"], vendorAccountId: "VACCT-2345" },
      { vendorAccountId: "VACCT-2345" },
    ])
      expect(refusal(input)).toBeUndefined();
  });

  it.each([
    [{}, "Choose a Vendor or VendorAccount."],
    [
      { vendorId: "VEN-2345", vendorIds: ["VEN-2345"] },
      "Pass vendorId or vendorIds, not both.",
    ],
    [
      { vendorIds: ["VEN-2345", "VEN-6789"], vendorAccountId: "VACCT-2345" },
      "A VendorAccount belongs to one Vendor. Choose only that Vendor.",
    ],
  ])("refuses %j", (input, message) => {
    expect(refusal(input)).toEqual([message]);
  });

  it("refuses an empty Vendor list", () => {
    expect(refusal({ vendorIds: [] })).toHaveLength(1);
  });
});
