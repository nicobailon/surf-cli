/** What the last click on the toolbar icon did, kept in session storage for the archive page to show. */
export type ArchiveSaveNotice =
  | { state: "saving" }
  | { state: "failed"; error: string }
  | { state: "done"; saved: number; closed: number; open: string[]; closeError?: string };

export const SAVE_NOTICE_KEY = "archiveSave";
