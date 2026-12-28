type Debuggee = chrome.debugger.Debuggee;
type MouseButton = "left" | "right" | "middle" | "none";

class CDPControllerError extends Error {
  code: string;
  details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "CDPControllerError";
    this.code = code;
    this.details = details;
  }
}

/**
 * Why Chrome refused the debugger on a tab, from the tab's URL and Chrome's own reason (kept in
 * details). A web page that holds another extension's frame is refused as a whole.
 */
async function restrictedTargetError(tabId: number, chromeError: string): Promise<CDPControllerError> {
  let url: string | undefined;
  try {
    url = (await chrome.tabs.get(tabId))?.url || undefined;
  } catch {}
  const details = { tabId, ...(url ? { url } : {}), chromeError };
  if (url && /^https?:/.test(url) && chromeError.includes("chrome-extension:// URL of different extension")) {
    return new CDPControllerError(
      "restricted_target",
      "Cannot control this page: another extension has put a frame in it (a password manager, ad blocker or similar), and Chrome then blocks Surf's debugger for the whole tab. read still works, and so do click and type on a ref or selector; for hook or a debugger screenshot, turn that extension off for this site and retry.",
      { ...details, reason: "foreign_extension_frame" },
    );
  }
  return restrictedPageError(url, details);
}

/** A page Chrome keeps every extension off: chrome://, another extension's page or the Web Store. */
export function restrictedPageError(url: string | undefined, details: Record<string, unknown>): CDPControllerError {
  return new CDPControllerError(
    "restricted_target",
    `Cannot control ${url ?? "this page"}: Chrome doesn't let extensions automate chrome:// pages, other extensions' pages (such as an ad blocker's "blocked" page) or the Web Store. Go to a web page first (surf go <url>) and retry.`,
    details,
  );
}

export interface DebuggerCommandError extends Error {
  /** CDP error code (for example -32000) when the browser reported one. */
  cdpCode?: number;
  /** The CDP method that failed. */
  cdpMethod?: string;
}

/**
 * `chrome.debugger.sendCommand` rejects with the CDP error serialised as
 * JSON in the message (`{"code":-32000,"message":"Inspected target navigated
 * or closed"}`). Surface the message itself and keep the code as a property,
 * so callers and users see "Inspected target navigated or closed" instead
 * of a JSON blob. Anything that is not such a JSON object passes through.
 */
export function describeDebuggerError(err: unknown, method?: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as { code?: unknown; message?: unknown };
      if (parsed && typeof parsed.message === "string" && parsed.message.length > 0) {
        const error = new Error(parsed.message, { cause: err }) as DebuggerCommandError;
        if (typeof parsed.code === "number") error.cdpCode = parsed.code;
        if (method) error.cdpMethod = method;
        return error;
      }
    } catch {
      // not JSON after all; fall through
    }
  }
  return err instanceof Error ? err : new Error(raw);
}

interface ConsoleMessage {
  type: string;
  text: string;
  timestamp: number;
  url?: string;
  line?: number;
}

interface NetworkRequest {
  id: string;                    // the NetworkEntry id, for network.get/body/replay
  requestId: string;
  url: string;
  method: string;
  status?: number;
  type?: string;
  timestamp: number;             // epoch ms
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  mimeType?: string;
  duration?: number;
}

export interface NetworkEntry {
  id: string;                    // "r_<monotonic ms>_<seq>"
  ts: number;                    // Request start, epoch ms (CDP wallTime)
  duration?: number;             // Total time (ms)
  ttfb?: number;                 // Time to first byte (ms)
  
  // Request
  method: string;
  url: string;
  origin: string;                // Extracted from URL
  requestHeaders: Record<string, string>;
  requestBody?: string;          // POST/PUT body
  requestBodySize?: number;
  
  // Response  
  status?: number;
  statusText?: string;
  errorText?: string;            // Why loading failed (net::ERR_...), with the "failed" flag
  mimeType?: string;
  responseHeaders?: Record<string, string>;
  responseBody?: string;         // Will be fetched via getResponseBody
  responseBodyEncoding?: "base64";
  responseBodySize?: number;
  bodyCapture: {
    mode: "none" | "text" | "all";
    complete: boolean;
    reason?: string;
    capturedBytes?: number;
    sizeBytes?: number;          // Body size that hit a cap
    limitBytes?: number;         // The cap that was hit
  };
  
  // Metadata
  tabId: number;
  tabUrl?: string;               // Page URL that initiated request
  type?: string;                 // "xhr", "fetch", "document", etc.
  
  // Flags
  flags: string[];               // ["binary", "truncated", "protobuf", "failed"]
  
  // Internal tracking
  _requestId: string;            // CDP requestId for lazy loading
  _responseReceived: boolean;    // Whether response was received
  _loadingFinished: boolean;     // Whether loading finished
}

export interface PendingDialog {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt?: string;
  timestamp: number;
}

/** A time network capture stopped because the debugger detached, and when it came back. */
export interface NetworkCaptureInterruption {
  reason: string;
  at: number;                    // epoch ms
  resumedAt?: number;            // epoch ms
}

type NetworkCaptureSettings = { mode: "none" | "text" | "all"; perBodyBytes: number; totalBytes: number };

type ConsoleEventCallback = (event: ConsoleMessage) => void;
type NetworkEventCallback = (event: {
  method: string;
  url: string;
  status?: number;
  duration?: number;
  timestamp: number;
}) => void;

type ScreencastFrameCallback = (event: {
  data: string;
  metadata?: Record<string, unknown>;
  sessionId: number;
}) => void;

type ScreencastErrorCallback = (error: Error) => void;

const MODIFIERS = {
  alt: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  win: 4,
  windows: 4,
  shift: 8,
} as const;

interface KeyDefinition {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  location?: number;
}

const KEY_DEFINITIONS: Record<string, KeyDefinition> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  f1: { key: "F1", code: "F1", keyCode: 112 },
  f2: { key: "F2", code: "F2", keyCode: 113 },
  f3: { key: "F3", code: "F3", keyCode: 114 },
  f4: { key: "F4", code: "F4", keyCode: 115 },
  f5: { key: "F5", code: "F5", keyCode: 116 },
  f6: { key: "F6", code: "F6", keyCode: 117 },
  f7: { key: "F7", code: "F7", keyCode: 118 },
  f8: { key: "F8", code: "F8", keyCode: 119 },
  f9: { key: "F9", code: "F9", keyCode: 120 },
  f10: { key: "F10", code: "F10", keyCode: 121 },
  f11: { key: "F11", code: "F11", keyCode: 122 },
  f12: { key: "F12", code: "F12", keyCode: 123 },
};

// US-layout physical key for each ASCII punctuation character. The virtual key
// code must be the key's own code: a character's char code collides with
// navigation keys (e.g. "." = 46 = Delete, "'" = 39 = ArrowRight).
const PUNCTUATION_KEYS: Record<string, { code: string; keyCode: number }> = {
  "`": { code: "Backquote", keyCode: 192 }, "~": { code: "Backquote", keyCode: 192 },
  "-": { code: "Minus", keyCode: 189 }, "_": { code: "Minus", keyCode: 189 },
  "=": { code: "Equal", keyCode: 187 }, "+": { code: "Equal", keyCode: 187 },
  "[": { code: "BracketLeft", keyCode: 219 }, "{": { code: "BracketLeft", keyCode: 219 },
  "]": { code: "BracketRight", keyCode: 221 }, "}": { code: "BracketRight", keyCode: 221 },
  "\\": { code: "Backslash", keyCode: 220 }, "|": { code: "Backslash", keyCode: 220 },
  ";": { code: "Semicolon", keyCode: 186 }, ":": { code: "Semicolon", keyCode: 186 },
  "'": { code: "Quote", keyCode: 222 }, "\"": { code: "Quote", keyCode: 222 },
  ",": { code: "Comma", keyCode: 188 }, "<": { code: "Comma", keyCode: 188 },
  ".": { code: "Period", keyCode: 190 }, ">": { code: "Period", keyCode: 190 },
  "/": { code: "Slash", keyCode: 191 }, "?": { code: "Slash", keyCode: 191 },
  ")": { code: "Digit0", keyCode: 48 }, "!": { code: "Digit1", keyCode: 49 },
  "@": { code: "Digit2", keyCode: 50 }, "#": { code: "Digit3", keyCode: 51 },
  "$": { code: "Digit4", keyCode: 52 }, "%": { code: "Digit5", keyCode: 53 },
  "^": { code: "Digit6", keyCode: 54 }, "&": { code: "Digit7", keyCode: 55 },
  "*": { code: "Digit8", keyCode: 56 }, "(": { code: "Digit9", keyCode: 57 },
};

// Key event for a character on a US layout, or null when the character has no
// US key and must be inserted as text.
function printableKeyDefinition(char: string): KeyDefinition | null {
  if (/^[a-z]$/i.test(char)) {
    const upper = char.toUpperCase();
    return { key: char, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: char };
  }
  if (/^[0-9]$/.test(char)) {
    return { key: char, code: `Digit${char}`, keyCode: char.charCodeAt(0), text: char };
  }
  if (char === " ") return KEY_DEFINITIONS.space;
  const punctuation = PUNCTUATION_KEYS[char];
  return punctuation ? { key: char, ...punctuation, text: char } : null;
}

export class CDPController {
  private static readonly SCREENSHOT_TIMEOUT_MS = 5000;
  private targets = new Map<number, Debuggee>();
  private consoleMessages: Map<number, ConsoleMessage[]> = new Map();
  private networkRequests: Map<number, NetworkRequest[]> = new Map();
  private networkEntries: Map<number, Map<string, NetworkEntry>> = new Map(); // tabId -> requestId -> entry
  private consoleCallbacks: Map<number, Map<number, ConsoleEventCallback>> = new Map();
  private networkCallbacks: Map<number, Map<number, NetworkEventCallback>> = new Map();
  private screencastCallbacks: Map<number, Map<string, { onFrame: ScreencastFrameCallback; onError: ScreencastErrorCallback }>> = new Map();
  private networkRequestStartTimes: Map<string, number> = new Map();
  private pendingDialogs: Map<number, PendingDialog> = new Map();
  private dialogListeners: Map<number, Set<(dialog: PendingDialog) => void>> = new Map();
  private detachReasons: Map<number, string> = new Map();
  private networkEntrySeq = 0; // Sequence counter for unique IDs
  private networkBodyBytes: Map<number, number> = new Map();
  private networkCapture: Map<number, NetworkCaptureSettings> = new Map();
  // Capture a detach cut off: resumed with the same settings on the next attach.
  private interruptedCapture: Map<number, NetworkCaptureSettings> = new Map();
  private networkInterruptions: Map<number, NetworkCaptureInterruption[]> = new Map();
  // Entries dropped to keep the per-tab limit, since the last clear.
  private networkDropped: Map<number, number> = new Map();
  // When the captured requests were last cleared after capture started (epoch ms).
  private networkClearedAt: Map<number, number> = new Map();
  private networkEventQueue: Map<number, Promise<void>> = new Map();
  private static debuggerListenerRegistered = false;

  // Body fetch settings
  private static readonly DEFAULT_PER_BODY_BYTES = 64 * 1024;
  private static readonly DEFAULT_TOTAL_BODY_BYTES = 2 * 1024 * 1024;
  private static readonly STATIC_ASSET_TYPES = new Set([
    'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'image/x-icon',
    'font/woff', 'font/woff2', 'font/ttf', 'font/otf', 'application/font-woff', 'application/font-woff2',
    'text/css', 'application/javascript', 'text/javascript', 'application/x-javascript',
  ]);
  private static readonly BINARY_TYPES = new Set([
    'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/x-icon',
    'font/woff', 'font/woff2', 'font/ttf', 'font/otf', 'application/font-woff', 'application/font-woff2',
    'application/octet-stream', 'application/pdf', 'application/zip',
    'audio/mpeg', 'audio/wav', 'audio/ogg',
    'video/mp4', 'video/webm', 'video/ogg',
  ]);

  async attach(tabId: number): Promise<void> {
    if (this.targets.has(tabId)) return;
    
    const target: Debuggee = { tabId };
    try {
      await chrome.debugger.attach(target, "1.3");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/already attached/i.test(message)) {
        throw new CDPControllerError(
          "debugger_busy",
          `Another debugger already controls tab ${tabId}. Close DevTools or the competing debugger and retry.`,
          { tabId },
        );
      }
      if (message.includes("Cannot access") || message.includes("Cannot attach")) {
        throw await restrictedTargetError(tabId, message);
      }
      throw new CDPControllerError("debugger_attach_failed", `Failed to attach debugger: ${message}`, { tabId });
    }
    this.targets.set(tabId, target);
    this.detachReasons.delete(tabId);

    this.setupEventListener();
    this.consoleMessages.set(tabId, []);
    if (!this.networkRequests.has(tabId)) this.networkRequests.set(tabId, []);

    try {
      await this.send(tabId, "Page.enable");
    } catch (e) {
      // Attached, but Chrome refuses its commands (send has let go of the tab): the attach failed.
      if ((e as CDPControllerError).code === "restricted_target") throw e;
    }
    // Cancel can detach this session while Page.enable is in flight. Don't send another
    // command through ensureAttached: that would consume the pending detach notice.
    if (this.targets.get(tabId) !== target) {
      throw new CDPControllerError("debugger_detached", `Debugger detached from tab ${tabId} during attach`, { tabId });
    }
    await this.resumeInterruptedCapture(tabId);
  }

  /**
   * Re-attaches a tab whose network capture a debugger detach cut off, which turns capture back on.
   * Commands that never use the debugger (navigation, for one) would otherwise leave it off. A tab
   * whose user cancelled debugging is left alone. Best effort: if attaching fails, the next command
   * that needs the debugger reports the detach.
   */
  async resumeNetworkCapture(tabId: number): Promise<void> {
    if (!this.interruptedCapture.has(tabId) || this.detachReasons.get(tabId) === "canceled_by_user") return;
    if (this.networkInterruptions.get(tabId)?.at(-1)?.reason === "canceled_by_user") return;
    try {
      if (this.targets.has(tabId)) await this.resumeInterruptedCapture(tabId);
      else await this.attach(tabId);
    } catch {}
  }

  private async resumeInterruptedCapture(tabId: number): Promise<void> {
    const capture = this.interruptedCapture.get(tabId);
    const target = this.targets.get(tabId);
    if (!capture || !target) return;
    try {
      await this.send(tabId, "Network.enable", { maxPostDataSize: 65536 });
    } catch {
      return;
    }
    // A detach or a stop during Network.enable supersedes this attempt.
    if (this.targets.get(tabId) !== target || this.interruptedCapture.get(tabId) !== capture) return;
    this.interruptedCapture.delete(tabId);
    this.networkCapture.set(tabId, capture);
    const interruption = this.networkInterruptions.get(tabId)?.at(-1);
    if (interruption && interruption.resumedAt === undefined) interruption.resumedAt = Date.now();
  }

  isAttached(tabId: number): boolean {
    return this.targets.has(tabId);
  }

  async detach(tabId: number): Promise<{ success: boolean; error?: string }> {
    const target = this.targets.get(tabId);
    let error: string | undefined;
    if (target) {
      try {
        await chrome.debugger.detach(target);
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        console.warn("[CDPController] Error detaching:", e);
      }
      this.targets.delete(tabId);
    }
    // A Chrome-side detach keeps the tab's captured requests, so free them here too (a closed tab
    // detaches through this) even when the debugger was no longer attached.
    this.consoleMessages.delete(tabId);
    this.networkRequests.delete(tabId);
    this.networkEntries.delete(tabId);
    this.networkBodyBytes.delete(tabId);
    this.networkCapture.delete(tabId);
    this.interruptedCapture.delete(tabId);
    this.networkInterruptions.delete(tabId);
    this.networkDropped.delete(tabId);
    this.networkClearedAt.delete(tabId);
    this.consoleCallbacks.delete(tabId);
    this.networkCallbacks.delete(tabId);
    this.notifyScreencastError(tabId, new CDPControllerError(
      "debugger_detached",
      `Debugger detached from tab ${tabId}`,
      { tabId },
    ));
    this.screencastCallbacks.delete(tabId);
    this.pendingDialogs.delete(tabId);
    this.clearRequestStartTimes(tabId);
    this.detachReasons.delete(tabId);
    return error ? { success: false, error } : { success: true };
  }

  async detachAll(): Promise<void> {
    for (const tabId of this.targets.keys()) {
      await this.detach(tabId);
    }
  }

  private setupEventListener(): void {
    if (CDPController.debuggerListenerRegistered) return;
    CDPController.debuggerListenerRegistered = true;

    chrome.debugger.onEvent.addListener((source, method, params) => {
      const tabId = source.tabId;
      if (!tabId || !this.targets.has(tabId)) return;

      this.enqueueCDPEvent(tabId, method, params);
    });

    chrome.debugger.onDetach.addListener((source, reason) => {
      const tabId = source.tabId;
      if (tabId && this.targets.has(tabId)) {
        this.detachReasons.set(tabId, reason || "unknown");
        this.forgetTarget(tabId, reason);
      }
    });
  }

  /** What a detach ends: the target, its listeners and its capture (kept, as interrupted). */
  private forgetTarget(tabId: number, reason: string | undefined): void {
    this.targets.delete(tabId);
    this.consoleMessages.delete(tabId);
    // Chrome stops sending network events once the debugger detaches. Note when, keep what was
    // captured, and turn capture back on at the next attach.
    // Cancel can arrive while capture is still interrupted. Record it beyond the one-shot
    // detach notice so navigation cannot retry the cancelled resume.
    const capture = this.networkCapture.get(tabId) ??
      (reason === "canceled_by_user" ? this.interruptedCapture.get(tabId) : undefined);
    if (capture) {
      this.interruptedCapture.set(tabId, capture);
      const interruptions = this.networkInterruptions.get(tabId) || [];
      interruptions.push({ reason: reason || "unknown", at: Date.now() });
      this.networkInterruptions.set(tabId, interruptions);
    } else if (!this.interruptedCapture.has(tabId)) {
      this.networkRequests.delete(tabId);
      this.networkEntries.delete(tabId);
      this.networkBodyBytes.delete(tabId);
    }
    this.networkCapture.delete(tabId);
    this.consoleCallbacks.delete(tabId);
    this.networkCallbacks.delete(tabId);
    this.notifyScreencastError(tabId, new CDPControllerError(
      "debugger_detached",
      `Debugger detached from tab ${tabId}: ${reason || "unknown reason"}`,
      { tabId, reason: reason || "unknown" },
    ));
    this.screencastCallbacks.delete(tabId);
    this.pendingDialogs.delete(tabId);
    this.clearRequestStartTimes(tabId);
  }

  private requestStartKey(tabId: number, requestId: string): string {
    return `${tabId}:${requestId}`;
  }

  private clearRequestStartTimes(tabId: number): void {
    const prefix = `${tabId}:`;
    for (const key of this.networkRequestStartTimes.keys()) {
      if (key.startsWith(prefix)) this.networkRequestStartTimes.delete(key);
    }
  }

  private enqueueCDPEvent(tabId: number, method: string, params: any): void {
    const previous = this.networkEventQueue.get(tabId) || Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.handleCDPEvent(tabId, method, params))
      .catch(() => undefined);
    this.networkEventQueue.set(tabId, next);
    next.finally(() => {
      if (this.networkEventQueue.get(tabId) === next) this.networkEventQueue.delete(tabId);
    });
  }

  async drainNetworkEvents(tabId: number): Promise<void> {
    await this.networkEventQueue.get(tabId);
  }

  private async handleCDPEvent(tabId: number, method: string, params: any): Promise<void> {
    switch (method) {
      case "Runtime.consoleAPICalled":
        this.handleRuntimeConsole(tabId, params);
        break;
      case "Runtime.exceptionThrown":
        this.handleRuntimeException(tabId, params);
        break;
      case "Network.requestWillBeSent":
        this.handleNetworkRequest(tabId, params);
        break;
      case "Network.responseReceived":
        this.handleNetworkResponse(tabId, params);
        break;
      case "Network.loadingFailed":
        this.handleNetworkFailed(tabId, params);
        break;
      case "Network.loadingFinished":
        await this.handleLoadingFinished(tabId, params);
        break;
      case "Page.javascriptDialogOpening":
        this.handleDialogOpening(tabId, params);
        break;
      case "Page.javascriptDialogClosed":
        this.pendingDialogs.delete(tabId);
        break;
      case "Page.screencastFrame":
        await this.handleScreencastFrame(tabId, params);
        break;
    }
  }

  private async handleScreencastFrame(tabId: number, params: any): Promise<void> {
    const sessionId = Number(params?.sessionId);
    if (!Number.isInteger(sessionId)) return;

    // ACK before forwarding the JPEG. Chrome stops sending frames when these
    // acknowledgements are delayed, so the frame path deliberately does not
    // wait on native messaging or callback work.
    try {
      await this.send(tabId, "Page.screencastFrameAck", { sessionId });
    } catch (error) {
      this.notifyScreencastError(tabId, error instanceof Error ? error : new Error(String(error)));
      return;
    }

    const callbacks = this.screencastCallbacks.get(tabId);
    if (!callbacks) return;
    const event = {
      data: typeof params?.data === "string" ? params.data : "",
      metadata: params?.metadata,
      sessionId,
    };
    for (const callback of callbacks.values()) {
      try { callback.onFrame(event); } catch {}
    }
  }

  private notifyScreencastError(tabId: number, error: Error): void {
    const callbacks = this.screencastCallbacks.get(tabId);
    if (!callbacks) return;
    for (const callback of callbacks.values()) {
      try { callback.onError(error); } catch {}
    }
  }

  private handleRuntimeConsole(tabId: number, params: any): void {
    const messages = this.consoleMessages.get(tabId) || [];
    const args = params.args || [];

    const text = args
      .map((a: any) => {
        if (a.value !== undefined) return String(a.value);
        if (a.description) return a.description;
        return "";
      })
      .join(" ");

    const callFrame = params.stackTrace?.callFrames?.[0];

    const msg: ConsoleMessage = {
      type: params.type || "log",
      text,
      timestamp: params.timestamp || Date.now(),
      url: callFrame?.url,
      line: callFrame?.lineNumber,
    };

    messages.push(msg);
    if (messages.length > 1000) messages.shift();
    this.consoleMessages.set(tabId, messages);

    const callbacks = this.consoleCallbacks.get(tabId);
    if (callbacks) {
      for (const cb of callbacks.values()) {
        cb(msg);
      }
    }
  }

  private handleRuntimeException(tabId: number, params: any): void {
    const messages = this.consoleMessages.get(tabId) || [];
    const details = params.exceptionDetails;
    if (!details) return;

    const msg: ConsoleMessage = {
      type: "exception",
      text: details.exception?.description || details.text || "Unknown exception",
      timestamp: details.timestamp || Date.now(),
      url: details.url,
      line: details.lineNumber,
    };

    messages.push(msg);
    if (messages.length > 1000) messages.shift();
    this.consoleMessages.set(tabId, messages);

    const callbacks = this.consoleCallbacks.get(tabId);
    if (callbacks) {
      for (const cb of callbacks.values()) {
        cb(msg);
      }
    }
  }

  private handleNetworkRequest(tabId: number, params: any): void {
    const requests = this.networkRequests.get(tabId) || [];
    const req = params.request;
    if (!req) return;

    if (params.redirectResponse) this.keepRedirectedRequest(tabId, params);

    // CDP `timestamp` is Chrome's monotonic clock in seconds: durations use it, while `wallTime`
    // (epoch seconds) dates the request so it compares with wall-clock times.
    const timestamp = params.timestamp ? params.timestamp * 1000 : Date.now();
    const wallTime = params.wallTime ? params.wallTime * 1000 : Date.now();
    this.networkRequestStartTimes.set(this.requestStartKey(tabId, params.requestId), timestamp);

    // Legacy format for backward compatibility
    const reqHeaders: Record<string, string> = {};
    if (req.headers) {
      for (const [key, value] of Object.entries(req.headers)) {
        reqHeaders[key] = String(value);
      }
    }

    // Generate unique ID
    const seq = ++this.networkEntrySeq;
    const entryId = `r_${timestamp}_${seq}`;

    requests.push({
      id: entryId,
      requestId: params.requestId,
      url: req.url,
      method: req.method,
      type: params.type,
      timestamp: wallTime,
      requestHeaders: reqHeaders,
      requestBody: req.postData,
    });

    if (requests.length > 500) requests.shift();
    this.networkRequests.set(tabId, requests);

    // Full NetworkEntry format
    // Extract headers as Record
    const requestHeaders: Record<string, string> = {};
    if (req.headers) {
      for (const [key, value] of Object.entries(req.headers)) {
        requestHeaders[key] = String(value);
      }
    }

    // Extract request body info
    const requestBody = req.postData;
    const requestBodySize = requestBody ? requestBody.length : undefined;

    const entry: NetworkEntry = {
      id: entryId,
      ts: wallTime,
      method: req.method,
      url: req.url,
      origin: this.extractOrigin(req.url),
      requestHeaders,
      requestBody,
      requestBodySize,
      tabId,
      tabUrl: params.documentURL,
      type: params.type,
      flags: [],
      bodyCapture: { mode: this.networkCapture.get(tabId)?.mode || "none", complete: false, reason: "pending" },
      _requestId: params.requestId,
      _responseReceived: false,
      _loadingFinished: false,
    };

    this.addNetworkEntry(tabId, params.requestId, entry);
  }

  /**
   * Chrome sends a redirect's next request under the same requestId, which would overwrite the
   * request that redirected (a POST answered with 303, say). Keep that one under its own id, with
   * the redirect response, so later events for the requestId go to the new request.
   */
  private keepRedirectedRequest(tabId: number, params: any): void {
    const { status, statusText, headers = {} } = params.redirectResponse;
    const entriesMap = this.networkEntries.get(tabId);
    const entry = entriesMap?.get(params.requestId);
    if (entriesMap && entry) {
      entriesMap.delete(params.requestId);
      Object.assign(entry, {
        status,
        statusText,
        responseHeaders: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, String(value)])),
        _responseReceived: true,
        _loadingFinished: true,
      });
      entry.bodyCapture = { mode: entry.bodyCapture.mode, complete: false, reason: "redirect" };
      entry.flags.push("redirect");
      entriesMap.set(entry.id, entry);
    }
    const request = [...(this.networkRequests.get(tabId) || [])].reverse().find((item) => item.requestId === params.requestId);
    if (request) {
      request.status = status;
      request.requestId = request.id;
    }
  }

  /** Stores an entry, dropping (and counting) the oldest beyond the per-tab limit. */
  private addNetworkEntry(tabId: number, requestId: string, entry: NetworkEntry): void {
    if (!this.networkEntries.has(tabId)) this.networkEntries.set(tabId, new Map());
    const entriesMap = this.networkEntries.get(tabId)!;
    if (entriesMap.size > 500) {
      const oldestKey = entriesMap.keys().next().value;
      if (oldestKey) {
        entriesMap.delete(oldestKey);
        this.networkDropped.set(tabId, (this.networkDropped.get(tabId) || 0) + 1);
      }
    }
    entriesMap.set(requestId, entry);
  }

  private handleNetworkResponse(tabId: number, params: any): void {
    const requests = this.networkRequests.get(tabId) || [];
    const existing = requests.find((r) => r.requestId === params.requestId);
    if (existing) {
      existing.status = params.response?.status;
      existing.mimeType = params.response?.mimeType;

      // Capture response headers
      if (params.response?.headers) {
        const respHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(params.response.headers)) {
          respHeaders[key] = String(value);
        }
        existing.responseHeaders = respHeaders;
      }

      const callbacks = this.networkCallbacks.get(tabId);
      if (callbacks) {
        const startTime = this.networkRequestStartTimes.get(this.requestStartKey(tabId, params.requestId));
        const now = Date.now();
        const duration = startTime ? Math.round(now - startTime) : undefined;
        // Don't delete start time yet - we need it for loadingFinished
        // this.networkRequestStartTimes.delete(this.requestStartKey(tabId, params.requestId));

        for (const cb of callbacks.values()) {
          cb({
            method: existing.method,
            url: existing.url,
            status: existing.status,
            duration,
            timestamp: now,
          });
        }
      }
    }

    // Update full NetworkEntry
    const entriesMap = this.networkEntries.get(tabId);
    const entry = entriesMap?.get(params.requestId);
    if (entry && params.response) {
      const response = params.response;
      
      // Calculate TTFB (time to first byte)
      const startTime = this.networkRequestStartTimes.get(this.requestStartKey(tabId, params.requestId));
      const now = params.timestamp ? params.timestamp * 1000 : Date.now();
      if (startTime) {
        entry.ttfb = Math.round(now - startTime);
      }
      
      entry.status = response.status;
      entry.statusText = response.statusText;
      entry.mimeType = response.mimeType;
      
      // Extract response headers
      const responseHeaders: Record<string, string> = {};
      if (response.headers) {
        for (const [key, value] of Object.entries(response.headers)) {
          responseHeaders[key] = String(value);
        }
      }
      entry.responseHeaders = responseHeaders;
      
      // Check if binary type
      if (this.isBinaryType(response.mimeType)) {
        entry.flags.push('binary');
      }
      
      // Check for protobuf
      if (response.mimeType?.includes('protobuf') || 
          response.mimeType?.includes('x-protobuf') ||
          response.mimeType?.includes('application/grpc')) {
        entry.flags.push('protobuf');
      }
      
      entry._responseReceived = true;
    }
  }

  private handleNetworkFailed(tabId: number, params: any): void {
    const requests = this.networkRequests.get(tabId) || [];
    const existing = requests.find((r) => r.requestId === params.requestId);
    if (existing && !existing.status) {
      existing.status = 0;

      const callbacks = this.networkCallbacks.get(tabId);
      if (callbacks) {
        const startTime = this.networkRequestStartTimes.get(this.requestStartKey(tabId, params.requestId));
        const now = Date.now();
        const duration = startTime ? Math.round(now - startTime) : undefined;
        this.networkRequestStartTimes.delete(this.requestStartKey(tabId, params.requestId));

        for (const cb of callbacks.values()) {
          cb({
            method: existing.method,
            url: existing.url,
            status: 0,
            duration,
            timestamp: now,
          });
        }
      }
    }

    // Update full NetworkEntry
    const entriesMap = this.networkEntries.get(tabId);
    const entry = entriesMap?.get(params.requestId);
    if (entry) {
      const startTime = this.networkRequestStartTimes.get(this.requestStartKey(tabId, params.requestId));
      const now = params.timestamp ? params.timestamp * 1000 : Date.now();
      if (startTime) {
        entry.duration = Math.round(now - startTime);
      }
      this.networkRequestStartTimes.delete(this.requestStartKey(tabId, params.requestId));
      
      // A response already received (an empty 404 page Chrome then fails) keeps its status.
      if (!entry._responseReceived) entry.status = 0;
      if (params.errorText) entry.errorText = params.errorText;
      entry.flags.push('failed');
      entry._loadingFinished = true;
    }
  }

  private handleDialogOpening(tabId: number, params: any): void {
    const dialog: PendingDialog = {
      type: params.type,
      message: params.message,
      defaultPrompt: params.defaultPrompt,
      timestamp: Date.now(),
    };
    this.pendingDialogs.set(tabId, dialog);
    for (const listener of this.dialogListeners.get(tabId) ?? []) listener(dialog);
  }

  private async handleLoadingFinished(tabId: number, params: any): Promise<void> {
    // Update the simple requests array
    const requests = this.networkRequests.get(tabId) || [];
    const existing = requests.find((r) => r.requestId === params.requestId);
    if (existing) {
      // Calculate duration
      const startTime = this.networkRequestStartTimes.get(this.requestStartKey(tabId, params.requestId));
      const now = params.timestamp ? params.timestamp * 1000 : Date.now();
      if (startTime) {
        existing.duration = Math.round(now - startTime);
      }

    }

    // Update full NetworkEntry format
    const entriesMap = this.networkEntries.get(tabId);
    const entry = entriesMap?.get(params.requestId);
    if (!entry) return;

    // Calculate total duration
    const startTime = this.networkRequestStartTimes.get(this.requestStartKey(tabId, params.requestId));
    const now = params.timestamp ? params.timestamp * 1000 : Date.now();
    if (startTime) {
      entry.duration = Math.round(now - startTime);
    }
    this.networkRequestStartTimes.delete(this.requestStartKey(tabId, params.requestId));

    // Set response body size from encoded data length
    entry.responseBodySize = params.encodedDataLength;
    entry._loadingFinished = true;
    const capture = this.networkCapture.get(tabId) || { mode: "none" as const, perBodyBytes: 0, totalBytes: 0 };
    const encodedBytes = Math.max(0, Number(params.encodedDataLength) || 0);
    let reason: string | null = null;
    if (capture.mode === "none") reason = "disabled";
    else if (capture.mode === "text" && (this.isStaticAsset(entry.mimeType) || this.isBinaryType(entry.mimeType))) reason = "content-mode";
    else if (encodedBytes > capture.perBodyBytes) reason = "per-body-cap";
    else if ((this.networkBodyBytes.get(tabId) || 0) + encodedBytes > capture.totalBytes) reason = "session-cap";
    if (reason) {
      entry.bodyCapture = { mode: capture.mode, complete: false, reason };
      if (reason.endsWith("cap")) {
        entry.flags.push("truncated");
        entry.bodyCapture.sizeBytes = encodedBytes;
        entry.bodyCapture.limitBytes = reason === "per-body-cap" ? capture.perBodyBytes : capture.totalBytes;
      }
      return;
    }
    try {
      const result = await this.send(tabId, "Network.getResponseBody", { requestId: params.requestId });
      const body = typeof result.body === "string" ? result.body : "";
      const capturedBytes = result.base64Encoded ? Math.ceil(body.length * 0.75) : new TextEncoder().encode(body).byteLength;
      if (capturedBytes > capture.perBodyBytes || (this.networkBodyBytes.get(tabId) || 0) + capturedBytes > capture.totalBytes) {
        entry.flags.push("truncated");
        const perBody = capturedBytes > capture.perBodyBytes;
        entry.bodyCapture = {
          mode: capture.mode,
          complete: false,
          reason: perBody ? "per-body-cap" : "session-cap",
          sizeBytes: capturedBytes,
          limitBytes: perBody ? capture.perBodyBytes : capture.totalBytes,
        };
        return;
      }
      if (result.base64Encoded && capture.mode === "all") {
        entry.responseBody = body;
        entry.responseBodyEncoding = "base64";
      } else if (result.base64Encoded) {
        try { entry.responseBody = atob(body); } catch { entry.bodyCapture = { mode: capture.mode, complete: false, reason: "decode-failed" }; return; }
      } else entry.responseBody = body;
      this.networkBodyBytes.set(tabId, (this.networkBodyBytes.get(tabId) || 0) + capturedBytes);
      entry.bodyCapture = { mode: capture.mode, complete: true, capturedBytes };
      if (existing) existing.responseBody = entry.responseBody;
    } catch {
      entry.bodyCapture = { mode: capture.mode, complete: false, reason: "unavailable" };
    }
  }

  // Helper: Extract origin from URL
  private extractOrigin(url: string): string {
    try {
      const parsed = new URL(url);
      return parsed.origin;
    } catch {
      return '';
    }
  }

  // Helper: Check if MIME type is a static asset (skip body fetch)
  private isStaticAsset(mimeType?: string): boolean {
    if (!mimeType) return false;
    return CDPController.STATIC_ASSET_TYPES.has(mimeType);
  }

  // Helper: Check if MIME type is binary
  private isBinaryType(mimeType?: string): boolean {
    if (!mimeType) return false;
    return CDPController.BINARY_TYPES.has(mimeType);
  }

  async enableConsoleTracking(tabId: number): Promise<void> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "Runtime.enable");
    } catch (e) {}
  }

  async enableNetworkTracking(
    tabId: number,
    options: { bodyMode?: "none" | "text" | "all"; perBodyBytes?: number; totalBytes?: number } = {},
  ): Promise<void> {
    await this.ensureAttached(tabId);
    const mode = options.bodyMode || "text";
    const perBodyBytes = options.perBodyBytes ?? CDPController.DEFAULT_PER_BODY_BYTES;
    const totalBytes = options.totalBytes ?? CDPController.DEFAULT_TOTAL_BODY_BYTES;
    if (!Number.isInteger(perBodyBytes) || perBodyBytes < 0 || !Number.isInteger(totalBytes) || totalBytes < 0) {
      throw new Error("network body caps must be non-negative integers");
    }
    // An explicit start supersedes both pending retries and in-flight resume replies.
    this.interruptedCapture.delete(tabId);
    this.networkCapture.set(tabId, { mode, perBodyBytes, totalBytes });
    if (!this.networkBodyBytes.has(tabId)) this.networkBodyBytes.set(tabId, 0);
    try {
      await this.send(tabId, "Network.enable", { maxPostDataSize: 65536 });
    } catch (e) {
      // Chrome refused the debugger here, so capture can't run: say so instead of capturing nothing.
      if ((e as CDPControllerError).code === "restricted_target") throw e;
    }
  }

  async disableNetworkTracking(tabId: number): Promise<void> {
    await this.drainNetworkEvents(tabId);
    this.networkCapture.delete(tabId);
    this.interruptedCapture.delete(tabId);
    this.networkBodyBytes.delete(tabId);
    if (this.networkCallbacks.get(tabId)?.size) return;
    try {
      await this.send(tabId, "Network.disable");
    } catch (e) {}
  }

  async handleDialog(tabId: number, accept: boolean, promptText?: string): Promise<{ success: boolean; error?: string }> {
    try {
      await this.send(tabId, "Page.handleJavaScriptDialog", {
        accept,
        promptText,
      });
      this.pendingDialogs.delete(tabId);
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  getDialogInfo(tabId: number): PendingDialog | null {
    return this.pendingDialogs.get(tabId) || null;
  }

  /** Calls `listener` whenever a native JS dialog opens on the tab. Returns the unsubscribe. */
  onDialogOpening(tabId: number, listener: (dialog: PendingDialog) => void): () => void {
    let listeners = this.dialogListeners.get(tabId);
    if (!listeners) this.dialogListeners.set(tabId, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.dialogListeners.get(tabId) === listeners) this.dialogListeners.delete(tabId);
    };
  }

  /**
   * Best-effort attach so dialogs are reported: Chrome sends them only to an attached debugger
   * and cannot attach once a dialog blocks the page. A pending detach notice is left for the
   * next command to report.
   */
  async attachForDialogs(tabId: number): Promise<void> {
    if (this.targets.has(tabId) || this.detachReasons.has(tabId)) return;
    try {
      await this.attach(tabId);
    } catch {}
  }

  async emulateNetwork(tabId: number, preset: string): Promise<{ success: boolean; error?: string }> {
    await this.ensureAttached(tabId);
    const presets: Record<string, { offline: boolean; latency: number; downloadThroughput: number; uploadThroughput: number }> = {
      "offline": { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
      "slow-3g": { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 50000 },
      "fast-3g": { offline: false, latency: 562.5, downloadThroughput: 180000, uploadThroughput: 84375 },
      "4g": { offline: false, latency: 100, downloadThroughput: 4000000, uploadThroughput: 3000000 },
      "reset": { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
    };
    const config = presets[preset.toLowerCase().replace(/\s+/g, "-")];
    if (!config) {
      return { success: false, error: `Unknown preset: ${preset}. Available: ${Object.keys(presets).join(", ")}` };
    }
    try {
      await this.send(tabId, "Network.enable");
      await this.send(tabId, "Network.emulateNetworkConditions", config);
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async emulateCPU(tabId: number, rate: number): Promise<{ success: boolean; error?: string }> {
    await this.ensureAttached(tabId);
    if (rate < 1) {
      return { success: false, error: "CPU throttling rate must be >= 1 (1 = no throttle, 4 = 4x slower)" };
    }
    try {
      await this.send(tabId, "Emulation.setCPUThrottlingRate", { rate });
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async emulateGeolocation(tabId: number, latitude: number, longitude: number, accuracy?: number): Promise<{ success: boolean; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "Emulation.setGeolocationOverride", {
        latitude,
        longitude,
        accuracy: accuracy || 100,
      });
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async clearGeolocation(tabId: number): Promise<{ success: boolean; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "Emulation.clearGeolocationOverride");
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async emulateDevice(
    tabId: number, 
    device: { width: number; height: number; deviceScaleFactor: number; mobile: boolean; touch?: boolean; userAgent?: string }
  ): Promise<{ success: boolean; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      // Set device metrics
      await this.send(tabId, "Emulation.setDeviceMetricsOverride", {
        width: device.width,
        height: device.height,
        deviceScaleFactor: device.deviceScaleFactor,
        mobile: device.mobile,
      });
      
      // Set user agent if provided
      if (device.userAgent) {
        await this.send(tabId, "Emulation.setUserAgentOverride", {
          userAgent: device.userAgent,
        });
      }
      
      // Enable touch if specified
      if (device.touch) {
        await this.send(tabId, "Emulation.setTouchEmulationEnabled", {
          enabled: true,
          maxTouchPoints: 5,
        });
      }
      
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async clearDeviceEmulation(tabId: number): Promise<{ success: boolean; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "Emulation.clearDeviceMetricsOverride");
      await this.send(tabId, "Emulation.setUserAgentOverride", { userAgent: "" });
      await this.send(tabId, "Emulation.setTouchEmulationEnabled", { enabled: false });
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async emulateViewport(
    tabId: number, 
    options: { width?: number; height?: number; deviceScaleFactor?: number; mobile?: boolean }
  ): Promise<{ success: boolean; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      // Get current viewport size as defaults
      const viewport = await this.getViewportSize(tabId);
      
      await this.send(tabId, "Emulation.setDeviceMetricsOverride", {
        width: options.width || viewport.width,
        height: options.height || viewport.height,
        deviceScaleFactor: options.deviceScaleFactor || 1,
        mobile: options.mobile || false,
      });
      
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async emulateTouch(tabId: number, enabled: boolean): Promise<{ success: boolean; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "Emulation.setTouchEmulationEnabled", {
        enabled,
        maxTouchPoints: enabled ? 5 : 0,
      });
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async startPerformanceTrace(tabId: number, categories?: string[]): Promise<{ success: boolean; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "Performance.enable");
      await this.send(tabId, "Tracing.start", {
        categories: categories?.join(",") || "devtools.timeline,v8.execute,disabled-by-default-devtools.timeline",
        transferMode: "ReturnAsStream",
      });
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async stopPerformanceTrace(tabId: number): Promise<{ success: boolean; metrics?: any; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "Performance.enable");
      const metricsResult = await this.send(tabId, "Performance.getMetrics");
      await this.send(tabId, "Tracing.end");
      await this.send(tabId, "Performance.disable");
      const metrics: Record<string, number> = {};
      for (const m of metricsResult.metrics || []) {
        metrics[m.name] = m.value;
      }
      return { success: true, metrics };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async getPerformanceMetrics(tabId: number): Promise<{ success: boolean; metrics?: Record<string, number>; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "Performance.enable");
      const result = await this.send(tabId, "Performance.getMetrics");
      await this.send(tabId, "Performance.disable");
      const metrics: Record<string, number> = {};
      for (const m of result.metrics || []) {
        metrics[m.name] = m.value;
      }
      return { success: true, metrics };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async setFileInputBySelector(tabId: number, selector: string, files: string[]): Promise<{ success: boolean; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "DOM.enable");
      const doc = await this.send(tabId, "DOM.getDocument");
      const queryResult = await this.send(tabId, "DOM.querySelector", {
        nodeId: doc.root.nodeId,
        selector,
      });
      if (queryResult?.nodeId) {
        await this.send(tabId, "DOM.setFileInputFiles", {
          nodeId: queryResult.nodeId,
          files,
        });
        return { success: true };
      }

      // DOM.querySelector does not pierce shadow roots; walk open shadow roots via Runtime.
      const docObj = await this.send(tabId, "Runtime.evaluate", { expression: "document" });
      const docObjectId = docObj?.result?.objectId;
      let targetObjectId: string | undefined;
      if (docObjectId) {
        try {
          const shadowMatch = await this.send(tabId, "Runtime.callFunctionOn", {
            objectId: docObjectId,
            functionDeclaration: `function (selector) {
              const roots = [this];
              for (let i = 0; i < roots.length; i++) {
                const match = roots[i].querySelector(selector);
                if (match) return match;
                for (const el of roots[i].querySelectorAll("*")) {
                  if (el.shadowRoot) roots.push(el.shadowRoot);
                }
              }
              return null;
            }`,
            arguments: [{ value: selector }],
          });
          if (shadowMatch?.exceptionDetails) {
            const errObjectId = shadowMatch.result?.objectId ?? shadowMatch.exceptionDetails.exception?.objectId;
            if (errObjectId) {
              try { await this.send(tabId, "Runtime.releaseObject", { objectId: errObjectId }); } catch {}
            }
            return {
              success: false,
              error: shadowMatch.exceptionDetails.exception?.description || shadowMatch.exceptionDetails.text || "Could not find element by selector",
            };
          }
          if (shadowMatch?.result?.subtype !== "null" && shadowMatch?.result?.objectId) {
            targetObjectId = shadowMatch.result.objectId;
          }
        } finally {
          try { await this.send(tabId, "Runtime.releaseObject", { objectId: docObjectId }); } catch {}
        }
      }
      if (!targetObjectId) {
        return { success: false, error: "Could not find element by selector" };
      }
      try {
        await this.send(tabId, "DOM.setFileInputFiles", {
          objectId: targetObjectId,
          files,
        });
        return { success: true };
      } finally {
        try { await this.send(tabId, "Runtime.releaseObject", { objectId: targetObjectId }); } catch {}
      }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async waitForLoad(tabId: number, timeout: number = 30000): Promise<{ success: boolean; readyState?: string; error?: string }> {
    await this.ensureAttached(tabId);
    const startTime = Date.now();
    try {
      while (Date.now() - startTime < timeout) {
        const result = await this.send(tabId, "Runtime.evaluate", {
          expression: "document.readyState",
          returnByValue: true,
        });
        const readyState = result.result?.value;
        if (readyState === "complete") {
          return { success: true, readyState };
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      return { success: false, error: `Timeout waiting for page load (${timeout}ms)` };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async getFrames(tabId: number): Promise<{ success: boolean; frames?: Array<{ frameId: string; url: string; name: string; parentId?: string }>; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "Page.enable");
      const result = await this.send(tabId, "Page.getFrameTree");
      const frames: Array<{ frameId: string; url: string; name: string; parentId?: string }> = [];
      const extractFrames = (frame: any, parentId?: string) => {
        frames.push({
          frameId: frame.frame.id,
          url: frame.frame.url,
          name: frame.frame.name || "",
          parentId,
        });
        if (frame.childFrames) {
          for (const child of frame.childFrames) {
            extractFrames(child, frame.frame.id);
          }
        }
      };
      extractFrames(result.frameTree);
      return { success: true, frames };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async evaluateInFrame(tabId: number, frameId: string, expression: string): Promise<{ success: boolean; result?: any; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      const contextResult = await this.send(tabId, "Page.createIsolatedWorld", {
        frameId,
        worldName: "surf-isolated",
      });
      const wrappedExpression = `JSON.stringify((function() { ${expression} })())`;
      const result = await this.send(tabId, "Runtime.evaluate", {
        expression: wrappedExpression,
        contextId: contextResult.executionContextId,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) {
        return { success: false, error: result.exceptionDetails.text || result.exceptionDetails.exception?.description || "Evaluation failed" };
      }
      try {
        return { success: true, result: JSON.parse(result.result?.value) };
      } catch {
        return { success: true, result: result.result?.value };
      }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  getConsoleMessages(
    tabId: number,
    options?: {
      onlyErrors?: boolean;
      pattern?: string;
      limit?: number;
    }
  ): ConsoleMessage[] {
    let messages = this.consoleMessages.get(tabId) || [];

    if (options?.onlyErrors) {
      messages = messages.filter((m) => m.type === "error" || m.type === "exception");
    }
    if (options?.pattern) {
      try {
        const regex = new RegExp(options.pattern, "i");
        messages = messages.filter((m) => regex.test(m.text));
      } catch (e) {
        messages = messages.filter((m) => m.text.includes(options.pattern!));
      }
    }
    if (options?.limit) {
      messages = messages.slice(-options.limit);
    }

    return [...messages];
  }

  clearConsoleMessages(tabId: number): void {
    this.consoleMessages.set(tabId, []);
  }

  getNetworkRequests(
    tabId: number,
    options?: {
      urlPattern?: string;
      limit?: number;
    }
  ): NetworkRequest[] {
    let requests = this.networkRequests.get(tabId) || [];

    if (options?.urlPattern) {
      requests = requests.filter((r) => r.url.includes(options.urlPattern!));
    }
    if (options?.limit) {
      requests = requests.slice(-options.limit);
    }

    return [...requests];
  }

  /** `restart` marks a clear that starts capture afresh; any other clear is a gap in it. */
  clearNetworkRequests(tabId: number, { restart = false }: { restart?: boolean } = {}): void {
    if (restart) this.networkClearedAt.delete(tabId);
    else this.networkClearedAt.set(tabId, Date.now());
    this.networkRequests.set(tabId, []);
    this.networkEntries.set(tabId, new Map());
    this.networkBodyBytes.set(tabId, 0);
    this.networkInterruptions.delete(tabId);
    this.networkDropped.delete(tabId);
  }

  /**
   * Whether network capture is on for the tab, each time a detach stopped it, how many entries
   * were dropped to keep the per-tab limit since the last clear, and when the requests were cleared
   * since capture started.
   */
  getNetworkCaptureStatus(tabId: number): { active: boolean; interruptions: NetworkCaptureInterruption[]; dropped: number; clearedAt?: number } {
    const clearedAt = this.networkClearedAt.get(tabId);
    return {
      active: this.networkCapture.has(tabId),
      interruptions: (this.networkInterruptions.get(tabId) || []).map((interruption) => ({ ...interruption })),
      dropped: this.networkDropped.get(tabId) || 0,
      ...(clearedAt === undefined ? {} : { clearedAt }),
    };
  }

  /**
   * Get all full network entries for a tab
   */
  getNetworkEntries(
    tabId: number,
    options?: {
      urlPattern?: string;
      limit?: number;
      includeStatic?: boolean;
    }
  ): NetworkEntry[] {
    // First try the full entries map
    const entriesMap = this.networkEntries.get(tabId);
    let entries: NetworkEntry[] = [];
    
    if (entriesMap && entriesMap.size > 0) {
      entries = Array.from(entriesMap.values());
    } else {
      // Fallback to basic networkRequests and convert to NetworkEntry format
      const requests = this.networkRequests.get(tabId) || [];
      entries = requests.map((req, idx) => ({
        id: req.id || `r_${req.timestamp}_${idx}`,
        ts: req.timestamp,
        method: req.method,
        url: req.url,
        origin: this.extractOrigin(req.url),
        requestHeaders: {},
        tabId: tabId,
        type: req.type,
        status: req.status,
        flags: [],
        bodyCapture: { mode: "none", complete: false, reason: "legacy" },
        _requestId: req.requestId,
        _responseReceived: true,
        _loadingFinished: true,
      } as NetworkEntry));
    }

    // Filter out static assets by default
    if (!options?.includeStatic) {
      entries = entries.filter(e => !this.isStaticAsset(e.mimeType));
    }

    if (options?.urlPattern) {
      entries = entries.filter((e) => e.url.includes(options.urlPattern!));
    }

    if (options?.limit) {
      entries = entries.slice(-options.limit);
    }

    return entries;
  }

  /**
   * Get a single network entry by request ID
   */
  getNetworkEntry(tabId: number, requestId: string): NetworkEntry | null {
    const entriesMap = this.networkEntries.get(tabId);
    return entriesMap?.get(requestId) || null;
  }

  /**
   * Fetch response body on demand via CDP
   * Use this for bodies that weren't fetched inline (large or binary)
   */
  async getResponseBody(tabId: number, requestId: string): Promise<{
    success: boolean;
    body?: string;
    base64Encoded?: boolean;
    error?: string;
  }> {
    await this.ensureAttached(tabId);
    
    try {
      const result = await this.send(tabId, "Network.getResponseBody", {
        requestId,
      });
      
      return {
        success: true,
        body: result.body,
        base64Encoded: result.base64Encoded,
      };
    } catch (e) {
      return {
        success: false,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }

  subscribeToConsole(tabId: number, streamId: number, callback: ConsoleEventCallback): void {
    if (!this.consoleCallbacks.has(tabId)) {
      this.consoleCallbacks.set(tabId, new Map());
    }
    this.consoleCallbacks.get(tabId)!.set(streamId, callback);
  }

  unsubscribeFromConsole(tabId: number, streamId: number): void {
    const callbacks = this.consoleCallbacks.get(tabId);
    if (callbacks) {
      callbacks.delete(streamId);
      if (callbacks.size === 0) {
        this.consoleCallbacks.delete(tabId);
      }
    }
  }

  subscribeToNetwork(tabId: number, streamId: number, callback: NetworkEventCallback): void {
    if (!this.networkCallbacks.has(tabId)) {
      this.networkCallbacks.set(tabId, new Map());
    }
    this.networkCallbacks.get(tabId)!.set(streamId, callback);
  }

  unsubscribeFromNetwork(tabId: number, streamId: number): void {
    const callbacks = this.networkCallbacks.get(tabId);
    if (callbacks) {
      callbacks.delete(streamId);
      if (callbacks.size === 0) {
        this.networkCallbacks.delete(tabId);
      }
    }
  }

  subscribeToScreencast(
    tabId: number,
    recorderId: string,
    onFrame: ScreencastFrameCallback,
    onError: ScreencastErrorCallback = () => {},
  ): void {
    if (!this.screencastCallbacks.has(tabId)) this.screencastCallbacks.set(tabId, new Map());
    this.screencastCallbacks.get(tabId)!.set(recorderId, { onFrame, onError });
  }

  unsubscribeFromScreencast(tabId: number, recorderId: string): void {
    const callbacks = this.screencastCallbacks.get(tabId);
    if (!callbacks) return;
    callbacks.delete(recorderId);
    if (callbacks.size === 0) this.screencastCallbacks.delete(tabId);
  }

  async startScreencast(
    tabId: number,
    options: { format?: "jpeg" | "png"; quality?: number; everyNthFrame?: number } = {},
  ): Promise<any> {
    return this.send(tabId, "Page.startScreencast", {
      format: options.format || "jpeg",
      quality: options.quality ?? 80,
      everyNthFrame: options.everyNthFrame ?? 1,
    });
  }

  async stopScreencast(tabId: number): Promise<any> {
    return this.send(tabId, "Page.stopScreencast");
  }

  /**
   * Parse `expression` in the page without running it. Lets the service
   * worker check syntax although its own CSP forbids `new Function`.
   */
  async compileScript(tabId: number, expression: string): Promise<{ parses: boolean; error?: string }> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "Runtime.enable");
    } catch (e) {}
    const result = await this.send(tabId, "Runtime.compileScript", {
      expression,
      sourceURL: "",
      persistScript: false,
    });
    if (result?.exceptionDetails) {
      return {
        parses: false,
        error: result.exceptionDetails.exception?.description || result.exceptionDetails.text || "SyntaxError",
      };
    }
    return { parses: true };
  }

  async evaluateScript(tabId: number, expression: string): Promise<{
    result?: { value?: any; type?: string; description?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }> {
    await this.ensureAttached(tabId);
    try {
      await this.send(tabId, "Runtime.enable");
    } catch (e) {}
    
    return this.send(tabId, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      timeout: 30000,
    });
  }

  private async send(
    tabId: number,
    method: string,
    params?: { [key: string]: unknown },
  ): Promise<any> {
    await this.ensureAttached(tabId);
    const target = this.targets.get(tabId)!;
    try {
      return await chrome.debugger.sendCommand(target, method, params);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A page Chrome keeps the debugger off arrived after the attach (another extension's frame
      // appeared): Chrome refuses each command, sometimes without a detach. Let go and say why.
      if (message.startsWith("Cannot access a ")) {
        this.forgetTarget(tabId, "target_closed");
        try {
          await chrome.debugger.detach(target);
        } catch {}
        throw await restrictedTargetError(tabId, message);
      }
      throw describeDebuggerError(err, method);
    }
  }

  async sendCommand(
    tabId: number,
    method: string,
    params?: { [key: string]: unknown },
  ): Promise<any> {
    return this.send(tabId, method, params);
  }

  private async ensureAttached(tabId: number): Promise<void> {
    const detachReason = this.detachReasons.get(tabId);
    if (detachReason) {
      this.detachReasons.delete(tabId);
      // Chrome closes the target when the tab moves to a page it keeps the debugger off (chrome://,
      // or another extension's frame appears in it). Attaching again names that instead of the detach.
      if (detachReason === "target_closed") {
        try {
          await this.attach(tabId);
        } catch (err) {
          if ((err as CDPControllerError).code === "restricted_target") throw err;
        }
      }
      throw new CDPControllerError(
        "debugger_detached",
        `Debugger detached from tab ${tabId}: ${detachReason}. Retry after closing any competing debugger.`,
        { tabId, reason: detachReason },
      );
    }
    if (!this.targets.has(tabId)) await this.attach(tabId);
  }

  async getViewportSize(tabId: number): Promise<{ width: number; height: number }> {
    const layoutMetrics = await this.send(tabId, "Page.getLayoutMetrics");
    const viewport = layoutMetrics.visualViewport || layoutMetrics.layoutViewport;
    return {
      width: Math.round(viewport.clientWidth),
      height: Math.round(viewport.clientHeight),
    };
  }

  async captureScreenshot(tabId: number): Promise<{
    base64: string;
    width: number;
    height: number;
  }> {
    return this.withScreenshotDeadline(tabId, (async () => {
      const result: { data: string } = await this.send(tabId, "Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      });
      const { width, height } = await this.getViewportSize(tabId);
      return { base64: result.data, width, height };
    })());
  }

  private async withScreenshotDeadline<T>(tabId: number, work: Promise<T>): Promise<T> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new CDPControllerError(
        "screenshot_timeout",
        `Screenshot capture timed out after ${CDPController.SCREENSHOT_TIMEOUT_MS}ms`,
        { tabId, timeoutMs: CDPController.SCREENSHOT_TIMEOUT_MS },
      )), CDPController.SCREENSHOT_TIMEOUT_MS);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }

  async captureRegion(tabId: number, x: number, y: number, width: number, height: number): Promise<{
    base64: string;
    width: number;
    height: number;
  }> {
    const result: { data: string } = await this.withScreenshotDeadline(
      tabId,
      this.send(tabId, "Page.captureScreenshot", {
        format: "png",
        clip: { x, y, width, height, scale: 1 },
      }),
    );
    return { base64: result.data, width, height };
  }

  private async dispatchMouseEvent(
    tabId: number,
    type: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel",
    x: number,
    y: number,
    options: {
      button?: MouseButton;
      buttons?: number;
      clickCount?: number;
      modifiers?: number;
      deltaX?: number;
      deltaY?: number;
    } = {}
  ): Promise<void> {
    const params: Record<string, any> = {
      type,
      x: Math.round(x),
      y: Math.round(y),
      modifiers: options.modifiers || 0,
    };

    if (type === "mousePressed" || type === "mouseReleased" || type === "mouseMoved") {
      params.button = options.button || "none";
      if (type === "mousePressed" || type === "mouseReleased") {
        params.clickCount = options.clickCount || 1;
      }
    }

    if (type !== "mouseWheel") {
      params.buttons = options.buttons ?? 0;
    }

    if (type === "mouseWheel") {
      params.deltaX = options.deltaX || 0;
      params.deltaY = options.deltaY || 0;
    }

    await this.send(tabId, "Input.dispatchMouseEvent", params);
  }

  async click(
    tabId: number,
    x: number,
    y: number,
    button: MouseButton = "left",
    clickCount = 1,
    modifiers = 0
  ): Promise<void> {
    const buttonValue = button === "left" ? 1 : button === "right" ? 2 : button === "middle" ? 4 : 0;

    await this.dispatchMouseEvent(tabId, "mouseMoved", x, y, { button: "none", buttons: 0, modifiers });
    await new Promise(resolve => setTimeout(resolve, 100));

    for (let i = 1; i <= clickCount; i++) {
      await this.dispatchMouseEvent(tabId, "mousePressed", x, y, {
        button,
        buttons: buttonValue,
        clickCount: i,
        modifiers,
      });
      await new Promise(resolve => setTimeout(resolve, 12));
      await this.dispatchMouseEvent(tabId, "mouseReleased", x, y, {
        button,
        buttons: 0,
        clickCount: i,
        modifiers,
      });
      if (i < clickCount) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }

  async rightClick(tabId: number, x: number, y: number, modifiers = 0): Promise<void> {
    await this.click(tabId, x, y, "right", 1, modifiers);
  }

  async doubleClick(tabId: number, x: number, y: number, modifiers = 0): Promise<void> {
    await this.click(tabId, x, y, "left", 2, modifiers);
  }

  async tripleClick(tabId: number, x: number, y: number, modifiers = 0): Promise<void> {
    await this.click(tabId, x, y, "left", 3, modifiers);
  }

  async hover(tabId: number, x: number, y: number): Promise<void> {
    await this.dispatchMouseEvent(tabId, "mouseMoved", x, y, { button: "none", buttons: 0 });
  }

  async drag(
    tabId: number,
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    modifiers = 0
  ): Promise<void> {
    await this.dispatchMouseEvent(tabId, "mouseMoved", startX, startY, { button: "none", buttons: 0 });
    await new Promise(resolve => setTimeout(resolve, 50));

    await this.dispatchMouseEvent(tabId, "mousePressed", startX, startY, {
      button: "left",
      buttons: 1,
      clickCount: 1,
      modifiers,
    });
    await new Promise(resolve => setTimeout(resolve, 50));

    await this.dispatchMouseEvent(tabId, "mouseMoved", endX, endY, { button: "left", buttons: 1, modifiers });
    await new Promise(resolve => setTimeout(resolve, 50));

    await this.dispatchMouseEvent(tabId, "mouseReleased", endX, endY, {
      button: "left",
      buttons: 0,
      clickCount: 1,
      modifiers,
    });
  }

  async scroll(tabId: number, x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.dispatchMouseEvent(tabId, "mouseWheel", x, y, { deltaX, deltaY });
  }

  async type(tabId: number, text: string): Promise<void> {
    for (const char of text) {
      if (char === "\n" || char === "\r") {
        await this.pressKey(tabId, "Enter");
      } else if (char === "\t") {
        await this.pressKey(tabId, "Tab");
      } else {
        const keyDef = printableKeyDefinition(char);
        if (keyDef) {
          const needsShift = this.requiresShift(char);
          await this.pressKey(tabId, char, needsShift ? MODIFIERS.shift : 0);
        } else {
          await this.send(tabId, "Input.insertText", { text: char });
        }
      }
    }
  }

  private requiresShift(char: string): boolean {
    return /[A-Z!@#$%^&*()_+{}|:"<>?~]/.test(char);
  }

  private async dispatchKeyEvent(
    tabId: number,
    type: "keyDown" | "keyUp" | "rawKeyDown" | "char",
    keyDef: KeyDefinition,
    modifiers = 0
  ): Promise<void> {
    await this.send(tabId, "Input.dispatchKeyEvent", {
      type: keyDef.text ? type : (type === "keyDown" ? "rawKeyDown" : type),
      key: keyDef.key,
      code: keyDef.code,
      windowsVirtualKeyCode: keyDef.keyCode,
      modifiers,
      text: keyDef.text ?? "",
      unmodifiedText: keyDef.text ?? "",
      location: keyDef.location ?? 0,
    });
  }

  async pressKey(tabId: number, key: string, modifiers = 0): Promise<void> {
    const keyDef = this.getKeyDefinition(key);
    if (!keyDef) {
      throw new Error(`Unknown key: ${key}`);
    }

    await this.dispatchKeyEvent(tabId, "keyDown", keyDef, modifiers);
    await this.dispatchKeyEvent(tabId, "keyUp", keyDef, modifiers);
  }

  async pressKeyChord(tabId: number, chord: string): Promise<void> {
    const parts = chord.toLowerCase().split("+");
    const modifierKeys: string[] = [];
    let mainKey = "";

    for (const part of parts) {
      if (part in MODIFIERS) {
        modifierKeys.push(part);
      } else {
        mainKey = part;
      }
    }

    let modifiers = 0;
    for (const mod of modifierKeys) {
      modifiers |= MODIFIERS[mod as keyof typeof MODIFIERS] || 0;
    }

    if (mainKey) {
      await this.pressKey(tabId, mainKey, modifiers);
    }
  }

  private getKeyDefinition(key: string): KeyDefinition | null {
    const lowerKey = key.toLowerCase();
    
    if (KEY_DEFINITIONS[lowerKey]) {
      return KEY_DEFINITIONS[lowerKey];
    }

    const printable = printableKeyDefinition(key);
    if (printable) {
      return printable;
    }

    // Other single characters have no US key; virtual key 0 cannot trigger an
    // editing or navigation action, so only the text is entered.
    if (key.length === 1) {
      return { key, code: "", keyCode: 0, text: key };
    }

    return null;
  }

  parseModifiers(modifierString?: string): number {
    if (!modifierString) return 0;
    
    let result = 0;
    const parts = modifierString.toLowerCase().split("+");
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed in MODIFIERS) {
        result |= MODIFIERS[trimmed as keyof typeof MODIFIERS];
      }
    }
    return result;
  }
}
