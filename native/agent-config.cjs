// `surf install --agent <name>`: add surf's MCP server (native/mcp-server.cjs) to an agent's own
// config file. Only the `surf` entry is touched; every other key and line stays as it was. The file
// is backed up before its first edit (later edits keep that backup), and a run that would change nothing writes nothing.
const fs = require("fs");
const os = require("os");
const path = require("path");

const SERVER_NAME = "surf";

const AGENTS = {
  claude: { label: "Claude Code", file: ".claude.json", format: "json", extra: { type: "stdio" } },
  codex: { label: "Codex", file: ".codex/config.toml", format: "toml" },
  cursor: { label: "Cursor", file: ".cursor/mcp.json", format: "json", extra: {} },
};

// The same node the native host's wrapper runs (SURF_NODE_PATH, then a stable path such as
// /opt/homebrew/bin/node), so an upgrade that moves this process's versioned path doesn't break it.
function serverCommand() {
  const { findNode } = require("../scripts/install-native-host.cjs");
  return { command: findNode() || process.execPath, args: [path.resolve(__dirname, "mcp-server.cjs")] };
}

function parseAgentList(values) {
  const agents = [];
  for (const value of values) {
    for (const name of String(value || "").split(",").map((part) => part.trim().toLowerCase())) {
      if (!AGENTS[name]) {
        throw new Error(`Unknown agent "${name}" for --agent. Expected ${Object.keys(AGENTS).join(", ")}`);
      }
      if (!agents.includes(name)) agents.push(name);
    }
  }
  return agents;
}

// Pulls `--agent <list>` (or `--agent=<list>`, repeatable) out of `surf install`'s arguments.
function takeAgentArgs(args) {
  const rest = [];
  const values = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--agent") {
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error(`--agent requires ${Object.keys(AGENTS).join(", ")}`);
      values.push(value);
    } else if (arg.startsWith("--agent=")) {
      values.push(arg.slice("--agent=".length));
    } else {
      rest.push(arg);
    }
  }
  return { agents: values.length ? parseAgentList(values) : [], rest };
}

// ---- JSON (Claude Code, Cursor) ----

function jsonIndent(text) {
  if (text.trim() && !text.trim().includes("\n")) return 0;
  const match = /\n([ \t]+)\S/.exec(text);
  return match ? match[1] : 2;
}

function updateJson(text, entry) {
  const config = text.trim() ? JSON.parse(text) : {};
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("it is not a JSON object");
  if (config.mcpServers !== undefined && (typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers))) {
    throw new Error("its mcpServers is not an object");
  }
  const servers = config.mcpServers || {};
  const current = servers[SERVER_NAME];
  const next = { ...(current && typeof current === "object" ? current : {}), ...entry };
  if (current && JSON.stringify(current) === JSON.stringify(next)) return null;
  config.mcpServers = { ...servers, [SERVER_NAME]: next };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const trailing = text === "" || text.endsWith("\n") ? eol : "";
  return JSON.stringify(config, null, jsonIndent(text)).replace(/\n/g, eol) + trailing;
}

// ---- TOML (Codex) ----
// A small line editor, not a TOML parser: it finds the `[mcp_servers.surf]` table and sets its
// `command` and `args` lines, keeping the table's other keys, or appends the table when there is none.

const SURF_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:surf|"surf"|'surf')\s*\]\s*(?:#.*)?$/;
const ANY_HEADER = /^\s*\[/;

function tomlKey(line) {
  const match = /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line);
  return match ? match[1] : null;
}

// The index of the last line of the value that starts on `lines[start]`, following brackets
// across lines outside of strings (a multi-line array).
function valueEnd(lines, start) {
  let depth = 0;
  let seenEquals = false;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    let quote = null;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (quote) {
        if (ch === "\\" && quote === '"') j++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === "#") break;
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "=") seenEquals = true;
      else if (seenEquals && (ch === "[" || ch === "{")) depth++;
      else if (seenEquals && (ch === "]" || ch === "}")) depth--;
    }
    if (depth <= 0) return i;
  }
  return lines.length - 1;
}

// Refuses forms of a surf entry this editor would miss, rather than add a second one.
function assertNoOtherSurfForm(lines) {
  let table = "";
  for (const line of lines) {
    if (ANY_HEADER.test(line)) {
      table = line.replace(/#.*$/, "").replace(/[\s"']/g, "");
      continue;
    }
    const key = line.replace(/#.*$/, "").split("=")[0].replace(/[\s"']/g, "");
    if (!line.includes("=")) continue;
    if ((table === "" && /^mcp_servers(\.surf(\.|$)|$)/.test(key)) || (table === "[mcp_servers]" && /^surf(\.|$)/.test(key))) {
      throw new Error("it sets mcp_servers.surf in a form surf can't edit; change it by hand to a [mcp_servers.surf] table");
    }
  }
}

// Keep the line editor for comments and layout. A quoted key can make it write a
// duplicate, and a header inside a multiline string can make it edit the wrong text.
// Check the entire proposed document before configureAgent even creates a backup.
function updateToml(text, { command, args }) {
  const { parse } = require("smol-toml");
  const { isDeepStrictEqual } = require("node:util");
  const next = editToml(text, { command, args });
  const options = { integersAsBigInt: "asNeeded" };
  try {
    const expected = parse(text, options);
    expected.mcp_servers ??= Object.create(null);
    expected.mcp_servers.surf ??= Object.create(null);
    Object.assign(expected.mcp_servers.surf, { command, args });
    if (isDeepStrictEqual(parse(next ?? text, options), expected)) return next;
  } catch {
    // Parser diagnostics can include private lines from the config.
  }
  throw new Error("cannot safely edit mcp_servers.surf; check the TOML and set command and args by hand");
}

function editToml(text, { command, args }) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);
  const wanted = {
    command: `command = ${JSON.stringify(command)}`,
    args: `args = [${args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
  };
  const start = lines.findIndex((line) => SURF_HEADER.test(line));
  if (start === -1) {
    assertNoOtherSurfForm(lines);
    const block = [`[mcp_servers.${SERVER_NAME}]`, wanted.command, wanted.args];
    const out = lines.length ? [...lines, ...(lines[lines.length - 1].trim() ? [""] : []), ...block] : block;
    return out.join(eol) + eol;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (ANY_HEADER.test(lines[i]) && tomlKey(lines[i]) === null) { end = i; break; }
  }
  const body = [];
  const found = new Set();
  for (let i = start + 1; i < end; i++) {
    const key = tomlKey(lines[i]);
    if (key === "command" || key === "args") {
      const last = valueEnd(lines, i);
      body.push(wanted[key]);
      found.add(key);
      i = last;
    } else {
      body.push(lines[i]);
    }
  }
  const missing = ["command", "args"].filter((key) => !found.has(key)).map((key) => wanted[key]);
  const out = [...lines.slice(0, start + 1), ...missing, ...body, ...lines.slice(end)];
  const next = out.join(eol) + eol;
  return next === text ? null : next;
}

// ---- files ----

function displayPath(file, home) {
  for (const root of new Set([home, fs.realpathSync(home)])) {
    if (file === root || file.startsWith(root + path.sep)) return `~${file.slice(root.length)}`;
  }
  return file;
}

function writeAtomic(file, text, mode) {
  const temp = `${file}.surf-tmp-${process.pid}`;
  fs.writeFileSync(temp, text, { mode });
  fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
}

function configureAgent(name, { home = os.homedir(), server = serverCommand() } = {}) {
  const agent = AGENTS[name];
  if (!agent) throw new Error(`Unknown agent "${name}"`);
  const shown = path.join(home, agent.file);
  // A symlinked config (dotfiles) is written at its target, even when the target doesn't exist yet.
  const link = fs.lstatSync(shown, { throwIfNoEntry: false });
  let file = link?.isSymbolicLink() ? path.resolve(fs.realpathSync(path.dirname(shown)), fs.readlinkSync(shown)) : shown;
  let text = "";
  let mode = 0o600;
  const exists = fs.existsSync(file);
  if (exists) {
    file = fs.realpathSync(file);
    text = fs.readFileSync(file, "utf8");
    mode = fs.statSync(file).mode & 0o777;
  }
  const next = agent.format === "toml"
    ? updateToml(text, server)
    : updateJson(text, { ...agent.extra, command: server.command, args: server.args });
  const result = { agent: name, label: agent.label, file: displayPath(shown, home), status: "unchanged", backup: null };
  if (next === null) return result;
  result.status = hadSurfEntry(agent.format, text) ? "updated" : "added";
  if (exists) {
    // The first backup holds the user's own config from before surf ever edited it; later runs keep it.
    const backup = `${file}.surf-backup`;
    if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
    result.backup = displayPath(backup, home);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  writeAtomic(file, next, mode);
  return result;
}

function hadSurfEntry(format, text) {
  if (format === "toml") return text.split(/\r?\n/).some((line) => SURF_HEADER.test(line));
  try { return Boolean(JSON.parse(text)?.mcpServers?.[SERVER_NAME]); } catch { return false; }
}

function formatAgentResult(result) {
  if (result.status === "unchanged") return `${result.label}: surf is already set in ${result.file}; no change`;
  const verb = result.status === "updated" ? "Updated surf in" : "Added surf to";
  return `${result.label}: ${verb} ${result.file}${result.backup ? ` (backup: ${result.backup})` : ""}`;
}

module.exports = {
  AGENTS,
  configureAgent,
  formatAgentResult,
  parseAgentList,
  serverCommand,
  takeAgentArgs,
  updateJson,
  updateToml,
};
