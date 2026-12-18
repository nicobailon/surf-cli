// Device-bound sessions (DBSC): a site that sends Secure-Session-Registration or
// Secure-Session-Challenge binds its sign-in cookies to this browser's key, so surf use's direct
// step (Node with the browser's cookies) can't stand in for the browser there. The extension notes
// each such site as it sees the header, and the direct step leaves those sites to the tab.

const KEY = "deviceBoundSites";
const HEADER = /^secure-session-(registration|challenge)$/i;
// Second-level labels under a two-letter country TLD that act as public suffixes (example.co.uk).
const SECOND_LEVEL = new Set(["ac", "co", "com", "edu", "gov", "ne", "net", "or", "org"]);

/**
 * The site a host belongs to, as DBSC scopes sessions (by registrable domain), without a public
 * suffix list: the last two labels, or three under a suffix such as co.uk. An IP address or a
 * single label stays whole. A guess that is too broad only sends more of a site from the tab.
 */
export function siteOf(host: string): string {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (/^[\d.]+$/.test(name) || name.includes(":")) return name;
  const labels = name.split(".");
  const take = labels.length > 2 && labels.at(-1)!.length === 2 && SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-take).join(".");
}

async function boundSites(): Promise<string[]> {
  const stored = (await chrome.storage.local.get(KEY))[KEY];
  return Array.isArray(stored) ? stored : [];
}

// Notes run one after another, so two at once don't each write over the other.
let noting: Promise<void> = Promise.resolve();

/** Notes the response's site when it carries a DBSC header; an incognito response is not kept. */
export function noteDeviceBound(details: { url: string; incognito?: boolean; responseHeaders?: { name: string }[] }): Promise<void> {
  if (details.incognito || !details.responseHeaders?.some(({ name }) => HEADER.test(name))) return Promise.resolve();
  const site = siteOf(new URL(details.url).hostname);
  noting = noting.catch(() => {}).then(async () => {
    const sites = await boundSites();
    if (!sites.includes(site)) await chrome.storage.local.set({ [KEY]: [...sites, site] });
  });
  return noting;
}

/** The site of `url` when it binds its sign-in to this device; else undefined. */
export async function deviceBoundSite(url: string): Promise<string | undefined> {
  const site = siteOf(new URL(url).hostname);
  return (await boundSites()).includes(site) ? site : undefined;
}
