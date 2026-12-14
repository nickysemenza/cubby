# Release Cubby Capture to Chrome Web Store trusted testers

Cubby Capture (`apps/chrome`) ships to household browsers as a **Private**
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
connection code may point at. `--release` refuses to package when:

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

**Single purpose.** Saves orders, products, recipes and PDFs the user
chooses to their own Cubby household app, and keeps orders from stores the
user has approved in sync.

| Permission           | Justification                                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`            | Stores the connection key, cached household policy, the user's approved stores and recent activity locally.                                                          |
| `scripting`          | Reads a compact, redacted summary of the current page (order, product or recipe details) when the user clips it, or on stores the user approved for order capture.   |
| `activeTab`          | Reads the page the user is on when they open the popup or use the context menu, without asking for broader access.                                                   |
| `contextMenus`       | Adds "Send to Cubby" (pages and links) and "Set as Cubby Product cover photo" (images) to the right-click menu.                                                      |
| `alarms`             | Refreshes household policy every 15 minutes and claims queued background order tasks once a minute, so the service worker never has to stay alive.                   |
| `downloads`          | Notices a finished PDF download so the user can send that receipt or manual to Cubby. Only the download id, file name and site origin are stored.                    |
| `https://*/*` (host) | Orders come from any store the household approves. The extension checks a deny list (banks, mail, sign-in, health and work sites) before it reads or sends anything. |

**Remote code.** Choose "No, I am not using remote code". Every script ships
in the package, and the CSP is `script-src 'self'`. When a build bundles
WebAssembly (`wasm/cubby_capture_bg.wasm`), the module ships inside the zip
and the CSP adds only `'wasm-unsafe-eval'` so it can be compiled. Nothing is
fetched and run at runtime.

**Data usage.** Check the data types the extension sends to Cubby: website
content (the pages the user saves or approves) and, for orders, purchase
history. Certify the limited-use statements: the data goes only to the
user's own Cubby deployment, is not sold, and is not used for advertising or
creditworthiness. Link your Cubby deployment's privacy policy.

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

**Unpacked installs** (`chrome://extensions` → **Load unpacked** →
`apps/chrome/dist`) never update on their own. Rebuild and click the reload
icon on the extension's card. An unpacked install has a different extension
id from the store install, so the two can sit side by side with separate
storage. Each needs its own connection code.
