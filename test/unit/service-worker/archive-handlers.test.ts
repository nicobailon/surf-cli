import { beforeEach, describe, expect, it, vi } from "vitest";
import { createChromeMock, createMockTab, resetChromeMock } from "../../mocks/chrome";

const nativeState = vi.hoisted(() => ({ initNativeMessaging: vi.fn() }));
vi.mock("../../../src/native/port-manager", () => ({
  initNativeMessaging: nativeState.initNativeMessaging,
  postToNativeHost: vi.fn(),
}));

type Dispatch = (message: Record<string, unknown>) => Promise<any>;

declare const require: (moduleName: string) => any;
const crypto = require("node:crypto");
const hash = (url: string) => crypto.createHash("sha256").update(url).digest("hex");

/** The handler for messages from the host, in a browser with these tabs. */
async function browserWith(tabs: Array<Partial<chrome.tabs.Tab>>) {
  vi.resetModules();
  nativeState.initNativeMessaging.mockReset();
  const chrome = createChromeMock() as any;
  (globalThis as any).chrome = chrome;
  let open = tabs.map((tab) => createMockTab({ highlighted: false, ...tab }));
  chrome.tabs.query.mockImplementation(async ({ windowId }: { windowId?: number }) =>
    open.filter((tab) => windowId === undefined || tab.windowId === windowId),
  );
  chrome.tabs.get.mockImplementation(async (id: number) => {
    const tab = open.find((item) => item.id === id);
    if (!tab) {
      throw new Error(`No tab with id: ${id}.`);
    }
    return { ...tab };
  });
  chrome.tabs.remove.mockImplementation(async (id: number) => {
    open = open.filter((tab) => tab.id !== id);
  });
  chrome.tabs.ungroup = vi.fn().mockResolvedValue(undefined);
  chrome.tabGroups.get = vi.fn(async (id: number) => ({ id, title: "Work", color: "blue" }));
  chrome.windows.getLastFocused = vi.fn().mockResolvedValue({ id: 1 });
  await import("../../../src/service-worker/index");
  const dispatch = nativeState.initNativeMessaging.mock.calls[0][0] as Dispatch;
  const change = (id: number, patch: object) => {
    open = open.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab));
  };
  return { chrome, dispatch, change };
}

describe("tab archive messages from the host", () => {
  beforeEach(() => resetChromeMock());

  it("lists the window's tabs with what the save rules need, or the selected ones when several are", async () => {
    const { dispatch, change } = await browserWith([
      { id: 1, url: "https://a.test/", highlighted: true, groupId: 5 },
      { id: 2, url: "", pendingUrl: "https://b.test/", pinned: true, discarded: true },
      { id: 3, url: "https://c.test/", windowId: 2 },
    ]);
    const whole = await dispatch({ type: "ARCHIVE_LIST_TABS" });
    expect(whole.tabs).toMatchObject([
      { tabId: 1, url: "https://a.test/", groupId: 5, pinned: false, incognito: false },
      { tabId: 2, url: "https://b.test/", pinned: true, discarded: true, frozen: false },
    ]);
    expect(whole.groups).toEqual([{ id: 5, title: "Work", color: "blue" }]);
    expect((await dispatch({ type: "ARCHIVE_LIST_TABS", windowId: 2 })).tabs).toHaveLength(1);

    change(2, { highlighted: true });
    change(1, { highlighted: true });
    const more = await dispatch({ type: "ARCHIVE_LIST_TABS", tabIds: [3, 99] });
    expect([more.tabs.map((tab: any) => tab.tabId), more.missing]).toEqual([[3], [99]]);
  });

  it("reads a page's whole text without the debugger or bringing the tab to the front", async () => {
    const { chrome, dispatch } = await browserWith([{ id: 1, url: "https://a.test/" }]);
    chrome.tabs.sendMessage.mockResolvedValue({ text: "Hello" });
    chrome.scripting.executeScript.mockResolvedValue([{ result: false }, { result: true }]);
    expect(await dispatch({ type: "ARCHIVE_READ_TAB", readTabId: 1 })).toMatchObject({
      text: "Hello",
      passwordField: true,
      tab: { tabId: 1, url: "https://a.test/" },
    });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      1,
      { type: "GET_PAGE_TEXT", whole: true },
      { frameId: 0 },
    );
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });

  it("takes a frame where the password check failed for one that shows a password field", async () => {
    const { chrome, dispatch } = await browserWith([{ id: 1, url: "https://a.test/" }]);
    chrome.tabs.sendMessage.mockResolvedValue({ text: "Hello" });
    const check = async (results: object[]) => {
      chrome.scripting.executeScript.mockResolvedValue(results);
      return (await dispatch({ type: "ARCHIVE_READ_TAB", readTabId: 1 })).passwordField;
    };
    expect(await check([{ result: false }, { result: null }])).toBe(true);
    expect(await check([{ result: false }, { result: false }])).toBe(false);
  });

  it("gives no text for a page that never answers, or that moved on while it was read", async () => {
    const { chrome, dispatch, change } = await browserWith([{ id: 1, url: "https://a.test/" }]);
    vi.useFakeTimers();
    chrome.tabs.sendMessage.mockReturnValue(new Promise(() => undefined));
    const silent = dispatch({ type: "ARCHIVE_READ_TAB", readTabId: 1 });
    await vi.advanceTimersByTimeAsync(3000);
    vi.useRealTimers();
    expect((await silent).text).toBeUndefined();

    chrome.scripting.executeScript.mockResolvedValue([{ result: false }]);
    chrome.tabs.sendMessage.mockImplementation(async () => {
      change(1, { url: "https://bank.test/" });
      return { text: "Of which page?" };
    });
    const moved = await dispatch({ type: "ARCHIVE_READ_TAB", readTabId: 1 });
    expect(moved).toMatchObject({ tab: { url: "https://bank.test/" } });
    expect(moved.text).toBeUndefined();
  });

  it("closes the saved tabs, taking them out of their group first", async () => {
    const { chrome, dispatch } = await browserWith([
      { id: 1, url: "https://a.test/", groupId: 5 },
      { id: 2, url: "https://b.test/" },
      { id: 3, url: "https://c.test/" },
    ]);
    const tabs = [
      { tabId: 1, urlHash: hash("https://a.test/") },
      { tabId: 2, urlHash: hash("https://b.test/") },
      { tabId: 99, urlHash: hash("https://gone.test/") },
    ];
    expect(await dispatch({ type: "ARCHIVE_CLOSE_TABS", tabs })).toMatchObject({ kept: [] });
    expect(chrome.tabs.remove.mock.calls).toEqual([[1], [2]]);
    expect(chrome.tabs.ungroup.mock.calls).toEqual([[1]]);
    expect(chrome.tabs.ungroup.mock.invocationCallOrder[0]).toBeLessThan(
      chrome.tabs.remove.mock.invocationCallOrder[0],
    );
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  it("keeps a tab that moved to another page, was pinned, or that Chrome won't close", async () => {
    const { chrome, dispatch } = await browserWith([
      { id: 1, url: "https://a.test/next" },
      { id: 2, url: "https://b.test/", pinned: true },
      { id: 3, url: "https://c.test/" },
    ]);
    chrome.tabs.remove.mockResolvedValue(undefined);
    const tabs = ["https://a.test/", "https://b.test/", "https://c.test/"].map((url, index) => ({
      tabId: index + 1,
      urlHash: hash(url),
    }));
    expect((await dispatch({ type: "ARCHIVE_CLOSE_TABS", tabs })).kept).toEqual([
      { tabId: 1, reason: "it moved to another page after it was saved" },
      { tabId: 2, reason: "it was pinned after it was saved" },
      { tabId: 3, reason: "Chrome kept it open" },
    ]);
    expect(chrome.tabs.remove.mock.calls).toEqual([[3]]);
  });

  it("opens a new tab before it closes a window's last one, so the window stays", async () => {
    const { chrome, dispatch } = await browserWith([
      { id: 1, url: "https://a.test/", windowId: 4 },
      { id: 2, url: "https://b.test/", windowId: 5 },
      { id: 3, url: "https://c.test/", windowId: 5 },
    ]);
    const tabs = [
      { tabId: 1, urlHash: hash("https://a.test/") },
      { tabId: 2, urlHash: hash("https://b.test/") },
    ];
    await dispatch({ type: "ARCHIVE_CLOSE_TABS", tabs });
    expect(chrome.tabs.create.mock.calls).toEqual([[{ windowId: 4 }]]);
    expect(chrome.tabs.create.mock.invocationCallOrder[0]).toBeLessThan(
      chrome.tabs.remove.mock.invocationCallOrder[0],
    );
  });

  it("reopens in the background, never in an incognito window", async () => {
    const { chrome, dispatch } = await browserWith([]);
    chrome.windows.getLastFocused.mockResolvedValue({ id: 8 });
    chrome.windows.getAll.mockResolvedValue([
      { id: 8, incognito: true },
      { id: 9, incognito: false },
    ]);
    chrome.tabs.create.mockResolvedValue({ id: 40, windowId: 9 });
    const url = "https://a.test/";
    expect(await dispatch({ type: "ARCHIVE_OPEN_TAB", url })).toMatchObject({
      openedTabId: 40,
      openedWindowId: 9,
    });
    expect(chrome.tabs.create).toHaveBeenCalledWith({ windowId: 9, url, active: false });
  });
});

describe("commands that need no tab", () => {
  beforeEach(() => resetChromeMock());

  // The front tab is one surf can't control: the usual state after a window is cleared.
  const newTabPage = [{ id: 1, url: "chrome://newtab/", active: true }];

  it.each([
    [{ type: "TAB_GROUPS_LIST" }],
    [{ type: "TAB_GROUP_CREATE", name: "Work", tabIds: [7] }],
    [{ type: "TAB_GROUP_REMOVE", tabIds: [7] }],
    [{ type: "HISTORY_LIST" }],
    [{ type: "HISTORY_SEARCH", query: "x" }],
    [{ type: "BOOKMARK_LIST" }],
    [{ type: "ARCHIVE_LIST_TABS" }],
  ])("%j runs with the new-tab page in front", async (message) => {
    const { chrome, dispatch } = await browserWith(newTabPage);
    chrome.history = { search: vi.fn().mockResolvedValue([]) };
    chrome.bookmarks = { getRecent: vi.fn().mockResolvedValue([]) };
    expect((await dispatch(message))._resolvedTabId).toBeUndefined();
  });

  it("tab.group and tab.ungroup without tab ids still act on the current tab", async () => {
    const { chrome, dispatch } = await browserWith([
      { id: 6, url: "https://a.test/", active: true },
    ]);
    await dispatch({ type: "TAB_GROUP_CREATE", name: "Work", tabIds: [] });
    expect(chrome.tabs.group).toHaveBeenCalledWith({ tabIds: 6 });
    await dispatch({ type: "TAB_GROUP_REMOVE", tabIds: [] });
    expect(chrome.tabs.ungroup).toHaveBeenCalledWith(6);
  });
});
