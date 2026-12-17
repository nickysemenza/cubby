---
name: verify-cubby
description: Drive and verify Cubby across local dev web, live production web, macOS, iOS simulator, and post-deploy telemetry. Use when proving UI or API behavior, verifying a change before shipping, or running post-deploy production checks.
---

# Verify Cubby

Scripted verification for Cubby across four clients and post-deploy checks. Read [features/README.md](features/README.md) before driving a user journey, and follow the matching feature recipe.

## Quick UI iteration

Start with the smallest test that renders the changed component. Keep the browser warm while editing. These checks use synthetic inputs and need no running Cubby server or database.

- For web, run `pnpm --dir apps/web exec vp test --watch --project preview src/entity/fields/field-explanation.preview.test.tsx`. Substitute the affected preview file. Filter to a case with `-t "loads on demand"` or press `r` to rerun. Press `q` to close. Omit `--watch` and use `vp test run` for one pass.
- For SwiftUI, run `swift test --package-path apps/apple/CubbyFeatures --filter CheckOutcomeTests` on a prepared checkout. Substitute the affected suite. SwiftPM reuses its build between edits. This renders the row on the host and checks its marks and wrapping. Use the device for platform gestures, appearance and accessibility.
- To verify sorting, scrolling, opening a quality row and following a reference together, use the focused Mac fixture below. Run the full affected journey for changes to multiple screens, writes, permissions, persistence or platform integration. Keep release checks and live verification separate from edit retries.

## Launch

### Chrome Capture

For fast feedback, run the affected Chromium fixture first. For discovery, use
`pnpm --dir apps/chrome test tests/browser-evidence.spec.ts --workers=1 -g "Check now"`.
For an approved live pass, verify the installed build and enabled sources, then use
**Capture settings → Check now** once and confirm the Run in Recent activity and
Cubby. This asks for the next eligible job across enabled sources. If approval
covers only a particular job, verify the scope before clicking. Keep scheduled
cadence, stored attempts and permissions intact. Use fixtures for repeated trials.

### Local web

Start an isolated local Worker and PostgreSQL database from the repository root. Set `CUBBY_DEV_INSTANCE` to a short lowercase slug (`[a-z0-9_]`, up to 24 characters) so the run owns its state directory, database, and port:

```sh
CUBBY_DEV_INSTANCE=verify pnpm dev
```

`pnpm dev` starts a private PostgreSQL 17 process for this session, opens the checkout database `cubby_dev_<hash>`, ensures WASM and generated contracts, runs Drizzle migrations, starts Vite with Cloudflare workerd on `http://localhost:3000` (or the next free port), checks the synthetic fixtures and restores missing local images via `POST /__dev/seed`, and loads synthetic USDA release `2000-01`.

Wait until stdout prints `[dev] Startup phases (ms):` and the session file `.cubby-dev/<instance>/session.json` reports `"readiness": "ready"`. Read the chosen `origin` URL from that manifest.

For a built Cloudflare Worker check instead of Vite HMR, run `CUBBY_DEV_INSTANCE=verify pnpm --dir apps/web run preview:cf`.

Sign in locally through `GET <origin>/__dev/login?next=/`, which authenticates the synthetic dev user (`dev@cubby.localhost`) and sets a real session cookie. Native clients and CLI requests can call `GET <origin>/__dev/login?native=true` to receive a signed `set-auth-token` header.

### Live production web

Production runs at `https://cubby.nickysemenza.com`. Nothing launches locally. Treat production checks as read-only unless the user explicitly authorized a write.

### macOS

- Isolated native E2E: run `pnpm --dir apps/web exec vpx tooling/native/mac-import-e2e.ts`. It builds and drives a dedicated macOS fixture app without touching `/Applications/Cubby Dev.app`. Append `--table-only` for a focused retry of sorting, inspection, columns and reference navigation. Omit that flag for the full valuation and purchase evidence run.
- Manual or live app install: run `pnpm apple mac` to build, team-sign, install `/Applications/Cubby Dev.app`, and relaunch it.
- Headless Swift client: run `pnpm test:e2e:local headless` or `pnpm apple cli <args>`.

### iOS simulator

- Interactive session: call T3 `device_list`, then `device_open` with `hostId` and `deviceId` so the simulator appears in the Device panel. Use the returned `agent-device` command for launches, taps, text entry, and screenshots, and call `device_screenshot` to inspect the screen.
- Against a running local web instance: run `CUBBY_DEV_INSTANCE=verify pnpm dev sim` (or `pnpm apple sim --server <local-origin>`).
- Scripted iOS E2E: export `CUBBY_E2E_AGENT_DEVICE` with the JSON `{ "command": ..., "targetArgs": [...] }` from `device_open`, then run `pnpm test:e2e:sim` (modes: default smoke, `--extended-journey`, `--product-clarity`, `--input-journey`, `--qa [--hold] [--journey ids]`, `--headless [--photo [--purchase]]`). `apps/web/tooling/native/shared-device-command.ts` routes simulator commands through the open T3 session without closing it.
- Keep simulator memory and CPU low with `simslim`: run `simslim list --booted`, slim a booted device with `simslim on <udid> --no-reboot` (or persist disables with `simslim on <udid>`), and check required daemons with `simslim doctor <udid>`.
- Release the simulator as soon as local simulator checks finish, before any CI or deploy wait: call T3 `device_close` for the session you opened so sibling threads do not hit `DEVICE_IN_USE`. Reopen it with `device_open` if a later check needs it.

### Isolation rules

- Local web isolates per checkout and per `CUBBY_DEV_INSTANCE`. Never drive two browser runs against one mutable dev instance at the same time.
- Playwright (`pnpm test:e2e`) isolates every worker with its own disposable PostgreSQL database, local object storage, and workerd runtime.
- Native lanes (`pnpm test:e2e:local`, `pnpm test:e2e:sim`, `mac-import-e2e.ts`) share host UI and acquire `apps/web/tooling/dev-services/harness-lock.ts`. Run them sequentially.

## Doctor

Run these read-only checks before driving an instance or whenever results look off.

### Local web doctor

```sh
CUBBY_DEV_INSTANCE=verify pnpm dev doctor --json
```

Require exit code `0`, `checks.session: true`, `checks.process: true`, `checks.ready: true`, `checks.database: true`, and every entry in `checks.tools` equal to `true`. Confirm `session.origin` and `session.database` match your verification instance.

### Post-deploy production doctor

1. **Worker commit and version.** Call `cubby_maintenance_read` with `{ action: "runtime", input: {} }` through `nicky-mcp`. Confirm `release.commit` matches `git rev-parse --short origin/main`, `worker.versionId` and `worker.deployedAt` are current, all expected `bindings` are `true`, and note `clock.quietHoursActive`. Verify the public HTML also advertises the same release:

   ```sh
   curl -fsSL https://cubby.nickysemenza.com/auth/sign-in | rg -o 'name="cubby-release" content="[^"]+"'
   ```

   Check recent deploy runs with `gh run list --workflow deploy.yaml --limit 5`.

2. **Sentry health.** Query `nicky-mcp` with `sentry_search_issues` for organization `nicky-semenza`, projects `cubby` and `cubby-apple`, query `is:unresolved`, and check `sentry_find_releases` plus `sentry_find_dropped_events` for the deployed `cubby@<commit>` release. See [docs/runbooks/sentry-triage.md](../../../docs/runbooks/sentry-triage.md).

3. **Neon slow queries.** Quiet hours run from 23:00 to 07:00 Pacific, when Neon sleeps. Outside quiet hours, call `neon_list_slow_queries` and `neon_inspect_database` through `nicky-mcp` on the Cubby project to verify no query regression or bloat.

4. **Simulator doctor.** When driving iOS with `simslim`, run `simslim status <udid>` and `simslim doctor <udid>`.

## Drive

### Interactive web via T3 preview browser

1. Call `preview_status`.
2. Call `preview_open` with `profileId: "incognito"` and `target: { kind: "environment-port", port: <port>, path: "/__dev/login?next=/" }` for local dev, or `url: "https://cubby.nickysemenza.com/"` for live production. On a cold local Vite route, `preview_open` can hit its default 15-second navigation timeout while SSR compiles; call `preview_status` or `preview_navigate` with `timeoutMs: 45000` to finish loading.
3. Call `preview_snapshot` to inspect the accessibility tree and get fresh `aria-ref` handles. When the expanded sidebar with record counts truncates the snapshot before `<main>`, use ARIA role locators such as `role=searchbox[name="Search Cubby"]` or collapse the sidebar first.
4. Act through `preview_act` with `locator: "aria-ref=<ref>"` or an ARIA role locator (never screen coordinates when an accessible handle exists). Wait for settled UI with `preview_wait_for`.
5. Capture visual proof with `preview_snapshot({ tabId, save: true })`.

### Scripted web via Playwright

- Full merge gate (builds Worker and starts isolated Postgres): `pnpm test:e2e`.
- Changed specs only: `pnpm test:e2e:affected`.
- Targeted spec: `pnpm --dir apps/web run test:e2e -- tests/e2e/<spec>.spec.ts`.
- Warm local HMR suite against running `pnpm dev`: `pnpm --dir apps/web run test:e2e:hmr`.
- Seeded household screenshot lane: `pnpm test:e2e:household`.

### Native iOS and macOS

- Drive interactive iOS flows with the `agent-device` command returned by `device_open` (`open`, `snapshot`, `click`, `fill`, `screenshot`).
- Run scripted native lanes via `pnpm test:e2e:local [lane ... | --all]` (`headless`, `headless:photo`, `headless:wardrobe`, `sim`, `sim:extended`, `sim:input`, `mac:import`).
- Inspect macOS views in `mac-import-e2e.ts` through accessibility identifiers such as `detail.product.edit` and `field.explanation.close`. Check the popover role alongside its contents.

## Evidence

Write ad-hoc verification proof outside the worktree at `/tmp/cubby-verify/<run-id>/` so `pnpm check:clean` stays green and teardown keeps all proof intact. Native E2E runs write bundles to `apps/web/artifacts/<lane>/<run>/`.

Every proof must meet four rules:

- Exercise the real user path. Do not call internal setters or test-only endpoints except `/__dev/login` for local authentication.
- Capture both the action and the resulting state. For UI checks, save an accessibility snapshot or response readout alongside a PNG screenshot that shows the URL or app identity.
- Verify persistence from a second read-only view, such as reloading the page, opening the list view, or reading back through `/api/operations/<operation>` or `cubby_entity_read`.
- Verify dry-runs (`activity_read.dry_run_reparse`, `activity_read.dry_run_prune_aliases`, `pnpm apple clean`) by confirming no stored rows or files changed.

Report any skipped or unreachable entry point with its attempted command and unmet precondition. Never mark a skipped path verified through a different route.

## Cleanup

Tear down only what this verification run created. Never kill processes by generic name.

1. Stop the owned local dev instance:

   ```sh
   CUBBY_DEV_INSTANCE=verify pnpm dev down
   ```

   To discard the synthetic verification database and local Worker state after a dirty run, run `CUBBY_DEV_INSTANCE=verify pnpm dev reset`.

2. Close any T3 preview tab opened for verification with `t3_preview_close({ tabId })`.
3. Release a T3 `device_open` simulator session you opened with `device_close` once its checks finish; leave sessions other threads opened alone. Never run `agent-device close` or stop a shared daemon. If you slimmed a simulator solely for one check and need stock services back, run `simslim off <udid>`.
4. Confirm proof files still exist under `/tmp/cubby-verify/<run-id>/` after cleanup finishes.
