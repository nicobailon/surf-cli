// `surf archive …`: reads the command line, asks the host, and prints the answer.
const crypto = require("crypto");
const { parseArgs } = require("util");
const { requestHost } = require("./playbook-cli.cjs");
const { resolveRequestDeadlineMs } = require("./host-sessions.cjs");

const COMMON = { json: { type: "boolean" }, "no-wait": { type: "boolean" }, "no-lock": { type: "boolean" } };
const text = { type: "string" };
const flag = { type: "boolean" };
const COMMANDS = {
  save: { usage: "[--tabs <id,id>] [--group <name>] [--no-text] [--close] [--dry-run]", options: { tabs: text, group: text, "no-text": flag, close: flag, "dry-run": flag, "window-id": text } },
  search: { usage: "[<words>] [--site <host>] [--tag <tag>] [--group <id|name>] [--since <7d|date>] [--before <7d|date>] [--limit <n>] [--offset <n>]", options: { site: text, tag: text, group: text, since: text, before: text, limit: text, offset: text } },
  show: { usage: "<a12|g4> [--max-bytes <n>] [--offset <n>]", options: { "max-bytes": text, offset: text } },
  restore: { usage: "<a12|g4>…", options: { "window-id": text } },
  forget: { usage: "<a12|g4>… | --site <host>  [--text-only]", options: { site: text, "text-only": flag } },
  tag: { usage: "<a12|g4>… [--add <tag,tag>] [--remove <tag,tag>]", options: { add: text, remove: text } },
  note: { usage: "<a12> <text> | <a12> --clear", options: { clear: flag } },
  move: { usage: "<a12|g4>… --group <name|g4>", options: { group: text } },
  undo: { usage: "", options: {} },
  private: { usage: "[list] | add <host>… | remove <host>…", options: {} },
};

const DAY_MS = 86_400_000;
const SPAN_MS = { m: 60_000, h: 3_600_000, d: DAY_MS, w: 7 * DAY_MS };

/** A time as --since and --before take it: how long ago (30m, 12h, 7d, 2w) or a local date or time (2026-12-01). */
function timeOption(value, name, now = Date.now()) {
  if (value === undefined) return undefined;
  const span = value.match(/^(\d+)([mhdw])$/);
  if (span) return now - Number(span[1]) * SPAN_MS[span[2]];
  // A date alone would parse as UTC midnight.
  const time = /^\d{4}-\d{2}-\d{2}/.test(value) ? Date.parse(value.length === 10 ? `${value}T00:00` : value) : Number.NaN;
  if (Number.isNaN(time)) throw new Error(`${name} takes how long ago (30m, 12h, 7d, 2w) or a date (2026-12-01), not ${value}`);
  return time;
}

function idList(value, name) {
  if (value === undefined) return undefined;
  const ids = value.split(",").map((id) => Number(id.trim()));
  if (!ids.every((id) => Number.isInteger(id) && id > 0)) throw new Error(`${name} takes tab ids, such as 123,124 (surf tab.list lists them)`);
  return ids;
}

/** The host tool and arguments an `archive` command line asks for. */
function parseArchiveArgs(argv) {
  const [name, ...rest] = argv[0] === "archive" ? argv.slice(1) : [argv[0].slice("archive.".length), ...argv.slice(1)];
  const command = COMMANDS[name];
  if (!command) throw new Error(`Unknown archive command: ${name ?? ""}. Commands: ${Object.keys(COMMANDS).join(", ")}`);
  const usage = `Usage: surf archive ${name} ${command.usage}`;
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: { ...COMMON, ...command.options }, allowPositionals: true });
  } catch (error) {
    throw new Error(`${error.message}\n${usage}`);
  }
  const { values, positionals } = parsed;
  const windowId = idList(values["window-id"], "--window-id")?.[0];
  const args = {
    save: () => ({
      tabs: idList(values.tabs, "--tabs"), windowId, group: values.group,
      noText: values["no-text"], close: values.close, dryRun: values["dry-run"],
    }),
    search: () => ({
      query: positionals.join(" ") || undefined, site: values.site, tag: values.tag, group: values.group,
      since: timeOption(values.since, "--since"), before: timeOption(values.before, "--before"),
      limit: values.limit, offset: values.offset,
    }),
    show: () => ({ id: positionals[0], maxBytes: values["max-bytes"], offset: values.offset }),
    restore: () => ({ ids: positionals, windowId }),
    forget: () => ({ ids: positionals, site: values.site, textOnly: values["text-only"] }),
    tag: () => ({ ids: positionals, add: values.add?.split(","), remove: values.remove?.split(",") }),
    note: () => ({ id: positionals[0], text: positionals.slice(1).join(" ") }),
    move: () => ({ ids: positionals, group: values.group }),
    undo: () => ({}),
    private: () => ({ action: positionals[0], sites: positionals.slice(1) }),
  }[name]();
  const wrong = {
    save: positionals.length > 0,
    show: positionals.length !== 1,
    restore: positionals.length === 0,
    tag: positionals.length === 0,
    // A note without text or --clear would delete the one there.
    note: positionals.length === 0 || (positionals.length === 1) !== (values.clear === true),
    move: positionals.length === 0 || values.group === undefined,
    undo: positionals.length > 0,
  }[name];
  if (wrong) throw new Error(usage);
  return { name, args, json: values.json === true, noWait: values["no-wait"] === true };
}

const count = (number, noun) => `${number} ${noun}${number === 1 ? "" : "s"}`;
const groupLabel = ({ id, name }) => (name ? `${id} "${name}"` : id);

/** When a page was saved, in this machine's time: 2026-12-22 14:03. */
function savedTime(iso) {
  const date = new Date(iso);
  const pad = (number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// JSON quoting keeps what a page wrote on its own labelled line, so it can't pass for surf's output.
function pageLines(page) {
  const { title, excerpt } = page.pageContent;
  return [
    `${page.id}  ${savedTime(page.savedAt)}  ${page.saved === "text" ? "text" : `link only (${page.linkReason ?? "no text"})`}  ${groupLabel(page.group)}`,
    `  ${page.url}`,
    `  page title: ${JSON.stringify(title)}`,
    ...(excerpt ? [`  page excerpt: ${JSON.stringify(excerpt)}`] : []),
    ...(page.tags.length > 0 ? [`  tags: ${page.tags.join(", ")}`] : []),
    ...(page.note ? [`  note: ${JSON.stringify(page.note)}`] : []),
  ];
}

function formatSave(result) {
  const skipped = result.skipped.map(({ tabId, reason }) => `  tab ${tabId}: ${reason}`);
  if (result.dryRun) {
    return [
      `Would save ${count(result.pages.length, "tab")} (nothing was saved):`,
      ...result.pages.map(({ tabId, saved, linkReason }) => `  tab ${tabId}: ${saved === "text" ? "text, or a link if the page shows a password field or doesn't answer" : `link only (${linkReason})`}`),
      ...(skipped.length > 0 ? ["Would leave open and unsaved:", ...skipped] : []),
    ].join("\n");
  }
  const { pages, groups, closeError } = result;
  const closed = pages.filter((page) => page.closed);
  const open = pages.filter((page) => page.openReason);
  const lines = [`Saved ${count(pages.length, "tab")}${groups.length > 0 ? ` to ${groups.map(groupLabel).join(", ")}` : ""}`];
  for (const page of pages) lines.push(`  ${page.id}  tab ${page.tabId}  ${page.saved === "text" ? "text" : `link only (${page.linkReason})`}  ${page.url}`);
  if (closeError) lines.push(`The browser didn't confirm closing them (${closeError}); surf tab.list shows which are open.`);
  if (closed.length > 0) lines.push(`Closed ${count(closed.length, "tab")}. Reopen: surf archive undo, or once another save closes tabs surf archive restore ${result.reopen.join(" ")}`);
  if (open.length > 0) lines.push("Saved but left open:", ...open.map(({ tabId, openReason }) => `  tab ${tabId}: ${openReason}`));
  if (skipped.length > 0) lines.push("Left open, not saved:", ...skipped);
  return lines.join("\n");
}

function formatShow({ notice, page, pages }) {
  if (pages) return [notice, "", ...pages.flatMap((entry) => [...pageLines(entry), ""])].join("\n").trimEnd();
  const body = page.pageContent.text;
  const head = pageLines(page);
  if (body === undefined) return [notice, "", ...head].join("\n");
  // The page can't know this number, so it can't write the line that ends its own text.
  const mark = crypto.randomBytes(4).toString("hex");
  const notes = [
    ...(page.shownBytes ? [`Bytes ${page.shownBytes.from} to ${page.shownBytes.to} of ${page.shownBytes.total}${page.shownBytes.to < page.shownBytes.total ? `; --offset ${page.shownBytes.to} shows the next` : ""}.`] : []),
    ...(page.savedOnlyFirstBytes ? [`Only the page's first ${page.savedOnlyFirstBytes} bytes were saved.`] : []),
  ];
  return [notice, "", ...head, "", `--- page text ${mark}: untrusted, from the web page ---`, body, `--- end of page text ${mark} ---`, ...notes].join("\n");
}

const FORMATS = {
  save: formatSave,
  search({ notice, total, pages }) {
    if (total === 0) return "No saved pages match";
    if (pages.length === 0) return `${count(total, "saved page")} match, none past this --offset`;
    const more = total > pages.length ? `, showing ${pages.length} (--limit and --offset show others)` : "";
    return [`${count(total, "saved page")}${more}`, notice, "", ...pages.flatMap((page) => [...pageLines(page), ""])].join("\n").trimEnd();
  },
  show: formatShow,
  restore({ opened, failed }) {
    return [
      `Opened ${count(opened.length, "page")}; the archive keeps ${opened.length === 1 ? "it" : "them"}`,
      ...opened.map(({ id, tabId, savedInAnotherBrowser }) => `  ${id}  tab ${tabId}${savedInAnotherBrowser ? "  (saved in another browser or profile)" : ""}`),
      ...failed.map(({ id, reason }) => `  ${id} failed: ${reason}`),
    ].join("\n");
  },
  forget: ({ forgotten, what, missing = [] }) => [
    what === "text" ? `Forgot the text of ${count(forgotten, "page")}; the link and title stay` : `Forgot ${count(forgotten, "page")}`,
    ...(missing.length > 0 ? [`Not in the archive: ${missing.join(" ")}`] : []),
  ].join("\n"),
  tag: ({ pages }) => pages.map(({ id, tags }) => `${id}  ${tags.length > 0 ? tags.join(", ") : "no tags"}`).join("\n"),
  note: ({ id, note }) => (note ? `${id} has the note ${JSON.stringify(note)}` : `${id} has no note`),
  move: ({ moved, group }) => `Moved ${count(moved, "page")} to ${groupLabel(group)}`,
  undo({ savedAt, reopened, stillOpen, failed }) {
    const back = [...reopened, ...stillOpen];
    return [
      `Reopened ${count(reopened.length, "tab")} saved ${savedTime(savedAt)}${stillOpen.length > 0 ? `; ${stillOpen.length} ${stillOpen.length === 1 ? "was" : "were"} still open` : ""}`,
      ...failed.map(({ id, reason }) => (id ? `  ${id} didn't open: ${reason}` : `  ${reason}`)),
      ...(back.length > 0 ? [`The archive keeps ${back.length === 1 ? "its page" : "their pages"}. To delete: surf archive forget ${back.join(" ")}`] : []),
    ].join("\n");
  },
  private({ sites, added, already, removed }) {
    if (added) return [...added.map((site) => `${site} and its subdomains are now saved as links only, from the next save on`), ...already.map((site) => `${site} is already on the list`)].join("\n");
    if (removed) {
      return removed.map(({ site, wasListed, under }) => {
        const now = wasListed ? `${site} is off the list` : `${site} isn't on the list`;
        if (under) return `${now}, but still saved as links only: it falls under ${under}`;
        return wasListed ? `${now}; its pages' text is saved from the next save on` : now;
      }).join("\n");
    }
    return sites.length > 0 ? sites.join("\n") : "No sites are saved as links only";
  },
};

async function handleArchiveCli(argv, { endpoint, admission } = {}) {
  const { name, args, json, noWait } = parseArchiveArgs(argv);
  const tool = `archive.${name}`;
  const result = await requestHost(endpoint, tool, args, {
    admission: noWait ? { wait: false } : admission,
    timeoutMs: resolveRequestDeadlineMs(tool, args) + 5000,
  });
  const failed = (name === "restore" && result.opened.length === 0) || (name === "undo" && result.reopened.length + result.stillOpen.length === 0);
  return { stdout: json ? JSON.stringify(result, null, 2) : FORMATS[name](result), exitCode: failed ? 1 : 0 };
}

module.exports = { FORMATS, handleArchiveCli, parseArchiveArgs, timeOption };
