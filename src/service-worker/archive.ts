// The browser's side of the tab archive. The native host runs each save (native/archive.cjs): it
// asks here for the tabs, then for one page at a time, and sends the tabs to close only once they
// are on disk. The host's messages name their tabs readTabId, tabs or groupTabIds, not tabId, so
// reading a page never attaches the debugger or brings its tab to the front.

const READ_TIMEOUT_MS = 3000;

type SendToContent = (
  tabId: number,
  message: unknown,
  options: { frameId: number },
) => Promise<{ text?: unknown; error?: string }>;

export type ArchiveTab = {
  tabId: number;
  windowId: number;
  index: number;
  url: string;
  title: string;
  groupId: number;
  pinned: boolean;
  incognito: boolean;
  discarded: boolean;
  frozen: boolean;
  archivePage: boolean;
};

// A tab that is still opening its first page has only a pendingUrl.
const tabUrl = (tab: chrome.tabs.Tab): string => tab.url || tab.pendingUrl || "";

export const archivePageUrl = (): string => chrome.runtime.getURL("archive/archive.html");
const isArchivePage = (tab: chrome.tabs.Tab): boolean => tabUrl(tab).startsWith(archivePageUrl());

function describeTab(tab: chrome.tabs.Tab): ArchiveTab {
  return {
    tabId: tab.id as number,
    windowId: tab.windowId,
    index: tab.index,
    url: tabUrl(tab),
    title: tab.title ?? "",
    groupId: tab.groupId,
    pinned: tab.pinned,
    incognito: tab.incognito,
    discarded: tab.discarded,
    frozen: tab.frozen === true,
    archivePage: isArchivePage(tab),
  };
}

/** The tabs a save covers: those named, else the selected ones when several are, else the whole window. */
export async function listArchiveTabs({
  tabIds,
  windowId,
}: {
  tabIds?: number[];
  windowId?: number;
}): Promise<{
  tabs: ArchiveTab[];
  missing: number[];
  groups: Array<{ id: number; title?: string; color: string }>;
}> {
  let tabs: chrome.tabs.Tab[];
  const missing: number[] = [];
  if (tabIds) {
    const found = await Promise.all(
      [...new Set(tabIds)].map((id) =>
        chrome.tabs.get(id).catch(() => {
          missing.push(id);
          return null;
        }),
      ),
    );
    tabs = found.filter((tab) => tab !== null);
  } else {
    const window =
      windowId ?? (await chrome.windows.getLastFocused({ windowTypes: ["normal"] })).id;
    tabs = await chrome.tabs.query({ windowId: window });
    const selected = tabs.filter((tab) => tab.highlighted);
    if (selected.length > 1) tabs = selected;
  }
  const groupIds = new Set(tabs.map((tab) => tab.groupId));
  groupIds.delete(chrome.tabGroups.TAB_GROUP_ID_NONE);
  const groups = await Promise.all([...groupIds].map((id) => chrome.tabGroups.get(id)));
  return {
    tabs: tabs.filter((tab) => tab.id !== undefined).map(describeTab),
    missing,
    groups: groups.map(({ id, title, color }) => ({ id, title, color })),
  };
}

// Runs in every frame of the page: a sign-in form is often in a frame or a shadow root. A hidden
// one (a closed sign-in menu) doesn't count; one switched to "show password" does.
function showsPasswordField(): boolean {
  const field =
    'input[type="password" i], input[autocomplete~="current-password" i], input[autocomplete~="new-password" i]';
  const visible = (element: Element): boolean =>
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    element.getBoundingClientRect().width > 0;
  const search = (root: Document | ShadowRoot): boolean =>
    Array.from(root.querySelectorAll(field)).some(visible) ||
    Array.from(root.querySelectorAll("*")).some((element) => {
      // openOrClosedShadowRoot throws on an SVG or MathML element, which can't have one.
      if (!(element instanceof HTMLElement)) return false;
      const shadow = chrome.dom?.openOrClosedShadowRoot(element) ?? element.shadowRoot;
      return shadow ? search(shadow) : false;
    });
  return search(document);
}

/**
 * A page's text and whether it shows a password field, with the tab as it is afterwards. No text
 * when the page doesn't answer in time, or when the tab moved on while it was being read.
 */
export async function readArchiveTab(
  { readTabId }: { readTabId: number },
  sendToContent: SendToContent,
): Promise<{ tab: ArchiveTab; text?: unknown; passwordField?: boolean }> {
  const before = await chrome.tabs.get(readTabId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const page = await Promise.race([
    Promise.all([
      sendToContent(readTabId, { type: "GET_PAGE_TEXT", whole: true }, { frameId: 0 }),
      chrome.scripting.executeScript({
        target: { tabId: readTabId, allFrames: true },
        injectImmediately: true,
        func: showsPasswordField,
      }),
    ]).catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), READ_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  const after = await chrome.tabs.get(readTabId);
  if (!page || page[0].error || tabUrl(after) !== tabUrl(before)) return { tab: describeTab(after) };
  const [{ text }, frames] = page;
  return {
    tab: describeTab(after),
    text,
    // A frame where the check failed gives null: take that for a password field, not for none.
    passwordField: frames.some((frame) => frame.result !== false),
  };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Closes saved tabs. One that is no longer on the page that was saved, or is pinned now, stays
 * open. A window losing its last tab gets the archive page first, so it isn't closed too.
 */
export async function closeArchiveTabs({
  tabs,
}: {
  tabs: Array<{ tabId: number; urlHash: string }>;
}): Promise<{ kept: Array<{ tabId: number; reason: string }> }> {
  const kept: Array<{ tabId: number; reason: string }> = [];
  const closing: chrome.tabs.Tab[] = [];
  for (const { tabId, urlHash } of tabs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) continue;
    if (tab.pinned) kept.push({ tabId, reason: "it was pinned after it was saved" });
    else if ((await sha256(tabUrl(tab))) !== urlHash) {
      kept.push({ tabId, reason: "it moved to another page after it was saved" });
    } else closing.push(tab);
  }
  const ids = new Set(closing.map((tab) => tab.id as number));
  for (const windowId of new Set(closing.map((tab) => tab.windowId))) {
    const open = await chrome.tabs.query({ windowId });
    if (open.every((tab) => ids.has(tab.id as number))) await openArchivePage(windowId);
  }
  // Chrome keeps a closed tab group as a saved group (#577). The archive has the group's name and
  // color, so the tabs leave it before they close.
  const grouped = closing.filter((tab) => tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE);
  await Promise.all(grouped.map((tab) => chrome.tabs.ungroup(tab.id as number).catch(() => {})));
  await Promise.all(
    [...ids].map(async (tabId) => {
      await chrome.tabs.remove(tabId).catch(() => {});
      const open = await chrome.tabs.get(tabId).catch(() => null);
      if (open) kept.push({ tabId, reason: "Chrome kept it open" });
    }),
  );
  return { kept };
}

/** The front window that isn't incognito, if one is open. */
async function normalWindowId(): Promise<number | undefined> {
  const windows = (await chrome.windows.getAll({ windowTypes: ["normal"] })).filter(
    (window) => !window.incognito,
  );
  const focused = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
  return (windows.find((window) => window.id === focused?.id) ?? windows[0])?.id;
}

/**
 * Brings the window's archive page to its front, opening it if there is none (in its new-tab page,
 * when it has one), and returns that tab. An incognito window can't show it, so a normal one comes forward and does.
 */
export async function openArchivePage(windowId: number): Promise<chrome.tabs.Tab | undefined> {
  const url = archivePageUrl();
  let target: number | undefined = windowId;
  if ((await chrome.windows.get(windowId)).incognito) target = await normalWindowId();
  if (target === undefined) return (await chrome.windows.create({ url }))?.tabs?.[0];
  const tabs = await chrome.tabs.query({ windowId: target });
  const open = tabs.find(isArchivePage);
  const tab =
    open ?? tabs.find((item) => !item.pinned && /^[a-z-]+:\/\/(newtab|new-tab-page)\/?$/i.test(tabUrl(item)));
  if (target !== windowId) await chrome.windows.update(target, { focused: true });
  if (tab?.id === undefined) return chrome.tabs.create({ windowId: target, url });
  await chrome.tabs.update(tab.id, { active: true, ...(open ? {} : { url }) });
  return tab;
}

/** Opens a saved page, in a background tab or window unless asked, never in an incognito window. */
export async function openArchiveTab({
  url,
  windowId,
  newWindow = false,
  index,
  active = false,
}: {
  url: string;
  windowId?: number;
  newWindow?: boolean;
  index?: number;
  active?: boolean;
}): Promise<{ openedTabId?: number; openedWindowId: number }> {
  const target = newWindow ? undefined : (windowId ?? (await normalWindowId()));
  if (target === undefined) {
    const window = await chrome.windows.create({ url, focused: false });
    return { openedTabId: window?.tabs?.[0]?.id, openedWindowId: window?.id as number };
  }
  const tab = await chrome.tabs.create({ windowId: target, url, active, index });
  return { openedTabId: tab.id, openedWindowId: tab.windowId };
}

/**
 * Puts tabs just opened (groupTabIds) in a tab group, with those of the group's tabs that were open
 * already (openTabIds) and have no group now, unless the user pinned them. The group is the one they came from (joinGroupId), or
 * the one its open tabs are in, if that has the same name and window; else a new one.
 */
export async function groupArchiveTabs({
  groupTabIds,
  openTabIds = [],
  title,
  color,
  joinGroupId,
}: {
  joinGroupId?: number;
  groupTabIds: number[];
  openTabIds?: number[];
  title: string;
  color: `${chrome.tabGroups.Color}`;
}): Promise<{ success: true }> {
  const tabsOf = async (ids: number[]) =>
    (await Promise.all(ids.map((id) => chrome.tabs.get(id).catch(() => null)))).filter((tab) => tab !== null);
  const opened = await tabsOf(groupTabIds);
  const open = await tabsOf(openTabIds);
  const loose = open.filter(
    (tab) => tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE && !tab.pinned,
  );
  let windowId = opened[0]?.windowId;
  let old: chrome.tabGroups.TabGroup | undefined;
  for (const id of new Set([joinGroupId, ...open.map((tab) => tab.groupId)])) {
    if (id === undefined || id === chrome.tabGroups.TAB_GROUP_ID_NONE) continue;
    const group = await chrome.tabGroups.get(id).catch(() => null);
    if (group && (group.title ?? "") === title && (windowId === undefined || group.windowId === windowId)) {
      old = group;
      break;
    }
  }
  // Grouping never moves a tab to another window: the user may have put it there.
  windowId ??= old?.windowId ?? loose[0]?.windowId;
  const tabIds = [...opened, ...loose.filter((tab) => tab.windowId === windowId)].map(
    (tab) => tab.id as number,
  ) as [number, ...number[]];
  if (tabIds.length === 0) return { success: true };
  if (old) {
    await chrome.tabs.group({ tabIds, groupId: old.id });
    return { success: true };
  }
  const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
  await chrome.tabGroups.update(groupId, { title, color });
  return { success: true };
}
