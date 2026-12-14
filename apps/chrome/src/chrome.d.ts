/**
 * The slice of the Chrome extension API this extension calls. Hand-written so
 * the package needs no type dependency; anything not listed here is unused on
 * purpose (no cookies, browser history, `tabs` permission or webRequest
 * access).
 */
declare namespace chrome {
  namespace runtime {
    const id: string;
    function getManifest(): { version: string };
    function getURL(path: string): string;
    const lastError: { message?: string } | undefined;
    const onInstalled: {
      addListener(callback: (details: { reason: string }) => void): void;
    };
    const onStartup: {
      addListener(callback: () => void): void;
    };
    type MessageSender = { id?: string; url?: string; tab?: tabs.Tab };
    const onMessage: {
      addListener(
        callback: (
          message: unknown,
          sender: MessageSender,
          sendResponse: (response: unknown) => void,
        ) => boolean | void,
      ): void;
    };
    function sendMessage(message: unknown): Promise<unknown>;
    function openOptionsPage(): Promise<void>;
  }

  namespace storage {
    interface StorageArea {
      get(keys: string | string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
      setAccessLevel?(details: {
        accessLevel: "TRUSTED_CONTEXTS" | "TRUSTED_AND_UNTRUSTED_CONTEXTS";
      }): Promise<void>;
    }
    const local: StorageArea;
    const session: StorageArea;
    interface StorageChange {
      oldValue?: unknown;
      newValue?: unknown;
    }
    const onChanged: {
      addListener(
        callback: (
          changes: Record<string, StorageChange>,
          area: string,
        ) => void,
      ): void;
    };
  }

  namespace permissions {
    interface Permissions {
      origins?: string[];
      permissions?: string[];
    }
    function request(permissions: Permissions): Promise<boolean>;
    function contains(permissions: Permissions): Promise<boolean>;
    function remove(permissions: Permissions): Promise<boolean>;
    function getAll(): Promise<Permissions>;
    const onRemoved: {
      addListener(callback: (permissions: Permissions) => void): void;
    };
    const onAdded: {
      addListener(callback: (permissions: Permissions) => void): void;
    };
  }

  namespace tabs {
    function query(options: {
      active?: boolean;
      currentWindow?: boolean;
      windowId?: number;
    }): Promise<Tab[]>;
    function create(options: {
      active: boolean;
      url: string;
      windowId?: number;
    }): Promise<Tab>;
    function get(tabId: number): Promise<Tab>;
    function update(tabId: number, options: { url: string }): Promise<Tab>;
    function remove(tabId: number): Promise<void>;
    function captureVisibleTab(
      windowId: number | undefined,
      options: { format: "png" | "jpeg"; quality?: number },
    ): Promise<string>;
    interface Tab {
      active: boolean;
      windowId?: number;
      status?: string;
      pendingUrl?: string;
      id?: number;
      url?: string;
      title?: string;
    }
    const onActivated: {
      addListener(callback: (info: { tabId: number }) => void): void;
      removeListener(callback: (info: { tabId: number }) => void): void;
    };
    const onRemoved: {
      addListener(callback: (tabId: number) => void): void;
      removeListener(callback: (tabId: number) => void): void;
    };
    type TabUpdated = (
      tabId: number,
      changeInfo: { status?: string; url?: string; title?: string },
      tab: Tab,
    ) => void;
    const onUpdated: {
      addListener(callback: TabUpdated): void;
      removeListener(callback: TabUpdated): void;
    };
  }

  namespace scripting {
    interface InjectionResult<T> {
      result?: T;
    }
    function executeScript<Args extends unknown[], T>(injection: {
      target: { tabId: number; allFrames?: false };
      func: (...args: Args) => T;
      args?: Args;
      world?: "ISOLATED";
    }): Promise<InjectionResult<Awaited<T>>[]>;
  }

  namespace action {
    function setBadgeText(details: {
      text: string;
      tabId?: number;
    }): Promise<void>;
    function setBadgeBackgroundColor(details: {
      color: string;
      tabId?: number;
    }): Promise<void>;
    function getBadgeText(details: { tabId?: number }): Promise<string>;
    function setTitle(details: {
      title: string;
      tabId?: number;
    }): Promise<void>;
    const openPopup: (() => Promise<void>) | undefined;
  }

  namespace alarms {
    interface Alarm {
      name: string;
      scheduledTime: number;
    }
    function create(
      name: string,
      info: {
        periodInMinutes?: number;
        delayInMinutes?: number;
        when?: number;
      },
    ): Promise<void>;
    function get(name: string): Promise<Alarm | undefined>;
    function clear(name: string): Promise<boolean>;
    const onAlarm: {
      addListener(callback: (alarm: Alarm) => void): void;
    };
  }

  namespace contextMenus {
    type Context = "image" | "link" | "page";
    interface OnClickData {
      menuItemId: string | number;
      srcUrl?: string;
      linkUrl?: string;
      pageUrl?: string;
      frameId?: number;
    }
    function create(properties: {
      id: string;
      title: string;
      contexts: Context[];
      targetUrlPatterns?: string[];
      documentUrlPatterns?: string[];
    }): void;
    function removeAll(): Promise<void>;
    const onClicked: {
      addListener(
        callback: (info: OnClickData, tab: tabs.Tab | undefined) => void,
      ): void;
    };
  }

  namespace downloads {
    interface DownloadItem {
      id: number;
      url: string;
      finalUrl?: string;
      referrer?: string;
      filename: string;
      mime?: string;
      state: "in_progress" | "interrupted" | "complete";
      fileSize?: number;
    }
    interface DownloadDelta {
      id: number;
      state?: { current?: string; previous?: string };
    }
    function search(query: { id: number }): Promise<DownloadItem[]>;
    const onChanged: {
      addListener(callback: (delta: DownloadDelta) => void): void;
    };
  }
}
