/**
 * Chrome API mocks for testing extension code
 *
 * Usage:
 *   import { createChromeMock, resetChromeMock } from '../mocks/chrome';
 *
 *   beforeEach(() => {
 *     global.chrome = createChromeMock();
 *   });
 *
 *   afterEach(() => {
 *     resetChromeMock();
 *   });
 */

import { vi } from "vitest";

type ChromeMock = {
  tabs: {
    query: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    move: ReturnType<typeof vi.fn>;
    group: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
    onUpdated: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
    onRemoved: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
  };
  debugger: {
    attach: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
    sendCommand: ReturnType<typeof vi.fn>;
    onEvent: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
    onDetach: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
  };
  webRequest: {
    onHeadersReceived: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
  };
  webNavigation: {
    getAllFrames: ReturnType<typeof vi.fn>;
    getFrame: ReturnType<typeof vi.fn>;
    onBeforeNavigate: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
    onCompleted: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
    onErrorOccurred: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
    onCommitted: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
    onReferenceFragmentUpdated: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
    onHistoryStateUpdated: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
  };
  action: {
    setBadgeText: ReturnType<typeof vi.fn>;
    setBadgeBackgroundColor: ReturnType<typeof vi.fn>;
    setBadgeTextColor: ReturnType<typeof vi.fn>;
    setTitle: ReturnType<typeof vi.fn>;
    onClicked: { addListener: ReturnType<typeof vi.fn> };
  };
  runtime: {
    sendMessage: ReturnType<typeof vi.fn>;
    onMessage: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
    onConnect: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
    onInstalled: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
    connectNative: ReturnType<typeof vi.fn>;
    lastError: null | { message: string };
    getURL: ReturnType<typeof vi.fn>;
    getManifest: ReturnType<typeof vi.fn>;
    id: string;
  };
  storage: {
    local: {
      get: ReturnType<typeof vi.fn>;
      set: ReturnType<typeof vi.fn>;
      remove: ReturnType<typeof vi.fn>;
      clear: ReturnType<typeof vi.fn>;
    };
    sync: {
      get: ReturnType<typeof vi.fn>;
      set: ReturnType<typeof vi.fn>;
      remove: ReturnType<typeof vi.fn>;
      clear: ReturnType<typeof vi.fn>;
    };
    session: {
      get: ReturnType<typeof vi.fn>;
      set: ReturnType<typeof vi.fn>;
      remove: ReturnType<typeof vi.fn>;
      clear: ReturnType<typeof vi.fn>;
    };
    onChanged: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
  };
  windows: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    getAll: ReturnType<typeof vi.fn>;
    getCurrent: ReturnType<typeof vi.fn>;
    onRemoved: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
  };
  tabGroups: {
    update: ReturnType<typeof vi.fn>;
    query: ReturnType<typeof vi.fn>;
    TAB_GROUP_ID_NONE: number;
  };
  scripting: {
    executeScript: ReturnType<typeof vi.fn>;
    insertCSS: ReturnType<typeof vi.fn>;
    removeCSS: ReturnType<typeof vi.fn>;
  };
};

let chromeMock: ChromeMock | null = null;

/**
 * Creates a fresh Chrome API mock with all common APIs stubbed
 */
export function createChromeMock(): ChromeMock {
  chromeMock = {
    tabs: {
      query: vi.fn().mockResolvedValue([]),
      get: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: 1 }),
      update: vi.fn().mockResolvedValue({}),
      move: vi.fn().mockResolvedValue({}),
      group: vi.fn().mockResolvedValue(1),
      remove: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      onUpdated: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
      onRemoved: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    debugger: {
      attach: vi.fn().mockResolvedValue(undefined),
      detach: vi.fn().mockResolvedValue(undefined),
      sendCommand: vi.fn().mockResolvedValue({}),
      onEvent: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
      onDetach: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    webRequest: {
      onHeadersReceived: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    webNavigation: {
      getAllFrames: vi.fn().mockResolvedValue([]),
      getFrame: vi.fn().mockResolvedValue(null),
      onBeforeNavigate: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
      onCompleted: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
      onErrorOccurred: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
      onCommitted: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
      onReferenceFragmentUpdated: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
      onHistoryStateUpdated: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    action: {
      setBadgeText: vi.fn().mockResolvedValue(undefined),
      setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
      setBadgeTextColor: vi.fn().mockResolvedValue(undefined),
      setTitle: vi.fn().mockResolvedValue(undefined),
      onClicked: { addListener: vi.fn() },
    },
    runtime: {
      sendMessage: vi.fn().mockResolvedValue(undefined),
      onMessage: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
      onConnect: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
      onInstalled: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
      connectNative: vi.fn().mockReturnValue({
        postMessage: vi.fn(),
        disconnect: vi.fn(),
        onMessage: { addListener: vi.fn() },
        onDisconnect: { addListener: vi.fn() },
      }),
      lastError: null,
      getURL: vi.fn((path: string) => `chrome-extension://mock-id/${path}`),
      getManifest: vi.fn(() => ({ version: "0.0.0-test" })),
      id: "mock-extension-id",
    },
    storage: {
      local: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
        clear: vi.fn().mockResolvedValue(undefined),
      },
      sync: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
        clear: vi.fn().mockResolvedValue(undefined),
      },
      session: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
        clear: vi.fn().mockResolvedValue(undefined),
      },
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    windows: {
      create: vi.fn().mockResolvedValue({ id: 1 }),
      update: vi.fn().mockResolvedValue({}),
      remove: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(null),
      getAll: vi.fn().mockResolvedValue([]),
      getCurrent: vi.fn().mockResolvedValue({ id: 1 }),
      onRemoved: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    tabGroups: {
      update: vi.fn().mockResolvedValue({}),
      query: vi.fn().mockResolvedValue([]),
      TAB_GROUP_ID_NONE: -1,
    },
    scripting: {
      executeScript: vi.fn().mockResolvedValue([]),
      insertCSS: vi.fn().mockResolvedValue(undefined),
      removeCSS: vi.fn().mockResolvedValue(undefined),
    },
  };

  return chromeMock;
}

/**
 * Resets the Chrome mock and clears global.chrome
 */
export function resetChromeMock(): void {
  if (chromeMock) {
    // Clear all mocks
    Object.values(chromeMock).forEach((api) => {
      Object.values(api).forEach((method) => {
        if (typeof method === "function" && "mockClear" in method) {
          method.mockClear();
        } else if (typeof method === "object" && method !== null) {
          Object.values(method).forEach((subMethod) => {
            if (typeof subMethod === "function" && "mockClear" in subMethod) {
              (subMethod as ReturnType<typeof vi.fn>).mockClear();
            }
          });
        }
      });
    });
  }
  chromeMock = null;
  // @ts-expect-error - cleaning up global
  delete globalThis.chrome;
}

/**
 * Helper to create a mock tab object
 */
export function createMockTab(overrides: Partial<chrome.tabs.Tab> = {}): chrome.tabs.Tab {
  return {
    id: 1,
    index: 0,
    windowId: 1,
    highlighted: true,
    active: true,
    selected: false, // deprecated but required by type
    pinned: false,
    incognito: false,
    url: "https://example.com",
    title: "Example",
    status: "complete",
    discarded: false,
    autoDiscardable: true,
    frozen: false,
    groupId: -1,
    lastAccessed: 0,
    ...overrides,
  };
}

/**
 * Helper to create a mock debugger target
 */
export function createMockDebuggerTarget(tabId: number): chrome.debugger.Debuggee {
  return { tabId };
}
