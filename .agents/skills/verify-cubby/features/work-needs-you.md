# Work and Needs you queue

The Work hub shows household questions that require a member decision, completed receipts handled automatically by Cubby, standing rules, and operator pipeline diagnostics for stuck background work.

## Sub-features

- `work-needs-you` opens Decide by default and displays member questions under `Needs you`. Laptop and Engineering are separate Work views.
- `work-handled-and-rules` navigates to `/work/handled` and `/work/standing-rules` cleanly without operator chrome leaking into member views.
- `system-pipelines-queue` shows kernel health (`data-testid="work-health"`) on `/system/pipelines` on Overview. Queue shows open background work by state and its waits.

## How to get to it (user POV)

- Choose `Work` in the sidebar or phone tab bar to open `/work`.
- Follow any group link from the `Needs you` card on `/` to open `/work?cluster=<hash>`.
- Choose `Changes` or `Rules` in the expanded desktop sidebar. On a tablet or with the sidebar collapsed, use `Work pages`.
- Open the account menu, choose `System tools`, then `Pipelines` (`/system/pipelines`) for operator diagnostics.

## Driving it with T3 preview browser and Playwright

Preconditions:

- Local dev is healthy and signed in, or live production is open for read-only triage.
- For isolated regression verification, PostgreSQL test services are available for Playwright.

- **Open Needs you.** Navigate to `/work` and call `preview_snapshot`. Confirm the heading `Needs you` is visible, the sidebar or compact `Work pages` gives access to Work, Changes and Rules, and no `[data-testid="work-health"]` operator block appears on `/work`.
- **Check Finance scope.** Choose `Finance` in Work, reload and check that the scope persists. Open a group and select two questions. Confirm the action names exactly two questions. Change pages and check that the selection clears. On a phone, open Jump list, pick a question and verify that focus moves to its heading. Dismiss the list without choosing and verify that focus returns to its button.
- **Switch to Changes and Rules.** Choose `Changes`, wait for `/work/handled`, and snapshot the receipts list. Choose `Rules`, wait for `/work/standing-rules`, and confirm standing rules render without error.
- **Inspect operator pipelines.** Navigate to `/system/pipelines` and call `preview_snapshot`. Confirm `[data-testid="work-health"]` reports kernel status (`Healthy`, `Catching up`, or stuck count).
- **Inspect Queue.** Select Queue or open `/system/pipelines?view=queue`. Filter the background work by state and expand a work group to inspect its targets and evidence waits.
- **Run scripted Playwright proof.** Execute `pnpm --dir apps/web run test:e2e tests/e2e/work-operations.spec.ts` for the Work separation, Pipelines Overview health, legacy Jobs link and manual repair preview.
- **Proof.** Save `/work` and `/system/pipelines` snapshots and PNGs into `/tmp/cubby-verify/<run-id>/work-needs-you/`. On live production, record `cubby_activity_read` `action: "status"` and `cubby_machinery_read` `action: "needs_you"` counts alongside the UI screenshots.

- **Check routing.** Decide opens by default. Reload Laptop and Engineering independently. Unassigned purchases stay outside verified account groups. Check that an existing failed extraction goes to Engineering. Use synthetic data for intake and Pi approval tests. Follow [Retailer intake](../../../../docs/guide/work-queue.md#retailer-intake) for the independent outcome checks.

## Gotchas

- Never approve, dismiss, or retry items on live production during a verification check unless the user explicitly requested that change.
