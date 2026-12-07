# Today dashboard

The Today dashboard is the authenticated home screen on web and Apple. It shows the household date heading, one-line work status, upkeep vitals, the Needs you digest, key numbers, recent activity, meals, and quick-capture actions.

## Sub-features

- `today-auth-gate` redirects signed-out visitors on `/` to `/auth/sign-in` and offers local dev sign-in on localhost.
- `today-overview` renders the daily date heading, work status line, household vitals, Needs you digest, key numbers, and Household context aside.
- `today-quick-actions` opens the Log meal route or New task create dialog directly from the page header.
- `today-build-footer` displays the active branch and commit in `[data-testid="build-metadata"]` and `<meta name="cubby-release">`.

## How to get to it (user POV)

- Open `/` directly after signing in.
- Choose the `Cubby` brand link in the top header or `Today` in the navigation sidebar or mobile bottom bar.
- Open the Cubby iOS or macOS app to land on `Today`.

## Driving it with T3 preview browser and Playwright

Preconditions:

- Local dev is healthy (`CUBBY_DEV_INSTANCE=verify pnpm dev doctor --json` exits `0`).
- Read the active `port` from `.cubby-dev/verify/session.json`.

- **Verify signed-out redirect.** Open a clean session at `/`. Call `preview_open({ target: { kind: "environment-port", port, path: "/" } })` and `preview_snapshot`. The URL resolves to `/auth/sign-in` and shows the link `Continue as local dev user`.
- **Sign in as local dev user.** Click `Continue as local dev user` via `preview_act({ action: "click", locator: "aria-ref=<ref>" })` and wait with `preview_wait_for({ text: "Browse records" })`. The URL returns to `/` and renders the weekday date heading, `Log meal` link, `New task` button, `Browse records` section, and `Household context` region.
- **Open New task quick action.** Click the `New task` button from the snapshot via `preview_act`. A task creation dialog opens without leaving `/`. Press `Escape` via `preview_act({ action: "press", key: "Escape" })` to close it cleanly.
- **Check build metadata.** Run `preview_evaluate` to read `document.querySelector('meta[name="cubby-release"]')?.getAttribute("content")` and `[data-testid="build-metadata"]`. The commit matches `git rev-parse --short HEAD` locally, or `cubby_maintenance_read` `action: "runtime"` on live production.
- **Run scripted HMR check.** Run `pnpm --dir apps/web run test:e2e:hmr -- tests/e2e/dev-runtime.hmr.ts` to verify local sign-in, USDA fixture counts, and local R2 delivery in one pass.
- **Proof.** Call `preview_snapshot({ tabId, save: true })` on `/` and copy the saved PNG plus snapshot text into `/tmp/cubby-verify/<run-id>/today-dashboard/`.

## Gotchas

- The local dev top bar shows a magenta favicon variant so dev tabs stand out from production tabs.
- The `Today` heading prints the household-local date (`America/Los_Angeles`), not the host machine timezone when they differ.
- On live production during quiet hours (23:00 to 07:00 Pacific), Today serves the retained pulse snapshot instead of waking Neon.
