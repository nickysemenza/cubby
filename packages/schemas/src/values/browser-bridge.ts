import type {
  BrowserClipDestination,
  BrowserClipIntent,
  BrowserClipStage,
} from "../browser-companion";

/** Shared `window.postMessage` channel between Cubby web and the Chrome content bridge. */
export const BROWSER_BRIDGE_CHANNEL = "cubby-capture-bridge";
export const BROWSER_BRIDGE_PROTOCOL = 2;

export type ChromeBridgeStatus = {
  installed: boolean;
  version: string | null;
  connected: boolean;
  origin: string | null;
  grantId?: string | null;
  deviceLabel: string | null;
  memberName: string | null;
  paused: boolean;
};

export type ChromeCaptureUrlRequest = {
  url: string;
  destination: BrowserClipDestination;
  intent?: BrowserClipIntent;
  targetProductId?: string;
  expectedOrderId?: string;
  openVisible?: boolean;
};

type ChromeCaptureUrlResult = {
  ok: true;
  opened?: true;
  shortcode?: string | null;
  runShortcode?: string;
  stage?: BrowserClipStage;
  summary?: string;
  reviewReasons?: string[];
  attachedMediaCount?: number;
};

export type BridgeCommandMap = {
  ping: { payload: Record<string, never>; data: ChromeBridgeStatus };
  nudgeSync: { payload: Record<string, never>; data: { synced: true } };
  captureUrl: {
    payload: ChromeCaptureUrlRequest;
    data: ChromeCaptureUrlResult;
  };
  wakeAgentCommands: {
    payload: Record<string, never>;
    data: { polling: boolean };
  };
};

export type BridgeCommandName = keyof BridgeCommandMap;

export type BridgeReply<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; needsHuman?: boolean; deferred?: boolean };
