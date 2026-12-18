import "./visual-indicator.ts";
import "./accessibility-tree.ts";

// The service worker checks this before it injects the script again, so no frame runs it twice.
// A script orphaned by an extension reload answers false: its chrome.runtime has no id.
(globalThis as any).__surfContentAlive = () => Boolean(chrome.runtime?.id);
