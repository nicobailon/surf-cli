import { afterEach, beforeEach, describe, expect, it } from "vitest";

declare const process: { platform: string };
declare const require: (moduleName: string) => any;

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ArchiveStore, nodeSupportsArchive } = require("../../native/archive-store.cjs");

describe("archive store", () => {
  let root: string;
  let store: any;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "surf-archive-"));
    store = new ArchiveStore(root);
  });
  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  let position = 0;
  const add = (
    page: Record<string, unknown>,
    group: Record<string, unknown> = {},
    save: Record<string, unknown> = {},
  ) =>
    store.addPage(
      {
        position: position++,
        url: "https://example.com/",
        site: "example.com",
        title: "Example",
        text: null,
        textCut: false,
        linkReason: null,
        ...page,
      },
      group,
      Object.assign(save, { savedAt: 1_000, browserId: "browser", ...save }),
    ) as number;
  const found = (filter: Record<string, unknown>) =>
    store.search({ limit: 20, ...filter }).pages.map((page: { id: number }) => page.id);

  it("finds pages by every word, by the start of a word, and by an exact phrase", () => {
    const pricing = add({ text: "We dropped per-seat pricing after the second year" });
    const seats = add({ text: "Pricing pages, and a seat per person" });
    add({ text: "Nothing about it" });
    expect(found({ query: "seat pric" }).sort()).toEqual([pricing, seats]);
    expect(found({ query: '"per-seat pricing"' })).toEqual([pricing]);
    expect(found({ query: "pricing nothing" })).toEqual([]);
    // FTS5's own operators are plain words here.
    expect(found({ query: 'year NOT "' })).toEqual([]);
    expect(() => found({ query: "- *" })).toThrow("search needs a word or a number");
    const [page] = store.search({ query: "second", limit: 1 }).pages;
    expect(page.excerpt).toContain("\u0002second\u0003 year");
  });

  it("filters by site with its subdomains, by group and by time, newest first without words", () => {
    const work = { name: "Work" };
    const a = add({ site: "docs.example.com" }, work, { savedAt: 100 });
    const b = add({ site: "example.com" }, work, { savedAt: 200 });
    const c = add({ site: "notexample.com" }, {}, { savedAt: 300 });
    expect(found({})).toEqual([c, b, a]);
    expect(found({ site: "example.com" })).toEqual([b, a]);
    expect(found({ groupId: store.groupNamed("Work").id })).toEqual([b, a]);
    expect(found({ since: 200 })).toEqual([c, b]);
    expect(found({ before: 200 })).toEqual([a]);
    expect(store.search({ limit: 1, offset: 1 })).toMatchObject({ total: 3, pages: [{ id: b }] });
  });

  // The words SQLite's index still holds, read from the index itself.
  const indexed = (word: string) => {
    store.db.exec("CREATE VIRTUAL TABLE temp.words USING fts5vocab(main, page_index, row)");
    const { total } = store.db
      .prepare("SELECT count(*) AS total FROM temp.words WHERE term = ?")
      .get(word);
    store.db.exec("DROP TABLE temp.words");
    return total;
  };
  const inFile = (text: string) => fs.readFileSync(store.file).includes(text);

  it("forgets a page from the search index and the file, not only from the list", () => {
    const filler = "ordinary words on an ordinary page ".repeat(400);
    for (let index = 0; index < 20; index++) {
      add({ text: filler });
    }
    const id = add({
      title: "Quillfeather",
      url: "https://example.com/marblewharf",
      text: `${filler} zephyrquartz account 4417 ${filler}`,
    });
    expect([indexed("zephyrquartz"), inFile("zephyrquartz"), inFile("Quillfeather")]).toEqual([
      1,
      true,
      true,
    ]);

    expect(store.forget({ ids: [id] })).toBe(1);

    expect(store.page(id)).toBeUndefined();
    for (const word of ["zephyrquartz", "quillfeather", "marblewharf"]) {
      expect(indexed(word)).toBe(0);
    }
    // The index stores a word without the letters it shares with its neighbor, so look for its tail too.
    for (const text of [
      "zephyrquartz",
      "phyrquartz",
      "Quillfeather",
      "illfeather",
      "marblewharf",
      "4417",
    ]) {
      expect(inFile(text)).toBe(false);
    }
    expect(fs.readdirSync(path.dirname(store.file))).toEqual(["archive.db"]);
    expect(found({ query: "ordinary" })).toHaveLength(20);
  });

  it("forgets only the text when asked, keeping the link and title findable", () => {
    const id = add({ title: "Quarterly notes", text: "zephyrquartz figures" });
    expect(store.forget({ ids: [id], textOnly: true })).toBe(1);
    expect(store.page(id)).toMatchObject({ text: null, link_reason: "text forgotten" });
    expect(indexed("zephyrquartz")).toBe(0);
    expect(inFile("zephyrquartz")).toBe(false);
    expect(found({ query: "quarterly" })).toEqual([id]);
  });

  it("forgets a site with its subdomains, and a group with its last page", () => {
    const group = { name: "Bank" };
    add({ site: "example.com" }, group);
    add({ site: "app.example.com" }, group);
    const other = add({ site: "notexample.com" });
    expect(store.forget({ site: "example.com" })).toBe(2);
    expect(found({})).toEqual([other]);
    expect(store.groupNamed("Bank")).toBeUndefined();
    expect(inFile("Bank")).toBe(false);
    // One save was left: the other page's.
    expect(store.db.prepare("SELECT count(*) AS total FROM saves").get().total).toBe(1);
  });

  it("lists a group save by save, each in tab order", () => {
    const group = { name: "Trip" };
    const [first, second] = [{ savedAt: 1 }, { savedAt: 2 }];
    const late = add({ position: 9 }, group, first);
    const early = add({ position: 1 }, group, first);
    const next = add({ position: 4 }, group, second);
    const id = store.groupNamed("Trip").id;
    expect(store.groupPages(id).map((page: { id: number }) => page.id)).toEqual([
      early,
      late,
      next,
    ]);
  });

  it("counts the sites of the pages a search matches, most pages first", () => {
    for (const site of ["b.test", "a.test", "b.test", null]) {
      add({ site, text: "shared words" });
    }
    add({ site: "c.test", text: "other" });
    expect(
      store.sites({ query: "shared", limit: 5 }).map((row: object) => Object.values(row)),
    ).toEqual([
      ["b.test", 2],
      ["a.test", 1],
    ]);
  });

  it("counts a site with its subdomains, as filtering by it does", () => {
    for (const site of ["docs.a.test", "docs.a.test", "a.test", "nota.test", "x.docs.a.test"]) {
      add({ site });
    }
    const counted = store.sites({ limit: 9 });
    expect(counted.map((row: object) => Object.values(row))).toEqual([
      ["a.test", 4],
      ["docs.a.test", 3],
      ["nota.test", 1],
      ["x.docs.a.test", 1],
    ]);
    for (const { site, count } of counted) {
      expect(store.search({ site, limit: 1 }).total).toBe(count);
    }
  });

  it("never gives a forgotten page's id to another page", () => {
    const id = add({});
    store.forget({ ids: [id] });
    expect(add({})).toBeGreaterThan(id);
  });

  it("makes a group again when it was forgotten during a save", () => {
    const group: Record<string, unknown> = { name: "Trip" };
    store.forget({ ids: [add({}, group)] });
    const id = add({}, group);
    expect(store.page(id)).toMatchObject({ group_name: "Trip" });
  });

  it("keeps the folder, the file and SQLite's journal to the user alone", () => {
    if (process.platform === "win32") {
      return;
    }
    add({});
    const mode = (file: string) => fs.statSync(file).mode & 0o777;
    store.db.exec("BEGIN IMMEDIATE; UPDATE pages SET title = 'changed'");
    const journal = `${store.file}-journal`;
    const modes = [mode(path.dirname(store.file)), mode(store.file), mode(journal)];
    store.db.exec("ROLLBACK");
    expect(modes).toEqual([0o700, 0o600, 0o600]);
    expect(fs.existsSync(`${store.file}-wal`)).toBe(false);
  });

  it("opens an archive again with its pages, beside another host using it", () => {
    const id = add({ text: "kept" });
    const second = new ArchiveStore(root);
    expect(second.page(id).text).toBe("kept");
    second.addPage(
      {
        position: 1,
        url: "https://b.test/",
        site: "b.test",
        title: "",
        text: null,
        linkReason: null,
      },
      {},
      { savedAt: 1, browserId: "other" },
    );
    second.close();
    expect(found({})).toHaveLength(2);
  });

  it("refuses an archive a newer Surf made", () => {
    store.db.exec("PRAGMA user_version = 99");
    expect(() => new ArchiveStore(root)).toThrow("was made by a newer Surf; run surf update");
  });
});

describe("the Node the archive needs", () => {
  it.each([
    ["22.15.1", false],
    ["22.16.0", true],
    ["23.11.0", false],
    ["24.0.0", true],
    ["26.15.1", true],
    ["20.19.0", false],
  ])("Node %s: %s", (version, supported) => {
    expect(nodeSupportsArchive(version)).toBe(supported);
  });
});
