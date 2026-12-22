/** What the last click on the toolbar icon, or its Undo, did in a window, kept in session storage for that window's archive page. */
export type ArchiveSaveNotice =
  | { state: "saving" }
  | { state: "failed"; error: string }
  | { state: "done"; id?: string; saved: number; closed: number; open: string[]; closeError?: string }
  /** ids: the pages whose tabs are open again. retry: the save, when some of its tabs didn't open. */
  | { state: "undone"; ids: string[]; failed: string[]; retry?: string };

export const SAVE_NOTICE_PREFIX = "archiveSave:";
export const saveNoticeKey = (windowId: number): string => `${SAVE_NOTICE_PREFIX}${windowId}`;
