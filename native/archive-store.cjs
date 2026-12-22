// The tab archive's database: one SQLite file under Surf's private state, with a full-text index.
// Only the native host opens it. It has no write-ahead log, so a page's text is in this one file
// (and, during a write, in SQLite's rollback journal, which takes the file's own mode).
const fs = require("fs");
const path = require("path");
const { assertNotSymlink, ensurePrivateDir, getPrivateStateRoot } = require("./private-state.cjs");

const SCHEMA_VERSION = 1;

// AUTOINCREMENT: a forgotten page's id is never given to another page.
const SCHEMA = `
  CREATE TABLE saves (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    saved_at INTEGER NOT NULL,
    browser_id TEXT
  );
  CREATE TABLE groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    color TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE pages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    save_id INTEGER NOT NULL REFERENCES saves(id),
    group_id INTEGER NOT NULL REFERENCES groups(id),
    url TEXT NOT NULL,
    site TEXT,
    title TEXT NOT NULL,
    text TEXT,
    text_cut INTEGER NOT NULL DEFAULT 0,
    link_reason TEXT,
    -- Where the tab was, whatever archive group it went to, so one save can be taken back.
    window_id INTEGER,
    position INTEGER NOT NULL,
    tab_group_id INTEGER,
    tab_group_name TEXT,
    tab_group_color TEXT,
    closed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX pages_by_group ON pages(group_id);
  CREATE INDEX pages_by_save ON pages(save_id);
  CREATE VIRTUAL TABLE page_index USING fts5(title, url, text, content='pages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
  INSERT INTO page_index(page_index, rank) VALUES ('secure-delete', 1);
  CREATE TRIGGER pages_added AFTER INSERT ON pages BEGIN
    INSERT INTO page_index(rowid, title, url, text) VALUES (new.id, new.title, new.url, new.text);
  END;
  CREATE TRIGGER pages_removed AFTER DELETE ON pages BEGIN
    INSERT INTO page_index(page_index, rowid, title, url, text) VALUES ('delete', old.id, old.title, old.url, old.text);
  END;
  CREATE TRIGGER pages_changed AFTER UPDATE OF title, url, text ON pages BEGIN
    INSERT INTO page_index(page_index, rowid, title, url, text) VALUES ('delete', old.id, old.title, old.url, old.text);
    INSERT INTO page_index(rowid, title, url, text) VALUES (new.id, new.title, new.url, new.text);
  END;
`;

// The SQLite inside Node has full-text search from 22.16 and 24.0 (no 23.x has it).
function nodeSupportsArchive(version = process.versions.node) {
  const [major, minor] = version.split(".").map(Number);
  return major >= 24 || (major === 22 && minor >= 16);
}

/** The words of a search as an FTS5 query: every word must appear, whole or as a word's start; "a phrase" as written. */
function matchQuery(text) {
  const terms = [...String(text).matchAll(/"([^"]+)"|([^\s"]+)/g)]
    .map(([, phrase, word]) => ({ text: phrase ?? word, prefix: phrase === undefined }))
    .filter((term) => /[\p{L}\p{N}]/u.test(term.text));
  if (terms.length === 0) throw new Error("search needs a word or a number to look for");
  return terms.map((term) => `"${term.text}"${term.prefix ? "*" : ""}`).join(" ");
}

const JOINED = "pages JOIN groups ON groups.id = group_id JOIN saves ON saves.id = save_id";

class ArchiveStore {
  constructor(root = getPrivateStateRoot()) {
    if (!nodeSupportsArchive()) {
      throw new Error(`surf archive needs Node 22.16 or newer (or 24 and newer); Surf's host runs Node ${process.versions.node}. Update Node, run surf install, then restart the browser.`);
    }
    const file = path.join(ensurePrivateDir(path.join(root, "archive"), root), "archive.db");
    assertNotSymlink(file);
    // SQLite would make the file with the umask's mode, so it is made here first.
    fs.closeSync(fs.openSync(file, "a", 0o600));
    fs.chmodSync(file, 0o600);
    const { DatabaseSync } = require("node:sqlite");
    this.file = file;
    this.db = new DatabaseSync(file, { timeout: 5000 });
    // secure_delete overwrites what a delete frees, so forgotten text doesn't stay in the file.
    this.db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;");
    this.#transaction(() => {
      const { user_version: version } = this.db.prepare("PRAGMA user_version").get();
      if (version > SCHEMA_VERSION) throw new Error(`${file} was made by a newer Surf; run surf update`);
      if (version === 0) this.db.exec(`${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION};`);
    });
  }

  close() {
    this.db.close();
  }

  // IMMEDIATE takes the write lock at the start, so another browser's host waits instead of failing.
  #transaction(change) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = change();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Saves one page and returns its id once SQLite has it on disk. The save and the group are made
   * with their first page, or again if they were forgotten since, and get their ids then.
   */
  addPage(page, group, save) {
    const insert = (table, row) => {
      const columns = Object.keys(row);
      return Number(this.db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
        .run(...Object.values(row)).lastInsertRowid);
    };
    const exists = (table, id) => id !== undefined && this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) !== undefined;
    const ids = this.#transaction(() => {
      const saveId = exists("saves", save.id) ? save.id : insert("saves", { saved_at: save.savedAt, browser_id: save.browserId });
      const groupId = exists("groups", group.id) ? group.id
        : insert("groups", { name: group.name ?? null, color: group.color ?? null, created_at: save.savedAt });
      const pageId = insert("pages", {
        save_id: saveId, group_id: groupId,
        url: page.url, site: page.site, title: page.title, text: page.text, text_cut: page.textCut ? 1 : 0, link_reason: page.linkReason,
        window_id: page.windowId ?? null, position: page.position,
        tab_group_id: page.tabGroup?.id ?? null, tab_group_name: page.tabGroup?.title ?? null, tab_group_color: page.tabGroup?.color ?? null,
      });
      return { saveId, groupId, pageId };
    });
    save.id = ids.saveId;
    group.id = ids.groupId;
    return ids.pageId;
  }

  /** Records which saved pages' tabs were closed, or (closed false) turned out to be open still. */
  setClosed(ids, closed) {
    this.#transaction(() => {
      const update = this.db.prepare("UPDATE pages SET closed = ? WHERE id = ?");
      for (const id of ids) update.run(closed ? 1 : 0, id);
    });
  }

  group(id) {
    return this.db.prepare("SELECT * FROM groups WHERE id = ?").get(id);
  }

  groupNamed(name) {
    return this.db.prepare("SELECT * FROM groups WHERE name = ? ORDER BY id DESC LIMIT 1").get(name);
  }

  /** A page with its whole text. */
  page(id) {
    return this.db.prepare(`SELECT pages.*, groups.name AS group_name, saved_at, browser_id FROM ${JOINED} WHERE pages.id = ?`).get(id);
  }

  /** A group's pages without their text, each save's in tab order. */
  groupPages(id) {
    return this.db.prepare(`SELECT pages.id, group_id, groups.name AS group_name, url, title, text IS NOT NULL AS has_text, link_reason, saved_at, browser_id
      FROM ${JOINED} WHERE group_id = ? ORDER BY save_id, position, pages.id`).all(id);
  }

  /**
   * Pages matching every filter given: best match first with a query, else the newest save first, in tab order. Each has
   * an excerpt; with a query its matching words are between \u0002 and \u0003.
   */
  search({ limit, offset = 0, ...filters }) {
    const { query } = filters;
    const { from, values } = this.#matching(filters);
    const excerpt = query === undefined ? "substr(pages.text, 1, 240)" : "snippet(page_index, 2, char(2), char(3), '…', 32)";
    const order = query === undefined ? "save_id DESC, group_id DESC, position, pages.id" : "bm25(page_index, 8, 2, 1), saved_at DESC";
    const { total } = this.db.prepare(`SELECT count(*) AS total ${from}`).get(...values);
    const pages = this.db.prepare(`SELECT pages.id, group_id, groups.name AS group_name, groups.color AS group_color,
      (SELECT count(*) FROM pages AS others WHERE others.group_id = pages.group_id) AS group_size,
      pages.url, site, pages.title, pages.text IS NOT NULL AS has_text, link_reason, saved_at, browser_id,
      ${excerpt} AS excerpt ${from} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...values, limit, offset);
    return { total, pages };
  }

  /**
   * The sites of the pages matching the filters, those with the most pages first. Each is counted
   * with its subdomains, because filtering by a site gives those too.
   */
  sites({ limit, ...filters }) {
    const { from, values } = this.#matching(filters);
    const hosts = this.db.prepare(`SELECT site, count(*) AS count ${from} GROUP BY site HAVING site IS NOT NULL ORDER BY site`).all(...values);
    const counts = new Map(hosts.map(({ site }) => [site, 0]));
    for (const { site, count } of hosts) {
      const labels = site.split(".");
      for (const index of labels.keys()) {
        const parent = labels.slice(index).join(".");
        if (counts.has(parent)) counts.set(parent, counts.get(parent) + count);
      }
    }
    return [...counts].map(([site, count]) => ({ site, count })).sort((a, b) => b.count - a.count).slice(0, limit);
  }

  #matching({ query, site, groupId, since, before }) {
    const where = [];
    const values = [];
    if (query !== undefined) {
      where.push("page_index MATCH ?");
      values.push(matchQuery(query));
    }
    if (site !== undefined) {
      where.push("(site = ? OR substr(site, -length(?) - 1) = '.' || ?)");
      values.push(site, site, site);
    }
    if (groupId !== undefined) {
      where.push("group_id = ?");
      values.push(groupId);
    }
    if (since !== undefined) {
      where.push("saved_at >= ?");
      values.push(since);
    }
    if (before !== undefined) {
      where.push("saved_at < ?");
      values.push(before);
    }
    return { values, from: `FROM ${JOINED}${query === undefined ? "" : " JOIN page_index ON page_index.rowid = pages.id"}
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}` };
  }

  /**
   * Deletes pages by id and by site (with its subdomains), or only their text, and returns how
   * many it changed. A group and a save go with their last page.
   */
  forget({ ids = [], site, textOnly = false }) {
    const change = textOnly
      ? "UPDATE pages SET text = NULL, text_cut = 0, link_reason = 'text forgotten' WHERE text IS NOT NULL AND"
      : "DELETE FROM pages WHERE";
    return this.#transaction(() => {
      let changed = 0;
      const byId = this.db.prepare(`${change} id = ?`);
      for (const id of ids) changed += Number(byId.run(id).changes);
      if (site !== undefined) {
        changed += Number(this.db.prepare(`${change} (site = ? OR substr(site, -length(?) - 1) = '.' || ?)`).run(site, site, site).changes);
      }
      this.db.exec("DELETE FROM groups WHERE id NOT IN (SELECT group_id FROM pages); DELETE FROM saves WHERE id NOT IN (SELECT save_id FROM pages)");
      return changed;
    });
  }
}

module.exports = { ArchiveStore, matchQuery, nodeSupportsArchive };
