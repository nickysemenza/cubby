import { RETAILERS, type Retailer } from "./retailers.ts";
import {
  parseConnectionCode,
  readState,
  writeApprovals,
  writeConnection,
  type CaptureRecord,
} from "./state.ts";

const byId = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const connectionStatus = byId<HTMLParagraphElement>("connection-status");
const connectForm = byId<HTMLFormElement>("connect-form");
const codeInput = byId<HTMLInputElement>("connection-code");
const connectError = byId<HTMLParagraphElement>("connect-error");
const disconnect = byId<HTMLButtonElement>("disconnect");
const retailerList = byId<HTMLUListElement>("retailers");
const captureList = byId<HTMLOListElement>("captures");
const capturesEmpty = byId<HTMLParagraphElement>("captures-empty");

const OUTCOME_LABELS: Record<CaptureRecord["outcome"], string> = {
  ingested: "Sent",
  replayed: "Already in Cubby",
  skipped_unchanged: "Unchanged, not resent",
  refused: "Refused",
  failed: "Couldn't read",
};

function showError(message: string | null) {
  connectError.hidden = message === null;
  connectError.textContent = message ?? "";
}

/** Cubby's own view of this key: active, revoked, or no longer valid. */
async function serverStatus(origin: string, token: string): Promise<string> {
  try {
    const response = await fetch(`${origin}/api/capture/grant`, {
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      headers: { authorization: `CubbyCapture ${token}` },
    });
    const body = (await response.json().catch(() => ({}))) as {
      status?: string;
      accountLabel?: string;
      captureCount?: number;
      message?: string;
    };
    if (!response.ok) return body.message ?? `Refused (${response.status})`;
    return body.status === "active"
      ? `Active for ${body.accountLabel ?? "your account"} · ${body.captureCount ?? 0} captures`
      : "Revoked in Cubby";
  } catch {
    return "Cubby unreachable";
  }
}

async function render() {
  const state = await readState();
  const { connection } = state;
  if (!connection) {
    connectionStatus.textContent = "Not connected.";
    connectForm.hidden = false;
    disconnect.hidden = true;
  } else if (connection.refusedAt) {
    connectionStatus.textContent = `Stopped: ${connection.refusal ?? "Cubby refused this key"}. Paste a new code to reconnect.`;
    connectForm.hidden = false;
    disconnect.hidden = false;
  } else {
    connectionStatus.textContent = `Connected to ${connection.origin}. Checking…`;
    connectForm.hidden = true;
    disconnect.hidden = false;
    void serverStatus(connection.origin, connection.token).then((status) => {
      connectionStatus.textContent = `Connected to ${connection.origin}. ${status}.`;
    });
  }

  retailerList.replaceChildren(
    ...(await Promise.all(
      RETAILERS.map(async (retailer) => retailerRow(retailer, state)),
    )),
  );

  captureList.replaceChildren(
    ...state.captures.slice(0, 20).map((record) => {
      const item = document.createElement("li");
      const what = document.createElement("span");
      what.textContent = record.orderId
        ? `${record.orderId} · ${OUTCOME_LABELS[record.outcome]}`
        : OUTCOME_LABELS[record.outcome];
      const when = document.createElement("time");
      when.dateTime = record.at;
      when.className = "quiet";
      when.textContent = new Date(record.at).toLocaleString();
      item.title = record.detail;
      item.append(what, when);
      return item;
    }),
  );
  capturesEmpty.hidden = state.captures.length > 0;
}

async function retailerRow(
  retailer: Retailer,
  state: Awaited<ReturnType<typeof readState>>,
) {
  const origins = [...retailer.originPatterns];
  const granted = await chrome.permissions.contains({ origins });
  const enabled = Boolean(state.approvals[retailer.key]) && granted;
  const item = document.createElement("li");
  const label = document.createElement("span");
  label.textContent = `${retailer.label}: ${enabled ? "capturing order pages you open" : "off"}`;
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = enabled
    ? `Turn off ${retailer.label}`
    : `Allow ${retailer.label} order pages`;
  button.addEventListener("click", () => {
    // Requested inside the click, before any await, so Chrome sees the
    // member's gesture and shows its prompt for exactly this retailer's host.
    const request = enabled ? null : chrome.permissions.request({ origins });
    void (async () => {
      const { approvals } = await readState();
      if (enabled) {
        const next = { ...approvals };
        delete next[retailer.key];
        await writeApprovals(next);
        // Ask Chrome to withdraw the host access too; approval alone already
        // stops capture if Chrome keeps it.
        await chrome.permissions.remove({ origins }).catch(() => false);
      } else {
        const allowed = await request!.catch(() => false);
        if (allowed)
          await writeApprovals({
            ...approvals,
            [retailer.key]: { approvedAt: new Date().toISOString() },
          });
      }
      await render();
    })();
  });
  item.append(label, button);
  return item;
}

connectForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void (async () => {
    const parsed = parseConnectionCode(codeInput.value);
    if (!parsed) {
      showError("That is not a Cubby connection code.");
      return;
    }
    showError(null);
    await writeConnection({ ...parsed, refusedAt: null, refusal: null });
    codeInput.value = "";
    await render();
  })();
});

disconnect.addEventListener("click", () => {
  void (async () => {
    const { connection } = await readState();
    if (connection)
      await fetch(`${connection.origin}/api/capture/grant`, {
        method: "DELETE",
        credentials: "omit",
        redirect: "error",
        headers: { authorization: `CubbyCapture ${connection.token}` },
      }).catch(() => null);
    await writeConnection(null);
    await render();
  })();
});

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "local") void render();
});

void render();
