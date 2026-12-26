import { afterEach, describe, expect, it, vi } from "vitest";
import manifest from "../../../manifest.json";
import { createChromeMock } from "../../mocks/chrome";

const nativeState = vi.hoisted(() => ({ initNativeMessaging: vi.fn(), postToNativeHost: vi.fn() }));

vi.mock("../../../src/native/port-manager", () => nativeState);

type Dispatch = (message: Record<string, unknown>) => Promise<any>;
type Listener = (details: Record<string, unknown>) => void;

// An event that calls the listeners it has at that moment, as Chrome does.
function liveEvent() {
  const listeners = new Set<Listener>();
  return {
    addListener: vi.fn((listener: Listener) => listeners.add(listener)),
    removeListener: vi.fn((listener: Listener) => listeners.delete(listener)),
    fire: (details: Record<string, unknown>) => {
      for (const listener of [...listeners]) {
        listener(details);
      }
    },
  };
}

async function loadDispatcher() {
  vi.resetModules();
  nativeState.initNativeMessaging.mockReset();
  const chrome = createChromeMock();
  const completed = liveEvent();
  const failed = liveEvent();
  Object.assign(chrome.webNavigation, { onCompleted: completed, onErrorOccurred: failed });
  (globalThis as any).chrome = chrome;
  chrome.tabs.get.mockImplementation(async (tabId: number) => ({ id: tabId, windowId: 1 }));
  await import("../../../src/service-worker/index");
  const dispatch = nativeState.initNativeMessaging.mock.calls[0][0] as Dispatch;

  // A page loads the moment its URL is given to the tab, before anything else gets to run.
  const load = (url: string) => {
    const details = { tabId: 9, frameId: 0, url, timeStamp: Date.now() };
    if (url.includes("no-such-host")) {
      failed.fire({ ...details, error: "net::ERR_NAME_NOT_RESOLVED" });
    } else {
      completed.fire(details);
    }
  };
  chrome.tabs.create.mockImplementation(async ({ url }: { url: string }) => {
    load(url);
    return { id: 9, windowId: 1, url };
  });
  chrome.tabs.update.mockImplementation(async (_tabId: number, { url }: { url: string }) => {
    completed.fire({ tabId: 9, frameId: 0, url: "about:blank", timeStamp: Date.now() });
    load(url);
    return { id: 9, windowId: 1, url };
  });
  return { chrome, dispatch };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SMOKE_TEST", () => {
  it("sees the load of a page that is done at once", async () => {
    const { chrome, dispatch } = await loadDispatcher();
    const url = "http://127.0.0.1:8123/m";
    const { results, summary } = await dispatch({ type: "SMOKE_TEST", tabId: 7, urls: [url] });
    expect(results).toMatchObject([{ url, status: "pass", errors: [] }]);
    expect(summary).toEqual({ pass: 1, fail: 0, total: 1 });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(9);
  }, 10_000);

  it("reports the load error of a page that doesn't open", async () => {
    const { dispatch } = await loadDispatcher();
    const url = "http://no-such-host.invalid/";
    const { results } = await dispatch({ type: "SMOKE_TEST", tabId: 7, urls: [url] });
    expect(results).toMatchObject([
      { url, status: "fail", errors: ["Navigation error: net::ERR_NAME_NOT_RESOLVED"] },
    ]);
  }, 10_000);
});

describe("HEALTH_CHECK_URL", () => {
  it("may fetch http and https URLs under the extension's own policy", () => {
    const policy: string = manifest.content_security_policy.extension_pages;
    const connect = policy.split(";").find((part) => part.trim().startsWith("connect-src"));
    expect(connect?.trim().split(/\s+/)).toEqual(expect.arrayContaining(["http:", "https:"]));
  });

  it("says why the last try failed", async () => {
    const { dispatch } = await loadDispatcher();
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const url = "http://127.0.0.1:8123/h";
    const result = await dispatch({ type: "HEALTH_CHECK_URL", tabId: 7, url, timeout: 50 });
    expect(result.error).toBe(`Timeout waiting for ${url} to return 200 (Got status 503)`);
  });
});
