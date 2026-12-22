// The archive page: finds, reopens and forgets saved pages. It reads and changes the archive only by
// asking the service worker, which asks the native host. Everything a web page wrote (titles,
// excerpts, addresses) is put in as text, never as HTML.
import { type ArchiveSaveNotice, SAVE_NOTICE_PREFIX, saveNoticeKey } from "./save-notice";

type SavedPage = {
  id: string;
  url: string;
  /** The address is longer than what is here. */
  urlCut?: true;
  site: string | null;
  savedAt: string;
  saved: "text" | "link";
  linkReason?: string;
  tags: string[];
  note?: string;
  group: { id: string; name?: string; color?: string; size: number };
  pageContent: { title: string; excerpt?: string };
};
type SearchReply = {
  total: number;
  pages: SavedPage[];
  sites: Array<{ site: string; count: number }>;
  tags: Array<{ tag: string; count: number }>;
  groups: string[];
};

// The host gives this many pages at a time.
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
let tag: string | undefined;
/** The ids of the pages ticked, for Move to and Add tag. */
const selected = new Set<string>();
let days: number | undefined;
let shown: SavedPage[] = [];
let total = 0;
let latestSearch = 0;
let drawn = "";

async function ask<T>(command: string, args: object): Promise<T> {
  const reply = await chrome.runtime.sendMessage({ type: "ARCHIVE_PAGE_REQUEST", command, args });
  if (!reply || reply.error) throw new Error(reply?.error ?? "Surf didn't answer");
  byId("error").replaceChildren();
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
  byId("error").replaceChildren(el("div", { className: "notice failed" }, el("p", {}, message)));
}

/** Names a control, so that keepFocus finds it again after a redraw. */
function keyed<T extends HTMLElement>(element: T, key: string): T {
  element.dataset.key = key;
  return element;
}

/**
 * Redraws part of the page. Keyboard focus that was on a control in it moves to the control now at
 * `next`, else to the same one, else (it is gone) to the results.
 */
function keepFocus(draw: () => void, next?: string): void {
  const focused = document.activeElement as HTMLElement | null;
  draw();
  if (!focused?.dataset.key || focused.isConnected) return;
  const key = next ?? focused.dataset.key;
  const again = [...document.querySelectorAll<HTMLElement>("[data-key]")].find((item) => item.dataset.key === key);
  (again ?? results).focus({ preventScroll: true });
}

/**
 * A button that does something slow: pressing it again meanwhile does nothing, and a failure is
 * shown. It isn't disabled, because a disabled button loses the keyboard's focus.
 */
function action(label: string, run: () => Promise<unknown>, className = "", key = label): HTMLButtonElement {
  const button = keyed(el("button", { type: "button", className }, label), key);
  button.addEventListener("click", () => {
    if (button.ariaBusy === "true") return;
    button.ariaBusy = "true";
    run()
      .catch(showError)
      .finally(() => {
        button.ariaBusy = null;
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

/** Asks for a line or a note; null when it is cancelled. */
function askFor(
  label: string,
  save: string,
  field: HTMLInputElement | HTMLTextAreaElement,
): Promise<string | null> {
  const dialog = byId<HTMLDialogElement>("write");
  field.setAttribute("aria-label", label);
  byId("write-form").replaceChildren(
    el("p", {}, label),
    field,
    // First, so that Enter in the field saves.
    el("button", { value: "save", className: "solid" }, save),
    el("button", { value: "", formNoValidate: true }, "Cancel"),
  );
  dialog.returnValue = "";
  dialog.showModal();
  field.focus();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue ? field.value : null), {
      once: true,
    });
  });
}

const lineField = (list: string, maxLength: number) => {
  const field = el("input", { type: "text", required: true, maxLength });
  field.setAttribute("list", list);
  return field;
};

/**
 * Changes the archive and shows the result, in a list as long as the one there was. The keyboard's
 * focus goes to `next` when the button pressed goes with the change.
 */
async function change(command: string, args: object, next?: string): Promise<void> {
  await ask(command, args);
  await search(0, shown.length, next);
}

async function changeSelected(command: string, args: object): Promise<void> {
  const ids = [...selected];
  await ask(command, { ids, ...args });
  selected.clear();
  await search(0, shown.length);
  // The same answer draws nothing, as when the pages had the tag already.
  drawSelection();
  // The button that was pressed is disabled now, which takes the keyboard's focus from it.
  results.focus({ preventScroll: true });
}

async function moveSelected(): Promise<void> {
  const group = await askFor(
    `Move ${plural(selected.size, "page")} to which group? A new name makes a new group.`,
    "Move",
    lineField("group-names", 200),
  );
  if (group !== null) await changeSelected("move", { group });
}

async function tagSelected(): Promise<void> {
  const tags = await askFor(
    `Tag ${plural(selected.size, "page")} with what? Separate tags with commas.`,
    "Add",
    lineField("tag-names", 200),
  );
  if (tags !== null) await changeSelected("tag", { add: tags.split(",").filter((name) => name.trim()) });
}

async function editNote(page: SavedPage): Promise<void> {
  const text = await askFor(
    page.note ? "Change the note, or clear it to remove it." : "Add a note. Search finds its words.",
    "Save",
    el("textarea", { value: page.note ?? "", maxLength: 2000 }),
  );
  if (text !== null) await change("note", { id: page.id, text });
}

function tick(key: string, ids: string[], label: string): HTMLInputElement {
  const box = keyed(el("input", { type: "checkbox", checked: ids.every((id) => selected.has(id)) }), `tick ${key}`);
  box.setAttribute("aria-label", label);
  box.addEventListener("change", () => {
    for (const id of ids) {
      if (box.checked) selected.add(id);
      else selected.delete(id);
    }
    drawSelection();
  });
  box.dataset.ids = ids.join(" ");
  return box;
}

/** Shows what is ticked: a group's box follows its pages' boxes, and the buttons need one. */
function drawSelection(): void {
  for (const box of document.querySelectorAll<HTMLInputElement>("input[data-ids]")) {
    box.checked = (box.dataset.ids ?? "").split(" ").every((id) => selected.has(id));
  }
  for (const id of ["move", "add-tag"]) {
    const button = byId<HTMLButtonElement>(id);
    button.disabled = selected.size === 0;
    button.title = selected.size === 0 ? "Tick pages first" : plural(selected.size, "page");
  }
}

function tagChip(page: SavedPage, name: string): HTMLElement {
  const show = keyed(
    el("button", { type: "button", title: `Show pages tagged ${name}` }, name),
    `show ${page.id} ${name}`,
  );
  show.addEventListener("click", () => {
    tag = name;
    search().catch(showError);
  });
  const remove = action(
    "×",
    () => change("tag", { ids: [page.id], remove: [name] }, `note ${page.id}`),
    "",
    `untag ${page.id} ${name}`,
  );
  remove.setAttribute("aria-label", `Remove the tag ${name}`);
  return el("span", { className: "tag" }, show, remove);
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

async function forget(
  what: object,
  text: string,
  choices = ["Forget"],
  after: () => Promise<void> = async () => undefined,
): Promise<void> {
  const choice = await confirmWith(text, choices);
  if (!choice) return;
  await ask("forget", { ...what, textOnly: choice === "Forget its text" });
  await after();
  await search(0, shown.length);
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
  // A link lets the browser's own open-in-new-tab work. It needs the whole address, of a web page:
  // Chrome doesn't open its own pages from a link. Surf opens the others, from a button.
  const isLink = /^https?:/i.test(page.url) && !page.urlCut;
  const heading = { className: "title", title: page.url };
  const link = keyed<HTMLElement>(
    isLink
      ? el("a", { ...heading, href: page.url }, title || page.url)
      : el("button", { ...heading, type: "button" }, title || page.url),
    `open ${page.id}`,
  );
  link.addEventListener("click", (event: MouseEvent) => {
    if (isLink && (event.metaKey || event.ctrlKey || event.shiftKey)) return;
    event.preventDefault();
    reopen([page.id], !(event.metaKey || event.ctrlKey)).catch(showError);
  });
  link.addEventListener("auxclick", (event: MouseEvent) => {
    if (!isLink && event.button === 1) reopen([page.id], false).catch(showError);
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
    tick(page.id, [page.id], `Select ${title || page.url}`),
    el(
      "div",
      { className: "page" },
      link,
      el("div", { className: "meta" }, facts.join(" · ")),
      ...(summary ? [excerptOf(summary)] : []),
      ...(page.note ? [el("p", { className: "note" }, page.note)] : []),
      ...(page.tags.length > 0
        ? [el("div", { className: "tags" }, ...page.tags.map((name) => tagChip(page, name)))]
        : []),
    ),
    action(page.note ? "Edit note" : "Add note", () => editNote(page), "quiet", `note ${page.id}`),
    action(
      "Forget",
      () =>
        forget(
          { ids: [page.id] },
          `Forget “${title || page.url}”? This can't be undone.`,
          page.saved === "text" ? ["Forget its text", "Forget page"] : ["Forget page"],
        ),
      "quiet",
      `forget ${page.id}`,
    ),
  );
}

function groupSection(pages: SavedPage[]): HTMLElement {
  const { id, name, color, size } = pages[0].group;
  const label = name ?? savedTime(pages[0].savedAt);
  const head = el(
    "div",
    { className: "group-head" },
    tick(
      id,
      pages.map((page) => page.id),
      `Select the pages shown in ${label}`,
    ),
  );
  if (color) {
    const dot = el("span", { className: "dot", title: `${color} tab group` });
    dot.style.background = GROUP_COLORS[color] ?? GROUP_COLORS.grey;
    head.append(dot);
  }
  head.append(
    el("h2", {}, label),
    action(size === 1 ? "Reopen" : `Reopen all ${size}`, () => reopen([id], false), "", `reopen ${id}`),
    action(
      "Forget group",
      () => forget({ ids: [id] }, `Forget all ${plural(size, "page")} in “${label}”? This can't be undone.`),
      "quiet",
      `forget ${id}`,
    ),
  );
  return el("section", {}, head, el("ul", { className: "pages" }, ...pages.map(pageItem)));
}

/** One line of the filter column: pressed when it is on, and pressing it again turns it off. */
function filter(
  kind: "tag" | "site" | "period",
  label: string,
  on: boolean,
  toggle: () => void,
  count?: number,
): HTMLButtonElement {
  const button = keyed(
    el(
      "button",
      { type: "button", className: "filter" },
      label,
      ...(count === undefined ? [] : [el("span", {}, String(count))]),
    ),
    `${kind} ${label}`,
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
      "site",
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

function tagFilters(tags: SearchReply["tags"]): Node[] {
  const listed = tags.some((item) => item.tag === tag) || !tag ? tags : [{ tag, count: 0 }, ...tags];
  return listed.map(({ tag: name, count }) =>
    filter(
      "tag",
      name,
      name === tag,
      () => {
        tag = name === tag ? undefined : name;
      },
      count,
    ),
  );
}

const nameOptions = (names: string[]) => names.map((value) => el("option", { value }));

const periodFilters = () =>
  PERIODS.map(([label, length]) =>
    filter("period", label, length === days, () => {
      days = length === days ? undefined : length;
    }),
  );

function render(reply: SearchReply): void {
  byId("total").textContent = plural(reply.total, "page");
  byId("sites").replaceChildren(...siteFilters(reply.sites));
  byId("saved").replaceChildren(...periodFilters());
  byId("tags").replaceChildren(...tagFilters(reply.tags));
  byId("tags-filter").hidden = reply.tags.length === 0 && !tag;
  byId("group-names").replaceChildren(...nameOptions(reply.groups));
  byId("tag-names").replaceChildren(...nameOptions(reply.tags.map((item) => item.tag)));
  for (const id of selected) if (!shown.some((page) => page.id === id)) selected.delete(id);
  const groups = groupBy(shown, (page) => page.group.id);
  const filtered = Boolean(searchBox.value.trim() || site || tag || days);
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
      ? [action(`Show more (${reply.total - shown.length} left)`, () => search(shown.length), "more", "more")]
      : []),
  );
  drawSelection();
}

/** Lists the pages that match, from the start or, for "Show more", from offset on: at least `atLeast` of them, if there are. */
async function search(offset = 0, atLeast = 0, focus?: string): Promise<void> {
  const number = ++latestSearch;
  const filters = {
    query: searchBox.value.trim() || undefined,
    site,
    tag,
    since: days ? Date.now() - days * DAY_MS : undefined,
  };
  const reply = await ask<SearchReply>("search", { ...filters, offset });
  // An older search can answer after a newer one.
  if (number !== latestSearch) return;
  // Pages were saved or forgotten elsewhere since the list began, so its next part isn't at this offset.
  if (offset > 0 && reply.total !== total) return search();
  const { pages } = reply;
  while (pages.length < Math.min(atLeast, reply.total)) {
    const part = await ask<SearchReply>("search", { ...filters, offset: pages.length });
    if (number !== latestSearch) return;
    if (part.pages.length === 0) break;
    pages.push(...part.pages);
  }
  // Coming back to the page searches again; the same answer keeps the list, its scroll and its focus.
  const answer = JSON.stringify([searchBox.value, site, tag, days, offset, reply]);
  if (answer === drawn) return;
  drawn = answer;
  const listed = new Map((offset === 0 ? [] : shown).map((page) => [page.id, page]));
  const first = pages.find((page) => !listed.has(page.id));
  for (const page of pages) listed.set(page.id, page);
  shown = [...listed.values()];
  total = reply.total;
  // After "Show more", the keyboard goes on from the first page it added.
  const next = offset > 0 && first ? `open ${first.id}` : focus;
  keepFocus(() => render(reply), next);
}

const reasonList = (reasons: string[], noun: string) =>
  el(
    "ul",
    {},
    ...[...groupBy(reasons, (reason) => reason)].map(([reason, same]) =>
      el("li", {}, `${reason}${same.length > 1 ? ` (${same.length} ${noun}s)` : ""}`),
    ),
  );

/** Reopens a save's closed tabs. `open` are its pages whose tabs an earlier try brought back. */
async function undoSave(id: string, key: string, open: string[] = []): Promise<void> {
  const { reopened, stillOpen, failed } = await ask<{
    reopened: string[];
    stillOpen: string[];
    failed: Array<{ id?: string; reason: string }>;
  }>("undo", { id });
  const undone: ArchiveSaveNotice = {
    state: "undone",
    ids: [...open, ...reopened, ...stillOpen],
    failed: failed.map(({ reason }) => reason),
    // A tab group that didn't come back has no id, and nothing is left to retry for it.
    ...(failed.some((item) => item.id) ? { retry: id } : {}),
  };
  await chrome.storage.session.set({ [key]: undone });
}

function noticeBox(notice: ArchiveSaveNotice, key: string): HTMLElement {
  if (notice.state === "saving") {
    return el("div", { className: "notice" }, el("p", {}, "Saving your tabs…"));
  }
  const dismiss = action("Dismiss", () => chrome.storage.session.remove(key));
  if (notice.state === "failed") {
    return el("div", { className: "notice failed" }, el("p", {}, notice.error), dismiss);
  }
  if (notice.state === "undone") {
    const { ids, failed, retry } = notice;
    return el(
      "div",
      { className: "notice" },
      el(
        "div",
        {},
        el(
          "p",
          {},
          ids.length === 0
            ? "No tab was reopened."
            : `${plural(ids.length, "tab")} ${ids.length === 1 ? "is" : "are"} open again. The archive keeps ${ids.length === 1 ? "its page" : "their pages"}.`,
        ),
        ...(failed.length > 0
          ? [el("p", { className: "muted" }, "Not reopened:"), reasonList(failed, "tab")]
          : []),
      ),
      el(
        "div",
        {},
        ...(retry ? [action("Try again", () => undoSave(retry, key, ids))] : []),
        ...(ids.length > 0
          ? [
              action("Forget those pages", () =>
                forget(
                  { ids },
                  `Forget the ${plural(ids.length, "page")} this save made? This can't be undone.`,
                  ["Forget"],
                  () => chrome.storage.session.remove(key),
                ),
              ),
            ]
          : []),
        dismiss,
      ),
    );
  }
  const { id, saved, closed, open, closeError } = notice;
  const undo =
    id && (closed > 0 || closeError)
      ? [action("Undo", () => undoSave(id, key))]
      : [];
  const headline =
    saved === 0
      ? "Nothing to save in that window."
      : closeError
        ? `Saved ${plural(saved, "tab")}, but Chrome didn't confirm closing them.`
        : closed === saved
          ? `Saved and closed ${plural(saved, "tab")}.`
          : `Saved ${plural(saved, "tab")}, closed ${closed}.`;

  return el(
    "div",
    { className: "notice" },
    el(
      "div",
      {},
      el("p", {}, headline),
      ...(open.length > 0
        ? [el("p", { className: "muted" }, "Left open:"), reasonList(open, "tab")]
        : []),
    ),
    el("div", {}, ...undo, dismiss),
  );
}

/** Shows this window's notice, and returns its key. */
async function showNotice(): Promise<string> {
  // Asked each time: the page's tab can be dragged to another window.
  const { id } = await chrome.windows.getCurrent();
  const key = saveNoticeKey(id as number);
  const { [key]: notice } = await chrome.storage.session.get(key);
  keepFocus(() =>
    byId("notice").replaceChildren(...(notice ? [noticeBox(notice as ArchiveSaveNotice, key)] : [])),
  );
  return key;
}

/** Searches again for what changed elsewhere, unless the user has gone further into the list. */
async function refresh(): Promise<void> {
  if (shown.length <= PAGE_SIZE) await search();
}

async function onSessionChange(changes: Record<string, chrome.storage.StorageChange>): Promise<void> {
  const notices = Object.keys(changes).filter((key) => key.startsWith(SAVE_NOTICE_PREFIX));
  if (notices.length === 0) return;
  const own = await showNotice();
  const ended = notices.filter((key) => {
    const notice = changes[key].newValue as ArchiveSaveNotice | undefined;
    // A save changes the archive; an undo doesn't.
    return notice?.state === "done" || notice?.state === "failed";
  });
  if (ended.includes(own)) await search();
  else if (ended.length > 0) await refresh();
}

byId("move").addEventListener("click", () => moveSelected().catch(showError));
byId("add-tag").addEventListener("click", () => tagSelected().catch(showError));

let typing: ReturnType<typeof setTimeout> | undefined;
searchBox.addEventListener("input", () => {
  clearTimeout(typing);
  typing = setTimeout(() => search().catch(showError), 150);
});
// The archive also changes from the command line and other windows' pages.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh().catch(showError);
});
// Session storage holds more than the notices, such as the refs of pages an agent reads.
chrome.storage.session.onChanged.addListener((changes) => {
  onSessionChange(changes).catch(showError);
});

showNotice()
  .then(() => search())
  .catch(showError);
