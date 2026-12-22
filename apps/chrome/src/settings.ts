/** Capture's settings and browser checks: order history, tracking and updates. */
import {
  browserHistoryProfile,
  type BrowserHistoryProfile,
} from "@cubby/schemas/browser-evidence";

import { cubby, type PageContext } from "./api.ts";
import {
  readEvidenceDocument,
  supportsBrowserEvidence,
} from "./background-evidence.ts";
import {
  ALLOW_LOCAL_ORIGINS,
  BROWSER_NAME,
  UPDATER_ENABLED,
} from "./capture-origins.ts";
import {
  BROAD_ORIGINS,
  carrierEligibility,
  hasBroadAccess,
  hasHostPermission,
  isDenied,
  orderCheckAccess,
} from "./config-sync.ts";
import { displayDomain, isSharedCommercePage } from "./deny-list.ts";
import {
  contextRequest,
  detectedOrderHistory,
  sendToWorker,
  type Detected,
} from "./messages.ts";
import type { PageInfo } from "./options.ts";
import {
  consumeVerificationTab,
  evidencePaused,
  isAllowedCaptureOrigin,
  listOptedOutHistoryOrigins,
  orderHistoryProfiles,
  readState,
  resumeCarrierChecks,
  setPaused,
  setParcelChecksPaused,
  setTrackingOriginChoice,
  updateOrderHistoryProfile,
  verificationTabs,
  writeConnection,
  type ExtensionState,
} from "./state.ts";
import {
  button,
  byId,
  connectionKeyOf,
  count,
  currentTab,
  element,
  link,
  showError,
} from "./ui.ts";
import type { UpdaterStatus } from "./updater.ts";

/** What the settings need from the page view that hosts them. */
type SettingsHost = {
  page: () => PageInfo | null;
  /** Changes whenever the described page does. */
  pageRevision: () => number;
  offline: () => boolean;
  /** Leaves the settings for the answer. */
  close: () => void;
  render: () => Promise<void>;
  /** Reads the account and the page again. */
  reload: (synced?: boolean) => Promise<void>;
};
let host: SettingsHost;

async function renderHandoff(grantId: string | null, signal: AbortSignal) {
  const row = byId("access-handoff");
  const controls = byId("open-handoff");
  row.hidden = true;
  controls.replaceChildren();
  if (!grantId) return;
  const targets = await verificationTabs(grantId);
  if (signal.aborted) return;
  row.hidden = !targets.length;
  for (const target of targets) {
    const open = button(
      "Open " + displayDomain(target.origin),
      () => {
        if (open.disabled) return;
        open.disabled = true;
        void (async () => {
          try {
            const live = (await verificationTabs(grantId)).find(
              (t) =>
                t.tabId === target.tabId &&
                t.page === target.page &&
                t.expires === target.expires,
            );
            if (signal.aborted || !live) return;
            const tab = await chrome.tabs
              .update(live.tabId, { active: true })
              .catch(() => null);
            await consumeVerificationTab(live).catch(() => {});
            if (tab?.windowId !== undefined)
              await chrome.windows
                .update(tab.windowId, { focused: true })
                .catch(() => null);
          } finally {
            if (!signal.aborted) {
              open.remove();
              row.hidden = !controls.childElementCount;
            }
          }
        })();
      },
      "secondary",
      signal,
    );
    controls.append(open);
  }
}

let discoveryCheck: { grantId: string; pending: boolean } | null = null;

const orderHistoryPage = browserHistoryProfile.omit({
  accountIdentityDigest: true,
});

async function proveOrderHistory(
  info: PageInfo,
  grantId: string,
  target: Pick<BrowserHistoryProfile, "vendorAccount" | "historyUrl">,
  existing?: BrowserHistoryProfile,
) {
  const rev = host.pageRevision();
  const tabId = info.tab.id;
  const message = byId("order-history-message");
  const unchanged = async (state: ExtensionState) => {
    if (
      state.paused ||
      host.offline() ||
      state.config?.config.grant.id !== grantId ||
      connectionKeyOf(state.connection, grantId) !== info.connKey ||
      isDenied(target.historyUrl, state) ||
      !(await hasHostPermission(target.historyUrl))
    )
      return false;
    const tab = await currentTab();
    return (
      host.page() === info &&
      host.pageRevision() === rev &&
      info.context?.vendorAccount?.shortcode === target.vendorAccount &&
      tab?.id === tabId &&
      tab?.url === target.historyUrl &&
      !tab.pendingUrl
    );
  };
  const state = await readState();
  const changed =
    "Open the signed-in order history and check its access in Chrome.";
  if (tabId === undefined || !state.connection || !(await unchanged(state))) {
    message.textContent = changed;
    return;
  }
  const originalAccount = "Sign in to the original store account to resume.";
  const proofRequest = {
    kind: "enroll_order" as const,
    ...(existing
      ? { accountIdentityDigest: existing.accountIdentityDigest }
      : {}),
  };
  const proofArgs: Parameters<typeof readEvidenceDocument> = [
    target.historyUrl,
    proofRequest,
    false,
    "",
    isSharedCommercePage(target.historyUrl) ? target.historyUrl : null,
  ];
  const [proof] = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: readEvidenceDocument,
      args: proofArgs,
    })
    .catch(() => []);
  if (proof?.result?.kind !== "profile") {
    const result = proof?.result;
    message.textContent =
      result?.kind !== "refused" || result.reason !== "identity"
        ? "Couldn’t verify the signed-in account."
        : existing
          ? originalAccount
          : "Automatic checks need a store account Capture can recognize.";
    return;
  }
  const { identity: accountIdentityDigest } = proof.result;
  if (existing && existing.accountIdentityDigest !== accountIdentityDigest) {
    message.textContent = originalAccount;
    return;
  }
  const profile =
    existing ??
    browserHistoryProfile.safeParse({
      ...target,
      accountIdentityDigest,
    }).data;
  if (!profile) {
    message.textContent = changed;
    return;
  }
  if (!(await unchanged(await readState()))) {
    message.textContent = changed;
    return;
  }
  const detected = await sendToWorker<Detected | null>({
    type: "detect",
    tabId,
  });
  if (!detected || !detectedOrderHistory(detected, target.historyUrl)) {
    message.textContent = changed;
    return;
  }
  const context = await cubby<PageContext>(state.connection, "context", {
    body: contextRequest(detected),
    expectedGrantId: grantId,
  });
  if (
    !context.ok ||
    context.body.vendorAccount?.shortcode !== target.vendorAccount
  ) {
    message.textContent =
      "The Cubby account for this store could not be verified.";
    return;
  }
  const outcome = await updateOrderHistoryProfile(
    grantId,
    profile,
    existing ? "resume" : "enroll",
    async (current) => {
      if (!proof?.documentId || !(await unchanged(current))) return false;
      // Hydration can switch accounts without changing the active tab or URL.
      const [latest] = await chrome.scripting
        .executeScript({
          target: { tabId, documentIds: [proof.documentId] },
          func: readEvidenceDocument,
          args: proofArgs,
        })
        .catch(() => []);
      return (
        latest?.result?.kind === "profile" &&
        latest.result.identity === accountIdentityDigest &&
        (await unchanged(await readState()))
      );
    },
  );
  message.textContent = {
    updated: existing
      ? "Account verified for eligible checks."
      : "Order checks enabled.",
    enrolled: "This account is already enrolled.",
    limit: "You can enable checks for up to 20 accounts.",
    changed,
  }[outcome];
  await host.render();
}

async function renderOrderHistoryControls(
  state: ExtensionState,
  grantId: string | null,
  ready: boolean,
  signal: AbortSignal,
) {
  const section = byId("order-history-profiles");
  section.hidden = !grantId;
  if (!grantId) {
    byId("order-history-message").textContent = "";
    return;
  }
  const [profiles, optedOutOrigins] = await Promise.all([
    orderHistoryProfiles(grantId),
    listOptedOutHistoryOrigins(),
  ]);
  const access = await Promise.all(
    profiles.map(async (profile) => {
      const status = await orderCheckAccess(grantId, state, profile);
      // Revoking host access must not hide a saved pause or prevent a new one.
      const paused =
        status === "verification_paused" ||
        (status !== "eligible" &&
          (await evidencePaused(grantId, profile.accountIdentityDigest)));
      return { status, paused };
    }),
  );
  if (signal.aborted) return;
  const list = byId("order-history-controls");
  list.replaceChildren();
  const info = host.page();
  const trustedInfo =
    ready &&
    info &&
    info.grantId === grantId &&
    info.connKey === connectionKeyOf(state.connection, grantId) &&
    !isDenied(info.url, state) &&
    (info.contextState === "matched" || info.contextState === "unmatched")
      ? info
      : null;
  const trustedAccount = trustedInfo?.context?.vendorAccount ?? null;
  const candidate =
    trustedInfo &&
    trustedAccount &&
    detectedOrderHistory(trustedInfo.detected, trustedInfo.url)
      ? orderHistoryPage.safeParse({
          vendorAccount: trustedAccount.shortcode,
          historyUrl: trustedInfo.url,
        })
      : null;
  const target = candidate?.success ? candidate.data : null;
  const control = (label: string, action: () => Promise<void>) => {
    const node = button(
      label,
      () => {
        node.disabled = true;
        void action()
          .catch(() => {
            byId("order-history-message").textContent =
              "Couldn’t update order checks. Try again.";
          })
          .finally(() => {
            node.disabled = signal.aborted;
          });
      },
      "secondary",
      signal,
    );
    // Refresh detaches listeners before the asynchronous profile read
    // replaces these buttons. Don't leave a clickable control without a handler.
    signal.addEventListener(
      "abort",
      () => {
        node.disabled = true;
      },
      { once: true },
    );
    return node;
  };
  for (const [index, profile] of profiles.entries()) {
    const row = element("div", { className: "actions" });
    const change = async (action: "pause" | "revoke") => {
      const result = await updateOrderHistoryProfile(grantId, profile, action);
      byId("order-history-message").textContent =
        result !== "updated"
          ? "This enrollment changed. Check its current status."
          : action === "pause"
            ? "Order checks paused for this account."
            : "Order checks stopped for this account.";
      await host.render();
    };
    const vendorName =
      trustedAccount?.shortcode === profile.vendorAccount
        ? trustedAccount.vendorName.trim()
        : "";
    row.append(
      link(
        profile.historyUrl,
        (vendorName || displayDomain(profile.historyUrl)) + " order history",
      ),
    );
    const status = access[index]?.status;
    if (status === "denied" || status === "permission_missing") {
      row.append(
        element("span", {
          text:
            status === "denied"
              ? "This site is blocked in Capture settings."
              : "Allow site access in Chrome to check this account.",
        }),
      );
    }
    if (access[index]?.paused) {
      row.append(element("span", { text: "Order checks paused" }));
      if (
        info &&
        status === "verification_paused" &&
        target?.historyUrl === profile.historyUrl &&
        target.vendorAccount === profile.vendorAccount
      ) {
        row.append(
          control("Verify this account", () =>
            proveOrderHistory(info, grantId, target, profile),
          ),
        );
      }
    } else {
      if (ready && status === "eligible") {
        row.append(
          control("Check this account", async () => {
            const status = byId("order-history-message");
            const progress = document.createTextNode("Checking this account…");
            status.replaceChildren(progress);
            const result = await sendToWorker<number | null>({
              type: "check-now",
              grantId,
              history: profile,
            });
            if (
              (await readState()).config?.config.grant.id !== grantId ||
              status.firstChild !== progress
            )
              return;
            status.textContent =
              result === null
                ? "Couldn’t confirm this check. Try again."
                : result
                  ? "See Recent activity for the result."
                  : "No new check started for this account.";
          }),
        );
      }
      row.append(
        control("Pause checks for this account", () => change("pause")),
      );
    }
    row.append(control("Stop checking", () => change("revoke")));
    list.append(row);
  }
  const enrolledOrigins = new Set(
    profiles.map((entry) => new URL(entry.historyUrl).origin),
  );
  for (const origin of optedOutOrigins) {
    if (enrolledOrigins.has(origin)) continue;
    const row = element("div", { className: "actions" });
    row.append(
      element("span", { text: displayDomain(origin) + " order history" }),
      element("span", { className: "muted", text: "Off" }),
    );
    list.append(row);
  }
  if (
    info &&
    target &&
    !profiles.some((entry) => entry.vendorAccount === target.vendorAccount)
  ) {
    const sameStore = profiles.some(
      (entry) =>
        new URL(entry.historyUrl).origin === new URL(target.historyUrl).origin,
    );
    list.append(
      control(
        sameStore ? "Add another account" : "Enable checks for this account",
        () => proveOrderHistory(info, grantId, target),
      ),
    );
  }
}

export async function renderEvidenceControls(
  state: ExtensionState,
  currentGrantId: string | null,
  liveReady: boolean,
  isCurrent: () => boolean,
  signal: AbortSignal,
) {
  if (!supportsBrowserEvidence) return;
  void renderHandoff(currentGrantId, signal);
  await renderOrderHistoryControls(state, currentGrantId, liveReady, signal);
  if (signal.aborted) return;
  const status = byId("check-now-status");
  if (discoveryCheck?.grantId !== currentGrantId) {
    discoveryCheck = null;
    status.textContent = "";
  }
  byId("check-now-row").hidden = !currentGrantId;
  if (currentGrantId) {
    const check = byId<HTMLButtonElement>("check-now");
    check.disabled = !liveReady || !!discoveryCheck?.pending;
    check.addEventListener(
      "click",
      () => {
        if (discoveryCheck?.pending) return;
        const attempt = { grantId: currentGrantId, pending: true };
        discoveryCheck = attempt;
        check.disabled = true;
        status.textContent = "Checking for work…";
        void sendToWorker<number | null>({
          type: "check-now",
          grantId: currentGrantId,
        })
          .catch(() => null)
          .then((started) => {
            if (discoveryCheck !== attempt) return;
            attempt.pending = false;
            status.textContent =
              started === null
                ? "Couldn’t reach Capture."
                : started
                  ? "See Recent activity for the result."
                  : "No new check started.";
            return host.render();
          });
      },
      { signal },
    );
  }
  const pauses = byId("tracking-pauses");
  pauses.replaceChildren();
  pauses.hidden = true;
  const tracking = byId("tracking-sites");
  const controls = byId("tracking-controls");
  const siteList = byId("tracking-site-list");
  tracking.hidden = !currentGrantId;
  if (tracking.dataset.grant !== currentGrantId) {
    tracking.dataset.grant = currentGrantId ?? "";
    for (const box of [controls, siteList]) {
      box.dataset.shown = "";
      box.replaceChildren();
    }
  }
  if (currentGrantId) {
    const { enabled, packagesPaused, sites } = await carrierEligibility(
      currentGrantId,
      state,
    );
    if (signal.aborted || !isCurrent()) return;
    // Storage events can redraw this mid-press or while it has keyboard focus,
    // so a control is replaced only when what it does changes.
    const redraw = (box: HTMLElement, key: string, nodes: () => Node[]) => {
      if (box.dataset.shown === key) return;
      box.dataset.shown = key;
      box.replaceChildren(...nodes());
    };
    const action = packagesPaused
      ? "Resume package checks"
      : "Pause package checks";
    controls.hidden = !enabled.length && !packagesPaused;
    redraw(controls, action, () => {
      const toggle = button(action, () => {
        toggle.disabled = true;
        void setParcelChecksPaused(currentGrantId, !packagesPaused)
          .then(() => host.render())
          .catch(() => {
            toggle.disabled = false;
          });
      });
      return [element("span", { className: "muted" }), toggle];
    });
    const active = sites.filter((s) => s.status === "eligible").length;
    const names = enabled.map(
      (origin) =>
        sites.find((s) => s.origin === origin)?.label ?? displayDomain(origin),
    );
    controls.querySelector("span")!.textContent = packagesPaused
      ? `Package checks paused (${names.join(", ") || "No sites selected"})`
      : active
        ? count(active, "On for # site", "On for # sites")
        : "No sites active";
    const boxes = () => [...siteList.querySelectorAll("input")];
    redraw(
      siteList,
      JSON.stringify(sites.map(({ origin, label }) => [origin, label])),
      () =>
        sites.length
          ? sites.map(({ origin, label: siteLabel }) => {
              const label = element("label");
              const box = element("input");
              box.type = "checkbox";
              box.value = origin;
              box.addEventListener("change", () => {
                void setTrackingOriginChoice(
                  currentGrantId,
                  origin,
                  box.checked,
                  undefined,
                  boxes()
                    .filter((input) => input.checked)
                    .map((input) => input.value),
                );
              });
              label.append(box, " " + siteLabel);
              return label;
            })
          : [
              element("span", {
                className: "muted",
                text: "None of your Vendors has a tracking site yet.",
              }),
            ],
    );
    for (const box of boxes()) box.checked = enabled.includes(box.value);

    for (const { origin, label: carrier, status, userChosen } of sites) {
      if (
        status === "disabled" ||
        status === "package_paused" ||
        status === "eligible" ||
        (!userChosen &&
          (status === "denied" || status === "permission_missing"))
      )
        continue;
      const site = displayDomain(origin);
      const [action, text] =
        status === "denied"
          ? [`${site} blocked`, "This site is blocked in Capture settings."]
          : status === "permission_missing"
            ? [`Allow ${site}`, "Allow site access to check incoming packages."]
            : [
                `Resume ${site}`,
                `Finish any verification on the ${carrier} tracking page. If the tracking page loads normally, choose Resume, then Retry parcel in Recent activity.`,
              ];
      const resume = button(
        action,
        () => {
          void (async () => {
            if (
              status === "permission_missing" &&
              !(await chrome.permissions.request({ origins: [origin + "/*"] }))
            )
              return;
            if (
              isDenied(origin, await readState()) ||
              !(await hasHostPermission(origin))
            )
              return;
            await resumeCarrierChecks(currentGrantId, origin);
            await host.render();
          })();
        },
        "secondary",
        signal,
      );
      resume.disabled = status === "denied";
      const notice = element("div");
      notice.append(
        element("strong", { text: carrier + " tracking paused" }),
        element("span", { text }),
        resume,
      );
      pauses.append(notice);
      pauses.hidden = false;
    }
  }
}
let updaterStatus: UpdaterStatus | null = null;
let updaterMessage: string | null = null;

function updaterText(status: UpdaterStatus, ready: string | null | undefined) {
  if (ready) return `Update ${ready} ready`;
  if (status.status === "up_to_date")
    return `Up to date (v${status.runningVersion})`;
  if (status.latestKnownRelease)
    return status.status === "held_local"
      ? `Release ${status.latestKnownRelease} held by local build`
      : `Latest: ${status.latestKnownRelease}`;
  return status.status === "held_local" ? "Holding local build" : "";
}

function renderUpdater() {
  const status = UPDATER_ENABLED && updaterStatus?.ok ? updaterStatus : null;
  byId("updater-check-row").hidden = !status;
  byId("updater-dev-row").hidden = status?.source !== "dev";
  if (!status) return;
  const ready = [status.stagedVersion, status.installedVersion].find(
    (version) => version && version !== status.runningVersion,
  );
  byId("updater-reload").hidden = !ready;
  byId("updater-status-text").textContent = updaterText(status, ready);
  const message = byId("updater-message");
  message.hidden = !updaterMessage;
  message.textContent = updaterMessage ?? "";
  byId("updater-dev-label").textContent = status.releaseFloor
    ? `Local build · floor ${status.releaseFloor}`
    : "Local build";
}

export async function refreshUpdaterStatus() {
  if (!UPDATER_ENABLED) return;
  updaterStatus = await sendToWorker<UpdaterStatus | null>({
    type: "updater-status",
  }).catch(() => null);
  renderUpdater();
}

function wireUpdater() {
  const activate = (
    id: string,
    type: "updater-activate" | "updater-reset-release",
    busy: string,
    failed: string,
  ) => {
    const control = byId<HTMLButtonElement>(id);
    control.addEventListener("click", () => {
      control.disabled = true;
      updaterMessage = busy;
      renderUpdater();
      void sendToWorker<{ ok: boolean; message?: string }>({ type })
        .catch(() => null)
        .then((res) => {
          control.disabled = false;
          if (res?.ok) return;
          updaterMessage = res?.message ?? failed;
          renderUpdater();
        });
    });
  };
  activate(
    "updater-reload",
    "updater-activate",
    "Applying update…",
    "Couldn’t reload. Try again.",
  );
  activate(
    "updater-reset",
    "updater-reset-release",
    "Fetching latest release…",
    "Couldn’t reset to the release. Try again.",
  );
  const check = byId<HTMLButtonElement>("updater-check");
  check.addEventListener("click", () => {
    check.disabled = true;
    byId("updater-status-text").textContent = "Checking…";
    updaterMessage = null;
    void sendToWorker<UpdaterStatus | null>({ type: "updater-check" })
      .catch(() => null)
      .then((res) => {
        check.disabled = false;
        updaterStatus = res;
        renderUpdater();
      });
  });
}

/** Asks for site access until this browser has it. */
export async function renderAccess(state: ExtensionState) {
  const missing =
    Boolean(state.config && state.connection && !state.connection.refusedAt) &&
    !(await hasBroadAccess());
  byId("access").hidden = !missing;
}

function wireAccess() {
  byId("access-text").textContent =
    `${BROWSER_NAME} needs site access so Cubby can read pages and fill in orders.`;
  byId("grant-access").addEventListener("click", () => {
    void chrome.permissions
      .request({ origins: BROAD_ORIGINS })
      .catch(() => false)
      .then((allowed) => {
        if (!allowed)
          showError(`${BROWSER_NAME} access to all sites is still off.`);
        void sendToWorker({ type: "sync-config" }).finally(() => {
          void host.render();
        });
      });
  });
}

/** The account named beside the Disable button. */
let shownGrantId: string | null = null;

/** The connection controls: pause, server, blocked sites and disable. */
export function renderConnectionSettings(state: ExtensionState) {
  const { connection } = state;
  const config = state.config?.config ?? null;
  const usable = Boolean(
    connection && !connection.refusedAt && !connection.signedOut && config,
  );
  const manage = byId<HTMLAnchorElement>("manage");
  manage.hidden = !connection;
  if (connection)
    manage.href = new URL(
      "/settings/connections#browser-companion",
      connection.origin,
    ).href;
  const account = byId("account");
  account.hidden = !usable;
  account.textContent = config
    ? [connection?.deviceLabel ?? config.grant.deviceLabel, config.member.name]
        .filter(Boolean)
        .join(" · ")
    : "";
  shownGrantId = usable ? (config?.grant.id ?? null) : null;
  byId("pause-row").hidden = !usable;
  byId("disconnect-row").hidden = !usable;
  const pause = byId<HTMLInputElement>("pause");
  if (!pause.disabled) pause.checked = state.paused;
  byId("dev-origin-row").hidden = !ALLOW_LOCAL_ORIGINS;
  const origin = byId<HTMLInputElement>("dev-origin-input");
  if (document.activeElement !== origin && connection?.origin)
    origin.value = connection.origin;
  renderUpdater();
}

export async function changePause(paused: boolean) {
  const pause = byId<HTMLInputElement>("pause");
  // A render begun before the click can still be reading the old setting.
  pause.disabled = true;
  await setPaused(paused).catch(() =>
    showError("Couldn’t save the pause setting. Try again."),
  );
  pause.disabled = false;
  await (paused ? host.render() : host.reload());
}

async function useServer(raw: string) {
  const origin = URL.canParse(raw) ? new URL(raw).origin : null;
  if (!origin) {
    showError("Enter a server address like http://localhost:3000.");
    return;
  }
  if (!isAllowedCaptureOrigin(origin)) {
    showError("This build can’t use that server.");
    return;
  }
  showError(null);
  const synced = await sendToWorker<boolean>({
    type: "set-dev-origin",
    origin,
  }).catch(() => false);
  await host.reload(synced);
}

async function disconnect() {
  const grantId = shownGrantId;
  const { connection, config } = await readState();
  const same = connection && grantId && config?.config.grant.id === grantId;
  const res = same
    ? await cubby(connection, "grant", {
        method: "DELETE",
        timeout: 8_000,
        expectedGrantId: grantId,
      }).catch(() => null)
    : null;
  const wrote =
    same &&
    res?.status !== 409 &&
    (await writeConnection(
      {
        ...connection,
        signedOut: false,
        refusedAt: new Date().toISOString(),
        refusal: "Disabled on this browser.",
      },
      { onlyForGrantId: grantId },
    ));
  if (wrote) host.close();
  else showError("Signed-in Cubby account changed; sync before disabling.");
  await host.render();
}

export function initSettings(settingsHost: SettingsHost) {
  host = settingsHost;
  wireAccess();
  wireUpdater();
  const pause = byId<HTMLInputElement>("pause");
  pause.addEventListener("change", () => void changePause(pause.checked));
  const once = (control: HTMLButtonElement, run: () => Promise<void>) => {
    control.disabled = true;
    void run().finally(() => {
      control.disabled = false;
    });
  };
  const form = byId<HTMLFormElement>("dev-origin-form");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    once(form.querySelector("button")!, () =>
      useServer(byId<HTMLInputElement>("dev-origin-input").value.trim()),
    );
  });
  const disable = byId<HTMLButtonElement>("disconnect");
  disable.addEventListener("click", () => once(disable, disconnect));
}
