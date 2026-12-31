---
name: verify-cubby
description: Drive and verify Cubby across local dev web, live production web, macOS, iOS simulator, and post-deploy telemetry. Use when proving UI or API behavior, type-checking web edits, verifying a change before shipping, or running post-deploy production checks.
---

# Verify Cubby

Read [features/README.md](features/README.md) and follow the matching journey.

## Quick UI iteration

Start with targeted watchers (no server). Pass an exact `--project` (`unit`, `ui`, `packages`, `scripts`, `preview`) and keep it open across edits (`r` reruns, `q` quits).

- Web: `pnpm --dir apps/web exec vp test --watch --project unit <file>` (`ui`/`preview` too).
- Capability specs: `pnpm test` skips `requiredCapabilityTests`; run `pnpm --dir apps/web exec vp test run --project capability` after layout/rendering edits.
- SwiftUI: `swift test -j 2 --package-path apps/apple/CubbyFeatures --filter CheckOutcomeTests` (`pnpm apple test` for locked runs).

Run affected journeys for cross-screen, write, permission, persistence or platform changes.

## Type-check loop

Fresh checkout: `pnpm install && node tools/ensure.ts web` (new machines: `pnpm --filter @cubby/web exec playwright install chromium`). Check with `node tools/tsc.ts --noEmit -p apps/web/tsconfig.browser.json` (or `server`/`tooling`, `pnpm --dir apps/web typecheck`). Clear stale `.tsbuildinfo` after large rebases: `node tools/tsc.ts -b --clean apps/web tsconfig.json packages/schemas apps/chrome`. Run `pnpm generate` after route, entity, operation, schema or contract edits. Local `pnpm check` lints `origin/main` changes (`node tools/lint.ts web --full` for all); wait on `[queue]`. Skip bare `vp check`; run `pnpm check` once on integration.

## Launch

### Chrome Capture

Run `pnpm --dir apps/chrome test tests/browser-evidence.spec.ts --workers=1 -g "Check now"`. Live **Capture settings → Check now** runs the next eligible job across enabled sources. Verify approval scope, installed build and sources first. Click once, confirm in Recent activity and Cubby. Preserve schedule, attempts and permissions.

### Local web

From the repo root, isolate each instance with a unique slug (1–24 lowercase letters, digits or underscores).

```sh
CUBBY_DEV_INSTANCE=verify pnpm dev preview
```

This builds the Worker, seeds a private PostgreSQL database and serves on the next free port from 3000. After an edit, run `pnpm dev down` and start it again. It stops after 5 idle minutes, keeping its data.

Use `pnpm dev` (HMR, twice the memory) only for long UI editing or `integrations`.

Wait until `.cubby-dev/<instance>/session.json` reports `"readiness": "ready"`, then read its `origin` URL.

Sign in locally through `GET <origin>/__dev/login?next=/`, which authenticates the synthetic dev user (`dev@cubby.localhost`) and sets a real session cookie. Native clients and CLI requests can call `GET <origin>/__dev/login?native=true` to receive a signed `set-auth-token` header.

For meals and photos that match across web, simulator and tests, seed the [demo household](../../../fixtures/demo-household/README.md).

### Live production web

Production runs at `https://cubby.nickysemenza.com`. Nothing launches locally. Treat production checks as read-only unless the user explicitly authorized a write.

### macOS

- Isolated native E2E: run `pnpm --dir apps/web exec vpx tooling/native/mac-import-e2e.ts`. It builds and drives a dedicated macOS fixture app without touching `/Applications/Cubby Dev.app`. Append `--table-only` for a focused retry of sorting, inspection, columns and reference navigation. Omit that flag for the full valuation and purchase evidence run.
- Manual or live app install: run `pnpm apple mac` to build, team-sign, install `/Applications/Cubby Dev.app`, and relaunch it.
- Headless Swift client: run `pnpm test:e2e:local headless` or `pnpm apple cli <args>`.

### iOS simulator

- Call T3 `device_list`, then `device_open` with `hostId` and `deviceId`. Drive with its `agent-device` command and inspect via `device_screenshot`.
- Keep at most 2 simulators booted on the machine, counting every thread's. Default to iPhone 17; the second slot is iPhone 17e or iPad Pro 11-inch.
  - Reuse a booted, free simulator before booting one. To swap the second slot, `xcrun simctl shutdown <udid>` its simulator only when no session holds it.
  - On `DEVICE_IN_USE` with both slots busy, continue other work, then retry `agent-device open` with `--wait <ms>`. If neither frees up, report the iOS check as not done. Never boot a third.
  - Another screen size, or the simulator `--input-journey` creates without `CUBBY_E2E_AGENT_DEVICE`, takes the second slot. Delete it afterwards.

- Against a running local web instance: run `CUBBY_DEV_INSTANCE=verify pnpm dev sim` (or `pnpm apple sim --server <local-origin>`).
- Scripted iOS E2E: export `CUBBY_E2E_AGENT_DEVICE` with the JSON `{ "command": ..., "targetArgs": [...] }` from `device_open`, then run `pnpm test:e2e:sim` (modes: default smoke, `--extended-journey`, `--product-clarity`, `--input-journey`, `--qa [--hold] [--journey ids]`, `--headless [--photo [--purchase]]`). `apps/web/tooling/native/shared-device-command.ts` routes simulator commands through the open T3 session without closing it.
- Keep simulators slim: `simslim verify <udid>` checks one; `simslim on <udid> --no-boot` slims a shut-down one before its first boot. When a check needs a slimmed service, find it with `simslim doctor <udid> --requires <feature>` and start it with `simslim enable <udid> <category>`.
- `pnpm apple sim` takes iPhone 17 models only. For iPad, `device_open` it and `xcrun simctl install <udid>` the built `Debug-iphonesimulator/Cubby.app`.
- Open a record with `agent-device open com.nickysemenza.cubby "cubby://entity/<shortcode>"`.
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

## Trusted local proof

For same-repo PRs (and pushes/rebases), verify clean `HEAD` with `scripts` and relevant tests, then post `cubby/local-proof` per [ADR 0037](../../../docs/adr/0037-vite-task.md#trusted-local-proof).

## Cleanup

Tear down only what this verification run created. Never kill processes by generic name.

1. Stop the owned local dev instance:

   ```sh
   CUBBY_DEV_INSTANCE=verify pnpm dev down
   ```

   To discard the synthetic verification database and local Worker state after a dirty run, run `CUBBY_DEV_INSTANCE=verify pnpm dev reset`.

2. Close any T3 preview tab opened for verification with `t3_preview_close({ tabId })`.
3. Quit the simulator apps you opened, then release your T3 `device_open` session with `device_close` once its checks finish. Leave the simulator booted for the next thread, and leave sessions other threads opened alone. Never run `agent-device close` or stop a shared daemon. If you enabled a service for one check, run `simslim on <udid> --no-reboot` to slim it again.
4. Confirm proof files still exist under `/tmp/cubby-verify/<run-id>/` after cleanup finishes.
