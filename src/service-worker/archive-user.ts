// What the user does with the archive: the toolbar icon's click, and the archive page's requests.
// Both ask the native host, which runs them by the same rules as an agent's commands.
import { type ArchiveSaveNotice, SAVE_NOTICE_KEY } from "../archive/save-notice";
import { sendToNativeHost } from "../native/port-manager";
import { archivePageUrl, listArchiveTabs, openArchivePage } from "./archive";

const REQUEST_TIMEOUT_MS = 30_000;
// Reading hundreds of tabs takes a while: a page may take 3 s not to answer.
const LONG_REQUEST_TIMEOUT_MS = 10 * 60_000;

async function askHost(command: string, args: object): Promise<any> {
  const slow = command === "save" || command === "restore";
  const reply = await sendToNativeHost(
    { type: "ARCHIVE_REQUEST", command, args },
    slow ? LONG_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
  ).catch((error: Error) => {
    throw error.message === "Native host not connected"
      ? new Error("Surf's native host isn't running. Run surf doctor in a terminal to see why.")
      : error;
  });
  if (reply.error) throw new Error(reply.error);
  return reply.result;
}

/** Answers the archive page. A web page's content script can send messages too, so the sender is checked. */
export async function handleArchivePageRequest(
  { command, args }: { command: string; args: object },
  sender: chrome.runtime.MessageSender,
): Promise<{ result: unknown }> {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(archivePageUrl())) {
    throw new Error("Only Surf's archive page can ask for this");
  }
  return { result: await askHost(command, args) };
}

const setNotice = (notice: ArchiveSaveNotice) =>
  chrome.storage.session.set({ [SAVE_NOTICE_KEY]: notice });

let saving = false;

/** The icon's click: saves and closes the window's tabs, or its selected ones, and shows the archive. */
export async function saveFromIcon({ windowId, incognito }: { windowId: number; incognito: boolean }): Promise<void> {
  if (saving) {
    await openArchivePage(windowId);
    return;
  }
  saving = true;
  try {
    // Listed first: opening the archive page ends the window's selection.
    const { tabs } = await listArchiveTabs({ windowId });
    const pageId = await openArchivePage(windowId);
    const tabIds = tabs.filter((tab) => !tab.archivePage && tab.tabId !== pageId).map((tab) => tab.tabId);
    if (incognito) {
      await setNotice({ state: "failed", error: "Tabs in an incognito window are never saved, so they are still open." });
    } else if (tabIds.length === 0) {
      await chrome.storage.session.remove(SAVE_NOTICE_KEY);
    } else {
      await setNotice({ state: "saving" });
      await setNotice({ state: "done", ...(await askHost("save", { tabs: tabIds, close: true })) });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await setNotice({ state: "failed", error: `The save stopped: ${reason} Tabs that weren't saved are still open.` });
  } finally {
    saving = false;
  }
}
