# Work and Needs you queue

The Work hub shows household questions that require a member decision, completed receipts handled automatically by Cubby, standing rules, and operator pipeline diagnostics for stuck background work.

## Sub-features

- `work-needs-you` renders `/work` with the `Needs you` heading, grouped member questions, and `Work pages` navigation links (`Needs you`, `Changes`, `Rules`).
- `work-handled-and-rules` navigates to `/work/handled` and `/work/standing-rules` cleanly without operator chrome leaking into member views.
- `work-quiet-retries` displays one calm retry line (`data-testid="work-quiet-retries"`) linking to `/system/pipelines` only when stuck background work exists.
- `system-pipelines-queue` shows kernel health (`data-testid="work-health"`) on `/system/pipelines` and drills from a cause summary into its records table.

## How to get to it (user POV)

- Choose `Work` in the sidebar or phone tab bar to open `/work`.
- Follow any group link from the `Needs you` card on `/` to open `/work?cluster=<hash>`.
- Choose `Changes` or `Rules` inside the `Work pages` navigation bar.
- Open the account menu, choose `System tools`, then `Pipelines` (`/system/pipelines`), or follow the quiet-retries link on `/work` for operator diagnostics.

## Driving it with T3 preview browser and Playwright

Preconditions:

- Local dev is healthy and signed in, or live production is open for read-only triage.
- For isolated regression verification, PostgreSQL test services are available for Playwright.

- **Open Needs you.** Navigate to `/work` and call `preview_snapshot`. Confirm the heading `Needs you` is visible, `Work pages` navigation exposes `Needs you`, `Changes`, and `Rules`, and no `[data-testid="work-health"]` operator block appears on `/work`.
- **Check Finance scope.** Choose `Finance` in Work, reload and check that the scope persists. Open a group and select two questions. Confirm the action names exactly two questions. Change pages and check that the selection clears. On a phone, open Jump list, pick a question and verify that focus moves to its heading. Dismiss the list without choosing and verify that focus returns to its button.
- **Switch to Changes and Rules.** Click `Changes` in `Work pages`, wait for `/work/handled`, and snapshot the receipts list. Click `Rules`, wait for `/work/standing-rules`, and confirm standing rules render without error.
- **Inspect operator pipelines.** Navigate to `/system/pipelines` and call `preview_snapshot`. Confirm `[data-testid="work-health"]` reports kernel status (`Healthy`, `Catching up`, or stuck count).
- **Drill into a queue cause.** Navigate to `/system/pipelines?pane=queue` and snapshot the cause summary bands (`[data-detail-section][id^="work-cause-"]`). When a cause has open records, click `Open in Records` and confirm the URL includes `layout=table` and `cause=<key>`, then click `Summary` to return.
- **Run scripted Playwright proof.** Execute `pnpm --dir apps/web run test:e2e tests/e2e/work-operations.spec.ts` to exercise Needs you navigation, Pipelines cause drill-down, and a manual repair preview end to end.
- **Proof.** Save `/work` and `/system/pipelines` snapshots and PNGs into `/tmp/cubby-verify/<run-id>/work-needs-you/`. On live production, record `cubby_activity_read` `action: "status"` and `cubby_machinery_read` `action: "needs_you"` counts alongside the UI screenshots.

- **Check routing.** Decide opens by default. Reload Laptop and Engineering independently. Unassigned purchases stay outside verified account groups. Check that an existing failed extraction goes to Engineering. Use synthetic data for intake and Pi approval tests. Follow [Retailer intake](../../../../docs/guide/work-queue.md#retailer-intake) for the independent outcome checks.

## Gotchas

- `/system/pipelines?view=human` redirects to `/work` because member review rows belong on Needs you.
- Never approve, dismiss, or retry items on live production during a verification check unless the user explicitly requested that change.
- Quiet retries (`data-testid="work-quiet-retries"`) stays hidden until hydration completes and only renders when `stuckCount` is greater than zero.
