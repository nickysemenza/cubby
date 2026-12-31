# Demo household

`fixtures/demo-household` lives at the repo root alongside shared test inputs so Apple and web can read the same story.

- Start an isolated local server with `CUBBY_DEV_INSTANCE=demo pnpm dev preview`. Once ready, run `CUBBY_DEV_INSTANCE=demo pnpm dev seed demo-household`.
- Launch this checkout's Debug build against the local server with `CUBBY_DEV_INSTANCE=demo pnpm dev sim --sim <name>`. Open the Cubby Photos picker once on that simulator. Run `pnpm demo:sim <UDID>`, relaunch Cubby, and browse February 2026. If the picker reports that automatic matching is off, turn it on from the status popover to see the meal shelf. If simslim disabled services, run the fix printed by the command and retry.
- Run `pnpm --dir apps/web exec vp test run --project unit tooling/dev/demo-household.unit.test.ts` for integrity and `swift test --package-path apps/apple/CubbyFeatures --filter DemoHouseholdTests` for the recorded meal answers.
- Run `bash apps/apple/tooling/demo-household-vision.sh` on macOS to compare real Vision with the story and the recorded baseline. Use `--json` to capture labels for a changed image. Known discrepancies appear in the output. The original recipe screenshot is dedicated to the public domain under [CC0](https://creativecommons.org/publicdomain/zero/1.0/).

Confirmed January visits let the February photo shelf suggest restaurants without Apple Maps.
