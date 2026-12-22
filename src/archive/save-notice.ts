/** What the last click on the toolbar icon, or its Undo, did in a window, kept in session storage for that window's archive page. */
export type ArchiveSaveNotice =
  | { state: "saving" }
  | { state: "failed"; error: string }
  | { state: "done"; id?: string; saved: number; closed: number; open: string[]; closeError?: string }
  | { state: "undone"; ids: string[]; failed: string[] };

export const SAVE_NOTICE_PREFIX = "archiveSave:";
export const saveNoticeKey = (windowId: number): string => `${SAVE_NOTICE_PREFIX}${windowId}`;
