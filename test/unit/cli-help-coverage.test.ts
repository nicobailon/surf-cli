import { afterAll, describe, expect, it } from "vitest";

declare const process: { env: Record<string, string | undefined>; execPath: string };
declare const require: (moduleName: string) => any;

const { spawnSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

// A socket path nothing listens on: reaching the host would fail with a connect error instead.
const env = {
  ...process.env,
  SURF_SOCKET: path.join(os.tmpdir(), `surf-help-${Date.now()}.sock`),
  SURF_REMOTE: undefined,
  SURF_SESSION: undefined,
};

const fs = require("node:fs");
const cli = path.resolve("native/cli.cjs");

function surfIn(cwd: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: { ...env, HOME: cwd },
    cwd,
    encoding: "utf8",
  });
  return { code: result.status, stdout: result.stdout as string, stderr: result.stderr as string };
}

function surf(...args: string[]) {
  const result = spawnSync(process.execPath, ["native/cli.cjs", ...args], {
    env,
    encoding: "utf8",
  });
  return { code: result.status, stdout: result.stdout as string, stderr: result.stderr as string };
}

describe("CLI help for commands outside the main tool list", () => {
  it.each([
    [["use", "--help"], "Usage: surf use <playbook> <op>"],
    [["pb", "--help"], "playbook - Reusable site operations"],
    [["playbook", "--help"], "playbook record start <playbook>"],
    [["pb", "record", "start", "--help"], "Usage: surf playbook record start <playbook>"],
    [["semantic", "auth", "--help"], "surf semantic auth set"],
    [["remote", "--help"], "remote authorize <label>"],
    [["remote", "authorize", "--help"], "--output"],
    [["remote", "authorize", "--help"], "--sites"],
    [["oracle", "ask", "--help"], "Usage: surf oracle <ask|status|result|follow|list>"],
    [["oracle", "result", "--help"], "--effort <effort>"],
    [["config", "--help"], "Usage: surf config"],
  ])("surf %j prints usage", (args, expected) => {
    const { code, stdout, stderr } = surf(...args);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain(expected);
  });

  it.each([
    ["oracle", "oracle ask"],
    ["semantic", "semantic.extract"],
    ["thread", "use"],
    ["playbook", "playbook record start"],
  ])("surf --find %s lists %s", (term, command) => {
    const { code, stdout } = surf("--find", term);
    expect(code).toBe(0);
    expect(stdout).toMatch(new RegExp(`^  ${command} `, "m"));
  });

  it("lists the new groups in --help-full", () => {
    const { stdout } = surf("--help-full");
    for (const group of ["SEMANTIC", "ORACLE", "PLAYBOOK", "REMOTE", "SETUP"]) {
      expect(stdout).toMatch(new RegExp(`^${group} - `, "m"));
    }
  });

  it("rejects an unknown command with the closest names before contacting the host", () => {
    const { code, stdout, stderr } = surf("bookmarks");
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Unknown command: bookmarks");
    expect(stderr).toContain("Did you mean: bookmark.add, bookmark.list, bookmark.remove?");
    expect(surf("key.repeat", "--help").stderr).toContain("Did you mean: key?");
  });

  it.each(["computer", "go", "get_network_entries", "get_network_entry"])(
    "sends the host-only or aliased name %s to the host",
    (name) => {
      const { stderr } = surf(name);
      expect(stderr).toContain("Socket connect failed");
      expect(stderr).not.toContain("Unknown command");
    },
  );

  it("keeps the socket tool list free of local commands", () => {
    const { stdout } = surf("--list");
    expect(stdout).toContain("page.read");
    expect(stdout).not.toMatch(/\b(use|oracle ask|remote authorize|semantic\.find)\b/);
  });
});

describe("hook, use and an op's inputs in help", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const dir of made) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function writePlaybook(cwd: string, id: string, ops: Record<string, object>) {
    const dir = path.join(cwd, ".surf", "playbooks", id);
    fs.mkdirSync(path.join(dir, "ops"), { recursive: true });
    fs.writeFileSync(path.join(dir, "playbook.json"), JSON.stringify({ id, version: "1.0.0" }));
    for (const [opId, op] of Object.entries(ops)) {
      fs.writeFileSync(path.join(dir, "ops", `${opId}.json`), JSON.stringify({ id: opId, ...op }));
    }
  }

  // A project playbook with a read op that pages, a write op with a required input, and a read
  // whose defaults are not plain strings or numbers.
  function project() {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "surf-op-help-"));
    made.push(cwd);
    writePlaybook(cwd, "books", {
      list_books: {
        id: "list_books",
        description: "books with prices",
        args: { page: { default: 2, example: 2 } },
        request: { url: "https://books.toscrape.com/catalogue/page-{{page}}.html" },
      },
      order: {
        id: "order",
        description: "place an order",
        args: { custname: { required: true, desc: "Customer name" } },
        request: {
          method: "POST",
          url: "https://httpbin.org/post",
          body: { custname: "{{custname}}" },
        },
      },
      search: {
        args: {
          filter: { default: { genre: "poetry" } },
          sort: { default: "" },
          tag: { default: null },
          fresh: { default: false },
        },
        request: { url: "https://books.toscrape.com/search" },
      },
    });
    return cwd;
  }

  it("names hook and use on the first help screen and in --llm-context", () => {
    expect(surf("--help").stdout).toContain(
      "  hook <url> --goal  Make a saved op from a page's data\n" +
        "  use <site> <op>    Run a saved op; add --help for its inputs\n",
    );
    expect(surf("--llm-context").stdout).toContain(
      'Saved ops: surf hook <url> --goal "<what>" makes one from a page\'s data; surf use <site> <op> runs it   # --help after it lists its inputs\n',
    );
  });

  it.each([
    ["api", ["hook", "use"]],
    ["scrape", ["hook"]],
    ["extract", ["hook"]],
    ["op", ["hook", "use"]],
    ["playbook", ["hook", "use"]],
    ["save", ["hook"]],
    ["reuse", ["hook", "use"]],
  ])("surf --find %s lists %j", (term, commands) => {
    const { code, stdout } = surf("--find", term);
    expect(code).toBe(0);
    for (const command of commands) {
      expect(stdout).toMatch(new RegExp(`^ {2}${command} {2,}`, "m"));
    }
  });

  it.each([
    ["extract", "extract"],
    ["save", "page.save"],
    ["save page", "page.save"],
    ["extract text", "page.text"],
  ])("surf --find %s lists %s above hook and use", (term, first) => {
    const names = [
      ...surf("--find", ...term.split(" ")).stdout.matchAll(/^ {2}(\S+(?: \S+)*?) {2,}/gm),
    ].map((match) => match[1]);
    expect(names.indexOf(first)).toBeGreaterThanOrEqual(0);
    expect(names.indexOf(first)).toBeLessThan(names.indexOf("hook"));
    expect(names.includes("use") ? names.indexOf("use") : Infinity).toBeGreaterThan(
      names.indexOf(first),
    );
  });

  it("surf use <site> <op> --help prints the op, then the use flags", () => {
    const cwd = project();
    const read = surfIn(cwd, "use", "books", "list_books", "--help");
    expect(read.code).toBe(0);
    expect(read.stderr).toBe("");
    expect(read.stdout).toMatch(
      /^\nbooks list_books - books with prices \(read\)\n\nInputs:\n {2}--page \(default 2\)\n\nuse - Run a playbook operation/,
    );
    expect(read.stdout).toContain("Usage: surf use <playbook> <op>");
    const write = surfIn(cwd, "use", "books", "order", "--custname", "Ada", "--help");
    expect(write.stdout).toMatch(
      /^\nbooks order - place an order \(write\)\n\nInputs:\n {2}--custname \(required\) +Customer name\n/,
    );
  });

  it("surf use <site> <op> --help shows a default that is not a string or number as JSON, and none when empty", () => {
    const { stdout } = surfIn(project(), "use", "books", "search", "--help");
    expect(stdout).toContain(
      'Inputs:\n  --filter (default {"genre":"poetry"})\n  --sort (optional)\n  --tag (optional)\n  --fresh (default false)\n',
    );
  });

  it("surf use <site> <op> --pin-built-in --help shows the built-in op", () => {
    const cwd = project();
    writePlaybook(cwd, "x", {
      thread: { description: "a project copy", request: { url: "https://x.com/{{url}}" } },
    });
    expect(surfIn(cwd, "use", "x", "thread", "--help").stdout).toContain(
      "x thread - a project copy (read)",
    );
    expect(surfIn(cwd, "use", "x", "thread", "--pin-built-in", "--help").stdout).toContain(
      "x thread - Read a thread: the author's posts in order",
    );
  });

  it("surf use with an unknown op says so, then prints the use flags", () => {
    const { code, stdout, stderr } = surfIn(project(), "use", "books", "nope", "--help");
    expect(code).toBe(0);
    expect(stderr).toBe("Op not found: books nope\n");
    expect(stdout).toContain("Usage: surf use <playbook> <op>");
  });

  it("surf pb ops lists each op's inputs", () => {
    const { code, stdout } = surfIn(project(), "pb", "ops", "books");
    expect(code).toBe(0);
    const ops = JSON.parse(stdout);
    expect(ops.map((op: { id: string; inputs: string[] }) => [op.id, op.inputs])).toEqual([
      ["list_books", ["--page (default 2)"]],
      ["order", ["--custname (required)"]],
      [
        "search",
        [
          '--filter (default {"genre":"poetry"})',
          "--sort (optional)",
          "--tag (optional)",
          "--fresh (default false)",
        ],
      ],
    ]);
  });
});

describe("surf config exclude", () => {
  const home = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "surf-exclude-"));
    fs.writeFileSync(path.join(dir, "surf.json"), JSON.stringify({ settleMs: 500 }));
    return dir;
  };
  const saved = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "surf.json"), "utf8"));

  it("adds a host to ~/surf.json, keeping the file's other keys, and lists it", () => {
    const dir = home();
    expect(surfIn(dir, "config", "exclude")).toMatchObject({
      code: 0,
      stdout: "No sites excluded\n",
    });
    expect(surfIn(dir, "config", "exclude", "https://MyBank.com/login")).toMatchObject({
      code: 0,
      stdout: "Excluded mybank.com and its subdomains\n",
    });
    expect(saved(dir)).toEqual({ settleMs: 500, exclude: ["mybank.com"] });
    expect(surfIn(dir, "config", "exclude", "app.mybank.com").stdout).toBe(
      "app.mybank.com is already excluded, under mybank.com\n",
    );
    // A label boundary: notmybank.com is another site.
    expect(surfIn(dir, "config", "exclude", "notmybank.com").stdout).toBe(
      "Excluded notmybank.com and its subdomains\n",
    );
    expect(surfIn(dir, "config", "exclude").stdout).toBe("mybank.com\nnotmybank.com\n");
  });

  it("removes a host, says when one isn't excluded, and drops the key when the list empties", () => {
    const dir = home();
    surfIn(dir, "config", "exclude", "mybank.com");
    expect(surfIn(dir, "config", "unexclude", "app.mybank.com").stdout).toBe(
      "app.mybank.com isn't excluded itself; it falls under mybank.com: surf config unexclude mybank.com\n",
    );
    expect(surfIn(dir, "config", "unexclude", "mybank.com").stdout).toBe("Allowed mybank.com\n");
    expect(saved(dir)).toEqual({ settleMs: 500 });
    expect(surfIn(dir, "config", "unexclude", "mybank.com").stdout).toBe(
      "mybank.com isn't excluded\n",
    );
  });

  it("writes through a symlinked ~/surf.json instead of replacing the link", () => {
    const dir = home();
    const real = path.join(dir, "dotfiles-surf.json");
    fs.renameSync(path.join(dir, "surf.json"), real);
    fs.symlinkSync(real, path.join(dir, "surf.json"));
    expect(surfIn(dir, "config", "exclude", "mybank.com").code).toBe(0);
    expect(fs.lstatSync(path.join(dir, "surf.json")).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, "utf8"))).toEqual({
      settleMs: 500,
      exclude: ["mybank.com"],
    });
  });

  it("refuses what isn't a host name and a surf.json it can't read", () => {
    const dir = home();
    expect(surfIn(dir, "config", "exclude", "my bank")).toMatchObject({
      code: 1,
      stderr: "Error: my bank isn't a host name, such as mybank.com\n",
    });
    expect(surfIn(dir, "config", "unexclude")).toMatchObject({
      code: 1,
      stderr: "Error: name a site: surf config unexclude <host>\n",
    });
    fs.writeFileSync(path.join(dir, "surf.json"), "{ nope");
    const broken = surfIn(dir, "config", "exclude", "mybank.com");
    expect(broken.code).toBe(1);
    expect(broken.stderr).toMatch(/isn't valid JSON/);
    expect(fs.readFileSync(path.join(dir, "surf.json"), "utf8")).toBe("{ nope");
  });
});

describe("surf remote authorize --sites", () => {
  const remote = (stateDir: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, "remote", ...args], {
      env: { ...env, SURF_REMOTE_STATE_DIR: stateDir },
      encoding: "utf8",
    });
    return {
      code: result.status,
      stdout: result.stdout as string,
      stderr: result.stderr as string,
    };
  };

  it("writes the sites into the credential and lists them; without --sites, all sites", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "surf-scoped-"));
    const stateDir = path.join(dir, "state");
    const agent = remote(
      stateDir,
      "authorize",
      "agent",
      "--sites",
      "github.com,Example.com",
      "--output",
      path.join(dir, "agent.json"),
    );
    expect(agent.code).toBe(0);
    expect(agent.stdout).toContain("Sites: github.com, example.com\n");
    expect(JSON.parse(fs.readFileSync(path.join(dir, "agent.json"), "utf8")).sites).toEqual([
      "github.com",
      "example.com",
    ]);
    const laptop = remote(
      stateDir,
      "authorize",
      "laptop",
      "--output",
      path.join(dir, "laptop.json"),
    );
    expect(laptop.stdout).toContain("Sites: all (no --sites)\n");
    const list = remote(stateDir, "list").stdout.trim().split("\n");
    expect(list[0]).toMatch(/^agent\t[a-f0-9]{32}\t\S+\tgithub\.com,example\.com$/);
    expect(list[1]).toMatch(/^laptop\t[a-f0-9]{32}\t\S+\tall sites$/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses --sites without a host", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "surf-scoped-"));
    const result = remote(
      dir,
      "authorize",
      "agent",
      "--sites",
      "--output",
      path.join(dir, "a.json"),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Usage: surf remote authorize <label> [--sites <host,host>]");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
