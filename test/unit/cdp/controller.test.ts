import { afterEach, vi } from "vitest";
import { CDPController, describeDebuggerError } from "../../../src/cdp/controller";

// Mock chrome.debugger API
const mockChrome = {
  debugger: {
    attach: vi.fn(),
    detach: vi.fn(),
    sendCommand: vi.fn(),
    onEvent: { addListener: vi.fn(), removeListener: vi.fn() },
    onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
  },
  tabs: { get: vi.fn() },
};

// Set global chrome before tests
vi.stubGlobal("chrome", mockChrome);

/** Feeds a CDP event to the controller as chrome.debugger.onEvent would. */
const cdpEvent = (controller: CDPController, tabId: number, method: string, params: object) =>
  (
    controller as unknown as {
      handleCDPEvent: (tab: number, event: string, value: unknown) => Promise<void> | void;
    }
  ).handleCDPEvent(tabId, method, params);

describe("describeDebuggerError", () => {
  it("unwraps the JSON-encoded CDP error chrome.debugger rejects with", () => {
    const original = new Error('{"code":-32000,"message":"Inspected target navigated or closed"}');
    const error = describeDebuggerError(original, "Runtime.evaluate");
    expect(error.message).toBe("Inspected target navigated or closed");
    expect(error).toMatchObject({ cdpCode: -32000, cdpMethod: "Runtime.evaluate" });
    expect(error.cause).toBe(original);
  });

  it("passes plain errors and non-JSON messages through unchanged", () => {
    const plain = new Error("Detached while handling command.");
    expect(describeDebuggerError(plain, "Page.enable")).toBe(plain);
    expect(describeDebuggerError("{not json", "Page.enable").message).toBe("{not json");
    expect(describeDebuggerError('{"code":1}', "Page.enable").message).toBe('{"code":1}');
  });
});

function evaluateShadowLookup(
  fakeDoc: unknown,
  expectedMatch: unknown,
  params?: Record<string, any>,
) {
  const fn = new Function("doc", "arg", `return (${params?.functionDeclaration}).call(doc, arg);`);
  return fn(fakeDoc, params?.arguments?.[0]?.value) === expectedMatch
    ? { result: { type: "object", subtype: "node", objectId: "shadow-input-obj" } }
    : { result: { type: "object", subtype: "null", value: null } };
}

function createShadowSendCommandMock(fakeDoc: unknown, expectedMatch: unknown) {
  const staticResponses: Record<string, unknown> = {
    "DOM.getDocument": { root: { nodeId: 1 } },
    "DOM.querySelector": { nodeId: 0 },
    "Runtime.evaluate": { result: { objectId: "doc-obj" } },
  };
  return async (_target: unknown, method: string, params?: Record<string, any>) => {
    if (method === "Runtime.callFunctionOn") {
      return evaluateShadowLookup(fakeDoc, expectedMatch, params);
    }
    return staticResponses[method] ?? {};
  };
}

describe("CDPController", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("send", () => {
    it("rethrows CDP failures with the browser's message instead of a JSON blob", async () => {
      const controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockRejectedValue(
        new Error('{"code":-32000,"message":"Inspected target navigated or closed"}'),
      );
      await expect(
        controller.sendCommand(7, "Runtime.evaluate", { expression: "1" }),
      ).rejects.toMatchObject({
        message: "Inspected target navigated or closed",
        cdpCode: -32000,
        cdpMethod: "Runtime.evaluate",
      });
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("parseModifiers", () => {
    let controller: CDPController;

    beforeEach(() => {
      controller = new CDPController();
    });

    it("returns 0 for undefined input", () => {
      expect(controller.parseModifiers(undefined)).toBe(0);
    });

    it("returns 0 for empty string", () => {
      expect(controller.parseModifiers("")).toBe(0);
    });

    it("parses single modifier 'shift'", () => {
      expect(controller.parseModifiers("shift")).toBe(8);
    });

    it("parses single modifier 'ctrl'", () => {
      expect(controller.parseModifiers("ctrl")).toBe(2);
    });

    it("parses single modifier 'alt'", () => {
      expect(controller.parseModifiers("alt")).toBe(1);
    });

    it("parses single modifier 'meta'", () => {
      expect(controller.parseModifiers("meta")).toBe(4);
    });

    it("parses combined modifiers 'ctrl+shift'", () => {
      // ctrl=2, shift=8, combined=10
      expect(controller.parseModifiers("ctrl+shift")).toBe(10);
    });

    it("parses combined modifiers 'alt+shift+ctrl'", () => {
      // alt=1, ctrl=2, shift=8, combined=11
      expect(controller.parseModifiers("alt+shift+ctrl")).toBe(11);
    });

    it("handles case insensitivity", () => {
      expect(controller.parseModifiers("SHIFT")).toBe(8);
      expect(controller.parseModifiers("Ctrl")).toBe(2);
    });

    it("handles aliases for ctrl", () => {
      expect(controller.parseModifiers("control")).toBe(2);
    });

    it("handles aliases for meta", () => {
      expect(controller.parseModifiers("cmd")).toBe(4);
      expect(controller.parseModifiers("command")).toBe(4);
      expect(controller.parseModifiers("win")).toBe(4);
      expect(controller.parseModifiers("windows")).toBe(4);
    });

    it("ignores unknown modifiers", () => {
      expect(controller.parseModifiers("unknown")).toBe(0);
      expect(controller.parseModifiers("ctrl+unknown")).toBe(2);
    });
  });

  describe("getConsoleMessages", () => {
    let controller: CDPController;
    const tabId = 123;

    beforeEach(() => {
      controller = new CDPController();
      // Clear console messages returns empty array for unknown tab
    });

    it("returns empty array for tab with no messages", () => {
      const messages = controller.getConsoleMessages(tabId);
      expect(messages).toStrictEqual([]);
    });

    it("returns empty array after clearing messages", () => {
      controller.clearConsoleMessages(tabId);
      const messages = controller.getConsoleMessages(tabId);
      expect(messages).toStrictEqual([]);
    });
  });

  describe("getNetworkRequests", () => {
    let controller: CDPController;
    const tabId = 456;

    beforeEach(() => {
      controller = new CDPController();
    });

    it("returns empty array for tab with no requests", () => {
      const requests = controller.getNetworkRequests(tabId);
      expect(requests).toStrictEqual([]);
    });

    it("returns empty array after clearing requests", () => {
      controller.clearNetworkRequests(tabId);
      const requests = controller.getNetworkRequests(tabId);
      expect(requests).toStrictEqual([]);
    });
  });

  describe("getDialogInfo", () => {
    let controller: CDPController;
    const tabId = 789;

    beforeEach(() => {
      controller = new CDPController();
    });

    it("returns null when no dialog is pending", () => {
      const dialog = controller.getDialogInfo(tabId);
      expect(dialog).toBeNull();
    });
  });

  describe("attach", () => {
    let controller: CDPController;
    const tabId = 100;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("attaches debugger to tab", async () => {
      await controller.attach(tabId);

      expect(mockChrome.debugger.attach).toHaveBeenCalledWith({ tabId }, "1.3");
    });

    it("enables Page domain after attaching", async () => {
      await controller.attach(tabId);

      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Page.enable",
        undefined,
      );
    });

    it("does not attach twice to same tab", async () => {
      await controller.attach(tabId);
      await controller.attach(tabId);

      expect(mockChrome.debugger.attach).toHaveBeenCalledTimes(1);
    });

    it("reports debugger_busy instead of assuming ownership of an existing attachment", async () => {
      mockChrome.debugger.attach.mockRejectedValue(
        new Error("Another debugger is already attached to the tab"),
      );

      await expect(controller.attach(tabId)).rejects.toMatchObject({
        code: "debugger_busy",
      });
    });

    it("throws descriptive error for restricted pages", async () => {
      mockChrome.debugger.attach.mockRejectedValue(new Error("Cannot access a chrome:// URL"));

      let error: Error | undefined;
      try {
        await controller.attach(tabId);
      } catch (e) {
        error = e as Error;
      }

      expect(error).toBeDefined();
      expect(error?.message).toContain("Cannot control");
    });

    it("names the restricted page and keeps Chrome's reason", async () => {
      mockChrome.debugger.attach.mockRejectedValue(new Error("Cannot access a chrome:// URL"));
      mockChrome.tabs.get.mockResolvedValue({ id: tabId, url: "chrome://version/" });

      await expect(controller.attach(tabId)).rejects.toMatchObject({
        code: "restricted_target",
        message:
          "Cannot control chrome://version/: Chrome doesn't let extensions automate chrome:// pages, other extensions' pages (such as an ad blocker's \"blocked\" page) or the Web Store. Go to a web page first (surf go <url>) and retry.",
        details: { tabId, url: "chrome://version/", chromeError: "Cannot access a chrome:// URL" },
      });
    });

    it("blames another extension's frame on a web page Chrome refuses", async () => {
      const chromeError = "Cannot access a chrome-extension:// URL of different extension";
      mockChrome.debugger.attach.mockRejectedValue(new Error(chromeError));
      mockChrome.tabs.get.mockResolvedValue({ id: tabId, url: "https://books.toscrape.com/" });

      await expect(controller.attach(tabId)).rejects.toMatchObject({
        code: "restricted_target",
        message:
          "Cannot control this page: another extension has put a frame in it (a password manager, ad blocker or similar), and Chrome then blocks Surf's debugger for the whole tab. read still works, and so do click and type on a ref or selector; for hook or a debugger screenshot, turn that extension off for this site and retry.",
        details: {
          tabId,
          url: "https://books.toscrape.com/",
          chromeError,
          reason: "foreign_extension_frame",
        },
      });
    });

    it("treats another extension's own page as restricted, not as a frame in a web page", async () => {
      mockChrome.debugger.attach.mockRejectedValue(
        new Error("Cannot access a chrome-extension:// URL of different extension"),
      );
      mockChrome.tabs.get.mockResolvedValue({
        id: tabId,
        url: "chrome-extension://abc/blocked.html",
      });

      const error = await controller.attach(tabId).catch((e) => e);
      expect(error.message).toMatch(/^Cannot control chrome-extension:\/\/abc\/blocked\.html: /);
      expect(error.details).not.toHaveProperty("reason");
    });

    it("throws descriptive error when attach fails", async () => {
      mockChrome.debugger.attach.mockRejectedValue(new Error("Some other error"));

      let error: Error | undefined;
      try {
        await controller.attach(tabId);
      } catch (e) {
        error = e as Error;
      }

      expect(error).toBeDefined();
      expect(error?.message).toBe("Failed to attach debugger: Some other error");
    });
  });

  describe("detach", () => {
    let controller: CDPController;
    const tabId = 200;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.detach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("detaches debugger from attached tab", async () => {
      await controller.attach(tabId);
      await controller.detach(tabId);

      expect(mockChrome.debugger.detach).toHaveBeenCalledWith({ tabId });
    });

    it("does nothing for tab that was never attached", async () => {
      await controller.detach(tabId);

      expect(mockChrome.debugger.detach).not.toHaveBeenCalled();
    });

    it("clears tab data after detaching", async () => {
      await controller.attach(tabId);
      await controller.detach(tabId);

      // After detach, getConsoleMessages returns empty
      expect(controller.getConsoleMessages(tabId)).toStrictEqual([]);
      expect(controller.getNetworkRequests(tabId)).toStrictEqual([]);
    });
  });

  describe("detachAll", () => {
    let controller: CDPController;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.detach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("detaches all attached tabs", async () => {
      await controller.attach(301);
      await controller.attach(302);
      await controller.attach(303);

      await controller.detachAll();

      expect(mockChrome.debugger.detach).toHaveBeenCalledTimes(3);
    });
  });

  describe("emulateNetwork", () => {
    let controller: CDPController;
    const tabId = 400;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("returns error for unknown preset", async () => {
      const result = await controller.emulateNetwork(tabId, "unknown-preset");

      expect(result.success).toBe(false);
      expect(result.error).toContain("Unknown preset");
    });

    it("applies offline preset", async () => {
      const result = await controller.emulateNetwork(tabId, "offline");

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Network.emulateNetworkConditions",
        { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
      );
    });

    it("applies slow-3g preset", async () => {
      const result = await controller.emulateNetwork(tabId, "slow-3g");

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Network.emulateNetworkConditions",
        { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 50000 },
      );
    });

    it("applies reset preset", async () => {
      const result = await controller.emulateNetwork(tabId, "reset");

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Network.emulateNetworkConditions",
        { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
      );
    });
  });

  describe("emulateCPU", () => {
    let controller: CDPController;
    const tabId = 500;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("returns error for rate less than 1", async () => {
      const result = await controller.emulateCPU(tabId, 0.5);

      expect(result.success).toBe(false);
      expect(result.error).toContain("rate must be >= 1");
    });

    it("applies cpu throttling rate", async () => {
      const result = await controller.emulateCPU(tabId, 4);

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Emulation.setCPUThrottlingRate",
        { rate: 4 },
      );
    });
  });

  describe("emulateGeolocation", () => {
    let controller: CDPController;
    const tabId = 600;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("sets geolocation with default accuracy", async () => {
      const result = await controller.emulateGeolocation(tabId, 37.7749, -122.4194);

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Emulation.setGeolocationOverride",
        { latitude: 37.7749, longitude: -122.4194, accuracy: 100 },
      );
    });

    it("sets geolocation with custom accuracy", async () => {
      const result = await controller.emulateGeolocation(tabId, 51.5074, -0.1278, 50);

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Emulation.setGeolocationOverride",
        { latitude: 51.5074, longitude: -0.1278, accuracy: 50 },
      );
    });
  });

  describe("clearGeolocation", () => {
    let controller: CDPController;
    const tabId = 700;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("clears geolocation override", async () => {
      const result = await controller.clearGeolocation(tabId);

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Emulation.clearGeolocationOverride",
        undefined,
      );
    });
  });

  describe("getViewportSize", () => {
    let controller: CDPController;
    const tabId = 800;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
    });

    it("returns viewport dimensions from visualViewport", async () => {
      mockChrome.debugger.sendCommand.mockResolvedValue({
        visualViewport: { clientWidth: 1280, clientHeight: 720 },
      });

      const result = await controller.getViewportSize(tabId);

      expect(result).toStrictEqual({ width: 1280, height: 720 });
    });

    it("falls back to layoutViewport", async () => {
      mockChrome.debugger.sendCommand.mockResolvedValue({
        layoutViewport: { clientWidth: 1024, clientHeight: 768 },
      });

      const result = await controller.getViewportSize(tabId);

      expect(result).toStrictEqual({ width: 1024, height: 768 });
    });

    it("rounds dimensions to integers", async () => {
      mockChrome.debugger.sendCommand.mockResolvedValue({
        visualViewport: { clientWidth: 1280.5, clientHeight: 720.7 },
      });

      const result = await controller.getViewportSize(tabId);

      expect(result).toStrictEqual({ width: 1281, height: 721 });
    });
  });

  describe("captureScreenshot", () => {
    let controller: CDPController;
    const tabId = 900;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
    });

    it("captures screenshot and returns base64 with dimensions", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable from attach
        .mockResolvedValueOnce({ data: "base64imagedata" }) // captureScreenshot
        .mockResolvedValueOnce({
          visualViewport: { clientWidth: 1920, clientHeight: 1080 },
        }); // getLayoutMetrics

      const result = await controller.captureScreenshot(tabId);

      expect(result.base64).toBe("base64imagedata");
      expect(result.width).toBe(1920);
      expect(result.height).toBe(1080);
    });

    it("calls Page.captureScreenshot with png format", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({ data: "base64" })
        .mockResolvedValueOnce({
          visualViewport: { clientWidth: 800, clientHeight: 600 },
        });

      await controller.captureScreenshot(tabId);

      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Page.captureScreenshot",
        { format: "png", captureBeyondViewport: false },
      );
    });

    it("rejects when Page.captureScreenshot never settles", async () => {
      vi.useFakeTimers();
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockReturnValueOnce(
          new Promise(() => {
            /* intentionally pending */
          }),
        ); // captureScreenshot

      const capture = controller.captureScreenshot(tabId);
      const rejection = expect(capture).rejects.toMatchObject({
        code: "screenshot_timeout",
        message: "Screenshot capture timed out after 5000ms",
      });
      await vi.advanceTimersByTimeAsync(5000);

      await rejection;
    });

    it("rejects when viewport lookup never settles", async () => {
      vi.useFakeTimers();
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ data: "base64" })
        .mockReturnValueOnce(new Promise(() => undefined));

      const capture = controller.captureScreenshot(tabId);
      const rejection = expect(capture).rejects.toMatchObject({ code: "screenshot_timeout" });
      await vi.advanceTimersByTimeAsync(5000);
      await rejection;
    });
  });

  describe("captureRegion", () => {
    let controller: CDPController;
    const tabId = 1000;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({ data: "regiondata" }); // captureScreenshot
    });

    it("captures region with clip parameters", async () => {
      const result = await controller.captureRegion(tabId, 100, 200, 300, 400);

      expect(result.base64).toBe("regiondata");
      expect(result.width).toBe(300);
      expect(result.height).toBe(400);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Page.captureScreenshot",
        { format: "png", clip: { x: 100, y: 200, width: 300, height: 400, scale: 1 } },
      );
    });
  });

  describe("hover", () => {
    let controller: CDPController;
    const tabId = 1100;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("dispatches mouseMoved event", async () => {
      await controller.hover(tabId, 150, 250);

      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Input.dispatchMouseEvent",
        expect.objectContaining({
          type: "mouseMoved",
          x: 150,
          y: 250,
          button: "none",
        }),
      );
    });
  });

  describe("scroll", () => {
    let controller: CDPController;
    const tabId = 1200;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("dispatches mouseWheel event with deltas", async () => {
      await controller.scroll(tabId, 100, 200, 0, 300);

      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Input.dispatchMouseEvent",
        expect.objectContaining({
          type: "mouseWheel",
          x: 100,
          y: 200,
          deltaX: 0,
          deltaY: 300,
        }),
      );
    });
  });

  describe("evaluateScript", () => {
    let controller: CDPController;
    const tabId = 1300;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
    });

    it("evaluates expression and returns result", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({}) // Runtime.enable
        .mockResolvedValueOnce({
          result: { value: 42, type: "number" },
        });

      const result = await controller.evaluateScript(tabId, "21 + 21");

      expect(result.result?.value).toBe(42);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Runtime.evaluate",
        expect.objectContaining({
          expression: "21 + 21",
          returnByValue: true,
          awaitPromise: true,
        }),
      );
    });

    it("returns exception details on error", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({}) // Runtime.enable
        .mockResolvedValueOnce({
          exceptionDetails: { text: "ReferenceError: x is not defined" },
        });

      const result = await controller.evaluateScript(tabId, "x");

      expect(result.exceptionDetails?.text).toBe("ReferenceError: x is not defined");
    });
  });

  describe("sendCommand", () => {
    let controller: CDPController;
    const tabId = 1400;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({ result: "test" });
    });

    it("sends arbitrary CDP command", async () => {
      const result = await controller.sendCommand(tabId, "DOM.getDocument", { depth: 1 });

      expect(result).toStrictEqual({ result: "test" });
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith({ tabId }, "DOM.getDocument", {
        depth: 1,
      });
    });
  });

  describe("click", () => {
    let controller: CDPController;
    const tabId = 1500;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("dispatches mouse move, press, and release events", async () => {
      await controller.click(tabId, 100, 200);

      const calls = mockChrome.debugger.sendCommand.mock.calls.filter(
        (call) => call[1] === "Input.dispatchMouseEvent",
      );

      // Should have: mouseMoved, mousePressed, mouseReleased
      expect(calls.length).toBeGreaterThanOrEqual(3);

      // Check mouseMoved
      const moveCall = calls.find((c) => c[2].type === "mouseMoved");
      expect(moveCall).toBeDefined();
      expect(moveCall?.[2].x).toBe(100);
      expect(moveCall?.[2].y).toBe(200);

      // Check mousePressed
      const pressCall = calls.find((c) => c[2].type === "mousePressed");
      expect(pressCall).toBeDefined();
      expect(pressCall?.[2].button).toBe("left");

      // Check mouseReleased
      const releaseCall = calls.find((c) => c[2].type === "mouseReleased");
      expect(releaseCall).toBeDefined();
    });

    it("uses specified button", async () => {
      await controller.click(tabId, 50, 50, "right");

      const pressCall = mockChrome.debugger.sendCommand.mock.calls.find(
        (call) => call[1] === "Input.dispatchMouseEvent" && call[2].type === "mousePressed",
      );

      expect(pressCall?.[2].button).toBe("right");
    });
  });

  describe("rightClick", () => {
    let controller: CDPController;
    const tabId = 1600;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("clicks with right button", async () => {
      await controller.rightClick(tabId, 100, 200);

      const pressCall = mockChrome.debugger.sendCommand.mock.calls.find(
        (call) => call[1] === "Input.dispatchMouseEvent" && call[2].type === "mousePressed",
      );

      expect(pressCall?.[2].button).toBe("right");
    });
  });

  describe("doubleClick", () => {
    let controller: CDPController;
    const tabId = 1700;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("clicks twice with clickCount 2", async () => {
      await controller.doubleClick(tabId, 100, 200);

      const pressCalls = mockChrome.debugger.sendCommand.mock.calls.filter(
        (call) => call[1] === "Input.dispatchMouseEvent" && call[2].type === "mousePressed",
      );

      // Should have 2 press events for double click
      expect(pressCalls.length).toBe(2);
      expect(pressCalls[1]?.[2].clickCount).toBe(2);
    });
  });

  describe("pressKey", () => {
    let controller: CDPController;
    const tabId = 1800;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("dispatches keyDown and keyUp events for Enter", async () => {
      await controller.pressKey(tabId, "Enter");

      const calls = mockChrome.debugger.sendCommand.mock.calls.filter(
        (call) => call[1] === "Input.dispatchKeyEvent",
      );

      expect(calls.length).toBe(2);

      const keyDown = calls.find((c) => c[2].type === "keyDown");
      expect(keyDown?.[2].key).toBe("Enter");
      expect(keyDown?.[2].code).toBe("Enter");

      const keyUp = calls.find((c) => c[2].type === "keyUp");
      expect(keyUp?.[2].key).toBe("Enter");
    });

    it("dispatches events for regular character", async () => {
      await controller.pressKey(tabId, "a");

      const keyDown = mockChrome.debugger.sendCommand.mock.calls.find(
        (call) => call[1] === "Input.dispatchKeyEvent" && call[2].type === "keyDown",
      );

      expect(keyDown?.[2].key).toBe("a");
      expect(keyDown?.[2].code).toBe("KeyA");
      expect(keyDown?.[2].text).toBe("a");
    });

    it("presses the period key rather than Delete for '.'", async () => {
      await controller.pressKey(tabId, ".");

      const keyDown = mockChrome.debugger.sendCommand.mock.calls.find(
        (call) => call[1] === "Input.dispatchKeyEvent" && call[2].type === "keyDown",
      );

      expect(keyDown?.[2].code).toBe("Period");
      expect(keyDown?.[2].windowsVirtualKeyCode).toBe(190);
      expect(keyDown?.[2].text).toBe(".");
    });

    it("throws error for unknown key", async () => {
      let error: Error | undefined;
      try {
        await controller.pressKey(tabId, "UnknownSpecialKey");
      } catch (e) {
        error = e as Error;
      }

      expect(error).toBeDefined();
      expect(error?.message).toContain("Unknown key");
    });
  });

  describe("pressKeyChord", () => {
    let controller: CDPController;
    const tabId = 1900;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("parses and applies modifiers for ctrl+a", async () => {
      await controller.pressKeyChord(tabId, "ctrl+a");

      const keyDown = mockChrome.debugger.sendCommand.mock.calls.find(
        (call) => call[1] === "Input.dispatchKeyEvent" && call[2].type === "keyDown",
      );

      expect(keyDown?.[2].key).toBe("a");
      expect(keyDown?.[2].modifiers).toBe(2); // ctrl = 2
    });

    it("handles multiple modifiers", async () => {
      await controller.pressKeyChord(tabId, "ctrl+shift+a");

      const keyDown = mockChrome.debugger.sendCommand.mock.calls.find(
        (call) => call[1] === "Input.dispatchKeyEvent" && call[2].type === "keyDown",
      );

      expect(keyDown?.[2].modifiers).toBe(10); // ctrl=2 + shift=8
    });
  });

  describe("drag", () => {
    let controller: CDPController;
    const tabId = 2000;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("performs drag from start to end coordinates", async () => {
      await controller.drag(tabId, 100, 100, 200, 200);

      const calls = mockChrome.debugger.sendCommand.mock.calls.filter(
        (call) => call[1] === "Input.dispatchMouseEvent",
      );

      // Should have: initial move, press, move to end, release
      expect(calls.length).toBeGreaterThanOrEqual(4);

      // Check press at start
      const pressCall = calls.find((c) => c[2].type === "mousePressed");
      expect(pressCall?.[2].x).toBe(100);
      expect(pressCall?.[2].y).toBe(100);

      // Check release at end
      const releaseCall = calls.find((c) => c[2].type === "mouseReleased");
      expect(releaseCall?.[2].x).toBe(200);
      expect(releaseCall?.[2].y).toBe(200);
    });
  });

  describe("subscribeToConsole", () => {
    let controller: CDPController;
    const tabId = 2100;

    beforeEach(() => {
      controller = new CDPController();
    });

    it("registers callback for stream", () => {
      const callback = vi.fn();
      controller.subscribeToConsole(tabId, 1, callback);

      // No error means success - callback is stored internally
      expect(callback).not.toHaveBeenCalled();
    });
  });

  describe("unsubscribeFromConsole", () => {
    let controller: CDPController;
    const tabId = 2200;

    beforeEach(() => {
      controller = new CDPController();
    });

    it("removes callback without error", () => {
      const callback = vi.fn();
      controller.subscribeToConsole(tabId, 1, callback);
      controller.unsubscribeFromConsole(tabId, 1);

      // No error means success
      expect(true).toBe(true);
    });

    it("handles unsubscribe for non-existent stream", () => {
      // Should not throw
      controller.unsubscribeFromConsole(tabId, 999);
      expect(true).toBe(true);
    });
  });

  describe("subscribeToNetwork", () => {
    let controller: CDPController;
    const tabId = 2300;

    beforeEach(() => {
      controller = new CDPController();
    });

    it("registers callback for stream", () => {
      const callback = vi.fn();
      controller.subscribeToNetwork(tabId, 1, callback);

      expect(callback).not.toHaveBeenCalled();
    });
  });

  describe("screencast", () => {
    it("ACKs frames and forwards JPEG data to subscribers", async () => {
      const controller = new CDPController();
      const frame = vi.fn();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});

      await controller.attach(3100);
      controller.subscribeToScreencast(3100, "video-1", frame);
      await (
        controller as unknown as {
          handleCDPEvent: (tabId: number, method: string, params: unknown) => Promise<void>;
        }
      ).handleCDPEvent(3100, "Page.screencastFrame", {
        data: "jpeg-base64",
        metadata: { deviceWidth: 800 },
        sessionId: 9,
      });

      expect(mockChrome.debugger.sendCommand).toHaveBeenLastCalledWith(
        { tabId: 3100 },
        "Page.screencastFrameAck",
        { sessionId: 9 },
      );
      expect(frame).toHaveBeenCalledWith({
        data: "jpeg-base64",
        metadata: { deviceWidth: 800 },
        sessionId: 9,
      });
    });

    it("reports a frame ACK failure without forwarding the frame", async () => {
      const controller = new CDPController();
      const frame = vi.fn();
      const onError = vi.fn();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error("screencast ACK failed"));

      await controller.attach(3101);
      controller.subscribeToScreencast(3101, "video-1", frame, onError);
      await (
        controller as unknown as {
          handleCDPEvent: (tabId: number, method: string, params: unknown) => Promise<void>;
        }
      ).handleCDPEvent(3101, "Page.screencastFrame", {
        data: "jpeg-base64",
        sessionId: 10,
      });

      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: "screencast ACK failed" }),
      );
      expect(frame).not.toHaveBeenCalled();
    });
  });

  describe("unsubscribeFromNetwork", () => {
    let controller: CDPController;
    const tabId = 2400;

    beforeEach(() => {
      controller = new CDPController();
    });

    it("removes callback without error", () => {
      const callback = vi.fn();
      controller.subscribeToNetwork(tabId, 1, callback);
      controller.unsubscribeFromNetwork(tabId, 1);

      expect(true).toBe(true);
    });
  });

  describe("enableConsoleTracking", () => {
    let controller: CDPController;
    const tabId = 2500;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("enables Runtime domain", async () => {
      await controller.enableConsoleTracking(tabId);

      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Runtime.enable",
        undefined,
      );
    });
  });

  describe("enableNetworkTracking", () => {
    let controller: CDPController;
    const tabId = 2600;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("enables Network domain with maxPostDataSize", async () => {
      await controller.enableNetworkTracking(tabId);

      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith({ tabId }, "Network.enable", {
        maxPostDataSize: 65536,
      });
    });

    it("captures response bodies at loadingFinished and respects disabled mode", async () => {
      mockChrome.debugger.sendCommand.mockImplementation(
        async (_target: unknown, method: string) =>
          method === "Network.getResponseBody"
            ? { body: '{"items":[1]}', base64Encoded: false }
            : {},
      );
      await controller.enableNetworkTracking(tabId, {
        bodyMode: "text",
        perBodyBytes: 1024,
        totalBytes: 2048,
      });
      const dispatch = (method: string, params: Record<string, unknown>) =>
        (
          controller as unknown as {
            handleCDPEvent: (tab: number, event: string, value: unknown) => Promise<void> | void;
          }
        ).handleCDPEvent(tabId, method, params);
      const emitRequest = async (requestId: string, encodedDataLength: number) => {
        await dispatch("Network.requestWillBeSent", {
          requestId,
          timestamp: 1,
          request: { url: `https://example.test/${requestId}`, method: "GET", headers: {} },
        });
        await dispatch("Network.responseReceived", {
          requestId,
          timestamp: 1.01,
          response: {
            status: 200,
            statusText: "OK",
            mimeType: "application/json",
            headers: { "content-type": "application/json" },
          },
        });
        await dispatch("Network.loadingFinished", {
          requestId,
          timestamp: 1.02,
          encodedDataLength,
        });
      };

      await emitRequest("req-1", 13);
      expect(controller.getNetworkEntries(tabId)[0]).toMatchObject({
        responseBody: '{"items":[1]}',
        bodyCapture: { mode: "text", complete: true, capturedBytes: 13 },
      });

      await emitRequest("req-big", 2000);
      expect(controller.getNetworkEntries(tabId)[1].bodyCapture).toEqual({
        mode: "text",
        complete: false,
        reason: "per-body-cap",
        sizeBytes: 2000,
        limitBytes: 1024,
      });

      controller.clearNetworkRequests(tabId);
      await controller.enableNetworkTracking(tabId, { bodyMode: "none" });
      await emitRequest("req-2", 10);
      expect(controller.getNetworkEntries(tabId)[0].bodyCapture).toEqual({
        mode: "none",
        complete: false,
        reason: "disabled",
      });
    });

    it("stamps entries with wall-clock epoch ms, not Chrome's monotonic clock", async () => {
      await controller.enableNetworkTracking(tabId);
      // CDP `timestamp` is monotonic seconds since boot; `wallTime` is epoch seconds.
      await cdpEvent(controller, tabId, "Network.requestWillBeSent", {
        requestId: "req-wall",
        timestamp: 1_160_000.5,
        wallTime: 1_794_000_000.25,
        request: { url: "https://example.test/wall", method: "GET", headers: {} },
      });
      await cdpEvent(controller, tabId, "Network.loadingFinished", {
        requestId: "req-wall",
        timestamp: 1_160_000.75,
        encodedDataLength: 0,
      });
      const [entry] = controller.getNetworkEntries(tabId, { includeStatic: true });
      expect(entry.ts).toBe(1_794_000_000_250);
      expect(entry.duration).toBe(250);
      expect(controller.getNetworkRequests(tabId)[0]).toMatchObject({
        id: entry.id,
        timestamp: 1_794_000_000_250,
      });
    });

    it("keeps a received status when the load then fails, and notes the failure", async () => {
      await controller.enableNetworkTracking(tabId);
      const send = (requestId: string) =>
        cdpEvent(controller, tabId, "Network.requestWillBeSent", {
          requestId,
          timestamp: 1,
          type: "Document",
          request: { url: `https://example.test/${requestId}`, method: "GET", headers: {} },
        });
      // An empty 404 page: Chrome answers it, then fails the navigation.
      await send("req-404");
      await cdpEvent(controller, tabId, "Network.responseReceived", {
        requestId: "req-404",
        timestamp: 1.01,
        response: { status: 404, statusText: "Not Found", mimeType: "text/html", headers: {} },
      });
      await cdpEvent(controller, tabId, "Network.loadingFailed", {
        requestId: "req-404",
        timestamp: 1.02,
        errorText: "net::ERR_HTTP_RESPONSE_CODE_FAILURE",
      });
      // No answer at all.
      await send("req-dns");
      await cdpEvent(controller, tabId, "Network.loadingFailed", {
        requestId: "req-dns",
        timestamp: 1.02,
        errorText: "net::ERR_NAME_NOT_RESOLVED",
      });
      const entries = controller.getNetworkEntries(tabId, { includeStatic: true });
      expect(entries.find((entry) => entry.url.endsWith("req-404"))).toMatchObject({
        status: 404,
        flags: ["failed"],
        errorText: "net::ERR_HTTP_RESPONSE_CODE_FAILURE",
      });
      expect(entries.find((entry) => entry.url.endsWith("req-dns"))).toMatchObject({
        status: 0,
        flags: ["failed"],
        errorText: "net::ERR_NAME_NOT_RESOLVED",
      });
      expect(controller.getNetworkRequests(tabId).map((request) => request.status)).toEqual([
        404, 0,
      ]);
    });
  });

  describe("network capture interruptions", () => {
    const tabId = 2650;
    let controller: CDPController;
    const request = (index: number) =>
      cdpEvent(controller, tabId, "Network.requestWillBeSent", {
        requestId: `req-${index}`,
        timestamp: index,
        wallTime: 1_794_000_000 + index,
        request: { url: `https://example.test/${index}`, method: "POST", headers: {} },
      });

    beforeEach(async () => {
      // Each controller registers its debugger listeners once; let this one register them.
      (
        CDPController as unknown as { debuggerListenerRegistered: boolean }
      ).debuggerListenerRegistered = false;
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
      await controller.enableNetworkTracking(tabId, { bodyMode: "none" });
    });

    it("notes when a detach stops capture, keeps what it captured, and resumes on the next attach", async () => {
      await request(0);
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-14T10:00:00Z"));
      mockChrome.debugger.onDetach.addListener.mock.calls.at(-1)?.[0]({ tabId }, "target_closed");
      const interruption = { reason: "target_closed", at: Date.parse("2026-11-14T10:00:00Z") };
      expect(controller.getNetworkCaptureStatus(tabId)).toEqual({
        active: false,
        interruptions: [interruption],
        dropped: 0,
      });

      // The next command attaches again (Chrome closed the target, so it checks Chrome still
      // allows it) and reports the detach once; the one after runs.
      mockChrome.debugger.sendCommand.mockClear();
      vi.setSystemTime(new Date("2026-11-14T10:00:05Z"));
      await expect(controller.sendCommand(tabId, "Runtime.evaluate")).rejects.toMatchObject({
        code: "debugger_detached",
      });
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith({ tabId }, "Network.enable", {
        maxPostDataSize: 65536,
      });
      await controller.sendCommand(tabId, "Runtime.evaluate");
      expect(controller.getNetworkCaptureStatus(tabId)).toEqual({
        active: true,
        interruptions: [{ ...interruption, resumedAt: Date.parse("2026-11-14T10:00:05Z") }],
        dropped: 0,
      });
      expect(controller.getNetworkEntries(tabId, { includeStatic: true })).toHaveLength(1);
      controller.clearNetworkRequests(tabId);
      expect(controller.getNetworkCaptureStatus(tabId).interruptions).toEqual([]);
    });

    it("keeps the Cancel notice when the debugger detaches during Page.enable on resume", async () => {
      const detach = mockChrome.debugger.onDetach.addListener.mock.calls.at(-1)?.[0];
      detach({ tabId }, "target_closed");
      mockChrome.debugger.attach.mockClear();
      mockChrome.debugger.sendCommand.mockClear().mockImplementationOnce(async () => {
        detach({ tabId }, "canceled_by_user");
        throw new Error("Debugger is not attached");
      });

      await controller.resumeNetworkCapture(tabId);
      expect(controller.getNetworkCaptureStatus(tabId).active).toBe(false);
      expect(controller.getNetworkCaptureStatus(tabId).interruptions[0].resumedAt).toBeUndefined();
      await controller.resumeNetworkCapture(tabId);
      expect(mockChrome.debugger.attach).toHaveBeenCalledTimes(1);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledTimes(1);
      await expect(controller.sendCommand(tabId, "Runtime.evaluate")).rejects.toMatchObject({
        code: "debugger_detached",
        details: { reason: "canceled_by_user" },
      });
    });

    it("ignores a late Network.enable reply after Cancel", async () => {
      const detach = mockChrome.debugger.onDetach.addListener.mock.calls.at(-1)?.[0];
      detach({ tabId }, "target_closed");
      mockChrome.debugger.sendCommand.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
        detach({ tabId }, "canceled_by_user");
        return {};
      });

      await controller.resumeNetworkCapture(tabId);
      expect(controller.getNetworkCaptureStatus(tabId).active).toBe(false);
      expect(controller.getNetworkCaptureStatus(tabId).interruptions[0].resumedAt).toBeUndefined();
      expect(controller.isAttached(tabId)).toBe(false);

      // Consuming the one-shot notice must not allow navigation to resume capture.
      await expect(controller.sendCommand(tabId, "Runtime.evaluate")).rejects.toMatchObject({
        code: "debugger_detached",
        details: { reason: "canceled_by_user" },
      });
      mockChrome.debugger.attach.mockClear();
      await controller.resumeNetworkCapture(tabId);
      expect(mockChrome.debugger.attach).not.toHaveBeenCalled();
      expect(controller.getNetworkCaptureStatus(tabId).interruptions.at(-1)?.reason).toBe(
        "canceled_by_user",
      );
    });

    it("keeps explicit capture settings after a failed resume", async () => {
      await controller.enableNetworkTracking(tabId, { bodyMode: "all" });
      mockChrome.debugger.onDetach.addListener.mock.calls.at(-1)?.[0]({ tabId }, "target_closed");
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error("Network is unavailable"));

      await controller.resumeNetworkCapture(tabId);
      controller.clearNetworkRequests(tabId, { restart: true });
      await controller.enableNetworkTracking(tabId, {
        bodyMode: "none",
        perBodyBytes: 0,
        totalBytes: 0,
      });
      mockChrome.debugger.sendCommand.mockClear();
      await controller.resumeNetworkCapture(tabId);
      await request(0);
      expect(controller.getNetworkEntries(tabId, { includeStatic: true })[0].bodyCapture.mode).toBe(
        "none",
      );
      expect(mockChrome.debugger.sendCommand).not.toHaveBeenCalled();
    });

    it("only marks interrupted capture resumed once Network.enable succeeds", async () => {
      mockChrome.debugger.onDetach.addListener.mock.calls.at(-1)?.[0]({ tabId }, "target_closed");
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error("Network is unavailable"));

      await controller.resumeNetworkCapture(tabId);
      expect(controller.getNetworkCaptureStatus(tabId).active).toBe(false);
      expect(controller.getNetworkCaptureStatus(tabId).interruptions[0].resumedAt).toBeUndefined();
      await controller.resumeNetworkCapture(tabId);
      expect(controller.getNetworkCaptureStatus(tabId).active).toBe(true);
      expect(controller.getNetworkCaptureStatus(tabId).interruptions[0].resumedAt).toBeDefined();
    });

    it("reports why Chrome won't let the debugger back on after it closed the target", async () => {
      // Another extension's frame appeared in the page: Chrome detaches, then refuses the attach.
      mockChrome.debugger.onDetach.addListener.mock.calls.at(-1)?.[0]({ tabId }, "target_closed");
      mockChrome.debugger.attach.mockRejectedValue(
        new Error("Cannot access a chrome-extension:// URL of different extension"),
      );
      mockChrome.tabs.get.mockResolvedValue({ id: tabId, url: "https://books.toscrape.com/" });

      await expect(controller.sendCommand(tabId, "Runtime.evaluate")).rejects.toMatchObject({
        code: "restricted_target",
        details: { reason: "foreign_extension_frame" },
      });
    });

    it("lets go of the debugger when Chrome refuses its commands for another extension's frame", async () => {
      // The frame appeared after the attach, and Chrome refuses commands without a detach event.
      const chromeError = "Cannot access a chrome-extension:// URL of different extension";
      mockChrome.debugger.sendCommand.mockRejectedValue(new Error(chromeError));
      mockChrome.debugger.detach.mockResolvedValue(undefined);
      mockChrome.tabs.get.mockResolvedValue({ id: tabId, url: "https://books.toscrape.com/" });

      await expect(controller.sendCommand(tabId, "Runtime.evaluate")).rejects.toMatchObject({
        code: "restricted_target",
        details: { reason: "foreign_extension_frame", chromeError },
      });
      expect(mockChrome.debugger.detach).toHaveBeenCalledWith({ tabId });
      expect(controller.isAttached(tabId)).toBe(false);
      expect(controller.getNetworkCaptureStatus(tabId)).toMatchObject({
        interruptions: [{ reason: "target_closed" }],
      });
      // Turning capture on says so too, instead of capturing nothing.
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      await expect(controller.enableNetworkTracking(tabId)).rejects.toMatchObject({
        code: "restricted_target",
      });
    });

    it("keeps a request that redirected as its own entry, with the redirect status", async () => {
      // Chrome sends the redirected request under the same requestId, with the redirect response.
      const onEvent = mockChrome.debugger.onEvent.addListener.mock.calls.at(-1)?.[0];
      onEvent({ tabId }, "Network.requestWillBeSent", {
        requestId: "cart",
        timestamp: 1,
        wallTime: 1_794_000_000,
        request: {
          url: "https://example.test/cart/add",
          method: "POST",
          headers: {},
          postData: "id=1",
        },
      });
      onEvent({ tabId }, "Network.requestWillBeSent", {
        requestId: "cart",
        timestamp: 2,
        wallTime: 1_794_000_001,
        redirectResponse: { status: 303, statusText: "See Other", headers: { location: "/cart" } },
        request: { url: "https://example.test/cart", method: "GET", headers: {} },
      });
      await controller.drainNetworkEvents(tabId);
      const entries = controller.getNetworkEntries(tabId, { includeStatic: true });
      expect(entries.map(({ method, url, status }) => ({ method, url, status }))).toEqual([
        { method: "POST", url: "https://example.test/cart/add", status: 303 },
        { method: "GET", url: "https://example.test/cart", status: undefined },
      ]);
      expect(new Set(entries.map((entry) => entry.id)).size).toBe(2);
    });

    it("frees what a detach kept once the tab itself is detached (closed)", async () => {
      await request(0);
      mockChrome.debugger.onDetach.addListener.mock.calls.at(-1)?.[0]({ tabId }, "target_closed");
      expect(controller.getNetworkEntries(tabId, { includeStatic: true })).toHaveLength(1);
      await controller.detach(tabId);
      expect(controller.getNetworkEntries(tabId, { includeStatic: true })).toEqual([]);
      expect(controller.getNetworkCaptureStatus(tabId)).toEqual({
        active: false,
        interruptions: [],
        dropped: 0,
      });
      mockChrome.debugger.attach.mockClear();
      await controller.resumeNetworkCapture(tabId);
      expect(mockChrome.debugger.attach).not.toHaveBeenCalled();
    });

    it("remembers a clear until capture starts again", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-14T10:00:00Z"));
      controller.clearNetworkRequests(tabId);
      expect(controller.getNetworkCaptureStatus(tabId).clearedAt).toBe(
        Date.parse("2026-11-14T10:00:00Z"),
      );
      controller.clearNetworkRequests(tabId, { restart: true });
      expect(controller.getNetworkCaptureStatus(tabId)).not.toHaveProperty("clearedAt");
    });

    it("counts the requests it drops to stay within its per-tab limit", async () => {
      for (let index = 0; index < 510; index++) {
        await request(index);
      }
      const { dropped } = controller.getNetworkCaptureStatus(tabId);
      expect(dropped).toBeGreaterThan(0);
      expect(controller.getNetworkEntries(tabId, { includeStatic: true }).length + dropped).toBe(
        510,
      );
      controller.clearNetworkRequests(tabId);
      expect(controller.getNetworkCaptureStatus(tabId).dropped).toBe(0);
    });
  });

  describe("handleDialog", () => {
    let controller: CDPController;
    const tabId = 2700;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("accepts dialog", async () => {
      await controller.attach(tabId);
      const result = await controller.handleDialog(tabId, true);

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Page.handleJavaScriptDialog",
        { accept: true, promptText: undefined },
      );
    });

    it("dismisses dialog", async () => {
      await controller.attach(tabId);
      const result = await controller.handleDialog(tabId, false);

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Page.handleJavaScriptDialog",
        { accept: false, promptText: undefined },
      );
    });

    it("accepts prompt with text", async () => {
      await controller.attach(tabId);
      const result = await controller.handleDialog(tabId, true, "user input");

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Page.handleJavaScriptDialog",
        { accept: true, promptText: "user input" },
      );
    });

    it("returns error on failure", async () => {
      await controller.attach(tabId);
      mockChrome.debugger.sendCommand.mockRejectedValueOnce(new Error("No dialog"));

      const result = await controller.handleDialog(tabId, true);

      expect(result.success).toBe(false);
      expect(result.error).toContain("No dialog");
    });
  });

  describe("getNetworkEntries", () => {
    let controller: CDPController;
    const tabId = 2800;

    beforeEach(() => {
      controller = new CDPController();
    });

    it("returns empty array for tab with no entries", () => {
      const entries = controller.getNetworkEntries(tabId);
      expect(entries).toStrictEqual([]);
    });
  });

  describe("waitForLoad", () => {
    let controller: CDPController;
    const tabId = 2900;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
    });

    it("returns success when page is complete", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({ result: { value: "complete" } }); // Runtime.evaluate

      const result = await controller.waitForLoad(tabId, 1000);

      expect(result.success).toBe(true);
      expect(result.readyState).toBe("complete");
    });

    it("returns error on timeout", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValue({ result: { value: "loading" } }); // Always loading

      const result = await controller.waitForLoad(tabId, 200);

      expect(result.success).toBe(false);
      expect(result.error).toContain("Timeout");
    });
  });

  describe("getFrames", () => {
    let controller: CDPController;
    const tabId = 3000;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
    });

    it("returns frame tree", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable from attach
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({
          frameTree: {
            frame: { id: "main", url: "https://example.com", name: "" },
            childFrames: [
              {
                frame: { id: "iframe1", url: "https://example.com/iframe", name: "myframe" },
              },
            ],
          },
        });

      const result = await controller.getFrames(tabId);

      expect(result.success).toBe(true);
      expect(result.frames).toHaveLength(2);
      expect(result.frames?.[0].frameId).toBe("main");
      expect(result.frames?.[1].frameId).toBe("iframe1");
      expect(result.frames?.[1].parentId).toBe("main");
    });
  });

  describe("getPerformanceMetrics", () => {
    let controller: CDPController;
    const tabId = 3100;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
    });

    it("returns performance metrics", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({}) // Performance.enable
        .mockResolvedValueOnce({
          metrics: [
            { name: "Timestamp", value: 1234.5 },
            { name: "Documents", value: 3 },
          ],
        }) // Performance.getMetrics
        .mockResolvedValueOnce({}); // Performance.disable

      const result = await controller.getPerformanceMetrics(tabId);

      expect(result.success).toBe(true);
      expect(result.metrics?.Timestamp).toBe(1234.5);
      expect(result.metrics?.Documents).toBe(3);
    });
  });

  describe("tripleClick", () => {
    let controller: CDPController;
    const tabId = 3200;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("clicks three times with clickCount 3", async () => {
      await controller.tripleClick(tabId, 100, 200);

      const pressCalls = mockChrome.debugger.sendCommand.mock.calls.filter(
        (call) => call[1] === "Input.dispatchMouseEvent" && call[2].type === "mousePressed",
      );

      expect(pressCalls.length).toBe(3);
      expect(pressCalls[2]?.[2].clickCount).toBe(3);
    });
  });

  describe("type", () => {
    let controller: CDPController;
    const tabId = 3300;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
      mockChrome.debugger.sendCommand.mockResolvedValue({});
    });

    it("types characters using key events", async () => {
      await controller.type(tabId, "ab");

      const keyCalls = mockChrome.debugger.sendCommand.mock.calls.filter(
        (call) => call[1] === "Input.dispatchKeyEvent",
      );

      // Each character has keyDown + keyUp
      expect(keyCalls.length).toBe(4);

      const aDown = keyCalls.find((c) => c[2].key === "a" && c[2].type === "keyDown");
      const bDown = keyCalls.find((c) => c[2].key === "b" && c[2].type === "keyDown");
      expect(aDown).toBeDefined();
      expect(bDown).toBeDefined();
    });

    it("handles newline as Enter key", async () => {
      await controller.type(tabId, "a\nb");

      const keyCalls = mockChrome.debugger.sendCommand.mock.calls.filter(
        (call) => call[1] === "Input.dispatchKeyEvent",
      );

      const enterDown = keyCalls.find((c) => c[2].key === "Enter" && c[2].type === "keyDown");
      expect(enterDown).toBeDefined();
    });

    it("handles tab as the Tab key", async () => {
      await controller.type(tabId, "user\tpass");

      const tabDown = mockChrome.debugger.sendCommand.mock.calls.find(
        (call) => call[1] === "Input.dispatchKeyEvent" && call[2].key === "Tab",
      );
      expect(tabDown?.[2].code).toBe("Tab");
      expect(tabDown?.[2].windowsVirtualKeyCode).toBe(9);
      const insertCalls = mockChrome.debugger.sendCommand.mock.calls.filter(
        (call) => call[1] === "Input.insertText",
      );
      expect(insertCalls).toEqual([]);
    });

    it("sends US key codes for punctuation and inserts other text", async () => {
      await controller.type(tabId, ".'(é😀");

      const keyDowns = mockChrome.debugger.sendCommand.mock.calls
        .filter((call) => call[1] === "Input.dispatchKeyEvent" && call[2].type === "keyDown")
        .map((call) => [
          call[2].text,
          call[2].code,
          call[2].windowsVirtualKeyCode,
          call[2].modifiers,
        ]);
      expect(keyDowns).toEqual([
        [".", "Period", 190, 0],
        ["'", "Quote", 222, 0],
        ["(", "Digit9", 57, 8],
      ]);

      const inserted = mockChrome.debugger.sendCommand.mock.calls
        .filter((call) => call[1] === "Input.insertText")
        .map((call) => call[2].text);
      expect(inserted).toEqual(["é", "😀"]);
    });
  });

  describe("getResponseBody", () => {
    let controller: CDPController;
    const tabId = 3400;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
    });

    it("returns response body", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({ body: '{"key":"value"}', base64Encoded: false });

      const result = await controller.getResponseBody(tabId, "req-123");

      expect(result.success).toBe(true);
      expect(result.body).toBe('{"key":"value"}');
      expect(result.base64Encoded).toBe(false);
    });

    it("returns error when body not available", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockRejectedValueOnce(new Error("No resource with given identifier"));

      const result = await controller.getResponseBody(tabId, "req-invalid");

      expect(result.success).toBe(false);
      expect(result.error).toContain("No resource");
    });
  });

  describe("getNetworkEntry", () => {
    let controller: CDPController;
    const tabId = 3500;

    beforeEach(() => {
      controller = new CDPController();
    });

    it("returns null for non-existent entry", () => {
      const entry = controller.getNetworkEntry(tabId, "nonexistent");
      expect(entry).toBeNull();
    });
  });

  describe("evaluateInFrame", () => {
    let controller: CDPController;
    const tabId = 3600;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
    });

    it("evaluates expression in isolated world", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({ executionContextId: 123 }) // createIsolatedWorld
        .mockResolvedValueOnce({ result: { value: '"test result"' } }); // Runtime.evaluate

      const result = await controller.evaluateInFrame(tabId, "frame-1", "return 'test'");

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Page.createIsolatedWorld",
        { frameId: "frame-1", worldName: "surf-isolated" },
      );
    });

    it("returns error on evaluation failure", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({ executionContextId: 123 })
        .mockResolvedValueOnce({
          exceptionDetails: { text: "SyntaxError" },
        });

      const result = await controller.evaluateInFrame(tabId, "frame-1", "invalid{{{");

      expect(result.success).toBe(false);
      expect(result.error).toContain("SyntaxError");
    });
  });

  describe("setFileInputBySelector", () => {
    let controller: CDPController;
    const tabId = 3700;

    beforeEach(() => {
      controller = new CDPController();
      mockChrome.debugger.attach.mockResolvedValue(undefined);
    });

    it("sets files on input element", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({}) // DOM.enable
        .mockResolvedValueOnce({ root: { nodeId: 1 } }) // getDocument
        .mockResolvedValueOnce({ nodeId: 42 }) // querySelector
        .mockResolvedValueOnce({}); // setFileInputFiles

      const result = await controller.setFileInputBySelector(tabId, "#upload", ["/path/to/file"]);

      expect(result.success).toBe(true);
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "DOM.setFileInputFiles",
        {
          nodeId: 42,
          files: ["/path/to/file"],
        },
      );
      expect(mockChrome.debugger.sendCommand).not.toHaveBeenCalledWith(
        { tabId },
        "Runtime.evaluate",
        expect.anything(),
      );
    });

    it("pierces open and nested shadow roots when DOM.querySelector misses and releases remote objects", async () => {
      const selector = `[data-pi-file-id="__pi_file_99"]`;
      const nestedInput = { id: "nested-shadow-file-input" };
      const innerShadowRoot = {
        querySelector: (sel: string) => (sel === selector ? nestedInput : null),
        querySelectorAll: () => [],
      };
      const outerShadowRoot = {
        querySelector: () => null,
        querySelectorAll: () => [{ shadowRoot: innerShadowRoot }, { shadowRoot: null }],
      };
      const fakeDoc = {
        querySelector: () => null,
        querySelectorAll: () => [{ shadowRoot: outerShadowRoot }],
      };

      mockChrome.debugger.sendCommand.mockImplementation(
        createShadowSendCommandMock(fakeDoc, nestedInput),
      );

      const result = await controller.setFileInputBySelector(tabId, selector, ["/path/to/file"]);

      expect(result).toStrictEqual({ success: true });
      const callFunctionCall = mockChrome.debugger.sendCommand.mock.calls.find(
        (call) => call[1] === "Runtime.callFunctionOn",
      );
      expect(callFunctionCall?.[2]).toMatchObject({
        objectId: "doc-obj",
        arguments: [{ value: selector }],
      });
      expect(callFunctionCall?.[2].functionDeclaration).not.toContain("__pi_file_99");
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "DOM.setFileInputFiles",
        {
          objectId: "shadow-input-obj",
          files: ["/path/to/file"],
        },
      );
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Runtime.releaseObject",
        { objectId: "doc-obj" },
      );
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Runtime.releaseObject",
        { objectId: "shadow-input-obj" },
      );
    });

    it("releases remote objects even when DOM.setFileInputFiles fails on a shadow match", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({}) // DOM.enable
        .mockResolvedValueOnce({ root: { nodeId: 1 } }) // getDocument
        .mockResolvedValueOnce({ nodeId: 0 }) // querySelector
        .mockResolvedValueOnce({ result: { objectId: "doc-obj" } }) // Runtime.evaluate
        .mockResolvedValueOnce({
          result: { type: "object", subtype: "node", objectId: "shadow-input-obj" },
        }) // Runtime.callFunctionOn
        .mockResolvedValueOnce({}) // Runtime.releaseObject (doc-obj)
        .mockRejectedValueOnce(new Error("Node is not a file input element")) // DOM.setFileInputFiles
        .mockResolvedValueOnce({}); // Runtime.releaseObject (shadow-input-obj)

      const result = await controller.setFileInputBySelector(tabId, "#shadow-div", ["/file"]);

      expect(result).toStrictEqual({
        success: false,
        error: "Node is not a file input element",
      });
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Runtime.releaseObject",
        { objectId: "doc-obj" },
      );
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Runtime.releaseObject",
        { objectId: "shadow-input-obj" },
      );
    });

    it("releases exception and document objects when Runtime.callFunctionOn reports exceptionDetails", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({}) // DOM.enable
        .mockResolvedValueOnce({ root: { nodeId: 1 } }) // getDocument
        .mockResolvedValueOnce({ nodeId: 0 }) // querySelector
        .mockResolvedValueOnce({ result: { objectId: "doc-obj" } }) // Runtime.evaluate
        .mockResolvedValueOnce({
          result: { type: "object" },
          exceptionDetails: {
            text: "Uncaught DOMException",
            exception: {
              objectId: "err-obj",
              description: "SyntaxError: Failed to execute 'querySelector' on 'Document'",
            },
          },
        }) // Runtime.callFunctionOn
        .mockResolvedValueOnce({}) // Runtime.releaseObject (err-obj)
        .mockResolvedValueOnce({}); // Runtime.releaseObject (doc-obj)

      const result = await controller.setFileInputBySelector(tabId, "[invalid", ["/file"]);

      expect(result).toStrictEqual({
        success: false,
        error: "SyntaxError: Failed to execute 'querySelector' on 'Document'",
      });
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Runtime.releaseObject",
        { objectId: "err-obj" },
      );
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Runtime.releaseObject",
        { objectId: "doc-obj" },
      );
      expect(mockChrome.debugger.sendCommand).not.toHaveBeenCalledWith(
        { tabId },
        "DOM.setFileInputFiles",
        expect.anything(),
      );
    });

    it("returns error when element not found in document or open shadow roots", async () => {
      mockChrome.debugger.sendCommand
        .mockResolvedValueOnce({}) // Page.enable
        .mockResolvedValueOnce({}) // DOM.enable
        .mockResolvedValueOnce({ root: { nodeId: 1 } }) // getDocument
        .mockResolvedValueOnce({ nodeId: 0 }) // querySelector returns 0
        .mockResolvedValueOnce({ result: { objectId: "doc-obj" } }) // Runtime.evaluate
        .mockResolvedValueOnce({ result: { type: "object", subtype: "null", value: null } }) // Runtime.callFunctionOn
        .mockResolvedValueOnce({}); // Runtime.releaseObject (doc-obj)

      const result = await controller.setFileInputBySelector(tabId, "#missing", ["/file"]);

      expect(result.success).toBe(false);
      expect(result.error).toContain("Could not find element");
      expect(mockChrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId },
        "Runtime.releaseObject",
        { objectId: "doc-obj" },
      );
      expect(mockChrome.debugger.sendCommand).not.toHaveBeenCalledWith(
        { tabId },
        "DOM.setFileInputFiles",
        expect.anything(),
      );
    });
  });
});
