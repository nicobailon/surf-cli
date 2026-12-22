const path = require("path");

const PROVIDER_TOOLS = new Set([
  "chatgpt", "gemini", "perplexity", "grok", "kimi", "aistudio", "aistudio.build",
  "oracle.ask", "oracle.result", "oracle.cancel",
]);

const HOST_TOOLS = new Set([
  "wait",
  "session.list",
  "session.info",
  "tab.unname", "tabs_unregister", "tab.named", "tabs_list_named",
  // The archive holds pages of every site, so none of its commands is ever "default-tab": that is
  // what refuses them to a client limited to some sites (host.cjs refuseScopedTool).
  "archive.search", "archive.show", "archive.forget", "archive.private", "archive.tag", "archive.note", "archive.move",
]);

const BROWSER_READ_TOOLS = new Set([
  "tab.list", "tabs_context", "list_tabs",
  "window.list",
  "history.list", "history.search",
  "bookmark.list",
  "downloads.search",
]);

const BROWSER_WRITE_TOOLS = new Set([
  "session.new", "session.ensure", "session.cleanup", "session.close", "session.rebind", "session.reopen",
  "tab.new", "new_tab", "tabs_create",
  "tab.move", "tab.switch", "switch_tab",
  "tab.group", "tab.ungroup",
  "window.new", "window.close", "window.focus", "window.resize",
  "archive.restore", "archive.undo",
  "smoke",
]);

const BROWSER_WRITE_TARGETED_TOOLS = new Set([
  "cookie.set", "cookie.clear", "cookie.clear-all",
  "bookmark.add", "bookmark.remove",
  "playbook.run", "playbook.hook",
]);

const TAB_TOOLS = new Set([
  "ai", "computer", "batch", "record", "video.start", "animate-audit", "perf-audit",
  "navigate", "go", "back", "forward", "reload", "tab.reload",
  "screenshot", "snap", "resize",
  "page.read", "read_page", "page.text", "get_page_text", "page.html", "page.save", "page.state",
  "click", "left_click", "right_click", "double_click", "triple_click", "check", "uncheck", "drag", "hover", "key", "submit",
  "type", "smart_type", "find_and_type", "form_input", "form.fill", "select", "upload", "upload_image",
  "scroll", "scroll.top", "scroll.bottom", "scroll.to", "scroll.info", "scroll_to_position",
  "semantic.localCompare", "semantic.scrollScope",
  "search", "locate.role", "locate.text", "locate.label", "element.styles",
  "js", "javascript_tool", "eval",
  "wait.element", "wait.url", "wait.network", "wait.dom", "wait.load", "wait.ready", "page.readiness", "health",
  "frame.list", "frame.diagnose", "frame.switch", "frame.main", "frame.js",
  "dialog.accept", "dialog.dismiss", "dialog.info",
  "console", "network", "network.get", "network.body", "network.curl", "network.path",
  "network.wait", "network.replay", "collect",
  "network.origins", "network.clear", "network.stats", "network.export",
  "emulate.network", "emulate.cpu", "emulate.geo", "emulate.device", "emulate.viewport", "emulate.touch",
  "perf.start", "perf.stop", "perf.metrics",
  "zoom", "cookie.list", "cookie.get",
  "tab.name", "tabs_register",
  "playbook.record.start", "playbook.record.stop", "playbook.record.status", "playbook.record.mark",
  "playbook.record.pause", "playbook.record.resume", "playbook.record.discard",
]);

const NATIVE_DIALOG_TOOLS = new Set(["dialog.accept", "dialog.dismiss", "dialog.info"]);

function hasExplicitTabCloseTarget(args = {}) {
  return [args.id, args.tab_id, args.tabId, args.ids, args.tab_ids, args.tabIds]
    .some((value) => value !== undefined && value !== null && value !== "");
}

function classifyTool(tool, args = {}) {
  if (PROVIDER_TOOLS.has(tool) || tool.startsWith("oracle.")) {
    const hostOnly = tool === "oracle.result" || tool === "oracle.cancel" || tool === "oracle.status" || tool === "oracle.list";
    return hostOnly
      ? { scope: "host", targetUse: "host" }
      : { scope: "provider", targetUse: "default-tab" };
  }
  if (tool === "session.list") {
    return { scope: args.refresh ? "browser-read" : "host", targetUse: "host" };
  }
  if (tool === "session.info") {
    return { scope: args.refresh ? "browser-read" : "host", targetUse: "host" };
  }
  if (tool === "tab.close" || tool === "close_tab") {
    return hasExplicitTabCloseTarget(args)
      ? { scope: "browser-write", targetUse: "browser" }
      : { scope: "browser-write", targetUse: "default-tab" };
  }
  // Saving reads tabs; only --close changes the browser.
  if (tool === "archive.save") return { scope: args.close === true && args.dryRun !== true ? "browser-write" : "browser-read", targetUse: "browser" };
  if (HOST_TOOLS.has(tool)) return { scope: "host", targetUse: "host" };
  // A dry run only renders the op's request, so it needs no tab.
  if (tool === "playbook.run" && args.dryRun === true) return { scope: "host", targetUse: "host" };
  if (BROWSER_READ_TOOLS.has(tool)) return { scope: "browser-read", targetUse: "browser" };
  if (BROWSER_WRITE_TARGETED_TOOLS.has(tool)) {
    return { scope: "browser-write", targetUse: "default-tab" };
  }
  if (BROWSER_WRITE_TOOLS.has(tool)) return { scope: "browser-write", targetUse: "browser" };
  if (tool === "video.stop" || tool === "video.status" || tool === "video.restart") {
    return { scope: "host", targetUse: "host", resourceKeys: ["video-recorder"] };
  }
  // A native JS dialog blocks the command that opened it, which holds the tab lane until the
  // dialog closes, so handling the dialog must not queue behind it. `dismiss --all` closes
  // page-level dialogs with page scripts, so it stays on the lane.
  if (NATIVE_DIALOG_TOOLS.has(tool) && !(tool === "dialog.dismiss" && args.all)) {
    return { scope: "host", targetUse: "default-tab" };
  }
  if (TAB_TOOLS.has(tool)) {
    const resourceKeys = [];
    if (tool === "network.export" && typeof args.output === "string") resourceKeys.push(`file:${path.resolve(args.output)}`);
    if (tool.startsWith("playbook.record.")) resourceKeys.push("playbook-recorder");
    if (tool === "video.start") resourceKeys.push("video-recorder");
    return { scope: "tab", targetUse: "default-tab", resourceKeys };
  }
  return { scope: "browser-write", targetUse: "browser", conservative: true };
}

module.exports = {
  BROWSER_READ_TOOLS,
  BROWSER_WRITE_TARGETED_TOOLS,
  BROWSER_WRITE_TOOLS,
  HOST_TOOLS,
  PROVIDER_TOOLS,
  TAB_TOOLS,
  classifyTool,
};
