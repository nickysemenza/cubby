# Work and Needs you queue

The Work hub opens a ledger of current work, open checks, and waits. Decide shows household questions that require a member, and Changes shows completed receipts.

## Sub-features

- `work-needs-you` opens `/work?tab=decide` and displays member questions under `Needs you`. Chrome and Engineering are separate Work views.
- `work-handled` navigates to `/work/handled` cleanly without operator chrome leaking into member views.
- `system-pipelines-queue` shows active work and shared limits on the Background work overview. Queue shows open background work by state and its waits.

## How to get to it (user POV)

- Choose `Work` in the sidebar or phone tab bar to open the ledger at `/work`. Choose `Decide` for member questions.
- Open `How Cubby knows this` on a record and choose `View work for this record` to open its casebook at `/work?record=<shortcode>`.
- Follow any group link from the `Needs you` card on `/` to open `/work?cluster=<hash>`.
- Choose `Changes` in the expanded desktop sidebar. On a tablet or with the sidebar collapsed, use `Work pages`.
- Choose `Background work` in the Work hub for operator diagnostics.

## Driving it with T3 preview browser and Playwright

Preconditions:

- Local dev is healthy and signed in, or live production is open for read-only triage.
- For isolated regression verification, PostgreSQL test services are available for Playwright.

- **Open Needs you.** Navigate to `/work?tab=decide` and call `preview_snapshot`. Confirm the heading `Needs you` or the empty state is visible, the sidebar or compact `Work pages` gives access to Ledger and Changes, and no `[data-testid="work-health"]` operator block appears.
- **Check Finance scope.** Choose `Finance` in Work, reload and check that the scope persists. Open a group and select two questions. Confirm the action names exactly two questions. Change pages and check that the selection clears. On a phone, open Jump list, pick a question and verify that focus moves to its heading. Dismiss the list without choosing and verify that focus returns to its button.
- **Switch to Changes.** Choose `Changes`, wait for `/work/handled`, and snapshot the receipts list.
- **Inspect Background work.** Open `/system/background` and call `preview_snapshot`. Check Active now, AI slots and Quiet hours. Check that the legacy `/system/pipelines` link redirects here.
- **Inspect Queue.** Select Queue or open `/system/background?view=queue`. Filter the background work by state and expand a work group to inspect its targets and evidence waits.
- **Run scripted Playwright proof.** Execute `pnpm --dir apps/web run test:e2e tests/e2e/work-operations.spec.ts` for the Work separation, Background work overview, legacy Jobs link and manual repair preview.
- **Proof.** Save ledger, Decide, and `/system/background` snapshots and PNGs into `/tmp/cubby-verify/<run-id>/work-needs-you/`. On live production, record `cubby_activity_read` `action: "status"` and `cubby_machinery_read` `action: "needs_you"` counts alongside the UI screenshots.

- **Check routing.** Open bare `/work` to verify the ledger. Reload a record casebook, Chrome, and Engineering independently. Unassigned purchases stay outside verified account groups. Check that an existing failed extraction goes to Engineering. Use synthetic data for intake and Pi approval tests. Follow [Retailer intake](../../../../docs/guide/work-queue.md#retailer-intake) for the independent outcome checks.

## Gotchas

- Never approve, dismiss, or retry items on live production during a verification check unless the user explicitly requested that change.
