import { execFile } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const repo = process.cwd();
// The shipped extension pins its ID; `surf install` with no ID must register the same one.
const extensionId = require("../../scripts/install-native-host.cjs").SURF_EXTENSION_ID;
const pinnedChromeVersion = "156.0.8078.47";
const scratch = mkdtempSync(join(tmpdir(), "surf-real-chrome-"));
const home = join(scratch, "home");
const extensionDir = join(scratch, "extension");
const profileDir = join(scratch, "profile");
const socketPath = join(scratch, "surf.sock");
const surfTmp = join(scratch, "tmp");
const screenshotPath = join(scratch, "shot.png");
const hostPidPath = join(scratch, "native-host.pid");
let browser;
let browserPid;
let crossOriginServer;
let chromeExecutablePath;
let puppeteer;
let server;
let failure;

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

async function waitFor(predicate, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function terminateProcess(pid, label) {
  if (!processIsAlive(pid)) return;
  process.kill(pid, "SIGTERM");
  await waitFor(() => !processIsAlive(pid), `${label} SIGTERM`, 3_000).catch(() => {});
  if (!processIsAlive(pid)) return;
  process.kill(pid, "SIGKILL");
  await waitFor(() => !processIsAlive(pid), `${label} SIGKILL`, 3_000);
}

async function terminateProcessesUsingProfile() {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,command="], {
    timeout: 5_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  const profilePids = stdout
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
    .filter((match) => match?.[2].includes(profileDir))
    .map((match) => Number.parseInt(match[1], 10))
    .filter((pid) => pid !== process.pid);

  for (const pid of profilePids) await terminateProcess(pid, "Chrome profile process");
}

const env = {
  ...process.env,
  HOME: home,
  SURF_HOST_PATH: join(repo, "native/host.cjs"),
  SURF_NODE_PATH: process.execPath,
  SURF_SOCKET: socketPath,
  SURF_TMP: surfTmp,
};

async function runSurf(...args) {
  const result = await execFileAsync(process.execPath, [join(repo, "native/cli.cjs"), ...args], {
    cwd: repo,
    env,
    timeout: 20_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.stderr.includes("surf: version mismatch")) {
    throw new Error(`surf ${args.join(" ")} warned about versions that match: ${result.stderr}`);
  }
  return result.stdout;
}

/** `--json` with an explicit target wraps the payload as {result, target, notice}. */
function unwrapJson(stdout) {
  const parsed = JSON.parse(stdout);
  return parsed && typeof parsed === "object" && "result" in parsed && "target" in parsed ? parsed.result : parsed;
}

/** tab.new prints "Created tab <id>: <url>" even with --json. */
function tabIdFromOutput(stdout) {
  const match = stdout.match(/\btab\s+(\d+)\b/i);
  if (!match) throw new Error(`tab.new did not report a tab id: ${stdout}`);
  return Number(match[1]);
}

function refOf(read, line) {
  const ref = read.match(new RegExp(`${line} \\[(e\\d+)\\]`))?.[1];
  if (!ref) throw new Error(`read did not list ${line}: ${read}`);
  return ref;
}

/** Run surf expecting a non-zero exit; returns stdout and stderr. */
async function runSurfExpectingFailure(...args) {
  try {
    const stdout = await runSurf(...args);
    throw new Error(`Expected \`surf ${args.join(" ")}\` to fail, but it printed: ${stdout}`);
  } catch (error) {
    if (typeof error.code !== "number" || error.code === 0) throw error;
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

const logFunction = 'function log(entry) { const out = document.querySelector("#log"); out.textContent = out.textContent ? out.textContent + "|" + entry : entry; }';

function fixturePages(request, { crossOriginBase }) {
  const url = new URL(request.url, "http://127.0.0.1");
  if (url.pathname === "/frames") {
    return `<!doctype html><html><head><title>Surf frames fixture</title></head>
<body><h1>Frames</h1>
<iframe id="same-origin" src="/fixture" width="300" height="120"></iframe>
<iframe id="inline" srcdoc="<p>inline</p>" width="200" height="60"></iframe>
<iframe id="cross-origin" src="${crossOriginBase}/fixture" width="300" height="120"></iframe>
<iframe id="sandboxed" src="/fixture?sandboxed" sandbox="allow-forms" width="200" height="60"></iframe>
<div id="host"></div>
<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<iframe id="shadowed" src="/fixture?shadowed" width="200" height="60"></iframe>';</script>
</body></html>`;
  }
  if (url.pathname === "/framed-login") {
    // A sign-in form from another site, in a frame, as many sites have it.
    return `<!doctype html><html><head><title>Framed sign in</title></head><body><p>framedloginwords</p>
<iframe src="http://localhost:${url.searchParams.get("port")}/login" width="400" height="300"></iframe></body></html>`;
  }
  if (url.pathname === "/shadow-login") {
    // A sign-in form in a closed shadow root, below an icon: only HTML elements can have such a root.
    return `<!doctype html><html><head><title>Shadow sign in</title></head><body><p>shadowloginwords</p>
<svg width="10" height="10"><circle r="5"/></svg><div id="host"></div>
<script>document.querySelector("#host").attachShadow({ mode: "closed" }).innerHTML = '<input type="password">';</script></body></html>`;
  }
  if (url.pathname === "/feed") {
    return `<!doctype html><html><head><title>Archive feed</title></head><body>
<article><h2>First post</h2><p>nothing special</p></article><article><h2>Second post</h2><p>quillmarker sits in the second article</p></article>
<form hidden><input type="password"></form></body></html>`;
  }
  if (url.pathname === "/login") {
    return `<!doctype html><html><head><title>Sign in - Surf fixture</title></head>
<body><main><h1>Sign in</h1><form><label>Email <input type="email" name="email"></label>
<label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form></main></body></html>`;
  }
  if (url.pathname === "/changes") {
    return `<!doctype html><html><head><title>Surf page changes fixture</title></head>
<body><main><h1>Project settings</h1>
<button id="open-dialog">Delete project</button>
<label><input type="checkbox" id="notify"> Email me</label>
<button id="noop">Do nothing</button>
<button id="rename" onclick="this.textContent = 'Save edits'">Edit</button>
<label>Password <input type="password" id="secret"></label>
<button id="ticker-start">Start ticker</button><p id="ticker">0</p>
<p id="outcome">Nothing deleted</p>
<a id="leave" href="/changes-target">Leave settings</a>
</main>
<script>
  document.querySelector("#open-dialog").addEventListener("click", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-labelledby", "dialog-title");
    dialog.innerHTML = '<h2 id="dialog-title">Delete project?</h2><button id="cancel">Cancel</button><button id="confirm">Delete</button>';
    dialog.querySelector("#confirm").addEventListener("click", () => {
      document.querySelector("#outcome").textContent = "Project deleted";
      dialog.remove();
    });
    setTimeout(() => document.body.append(dialog), 50);
  });
  document.querySelector("#ticker-start").addEventListener("click", () => {
    let count = 0;
    setInterval(() => { document.querySelector("#ticker").textContent = String(++count); }, 50);
  });
</script></body></html>`;
  }
  if (url.pathname === "/changes-target") {
    return `<!doctype html><html><head><title>Changes target</title></head><body><main><h1>Target</h1></main></body></html>`;
  }
  if (url.pathname === "/navigates-away") {
    return `<!doctype html><html><head><title>Navigates away</title></head><body><p>Leaving</p>
<script>setTimeout(() => { location.href = "/changes-target"; }, 1500);</script></body></html>`;
  }
  if (url.pathname === "/native-dialog") {
    return `<!doctype html><html><head><title>Native dialog fixture</title></head>
<body><main><button id="alert" onclick="alert('hi')">Alert</button>
<button id="confirm" onclick="document.querySelector('#answer').textContent = confirm('Sure?') ? 'yes' : 'no'">Confirm</button>
<p id="answer">none</p>
<button id="late" onclick="setTimeout(() => alert('late'), 200)">Late alert</button></main></body></html>`;
  }
  if (url.pathname === "/upload") {
    return `<!doctype html><html><head><title>Upload fixture</title>
<script>
  addEventListener("DOMContentLoaded", () => {
    const report = (input, target) => input.addEventListener("change", () => {
      document.querySelector(target).textContent = "Uploaded " + input.files.length + " file: " + input.files[0].name;
    });
    const hidden = document.querySelector("#hidden-input");
    report(hidden, "#resume");
    report(document.querySelector("#cover-input"), "#cover");
    document.querySelector("#upload-button").addEventListener("click", () => hidden.click());
  });
</script></head>
<body><main><h1>Apply</h1>
<button id="upload-button">Upload resume</button><p id="resume">No resume</p>
<button id="nothing">Does nothing</button>
<input type="file" id="cover-input" aria-label="Cover letter"><p id="cover">No cover letter</p>
</main><input type="file" id="hidden-input" style="display:none"></body></html>`;
  }
  if (url.pathname === "/list") {
    const empty = url.searchParams.get("empty") === "1";
    const items = empty
      ? '<p class="empty-state">No results for this search.</p>'
      : [1, 2, 3]
          .map((n) => `<article class="item" data-id="${n}"><h2>Item ${n}</h2><a href="/items/${n}">open</a></article>`)
          .join("");
    return `<!doctype html><html><head><title>Surf list fixture</title></head>
<body><h1>List</h1><label>Tracked <input id="tracked" type="text"></label><output id="mirror"></output>
<section id="results">${items}</section>
<script>
  // Emulates a framework value tracker: an own "value" property on the
  // instance shadows the native accessor and records what it saw. On
  // "input" the framework compares its tracked value with the DOM value
  // and ignores the event when they match, exactly like a controlled input.
  const tracked = document.querySelector("#tracked");
  const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  let trackedValue = "";
  Object.defineProperty(tracked, "value", {
    configurable: true,
    get() { return native.get.call(this); },
    set(next) { trackedValue = String(next); native.set.call(this, next); },
  });
  tracked.addEventListener("input", () => {
    const domValue = native.get.call(tracked);
    if (domValue === trackedValue) return; // framework sees no change
    trackedValue = domValue;
    document.querySelector("#mirror").textContent = domValue;
  });
</script></body></html>`;
  }
  if (url.pathname === "/summary") {
    const sections = ["World", "Business", "Science", "Sport", "Culture", "Travel", "Opinion", "Archive"]
      .map((name) => `<a href="/${name.toLowerCase()}">${name}</a>`)
      .join(" ");
    const stories = Array.from({ length: 120 }, (_, index) => {
      const n = index + 1;
      return `<div class="story"><h2>Story ${n}</h2><p>Story ${n} reports on a long-running local question in plain terms, with quotes from residents, figures from the council and a short note on what happens next.</p><a href="/story/${n}">Read story ${n}</a> <a href="/story/${n}#comments">${n} comments</a></div>`;
    }).join("\n");
    return `<!doctype html><html><head><title>Surf summary fixture</title></head>
<body><header><h1>Surf News</h1></header><nav aria-label="Sections">${sections}</nav>
<main><input type="search" aria-label="Search stories"><button>Search</button>
${stories}</main>
<dialog open aria-label="Cookie consent"><p>We use cookies.</p><button>Accept</button><button>Reject</button></dialog>
</body></html>`;
  }
  if (url.pathname === "/rerender") {
    return `<!doctype html><html><head><title>Surf rerender fixture</title></head>
<body><label>Filter <input id="filter" type="text"></label><div id="app"></div><output id="log">none</output>
<script>
  // Re-renders replace the button node while its role and name stay the same.
  // The click handler is delegated to the document, like React, so a detached node never reaches it.
  const render = () => { document.querySelector("#app").innerHTML = "<button>Save</button>"; };
  render();
  document.querySelector("#filter").addEventListener("input", render);
  document.addEventListener("click", (event) => {
    if (event.target.closest("#app button")) document.querySelector("#log").textContent = "saved";
  });
</script></body></html>`;
  }
  if (url.pathname === "/locate") {
    // "Save draft" comes first, so a substring match picks it; role="button" matches two selectors.
    return `<!doctype html><html><head><title>Surf locate fixture</title></head>
<body><output id="log"></output>
<button onclick="log('save draft')">Save draft</button>
<button role="button" onclick="log('save')">Save</button>
<ul><li>Invoice 1001 <button onclick="log('delete 1001')">Delete</button></li>
<li>Invoice 1002 <button onclick="log('delete 1002')">Delete</button></li></ul>
<label>Email <input id="work-email"></label> <label>Email <input id="home-email"></label>
<script>
  ${logFunction}
</script></body></html>`;
  }
  if (url.pathname === "/page-text") {
    // Tilda-style page: CSS, scripts and hidden form config sit in body next to the visible copy.
    return `<!doctype html><html><head><title>Surf page text fixture</title></head><body>
<style>.leak{color:red}</style><h1>Visible heading</h1><p>Visible copy</p>
<script>var scriptLeak = 1;</script><noscript>noscriptLeak</noscript>
<div style="display:none"><textarea>[{"lid":"hiddenJsonLeak"}]</textarea></div>
</body></html>`;
  }
  if (url.pathname === "/offscreen") {
    // One control on screen, three below the fold.
    return `<!doctype html><html><head><title>Surf offscreen fixture</title></head><body>
<button>Top</button><div style="height:5000px"></div>
<button>Below 1</button><a href="#below">Below 2</a><input aria-label="Below 3">
</body></html>`;
  }
  if (url.pathname === "/custom-controls") {
    // Custom controls name themselves from text in a child element, or from text under 3 characters.
    return `<!doctype html><html><head><title>Surf custom controls fixture</title></head>
<body><output id="log"></output>
<div role="button" onclick="log('save draft')"><span>Save draft</span></div>
<div role="button" onclick="log('save')"><span>Save</span></div>
<div role="button" onclick="log('ok')">OK</div>
<div role="button" onclick="log('new item')"><span class="icon" aria-hidden="true">add</span>New item</div>
<script>
  ${logFunction}
</script></body></html>`;
  }
  if (url.pathname === "/shadow-form") {
    // Form fields live inside open shadow roots of custom elements, like SmartRecruiters' spl-* components.
    // The host carries the same id as its inner input, and a light-DOM wrapper listens for input bubbling out.
    return `<!doctype html><html><head><title>Surf shadow form fixture</title></head>
<body><output id="log"></output>
<x-title>Personal information</x-title>
<spl-input id="first-name" label="First name"></spl-input>
<spl-button>Submit application</spl-button>
<input type="checkbox" id="agree"><label for="agree">I have read and agree to the Terms of Service, the Privacy Policy, and the Acceptable Use Policy of this example website</label>
<script>
  ${logFunction}
  class SplInput extends HTMLElement {
    connectedCallback() {
      const id = this.id;
      const root = this.attachShadow({ mode: "open", delegatesFocus: true });
      root.innerHTML = '<label for="' + id + '">' + this.getAttribute("label") + '<span aria-hidden="true">*</span></label><input id="' + id + '" type="text" autocomplete="given-name">';
      this.addEventListener("input", () => log("input:" + root.querySelector("input").value));
    }
  }
  class SplButton extends HTMLElement {
    connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = '<button><slot></slot></button>'; }
  }
  class XTitle extends HTMLElement {
    connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = '<h3><slot></slot></h3>'; }
  }
  customElements.define("spl-input", SplInput);
  customElements.define("spl-button", SplButton);
  customElements.define("x-title", XTitle);
</script></body></html>`;
  }
  if (url.pathname === "/field-values") {
    // read shows what a field holds, except a secret: the password sits in a wrapping label with no other name.
    return `<!doctype html><html><head><title>Surf field values fixture</title></head>
<body><input type="email" placeholder="hello@example.com">
<label>Password <input type="password"></label>
<textarea placeholder="Notes"></textarea>
<input type="text" aria-label="SSN" style="-webkit-text-security:disc">
<input type="text" aria-label="Quote">
<p>Check the letter before sending.</p></body></html>`;
  }
  if (url.pathname === "/click") {
    // Each button only reports a click a user could have made.
    return `<!doctype html><html><head><title>Surf click fixture</title></head>
<body><output id="log"></output>
<button id="submit" disabled onclick="log('submit')">Submit order</button>
<div style="position:relative"><button id="delete" onclick="log('delete')">Delete order</button>
<div role="dialog" aria-label="Cookie consent" style="position:absolute;inset:0;background:#0003"></div></div>
<button id="pay">Pay now</button>
<div id="clip" style="height:40px;overflow:hidden"><div style="height:200px"></div><button onclick="log('archive')">Archive order</button></div>
<button id="arm">Arm</button> <button id="confirm" onclick="log('confirm')">Confirm order</button>
<button oncontextmenu="event.preventDefault(); log('menu')">Options</button>
<div style="height:3000px"></div><button id="far">Far</button>
<script>
  ${logFunction}
  document.querySelector("#far").addEventListener("click", (event) => { if (event.isTrusted) log("far"); });
  document.querySelector("#pay").addEventListener("click", (event) => { if (event.isTrusted) log("pay"); });
  document.querySelector("#arm").addEventListener("click", () => {
    const confirm = document.querySelector("#confirm");
    confirm.disabled = true;
    setTimeout(() => { confirm.disabled = false; }, 1500);
  });
</script></body></html>`;
  }
  if (url.pathname === "/check") {
    // "Terms" keeps its app state in click events, the way React does, and shows it in #terms-state.
    return `<!doctype html><html><head><title>Surf check fixture</title></head>
<body><output id="log"></output>
<input type="checkbox" id="news" checked><label for="news">Newsletter</label>
<input type="checkbox" id="terms"><label for="terms">Terms</label> <span id="terms-state">not accepted</span>
<input type="radio" name="size" id="small" checked><label for="small">Small</label>
<input type="radio" name="size" id="large"><label for="large">Large</label>
<select id="country"><option value="us">United States</option><option value="fr">France</option></select>
<button role="switch" id="frame-switch" aria-checked="false">Animated</button>
<button role="switch" id="saved-switch" aria-checked="false">Saved</button>
<select id="qty" aria-label="Qty"><option value="0">1</option><option value="1">2</option></select>
<label><input type="checkbox" id="styled" style="position:absolute;opacity:0;width:16px;height:16px"><span style="display:inline-block;width:16px;height:16px;border:1px solid"></span>Remember me</label>
<input type="checkbox" id="all"><label for="all">Select all</label>
<script>
  ${logFunction}
  // These switches commit their state a frame later and after a 400ms save, like animated or server-backed toggles.
  const flip = (el) => el.setAttribute("aria-checked", String(el.getAttribute("aria-checked") !== "true"));
  const frameSwitch = document.querySelector("#frame-switch");
  frameSwitch.addEventListener("click", () => requestAnimationFrame(() => flip(frameSwitch)));
  const savedSwitch = document.querySelector("#saved-switch");
  savedSwitch.addEventListener("click", () => setTimeout(() => flip(savedSwitch), 400));
  document.querySelector("#all").indeterminate = true;
  document.querySelector("#news").addEventListener("click", () => log("news"));
  document.querySelector("#terms").addEventListener("click", (event) => {
    document.querySelector("#terms-state").textContent = event.target.checked ? "accepted" : "not accepted";
    log("terms:" + event.isTrusted);
  });
</script></body></html>`;
  }
  if (url.pathname === "/transparent-field") {
    // Tilda-style consent box: the page draws the indicator and leaves the real checkbox transparent on top of it.
    return `<!doctype html><html><head><title>Surf transparent field fixture</title></head>
<body><label style="position:relative;display:inline-flex;gap:8px"><input type="checkbox" style="opacity:0;position:absolute;margin:0;width:16px;height:16px"> <div class="indicator" style="width:16px;height:16px;border:1px solid"></div> I agree</label>
<div role="button" style="opacity:0">Faded action</div></body></html>`;
  }
  if (url.pathname === "/type") {
    return `<!doctype html><html><head><title>Surf type fixture</title></head>
<body><input id="plain" type="text"><textarea id="notes"></textarea></body></html>`;
  }
  if (url.pathname === "/refs-a") {
    // The title says when the page came back from the back/forward cache instead of reloading.
    return `<!doctype html><html><head><title>Surf refs page A</title></head>
<body><a href="/refs-b">Billing settings</a> <button onclick="document.title = 'kept'">Keep my plan</button>
<script>addEventListener("pageshow", (event) => { if (event.persisted) document.title = "restored"; });</script>
</body></html>`;
  }
  if (url.pathname === "/refs-b") {
    return `<!doctype html><html><head><title>Surf refs page B</title></head>
<body><output id="log"></output> <a href="/refs-a">Back to plan</a>
<button onclick="document.querySelector('#log').textContent = 'deleted'">Delete account</button></body></html>`;
  }
  if (url.pathname === "/type-limits") {
    return `<!doctype html><html><head><title>Surf type limits fixture</title></head>
<body><input id="code" aria-label="Code" maxlength="4"><input id="locked" aria-label="Locked" readonly value="orig">
<input id="reverted" aria-label="Reverted" value="draft"><input id="wiped" aria-label="Wiped" value="draft">
<fieldset disabled><input id="off" aria-label="Off" value="orig"></fieldset>
<input id="shout" aria-label="Shout"><input id="name" aria-label="Name">
<script>
  const on = (id, edit) => document.getElementById(id).addEventListener("input", (event) => { event.target.value = edit(event.target.value); });
  on("reverted", () => "draft");
  on("wiped", () => "");
  on("shout", (value) => value.toUpperCase());
</script>
</body></html>`;
  }
  if (url.pathname === "/harvest") {
    // A feed that loads a cursor-paginated JSON API with a token header set by page JS and
    // renders a virtualized list (about five rows in the DOM). `?nonce` adds a one-time nonce
    // header per request, so a replayed request is rejected.
    return `<!doctype html><html><head><title>Surf harvest fixture</title>
<style>body{margin:0}#list{position:relative}.row{position:absolute;left:0;right:0;height:200px;margin:0}</style></head>
<body><div id="list" data-loaded="0"></div>
<script>
  const ROW = 200;
  const token = ["page", "token", "7f3a"].join("-");
  const nonceMode = new URLSearchParams(location.search).has("nonce");
  const list = document.getElementById("list");
  const items = [];
  let cursor;
  let loading = false;
  let done = false;
  function render() {
    list.style.height = (items.length + 1) * ROW + "px";
    const first = Math.max(0, Math.floor(scrollY / ROW) - 1);
    list.replaceChildren(...items.slice(first, first + 5).map((item, offset) => {
      const row = document.createElement("article");
      row.className = "row";
      row.dataset.id = item.id;
      row.style.top = (first + offset) * ROW + "px";
      const text = document.createElement("p");
      text.className = "text";
      text.textContent = item.text;
      row.append(text);
      return row;
    }));
    list.dataset.loaded = String(items.length);
    if (!done && scrollY + innerHeight >= list.offsetHeight - ROW) load();
  }
  async function load() {
    if (loading || done) return;
    loading = true;
    const headers = { "x-harvest-token": token };
    if (nonceMode) headers["x-harvest-nonce"] = crypto.randomUUID();
    const variables = JSON.stringify(cursor ? { cursor } : {});
    const response = await fetch("/harvest-api/v1/feed?variables=" + encodeURIComponent(variables), { headers });
    const page = await response.json();
    items.push(...page.data.items);
    cursor = page.data.cursors.find((entry) => entry.type === "Bottom")?.value;
    done = !cursor;
    loading = false;
    render();
  }
  addEventListener("scroll", render);
  load();
</script></body></html>`;
  }
  return null;
}

const harvestStats = { rejected: 0 };
const usedNonces = new Set();

/** The /harvest page's feed API: 5 pages of 4 items, Bottom cursors c1..c4. */
function harvestApi(request, response) {
  const url = new URL(request.url, "http://127.0.0.1");
  if (url.pathname !== "/harvest-api/v1/feed") return false;
  const send = (status, body) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (request.headers["x-harvest-token"] !== "page-token-7f3a") {
    send(401, { error: "missing token" });
    return true;
  }
  const nonce = request.headers["x-harvest-nonce"];
  if (nonce !== undefined) {
    if (usedNonces.has(nonce)) {
      harvestStats.rejected++;
      send(403, { error: "nonce reused" });
      return true;
    }
    usedNonces.add(nonce);
  }
  let page = Number.NaN;
  try {
    const cursor = JSON.parse(url.searchParams.get("variables") || "{}").cursor;
    page = cursor === undefined ? 0 : Number(/^c([1-4])$/.exec(cursor)?.[1]);
  } catch {}
  if (!Number.isInteger(page)) {
    send(400, { error: "bad cursor" });
    return true;
  }
  const items = Array.from({ length: 4 }, (_, index) => ({ id: `item-${page * 4 + index + 1}`, text: `Item ${page * 4 + index + 1}` }));
  const cursors = [{ type: "Top", value: "top" }, ...(page < 4 ? [{ type: "Bottom", value: `c${page + 1}` }] : [])];
  send(200, { data: { items, cursors } });
  return true;
}

try {
  if (!new Set(["darwin", "linux"]).has(process.platform)) {
    throw new Error(`Real Chrome E2E does not support ${process.platform}`);
  }

  const projectPackage = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const expectedPuppeteerVersion = projectPackage.devDependencies?.puppeteer;
  const projectPuppeteerPackagePath = join(repo, "node_modules/puppeteer/package.json");
  let resolvedPuppeteerPackagePath;
  try {
    resolvedPuppeteerPackagePath = require.resolve("puppeteer/package.json");
  } catch (error) {
    throw new Error("Project-local Puppeteer is not installed. Run `npm ci` first.", {
      cause: error,
    });
  }
  if (
    !existsSync(projectPuppeteerPackagePath) ||
    realpathSync(resolvedPuppeteerPackagePath) !== realpathSync(projectPuppeteerPackagePath)
  ) {
    throw new Error(
      `Real Chrome E2E resolved Puppeteer outside this project (${resolvedPuppeteerPackagePath}). Run \`npm ci\` first.`,
    );
  }
  const installedPuppeteerVersion = JSON.parse(
    readFileSync(projectPuppeteerPackagePath, "utf8"),
  ).version;
  if (installedPuppeteerVersion !== expectedPuppeteerVersion) {
    throw new Error(
      `Expected project-local Puppeteer ${expectedPuppeteerVersion}, found ${installedPuppeteerVersion}. Run \`npm ci\` first.`,
    );
  }

  ({ default: puppeteer } = await import("puppeteer"));
  const browserVersion = await puppeteer.browserVersion();
  if (browserVersion !== pinnedChromeVersion) {
    throw new Error(
      `Puppeteer ${installedPuppeteerVersion} expects Chrome ${browserVersion}, but this test pins ${pinnedChromeVersion}.`,
    );
  }
  chromeExecutablePath = await puppeteer.executablePath();
  if (!existsSync(chromeExecutablePath)) {
    throw new Error(
      `Pinned Chrome for Testing ${pinnedChromeVersion} is not installed. Run \`npx puppeteer browsers install chrome@${pinnedChromeVersion}\`.`,
    );
  }

  mkdirSync(home, { recursive: true });
  mkdirSync(surfTmp, { recursive: true });
  cpSync(join(repo, "dist"), extensionDir, { recursive: true });

  const installed = await execFileAsync(
    process.execPath,
    [join(repo, "native/cli.cjs"), "install"],
    { cwd: repo, env, timeout: 20_000 },
  );
  if (!installed.stdout.includes(`"Load unpacked" and choose:\n  ${join(repo, "dist")}\n`)) {
    throw new Error(`surf install did not print the extension folder to load: ${installed.stdout}`);
  }

  const standardManifest = join(
    home,
    process.platform === "darwin"
      ? "Library/Application Support/Google/Chrome/NativeMessagingHosts/surf.browser.host.json"
      : ".config/google-chrome/NativeMessagingHosts/surf.browser.host.json",
  );
  const nativeManifest = JSON.parse(readFileSync(standardManifest, "utf8"));
  const hostWrapper = (extraExports = "") =>
    `#!/usr/bin/env bash\necho $$ > ${JSON.stringify(hostPidPath)}\nexport SURF_SOCKET=${JSON.stringify(socketPath)}\nexport SURF_TMP=${JSON.stringify(surfTmp)}\n${extraExports}exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(repo, "native/host.cjs"))} "$@"\n`;
  writeFileSync(nativeManifest.path, hostWrapper());
  chmodSync(nativeManifest.path, 0o755);

  const testingManifest = join(profileDir, "NativeMessagingHosts/surf.browser.host.json");
  mkdirSync(join(profileDir, "NativeMessagingHosts"), { recursive: true });
  cpSync(standardManifest, testingManifest);

  crossOriginServer = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><html><head><title>Cross-origin fixture</title></head><body><p>cross-origin fixture</p></body></html>");
  });
  await new Promise((resolve, reject) => {
    crossOriginServer.once("error", reject);
    crossOriginServer.listen(0, "127.0.0.1", resolve);
  });
  const crossOriginBase = `http://127.0.0.1:${crossOriginServer.address().port}`;

  const boundRequests = [];
  server = createServer((request, response) => {
    if (harvestApi(request, response)) return;
    if (request.url === "/bound-api") {
      // Chrome sends Sec-Fetch-Dest on every request here; Node's fetch doesn't.
      boundRequests.push(request.headers["sec-fetch-dest"] ? "tab" : "direct");
      response.writeHead(200, {
        "content-type": "application/json",
        "secure-session-registration": '(ES256);path="/bound-register";challenge="c"',
      });
      response.end(JSON.stringify({ items: [{ title: "bound" }] }));
      return;
    }
    if (request.url === "/signed-out-api") {
      response.writeHead(403, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "sign in first" }));
      return;
    }
    const extraPage = fixturePages(request, { crossOriginBase });
    if (extraPage !== null) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(extraPage);
      return;
    }
    const hasSessionCookie = request.headers.cookie?.includes("surf_session=present") === true;
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "set-cookie": "surf_session=present; Path=/; HttpOnly; SameSite=Lax",
    });
    response.end(`<!doctype html>
<html>
  <head><title>Surf real Chrome fixture</title></head>
  <body>
    <main>
      <h1>Surf real Chrome fixture</h1>
      <p id="session-state">${hasSessionCookie ? "session-cookie-present" : "session-cookie-missing"}</p>
      <button id="fixture-button">Mark complete</button>
      <p id="fixture-result">Waiting for Surf</p>
    </main>
    <script>
      document.querySelector("#fixture-button").addEventListener("click", () => {
        document.querySelector("#fixture-result").textContent = "Clicked by Surf";
      });
    </script>
  </body>
</html>`);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const fixtureUrl = `http://127.0.0.1:${address.port}/fixture`;
  const navigationUrl = `${fixtureUrl}?navigated`;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // Opt-in autostart (#424): with no Surf host running, `surf go <url>` starts the browser from
  // surf.json browser.command (here Chrome for Testing through Puppeteer), opening <url>, then runs.
  const autostartProfileDir = join(scratch, "profile-autostart");
  const autostartPidPath = join(scratch, "autostart-launcher.pid");
  const autostartLauncher = join(scratch, "autostart-launcher.mjs");
  mkdirSync(join(autostartProfileDir, "NativeMessagingHosts"), { recursive: true });
  cpSync(standardManifest, join(autostartProfileDir, "NativeMessagingHosts/surf.browser.host.json"));
  writeFileSync(autostartLauncher, `import { writeFileSync } from "node:fs";
import puppeteer from ${JSON.stringify(import.meta.resolve("puppeteer"))};
writeFileSync(${JSON.stringify(autostartPidPath)}, String(process.pid));
const launched = await puppeteer.launch({
  headless: true,
  handleSIGTERM: false,
  executablePath: ${JSON.stringify(chromeExecutablePath)},
  enableExtensions: [${JSON.stringify(extensionDir)}],
  userDataDir: ${JSON.stringify(autostartProfileDir)},
  args: [...${JSON.stringify(process.platform === "linux" ? ["--no-sandbox"] : [])}, ...process.argv.slice(2)],
});
process.on("SIGTERM", () => launched.close().finally(() => process.exit(0)));
setInterval(() => {}, 60_000);
`);
  writeFileSync(
    join(home, "surf.json"),
    JSON.stringify({ browser: { autostart: true, command: [process.execPath, autostartLauncher], timeoutMs: 45_000 } }),
  );
  const autostartUrl = `${fixtureUrl}?autostart`;
  await execFileAsync(process.execPath, [join(repo, "native/cli.cjs"), "go", autostartUrl, "--no-screenshot"], {
    cwd: repo,
    env,
    timeout: 60_000,
  });
  const autostartTabs = JSON.parse(await runSurf("tab.list", "--json"));
  if (!autostartTabs.some((tab) => tab.url === autostartUrl && tab.active)) {
    throw new Error(`autostart did not open the go URL as the active tab: ${JSON.stringify(autostartTabs)}`);
  }
  rmSync(join(home, "surf.json"));
  await terminateProcess(Number.parseInt(readFileSync(autostartPidPath, "utf8"), 10), "autostart launcher");
  await terminateProcessesUsingProfile();
  if (existsSync(hostPidPath)) {
    await terminateProcess(Number.parseInt(readFileSync(hostPidPath, "utf8"), 10), "autostarted native host");
  }
  rmSync(hostPidPath, { force: true });
  rmSync(socketPath, { force: true });

  browser = await puppeteer.launch({
    headless: true,
    enableExtensions: [extensionDir],
    userDataDir: profileDir,
    env,
    args: process.platform === "linux" ? ["--no-sandbox"] : [],
  });
  browserPid = browser.process()?.pid;

  const workerTarget = await browser.waitForTarget(
    (target) =>
      target.type() === "service_worker" &&
      target.url().startsWith(`chrome-extension://${extensionId}/`),
    { timeout: 20_000 },
  );
  await waitFor(() => existsSync(socketPath), "Surf native-host socket");
  await waitFor(() => existsSync(hostPidPath), "Surf native-host PID");

  await runSurf("tab.new", fixtureUrl, "--json");
  await runSurf("go", navigationUrl, "--no-screenshot", "--json");
  const tabs = JSON.parse(await runSurf("tab.list", "--json"));
  const fixtureTab = tabs.find((tab) => tab.url === navigationUrl);
  if (!fixtureTab?.id) {
    throw new Error(`tab.list did not report the navigated fixture tab: ${JSON.stringify(tabs)}`);
  }

  // Extension APIs read a URL without a scheme as a file of the extension's own (#592).
  await runSurf("go", `127.0.0.1:${address.port}/fixture?typed`, "--tab-id", String(fixtureTab.id), "--no-screenshot");
  const typedUrl = JSON.parse(await runSurf("tab.list", "--json")).find((tab) => tab.id === fixtureTab.id)?.url;
  if (typedUrl !== `${fixtureUrl}?typed`) throw new Error(`go to a URL without a scheme opened ${typedUrl}`);

  // Chrome refuses port 1, and a data: URL in an open tab (#608).
  for (const [url, message] of [
    ["http://127.0.0.1:1/", "http://127.0.0.1:1/ failed to load (net::ERR_UNSAFE_PORT)"],
    ["data:text/html,<p>inline</p>", "Chrome doesn't let extensions open a data: URL in an open tab."],
  ]) {
    const failed = await runSurfExpectingFailure("go", url, "--tab-id", String(fixtureTab.id), "--no-screenshot");
    if (!failed.stderr.includes(message)) throw new Error(`go ${url} did not say why it failed: ${JSON.stringify(failed)}`);
  }
  await runSurf("go", navigationUrl, "--tab-id", String(fixtureTab.id), "--no-screenshot");

  // A window-mode session keeps its tab in its own window, not the focused one (#403).
  const sessionUrl = `${fixtureUrl}?session-window`;
  await runSurf("session.ensure", "e2e-window", sessionUrl, "--json");
  const sessionTab = JSON.parse(await runSurf("tab.list", "--json")).find((tab) => tab.url === sessionUrl);
  if (!sessionTab?.windowId || sessionTab.windowId === fixtureTab.windowId) {
    throw new Error(`session.ensure put its tab in the existing window: ${JSON.stringify({ sessionTab, fixtureTab })}`);
  }
  await runSurf("session.close", "e2e-window", "--json");

  const fixturePage = (await browser.pages()).find((page) => page.url() === navigationUrl);
  if (!fixturePage) throw new Error("Puppeteer could not find the navigated fixture page");
  let contentRealm;
  let contentRealmState;
  for (const realm of fixturePage.extensionRealms()) {
    const extension = await realm.extension();
    if (extension?.id === extensionId) {
      contentRealm = realm;
      contentRealmState = await realm.evaluate(() => ({
        text: document.body.textContent,
        visualHandler: typeof window.__piVisualIndicatorMessageHandler,
      }));
      break;
    }
  }
  if (!contentRealmState?.text?.includes("Surf real Chrome fixture")) {
    throw new Error("Surf content-script realm was not injected");
  }

  const worker = await workerTarget.worker();
  if (!worker) throw new Error("Could not access the Surf service worker");
  // The toolbar badge, as the user sees it: none while connected on the same version. This first
  // check matches the manifest's default too; the host-down and versions-differ checks below show
  // onDisconnect and HOST_READY setting it.
  const toolbar = () =>
    worker.evaluate(async () => ({
      text: await chrome.action.getBadgeText({}),
      title: await chrome.action.getTitle({}),
    }));
  const expectToolbar = async (expected, label) => {
    let seen;
    await waitFor(async () => {
      seen = await toolbar();
      return seen.text === expected.text && seen.title === expected.title;
    }, `${label} badge (last seen ${JSON.stringify(seen)})`, 4_000);
    console.log(`toolbar ${label}: ${JSON.stringify(seen)}`);
  };
  await expectToolbar({ text: "", title: "Connected · click to save and close this window's tabs" }, "connected");
  const directText = await worker.evaluate(
    async (tabId) => await chrome.tabs.sendMessage(tabId, { type: "GET_PAGE_TEXT" }, { frameId: 0 }),
    fixtureTab.id,
  );
  if (!directText?.text?.includes("Surf real Chrome fixture")) {
    throw new Error(
      `Direct page-text message failed: ${JSON.stringify({ contentRealmState, directText })}`,
    );
  }

  const initialText = await runSurf("page.text");
  if (!initialText.includes("Surf real Chrome fixture") || !initialText.includes("Waiting for Surf")) {
    throw new Error(`page.text did not contain fixture text: ${initialText}`);
  }

  const packageVersion = projectPackage.version;
  const doctorReport = JSON.parse(await runSurf("doctor", "--json"));
  if (
    doctorReport.versions?.cli !== packageVersion ||
    doctorReport.versions?.host !== packageVersion ||
    doctorReport.versions?.extension !== packageVersion
  ) {
    throw new Error(`doctor did not report matching versions: ${JSON.stringify(doctorReport.versions)}`);
  }

  const pageHtml = await runSurf("page.html");
  if (!pageHtml.startsWith("<!doctype html>") || !pageHtml.includes("<h1>Surf real Chrome fixture</h1>")) {
    throw new Error(`page.html without --selector did not return the document: ${pageHtml.slice(0, 300)}`);
  }

  const playbookRead = JSON.parse(
    await runSurf("use", "page", "read", "--json", "--tab-id", String(fixtureTab.id)),
  );
  if (
    playbookRead.strategy !== "network" ||
    typeof playbookRead.value !== "string" ||
    !playbookRead.value.includes("session-cookie-present")
  ) {
    throw new Error(
      `page playbook did not use page-context fetch with the browser session: ${JSON.stringify(playbookRead)}`,
    );
  }

  const pageRead = await runSurf("read", "--depth", "2", "--compact");
  if (!pageRead.includes('button "Mark complete"')) {
    throw new Error(`read did not contain the fixture button: ${pageRead}`);
  }

  await runSurf("click", "--selector", "#fixture-button", "--json");
  await waitFor(
    () => fixturePage.evaluate(() => document.querySelector("#fixture-result")?.textContent === "Clicked by Surf"),
    "Surf click result",
  );
  const clickedText = await runSurf("page.text");
  if (!clickedText.includes("Clicked by Surf")) {
    throw new Error(`page.text did not reflect the click: ${clickedText}`);
  }

  await contentRealm.evaluate(() => {
    const handleVisualIndicatorMessage = window.__piVisualIndicatorMessageHandler;
    window.__surfE2EVisualStates = [];
    window.__piVisualIndicatorMessageHandler = (type) => {
      handleVisualIndicatorMessage(type);
      window.__surfE2EVisualStates.push({
        display: document.querySelector("#pi-agent-glow")?.style.display ?? null,
        type,
      });
    };
  });

  const showResult = await worker.evaluate(
    async (tabId) =>
      await chrome.tabs.sendMessage(tabId, { type: "SHOW_AGENT_INDICATORS" }, { frameId: 0 }),
    fixtureTab.id,
  );
  if (!showResult?.success) {
    throw new Error(`Visual indicator show command failed: ${JSON.stringify(showResult)}`);
  }
  await waitFor(
    () => fixturePage.evaluate(() => document.querySelector("#pi-agent-glow") !== null),
    "visual indicator",
  );

  // js --file with a statement script (MV3 CSP)
  const statementScript = join(scratch, "statement-script.js");
  writeFileSync(
    statementScript,
    'const heading = document.querySelector("h1")?.textContent ?? "";\nreturn { title: document.title, heading };\n',
  );
  const statementResult = unwrapJson(
    await runSurf("js", "--file", statementScript, "--tab-id", String(fixtureTab.id), "--json"),
  );
  if (statementResult?.title !== "Surf real Chrome fixture" || statementResult?.heading !== "Surf real Chrome fixture") {
    throw new Error(`js --file with a leading declaration did not run: ${JSON.stringify(statementResult)}`);
  }

  // Page readiness
  const readiness = unwrapJson(await runSurf("page.readiness", "--json", "--tab-id", String(fixtureTab.id)));
  if (readiness.state !== "ready" || readiness.readyState !== "complete") {
    throw new Error(`page.readiness did not report ready: ${JSON.stringify(readiness)}`);
  }
  const waited = unwrapJson(
    await runSurf("wait.ready", "--json", "--tab-id", String(fixtureTab.id), "--selector", "#fixture-button", "--text", "Clicked by Surf"),
  );
  if (waited.state !== "ready" || typeof waited.polls !== "number" || waited.polls < 1) {
    throw new Error(`wait.ready did not settle on ready: ${JSON.stringify(waited)}`);
  }

  const loginTab = { tabId: tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/login`)) };
  const loginFailure = await runSurfExpectingFailure(
    "wait.ready", "--tab-id", String(loginTab.tabId), "--url-prefix", `${baseUrl}/fixture`, "--timeout", "5000",
  );
  if (!loginFailure.stderr.includes("login") || !loginFailure.stderr.includes("password field")) {
    throw new Error(`wait.ready did not classify the login bounce: ${JSON.stringify(loginFailure)}`);
  }
  const acceptedLogin = unwrapJson(
    await runSurf("wait.ready", "--json", "--tab-id", String(loginTab.tabId), "--url-prefix", `${baseUrl}/fixture`, "--accept", "login"),
  );
  if (acceptedLogin.state !== "login" || acceptedLogin.accepted !== true) {
    throw new Error(`wait.ready --accept login did not return the state: ${JSON.stringify(acceptedLogin)}`);
  }
  await runSurf("tab.close", "--id", String(loginTab.tabId), "--json");

  // read --summary: a fixed content-heavy page, so summary size growth fails here.
  const summaryTab = { tabId: tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/summary`)) };
  const summaryTabId = String(summaryTab.tabId);
  await runSurf("wait.element", "dialog", "--tab-id", summaryTabId, "--json");
  const fullRead = await runSurf("read", "--tab-id", summaryTabId);
  const summaryRead = await runSurf("read", "--summary", "--tab-id", summaryTabId);
  const summaryLines = summaryRead.split("\n");
  if (
    summaryLines[0] !== `Surf summary fixture — ${baseUrl}/summary` ||
    !summaryLines.includes('headings: h1 "Surf News", h2 "Story 1", h2 "Story 2", h2 "Story 3", h2 "Story 4", h2 "Story 5", h2 "Story 6", h2 "Story 7", h2 "Story 8", h2 "Story 9", +111 more') ||
    !summaryLines.includes("  main                     link 240, searchbox 1, button 1") ||
    !summaryLines.includes('  navigation "Sections"    link 8') ||
    !summaryLines.includes('dialogs: dialog "Cookie consent"') ||
    /\be\d+\b/.test(summaryRead)
  ) {
    throw new Error(`read --summary did not summarize the fixture:\n${summaryRead}`);
  }
  const summaryBytes = Buffer.byteLength(summaryRead);
  const fullReadBytes = Buffer.byteLength(fullRead);
  if (summaryBytes > 700 || summaryBytes * 10 > fullReadBytes) {
    throw new Error(`read --summary is ${summaryBytes} bytes; want at most 700 and a tenth of read's ${fullReadBytes}`);
  }
  const summaryJson = unwrapJson(await runSurf("read", "--summary", "--json", "--tab-id", summaryTabId));
  if (
    JSON.stringify(summaryJson.dialogs) !== JSON.stringify([{ role: "dialog", name: "Cookie consent" }]) ||
    JSON.stringify(summaryJson.regions.find(({ region }) => region === 'dialog "Cookie consent"')) !==
      JSON.stringify({ region: 'dialog "Cookie consent"', controls: { button: 2 } }) ||
    summaryJson.headingsOmitted !== 111
  ) {
    throw new Error(`read --summary --json did not return the summary fields: ${JSON.stringify(summaryJson)}`);
  }
  const summaryConflict = await runSurfExpectingFailure("read", "--summary", "--depth", "2", "--tab-id", summaryTabId);
  if (!summaryConflict.stderr.includes("--summary cannot be combined with --depth")) {
    throw new Error(`read --summary --depth did not fail clearly: ${JSON.stringify(summaryConflict)}`);
  }
  await runSurf("tab.close", "--id", summaryTabId, "--json");

  // frame.diagnose
  const framesTab = { tabId: tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/frames`)) };
  await runSurf("wait.element", "#sandboxed", "--tab-id", String(framesTab.tabId), "--json");
  await runSurf("wait.dom", "--tab-id", String(framesTab.tabId), "--json");
  const diagnosis = unwrapJson(await runSurf("frame.diagnose", "--json", "--tab-id", String(framesTab.tabId)));
  const byId = Object.fromEntries(diagnosis.domIframes.map((frame) => [frame.id, frame]));
  if (diagnosis.counts.domIframes !== 5 || !byId["same-origin"] || !byId["inline"] || !byId["cross-origin"] || !byId["sandboxed"] || !byId["shadowed"]) {
    throw new Error(`frame.diagnose did not list the five fixture iframes: ${JSON.stringify(diagnosis)}`);
  }
  if (byId["same-origin"].extensionFrameIds.length !== 1 || byId["same-origin"].cdpFrameIds.length !== 1) {
    throw new Error(`same-origin iframe was not correlated: ${JSON.stringify(byId["same-origin"])}`);
  }
  if (byId["shadowed"].shadowHost !== "div#host" || byId["shadowed"].extensionFrameIds.length !== 1) {
    throw new Error(`shadow-hosted iframe was not inventoried: ${JSON.stringify(byId["shadowed"])}`);
  }
  if (byId["inline"].cdpFrameIds.length !== 1) {
    throw new Error(`srcdoc iframe was not matched to its CDP frame by id: ${JSON.stringify(byId["inline"])}`);
  }
  if (!byId["inline"].blank || byId["cross-origin"].crossOrigin !== true || byId["sandboxed"].scriptsBlocked !== true) {
    throw new Error(`frame flags are wrong: ${JSON.stringify(byId)}`);
  }
  const sameOriginFrame = diagnosis.extensionFrames.find((frame) => frame.frameId === byId["same-origin"].extensionFrameIds[0]);
  if (!sameOriginFrame?.contentScriptReachable) {
    throw new Error(`content script PING did not reach the same-origin iframe: ${JSON.stringify(diagnosis.extensionFrames)}`);
  }
  if (!diagnosis.warnings.some((line) => line.includes("srcdoc")) || !diagnosis.warnings.some((line) => line.includes("allow-scripts"))) {
    throw new Error(`frame.diagnose warnings missing: ${JSON.stringify(diagnosis.warnings)}`);
  }
  await runSurf("tab.close", "--id", String(framesTab.tabId), "--json");

  // Native value setter
  const listTab = { tabId: tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/list`)) };
  await runSurf("wait.element", "#tracked", "--tab-id", String(listTab.tabId), "--json");
  await runSurf("type", "hello tracker", "--into", "#tracked", "--tab-id", String(listTab.tabId), "--no-screenshot", "--json");
  const listPage = (await browser.pages()).find((page) => page.url() === `${baseUrl}/list`);
  if (!listPage) throw new Error("Puppeteer could not find the list fixture page");
  const mirror = await listPage.evaluate(() => document.querySelector("#mirror")?.textContent);
  if (mirror !== "hello tracker") {
    throw new Error(`framework-controlled input did not observe the typed value (mirror=${JSON.stringify(mirror)})`);
  }
  await runSurf("tab.close", "--id", String(listTab.tabId), "--json");

  // Stale ref after a re-render
  const rerenderTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/rerender`)));
  await runSurf("wait.element", "#app button", "--tab-id", rerenderTabId, "--json");
  const staleRef = (await runSurf("read", "--tab-id", rerenderTabId)).match(/button "Save" \[(e\d+)\]/)?.[1];
  if (!staleRef) throw new Error("read did not list the rerender fixture button");
  await runSurf("type", "a", "--into", "#filter", "--tab-id", rerenderTabId, "--no-screenshot", "--json");
  const staleClick = await runSurfExpectingFailure("click", staleRef, "--tab-id", rerenderTabId, "--no-screenshot");
  const suggestedRef = staleClick.stderr.match(
    new RegExp(`Element ${staleRef} no longer exists\\. Did you mean (e\\d+) \\(button "Save"\\)\\? Otherwise run surf read\\.`),
  )?.[1];
  if (!suggestedRef) throw new Error(`stale ref click did not suggest the new ref: ${JSON.stringify(staleClick)}`);
  await runSurf("click", suggestedRef, "--tab-id", rerenderTabId, "--no-screenshot", "--json");
  const rerenderPage = (await browser.pages()).find((page) => page.url() === `${baseUrl}/rerender`);
  const rerenderLog = await rerenderPage?.evaluate(() => document.querySelector("#log")?.textContent);
  if (rerenderLog !== "saved") throw new Error(`suggested ref click did not reach the new button (log=${rerenderLog})`);
  await runSurf("tab.close", "--id", rerenderTabId, "--json");

  // Locators act only on an element the query names uniquely
  const locateTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/locate`)));
  await runSurf("wait.element", "#home-email", "--tab-id", locateTabId, "--json");
  const locatePage = (await browser.pages()).find((page) => page.url() === `${baseUrl}/locate`);
  const locateLog = () => locatePage.evaluate(() => document.querySelector("#log").textContent);
  await runSurf("locate.role", "button", "--name", "Save", "--action", "click", "--tab-id", locateTabId, "--no-screenshot");
  if ((await locateLog()) !== "save") throw new Error(`locate --name Save did not click the exact "Save" (log=${await locateLog()})`);
  const ambiguousDelete = await runSurfExpectingFailure(
    "locate.role", "button", "--name", "Delete", "--action", "click", "--tab-id", locateTabId, "--no-screenshot",
  );
  const deleteRefs = [...ambiguousDelete.stderr.matchAll(/^ {2}(e\d+) button "Delete"$/gm)].map((match) => match[1]);
  if (!ambiguousDelete.stderr.includes('2 elements match role "button" and name "Delete", so nothing was done') || deleteRefs.length !== 2) {
    throw new Error(`ambiguous locate did not list both candidates: ${JSON.stringify(ambiguousDelete)}`);
  }
  if ((await locateLog()) !== "save") throw new Error(`ambiguous locate acted anyway (log=${await locateLog()})`);
  await runSurf("click", deleteRefs[1], "--tab-id", locateTabId, "--no-screenshot");
  if ((await locateLog()) !== "save|delete 1002") throw new Error(`listed ref did not reach the second row (log=${await locateLog()})`);
  const ambiguousLabel = await runSurfExpectingFailure(
    "locate.label", "Email", "--action", "fill", "--value", "x@example.com", "--tab-id", locateTabId, "--no-screenshot",
  );
  const emailValues = await locatePage.evaluate(() => [...document.querySelectorAll("input")].map((input) => input.value));
  if (!ambiguousLabel.stderr.includes('2 elements match label "Email"') || emailValues.some(Boolean)) {
    throw new Error(`ambiguous locate.label filled a field: ${JSON.stringify({ ambiguousLabel, emailValues })}`);
  }
  await runSurf("tab.close", "--id", locateTabId, "--json");

  // Custom controls take their name from their content, so read lists them and locate picks the exact one
  const controlsTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/custom-controls`)));
  await runSurf("wait.element", "[role=button]", "--tab-id", controlsTabId, "--json");
  const controlsRead = await runSurf("read", "--no-text", "--tab-id", controlsTabId);
  for (const name of ["Save draft", "Save", "OK", "New item"]) {
    if (!new RegExp(`button "${name}" \\[e\\d+\\]`).test(controlsRead)) {
      throw new Error(`read did not name the custom button "${name}": ${controlsRead}`);
    }
  }
  await runSurf("locate.role", "button", "--name", "Save", "--action", "click", "--tab-id", controlsTabId, "--no-screenshot");
  const controlsLog = await runSurf("js", 'return document.querySelector("#log").textContent', "--tab-id", controlsTabId);
  if (controlsLog.trim().split("\n").at(-1) !== '"save"') {
    throw new Error(`locate --name Save did not click only the custom "Save" button: ${controlsLog}`);
  }
  await runSurf("tab.close", "--id", controlsTabId, "--json");

  // Form fields inside open shadow roots are listed, named from their shadow label, and typable by ref.
  const shadowTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/shadow-form`)));
  await runSurf("wait.element", "spl-input", "--tab-id", shadowTabId, "--json");
  const shadowRead = await runSurf("read", "--no-text", "--tab-id", shadowTabId);
  const shadowFieldRef = shadowRead.match(/textbox "First name" \[(e\d+)\]/)?.[1];
  if (!shadowFieldRef) throw new Error(`read did not list the shadow-root field "First name": ${shadowRead}`);
  if (!/button "Submit application" \[e\d+\]/.test(shadowRead)) {
    throw new Error(`read did not name the shadow-root slotted button "Submit application": ${shadowRead}`);
  }
  // Text drawn through a slot names the element holding the slot, not the shadow host as well.
  const shadowReadAll = await runSurf("read", "--all", "--no-text", "--tab-id", shadowTabId);
  for (const text of ["Personal information", "Submit application"]) {
    if (shadowReadAll.split(`"${text}"`).length !== 2) throw new Error(`read --all did not list "${text}" exactly once: ${shadowReadAll}`);
  }
  if (!/heading "Personal information" \[e\d+\]/.test(shadowReadAll)) {
    throw new Error(`read --all did not list the slotted title as the heading: ${shadowReadAll}`);
  }
  await runSurf("type", "Ada", "--ref", shadowFieldRef, "--tab-id", shadowTabId, "--no-screenshot");
  const shadowValue = await runSurf("js", 'return document.querySelector("spl-input").shadowRoot.querySelector("input").value', "--tab-id", shadowTabId);
  if (shadowValue.trim() !== '"Ada"') throw new Error(`type --ref did not reach the inner shadow input: ${shadowValue}`);
  const shadowLog = await runSurf("js", 'return document.querySelector("#log").textContent', "--tab-id", shadowTabId);
  if (shadowLog.trim() !== '"input:Ada"') throw new Error(`a light-DOM wrapper did not see the composed input event: ${shadowLog}`);
  await runSurf("tab.close", "--id", shadowTabId, "--json");

  // Locators reach fields inside open shadow roots and act on the inner input, not the host that shares its id.
  const shadowLocateTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/shadow-form`)));
  await runSurf("wait.element", "spl-input", "--tab-id", shadowLocateTabId, "--json");
  const innerRef = (await runSurf("read", "--no-text", "--tab-id", shadowLocateTabId)).match(/textbox "First name" \[(e\d+)\]/)?.[1];
  const locatedLabel = JSON.parse(await runSurf("locate.label", "First name", "--tab-id", shadowLocateTabId, "--json")).result;
  if (!innerRef || locatedLabel.ref !== innerRef) {
    throw new Error(`locate.label did not find the shadow-root input ${innerRef}: ${JSON.stringify(locatedLabel)}`);
  }
  const innerFocused = async () => (await runSurf(
    "js",
    'const host = document.querySelector("spl-input"); return document.activeElement === host && host.shadowRoot.activeElement === host.shadowRoot.querySelector("input")',
    "--tab-id", shadowLocateTabId,
  )).trim() === "true";
  const blurInner = () => runSurf(
    "js", 'document.querySelector("spl-input").shadowRoot.querySelector("input").blur(); return true', "--tab-id", shadowLocateTabId,
  );
  for (const locator of [["locate.role", "textbox", "--name", "First name"], ["locate.text", "First name"]]) {
    await blurInner();
    if (await innerFocused()) throw new Error("the shadow input stayed focused after blur");
    await runSurf(...locator, "--action", "click", "--tab-id", shadowLocateTabId, "--no-screenshot");
    if (!(await innerFocused())) throw new Error(`${locator.join(" ")} --action click did not focus the shadow-root input`);
  }
  // "First name" names its label exactly (the aria-hidden "*" is not part of it), so a longer label does not make it ambiguous.
  await runSurf(
    "js",
    'const spouse = document.createElement("spl-input"); spouse.id = "spouse-name"; spouse.setAttribute("label", "First name of spouse"); document.body.append(spouse); return true',
    "--tab-id", shadowLocateTabId,
  );
  await runSurf(
    "locate.label", "First name", "--action", "fill", "--value", "Ada", "--tab-id", shadowLocateTabId, "--no-screenshot",
  );
  const filled = await runSurf(
    "js",
    'return [document.querySelector("spl-input").shadowRoot.querySelector("input").value, document.querySelector("#log").textContent]',
    "--tab-id", shadowLocateTabId,
  );
  if (JSON.stringify(JSON.parse(filled)) !== '["Ada","input:Ada"]') {
    throw new Error(`locate.label fill did not reach the inner shadow input and its light-DOM listener: ${filled}`);
  }
  // A label over 100 characters names its field in full, so locate --name with the whole label finds it.
  const agreeLabel = "I have read and agree to the Terms of Service, the Privacy Policy, and the Acceptable Use Policy of this example website";
  await runSurf("locate.role", "checkbox", "--name", agreeLabel, "--action", "click", "--tab-id", shadowLocateTabId, "--no-screenshot");
  const agreed = await runSurf("js", 'return document.querySelector("#agree").checked', "--tab-id", shadowLocateTabId);
  if (agreed.trim() !== "true") throw new Error(`locate.role checkbox --name <full 120-character label> did not check it: ${agreed}`);
  await runSurf("tab.close", "--id", shadowLocateTabId, "--json");
  // read shows a field's current value, and never a password's
  const valuesTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/field-values`)));
  await runSurf("wait.element", "textarea", "--tab-id", valuesTabId, "--json");
  const emptyFields = await runSurf("read", "--no-text", "--tab-id", valuesTabId);
  const fieldRef = (pattern) => {
    const ref = emptyFields.match(pattern)?.[1];
    if (!ref) throw new Error(`read did not list ${pattern}: ${emptyFields}`);
    return ref;
  };
  for (const [pattern, text] of [
    [/textbox "hello@example\.com" \[(e\d+)\]/, "hello22"],
    [/textbox \[(e\d+)\] type="password"/, "s3cret-434"],
    [/textbox "Notes" \[(e\d+)\]/, "call back tomorrow"],
    [/textbox "SSN" \[(e\d+)\]/, "masked-434"],
    [/textbox "Quote" \[(e\d+)\]/, 'say "hi" \\'],
  ]) {
    await runSurf("type", text, "--ref", fieldRef(pattern), "--tab-id", valuesTabId, "--no-screenshot", "--json");
  }
  const filledFields = await runSurf("read", "--no-text", "--tab-id", valuesTabId);
  if (!/textbox "hello@example\.com" \[e\d+\] type="email" placeholder="hello@example\.com" value="hello22"/.test(filledFields) ||
      !filledFields.includes('value="call back tomorrow"') || filledFields.includes("s3cret") || !filledFields.includes("[value hidden]") ||
      !filledFields.includes('value="say \\"hi\\" \\\\"')) {
    throw new Error(`read did not show field values without the password: ${filledFields}`);
  }
  if (filledFields.includes("masked-434") || !/textbox "SSN" \[e\d+\] type="text" \[value hidden\]/.test(filledFields)) {
    throw new Error(`read showed a field the page masks on screen: ${filledFields}`);
  }
  // type --escapes turns \n, \t and \\ into a newline, a tab and one backslash; without it the text is typed literally.
  const notesRef = fieldRef(/textbox "Notes" \[(e\d+)\]/);
  const notesValue = async () => JSON.parse(await runSurf("js", 'return [document.querySelector("textarea").value]', "--tab-id", valuesTabId))[0];
  await runSurf("type", "a\\nb\\tc\\\\d", "--escapes", "--ref", notesRef, "--tab-id", valuesTabId, "--no-screenshot", "--json");
  const escaped = await notesValue();
  if (escaped !== "a\nb\tc\\d") throw new Error(`type --escapes did not type a newline, a tab and one backslash: ${JSON.stringify(escaped)}`);
  await runSurf("type", "a\\nb\\tc\\\\d", "--ref", notesRef, "--tab-id", valuesTabId, "--no-screenshot", "--json");
  const literal = await notesValue();
  if (literal !== "a\\nb\\tc\\\\d") throw new Error(`type without --escapes did not type the text literally: ${JSON.stringify(literal)}`);
  // page.text --ref prints a field's whole value with its newlines, an element's text, and never a secret field's value.
  const letter = `${"A".repeat(998)}\n\n${"B".repeat(996)}END!`;
  await runSurf("type", letter, "--ref", notesRef, "--tab-id", valuesTabId, "--no-screenshot", "--json");
  const letterText = await runSurf("page.text", "--ref", notesRef, "--tab-id", valuesTabId);
  if (letterText !== `${letter}\n`) {
    throw new Error(`page.text --ref did not print the whole 2,000-character value (got ${letterText.length} chars): ${JSON.stringify(letterText.slice(0, 200))}`);
  }
  const passwordRef = fieldRef(/textbox \[(e\d+)\] type="password"/);
  const secretText = await runSurfExpectingFailure("page.text", "--ref", passwordRef, "--tab-id", valuesTabId);
  if (!secretText.stderr.includes(`${passwordRef} is a secret field, so its value is not shown`) ||
      `${secretText.stdout}${secretText.stderr}`.includes("s3cret")) {
    throw new Error(`page.text --ref on a password field did not refuse without the value: ${JSON.stringify(secretText)}`);
  }
  const allFields = await runSurf("read", "--all", "--no-text", "--tab-id", valuesTabId);
  const paragraphRef = allFields.match(/paragraph "Check the letter before sending\." \[(e\d+)\]/)?.[1];
  if (!paragraphRef) throw new Error(`read --all did not list the paragraph: ${allFields}`);
  const paragraphText = await runSurf("page.text", "--ref", paragraphRef, "--tab-id", valuesTabId);
  if (paragraphText !== "Check the letter before sending.\n") {
    throw new Error(`page.text --ref on a paragraph did not print its text: ${JSON.stringify(paragraphText)}`);
  }
  await runSurf("tab.close", "--id", valuesTabId, "--json");
  // Page text is the rendered text: no CSS rules, script bodies, noscript text or hidden content
  const textTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/page-text`)));
  await runSurf("wait.element", "h1", "--tab-id", textTabId, "--json");
  const pageText = await runSurf("page.text", "--tab-id", textTabId);
  const readText = (await runSurf("read", "--tab-id", textTabId)).split("--- Page Text ---")[1] ?? "";
  for (const [command, output] of [["page.text", pageText], ["read", readText]]) {
    const leak = ["color:red", "scriptLeak", "noscriptLeak", "hiddenJsonLeak"].find((marker) => output.includes(marker));
    if (!output.includes("Visible copy") || leak) {
      throw new Error(`${command} page text was not the rendered text (leak: ${leak}): ${output}`);
    }
  }
  await runSurf("tab.close", "--id", textTabId, "--json");

  // read ends with how many controls it left off-screen and how to see them; --all lists them instead
  const offscreenTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/offscreen`)));
  await runSurf("wait.element", "input", "--tab-id", offscreenTabId, "--json");
  const onScreenRead = await runSurf("read", "--tab-id", offscreenTabId);
  if (onScreenRead.trimEnd().split("\n").at(-1) !== "+3 elements off-screen: surf read --all" || onScreenRead.includes('"Below 1" [e')) {
    throw new Error(`read did not end with the off-screen count: ${onScreenRead}`);
  }
  const allRead = await runSurf("read", "--all", "--tab-id", offscreenTabId);
  if (allRead.includes("off-screen") || !["Below 1", "Below 2", "Below 3"].every((name) => allRead.includes(`"${name}" [e`))) {
    throw new Error(`read --all did not list the off-screen controls without a count: ${allRead}`);
  }
  await runSurf("tab.close", "--id", offscreenTabId, "--json");

  // A ref click waits for a click a user could make, then clicks with trusted input
  const clickTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/click`)));
  await runSurf("wait.element", "#confirm", "--tab-id", clickTabId, "--json");
  const clickPage = (await browser.pages()).find((page) => page.url() === `${baseUrl}/click`);
  const clickLog = () => clickPage.evaluate(() => document.querySelector("#log").textContent);
  const clickRead = await runSurf("page.read", "--all", "--no-text", "--tab-id", clickTabId);
  const clickRef = (name) => refOf(clickRead, `button "${name}"`);
  const clickTab = ["--tab-id", clickTabId, "--no-screenshot"];
  const disabledClick = await runSurfExpectingFailure("click", clickRef("Submit order"), ...clickTab);
  if (!disabledClick.stderr.includes(`${clickRef("Submit order")} is disabled, so it was not clicked`)) {
    throw new Error(`a disabled button was not refused: ${JSON.stringify(disabledClick)}`);
  }
  const coveredClick = await runSurfExpectingFailure("click", clickRef("Delete order"), ...clickTab);
  if (!coveredClick.stderr.includes('is covered by dialog "Cookie consent", so it was not clicked')) {
    throw new Error(`a covered button was not refused: ${JSON.stringify(coveredClick)}`);
  }
  if ((await clickLog()) !== "") throw new Error(`a refused click fired anyway (log=${await clickLog()})`);
  await runSurf("click", clickRef("Pay now"), ...clickTab);
  await runSurf("click", clickRef("Archive order"), ...clickTab);
  await runSurf("click", "--selector", "#arm", ...clickTab);
  await runSurf("click", clickRef("Confirm order"), ...clickTab);
  await runSurf("click", clickRef("Options"), "--button", "right", ...clickTab);
  if ((await clickLog()) !== "pay|archive|confirm|menu") {
    throw new Error(`ref clicks did not reach trusted, clipped, late-enabled and right-click buttons (log=${await clickLog()})`);
  }
  // Selector clicks scroll and hit-test the same way: a button below the fold is clicked, a covered one refused.
  await runSurf("click", "--selector", "#far", ...clickTab);
  const coveredSelector = await runSurfExpectingFailure("click", "--selector", "#delete", ...clickTab);
  if (!coveredSelector.stderr.includes('selector "#delete" is covered by dialog "Cookie consent", so it was not clicked')) {
    throw new Error(`a covered selector match was not refused: ${JSON.stringify(coveredSelector)}`);
  }
  if ((await clickLog()) !== "pay|archive|confirm|menu|far") {
    throw new Error(`a selector click did not reach the button below the fold (log=${await clickLog()})`);
  }
  // A click that can't be a real mouse click goes in the page and says why, before its screenshot line.
  const frontTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/type`)));
  const hiddenClick = await runSurf("click", clickRef("Archive order"), "--tab-id", clickTabId);
  const hintAt = hiddenClick.indexOf(`because its tab is hidden`);
  if (hintAt === -1 || !hiddenClick.includes(`surf tab.switch ${clickTabId}`)
    || hintAt > hiddenClick.indexOf("Screenshot (pending):") || !(await clickLog()).endsWith("|archive")) {
    throw new Error(`a click in a background tab did not go in the page with a note: ${hiddenClick} (log=${await clickLog()})`);
  }
  await runSurf("tab.close", "--id", frontTabId, "--json");
  await runSurf("tab.close", "--id", clickTabId, "--json");

  // check/uncheck set a state: clicking only when it differs, with a trusted click the page's app state follows
  const checkTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/check`)));
  await runSurf("wait.element", "#country", "--tab-id", checkTabId, "--json");
  const checkPage = (await browser.pages()).find((page) => page.url() === `${baseUrl}/check`);
  const checkRead = await runSurf("page.read", "--all", "--no-text", "--tab-id", checkTabId);
  const checkRef = (role, name) => refOf(checkRead, `${role} "${name}"`);
  const checkTab = ["--tab-id", checkTabId, "--no-screenshot"];
  const missingOption = await runSurfExpectingFailure("select", checkRef("combobox", "United States"), "nowhere", ...checkTab);
  const alreadyChecked = await runSurf("check", checkRef("checkbox", "Newsletter"), ...checkTab);
  await runSurf("check", checkRef("checkbox", "Terms"), ...checkTab);
  const termsAccepted = await checkPage.evaluate(() => document.querySelector("#terms").checked && document.querySelector("#terms-state").textContent);
  await runSurf("uncheck", checkRef("checkbox", "Terms"), ...checkTab);
  const alreadyUnchecked = await runSurf("uncheck", checkRef("checkbox", "Terms"), ...checkTab);
  const radioUncheck = await runSurfExpectingFailure("uncheck", checkRef("radio", "Small"), ...checkTab);
  // Late state updates, a label standing for its hidden input, a partly checked box, and an option value that
  // is another option's text. Each runs even if an earlier one fails, so one failure lists every broken case.
  const lateRuns = [];
  for (const args of [
    ["check", checkRef("switch", "Animated")], ["check", checkRef("switch", "Saved")],
    ["check", checkRef("generic", "Remember me")], ["uncheck", checkRef("checkbox", "Select all")],
    ["form.fill", "--data", JSON.stringify([{ ref: checkRef("combobox", "1"), value: "1" }])],
  ]) lateRuns.push(await runSurf(...args, ...checkTab).then(() => "ok", (error) => `${args[0]}: ${error.stderr?.trim().split("\n").at(-1)}`));
  const lateState = await checkPage.evaluate(() => [
    document.querySelector("#frame-switch").getAttribute("aria-checked"), document.querySelector("#saved-switch").getAttribute("aria-checked"),
    document.querySelector("#styled").checked, document.querySelector("#all").checked, document.querySelector("#all").indeterminate,
    document.querySelector("#qty").value,
  ].join(","));
  if (lateRuns.some((run) => run !== "ok") || lateState !== "true,true,true,false,false,1") {
    throw new Error(`late, label, partly checked or option-value cases failed: ${JSON.stringify({ lateRuns, lateState })}`);
  }
  const checkState = await checkPage.evaluate(() => ({
    news: document.querySelector("#news").checked,
    terms: document.querySelector("#terms").checked,
    small: document.querySelector("#small").checked,
    country: document.querySelector("#country").value,
    log: document.querySelector("#log").textContent,
    termsState: document.querySelector("#terms-state").textContent,
  }));
  if (termsAccepted !== "accepted" || !alreadyChecked.includes("was already checked; nothing clicked") || !alreadyUnchecked.includes("was already unchecked; nothing clicked")
    || !radioUncheck.stderr.includes("is a radio button") || !missingOption.stderr.includes('no option matching "nowhere"')
    || JSON.stringify(checkState) !== JSON.stringify({ news: true, terms: false, small: true, country: "us", log: "terms:true|terms:true", termsState: "not accepted" })) {
    throw new Error(`check/uncheck/select did not set the requested state: ${JSON.stringify({ termsAccepted, alreadyChecked, alreadyUnchecked, radioUncheck, missingOption, checkState })}`);
  }
  await runSurf("tab.close", "--id", checkTabId, "--json");

  // A form field the page leaves transparent over its own drawing is still listed and its changes reported
  const transparentTab = ["--tab-id", String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/transparent-field`)))];
  await runSurf("wait.element", ".indicator", ...transparentTab, "--json");
  const transparentRead = await runSurf("read", "--no-text", ...transparentTab);
  const transparentRef = transparentRead.match(/checkbox(?: "[^"]*")? \[(e\d+)\]/)?.[1];
  const transparentCheck = transparentRef ? await runSurf("check", transparentRef, ...transparentTab, "--no-screenshot") : "";
  if (!transparentRef || transparentRead.includes("Faded action")
    || !new RegExp(`${transparentRef} checkbox[^\\n]* now checked`).test(transparentCheck)) {
    throw new Error(`a transparent form field was not listed or its change not reported: ${JSON.stringify({ transparentRead, transparentCheck })}`);
  }
  await runSurf("tab.close", "--id", transparentTab[1], "--json");

  // A ref from an earlier page in the tab never resolves on a later one, even when both pages
  // number their elements the same way, and a reload counts as a later page.
  const refsTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/refs-a`)));
  const refsTab = ["--tab-id", refsTabId, "--no-screenshot"];
  await runSurf("wait.ready", "--json", "--tab-id", refsTabId, "--selector", "button");
  const refNumbers = (read) => [...read.matchAll(/\[e(\d+)\]/g)].map((match) => Number(match[1]));
  const readA = await runSurf("read", "--no-text", ...refsTab);
  const keepRef = refOf(readA, 'button "Keep my plan"');
  await runSurf("click", refOf(readA, 'link "Billing settings"'), ...refsTab);
  await runSurf("wait.ready", "--json", "--tab-id", refsTabId, "--selector", "a[href=\"/refs-a\"]");
  const readB = await runSurf("read", "--no-text", ...refsTab);
  const deleteRef = refOf(readB, 'button "Delete account"');
  if (Math.min(...refNumbers(readB)) <= Math.max(...refNumbers(readA))) {
    throw new Error(`page B reused page A's ref numbers: ${JSON.stringify({ readA, readB })}`);
  }
  const pageB = (await browser.pages()).find((page) => page.url() === `${baseUrl}/refs-b`);
  const staleKeep = await runSurfExpectingFailure("click", keepRef, ...refsTab);
  if (!staleKeep.stderr.includes(`${keepRef} is from an earlier page in this tab (${baseUrl}/refs-a).`)) {
    throw new Error(`a ref from page A was not refused on page B: ${JSON.stringify(staleKeep)}`);
  }
  if ((await pageB.evaluate(() => document.querySelector("#log").textContent)) !== "") {
    throw new Error("a ref from page A clicked an element on page B");
  }
  await runSurf("tab.reload", ...refsTab);
  await runSurf("wait.ready", "--json", "--tab-id", refsTabId, "--selector", "a[href=\"/refs-a\"]");
  const staleDelete = await runSurfExpectingFailure("click", deleteRef, ...refsTab);
  if (!staleDelete.stderr.includes(`${deleteRef} is from an earlier page in this tab (${baseUrl}/refs-b).`)) {
    throw new Error(`a ref from before a reload was not refused: ${JSON.stringify(staleDelete)}`);
  }
  await runSurf("back", ...refsTab);
  await runSurf("wait.ready", "--json", "--tab-id", refsTabId, "--selector", "button");
  const titleOfRefsTab = async () =>
    JSON.parse(await runSurf("tab.list", "--json")).find((tab) => String(tab.id) === refsTabId)?.title;
  const backTitle = await titleOfRefsTab();
  if (backTitle !== "restored") throw new Error(`surf back did not restore page A from the back/forward cache (title=${backTitle})`);
  const staleOnRestored = await runSurfExpectingFailure("click", deleteRef, ...refsTab);
  if (!staleOnRestored.stderr.includes(`${deleteRef} is from an earlier page in this tab (${baseUrl}/refs-b).`)) {
    throw new Error(`a restored page did not name the page visited after it: ${JSON.stringify(staleOnRestored)}`);
  }
  // The same document, so its own refs still work.
  await runSurf("click", keepRef, ...refsTab);
  if ((await titleOfRefsTab()) !== "kept") throw new Error("a restored page did not accept its own ref");
  await runSurf("tab.close", "--id", refsTabId, "--json");

  // CDP type enters punctuation and non-ASCII exactly
  const typeTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/type`)));
  await runSurf("wait.element", "#notes", "--tab-id", typeTabId, "--json");
  const typePage = (await browser.pages()).find((page) => page.url() === `${baseUrl}/type`);
  if (!typePage) throw new Error("Puppeteer could not find the type fixture page");
  const punctuated = "john.smith-private's (a&b)#1!%$\" `~=+[]{}\\|;:<>,/?^*_@ é 😀";
  for (const selector of ["#plain", "#notes"]) {
    await runSurf("click", "--selector", selector, "--tab-id", typeTabId, "--no-screenshot", "--json");
    await runSurf("type", punctuated, "--tab-id", typeTabId, "--no-screenshot", "--json");
    const typedValue = await typePage.evaluate((target) => document.querySelector(target).value, selector);
    if (typedValue !== punctuated) {
      throw new Error(`type into ${selector} did not enter the exact text: ${JSON.stringify(typedValue)}`);
    }
  }
  await runSurf("tab.close", "--id", typeTabId, "--json");

  // type refuses text a field can't take and fails when the page doesn't keep the value
  const limitsTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/type-limits`)));
  await runSurf("wait.element", "#name", "--tab-id", limitsTabId, "--json");
  const limitsRead = await runSurf("read", "--tab-id", limitsTabId);
  const limitsRef = (name) => refOf(limitsRead, `textbox "${name}"`);
  for (const [name, text, reason] of [
    ["Code", "ABCDEFGH", "accepts at most 4 characters, but 8 were given"],
    ["Locked", "new", "is read-only"],
    ["Reverted", "hello", "did not keep the typed text"],
    ["Wiped", "hello", "did not keep the typed text"],
    ["Off", "new", "is disabled"],
  ]) {
    const ref = limitsRef(name);
    const refused = await runSurfExpectingFailure("type", text, "--ref", ref, "--tab-id", limitsTabId, "--no-screenshot");
    if (!refused.stderr.includes(`${ref} ${reason}`)) throw new Error(`type into ${name} did not fail with "${reason}": ${JSON.stringify(refused)}`);
  }
  const intoRefused = await runSurfExpectingFailure("type", "new", "--into", "#locked", "--tab-id", limitsTabId, "--no-screenshot");
  if (!intoRefused.stderr.includes("#locked is read-only")) throw new Error(`type --into a read-only field did not fail: ${JSON.stringify(intoRefused)}`);
  // A field that reformats the text (a mask) still counts as typed.
  await runSurf("type", "ada", "--ref", limitsRef("Shout"), "--tab-id", limitsTabId, "--no-screenshot", "--json");
  const fillData = JSON.stringify([{ ref: limitsRef("Name"), value: "Ada" }, { ref: limitsRef("Locked"), value: "new" }]);
  const partial = await runSurfExpectingFailure("form.fill", "--data", fillData, "--tab-id", limitsTabId, "--no-screenshot");
  if (!partial.stderr.includes("Filled 1 of 2 fields.") || !partial.stderr.includes(`${limitsRef("Locked")} is read-only`)) {
    throw new Error(`form.fill did not report its partial fill: ${JSON.stringify(partial)}`);
  }
  const limitsPage = (await browser.pages()).find((page) => page.url() === `${baseUrl}/type-limits`);
  const limitValues = await limitsPage?.evaluate(() => [...document.querySelectorAll("input")].map((input) => `${input.id}=${input.value}`).join(" "));
  if (limitValues !== "code= locked=orig reverted=draft wiped= off=orig shout=ADA name=Ada") {
    throw new Error(`type changed fields it refused or missed the ones it may fill: ${limitValues}`);
  }
  await runSurf("tab.close", "--id", limitsTabId, "--json");

  // js --file with statements and --options
  const optionsScript = join(repo, "test/e2e/fixtures/list-items.js");
  const listTabForJs = { tabId: tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/list?q=js`)) };
  await runSurf("wait.ready", "--json", "--tab-id", String(listTabForJs.tabId), "--selector", ".item");
  const jsOutput = unwrapJson(
    await runSurf("js", "--file", optionsScript, "--options", '{"limit": 1}', "--tab-id", String(listTabForJs.tabId), "--json"),
  );
  if (jsOutput?.query !== "js" || jsOutput?.total !== 1 || jsOutput?.rows?.[0]?.title !== "Item 1") {
    throw new Error(`js --file with statements and --options did not return the script result: ${JSON.stringify(jsOutput)}`);
  }
  const optionsTabId = String(listTabForJs.tabId);
  const inlineOptions = unwrapJson(await runSurf(
    "js", "return {limit: SURF_OPTIONS.limit, frozen: Object.isFrozen(SURF_OPTIONS)};",
    "--options", '{"limit":2}', "--tab-id", optionsTabId, "--json",
  ));
  if (inlineOptions.limit !== 2 || inlineOptions.frozen !== true) {
    throw new Error(`js inline options failed: ${JSON.stringify(inlineOptions)}`);
  }
  await runSurf("js", `const frame = document.createElement('iframe'); frame.src = '${baseUrl}/list?q=frame'; document.body.append(frame);`, "--tab-id", optionsTabId);
  let childFrame;
  await waitFor(async () => {
    const result = unwrapJson(await runSurf("frame.list", "--tab-id", optionsTabId, "--json"));
    childFrame = result.find((frame) => frame.url === `${baseUrl}/list?q=frame`);
    return Boolean(childFrame);
  }, "options child frame");
  const frameOutput = unwrapJson(await runSurf(
    "frame.js", "--id", childFrame.frameId, "--file", optionsScript,
    "--options", '{"limit":2}', "--tab-id", optionsTabId, "--json",
  ));
  if (frameOutput.query !== "frame" || frameOutput.total !== 2 || frameOutput.rows[1].title !== "Item 2") {
    throw new Error(`frame.js file options failed: ${JSON.stringify(frameOutput)}`);
  }
  const frameInline = unwrapJson(await runSurf(
    "frame.js", "--id", childFrame.frameId,
    "return {query: new URL(location.href).searchParams.get('q'), frozen: Object.isFrozen(SURF_OPTIONS), limit: SURF_OPTIONS.limit};",
    "--options", '{"limit":3}', "--tab-id", optionsTabId, "--json",
  ));
  if (frameInline.query !== "frame" || frameInline.frozen !== true || frameInline.limit !== 3) {
    throw new Error(`frame.js inline options failed: ${JSON.stringify(frameInline)}`);
  }
  await runSurf("tab.close", "--id", optionsTabId, "--json");

  // extract owned lifecycle
  const pagesBeforeExtract = (await browser.pages()).length;
  const extracted = JSON.parse(await runSurf(
    "extract", `${baseUrl}/list?q=extract`, "--file", optionsScript,
    "--options", '{"limit":2}', "--ready-selector", ".item", "--json",
  ));
  if (extracted.rowCount !== 2 || extracted.data?.query !== "extract" || extracted.rows?.[1]?.title !== "Item 2") {
    throw new Error(`extract success contract failed: ${JSON.stringify(extracted)}`);
  }
  const acceptedEmpty = JSON.parse(await runSurf(
    "extract", `${baseUrl}/list?empty=1`, "--file", optionsScript,
    "--empty-text", "No results for this search.", "--json",
  ));
  if (acceptedEmpty.rowCount !== 0 || acceptedEmpty.readiness?.state !== "empty") {
    throw new Error(`extract accepted-empty contract failed: ${JSON.stringify(acceptedEmpty)}`);
  }
  const rejectedEmpty = await runSurfExpectingFailure(
    "extract", `${baseUrl}/list?empty=1`, "--file", optionsScript,
    "--retry", "1", "--retry-delay-ms", "0", "--json",
  );
  const emptyError = JSON.parse(rejectedEmpty.stdout).error;
  if (emptyError?.code !== "empty_result" || emptyError?.details?.attempts !== 2) {
    throw new Error(`extract rejected-empty contract failed: ${JSON.stringify(emptyError)}`);
  }
  if ((await browser.pages()).length !== pagesBeforeExtract) {
    throw new Error("extract leaked an owned tab");
  }

  // Page changes after actions
  const changesTab = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/changes`)));
  await runSurf("wait.ready", "--json", "--tab-id", changesTab, "--selector", "#leave");
  const dialogOutput = await runSurf("click", "--selector", "#open-dialog", "--tab-id", changesTab);
  const dialogButtons = Object.fromEntries(
    [...dialogOutput.matchAll(/^ {6}(e\d+) button "(Cancel|Delete)"$/gm)].map((match) => [match[2], match[1]]),
  );
  if (!/^changed \(settled in \d+ms\):$/m.test(dialogOutput) || !dialogOutput.includes('  + dialog "Delete project?"\n') || !dialogButtons.Cancel || !dialogButtons.Delete) {
    throw new Error(`click did not report the opened dialog and its buttons: ${dialogOutput}`);
  }
  const confirmOutput = await runSurf("click", dialogButtons.Delete, "--settle", "1000", "--no-screenshot", "--tab-id", changesTab);
  if (!confirmOutput.includes('  - dialog "Delete project?"')) {
    throw new Error(`clicking the reported dialog ref did not remove the dialog: ${confirmOutput}`);
  }
  if (!(await runSurf("page.text", "--tab-id", changesTab)).includes("Project deleted")) {
    throw new Error("clicking the reported dialog ref did not reach the dialog button");
  }
  const checkbox = JSON.parse(await runSurf("click", "--selector", "#notify", "--settle", "1000", "--no-screenshot", "--tab-id", changesTab, "--json"));
  const checkboxChanges = checkbox.pageChanges?.changes;
  if (checkboxChanges?.length !== 1 || checkboxChanges[0].kind !== "changed" || checkboxChanges[0].name !== "Email me" || checkboxChanges[0].property !== "checked" || checkboxChanges[0].to !== true) {
    throw new Error(`checkbox toggle did not report one state change: ${JSON.stringify(checkbox)}`);
  }
  // A button renamed in place gets the ref the next read lists, not the one read gave it before.
  const editRef = refOf(await runSurf("read", "--tab-id", changesTab), 'button "Edit"');
  const renamed = JSON.parse(await runSurf("click", "--selector", "#rename", "--settle", "1000", "--no-screenshot", "--tab-id", changesTab, "--json"));
  const renamedRef = renamed.pageChanges?.changes?.find((change) => change.name === "Save edits")?.ref;
  const nextRead = await runSurf("read", "--tab-id", changesTab);
  if (!renamedRef || renamedRef === editRef || renamedRef !== refOf(nextRead, 'button "Save edits"')) {
    throw new Error(`a renamed button's change ref (${renamedRef}, was ${editRef}) did not match the next read: ${JSON.stringify(renamed)}\n${nextRead}`);
  }
  const timeNoop = async (...flags) => {
    const startedAt = Date.now();
    const output = await runSurf("click", "--selector", "#noop", "--no-screenshot", "--tab-id", changesTab, ...flags);
    return { ms: Date.now() - startedAt, output };
  };
  const noopRuns = [];
  for (let run = 0; run < 3; run++) noopRuns.push({ plain: await timeNoop("--no-diff"), diff: await timeNoop() });
  const median = (values) => values.sort((a, b) => a - b)[1];
  const noopLatency = {
    noDiffMs: median(noopRuns.map((run) => run.plain.ms)),
    diffMs: median(noopRuns.map((run) => run.diff.ms)),
  };
  noopLatency.addedMs = noopLatency.diffMs - noopLatency.noDiffMs;
  if (noopRuns.some((run) => !/^no visible change \(quiet \d+ms\)$/m.test(run.diff.output) || run.plain.output.includes("visible change"))) {
    throw new Error(`no-op click did not report no visible change: ${JSON.stringify(noopRuns)}`);
  }
  if (noopLatency.addedMs > 1500) {
    throw new Error(`page changes added too much latency to a no-op click: ${JSON.stringify(noopLatency)}`);
  }
  const secret = "hunter2-page-changes";
  const typedOutput = await runSurf("type", secret, "--into", "#secret", "--settle", "1000", "--no-screenshot", "--tab-id", changesTab);
  const typedJson = await runSurf("type", `${secret}-json`, "--into", "#secret", "--settle", "1000", "--no-screenshot", "--tab-id", changesTab, "--json");
  if (!/"Password" {2}value changed$/m.test(typedOutput) || typedOutput.includes(secret) || typedJson.includes(secret)) {
    throw new Error(`typing into a password field leaked or missed the change: ${typedOutput}\n${typedJson}`);
  }
  const tickerOutput = await runSurf("click", "--selector", "#ticker-start", "--settle", "600", "--no-screenshot", "--tab-id", changesTab);
  if (!/^still changing after \d+ms \(partial\):$/m.test(tickerOutput)) {
    throw new Error(`a page that keeps changing was not reported as partial: ${tickerOutput}`);
  }
  const leaveOutput = await runSurf("click", "--selector", "#leave", "--no-screenshot", "--tab-id", changesTab);
  const navigatedLines = leaveOutput.split("\n").filter((line) => line.startsWith("navigated: "));
  if (navigatedLines.length !== 1 || navigatedLines[0] !== `navigated: ${baseUrl}/changes -> ${baseUrl}/changes-target "Changes target"` || leaveOutput.includes("changed (")) {
    throw new Error(`a navigating click did not report one navigation line: ${leaveOutput}`);
  }
  await runSurf("tab.close", "--id", changesTab, "--json");

  // Native JS dialogs (#343): the click that opens one returns, and dialog.* handle it.
  const nativeDialogNotice = (type, message) =>
    `Native ${type} dialog is open: ${JSON.stringify(message)}. Close it with dialog.accept or dialog.dismiss.`;
  const expectNativeDialog = async (tabId, type, message) => {
    const info = unwrapJson(await runSurf("dialog.info", "--tab-id", tabId, "--json"));
    if (info?.hasDialog !== true || info.type !== type || info.message !== message) {
      throw new Error(`dialog.info did not report the open ${type} dialog: ${JSON.stringify(info)}`);
    }
  };
  // CDP click (--selector) on a tab the debugger already controls.
  const cdpDialogTab = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/native-dialog`)));
  await runSurf("wait.ready", "--json", "--tab-id", cdpDialogTab, "--selector", "#confirm");
  for (const flags of [[], ["--no-diff", "--no-screenshot"]]) {
    const clicked = await runSurf("click", "--selector", "#alert", "--tab-id", cdpDialogTab, ...flags);
    if (clicked.trim() !== `OK\n${nativeDialogNotice("alert", "hi")}`) {
      throw new Error(`a click that opened alert() did not report it (${flags.join(" ")}): ${clicked}`);
    }
    await expectNativeDialog(cdpDialogTab, "alert", "hi");
    await runSurf("dialog.accept", "--tab-id", cdpDialogTab, "--no-screenshot");
    if (unwrapJson(await runSurf("dialog.info", "--tab-id", cdpDialogTab, "--json"))?.hasDialog !== false) {
      throw new Error("dialog.accept did not close the alert");
    }
  }
  // The page opens this one after the click has returned, while surf waits for it to settle (#581).
  const lateClickAt = Date.now();
  const late = await runSurf("click", "--selector", "#late", "--tab-id", cdpDialogTab, "--no-screenshot");
  if (late.trim() !== `OK\n${nativeDialogNotice("alert", "late")}` || Date.now() - lateClickAt > 5_000) {
    throw new Error(`a dialog opened during the settle wait was not reported at once (${Date.now() - lateClickAt} ms): ${late}`);
  }
  await runSurf("dialog.accept", "--tab-id", cdpDialogTab, "--no-screenshot");
  await runSurf("tab.close", "--id", cdpDialogTab, "--json");
  // Content-script click (ref) on a tab no command has attached the debugger to yet.
  const refDialogTab = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/native-dialog`)));
  const confirmRef = (await runSurf("page.read", "--tab-id", refDialogTab)).match(/button "Confirm" \[(e\d+)\]/)?.[1];
  for (const [flags, verb, answer] of [[[], "dialog.dismiss", "no"], [["--no-diff", "--no-screenshot"], "dialog.accept", "yes"]]) {
    const clicked = await runSurf("click", confirmRef, "--tab-id", refDialogTab, ...flags);
    if (clicked.trim() !== `OK\n${nativeDialogNotice("confirm", "Sure?")}`) {
      throw new Error(`a ref click that opened confirm() did not report it (${flags.join(" ")}): ${clicked}`);
    }
    await expectNativeDialog(refDialogTab, "confirm", "Sure?");
    await runSurf(verb, "--tab-id", refDialogTab, "--no-screenshot");
    if (!(await runSurf("page.text", "--tab-id", refDialogTab)).includes(`Alert Confirm ${answer}`)) {
      throw new Error(`${verb} did not answer the confirm() with ${answer}`);
    }
  }
  await runSurf("tab.close", "--id", refDialogTab, "--json");

  // A command cut short by a navigation names the navigation, not a missing content script.
  const leavingTab = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/navigates-away`)));
  await runSurf("wait.ready", "--json", "--tab-id", leavingTab, "--selector", "p");
  const cutShort = await runSurfExpectingFailure("wait.element", "#never", "--timeout", "15000", "--tab-id", leavingTab);
  if (!cutShort.stderr.includes("The page navigated or closed")) {
    throw new Error(`a wait cut short by navigation did not report the navigation: ${JSON.stringify(cutShort)}`);
  }
  await runSurf("tab.close", "--id", leavingTab, "--json");

  // Upload through the visible button that opens a hidden file input's chooser (#363).
  const uploadTab = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/upload`)));
  await runSurf("wait.ready", "--json", "--tab-id", uploadTab, "--selector", "#upload-button");
  const uploadFile = join(scratch, "resume.txt");
  writeFileSync(uploadFile, "resume\n");
  const uploadRead = await runSurf("page.read", "--tab-id", uploadTab);
  const uploadRef = (label) => refOf(uploadRead, `"${label}"`);
  await runSurf("upload", "--ref", uploadRef("Upload resume"), "--files", uploadFile, "--tab-id", uploadTab);
  if (!(await runSurf("page.text", "--tab-id", uploadTab)).includes("Uploaded 1 file: resume.txt")) {
    throw new Error("upload --ref <button> did not set the file on the hidden input it opens");
  }
  const coverFile = join(scratch, "cover.txt");
  writeFileSync(coverFile, "cover\n");
  await runSurf("upload", "--ref", uploadRef("Cover letter"), "--files", coverFile, "--tab-id", uploadTab);
  if (!(await runSurf("page.text", "--tab-id", uploadTab)).includes("Uploaded 1 file: cover.txt")) {
    throw new Error("upload --ref <file input> no longer sets the file");
  }
  const noChooserStart = Date.now();
  const noChooser = await runSurfExpectingFailure("upload", "--ref", uploadRef("Does nothing"), "--files", uploadFile, "--tab-id", uploadTab);
  const noChooserMs = Date.now() - noChooserStart;
  if (noChooserMs > 15_000 || !`${noChooser.stdout}${noChooser.stderr}`.includes("No file chooser opened")) {
    throw new Error(`upload --ref <button that opens nothing> did not fail naming the file chooser (${noChooserMs}ms): ${JSON.stringify(noChooser)}`);
  }
  if (!(await runSurf("page.read", "--tab-id", uploadTab)).includes("Upload resume")) {
    throw new Error("page.read failed on the tab after a failed upload");
  }
  await runSurf("tab.close", "--id", uploadTab, "--json");

  await runSurf("screenshot", "--output", screenshotPath);
  const png = readFileSync(screenshotPath);
  if (png.length < 100 || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
    throw new Error("screenshot was not a valid PNG");
  }
  await waitFor(
    () => fixturePage.evaluate(() => document.querySelector("#pi-agent-glow") !== null),
    "visual indicator restoration after screenshot",
  );
  const screenshotVisualStates = await contentRealm.evaluate(() => window.__surfE2EVisualStates);
  const hiddenForScreenshot = screenshotVisualStates.find(
    (state) => state.type === "HIDE_FOR_TOOL_USE",
  );
  const restoredAfterScreenshot = screenshotVisualStates.find(
    (state) => state.type === "SHOW_AFTER_TOOL_USE",
  );
  if (hiddenForScreenshot?.display !== "none" || restoredAfterScreenshot?.display !== "") {
    throw new Error(
      `Screenshot did not hide and restore the visual indicator: ${JSON.stringify(screenshotVisualStates)}`,
    );
  }

  const hideResult = await worker.evaluate(
    async (tabId) =>
      await chrome.tabs.sendMessage(tabId, { type: "HIDE_AGENT_INDICATORS" }, { frameId: 0 }),
    fixtureTab.id,
  );
  if (!hideResult?.success) {
    throw new Error(`Visual indicator hide command failed: ${JSON.stringify(hideResult)}`);
  }
  await waitFor(
    () => fixturePage.evaluate(() => document.querySelector("#pi-agent-glow") === null),
    "visual indicator removal",
  );

  // Site harvesting through a project playbook: replay, replay rejected -> drive, and DOM collect.
  const harvestUrl = `${baseUrl}/harvest`;
  const harvestProject = join(scratch, "harvest-project");
  const harvestPlaybook = join(harvestProject, ".surf/playbooks/harvest");
  mkdirSync(join(harvestPlaybook, "ops"), { recursive: true });
  writeFileSync(
    join(harvestPlaybook, "playbook.json"),
    JSON.stringify({ id: "harvest", version: "1.0.0", origins: [baseUrl] }),
  );
  const feedRecords = { find: { exists: ["id", "text"] }, key: "id", fields: { id: "id", text: "text" } };
  const collectFeed = {
    using: "collect",
    open: "{{url}}",
    item: ".row",
    key: ":scope@data-id",
    fields: { id: ":scope@data-id", text: ".text" },
    scrollDelayMs: 300,
  };
  const feedOp = (id, api) => ({
    id,
    args: { url: { required: true } },
    run: [{ using: "api", open: "{{url}}", records: feedRecords, expect: { minItems: 1 }, ...api }, collectFeed],
  });
  writeFileSync(
    join(harvestPlaybook, "ops/feed.json"),
    JSON.stringify(
      feedOp("feed", {
        match: "/harvest-api/*/feed",
        cursor: { find: { equals: { type: "Bottom" } }, path: "value", into: "query.variables.cursor" },
      }),
    ),
  );
  writeFileSync(
    join(harvestPlaybook, "ops/feed-unmatched.json"),
    JSON.stringify(feedOp("feed-unmatched", { match: "/harvest-api/*/never", timeoutMs: 3000 })),
  );
  const expectedFeed = JSON.stringify(
    Array.from({ length: 20 }, (_, index) => ({ id: `item-${index + 1}`, text: `Item ${index + 1}` })),
  );
  const harvestTab = tabIdFromOutput(await runSurf("tab.new", fixtureUrl, "--json"));
  const useHarvest = async (...args) =>
    (
      await execFileAsync(
        process.execPath,
        [join(repo, "native/cli.cjs"), "use", "harvest", ...args, "--tab-id", String(harvestTab)],
        { cwd: harvestProject, env, timeout: 90_000, maxBuffer: 10 * 1024 * 1024 },
      )
    ).stdout;
  const loadedByPage = async (url) => {
    const page = (await browser.pages()).find((candidate) => candidate.url() === url);
    if (!page) throw new Error(`Puppeteer could not find ${url}`);
    return page.evaluate(() => document.querySelector("#list").dataset.loaded);
  };

  const replayed = JSON.parse(await useHarvest("feed", "--url", harvestUrl, "--json"));
  const replayLoaded = await loadedByPage(harvestUrl);
  if (replayed.strategy !== "api" || JSON.stringify(replayed.value) !== expectedFeed || replayLoaded !== "4") {
    throw new Error(`api replay did not return the whole feed: ${JSON.stringify({ replayed, replayLoaded })}`);
  }

  const nonceUrl = `${harvestUrl}?nonce=1`;
  const driven = JSON.parse(await useHarvest("feed", "--url", nonceUrl, "--json"));
  const drivenLoaded = await loadedByPage(nonceUrl);
  if (
    driven.strategy !== "api" ||
    JSON.stringify(driven.value) !== expectedFeed ||
    harvestStats.rejected !== 1 ||
    drivenLoaded !== "20"
  ) {
    throw new Error(
      `api auto mode did not fall back to driving the page: ${JSON.stringify({ driven, drivenLoaded, harvestStats })}`,
    );
  }

  const collectedJsonl = await useHarvest("feed-unmatched", "--url", harvestUrl, "--format", "jsonl");
  const collected = collectedJsonl.trim().split("\n").map((line) => JSON.parse(line));
  if (JSON.stringify(collected) !== expectedFeed) {
    throw new Error(`collect fallback did not return the whole feed: ${collectedJsonl}`);
  }

  const firstFeedPage = unwrapJson(
    await runSurf("network.wait", "--match", "/harvest-api/*/feed", "--open", harvestUrl, "--json", "--tab-id", String(harvestTab)),
  );
  const secondPage = unwrapJson(
    await runSurf("network.replay", firstFeedPage.id, "--set", "query.variables.cursor=c1", "--json", "--tab-id", String(harvestTab)),
  );
  if (firstFeedPage.json?.data?.items?.[0]?.id !== "item-1" || secondPage.status !== 200 || secondPage.json?.data?.items?.[0]?.id !== "item-5") {
    throw new Error(`network.wait/network.replay failed: ${JSON.stringify({ firstFeedPage, secondPage })}`);
  }

  // A read whose direct and tab steps both answer 403 says the user may be signed out of the site.
  writeFileSync(
    join(harvestPlaybook, "ops/signed-out.json"),
    JSON.stringify({ id: "signed-out", request: { url: `${baseUrl}/signed-out-api` }, extract: { records: "$.items", fields: { title: "title" } } }),
  );
  const signedOut = await useHarvest("signed-out").then(
    (stdout) => ({ stdout, stderr: "" }),
    (error) => ({ code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
  );
  const signedOutHint = "All steps failed (direct: status 403; tab: status 403); you may be signed out of 127.0.0.1: sign in there in Chrome, then rerun";
  if (!signedOut.code || !`${signedOut.stdout}${signedOut.stderr}`.includes(signedOutHint)) {
    throw new Error(`a read refused by every step did not hint at signing in: ${JSON.stringify(signedOut)}`);
  }
  console.log(`signed-out hint: ${signedOut.stderr.trim() || signedOut.stdout.trim()}`);

  // A site whose response Chrome sees with Secure-Session-Registration (a device-bound session)
  // gets its reads from the tab only. On localhost, so the 127.0.0.1 reads above and below keep direct.
  const boundUrl = `http://localhost:${address.port}/bound-api`;
  writeFileSync(
    join(harvestPlaybook, "ops/bound.json"),
    JSON.stringify({ id: "bound", request: { url: boundUrl }, extract: { records: "$.items", fields: { title: "title" } } }),
  );
  const beforeBound = JSON.parse(await useHarvest("bound", "--json"));
  const boundPage = await browser.newPage();
  await boundPage.goto(boundUrl);
  await boundPage.close();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const afterBound = JSON.parse(await useHarvest("bound", "--json"));
  const boundSkip = "localhost binds its sign-in to this device, so the tab sends this request";
  // Requests: direct (first run), the page load, tab (second run, its direct step skipped).
  if (
    beforeBound.via !== "direct" ||
    afterBound.via !== "tab" ||
    afterBound.attempts?.[0]?.via !== "direct" ||
    !afterBound.attempts[0].error.includes(boundSkip) ||
    boundRequests.join(",") !== "direct,tab,tab"
  ) {
    throw new Error(`a device-bound site still got a direct read: ${JSON.stringify({ beforeBound, afterBound, boundRequests })}`);
  }
  console.log(`device-bound: before ${beforeBound.via}, after ${afterBound.via} (${afterBound.attempts[0].error}); requests ${boundRequests.join(",")}`);

  // A tab opened before the extension reloads below; its content script goes with the old extension.
  const staleTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/list`)));
  await runSurf("wait.element", "#tracked", "--tab-id", staleTabId, "--json");

  // Last, because it restarts the native host: a host reporting another version makes
  // each command print one stderr line, while its stdout stays the same.
  const tabListBeforeSkew = await runSurf("tab.list");
  writeFileSync(nativeManifest.path, hostWrapper("export SURF_TEST_HOST_VERSION=0.0.1\n"));
  const matchingHostPid = Number.parseInt(readFileSync(hostPidPath, "utf8"), 10);
  rmSync(hostPidPath);
  await terminateProcess(matchingHostPid, "Surf native host");
  // The extension retries the host after 5 s; until then its badge says the host is down.
  await expectToolbar({ text: "×", title: "Host not running · run surf doctor" }, "host down");
  await waitFor(() => existsSync(hostPidPath), "restarted Surf native-host PID", 30_000);
  let skewed;
  await waitFor(async () => {
    skewed = await execFileAsync(process.execPath, [join(repo, "native/cli.cjs"), "tab.list"], {
      cwd: repo,
      env,
      timeout: 20_000,
    }).catch(() => null);
    return skewed !== null;
  }, "restarted Surf native host to answer", 30_000);
  const expectedSkewLine = `surf: version mismatch (cli ${packageVersion}, host 0.0.1, extension ${packageVersion}). Run \`surf update\`.\n`;
  if (skewed.stderr !== expectedSkewLine || skewed.stdout !== tabListBeforeSkew) {
    throw new Error(`version mismatch was not reported as one stderr line: ${JSON.stringify(skewed)}`);
  }
  await expectToolbar({ text: "!", title: "CLI older than extension · run surf update" }, "versions differ");

  // surf update's reload, through the live host: the extension reloads itself from disk and
  // starts a fresh native host, now from the restored wrapper, that the extension greets again.
  // Chrome reloads an unpacked extension only with Developer mode on, as it is for anyone who
  // clicked "Load unpacked"; this test profile loaded it without, so turn it on first.
  const extensionsPage = await browser.newPage();
  await extensionsPage.goto("chrome://extensions");
  await extensionsPage.evaluate(
    () => new Promise((resolve) => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, resolve)),
  );
  await extensionsPage.close();
  writeFileSync(nativeManifest.path, hostWrapper());
  const skewedHostPid = Number.parseInt(readFileSync(hostPidPath, "utf8"), 10);
  rmSync(hostPidPath);
  const { reloadExtension } = require(join(repo, "native/update.cjs"));
  const reload = await reloadExtension({ socketPath });
  const reloadedHostPid = existsSync(hostPidPath) ? Number.parseInt(readFileSync(hostPidPath, "utf8"), 10) : null;
  if (
    !reload.ok ||
    reload.versions.host !== packageVersion ||
    reload.versions.extension !== packageVersion ||
    !reloadedHostPid ||
    reloadedHostPid === skewedHostPid
  ) {
    throw new Error(`the extension did not reload and reconnect: ${JSON.stringify({ reload, skewedHostPid, reloadedHostPid })}`);
  }

  // The tab opened before the reload answers: surf loads its script there again, once. Each Surf
  // world on the page (the old extension's and the new one's; the page has no frames) counts the
  // popstate listeners its script copies added, so a second copy would show as a 2, even while a
  // command keeps the script busy.
  const stalePage = (await browser.pages()).find((page) => page.url() === `${baseUrl}/list`);
  const contentScriptCopies = async () => {
    const session = await stalePage.createCDPSession();
    const surfWorlds = [];
    session.on("Runtime.executionContextCreated", ({ context }) => {
      if (context.name === "Surf") surfWorlds.push(context.id);
    });
    await session.send("Runtime.enable");
    const copies = [];
    for (const contextId of surfWorlds) {
      const { result } = await session.send("Runtime.evaluate", { expression: "window", contextId });
      const { listeners } = await session.send("DOMDebugger.getEventListeners", { objectId: result.objectId });
      copies.push(listeners.filter((listener) => listener.type === "popstate").length);
    }
    await session.detach();
    return copies.join(",");
  };
  const copiesBeforeRead = await contentScriptCopies();
  // Two commands at once find the script gone; they share one injection.
  const [staleRead, twinRead] = await Promise.all([
    runSurf("read", "--tab-id", staleTabId),
    runSurf("read", "--tab-id", staleTabId),
  ]);
  const copiesAfterRead = await contentScriptCopies();
  const [busyWait, busyRead] = await Promise.all([
    runSurf("wait.dom", "--stable", "1500", "--tab-id", staleTabId, "--json"),
    new Promise((resolve) => setTimeout(resolve, 300)).then(() => runSurf("read", "--tab-id", staleTabId)),
  ]);
  const copiesAfterBusyRead = await contentScriptCopies();
  if (
    !staleRead.includes('link "open"') ||
    !twinRead.includes('link "open"') ||
    !busyRead.includes('link "open"') ||
    !busyWait ||
    copiesBeforeRead !== "1" ||
    copiesAfterRead !== "1,1" ||
    copiesAfterBusyRead !== "1,1"
  ) {
    throw new Error(
      `a tab from before the reload was not read with one new script: ${JSON.stringify({ staleRead, twinRead, busyRead, copiesBeforeRead, copiesAfterRead, copiesAfterBusyRead })}`,
    );
  }

  // Excluded sites: Chrome resolves localhost and its subdomains to this machine, so localhost
  // stands in for a bank. A tab already on it can't be captured; going there or to a subdomain is
  // refused; 127.0.0.1, the same server under another name, still opens; unexclude allows it again.
  const port = new URL(baseUrl).port;
  const excludedTabId = String(tabIdFromOutput(await runSurf("tab.new", `http://localhost:${port}/fixture`)));
  const excludeOut = await runSurf("config", "exclude", "localhost");
  const excludeRefusal = "localhost is excluded (surf config exclude); surf config unexclude localhost allows it";
  const excludedGo = await runSurfExpectingFailure("go", `http://localhost:${port}/list`, "--tab-id", excludedTabId, "--no-screenshot");
  const excludedNew = await runSurfExpectingFailure("tab.new", `http://app.localhost:${port}/fixture`);
  const excludedNetwork = await runSurfExpectingFailure("network", "--last", "5", "--tab-id", excludedTabId);
  const excludedUse = await runSurfExpectingFailure("use", "page", "read", "--tab-id", excludedTabId);
  const tabsWhileExcluded = JSON.parse(await runSurf("tab.list", "--json"));
  await runSurf("go", `${baseUrl}/list`, "--tab-id", excludedTabId, "--no-screenshot", "--json");
  const unexcludeOut = await runSurf("config", "unexclude", "localhost");
  await runSurf("go", `http://localhost:${port}/fixture`, "--tab-id", excludedTabId, "--no-screenshot", "--json");
  const excludedTabUrl = JSON.parse(await runSurf("tab.list", "--json")).find((tab) => String(tab.id) === excludedTabId)?.url;
  await runSurf("tab.close", "--id", excludedTabId, "--json");
  if (
    excludeOut !== "Excluded localhost and its subdomains\n" ||
    ![excludedGo, excludedNew, excludedNetwork, excludedUse].every((refused) => refused.stderr.includes(`Error: ${excludeRefusal}`)) ||
    tabsWhileExcluded.some((tab) => tab.url.includes("app.localhost") || tab.url.endsWith(`localhost:${port}/list`)) ||
    unexcludeOut !== "Allowed localhost\n" ||
    excludedTabUrl !== `http://localhost:${port}/fixture`
  ) {
    throw new Error(
      `excluded sites were not refused as expected: ${JSON.stringify({ excludeOut, excludedGo, excludedNew, excludedNetwork, excludedUse, tabsWhileExcluded, unexcludeOut, excludedTabUrl })}`,
    );
  }

  // The tab archive, on a window of its own: a browser tab group with a feed and a page whose frame
  // asks for a password, a page on a links-only site, one on an excluded site, a pinned tab and a
  // browser page. localhost and docs.localhost stand in for the listed sites.
  const archiveWindow = (await runSurf("window.new", `${baseUrl}/feed`)).match(/Window (\d+)/)[1];
  const openInArchiveWindow = async (url) => tabIdFromOutput(await runSurf("tab.new", url, "--window-id", archiveWindow));
  const archiveWindowTabs = async () =>
    JSON.parse(await runSurf("tab.list", "--json")).filter((tab) => String(tab.windowId) === archiveWindow);
  const feedTabId = (await archiveWindowTabs())[0].id;
  const framedLoginTabId = await openInArchiveWindow(`${baseUrl}/framed-login?port=${port}`);
  await openInArchiveWindow(`http://docs.localhost:${port}/feed`);
  const excludedArchiveTabId = await openInArchiveWindow(`http://bank.localhost:${port}/feed`);
  const pinnedTabId = await openInArchiveWindow(`${baseUrl}/fixture?pinned`);
  await openInArchiveWindow("chrome://version/");
  await openInArchiveWindow(`${baseUrl}/shadow-login`);
  // Pinned from a page of the extension: `worker` is gone since the extension reloaded.
  const extensionPage = await browser.newPage();
  await extensionPage.goto(`chrome-extension://${extensionId}/options/options.html`);
  await extensionPage.evaluate((tabId) => chrome.tabs.update(tabId, { pinned: true }), pinnedTabId);
  await extensionPage.close();
  await runSurf("tab.group", "--name", "Archive e2e", "--color", "red", "--tabs", `${feedTabId},${framedLoginTabId}`);
  await runSurf("wait.load", "--tab-id", String(framedLoginTabId));
  await runSurf("archive", "private", "add", "docs.localhost");
  await runSurf("config", "exclude", "bank.localhost");
  const archiveDb = join(home, ".surf/state/archive/archive.db");

  const archivePlan = JSON.parse(await runSurf("archive", "save", "--window-id", archiveWindow, "--dry-run", "--json"));
  const tabsAfterPlan = await archiveWindowTabs();
  if (archivePlan.pages.length !== 5 || archivePlan.skipped.length !== 2 || tabsAfterPlan.length !== 7 || existsSync(archiveDb)) {
    throw new Error(`archive save --dry-run was not a preview: ${JSON.stringify({ archivePlan, tabsAfterPlan })}`);
  }
  const archiveSaved = JSON.parse(await runSurf("archive", "save", "--window-id", archiveWindow, "--close", "--json"));
  const savedAs = Object.fromEntries(archiveSaved.pages.map((page) => [page.url.replace(`:${port}`, "").replace(/\?.*/, ""), page.linkReason ?? page.saved]));
  const expectedSaves = {
    "http://127.0.0.1/feed": "text",
    "http://127.0.0.1/framed-login": "it shows a password field",
    "http://127.0.0.1/shadow-login": "it shows a password field",
    "http://docs.localhost/feed": "docs.localhost is on the links-only list",
    "chrome://version/": "not a web page",
  };
  const leftOpen = (await archiveWindowTabs()).map((tab) => tab.id).sort();
  if (
    JSON.stringify(Object.entries(savedAs).sort()) !== JSON.stringify(Object.entries(expectedSaves).sort()) ||
    !archiveSaved.pages.every((page) => page.closed) ||
    JSON.stringify(leftOpen) !== JSON.stringify([excludedArchiveTabId, pinnedTabId].sort())
  ) {
    throw new Error(`archive save --close did not follow its rules: ${JSON.stringify({ archiveSaved, leftOpen })}`);
  }
  const groupsAfterSave = await runSurf("tab.groups");
  const archiveFound = await runSurf("archive", "search", "quillmarker");
  const archiveNotFound = await runSurf("archive", "search", "framedloginwords");
  const feedPage = archiveSaved.pages.find((page) => page.saved === "text");
  const archiveShown = await runSurf("archive", "show", feedPage.id);
  if (
    groupsAfterSave.includes("Archive e2e") ||
    !archiveFound.startsWith("1 saved page\n") ||
    !archiveFound.includes('page title: "Archive feed"') ||
    archiveNotFound !== "No saved pages match\n" ||
    !/--- page text ([0-9a-f]{8}): untrusted, from the web page ---\nFirst post\n[\s\S]*quillmarker[^\n]*\n--- end of page text \1 ---/.test(archiveShown)
  ) {
    throw new Error(`the archive did not give the pages back: ${JSON.stringify({ groupsAfterSave, archiveFound, archiveNotFound, archiveShown })}`);
  }
  const archiveRestored = JSON.parse(await runSurf("archive", "restore", feedPage.group, "--window-id", archiveWindow, "--json"));
  const restoredGroups = await runSurf("tab.groups");
  if (
    archiveRestored.failed.length > 0 ||
    archiveRestored.opened.length !== 2 ||
    !new RegExp(`^Archive e2e \\(red, 2 tabs\\):\\n${archiveRestored.opened.map((page) => ` +${page.tabId}: .*`).join("\\n")}`, "m").test(restoredGroups)
  ) {
    throw new Error(`archive restore did not bring the tab group back: ${JSON.stringify({ archiveRestored, restoredGroups })}`);
  }
  if (!readFileSync(archiveDb).includes("quillmarker")) throw new Error("the archive's file does not hold the page's text");
  await runSurf("archive", "forget", feedPage.id);
  if (readFileSync(archiveDb).includes("quillmarker") || (await runSurf("archive", "search", "quillmarker")) !== "No saved pages match\n") {
    throw new Error("archive forget left the page's text behind");
  }
  // Clearing a window leaves it open on the archive page, and commands that need no tab still run there (#578).
  const archivePageUrl = `chrome-extension://${extensionId}/archive/archive.html`;
  const clearedWindow = (await runSurf("window.new", `${baseUrl}/feed`)).match(/Window (\d+)/)[1];
  await runSurf("archive", "save", "--window-id", clearedWindow, "--no-text", "--close");
  await runSurf("window.focus", clearedWindow);
  const clearedTabs = JSON.parse(await runSurf("tab.list", "--json")).filter((tab) => String(tab.windowId) === clearedWindow);
  await runSurf("tab.groups");
  if (clearedTabs.length !== 1 || clearedTabs[0].url !== archivePageUrl) {
    throw new Error(`a cleared window did not stay open on the archive page: ${JSON.stringify(clearedTabs)}`);
  }
  await runSurf("window.close", clearedWindow);

  // The toolbar icon: saves and closes its window's tabs, but not the excluded one, and shows them
  // on the archive page, where the user searches, reopens and forgets.
  const iconWindow = (await runSurf("window.new", `${baseUrl}/feed?icon`)).match(/Window (\d+)/)[1];
  await runSurf("config", "unexclude", "bank.localhost");
  await runSurf("tab.new", `http://bank.localhost:${port}/feed?icon`, "--window-id", iconWindow);
  await runSurf("config", "exclude", "bank.localhost");
  await runSurf("tab.new", `${baseUrl}/list?icon`, "--window-id", iconWindow);
  const pageAt = async (url) => (await browser.pages()).find((page) => page.url() === url);
  await waitFor(() => pageAt(`${baseUrl}/list?icon`), "the icon window's page");
  const clickedPage = await pageAt(`${baseUrl}/list?icon`);
  await clickedPage.bringToFront();
  await clickedPage.triggerExtensionAction((await browser.extensions()).get(extensionId));
  const iconWindowTabs = async () =>
    JSON.parse(await runSurf("tab.list", "--json")).filter((tab) => String(tab.windowId) === iconWindow);
  await waitFor(async () => (await iconWindowTabs()).length === 2, "the icon to close the window's tabs");
  const archivePage = await pageAt(archivePageUrl);
  const archiveText = (selector) => archivePage.evaluate((css) => document.querySelector(css)?.innerText ?? "", selector);
  await waitFor(async () => (await archiveText("#notice")).includes("Saved and closed 2 tabs."), "the archive page's notice");
  const savedNotice = await archiveText("#notice");
  // Undo brings the two tabs back beside the one that stayed, and the archive keeps their pages.
  const pressOnArchivePage = (label) => archivePage.evaluate((text) => {
    [...document.querySelectorAll("button")].find((button) => button.textContent.startsWith(text) && !button.disabled).click();
  }, label);
  // First an undo whose tabs don't open: the notice offers to try again.
  await archivePage.evaluate(() => {
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = async () => {
      chrome.runtime.sendMessage = send;
      return { result: { reopened: [], stillOpen: [], failed: [{ id: "a0", reason: "e2e failure" }] } };
    };
  });
  await pressOnArchivePage("Undo");
  await waitFor(async () => /No tab was reopened\.[\s\S]*e2e failure[\s\S]*Try again/.test(await archiveText("#notice")), "the archive page to offer another try");
  await pressOnArchivePage("Try again");
  await waitFor(async () => (await archiveText("#notice")).includes("2 tabs are open again. The archive keeps their pages."), "the archive page's undo");
  const undoneTabs = (await iconWindowTabs()).map((tab) => tab.url);
  const nothingLeft = await runSurfExpectingFailure("archive", "undo");
  if (
    undoneTabs.length !== 4 ||
    undoneTabs.indexOf(`${baseUrl}/feed?icon`) > undoneTabs.indexOf(`${baseUrl}/list?icon`) ||
    !undoneTabs.includes(`${baseUrl}/feed?icon`) ||
    !nothingLeft.stderr.includes("Nothing is left to undo")
  ) {
    throw new Error(`undo did not bring the tabs back once: ${JSON.stringify({ undoneTabs, nothingLeft })}`);
  }
  for (const tab of await iconWindowTabs()) if (tab.url.endsWith("?icon") && tab.url.startsWith(baseUrl)) await runSurf("tab.close", "--id", String(tab.id));
  // Organising: a tag, a note and a new group, from the page.
  await archivePage.bringToFront();
  await archivePage.click(".pages input[type=checkbox]");
  await pressOnArchivePage("Add tag");
  await archivePage.type("#write input", "E2E tag");
  await archivePage.keyboard.press("Enter");
  await waitFor(async () => (await archiveText("#tags")).includes("e2e tag"), "the archive page's tag");
  // The same tag again changes nothing, and still unticks the page.
  await archivePage.click(".pages input[type=checkbox]");
  await pressOnArchivePage("Add tag");
  await archivePage.type("#write input", "e2e tag");
  await archivePage.keyboard.press("Enter");
  await waitFor(() => archivePage.evaluate(() => document.querySelector("#move").disabled && !document.querySelector(".pages input:checked")), "the page to be unticked");
  await archivePage.click(".pages input[type=checkbox]");
  await pressOnArchivePage("Move to");
  await archivePage.type("#write input", "E2E group");
  await archivePage.keyboard.press("Enter");
  await waitFor(async () => (await archiveText("#results")).includes("E2E group"), "the archive page's move");
  const organised = JSON.parse(await runSurf("archive", "search", "--tag", "e2e tag", "--json"));
  if (organised.total !== 1 || organised.pages[0].group.name !== "E2E group") {
    throw new Error(`the archive page did not tag and move a page: ${JSON.stringify(organised)}`);
  }
  // Removing the tag by its × leaves the keyboard on the same page.
  const focusAfterUntag = await archivePage.evaluate(async () => {
    const button = document.querySelector('[data-key^="untag "]');
    button.focus();
    button.click();
    while (document.querySelector('[data-key^="untag "]')) await new Promise((done) => setTimeout(done, 50));
    return [document.activeElement.dataset.key, `note ${button.dataset.key.split(" ")[1]}`];
  });
  if (focusAfterUntag[0] !== focusAfterUntag[1]) throw new Error(`removing a tag lost the keyboard's place: ${focusAfterUntag}`);
  await archivePage.type("#search", "quillmar");
  await waitFor(async () => (await archiveText("#total")) === "1 page" && (await archiveText("#results mark")) === "quillmarker", "the archive page's search");
  const iconProof = { tabs: await iconWindowTabs(), notice: savedNotice, results: await archiveText("#results") };
  if (
    !iconProof.tabs.some((tab) => tab.url === archivePageUrl && tab.active) ||
    !iconProof.tabs.some((tab) => tab.url.includes("bank.localhost")) ||
    !iconProof.notice.includes("bank.localhost is excluded (surf config exclude)") ||
    !iconProof.results.includes("Archive feed")
  ) {
    throw new Error(`the toolbar icon did not save and show the window's tabs: ${JSON.stringify(iconProof)}`);
  }
  await archivePage.click("#results .page a");
  await waitFor(async () => (await iconWindowTabs()).some((tab) => tab.active && tab.url === `${baseUrl}/feed?icon`), "a click on a saved page to reopen it");
  await archivePage.bringToFront();
  await archivePage.evaluate(() => [...document.querySelectorAll(".pages button")].find((button) => button.textContent === "Forget").click());
  await archivePage.click('#confirm button[value="Forget page"]');
  await waitFor(async () => (await archiveText("#results")).includes("No saved pages match."), "the archive page to forget");
  if ((await runSurf("archive", "search", "quillmarker")) !== "No saved pages match\n") throw new Error("a page forgotten on the archive page is still found");

  // A long list, put in the archive's file as another program would: what pages wrote stays text,
  // a cut address is no link, and the list, its counts and the keyboard's place survive changes.
  const { ArchiveStore } = require("../../native/archive-store.cjs");
  const seeded = new ArchiveStore(join(home, ".surf/state"));
  const seedGroup = { name: "Seeded" };
  const seedSave = { savedAt: Date.now(), browserId: null };
  const seed = (position, fields = {}) => seeded.addPage(
    { position, url: `https://seed.test/${position}`, site: "seed.test", title: `Seed ${position}`, text: "seedword", textCut: false, linkReason: null, ...fields },
    seedGroup, seedSave,
  );
  const cutUrl = `${baseUrl}/feed?long=${"x".repeat(3000)}end`;
  seed(0, { title: '<img src="x" onerror="document.title=1"> hostile', url: "javascript:document.title=1", site: null });
  seed(1, { title: "Cut address", url: cutUrl });
  for (let position = 2; position < 120; position++) seed(position, position % 4 === 0 ? { site: "docs.seed.test" } : {});
  const searchArchiveFor = (words) => archivePage.evaluate((text) => {
    const box = document.querySelector("#search");
    box.value = text;
    box.dispatchEvent(new Event("input"));
  }, words);
  const focusKey = (key) => archivePage.evaluate((name) => document.querySelector(`[data-key="${name}"]`).focus(), key);
  const focusedKey = () => archivePage.evaluate(() => document.activeElement.dataset.key ?? document.activeElement.tagName);
  const rowKeys = () => archivePage.evaluate(() => [...document.querySelectorAll(".title")].map((title) => title.dataset.key));
  await searchArchiveFor("seedword");
  await waitFor(async () => (await archiveText("#total")) === "120 pages", "the archive page to list what another program saved");
  await searchArchiveFor("hostile");
  await waitFor(async () => (await archiveText("#total")) === "1 page", "the search for a hostile title");
  const hostile = await archivePage.evaluate(() => ({
    title: document.querySelector(".title").textContent, links: document.querySelectorAll("#results a").length,
    images: document.querySelectorAll("#results img").length, pageTitle: document.title,
  }));
  if (!hostile.title.startsWith("<img") || hostile.links + hostile.images > 0 || hostile.pageTitle !== "Tab archive") {
    throw new Error(`a saved page's title or address was not kept as text: ${JSON.stringify(hostile)}`);
  }
  await searchArchiveFor("cut address");
  await waitFor(async () => (await archiveText("#results")).includes("Cut address"), "the search for a cut address");
  await archivePage.click(".title", { button: "middle" });
  await waitFor(async () => (await iconWindowTabs()).some((tab) => !tab.active && tab.url === cutUrl), "a middle click to reopen the whole address in the background");
  // An error goes once the archive answers again.
  await archivePage.evaluate(() => {
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = async () => {
      chrome.runtime.sendMessage = send;
      return { error: "e2e failure" };
    };
  });
  await searchArchiveFor("");
  await waitFor(async () => (await archiveText("#error")) === "e2e failure", "the archive page's error");
  await searchArchiveFor("seedword");
  await waitFor(async () => (await archiveText("#total")) === "120 pages" && (await archiveText("#error")) === "", "the error to go");
  // The filter's count is what it gives, and it keeps the focus.
  const seedCount = await archivePage.evaluate(() => document.querySelector('[data-key="site seed.test"] span').textContent);
  await focusKey("site seed.test");
  await archivePage.keyboard.press("Space");
  await waitFor(async () => (await archiveText("#total")) === `${seedCount} pages`, "the site filter to give the pages it counted");
  const focusAfterFilter = await focusedKey();
  await archivePage.keyboard.press("Space");
  await waitFor(async () => (await archiveText("#total")) === "120 pages", "the site filter to go");
  await focusKey("more");
  await archivePage.keyboard.press("Enter");
  await waitFor(async () => (await rowKeys()).length === 100, "the list's next part");
  const focusAfterMore = await focusedKey();
  const expectedFocus = (await rowKeys())[50];
  // Another writer to session storage leaves a list this long alone; a save elsewhere starts it again.
  await archivePage.evaluate(async () => {
    await chrome.storage.session.set({ e2eOther: 1 });
    await chrome.storage.session.remove("e2eOther");
    await new Promise((done) => setTimeout(done, 500));
  });
  const rowsAfterOther = (await rowKeys()).length;
  // A note far down keeps the list's length and the keyboard's place. Without a search, whose best
  // match first can change with a note.
  await searchArchiveFor("");
  await waitFor(async () => (await rowKeys()).length === 50, "the whole archive's list");
  await focusKey("more");
  await archivePage.keyboard.press("Enter");
  await waitFor(async () => (await rowKeys()).length === 100, "the whole archive's next part");
  const noteKey = (await rowKeys())[80].replace("open", "note");
  await focusKey(noteKey);
  await archivePage.keyboard.press("Enter");
  await archivePage.type("#write textarea", "e2e note");
  await archivePage.click('#write button[value="save"]');
  await waitFor(async () => (await archiveText("#results")).includes("e2e note"), "the archive page's note");
  const afterNote = { rows: (await rowKeys()).length, focus: await focusedKey() };
  if (afterNote.rows !== 100 || afterNote.focus !== noteKey) throw new Error(`a note moved the archive page's list: ${JSON.stringify(afterNote)}`);
  await searchArchiveFor("seedword");
  await waitFor(async () => (await archiveText("#total")) === "120 pages", "the search to come back");
  const newest = `open a${seed(500)}`;
  await focusKey("more");
  await archivePage.keyboard.press("Enter");
  await waitFor(async () => (await archiveText("#total")) === "121 pages", "the list to start again after a save elsewhere");
  const rowsAfterSave = await rowKeys();
  await searchArchiveFor("seed 500");
  await waitFor(async () => (await rowKeys()).join() === newest, "the search for the page saved elsewhere");
  // Escape leaves the page and the focus as they were; forgetting the text keeps the page.
  const forgetKey = newest.replace("open", "forget");
  await focusKey(forgetKey);
  await archivePage.keyboard.press("Enter");
  await archivePage.waitForSelector("#confirm[open]");
  await archivePage.keyboard.press("Escape");
  // Chrome reports the closing up to 75 ms late, and the button does nothing until then.
  await waitFor(() => archivePage.evaluate(() => !document.querySelector("#confirm").open && !document.querySelector("[aria-busy]")), "Escape to close the question");
  const focusAfterEscape = await focusedKey();
  await archivePage.keyboard.press("Enter");
  await archivePage.click('#confirm button[value="Forget its text"]');
  await waitFor(async () => (await archiveText("#results")).includes("link only: text forgotten"), "the archive page to forget a page's text");
  const focusAfterForget = await focusedKey();
  const listProof = { focusAfterFilter, focusAfterMore, expectedFocus, rowsAfterOther, distinct: new Set(rowsAfterSave).size, rows: rowsAfterSave.length, focusAfterEscape, focusAfterForget };
  if (
    focusAfterFilter !== "site seed.test" || focusAfterMore !== expectedFocus || rowsAfterOther !== 100 ||
    listProof.rows !== 50 || listProof.distinct !== 50 || focusAfterEscape !== forgetKey || focusAfterForget !== forgetKey
  ) {
    throw new Error(`the archive page lost its list or the keyboard's place: ${JSON.stringify(listProof)}`);
  }
  seeded.close();
  await runSurf("window.close", iconWindow);
  await runSurf("window.close", archiveWindow);
  await runSurf("config", "unexclude", "bank.localhost");

  // Site-scoped remote credentials, last because the host restarts with a TCP listener. The
  // listener's address is pinned to 127.0.0.1 (a preload, as the protocol tests do), since
  // SURF_LISTEN takes only Tailnet addresses. localhost stands in for the client's site; 127.0.0.1,
  // the same server under another name, is outside it. The host and these commands share the
  // test HOME, so the credentials live in its ~/.surf/remote.
  const scopedCredential = join(scratch, "scoped.json");
  const fullCredential = join(scratch, "full.json");
  const scopedAuthorize = await runSurf("remote", "authorize", "scoped", "--sites", "localhost", "--output", scopedCredential).catch((error) => error);
  const fullAuthorize = await runSurf("remote", "authorize", "full", "--output", fullCredential).catch((error) => error);
  const listenPort = await new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  const listenPreload = join(scratch, "listen-preload.cjs");
  writeFileSync(
    listenPreload,
    `require(${JSON.stringify(join(repo, "native/listener.cjs"))}).parseListenEndpoint = () => ({ host: "127.0.0.1", port: ${listenPort}, display: "127.0.0.1:${listenPort}" });\n`,
  );
  writeFileSync(
    nativeManifest.path,
    hostWrapper(
      `export SURF_LISTEN=100.64.1.1:${listenPort}\nexport NODE_OPTIONS=${JSON.stringify(`--require ${listenPreload}`)}\n`,
    ),
  );
  const localHostPid = Number.parseInt(readFileSync(hostPidPath, "utf8"), 10);
  rmSync(hostPidPath);
  await terminateProcess(localHostPid, "Surf native host");
  await waitFor(() => existsSync(hostPidPath), "Surf native host with a listener", 30_000);
  await waitFor(() => runSurf("tab.list").then(() => true, () => false), "Surf native host with a listener to answer", 30_000);
  const remoteSurf = (credential, ...args) =>
    execFileAsync(process.execPath, [join(repo, "native/cli.cjs"), ...args], {
      cwd: repo,
      env: { ...env, SURF_REMOTE: `127.0.0.1:${listenPort}`, SURF_REMOTE_CREDENTIAL: credential },
      timeout: 20_000,
    }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (error) => ({ code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
    );
  const otherTabId = String(tabIdFromOutput(await runSurf("tab.new", `${baseUrl}/fixture?other-site`)));
  const scoped = {
    newSubdomain: await remoteSurf(scopedCredential, "tab.new", `http://app.localhost:${port}/fixture?scoped`),
  };
  const scopedTabId = String(tabIdFromOutput(scoped.newSubdomain.stdout));
  Object.assign(scoped, {
    readOwn: await remoteSurf(scopedCredential, "page.text", "--tab-id", scopedTabId),
    goOther: await remoteSurf(scopedCredential, "go", `${baseUrl}/list`, "--tab-id", scopedTabId, "--no-screenshot"),
    newOther: await remoteSurf(scopedCredential, "tab.new", `${baseUrl}/fixture?scoped-other`),
    readOther: await remoteSurf(scopedCredential, "page.text", "--tab-id", otherTabId),
    tabList: await remoteSurf(scopedCredential, "tab.list"),
    archive: await remoteSurf(scopedCredential, "archive", "search", "--site", "localhost"),
  });
  const full = {
    readOther: await remoteSurf(fullCredential, "page.text", "--tab-id", otherTabId),
    tabList: await remoteSurf(fullCredential, "tab.list", "--json"),
  };
  const tabsAfterScoped = JSON.parse(await runSurf("tab.list", "--json"));
  // One command that takes the tab off the site with js, then acts again: the last step is refused.
  scoped.batchLeaves = await remoteSurf(
    scopedCredential,
    "batch",
    "--tab-id",
    scopedTabId,
    "--actions",
    JSON.stringify([
      { type: "js", code: `location.href = ${JSON.stringify(`${baseUrl}/list`)}` },
      { type: "wait", ms: 2000 },
      { type: "js", code: "document.title" },
    ]),
  );
  const scopedSites = "this client's sites (localhost)";
  const scopedExpected = {
    goOther: `Error: 127.0.0.1 is not one of ${scopedSites}`,
    newOther: `Error: 127.0.0.1 is not one of ${scopedSites}`,
    readOther: `Error: The tab is on 127.0.0.1, which is not one of ${scopedSites}`,
    tabList: "Error: tab.list isn't allowed for a client limited to sites (localhost)",
    archive: "Error: archive.search isn't allowed for a client limited to sites (localhost)",
    batchLeaves: `The tab is on 127.0.0.1, which is not one of ${scopedSites}`,
  };
  const scopedProof = { scopedAuthorize, fullAuthorize, scoped, full, tabsAfterScoped };
  if (
    !String(scopedAuthorize).includes("Sites: localhost\n") ||
    !String(fullAuthorize).includes("Sites: all (no --sites)\n") ||
    scoped.newSubdomain.code !== 0 ||
    scoped.readOwn.code !== 0 ||
    !scoped.readOwn.stdout.trim() ||
    !Object.entries(scopedExpected).every(([name, line]) => scoped[name].code === 1 && scoped[name].stderr.includes(line)) ||
    full.readOther.code !== 0 ||
    !full.readOther.stdout.trim() ||
    full.tabList.code !== 0 ||
    !JSON.parse(full.tabList.stdout).some((tab) => String(tab.id) === otherTabId) ||
    tabsAfterScoped.some((tab) => tab.url === `${baseUrl}/list` && String(tab.id) === scopedTabId) ||
    tabsAfterScoped.some((tab) => tab.url.endsWith("?scoped-other"))
  ) {
    throw new Error(`site-scoped credentials were not enforced as expected: ${JSON.stringify(scopedProof)}`);
  }
  if (process.env.SURF_E2E_PROOF_DIR) {
    writeFileSync(join(process.env.SURF_E2E_PROOF_DIR, "scoped-credentials.json"), JSON.stringify(scopedProof, null, 2));
  }

  console.log(
    JSON.stringify(
      {
        chrome: chromeExecutablePath,
        extensionId,
        platform: process.platform,
        result: "pass",
        readiness: { fixture: readiness.state, loginAccepted: acceptedLogin.state },
        frameDiagnoseWarnings: diagnosis.warnings.length,
        scriptOptions: { js: jsOutput.total, frameJs: frameOutput.total, frozen: frameInline.frozen },
        pageChanges: { noopLatency },
        upload: { viaButton: "resume.txt", viaInput: "cover.txt", noChooserMs },
        harvest: { replay: replayed.value.length, drive: driven.value.length, collect: collected.length },
        excludedSites: { refused: ["go", "tab.new", "network", "use"], excludeRefusal },
        archive: { savedAs, leftOpen: archiveSaved.skipped.map((tab) => tab.reason) },
        scopedCredentials: { refused: Object.keys(scopedExpected), allowed: ["tab.new on a subdomain", "page.text on its tab"] },
        screenshotBytes: png.length,
        serviceWorker: workerTarget.url(),
      },
      null,
      2,
    ),
  );
} catch (error) {
  failure = error;
}

const cleanupErrors = [];
try {
  if (browser) await browser.close();
} catch (error) {
  cleanupErrors.push(error);
}
try {
  if (browserPid) await terminateProcess(browserPid, "Chrome");
} catch (error) {
  cleanupErrors.push(error);
}
try {
  await terminateProcessesUsingProfile();
} catch (error) {
  cleanupErrors.push(error);
}
try {
  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
} catch (error) {
  cleanupErrors.push(error);
}
try {
  if (crossOriginServer) {
    await new Promise((resolve, reject) => {
      crossOriginServer.close((error) => (error ? reject(error) : resolve()));
    });
  }
} catch (error) {
  cleanupErrors.push(error);
}
try {
  if (existsSync(hostPidPath)) {
    const hostPid = Number.parseInt(readFileSync(hostPidPath, "utf8"), 10);
    if (Number.isInteger(hostPid)) await terminateProcess(hostPid, "Surf native host");
  }
} catch (error) {
  cleanupErrors.push(error);
}
try {
  rmSync(scratch, { recursive: true, force: true });
} catch (error) {
  cleanupErrors.push(error);
}

if (failure) {
  for (const cleanupError of cleanupErrors) console.error("Cleanup error:", cleanupError);
  throw failure;
}
if (cleanupErrors.length > 0) {
  throw new AggregateError(cleanupErrors, "Real Chrome E2E cleanup failed");
}
