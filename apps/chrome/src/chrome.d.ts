/**
 * The slice of the Chrome extension API this extension calls. Hand-written so
 * the package needs no type dependency; anything not listed here is unused on
 * purpose (no cookies, history, tabs or webRequest access).
 */
declare namespace chrome {
  namespace runtime {
    function getManifest(): { version: string };
    const lastError: { message?: string } | undefined;
    const onInstalled: {
      addListener(callback: () => void): void;
    };
    const onMessage: {
      addListener(
        callback: (
          message: unknown,
          sender: unknown,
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
    }
    const local: StorageArea;
    const onChanged: {
      addListener(
        callback: (changes: Record<string, unknown>, area: string) => void,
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
    const onRemoved: {
      addListener(callback: (permissions: Permissions) => void): void;
    };
  }

  namespace tabs {
    function query(options: {
      active: true;
      currentWindow: true;
    }): Promise<Tab[]>;
    interface Tab {
      id?: number;
      url?: string;
    }
    const onUpdated: {
      addListener(
        callback: (
          tabId: number,
          changeInfo: { status?: string; url?: string },
          tab: Tab,
        ) => void,
      ): void;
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
  }
}
