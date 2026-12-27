import { describe, expect, it, vi } from "vitest";
import { createChromeMock } from "../../mocks/chrome";

vi.mock("../../../src/native/port-manager", () => ({
  initNativeMessaging: vi.fn(),
  postToNativeHost: vi.fn(),
}));

async function clickWithFailure(failure: Error, pingAnswers: boolean) {
  vi.resetModules();
  const chrome = createChromeMock();
  (globalThis as any).chrome = chrome;
  chrome.tabs.sendMessage.mockImplementation(async (_tabId: number, message: { type: string }) => {
    if (message.type !== "PING" || !pingAnswers) {
      throw failure;
    }
    return { success: true };
  });
  const { handleMessage } = await import("../../../src/service-worker/index");
  return handleMessage({ type: "CLICK_REF", tabId: 5, ref: "e1" }, {});
}

describe("failed content-script commands", () => {
  it("says the content script is not loaded only when the frame ignores a PING", async () => {
    const result = await clickWithFailure(
      new Error("Could not establish connection. Receiving end does not exist."),
      false,
    );
    expect(result).toEqual({ error: "Content script not loaded. Try refreshing the page." });
  });

  it.each(["READ_PAGE", "GET_PAGE_TEXT"])(
    "names the data: page limit for %s without printing its contents",
    async (type) => {
      vi.resetModules();
      const chrome = createChromeMock();
      (globalThis as any).chrome = chrome;
      chrome.tabs.get.mockResolvedValue({ id: 5, url: "data:text/html,<h1>private</h1>" });
      chrome.tabs.sendMessage.mockRejectedValue(new Error(NO_RECEIVER));
      chrome.scripting.executeScript.mockRejectedValue(new Error("Cannot access page"));
      const { handleMessage } = await import("../../../src/service-worker/index");
      const result = await handleMessage({ type, tabId: 5 }, {});
      expect(result.error).toBe(
        "Surf can't load its content script on a data: page. Use surf js or surf screenshot instead.",
      );

      const child = await handleMessage({ type, tabId: 5, frameId: 3 }, {});
      expect(child.error).toBe("Content script not loaded. Try refreshing the page.");
    },
  );

  it("reports the real error when the content script answers", async () => {
    const result = await clickWithFailure(new Error("Frame with ID 0 is showing error page"), true);
    expect(result).toEqual({ error: "Frame with ID 0 is showing error page" });
  });
});

const NO_RECEIVER = "Could not establish connection. Receiving end does not exist.";

// The tab answers GET_ELEMENT_COORDINATES only once content/index.js is injected, or at once
// when `loaded` starts true. `probe` is what the frame's marker says when asked.
async function coordinatesFrom(
  tab: {
    loaded: boolean;
    probe?: boolean;
    injectFails?: boolean;
    delayMs?: number;
  },
  commands = 1,
) {
  vi.resetModules();
  const chrome = createChromeMock();
  (globalThis as any).chrome = chrome;
  chrome.tabs.sendMessage.mockImplementation(async (_tabId: number, message: { type: string }) => {
    if (!tab.loaded) {
      throw new Error(NO_RECEIVER);
    }
    if (tab.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, tab.delayMs));
    }
    return message.type === "PING" ? { success: true } : { x: 1, y: 2 };
  });
  chrome.scripting.executeScript.mockImplementation(async (injection: any) => {
    if (injection.func) {
      // A probe that finds the marker means the page's own copy loaded after the failed send.
      if (tab.probe) {
        tab.loaded = true;
      }
      (globalThis as any).__surfContentAlive = () => tab.probe === true;
      try {
        return [{ result: injection.func(), documentId: "doc-1" }];
      } finally {
        (globalThis as any).__surfContentAlive = undefined;
      }
    }
    if (tab.injectFails) {
      throw new Error("Cannot access contents of the page.");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    tab.loaded = true;
    return [{ result: undefined }];
  });
  const { handleMessage } = await import("../../../src/service-worker/index");
  const results = await Promise.all(
    Array.from({ length: commands }, () =>
      handleMessage({ type: "GET_ELEMENT_COORDINATES", tabId: 5, frameId: 3, ref: "e1" }, {}),
    ),
  );
  const result = results[0];
  const injections = chrome.scripting.executeScript.mock.calls.map(
    ([injection]: any[]) => injection,
  );
  return { result, results, injections, sends: chrome.tabs.sendMessage.mock.calls.length };
}

describe("frames whose content script is gone", () => {
  it("injects content/index.js into that frame and sends the message again", async () => {
    const { result, injections, sends } = await coordinatesFrom({ loaded: false });
    expect(result).toEqual({ x: 1, y: 2 });
    expect(injections.map((injection) => injection.target)).toEqual([
      { tabId: 5, frameIds: [3] },
      { tabId: 5, documentIds: ["doc-1"] },
    ]);
    expect(injections[1].files).toEqual(["content/index.js"]);
    expect(sends).toBe(2);
  });

  it("loads one copy when two commands find the frame without its script at once", async () => {
    const { results, injections } = await coordinatesFrom({ loaded: false }, 2);
    expect(results).toEqual([
      { x: 1, y: 2 },
      { x: 1, y: 2 },
    ]);
    expect(injections.filter((injection) => injection.files)).toHaveLength(1);
  });

  it("never injects into a frame whose script is alive but busy", async () => {
    const { result, injections } = await coordinatesFrom({ loaded: true, delayMs: 50 });
    expect(result).toEqual({ x: 1, y: 2 });
    expect(injections).toEqual([]);
  });

  it("sends again without injecting when the frame's script loaded after the failure", async () => {
    const { result, injections } = await coordinatesFrom({ loaded: false, probe: true });
    expect(result).toEqual({ x: 1, y: 2 });
    expect(injections.map((injection) => injection.files)).toEqual([undefined]);
  });

  it("keeps the not-loaded message when the frame refuses the script", async () => {
    const { result, injections } = await coordinatesFrom({ loaded: false, injectFails: true });
    expect(result).toEqual({ error: "Content script not loaded. Try refreshing the page." });
    expect(injections).toHaveLength(2);
  });
});
