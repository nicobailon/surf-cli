import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChromeMock, resetChromeMock } from "../../mocks/chrome";

describe("native port manager", () => {
  beforeEach(() => {
    vi.resetModules();
    const chrome = createChromeMock();
    (globalThis as any).chrome = chrome;
  });

  afterEach(() => {
    resetChromeMock();
  });

  it("runs disconnect cleanup for the current native host port", async () => {
    const chrome = (globalThis as any).chrome;
    const port = {
      postMessage: vi.fn(),
      onMessage: { addListener: vi.fn() },
      onDisconnect: { addListener: vi.fn() },
    };
    chrome.runtime.connectNative.mockReturnValue(port);
    chrome.runtime.lastError = { message: "Native host not found" };

    const { initNativeMessaging } = await import("../../../src/native/port-manager");
    const onDisconnect = vi.fn();
    initNativeMessaging(vi.fn().mockResolvedValue({}), onDisconnect);

    const disconnect = port.onDisconnect.addListener.mock.calls[0][0] as () => void;
    disconnect();
    await Promise.resolve();

    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe("extension and host requests in flight together", () => {
  afterEach(() => {
    resetChromeMock();
  });

  it("never gives one side's request the other side's message, though both count from 1", async () => {
    vi.resetModules();
    const chrome = createChromeMock() as any;
    (globalThis as any).chrome = chrome;
    const port = {
      postMessage: vi.fn(),
      onMessage: { addListener: vi.fn() },
      onDisconnect: { addListener: vi.fn() },
    };
    chrome.runtime.connectNative.mockReturnValue(port);
    const { initNativeMessaging, sendToNativeHost } = await import(
      "../../../src/native/port-manager"
    );
    const handler = vi.fn().mockResolvedValue({ tabs: [] });
    initNativeMessaging(handler);
    const receive = port.onMessage.addListener.mock.calls[0][0] as (msg: any) => Promise<void>;

    const auth = sendToNativeHost({ type: "GET_AUTH" });
    const sent = port.postMessage.mock.lastCall?.[0];
    expect(sent.type).toBe("GET_AUTH");

    // The host's first tool request, which it numbers 1, arrives before the reply.
    await receive({ type: "LIST_TABS", id: 1 });
    expect(handler).toHaveBeenCalledWith({ type: "LIST_TABS", id: 1 });
    expect(port.postMessage).toHaveBeenLastCalledWith({ id: 1, tabs: [] });

    await receive({ id: sent.id, auth: "token" });
    expect(await auth).toEqual({ id: sent.id, auth: "token" });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("toolbar health badge", () => {
  const RED = "#C03647";
  const AMBER = "#A85B00";
  const CONNECTED = "Connected · click to save and close this window's tabs";

  async function connect(extensionVersion = "2.26.0") {
    vi.resetModules();
    const chrome = createChromeMock() as any;
    (globalThis as any).chrome = chrome;
    chrome.runtime.getManifest.mockReturnValue({ version: extensionVersion });
    const port = {
      postMessage: vi.fn(),
      onMessage: { addListener: vi.fn() },
      onDisconnect: { addListener: vi.fn() },
    };
    chrome.runtime.connectNative.mockReturnValue(port);
    const { initNativeMessaging } = await import("../../../src/native/port-manager");
    initNativeMessaging(vi.fn().mockResolvedValue({}));
    const receive = port.onMessage.addListener.mock.calls[0][0] as (msg: any) => Promise<void>;
    const disconnect = port.onDisconnect.addListener.mock.calls[0][0] as () => void;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const badge = () => ({
      text: chrome.action.setBadgeText.mock.lastCall?.[0].text,
      color: chrome.action.setBadgeBackgroundColor.mock.lastCall?.[0].color,
      title: chrome.action.setTitle.mock.lastCall?.[0].title,
    });
    return { chrome, receive, disconnect, settle, badge };
  }

  afterEach(() => {
    resetChromeMock();
  });

  it("shows no badge and what a click does when the host is ready on the same version", async () => {
    const { receive, settle, badge } = await connect("2.26.0");
    await receive({ type: "HOST_READY", hostVersion: "2.26.0" });
    await settle();
    expect(badge()).toMatchObject({ text: "", title: CONNECTED });
  });

  it("shows a red × when the host goes down, and clears it when the host is back", async () => {
    const { chrome, receive, disconnect, settle, badge } = await connect("2.26.0");
    chrome.runtime.lastError = { message: "Native host has exited." };
    disconnect();
    await settle();
    expect(badge()).toEqual({ text: "×", color: RED, title: "Host not running · run surf doctor" });
    expect(chrome.action.setBadgeTextColor).toHaveBeenLastCalledWith({ color: "#FFFFFF" });

    await receive({ type: "HOST_READY", hostVersion: "2.26.0" });
    await settle();
    expect(badge()).toMatchObject({ text: "", title: CONNECTED });
  });

  it("shows the red × when the host is not installed", async () => {
    const { chrome, disconnect, settle, badge } = await connect();
    chrome.runtime.lastError = { message: "Specified native messaging host not found." };
    disconnect();
    await settle();
    expect(badge()).toMatchObject({ text: "×", title: "Host not running · run surf doctor" });
  });

  it("shows the red × when the native host can't be started at all", async () => {
    vi.resetModules();
    const chrome = createChromeMock() as any;
    (globalThis as any).chrome = chrome;
    chrome.runtime.connectNative.mockImplementation(() => {
      throw new Error("Access to the native messaging host is forbidden.");
    });
    const { initNativeMessaging } = await import("../../../src/native/port-manager");
    initNativeMessaging(vi.fn().mockResolvedValue({}));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: "×" });
    expect(chrome.action.setTitle).toHaveBeenLastCalledWith({
      title: "Host not running · run surf doctor",
    });
  });

  it("shows an amber ! when the extension is older than the CLI", async () => {
    const { receive, settle, badge } = await connect("2.9.0");
    await receive({ type: "HOST_READY", hostVersion: "2.10.0" });
    await settle();
    expect(badge()).toEqual({
      text: "!",
      color: AMBER,
      title: "Extension older than CLI · reload Surf",
    });
  });

  it("shows an amber ! when the CLI is older than the extension", async () => {
    const { receive, settle, badge } = await connect("2.27.0");
    await receive({ type: "HOST_READY", hostVersion: "2.26.0" });
    await settle();
    expect(badge()).toEqual({
      text: "!",
      color: AMBER,
      title: "CLI older than extension · run surf update",
    });
  });

  it("shows no badge when a host too old to send its version is ready", async () => {
    const { receive, settle, badge } = await connect("2.27.0");
    await receive({ type: "HOST_READY" });
    await settle();
    expect(badge()).toMatchObject({ text: "", title: CONNECTED });
  });
});
