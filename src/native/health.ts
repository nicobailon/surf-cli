// The toolbar icon's badge and tooltip: no badge while all is well, so a badge always means "act".
const RED = "#C03647";
const AMBER = "#A85B00";

export type HostHealth = { connected: boolean; hostVersion?: string; extensionVersion?: string };
export type ToolbarHealth = { text: string; color?: string; title: string };

export function toolbarHealth({
  connected,
  hostVersion,
  extensionVersion,
}: HostHealth): ToolbarHealth {
  if (!connected) return { text: "×", color: RED, title: "Host not running · run surf doctor" };
  // A host too old to send its version can't be compared.
  if (!hostVersion || !extensionVersion || hostVersion === extensionVersion) {
    return { text: "", title: "Connected · click to save and close this window's tabs" };
  }
  const extensionIsOlder =
    extensionVersion.localeCompare(hostVersion, undefined, { numeric: true }) < 0;
  return extensionIsOlder
    ? { text: "!", color: AMBER, title: "Extension older than CLI · reload Surf" }
    : { text: "!", color: AMBER, title: "CLI older than extension · run surf update" };
}

export async function applyHealth(health: HostHealth): Promise<void> {
  const { text, color, title } = toolbarHealth(health);
  if (color) {
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeTextColor({ color: "#FFFFFF" });
  }
  await chrome.action.setBadgeText({ text });
  await chrome.action.setTitle({ title });
}
