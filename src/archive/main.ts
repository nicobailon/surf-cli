// The archive page: finds, reopens and forgets saved pages. It reads and changes the archive only by
// asking the service worker, which asks the native host. Everything a web page wrote (titles,
// excerpts, addresses) is put in as text, never as HTML.
import { type ArchiveSaveNotice, saveNoticeKey } from "./save-notice";

type SavedPage = {
  id: string;
  url: string;
  site: string | null;
  savedAt: string;
  saved: "text" | "link";
  linkReason?: string;
  group: { id: string; name?: string; color?: string; size: number };
  pageContent: { title: string; excerpt?: string };
};
type SearchReply = {
  total: number;
  pages: SavedPage[];
  sites: Array<{ site: string; count: number }>;
};

const PAGE_SIZE = 50;
const SITES_SHOWN = 8;
const DAY_MS = 86_400_000;
const PERIODS: Array<[string, number]> = [
  ["Past day", 1],
  ["Past week", 7],
  ["Past month", 30],
  ["Past year", 365],
];
const GROUP_COLORS: Record<string, string> = {
  grey: "#7a8287",
  blue: "#3b78e7",
  red: "#d93f34",
  yellow: "#e2a400",
  green: "#2b8a4b",
  pink: "#d3478f",
  purple: "#8f52cc",
  cyan: "#168a96",
  orange: "#e8812c",
};

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const searchBox = byId<HTMLInputElement>("search");
const results = byId("results");

let site: string | undefined;
let days: number | undefined;
let shown: SavedPage[] = [];
let latestSearch = 0;
let drawn = "";

async function ask<T>(command: string, args: object): Promise<T> {
  const reply = await chrome.runtime.sendMessage({ type: "ARCHIVE_PAGE_REQUEST", command, args });
  if (!reply || reply.error) throw new Error(reply?.error ?? "Surf didn't answer");
  return reply.result;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
}

/** The items under each key, keys in the order they first appear. */
function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const savedTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(new Date(iso).getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
  });

function showError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  byId("notice").replaceChildren(
    el("div", { className: "notice failed", role: "alert" }, el("p", {}, message)),
  );
}

/** A button that does something slow: it can't be pressed twice, and a failure is shown. */
function action(label: string, run: () => Promise<unknown>, className = ""): HTMLButtonElement {
  const button = el("button", { type: "button", className }, label);
  button.addEventListener("click", () => {
    button.disabled = true;
    run()
      .catch(showError)
      .finally(() => {
        button.disabled = false;
      });
  });
  return button;
}

/** Asks before something that can't be taken back; the label chosen, or "" for none. */
function confirmWith(text: string, choices: string[]): Promise<string> {
  const dialog = byId<HTMLDialogElement>("confirm");
  byId("confirm-text").textContent = text;
  byId("confirm-buttons").replaceChildren(
    el("button", { value: "" }, "Cancel"),
    ...choices.map((label) => el("button", { value: label, className: "solid danger" }, label)),
  );
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true });
  });
}

async function reopen(ids: string[], active: boolean): Promise<void> {
  const { id: windowId } = await chrome.windows.getCurrent();
  const { failed } = await ask<{ failed: Array<{ reason: string }> }>("restore", {
    ids,
    windowId,
    active,
  });
  if (failed.length > 0) {
    throw new Error(`${plural(failed.length, "page")} didn't open: ${failed[0].reason}`);
  }
}

async function forget(what: object, text: string, choices = ["Forget"]): Promise<void> {
  const choice = await confirmWith(text, choices);
  if (!choice) return;
  await ask("forget", { ...what, textOnly: choice === "Forget its text" });
  await search();
}

function excerptOf(text: string): HTMLParagraphElement {
  // The words that matched are between these two control characters.
  const parts = text.split(/([\u0002\u0003])/);
  const excerpt = el("p", { className: "excerpt" });
  let marked = false;
  for (const part of parts) {
    if (part === "\u0002" || part === "\u0003") marked = part === "\u0002";
    else if (part) excerpt.append(marked ? el("mark", {}, part) : part);
  }
  return excerpt;
}

function pageItem(page: SavedPage): HTMLLIElement {
  const { title, excerpt } = page.pageContent;
  const link = el("a", { href: "#", title: page.url }, title || page.url);
  // A real address lets the browser's own open-in-new-tab work. Only a web address: Chrome doesn't
  // open its own pages from a link, and Surf opens those.
  if (/^https?:/i.test(page.url)) link.href = page.url;
  link.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    reopen([page.id], true).catch(showError);
  });
  // Most pages' text opens with their title, which is right above it. A group without a name shows its time.
  const summary = excerpt?.startsWith(title) ? excerpt.slice(title.length).trim() : excerpt;
  const facts = [
    page.site ?? page.url,
    ...(page.group.name ? [savedTime(page.savedAt)] : []),
    ...(page.saved === "link" ? [`link only: ${page.linkReason ?? "no text"}`] : []),
  ];
  return el(
    "li",
    {},
    el(
      "div",
      { className: "page" },
      link,
      el("div", { className: "meta" }, facts.join(" · ")),
      ...(summary ? [excerptOf(summary)] : []),
    ),
    action(
      "Forget",
      () =>
        forget(
          { ids: [page.id] },
          `Forget “${title || page.url}”? This can't be undone.`,
          page.saved === "text" ? ["Forget its text", "Forget page"] : ["Forget page"],
        ),
      "quiet",
    ),
  );
}

function groupSection(pages: SavedPage[]): HTMLElement {
  const { id, name, color, size } = pages[0].group;
  const label = name ?? savedTime(pages[0].savedAt);
  const head = el("div", { className: "group-head" });
  if (color) {
    const dot = el("span", { className: "dot", title: `${color} tab group` });
    dot.style.background = GROUP_COLORS[color] ?? GROUP_COLORS.grey;
    head.append(dot);
  }
  head.append(
    el("h2", {}, label),
    action(size === 1 ? "Reopen" : `Reopen all ${size}`, () => reopen([id], false)),
    action(
      "Forget group",
      () => forget({ ids: [id] }, `Forget all ${plural(size, "page")} in “${label}”? This can't be undone.`),
      "quiet",
    ),
  );
  return el("section", {}, head, el("ul", { className: "pages" }, ...pages.map(pageItem)));
}

/** One line of the filter column: pressed when it is on, and pressing it again turns it off. */
function filter(label: string, on: boolean, toggle: () => void, count?: number): HTMLButtonElement {
  const button = el(
    "button",
    { type: "button", className: "filter" },
    label,
    ...(count === undefined ? [] : [el("span", {}, String(count))]),
  );
  button.setAttribute("aria-pressed", String(on));
  button.addEventListener("click", () => {
    toggle();
    search().catch(showError);
  });
  return button;
}

function siteFilters(sites: SearchReply["sites"]): Node[] {
  const listed = sites.slice(0, SITES_SHOWN);
  if (site && !listed.some((item) => item.site === site)) {
    listed.unshift(sites.find((item) => item.site === site) ?? { site, count: 0 });
  }
  const lines: Node[] = listed.map(({ site: name, count }) =>
    filter(
      name,
      name === site,
      () => {
        site = name === site ? undefined : name;
      },
      count,
    ),
  );
  if (site) {
    const named = site;
    lines.push(
      action(
        `Forget all from ${named}`,
        () =>
          forget(
            { site: named },
            `Forget every page saved from ${named} and its subdomains, in every group? This can't be undone.`,
          ),
        "danger",
      ),
    );
  }
  return lines;
}

const periodFilters = () =>
  PERIODS.map(([label, length]) =>
    filter(label, length === days, () => {
      days = length === days ? undefined : length;
    }),
  );

function render(reply: SearchReply): void {
  byId("total").textContent = plural(reply.total, "page");
  byId("sites").replaceChildren(...siteFilters(reply.sites));
  byId("saved").replaceChildren(...periodFilters());
  const groups = groupBy(shown, (page) => page.group.id);
  const filtered = Boolean(searchBox.value.trim() || site || days);
  results.replaceChildren(
    ...[...groups.values()].map(groupSection),
    ...(shown.length === 0
      ? [
          el(
            "p",
            { className: "empty muted" },
            filtered
              ? "No saved pages match."
              : "Nothing saved yet. Click the Surf icon to save this window's tabs and close them; select several tabs first to save only those.",
          ),
        ]
      : []),
    ...(shown.length < reply.total
      ? [action(`Show more (${reply.total - shown.length} left)`, () => search(shown.length), "more")]
      : []),
  );
}

async function search(offset = 0): Promise<void> {
  const number = ++latestSearch;
  const reply = await ask<SearchReply>("search", {
    query: searchBox.value.trim() || undefined,
    site,
    since: days ? Date.now() - days * DAY_MS : undefined,
    limit: PAGE_SIZE,
    offset,
  });
  // An older search can answer after a newer one.
  if (number !== latestSearch) return;
  // Coming back to the page searches again; the same answer keeps the list, its scroll and its focus.
  const answer = JSON.stringify([searchBox.value, site, days, offset, reply]);
  if (answer === drawn) return;
  drawn = answer;
  shown = offset === 0 ? reply.pages : [...shown, ...reply.pages];
  render(reply);
}

function noticeBox(notice: ArchiveSaveNotice, key: string): HTMLElement {
  if (notice.state === "saving") {
    return el("div", { className: "notice" }, el("p", {}, "Saving your tabs…"));
  }
  const dismiss = action("Dismiss", () => chrome.storage.session.remove(key));
  if (notice.state === "failed") {
    return el("div", { className: "notice failed" }, el("p", {}, notice.error), dismiss);
  }
  const { saved, closed, open, closeError } = notice;
  const headline =
    saved === 0
      ? "Nothing to save in that window."
      : closeError
        ? `Saved ${plural(saved, "tab")}, but Chrome didn't confirm closing them.`
        : closed === saved
          ? `Saved and closed ${plural(saved, "tab")}.`
          : `Saved ${plural(saved, "tab")}, closed ${closed}.`;
  const reasons = [...groupBy(open, (reason) => reason)].map(([reason, tabs]) =>
    el("li", {}, `${reason}${tabs.length > 1 ? ` (${tabs.length} tabs)` : ""}`),
  );
  return el(
    "div",
    { className: "notice" },
    el(
      "div",
      {},
      el("p", {}, headline),
      ...(reasons.length > 0 ? [el("p", { className: "muted" }, "Left open:"), el("ul", {}, ...reasons)] : []),
    ),
    dismiss,
  );
}

async function showNotice(): Promise<void> {
  // Asked each time: the page's tab can be dragged to another window.
  const { id } = await chrome.windows.getCurrent();
  const key = saveNoticeKey(id as number);
  const { [key]: notice } = await chrome.storage.session.get(key);
  byId("notice").replaceChildren(...(notice ? [noticeBox(notice as ArchiveSaveNotice, key)] : []));
}

let typing: ReturnType<typeof setTimeout> | undefined;
searchBox.addEventListener("input", () => {
  clearTimeout(typing);
  typing = setTimeout(() => search().catch(showError), 150);
});
// The archive also changes from the command line and other windows' pages. A list the user has
// scrolled further into stays as it is.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && shown.length <= PAGE_SIZE) search().catch(showError);
});
chrome.storage.session.onChanged.addListener(() => {
  showNotice()
    .then(() => search())
    .catch(showError);
});

showNotice()
  .then(() => search())
  .catch(showError);
