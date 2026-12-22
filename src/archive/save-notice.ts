/** What the last click on the toolbar icon did in a window, kept in session storage for that window's archive page. */
export type ArchiveSaveNotice =
  | { state: "saving" }
  | { state: "failed"; error: string }
  | { state: "done"; saved: number; closed: number; open: string[]; closeError?: string };

export const SAVE_NOTICE_PREFIX = "archiveSave:";
export const saveNoticeKey = (windowId: number): string => `${SAVE_NOTICE_PREFIX}${windowId}`;
