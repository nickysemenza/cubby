# Release Cubby Capture to Chrome Web Store trusted testers

Cubby Capture (`apps/chrome`) can ship to household browsers as a **Private**
Chrome Web Store item. Only the Google Accounts you list can see or install
it, and Chrome keeps those installs up to date. This page covers the
one-time listing setup, building a release zip, the submission form, and
how updates reach installed browsers.

Examples use the synthetic origin `https://cubby.example`. Put your own
Cubby deployment in its place.

## One-time setup

1. Register a developer account in the
   [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole).
   Registration has a one-time fee. The developer email can't be changed
   later, so use an address meant for publishing.
2. Choose who can install:
   - **Trusted testers** are set on the developer account, not on the item.
     Each address must be a Google Account.
   - A **Google Group** you own or manage is added on the item's
     **Distribution** tab. Members get access as the group changes, so a
     group is easier to keep current than a list of addresses.
3. Build a release zip (below), then choose **Add new item** and upload it.
4. On the item's **Distribution** tab, set **Visibility** to **Private**:

   | Visibility | Who can install                               | Use it for Cubby Capture? |
   | ---------- | --------------------------------------------- | ------------------------- |
   | Public     | Anyone, listed in search                      | No                        |
   | Unlisted   | Anyone who has the item link                  | No: the link can spread   |
   | Private    | Trusted testers and the Google Groups you add | Yes                       |

5. Fill in **Store listing** and **Privacy** (copy below), then
   **Submit for review**.

Once the item is published, send testers its Chrome Web Store link. They
open it signed in to Chrome with an allowed Google Account and choose
**Add to Chrome**.

## Build a release zip

```sh
CUBBY_CAPTURE_ORIGINS=https://cubby.example pnpm --dir apps/chrome package -- --release
```

`CUBBY_CAPTURE_ORIGINS` is the comma-separated list of Cubby origins that a
release build can connect to. `--release` refuses to package when:

- the list is empty, or an entry is not a bare `https://` origin;
- an entry is local (`localhost`, `*.localhost`, `*.local`, loopback
  addresses);
- `dist/` lacks `manifest.json`, `brand.css`, `browser-domains.js` or
  `capture-origins.js`;
- the manifest CSP allows `'wasm-unsafe-eval'` but
  `dist/wasm/cubby_capture_bg.wasm` is missing;
- `dist/` holds source maps, TypeScript sources or test files.

On success it prints what to record in the release log:

```text
zip:     …/apps/chrome/out/cubby-capture-<version>-store.zip
sha256:  <digest>
version: <version>
origins: https://cubby.example
```

Package from a clean, committed tree. A dirty tree prints a warning, and the
options page footer shows `dirty` next to the commit hash.

The plain `pnpm --dir apps/chrome package` (no flag) still writes
`out/cubby-capture-<version>.zip` for a local **Load unpacked** install and
checks nothing.

Local development builds accept `localhost` and `127.0.0.1` at runtime.
`--release` sets `ALLOW_LOCAL_ORIGINS = false` so store builds only connect to
the `https://` origins baked into `CUBBY_CAPTURE_ORIGINS`.

## Submission form

Use this copy for the **Privacy** tab and adjust it if the manifest changes.
Every permission in `apps/chrome/manifest.json` needs a justification, so
remove a permission before submitting if nothing uses it.

**Single purpose.** Cubby Capture saves receipts, products and recipes to a household’s Cubby account. It helps members investigate purchases and shipments using evidence from pages their browser can access.

| Permission           | Justification                                                                                                                                                                                 |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`            | Keep the installation ID, cached settings and index, tracking-site choices, pause state and recent activity.                                                                                  |
| `scripting`          | Read compact page evidence for clips, completed receipts and authorized investigations.                                                                                                       |
| `activeTab`          | Inspect the current page when the member opens Capture.                                                                                                                                       |
| `alarms`             | Refresh settings, report browser availability and check for queued work when the service worker wakes.                                                                                        |
| `tabGroups`          | Group tabs opened for browser investigations.                                                                                                                                                 |
| `contextMenus`       | Offer Capture actions from the page menu.                                                                                                                                                     |
| `nativeMessaging`    | Communicate with the local Capture companion for supported desktop commands and updates.                                                                                                      |
| `sidePanel`          | Keep the member’s investigation and recent activity available across pages.                                                                                                                   |
| `https://*/*` (host) | Read receipts on eligible sites, stage product images, fetch Cubby context and visit authorized order and shipment pages. Chrome site access still applies, and sign-in pages are never read. |

**Remote code.** Review the packaged scripts and bundled WebAssembly. The extension page policy permits `'wasm-unsafe-eval'` to compile the bundled reader. The native installer is a separate macOS distribution path.

**Data usage.** Recheck the saved answers before the next submission: Capture now sends whole billing histories and the address of an order history. Review website content, browsing activity, purchase history, account identifiers, images and any personal information in receipts against the current build and privacy policy. Include automatic receipt detection, background checks and any processing of selected evidence by configured AI providers. Describe the Cubby session and installation grant. See [Capture behavior and storage](../../apps/chrome/README.md) before completing the disclosure.

## Updates

**Store installs** update themselves:

1. Bump `version` in `apps/chrome/manifest.json` (and `package.json`). The
   store rejects a package whose version is not higher than the published
   one.
2. Build with `-- --release` and record the printed digest.
3. On the item's **Package** tab, choose **Upload new package**, then
   **Submit for review**.
4. After review the update is published, and Chrome installs it on its next
   extension update check, usually within a few hours. To check now, a
   tester turns on **Developer mode** in `chrome://extensions` and clicks
   **Update**.

If an update adds a permission or host access, Chrome disables the extension
until each tester accepts the new prompt, so list new permissions in the
release notes.

**Unpacked installs** from `apps/chrome/dist` need a rebuild and reload.
For the managed macOS directory, the [native updater](../../apps/chrome/README.md)
stages releases and waits for Capture to become idle. The installer compares
the updater download with GitHub’s release asset SHA-256 before replacing the
local executable. Both come from the same release publisher. The installer
does not verify an independent developer signature. Sign in to Cubby in
the same Chrome profile.
