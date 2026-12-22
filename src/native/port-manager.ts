import { debugLog } from "../utils/debug";
import { applyHealth } from "./health";

let nativePort: chrome.runtime.Port | null = null;
let messageHandler: ((msg: any) => Promise<any>) | null = null;
let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
let pendingNativeRequests = new Map<string, { resolve: (value: any) => void; reject: (err: Error) => void }>();
let nativeRequestId = 0;
let nativeHostDisconnectHandler: (() => void | Promise<void>) | null = null;

const INSTANCE_ID_KEY = "surfBrowserInstanceId";
const EPOCH_KEY = "surfBrowserEpoch";

function randomId(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

async function getBrowserIdentity(): Promise<{ browserInstanceId: string; browserEpoch: string }> {
  const local = await chrome.storage.local.get(INSTANCE_ID_KEY);
  let browserInstanceId = local[INSTANCE_ID_KEY] as string | undefined;
  if (!browserInstanceId) {
    browserInstanceId = randomId();
    await chrome.storage.local.set({ [INSTANCE_ID_KEY]: browserInstanceId });
  }

  const session = await chrome.storage.session.get(EPOCH_KEY);
  let browserEpoch = session[EPOCH_KEY] as string | undefined;
  if (!browserEpoch) {
    browserEpoch = randomId();
    await chrome.storage.session.set({ [EPOCH_KEY]: browserEpoch });
  }
  return { browserInstanceId, browserEpoch };
}

async function postExtensionHello(port: chrome.runtime.Port): Promise<void> {
  const identity = await getBrowserIdentity();
  if (nativePort !== port) return;
  port.postMessage({
    type: "EXTENSION_HELLO",
    protocolVersion: 2,
    extensionVersion: chrome.runtime.getManifest().version,
    capabilities: ["browser-sessions", "strict-targets", "keyed-lanes", "video-recording"],
    ...identity,
  });
}

export function initNativeMessaging(
  handler: (msg: any) => Promise<any>,
  onDisconnect?: () => void | Promise<void>,
): void {
  messageHandler = handler;
  nativeHostDisconnectHandler = onDisconnect || null;
  connect();
}

export function sendToNativeHost(msg: any, timeoutMs = 10000): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!nativePort) {
      reject(new Error("Native host not connected"));
      return;
    }

    if (msg.type === "API_REQUEST") {
      nativePort.postMessage(msg);
      resolve({ sent: true });
      return;
    }

    // The host numbers its own requests 1, 2, 3…, so these ids take a form it never uses: a host
    // request must not pass for the reply to one of these.
    const id = `ext-${++nativeRequestId}`;
    pendingNativeRequests.set(id, { resolve, reject });
    nativePort.postMessage({ ...msg, id });

    setTimeout(() => {
      if (pendingNativeRequests.has(id)) {
        pendingNativeRequests.delete(id);
        reject(new Error("Native host request timeout"));
      }
    }, timeoutMs);
  });
}

export function postToNativeHost(msg: any): void {
  if (nativePort) nativePort.postMessage(msg);
}

function connect(): void {
  if (reconnectTimeout) {
    clearTimeout(reconnectTimeout);
    reconnectTimeout = null;
  }

  try {
    const port = chrome.runtime.connectNative("surf.browser.host");
    nativePort = port;
    debugLog("Connecting to native host...");
    postExtensionHello(port).catch((error) => debugLog("Failed to send extension hello:", error));

    port.onMessage.addListener(async (msg) => {
      debugLog("Received from native host:", msg.type || msg.id);

      if (msg.type === "HOST_READY") {
        debugLog("Native host ready");
        applyHealth({
          connected: true,
          hostVersion: msg.hostVersion,
          extensionVersion: chrome.runtime.getManifest().version,
        }).catch((error) => debugLog("Failed to set toolbar health:", error));
        postExtensionHello(port).catch((error) => debugLog("Failed to refresh extension hello:", error));
        return;
      }

      if (msg.type?.startsWith("API_RESPONSE_")) {
        chrome.runtime.sendMessage(msg).catch(() => {});
        return;
      }

      if (msg.id && pendingNativeRequests.has(msg.id)) {
        const { resolve } = pendingNativeRequests.get(msg.id)!;
        pendingNativeRequests.delete(msg.id);
        resolve(msg);
        return;
      }

      if (!messageHandler) return;

      try {
        const result = await messageHandler(msg);
        if (nativePort !== port) {
          debugLog("Cannot send response - native host disconnected:", msg.id);
          return;
        }
        port.postMessage({ id: msg.id, ...result });
      } catch (err) {
        if (nativePort !== port) {
          debugLog("Cannot send error - native host disconnected:", msg.id);
          return;
        }
        const error = err as Error & { code?: string; details?: Record<string, unknown> };
        port.postMessage({
          id: msg.id,
          error: error instanceof Error ? error.message : "Unknown error",
          errorCode: typeof error?.code === "string" ? error.code : undefined,
          errorDetails: error?.details,
        });
      }
    });

    port.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError;
      debugLog("Native host disconnected:", error?.message || "unknown reason");
      const wasCurrentPort = nativePort === port;
      if (wasCurrentPort) {
        nativePort = null;
        applyHealth({ connected: false }).catch((healthError) =>
          debugLog("Failed to set toolbar health:", healthError),
        );
        try {
          Promise.resolve(nativeHostDisconnectHandler?.()).catch((cleanupError) => {
            debugLog("Native host disconnect cleanup failed:", cleanupError);
          });
        } catch (cleanupError) {
          debugLog("Native host disconnect cleanup failed:", cleanupError);
        }
      }
      for (const pending of pendingNativeRequests.values()) {
        pending.reject(new Error("Native host disconnected"));
      }
      pendingNativeRequests.clear();

      if (!error?.message?.includes("not found")) {
        reconnectTimeout = setTimeout(connect, 5000);
      }
    });
  } catch (err) {
    debugLog("Failed to connect to native host:", err);
    applyHealth({ connected: false }).catch((healthError) =>
      debugLog("Failed to set toolbar health:", healthError),
    );
    reconnectTimeout = setTimeout(connect, 10000);
  }
}
