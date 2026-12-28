---
name: verify-cubby
description: Drive and verify Cubby across local dev web, live production web, macOS, iOS simulator, and post-deploy telemetry. Use when proving UI or API behavior, type-checking web edits, verifying a change before shipping, or running post-deploy production checks.
---

# Verify Cubby

Read [features/README.md](features/README.md) and follow the matching journey.

## Quick UI iteration

Start with synthetic component tests. Neither needs a server.

- Web: start one watcher with `pnpm --dir apps/web exec vp test --watch --project preview src/entity/fields/field-explanation.preview.test.tsx`, substituting the preview file. Keep it running across edits (`r` reruns all, `q` quits); relaunching pays Chromium and Vite startup again.
- Chromium capability specs: routine `pnpm test` skips the required specs listed in `requiredCapabilityTests` (`apps/web/vitest.config.ts`). CI and `pnpm verify:local` still run them. After a change to rendering, layout or a component those specs cover, run `pnpm --dir apps/web exec vp test run --project capability`.
- SwiftUI: `swift test -j 2 --package-path apps/apple/CubbyFeatures --filter CheckOutcomeTests` checks marks and wrapping (use `pnpm apple test` for locked package runs). Verify gestures, appearance and accessibility on device.

Run affected journeys for cross-screen changes, writes, permissions, persistence and platform integration.

## New machine

Run `pnpm install`, `node tools/ensure.ts web`, then `pnpm --filter @cubby/web exec playwright install chromium`. Without that browser, preview, capability and Playwright tests fail with `Executable doesn't exist`. Simulator builds need no certificate; `pnpm apple mac` team-signs, so check `security find-identity -v -p codesigning` first. TestFlight builds run in `apple-testflight.yaml`.

## Type-check loop

In a fresh checkout, run `node tools/ensure.ts web` (prepares contracts and cached WASM). Check web edits with `node tools/tsc.ts --noEmit -p apps/web/tsconfig.json`. Run `pnpm generate` after route, entity, operation, schema or contract edits. Skip bare `vp check` (bypasses `pnpm check` caps); keep parallel slices on targeted `tsc.ts`/`vp test` runs and run `pnpm check` once on integration. `packages/schemas` has no `test` script: run `pnpm --dir packages/schemas exec vp test run`.

## Launch

### Chrome Capture

Run `pnpm --dir apps/chrome test tests/browser-evidence.spec.ts --workers=1 -g "Check now"`. Live **Capture settings → Check now** runs the next eligible job across enabled sources. Verify approval scope, installed build and sources first. Click once, confirm in Recent activity and Cubby. Preserve schedule, attempts and permissions.

### Local web

From the repo root isolate the Worker, database and port with a unique slug (1–24 lowercase letters, digits or underscores).

```sh
CUBBY_DEV_INSTANCE=verify pnpm dev
```

`pnpm dev` starts a private PostgreSQL 17 database `cubby_dev_<hash>`, prepares generated inputs, migrates, seeds synthetic fixtures and USDA release `2000-01`, and serves Vite with workerd on port 3000 or the next free port.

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

- Call T3 `device_list`, then `device_open` with `hostId` and `deviceId`. Drive with its `agent-device` command and inspect via `device_screenshot`.

- Against a running local web instance: run `CUBBY_DEV_INSTANCE=verify pnpm dev sim` (or `pnpm apple sim --server <local-origin>`).
- Scripted iOS E2E: export `CUBBY_E2E_AGENT_DEVICE` with the JSON `{ "command": ..., "targetArgs": [...] }` from `device_open`, then run `pnpm test:e2e:sim` (modes: default smoke, `--extended-journey`, `--product-clarity`, `--input-journey`, `--qa [--hold] [--journey ids]`, `--headless [--photo [--purchase]]`). `apps/web/tooling/native/shared-device-command.ts` routes simulator commands through the open T3 session without closing it.
- Keep simulator memory and CPU low with `simslim`: run `simslim list --booted`, slim a booted device with `simslim on <udid> --no-reboot` (or `simslim on <udid>` to persist), and check daemons with `simslim doctor <udid>`.
- `pnpm apple sim` accepts only iPhone 17 models. For iPad, build with it once, open the iPad with `device_open`, then `xcrun simctl install <udid> apps/apple/DerivedData/Build/Products/Debug-iphonesimulator/Cubby.app`. An app that already used the dev server keeps it.
- Open a record with `agent-device open com.nickysemenza.cubby "cubby://entity/<shortcode>"`, and turn an iPad with `agent-device orientation landscape-left`. Capture after loading lines clear: one that never clears is a bug, so search the `snapshot` output for `Loading`.
- To compile the Mac app without signing, pass `CODE_SIGNING_ALLOWED=NO` and a separate derived data path. Capturing Mac windows needs Screen Recording permission for the host app.
- Release your session with T3 `device_close` before CI or deploy waits.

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

1. Check `preview_status`. Use `preview_open` with `profileId: "incognito"` and local `target: { kind: "environment-port", port: <port>, path: "/__dev/login?next=/" }` or production `url: "https://cubby.nickysemenza.com/"`. For cold SSR timeouts use `preview_navigate` with `timeoutMs: 45000`.
2. Get fresh handles via `preview_snapshot`. Collapse lengthy sidebars or target ARIA roles directly.
3. Prefer `preview_act` with `locator: "aria-ref=<ref>"` or roles over coordinates. Settle with `preview_wait_for`, then capture `preview_snapshot({ tabId, save: true })`.

### Scripted web via Playwright

- Full merge gate: `pnpm test:e2e`. It starts isolated Postgres and builds the Worker once a spec is selected.
- Changed specs only: `pnpm test:e2e:affected`. With no changed spec it builds nothing.
- Targeted spec: `pnpm --dir apps/web run test:e2e tests/e2e/<spec>.spec.ts`.
- Warm local HMR suite against running `pnpm dev`: `pnpm --dir apps/web run test:e2e:hmr`.
- Seeded household screenshot lane: `pnpm test:e2e:household`.

### Native iOS and macOS

- Drive interactive iOS flows with the `agent-device` command returned by `device_open` (`open`, `snapshot`, `click`, `fill`, `screenshot`).
- Run scripted native lanes via `pnpm test:e2e:local [lane ... | --all]` (`headless`, `headless:photo`, `headless:wardrobe`, `sim`, `sim:extended`, `sim:input`, `mac:import`).
- Inspect macOS views in `mac-import-e2e.ts` through accessibility identifiers such as `detail.product.edit` and `field.explanation.close`. Check the popover role alongside its contents.

## Evidence

Write ad-hoc verification proof outside the worktree at `/tmp/cubby-verify/<run-id>/` so `pnpm check:clean` stays green and teardown keeps all proof intact. Native E2E runs write bundles to `apps/web/artifacts/<lane>/<run>/`.

Every proof must meet four rules:

- Exercise the real user path without internal setters or test-only endpoints except `/__dev/login`.
- Capture both action and resulting state: pair each UI PNG screenshot (showing URL or app identity) with an accessibility snapshot or readout.
- Confirm persistence from a second read-only view (reload, list view, `/api/operations/<operation>`, or `cubby_entity_read`).
- Verify dry-runs (`activity_read.dry_run_reparse`, `activity_read.dry_run_prune_aliases`, `pnpm apple clean`) changed zero rows or files.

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
