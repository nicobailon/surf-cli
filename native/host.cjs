#!/usr/bin/env node
const LAUNCH_PROBE_ARGUMENT = "--surf-native-host-launch-probe";
const LAUNCH_PROBE_MARKER = "SURF_NATIVE_HOST_LAUNCH_PROBE_OK";

if (process.argv.length === 3 && process.argv[2] === LAUNCH_PROBE_ARGUMENT) {
  process.stdout.write(`${LAUNCH_PROBE_MARKER}\n`);
  process.exit(0);
}
if (process.argv.length === 3 && process.argv[2] === `${LAUNCH_PROBE_ARGUMENT}-distro`) {
  process.stdout.write(`${LAUNCH_PROBE_MARKER}:${JSON.stringify(process.env.WSL_DISTRO_NAME || null)}\n`);
  process.exit(0);
}

const net = require("net");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { AsyncLocalStorage } = require("async_hooks");
const requestStorage = new AsyncLocalStorage();
const https = require("https");
const { execSync } = require("child_process");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const chatgptClient = require("./chatgpt-client.cjs");
const geminiClient = require("./gemini-client.cjs");
const perplexityClient = require("./perplexity-client.cjs");
const grokClient = require("./grok-client.cjs");
const kimiClient = require("./kimi-client.cjs");
const aistudioClient = require("./aistudio-client.cjs");
const aistudioBuild = require("./aistudio-build.cjs");
const { mapToolToMessage, mapComputerAction, formatToolContent, formatToolError, buildProviderUploadMessage, applySemanticExpectedIdentity, truncatePageText } = require("./host-helpers.cjs");
const { createOracleHost } = require("./oracle-host.cjs");

const IS_WIN = process.platform === "win32";
const { SOCKET_PATH, SURF_TMP } = require("./socket-path.cjs");
const { createHostLog } = require("./host-log.cjs");
const { takeFrames } = require("./stdin-frames.cjs");
const { parseListenEndpoint } = require("./listener.cjs");
const { getStateDir } = require("./remote-auth.cjs");
const { createFrameParser, createServerAuthSession, createSocketWriter, findClient, writeFrame, MAX_FRAME_BYTES } = require("./remote-transport.cjs");
const { HostSessionManager, resolveRequestDeadlineMs } = require("./host-sessions.cjs");
const { abortError, abortableDelay, throwIfAborted } = require("./abort.cjs");
const { BoundedAiQueue } = require("./ai-queue.cjs");
const { RequestPendingMap } = require("./request-pending.cjs");
const { PAGE_CHANGES_TOOLS, cleanupFilePaths, createStagingDirectory, createTransferState, materializeRemoteTool, rewriteTransferPaths, streamFileDownload, transferError } = require("./file-transfer.cjs");
const { writeNetworkExport } = require("./network-export.cjs");
const networkStore = require("./network-store.cjs");
const { redactUrlSecrets } = require("./redaction.cjs");
const { appendActivity, journalCommand } = require("./activity-journal.cjs");
const { createArchive } = require("./archive.cjs");
const { reserveReceipt, updateReceipt } = require("./playbook-receipts.cjs");
const {
  activeRecords,
  appendRecordEvent,
  attachNetworkTrace,
  discardRecord,
  markRecord,
  pauseRecord,
  recordStatus,
  requireRecordFor,
  resumeRecord,
  startRecord,
  stopRecord,
  traceEntriesForRecord,
  updateRecordContext,
} = require("./playbook-records.cjs");
const { runPlaybookOp } = require("./playbook-runtime.cjs");
const { dryRunOp, runOp } = require("./op-run.cjs");
const { eachChain, runChain, stepInputs } = require("./op-chain.cjs");
const { captureHook, makeOp, readPage, runWithRepair } = require("./op-pipeline.cjs");
const { resolveOp } = require("./playbooks.cjs");
const { createSavedOpsNotice } = require("./saved-ops-notice.cjs");
const { replay, waitForResponse } = require("./api-harvest.cjs");
const { runCollect } = require("./dom-collect.cjs");
const { formatRecords } = require("./record-format.cjs");
const { commandMetadata, redactCommandArgs } = require("./workflow-definition.cjs");
const { BrowserScheduler } = require("./browser-scheduler.cjs");
const { BrowserSessionStore, parseDurationMs, validateSessionName } = require("./browser-session-store.cjs");
const { applySocketPermissions, resolveSocketPermissions } = require("./socket-permissions.cjs");
// SURF_TEST_HOST_VERSION is for tests only: it makes this host report another version.
const HOST_VERSION = process.env.SURF_TEST_HOST_VERSION || require("../package.json").version;
const { classifyTool } = require("./tool-scope.cjs");
const { fromExtensionError, surfError } = require("./surf-error.cjs");
const { readExcludedSites } = require("./config.cjs");
const { innerUrl, matchSite, urlHost, withScheme } = require("./site-match.cjs");
const {
  DEFAULT_VIDEO_FPS,
  VideoRecorder,
  VideoRecorderError,
  findFfmpeg,
  parseVideoFps,
  validateVideoOutputPath,
} = require("./video-recorder.cjs");
const MAX_CLIENT_FRAME_BYTES = MAX_FRAME_BYTES;
const TEST_REQUEST_DEADLINE_MS = process.env.SURF_TEST_MODE === "1" && Number.isFinite(Number(process.env.SURF_TEST_REQUEST_DEADLINE_MS))
  ? Number(process.env.SURF_TEST_REQUEST_DEADLINE_MS)
  : null;
if (IS_WIN) { try { fs.mkdirSync(SURF_TMP, { recursive: true }); } catch {} }

// The endpoint passed here is already validated by the caller. Keeping this
// lifecycle separate lets tests use an ephemeral loopback port without adding
// a localhost escape hatch to SURF_LISTEN parsing.
function createListenerLifecycle({
  localPath,
  tcpEndpoint,
  handler,
  onReady,
  onFatal,
  socketMode = process.env.SURF_SOCKET_MODE,
  socketGroup = process.env.SURF_SOCKET_GROUP,
}) {
  const localServer = net.createServer(handler);
  const tcpServer = tcpEndpoint ? net.createServer(handler) : null;
  let shuttingDown = false;
  let startPromise = null;
  const close = (server) => {
    if (!server) return;
    try { server.close(); } catch (error) {
      if (error.code !== "ERR_SERVER_NOT_RUNNING") throw error;
    }
  };
  const unlink = () => { if (!IS_WIN) { try { fs.unlinkSync(localPath); } catch {} } };
  const listen = (server, options) => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options, () => {
      server.removeListener("error", reject);
      if (shuttingDown) { close(server); unlink(); }
      resolve();
    });
  });
  const start = () => {
    if (startPromise) return startPromise;
    startPromise = (async () => {
      try {
        const socketPermissions = IS_WIN ? null : resolveSocketPermissions(socketMode, socketGroup);
        await listen(localServer, localPath);
        if (shuttingDown) return false;
        if (!IS_WIN) applySocketPermissions(localPath, socketPermissions);
        if (tcpServer) {
          await listen(tcpServer, tcpEndpoint);
          if (shuttingDown) return false;
        }
        onReady();
        return true;
      } catch (error) {
        if (!shuttingDown) onFatal(error);
        close(localServer); close(tcpServer); unlink();
        return false;
      } finally {
        if (shuttingDown) { close(localServer); close(tcpServer); unlink(); }
      }
    })();
    return startPromise;
  };
  return {
    localServer,
    tcpServer,
    start,
    async shutdown() {
      shuttingDown = true;
      close(localServer); close(tcpServer); unlink();
      if (startPromise) await startPromise;
      unlink();
    },
  };
}

// Cross-platform image resize (macOS: sips, Linux: ImageMagick)
function resizeImage(filePath, maxSize) {
  const platform = process.platform;
  
  try {
    if (platform === "darwin") {
      // macOS: use sips
      execSync(`sips --resampleHeightWidthMax ${maxSize} "${filePath}" --out "${filePath}" 2>/dev/null`, { stdio: "pipe" });
      const sizeInfo = execSync(`sips -g pixelWidth -g pixelHeight "${filePath}" 2>/dev/null`, { encoding: "utf8" });
      const width = parseInt(sizeInfo.match(/pixelWidth:\s*(\d+)/)?.[1] || "0", 10);
      const height = parseInt(sizeInfo.match(/pixelHeight:\s*(\d+)/)?.[1] || "0", 10);
      return { success: true, width, height };
    } else {
      // Linux/Windows: use ImageMagick (try IM6 first, then IM7)
      const resizeArg = IS_WIN ? `"${maxSize}x${maxSize}>"` : `${maxSize}x${maxSize}\\>`;
      try {
        execSync(`convert "${filePath}" -resize ${resizeArg} "${filePath}"`, { stdio: "pipe" });
      } catch {
        // IM7 uses 'magick' as main command
        execSync(`magick "${filePath}" -resize ${resizeArg} "${filePath}"`, { stdio: "pipe" });
      }
      // Get dimensions (IM7 may need 'magick identify' instead of just 'identify')
      let sizeInfo;
      try {
        sizeInfo = execSync(`identify -format "%w %h" "${filePath}"`, { encoding: "utf8" });
      } catch {
        sizeInfo = execSync(`magick identify -format "%w %h" "${filePath}"`, { encoding: "utf8" });
      }
      const [width, height] = sizeInfo.trim().split(" ").map(Number);
      return { success: true, width, height };
    }
  } catch (e) {
    return { success: false, error: e.message };
  }
}

let aiQueue;
function queueAiRequest(handler, request = requestStorage.getStore()) {
  return aiQueue.enqueue(handler, request);
}
const appendLog = createHostLog({ file: path.join(SURF_TMP, "surf-host.log") });
const AUTH_FILE = path.join(os.homedir(), ".pi", "agent", "auth.json");

const DEFAULT_RETRY_OPTIONS = {
  maxRetries: 3,
  initialDelayMs: 1000,
  maxDelayMs: 10000,
  backoffFactor: 2,
  retryableStatusCodes: [429, 500, 502, 503, 504]
};

async function withRetry(fn, retryOptions = DEFAULT_RETRY_OPTIONS, retryCount = 0, signal) {
  throwIfAborted(signal);
  try {
    return await fn();
  } catch (error) {
    if (retryCount >= retryOptions.maxRetries) {
      throw error;
    }
    
    let isRetryable = false;
    if (error instanceof Error) {
      const statusCodeMatch = error.message.match(/status code (\d+)/i);
      if (statusCodeMatch) {
        const statusCode = parseInt(statusCodeMatch[1], 10);
        isRetryable = retryOptions.retryableStatusCodes.includes(statusCode);
      } else {
        const isNetworkError = error.message.includes('network') || 
                          error.message.includes('timeout') ||
                          error.message.includes('connection');
        const isContentError = error.message.includes('exceeds maximum') ||
                          error.message.includes('too large') ||
                          error.message.includes('token limit');
        isRetryable = isNetworkError && !isContentError;
      }
    }
    
    if (!isRetryable) {
      throw error;
    }
    
    const delay = Math.min(
      retryOptions.initialDelayMs * Math.pow(retryOptions.backoffFactor, retryCount),
      retryOptions.maxDelayMs
    );
    const jitter = 0.8 + Math.random() * 0.4;
    const delayWithJitter = Math.floor(delay * jitter);
    
    await require("./abort.cjs").abortableDelay(delayWithJitter, signal);
    return withRetry(fn, retryOptions, retryCount + 1, signal);
  }
}

const AI_PROMPTS = {
  find: (query, pageContext) => `You are analyzing a web page's accessibility tree. Find the element matching the user's description.

Page Context:
${pageContext}

User Query: "${query}"

Respond with ONLY the element ref (e.g., "e5") or "NOT_FOUND" if no match.`,

  summary: (query, pageContext) => `Summarize this web page based on its accessibility tree.

Page Context:
${pageContext}

${query ? `Focus on: ${query}` : ""}

Keep the summary under 300 characters. Focus on the page's purpose and main content.`,

  extract: (query, pageContext) => `Extract structured data from this web page based on the user's request.

Page Context:
${pageContext}

User Request: "${query}"

Respond with valid JSON only.`
};

function detectQueryMode(query) {
  const q = query.toLowerCase();
  if (q.includes("find") || q.includes("where is") || q.includes("locate") || 
      q.includes("click") || q.includes("button") || q.includes("link") ||
      q.includes("input") || q.includes("field")) {
    return "find";
  }
  if (q.includes("summarize") || q.includes("summary") || q.includes("what is this") ||
      q.includes("about") || q.includes("describe") || q.includes("overview")) {
    return "summary";
  }
  if (q.includes("list") || q.includes("extract") || q.includes("all the") ||
      q.includes("get all") || q.includes("show all") || q.includes("json")) {
    return "extract";
  }
  return "summary";
}

let geminiClientCache = null;

function getGeminiClient(apiKey) {
  if (!geminiClientCache || geminiClientCache.apiKey !== apiKey) {
    geminiClientCache = { client: new GeminiClient(apiKey), apiKey };
  }
  return geminiClientCache.client;
}

class GeminiClient {
  constructor(apiKey) {
    this.genAI = new GoogleGenerativeAI(apiKey);
    this.model = this.genAI.getGenerativeModel({ model: "gemini-3.6-flash" });
  }

  async analyze(query, pageContext, options = {}) {
    const mode = options.mode || detectQueryMode(query);
    throwIfAborted(options.signal);
    const promptFn = AI_PROMPTS[mode];
    const prompt = promptFn(query, pageContext);
    
    const result = await withRetry(async () => {
      const response = await this.model.generateContent(prompt);
      return response.response.text();
    }, DEFAULT_RETRY_OPTIONS, 0, options.signal);
    
    let content = result.trim();
    
    if (mode === "extract") {
      content = content.replace(/^```(?:json)?\n?|\n?```$/g, '').trim();
    }
    
    return { mode, content };
  }
}



async function handleApiRequest(msg, sendResponse) {
  const { url, method, headers, body, streamId } = msg;
  
  log(`API_REQUEST: ${method} ${url} streamId=${streamId}`);
  
  try {
    const urlObj = new URL(url);
    const options = {
      hostname: urlObj.hostname,
      port: urlObj.port || 443,
      path: urlObj.pathname + urlObj.search,
      method: method || "POST",
      headers: headers || {},
    };

    const req = https.request(options, (res) => {
      log(`API response status: ${res.statusCode}`);
      
      sendResponse({ 
        type: "API_RESPONSE_START", 
        streamId,
        status: res.statusCode,
        headers: res.headers,
      });

      res.on("data", (chunk) => {
        sendResponse({
          type: "API_RESPONSE_CHUNK",
          streamId,
          chunk: chunk.toString("utf8"),
        });
      });

      res.on("end", () => {
        sendResponse({
          type: "API_RESPONSE_END",
          streamId,
        });
      });

      res.on("error", (err) => {
        log(`API response error: ${err.message}`);
        sendResponse({
          type: "API_RESPONSE_ERROR",
          streamId,
          error: err.message,
        });
      });
    });

    req.on("error", (err) => {
      log(`API request error: ${err.message}`);
      sendResponse({
        type: "API_RESPONSE_ERROR",
        streamId,
        error: err.message,
      });
    });

    if (body) {
      req.write(typeof body === "string" ? body : JSON.stringify(body));
    }
    req.end();
  } catch (err) {
    log(`API_REQUEST error: ${err.message}`);
    sendResponse({
      type: "API_RESPONSE_ERROR",
      streamId,
      error: err.message,
    });
  }
}

const log = (msg) => {
  appendLog(`${new Date().toISOString()} ${msg}\n`);
};

if (require.main === module) {
log("Host starting...");

if (!IS_WIN) { try { fs.unlinkSync(SOCKET_PATH); } catch {} }

const pendingRequests = new Map();
const pendingToolRequests = new RequestPendingMap({ getRequest: () => requestStorage.getStore() });
const activeStreams = new Map();
const socketContexts = new WeakMap();
const socketWriters = new WeakMap();
let activeVideoRecorder = null;
let videoStopPromise = null;
let videoStopFailure = false;
let lastVideoError = null;
let lastVideoResult = null;
let requestCounter = 0;
const browserSessionStore = new BrowserSessionStore();
let browserIdentity = null;
const browserIdentityWaiters = new Set();
const transientFrameContexts = new Map();

function setBrowserIdentity(value) {
  if (!value?.browserInstanceId || !value?.browserEpoch) return;
  const identityChanged = browserIdentity && (
    browserIdentity.browserInstanceId !== value.browserInstanceId ||
    browserIdentity.browserEpoch !== value.browserEpoch
  );
  if (identityChanged) {
    transientFrameContexts.clear();
    if (activeVideoRecorder) {
      void settleVideoFailure(activeVideoRecorder, new VideoRecorderError("video_extension_reloaded", "Surf extension identity changed while video recording was active"));
    }
  }
  browserIdentity = {
    browserInstanceId: value.browserInstanceId,
    browserEpoch: value.browserEpoch,
    extensionVersion: value.extensionVersion,
    protocolVersion: value.protocolVersion,
    capabilities: Array.isArray(value.capabilities) ? value.capabilities : [],
  };
  for (const waiter of browserIdentityWaiters) waiter.resolve(browserIdentity);
  browserIdentityWaiters.clear();
  log(`Browser identity connected: ${browserIdentity.browserInstanceId} epoch=${browserIdentity.browserEpoch}`);
}

function requireBrowserIdentity(timeoutMs = 5000) {
  if (browserIdentity) return Promise.resolve(browserIdentity);
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: null };
    waiter.timer = setTimeout(() => {
      browserIdentityWaiters.delete(waiter);
      reject(surfError("extension_identity_missing", "Surf extension identity is unavailable. Restart the browser and retry."));
    }, timeoutMs);
    waiter.resolve = (identity) => {
      clearTimeout(waiter.timer);
      resolve(identity);
    };
    browserIdentityWaiters.add(waiter);
  });
}

function handleTargetEvent(message) {
  if (!browserIdentity) return;
  try {
    if (message.event === "tab-removed" && Number.isInteger(message.tabId)) {
      clearTransientFrameContextsByTab(message.tabId);
      browserSessionStore.invalidateByTab(browserIdentity, message.tabId, "tab_gone");
      if (activeVideoRecorder?.tabId === message.tabId) {
        void settleVideoFailure(activeVideoRecorder, new VideoRecorderError("video_tab_gone", `Recorded tab ${message.tabId} was closed`));
      }
      for (const [streamId, stream] of activeStreams) {
        if (stream.tabId === message.tabId) stopActiveStream(streamId, { notifyExtension: false });
      }
      return;
    }
    if (message.event === "window-removed" && Number.isInteger(message.windowId)) {
      clearTransientFrameContextsByWindow(message.windowId);
      browserSessionStore.invalidateByWindow(browserIdentity, message.windowId, "window_gone");
      if (activeVideoRecorder?.windowId === message.windowId) {
        void settleVideoFailure(activeVideoRecorder, new VideoRecorderError("video_window_gone", `Recorded window ${message.windowId} was closed`));
      }
      for (const [streamId, stream] of activeStreams) {
        if (stream.windowId === message.windowId) stopActiveStream(streamId, { notifyExtension: false });
      }
      return;
    }
    if ((message.event === "navigation" || message.event === "frame-reset") && Number.isInteger(message.tabId)) {
      clearFrameContextsByTab(message.tabId, message.reason || message.event);
      if (message.event === "frame-reset") return;
      const patch = { lastValidatedAt: new Date().toISOString() };
      if (typeof message.url === "string") patch.lastUrl = message.url;
      if (typeof message.title === "string") patch.lastTitle = message.title;
      browserSessionStore.updateTabMetadata(browserIdentity, message.tabId, patch);
    }
  } catch (error) {
    log(`Target event state update failed: ${error.message}`);
  }
}

function auditSession(event) {
  const context = event.context;
  const principal = context?.principal;
  const request = event.request;
  log(`SESSION ${JSON.stringify({
    event: event.event,
    outcome: event.outcome,
    principalId: principal?.clientId || "local",
    principalLabel: principal?.label || "local",
    peer: context?.socket?.remoteAddress || "local",
    requestId: request?.id,
    tool: request?.tool,
    session: request?.target?.session || event.session,
    laneKey: request?.laneKey || event.laneKey,
    scope: request?.scope || event.scope,
    resourceKeys: request?.resourceKeys || event.resourceKeys,
    queueMs: event.queueMs,
    elapsedMs: event.elapsedMs,
  })}`);
}

const browserScheduler = new BrowserScheduler({
  audit: (event) => auditSession(event),
});

aiQueue = new BoundedAiQueue({
  maxQueued: 8,
  audit: (event) => auditSession(event),
  run: (handler, request) => request
    ? requestStorage.run(request, () => handler())
    : handler(),
});

const oracleHost = createOracleHost({
  queueAiRequest,
  requestCallExtension,
  buildProviderUploadMessage,
  log,
});
const adoptedOracleJobs = oracleHost.adoptOrphans();
log(`Oracle adoption: ${adoptedOracleJobs.length} job(s); ids=${adoptedOracleJobs.map((job) => job.id).join(",") || "none"}`);

function sendSocket(socket, value, options = {}) {
  const writer = socketWriters.get(socket);
  return writer ? writer.send(value, options) : writeFrame(socket, value);
}

function sendOwnedExtensionMessage(request, message) {
  const cleanupMessage = typeof message?.type === "string" && /(?:CLOSE_TAB|TAB_CLOSE)$/.test(message.type);
  if (request?.hardBoundary) throwIfAborted(request.signal, "Request timed out");
  if (!cleanupMessage) throwIfAborted(request?.signal, "Request cancelled");
  writeMessage(message);
}

// Excluded sites (surf config exclude): the host refuses the extension messages that open one, read
// its cookies for a direct request, or capture the network of a tab on one. Each check reads
// ~/surf.json, so a change applies at once; a file that can't be read refuses (fails closed).
// The same checks hold a site-scoped remote client (surf remote authorize --sites) to its sites.
const SITE_URL_MESSAGES = new Set([
  "EXECUTE_NAVIGATE", "NEW_TAB", "TABS_CREATE", "WINDOW_NEW", "SESSION_CREATE_TARGET", "GET_DIRECT_REQUEST_CONTEXT", "HEALTH_CHECK_URL", "SMOKE_TEST", "ARCHIVE_OPEN_TAB",
]);
// Capture is checked per tab: a tab on an excluded site, by its current URL.
const SITE_CAPTURE_MESSAGES = new Set([
  "START_NETWORK_CAPTURE", "READ_NETWORK_REQUESTS", "EXPORT_NETWORK_REQUESTS", "GET_NETWORK_ENTRIES", "STREAM_NETWORK",
  "GET_NETWORK_ENTRY", "GET_RESPONSE_BODY", "GET_NETWORK_ORIGINS", "GET_NETWORK_STATS",
]);
// Pages that belong to no site, which a site-scoped client may still open and use.
const NO_SITE_URL = /^(about:blank|chrome:\/\/newtab\/?)$/i;

function siteChecked(message) {
  return SITE_URL_MESSAGES.has(message?.type) || SITE_CAPTURE_MESSAGES.has(message?.type);
}

/** The sites a remote client is limited to (surf remote authorize --sites), or null for full authority. */
function clientSites(request) {
  return request?.context?.sites ?? null;
}

function siteExcludedError(host) {
  return surfError("site_excluded", `${host} is excluded (surf config exclude); surf config unexclude ${host} allows it`);
}

function siteNotAllowedError(url, sites, { tab = false } = {}) {
  const place = urlHost(url) || url || "a page with no URL";
  const subject = tab ? `The tab is on ${place}, which` : place;
  return surfError("site_not_allowed", `${subject} is not one of this client's sites (${sites.join(", ")})`);
}

/** Throws site_excluded for a URL under an excluded site, and site_not_allowed for one outside the client's sites. */
function refuseSiteUrls(request, urls, excluded = readExcludedSites(), { tab = false } = {}) {
  const sites = clientSites(request);
  for (const url of urls) {
    // Only the exclusion looks inside view-source: a client limited to some sites can't open one at all.
    const host = matchSite(innerUrl(url), excluded);
    if (host) throw siteExcludedError(host);
    if (!sites || (!tab && !url) || NO_SITE_URL.test(url || "") || matchSite(url, sites)) continue;
    throw siteNotAllowedError(url, sites, { tab });
  }
}

// Throws when the tab (resolved by the extension as for the message it guards) is on an excluded
// site, or outside the client's sites.
async function refuseSiteTab(request, tabId, { windowId, strictTarget } = {}, excluded = readExcludedSites()) {
  if (excluded.length === 0 && !clientSites(request)) return;
  const tab = await sendExtensionRequest(request, "site_check", {
    type: "GET_PLAYBOOK_RECORD_CONTEXT",
    tabId,
    ...(windowId === undefined ? {} : { windowId }),
    ...(strictTarget ? { strictTarget: true } : {}),
  }, 10000);
  refuseSiteUrls(request, [tab?.url], excluded, { tab: true });
}

// Messages a site-scoped client's commands send whose tab isn't checked: they open a URL (checked
// as one), find the tab a command targets, or stop a capture.
const NO_TAB_MESSAGES = new Set([
  "NEW_TAB", "TABS_CREATE", "WINDOW_NEW", "SESSION_CREATE_TARGET", "GET_DIRECT_REQUEST_CONTEXT", "HEALTH_CHECK_URL", "SMOKE_TEST",
  "TARGET_RESOLVE", "TARGET_INSPECT", "STOP_NETWORK_CAPTURE",
]);

// A site-scoped client's messages are each checked as they go to the extension, so a batch, a
// workflow step or a command that waited its turn sees the tab as it is then.
function siteCheckedFor(request, message, cleanup = false) {
  return siteChecked(message) || (Boolean(clientSites(request)) && !cleanup);
}

async function refuseSite(request, message) {
  const sites = clientSites(request);
  if (!siteChecked(message) && !sites) return;
  const excluded = readExcludedSites();
  if (excluded.length === 0 && !sites) return;
  if (sites && Number.isInteger(message.frameId) && message.frameId > 0) {
    // Only the tab's own URL is checked, so a frame (which may be another site) is not used.
    throw scopedToolError(request?.tool, sites);
  }
  if (SITE_URL_MESSAGES.has(message.type)) {
    refuseSiteUrls(request, [message.url, ...(Array.isArray(message.urls) ? message.urls : [])], excluded);
    if (!sites || NO_TAB_MESSAGES.has(message.type)) return;
  } else if (NO_TAB_MESSAGES.has(message.type)) {
    return;
  }
  await refuseSiteTab(request, message.tabId, message, excluded);
}

// What a site-scoped client may run besides commands on a tab of its sites: open a tab, window or
// session (its URL is checked like any other) and wait. Everything that reads or changes the
// browser beyond one tab (tab.list, windows, history, bookmarks, the AI commands) is refused.
const SCOPED_CLIENT_TOOLS = new Set(["tab.new", "new_tab", "tabs_create", "window.new", "session.new", "wait"]);
// Tab commands a site-scoped client may not run: they change the browser beyond the tab, send the
// page elsewhere (ai), or pick a frame, which may be another site.
const SCOPED_CLIENT_REFUSED = new Set(["bookmark.add", "bookmark.remove", "ai", "frame.switch", "frame.js"]);

function scopedToolError(tool, sites) {
  return surfError("site_not_allowed", `${tool} isn't allowed for a client limited to sites (${sites.join(", ")})`);
}

/**
 * Throws site_not_allowed when a site-scoped client asks for a command, or a batch or workflow
 * step, that it may not run. The tab and URLs each message touches are checked as it is sent.
 */
function refuseScopedTool(request, tool = request.tool, args = request.args, { step = false } = {}) {
  const sites = clientSites(request);
  if (!sites) return;
  // A batch or workflow step's paths are the host's own files: only a command's transferred files are allowed.
  if (step) refuseScopedPaths(request, args, []);
  if (SCOPED_CLIENT_TOOLS.has(tool)) return;
  const { scope, targetUse } = classifyTool(tool, args || {});
  if (targetUse === "default-tab" && scope !== "provider" && !SCOPED_CLIENT_REFUSED.has(tool)) return;
  throw scopedToolError(tool, sites);
}

// Arguments that name a file on the host, unless the client sent the file (surf remote paths).
const PATH_FIELDS = ["files", "file", "edit-image", "generate-image", "savePath", "output", "autoScreenshotOutput", "network-path"];

/** Throws site_not_allowed when a site-scoped client names a file on the host (a remote: path, or a step's path). */
function refuseScopedPaths(request, args = {}, descriptors = []) {
  const sites = clientSites(request);
  if (!sites) return;
  for (const field of PATH_FIELDS) {
    if (args?.[field] === undefined) continue;
    const descriptor = descriptors.find((entry) => entry?.field === field);
    if (!descriptor || descriptor.pathKind === "remote") {
      throw scopedToolError(descriptor?.original ?? [args[field]].flat()[0], sites);
    }
  }
}

/** Throws site_not_allowed when a site-scoped client's command targets a tab outside its sites. */
function refuseScopedTarget(request) {
  if (clientSites(request) && request.target) refuseSiteUrls(request, [request.target.url], [], { tab: true });
}

function requestCallExtension(request, tool, message, timeoutMs = 30000, cleanup = false) {
  if (siteCheckedFor(request, message, cleanup)) {
    return refuseSite(request, message).then(() => sendExtensionRequest(request, tool, message, timeoutMs, cleanup));
  }
  return sendExtensionRequest(request, tool, message, timeoutMs, cleanup);
}

function sendExtensionRequest(request, tool, message, timeoutMs = 30000, cleanup = false) {
  cleanup = cleanup || tool === "close_tab";
  if (request?.hardBoundary) throwIfAborted(request.signal, "Request timed out");
  if (!cleanup) throwIfAborted(request?.signal, "Request cancelled");
  return new Promise((resolve, reject) => {
    const id = ++requestCounter;
    const timer = setTimeout(() => {
      pendingToolRequests.expire(id, new Error(`Timeout waiting for extension: ${tool}`));
    }, timeoutMs);
    const pending = {
      request,
      cleanup,
      tool,
      resolve: (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    };
    pendingToolRequests.set(id, pending);
    try {
      if (cleanup) writeMessage({ ...message, id });
      else sendOwnedExtensionMessage(request, { ...message, id });
    } catch (error) {
      pendingToolRequests.delete(id);
      reject(error);
    }
  });
}


async function requestExtensionOrThrow(request, tool, message, timeoutMs = 30000, cleanup = false) {
  const result = await requestCallExtension(request, tool, message, timeoutMs, cleanup);
  const error = fromExtensionError(result);
  if (error) throw error;
  return result;
}

function videoOptions(args = {}) {
  const fps = parseVideoFps(args.fps, DEFAULT_VIDEO_FPS);
  const output = validateVideoOutputPath(args.output, { createParent: false });
  return { fps, output };
}

function videoStatus() {
  if (activeVideoRecorder) return activeVideoRecorder.recorder.status();
  return {
    status: "idle",
    ...(lastVideoError
      ? { error: lastVideoError.message, errorCode: lastVideoError.code }
      : {}),
    ...(lastVideoResult ? { lastResult: lastVideoResult } : {}),
  };
}

function rememberVideoFailure(error) {
  const normalized = error instanceof VideoRecorderError
    ? error
    : new VideoRecorderError(
      typeof error?.code === "string" ? error.code : "video_failed",
      error?.message || String(error),
    );
  lastVideoError = normalized;
  lastVideoResult = null;
  return normalized;
}

async function settleVideoFailure(entry, error) {
  if (!entry || activeVideoRecorder !== entry) return;
  rememberVideoFailure(error);
  if (videoStopPromise) return videoStopPromise;

  videoStopFailure = true;
  const promise = (async () => {
    if (entry.extensionStarted) {
      try {
        writeMessage({ type: "VIDEO_STOP", recorderId: entry.recorderId, tabId: entry.tabId });
      } catch {}
    }
    await entry.recorder.dispose();
  })();
  let settled;
  settled = promise.finally(() => {
    if (activeVideoRecorder === entry) activeVideoRecorder = null;
    if (videoStopPromise === settled) {
      videoStopPromise = null;
      videoStopFailure = false;
    }
  });
  videoStopPromise = settled;
  await settled.catch(() => {});
}

async function startVideoRecording(args, msg, request) {
  const { fps, output } = videoOptions(args);
  if (activeVideoRecorder || videoStopPromise) {
    throw new VideoRecorderError("video_active", "A video recording is already active for this native host");
  }
  const tabId = request.target?.tabId || msg.tabId;
  if (!tabId) throw new VideoRecorderError("video_target_required", "video start requires a selected tab");

  const recorderId = `video_${Date.now()}_${++requestCounter}`;
  let entry;
  const recorder = new VideoRecorder({
    output,
    fps,
    tabId,
    recorderId,
    onFailure: (error, failedRecorder) => {
      if (entry?.recorder === failedRecorder) void settleVideoFailure(entry, error);
    },
  });
  entry = {
    recorder,
    recorderId,
    tabId,
    windowId: request.target?.windowId || msg.windowId,
    extensionStarted: false,
  };
  activeVideoRecorder = entry;

  try {
    await recorder.start();
    await requestExtensionOrThrow(request, "video.start", {
      type: "VIDEO_START",
      tabId,
      recorderId,
      fps,
      quality: 80,
      everyNthFrame: 1,
      strictTarget: request.target?.strict === true,
    });
    entry.extensionStarted = true;
    if (recorder.state === "failed" || activeVideoRecorder !== entry) {
      throw recorder.failure || new VideoRecorderError("video_failed", "Video recorder failed while starting");
    }
    return { ...recorder.status(), status: "active" };
  } catch (error) {
    rememberVideoFailure(error);
    if (entry.extensionStarted) {
      try { writeMessage({ type: "VIDEO_STOP", recorderId, tabId }); } catch {}
    }
    await recorder.dispose().catch(() => {});
    if (activeVideoRecorder === entry) activeVideoRecorder = null;
    if (videoStopPromise) {
      await videoStopPromise.catch(() => {});
      videoStopPromise = null;
      videoStopFailure = false;
    }
    throw error;
  }
}

async function stopVideoRecording(request) {
  if (videoStopPromise) {
    const pending = videoStopPromise;
    const failed = videoStopFailure;
    const result = await pending;
    if (failed) throw lastVideoError || new VideoRecorderError("video_failed", "Video recording failed");
    return result;
  }
  const entry = activeVideoRecorder;
  if (!entry) throw new VideoRecorderError("video_not_active", "No active video recording");

  videoStopFailure = false;
  const promise = (async () => {
    let extensionError = null;
    if (entry.extensionStarted) {
      try {
        await requestExtensionOrThrow(request, "video.stop", {
          type: "VIDEO_STOP",
          recorderId: entry.recorderId,
          tabId: entry.tabId,
        }, 30000, true);
      } catch (error) {
        // The tab may disappear between the stop request and its response. The
        // native encoder can still finalize the file, so preserve that result.
        extensionError = error;
      }
    }

    let result;
    try {
      result = await entry.recorder.stop();
    } catch (error) {
      rememberVideoFailure(error);
      throw error;
    }
    lastVideoError = null;
    lastVideoResult = { ...result, status: "stopped" };
    // A detached/gone page should not turn an otherwise finalized local file
    // into a failed stop. Keep the extension detail available as a warning.
    if (extensionError) lastVideoResult.warning = extensionError.message;
    return lastVideoResult;
  })();
  let settled;
  settled = promise.finally(() => {
    if (activeVideoRecorder === entry) activeVideoRecorder = null;
    if (videoStopPromise === settled) {
      videoStopPromise = null;
      videoStopFailure = false;
    }
  });
  videoStopPromise = settled;
  return settled;
}

async function handleVideoRequest(tool, args, msg, request) {
  if (tool === "video.start") return startVideoRecording(args, msg, request);
  if (tool === "video.stop") return stopVideoRecording(request);
  if (tool === "video.status") return videoStatus();
  if (tool === "video.restart") {
    const options = videoOptions(args);
    const existing = activeVideoRecorder;
    if (!existing) throw new VideoRecorderError("video_not_active", "No active video recording to restart");
    const stopped = await stopVideoRecording(request);
    const result = await startVideoRecording({ output: options.output, fps: options.fps }, {
      ...msg,
      tabId: existing.tabId,
    }, {
      ...request,
      target: { ...(request.target || {}), tabId: existing.tabId, strict: true },
    });
    return { ...result, previous: stopped.path };
  }
  throw new VideoRecorderError("video_command_unknown", `Unknown video command: ${tool}`);
}

const archive = createArchive({ browserId: () => browserIdentity?.browserInstanceId ?? null });

// request is null for what the user does on the archive page or with the toolbar icon.
const archiveContext = (request) => ({
  signal: request?.signal,
  call: (type, fields, timeoutMs) => requestExtensionOrThrow(request, "archive", { type, ...fields }, timeoutMs),
});

function positiveId(value, name) {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw surfError("target_invalid", `${name} must be a positive integer`);
  }
  return parsed;
}

function targetLaneKey(identity, tabId) {
  return `tab:${identity.browserEpoch}:${tabId}`;
}

const FRAME_CONTEXT_MESSAGE_TYPES = new Set([
  "CLICK_TYPE", "CLICK_TYPE_SUBMIT", "AUTOCOMPLETE_SELECT", "SMART_TYPE",
  "READ_PAGE", "GET_PAGE_TEXT", "PAGE_STATE", "EXECUTE_JAVASCRIPT",
  "GET_ELEMENT_COORDINATES", "FORM_INPUT", "EVAL_IN_PAGE",
  "SCROLL_TO_ELEMENT", "LOCATE_ROLE", "LOCATE_TEXT", "LOCATE_LABEL",
  "GET_ELEMENT_STYLES", "SELECT_OPTION", "CLICK_REF", "SET_CHECKED", "HOVER_REF",
  "CLICK_SELECTOR", "WAIT_FOR_ELEMENT", "FORM_FILL", "UPLOAD_FILE", "SEARCH_PAGE",
]);

function transientFrameContextKey(target) {
  if (!target?.browserInstanceId || !target?.browserEpoch || !target?.tabId) return null;
  return `${target.browserInstanceId}:${target.browserEpoch}:${target.tabId}`;
}

function clearTransientFrameContextsByTab(tabId) {
  for (const [key, context] of transientFrameContexts) {
    if (context.tabId === tabId) transientFrameContexts.delete(key);
  }
}

function clearTransientFrameContextsByWindow(windowId) {
  for (const [key, context] of transientFrameContexts) {
    if (context.windowId === windowId) transientFrameContexts.delete(key);
  }
}

function clearFrameContextsByTab(tabId, reason) {
  clearTransientFrameContextsByTab(tabId);
  if (!browserIdentity) return;
  browserSessionStore.updateTabMetadata(browserIdentity, tabId, {
    frameContext: null,
    frameContextResetReason: reason,
    frameContextResetAt: new Date().toISOString(),
  });
}

function currentFrameContext(request) {
  const target = request?.target;
  if (!target?.tabId) return null;
  if (target.session) {
    const record = browserSessionStore.get(request.browserIdentity, target.session);
    const context = record?.frameContext;
    if (
      context &&
      context.browserEpoch === request.browserIdentity?.browserEpoch &&
      context.tabId === target.tabId &&
      Number.isInteger(context.frameId) &&
      context.frameId > 0
    ) return context;
    return null;
  }
  const key = transientFrameContextKey(target);
  return key ? transientFrameContexts.get(key) || null : null;
}

function applyFrameContextToMessage(request, extensionMessage) {
  if (!extensionMessage || !FRAME_CONTEXT_MESSAGE_TYPES.has(extensionMessage.type)) return;
  const context = currentFrameContext(request);
  if (context && !Number.isInteger(extensionMessage.frameId)) extensionMessage.frameId = context.frameId;
}

function persistFrameContext(request, frameId, url) {
  const target = request?.target;
  if (!target?.tabId || !Number.isInteger(frameId) || frameId <= 0) return;
  const context = {
    frameId,
    url,
    tabId: target.tabId,
    windowId: target.windowId,
    browserEpoch: request.browserIdentity?.browserEpoch,
    selectedAt: new Date().toISOString(),
  };
  if (target.session) {
    browserSessionStore.update(request.browserIdentity, target.session, {
      frameContext: context,
      frameContextResetReason: null,
      frameContextResetAt: null,
    });
    return;
  }
  const key = transientFrameContextKey(target);
  if (key) transientFrameContexts.set(key, context);
}

function clearFrameContextForRequest(request, reason) {
  const target = request?.target;
  if (!target?.tabId) return;
  if (target.session) {
    const record = browserSessionStore.get(request.browserIdentity, target.session);
    if (record) {
      browserSessionStore.update(request.browserIdentity, target.session, {
        frameContext: null,
        frameContextResetReason: reason,
        frameContextResetAt: new Date().toISOString(),
      });
    }
    return;
  }
  const key = transientFrameContextKey(target);
  if (key) transientFrameContexts.delete(key);
}

function updateFrameContextFromResult(request, tool, result) {
  if (!request || !result || result.error) return;
  if (tool === "frame.switch" && Number.isInteger(result.frameId) && result.frameId > 0) {
    persistFrameContext(request, result.frameId, result.url);
  } else if (tool === "frame.main") {
    clearFrameContextForRequest(request, "explicit-main-frame");
  }
}

function handleFrameContextFailure(request, result) {
  if (!request || result?.errorCode !== "frame_context_reset") return;
  clearFrameContextForRequest(request, result.errorDetails?.reason || "frame-context-reset");
  if (request.target?.session) {
    result.errorDetails = {
      ...(result.errorDetails || {}),
      session: request.target.session,
      recoveryCommand: `surf --session ${request.target.session} frame.list`,
    };
  }
}

function sessionQueueState(identity, record) {
  const laneKey = targetLaneKey(identity, record.tabId);
  const stats = browserScheduler.stats({ laneKey });
  const activeOthers = stats.activeTabLanes.filter((entry) => entry.laneKey !== laneKey);
  return {
    laneKey,
    active: stats.lane?.active || false,
    queued: stats.lane?.queued || 0,
    blockedBy: stats.lane?.blockedBy || null,
    browserWriter: stats.writer,
    queuedBrowserWriters: stats.queuedWriters,
    otherActiveTabLanes: activeOthers,
    totalQueued: stats.queued,
  };
}

async function inspectBrowserTab(request, tabId) {
  return requestExtensionOrThrow(request, "target.inspect", {
    type: "TARGET_INSPECT",
    tabId,
  });
}

function sessionFailure(code, message, record) {
  return surfError(code, message, {
    session: record.name,
    lastUrl: record.lastUrl,
    target: { tabId: record.tabId, windowId: record.windowId },
    browserEpoch: browserIdentity?.browserEpoch,
    expectedBrowserEpoch: record.browserEpoch,
    recoveryCommand: `surf session.reopen ${record.name}`,
  });
}

async function resolveSessionTarget(request, identity, name) {
  validateSessionName(name);
  const record = browserSessionStore.get(identity, name);
  if (!record) {
    throw surfError("session_unknown", `Unknown session: ${name}`, {
      session: name,
      recoveryCommand: `surf session.ensure ${name} about:blank`,
    });
  }
  if (record.browserEpoch !== identity.browserEpoch) {
    throw sessionFailure(
      "session_epoch_stale",
      `Session ${record.name} belongs to an earlier browser run.`,
      record,
    );
  }
  if (record.invalidReason === "tab_gone" || record.invalidReason === "window_gone") {
    throw sessionFailure("tab_gone", `The tab for session ${record.name} is gone.`, record);
  }

  let inspected;
  try {
    inspected = await inspectBrowserTab(request, record.tabId);
  } catch (error) {
    if (error?.code === "tab_gone") {
      browserSessionStore.invalidateByTab(identity, record.tabId, "tab_gone");
      throw sessionFailure("tab_gone", `The tab for session ${record.name} is gone.`, record);
    }
    throw error;
  }
  if (record.windowId && inspected.windowId !== record.windowId) {
    throw surfError("binding_mismatch", `Session ${record.name} moved from window ${record.windowId} to ${inspected.windowId}.`, {
      session: record.name,
      target: { tabId: record.tabId, windowId: inspected.windowId },
      recoveryCommand: `surf session.rebind ${record.name} --tab-id ${record.tabId} --replace`,
    });
  }
  const accessedAt = new Date().toISOString();
  const updated = browserSessionStore.replace(identity, record.name, {
    ...record,
    lastUrl: inspected.url || record.lastUrl,
    lastTitle: inspected.title || record.lastTitle,
    lastAccessedAt: accessedAt,
    lastValidatedAt: accessedAt,
  });
  return {
    source: "session",
    session: updated.name,
    strict: true,
    tabId: inspected.tabId,
    windowId: inspected.windowId,
    browserInstanceId: identity.browserInstanceId,
    browserEpoch: identity.browserEpoch,
    url: inspected.url,
    title: inspected.title,
    restricted: inspected.restricted,
  };
}

async function resolveRequestTarget(msg, request, classification) {
  if (classification.targetUse === "host") {
    return { identity: browserIdentity, target: null };
  }
  const identity = await requireBrowserIdentity();
  const args = msg.params?.args || {};
  let sessionName = msg.target?.session || msg.session;
  const sessionSource = msg.target?.source || msg.sessionSource || "explicit";
  const rawTabId = msg.tabId ?? msg.params?.tabId ?? args.tabId;
  const rawWindowId = msg.windowId ?? msg.params?.windowId ?? args.windowId;
  const explicitTabId = positiveId(rawTabId, "tabId");
  const explicitWindowId = positiveId(rawWindowId, "windowId");

  if (classification.targetUse !== "default-tab") {
    if (sessionName && sessionSource === "explicit" && !String(request.tool).startsWith("session.")) {
      throw surfError("target_not_applicable", `--session does not apply to ${request.tool}`);
    }
    return { identity, target: null };
  }

  if (sessionName && (explicitTabId || explicitWindowId)) {
    if (sessionSource === "environment") sessionName = undefined;
    else {
      throw surfError("ambiguous_target", "Use either --session or --tab-id/--window-id, not both.", {
        session: sessionName,
      });
    }
  }

  let target;
  if (sessionName) {
    target = await resolveSessionTarget(request, identity, String(sessionName));
  } else if (explicitTabId) {
    const inspected = await inspectBrowserTab(request, explicitTabId);
    target = {
      source: "explicit-tab",
      strict: true,
      tabId: inspected.tabId,
      windowId: inspected.windowId,
      browserInstanceId: identity.browserInstanceId,
      browserEpoch: identity.browserEpoch,
      url: inspected.url,
      title: inspected.title,
      restricted: inspected.restricted,
    };
  } else {
    const inspected = await requestExtensionOrThrow(request, "target.resolve", {
      type: "TARGET_RESOLVE",
      windowId: explicitWindowId,
      allowCreate: true,
    });
    target = {
      source: explicitWindowId ? "explicit-window" : "legacy-implicit",
      strict: false,
      tabId: inspected.tabId,
      windowId: inspected.windowId,
      browserInstanceId: identity.browserInstanceId,
      browserEpoch: identity.browserEpoch,
      url: inspected.url,
      title: inspected.title,
      restricted: inspected.restricted,
      autoCreated: inspected.autoCreated,
    };
  }
  msg.tabId = target.tabId;
  msg.windowId = target.windowId;
  return { identity, target };
}

async function prepareToolRequest(msg, request) {
  const args = msg.params?.args || {};
  if (request.tool === "video.start" || request.tool === "video.restart") videoOptions(args);
  const classification = classifyTool(request.tool, args);
  request.scope = classification.scope;
  request.classification = classification;
  request.resourceKeys = classification.resourceKeys || [];
  const { identity, target } = await resolveRequestTarget(msg, request, classification);
  request.browserIdentity = identity;
  request.target = target;
  request.callerSession = msg.target?.session || msg.session || msg.recordSession;
  request.laneKey = target?.tabId ? targetLaneKey(identity, target.tabId) : undefined;
  if (classification.scope === "provider") {
    request.notice = `${request.tool} uses exclusive browser access; other Surf sessions will queue until it finishes.`;
  }
  request.admissionToken = await browserScheduler.acquire({
    scope: classification.scope,
    laneKey: request.laneKey,
    resourceKeys: request.resourceKeys,
    session: target?.session,
    wait: msg.admission?.wait !== false,
    signal: request.signal,
    request,
  });
  request.queuedMs = Math.max(0, request.admissionToken.acquiredAt - request.admissionToken.queuedAt);
}

function releaseBrowserAdmission(request) {
  if (!request?.admissionToken) return;
  const token = request.admissionToken;
  request.admissionToken = null;
  token.release();
}

async function sessionRecordStatus(identity, request, record, refresh = false) {
  let status = "live";
  let inspected = null;
  if (record.browserEpoch !== identity.browserEpoch) status = "epoch_stale";
  else if (record.invalidReason === "tab_gone" || record.invalidReason === "window_gone") status = "tab_gone";
  else if (refresh) {
    try {
      inspected = await inspectBrowserTab(request, record.tabId);
      if (record.windowId && inspected.windowId !== record.windowId) status = "binding_mismatch";
      else {
        browserSessionStore.replace(identity, record.name, {
          ...record,
          lastUrl: inspected.url || record.lastUrl,
          lastTitle: inspected.title || record.lastTitle,
          lastAccessedAt: record.lastAccessedAt || record.updatedAt || record.createdAt,
          lastValidatedAt: new Date().toISOString(),
        });
      }
    } catch (error) {
      if (error?.code === "tab_gone") {
        browserSessionStore.invalidateByTab(identity, record.tabId, "tab_gone");
        status = "tab_gone";
      } else throw error;
    }
  }
  return {
    ...record,
    status,
    currentUrl: inspected?.url,
    currentTitle: inspected?.title,
    queue: sessionQueueState(identity, record),
  };
}

function sessionActivity(record) {
  const value = record.lastAccessedAt || record.updatedAt || record.createdAt;
  if (typeof value !== "string" || !value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? { value, timestamp } : null;
}

function cleanupEntry(record, { reason, targetAction, idleMs, lastAccessedAt, ...details }) {
  return {
    name: record.name,
    tabId: record.tabId,
    windowId: record.windowId,
    ownership: record.ownership || "adopted",
    reason,
    targetAction,
    targetClosed: targetAction === "close",
    ...(lastAccessedAt ? { lastAccessedAt } : {}),
    ...(idleMs !== undefined ? { idleMs } : {}),
    ...details,
  };
}

async function cleanupBrowserSessions(identity, request, args) {
  const rawIdleAfter = args["idle-after"];
  const idleAfterMs = parseDurationMs(rawIdleAfter);
  const dryRun = args["dry-run"] === true;
  const now = Date.now();
  const records = browserSessionStore.list(identity);
  const operations = [];
  const retained = [];
  let inspected = 0;

  for (const record of records) {
    const activity = sessionActivity(record);
    const common = {
      lastAccessedAt: activity?.value || record.lastAccessedAt || record.updatedAt || record.createdAt,
    };

    if (record.browserEpoch !== identity.browserEpoch) {
      operations.push({
        record,
        closeTarget: false,
        entry: cleanupEntry(record, { ...common, reason: "epoch-stale", targetAction: "already-gone" }),
      });
      continue;
    }

    if (record.invalidReason === "tab_gone" || record.invalidReason === "window_gone") {
      operations.push({
        record,
        closeTarget: false,
        entry: cleanupEntry(record, { ...common, reason: "target-gone", targetAction: "already-gone" }),
      });
      continue;
    }

    if (record.invalidReason) {
      retained.push(cleanupEntry(record, { ...common, reason: "invalid", targetAction: "kept" }));
      continue;
    }

    let inspectedTarget;
    try {
      inspectedTarget = await inspectBrowserTab(request, record.tabId);
      inspected += 1;
    } catch (error) {
      if (error?.code === "tab_gone") {
        operations.push({
          record,
          closeTarget: false,
          entry: cleanupEntry(record, { ...common, reason: "target-gone", targetAction: "already-gone" }),
        });
        continue;
      }
      throw error;
    }

    if (record.windowId && inspectedTarget.windowId !== record.windowId) {
      retained.push(cleanupEntry(record, {
        ...common,
        reason: "binding-mismatch",
        targetAction: "kept",
        currentWindowId: inspectedTarget.windowId,
      }));
      continue;
    }

    if (inspectedTarget.active !== false) {
      retained.push(cleanupEntry(record, { ...common, reason: "active", targetAction: "kept" }));
      continue;
    }

    if (!activity || now <= activity.timestamp) {
      retained.push(cleanupEntry(record, { ...common, reason: "activity-unknown", targetAction: "kept" }));
      continue;
    }

    const idleMs = now - activity.timestamp;
    if (idleMs <= idleAfterMs) {
      retained.push(cleanupEntry(record, { ...common, reason: "not-idle", targetAction: "kept", idleMs }));
      continue;
    }

    const closeTarget = record.ownership === "surf-created";
    operations.push({
      record,
      closeTarget,
      entry: cleanupEntry(record, {
        ...common,
        reason: "idle",
        targetAction: closeTarget ? "close" : "keep",
        idleMs,
      }),
    });
  }

  if (!dryRun) {
    for (const operation of operations) {
      if (operation.closeTarget) {
        try {
          const result = await requestExtensionOrThrow(request, "session.cleanup", {
            type: "SESSION_CLOSE_TARGET",
            tabId: operation.record.tabId,
          }, 30000, true);
          if (result?.alreadyGone === true) {
            operation.entry.targetAction = "already-gone";
            operation.entry.targetClosed = false;
            operation.entry.reason = "target-gone";
          }
        } catch (error) {
          if (error?.code !== "tab_gone") throw error;
          operation.entry.targetAction = "already-gone";
          operation.entry.targetClosed = false;
          operation.entry.reason = "target-gone";
        }
      }
      browserSessionStore.remove(identity, operation.record.name);
    }
  }

  return {
    success: true,
    dryRun,
    idleAfter: String(rawIdleAfter).trim(),
    idleAfterMs,
    scanned: records.length,
    inspected,
    removed: operations.map(({ entry }) => entry),
    retained,
  };
}

async function createSessionBinding(request, identity, name, args, previous = null) {
  const mode = args.tab === true ? "tab" : args.window === true ? "window" : previous?.mode || "window";
  if (args.tab === true && args.window === true) {
    throw surfError("session_mode_ambiguous", "Use either --window or --tab, not both.", { session: name });
  }
  const url = withScheme(args.url) || previous?.lastUrl || "about:blank";
  const created = await requestExtensionOrThrow(request, "session.create", {
    type: "SESSION_CREATE_TARGET",
    name,
    url,
    mode,
    focused: args.focused === true,
    windowId: mode === "tab" ? positiveId(args.windowId ?? args["window-id"], "windowId") : undefined,
  });
  try {
    const values = {
      tabId: created.tabId,
      windowId: created.windowId,
      browserEpoch: identity.browserEpoch,
      mode,
      ownership: "surf-created",
      lastAccessedAt: new Date().toISOString(),
      lastUrl: created.url || url,
      lastTitle: created.title,
      groupId: created.groupId,
      frameContext: null,
      frameContextResetReason: null,
      frameContextResetAt: null,
    };
    return previous
      ? browserSessionStore.replace(identity, name, values)
      : browserSessionStore.create(identity, name, values);
  } catch (error) {
    await requestExtensionOrThrow(request, "session.cleanup", {
      type: "SESSION_CLOSE_TARGET",
      tabId: created.tabId,
    }, 30000, true).catch(() => {});
    throw error;
  }
}

async function handleBrowserSessionCommand(tool, args, request) {
  const identity = await requireBrowserIdentity();
  const name = args.name;
  if (tool !== "session.list" && tool !== "session.cleanup") validateSessionName(name);

  if (tool === "session.new") {
    if (browserSessionStore.get(identity, name)) {
      throw surfError("session_exists", `Session already exists: ${name}`, {
        session: name,
        recoveryCommand: `surf session.ensure ${name}${args.url ? ` ${args.url}` : ""}`,
      });
    }
    const record = await createSessionBinding(request, identity, name, args);
    return { session: await sessionRecordStatus(identity, request, record, false), created: true };
  }

  if (tool === "session.ensure") {
    const existing = browserSessionStore.get(identity, name);
    if (!existing) {
      const record = await createSessionBinding(request, identity, name, args);
      return { session: await sessionRecordStatus(identity, request, record, false), created: true };
    }
    if (existing.browserEpoch === identity.browserEpoch && !existing.invalidReason) {
      try {
        const target = await resolveSessionTarget(request, identity, name);
        const record = browserSessionStore.get(identity, name);
        return { session: await sessionRecordStatus(identity, request, record, false), created: false, target };
      } catch (error) {
        if (error?.code !== "tab_gone" && error?.code !== "session_epoch_stale") throw error;
      }
    }
    const record = await createSessionBinding(request, identity, name, args, existing);
    return { session: await sessionRecordStatus(identity, request, record, false), created: false, reopened: true };
  }

  if (tool === "session.list") {
    const records = browserSessionStore.list(identity);
    const sessions = [];
    for (const record of records) sessions.push(await sessionRecordStatus(identity, request, record, args.refresh === true));
    return { sessions, browser: identity, scheduler: browserScheduler.stats() };
  }

  if (tool === "session.cleanup") {
    return cleanupBrowserSessions(identity, request, args);
  }

  const existing = browserSessionStore.get(identity, name);
  if (!existing) {
    throw surfError("session_unknown", `Unknown session: ${name}`, {
      session: name,
      recoveryCommand: `surf session.ensure ${name} about:blank`,
    });
  }

  if (tool === "session.info") {
    const session = await sessionRecordStatus(identity, request, existing, args.refresh === true);
    return {
      session,
      browser: identity,
      sharedProfile: "Cookies, authentication, same-origin storage, downloads, history, bookmarks, and other profile state are shared across Surf sessions.",
    };
  }

  if (tool === "session.close") {
    const shouldCloseTarget = args["keep-target"] !== true && (
      args["close-target"] === true || existing.ownership === "surf-created"
    );
    if (shouldCloseTarget && existing.browserEpoch === identity.browserEpoch) {
      await requestExtensionOrThrow(request, "session.close", {
        type: "SESSION_CLOSE_TARGET",
        tabId: existing.tabId,
      }, 30000, true).catch((error) => {
        if (error?.code !== "tab_gone") throw error;
      });
    }
    browserSessionStore.remove(identity, name);
    return { success: true, name: existing.name, tabId: existing.tabId, targetClosed: shouldCloseTarget };
  }

  if (tool === "session.rebind") {
    const tabId = positiveId(args.tabId ?? args["tab-id"], "tabId");
    if (!tabId) throw surfError("target_required", "session.rebind requires --tab-id <id>", { session: name });
    if (existing.browserEpoch === identity.browserEpoch && !existing.invalidReason && args.replace !== true) {
      throw surfError("session_live", `Session ${name} still has a live binding. Pass --replace to rebind it.`, {
        session: name,
        recoveryCommand: `surf session.rebind ${name} --tab-id ${tabId} --replace`,
      });
    }
    const conflict = browserSessionStore.findByTab(identity, tabId, name);
    if (conflict) {
      throw surfError("tab_already_bound", `Tab ${tabId} is already bound to session ${conflict.name}.`, {
        session: conflict.name,
      });
    }
    const inspected = await inspectBrowserTab(request, tabId);
    const record = browserSessionStore.replace(identity, name, {
      tabId,
      windowId: inspected.windowId,
      browserEpoch: identity.browserEpoch,
      mode: "tab",
      ownership: "adopted",
      lastAccessedAt: new Date().toISOString(),
      lastUrl: inspected.url,
      lastTitle: inspected.title,
      frameContext: null,
      frameContextResetReason: null,
      frameContextResetAt: null,
    });
    return { session: await sessionRecordStatus(identity, request, record, false), rebound: true };
  }

  if (tool === "session.reopen") {
    if (existing.browserEpoch === identity.browserEpoch && !existing.invalidReason && args.replace !== true) {
      try {
        await inspectBrowserTab(request, existing.tabId);
        throw surfError("session_live", `Session ${name} is still live. Pass --replace to reopen it.`, {
          session: name,
          recoveryCommand: `surf session.reopen ${name} --replace`,
        });
      } catch (error) {
        if (error?.code !== "tab_gone") throw error;
      }
    }
    if (args.replace === true && existing.ownership === "surf-created" && existing.browserEpoch === identity.browserEpoch) {
      await requestExtensionOrThrow(request, "session.close", {
        type: "SESSION_CLOSE_TARGET",
        tabId: existing.tabId,
      }, 30000, true).catch(() => {});
    }
    const record = await createSessionBinding(request, identity, name, args, existing);
    return { session: await sessionRecordStatus(identity, request, record, false), reopened: true };
  }

  throw surfError("unknown_tool", `Unknown browser session command: ${tool}`);
}

async function handleNamedTabCommand(tool, args, request) {
  const identity = await requireBrowserIdentity();
  if (tool === "tab.name" || tool === "tabs_register") {
    const name = args.name;
    validateSessionName(name);
    const target = request.target;
    if (!target?.tabId) throw surfError("target_required", "tab.name requires a resolved tab");
    return browserSessionStore.setNamedTab(identity, name, {
      tabId: target.tabId,
      windowId: target.windowId,
      lastUrl: target.url,
      lastTitle: target.title,
    });
  }
  if (tool === "tab.unname" || tool === "tabs_unregister") {
    const removed = browserSessionStore.removeNamedTab(identity, args.name);
    if (!removed) throw surfError("named_tab_unknown", `No named tab: ${args.name}`);
    return { success: true, name: removed.name };
  }
  if (tool === "tab.named" || tool === "tabs_list_named") {
    return { tabs: browserSessionStore.listNamedTabs(identity) };
  }
  return null;
}

async function executeMappedHostTool(request, tool, args, tabId) {
  refuseScopedTool(request, tool, args, { step: true });
  if (tool === "network.wait" || tool === "network.replay" || tool === "collect") {
    return { output: await runHarvestTool(tool, args || {}, { tabId }, request) };
  }
  const extensionMsg = mapToolToMessage(tool, args, tabId);
  if (!extensionMsg) throw new Error(`Unknown tool: ${tool}`);
  if (request.target?.strict) extensionMsg.strictTarget = true;
  applyFrameContextToMessage(request, extensionMsg);
  applySemanticExpectedIdentity(request, extensionMsg, args);
  if (extensionMsg.type === "UNSUPPORTED_ACTION") throw new Error(extensionMsg.message);
  if (extensionMsg.type === "LOCAL_WAIT") {
    await abortableDelay(extensionMsg.seconds * 1000, request.signal);
    return { success: true };
  }
  if (extensionMsg.type === "BATCH_EXECUTE" || extensionMsg.type.endsWith("_QUERY")) {
    throw new Error(`tool ${tool} is not available inside a host-owned workflow`);
  }
  return requestExtensionOrThrow(request, tool, extensionMsg, resolveRequestDeadlineMs(tool, args));
}

async function executeNativePlaybook(request, handler, args, options = {}) {
  if (handler !== "chatgpt.ask") throw new Error(`unknown native playbook handler: ${handler}`);
  const result = await chatgptClient.query({
    prompt: args.prompt,
    signal: request.signal,
    model: args.model,
    timeout: args.timeout ? Number(args.timeout) * 1000 : undefined,
    getCookies: () => requestCallExtension(request, "get_cookies", { type: "GET_CHATGPT_COOKIES" }),
    createTab: () => requestCallExtension(request, "create_tab", { type: "CHATGPT_NEW_TAB" }),
    closeTab: (tabId) => requestCallExtension(request, "close_tab", { type: "CHATGPT_CLOSE_TAB", tabId }, 45000, true),
    cdpEvaluate: (tabId, expression) => requestCallExtension(request, "cdp_evaluate", { type: "CHATGPT_EVALUATE", tabId, expression }),
    cdpCommand: (tabId, method, params) => requestCallExtension(request, "cdp_command", { type: "CHATGPT_CDP_COMMAND", tabId, method, params }),
    beforeSubmit: options.markDispatched,
    log: (message) => log(`[playbook:chatgpt] ${message}`),
  });
  return { response: result.response, model: result.model, tookMs: result.tookMs };
}

// The browser's cookies for one direct request's URL, read by the extension. They stay in memory
// for that request: nothing here logs or stores them. The extension refuses for an incognito tab,
// whose cookies are not the profile's, so the tab sends that request.
async function readDirectCookies(request, url, sourceTabId) {
  const reply = await requestExtensionOrThrow(request, "playbook.direct", { type: "GET_DIRECT_REQUEST_CONTEXT", url, sourceTabId }, 10000);
  return { cookies: Array.isArray(reply.cookies) ? reply.cookies : [], userAgent: reply.userAgent };
}

async function runHostPlaybook(msg, request) {
  const params = msg.params?.args || {};
  const resolved = resolveOp(params.playbook, params.op, {
    cwd: request.context?.isRemote ? process.cwd() : params.projectDir || process.cwd(),
    pinBuiltIn: params.pinBuiltIn === true,
  });
  const { playbook } = resolved;
  if (params.delayMs !== undefined && params.each === undefined) throw new Error("--delay-ms spaces the runs of --each; add --each <list-op>:<field>");
  const op = params.each === undefined ? resolved.op : eachChain(playbook, resolved.op, params.each, { delayMs: params.delayMs });
  if (params.dryRun && !op.request && !op.open) throw new Error(`--dry-run shows ops with request or open; ${playbook.id} ${op.id} has ${op.chain ? "a chain" : "a run list"}`);
  const { args: runArgs, url, pages } = stepInputs(playbook, op, params.args || {});
  if (params.dryRun) return dryRunOp({ playbook, op, args: runArgs, url });
  // An op on an excluded site is refused before anything is sent; its tab steps, direct cookie
  // reads and captures are each refused again where they reach the extension.
  const targets = op.chain ? op.chain.map((step) => playbook.ops.get(step.op)).filter(Boolean) : [op];
  const opUrls = [url, ...targets.flatMap((target) => [...(target.origins || []), target.request?.url, target.open])].filter(Boolean);
  refuseSiteUrls(request, opUrls);
  // An op without a site (surf use page read) runs on the tab as it is: check the tab's site.
  if (opUrls.length === 0) await refuseSiteTab(request, request.target?.tabId ?? msg.tabId);
  // Before anything is sent: a write, or a chain with a write step, needs --write. The refusal
  // names the method and URL as the op writes them, so no input value is printed.
  const unsent = (op.chain ? op.chain.map((step) => playbook.ops.get(step.op)) : [op]).find((target) => target?.effect === "write" && target.safety.authorization === "explicit");
  if (unsent && params.write !== true) {
    const request = unsent.request || unsent.run?.find((strategy) => strategy.request)?.request;
    throw new Error(`refused: ${playbook.id} ${unsent.id} is a write (${request ? `${request.method || "GET"} ${request.url}` : `on ${unsent.open || "its page"}`}); add --write to send it`);
  }
  // Each write send (a chain's or --each's, once per record) has its own duplicate guard.
  const guard = ({ op: target, args: targetArgs, url: targetUrl }) => {
    const receipt = reserveReceipt({
      playbookId: playbook.id,
      op: target,
      args: targetUrl === undefined ? targetArgs : { ...targetArgs, url: targetUrl },
      repeat: params.repeat === true,
      retryAttempt: params.retryAttempt,
      overrideInDoubt: params.overrideInDoubt === true,
    });
    return {
      attemptId: receipt?.attemptId,
      beforeDispatch: async () => updateReceipt(receipt, "dispatched"),
      afterDispatch: async ({ status, error, answered }) => updateReceipt(receipt, status, { error, answered }),
    };
  };
  const report = (event) => {
    appendActivity(event);
    appendRecordEvent(event, { target: recordEventTarget(request) });
  };
  const run = (target, args = runArgs) => (target.chain ? runChain : target.run ? runPlaybookOp : runOp)({
    playbook,
    op: target,
    args,
    url,
    pages,
    env: { ...process.env, ...params.env },
    readCookies: (url) => readDirectCookies(request, url, request.target?.tabId ?? msg.tabId),
    signal: request.signal,
    executeTool: (tool, args) => executeMappedHostTool(request, tool, args, msg.tabId),
    executeNative: (handler, args, options) => executeNativePlaybook(request, handler, args, options),
    sleep: (ms) => abortableDelay(ms, request.signal),
    onEvent: report,
    ...(target.run ? guard({ op: target, args }) : { guard }),
    allowScript: params.allowScript === true,
  });
  // A read that fails on shape is rebuilt from its source and run again (op-pipeline.cjs).
  const tabId = request.target?.tabId ?? msg.tabId;
  const recording = activeRecords().some((record) => record.tabId === tabId);
  const noRepair = params.noRepair === true ? "--no-repair" : recording ? "a playbook record is open on this tab" : undefined;
  const result = await runWithRepair({ run, playbook, op, args: runArgs, url, noRepair, tabId, ...pipelineContext(request, tabId) });
  if (params.format === undefined) return result;
  return { ...result, value: formatRecords(result.value, params.format, { markdown: op.markdown, args: runArgs }) };
}

// network.wait, network.replay, collect: composed host tools over the mapped extension tools.
async function runHarvestTool(tool, args, msg, request) {
  const executeTool = (name, toolArgs) => executeMappedHostTool(request, name, toolArgs, msg.tabId);
  const sleep = (ms) => abortableDelay(ms, request.signal);
  if (tool === "network.wait") {
    const seconds = args.timeout === undefined ? 30 : Number(args.timeout);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--timeout must be a positive number of seconds");
    return JSON.stringify(await waitForResponse({ executeTool, sleep, match: args.match, open: args.open, timeoutMs: seconds * 1000 }));
  }
  if (tool === "network.replay") {
    if (typeof args.id !== "string" || !args.id) throw new Error("network.replay requires a request id");
    const allowPost = args["allow-post"] === true || args.allowPost === true;
    return JSON.stringify(await replay({ executeTool, sleep, id: args.id, set: args.set, allowPost }));
  }
  const spec = { item: args.item, key: args.key, fields: args.fields, open: args.open, maxItems: args.max, idleRounds: args.idle, expand: args.expand };
  const records = await runCollect({ executeTool, sleep, spec: Object.fromEntries(Object.entries(spec).filter(([, value]) => value !== undefined)) });
  return formatRecords(records, args.format ?? "json");
}

const RECORD_TRACE_LIMIT = 500;
// What each active record's tab was given to type or pick, kept in memory until its stop, where
// the values become the op's inputs. Records on disk keep them redacted.
const recordTyped = new Map();

// What the op pipeline uses to drive the tab and the extension.
function pipelineContext(request, tabId) {
  return {
    executeTool: (tool, args) => executeMappedHostTool(request, tool, args, tabId),
    readCookies: (url) => readDirectCookies(request, url, tabId),
    callExtension: (message) => requestExtensionOrThrow(request, request.tool, message),
    signal: request.signal,
    sleep: (ms) => abortableDelay(ms, request.signal),
    onEvent: appendActivity,
  };
}

// surf hook: opens the URL with capture on, runs the --do steps, and makes the op from what it sent.
async function runHook(msg, request) {
  const params = msg.params?.args || {};
  const tabId = request.target?.tabId ?? msg.tabId;
  if (activeRecords().some((record) => record.tabId === tabId)) {
    throw new Error("a playbook record is open on this tab; stop it (surf pb record stop) before running surf hook");
  }
  // Refused before capture starts on the tab; the hook's navigation would be refused too.
  refuseSiteUrls(request, [params.url]);
  const context = pipelineContext(request, tabId);
  const capture = await captureHook({ url: params.url, steps: params.steps || [], tabId, ...context });
  const source = { url: params.template, goal: params.goal, ...(params.do ? { do: params.do } : {}), ...(params.match === undefined ? {} : { match: params.match }) };
  return makeOp({ capture, goal: params.goal, samples: params.samples, typed: params.typed, template: params.template, match: params.match, site: params.site, op: params.op, source, dryRun: params.dryRun === true, keepBody: params.keepBody === true, ...context });
}

// Who a command's events belong to. Tab and window commands resolve no tab target, so they go by
// the caller's session.
function recordEventTarget(request) {
  if (request.target) return { session: request.target.session, tabId: request.target.tabId };
  return { browser: true, session: request.callerSession };
}

// Each record belongs to the session (or, without one, the tab) that started it.
async function handleRecordRequest(tool, args, msg, request) {
  const target = { session: request.target?.session, tabId: request.target?.tabId ?? msg.tabId };
  const stopCapture = (record) => Promise.all([
    record.capture.network && requestCallExtension(request, tool, { type: "STOP_NETWORK_CAPTURE", tabId: record.tabId }, 30000, true).catch(() => {}),
    record.capture.watch && requestCallExtension(request, tool, { type: "STOP_PLAYBOOK_WATCH", tabId: record.tabId }, 30000, true).catch(() => {}),
  ]);
  if (tool === "playbook.record.start") {
    let record = startRecord({ ...args, tabId: target.tabId, session: target.session });
    try {
      const context = await requestCallExtension(request, tool, {
        type: "GET_PLAYBOOK_RECORD_CONTEXT",
        tabId: record.tabId,
      });
      record = updateRecordContext(record.id, {
        tabId: context._resolvedTabId || record.tabId,
        origin: context.origin,
      });
      if (record.capture.network) {
        const result = await requestCallExtension(request, tool, { type: "START_NETWORK_CAPTURE", tabId: record.tabId, bodyMode: "text" });
        record = updateRecordContext(record.id, { tabId: result._resolvedTabId || record.tabId });
      }
      if (record.capture.watch) {
        const result = await requestCallExtension(request, tool, { type: "START_PLAYBOOK_WATCH", tabId: record.tabId, includeInputValues: record.redaction.includeInputValues });
        record = updateRecordContext(record.id, { tabId: result._resolvedTabId || record.tabId });
      }
      return record;
    } catch (error) {
      await stopCapture(record);
      discardRecord({ target: { session: record.session, tabId: record.tabId } });
      throw error;
    }
  }
  if (tool === "playbook.record.status") return recordStatus({ target });
  if (tool === "playbook.record.mark") return markRecord(args.label, { target });
  if (tool === "playbook.record.pause") return pauseRecord({ target });
  if (tool === "playbook.record.resume") return resumeRecord({ target });
  if (tool === "playbook.record.discard") {
    await stopCapture(requireRecordFor(target));
    return discardRecord({ target });
  }
  if (tool === "playbook.record.stop") {
    const record = requireRecordFor(target);
    let result;
    let hook;
    if (record.capture.network) {
      try {
        result = await requestExtensionOrThrow(request, tool, { type: "READ_NETWORK_REQUESTS", tabId: record.tabId, full: true, limit: RECORD_TRACE_LIMIT });
      } catch (error) {
        // The record's tab may be closed; the record still stops, without a trace.
        result = { error };
      }
    }
    const entries = result?.entries && traceEntriesForRecord(record, result.entries);
    // Without --draft, stop runs the op pipeline on what the record captured. A weak pick leaves the
    // record open, so stop --match can pick again.
    if (entries && args.draft !== true) {
      const context = pipelineContext(request, record.tabId);
      hook = await readPage(context)
        .then((page) => makeOp({ capture: { entries, pageUrl: page.url, pageText: page.text, secrets: page.secrets }, typed: recordTyped.get(record.id), match: args.match, keepBody: args.keepBody === true, recorded: true, site: record.site, op: record.op, source: { url: page.url, ...(args.match === undefined ? {} : { match: args.match }) }, ...context }))
        .catch((error) => ({ status: "error", exitCode: 1, error: error.message }));
      // A weak pick, or a --match that holds no request, leaves the record open to pick again.
      if (hook.status === "weak") return { record: { id: record.id, status: record.status }, hook };
      // So does a body refused for a secret it still holds, to stop again with --keep-body.
      if (hook.refused === "keep-body") return { record: { id: record.id, status: record.status }, hook: { ...hook, error: `${hook.error}; record ${record.id} is still open: run surf pb record stop --keep-body to save it, or surf pb record discard` } };
      if (args.match !== undefined && !hook.picked) {
        return { record: { id: record.id, status: record.status }, hook: { ...hook, error: `${hook.error}; record ${record.id} is still open: run surf pb record stop --match with another part of the URL` } };
      }
    }
    if (entries) {
      attachNetworkTrace(record.id, entries, undefined, {
        capture: result.capture,
        ...(result.entries.length >= RECORD_TRACE_LIMIT ? { truncatedAt: RECORD_TRACE_LIMIT } : {}),
      });
    }
    await stopCapture(record);
    recordTyped.delete(record.id);
    const stopped = stopRecord({ target: { session: record.session, tabId: record.tabId }, draft: args.draft === true });
    const warnings = [...(stopped.warnings || []), ...(result?.error ? [`the network trace could not be read: ${result.error.message || result.error}`] : [])];
    if (hook?.status === "error") hook = { ...hook, error: `${hook.error}; record ${record.id} stopped, its trace saved` };
    return { ...stopped, ...(hook ? { hook } : {}), ...(warnings.length > 0 ? { warnings } : {}) };
  }
  throw new Error(`Unknown record command: ${tool}`);
}

const sessionManager = new HostSessionManager({
  audit: auditSession,
  onTimeout(context, request) {
    pendingToolRequests.hardDeadline(request);
    const response = {
      type: "tool_response",
      id: request.id,
      error: { content: [{ type: "text", text: "Request timed out" }] },
    };
    cleanupRequestTransfers(request)
      .then(() => {
        releaseBrowserAdmission(request);
        sessionManager.complete(context, request.id, "hard-timeout");
        if (!context.closed) return sendSocket(context.socket, response);
      })
      .catch((error) => log(`Error settling timed-out request: ${error.message}`));
  },
});

async function discardRequestTransfers(message, state) {
  if (!state) return;
  const ids = [];
  for (const entry of message?._surfTransfers?.uploads || []) if (typeof entry?.transferId === "string") ids.push(entry.transferId);
  for (const entry of message?._surfTransfers?.downloads || []) if (typeof entry?.transferId === "string") ids.push(entry.transferId);
  await Promise.all([...new Set(ids)].map((id) => state.discardCompleted(id)));
}

async function applyRequestTransfers(msg, request, transferState, getTransferState) {
  if (!request.context?.isRemote) return;
  const materialized = await materializeRemoteTool({
    tool: request.tool,
    args: msg.params?.args || {},
    metadata: msg._surfTransfers,
    pathRefs: msg._surfPaths || [],
    transferState,
    getTransferState,
  });
  request.transferState = materialized.transferState;
  request.outputTransfers = materialized.outputTransfers;
  request.pathRewrites = materialized.pathRewrites;
  request.transferCleanup = materialized.transferCleanup;
  msg.params = { ...msg.params, args: materialized.args };
}

async function cleanupRequestTransfers(request) {
  if (!request || request.transferCleanupStarted) return request?.transferCleanupPromise;
  request.transferCleanupStarted = true;
  const paths = request.transferCleanup || [];
  request.transferCleanup = [];
  request.transferCleanupPromise = cleanupFilePaths(paths);
  await request.transferCleanupPromise;
  return request.transferCleanupPromise;
}

function completeOwnedRequest(context, id, outcome) {
  const request = context?.activeRequest;
  if (!request || request.id !== id) return Promise.resolve();
  if (request.pendingEntries?.size && !request.hardBoundary) {
    if (request.completionRequested) return request.completionPromise;
    request.completionRequested = true;
    request.completionOutcome = outcome;
    request.completionPromise = new Promise((resolve) => {
      pendingToolRequests.onDrain(request, () => {
        releaseBrowserAdmission(request);
        sessionManager.complete(context, id, request.completionOutcome);
        resolve();
      });
    });
    return request.completionPromise;
  }
  releaseBrowserAdmission(request);
  sessionManager.complete(context, id, outcome);
  return Promise.resolve();
}

async function sendRequestDownloads(context, request, result) {
  if (!request) return result;
  for (const output of request.outputTransfers || []) {
    await streamFileDownload({
      writer: { send: (frame) => sendSocket(context.socket, frame) },
      state: request.transferState,
      filePath: output.path,
      transferId: output.transferId,
      original: output.original,
    });
  }
  return rewriteTransferPaths(result, request.pathRewrites || []);
}

// A long tree would flood an agent's context, so reply with the first part and keep
// the full tree in a private file. Remote clients cannot read host files. Semantic
// commands parse every line, so their observations stay whole.
async function truncatePageRead(context, request, output) {
  if (!["page.read", "read_page"].includes(request?.tool) || typeof output?.pageContent !== "string" || output.semanticObservation !== undefined) return output;
  const limit = Number(request.args?.["max-bytes"] ?? 50_000);
  const full = Buffer.from(output.pageContent);
  if (full.length <= limit) return output;
  const lineEnd = full.lastIndexOf(10, limit);
  const kept = full.subarray(0, lineEnd > 0 ? lineEnd : limit).toString("utf8");
  let note = `[Truncated: showing ${Buffer.byteLength(kept)} of ${full.length} bytes.`;
  if (!context?.isRemote) {
    const fullPath = path.join(SURF_TMP, `surf-read-${crypto.randomUUID()}.txt`);
    await fs.promises.writeFile(fullPath, full, { mode: 0o600, flag: "wx" });
    note += ` Full tree: ${fullPath}.`;
  }
  note += " Raise the limit with --max-bytes <n>, or narrow with --ref <ref> or --depth <n>.]";
  return { ...output, pageContent: `${kept}\n\n${note}` };
}

// Page text gets the same treatment as the tree: a marked cut, with the full text
// in a private file for local clients.
async function truncatePageTextResult(context, request, output) {
  if (!["page.read", "page.text", "get_page_text"].includes(request?.tool) || typeof output?.text !== "string" || output.semanticObservation !== undefined) return output;
  const maxBytes = request.tool === "page.read" && request.args?.["max-bytes"] !== undefined ? Number(request.args["max-bytes"]) : undefined;
  const fullPath = context?.isRemote ? undefined : path.join(SURF_TMP, `surf-text-${crypto.randomUUID()}.txt`);
  const cut = truncatePageText(output.text, { maxBytes, fullPath });
  if (!cut.truncated) return output;
  if (fullPath) await fs.promises.writeFile(fullPath, output.text, { mode: 0o600, flag: "wx" });
  return { ...output, text: cut.text, truncated: cut.truncated };
}

const savedOpsNotice = createSavedOpsNotice();

// The saved ops for the site a CLI `go` or `tab.switch` lands on, the first time its session lands there.
async function savedOpsFor(request, output) {
  if (request?.savedOpsCwd === undefined) return null;
  try {
    return await savedOpsNotice({
      session: request.target?.session || request.callerSession,
      cwd: request.savedOpsCwd,
      pageUrl: async () => (request.tool === "navigate" ? (await inspectBrowserTab(request, request.target?.tabId)).url : output?.url),
    });
  } catch (error) {
    log(`Saved ops lookup failed: ${error.message}`);
    return null;
  }
}

function sendToolResponse(socket, id, result, error) {
  const context = socketContexts.get(socket);
  if (context && !sessionManager.canRespond(context, id)) return;
  const request = context?.activeRequest;
  let finalError = error;
  (async () => {
    let output = result;
    try {
      if (!error) output = await sendRequestDownloads(context, request, result);
      if (!error) output = await truncatePageRead(context, request, output);
      if (!error) output = await truncatePageTextResult(context, request, output);
      if (!error && output?.semanticObservation?.identity && request?.target) {
        output.semanticObservation.identity.browserEpoch = request.target.browserEpoch;
      }
    } catch (transferFailure) {
      finalError = transferFailure.message;
    }
    const formattedError = finalError ? formatToolError(finalError) : null;
    let pageChanges;
    if (!formattedError && output?.pageChanges) ({ pageChanges, ...output } = output);
    if (formattedError && request) {
      const rewrittenMessage = rewriteTransferPaths(
        formattedError.content[0].text,
        request.pathRewrites || [],
      );
      formattedError.content[0].text = rewrittenMessage;
      if (formattedError.message) formattedError.message = rewrittenMessage;
    }
    if (request?.tool && !request.tool.startsWith("playbook.")) {
      const metadata = commandMetadata(request.tool);
      if (metadata.recordable) {
        const event = {
          type: finalError ? "tool.failed" : "tool.completed",
          command: metadata.name,
          argsRedacted: redactCommandArgs(request.tool, request.args || {}),
          startedAt: request.activityStartedAt || new Date().toISOString(),
          endedAt: new Date().toISOString(),
          resultSummary: finalError ? "failed" : "success",
        };
        appendActivity(event);
        const target = recordEventTarget(request);
        const typed = finalError || metadata.effect !== "page-write" ? [] : [request.args?.text, request.args?.value, request.args?.values].flat().filter((value) => typeof value === "string" && value);
        if (appendRecordEvent(event, { target }) && typed.length > 0) {
          const { id } = recordStatus({ target });
          if (id) recordTyped.set(id, [...(recordTyped.get(id) || []), ...typed]);
        }
      }
    }
    await cleanupRequestTransfers(request);
    if (request?.settled) return;
    const savedOps = finalError || request?.signal.aborted ? null : await savedOpsFor(request, output);
    const outcome = request?.signal.aborted
      ? (request.tombstoned ? "cleanup-settled" : "cancelled")
      : finalError ? "error" : "completed";
    await completeOwnedRequest(context, id, outcome);
    // The CLI compares these versions with its own and warns on stderr when they differ.
    const response = {
      type: "tool_response",
      id,
      versions: { host: HOST_VERSION, extension: browserIdentity?.extensionVersion ?? null },
    };
    if (request?.target) {
      response.target = {
        source: request.target.source,
        session: request.target.session,
        tabId: request.target.tabId,
        windowId: request.target.windowId,
        browserEpoch: request.target.browserEpoch,
        queuedMs: request.queuedMs || 0,
      };
    }
    if (request?.notice) response.notice = request.notice;
    if (pageChanges) response.pageChanges = pageChanges;
    if (savedOps) response.savedOps = savedOps;
    if (formattedError) response.error = formattedError;
    else {
      response.result = { content: formatToolContent(output, log) };
      // A js result's text is its value alone, for every reader (extract, do); its hint goes beside it.
      if (typeof output?.output === "string" && output._hint) response.hint = output._hint;
      if (output?.truncated) response.truncated = output.truncated;
      if (request?.tool === "tab.new" && Number.isInteger(output?.tabId) && output.tabId > 0) {
        response.result.tabId = output.tabId;
      }
    }
    if (!context?.closed) {
      await sendSocket(socket, response).catch((sendError) => {
        if (sendError.code !== "FRAME_TOO_LARGE") throw sendError;
        // Too large for one frame: the CLI gets an error now instead of waiting out its timeout.
        const { result: _result, truncated: _truncated, ...rest } = response;
        // An op's --fields and --limit trim in the CLI, after the result arrives, so they can't help
        // here; with --each, --limit caps the runs in the host and does.
        const extract = "or narrow the op's extract (records, fields) in its file";
        const less = !request?.tool?.startsWith("playbook.") ? "ask for less"
          : request.args?.each !== undefined ? `ask for less: fewer --each runs (--limit), fewer --pages, ${extract}`
          : `--limit and --fields trim it only after it arrives (unless the op takes them as inputs), so ask for less: fewer --pages, ${extract}`;
        const text = `the result is ${(sendError.bytes / 1e6).toFixed(1)} MB, over the ${MAX_FRAME_BYTES / 1024 / 1024} MiB the host can send the CLI; ${less}`;
        return sendSocket(socket, { ...rest, error: { content: [{ type: "text", text }] } });
      });
    }
  })().catch((sendError) => log(`Error sending tool_response: ${sendError.message}`));
}

function stopActiveStream(streamId, { notifyExtension = true } = {}) {
  const stream = activeStreams.get(streamId);
  if (!stream) return;
  activeStreams.delete(streamId);
  sessionManager.stopStream(socketContexts.get(stream.socket));
  if (notifyExtension) writeMessage({ type: "STREAM_STOP", streamId });
}

async function resolveStreamRequest(msg) {
  const tool = msg.streamType === "STREAM_CONSOLE" ? "console" : "network";
  const controller = new AbortController();
  const request = { tool, signal: controller.signal };
  const classification = classifyTool(tool, msg.options || {});
  const { target } = await resolveRequestTarget(msg, request, classification);
  if (!target?.tabId) throw surfError("target_required", `${tool} stream requires a resolved tab`);
  return target;
}

function handleStreamRequest(msg, socket, target) {
  const { streamType, options, id: originalId } = msg;
  const tabId = target.tabId;
  const streamId = ++requestCounter;

  activeStreams.set(streamId, {
    socket,
    originalId,
    streamType,
    tabId,
    windowId: target.windowId,
    session: target.session,
  });

  writeMessage({
    type: streamType,
    streamId,
    options: options || {},
    tabId,
    strictTarget: target.strict === true,
  });

  sendSocket(socket, {
    type: "stream_started",
    streamId,
    target: {
      source: target.source,
      session: target.session,
      tabId: target.tabId,
      windowId: target.windowId,
      browserEpoch: target.browserEpoch,
    },
  }, { stream: true }).catch((error) => {
    log(`Error sending stream_started: ${error.message}`);
    stopActiveStream(streamId);
    socket.destroy(error);
  });
}

function handleToolRequest(msg, socket, requestContext = requestStorage.getStore()) {
  const writeMessage = (message) => sendOwnedExtensionMessage(requestContext, message);
  const { method, params } = msg;
  const originalId = msg.id || null;
  
  if (method !== "execute_tool") {
    sendToolResponse(socket, originalId, null, `Unknown method: ${method}`);
    return;
  }
  
  const { tool, args } = params || {};
  const rawTabId = msg.tabId || params?.tabId || args?.tabId;
  const tabId = rawTabId !== undefined ? parseInt(rawTabId, 10) : undefined;
  const rawWindowId = msg.windowId || params?.windowId || args?.windowId;
  const windowId = rawWindowId !== undefined ? parseInt(rawWindowId, 10) : undefined;
  
  // Validate parsed IDs
  if (tabId !== undefined && isNaN(tabId)) {
    sendToolResponse(socket, originalId, null, "tabId must be a number");
    return;
  }
  if (windowId !== undefined && isNaN(windowId)) {
    sendToolResponse(socket, originalId, null, "windowId must be a number");
    return;
  }
  
  if (!tool) {
    sendToolResponse(socket, originalId, null, "No tool specified");
    return;
  }

  requestContext.args = args || {};
  requestContext.activityStartedAt = new Date().toISOString();
  if (msg.savedOps && ["navigate", "tab.switch"].includes(tool)) {
    const projectDir = msg.savedOps.projectDir;
    requestContext.savedOpsCwd = requestContext.context?.isRemote || typeof projectDir !== "string" ? process.cwd() : projectDir;
  }
  if (!tool.startsWith("playbook.")) journalCommand(tool, args || {}, { tabId });
  if (tool.startsWith("session.")) {
    handleBrowserSessionCommand(tool, args || {}, requestContext)
      .then((result) => sendToolResponse(socket, originalId, result, null))
      .catch((error) => sendToolResponse(socket, originalId, null, error));
    return;
  }
  if (["tab.name", "tabs_register", "tab.unname", "tabs_unregister", "tab.named", "tabs_list_named"].includes(tool)) {
    handleNamedTabCommand(tool, args || {}, requestContext)
      .then((result) => sendToolResponse(socket, originalId, result, null))
      .catch((error) => sendToolResponse(socket, originalId, null, error));
    return;
  }
  if (tool === "playbook.run" || tool === "playbook.hook") {
    (tool === "playbook.run" ? runHostPlaybook : runHook)(msg, requestContext)
      .then((result) => sendToolResponse(socket, originalId, { output: JSON.stringify(result) }, null))
      // A hook error keeps its code (restricted_target when Chrome refuses the debugger).
      .catch((error) => sendToolResponse(socket, originalId, null, tool === "playbook.hook" ? error : error.message));
    return;
  }
  if (tool.startsWith("playbook.record.")) {
    handleRecordRequest(tool, args || {}, msg, requestContext)
      .then((result) => sendToolResponse(socket, originalId, result, null))
      .catch((error) => sendToolResponse(socket, originalId, null, error.message));
    return;
  }
  if (tool === "network.wait" || tool === "network.replay" || tool === "collect") {
    runHarvestTool(tool, args || {}, msg, requestContext)
      .then((output) => sendToolResponse(socket, originalId, { output }, null))
      .catch((error) => sendToolResponse(socket, originalId, null, error));
    return;
  }
  if (tool.startsWith("archive.")) {
    archive.run(tool, args || {}, archiveContext(requestContext))
      .then((result) => sendToolResponse(socket, originalId, { output: JSON.stringify(result) }, null))
      .catch((error) => sendToolResponse(socket, originalId, null, error));
    return;
  }
  if (tool.startsWith("video.")) {
    handleVideoRequest(tool, args || {}, msg, requestContext)
      .then((result) => sendToolResponse(socket, originalId, result, null))
      .catch((error) => sendToolResponse(socket, originalId, null, error));
    return;
  }
  
  const extensionMsg = mapToolToMessage(tool, args, tabId);
  if (!extensionMsg) {
    sendToolResponse(socket, originalId, null, `Unknown tool: ${tool}`);
    return;
  }
  if (args?.pageChanges) extensionMsg.pageChanges = args.pageChanges;
  // An action can open a native dialog, which Chrome reports only to an attached debugger.
  if (PAGE_CHANGES_TOOLS.includes(tool)) extensionMsg.watchDialogs = true;
  if (requestContext.target?.strict) extensionMsg.strictTarget = true;
  applyFrameContextToMessage(requestContext, extensionMsg);
  try {
    applySemanticExpectedIdentity(requestContext, extensionMsg, args);
  } catch (error) {
    sendToolResponse(socket, originalId, null, error);
    return;
  }
  
  if (extensionMsg.type === "UNSUPPORTED_ACTION") {
    sendToolResponse(socket, originalId, null, extensionMsg.message);
    return;
  }
  
  if (extensionMsg.type === "LOCAL_WAIT") {
    require("./abort.cjs").abortableDelay(extensionMsg.seconds * 1000, requestContext.signal)
      .then(() => sendToolResponse(socket, originalId, { success: true }, null))
      .catch((error) => sendToolResponse(socket, originalId, null, error.message));
    return;
  }

  if (extensionMsg.type.startsWith("ORACLE_")) {
    Promise.resolve(oracleHost.handle(requestContext, extensionMsg))
      .then((result) => sendToolResponse(socket, originalId, result, null))
      .catch((error) => sendToolResponse(socket, originalId, null, error));
    return;
  }
  
  if (extensionMsg.type === "BATCH_EXECUTE") {
    executeBatch(extensionMsg.actions, extensionMsg.tabId, socket, originalId, requestContext);
    return;
  }
  
  if (extensionMsg.type === "AI_ANALYZE") {
    if (!extensionMsg.query || !extensionMsg.query.trim()) {
      sendToolResponse(socket, originalId, null, "Query is required for AI analysis");
      return;
    }
    
    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      sendToolResponse(socket, originalId, null, "GOOGLE_API_KEY environment variable not set. Export it with: export GOOGLE_API_KEY='your-key'");
      return;
    }
    
    requestCallExtension(
      requestContext,
      "read_page",
      { type: "READ_PAGE", options: { filter: "interactive" }, tabId: extensionMsg.tabId },
      45000,
    ).then(async (pageResult) => {
      if (pageResult.error) throw new Error(`Failed to read page: ${pageResult.error}`);
      const pageContent = pageResult.pageContent || "";
      if (!pageContent) throw new Error("No page content available");
      const gemini = getGeminiClient(apiKey);
      const result = await gemini.analyze(extensionMsg.query, pageContent, { mode: extensionMsg.mode, signal: requestContext.signal });
      return result.mode === "find"
        ? { ref: result.content === "NOT_FOUND" ? null : result.content, mode: result.mode, aiResult: true }
        : { content: result.content, mode: result.mode, aiResult: true };
    }).then((result) => sendToolResponse(socket, originalId, result, null)).catch((err) => {
      sendToolResponse(socket, originalId, null, err.message);
    });
    return;
  }
  
  if (extensionMsg.type === "CHATGPT_QUERY") {
    const { query, model, withPage, file, timeout } = extensionMsg;
    
    queueAiRequest(async () => {
      let pageContext = null;
      if (withPage) {
        const pageResult = await requestCallExtension(
          requestContext,
          "read_page",
          { type: "GET_PAGE_TEXT", tabId: extensionMsg.tabId },
          45000,
        );
        if (pageResult && !pageResult.error) {
          pageContext = {
            url: pageResult.url,
            text: truncatePageText(pageResult.text || pageResult.pageContent || "").text
          };
        }
      }
      
      let fullPrompt = query;
      if (pageContext) {
        fullPrompt = `Page: ${pageContext.url}\n\n${pageContext.text}\n\n---\n\n${query}`;
      }
      
      const result = await chatgptClient.query({
        prompt: fullPrompt,
        signal: requestContext.signal,
        model,
        file,
        timeout,
        getCookies: () => requestCallExtension(
          requestContext,
          "get_cookies",
          { type: "GET_CHATGPT_COOKIES" },
        ),
        createTab: () => requestCallExtension(
          requestContext,
          "create_tab",
          { type: "CHATGPT_NEW_TAB" },
        ),
        closeTab: (tabIdToClose) => requestCallExtension(requestContext, "close_tab", { type: "CHATGPT_CLOSE_TAB", tabId: tabIdToClose }, 45000, true),
        cdpEvaluate: (tabId, expression) => requestCallExtension(
          requestContext,
          "cdp_evaluate",
          { type: "CHATGPT_EVALUATE", tabId, expression },
        ),
        cdpCommand: (tabId, method, params) => requestCallExtension(
          requestContext,
          "cdp_command",
          { type: "CHATGPT_CDP_COMMAND", tabId, method, params },
        ),
        uploadFile: (tabId, filePaths) => requestCallExtension(
          requestContext,
          "upload_file",
          buildProviderUploadMessage("chatgpt", tabId, filePaths),
        ),
        log: (msg) => log(`[chatgpt] ${msg}`)
      });
      
      return result;
    }).then((result) => {
      sendToolResponse(socket, originalId, {
        response: result.response,
        model: result.model,
        tookMs: result.tookMs
      }, null);
    }).catch((err) => {
      sendToolResponse(socket, originalId, null, err.message);
    });
    
    return;
  }
  
  if (extensionMsg.type === "PERPLEXITY_QUERY") {
    const { query, mode, model, withPage, timeout } = extensionMsg;
    
    queueAiRequest(async () => {
      let pageContext = null;
      if (withPage) {
        const pageResult = await requestCallExtension(
          requestContext,
          "read_page",
          { type: "GET_PAGE_TEXT", tabId: extensionMsg.tabId },
          45000,
        );
        if (pageResult && !pageResult.error) {
          pageContext = {
            url: pageResult.url,
            text: truncatePageText(pageResult.text || pageResult.pageContent || "").text
          };
        }
      }
      
      let fullPrompt = query;
      if (pageContext) {
        fullPrompt = `Page: ${pageContext.url}\n\n${pageContext.text}\n\n---\n\n${query}`;
      }
      
      const result = await perplexityClient.query({
        prompt: fullPrompt,
        signal: requestContext.signal,
        mode: mode || 'search',
        model,
        timeout: timeout || 120000,
        createTab: () => requestCallExtension(
          requestContext,
          "create_tab",
          { type: "PERPLEXITY_NEW_TAB" },
        ),
        closeTab: (tabIdToClose) => requestCallExtension(requestContext, "close_tab", { type: "PERPLEXITY_CLOSE_TAB", tabId: tabIdToClose }, 45000, true),
        cdpEvaluate: (tabId, expression) => requestCallExtension(
          requestContext,
          "cdp_evaluate",
          { type: "PERPLEXITY_EVALUATE", tabId, expression },
        ),
        cdpCommand: (tabId, method, params) => requestCallExtension(
          requestContext,
          "cdp_command",
          { type: "PERPLEXITY_CDP_COMMAND", tabId, method, params },
        ),
        log: (msg) => log(`[perplexity] ${msg}`)
      });
      
      return result;
    }).then((result) => {
      sendToolResponse(socket, originalId, {
        response: result.response,
        sources: result.sources,
        url: result.url,
        mode: result.mode,
        model: result.model,
        tookMs: result.tookMs
      }, null);
    }).catch((err) => {
      sendToolResponse(socket, originalId, null, err.message);
    });
    
    return;
  }
  
  if (extensionMsg.type === "GEMINI_QUERY") {
    const { query, model, withPage, file, generateImage, editImage, output, youtube, aspectRatio, timeout } = extensionMsg;
    
    queueAiRequest(async () => {
      // 1. Get page context if requested
      let pageContext = null;
      if (withPage) {
        const pageResult = await requestCallExtension(
          requestContext,
          "get_page_text",
          { type: "GET_PAGE_TEXT", tabId: extensionMsg.tabId },
          45000,
        );
        if (pageResult && !pageResult.error) {
          pageContext = {
            url: pageResult.url,
            text: truncatePageText(pageResult.text || pageResult.pageContent || "").text
          };
        }
      }
      
      // 2. Build full prompt
      let fullPrompt = query || "";
      if (pageContext) {
        fullPrompt = `Page: ${pageContext.url}\n\n${pageContext.text}\n\n---\n\n${fullPrompt}`;
      }
      
      // 3. Call Gemini client
      const result = await geminiClient.query({
        prompt: fullPrompt,
        signal: requestContext.signal,
        model: model || "gemini-3.1-pro",
        file,
        generateImage,
        editImage,
        output,
        youtube,
        aspectRatio,
        timeout: timeout || 300000,
        getCookies: () => requestCallExtension(
          requestContext,
          "get_cookies",
          { type: "GET_GOOGLE_COOKIES" },
        ),
        createTab: () => requestCallExtension(
          requestContext,
          "create_tab",
          { type: "GEMINI_NEW_TAB" },
        ),
        closeTab: (tabIdToClose) => requestCallExtension(requestContext, "close_tab", { type: "GEMINI_CLOSE_TAB", tabId: tabIdToClose }, 45000, true),
        jsEval: (tabId, code) => requestCallExtension(
          requestContext,
          "js_eval",
          { type: "EXECUTE_JAVASCRIPT", tabId, code },
        ),
        uploadFile: (tabId, filePaths) => requestCallExtension(
          requestContext,
          "upload_file",
          buildProviderUploadMessage("gemini", tabId, filePaths),
        ),
        fetchUrl: (url) => requestCallExtension(
          requestContext,
          "fetch_url",
          { type: "GEMINI_FETCH_URL", url },
        ),
        log: (msg) => log(`[gemini] ${msg}`)
      });
      
      return result;
    }).then((result) => {
      const response = { 
        response: result.response, 
        model: result.model, 
        tookMs: result.tookMs 
      };
      if (result.imagePath) {
        response.imagePath = result.imagePath;
      }
      sendToolResponse(socket, originalId, response, null);
    }).catch((err) => {
      sendToolResponse(socket, originalId, null, err.message);
    });
    
    return;
  }
  
  if (extensionMsg.type === "GROK_QUERY") {
    const { query, model, deepSearch, withPage, timeout } = extensionMsg;
    
    queueAiRequest(async () => {
      // 1. Get page context if requested
      let pageContext = null;
      if (withPage) {
        const pageResult = await requestCallExtension(
          requestContext,
          "get_page_text",
          { type: "GET_PAGE_TEXT", tabId: extensionMsg.tabId },
          45000,
        );
        if (pageResult && !pageResult.error) {
          pageContext = {
            url: pageResult.url,
            text: truncatePageText(pageResult.text || pageResult.pageContent || "").text
          };
        }
      }
      
      // 2. Build full prompt
      let fullPrompt = query || "";
      if (pageContext) {
        fullPrompt = `Page: ${pageContext.url}\n\n${pageContext.text}\n\n---\n\n${fullPrompt}`;
      }
      
      // 3. Call Grok client
      const result = await grokClient.query({
        prompt: fullPrompt,
        signal: requestContext.signal,
        model: model,
        deepSearch: deepSearch || false,
        timeout: timeout || 300000,
        getCookies: () => requestCallExtension(
          requestContext,
          "get_cookies",
          { type: "GET_TWITTER_COOKIES" },
        ),
        createTab: () => requestCallExtension(
          requestContext,
          "create_tab",
          { type: "GROK_NEW_TAB" },
        ),
        closeTab: (tabIdToClose) => requestCallExtension(requestContext, "close_tab", { type: "GROK_CLOSE_TAB", tabId: tabIdToClose }, 45000, true),
        cdpEvaluate: (tabId, expression) => requestCallExtension(
          requestContext,
          "cdp_evaluate",
          { type: "GROK_EVALUATE", tabId, expression },
        ),
        cdpCommand: (tabId, method, params) => requestCallExtension(
          requestContext,
          "cdp_command",
          { type: "GROK_CDP_COMMAND", tabId, method, params },
        ),
        log: (msg) => log(`[grok] ${msg}`)
      });
      
      return result;
    }).then((result) => {
      const response = { 
        response: result.response, 
        model: result.model, 
        tookMs: result.tookMs 
      };
      if (result.thinkingTime) {
        response.thinkingTime = result.thinkingTime;
      }
      if (result.deepSearch) {
        response.deepSearch = result.deepSearch;
      }
      if (result.partial) {
        response.partial = true;
      }
      if (result.warnings && result.warnings.length > 0) {
        response.warnings = result.warnings;
      }
      if (result.modelSelectionFailed) {
        response.modelSelectionFailed = true;
      }
      sendToolResponse(socket, originalId, response, null);
    }).catch((err) => {
      sendToolResponse(socket, originalId, null, err.message);
    });
    
    return;
  }
  
  if (extensionMsg.type === "GROK_VALIDATE") {
    const { saveModels } = extensionMsg;
    
    queueAiRequest(async () => {
      const result = await grokClient.validate({
        signal: requestContext.signal,
        getCookies: () => requestCallExtension(
          requestContext,
          "get_cookies",
          { type: "GET_TWITTER_COOKIES" },
        ),
        createTab: () => requestCallExtension(
          requestContext,
          "create_tab",
          { type: "GROK_NEW_TAB" },
        ),
        closeTab: (tabIdToClose) => requestCallExtension(
          requestContext,
          "close_tab",
          { type: "GROK_CLOSE_TAB", tabId: tabIdToClose },
          45000,
          true,
        ),
        cdpEvaluate: (tabId, expression) => requestCallExtension(
          requestContext,
          "cdp_evaluate",
          { type: "GROK_EVALUATE", tabId, expression },
        ),
        log: (msg) => log(`[grok:validate] ${msg}`)
      });
      
      return result;
    }).then((result) => {
      // If --save-models flag was passed and we found models, save them
      if (saveModels && result.models && result.models.length > 0) {
        // Convert scraped model names to selectable IDs.
        const modelMap = {};
        const defaultModels = Object.values(grokClient.DEFAULT_GROK_MODELS || {});
        result.models.forEach(name => {
          const nameLower = name.toLowerCase();
          const normalizedName = grokClient.normalizeGrokModelLabel(name);
          const knownModel = defaultModels.find(model => {
            const normalizedDefaultName = grokClient.normalizeGrokModelLabel(model.name);
            return normalizedName.includes(normalizedDefaultName) || normalizedDefaultName.includes(normalizedName);
          });
          // Match known model keywords to generate consistent short IDs
          let shortId;
          if (knownModel) shortId = knownModel.id;
          else if (nameLower.includes('expert')) shortId = 'expert';
          else if (nameLower.includes('fast')) shortId = 'fast';
          else if (nameLower.includes('auto')) shortId = 'auto';
          else shortId = nameLower.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          
          modelMap[shortId] = { id: shortId, name: name, desc: knownModel?.desc || "" };
        });
        const saveResult = grokClient.saveModels(modelMap);
        result.savedModels = saveResult;
      }
      sendToolResponse(socket, originalId, result, null);
    }).catch((err) => {
          sendToolResponse(socket, originalId, null, err.message);
        });

        return;
      }

      if (extensionMsg.type === "KIMI_QUERY") {
        const { query, model, withPage, timeout } = extensionMsg;

        queueAiRequest(async () => {
          // 1. Get page context if requested
          let pageContext = null;
          if (withPage) {
            const pageResult = await requestCallExtension(
              requestContext,
              "get_page_text",
              { type: "GET_PAGE_TEXT", tabId: extensionMsg.tabId },
              45000,
            );
            if (pageResult && !pageResult.error) {
              pageContext = {
                url: pageResult.url,
                text: truncatePageText(pageResult.text || pageResult.pageContent || "").text
              };
            }
          }

          // 2. Build full prompt
          let fullPrompt = query || "";
          if (pageContext) {
            fullPrompt = `Page: ${pageContext.url}\n\n${pageContext.text}\n\n---\n\n${fullPrompt}`;
          }

          // 3. Call Kimi client (uses generic browser primitives, no provider CDP types)
          const result = await kimiClient.query({
            prompt: fullPrompt,
            extractionPrompt: query,
            signal: requestContext.signal,
            model: model,
            timeout: timeout || 300000,
            createTab: () => requestCallExtension(
              requestContext,
              "create_tab",
              { type: "NEW_TAB", url: "https://www.kimi.com/" },
            ),
            closeTab: (tabIdToClose) => requestCallExtension(requestContext, "close_tab", { type: "CLOSE_TAB", tabId: tabIdToClose }, 45000, true),
            jsEval: (tabId, code) => requestCallExtension(
              requestContext,
              "js_eval",
              { type: "EXECUTE_JAVASCRIPT", tabId, code },
            ),
            log: (msg) => log(`[kimi] ${msg}`)
          });

          return result;
        }).then((result) => {
          const response = {
            response: result.response,
            model: result.model,
            tookMs: result.tookMs
          };
          if (result.partial) {
            response.partial = true;
          }
          if (result.warnings && result.warnings.length > 0) {
            response.warnings = result.warnings;
          }
          if (result.modelSelectionFailed) {
            response.modelSelectionFailed = true;
          }
          if (result.url) {
            response.url = result.url;
          }
          sendToolResponse(socket, originalId, response, null);
        }).catch((err) => {
          sendToolResponse(socket, originalId, null, err.message);
        });

        return;
      }

      if (extensionMsg.type === "KIMI_VALIDATE") {
        queueAiRequest(async () => {
          const result = await kimiClient.validate({
            signal: requestContext.signal,
            createTab: () => requestCallExtension(
              requestContext,
              "create_tab",
              { type: "NEW_TAB", url: "https://www.kimi.com/" },
            ),
            closeTab: (tabIdToClose) => requestCallExtension(requestContext, "close_tab", { type: "CLOSE_TAB", tabId: tabIdToClose }, 45000, true),
            jsEval: (tabId, code) => requestCallExtension(
              requestContext,
              "js_eval",
              { type: "EXECUTE_JAVASCRIPT", tabId, code },
            ),
            log: (msg) => log(`[kimi] ${msg}`)
          });
          return result;
        }).then((result) => {
          sendToolResponse(socket, originalId, result, null);
        }).catch((err) => {
          sendToolResponse(socket, originalId, null, err.message);
        });

        return;
      }

      if (extensionMsg.type === "AISTUDIO_QUERY") {
    const { query, model, withPage, timeout } = extensionMsg;
    
    queueAiRequest(async () => {
      const EXT_CALL_TIMEOUT_MS = 30000;

      const callExtension = (toolName, msg, timeoutMs = EXT_CALL_TIMEOUT_MS) => {
        if (msg?.type === "AISTUDIO_NEW_TAB") {
          log(`[aistudio] Opening tab: ${(msg.url || "https://aistudio.google.com/prompts/new_chat")}`);
        }
        return requestCallExtension(requestContext, toolName, msg, timeoutMs);
      };

      // 1. Get page context if requested
      let pageContext = null;
      if (withPage) {
        const pageResult = await callExtension(
          "get_page_text",
          { type: "GET_PAGE_TEXT", tabId: extensionMsg.tabId },
          45000
        );

        if (pageResult && !pageResult.error) {
          pageContext = {
            url: pageResult.url,
            text: truncatePageText(pageResult.text || pageResult.pageContent || "", { maxChars: 20_000 }).text
          };
        }
      }

      // 2. Build full prompt
      let fullPrompt = query || "";
      if (pageContext) {
        fullPrompt = `Page: ${pageContext.url}\n\n${pageContext.text}\n\n---\n\n${fullPrompt}`;
      }

      // 3. Call AI Studio client
      const result = await aistudioClient.query({
        prompt: fullPrompt,
        signal: requestContext.signal,
        model: model || undefined,
        timeout: timeout || 300000,
        getCookies: () => callExtension("get_cookies", { type: "GET_GOOGLE_COOKIES" }, 45000),
        createTab: (url) => callExtension(
          "create_tab",
          { type: "AISTUDIO_NEW_TAB", url },
          45000
        ),
        closeTab: (tabIdToClose) => callExtension(
          "close_tab",
          { type: "AISTUDIO_CLOSE_TAB", tabId: tabIdToClose },
          45000
        ),
        cdpEvaluate: (tabId, expression) => callExtension(
          "cdp_evaluate",
          { type: "AISTUDIO_EVALUATE", tabId, expression }
        ),
        cdpCommand: (tabId, method, params) => callExtension(
          "cdp_command",
          { type: "AISTUDIO_CDP_COMMAND", tabId, method, params }
        ),
        readNetworkEntries: (tabIdToRead) => callExtension(
          "read_network_entries",
          {
            type: "READ_NETWORK_REQUESTS",
            tabId: tabIdToRead,
            full: true,
            limit: 100,
            urlPattern: "MakerSuiteService/GenerateContent"
          },
          45000
        ),
        log: (msg) => log(`[aistudio] ${msg}`)
      });

      return result;
    }).then((result) => {
      const payload = {
        response: result.response,
        model: result.model,
        thinkingTime: result.thinkingTime,
        tookMs: result.tookMs
      };

      sendToolResponse(socket, originalId, { output: JSON.stringify(payload) }, null);
    }).catch((err) => {
      sendToolResponse(socket, originalId, null, err.message);
    });
    
    return;
  }

  if (extensionMsg.type === "AISTUDIO_BUILD") {
    const { query, model, output, keepOpen, timeout } = extensionMsg;

    queueAiRequest(async () => {
      const EXT_CALL_TIMEOUT_MS = 30000;

      const callExtension = (toolName, msg, timeoutMs = EXT_CALL_TIMEOUT_MS) => {
        if (msg?.type === "AISTUDIO_NEW_TAB") {
          log(`[aistudio] Opening tab: ${(msg.url || "https://aistudio.google.com/apps")}`);
        }
        return requestCallExtension(requestContext, toolName, msg, timeoutMs);
      };

      const result = await aistudioBuild.build({
        prompt: query,
        signal: requestContext.signal,
        model: model || undefined,
        output,
        keepOpen,
        timeout: timeout || 600000,
        getCookies: () => callExtension("get_cookies", { type: "GET_GOOGLE_COOKIES" }, 45000),
        createTab: (url) => callExtension(
          "create_tab",
          { type: "AISTUDIO_NEW_TAB", url },
          45000
        ),
        closeTab: (tabIdToClose) => callExtension(
          "close_tab",
          { type: "AISTUDIO_CLOSE_TAB", tabId: tabIdToClose },
          45000
        ),
        cdpEvaluate: (tabId, expression) => callExtension(
          "cdp_evaluate",
          { type: "AISTUDIO_EVALUATE", tabId, expression }
        ),
        cdpCommand: (tabId, method, params) => callExtension(
          "cdp_command",
          { type: "AISTUDIO_CDP_COMMAND", tabId, method, params }
        ),
        searchDownloads: async (params) => {
          const result = await callExtension(
            "downloads_search",
            { type: "DOWNLOADS_SEARCH", searchParams: params },
            10000
          );
          return result?.downloads || [];
        },
        log: (msg) => log(`[aistudio:build] ${msg}`)
      });

      return result;
    }).then((result) => {
      sendToolResponse(socket, originalId, { output: JSON.stringify(result) }, null);
    }).catch((err) => {
      sendToolResponse(socket, originalId, null, err.message);
    });

    return;
  }
  
  if (extensionMsg.type === "EXECUTE_KEY_REPEAT") {
    const { key, repeat, tabId: tid } = extensionMsg;
    let completed = 0;
    let lastError = null;
    
    const sendNextKey = () => {
      if (requestContext.signal.aborted) return;
      if (completed >= repeat) {
        if (lastError) {
          sendToolResponse(socket, originalId, null, `Key repeat failed: ${lastError}`);
        } else {
          sendToolResponse(socket, originalId, { success: true }, null);
        }
        return;
      }
      requestCallExtension(
        requestContext,
        tool,
        { type: "EXECUTE_KEY", key, tabId: tid },
      ).then((result) => {
        if (result.error) lastError = result.error;
        completed++;
        return require("./abort.cjs").abortableDelay(50, requestContext.signal);
      }).then(sendNextKey).catch((error) => sendToolResponse(socket, originalId, null, error.message));
    };
    sendNextKey();
    return;
  }
  
  if (extensionMsg.type === "NAMED_TAB_SWITCH" || extensionMsg.type === "NAMED_TAB_CLOSE") {
    const { name, type: opType } = extensionMsg;
    (async () => {
      const identity = await requireBrowserIdentity();
      const named = browserSessionStore.getNamedTab(identity, name);
      if (!named) {
        throw surfError("named_tab_unknown", `No named tab: ${name}`, {
          recoveryCommand: "surf tab.named",
        });
      }
      if (named.browserEpoch !== identity.browserEpoch) {
        browserSessionStore.removeNamedTab(identity, name);
        throw surfError("named_tab_stale", `Named tab ${name} belongs to an earlier browser run.`, {
          recoveryCommand: `surf tab.name ${name} --tab-id ${named.tabId}`,
        });
      }
      try {
        await inspectBrowserTab(requestContext, named.tabId);
      } catch (error) {
        if (error?.code === "tab_gone") browserSessionStore.removeNamedTab(identity, name);
        throw error;
      }
      const actionType = opType === "NAMED_TAB_SWITCH" ? "SWITCH_TAB" : "CLOSE_TAB";
      const actionTool = opType === "NAMED_TAB_SWITCH" ? "switch_tab" : "close_tab";
      const result = await requestExtensionOrThrow(
        requestContext,
        actionTool,
        { type: actionType, tabId: named.tabId },
        30000,
        actionTool === "close_tab",
      );
      if (actionTool === "close_tab") browserSessionStore.removeNamedTab(identity, name);
      return result;
    })().then((result) => sendToolResponse(socket, originalId, result, null))
      .catch((error) => sendToolResponse(socket, originalId, null, error));
    return;
  }
  
  const id = ++requestCounter;
  const pendingData = { 
    socket, 
    originalId, 
    tool, 
    savePath: extensionMsg.savePath || args?.savePath,
    autoScreenshot: args?.autoScreenshot === true,
    autoScreenshotOutput: args?.autoScreenshotOutput,
    networkExport: extensionMsg.type === "EXPORT_NETWORK_REQUESTS",
    persistNetwork: extensionMsg.type === "READ_NETWORK_REQUESTS" && extensionMsg.full && args?.["no-save"] !== true,
    networkExportPath: args?.output,
    networkPath: args?.["network-path"],
    networkExportFormat: extensionMsg.har ? "har" : extensionMsg.jsonl ? "jsonl" : "json",
    fullRes: extensionMsg.fullRes || args?.fullRes,
    maxSize: extensionMsg.maxSize || args?.maxSize,
    tabId: extensionMsg.tabId || tabId
  };
  pendingToolRequests.set(id, pendingData);
  
  // Include windowId for tab resolution scoping
  const finalMsg = { ...extensionMsg, id };
  if (windowId) finalMsg.windowId = windowId;
  if (siteCheckedFor(requestContext, finalMsg)) {
    refuseSite(requestContext, finalMsg)
      .then(() => writeMessage(finalMsg))
      .catch((error) => {
        pendingToolRequests.delete(id);
        sendToolResponse(socket, originalId, null, error);
      });
    return;
  }
  writeMessage(finalMsg);
}

function executeBatch(actions, tabId, socket, originalId, requestContext = requestStorage.getStore()) {
  const writeMessage = (message) => sendOwnedExtensionMessage(requestContext, message);
  const results = [];
  const DELAY_MS = 100;
  let currentIndex = 0;
  
  function executeNextAction() {
    if (requestContext.signal.aborted) return;
    if (currentIndex >= actions.length) {
      sendToolResponse(socket, originalId, {
        success: true,
        completedActions: actions.length,
        totalActions: actions.length,
        results,
      }, null);
      return;
    }
    
    const action = actions[currentIndex];
    const toolName = mapBatchActionToTool(action);
    const toolArgs = mapBatchActionToArgs(action);
    try {
      refuseScopedTool(requestContext, toolName, toolArgs, { step: true });
    } catch (error) {
      sendToolResponse(socket, originalId, null, error);
      return;
    }
    
    const extensionMsg = mapToolToMessage(toolName, toolArgs, tabId);
    if (requestContext.target?.strict && extensionMsg) extensionMsg.strictTarget = true;
    applyFrameContextToMessage(requestContext, extensionMsg);
    if (!extensionMsg || extensionMsg.type === "UNSUPPORTED_ACTION") {
      results.push({ index: currentIndex, type: action.type, success: false, error: "Unsupported action" });
      sendToolResponse(socket, originalId, {
        success: false,
        completedActions: currentIndex,
        totalActions: actions.length,
        results,
        error: `Action ${currentIndex} failed: Unsupported action type "${action.type}"`,
      }, null);
      return;
    }
    
    if (extensionMsg.type === "LOCAL_WAIT") {
      results.push({ index: currentIndex, type: action.type, success: true });
      currentIndex++;
      require("./abort.cjs").abortableDelay(extensionMsg.seconds * 1000, requestContext.signal)
        .then(executeNextAction)
        .catch((error) => sendToolResponse(socket, originalId, null, error.message));
      return;
    }
    
    requestCallExtension(requestContext, toolName, extensionMsg, 30000)
      .then((result) => {
        if (result.error) {
          results.push({ index: currentIndex, type: action.type, success: false, error: result.error });
          sendToolResponse(socket, originalId, {
            success: false,
            completedActions: currentIndex,
            totalActions: actions.length,
            results,
            error: `Action ${currentIndex} failed: ${result.error}`,
          }, null);
          return;
        }
        results.push({ index: currentIndex, type: action.type, success: true });
        currentIndex++;
        return require("./abort.cjs").abortableDelay(DELAY_MS, requestContext.signal)
          .then(executeNextAction);
      })
      .catch((error) => sendToolResponse(socket, originalId, null, error.message));
  }
  
  executeNextAction();
}

function mapBatchActionToTool(action) {
  const map = {
    click: "left_click",
    type: "type",
    key: "key",
    wait: "wait",
    scroll: "scroll",
    screenshot: "screenshot",
    navigate: "navigate",
  };
  return map[action.type] || action.type;
}

function mapBatchActionToArgs(action) {
  switch (action.type) {
    case "click":
      return { ref: action.ref, selector: action.selector, x: action.x, y: action.y };
    case "type":
      return { text: action.text };
    case "key":
      return { key: action.key };
    case "wait":
      return { duration: (action.ms || 1000) / 1000 };
    case "scroll":
      return { scroll_direction: action.direction };
    case "screenshot":
      return { savePath: action.output };
    case "navigate":
      return { url: action.url };
    default:
      return action;
  }
}

function writeMessage(msg) {
  const json = JSON.stringify(msg);
  const len = Buffer.byteLength(json);
  const buf = Buffer.alloc(4 + len);
  buf.writeUInt32LE(len, 0);
  buf.write(json, 4);
  process.stdout.write(buf);
}

let inputBuffer = Buffer.alloc(0);

function processInput() {
  // Take every complete frame out of the buffer before dispatching: one
  // chunk routinely carries a TARGET_EVENT and the reply to a tool request.
  const { frames, rest } = takeFrames(inputBuffer);
  inputBuffer = rest;
  for (const jsonStr of frames) {
    try {
      const msg = JSON.parse(jsonStr);
      log(`Received from extension: ${msg.type || "unknown"}${msg.id !== undefined ? ` id=${msg.id}` : ""}`);

      if (msg.type === "EXTENSION_HELLO") {
        setBrowserIdentity(msg);
        continue;
      }

      if (msg.type === "TARGET_EVENT") {
        handleTargetEvent(msg);
        continue;
      }
      
      if (msg.type === "GET_AUTH") {
        log("Handling GET_AUTH from extension");
        try {
          if (fs.existsSync(AUTH_FILE)) {
            const authData = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8"));
            writeMessage({ id: msg.id, auth: authData, hint: null });
          } else {
            writeMessage({ 
              id: msg.id, 
              auth: null, 
              hint: "No OAuth credentials found. Run 'pi --login anthropic' in terminal to authenticate with Claude Max."
            });
          }
        } catch (e) {
          log(`Error reading auth file: ${e.message}`);
          writeMessage({ 
            id: msg.id, 
            auth: null, 
            hint: "Failed to read auth credentials. Run 'pi --login anthropic' in terminal to authenticate."
          });
        }
        continue;
      }
      
      if (msg.type === "ARCHIVE_REQUEST") {
        archive.runForUser(msg.command, msg.args || {}, archiveContext(null))
          .then((result) => writeMessage({ id: msg.id, result }))
          .catch((error) => writeMessage({ id: msg.id, error: error.message }));
        continue;
      }

      if (msg.type === "API_REQUEST") {
        handleApiRequest(msg, writeMessage);
        continue;
      }

      if (msg.type === "PLAYBOOK_WATCH_EVENT") {
        appendRecordEvent({
          type: "browser.event",
          event: msg.event,
          selector: msg.selector,
          value: msg.value,
          url: redactUrlSecrets(msg.url),
          tabId: msg.tabId,
          timestamp: msg.timestamp || new Date().toISOString(),
        }, { target: { tabId: msg.tabId, page: true } });
        continue;
      }

      if (msg.type === "VIDEO_FRAME") {
        if (activeVideoRecorder && msg.recorderId === activeVideoRecorder.recorderId && msg.tabId === activeVideoRecorder.tabId) {
          activeVideoRecorder.recorder.addFrame(msg.data, Number.isFinite(msg.receivedAt) ? msg.receivedAt : Date.now());
        }
        continue;
      }

      if (msg.type === "VIDEO_ERROR") {
        if (activeVideoRecorder && (!msg.recorderId || msg.recorderId === activeVideoRecorder.recorderId)) {
          void settleVideoFailure(activeVideoRecorder, new VideoRecorderError(
            typeof msg.errorCode === "string" ? msg.errorCode : "video_extension_error",
            msg.error || "Video screencast failed",
          ));
        }
        continue;
      }
      
      if (msg.type === "STREAM_EVENT") {
        const stream = activeStreams.get(msg.streamId);
        if (stream) {
          sendSocket(stream.socket, msg.event, { stream: true }).catch((error) => {
            log(`Error forwarding stream event: ${error.message}`);
            stopActiveStream(msg.streamId);
            stream.socket.destroy(error);
          });
        }
        continue;
      }

      if (msg.type === "STREAM_ERROR") {
        const stream = activeStreams.get(msg.streamId);
        if (stream) {
          sendSocket(stream.socket, { error: msg.error }, { stream: true })
            .catch((error) => {
              log(`Error forwarding stream error: ${error.message}`);
              stream.socket.destroy(error);
            })
            .finally(() => stopActiveStream(msg.streamId));
        }
        continue;
      }
      
      
      if (msg.id && pendingToolRequests.has(msg.id)) {
        const pending = pendingToolRequests.get(msg.id);
        if (pending.request?.signal.aborted || pending.request?.tombstoned) {
          const request = pending.request;
          const topLevelResponse = !pending.resolve && !pending.onComplete;
          pendingToolRequests.resolve(msg.id, msg);
          if (topLevelResponse && request?.context) {
            completeOwnedRequest(request.context, request.id, "cleanup-settled");
          }
          continue;
        }
        handleFrameContextFailure(pending.request, msg);
        updateFrameContextFromResult(pending.request, pending.tool, msg);
        if (pending.resolve || pending.onComplete) {
          pendingToolRequests.resolve(msg.id, msg);
          continue;
        }
        pendingToolRequests.delete(msg.id);
        {

          const { socket, originalId, savePath, autoScreenshot, tabId: storedTabId } = pending;
          const tabId = storedTabId || msg._resolvedTabId;
          const failAutoScreenshot = (message) => sendToolResponse(socket, originalId, null, `Auto-screenshot failed: ${message}`);
          
          if (pending.networkExport && Array.isArray(msg.entries)) {
            try {
              const exportResult = writeNetworkExport(pending.networkExportPath, msg.entries, pending.networkExportFormat);
              sendToolResponse(socket, originalId, exportResult, null);
            } catch (error) {
              sendToolResponse(socket, originalId, null, `Failed to export network requests: ${error.message}`);
            }
          } else if (pending.persistNetwork && Array.isArray(msg.entries)) {
            try {
              for (const entry of msg.entries) networkStore.appendEntrySync(entry, pending.networkPath);
              networkStore.maybeAutoCleanup();
              sendToolResponse(socket, originalId, msg, null);
            } catch (error) {
              sendToolResponse(socket, originalId, null, `Failed to persist network requests: ${error.message}`);
            }
          } else if (savePath && msg.base64) {
            try {
              const dir = path.dirname(savePath);
              if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
              fs.writeFileSync(savePath, Buffer.from(msg.base64, "base64"), { mode: 0o600 });
              try { fs.chmodSync(savePath, 0o600); } catch {}
              const origWidth = msg.width || 0;
              const origHeight = msg.height || 0;
              const maxSize = pending.maxSize || 1200;
              const skipResize = pending.fullRes;
              
              let finalDims = origWidth && origHeight ? `${origWidth}x${origHeight}` : "";
              if (!skipResize && (origWidth > maxSize || origHeight > maxSize)) {
                const result = resizeImage(savePath, maxSize);
                if (result.success) {
                  finalDims = `${result.width}x${result.height}, from ${origWidth}x${origHeight}`;
                }
              }
              sendToolResponse(socket, originalId, { 
                message: `Saved to ${savePath} (${finalDims})`,
                path: savePath,
                screenshotId: msg.screenshotId,  // Preserve for upload_image workflow
              }, null);
            } catch (e) {
              sendToolResponse(socket, originalId, null, `Failed to save: ${e.message}`);
            }
          } else if (autoScreenshot && msg.nativeDialog) {
            // An open native dialog blocks page capture until the dialog closes.
            if (pending.autoScreenshotOutput) failAutoScreenshot(`a native ${msg.nativeDialog.type} dialog is open; close it with dialog.accept or dialog.dismiss`);
            else sendToolResponse(socket, originalId, msg, null);
          } else if (autoScreenshot && tabId && !msg.error && !msg.base64) {
            
            const screenshotPath = pending.autoScreenshotOutput || path.join(SURF_TMP, `pi-auto-${Date.now()}.png`);
            
            const autoFiles = fs.readdirSync(SURF_TMP)
              .filter(f => f.startsWith("pi-auto-") && f.endsWith(".png"))
              .map(f => ({ name: f, time: parseInt(f.match(/pi-auto-(\d+)\.png/)?.[1] || "0", 10) }))
              .sort((a, b) => b.time - a.time);
            if (autoFiles.length >= 10) {
              autoFiles.slice(9).forEach(f => {
                try { fs.unlinkSync(path.join(SURF_TMP, f.name)); } catch (e) {}
              });
            }
            // Remote clients receive the file before the reply, so they wait for the capture.
            // Local callers get the path now. The capture is detached from the request so the
            // client exiting cannot cancel it, and it keeps the tab lane so the next command on
            // this tab cannot show up in the screenshot.
            const background = !pending.autoScreenshotOutput;
            const captureRequest = background ? null : pending.request;
            const laneToken = background ? pending.request?.admissionToken : null;
            if (background) {
              if (pending.request) pending.request.admissionToken = null;
              sendToolResponse(socket, originalId, { ...msg, autoScreenshot: { path: screenshotPath, pending: true } }, null);
            }
            // Written under a name the pi-auto- rotation ignores, then renamed, so a reader
            // never sees a partially written file.
            const partialPath = path.join(path.dirname(screenshotPath), `.${path.basename(screenshotPath)}`);
            abortableDelay(500, captureRequest?.signal)
              .then(() => requestCallExtension(
                captureRequest,
                "screenshot",
                { type: "EXECUTE_SCREENSHOT", tabId, strictTarget: pending.request?.target?.strict === true },
              ))
              .then((screenshotMsg) => {
                if (!screenshotMsg.base64) throw new Error(screenshotMsg.error || "Failed to capture");
                fs.writeFileSync(partialPath, Buffer.from(screenshotMsg.base64, "base64"), { mode: 0o600 });
                try { fs.chmodSync(partialPath, 0o600); } catch {}
                if (screenshotMsg.width > 1200 || screenshotMsg.height > 1200) resizeImage(partialPath, 1200);
                fs.renameSync(partialPath, screenshotPath);
                if (!background) sendToolResponse(socket, originalId, { ...msg, autoScreenshot: { path: screenshotPath } }, null);
              })
              .catch((error) => {
                fs.rmSync(partialPath, { force: true });
                if (background) log(`Auto-screenshot failed for ${screenshotPath}: ${error.message}`);
                else failAutoScreenshot(error.message);
              })
              .finally(() => laneToken?.release());
            continue;
          } else if (autoScreenshot && pending.autoScreenshotOutput && !msg.error) {
            failAutoScreenshot(tabId ? "screenshot response was invalid" : "no tab available");
          } else if (msg.results && msg.savePath) {
            try {
              const dir = msg.savePath;
              if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
              
              for (const result of msg.results) {
                if (result.screenshotBase64 && result.hostname) {
                  const ssPath = path.join(dir, `${result.hostname}.png`);
                  fs.writeFileSync(ssPath, Buffer.from(result.screenshotBase64, "base64"));
                  result.screenshot = ssPath;
                  delete result.screenshotBase64;
                  delete result.hostname;
                }
              }
              delete msg.savePath;
              sendToolResponse(socket, originalId, msg, null);
            } catch (e) {
              sendToolResponse(socket, originalId, null, `Failed to save screenshots: ${e.message}`);
            }
          } else {
            const isPureError = msg.error && !msg.success && !msg.base64 && 
                                !msg.pageContent && !msg.tabs && !msg.text &&
                                !msg.output && !msg.messages && !msg.requests;
            
            if (isPureError) {
              sendToolResponse(socket, originalId, null, fromExtensionError(msg) || msg.error);
            } else {
              sendToolResponse(socket, originalId, msg, null);
            }
          }
        }
      } else if (msg.id && pendingRequests.has(msg.id)) {
        const { socket } = pendingRequests.get(msg.id);
        sendSocket(socket, msg).catch((error) => log(`Error writing to CLI socket: ${error.message}`));
        pendingRequests.delete(msg.id);
      }
    } catch (e) {
      log(`Error parsing message: ${e.message}`);
    }
  }
}

process.stdin.on("readable", () => {
  let chunk;
  while ((chunk = process.stdin.read()) !== null) {
    inputBuffer = Buffer.concat([inputBuffer, chunk]);
    processInput();
  }
});

// Track connected CLI sockets for disconnect notification
const connectedSockets = new Set();

process.stdin.on("end", () => {
  log("stdin ended (extension disconnected), notifying clients");
  browserIdentity = null;
  for (const waiter of browserIdentityWaiters) {
    clearTimeout(waiter.timer);
    waiter.reject(surfError("extension_disconnected", "Surf extension disconnected."));
  }
  browserIdentityWaiters.clear();
  for (const socket of Array.from(connectedSockets)) {
    sendSocket(socket, {
      type: "extension_disconnected",
      message: "Surf extension was reloaded. Restart your command."
    }).finally(() => socket.end()).catch(() => socket.end());
  }
  shutdown(0);
});

process.stdin.on("error", (err) => {
  log(`stdin error: ${err.message}`);
});

process.stdout.on("error", (err) => {
  log(`stdout error: ${err.message}`);
});

const handleClient = (socket) => {
  const isRemote = Boolean(socket.remoteAddress && socket.remotePort);
  let transferState;
  let transferReady;
  let transferCleanupPromise;
  const cleanupTransfers = () => {
    if (!transferCleanupPromise) {
      transferCleanupPromise = transferReady
        ? transferReady.then((state) => state?.cleanup())
        : Promise.resolve();
    }
    return transferCleanupPromise;
  };
  socket.transferCleanup = cleanupTransfers;
  const ensureTransferState = () => {
    if (context?.closed || socket.destroyed) throw transferError("transfer connection is closed", "SURF_TRANSFER_CLOSED");
    if (!transferReady) {
      transferCleanupPromise = undefined;
      transferReady = createStagingDirectory(SURF_TMP)
        .then(async (directory) => {
          if (context?.closed || socket.destroyed) {
            await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
            throw transferError("transfer connection is closed", "SURF_TRANSFER_CLOSED");
          }
          try {
            return createTransferState({ directory, writer: { send: (frame) => sendSocket(socket, frame) }, onActivity: () => sessionManager.touch(socketContexts.get(socket)) });
          } catch (error) {
            return fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {}).then(() => { throw error; });
          }
        })
        .catch((error) => { transferReady = undefined; throw error; });
    }
    return transferReady;
  };
  let context;
  try {
    context = sessionManager.admit(socket, isRemote);
  } catch (error) {
    sendSocket(socket, { error: error.message }).finally(() => socket.destroy()).catch(() => socket.destroy());
    return;
  }
  const writer = createSocketWriter(socket, {
    maxPendingBytes: 4 * 1024 * 1024,
    onOverflow: ({ stream, error }) => {
      auditSession({ event: stream ? "stream" : "writer", context, outcome: "overflow", request: context.activeRequest });
      sessionManager.stopStream(context);
      socket.destroy(error);
    },
  });
  socketContexts.set(socket, context);
  socketWriters.set(socket, writer);
  log("CLI client connected");
  connectedSockets.add(socket);
  socket.on("close", () => connectedSockets.delete(socket));
  
  const stateDir = getStateDir();
  let principal = null;
  const authSession = isRemote ? createServerAuthSession({
    socket,
    stateDir,
    send: (value) => sendSocket(socket, value),
    async onAuthenticated(authenticatedPrincipal) {
      sessionManager.authenticate(context, authenticatedPrincipal);
      principal = authenticatedPrincipal;
      log(`Remote client authenticated: ${authenticatedPrincipal.label} (${authenticatedPrincipal.clientId})`);
    },
    onError(error) {
      log(`Remote authentication rejected: ${error.message}`);
      sendSocket(socket, { type: "auth_error", message: error.message }).finally(() => socket.destroy()).catch(() => socket.destroy());
    },
  }) : null;
  let messageChain = Promise.resolve();
  const processMessage = async (msg) => {
    if (context.closed) return;
    if (isRemote && !authSession.authenticated) {
      await authSession.handle(msg);
      return;
    }
    if (isRemote) {
      let client = null;
      try {
        client = principal ? findClient(stateDir, principal.clientId) : null;
      } catch (error) {
        log(`Remote authorization registry check failed: ${error.message}`);
      }
      if (!client) {
        await sendSocket(socket, { error: "remote client authorization is unavailable or revoked" }).catch(() => {});
        socket.destroy();
        return;
      }
      // Its sites (surf remote authorize --sites), read with the registry on each request.
      context.sites = client.sites ?? null;
    }

    if (isRemote && msg.type && msg.type.startsWith("transfer_")) {
      transferState ||= await ensureTransferState();
      await transferState.handle(msg);
      return;
    }

    // Answered here, without the extension, so `surf doctor` can compare versions and see
    // whether this host, with the PATH the browser gave it, finds ffmpeg.
    if (msg.type === "versions_request") {
      await sendSocket(socket, {
        type: "versions_response",
        host: HOST_VERSION,
        extension: browserIdentity?.extensionVersion ?? null,
        ffmpeg: { path: findFfmpeg(), searchedPath: process.env.PATH || "", pinned: process.env.SURF_FFMPEG || null },
      });
      return;
    }

    // `surf update` asks the extension to reload itself from disk, which also restarts this host.
    // strictTarget makes an extension too old to know RELOAD_EXTENSION fail at once, without
    // opening a tab to run it in.
    if (msg.type === "reload_extension_request") {
      if (context.sites) {
        await sendSocket(socket, { type: "reload_extension_response", ok: false, error: scopedToolError("reload_extension", context.sites).message });
        return;
      }
      const reply = await requestCallExtension(null, "reload_extension", { type: "RELOAD_EXTENSION", strictTarget: true }, 5000, true)
        .catch((error) => ({ error: error.message }));
      await sendSocket(socket, { type: "reload_extension_response", ok: !reply.error, error: reply.error });
      return;
    }

    if (msg.type === "tool_request") {
      const tool = msg.params?.tool || "unknown";
      let request;
      try {
        const deadlineMs = TEST_REQUEST_DEADLINE_MS || resolveRequestDeadlineMs(tool, msg.params?.args);
        request = await sessionManager.beginRequest(context, { id: msg.id, tool, deadlineMs, skipLease: true });
        request.context = context;
        request.args = msg.params?.args || {};
      } catch (error) {
        if (transferState) await discardRequestTransfers(msg, transferState);
        await sendSocket(socket, { type: "tool_response", id: msg.id || null, error: { content: [{ type: "text", text: error.message }] } }).catch(() => {});
        return;
      }
      log(`Handling tool_request: ${msg.method} ${tool}${principal ? ` for ${principal.label}` : ""}`);
      try {
        if (tool.startsWith("oracle.")) oracleHost.assertLocal(request);
        refuseScopedPaths(request, msg.params?.args, msg._surfPaths);
        if (isRemote) {
          await applyRequestTransfers(msg, request, transferState, ensureTransferState);
          request.args = msg.params?.args || {};
        }
        throwIfAborted(request.signal, "Request cancelled");
        await prepareToolRequest(msg, request);
        throwIfAborted(request.signal, "Request cancelled");
        refuseScopedTool(request);
        // Commands the host answers itself (tab.name, a record's status) send no message to check.
        refuseScopedTarget(request);
        requestStorage.run(request, () => handleToolRequest(msg, socket, request));
      } catch (e) {
        await discardRequestTransfers(msg, transferState);
        sendToolResponse(socket, msg.id || null, null, e?.code ? e : e.message || "Request failed");
      }
      return;
    }

    if (msg.type === "stream_request") {
      if (msg.streamType !== "STREAM_CONSOLE" && msg.streamType !== "STREAM_NETWORK") {
        log(`Rejecting unsupported stream type: ${msg.streamType}`);
        await sendSocket(socket, { error: `Unsupported stream type: ${msg.streamType}` }).catch(() => {});
        return;
      }
      if (!sessionManager.canStartStream(context)) {
        await sendSocket(socket, { error: "stream limit reached or connection is not stream-only" }).catch(() => {});
        socket.destroy();
        return;
      }
      log(`Handling stream_request: ${msg.streamType}`);
      try {
        // A stream keeps sending after its tab leaves the site, so a site-scoped client gets none.
        if (context.sites) throw scopedToolError(`${msg.streamType === "STREAM_CONSOLE" ? "console" : "network"} --stream`, context.sites);
        const target = await resolveStreamRequest(msg);
        await refuseSite({ tool: "network", signal: new AbortController().signal }, { type: msg.streamType, tabId: target.tabId, strictTarget: target.strict === true });
        handleStreamRequest(msg, socket, target);
      } catch (error) {
        sessionManager.stopStream(context);
        const formatted = formatToolError(error);
        await sendSocket(socket, { type: "stream_error", error: formatted }).catch(() => {});
      }
      return;
    }

    if (msg.type === "stream_stop") {
      log("Handling stream_stop");
      for (const [streamId, stream] of activeStreams.entries()) {
        if (stream.socket === socket) stopActiveStream(streamId);
      }
      return;
    }

    log(`Rejecting unsupported socket request type: ${msg.type}`);
    await sendSocket(socket, { error: `Unsupported request type: ${msg.type}` }).catch(() => {});
  };

  const parser = createFrameParser({
    onFrame(msg) {
      messageChain = messageChain.then(() => processMessage(msg)).catch((error) => {
        log(`Error handling CLI request: ${error.message}`);
        if (isRemote && msg.type && msg.type.startsWith("transfer_")) {
          sendSocket(socket, { type: "transfer_error", version: 1, transferId: msg.transferId, error: error.message || "Transfer failed" })
            .finally(() => socket.destroy()).catch(() => socket.destroy());
        } else {
          sendSocket(socket, { error: error.message || "Request failed" }).catch(() => {});
        }
      });
    },
    onError(error) {
      log(`CLI frame rejected: ${error.message}`);
      if (isRemote && !authSession.authenticated) {
        sendSocket(socket, { type: "auth_error", message: error.message }).finally(() => socket.destroy()).catch(() => socket.destroy());
      } else {
        socket.destroy();
      }
    },
    maxFrameBytes: MAX_CLIENT_FRAME_BYTES,
  });

  socket.on("data", (data) => parser.push(data));

  socket.on("error", (err) => {
    log(`CLI socket error: ${err.message}`);
  });
  
  socket.on("close", () => {
    parser.close();
    authSession?.close();
    const activeRequest = context.activeRequest;
    let cleanupPendingId;
    if (activeRequest && !activeRequest.queued) {
      cleanupPendingId = `transfer-cleanup-${++requestCounter}`;
      pendingToolRequests.set(cleanupPendingId, {
        request: activeRequest,
        cleanup: true,
        tool: "transfer_cleanup",
        resolve: () => {},
        reject: () => {},
      });
      completeOwnedRequest(context, activeRequest.id, "cleanup-settled");
    }
    const cleanupPromise = cleanupTransfers();
    cleanupPromise.finally(() => {
      if (cleanupPendingId) pendingToolRequests.delete(cleanupPendingId);
    }).catch(() => {});
    writer.close();
    sessionManager.close(context);
    if (activeRequest) pendingToolRequests.tombstoneAfterAbort(activeRequest);
    log("CLI client disconnected");
    for (const [streamId, stream] of activeStreams.entries()) {
      if (stream.socket === socket) stopActiveStream(streamId);
    }
  });
};

let listenerLifecycle = null;
let shuttingDown = false;
let exitCode = 0;
let exitScheduled = false;
function scheduleExit() {
  if (exitScheduled) return;
  exitScheduled = true;
  setTimeout(() => process.exit(exitCode), 50);
}
function shutdown(code = 0) {
  exitCode = Math.max(exitCode, code);
  if (shuttingDown) return;
  shuttingDown = true;
  const cleanupPromises = [...connectedSockets].map((socket) => socket.transferCleanup?.() || Promise.resolve());
  const videoEntry = activeVideoRecorder;
  const videoCleanup = videoStopPromise || (videoEntry
    ? (async () => {
      if (videoEntry.extensionStarted) {
        try { writeMessage({ type: "VIDEO_STOP", recorderId: videoEntry.recorderId, tabId: videoEntry.tabId }); } catch {}
      }
      await videoEntry.recorder.dispose().catch(() => {});
    })()
    : Promise.resolve());
  for (const socket of connectedSockets) socket.destroy();
  pendingRequests.clear(); pendingToolRequests.clear(); activeStreams.clear();
  Promise.allSettled([...cleanupPromises, videoCleanup, Promise.resolve(listenerLifecycle?.shutdown())]).finally(scheduleExit);
}
function failStartup(error, endpoint) {
  log(`Listener startup failed (${endpoint}): ${error.message}`);
  shutdown(1);
}
async function startListeners() {
  let endpoint;
  try {
    endpoint = process.env.SURF_LISTEN ? parseListenEndpoint(process.env.SURF_LISTEN) : null;
    listenerLifecycle = createListenerLifecycle({
      localPath: SOCKET_PATH,
      tcpEndpoint: endpoint && { host: endpoint.host, port: endpoint.port },
      handler: handleClient,
      onReady: () => {
        if (endpoint) log(`TCP listener listening on ${endpoint.display}`);
        writeMessage({ type: "HOST_READY", hostVersion: HOST_VERSION });
        log("Sent HOST_READY to extension");
      },
      onFatal: (error) => failStartup(error, endpoint?.display || process.env.SURF_LISTEN || SOCKET_PATH),
    });
    if (shuttingDown) await listenerLifecycle.shutdown();
    await listenerLifecycle.start();
  } catch (error) { failStartup(error, endpoint?.display || process.env.SURF_LISTEN || SOCKET_PATH); }
}
startListeners();

process.on("SIGTERM", () => {
  log("SIGTERM received");
  shutdown();
});

process.on("SIGINT", () => {
  log("SIGINT received");
  shutdown();
});

process.on("uncaughtException", (err) => {
  log(`Uncaught exception: ${err.message}\n${err.stack}`);
  shutdown(1);
});

log("Host initialization complete, waiting for connections...");
} else {
  module.exports = { createListenerLifecycle, MAX_CLIENT_FRAME_BYTES };
}
