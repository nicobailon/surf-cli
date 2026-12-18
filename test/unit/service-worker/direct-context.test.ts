import { beforeEach, describe, expect, it, vi } from "vitest";
import { createChromeMock, resetChromeMock } from "../../mocks/chrome";

vi.mock("../../../src/native/port-manager", () => ({
  initNativeMessaging: vi.fn(),
  postToNativeHost: vi.fn(),
}));

async function load() {
  vi.resetModules();
  const chrome = createChromeMock() as any;
  chrome.cookies = {
    getAll: vi.fn().mockResolvedValue([{ name: "sid", value: "abc", domain: "a.test" }]),
  };
  // chrome.storage.local, kept in memory.
  const stored: Record<string, unknown> = {};
  chrome.storage.local.get.mockImplementation(async (key: string) =>
    key in stored ? { [key]: stored[key] } : {},
  );
  chrome.storage.local.set.mockImplementation(async (items: Record<string, unknown>) =>
    Object.assign(stored, items),
  );
  (globalThis as any).chrome = chrome;
  const mod = await import("../../../src/service-worker/index");
  const [onHeaders] = chrome.webRequest.onHeadersReceived.addListener.mock.calls[0];
  // A response seen by the extension, then a turn for its storage write.
  const respond = async (url: string, names: string[]) => {
    onHeaders({ url, responseHeaders: names.map((name) => ({ name, value: "x" })) });
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { handleMessage: mod.handleMessage, chrome, respond };
}

describe("the direct step's cookie read", () => {
  beforeEach(() => {
    resetChromeMock();
  });

  it("gives the cookies for the URL, and refuses for an incognito tab", async () => {
    const { handleMessage, chrome } = await load();
    const message = { type: "GET_DIRECT_REQUEST_CONTEXT", url: "https://a.test/x", sourceTabId: 5 };
    chrome.tabs.get.mockResolvedValue({ id: 5, incognito: false });
    const reply = await handleMessage(message, {});
    expect(reply.cookies).toEqual([{ name: "sid", value: "abc" }]);
    expect(chrome.cookies.getAll).toHaveBeenCalledWith({ url: "https://a.test/x" });

    chrome.tabs.get.mockResolvedValue({ id: 5, incognito: true });
    await expect(handleMessage(message, {})).rejects.toMatchObject({
      code: "tab_only",
      message: expect.stringMatching(/incognito/),
    });
    await expect(
      handleMessage(message, { tab: { id: 1 } } as chrome.runtime.MessageSender),
    ).rejects.toThrow(/only for the native host/);
  });

  it("leaves a site that sent a device-bound session header to the tab, across its subdomains", async () => {
    const { handleMessage, respond } = await load();
    const read = (url: string) => handleMessage({ type: "GET_DIRECT_REQUEST_CONTEXT", url }, {});

    await respond("https://accounts.bound.test/signin", ["Content-Type"]);
    await expect(read("https://mail.bound.test/inbox")).resolves.toMatchObject({
      cookies: [{ name: "sid" }],
    });

    await respond("https://accounts.bound.test/signin", ["Secure-Session-Registration"]);
    await expect(read("https://mail.bound.test/inbox")).rejects.toMatchObject({
      code: "tab_only",
      message: "bound.test binds its sign-in to this device, so the tab sends this request",
    });
    await respond("https://shop.example.co.uk/refresh", ["secure-session-challenge"]);
    await expect(read("https://example.co.uk/")).rejects.toMatchObject({ code: "tab_only" });
    await expect(read("https://other.co.uk/")).resolves.toMatchObject({
      cookies: [{ name: "sid" }],
    });
    await expect(read("https://a.test/x")).resolves.toMatchObject({ cookies: [{ name: "sid" }] });
  });

  it("keeps every site when headers arrive at once, and none from incognito", async () => {
    const { handleMessage, chrome } = await load();
    const read = (url: string) => handleMessage({ type: "GET_DIRECT_REQUEST_CONTEXT", url }, {});
    const [onHeaders] = chrome.webRequest.onHeadersReceived.addListener.mock.calls[0];
    const headers = [{ name: "Secure-Session-Registration", value: "x" }];
    onHeaders({ url: "https://one.test/", responseHeaders: headers });
    onHeaders({ url: "https://two.test/", responseHeaders: headers });
    onHeaders({ url: "https://private.test/", incognito: true, responseHeaders: headers });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(read("https://one.test/")).rejects.toMatchObject({ code: "tab_only" });
    await expect(read("https://two.test/")).rejects.toMatchObject({ code: "tab_only" });
    await expect(read("https://private.test/")).resolves.toMatchObject({
      cookies: [{ name: "sid" }],
    });
  });
});
