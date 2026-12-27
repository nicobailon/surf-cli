import { CDPController, type PendingDialog, restrictedPageError } from "../cdp/controller";
import { debugLog } from "../utils/debug";
import type { PageChanges } from "../utils/page-changes";
import {
  type CdpFrameEntry,
  DOM_IFRAME_INVENTORY_EXPRESSION,
  type DomIframeEntry,
  type ExtensionFrameEntry,
  buildFrameDiagnosis,
} from "../utils/frame-diagnose";
import type { ReadinessExpectations } from "../utils/page-readiness";
import {
  type ReadinessProbeResult,
  type ReadinessState,
  clampReadinessBudget,
  parseAcceptStates,
  pollReadiness,
  readinessErrorCode,
} from "../utils/readiness-poll";
import { initNativeMessaging, postToNativeHost } from "../native/port-manager";
import { closeArchiveTabs, groupArchiveTabs, listArchiveTabs, openArchiveTab, readArchiveTab } from "./archive";
import { handleArchivePageRequest, saveFromIcon } from "./archive-user";
import { deviceBoundSite, noteDeviceBound } from "./device-bound";
import { buildSemanticVision, fetchSemanticVisionIcon } from "./semantic-vision";

debugLog("Service worker loaded");

const cdp = new CDPController();
const activeStreamTabs = new Map<number, number>();
let activeVideoRecorder: { recorderId: string; tabId: number } | null = null;

async function cleanupActiveVideoRecorder(): Promise<void> {
  const active = activeVideoRecorder;
  if (!active) return;

  try {
    await cdp.stopScreencast(active.tabId);
  } catch (error) {
    debugLog("Failed to stop video screencast after native host disconnect:", error);
  } finally {
    cdp.unsubscribeFromScreencast(active.tabId, active.recorderId);
    if (activeVideoRecorder?.recorderId === active.recorderId) activeVideoRecorder = null;
  }
}

function getFrameIdForTab(_tabId: number, message?: { frameId?: unknown }): number {
  const frameId = Number(message?.frameId);
  return Number.isInteger(frameId) && frameId > 0 ? frameId : 0;
}

// A frame whose content script is gone (the extension was reloaded after the page loaded) gets
// content/index.js again and the message once more. Only "Receiving end does not exist" counts:
// a live script, even a busy one, has its listener, so its message waits instead of failing. The
// probe covers a script that loaded since the failure (a page still loading), the injection goes
// to the document the probe saw, so a navigation in between can't load a second copy, and
// commands that fail on the same frame at once share one recovery.
const contentScriptRecoveries = new Map<string, Promise<void>>();

async function sendToContent(tabId: number, message: unknown, options: { frameId?: number } = {}): Promise<any> {
  try {
    return await chrome.tabs.sendMessage(tabId, message, options);
  } catch (err) {
    if (!/Receiving end does not exist/i.test(err instanceof Error ? err.message : String(err))) throw err;
    const frameId = options.frameId ?? 0;
    const key = `${tabId}:${frameId}`;
    let recovery = contentScriptRecoveries.get(key);
    if (!recovery) {
      recovery = reinjectContentScript(tabId, frameId).finally(() => contentScriptRecoveries.delete(key));
      contentScriptRecoveries.set(key, recovery);
    }
    try {
      await recovery;
    } catch {
      throw err;
    }
    return await chrome.tabs.sendMessage(tabId, message, options);
  }
}

async function reinjectContentScript(tabId: number, frameId: number): Promise<void> {
  const [probe] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: contentScriptAlive });
  if (probe?.result === true) return;
  await chrome.scripting.executeScript({ target: { tabId, documentIds: [probe.documentId] }, files: ["content/index.js"] });
}

// Runs in the frame's isolated world; content/index.ts sets the marker.
function contentScriptAlive(): boolean {
  try {
    return (globalThis as any).__surfContentAlive?.() === true;
  } catch {
    return false;
  }
}

// A closed channel means the document went away mid-command; a PING then would race the next document's content script.
async function contentScriptError(tabId: number, frameId: number, err: unknown): Promise<string> {
  const reason = err instanceof Error ? err.message : String(err);
  if (/message (port|channel) (is )?closed|back\/forward cache/i.test(reason)) {
    return `The page navigated or closed before it answered (${reason.replace(/\.$/, "")}). Run surf read to see the current page.`;
  }
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { type: "PING" }, { frameId });
    if (ping?.success) return reason;
  } catch {}
  // The tab URL describes only the top frame. Refreshing a data: page can't load the script.
  if (frameId === 0) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (tab?.url?.startsWith("data:")) {
      return "Surf can't load its content script on a data: page. Use surf js or surf screenshot instead.";
    }
  }
  return "Content script not loaded. Try refreshing the page.";
}

// Per tab: the highest ref issued, and where each document started numbering (to name the page
// an old ref came from). In session storage so a service-worker restart can't reset it.
type RefTab = { high: number; pages: Array<{ frameId: number; from: number; url: string }> };
let refTabsLoad: Promise<Record<number, RefTab>> | undefined;

const CLICK_WAIT_MS = 5000;

// Waits until a user could click the ref (visible, enabled, not covered), then clicks it with
// trusted input. A missing ref or stale observation fails at once; nothing is clicked on failure.
// `label` names the target in messages when the caller found it another way (a selector).
async function clickRef(tabId: number, frameId: number, ref: string, button: string, expectedIdentity?: unknown, label = ref): Promise<any> {
  const deadline = Date.now() + CLICK_WAIT_MS;
  let target: any;
  while (true) {
    target = await sendToContent(tabId, { type: "CLICK_POINT", ref, expectedIdentity }, { frameId });
    if (target?.error) {
      const error = label === ref ? target.error : target.error.replace(new RegExp(`\\b${ref}\\b`), label);
      return { error, code: target.code };
    }
    if (!target?.reason || Date.now() >= deadline) break;
    await sleep(100);
  }
  if (target?.reason) return { error: `${label} ${target.reason}, so it was not clicked (waited ${CLICK_WAIT_MS / 1000}s).` };
  // Attach even after the user cancelled the debugging bar: a dismissed bar is not a refusal.
  let attachFailure = "";
  try {
    await cdp.attach(tabId);
  } catch (err) {
    attachFailure = (err as BrowserCommandError).details?.reason === "foreign_extension_frame"
      ? "another extension's frame blocks it here"
      : err instanceof Error ? err.message : String(err);
  }
  // CDP points are main-frame viewport coordinates and a hidden tab does not process CDP input,
  // so those clicks go in the page, and say so.
  const inPageReason = frameId !== 0 ? "it is inside a frame"
    : target?.inPage ? `its tab is hidden (a background tab, or a window behind other windows). If nothing happened, switch to the tab (surf tab.switch ${tabId}) or bring its window to the front and retry`
    : attachFailure ? `Surf could not attach its debugger (${attachFailure.replace(/\.$/, "")})`
    : "";
  if (inPageReason) {
    const result = await sendToContent(tabId, { type: "CLICK_ELEMENT", ref, button, expectedIdentity }, { frameId });
    if (result.error) return { error: result.error, code: result.code };
    return { success: true, _hint: `Clicked ${label} inside the page, not with the mouse, because ${inPageReason}.` };
  }
  const clicks = button === "double" ? 2 : button === "triple" ? 3 : 1;
  await cdp.click(tabId, target.x, target.y, button === "right" ? "right" : "left", clicks);
  return { success: true };
}

// Clicks the centre of a selector's match through the debugger alone, after scrolling it into view.
async function clickSelectorWithDebugger(tabId: number, selector: string, index: number): Promise<any> {
  const script = `(() => {
    const elements = document.querySelectorAll(${JSON.stringify(selector)});
    if (elements.length === 0) return { error: "No elements match selector" };
    if (${index} >= elements.length) return { error: "Index " + ${index} + " out of range (found " + elements.length + " elements)" };

    const el = elements[${index}];
    el.scrollIntoView({ block: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      count: elements.length
    };
  })()`;
  const result = await cdp.evaluateScript(tabId, script);
  const coords = result.result?.value;
  if (coords?.error) return { error: coords.error };
  if (!coords) return { error: "Failed to get element coordinates" };
  await cdp.click(tabId, coords.x, coords.y, "left", 1, 0);
  return { success: true, selector, index, matchCount: coords.count };
}

async function validateRequestedFrame(tabId: number, value: unknown): Promise<void> {
  const frameId = Number(value);
  if (!Number.isInteger(frameId) || frameId <= 0) return;
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  if (frames?.some((frame) => frame.frameId === frameId)) return;
  postToNativeHost({
    type: "TARGET_EVENT",
    event: "frame-reset",
    tabId,
    frameId,
    reason: "missing-frame",
  });
  throw new BrowserCommandError(
    "frame_context_reset",
    `Frame context ${frameId} is no longer available in tab ${tabId}`,
    { tabId, frameId, reason: "missing-frame", recoveryCommand: "surf frame.list" },
  );
}

function isRestrictedTabUrl(url?: string): boolean {
  if (!url) return true;
  return /^(?:about|arc|brave|chrome|chrome-extension|devtools|edge|extension|helium|moz-extension):/i.test(url);
}

class BrowserCommandError extends Error {
  code: string;
  details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "BrowserCommandError";
    this.code = code;
    this.details = details;
  }
}

async function inspectTarget(tabId: number): Promise<{
  tabId: number;
  windowId: number;
  url?: string;
  title?: string;
  active: boolean;
  status?: string;
  restricted: boolean;
  groupId: number;
}> {
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw new BrowserCommandError("tab_gone", `Tab ${tabId} no longer exists`, { tabId });
  }
  if (!tab.id || tab.windowId === undefined) {
    throw new BrowserCommandError("tab_gone", `Tab ${tabId} no longer has a browser window`, { tabId });
  }
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url,
    title: tab.title,
    active: Boolean(tab.active),
    status: tab.status,
    restricted: isRestrictedTabUrl(tab.url),
    groupId: tab.groupId,
  };
}

async function resolveDefaultTarget(windowId?: number, allowCreate = true): Promise<{ tab: chrome.tabs.Tab; autoCreated: boolean }> {
  let tabs: chrome.tabs.Tab[];
  let tab: chrome.tabs.Tab | undefined;
  let autoCreated = false;

  if (windowId) {
    tabs = await chrome.tabs.query({ active: true, windowId });
    tab = tabs[0];
    if (!tab || isRestrictedTabUrl(tab.url)) {
      tabs = await chrome.tabs.query({ windowId });
      tab = tabs.find((candidate) => !isRestrictedTabUrl(candidate.url));
    }
    if (!tab?.id && allowCreate) {
      const created = await chrome.tabs.create({
        windowId,
        url: "data:text/html,<html><head><title>Surf</title></head><body></body></html>",
        active: true,
      });
      if (!created.id) throw new BrowserCommandError("target_create_failed", `Failed to create tab in window ${windowId}`);
      await sleep(100);
      tab = created;
      autoCreated = true;
    }
  } else {
    tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = tabs[0];
    if (!tab || isRestrictedTabUrl(tab.url)) {
      tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      tab = tabs[0];
    }
    if (!tab || isRestrictedTabUrl(tab.url)) {
      tabs = await chrome.tabs.query({ active: true });
      tab = tabs.find((candidate) => !isRestrictedTabUrl(candidate.url));
    }
  }

  if (!tab?.id) {
    throw new BrowserCommandError(
      "target_required",
      "No active tab found. Use 'surf session.ensure <name> about:blank' or 'surf tab.new <url>'.",
    );
  }
  return { tab, autoCreated };
}

// Without createProperties.windowId, Chrome creates the group in the last-focused window and moves
// the tab there, which pulls an unfocused session window's tab into the user's window.
async function labelSessionTab(tabId: number, windowId: number, name: string): Promise<number | undefined> {
  try {
    const groupId = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } });
    await chrome.tabGroups.update(groupId, {
      title: `Surf: ${name}`,
      color: "blue",
      collapsed: false,
    });
    return groupId;
  } catch {
    return undefined;
  }
}

function readinessExpectationsFrom(input: unknown): ReadinessExpectations {
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const expect: ReadinessExpectations = {};
  for (const key of ["selector", "text", "urlPrefix", "emptyText"] as const) {
    const value = raw[key];
    if (typeof value === "string" && value.trim() !== "") expect[key] = value;
  }
  return expect;
}

/**
 * One readiness probe of a tab. A blank tab is `loading` (a navigation is
 * usually pending), other restricted pages are `error`, and an unreachable
 * content script (mid-navigation, or not injected yet) is `loading`, so the
 * poll loop needs no special cases.
 */
async function probeTabReadiness(tabId: number, expect: ReadinessExpectations): Promise<ReadinessProbeResult> {
  let tabStatus: string | undefined;
  let tabUrl: string | undefined;
  let pendingUrl: string | undefined;
  try {
    const tab = await chrome.tabs.get(tabId);
    tabStatus = tab.status;
    pendingUrl = tab.pendingUrl;
    tabUrl = pendingUrl || tab.url;
  } catch {}
  if (!tabUrl || tabUrl === "about:blank") {
    return { state: "loading", evidence: [`tab URL is ${tabUrl || "empty"}`], href: tabUrl, tabStatus };
  }
  if (isRestrictedTabUrl(tabUrl)) {
    return { state: "error", evidence: [`restricted browser or extension page ${tabUrl}`], href: tabUrl, tabStatus };
  }
  let report;
  try {
    report = await chrome.tabs.sendMessage(tabId, { type: "PAGE_READINESS", expect }, { frameId: 0 });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { state: "loading", evidence: [`content script unreachable: ${reason}`], href: tabUrl, tabStatus };
  }
  if (report?.state) {
    if (pendingUrl && report.href !== pendingUrl) {
      return {
        state: "loading",
        evidence: [`navigation to ${pendingUrl} pending; report is from ${report.href}`],
        href: report.href,
        tabStatus,
      };
    }
    return { ...report, tabStatus };
  }
  if (report?.code === "invalid_selector") {
    throw new BrowserCommandError("invalid_selector", String(report.error || "Invalid CSS selector"), {
      selector: expect.selector,
      tabId,
    });
  }
  const reason = report?.error ? String(report.error) : "content script returned no verdict";
  return { state: "loading", evidence: [reason], href: tabUrl, tabStatus };
}

function describeReadiness(result: ReadinessProbeResult): string {
  const where = result.href ? ` at ${result.href}` : "";
  const evidence = result.evidence.length > 0 ? ` (${result.evidence.join("; ")})` : "";
  return `${result.state}${where}${evidence}`;
}

async function collectDomIframeInventory(
  tabId: number,
): Promise<{ href: string; title: string; iframes: DomIframeEntry[] }> {
  const result = await cdp.evaluateScript(tabId, DOM_IFRAME_INVENTORY_EXPRESSION);
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        "Failed to collect the DOM iframe inventory",
    );
  }
  const value = result.result?.value;
  if (!value || typeof value !== "object" || !Array.isArray(value.iframes)) {
    throw new Error("Unexpected DOM iframe inventory result shape");
  }
  return value as { href: string; title: string; iframes: DomIframeEntry[] };
}

/** webNavigation frames plus a content-script PING per frame. */
async function collectExtensionFrames(tabId: number): Promise<ExtensionFrameEntry[]> {
  const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  const entries: ExtensionFrameEntry[] = [];
  for (const frame of frames) {
    const entry: ExtensionFrameEntry = {
      frameId: frame.frameId,
      parentFrameId: frame.parentFrameId,
      url: frame.url,
      errorOccurred: frame.errorOccurred === true,
      contentScriptReachable: false,
    };
    try {
      const ping = await chrome.tabs.sendMessage(tabId, { type: "PING" }, { frameId: frame.frameId });
      if (ping?.success) {
        entry.contentScriptReachable = true;
        entry.contentScript = { href: ping.href, readyState: ping.readyState };
      } else {
        entry.contentScriptError = ping?.error ? String(ping.error) : "no response";
      }
    } catch (err) {
      entry.contentScriptError = err instanceof Error ? err.message : String(err);
    }
    entries.push(entry);
  }
  return entries;
}

const screenshotCache = new Map<string, { base64: string; width: number; height: number }>();
let screenshotCounter = 0;

function generateScreenshotId(): string {
  return `screenshot_${++screenshotCounter}_${Date.now()}`;
}

function cacheScreenshot(id: string, data: { base64: string; width: number; height: number }): void {
  screenshotCache.set(id, data);
  if (screenshotCache.size > 10) {
    const oldest = screenshotCache.keys().next().value;
    if (oldest) screenshotCache.delete(oldest);
  }
}

function getScreenshot(id: string): { base64: string; width: number; height: number } | null {
  return screenshotCache.get(id) || null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class ProviderUploadError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProviderUploadError";
    this.code = code;
  }
}

function uploadError(provider: string, stage: "selector" | "chooser" | "processing", message: string): ProviderUploadError {
  const code = stage === "selector"
    ? "attachment_selector_drift"
    : stage === "chooser" ? "attachment_chooser_interception" : "attachment_processing";
  const label = stage === "selector"
    ? "UI selector drift"
    : stage === "chooser" ? "chooser interception" : "processing";
  return new ProviderUploadError(code, `${provider} attachment ${label}: ${message}`);
}

const providerUploadStrategies = {
  gemini: {
    openerSelector: 'button[aria-label="Upload & tools"], button[aria-label="Open upload file menu"]',
    closeSelector: 'button[aria-label="Close upload file menu"]',
    uploadItemSelector: '[data-test-id="local-images-files-uploader-button"], [data-testid="local-images-files-uploader-button"], button[aria-label^="Upload files"]',
  },
  chatgpt: {
    directInputSelector: 'form input[type="file"]:not([accept*="image"]), input[type="file"]:not([accept*="image"]), input[type="file"]',
    openerSelector: 'button[data-testid="composer-plus-btn"], button[aria-label="Add files and more"]',
  },
};

async function setFileInputFilesBySelector(
  tabId: number,
  filePaths: string[],
  selector: string,
): Promise<boolean> {
  let result: any;
  try {
    result = await cdp.sendCommand(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const input = document.querySelector(${JSON.stringify(selector)});
        if (!input || input.tagName !== 'INPUT' || input.type !== 'file') return null;
        return input;
      })()`,
      userGesture: true,
    });
  } catch (error) {
    throw uploadError("ChatGPT", "selector", error instanceof Error ? error.message : String(error));
  }
  if (result?.exceptionDetails) {
    throw uploadError("ChatGPT", "selector", "file input selector evaluation failed");
  }
  const objectId = result?.result?.objectId;
  if (!objectId) return false;
  try {
    await cdp.sendCommand(tabId, "DOM.setFileInputFiles", { files: filePaths, objectId });
  } catch (error) {
    throw uploadError("ChatGPT", "processing", error instanceof Error ? error.message : String(error));
  }
  return true;
}

async function uploadFilesWithChooser(
  tabId: number,
  filePaths: string[],
  provider: "gemini" | "chatgpt",
): Promise<void> {
  try {
    await cdp.sendCommand(tabId, "Page.setInterceptFileChooserDialog", { enabled: true });
  } catch (error) {
    throw uploadError(provider, "chooser", error instanceof Error ? error.message : String(error));
  }

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let handler: ((source: chrome.debugger.Debuggee, method: string, params: any) => void) | null = null;
  const cleanup = () => {
    if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
    if (handler) { chrome.debugger.onEvent.removeListener(handler); handler = null; }
  };

  const attemptFileChooser = (attemptNum: number, timeoutMs: number): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      timeoutId = setTimeout(() => {
        cleanup();
        reject(new Error(`${provider} file chooser did not open within ${timeoutMs / 1000}s (attempt ${attemptNum})`));
      }, timeoutMs);
      handler = (source: chrome.debugger.Debuggee, method: string, params: any) => {
        if (source.tabId === tabId && method === "Page.fileChooserOpened") {
          cleanup();
          if (!params?.backendNodeId) {
            reject(uploadError(provider, "chooser", "file chooser did not provide a backend node"));
            return;
          }
          cdp.sendCommand(tabId, "DOM.setFileInputFiles", {
            files: filePaths,
            backendNodeId: params.backendNodeId,
          }).then(() => resolve()).catch((error) => reject(uploadError(
            provider,
            "processing",
            error instanceof Error ? error.message : String(error),
          )));
        }
      };
      chrome.debugger.onEvent.addListener(handler);
    });
  };

  const clickUploadSequence = async () => {
    if (provider === "gemini") {
      await cdp.sendCommand(tabId, "Runtime.evaluate", {
        expression: `document.querySelector(${JSON.stringify(providerUploadStrategies.gemini.closeSelector)})?.click()`,
        userGesture: true,
      });
      await sleep(300);
      await cdp.sendCommand(tabId, "Runtime.evaluate", {
        expression: `document.querySelector(${JSON.stringify(providerUploadStrategies.gemini.openerSelector)})?.click()`,
        userGesture: true,
      });
      await sleep(500);
      await cdp.sendCommand(tabId, "Runtime.evaluate", {
        expression: `document.querySelector(${JSON.stringify(providerUploadStrategies.gemini.uploadItemSelector)})?.click()`,
        userGesture: true,
      });
      return;
    }

    let result: any;
    try {
      result = await cdp.sendCommand(tabId, "Runtime.evaluate", {
        expression: `(() => { const button = document.querySelector(${JSON.stringify(providerUploadStrategies.chatgpt.openerSelector)}); if (!button) return false; button.click(); return true; })()`,
        userGesture: true,
      });
    } catch (error) {
      throw uploadError("ChatGPT", "selector", error instanceof Error ? error.message : String(error));
    }
    if (result?.exceptionDetails) {
      throw uploadError("ChatGPT", "selector", "Add files selector evaluation failed");
    }
    if (result?.result?.value === false || result?.result?.value === null) {
      throw uploadError("ChatGPT", "selector", "Add files control was not found");
    }
  };

  const maxAttempts = 3;
  const timeouts = [10000, 15000, 20000];
  let lastError: Error | null = null;

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const fileSetPromise = attemptFileChooser(attempt, timeouts[attempt - 1]);
        await clickUploadSequence();
        await fileSetPromise;
        return;
      } catch (err) {
        lastError = err as Error;
        cleanup();
        const errorCode = (lastError as Error & { code?: string })?.code;
        if (errorCode && errorCode !== "attachment_chooser_interception") throw lastError;
        if (attempt < maxAttempts) await sleep(1000);
      }
    }
    throw lastError || uploadError(provider, "chooser", "file chooser did not open");
  } finally {
    cleanup();
    try { await cdp.sendCommand(tabId, "Page.setInterceptFileChooserDialog", { enabled: false }); } catch {}
  }
}

async function uploadFilesThroughControl(tabId: number, ref: string, selector: string, files: string[]): Promise<void> {
  const timeoutMs = 10000;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let onOpened: (params?: { backendNodeId?: number; mode?: string }) => void = () => {};
  const opened = new Promise<{ backendNodeId?: number; mode?: string } | undefined>((resolve, reject) => {
    onOpened = resolve;
    timeoutId = setTimeout(() => reject(new Error(
      `No file chooser opened within ${timeoutMs / 1000}s after clicking ${ref}. Pass the ref of the file input itself, or of a control that opens a file picker.`,
    )), timeoutMs);
  });
  opened.catch(() => {});
  const handler = (source: chrome.debugger.Debuggee, method: string, params: any) => {
    if (source.tabId === tabId && method === "Page.fileChooserOpened") onOpened(params);
  };
  chrome.debugger.onEvent.addListener(handler);
  try {
    await cdp.sendCommand(tabId, "Page.setInterceptFileChooserDialog", { enabled: true });
    // Click from the page with userGesture: a script-driven click (as in CLICK_ELEMENT) has no
    // user activation, so the site's own input.click() would not open a chooser.
    // The selector goes in as an argument to fixed code, never spliced into the source.
    const doc = await cdp.sendCommand(tabId, "Runtime.evaluate", { expression: "document" });
    const clicked = await cdp.sendCommand(tabId, "Runtime.callFunctionOn", {
      objectId: doc?.result?.objectId,
      functionDeclaration: "function (selector) { const el = this.querySelector(selector); if (!el) return false; el.click(); return true; }",
      arguments: [{ value: selector }],
      userGesture: true,
      returnByValue: true,
    });
    if (clicked?.result?.value !== true) throw new Error(`Could not click ${ref} to open its file chooser`);
    const chooser = await opened;
    const backendNodeId = chooser?.backendNodeId;
    if (!backendNodeId) throw new Error("The file chooser did not identify its file input");
    if (chooser?.mode === "selectSingle" && files.length > 1) {
      throw new Error(`${ref} accepts one file, but ${files.length} were given`);
    }
    await cdp.sendCommand(tabId, "DOM.setFileInputFiles", { files, backendNodeId });
  } finally {
    // Always stop intercepting: a tab left intercepting silently swallows the user's own file pickers.
    clearTimeout(timeoutId);
    chrome.debugger.onEvent.removeListener(handler);
    try { await cdp.sendCommand(tabId, "Page.setInterceptFileChooserDialog", { enabled: false }); } catch {}
  }
}

async function uploadFilesToProviderTab(
  provider: "gemini" | "chatgpt",
  tabId: number,
  filePaths: string[],
): Promise<{ success: true }> {
  try {
    await cdp.attach(tabId);
    await cdp.sendCommand(tabId, "DOM.enable", {});
  } catch (error) {
    throw uploadError(provider === "chatgpt" ? "ChatGPT" : "Gemini", "selector", error instanceof Error ? error.message : String(error));
  }

  if (provider === "chatgpt") {
    const directUpload = await setFileInputFilesBySelector(
      tabId,
      filePaths,
      providerUploadStrategies.chatgpt.directInputSelector,
    );
    if (directUpload) return { success: true };
  }

  await uploadFilesWithChooser(tabId, filePaths, provider);
  return { success: true };
}

const ELEMENT_COLORS: Record<string, string> = {
  button: '#FF6B6B',
  input: '#4ECDC4',
  select: '#45B7D1',
  a: '#96CEB4',
  textarea: '#FF8C42',
  default: '#DDA0DD',
};

async function annotateScreenshot(
  screenshot: { base64: string; width: number; height: number },
  elements: Array<{ ref: string; tag: string; bounds: { x: number; y: number; width: number; height: number } }>,
  scale: { scaleX: number; scaleY: number }
): Promise<{ base64: string; width: number; height: number }> {
  const blob = base64ToBlob(screenshot.base64);
  const bitmap = await createImageBitmap(blob);

  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Failed to get canvas context");

  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  const scaleFactor = Math.min(scale.scaleX, scale.scaleY);

  for (const element of elements) {
    const color = ELEMENT_COLORS[element.tag] || ELEMENT_COLORS.default;

    const x = Math.round(element.bounds.x * scaleFactor);
    const y = Math.round(element.bounds.y * scaleFactor);
    const w = Math.round(element.bounds.width * scaleFactor);
    const h = Math.round(element.bounds.height * scaleFactor);

    if (w < 1 || h < 1) continue;

    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);

    const labelText = element.ref;
    const fontSize = Math.max(10, Math.min(16, Math.round(canvas.width * 0.01)));
    ctx.font = `bold ${fontSize}px sans-serif`;
    const textWidth = ctx.measureText(labelText).width;
    const padding = 4;
    const labelWidth = textWidth + padding * 2;
    const labelHeight = fontSize + padding * 2;

    let labelX = x + Math.floor((w - labelWidth) / 2);
    let labelY = y + 2;
    if (w < 60 || h < 30) {
      labelY = y - labelHeight - 2 < 0 ? y + h + 2 : y - labelHeight - 2;
    }

    labelX = Math.max(0, Math.min(canvas.width - labelWidth, labelX));
    labelY = Math.max(0, Math.min(canvas.height - labelHeight, labelY));

    ctx.fillStyle = color;
    ctx.fillRect(labelX, labelY, labelWidth, labelHeight);
    ctx.strokeStyle = "white";
    ctx.lineWidth = 1;
    ctx.strokeRect(labelX, labelY, labelWidth, labelHeight);

    ctx.fillStyle = "white";
    ctx.textBaseline = "top";
    ctx.fillText(labelText, labelX + padding, labelY + padding);
  }

  const resultBlob = await canvas.convertToBlob({ type: "image/png" });
  const base64 = await blobToBase64(resultBlob);

  return { base64, width: canvas.width, height: canvas.height };
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      const base64 = dataUrl.split(",")[1];
      resolve(base64);
    };
    reader.onerror = () => reject(new Error("Failed to convert blob to base64"));
    reader.readAsDataURL(blob);
  });
}

function base64ToBlob(base64: string, mimeType = "image/png"): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

// Defines window.piHelpers in the page, once, before a js script runs.
const PI_HELPERS_CODE = `if(!window.piHelpers){const piHelpers={wait(ms){return new Promise(r=>setTimeout(r,ms))},setValue(el,v,events=['input','change']){let p=Object.getPrototypeOf(el),s=null;while(p&&p!==Object.prototype){const d=Object.getOwnPropertyDescriptor(p,'value');if(d&&d.set){s=d.set;break}p=Object.getPrototypeOf(p)}if(s)s.call(el,v);else el.value=v;for(const n of events)el.dispatchEvent(new Event(n,{bubbles:n!=='blur'}));return el},async waitForSelector(sel,opts={}){const{state='visible',timeout=20000}=opts;const isVis=el=>el&&getComputedStyle(el).display!=='none'&&getComputedStyle(el).visibility!=='hidden'&&getComputedStyle(el).opacity!=='0'&&el.offsetWidth>0&&el.offsetHeight>0;const chk=()=>{const el=document.querySelector(sel);switch(state){case'attached':return el;case'detached':return el?null:document.body;case'hidden':return(!el||!isVis(el))?(el||document.body):null;default:return isVis(el)?el:null}};return new Promise((res,rej)=>{const r=chk();if(r){res(state==='detached'||state==='hidden'?null:r);return}const obs=new MutationObserver(()=>{const r=chk();if(r){obs.disconnect();clearTimeout(tid);res(state==='detached'||state==='hidden'?null:r)}});const tid=setTimeout(()=>{obs.disconnect();rej(new Error('Timeout'))},timeout);obs.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['style','class','hidden']})})},async waitForText(text,opts={}){const{selector,timeout=20000}=opts;const chk=()=>{const root=selector?document.querySelector(selector):document.body;if(!root)return null;const w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);while(w.nextNode())if(w.currentNode.textContent?.includes(text))return w.currentNode.parentElement;return null};return new Promise((res,rej)=>{const r=chk();if(r){res(r);return}const obs=new MutationObserver(()=>{const r=chk();if(r){obs.disconnect();clearTimeout(tid);res(r)}});const tid=setTimeout(()=>{obs.disconnect();rej(new Error('Timeout'))},timeout);obs.observe(document.documentElement,{childList:true,subtree:true,characterData:true})})},async waitForHidden(sel,t=20000){await piHelpers.waitForSelector(sel,{state:'hidden',timeout:t})},getByRole(role,opts={}){const{name}=opts;const roles={button:['button','input[type=button]','input[type=submit]','input[type=reset]'],link:['a[href]'],textbox:['input:not([type])','input[type=text]','input[type=email]','input[type=password]','textarea'],checkbox:['input[type=checkbox]'],radio:['input[type=radio]'],combobox:['select'],heading:['h1','h2','h3','h4','h5','h6']};const cands=[...document.querySelectorAll('[role='+role+']')];if(roles[role])roles[role].forEach(s=>cands.push(...document.querySelectorAll(s+':not([role])')));if(!name)return cands[0]||null;const n=name.toLowerCase().trim();for(const el of cands){const l=el.getAttribute('aria-label')?.toLowerCase().trim();const t=el.textContent?.toLowerCase().trim();if(l===n||t===n||l?.includes(n)||t?.includes(n))return el}return null}};window.__piHelpers=piHelpers;window.piHelpers=piHelpers}`;

const IN_PAGE_HINT = "Ran in the page, not through the debugger (another extension's frame blocks it here): the page's Content Security Policy applies, and the value comes back as JSON.stringify writes it.";

/**
 * Runs in the page's main world through chrome.scripting, the way the debugger path wraps a js
 * script: an expression's value is returned, else the script runs as statements. The value comes
 * back as JSON text, so it reads as JSON.stringify writes it (chrome.scripting's own copy of a value
 * sorts its keys and turns some values to null). Self-contained, as Chrome serialises it into the page.
 */
async function runScriptInPage(helpers: string, code: string): Promise<{ json?: string; error?: string; blocked?: string }> {
  const compile = (body: string) => new Function(`${helpers};return (async () => { 'use strict'; ${body} })()`) as () => Promise<unknown>;
  let run: () => Promise<unknown>;
  try {
    try {
      run = compile(`return (\n${code}\n);`);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      run = compile(code);
    }
  } catch (err) {
    // The page's Content Security Policy forbids compiling a string (no 'unsafe-eval').
    if (err instanceof EvalError) return { blocked: err.message };
    return { error: String(err) };
  }
  try {
    return { json: JSON.stringify(await run(), null, 2) };
  } catch (err) {
    return { error: err instanceof Error ? err.stack || String(err) : String(err) };
  }
}

/** js when another extension's frame keeps the debugger off the tab: runs it in the page instead. */
async function executeJavaScriptInPage(tabId: number, code: string, maxOutput: number | undefined, refused: BrowserCommandError): Promise<{ output: string; _hint: string } | { error: string }> {
  let ran: Awaited<ReturnType<typeof runScriptInPage>> | undefined;
  try {
    const [frame] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: runScriptInPage, args: [PI_HELPERS_CODE, code] });
    ran = frame?.result as typeof ran;
  } catch {
    throw refused;
  }
  if (ran?.blocked) {
    throw new BrowserCommandError(
      "restricted_target",
      "Cannot run js on this page: another extension's frame keeps Surf's debugger off it, and the page's Content Security Policy blocks running code in the page instead. Turn that extension off for this site and retry.",
      { ...refused.details, cspError: ran.blocked },
    );
  }
  // An error has no hint of its own on the way to the CLI, so it carries the line itself.
  if (!ran || ran.error !== undefined) return { error: `${ran?.error || "Script execution failed"}\n[hint] ${IN_PAGE_HINT}` };
  return { output: ran.json?.substring(0, maxOutput ?? 50000) || "undefined", _hint: IN_PAGE_HINT };
}

function codeWithExpressionReturn(code: string): string {
  return `return (\n${code}\n);`;
}

/**
 * Whether the wrapped statement body parses. The MV3 extension CSP
 * (`script-src 'self'`) makes `new Function` throw an EvalError inside the
 * service worker; in that case ask the page's parser through CDP instead,
 * which compiles without running anything.
 */
async function statementBodyParses(tabId: number, body: string): Promise<boolean> {
  try {
    new Function(body);
    return true;
  } catch (err) {
    if (err instanceof SyntaxError) return false;
  }
  const compiled = await cdp.compileScript(tabId, `(async () => { 'use strict'; ${body} })()`);
  return compiled.parses;
}

async function captureFullPage(tabId: number, maxHeight: number): Promise<{ base64: string; width: number; height: number }> {
  const dimensionsResult = await cdp.evaluateScript(tabId, `(() => ({
    viewportHeight: window.innerHeight,
    totalHeight: Math.min(document.documentElement.scrollHeight, ${maxHeight}),
    width: window.innerWidth,
    devicePixelRatio: window.devicePixelRatio || 1,
    originalScrollY: window.scrollY,
  }))()`);

  const dimensions = dimensionsResult.result?.value;
  if (!dimensions) throw new Error("Failed to get page dimensions");

  const { viewportHeight, totalHeight, width, devicePixelRatio, originalScrollY } = dimensions;
  const chunks: ImageBitmap[] = [];
  let currentY = 0;

  while (currentY < totalHeight) {
    await cdp.evaluateScript(tabId, `window.scrollTo(0, ${currentY})`);
    await new Promise(r => setTimeout(r, 300));

    const chunk = await cdp.captureScreenshot(tabId);
    const chunkBlob = base64ToBlob(chunk.base64);
    chunks.push(await createImageBitmap(chunkBlob));

    currentY += viewportHeight;
  }

  await cdp.evaluateScript(tabId, `window.scrollTo(0, ${originalScrollY})`);

  const canvasWidth = Math.round(width * devicePixelRatio);
  const canvasHeight = Math.round(totalHeight * devicePixelRatio);
  const canvas = new OffscreenCanvas(canvasWidth, canvasHeight);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Failed to get canvas context");

  let y = 0;
  const chunkHeight = Math.round(viewportHeight * devicePixelRatio);
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const remainingHeight = canvasHeight - y;
    const drawHeight = Math.min(chunkHeight, remainingHeight);
    ctx.drawImage(chunk, 0, 0, chunk.width, drawHeight, 0, y, chunk.width, drawHeight);
    y += drawHeight;
    chunk.close();
  }

  const resultBlob = await canvas.convertToBlob({ type: "image/png" });
  const base64 = await blobToBase64(resultBlob);

  return { base64, width: canvasWidth, height: canvasHeight };
}

/**
 * The navigation EXECUTE_NAVIGATE waits for, one per tab. Only events from after it started count,
 * and only the load of the document it committed ends it, so the previous load of the same URL
 * neither ends it early nor leaves it waiting.
 */
interface PendingNavigation {
  startedAt: number;
  requested: string;
  /** The document of the page it leaves, whose own load can still fail before the commit. */
  leaves?: string;
  /** Chrome has reported its start, which comes after the error of any navigation it cancelled. */
  started?: boolean;
  committed?: { documentId?: string };
  /** It ended without a page: a download, an empty answer (204), or a data: URL Chrome blocked. */
  aborted?: boolean;
  finish: (error?: Error) => void;
}
const pendingNavigations = new Map<number, PendingNavigation>();
const tabNameRegistry = new Map<string, number>();

const isOtherExtensionPage = (url?: string) =>
  !!url?.startsWith("chrome-extension://") && !url.startsWith(`chrome-extension://${chrome.runtime.id}/`);

/** The tab's pending navigation, when the event came after it started (Chrome stamps events in epoch ms). */
function pendingNavigationFor(details: { tabId: number; frameId: number; timeStamp: number }): PendingNavigation | undefined {
  const pending = details.frameId === 0 ? pendingNavigations.get(details.tabId) : undefined;
  return pending && details.timeStamp >= pending.startedAt ? pending : undefined;
}

/** Waits for the tab's next navigation, ending the wait of one before it; at most 30 s. */
function startNavigationWait(tabId: number, requested: string, leaves?: string): PendingNavigation & { done: Promise<void> } {
  pendingNavigations.get(tabId)?.finish();
  let settle!: (error?: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    settle = (error) => (error ? reject(error) : resolve());
  });
  const timer = setTimeout(() => navigation.finish(), 30000);
  const navigation: PendingNavigation & { done: Promise<void> } = {
    startedAt: Date.now(),
    requested,
    leaves,
    done,
    finish: (error?: Error) => {
      if (pendingNavigations.get(tabId) === navigation) pendingNavigations.delete(tabId);
      clearTimeout(timer);
      settle(error);
    },
  };
  pendingNavigations.set(tabId, navigation);
  return navigation;
}

// The URL isn't compared: Chrome completes one without a scheme (localhost:3000).
chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  const pending = pendingNavigationFor(details);
  if (pending) pending.started = true;
});

chrome.webNavigation.onCommitted.addListener((details) => {
  // A detach can leave the tab on a page Chrome won't let the debugger attach to (chrome://), so the
  // resume before the next command fails. Try again once the tab commits a web page.
  if (details.frameId === 0 && /^https?:/.test(details.url)) void cdp.resumeNetworkCapture(details.tabId);
  const pending = pendingNavigationFor(details);
  if (!pending) return;
  // Another extension took the tab (an ad blocker's "blocked" page), and Chrome keeps Surf off it.
  if (isOtherExtensionPage(details.url)) {
    const { tabId, url } = details;
    pending.finish(restrictedPageError(url, { tabId, url, requested: pending.requested }));
  } else pending.committed = { documentId: details.documentId };
});

chrome.webNavigation.onCompleted.addListener((details) => {
  const pending = pendingNavigationFor(details);
  if (pending?.committed && pending.committed.documentId === details.documentId) pending.finish();
  if (details.frameId === 0) {
    // Clear frame context on main frame navigation (iframes may have changed)
    chrome.tabs.get(details.tabId)
      .then((tab) => postToNativeHost({
        type: "TARGET_EVENT",
        event: "navigation",
        tabId: details.tabId,
        url: details.url,
        title: tab.title,
      }))
      .catch(() => postToNativeHost({ type: "TARGET_EVENT", event: "navigation", tabId: details.tabId, url: details.url }));
  }
});

/** Names the URL without its query, fragment and credentials: the message goes to logs too. */
function loadError(url: string, error: string): Error {
  const shown = new URL(url);
  shown.search = shown.hash = shown.username = shown.password = "";
  return new Error(`${shown.href} failed to load (${error})`);
}

// Chrome's own error page reports here, for a failed load or for an error status with an empty body,
// which the server did answer. So does a page cut off after its commit, which the tab shows. A download,
// an empty answer (204) and a blocked data: URL report as net::ERR_ABORTED. An abort can also be another
// load's: of a navigation this one cancelled, reported before this one starts, or of the page it leaves,
// still loading until the commit. That one names the page's document; a navigation that made none has an
// all-zero ID. The URL can't tell them apart: after a redirect it is the last one.
chrome.webNavigation.onErrorOccurred.addListener((details) => {
  const pending = pendingNavigationFor(details);
  if (!pending) return;
  const { error, documentId, url } = details;
  if (documentId && documentId === pending.leaves) return;
  const leftPage = /[^0]/.test(documentId ?? "") && documentId !== pending.committed?.documentId;
  if (error === "net::ERR_ABORTED" && (!pending.started || leftPage)) return;
  pending.aborted = error === "net::ERR_ABORTED" && !pending.committed;
  const loaded = pending.committed && pending.committed.documentId === documentId;
  const failed = !loaded && !["net::ERR_ABORTED", "net::ERR_HTTP_RESPONSE_CODE_FAILURE"].includes(error);
  pending.finish(failed ? loadError(url, error) : undefined);
});

// The page's own URL with its fragment, or another fragment, loads no new document: Chrome reports
// it before any commit. A URL without a fragment always loads one, so there the event is the open
// page's own replaceState. Nor does a pushState or replaceState count that goes to another URL, or comes
// after this navigation committed (a router replacing its state with the same URL as it starts).
const sameUrl = (a: string, b: string) => (URL.canParse(a) && URL.canParse(b) ? new URL(a).href === new URL(b).href : a === b);
const finishInPage = (details: { tabId: number; frameId: number; timeStamp: number; url: string }) => {
  const pending = pendingNavigationFor(details);
  if (pending?.requested.includes("#") && !pending.committed && sameUrl(details.url, pending.requested)) pending.finish();
};
chrome.webNavigation.onReferenceFragmentUpdated.addListener(finishInPage);
chrome.webNavigation.onHistoryStateUpdated.addListener(finishInPage);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => void noteDeviceBound(details).catch((error) => debugLog("Failed to note a device-bound site:", error)),
  { urls: ["<all_urls>"] },
  ["responseHeaders"],
);


chrome.tabs.onRemoved.addListener((tabId) => {
  postToNativeHost({ type: "TARGET_EVENT", event: "tab-removed", tabId });
  cdp.detach(tabId);
  for (const [name, id] of tabNameRegistry) {
    if (id === tabId) {
      tabNameRegistry.delete(name);
    }
  }
  for (const [streamId, streamTabId] of activeStreamTabs) {
    if (streamTabId === tabId) {
      activeStreamTabs.delete(streamId);
    }
  }
  if (activeVideoRecorder?.tabId === tabId) activeVideoRecorder = null;
});

chrome.windows.onRemoved.addListener((windowId) => {
  postToNativeHost({ type: "TARGET_EVENT", event: "window-removed", windowId });
});

/**
 * Wait for JavaScript runtime to be ready in a newly created/attached tab.
 * This is needed because document.readyState === 'complete' doesn't mean
 * React/Vue/etc frameworks have finished hydrating.
 */
async function waitForRuntimeReady(tabId: number, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  // Poll until we can successfully evaluate JS
  while (Date.now() < deadline) {
    try {
      const result = await cdp.evaluateScript(tabId, "document.readyState");
      if (result?.result?.value === "complete") {
        // Extra delay for framework hydration (React, Vue, etc.)
        await sleep(1500);
        return;
      }
    } catch {
      // CDP not ready yet, continue polling
    }
    await sleep(200);
  }

  // Timeout but proceed anyway - the page might still work
  console.warn(`waitForRuntimeReady timed out for tab ${tabId}`);
}

// Helper for locate.* commands with actions
async function performLocateAction(
  tabId: number,
  ref: string,
  action: string,
  value: string | undefined,
  cdp: CDPController,
  frameId: number = 0
): Promise<any> {
  switch (action) {
    case "click": {
      const result = await clickRef(tabId, frameId, ref, "left");
      return result.error ? result : { success: true, action: "click", ref, _hint: result._hint };
    }
    case "fill": {
      if (!value) return { error: "fill action requires --value" };
      const result = await sendToContent(tabId, {
        type: "FORM_INPUT",
        ref,
        value,
      }, { frameId });
      return result.error ? result : { success: true, action: "fill", ref, value };
    }
    case "hover": {
      const coords = await sendToContent(tabId, {
        type: "GET_ELEMENT_COORDINATES",
        ref,
      }, { frameId });
      if (coords.error) return coords;
      await cdp.hover(tabId, coords.x, coords.y);
      return { success: true, action: "hover", ref };
    }
    case "text": {
      const textResult = await sendToContent(tabId, {
        type: "GET_ELEMENT_TEXT",
        ref,
      }, { frameId });
      return textResult;
    }
    default:
      return { error: `Unknown action: ${action}. Use click|fill|hover|text` };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(sendResponse)
    .catch((err) => sendResponse({ error: err.message }));
  return true;
});

export async function handleMessage(
  message: any,
  sender: chrome.runtime.MessageSender
): Promise<any> {
  const tabId = message.tabId;

  switch (message.type) {
    case "GET_CURRENT_TAB_ID": {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return { tabId: tab?.id };
    }

    case "SEMANTIC_VISION_ICON_FETCH": {
      // Only for this extension's content scripts, which ask while drawing --vision tiles.
      if (sender.id !== chrome.runtime.id || typeof sender.tab?.id !== "number" || typeof message.url !== "string") {
        throw new Error("SEMANTIC_VISION_ICON_FETCH is only for content scripts");
      }
      return fetchSemanticVisionIcon(message.url);
    }

    case "REF_FLOOR":
    case "REF_HIGH": {
      // Only this extension's content scripts number refs; each reports for its own tab.
      const refTabId = sender.tab?.id;
      if (sender.id !== chrome.runtime.id || typeof refTabId !== "number") {
        throw new Error(`${message.type} is only for content scripts`);
      }
      const tabs = await (refTabsLoad ??= chrome.storage.session.get<{ refTabs?: Record<number, RefTab> }>("refTabs").then((stored) => stored.refTabs ?? {}));
      const tab = (tabs[refTabId] ??= { high: 0, pages: [] });
      const frameId = sender.frameId ?? 0;
      let reply: unknown = { success: true };
      if (message.type === "REF_FLOOR") {
        reply = { floor: tab.high, pages: tab.pages.filter((page) => page.frameId === frameId) };
        tab.pages = [...tab.pages, { frameId, from: tab.high, url: sender.url ?? "" }].slice(-50);
      } else {
        if (!Number.isInteger(message.high)) throw new Error("REF_HIGH needs an integer high");
        tab.high = Math.max(tab.high, message.high);
      }
      void chrome.storage.session.set({ refTabs: tabs });
      return reply;
    }

    case "TARGET_INSPECT": {
      const targetTabId = Number(message.tabId);
      if (!Number.isInteger(targetTabId) || targetTabId <= 0) {
        throw new BrowserCommandError("target_required", "TARGET_INSPECT requires a valid tabId");
      }
      return inspectTarget(targetTabId);
    }

    case "TARGET_RESOLVE": {
      const requestedWindowId = message.windowId === undefined ? undefined : Number(message.windowId);
      if (requestedWindowId !== undefined && (!Number.isInteger(requestedWindowId) || requestedWindowId <= 0)) {
        throw new BrowserCommandError("target_invalid", "windowId must be a positive integer");
      }
      const { tab, autoCreated } = await resolveDefaultTarget(requestedWindowId, message.allowCreate !== false);
      const inspected = await inspectTarget(tab.id!);
      return { ...inspected, autoCreated };
    }

    case "SESSION_CREATE_TARGET": {
      const name = String(message.name || "");
      const url = typeof message.url === "string" && message.url ? message.url : "about:blank";
      const mode = message.mode === "tab" ? "tab" : "window";
      const focused = message.focused === true;
      let createdTab: chrome.tabs.Tab | undefined;
      let createdWindowId: number | undefined;

      if (mode === "tab") {
        const createOptions: chrome.tabs.CreateProperties = { url, active: focused };
        if (message.windowId !== undefined) {
          const targetWindowId = Number(message.windowId);
          if (!Number.isInteger(targetWindowId) || targetWindowId <= 0) {
            throw new BrowserCommandError("target_invalid", "--window-id must be a positive integer");
          }
          createOptions.windowId = targetWindowId;
        }
        createdTab = await chrome.tabs.create(createOptions);
        createdWindowId = createdTab.windowId;
      } else {
        const createdWindow = await chrome.windows.create({
          url,
          focused,
          type: "normal",
        });
        if (!createdWindow) {
          throw new BrowserCommandError("target_create_failed", `Failed to create target for session ${name}`);
        }
        createdWindowId = createdWindow.id;
        createdTab = createdWindow.tabs?.[0];
        if (!createdTab && createdWindowId !== undefined) {
          const tabs = await chrome.tabs.query({ windowId: createdWindowId });
          createdTab = tabs[0];
        }
      }

      if (!createdTab?.id || createdWindowId === undefined) {
        throw new BrowserCommandError("target_create_failed", `Failed to create target for session ${name}`);
      }
      const groupId = await labelSessionTab(createdTab.id, createdWindowId, name);
      const inspected = await inspectTarget(createdTab.id);
      return { ...inspected, mode, groupId };
    }

    case "SESSION_CLOSE_TARGET": {
      const targetTabId = Number(message.tabId);
      if (!Number.isInteger(targetTabId) || targetTabId <= 0) {
        throw new BrowserCommandError("target_required", "SESSION_CLOSE_TARGET requires a valid tabId");
      }
      try {
        await chrome.tabs.remove(targetTabId);
      } catch {
        return { success: true, tabId: targetTabId, alreadyGone: true };
      }
      return { success: true, tabId: targetTabId };
    }

    case "EXECUTE_SCREENSHOT": {
      if (!tabId) throw new Error("No tabId provided");

      try {
        await sendToContent(tabId, { type: "HIDE_FOR_TOOL_USE" }, { frameId: 0 });
      } catch (e) {}
      await new Promise(resolve => setTimeout(resolve, 50));

      try {
        let result: { base64: string; width: number; height: number };
        let scaleInfo = { scaleX: 1, scaleY: 1 };
        let usedFallback = false;

        if (message.fullpage) {
          result = await captureFullPage(tabId, message.maxHeight || 4000);
          try {
            const viewport = await cdp.getViewportSize(tabId);
            const dpr = result.width / viewport.width;
            scaleInfo = { scaleX: dpr, scaleY: dpr };
          } catch {}
        } else {
          try {
            const rawResult = await cdp.captureScreenshot(tabId);
            result = rawResult;
            try {
              const viewport = await cdp.getViewportSize(tabId);
              scaleInfo = {
                scaleX: rawResult.width / viewport.width,
                scaleY: rawResult.height / viewport.height,
              };
            } catch {}
          } catch (cdpError) {
            const tab = await chrome.tabs.get(tabId);
            if (!tab.windowId) throw cdpError;
            if (message.strictTarget) {
              const [activeTab] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
              if (activeTab?.id !== tabId) {
                throw new BrowserCommandError(
                  "screenshot_target_not_visible",
                  `Cannot use screenshot fallback because tab ${tabId} is not visible in window ${tab.windowId}`,
                  { tabId, windowId: tab.windowId, activeTabId: activeTab?.id },
                );
              }
            }
            const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
            const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
            const binaryString = atob(base64);
            const bytes = new Uint8Array(binaryString.length);
            for (let i = 0; i < binaryString.length; i++) {
              bytes[i] = binaryString.charCodeAt(i);
            }
            const blob = new Blob([bytes], { type: "image/png" });
            const bitmap = await createImageBitmap(blob);
            result = { base64, width: bitmap.width, height: bitmap.height };
            bitmap.close();
            usedFallback = true;
          }
        }

        if (message.annotate && !usedFallback) {
          try {
            const treeResult = await sendToContent(tabId, {
              type: "GET_ELEMENT_BOUNDS_FOR_ANNOTATION",
            }, { frameId: 0 });

            if (treeResult?.elements && treeResult.elements.length > 0) {
              result = await annotateScreenshot(result, treeResult.elements, scaleInfo);
            }
          } catch {}
        }

        const screenshotId = generateScreenshotId();
        cacheScreenshot(screenshotId, result);
        return { ...result, screenshotId };
      } finally {
        try {
          await sendToContent(tabId, { type: "SHOW_AFTER_TOOL_USE" }, { frameId: 0 });
        } catch (e) {}
      }
    }

    case "EXECUTE_CLICK": {
      if (!tabId) throw new Error("No tabId provided");
      const mods = message.modifiers ? cdp.parseModifiers(message.modifiers) : 0;
      await cdp.click(tabId, message.x, message.y, "left", 1, mods);
      return { success: true };
    }

    case "EXECUTE_RIGHT_CLICK": {
      if (!tabId) throw new Error("No tabId provided");
      const mods = message.modifiers ? cdp.parseModifiers(message.modifiers) : 0;
      await cdp.rightClick(tabId, message.x, message.y, mods);
      return { success: true };
    }

    case "EXECUTE_DOUBLE_CLICK": {
      if (!tabId) throw new Error("No tabId provided");
      const mods = message.modifiers ? cdp.parseModifiers(message.modifiers) : 0;
      await cdp.doubleClick(tabId, message.x, message.y, mods);
      return { success: true };
    }

    case "EXECUTE_TRIPLE_CLICK": {
      if (!tabId) throw new Error("No tabId provided");
      const mods = message.modifiers ? cdp.parseModifiers(message.modifiers) : 0;
      await cdp.tripleClick(tabId, message.x, message.y, mods);
      return { success: true };
    }

    case "EXECUTE_DRAG": {
      if (!tabId) throw new Error("No tabId provided");
      const mods = message.modifiers ? cdp.parseModifiers(message.modifiers) : 0;
      await cdp.drag(tabId, message.startX, message.startY, message.endX, message.endY, mods);
      return { success: true };
    }

    case "EXECUTE_HOVER": {
      if (!tabId) throw new Error("No tabId provided");
      await cdp.hover(tabId, message.x, message.y);
      return { success: true };
    }

    case "EXECUTE_TYPE": {
      if (!tabId) throw new Error("No tabId provided");
      if (message.text === undefined || message.text === null) throw new Error("No text provided");
      await cdp.type(tabId, message.text);
      return { success: true };
    }

    case "TYPE_SUBMIT": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.text) throw new Error("No text provided");
      await cdp.type(tabId, message.text);
      await cdp.pressKey(tabId, message.submitKey || "Enter");
      return { success: true };
    }

    case "CLICK_TYPE": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.text) throw new Error("No text provided");
      const clickTypeFrameId = getFrameIdForTab(tabId, message);
      let clicked = false;
      if (message.ref) {
        try {
          const result = await sendToContent(tabId, { type: "CLICK_ELEMENT", ref: message.ref, button: "left" }, { frameId: clickTypeFrameId });
          if (!result.error) clicked = true;
        } catch {}
      }
      if (!clicked && message.coordinate) {
        await cdp.click(tabId, message.coordinate[0], message.coordinate[1], "left", 1, 0);
        clicked = true;
      }
      if (!clicked) {
        const result = await cdp.evaluateScript(tabId, `(() => {
          const el = document.querySelector('textarea, input[type="text"], input[type="search"], input:not([type]), [contenteditable="true"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width/2, y: r.top + r.height/2 };
        })()`);
        if (result.result?.value) {
          await cdp.click(tabId, result.result.value.x, result.result.value.y, "left", 1, 0);
          clicked = true;
        }
      }
      if (!clicked) return { error: "Could not find input element" };
      await cdp.type(tabId, message.text);
      return { success: true };
    }

    case "CLICK_TYPE_SUBMIT": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.text) throw new Error("No text provided");
      const clickTypeSubmitFrameId = getFrameIdForTab(tabId, message);
      let clicked = false;
      if (message.ref) {
        try {
          const result = await sendToContent(tabId, { type: "CLICK_ELEMENT", ref: message.ref, button: "left" }, { frameId: clickTypeSubmitFrameId });
          if (!result.error) clicked = true;
        } catch {}
      }
      if (!clicked && message.coordinate) {
        await cdp.click(tabId, message.coordinate[0], message.coordinate[1], "left", 1, 0);
        clicked = true;
      }
      if (!clicked) {
        const result = await cdp.evaluateScript(tabId, `(() => {
          const el = document.querySelector('textarea, input[type="text"], input[type="search"], input:not([type]), [contenteditable="true"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width/2, y: r.top + r.height/2 };
        })()`);
        if (result.result?.value) {
          await cdp.click(tabId, result.result.value.x, result.result.value.y, "left", 1, 0);
          clicked = true;
        }
      }
      if (!clicked) return { error: "Could not find input element" };
      await cdp.type(tabId, message.text);
      await cdp.pressKey(tabId, message.submitKey || "Enter");
      return { success: true };
    }

    case "FIND_AND_TYPE": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.text) throw new Error("No text provided");
      const findResult = await cdp.evaluateScript(tabId, `(() => {
        const selectors = [
          'textarea:not([readonly]):not([disabled])',
          'input[type="text"]:not([readonly]):not([disabled])',
          'input[type="search"]:not([readonly]):not([disabled])',
          'input:not([type]):not([readonly]):not([disabled])',
          '[contenteditable="true"]',
          '[role="textbox"]'
        ];
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (el) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              el.focus();
              return { x: r.left + r.width/2, y: r.top + r.height/2, found: true };
            }
          }
        }
        return { found: false };
      })()`);
      const coords = findResult.result?.value;
      if (!coords?.found) return { error: "No input field found on page" };
      await cdp.click(tabId, coords.x, coords.y, "left", 1, 0);
      await cdp.type(tabId, message.text);
      if (message.submit) {
        await cdp.pressKey(tabId, message.submitKey || "Enter");
      }
      return { success: true, coordinates: { x: coords.x, y: coords.y } };
    }

    case "AUTOCOMPLETE_SELECT": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.text) throw new Error("No text provided");
      const autocompleteFrameId = getFrameIdForTab(tabId, message);
      let clicked = false;
      if (message.ref) {
        try {
          const result = await sendToContent(tabId, { type: "CLICK_ELEMENT", ref: message.ref, button: "left" }, { frameId: autocompleteFrameId });
          if (!result.error) clicked = true;
        } catch {}
      }
      if (!clicked && message.coordinate) {
        await cdp.click(tabId, message.coordinate[0], message.coordinate[1], "left", 1, 0);
        clicked = true;
      }
      if (!clicked) return { error: "ref or coordinate required" };
      await new Promise(r => setTimeout(r, 100));
      await cdp.type(tabId, message.text);
      const waitMs = message.waitMs || 500;
      await new Promise(r => setTimeout(r, waitMs));
      if (message.index && message.index > 0) {
        for (let i = 0; i < message.index; i++) {
          await cdp.pressKey(tabId, "ArrowDown");
          await new Promise(r => setTimeout(r, 50));
        }
      }
      await cdp.pressKey(tabId, "Enter");
      return { success: true };
    }

    case "SET_INPUT_VALUE": {
      if (!tabId) throw new Error("No tabId provided");
      if (message.value === undefined) throw new Error("No value provided");
      const selector = message.selector;
      const ref = message.ref;
      if (!selector && !ref) throw new Error("selector or ref required");

      const script = ref
        ? `(() => {
            const el = document.querySelector('[data-pi-ref="${ref}"]') ||
                       [...document.querySelectorAll('*')].find(e => e.getAttribute?.('data-ref') === '${ref}');
            if (!el) return { error: 'Element not found' };
            el.focus();
            const isContentEditable = el.isContentEditable || el.getAttribute('contenteditable') === 'true';
            const target = isContentEditable ? (el.querySelector('p') || el) : el;
            if (isContentEditable) {
              target.textContent = ${JSON.stringify(message.value)};
            } else {
              el.value = ${JSON.stringify(message.value)};
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { success: true, contentEditable: isContentEditable };
          })()`
        : `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return { error: 'Element not found: ' + ${JSON.stringify(selector)} };
            el.focus();
            const isContentEditable = el.isContentEditable || el.getAttribute('contenteditable') === 'true';
            const target = isContentEditable ? (el.querySelector('p') || el) : el;
            if (isContentEditable) {
              target.textContent = ${JSON.stringify(message.value)};
            } else {
              el.value = ${JSON.stringify(message.value)};
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { success: true, contentEditable: isContentEditable };
          })()`;

      const result = await cdp.evaluateScript(tabId, script);
      return result.result?.value || { error: "Script failed" };
    }

    case "SMART_TYPE": {
      if (!tabId) throw new Error("No tabId provided");
      const { selector, text, clear = true, submit = false } = message;
      if (!selector) throw new Error("selector required");
      if (text === undefined) throw new Error("text required");

      try {
        return await sendToContent(tabId, {
          type: "SMART_TYPE",
          selector,
          text,
          clear,
          submit,
        }, { frameId: getFrameIdForTab(tabId, message) });
      } catch (err) {
        throw new Error(`Could not type into selector: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    case "CLOSE_DIALOGS": {
      if (!tabId) throw new Error("No tabId provided");
      const maxAttempts = message.maxAttempts || 3;
      for (let i = 0; i < maxAttempts; i++) {
        await cdp.pressKey(tabId, "Escape");
        await new Promise(r => setTimeout(r, 100));
      }
      return { success: true };
    }

    case "PAGE_STATE": {
      if (!tabId) throw new Error("No tabId provided");
      const [state] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [getFrameIdForTab(tabId, message)] },
        func: () => {
          const hasModal = !!(
            document.querySelector('[role="dialog"]') ||
            document.querySelector('[role="alertdialog"]') ||
            document.querySelector('.modal:not([hidden])') ||
            document.querySelector('[aria-modal="true"]') ||
            document.querySelector('.MuiModal-root') ||
            document.querySelector('.MuiDialog-root')
          );
          const hasDropdown = !!(
            document.querySelector('[role="listbox"]') ||
            document.querySelector('[role="menu"]:not([hidden])') ||
            document.querySelector('.dropdown-menu.show') ||
            document.querySelector('[aria-expanded="true"]')
          );
          const hasDatePicker = !!(
            document.querySelector('[role="grid"][aria-label*="calendar" i]') ||
            document.querySelector('.react-datepicker') ||
            document.querySelector('.flatpickr-calendar.open') ||
            document.querySelector('[class*="DatePicker"]')
          );
          const focused = document.activeElement;
          return {
            hasModal,
            hasDropdown,
            hasDatePicker,
            hasOverlay: hasModal || hasDropdown || hasDatePicker,
            focusedElement: focused ? { tag: focused.tagName.toLowerCase(), type: focused.getAttribute("type") } : null,
            url: location.href,
            title: document.title,
          };
        },
      });
      return state?.result || { error: "Failed to get page state" };
    }

    case "SEMANTIC_LOCAL_COMPARE": {
      if (!tabId) throw new Error("No tabId provided");
      return await sendToContent(tabId, {
        type: "SEMANTIC_LOCAL_COMPARE",
        ref: message.ref,
        predicate: message.predicate,
        expectedIdentity: message.expectedIdentity,
      }, { frameId: getFrameIdForTab(tabId, message) });
    }

    case "SEMANTIC_SCROLL_SCOPE": {
      if (!tabId) throw new Error("No tabId provided");
      return await sendToContent(tabId, {
        type: "SEMANTIC_SCROLL_SCOPE",
        action: message.action,
        scopeToken: message.scopeToken,
        expectedIdentity: message.expectedIdentity,
      }, { frameId: getFrameIdForTab(tabId, message) });
    }

    case "EXECUTE_SCROLL": {
      if (!tabId) throw new Error("No tabId provided");
      const deltaX = message.deltaX || 0;
      const deltaY = message.deltaY || 0;
      if (message.expectedIdentity) {
        return await sendToContent(tabId, {
          type: "SEMANTIC_SCROLL",
          deltaX,
          deltaY,
          expectedIdentity: message.expectedIdentity,
        }, { frameId: getFrameIdForTab(tabId, message) });
      }

      const scrollScript = (dx: number, dy: number) => {
        const before = { x: window.scrollX, y: window.scrollY };
        window.scrollBy(dx, dy);
        const after = { x: window.scrollX, y: window.scrollY };
        return {
          scrollX: after.x,
          scrollY: after.y,
          pageHeight: document.documentElement.scrollHeight,
          viewportHeight: window.innerHeight,
          scrolled: before.x !== after.x || before.y !== after.y
        };
      };

      try {
        const result = await cdp.evaluateScript(tabId,
          `(${scrollScript.toString()})(${deltaX}, ${deltaY})`
        );
        return result.result?.value || { error: "Script failed" };
      } catch {
        try {
          const results = await chrome.scripting.executeScript({
            target: { tabId },
            func: scrollScript,
            args: [deltaX, deltaY],
          });
          return results[0]?.result || { error: "Script failed" };
        } catch {
          return { error: "Cannot scroll on this page (restricted)" };
        }
      }
    }

    case "EXECUTE_KEY": {
      if (!tabId) throw new Error("No tabId provided");
      const key = message.key;
      if (!key) throw new Error("No key provided");
      if (key.includes("+")) {
        await cdp.pressKeyChord(tabId, key);
      } else {
        await cdp.pressKey(tabId, key);
      }
      return { success: true };
    }

    case "EXECUTE_NAVIGATE": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.url) throw new Error("No url provided");
      if (message.expectedIdentity) {
        return await sendToContent(tabId, {
          type: "SEMANTIC_NAVIGATE",
          url: message.url,
          expectedIdentity: message.expectedIdentity,
        }, { frameId: getFrameIdForTab(tabId, message) });
      }

      const left = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
      const navigation = startNavigationWait(tabId, message.url, left?.documentId);
      chrome.tabs.update(tabId, { url: message.url }).catch((error) => navigation.finish(error));
      await navigation.done;

      await new Promise(resolve => setTimeout(resolve, 500));

      // Chrome lets an extension open a data: URL only as a new tab's first page. It blocks it here with
      // the event a download has, and a data: URL can be a download too.
      if (navigation.aborted && /^\s*data:/i.test(message.url)) {
        const startedAfter = new Date(navigation.startedAt).toISOString();
        const downloads = await chrome.downloads.search({ startedAfter });
        if (!downloads.some((download) => download.url.startsWith("data:"))) {
          throw new Error("Chrome doesn't let extensions open a data: URL in an open tab. Open it in a new tab (surf tab.new <url>); js and screenshot work there, read and page.text don't.");
        }
      }

      return { success: true };
    }

    case "GET_VIEWPORT_SIZE": {
      if (!tabId) throw new Error("No tabId provided");
      return await cdp.getViewportSize(tabId);
    }

    case "READ_PAGE": {
      if (!tabId) throw new Error("No tabId provided");
      const readFrameId = getFrameIdForTab(tabId, message);
      try {
        await sendToContent(tabId, { type: "HIDE_FOR_TOOL_USE" }, { frameId: 0 });
      } catch (e) {}
      await new Promise(resolve => setTimeout(resolve, 50));

      let result;
      try {
        result = await sendToContent(tabId, {
          type: "GENERATE_ACCESSIBILITY_TREE",
          options: message.options || {},
        }, { frameId: readFrameId });
      } catch (err) {
        return {
          error: await contentScriptError(tabId, readFrameId, err),
          pageContent: "",
          viewport: { width: 0, height: 0 }
        };
      } finally {
        try {
          await sendToContent(tabId, { type: "SHOW_AFTER_TOOL_USE" }, { frameId: 0 });
        } catch (e) {}
      }

      if (result?.semanticVisionTargets) {
        const { semanticVisionTargets, ...rest } = result;
        result = rest;
        try {
          result.semanticObservation.vision = await buildSemanticVision(readFrameId, semanticVisionTargets, (refs) =>
            sendToContent(tabId, { type: "SEMANTIC_VISION_TILES", refs }, { frameId: 0 })
              .then((response) => response?.tiles));
        } catch (err) {
          // Fail the read rather than silently answering from text alone.
          throw new Error(`semantic vision failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
      }

      // Include visible text content if requested
      if (message.options?.includeText) {
        try {
          const textResult = await sendToContent(tabId, { type: "GET_PAGE_TEXT" }, { frameId: readFrameId });
          if (textResult?.text) {
            result.text = textResult.text;
          }
        } catch (err) {
          // Ignore text extraction errors
        }
      }

      if (message.options?.includeScreenshot) {
        try {
          const screenshot = await cdp.captureScreenshot(tabId);
          return { ...result, screenshot };
        } catch (err) {
          return {
            ...result,
            screenshotError: err instanceof Error ? err.message : "Failed to capture screenshot",
          };
        }
      }
      if (result?.semanticObservation?.identity) {
        result.semanticObservation.identity.tabId = tabId;
        result.semanticObservation.identity.frameId = readFrameId;
      }
      return result;
    }

    case "GET_ELEMENT_COORDINATES": {
      if (!tabId) throw new Error("No tabId provided");
      const frameId = getFrameIdForTab(tabId, message);
      try {
        return await sendToContent(tabId, {
          type: "GET_ELEMENT_COORDINATES",
          ref: message.ref,
        }, { frameId });
      } catch (err) {
        return { error: await contentScriptError(tabId, frameId, err) };
      }
    }

    case "FORM_INPUT": {
      if (!tabId) throw new Error("No tabId provided");
      const frameId = getFrameIdForTab(tabId, message);
      try {
        return await sendToContent(tabId, {
          type: "FORM_INPUT",
          ref: message.ref,
          value: message.value,
        }, { frameId });
      } catch (err) {
        return { error: await contentScriptError(tabId, frameId, err) };
      }
    }

    case "EVAL_IN_PAGE": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.code) throw new Error("No code provided");
      const frameId = getFrameIdForTab(tabId, message);
      try {
        return await sendToContent(tabId, {
          type: "EVAL_IN_PAGE",
          code: message.code,
        }, { frameId });
      } catch (err) {
        return { error: await contentScriptError(tabId, frameId, err) };
      }
    }

    case "SCROLL_TO_ELEMENT": {
      if (!tabId) throw new Error("No tabId provided");
      const frameId = getFrameIdForTab(tabId, message);
      try {
        return await sendToContent(tabId, {
          type: "SCROLL_TO_ELEMENT",
          ref: message.ref,
        }, { frameId });
      } catch (err) {
        return { error: await contentScriptError(tabId, frameId, err) };
      }
    }

    case "SCROLL_TO_POSITION": {
      if (!tabId) throw new Error("No tabId provided");
      const position = message.position;
      if (position === undefined) throw new Error("position required (\"top\", \"bottom\", or number)");
      const selector = message.selector;
      if (message.expectedIdentity) {
        return await sendToContent(tabId, {
          type: "SEMANTIC_SCROLL",
          position,
          expectedIdentity: message.expectedIdentity,
        }, { frameId: getFrameIdForTab(tabId, message) });
      }

      try {
        return await sendToContent(tabId, {
          type: "SCROLL_TO_POSITION",
          position,
          selector,
        }, { frameId: getFrameIdForTab(tabId, message) });
      } catch {}

      const scrollScript = (pos: string | number, sel: string | null) => {
        const findScrollable = (): Element => {
          const candidates = [...document.querySelectorAll("*")].filter(el =>
            el.scrollHeight > el.clientHeight && el.clientHeight > 200
          ).sort((a,b) => b.scrollHeight - a.scrollHeight);
          return candidates[0] || document.documentElement;
        };

        const container = sel ? document.querySelector(sel) || findScrollable() : findScrollable();
        if (!container) return { error: "No scrollable container found" };

        if (pos === "bottom") {
          container.scrollTop = container.scrollHeight;
        } else if (pos === "top") {
          container.scrollTop = 0;
        } else if (typeof pos === "number") {
          container.scrollTop = pos;
        }

        return {
          scrollTop: container.scrollTop,
          scrollHeight: container.scrollHeight,
          clientHeight: container.clientHeight,
          atBottom: container.scrollTop + container.clientHeight >= container.scrollHeight - 10,
          atTop: container.scrollTop < 10
        };
      };

      try {
        const script = `(${scrollScript.toString()})(${JSON.stringify(position)}, ${JSON.stringify(selector)})`;
        const result = await cdp.evaluateScript(tabId, script);
        return result.result?.value || { error: "Script failed" };
      } catch {
        try {
          const results = await chrome.scripting.executeScript({
            target: { tabId },
            func: scrollScript,
            args: [position, selector ?? null],
          });
          return results[0]?.result || { error: "Script failed" };
        } catch {
          return { error: "Cannot scroll on this page (restricted)" };
        }
      }
    }

    case "GET_SCROLL_INFO": {
      if (!tabId) throw new Error("No tabId provided");
      const selector = message.selector;

      const scrollInfoScript = (sel: string | null) => {
        const findScrollable = (): Element => {
          const candidates = [...document.querySelectorAll("*")].filter(el =>
            el.scrollHeight > el.clientHeight && el.clientHeight > 200
          ).sort((a,b) => b.scrollHeight - a.scrollHeight);
          return candidates[0] || document.documentElement;
        };

        const container = sel ? document.querySelector(sel) || findScrollable() : findScrollable();
        if (!container) return { error: "No scrollable container found" };

        const maxScroll = container.scrollHeight - container.clientHeight;
        return {
          scrollTop: container.scrollTop,
          scrollHeight: container.scrollHeight,
          clientHeight: container.clientHeight,
          atBottom: container.scrollTop + container.clientHeight >= container.scrollHeight - 10,
          atTop: container.scrollTop < 10,
          scrollPercentage: maxScroll > 0 ? Math.round((container.scrollTop / maxScroll) * 100) : 100
        };
      };

      try {
        const script = `(${scrollInfoScript.toString()})(${JSON.stringify(selector)})`;
        const result = await cdp.evaluateScript(tabId, script);
        return result.result?.value || { error: "Script failed" };
      } catch {
        try {
          const results = await chrome.scripting.executeScript({
            target: { tabId },
            func: scrollInfoScript,
            args: [selector ?? null],
          });
          return results[0]?.result || { error: "Script failed" };
        } catch {
          return { error: "Cannot get scroll info on this page (restricted)" };
        }
      }
    }

    case "GET_PAGE_TEXT": {
      if (!tabId) throw new Error("No tabId provided");
      const frameId = getFrameIdForTab(tabId, message);
      try {
        return await sendToContent(tabId, { type: "GET_PAGE_TEXT", ref: message.ref }, { frameId });
      } catch (err) {
        return { error: await contentScriptError(tabId, frameId, err) };
      }
    }

    case "GET_PAGE_HTML": {
      if (!tabId) throw new Error("No tabId provided");
      const results = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [getFrameIdForTab(tabId, message)] },
        // Chrome rejects `undefined` in ScriptInjection.args, so "no selector" travels as null.
        func: (selector: unknown, stripScripts: boolean) => {
          if (selector !== null && (typeof selector !== "string" || selector.length === 0)) {
            throw new Error("selector must be a non-empty string");
          }
          const root = selector === null ? document.documentElement : document.querySelector(selector);
          if (!root) throw new Error(`No element matches selector "${selector}"`);
          const exportRoot = stripScripts ? root.cloneNode(true) as Element : root;
          if (stripScripts) {
            if (exportRoot.matches("script")) return "";
            exportRoot.querySelectorAll("script").forEach((script) => script.remove());
          }
          const doctype = selector === null && document.doctype ? `<!doctype ${document.doctype.name}>\n` : "";
          return doctype + exportRoot.outerHTML;
        },
        args: [message.selector ?? null, message.stripScripts === true],
      });
      const html = results[0]?.result;
      if (typeof html !== "string") throw new Error("Page HTML extraction returned an invalid result");
      return { html };
    }

    case "LOCATE_ROLE": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.role) throw new Error("role required");
      const locateFrameId = getFrameIdForTab(tabId, message);

      try {
        const result = await sendToContent(tabId, {
          type: "LOCATE_ROLE",
          role: message.role,
          name: message.name,
          all: message.all,
          unique: Boolean(message.action),
        }, { frameId: locateFrameId });

        if (result.error) return result;

        // Perform action if specified
        if (message.action && result.ref) {
          return await performLocateAction(tabId, result.ref, message.action, message.value, cdp, locateFrameId);
        }

        return result;
      } catch (err) {
        return { error: await contentScriptError(tabId, locateFrameId, err) };
      }
    }

    case "LOCATE_TEXT": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.text) throw new Error("text required");
      const textFrameId = getFrameIdForTab(tabId, message);

      try {
        const result = await sendToContent(tabId, {
          type: "LOCATE_TEXT",
          text: message.text,
          exact: message.exact,
          unique: Boolean(message.action),
        }, { frameId: textFrameId });

        if (result.error) return result;

        // Perform action if specified
        if (message.action && result.ref) {
          return await performLocateAction(tabId, result.ref, message.action, message.value, cdp, textFrameId);
        }

        return result;
      } catch (err) {
        return { error: await contentScriptError(tabId, textFrameId, err) };
      }
    }

    case "LOCATE_LABEL": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.label) throw new Error("label required");
      const labelFrameId = getFrameIdForTab(tabId, message);

      try {
        const result = await sendToContent(tabId, {
          type: "LOCATE_LABEL",
          label: message.label,
          unique: Boolean(message.action),
        }, { frameId: labelFrameId });

        if (result.error) return result;

        // Perform action if specified
        if (message.action && result.ref) {
          return await performLocateAction(tabId, result.ref, message.action, message.value, cdp, labelFrameId);
        }

        return result;
      } catch (err) {
        return { error: await contentScriptError(tabId, labelFrameId, err) };
      }
    }

    case "GET_ELEMENT_STYLES": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.selector) throw new Error("selector required");
      const stylesFrameId = getFrameIdForTab(tabId, message);

      try {
        const result = await sendToContent(tabId, {
          type: "GET_ELEMENT_STYLES",
          selector: message.selector,
        }, { frameId: stylesFrameId });

        return result;
      } catch (err) {
        return { error: await contentScriptError(tabId, stylesFrameId, err) };
      }
    }

    case "SELECT_OPTION": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.selector) throw new Error("selector required");
      if (!message.values) throw new Error("values required");
      const selectFrameId = getFrameIdForTab(tabId, message);

      try {
        const result = await sendToContent(tabId, {
          type: "SELECT_OPTION",
          selector: message.selector,
          values: message.values,
          by: message.by || "value",
        }, { frameId: selectFrameId });

        return result;
      } catch (err) {
        return { error: await contentScriptError(tabId, selectFrameId, err) };
      }
    }

    case "SHOW_AGENT_INDICATORS":
    case "HIDE_AGENT_INDICATORS":
    case "SHOW_STATIC_INDICATOR":
    case "HIDE_STATIC_INDICATOR": {
      if (!tabId) throw new Error("No tabId provided");
      try {
        return await sendToContent(tabId, { type: message.type }, { frameId: 0 });
      } catch (err) {
        return { error: await contentScriptError(tabId, 0, err) };
      }
    }

    case "STOP_AGENT": {
      const fromTabId = message.fromTabId;
      let targetTabId: number | undefined;

      if (fromTabId === "CURRENT_TAB" && sender.tab?.id) {
        targetTabId = sender.tab.id;
      } else if (typeof fromTabId === "number") {
        targetTabId = fromTabId;
      }

      if (targetTabId) {
        chrome.runtime.sendMessage({ type: "STOP_AGENT", targetTabId });
      }
      return { success: true };
    }

    case "DISMISS_STATIC_INDICATOR": {
      return { success: true };
    }

    case "STATIC_INDICATOR_HEARTBEAT": {
      return { success: true };
    }

    case "CLICK_REF": {
      if (!tabId) throw new Error("No tabId provided");
      const frameId = getFrameIdForTab(tabId, message);
      try {
        return await clickRef(tabId, frameId, message.ref, message.button || "left", message.expectedIdentity);
      } catch (err) {
        return { error: await contentScriptError(tabId, frameId, err) };
      }
    }

    case "SET_CHECKED": {
      if (!tabId) throw new Error("No tabId provided");
      const frameId = getFrameIdForTab(tabId, message);
      const { ref, checked } = message;
      const stateOf = (state: { checked: boolean | "mixed" }) => state.checked === "mixed" ? "partly checked" : state.checked ? "checked" : "unchecked";
      try {
        const before = await sendToContent(tabId, { type: "CHECKED_STATE", ref, expectedIdentity: message.expectedIdentity }, { frameId });
        if (before?.error) return before;
        if (before.checked === checked) return { success: true, _hint: `${ref} was already ${stateOf(before)}; nothing clicked.` };
        if (!checked && before.radio) {
          return { error: `${ref} is a radio button, and clicking a checked radio doesn't uncheck it. Check another option in its group instead.` };
        }
        let state = before;
        let clicked: any;
        // A partly checked box usually turns checked first, so `uncheck` may need a second click.
        for (let clicks = 0; clicks < (before.checked === "mixed" ? 2 : 1) && state.checked !== checked; clicks++) {
          clicked = await clickRef(tabId, frameId, ref, "left", message.expectedIdentity);
          if (clicked.error) return clicked;
          // Pages may commit the new state a frame or a save request later, so wait up to 1s for it to change.
          const from = state.checked;
          const until = Date.now() + 1000;
          while (true) {
            state = await sendToContent(tabId, { type: "CHECKED_STATE", ref }, { frameId });
            if (state?.error) return state;
            if (state.checked !== from || Date.now() >= until) break;
            await sleep(50);
          }
        }
        if (state.checked !== checked) {
          return { error: `${ref} was ${stateOf(before)} and is ${stateOf(state)} after clicking it (waited 1s for the page).` };
        }
        return clicked;
      } catch (err) {
        return { error: await contentScriptError(tabId, frameId, err) };
      }
    }

    case "HOVER_REF": {
      if (!tabId) throw new Error("No tabId provided");
      const frameId = getFrameIdForTab(tabId, message);
      try {
        const coords = await sendToContent(tabId, {
          type: "GET_ELEMENT_COORDINATES",
          ref: message.ref,
        }, { frameId });
        if (coords.error) return { error: coords.error };
        await cdp.hover(tabId, coords.x, coords.y);
        return { success: true };
      } catch (err) {
        return { error: await contentScriptError(tabId, frameId, err) };
      }
    }

    case "PING": {
      return { success: true, status: "connected" };
    }

    case "HEALTH_CHECK_URL": {
      if (!message.url) throw new Error("No url provided");
      const timeout = message.timeout || 30000;
      const expect = message.expect || 200;
      const startTime = Date.now();
      const pollInterval = 500;

      let lastError: string | null = null;
      while (Date.now() - startTime < timeout) {
        try {
          const response = await fetch(message.url, { method: "GET" });
          await response.text();
          if (response.status === expect) {
            return { success: true, status: response.status, time: Date.now() - startTime };
          }
          lastError = `Got status ${response.status}`;
        } catch (e) {
          lastError = e instanceof Error ? e.message : String(e);
        }
        await new Promise((r) => setTimeout(r, pollInterval));
      }
      return {
        error: `Timeout waiting for ${message.url} to return ${expect}`,
        lastError,
        time: Date.now() - startTime
      };
    }

    case "SMOKE_TEST": {
      const urls: string[] = message.urls || [];
      const captureScreenshots: boolean = message.savePath !== undefined;
      const failFast: boolean = message.failFast || false;

      if (urls.length === 0) {
        return { error: "No URLs provided for smoke test" };
      }

      const results: Array<{
        url: string;
        status: "pass" | "fail";
        time: number;
        errors: string[];
        screenshotBase64?: string;
        hostname?: string;
      }> = [];

      let pass = 0;
      let fail = 0;

      for (const url of urls) {
        const startTime = Date.now();
        const errors: string[] = [];
        let screenshotBase64: string | undefined;
        let hostname: string | undefined;
        let testTabId: number | undefined;

        try {
          hostname = new URL(url).hostname.replace(/[^a-zA-Z0-9.-]/g, "_");
          const testTab = await chrome.tabs.create({ url, active: false });
          if (!testTab.id) throw new Error("Failed to create tab");
          testTabId = testTab.id;

          try {
            await cdp.enableConsoleTracking(testTabId);
          } catch (e) {}

          await new Promise<void>((resolve) => {
            const onComplete = (details: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
              if (details.tabId === testTabId && details.frameId === 0) {
                chrome.webNavigation.onCompleted.removeListener(onComplete);
                chrome.webNavigation.onErrorOccurred.removeListener(onError);
                resolve();
              }
            };
            const onError = (details: chrome.webNavigation.WebNavigationFramedErrorCallbackDetails) => {
              if (details.tabId === testTabId && details.frameId === 0) {
                chrome.webNavigation.onCompleted.removeListener(onComplete);
                chrome.webNavigation.onErrorOccurred.removeListener(onError);
                errors.push(`Navigation error: ${details.error}`);
                resolve();
              }
            };
            chrome.webNavigation.onCompleted.addListener(onComplete);
            chrome.webNavigation.onErrorOccurred.addListener(onError);
            setTimeout(() => {
              chrome.webNavigation.onCompleted.removeListener(onComplete);
              chrome.webNavigation.onErrorOccurred.removeListener(onError);
              errors.push("Navigation timeout (30s)");
              resolve();
            }, 30000);
          });

          await new Promise(r => setTimeout(r, 2000));

          const consoleMessages = cdp.getConsoleMessages(testTabId, { onlyErrors: true, limit: 50 });
          for (const msg of consoleMessages) {
            errors.push(`[${msg.type}] ${msg.text}`);
          }

          if (captureScreenshots) {
            try {
              const screenshot = await cdp.captureScreenshot(testTabId);
              screenshotBase64 = screenshot.base64;
            } catch (e) {}
          }
        } catch (e) {
          errors.push(e instanceof Error ? e.message : String(e));
        } finally {
          if (testTabId) {
            try { await chrome.tabs.remove(testTabId); } catch {}
          }
        }

        const elapsed = Date.now() - startTime;
        const status = errors.length === 0 ? "pass" : "fail";
        if (status === "pass") pass++;
        else fail++;

        results.push({
          url,
          status,
          time: elapsed,
          errors,
          ...(screenshotBase64 && { screenshotBase64, hostname }),
        });

        if (failFast && status === "fail") {
          break;
        }
      }

      return {
        results,
        summary: { pass, fail, total: results.length },
        savePath: message.savePath,
      };
    }

    case "WAIT_FOR_ELEMENT": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.selector) throw new Error("No selector provided");
      const waitFrameId = getFrameIdForTab(tabId, message);

      try {
        await sendToContent(tabId, { type: "HIDE_FOR_TOOL_USE" }, { frameId: 0 });
      } catch (e) {}
      await new Promise(resolve => setTimeout(resolve, 50));

      try {
        const result = await sendToContent(tabId, {
          type: "WAIT_FOR_ELEMENT",
          selector: message.selector,
          state: message.state || "visible",
          timeout: message.timeout || 20000,
        }, { frameId: waitFrameId });
        return result;
      } catch (err) {
        return {
          error: await contentScriptError(tabId, waitFrameId, err),
          pageContent: "",
          viewport: { width: 0, height: 0 }
        };
      } finally {
        try {
          await sendToContent(tabId, { type: "SHOW_AFTER_TOOL_USE" }, { frameId: 0 });
        } catch (e) {}
      }
    }

    case "WAIT_FOR_URL": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.pattern) throw new Error("No URL pattern provided");

      try {
        await sendToContent(tabId, { type: "HIDE_FOR_TOOL_USE" }, { frameId: 0 });
      } catch (e) {}
      await new Promise(resolve => setTimeout(resolve, 50));

      try {
        const result = await sendToContent(tabId, {
          type: "WAIT_FOR_URL",
          pattern: message.pattern,
          timeout: message.timeout || 20000,
        }, { frameId: 0 });
        return result;
      } catch (err) {
        return {
          error: await contentScriptError(tabId, 0, err),
          pageContent: "",
          viewport: { width: 0, height: 0 }
        };
      } finally {
        try {
          await sendToContent(tabId, { type: "SHOW_AFTER_TOOL_USE" }, { frameId: 0 });
        } catch (e) {}
      }
    }

    case "WAIT_FOR_NETWORK_IDLE": {
      if (!tabId) throw new Error("No tabId provided");

      try {
        await sendToContent(tabId, { type: "HIDE_FOR_TOOL_USE" }, { frameId: 0 });
      } catch (e) {}
      await new Promise(resolve => setTimeout(resolve, 50));

      try {
        const result = await sendToContent(tabId, {
          type: "WAIT_FOR_NETWORK_IDLE",
          timeout: message.timeout || 10000,
        }, { frameId: 0 });
        return result;
      } catch (err) {
        return {
          error: await contentScriptError(tabId, 0, err),
          pageContent: "",
          viewport: { width: 0, height: 0 }
        };
      } finally {
        try {
          await sendToContent(tabId, { type: "SHOW_AFTER_TOOL_USE" }, { frameId: 0 });
        } catch (e) {}
      }
    }

    case "PAGE_READINESS": {
      if (!tabId) throw new Error("No tabId provided");
      return await probeTabReadiness(tabId, readinessExpectationsFrom(message.expect));
    }

    case "WAIT_FOR_READY": {
      if (!tabId) throw new Error("No tabId provided");
      const expect = readinessExpectationsFrom(message.expect);
      const budget = clampReadinessBudget({ timeoutMs: message.timeout, intervalMs: message.interval });
      const accept: ReadinessState[] = parseAcceptStates(message.accept);
      const outcome = await pollReadiness({
        ...budget,
        accept,
        probe: () => probeTabReadiness(tabId, expect),
      });
      const summary = {
        state: outcome.result.state,
        evidence: outcome.result.evidence,
        href: outcome.result.href,
        title: outcome.result.title,
        readyState: outcome.result.readyState,
        tabStatus: outcome.result.tabStatus,
        polls: outcome.polls,
        waited: outcome.waitedMs,
        timeout: budget.timeoutMs,
        interval: budget.intervalMs,
      };
      if (outcome.kind === "settled" || outcome.kind === "accepted") {
        // No `success` key on purpose: formatToolContent renders any
        // {success, readyState} result as a fixed "Page loaded" line.
        return { accepted: outcome.kind === "accepted", ...summary };
      }
      if (outcome.kind === "timeout") {
        throw new BrowserCommandError(
          "page_timeout",
          `Page did not become ready within ${budget.timeoutMs}ms; last state ${describeReadiness(outcome.result)}`,
          { ...summary, tabId },
        );
      }
      throw new BrowserCommandError(
        readinessErrorCode(outcome.result.state) ?? "page_not_ready",
        `Page is not ready: ${describeReadiness(outcome.result)}`,
        { ...summary, tabId },
      );
    }

    case "WAIT_FOR_DOM_STABLE": {
      if (!tabId) throw new Error("No tabId provided");

      try {
        await sendToContent(tabId, { type: "HIDE_FOR_TOOL_USE" }, { frameId: 0 });
      } catch (e) {}
      await new Promise(resolve => setTimeout(resolve, 50));

      try {
        const result = await sendToContent(tabId, {
          type: "WAIT_FOR_DOM_STABLE",
          stable: message.stable || 100,
          timeout: message.timeout || 5000,
        }, { frameId: 0 });
        return result;
      } catch (err) {
        return {
          error: await contentScriptError(tabId, 0, err),
          pageContent: "",
          viewport: { width: 0, height: 0 }
        };
      } finally {
        try {
          await sendToContent(tabId, { type: "SHOW_AFTER_TOOL_USE" }, { frameId: 0 });
        } catch (e) {}
      }
    }

    case "DIALOG_ACCEPT": {
      if (!tabId) throw new Error("No tabId provided");
      const result = await cdp.handleDialog(tabId, true, message.text);
      return result;
    }

    case "DIALOG_DISMISS": {
      if (!tabId) throw new Error("No tabId provided");
      const result = await cdp.handleDialog(tabId, false);
      return result;
    }

    case "DIALOG_INFO": {
      if (!tabId) throw new Error("No tabId provided");
      const dialog = cdp.getDialogInfo(tabId);
      if (!dialog) {
        return { hasDialog: false };
      }
      return {
        hasDialog: true,
        type: dialog.type,
        message: dialog.message,
        defaultPrompt: dialog.defaultPrompt,
      };
    }

    case "EMULATE_NETWORK": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.preset) throw new Error("No preset provided");
      const result = await cdp.emulateNetwork(tabId, message.preset);
      if (!result.success) throw new Error(result.error);
      return { success: true, preset: message.preset };
    }

    case "EMULATE_CPU": {
      if (!tabId) throw new Error("No tabId provided");
      if (message.rate === undefined) throw new Error("No rate provided");
      const result = await cdp.emulateCPU(tabId, message.rate);
      if (!result.success) throw new Error(result.error);
      return { success: true, rate: message.rate };
    }

    case "EMULATE_GEO": {
      if (!tabId) throw new Error("No tabId provided");
      if (message.clear) {
        const result = await cdp.clearGeolocation(tabId);
        if (!result.success) throw new Error(result.error);
        return { success: true, cleared: true };
      }
      if (message.latitude === undefined || message.longitude === undefined) {
        throw new Error("Latitude and longitude required");
      }
      const result = await cdp.emulateGeolocation(tabId, message.latitude, message.longitude, message.accuracy);
      if (!result.success) throw new Error(result.error);
      return { success: true, latitude: message.latitude, longitude: message.longitude };
    }

    case "EMULATE_DEVICE_LIST": {
      // Return list of available devices - handled in CLI
      const devices = [
        "iPhone 12", "iPhone 13", "iPhone 14", "iPhone 14 Pro", "iPhone 14 Pro Max", "iPhone SE",
        "iPad", "iPad Pro", "iPad Mini",
        "Pixel 5", "Pixel 6", "Pixel 7", "Pixel 7 Pro",
        "Galaxy S21", "Galaxy S22", "Galaxy S23", "Galaxy Tab S7",
        "Nest Hub", "Nest Hub Max"
      ];
      return { devices };
    }

    case "EMULATE_DEVICE": {
      if (!tabId) throw new Error("No tabId provided");
      const deviceName = message.device;

      // Handle reset
      if (deviceName.toLowerCase() === "reset") {
        const result = await cdp.clearDeviceEmulation(tabId);
        if (!result.success) throw new Error(result.error);
        return { success: true, message: "Device emulation reset" };
      }

      // Device presets (synced with device-presets.cjs)
      const presets: Record<string, { width: number; height: number; deviceScaleFactor: number; mobile: boolean; touch: boolean; userAgent: string }> = {
        // Apple devices
        "iPhone 12": { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, touch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Mobile/15E148 Safari/604.1" },
        "iPhone 13": { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, touch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.0 Mobile/15E148 Safari/604.1" },
        "iPhone 14": { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, touch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1" },
        "iPhone 14 Pro": { width: 393, height: 852, deviceScaleFactor: 3, mobile: true, touch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1" },
        "iPhone 14 Pro Max": { width: 430, height: 932, deviceScaleFactor: 3, mobile: true, touch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1" },
        "iPhone SE": { width: 375, height: 667, deviceScaleFactor: 2, mobile: true, touch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.0 Mobile/15E148 Safari/604.1" },
        "iPad": { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true, touch: true, userAgent: "Mozilla/5.0 (iPad; CPU OS 14_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Mobile/15E148 Safari/604.1" },
        "iPad Pro": { width: 1024, height: 1366, deviceScaleFactor: 2, mobile: true, touch: true, userAgent: "Mozilla/5.0 (iPad; CPU OS 14_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Mobile/15E148 Safari/604.1" },
        "iPad Mini": { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true, touch: true, userAgent: "Mozilla/5.0 (iPad; CPU OS 14_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Mobile/15E148 Safari/604.1" },
        // Google devices
        "Pixel 5": { width: 393, height: 851, deviceScaleFactor: 2.75, mobile: true, touch: true, userAgent: "Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.91 Mobile Safari/537.36" },
        "Pixel 6": { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true, touch: true, userAgent: "Mozilla/5.0 (Linux; Android 12; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.45 Mobile Safari/537.36" },
        "Pixel 7": { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true, touch: true, userAgent: "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Mobile Safari/537.36" },
        "Pixel 7 Pro": { width: 412, height: 892, deviceScaleFactor: 3.5, mobile: true, touch: true, userAgent: "Mozilla/5.0 (Linux; Android 13; Pixel 7 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Mobile Safari/537.36" },
        // Samsung devices
        "Galaxy S21": { width: 360, height: 800, deviceScaleFactor: 3, mobile: true, touch: true, userAgent: "Mozilla/5.0 (Linux; Android 11; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.210 Mobile Safari/537.36" },
        "Galaxy S22": { width: 360, height: 780, deviceScaleFactor: 3, mobile: true, touch: true, userAgent: "Mozilla/5.0 (Linux; Android 12; SM-S901B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/100.0.4896.127 Mobile Safari/537.36" },
        "Galaxy S23": { width: 360, height: 780, deviceScaleFactor: 3, mobile: true, touch: true, userAgent: "Mozilla/5.0 (Linux; Android 13; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.0.0 Mobile Safari/537.36" },
        "Galaxy Tab S7": { width: 800, height: 1280, deviceScaleFactor: 2, mobile: true, touch: true, userAgent: "Mozilla/5.0 (Linux; Android 10; SM-T870) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.91 Safari/537.36" },
        // Other
        "Nest Hub": { width: 1024, height: 600, deviceScaleFactor: 2, mobile: false, touch: true, userAgent: "Mozilla/5.0 (Linux; Android) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/88.0.4324.109 Safari/537.36 CrKey/1.54.248666" },
        "Nest Hub Max": { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false, touch: true, userAgent: "Mozilla/5.0 (Linux; Android) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/88.0.4324.109 Safari/537.36 CrKey/1.54.248666" },
      };

      // Find matching device (case-insensitive partial match, prefer longest match)
      type DevicePreset = { width: number; height: number; deviceScaleFactor: number; mobile: boolean; touch: boolean; userAgent: string };
      const aliases: Record<string, string> = {
        iphone: "iPhone 14",
        iphone14: "iPhone 14",
        iphone13: "iPhone 13",
        iphone12: "iPhone 12",
        iphonese: "iPhone SE",
        pixel: "Pixel 7",
        pixel7: "Pixel 7",
        pixel6: "Pixel 6",
        galaxy: "Galaxy S23",
        galaxys23: "Galaxy S23",
        ipad: "iPad",
        ipadpro: "iPad Pro",
      };
      let device: DevicePreset | undefined = presets[deviceName];
      if (!device) {
        const lowerName = deviceName.toLowerCase();
        device = presets[aliases[lowerName.replace(/\s+/g, "")]];
      }
      if (!device) {
        const lowerName = deviceName.toLowerCase();
        let bestMatch: { name: string; preset: DevicePreset } | null = null;

        for (const [name, preset] of Object.entries(presets)) {
          const presetLower = name.toLowerCase();
          const presetNoSpaces = presetLower.replace(/\s+/g, "");

          // Check if it's a match
          if (presetLower.includes(lowerName) || lowerName.includes(presetNoSpaces)) {
            // Prefer longer matches (more specific devices)
            if (!bestMatch || name.length > bestMatch.name.length) {
              bestMatch = { name, preset };
            }
          }
        }

        if (bestMatch) {
          device = bestMatch.preset;
        }
      }

      if (!device) {
        throw new Error(`Unknown device: ${deviceName}. Use --list to see available devices.`);
      }

      const result = await cdp.emulateDevice(tabId, device);
      if (!result.success) throw new Error(result.error);
      return { success: true, device: deviceName };
    }

    case "EMULATE_VIEWPORT": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.width && !message.height) {
        throw new Error("--width or --height required");
      }
      const result = await cdp.emulateViewport(tabId, {
        width: message.width,
        height: message.height,
        deviceScaleFactor: message.deviceScaleFactor,
        mobile: message.mobile,
      });
      if (!result.success) throw new Error(result.error);
      return { success: true, width: message.width, height: message.height };
    }

    case "EMULATE_TOUCH": {
      if (!tabId) throw new Error("No tabId provided");
      const result = await cdp.emulateTouch(tabId, message.enabled);
      if (!result.success) throw new Error(result.error);
      return { success: true, enabled: message.enabled };
    }

    case "FORM_FILL": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.data) throw new Error("No data provided");
      const response = await sendToContent(tabId, {
        type: "FORM_FILL",
        data: message.data,
        expectedIdentity: message.expectedIdentity,
      }, { frameId: getFrameIdForTab(tabId, message) });
      return response;
    }

    case "PERF_START": {
      if (!tabId) throw new Error("No tabId provided");
      const result = await cdp.startPerformanceTrace(tabId, message.categories);
      if (!result.success) throw new Error(result.error);
      return { success: true, message: "Performance tracing started" };
    }

    case "PERF_STOP": {
      if (!tabId) throw new Error("No tabId provided");
      const result = await cdp.stopPerformanceTrace(tabId);
      if (!result.success) throw new Error(result.error);
      return { success: true, metrics: result.metrics };
    }

    case "PERF_METRICS": {
      if (!tabId) throw new Error("No tabId provided");
      const result = await cdp.getPerformanceMetrics(tabId);
      if (!result.success) throw new Error(result.error);
      return { success: true, metrics: result.metrics };
    }

    case "UPLOAD_FILE": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.ref) throw new Error("No ref provided");
      if (!message.files || !message.files.length) throw new Error("No files provided");
      const selectorResult = await sendToContent(tabId, {
        type: "GET_FILE_INPUT_SELECTOR",
        ref: message.ref,
      }, { frameId: getFrameIdForTab(tabId, message) });
      if (selectorResult.error) throw new Error(selectorResult.error);
      if (selectorResult.isFileInput === false) {
        await uploadFilesThroughControl(tabId, message.ref, selectorResult.selector, message.files);
        return { success: true, filesSet: message.files.length };
      }
      if (selectorResult.multiple === false && message.files.length > 1) {
        throw new Error(`${message.ref} accepts one file, but ${message.files.length} were given`);
      }
      const setResult = await cdp.setFileInputBySelector(tabId, selectorResult.selector, message.files);
      if (!setResult.success) throw new Error(setResult.error);
      return { success: true, filesSet: message.files.length };
    }

    case "WAIT_FOR_LOAD": {
      if (!tabId) throw new Error("No tabId provided");
      const result = await cdp.waitForLoad(tabId, message.timeout || 30000);
      if (!result.success) throw new Error(result.error);
      return { success: true, readyState: result.readyState };
    }

    case "GET_FRAMES": {
      if (!tabId) throw new Error("No tabId provided");
      const result = await cdp.getFrames(tabId);
      if (!result.success) throw new Error(result.error);
      return { success: true, frames: result.frames };
    }

    case "FRAME_DIAGNOSE": {
      if (!tabId) throw new Error("No tabId provided");
      const extensionFrames = await collectExtensionFrames(tabId);
      const mainExtensionFrame = extensionFrames.find((frame) => frame.parentFrameId === -1);
      let dom = { href: mainExtensionFrame?.url ?? "", title: "", iframes: [] as DomIframeEntry[] };
      let cdpFrames: CdpFrameEntry[] = [];
      let cdpFramesAvailable = true;
      const inventoryWarnings: string[] = [];
      const ownedAttachment = !cdp.isAttached(tabId);
      try {
        if (ownedAttachment) {
          try {
            await cdp.attach(tabId);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            inventoryWarnings.push(`CDP inventories unavailable: ${message}`);
            cdpFramesAvailable = false;
          }
        }
        if (cdp.isAttached(tabId)) {
          try {
            dom = await collectDomIframeInventory(tabId);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            inventoryWarnings.push(`DOM iframe inventory unavailable: ${message}`);
          }
          try {
            const cdpResult = await cdp.getFrames(tabId);
            if (cdpResult.success) {
              cdpFrames = cdpResult.frames ?? [];
            } else {
              inventoryWarnings.push(`CDP frame tree unavailable: ${cdpResult.error}`);
              cdpFramesAvailable = false;
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            inventoryWarnings.push(`CDP frame tree unavailable: ${message}`);
            cdpFramesAvailable = false;
          }
        }
      } finally {
        if (ownedAttachment && cdp.isAttached(tabId)) {
          const detachResult = await cdp.detach(tabId);
          if (!detachResult.success) {
            inventoryWarnings.push(`CDP detach failed: ${detachResult.error}`);
          }
        }
      }
      const diagnosis = buildFrameDiagnosis({
        mainPage: { href: dom.href, title: dom.title },
        domIframes: dom.iframes,
        extensionFrames,
        cdpFrames,
        cdpFramesAvailable,
      });
      diagnosis.warnings.unshift(...inventoryWarnings);
      // No `success` key on purpose: formatToolContent renders {success, frames}
      // as the bare frame list.
      return diagnosis;
    }

    case "FRAME_SWITCH": {
      if (!tabId) throw new Error("No tabId provided");
      const { selector, name, index } = message;

      if (!selector && !name && index === undefined) {
        throw new Error("--selector, --name, or --index required");
      }

      // Get all frames using Chrome's webNavigation API (gives us correct frameIds for messaging)
      const chromeFrames = await chrome.webNavigation.getAllFrames({ tabId });
      if (!chromeFrames || chromeFrames.length === 0) {
        throw new Error("No frames found in tab");
      }

      // Filter to child frames only (frameId !== 0)
      const childFrames = chromeFrames.filter(f => f.frameId !== 0);

      if (childFrames.length === 0) {
        throw new Error("No iframes found on this page");
      }

      let targetFrame: chrome.webNavigation.GetAllFrameResultDetails | null = null;
      if (index !== undefined) {
        if (index < 0 || index >= childFrames.length) {
          throw new Error(`Frame index ${index} out of range. Found ${childFrames.length} frame(s).`);
        }
        targetFrame = childFrames[index];
      } else if (name) {
        // Try to find frame by name using content script in each frame
        for (const frame of childFrames) {
          try {
            const result = await chrome.tabs.sendMessage(tabId, {
              type: "GET_FRAME_NAME",
            }, { frameId: frame.frameId });
            if (result?.name === name) {
              targetFrame = frame;
              break;
            }
          } catch {
            // Frame may not have content script loaded
          }
        }
        if (!targetFrame) {
          throw new Error(`Frame with name "${name}" not found`);
        }
      } else if (selector) {
        // Find frame by selector - ask main frame for iframe element's info
        try {
          const selectorResult = await sendToContent(tabId, {
            type: "GET_FRAME_BY_SELECTOR",
            selector,
          }, { frameId: 0 });

          if (selectorResult?.error) throw new Error(selectorResult.error);

          // Match by URL since that's what we can reliably get
          if (selectorResult?.url) {
            targetFrame = childFrames.find(f => f.url === selectorResult.url) || null;
          }

          // If no URL match and only one child frame, use it
          if (!targetFrame && childFrames.length === 1) {
            targetFrame = childFrames[0];
          }
        } catch (e) {
          throw new Error(`Could not find frame with selector "${selector}"`);
        }
      }

      if (!targetFrame) {
        throw new Error("Frame not found");
      }

      return {
        success: true,
        frameId: targetFrame.frameId,
        url: targetFrame.url,
      };
    }

    case "FRAME_MAIN": {
      if (!tabId) throw new Error("No tabId provided");

      // Clear frame context - go back to main frame (frameId 0)

      return { success: true, message: "Returned to main frame" };
    }

    case "EVALUATE_IN_FRAME": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.frameId) throw new Error("No frameId provided");
      if (!message.code) throw new Error("No code provided");
      const result = await cdp.evaluateInFrame(tabId, message.frameId, message.code);
      if (!result.success) throw new Error(result.error);
      return { value: result.result };
    }

    case "EXECUTE_JAVASCRIPT": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.code) throw new Error("No code provided");

      if (getFrameIdForTab(tabId, message) > 0) {
        return { error: "JavaScript cannot run in a selected frame. Run frame.main first.", errorCode: "UNSUPPORTED_FRAME_EXECUTION" };
      }

      let scriptSent = false;
      try {
        await cdp.evaluateScript(tabId, PI_HELPERS_CODE);

        const body = codeWithExpressionReturn(message.code);
        const expression = `(async () => { 'use strict'; ${body} })()`;

        scriptSent = true;
        let result = await cdp.evaluateScript(tabId, expression);

        // Statement scripts (declarations, loops, explicit `return`) cannot be
        // wrapped as an expression; retry them in statement mode when the
        // expression form failed to parse.
        if (result.exceptionDetails && !(await statementBodyParses(tabId, body))) {
          result = await cdp.evaluateScript(tabId, `(async () => { 'use strict'; ${message.code} })()`);
        }

        if (result.exceptionDetails) {
          const err = result.exceptionDetails.exception?.description ||
                      result.exceptionDetails.text ||
                      "Script execution failed";
          return { error: err };
        }

        const value = result.result?.value;
        const output = value === undefined ? "undefined" : JSON.stringify(value, null, 2);
        return { output: output?.substring(0, message.maxOutput ?? 50000) || "undefined" };
      } catch (err) {
        // Once the debugger has sent the script it may have run, so it never runs a second time.
        if (!scriptSent && (err as BrowserCommandError).details?.reason === "foreign_extension_frame") {
          return await executeJavaScriptInPage(tabId, message.code, message.maxOutput, err as BrowserCommandError);
        }
        if ((err as { code?: string }).code) throw err;
        return { error: err instanceof Error ? err.message : "Script execution failed" };
      }
    }

    case "ANIMATE_AUDIT": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.selector || typeof message.selector !== "string") throw new Error("selector required");

      if (typeof message.durationMs === "boolean") throw new Error("duration must be a number");
      if (typeof message.fps === "boolean") throw new Error("fps must be a number");
      const durationMs = message.durationMs !== undefined ? Number(message.durationMs) : 2000;
      const fps = message.fps !== undefined ? Number(message.fps) : 10;
      if (!Number.isFinite(durationMs) || durationMs < 100 || durationMs > 10000) {
        throw new Error("duration must be between 100 and 10000 ms");
      }
      if (!Number.isFinite(fps) || fps < 1 || fps > 30) {
        throw new Error("fps must be between 1 and 30");
      }

      try {
        const expression = `(async () => {
          const selector = ${JSON.stringify(message.selector)};
          const durationMs = ${Math.round(durationMs)};
          const fps = ${Math.round(fps)};
          const intervalMs = Math.max(1, Math.round(1000 / fps));
          const maxElements = 25;
          const maxSamples = Math.min(Math.floor(durationMs / intervalMs) + 1, 301);
          const startedAt = Date.now();
          const start = performance.now();
          const samples = [];
          const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const sample = () => {
            const now = performance.now();
            const elements = Array.from(document.querySelectorAll(selector)).slice(0, maxElements).map((el, index) => {
              const rect = el.getBoundingClientRect();
              const style = getComputedStyle(el);
              const text = (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
              return {
                selector,
                index,
                rect: {
                  x: Math.round(rect.x * 100) / 100,
                  y: Math.round(rect.y * 100) / 100,
                  width: Math.round(rect.width * 100) / 100,
                  height: Math.round(rect.height * 100) / 100,
                  top: Math.round(rect.top * 100) / 100,
                  right: Math.round(rect.right * 100) / 100,
                  bottom: Math.round(rect.bottom * 100) / 100,
                  left: Math.round(rect.left * 100) / 100,
                },
                opacity: style.opacity,
                transform: style.transform,
                visibility: style.visibility,
                display: style.display,
                text,
              };
            });
            samples.push({ t: Math.round((now - start) * 100) / 100, timestamp: Date.now(), elements });
          };

          for (let i = 0; i < maxSamples; i++) {
            sample();
            const elapsed = performance.now() - start;
            if (elapsed >= durationMs || i === maxSamples - 1) break;
            await wait(Math.max(0, Math.min(intervalMs, durationMs - elapsed)));
          }

          return {
            selector,
            durationMs,
            fps,
            intervalMs,
            maxElementsPerSample: maxElements,
            startedAt,
            endedAt: Date.now(),
            sampleCount: samples.length,
            samples,
          };
        })()`;

        const result = await cdp.evaluateScript(tabId, expression);
        if (result.exceptionDetails) {
          const err = result.exceptionDetails.exception?.description ||
            result.exceptionDetails.text ||
            "Animation audit failed";
          return { error: err };
        }
        return result.result?.value ?? { error: "Animation audit returned no data" };
      } catch (err) {
        if ((err as { code?: string }).code) throw err;
        return { error: err instanceof Error ? err.message : "Animation audit failed" };
      }
    }

    case "PERF_AUDIT": {
      if (!tabId) throw new Error("No tabId provided");
      if (typeof message.durationMs === "boolean") throw new Error("duration must be a number");
      if (message.trigger !== undefined && typeof message.trigger !== "string") {
        throw new Error("trigger must be action:target");
      }
      const durationMs = message.durationMs !== undefined ? Number(message.durationMs) : 3000;
      if (!Number.isFinite(durationMs) || durationMs < 100 || durationMs > 10000) {
        throw new Error("duration must be between 100 and 10000 ms");
      }

      try {
        const expression = `(async () => {
          const durationMs = ${Math.round(durationMs)};
          const trigger = ${JSON.stringify(message.trigger || null)};
          const startedAt = Date.now();
          const startedAtPerformance = performance.now();
          const supportedEntryTypes = typeof PerformanceObserver !== "undefined" && Array.isArray(PerformanceObserver.supportedEntryTypes) ? PerformanceObserver.supportedEntryTypes : [];
          const requestedTypes = ["layout-shift", "long-animation-frame", "event", "longtask", "paint"];
          const observedEntryTypes = [];
          const entries = {
            layoutShifts: [],
            longAnimationFrames: [],
            events: [],
            longTasks: [],
            paints: [],
          };
          const round = (value) => Math.round(value * 100) / 100;
          const auditEndsAtPerformance = startedAtPerformance + durationMs;
          const inAuditWindow = (entry) => entry.startTime >= startedAtPerformance && entry.startTime <= auditEndsAtPerformance;
          const nodeSummary = (node) => {
            if (!node || node.nodeType !== Node.ELEMENT_NODE) return null;
            const el = node;
            return {
              tag: el.tagName?.toLowerCase(),
              id: el.id || undefined,
              className: typeof el.className === "string" ? el.className.slice(0, 120) : undefined,
            };
          };
          const rectSummary = (rect) => rect ? {
            x: round(rect.x),
            y: round(rect.y),
            width: round(rect.width),
            height: round(rect.height),
            top: round(rect.top),
            right: round(rect.right),
            bottom: round(rect.bottom),
            left: round(rect.left),
          } : null;
          const pushEntry = (entry) => {
            if (!inAuditWindow(entry)) return;
            if (entry.entryType === "layout-shift") {
              entries.layoutShifts.push({
                name: entry.name,
                startTime: round(entry.startTime),
                duration: round(entry.duration || 0),
                value: round(entry.value || 0),
                hadRecentInput: Boolean(entry.hadRecentInput),
                sources: Array.from(entry.sources || []).slice(0, 10).map((source) => ({
                  node: nodeSummary(source.node),
                  previousRect: rectSummary(source.previousRect),
                  currentRect: rectSummary(source.currentRect),
                })),
              });
              return;
            }
            if (entry.entryType === "long-animation-frame") {
              entries.longAnimationFrames.push({
                name: entry.name,
                startTime: round(entry.startTime),
                duration: round(entry.duration || 0),
                renderStart: round(entry.renderStart || 0),
                styleAndLayoutStart: round(entry.styleAndLayoutStart || 0),
                blockingDuration: round(entry.blockingDuration || 0),
                firstUIEventTimestamp: round(entry.firstUIEventTimestamp || 0),
                scripts: Array.from(entry.scripts || []).slice(0, 10).map((script) => ({
                  name: script.name,
                  sourceURL: script.sourceURL,
                  sourceFunctionName: script.sourceFunctionName,
                  duration: round(script.duration || 0),
                  invoker: script.invoker,
                  invokerType: script.invokerType,
                })),
              });
              return;
            }
            if (entry.entryType === "event") {
              entries.events.push({
                name: entry.name,
                startTime: round(entry.startTime),
                duration: round(entry.duration || 0),
                processingStart: round(entry.processingStart || 0),
                processingEnd: round(entry.processingEnd || 0),
                interactionId: entry.interactionId || 0,
                cancelable: Boolean(entry.cancelable),
              });
              return;
            }
            if (entry.entryType === "longtask") {
              entries.longTasks.push({
                name: entry.name,
                startTime: round(entry.startTime),
                duration: round(entry.duration || 0),
              });
              return;
            }
            if (entry.entryType === "paint") {
              entries.paints.push({
                name: entry.name,
                startTime: round(entry.startTime),
                duration: round(entry.duration || 0),
              });
            }
          };
          const observers = [];
          for (const type of requestedTypes) {
            if (!supportedEntryTypes.includes(type)) continue;
            try {
              const observer = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) pushEntry(entry);
              });
              const options = type === "event"
                ? { type, buffered: true, durationThreshold: 16 }
                : { type, buffered: true };
              observer.observe(options);
              observers.push(observer);
              observedEntryTypes.push(type);
            } catch {}
          }
          const fireTrigger = () => {
            if (!trigger) return null;
            const separator = trigger.indexOf(":");
            if (separator === -1) throw new Error("trigger must be action:target");
            const action = trigger.slice(0, separator).trim();
            const target = trigger.slice(separator + 1).trim();
            if (!action || !target) throw new Error("trigger must be action:target");
            if (action === "click") {
              const el = document.querySelector(target);
              if (!el) return { action, selector: target, fired: false };
              el.click();
              return { action, selector: target, fired: true };
            }
            if (action === "scroll") {
              if (["up", "down", "left", "right"].includes(target)) {
                const deltas = { up: [0, -500], down: [0, 500], left: [-500, 0], right: [500, 0] };
                const [left, top] = deltas[target];
                window.scrollBy({ left, top, behavior: "instant" });
                return { action, target, fired: true };
              }
              if (target === "top" || target === "bottom") {
                window.scrollTo({ top: target === "top" ? 0 : document.documentElement.scrollHeight, behavior: "instant" });
                return { action, target, fired: true };
              }
              const el = document.querySelector(target);
              if (!el) return { action, selector: target, fired: false };
              el.scrollTop = el.scrollHeight;
              el.dispatchEvent(new Event("scroll", { bubbles: true }));
              return { action, selector: target, fired: true };
            }
            throw new Error("trigger action must be click or scroll");
          };
          const triggerResult = fireTrigger();
          await new Promise((resolve) => setTimeout(resolve, durationMs));
          for (const observer of observers) observer.disconnect();
          const cls = entries.layoutShifts
            .filter((entry) => !entry.hadRecentInput)
            .reduce((sum, entry) => sum + entry.value, 0);
          const maxDuration = (items) => items.reduce((max, entry) => Math.max(max, entry.duration || 0), 0);
          const longTaskTotalDuration = entries.longTasks.reduce((sum, entry) => sum + (entry.duration || 0), 0);

          return {
            durationMs,
            startedAt,
            endedAt: Date.now(),
            elapsedMs: round(performance.now() - startedAtPerformance),
            supportedEntryTypes,
            observedEntryTypes,
            trigger: triggerResult,
            summary: {
              cumulativeLayoutShift: round(cls),
              maxEventDuration: round(maxDuration(entries.events)),
              maxLongAnimationFrame: round(maxDuration(entries.longAnimationFrames)),
              longTaskTotalDuration: round(longTaskTotalDuration),
              counts: {
                layoutShifts: entries.layoutShifts.length,
                longAnimationFrames: entries.longAnimationFrames.length,
                events: entries.events.length,
                longTasks: entries.longTasks.length,
                paints: entries.paints.length,
              },
            },
            entries,
          };
        })()`;

        const result = await cdp.evaluateScript(tabId, expression);
        if (result.exceptionDetails) {
          const err = result.exceptionDetails.exception?.description ||
            result.exceptionDetails.text ||
            "Performance audit failed";
          return { error: err };
        }
        return result.result?.value ?? { error: "Performance audit returned no data" };
      } catch (err) {
        if ((err as { code?: string }).code) throw err;
        return { error: err instanceof Error ? err.message : "Performance audit failed" };
      }
    }

    case "READ_CONSOLE_MESSAGES": {
      if (!tabId) throw new Error("No tabId provided");

      try {
        await cdp.enableConsoleTracking(tabId);
      } catch (e) {}

      const messages = cdp.getConsoleMessages(tabId, {
        onlyErrors: message.onlyErrors,
        pattern: message.pattern,
        limit: message.limit || 100,
      });

      if (message.clear) {
        cdp.clearConsoleMessages(tabId);
      }

      return { messages };
    }

    case "CLEAR_CONSOLE_MESSAGES": {
      if (!tabId) throw new Error("No tabId provided");
      cdp.clearConsoleMessages(tabId);
      return { success: true };
    }

    case "START_NETWORK_CAPTURE": {
      if (!tabId) throw new Error("No tabId provided");
      cdp.clearNetworkRequests(tabId, { restart: true });
      await cdp.enableNetworkTracking(tabId, {
        bodyMode: message.bodyMode || "text",
        perBodyBytes: message.perBodyBytes,
        totalBytes: message.totalBodyBytes,
      });
      return { success: true };
    }

    case "STOP_NETWORK_CAPTURE": {
      if (!tabId) throw new Error("No tabId provided");
      await cdp.disableNetworkTracking(tabId);
      return { success: true };
    }

    case "VIDEO_START": {
      if (!tabId) throw new Error("No tabId provided");
      const recorderId = String(message.recorderId || "");
      if (!recorderId) throw new Error("VIDEO_START requires recorderId");
      if (activeVideoRecorder) throw new Error("A video recording is already active");
      const fps = Number(message.fps);
      if (!Number.isFinite(fps) || fps <= 0 || fps > 60) throw new Error("fps must be a number between 1 and 60");

      const onError = (error: Error) => {
        // Keep the active recorder until native fail-closed cleanup sends
        // VIDEO_STOP, so Page.stopScreencast can still reach Chrome.
        postToNativeHost({
          type: "VIDEO_ERROR",
          recorderId,
          tabId,
          errorCode: (error as Error & { code?: string }).code || "video_screencast_failed",
          error: error.message,
        });
      };
      cdp.subscribeToScreencast(tabId, recorderId, (event) => {
        postToNativeHost({
          type: "VIDEO_FRAME",
          recorderId,
          tabId,
          data: event.data,
          metadata: event.metadata,
          sessionId: event.sessionId,
          receivedAt: Date.now(),
        });
      }, onError);
      activeVideoRecorder = { recorderId, tabId };
      try {
        await cdp.startScreencast(tabId, {
          format: "jpeg",
          quality: Number.isFinite(Number(message.quality)) ? Number(message.quality) : 80,
          everyNthFrame: Number.isFinite(Number(message.everyNthFrame)) ? Number(message.everyNthFrame) : 1,
        });
        if (activeVideoRecorder?.recorderId !== recorderId) throw new Error("Video screencast stopped while starting");
        return { success: true, recording: true, recorderId, tabId, fps };
      } catch (error) {
        if (activeVideoRecorder?.recorderId === recorderId) activeVideoRecorder = null;
        cdp.unsubscribeFromScreencast(tabId, recorderId);
        throw error;
      }
    }

    case "VIDEO_STOP": {
      const recorderId = message.recorderId ? String(message.recorderId) : undefined;
      let active = activeVideoRecorder;
      if (recorderId && active?.recorderId !== recorderId) active = null;
      if (!recorderId && active?.tabId !== tabId) active = null;
      if (!active) return { success: true, stopped: false };
      let stopError: unknown;
      try {
        await cdp.stopScreencast(active.tabId);
      } catch (error) {
        stopError = error;
      } finally {
        if (activeVideoRecorder?.recorderId === active.recorderId) activeVideoRecorder = null;
        cdp.unsubscribeFromScreencast(active.tabId, active.recorderId);
      }
      if (stopError) throw stopError;
      return { success: true, stopped: true, recorderId: active.recorderId, tabId: active.tabId };
    }

    case "GET_PLAYBOOK_RECORD_CONTEXT": {
      if (!tabId) throw new Error("No tabId provided");
      const tab = await chrome.tabs.get(tabId);
      let origin: string | undefined;
      try {
        if (tab.url) {
          const parsed = new URL(tab.url);
          if (parsed.protocol === "http:" || parsed.protocol === "https:") origin = parsed.origin;
        }
      } catch {}
      return { success: true, origin, url: tab.url };
    }

    case "START_PLAYBOOK_WATCH": {
      if (!tabId) throw new Error("No tabId provided");
      await sendToContent(tabId, { type: "PLAYBOOK_WATCH_START", includeInputValues: message.includeInputValues === true }, { frameId: 0 });
      return { success: true };
    }

    case "STOP_PLAYBOOK_WATCH": {
      if (!tabId) throw new Error("No tabId provided");
      await sendToContent(tabId, { type: "PLAYBOOK_WATCH_STOP" }, { frameId: 0 }).catch(() => {});
      return { success: true };
    }

    case "PLAYBOOK_WATCH_EVENT": {
      postToNativeHost({ ...message, tabId: sender.tab?.id, type: "PLAYBOOK_WATCH_EVENT" });
      return { success: true };
    }

    case "READ_NETWORK_REQUESTS": {
      if (!tabId) throw new Error("No tabId provided");
      // Taken before reading turns capture on, so a stopped capture shows as stopped.
      let capture: ReturnType<typeof cdp.getNetworkCaptureStatus> & { refused?: Record<string, unknown> } = cdp.getNetworkCaptureStatus(tabId);

      try {
        if (message.bodyMode !== undefined || message.perBodyBytes !== undefined || message.totalBodyBytes !== undefined) {
          await cdp.enableNetworkTracking(tabId, { bodyMode: message.bodyMode, perBodyBytes: message.perBodyBytes, totalBytes: message.totalBodyBytes });
        } else await cdp.enableNetworkTracking(tabId);
      } catch (e) {
        // Chrome refuses the debugger on this tab now, so capture can't be running: say why.
        const refusal = e as BrowserCommandError;
        if (refusal.code === "restricted_target") capture = { ...capture, refused: { ...refusal.details, code: refusal.code, message: refusal.message } };
      }
      await cdp.drainNetworkEvents(tabId);

      // If full flag is passed, use getNetworkEntries for rich data
      if (message.full) {
        let entries = cdp.getNetworkEntries(tabId, {
          urlPattern: message.urlPattern,
        });

        // Apply filters
        if (message.method) {
          entries = entries.filter(e => e.method === message.method);
        }
        if (message.status) {
          entries = entries.filter(e => e.status === message.status);
        }
        if (message.contentType) {
          entries = entries.filter(e => e.type === message.contentType);
        }

        if (message.clear) {
          cdp.clearNetworkRequests(tabId);
        }

        // Return entries sliced to limit
        const limit = message.limit || 100;
        return {
          entries: entries.slice(0, limit),
          capture,
          format: message.format,
          verbose: message.verbose
        };
      }

      let requests = cdp.getNetworkRequests(tabId, {
        urlPattern: message.urlPattern,
        limit: message.limit || 100,
      });

      // Apply filters
      if (message.method) {
        requests = requests.filter(r => r.method === message.method);
      }
      if (message.status) {
        requests = requests.filter(r => r.status === message.status);
      }
      if (message.contentType) {
        requests = requests.filter(r => r.type === message.contentType);
      }

      if (message.clear) {
        cdp.clearNetworkRequests(tabId);
      }

      return {
        requests,
        capture,
        format: message.format,
        verbose: message.verbose
      };
    }

    case "EXPORT_NETWORK_REQUESTS": {
      if (!tabId) throw new Error("No tabId provided");
      if (message.har && message.jsonl) throw new Error("network export cannot combine HAR and JSONL");
      try {
        if (message.bodyMode !== undefined || message.perBodyBytes !== undefined || message.totalBodyBytes !== undefined) {
          await cdp.enableNetworkTracking(tabId, { bodyMode: message.bodyMode, perBodyBytes: message.perBodyBytes, totalBytes: message.totalBodyBytes });
        } else await cdp.enableNetworkTracking(tabId);
      } catch (e) {}
      await cdp.drainNetworkEvents(tabId);
      const entries = cdp.getNetworkEntries(tabId, {});
      const serializedSize = new TextEncoder().encode(JSON.stringify(entries)).byteLength;
      if (serializedSize > 16 * 1024 * 1024) {
        throw new Error("network export source exceeds the 16 MiB native-message limit");
      }
      return { entries, har: Boolean(message.har), jsonl: Boolean(message.jsonl) };
    }

    case "CLEAR_NETWORK_REQUESTS": {
      if (!tabId) throw new Error("No tabId provided");
      cdp.clearNetworkRequests(tabId);
      return { success: true };
    }

    case "GET_NETWORK_ENTRIES": {
      if (!tabId) throw new Error("No tabId provided");

      try {
        await cdp.enableNetworkTracking(tabId);
      } catch (e) {}
      await cdp.drainNetworkEvents(tabId);

      let entries = cdp.getNetworkEntries(tabId, {
        urlPattern: message.urlPattern,
        includeStatic: !message.excludeStatic,
      });

      // Apply additional filters
      if (message.origin) {
        entries = entries.filter(e => e.origin === message.origin);
      }
      if (message.method) {
        entries = entries.filter(e => e.method === message.method);
      }
      if (message.status) {
        entries = entries.filter(e => e.status === message.status);
      }
      if (message.type) {
        entries = entries.filter(e => e.type === message.type);
      }
      if (message.since) {
        entries = entries.filter(e => e.ts >= message.since);
      }
      if (message.hasBody !== undefined) {
        entries = entries.filter(e => message.hasBody ? (e.responseBodySize && e.responseBodySize > 0) : !e.responseBodySize);
      }
      if (message.last) {
        entries = entries.slice(-message.last);
      }

      if (message.clear) {
        cdp.clearNetworkRequests(tabId);
      }

      return { entries };
    }

    case "GET_NETWORK_ENTRY": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.requestId) throw new Error("No requestId provided");
      await cdp.drainNetworkEvents(tabId);

      // First try direct lookup by CDP requestId
      let entry = cdp.getNetworkEntry(tabId, message.requestId);

      // If not found, try lookup by entry.id (r_xxx format)
      if (!entry) {
        const entries = cdp.getNetworkEntries(tabId, {});
        entry = entries.find(e => e.id === message.requestId) || null;
      }

      // Also try lookup by _requestId for entries that use the generated id
      if (!entry) {
        const entries = cdp.getNetworkEntries(tabId, {});
        entry = entries.find(e => e._requestId === message.requestId) || null;
      }

      if (!entry) {
        return { error: `Entry not found: ${message.requestId}` };
      }
      return { entry };
    }

    case "GET_RESPONSE_BODY": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.requestId) throw new Error("No requestId provided");
      await cdp.drainNetworkEvents(tabId);

      // Accept either the entry id (r_xxx) or the CDP requestId.
      const entry = cdp.getNetworkEntry(tabId, message.requestId)
        || cdp.getNetworkEntries(tabId, { includeStatic: true }).find(e => e.id === message.requestId)
        || null;
      if (typeof entry?.responseBody === "string") {
        return { success: true, body: entry.responseBody, base64Encoded: entry.responseBodyEncoding === "base64" };
      }

      const result = await cdp.getResponseBody(tabId, entry?._requestId || message.requestId);
      if (result.success && typeof result.body === "string") return result;

      // Chrome evicts bodies (e.g. after navigation); explain why surf has none either.
      const capture = entry?.bodyCapture;
      const why: Record<string, string> = {
        "per-body-cap": `it is ${capture?.sizeBytes} bytes, over the ${capture?.limitBytes}-byte per-body cap`,
        "session-cap": `the tab's ${capture?.limitBytes}-byte body budget was used up`,
        "disabled": "body capture was off (--body-mode none)",
        "content-mode": "--body-mode text skips static and binary responses",
        "decode-failed": "its base64 body could not be decoded",
        "unavailable": "Chrome had no body when it finished loading",
        "pending": "it had not finished loading",
      };
      const stored = !entry
        ? "surf has no captured entry with that id"
        : `surf did not store it because ${why[capture?.reason || ""] || capture?.reason || "of an unknown reason"}`;
      return {
        success: false,
        error: `Response body for ${message.requestId} is gone: Chrome no longer has it (${result.error || "no body"}) and ${stored}. `
          + "Raise the cap with `surf network --per-body-bytes <n>` (or --body-mode all) before the request, "
          + "or use `surf network.wait --match <glob>` to read the body as soon as it arrives.",
      };
    }

    case "GET_NETWORK_ORIGINS": {
      if (!tabId) throw new Error("No tabId provided");
      await cdp.drainNetworkEvents(tabId);

      const entries = cdp.getNetworkEntries(tabId, {});
      const origins: Record<string, { count: number; lastSeen: number; size: number }> = {};

      for (const entry of entries) {
        if (!origins[entry.origin]) {
          origins[entry.origin] = { count: 0, lastSeen: 0, size: 0 };
        }
        origins[entry.origin].count++;
        origins[entry.origin].lastSeen = Math.max(origins[entry.origin].lastSeen, entry.ts);
        origins[entry.origin].size += (entry.responseBodySize || 0);
      }

      return { origins };
    }

    case "GET_NETWORK_STATS": {
      if (!tabId) throw new Error("No tabId provided");
      await cdp.drainNetworkEvents(tabId);

      const entries = cdp.getNetworkEntries(tabId, {});
      const origins: Record<string, number> = {};
      const byMethod: Record<string, number> = {};
      const byStatus: Record<string, number> = {};
      let totalSize = 0;
      let oldestEntry = Infinity;
      let newestEntry = 0;

      for (const entry of entries) {
        // Count by origin
        if (!origins[entry.origin]) {
          origins[entry.origin] = 0;
        }
        origins[entry.origin]++;

        // Count by method
        const method = entry.method || 'GET';
        byMethod[method] = (byMethod[method] || 0) + 1;

        // Count by status
        if (entry.status) {
          const statusGroup = `${Math.floor(entry.status / 100)}xx`;
          byStatus[statusGroup] = (byStatus[statusGroup] || 0) + 1;
        }

        // Sum size
        totalSize += (entry.responseBodySize || 0);

        // Track time range
        if (entry.ts < oldestEntry) oldestEntry = entry.ts;
        if (entry.ts > newestEntry) newestEntry = entry.ts;
      }

      return {
        stats: {
          totalRequests: entries.length,
          totalSize,
          uniqueOrigins: Object.keys(origins).length,
          startTime: oldestEntry === Infinity ? null : oldestEntry,
          duration: (newestEntry && oldestEntry !== Infinity) ? newestEntry - oldestEntry : 0,
          byMethod,
          byStatus,
        }
      };
    }

    case "RESIZE_WINDOW": {
      if (!tabId) throw new Error("No tabId provided");
      if (message.width === undefined && message.height === undefined) {
        throw new Error("width or height required");
      }

      const tab = await chrome.tabs.get(tabId);
      if (!tab.windowId) throw new Error("Tab has no window");

      const currentWindow =
        message.width === undefined || message.height === undefined
          ? await chrome.windows.get(tab.windowId)
          : null;
      const width = message.width === undefined ? currentWindow?.width : message.width;
      const height = message.height === undefined ? currentWindow?.height : message.height;
      if (width === undefined || height === undefined) {
        throw new Error("current window size unavailable");
      }

      await chrome.windows.update(tab.windowId, {
        width: Math.floor(width),
        height: Math.floor(height),
      });

      return { success: true, width, height };
    }

    case "TABS_CREATE": {
      const activeTab = tabId ? await chrome.tabs.get(tabId) : null;

      const newTab = await chrome.tabs.create({
        url: message.url || "about:blank",
        active: false,
      });

      if (!newTab.id) throw new Error("Failed to create tab");

      if (activeTab?.groupId && activeTab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
        await chrome.tabs.group({ tabIds: newTab.id, groupId: activeTab.groupId });
      }

      return {
        success: true,
        tabId: newTab.id,
        url: newTab.url || message.url || "about:blank"
      };
    }

    case "UPLOAD_IMAGE": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.screenshotId) throw new Error("screenshotId required");
      if (!message.ref && !message.coordinate) throw new Error("ref or coordinate required");

      const screenshot = getScreenshot(message.screenshotId);
      if (!screenshot) throw new Error(`Screenshot not found: ${message.screenshotId}`);
      const frameId = getFrameIdForTab(tabId, message);

      try {
        const result = await sendToContent(tabId, {
          type: "UPLOAD_IMAGE",
          base64: screenshot.base64,
          ref: message.ref,
          coordinate: message.coordinate,
          filename: message.filename || "screenshot.png",
        }, { frameId });

        return result;
      } catch (err) {
        return { error: await contentScriptError(tabId, frameId, err) };
      }
    }

    case "GET_TABS": {
      const tabs = await chrome.tabs.query({});
      return {
        tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url })),
      };
    }

    case "LIST_TABS": {
      const queryOptions: chrome.tabs.QueryInfo = {};
      // Support filtering by window
      if (message.windowId) {
        queryOptions.windowId = message.windowId;
      }
      const tabs = await chrome.tabs.query(queryOptions);
      return {
        tabs: tabs.map((t) => ({
          id: t.id,
          title: t.title,
          url: t.url,
          active: t.active,
          windowId: t.windowId,
        })),
      };
    }

    case "NEW_TAB": {
      const urls = message.urls || (message.url ? [message.url] : ["about:blank"]);
      const createdTabs = [];
      for (let i = 0; i < urls.length; i++) {
        const createOptions: chrome.tabs.CreateProperties = {
          url: urls[i],
          active: i === 0,
        };
        // Support creating tab in specific window
        if (message.windowId) {
          createOptions.windowId = message.windowId;
        }
        const newTab = await chrome.tabs.create(createOptions);
        if (newTab.id) createdTabs.push({ tabId: newTab.id, url: urls[i] });
      }
      if (createdTabs.length === 1) {
        return { success: true, tabId: createdTabs[0].tabId, url: createdTabs[0].url };
      }
      return { success: true, tabs: createdTabs };
    }

    case "SWITCH_TAB": {
      const targetTabId = message.tabId;
      if (!targetTabId) throw new Error("No tabId provided");
      const tab = (await chrome.tabs.update(targetTabId, { active: true })) as chrome.tabs.Tab;
      if (tab.windowId) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      return { success: true, tabId: targetTabId, url: tab.url, title: tab.title };
    }

    case "CLOSE_TAB": {
      const tabIds = message.tabIds || (message.tabId ? [message.tabId] : []);
      if (tabIds.length === 0) throw new Error("No tabId(s) provided");
      await chrome.tabs.remove(tabIds);
      if (tabIds.length === 1) {
        return { success: true, tabId: tabIds[0] };
      }
      return { success: true, closed: tabIds };
    }

    case "ARCHIVE_PAGE_REQUEST":
      return handleArchivePageRequest(message, sender);

    case "ARCHIVE_LIST_TABS":
      return listArchiveTabs(message);

    case "ARCHIVE_READ_TAB":
      return readArchiveTab(message, sendToContent);

    case "ARCHIVE_CLOSE_TABS":
      return closeArchiveTabs(message);

    case "ARCHIVE_OPEN_TAB":
      return openArchiveTab(message);

    case "ARCHIVE_GROUP_TABS":
      return groupArchiveTabs(message);

    case "TAB_MOVE": {
      const rawTabIds = message.tabIds || (message.tabId ? [message.tabId] : []);
      const tabIds = (Array.isArray(rawTabIds) ? rawTabIds : String(rawTabIds).split(","))
        .map((id) => Number(id));
      if (tabIds.length === 0) throw new Error("No tabId(s) provided");
      if (tabIds.some((id) => !Number.isInteger(id) || id <= 0)) {
        throw new Error("Invalid tabId(s)");
      }

      const windowId = Number(message.windowId);
      if (!Number.isInteger(windowId) || windowId <= 0) {
        throw new Error("No destination windowId provided");
      }

      const index = message.index !== undefined ? Number(message.index) : -1;
      if (!Number.isInteger(index) || index < -1) throw new Error("Invalid tab index");

      const moveProperties = { windowId, index };
      const movedTabs = tabIds.length === 1
        ? await chrome.tabs.move(tabIds[0], moveProperties)
        : await chrome.tabs.move(tabIds, moveProperties);

      return {
        success: true,
        moved: tabIds,
        destinationWindowId: windowId,
        index,
        tabs: Array.isArray(movedTabs) ? movedTabs : [movedTabs],
      };
    }

    case "TABS_REGISTER": {
      let targetTabId = tabId;
      if (!targetTabId) {
        const queryOptions: chrome.tabs.QueryInfo = message.windowId
          ? { active: true, windowId: message.windowId }
          : { active: true, lastFocusedWindow: true };
        const [activeTab] = await chrome.tabs.query(queryOptions);
        if (activeTab && !isRestrictedTabUrl(activeTab.url)) {
          targetTabId = activeTab.id;
        } else {
          throw new Error(
            "Cannot register a restricted browser or extension page. Focus a regular web page, or pass an explicit tabId."
          );
        }
      }
      if (!targetTabId) throw new Error("No active tab found");
      if (!message.name) throw new Error("No name provided");
      tabNameRegistry.set(message.name, targetTabId);
      return { success: true, name: message.name, tabId: targetTabId };
    }

    case "TABS_GET_BY_NAME": {
      if (!message.name) throw new Error("No name provided");
      const registeredTabId = tabNameRegistry.get(message.name);
      if (!registeredTabId) {
        return { error: `No tab registered with name "${message.name}"` };
      }
      try {
        const tab = await chrome.tabs.get(registeredTabId);
        return { tabId: registeredTabId, url: tab.url, title: tab.title };
      } catch (e) {
        tabNameRegistry.delete(message.name);
        return { error: `Tab "${message.name}" no longer exists` };
      }
    }

    case "TABS_LIST_NAMED": {
      const namedTabs: { name: string; tabId: number; url?: string; title?: string }[] = [];
      for (const [name, id] of tabNameRegistry) {
        try {
          const tab = await chrome.tabs.get(id);
          namedTabs.push({ name, tabId: id, url: tab.url, title: tab.title });
        } catch (e) {
          tabNameRegistry.delete(name);
        }
      }
      return { tabs: namedTabs };
    }

    case "TABS_UNREGISTER": {
      if (!message.name) throw new Error("No name provided");
      const deleted = tabNameRegistry.delete(message.name);
      if (!deleted) {
        return { success: false, error: `No tab registered with name "${message.name}"` };
      }
      return { success: true };
    }

    case "GET_AUTH": {
      const { sendToNativeHost } = await import("../native/port-manager");
      try {
        const result = await sendToNativeHost({ type: "GET_AUTH" });
        return result;
      } catch (err) {
        return {
          auth: null,
          hint: "Native host not connected. Make sure surf native host is installed."
        };
      }
    }

    case "NATIVE_API_REQUEST": {
      const { sendToNativeHost } = await import("../native/port-manager");
      try {
        await sendToNativeHost({
          type: "API_REQUEST",
          streamId: message.streamId,
          url: message.url,
          method: message.method,
          headers: message.headers,
          body: message.body,
        });
        return { sent: true };
      } catch (err) {
        return { error: err instanceof Error ? err.message : "Unknown error" };
      }
    }

    case "STREAM_CONSOLE": {
      if (!tabId) throw new Error("No tabId provided");
      const streamId = message.streamId;

      try {
        await cdp.enableConsoleTracking(tabId);
        activeStreamTabs.set(streamId, tabId);

        cdp.subscribeToConsole(tabId, streamId, (event) => {
          postToNativeHost({
            type: "STREAM_EVENT",
            streamId,
            event: {
              type: "console_event",
              level: event.type === "exception" ? "error" : event.type,
              text: event.text,
              timestamp: event.timestamp,
              url: event.url,
              line: event.line,
            },
          });
        });

        return { success: true, streaming: true };
      } catch (err) {
        postToNativeHost({
          type: "STREAM_ERROR",
          streamId,
          error: err instanceof Error ? err.message : "Failed to start console stream",
        });
        return { error: err instanceof Error ? err.message : "Failed to start console stream" };
      }
    }

    case "STREAM_NETWORK": {
      if (!tabId) throw new Error("No tabId provided");
      const streamId = message.streamId;

      try {
        await cdp.enableNetworkTracking(tabId);
        activeStreamTabs.set(streamId, tabId);

        cdp.subscribeToNetwork(tabId, streamId, (event) => {
          postToNativeHost({
            type: "STREAM_EVENT",
            streamId,
            event: {
              type: "network_event",
              method: event.method,
              url: event.url,
              status: event.status,
              duration: event.duration,
              timestamp: event.timestamp,
            },
          });
        });

        return { success: true, streaming: true };
      } catch (err) {
        postToNativeHost({
          type: "STREAM_ERROR",
          streamId,
          error: err instanceof Error ? err.message : "Failed to start network stream",
        });
        return { error: err instanceof Error ? err.message : "Failed to start network stream" };
      }
    }

    case "STREAM_STOP": {
      const streamId = message.streamId;
      const streamTabId = activeStreamTabs.get(streamId);

      if (streamTabId !== undefined) {
        cdp.unsubscribeFromConsole(streamTabId, streamId);
        cdp.unsubscribeFromNetwork(streamTabId, streamId);
        activeStreamTabs.delete(streamId);
      }

      return { success: true };
    }

    case "SEARCH_PAGE": {
      if (!tabId) throw new Error("No tabId provided");
      if (!message.term) throw new Error("Search term required");
      const frameId = getFrameIdForTab(tabId, message);
      try {
        const result = await sendToContent(tabId, {
          type: "SEARCH_PAGE",
          term: message.term,
          caseSensitive: message.caseSensitive || false,
          limit: message.limit || 10,
        }, { frameId });
        return result;
      } catch (err) {
        return { error: await contentScriptError(tabId, frameId, err) };
      }
    }

    case "TAB_GROUP_CREATE": {
      const tabIds: number[] = [...(message.tabIds || [])];
      const name = message.name || "Surf";
      const validColors = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];
      const color = validColors.includes(message.color) ? message.color : "blue";

      if (tabIds.length === 0 && tabId) {
        tabIds.push(tabId);
      }

      if (tabIds.length === 0) throw new Error("No tabs specified");
      const groupTabIds = tabIds.length === 1 ? tabIds[0] : (tabIds as [number, ...number[]]);

      const existingGroups = await chrome.tabGroups.query({ title: name });
      let groupId: number;

      if (existingGroups.length > 0) {
        groupId = existingGroups[0].id;
        await chrome.tabs.group({ tabIds: groupTabIds, groupId });
      } else {
        groupId = await chrome.tabs.group({ tabIds: groupTabIds });
        await chrome.tabGroups.update(groupId, {
          title: name,
          color: color as `${chrome.tabGroups.Color}`,
          collapsed: false,
        });
      }

      return { success: true, groupId, name, tabIds };
    }

    case "TAB_GROUP_REMOVE": {
      const tabIds: number[] = [...(message.tabIds || [])];
      if (tabIds.length === 0 && tabId) {
        tabIds.push(tabId);
      }

      if (tabIds.length === 0) throw new Error("No tabs specified");
      const ungroupTabIds = tabIds.length === 1 ? tabIds[0] : (tabIds as [number, ...number[]]);

      await chrome.tabs.ungroup(ungroupTabIds);
      return { success: true, ungrouped: tabIds };
    }

    case "TAB_GROUPS_LIST": {
      const groups = await chrome.tabGroups.query({});
      const result = [];

      for (const group of groups) {
        const tabs = await chrome.tabs.query({ groupId: group.id });
        result.push({
          id: group.id,
          name: group.title || "(unnamed)",
          color: group.color,
          collapsed: group.collapsed,
          tabs: tabs.map(t => ({ id: t.id, title: t.title, url: t.url })),
        });
      }

      return { groups: result };
    }

    case "CLICK_SELECTOR": {
      if (!tabId) throw new Error("No tabId provided");
      const selector = message.selector;
      const index = message.index || 0;
      const frameId = getFrameIdForTab(tabId, message);

      if (frameId > 0) {
        const [result] = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [frameId] },
          func: (selector: string, index: number) => {
            const elements = document.querySelectorAll(selector);
            if (elements.length === 0) return { error: "No elements match selector" };
            if (index >= elements.length) return { error: `Index ${index} out of range (found ${elements.length} elements)` };

            (elements[index] as HTMLElement).click();
            return { success: true, selector, index, matchCount: elements.length };
          },
          args: [selector, index],
        });
        return result?.result || { error: "Failed to click element" };
      }

      const label = `selector ${JSON.stringify(selector)}${index ? ` (index ${index})` : ""}`;
      let located: any;
      try {
        located = await sendToContent(tabId, { type: "LOCATE_SELECTOR", selector, index }, { frameId: 0 });
      } catch {
        located = undefined;
      }
      // No content script answers on data: and about:blank pages, or in a tab open across an extension reload.
      if (!located) return clickSelectorWithDebugger(tabId, selector, index);
      if (located.error) return { error: located.error };
      try {
        const clicked = await clickRef(tabId, 0, located.ref, "left", undefined, label);
        if (clicked.error) return clicked;
        return { success: true, selector, index, matchCount: located.count, ...(clicked._hint ? { _hint: clicked._hint } : {}) };
      } catch (err) {
        return { error: await contentScriptError(tabId, 0, err) };
      }
    }

    case "COOKIE_LIST": {
      if (!tabId) throw new Error("No tabId provided");
      const tab = await chrome.tabs.get(tabId);
      const url = tab.url;
      if (!url) throw new Error("Tab has no URL");
      const cookies = await chrome.cookies.getAll({ url });
      return { cookies };
    }

    case "COOKIE_GET": {
      if (!tabId) throw new Error("No tabId provided");
      const tab = await chrome.tabs.get(tabId);
      const url = tab.url;
      if (!url) throw new Error("Tab has no URL");
      if (!message.name) throw new Error("Cookie name required");
      const cookie = await chrome.cookies.get({ url, name: message.name });
      if (!cookie) return { error: `Cookie "${message.name}" not found` };
      return { cookie };
    }

    case "COOKIE_SET": {
      if (!tabId) throw new Error("No tabId provided");
      const tab = await chrome.tabs.get(tabId);
      const url = tab.url;
      if (!url) throw new Error("Tab has no URL");
      if (!message.name) throw new Error("Cookie name required");
      if (message.value === undefined) throw new Error("Cookie value required");

      const cookieDetails: chrome.cookies.SetDetails = {
        url,
        name: message.name,
        value: message.value,
      };

      if (message.expires) {
        const expirationDate = new Date(message.expires).getTime() / 1000;
        if (isNaN(expirationDate)) {
          throw new Error(`Invalid expiration date: ${message.expires}`);
        }
        cookieDetails.expirationDate = expirationDate;
      }

      const result = await chrome.cookies.set(cookieDetails);
      return { success: true, cookie: result };
    }

    case "COOKIE_CLEAR": {
      if (!tabId) throw new Error("No tabId provided");
      const tab = await chrome.tabs.get(tabId);
      const url = tab.url;
      if (!url) throw new Error("Tab has no URL");
      if (!message.name) throw new Error("Cookie name required");

      await chrome.cookies.remove({ url, name: message.name });
      return { success: true, cleared: message.name };
    }

    case "COOKIE_CLEAR_ALL": {
      if (!tabId) throw new Error("No tabId provided");
      const tab = await chrome.tabs.get(tabId);
      const url = tab.url;
      if (!url) throw new Error("Tab has no URL");

      const cookies = await chrome.cookies.getAll({ url });
      for (const cookie of cookies) {
        await chrome.cookies.remove({ url, name: cookie.name });
      }
      return { success: true, cleared: cookies.length };
    }

    case "TAB_RELOAD": {
      if (!tabId) throw new Error("No tabId provided");
      await chrome.tabs.reload(tabId, { bypassCache: message.hard || false });
      return { success: true };
    }

    case "ZOOM_GET": {
      if (!tabId) throw new Error("No tabId provided");
      const zoom = await chrome.tabs.getZoom(tabId);
      return { zoom };
    }

    case "ZOOM_SET": {
      if (!tabId) throw new Error("No tabId provided");
      const level = message.level;
      if (level < 0.25 || level > 5) throw new Error("Zoom level must be between 0.25 and 5");
      await chrome.tabs.setZoom(tabId, level);
      return { success: true, zoom: level };
    }

    case "ZOOM_RESET": {
      if (!tabId) throw new Error("No tabId provided");
      await chrome.tabs.setZoom(tabId, 0);
      return { success: true, zoom: 1.0 };
    }

    case "BOOKMARK_ADD": {
      if (!tabId) throw new Error("No tabId provided");
      const tab = await chrome.tabs.get(tabId);
      const createProps: { title: string; url?: string; parentId?: string } = {
        title: tab.title || "Untitled",
        url: tab.url,
      };
      if (message.folder) {
        const search = await chrome.bookmarks.search({ title: message.folder });
        const folder = search.find(b => !b.url);
        if (folder) {
          createProps.parentId = folder.id;
        }
      }
      const bookmark = await chrome.bookmarks.create(createProps);
      return { success: true, bookmark: { id: bookmark.id, title: bookmark.title, url: bookmark.url } };
    }

    case "BOOKMARK_REMOVE": {
      if (!tabId) throw new Error("No tabId provided");
      const tab = await chrome.tabs.get(tabId);
      if (!tab.url) throw new Error("Tab has no URL");
      const bookmarks = await chrome.bookmarks.search({ url: tab.url });
      if (bookmarks.length === 0) throw new Error("No bookmark found for this URL");
      await chrome.bookmarks.remove(bookmarks[0].id);
      return { success: true };
    }

    case "BOOKMARK_LIST": {
      const limit = typeof message.limit === 'number' ? message.limit : 50;
      let bookmarks: chrome.bookmarks.BookmarkTreeNode[] = [];

      if (message.folder) {
        const search = await chrome.bookmarks.search({ title: message.folder });
        const folder = search.find(b => !b.url);
        if (folder) {
          const children = await chrome.bookmarks.getChildren(folder.id);
          bookmarks = children.filter(b => b.url).slice(0, limit);
        }
      } else {
        const recent = await chrome.bookmarks.getRecent(limit);
        bookmarks = recent;
      }

      return {
        bookmarks: bookmarks.map(b => ({
          id: b.id,
          title: b.title,
          url: b.url,
          dateAdded: b.dateAdded
        }))
      };
    }

    case "HISTORY_LIST": {
      const limit = typeof message.limit === 'number' ? message.limit : 20;
      const items = await chrome.history.search({
        text: "",
        maxResults: limit,
        startTime: 0
      });
      return {
        history: items.map(h => ({
          url: h.url,
          title: h.title,
          lastVisitTime: h.lastVisitTime,
          visitCount: h.visitCount
        }))
      };
    }

    case "HISTORY_SEARCH": {
      const query = message.query;
      const limit = typeof message.limit === 'number' ? message.limit : 20;
      const items = await chrome.history.search({
        text: query,
        maxResults: limit,
        startTime: 0
      });
      return {
        history: items.map(h => ({
          url: h.url,
          title: h.title,
          lastVisitTime: h.lastVisitTime,
          visitCount: h.visitCount
        }))
      };
    }

    // surf use's direct step: the browser's cookies and user agent for one request URL, for the
    // native host only (a content script's message has a sender tab).
    case "GET_DIRECT_REQUEST_CONTEXT": {
      if (sender.tab) throw new Error("GET_DIRECT_REQUEST_CONTEXT is only for the native host");
      const url = typeof message.url === "string" ? message.url : "";
      if (!/^https?:\/\//i.test(url)) throw new Error("GET_DIRECT_REQUEST_CONTEXT needs an http or https URL");
      // An incognito tab keeps its own cookies, which this read would miss; its tab sends the request.
      if (typeof message.sourceTabId === "number" && (await chrome.tabs.get(message.sourceTabId)).incognito) {
        throw new BrowserCommandError("tab_only", "the session's tab is incognito, so the tab sends this request");
      }
      const bound = await deviceBoundSite(url);
      if (bound) throw new BrowserCommandError("tab_only", `${bound} binds its sign-in to this device, so the tab sends this request`);
      const cookies = await chrome.cookies.getAll({ url });
      return { cookies: cookies.map(({ name, value }) => ({ name, value })), userAgent: navigator.userAgent };
    }

    case "GET_CHATGPT_COOKIES": {
      const cookies = await chrome.cookies.getAll({ domain: ".chatgpt.com" });
      const openaiCookies = await chrome.cookies.getAll({ domain: ".openai.com" });
      return { cookies: [...cookies, ...openaiCookies] };
    }

    case "CHATGPT_NEW_TAB": {
      const tab = await chrome.tabs.create({
        url: "https://chatgpt.com/",
        active: true,
      });
      if (!tab.id) throw new Error("Failed to create tab");
      const currentTab = await chrome.tabs.get(tab.id);
      if (currentTab.status !== "complete") {
        await new Promise<void>((resolve) => {
          const listener = (tabId: number, info: chrome.tabs.OnUpdatedInfo) => {
            if (tabId === tab.id && info.status === "complete") {
              chrome.tabs.onUpdated.removeListener(listener);
              resolve();
            }
          };
          chrome.tabs.onUpdated.addListener(listener);
          setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(listener);
            resolve();
          }, 30000);
        });
      }
      await cdp.attach(tab.id);
      // Wait for JS runtime to be ready after CDP attach
      await waitForRuntimeReady(tab.id, 10000);
      return { tabId: tab.id };
    }

    case "CHATGPT_CLOSE_TAB": {
      const chatTabId = message.tabId;
      if (chatTabId) {
        try {
          await cdp.detach(chatTabId);
        } catch {}
        try {
          await chrome.tabs.remove(chatTabId);
        } catch {}
      }
      return { success: true };
    }

    case "CHATGPT_CDP_COMMAND": {
      const { method, params } = message;
      const result = await cdp.sendCommand(message.tabId, method, params || {});
      return result;
    }

    case "CHATGPT_EVALUATE": {
      const result = await cdp.evaluateScript(message.tabId, message.expression);
      return result;
    }

    case "PERPLEXITY_NEW_TAB": {
      const tab = await chrome.tabs.create({
        url: "https://www.perplexity.ai/",
        active: true,
      });
      if (!tab.id) throw new Error("Failed to create tab");
      const currentTab = await chrome.tabs.get(tab.id);
      if (currentTab.status !== "complete") {
        await new Promise<void>((resolve) => {
          const listener = (tabId: number, info: chrome.tabs.OnUpdatedInfo) => {
            if (tabId === tab.id && info.status === "complete") {
              chrome.tabs.onUpdated.removeListener(listener);
              resolve();
            }
          };
          chrome.tabs.onUpdated.addListener(listener);
          setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(listener);
            resolve();
          }, 30000);
        });
      }
      await cdp.attach(tab.id);
      // Wait for JS runtime to be ready after CDP attach
      await waitForRuntimeReady(tab.id, 10000);
      return { tabId: tab.id };
    }

    case "PERPLEXITY_CLOSE_TAB": {
      const pplxTabId = message.tabId;
      if (pplxTabId) {
        try {
          await cdp.detach(pplxTabId);
        } catch {}
        try {
          await chrome.tabs.remove(pplxTabId);
        } catch {}
      }
      return { success: true };
    }

    case "PERPLEXITY_CDP_COMMAND": {
      const { method, params } = message;
      const result = await cdp.sendCommand(message.tabId, method, params || {});
      return result;
    }

    case "PERPLEXITY_EVALUATE": {
      const result = await cdp.evaluateScript(message.tabId, message.expression);
      return result;
    }

    case "GET_TWITTER_COOKIES": {
      // Grok requires X.com cookies for authentication
      const domains = [".x.com", ".twitter.com", "x.com", "twitter.com"];
      const allCookies: chrome.cookies.Cookie[] = [];

      for (const domain of domains) {
        try {
          const cookies = await chrome.cookies.getAll({ domain });
          allCookies.push(...cookies);
        } catch {}
      }

      // Also try by URL
      const urls = ["https://x.com", "https://twitter.com"];
      for (const url of urls) {
        try {
          const cookies = await chrome.cookies.getAll({ url });
          allCookies.push(...cookies);
        } catch {}
      }

      // Dedupe by name
      const seen = new Map<string, chrome.cookies.Cookie>();
      for (const cookie of allCookies) {
        const existing = seen.get(cookie.name);
        if (!existing || cookie.domain?.includes("x.com")) {
          seen.set(cookie.name, cookie);
        }
      }

      return { cookies: Array.from(seen.values()) };
    }

    case "GROK_NEW_TAB": {
      const tab = await chrome.tabs.create({
        url: "https://x.com/i/grok",
        active: true,
      });
      if (!tab.id) throw new Error("Failed to create tab");
      const currentTab = await chrome.tabs.get(tab.id);
      if (currentTab.status !== "complete") {
        await new Promise<void>((resolve) => {
          const listener = (tabId: number, info: chrome.tabs.OnUpdatedInfo) => {
            if (tabId === tab.id && info.status === "complete") {
              chrome.tabs.onUpdated.removeListener(listener);
              resolve();
            }
          };
          chrome.tabs.onUpdated.addListener(listener);
          setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(listener);
            resolve();
          }, 30000);
        });
      }
      await cdp.attach(tab.id);
      // Wait for JS runtime to be ready after CDP attach
      await waitForRuntimeReady(tab.id, 10000);
      return { tabId: tab.id };
    }

    case "GROK_CLOSE_TAB": {
      const grokTabId = message.tabId;
      if (grokTabId) {
        try {
          await cdp.detach(grokTabId);
        } catch {}
        try {
          await chrome.tabs.remove(grokTabId);
        } catch {}
      }
      return { success: true };
    }

    case "GROK_CDP_COMMAND": {
      const { method, params } = message;
      const result = await cdp.sendCommand(message.tabId, method, params || {});
      return result;
    }

    case "GROK_EVALUATE": {
      const result = await cdp.evaluateScript(message.tabId, message.expression);
      return result;
    }

    case "GEMINI_NEW_TAB": {
      const tab = await chrome.tabs.create({
        url: "https://gemini.google.com/app",
        active: true,
      });
      if (!tab.id) throw new Error("Failed to create tab");
      return { tabId: tab.id };
    }

    case "GEMINI_CLOSE_TAB": {
      const geminiTabId = message.tabId;
      if (geminiTabId) {
        try {
          await cdp.detach(geminiTabId);
        } catch {}
        try {
          await chrome.tabs.remove(geminiTabId);
        } catch {}
      }
      return { success: true };
    }

    case "AI_UPLOAD_FILE_TO_TAB":
    case "UPLOAD_FILE_TO_TAB": {
      const { tabId: uploadTabId, filePaths } = message;
      const provider = message.type === "UPLOAD_FILE_TO_TAB" ? "gemini" : message.provider;
      if (!uploadTabId || !filePaths?.length) {
        throw new Error(`${message.type} requires tabId and filePaths`);
      }
      if (provider !== "gemini" && provider !== "chatgpt") {
        throw new Error(`Unsupported upload provider: ${provider}`);
      }
      return uploadFilesToProviderTab(provider, uploadTabId, filePaths);
    }

    case "GEMINI_FETCH_URL": {
      const imageUrl = message.url;
      if (!imageUrl) throw new Error("No URL provided");
      const resp = await fetch(imageUrl, { credentials: "include" });
      if (!resp.ok) throw new Error(`Fetch failed: ${resp.status}`);
      const blob = await resp.blob();
      const reader = new FileReader();
      const b64: string = await new Promise((resolve, reject) => {
        reader.onload = () => resolve((reader.result as string).split(",")[1]);
        reader.onerror = () => reject(new Error("FileReader failed"));
        reader.readAsDataURL(blob);
      });
      return { b64, size: blob.size, type: blob.type };
    }

    case "AISTUDIO_NEW_TAB": {
      const url = message.url || "https://aistudio.google.com/prompts/new_chat";
      const tab = await chrome.tabs.create({ url, active: true });
      if (!tab.id) throw new Error("Failed to create tab");
      const currentTab = await chrome.tabs.get(tab.id);
      if (currentTab.status !== "complete") {
        await new Promise<void>((resolve) => {
          const listener = (tabId: number, info: chrome.tabs.OnUpdatedInfo) => {
            if (tabId === tab.id && info.status === "complete") {
              chrome.tabs.onUpdated.removeListener(listener);
              resolve();
            }
          };
          chrome.tabs.onUpdated.addListener(listener);
          setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(listener);
            resolve();
          }, 30000);
        });
      }
      await cdp.attach(tab.id);
      await waitForRuntimeReady(tab.id, 10000);
      return { tabId: tab.id };
    }

    case "AISTUDIO_CLOSE_TAB": {
      const aiStudioTabId = message.tabId;
      if (aiStudioTabId) {
        try { await cdp.detach(aiStudioTabId); } catch {}
        try { await chrome.tabs.remove(aiStudioTabId); } catch {}
      }
      return { success: true };
    }

    case "AISTUDIO_CDP_COMMAND": {
      const { method, params } = message;
      return await cdp.sendCommand(message.tabId, method, params || {});
    }

    case "AISTUDIO_EVALUATE": {
      return await cdp.evaluateScript(message.tabId, message.expression);
    }

    case "DOWNLOADS_SEARCH": {
      const results = await chrome.downloads.search(message.searchParams || {});
      return {
        downloads: results.map(d => ({
          id: d.id,
          filename: d.filename,
          state: d.state,
          error: d.error,
        }))
      };
    }

    case "GET_GOOGLE_COOKIES": {
      // Gemini requires cookies from multiple Google domains
      const domains = [".google.com", ".gemini.google.com", "accounts.google.com", "www.google.com"];
      const allCookies: chrome.cookies.Cookie[] = [];

      for (const domain of domains) {
        try {
          const cookies = await chrome.cookies.getAll({ domain });
          allCookies.push(...cookies);
        } catch {}
      }

      // Also try by URL for better coverage
      const urls = ["https://gemini.google.com", "https://aistudio.google.com", "https://accounts.google.com", "https://www.google.com"];
      for (const url of urls) {
        try {
          const cookies = await chrome.cookies.getAll({ url });
          allCookies.push(...cookies);
        } catch {}
      }

      // Dedupe by name, preferring google.com domain with root path
      const seen = new Map<string, chrome.cookies.Cookie>();
      for (const cookie of allCookies) {
        const existing = seen.get(cookie.name);
        if (!existing ||
            (cookie.domain === ".google.com" && cookie.path === "/") ||
            (!existing.domain?.includes("google.com") && cookie.domain?.includes("google.com"))) {
          seen.set(cookie.name, cookie);
        }
      }

      return { cookies: Array.from(seen.values()) };
    }

    case "WINDOW_NEW": {
      // Default to a usable blank page if no URL provided
      const url = message.url || 'data:text/html,<html><head><title>Surf Agent</title></head><body style="font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:%23666"><div style="text-align:center"><h2>Agent Window</h2><p>Ready for automation</p></div></body></html>';

      const createOptions: chrome.windows.CreateData = {
        focused: message.focused !== false,
        type: "normal",
        url,
      };

      if (message.width && message.height) {
        createOptions.width = message.width;
        createOptions.height = message.height;
      }

      if (message.incognito) {
        createOptions.incognito = true;
      }

      const window = (await chrome.windows.create(createOptions)) as chrome.windows.Window;

      if (!window.id) throw new Error("Failed to create window");

      // Get the tab that was created with the window
      const tabs = await chrome.tabs.query({ windowId: window.id });
      const firstTab = tabs[0];

      // Wait for tab to be ready
      if (firstTab?.id) {
        await new Promise(r => setTimeout(r, 150));
      }

      return {
        success: true,
        windowId: window.id,
        tabId: firstTab?.id,
        hint: `Use --window-id ${window.id} to target this window`,
      };
    }

    case "WINDOW_LIST": {
      const windows = await chrome.windows.getAll({ populate: true });

      return {
        windows: windows.map(w => ({
          id: w.id,
          focused: w.focused,
          type: w.type,
          state: w.state,
          width: w.width,
          height: w.height,
          tabCount: w.tabs?.length || 0,
          tabs: message.includeTabs ? w.tabs?.map(t => ({
            id: t.id,
            title: t.title,
            url: t.url,
            active: t.active,
          })) : undefined,
        }))
      };
    }

    case "WINDOW_FOCUS": {
      if (!message.windowId) throw new Error("No windowId provided");

      await chrome.windows.update(message.windowId, { focused: true });
      return { success: true, windowId: message.windowId };
    }

    case "WINDOW_CLOSE": {
      if (!message.windowId) throw new Error("No windowId provided");

      await chrome.windows.remove(message.windowId);
      return { success: true, windowId: message.windowId };
    }

    case "WINDOW_RESIZE": {
      if (!message.windowId) throw new Error("No windowId provided");

      const updateInfo: chrome.windows.UpdateInfo = {};
      if (message.width) updateInfo.width = message.width;
      if (message.height) updateInfo.height = message.height;
      if (message.left !== undefined) updateInfo.left = message.left;
      if (message.top !== undefined) updateInfo.top = message.top;
      if (message.state) updateInfo.state = message.state as `${chrome.windows.WindowState}`;

      const window = (await chrome.windows.update(message.windowId, updateInfo)) as chrome.windows.Window;
      return {
        success: true,
        windowId: message.windowId,
        width: window.width,
        height: window.height,
      };
    }

    case "RELOAD_EXTENSION": {
      // From `surf update`: load the updated dist/ from disk, which also restarts the native
      // host. The delay lets this reply reach the host first.
      setTimeout(() => chrome.runtime.reload(), 100);
      return { success: true };
    }

    default:
      throw new Error(`Unknown message type: ${message.type}`);
  }
}

chrome.action.onClicked.addListener((tab) => {
  saveFromIcon(tab).catch((error) => debugLog("Saving from the toolbar icon failed:", error));
});

chrome.runtime.onInstalled.addListener((details) => {
  debugLog("Extension installed/updated:", details.reason);
});

const COMMANDS_WITHOUT_TAB = new Set([
  "LIST_TABS", "NEW_TAB", "CLOSE_TAB", "TAB_MOVE", "SWITCH_TAB",
  "TABS_REGISTER", "TABS_UNREGISTER", "TABS_LIST_NAMED", "TABS_GET_BY_NAME",
  "TAB_GROUPS_LIST", "HISTORY_LIST", "HISTORY_SEARCH", "BOOKMARK_LIST",
  "ARCHIVE_LIST_TABS", "ARCHIVE_READ_TAB", "ARCHIVE_CLOSE_TABS", "ARCHIVE_OPEN_TAB", "ARCHIVE_GROUP_TABS",
  "DIALOG_DISMISS", "DIALOG_ACCEPT", "DIALOG_INFO",
  "CHATGPT_NEW_TAB", "CHATGPT_CLOSE_TAB", "CHATGPT_EVALUATE", "CHATGPT_CDP_COMMAND",
  "GET_CHATGPT_COOKIES", "GET_GOOGLE_COOKIES", "GET_TWITTER_COOKIES", "GET_DIRECT_REQUEST_CONTEXT",
  "PERPLEXITY_NEW_TAB", "PERPLEXITY_CLOSE_TAB", "PERPLEXITY_EVALUATE", "PERPLEXITY_CDP_COMMAND",
  "GROK_NEW_TAB", "GROK_CLOSE_TAB", "GROK_EVALUATE", "GROK_CDP_COMMAND",
  "GEMINI_NEW_TAB", "GEMINI_CLOSE_TAB", "GEMINI_FETCH_URL", "AI_UPLOAD_FILE_TO_TAB", "UPLOAD_FILE_TO_TAB",
  "AISTUDIO_NEW_TAB", "AISTUDIO_CLOSE_TAB", "AISTUDIO_EVALUATE", "AISTUDIO_CDP_COMMAND",
  "DOWNLOADS_SEARCH",
  "WINDOW_NEW", "WINDOW_LIST", "WINDOW_FOCUS", "WINDOW_CLOSE", "WINDOW_RESIZE",
  "TARGET_INSPECT", "TARGET_RESOLVE", "SESSION_CREATE_TARGET", "SESSION_CLOSE_TARGET",
  "EMULATE_DEVICE_LIST", "RELOAD_EXTENSION"
]);

// tab.group and tab.ungroup act on the current tab only when they name none.
function needsNoTab(msg: any): boolean {
  if (msg.type === "TAB_GROUP_CREATE" || msg.type === "TAB_GROUP_REMOVE") return msg.tabIds?.length > 0;
  return COMMANDS_WITHOUT_TAB.has(msg.type);
}

const PAGE_CHANGES_BEGIN_TIMEOUT_MS = 2000;
const PAGE_CHANGES_END_GRACE_MS = 5000;
const TIMED_OUT = Symbol("timed out");
const FAILED = Symbol("failed");

function answerWithin<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT | typeof FAILED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race<T | typeof TIMED_OUT | typeof FAILED>([
    promise.catch(() => FAILED),
    new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Page changes never fail or hold up the action. A frame that is blocked (a JS dialog) or has
// no content script gets no report; a document replaced during the action becomes `navigated`.
// Every BEGIN that succeeded gets an END, even a late one, so the page watcher is released.
async function runWithPageChanges(tabId: number, msg: any, run: () => Promise<any>): Promise<any> {
  if (cdp.getDialogInfo(tabId)) return run();
  const frameId = getFrameIdForTab(tabId, msg);
  const capMs: number = msg.pageChanges.settleMs;
  const token = crypto.randomUUID();
  const send = (message: object) => sendToContent(tabId, message, { frameId });
  const release = () => send({ type: "END_PAGE_CHANGES", token, capMs: 0 }).catch(() => {});
  const beginRequest = send({ type: "BEGIN_PAGE_CHANGES", token });
  const begin = await answerWithin(beginRequest, PAGE_CHANGES_BEGIN_TIMEOUT_MS);
  if (begin === TIMED_OUT) beginRequest.then((late) => late?.ok && release()).catch(() => {});
  if (!begin?.ok) return run();

  let result: any;
  try {
    result = await run();
  } catch (error) {
    release();
    throw error;
  }
  if (result?.error || cdp.getDialogInfo(tabId)) {
    release();
    return result;
  }
  // A dialog the page opens while it settles blocks it too, so it ends the wait.
  return { ...result, ...(await returnOnNativeDialog(tabId, false, () => endPageChanges(tabId, frameId, token, begin.url, capMs))) };
}

// What the page changed since BEGIN, once it settles, as `{ pageChanges }`; {} without a report.
async function endPageChanges(tabId: number, frameId: number, token: string, from: string, capMs: number): Promise<{ pageChanges?: PageChanges }> {
  // The settle wait, like the page's, counts from the end of the action.
  const endedAt = Date.now();
  const remainingMs = () => Math.max(0, endedAt + capMs - Date.now());
  const end = await answerWithin(
    sendToContent(tabId, { type: "END_PAGE_CHANGES", token, capMs }, { frameId }),
    remainingMs() + PAGE_CHANGES_END_GRACE_MS,
  );
  if (end === TIMED_OUT) return {};
  if (end !== FAILED && end?.error !== "unknown_token") return end?.settle ? { pageChanges: end } : {};

  try {
    let to: string;
    let title = "";
    let loaded = true;
    if (frameId === 0) {
      loaded = (await cdp.waitForLoad(tabId, remainingMs())).success;
      const tab = await chrome.tabs.get(tabId);
      to = tab.url ?? "";
      title = tab.title ?? "";
    } else {
      const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
      if (!frame) return {};
      to = frame.url;
    }
    const pageChanges: PageChanges = {
      settle: { state: loaded ? "settled" : "unsettled", ms: Date.now() - endedAt },
      navigated: { from, to, title },
      changes: [],
      text: [],
      omitted: 0,
    };
    return { pageChanges };
  } catch {
    return {};
  }
}

// A native alert/confirm/prompt blocks the page, so the action that opened it (a CDP input
// event, a content-script click, a script) gets no answer until the dialog closes. Answer as
// soon as one opens so the caller can handle it with dialog.accept or dialog.dismiss; the
// blocked action finishes on its own once the dialog is closed. Dialogs are reported only on
// an attached tab, so actions attach first.
async function returnOnNativeDialog(tabId: number, attachFirst: boolean, run: () => Promise<any>): Promise<any> {
  if (attachFirst) await cdp.attachForDialogs(tabId);
  let unsubscribe = () => {};
  const opened = new Promise<PendingDialog>((resolve) => { unsubscribe = cdp.onDialogOpening(tabId, resolve); });
  const action = run();
  try {
    const outcome = await Promise.race([
      action.then((result) => ({ result })),
      opened.then((dialog) => ({ dialog })),
    ]);
    if ("result" in outcome) return outcome.result;
    const { type, message, defaultPrompt } = outcome.dialog;
    return { success: true, nativeDialog: { type, message, ...(type === "prompt" ? { defaultPrompt } : {}) } };
  } finally {
    unsubscribe();
  }
}

initNativeMessaging(async (msg) => {
  let tabId = msg.tabId;
  const windowId = msg.windowId;
  const isDialogCommand = msg.type?.startsWith("DIALOG_");
  const needsTab = !needsNoTab(msg);
  let autoCreatedTab = false;

  if (tabId && !isDialogCommand && needsTab) {
    try {
      await chrome.tabs.get(tabId);
    } catch {
      throw new BrowserCommandError("tab_gone", `Tab ${tabId} no longer exists`, { tabId });
    }
  } else if (!tabId && needsTab) {
    if (msg.strictTarget) {
      throw new BrowserCommandError("target_required", "Strict browser command requires an explicit tab binding");
    }
    const resolved = await resolveDefaultTarget(windowId, true);
    tabId = resolved.tab.id;
    autoCreatedTab = resolved.autoCreated;
  }

  if (tabId && msg.frameId !== undefined) await validateRequestedFrame(tabId, msg.frameId);
  // A dialog blocks attaching, so dialog commands skip this.
  if (tabId && !isDialogCommand) await cdp.resumeNetworkCapture(tabId);
  const handle = () => handleMessage({ ...msg, tabId }, {} as chrome.runtime.MessageSender);
  const runAction = tabId && !isDialogCommand
    ? () => returnOnNativeDialog(tabId, msg.watchDialogs === true, handle)
    : handle;
  const result = tabId && msg.pageChanges ? await runWithPageChanges(tabId, msg, runAction) : await runAction();
  const hints: string[] = result?._hint ? [result._hint] : [];
  if (autoCreatedTab) {
    hints.push(`Auto-created tab in window ${windowId} (no usable tabs existed). Navigate to your target URL.`);
  }
  let resolvedWindowId: number | undefined;
  if (tabId) {
    try { resolvedWindowId = (await chrome.tabs.get(tabId)).windowId; } catch {}
  }

  return {
    ...result,
    _resolvedTabId: tabId,
    _resolvedWindowId: resolvedWindowId,
    _hint: hints.length > 0 ? hints.join(" ") : undefined,
  };
}, cleanupActiveVideoRecorder);
