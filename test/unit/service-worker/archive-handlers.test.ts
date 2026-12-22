import { beforeEach, describe, expect, it, vi } from "vitest";
import { createChromeMock, createMockTab, resetChromeMock } from "../../mocks/chrome";

const nativeState = vi.hoisted(() => ({ initNativeMessaging: vi.fn(), sendToNativeHost: vi.fn() }));
vi.mock("../../../src/native/port-manager", () => ({
  initNativeMessaging: nativeState.initNativeMessaging,
  postToNativeHost: vi.fn(),
  sendToNativeHost: nativeState.sendToNativeHost,
}));

type Dispatch = (message: Record<string, unknown>) => Promise<any>;

declare const require: (moduleName: string) => any;
const crypto = require("node:crypto");
const archivePage = "chrome-extension://mock-id/archive/archive.html";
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
  chrome.windows.get.mockImplementation(async (id: number) => ({ id, incognito: false }));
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

  it("opens the archive page before it closes a window's last tab, so the window stays", async () => {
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
    expect(chrome.tabs.create.mock.calls).toEqual([[{ windowId: 4, url: archivePage }]]);
    expect(chrome.tabs.create.mock.invocationCallOrder[0]).toBeLessThan(
      chrome.tabs.remove.mock.invocationCallOrder[0],
    );
  });

  it("joins reopened tabs to the group the others are in now, with those that lost theirs", async () => {
    const { chrome, dispatch } = await browserWith([
      { id: 1, url: "https://a.test/", windowId: 4 },
      { id: 2, url: "https://b.test/", windowId: 4, groupId: 8 },
      { id: 3, url: "https://c.test/", windowId: 4, groupId: -1 },
      { id: 4, url: "https://d.test/", windowId: 9, groupId: -1 },
    ]);
    chrome.tabGroups.get.mockImplementation(async (id: number) => {
      if (id !== 8) {
        throw new Error(`No group with id: ${id}.`);
      }
      return { id, title: "Work", windowId: 4 };
    });
    const group = { type: "ARCHIVE_GROUP_TABS", title: "Work", color: "blue", joinGroupId: 5 };
    await dispatch({ ...group, groupTabIds: [1], openTabIds: [2, 3, 4] });
    expect(chrome.tabs.group.mock.calls).toEqual([[{ tabIds: [1, 3], groupId: 8 }]]);
    // All of them are in their group: nothing to do.
    await dispatch({ ...group, groupTabIds: [], openTabIds: [2] });
    expect(chrome.tabs.group).toHaveBeenCalledTimes(1);
    // Nothing was opened: the group's own window counts, not that of a tab dragged out of it.
    await dispatch({ ...group, groupTabIds: [], openTabIds: [4, 2] });
    expect(chrome.tabs.group).toHaveBeenCalledTimes(1);
    await dispatch({ ...group, groupTabIds: [], openTabIds: [4, 2, 3] });
    expect(chrome.tabs.group).toHaveBeenLastCalledWith({ tabIds: [3], groupId: 8 });
    // A group in another window is not joined: that would move the tab there.
    await dispatch({ ...group, groupTabIds: [4], openTabIds: [2] });
    expect(chrome.tabs.group).toHaveBeenLastCalledWith({
      tabIds: [4],
      createProperties: { windowId: 9 },
    });
  });

  it("leaves a tab pinned since the save pinned, and regroups tabs whose group is gone", async () => {
    const { chrome, dispatch } = await browserWith([
      { id: 1, url: "https://a.test/", windowId: 4, groupId: -1, pinned: true },
      { id: 2, url: "https://b.test/", windowId: 4, groupId: -1 },
      { id: 3, url: "https://c.test/", windowId: 4, groupId: -1 },
    ]);
    chrome.tabGroups.get.mockRejectedValue(new Error("No group with id: 5."));
    await dispatch({
      type: "ARCHIVE_GROUP_TABS",
      title: "Work",
      color: "blue",
      joinGroupId: 5,
      groupTabIds: [],
      openTabIds: [1, 2, 3],
    });
    expect(chrome.tabs.group.mock.calls).toEqual([
      [{ tabIds: [2, 3], createProperties: { windowId: 4 } }],
    ]);
  });

  it("puts reopened tabs back in the group they left, or in a new one when it is gone", async () => {
    const { chrome, dispatch } = await browserWith([{ id: 1, url: "https://a.test/" }]);
    const group = { type: "ARCHIVE_GROUP_TABS", groupTabIds: [1], title: "Work", color: "blue" };
    chrome.tabGroups.get.mockResolvedValue({ id: 5, title: "Work", windowId: 1 });
    await dispatch({ ...group, joinGroupId: 5 });
    expect(chrome.tabs.group).toHaveBeenLastCalledWith({ tabIds: [1], groupId: 5 });
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();

    // Gone, or its id is another group's now.
    for (const old of [
      Promise.reject(new Error("No group with id: 5.")),
      Promise.resolve({ id: 5, title: "Other", windowId: 1 }),
    ]) {
      chrome.tabGroups.get.mockReturnValue(old);
      await dispatch({ ...group, joinGroupId: 5 });
      expect(chrome.tabs.group).toHaveBeenLastCalledWith({
        tabIds: [1],
        createProperties: { windowId: 1 },
      });
    }
    expect(chrome.tabGroups.update).toHaveBeenLastCalledWith(1, { title: "Work", color: "blue" });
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

    chrome.windows.create.mockResolvedValue({ id: 12, tabs: [{ id: 41 }] });
    expect(await dispatch({ type: "ARCHIVE_OPEN_TAB", url, newWindow: true })).toMatchObject({
      openedTabId: 41,
      openedWindowId: 12,
    });
    expect(chrome.windows.create).toHaveBeenCalledWith({ url, focused: false });
  });
});

describe("the toolbar icon", () => {
  beforeEach(() => {
    resetChromeMock();
    nativeState.sendToNativeHost.mockReset();
  });

  type Tabs = Array<Partial<chrome.tabs.Tab>>;
  /** Clicks the icon in window 1 and returns the notice the archive page shows. */
  async function click(tabs: Tabs, { incognito = false } = {}) {
    const browser = await browserWith(tabs);
    const { chrome } = browser;
    chrome.tabs.create.mockResolvedValue({ id: 90, windowId: 1 });
    chrome.windows.get.mockImplementation(async (id: number) => ({ id, incognito }));
    chrome.windows.create.mockResolvedValue({ id: 6, tabs: [{ id: 91, windowId: 6 }] });
    const listener = chrome.action.onClicked.addListener.mock.calls[0][0];
    listener({ id: 1, windowId: 1, incognito });
    const notices = (windowId = 1) =>
      chrome.storage.session.set.mock.calls
        .map(([values]: [any]) => values[`archiveSave:${windowId}`])
        .filter(Boolean);
    return { ...browser, notices, listener };
  }

  it("asks the host to save and close the window's tabs, and brings the archive page to the front", async () => {
    const result = { saved: 2, closed: 2, open: ["pinned tab"] };
    nativeState.sendToNativeHost.mockResolvedValue({ id: "ext-1", result });
    const { chrome, notices } = await click([
      { id: 1, url: "https://a.test/" },
      { id: 2, url: "https://b.test/" },
      { id: 3, url: "https://c.test/", pinned: true },
    ]);
    await vi.waitFor(() =>
      expect(notices()).toEqual([{ state: "saving" }, { state: "done", ...result }]),
    );
    expect(chrome.tabs.create).toHaveBeenCalledWith({ windowId: 1, url: archivePage });
    expect(nativeState.sendToNativeHost.mock.calls[0][0]).toEqual({
      type: "ARCHIVE_REQUEST",
      command: "save",
      args: { tabs: [1, 2, 3], close: true },
    });
    // The host closes them, once they are saved.
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it("saves only the selected tabs, and never the archive page, which it reuses", async () => {
    nativeState.sendToNativeHost.mockResolvedValue({ result: {} });
    const { chrome } = await click([
      { id: 1, url: "https://a.test/", highlighted: true },
      { id: 2, url: "https://b.test/" },
      { id: 3, url: archivePage, highlighted: true },
    ]);
    await vi.waitFor(() => expect(nativeState.sendToNativeHost).toHaveBeenCalled());
    expect(nativeState.sendToNativeHost.mock.calls[0][0].args.tabs).toEqual([1]);
    expect(chrome.tabs.update).toHaveBeenCalledWith(3, { active: true });
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  it("shows the archive in the window's new-tab page, and saves nothing when there is nothing else", async () => {
    const { chrome } = await click([{ id: 1, url: "chrome://newtab/" }]);
    await vi.waitFor(() => expect(chrome.storage.session.remove).toHaveBeenCalled());
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { active: true, url: archivePage });
    expect(nativeState.sendToNativeHost).not.toHaveBeenCalled();
  });

  it("says nothing was closed when the host isn't running", async () => {
    nativeState.sendToNativeHost.mockRejectedValue(new Error("Native host not connected"));
    const { chrome, notices } = await click([{ id: 1, url: "https://a.test/" }]);
    await vi.waitFor(() =>
      expect(notices()[1]).toEqual({
        state: "failed",
        error:
          "The save stopped: Surf's native host isn't running. Run surf doctor in a terminal to see why. Tabs that weren't saved are still open.",
      }),
    );
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it("ends the reason a save stopped with one full stop", async () => {
    nativeState.sendToNativeHost.mockRejectedValue(new Error("Native host disconnected"));
    const { notices } = await click([{ id: 1, url: "https://a.test/" }]);
    await vi.waitFor(() =>
      expect(notices()[1].error).toBe(
        "The save stopped: Native host disconnected. Tabs that weren't saved are still open.",
      ),
    );
  });

  it("saves nothing from an incognito window, and shows why in a normal one", async () => {
    const { chrome, notices } = await click([{ id: 1, url: "https://a.test/", incognito: true }], {
      incognito: true,
    });
    // In the normal window opened for it, which is the one that shows it.
    await vi.waitFor(() => expect(notices(6)[0]?.state).toBe("failed"));
    expect(notices(1)).toEqual([]);
    expect(chrome.windows.create).toHaveBeenCalledWith({ url: archivePage });
    expect(nativeState.sendToNativeHost).not.toHaveBeenCalled();
  });

  it("brings the normal window that shows an incognito click's answer to the front", async () => {
    const { chrome } = await browserWith([{ id: 1, url: "https://a.test/", windowId: 1 }]);
    chrome.windows.get.mockResolvedValue({ id: 1, incognito: true });
    chrome.windows.getAll.mockResolvedValue([
      { id: 1, incognito: true },
      { id: 9, incognito: false },
    ]);
    const { openArchivePage } = await import("../../../src/service-worker/archive");
    await openArchivePage(1);
    expect(chrome.windows.update).toHaveBeenCalledWith(9, { focused: true });
    chrome.windows.get.mockResolvedValue({ id: 1, incognito: false });
    await openArchivePage(1);
    expect(chrome.windows.update).toHaveBeenCalledTimes(1);
  });

  it("saves a second window clicked during the first one's save, and tells each its own result", async () => {
    const finish: Record<string, (reply: object) => void> = {};
    nativeState.sendToNativeHost.mockImplementation(
      ({ args }: any) =>
        new Promise((resolve) => {
          finish[args.tabs.join()] = resolve;
        }),
    );
    const { chrome, listener, notices } = await click([
      { id: 1, url: "https://a.test/", windowId: 1 },
      { id: 2, url: "https://b.test/", windowId: 2 },
      { id: 3, url: "https://c.test/", windowId: 2 },
    ]);
    chrome.tabs.create.mockImplementation(async ({ windowId }: any) => ({ id: 90, windowId }));
    await vi.waitFor(() => expect(finish["1"]).toBeDefined());
    listener({ id: 2, windowId: 2, incognito: false });
    await vi.waitFor(() => expect(finish["2,3"]).toBeDefined());
    finish["2,3"]({ result: { saved: 2, closed: 2, open: [] } });
    await vi.waitFor(() => expect(notices(2).at(-1)).toMatchObject({ state: "done", saved: 2 }));
    expect(notices(1)).toEqual([{ state: "saving" }]);
    finish["1"]({ result: { saved: 1, closed: 1, open: [] } });
    await vi.waitFor(() => expect(notices(1).at(-1)).toMatchObject({ state: "done", saved: 1 }));
    expect(notices(2)).toHaveLength(2);
  });

  it("runs one save when it is clicked twice", async () => {
    let finish: (reply: object) => void = () => undefined;
    nativeState.sendToNativeHost.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { listener, notices } = await click([{ id: 1, url: "https://a.test/" }]);
    await vi.waitFor(() => expect(nativeState.sendToNativeHost).toHaveBeenCalledTimes(1));
    listener({ id: 1, windowId: 1, incognito: false });
    finish({ result: { saved: 1, closed: 1, open: [] } });
    await vi.waitFor(() => expect(notices().at(-1).state).toBe("done"));
    expect(nativeState.sendToNativeHost).toHaveBeenCalledTimes(1);
  });
});

describe("the archive page's requests", () => {
  beforeEach(() => {
    resetChromeMock();
    nativeState.sendToNativeHost.mockReset();
  });
  const request = { type: "ARCHIVE_PAGE_REQUEST", command: "search", args: { query: "x" } };
  async function ask(sender: object, command = "search") {
    await browserWith([]);
    const { handleMessage } = await import("../../../src/service-worker/index");
    return handleMessage({ ...request, command }, sender as chrome.runtime.MessageSender);
  }

  it("get the time that opening hundreds of tabs takes", async () => {
    nativeState.sendToNativeHost.mockResolvedValue({ result: {} });
    const timeouts: Record<string, number> = {};
    for (const command of ["search", "restore", "undo"]) {
      await ask({ id: "mock-extension-id", url: archivePage }, command);
      timeouts[command] = nativeState.sendToNativeHost.mock.lastCall?.[1];
    }
    expect(timeouts).toEqual({ search: 30_000, restore: 600_000, undo: 600_000 });
  });

  it("go to the host, and its error comes back", async () => {
    nativeState.sendToNativeHost.mockResolvedValue({ id: "ext-1", result: { total: 0 } });
    const page = { id: "mock-extension-id", url: archivePage };
    expect(await ask(page)).toEqual({ result: { total: 0 } });
    nativeState.sendToNativeHost.mockResolvedValue({ id: "ext-2", error: "No page a1" });
    await expect(ask(page)).rejects.toThrow("No page a1");
  });

  it.each([
    [{ id: "mock-extension-id", url: "https://evil.test/", tab: { id: 1 } }],
    [{ id: "mock-extension-id", url: `https://evil.test/?${archivePage}` }],
    [{ id: "another-extension", url: archivePage }],
    [{}],
  ])("are refused from %j", async (sender) => {
    await expect(ask(sender)).rejects.toThrow("Only Surf's archive page can ask for this");
    expect(nativeState.sendToNativeHost).not.toHaveBeenCalled();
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
