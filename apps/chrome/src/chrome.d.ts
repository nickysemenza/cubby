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
    type MessageSender = {
      id?: string;
      url?: string;
      documentId?: string;
      tab?: tabs.Tab;
    };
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
    interface NativePort {
      postMessage(message: unknown): void;
      disconnect(): void;
      onMessage: {
        addListener(callback: (message: unknown) => void): void;
      };
      onDisconnect: {
        addListener(callback: () => void): void;
      };
    }
    const connectNative: ((application: string) => NativePort) | undefined;
    const sendNativeMessage:
      | ((
          application: string,
          message: unknown,
          responseCallback?: (response: unknown) => void,
        ) => void)
      | undefined;
    function reload(): void;
    interface ExtensionContext {
      contextType?: string;
      windowId?: number;
      tabId?: number;
      documentId?: string;
      documentUrl?: string;
    }
    const getContexts:
      | ((filter: {
          contextTypes?: string[];
          windowIds?: number[];
        }) => Promise<ExtensionContext[]>)
      | undefined;
  }

  namespace storage {
    interface StorageArea {
      get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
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

  /** There once the member turned notices on. Safari has none. */
  const notifications:
    | {
        create(
          id: string,
          options: {
            type: "basic";
            iconUrl: string;
            title: string;
            message: string;
          },
        ): Promise<string>;
        clear(id: string): Promise<boolean>;
        onClicked: { addListener(callback: (id: string) => void): void };
      }
    | undefined;

  namespace windows {
    function getCurrent(): Promise<{ id?: number }>;
    function update(id: number, options: { focused: true }): Promise<unknown>;
  }
  namespace tabs {
    function query(options: {
      url?: string;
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
    const ungroup: ((tabId: number) => Promise<void>) | undefined;
    function update(
      tabId: number,
      options: { url: string } | { active: true },
    ): Promise<Tab>;
    function reload(
      tabId: number,
      options: { bypassCache: boolean },
    ): Promise<void>;
    function remove(tabId: number): Promise<void>;
    const group:
      | ((options: {
          tabIds: number | number[];
          groupId?: number;
        }) => Promise<number>)
      | undefined;
    interface Tab {
      active: boolean;
      incognito?: boolean;
      windowId?: number;
      groupId?: number;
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
      documentId?: string;
      result?: T;
    }
    function executeScript(injection: {
      target: { tabId: number; allFrames?: false };
      files: string[];
      world?: "ISOLATED";
    }): Promise<InjectionResult<unknown>[]>;
    function executeScript<Args extends unknown[], T>(injection: {
      target: { tabId: number; allFrames?: false; documentIds?: string[] };
      func: (...args: Args) => T;
      args?: Args;
      injectImmediately?: boolean;
      world?: "ISOLATED";
    }): Promise<InjectionResult<Awaited<T>>[]>;
  }

  namespace action {
    function setBadgeText(details: {
      text: string | null;
      tabId?: number;
    }): Promise<void>;
    function setBadgeBackgroundColor(details: {
      color: string;
      tabId?: number;
    }): Promise<void>;
    const setBadgeTextColor:
      | ((details: { color: string; tabId?: number }) => Promise<void>)
      | undefined;
    function getBadgeText(details: { tabId?: number }): Promise<string>;
    function setTitle(details: {
      title: string;
      tabId?: number;
    }): Promise<void>;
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
        when?: number;
      },
    ): Promise<void>;
    function get(name: string): Promise<Alarm | undefined>;
    function clear(name: string): Promise<boolean>;
    const onAlarm: {
      addListener(callback: (alarm: Alarm) => void): void;
    };
  }

  namespace tabGroups {
    type Color =
      | "grey"
      | "blue"
      | "red"
      | "yellow"
      | "green"
      | "pink"
      | "purple"
      | "cyan"
      | "orange";
    interface TabGroup {
      id: number;
      title?: string;
      color?: Color;
      collapsed?: boolean;
      windowId: number;
    }
    const get: ((groupId: number) => Promise<TabGroup>) | undefined;
    const query:
      | ((queryInfo: {
          title?: string;
          windowId?: number;
        }) => Promise<TabGroup[]>)
      | undefined;
    const update:
      | ((
          groupId: number,
          updateProperties: {
            title?: string;
            color?: Color;
            collapsed?: boolean;
          },
        ) => Promise<TabGroup>)
      | undefined;
    const onRemoved:
      | {
          addListener(callback: (group: TabGroup) => void): void;
        }
      | undefined;
  }

  namespace contextMenus {
    interface CreateProperties {
      id: string;
      title: string;
      contexts?: ("page" | "image" | "link" | "selection")[];
      targetUrlPatterns?: string[];
    }
    interface OnClickData {
      menuItemId: string | number;
      srcUrl?: string;
      linkUrl?: string;
      pageUrl?: string;
    }
    const removeAll: ((callback?: () => void) => void) | undefined;
    const create:
      | ((createProperties: CreateProperties, callback?: () => void) => void)
      | undefined;
    const onClicked:
      | {
          addListener(
            callback: (info: OnClickData, tab?: tabs.Tab) => void,
          ): void;
        }
      | undefined;
  }
}
