import { recordSourceTransactionRecordsOut } from "@cubby/schemas/source-transaction-record";
import { eq, and, desc } from "drizzle-orm";
import { getDb } from "~/server/db/helpers/core";
import * as schema from "~/server/db/schema";
import { createEvidenceHarnessContext } from "./fixtures/core";
import { dispatchesOperation } from "./support/dispatch-wire";
import {
  gotoAuthenticatedPage,
  openWholeRecordEditor,
  uniqueName,
  waitForAppHydration,
} from "./support/e2e-helpers";
import { operationCall } from "./support/operation";

import { expect, test } from "./support/e2e-test";

// Existing booking coverage does not cross the evidence roster, generated detail,
// and judgment editor. Provider facts must survive an ordinary household edit.
test("source evidence uses generic records while provider facts remain immutable", async ({
  page,
}, testInfo) => {
  const description = uniqueName(testInfo, "Synthetic source evidence");
  const { db } = await createEvidenceHarnessContext(page);
  const recorded = await operationCall(
    page.request,
    "sourceTransactionRecord.record",
    {
      import: {
        source: "monarch",
        label: description,
        fingerprint: description,
        dateKind: "posted",
        rowCountDeclared: 1,
      },
      rows: [
        {
          rowPosition: 1,
          accountDescriptor: "Synthetic provider account",
          statementDate: "2026-09-10",
          providerAmount: -12.34,
          rawDescription: description,
        },
      ],
      complete: false,
    },
  );
  expect(recorded.ok(), await recorded.text()).toBe(true);
  const receipt = recordSourceTransactionRecordsOut.parse(recorded.body);
  const batchId = receipt.batchId;
  if (!batchId) throw new Error("Source evidence collection missing");
  const [collection] = await getDb(db)
    .select()
    .from(schema.transactionImport)
    .where(eq(schema.transactionImport.shortcode, batchId))
    .limit(1);
  if (!collection) throw new Error("Retained transaction import missing");
  const [evidence] = await getDb(db)
    .select()
    .from(schema.sourceTransactionRecord)
    .where(eq(schema.sourceTransactionRecord.batchId, collection.id))
    .limit(1);
  if (!evidence || !collection)
    throw new Error("Retained source evidence missing");

  await gotoAuthenticatedPage(
    page,
    `/source-transaction-records?q=${encodeURIComponent(description)}`,
  );
  const evidencePath = `/source-transaction-records/${evidence.shortcode}`;
  const evidenceLink = page.locator(`a[href="${evidencePath}"]`).first();
  await expect(evidenceLink).toBeVisible();
  await evidenceLink.click();
  await page
    .getByRole("dialog", { name: "Source transaction record peek" })
    .getByRole("button", { name: /^Full dossier/ })
    .click();
  await expect(page).toHaveURL(evidencePath);
  await openWholeRecordEditor(page);
  const dialog = page.getByRole("dialog", {
    name: /Edit Source transaction record/i,
  });
  await expect(
    dialog.getByRole("textbox", { name: "Raw description", exact: true }),
  ).toHaveCount(0);
  const notes = dialog.getByRole("button", { name: "Notes", exact: true });
  await expect(notes).toHaveAttribute("aria-expanded", "false");
  await notes.click();
  await dialog
    .getByRole("textbox", { name: "Notes", exact: true })
    .fill("Synthetic judgment reviewed against source");
  // The dialog closes while the save is in flight. A reload before the commit
  // server-renders the old value, and the client does not refetch it.
  await Promise.all([
    page.waitForResponse((response) =>
      dispatchesOperation(response.request(), "entity.mutate"),
    ),
    dialog.getByRole("button", { name: "Save changes", exact: true }).click(),
  ]);
  await expect(dialog).toBeHidden();
  await page.reload();
  await waitForAppHydration(page);
  await expect(
    page
      .getByText("Synthetic judgment reviewed against source", { exact: true })
      .first(),
  ).toBeVisible();
  const [retained] = await getDb(db)
    .select()
    .from(schema.sourceTransactionRecord)
    .where(eq(schema.sourceTransactionRecord.id, evidence.id))
    .limit(1);
  expect(retained).toMatchObject({
    rawDescription: description,
    providerAmount: -1234n,
    batchId: collection.id,
  });

  const [annotation] = await getDb(db)
    .select()
    .from(schema.decision)
    .where(
      and(
        eq(schema.decision.channel, "assignment"),
        eq(schema.decision.subject, `sourceObservation:${evidence.id}`),
        eq(schema.decision.field, "notes"),
      ),
    )
    .orderBy(desc(schema.decision.at), desc(schema.decision.id))
    .limit(1);
  expect(annotation?.value).toBe("Synthetic judgment reviewed against source");

  await gotoAuthenticatedPage(
    page,
    `/transaction-imports?q=${encodeURIComponent(description)}`,
  );
  const importPath = `/transaction-imports/${collection.shortcode}`;
  const importLink = page.locator(`a[href="${importPath}"]`).first();
  await expect(importLink).toBeVisible();
  await importLink.click();
  await page
    .getByRole("dialog", { name: "Transaction import peek" })
    .getByRole("button", { name: /^Full dossier/ })
    .click();
  await expect(page).toHaveURL(importPath);
  await expect(
    page.getByRole("heading", { level: 1, name: description, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Edit Transaction import/i }),
  ).toHaveCount(0);
});
