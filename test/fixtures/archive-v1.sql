-- A tab archive as version 1 of its database (PR 587) made it, with two saved pages.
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
PRAGMA user_version = 1;
INSERT INTO saves (id, saved_at, browser_id) VALUES (1, 1000, 'browser');
INSERT INTO groups (id, name, color, created_at) VALUES (1, 'Research', NULL, 1000);
INSERT INTO pages (id, save_id, group_id, url, site, title, text, window_id, position, tab_group_id, tab_group_name, tab_group_color, closed)
VALUES (1, 1, 1, 'https://example.com/pricing', 'example.com', 'How we price', 'We dropped per-seat pricing', 3, 0, 5, 'Pricing', 'blue', 1),
  (2, 1, 1, 'https://example.org/tides', 'example.org', 'Reading a tide table', 'High water comes later each day', 3, 1, NULL, NULL, NULL, 1);
