import { describe, expect, it } from "vitest";

declare const process: { execPath: string; env: Record<string, string | undefined> };
declare const require: (moduleName: string) => any;

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const {
  configureAgent,
  formatAgentResult,
  serverCommand,
  takeAgentArgs,
  updateToml,
} = require("../../native/agent-config.cjs");

const server = { command: "/usr/local/bin/node", args: ["/opt/surf/native/mcp-server.cjs"] };

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "surf-agent-config-"));
}

function write(home: string, rel: string, text: string) {
  const file = path.join(home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

describe("configureAgent: Claude Code (~/.claude.json)", () => {
  it("adds surf, keeps every other key, backs up first, and a second run changes nothing", () => {
    const home = tempHome();
    const original = `${JSON.stringify(
      {
        numStartups: 7,
        projects: { "/x": { allowedTools: [] } },
        mcpServers: { other: { command: "o" } },
      },
      null,
      2,
    )}\n`;
    const file = write(home, ".claude.json", original);

    const first = configureAgent("claude", { home, server });
    expect(first).toMatchObject({
      status: "added",
      file: "~/.claude.json",
      backup: "~/.claude.json.surf-backup",
    });
    expect(fs.readFileSync(`${file}.surf-backup`, "utf8")).toBe(original);
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(Object.keys(config)).toEqual(["numStartups", "projects", "mcpServers"]);
    expect(config.numStartups).toBe(7);
    expect(config.projects).toEqual({ "/x": { allowedTools: [] } });
    expect(config.mcpServers).toEqual({
      other: { command: "o" },
      surf: { type: "stdio", command: server.command, args: server.args },
    });

    const after = fs.readFileSync(file, "utf8");
    fs.rmSync(`${file}.surf-backup`);
    const second = configureAgent("claude", { home, server });
    expect(second).toMatchObject({ status: "unchanged", backup: null });
    expect(fs.readFileSync(file, "utf8")).toBe(after);
    expect(fs.existsSync(`${file}.surf-backup`)).toBe(false);
    expect(formatAgentResult(second)).toBe(
      "Claude Code: surf is already set in ~/.claude.json; no change",
    );
  });

  it("updates a stale surf entry and keeps its own keys", () => {
    const home = tempHome();
    const file = write(
      home,
      ".claude.json",
      JSON.stringify({ mcpServers: { surf: { command: "old", args: [], env: { A: "1" } } } }),
    );
    const result = configureAgent("claude", { home, server });
    expect(result.status).toBe("updated");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.surf).toEqual({
      command: server.command,
      args: server.args,
      env: { A: "1" },
      type: "stdio",
    });
  });

  it("keeps the first backup when a later run changes the file again", () => {
    const home = tempHome();
    const original = '{"mine": true}\n';
    const file = write(home, ".claude.json", original);
    configureAgent("claude", { home, server });
    const second = configureAgent("claude", {
      home,
      server: { command: "/other/node", args: server.args },
    });
    expect(second).toMatchObject({ status: "updated", backup: "~/.claude.json.surf-backup" });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.surf.command).toBe("/other/node");
    expect(fs.readFileSync(`${file}.surf-backup`, "utf8")).toBe(original);
  });

  it("leaves a file it can't parse untouched", () => {
    const home = tempHome();
    const file = write(home, ".claude.json", "{ not json");
    expect(() => configureAgent("claude", { home, server })).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
    expect(fs.existsSync(`${file}.surf-backup`)).toBe(false);
  });

  it("writes through a symlinked config and keeps its mode", () => {
    const home = tempHome();
    const real = write(home, "dotfiles/claude.json", "{}\n");
    fs.chmodSync(real, 0o600);
    fs.symlinkSync(real, path.join(home, ".claude.json"));
    configureAgent("claude", { home, server });
    expect(fs.lstatSync(path.join(home, ".claude.json")).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, "utf8")).mcpServers.surf.command).toBe(server.command);
    expect(fs.statSync(real).mode & 0o777).toBe(0o600);
  });

  it("writes at a symlink's target when the target doesn't exist yet, keeping the link", () => {
    const home = tempHome();
    fs.symlinkSync(path.join(home, "dotfiles/claude.json"), path.join(home, ".claude.json"));
    expect(configureAgent("claude", { home, server }).status).toBe("added");
    expect(fs.lstatSync(path.join(home, ".claude.json")).isSymbolicLink()).toBe(true);
    expect(
      JSON.parse(fs.readFileSync(path.join(home, "dotfiles/claude.json"), "utf8")).mcpServers.surf
        .command,
    ).toBe(server.command);
  });

  it("resolves a relative link inside a symlinked folder from where the link really is", () => {
    const home = tempHome();
    const real = write(home, "shared/config.toml", 'model = "x"\n');
    fs.mkdirSync(path.join(home, "dotfiles/codex"), { recursive: true });
    fs.symlinkSync("../../shared/config.toml", path.join(home, "dotfiles/codex/config.toml"));
    fs.symlinkSync("dotfiles/codex", path.join(home, ".codex"));
    configureAgent("codex", { home, server });
    expect(fs.readFileSync(real, "utf8")).toContain("[mcp_servers.surf]");
    expect(fs.existsSync(path.join(home, "dotfiles/shared"))).toBe(false);
  });

  it("keeps a mode the umask would mask", () => {
    const home = tempHome();
    const file = write(home, ".claude.json", "{}\n");
    fs.chmodSync(file, 0o664);
    configureAgent("claude", { home, server });
    expect(fs.statSync(file).mode & 0o777).toBe(0o664);
  });

  it("keeps a one-line file on one line and CRLF line ends", () => {
    const home = tempHome();
    const oneLine = write(home, ".claude.json", '{"a":1}');
    configureAgent("claude", { home, server });
    expect(fs.readFileSync(oneLine, "utf8")).toBe(
      `{"a":1,"mcpServers":{"surf":{"type":"stdio","command":${JSON.stringify(server.command)},"args":${JSON.stringify(server.args)}}}}`,
    );
    const crlf = write(home, ".cursor/mcp.json", '{\r\n  "a": 1\r\n}\r\n');
    configureAgent("cursor", { home, server });
    const text = fs.readFileSync(crlf, "utf8");
    expect(text.split("\r\n").length).toBeGreaterThan(5);
    expect(text.replace(/\r\n/g, "")).not.toContain("\n");
  });
});

describe("configureAgent: Cursor (~/.cursor/mcp.json)", () => {
  it("creates the file when Cursor has none, with no backup", () => {
    const home = tempHome();
    const result = configureAgent("cursor", { home, server });
    expect(result).toMatchObject({ status: "added", file: "~/.cursor/mcp.json", backup: null });
    expect(JSON.parse(fs.readFileSync(path.join(home, ".cursor/mcp.json"), "utf8"))).toEqual({
      mcpServers: { surf: { command: server.command, args: server.args } },
    });
    expect(formatAgentResult(result)).toBe("Cursor: Added surf to ~/.cursor/mcp.json");
  });

  it("keeps the file's indent", () => {
    const home = tempHome();
    const file = write(home, ".cursor/mcp.json", '{\n    "mcpServers": {}\n}\n');
    configureAgent("cursor", { home, server });
    expect(fs.readFileSync(file, "utf8")).toContain('\n    "mcpServers": {\n        "surf"');
  });
});

describe("configureAgent: Codex (~/.codex/config.toml)", () => {
  const original = [
    "# my codex config",
    'model = "gpt-5"',
    "",
    "[mcp_servers.other]",
    'command = "other"',
    "",
    "[profiles.fast]",
    'model = "mini"',
    "",
  ].join("\n");

  it("appends a [mcp_servers.surf] table, leaves every other line, and a second run changes nothing", () => {
    const home = tempHome();
    const file = write(home, ".codex/config.toml", original);
    const first = configureAgent("codex", { home, server });
    expect(first).toMatchObject({ status: "added", backup: "~/.codex/config.toml.surf-backup" });
    expect(fs.readFileSync(`${file}.surf-backup`, "utf8")).toBe(original);
    expect(fs.readFileSync(file, "utf8")).toBe(
      `${original}\n[mcp_servers.surf]\ncommand = "/usr/local/bin/node"\nargs = ["/opt/surf/native/mcp-server.cjs"]\n`,
    );
    const after = fs.readFileSync(file, "utf8");
    expect(configureAgent("codex", { home, server }).status).toBe("unchanged");
    expect(fs.readFileSync(file, "utf8")).toBe(after);
  });

  it("sets command and args in an existing surf table, keeping its other keys and subtables", () => {
    const text = [
      "[mcp_servers.surf]",
      'command = "old-node" # pinned',
      "args = [",
      '  "old.cjs",',
      "]",
      "startup_timeout_sec = 30",
      "",
      "[mcp_servers.surf.env]",
      'SURF_X = "1"',
      "",
    ].join("\n");
    expect(updateToml(text, server)).toBe(
      [
        "[mcp_servers.surf]",
        'command = "/usr/local/bin/node"',
        'args = ["/opt/surf/native/mcp-server.cjs"]',
        "startup_timeout_sec = 30",
        "",
        "[mcp_servers.surf.env]",
        'SURF_X = "1"',
        "",
      ].join("\n"),
    );
  });

  it.each([
    '["mcp_servers".surf]\ncommand = "old"\n',
    '[mcp_servers.surf]\n"command" = "old"\n',
    "[mcp_servers.surf]\n'args' = ['old']\n",
    '[mcp_servers.surf]\ncommand = """old\nnode"""\n',
    'instructions = """\n[mcp_servers.surf]\ncommand = "example"\n"""\n',
  ])("leaves an unsafe hand edit intact without creating a backup: %s", (text) => {
    const home = tempHome();
    const file = write(home, ".codex/config.toml", text);
    expect(() => configureAgent("codex", { home, server })).toThrow(/mcp_servers.surf.*by hand/);
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    expect(fs.existsSync(`${file}.surf-backup`)).toBe(false);
  });

  it("keeps unrelated multiline instructions and quoted keys intact", () => {
    const before = 'instructions = """a\nb"""\n[mcp_servers."surf"]\n"env" = { A = "1" }\n';
    const next = updateToml(before, server);
    expect(next).toContain('instructions = """a\nb"""\n[mcp_servers."surf"]\n');
    expect(next).toContain('"env" = { A = "1" }\n');
    expect(updateToml(next, server)).toBeNull();
  });

  it("escapes Windows paths as TOML strings", () => {
    const out = updateToml("", {
      command: "C:\\node\\node.exe",
      args: ['C:\\surf "x"\\mcp-server.cjs'],
    });
    expect(out).toBe(
      '[mcp_servers.surf]\ncommand = "C:\\\\node\\\\node.exe"\nargs = ["C:\\\\surf \\"x\\"\\\\mcp-server.cjs"]\n',
    );
  });

  it("refuses a surf entry written as a dotted key or inline table instead of adding a second one", () => {
    expect(() => updateToml('mcp_servers.surf.command = "x"\n', server)).toThrow(/by hand/);
    expect(() => updateToml('[mcp_servers]\nsurf = { command = "x" }\n', server)).toThrow(
      /by hand/,
    );
    expect(() => updateToml('[mcp_servers]\nother = { command = "x" }\n', server)).not.toThrow();
  });
});

describe("takeAgentArgs", () => {
  it("pulls --agent out of the install args", () => {
    expect(
      takeAgentArgs([
        "--browser",
        "brave",
        "--agent",
        "claude,Cursor",
        "--agent=codex",
        "--agent",
        "claude",
      ]),
    ).toEqual({ agents: ["claude", "cursor", "codex"], rest: ["--browser", "brave"] });
    expect(takeAgentArgs([])).toEqual({ agents: [], rest: [] });
  });

  it("rejects an unknown or missing agent", () => {
    expect(() => takeAgentArgs(["--agent", "vim"])).toThrow(/Unknown agent "vim"/);
    expect(() => takeAgentArgs(["--agent"])).toThrow(/--agent requires/);
  });

  it("points at this checkout's MCP server with the node the native host uses", () => {
    const { findNode } = require("../../scripts/install-native-host.cjs");
    expect(serverCommand()).toEqual({
      command: findNode(),
      args: [path.resolve("native/mcp-server.cjs")],
    });
  });
});

describe("surf install --agent", () => {
  function run(home: string, ...args: string[]) {
    return spawnSync(process.execPath, ["native/cli.cjs", "install", ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        SURF_NODE_PATH: process.execPath,
        SURF_HOST_PATH: undefined,
        SURF_LISTEN: undefined,
        SURF_SOCKET_MODE: undefined,
        SURF_SOCKET_GROUP: undefined,
        WSL_DISTRO_NAME: undefined,
      },
    });
  }

  it("installs the host, then writes each agent's config; a second run makes no change", () => {
    const home = tempHome();
    write(home, ".claude.json", '{"numStartups": 1}\n');
    const first = run(home, "--agent", "claude,codex,cursor");
    expect(first.stderr).toBe("");
    expect(first.status).toBe(0);
    expect(first.stdout).toContain("Installed for:");
    expect(first.stdout).toContain(
      "\nAgent MCP server:\n" +
        "  Claude Code: Added surf to ~/.claude.json (backup: ~/.claude.json.surf-backup)\n" +
        "  Codex: Added surf to ~/.codex/config.toml\n" +
        "  Cursor: Added surf to ~/.cursor/mcp.json\n" +
        "  Restart the agent to load surf's tools.\n",
    );
    const files = [".claude.json", ".codex/config.toml", ".cursor/mcp.json"].map((rel) =>
      path.join(home, rel),
    );
    const before = files.map((file) => fs.readFileSync(file, "utf8"));
    expect(JSON.parse(before[0])).toMatchObject({
      numStartups: 1,
      mcpServers: { surf: { type: "stdio" } },
    });

    const second = run(home, "--agent", "claude,codex,cursor");
    expect(second.status).toBe(0);
    expect(second.stdout).toContain(
      "\nAgent MCP server:\n" +
        "  Claude Code: surf is already set in ~/.claude.json; no change\n" +
        "  Codex: surf is already set in ~/.codex/config.toml; no change\n" +
        "  Cursor: surf is already set in ~/.cursor/mcp.json; no change\n",
    );
    expect(second.stdout).not.toContain("Restart the agent");
    expect(files.map((file) => fs.readFileSync(file, "utf8"))).toEqual(before);
  });

  it("rejects an unknown agent before installing anything", () => {
    const home = tempHome();
    const result = run(home, "--agent", "vim");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unknown agent "vim"');
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("reports an unsafe Codex edit without printing config lines or replacing a backup", () => {
    const home = tempHome();
    const text = '[mcp_servers.surf]\n"command" = "private-command"\n';
    const file = write(home, ".codex/config.toml", text);
    fs.writeFileSync(`${file}.surf-backup`, "first backup");
    const result = run(home, "--agent", "codex");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot safely edit mcp_servers.surf");
    expect(result.stderr).not.toContain("private-command");
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    expect(fs.readFileSync(`${file}.surf-backup`, "utf8")).toBe("first backup");
  });

  it("says which config it could not update and exits 1", () => {
    const home = tempHome();
    write(home, ".cursor/mcp.json", "[]");
    const result = run(home, "--agent", "cursor");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Cursor: Could not update ~/.cursor/mcp.json: it is not a JSON object. It was left as it was.",
    );
    expect(fs.readFileSync(path.join(home, ".cursor/mcp.json"), "utf8")).toBe("[]");
  });

  it("lists --agent in its help", () => {
    const result = run(tempHome(), "--help");
    expect(result.stdout).toContain(
      "--agent <name>  Also add surf's MCP server to an agent's config: claude, codex, cursor",
    );
    expect(result.stdout).toContain("surf install --agent claude");
  });
});
